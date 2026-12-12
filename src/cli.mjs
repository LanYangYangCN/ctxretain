#!/usr/bin/env node
/**
 * cli.mjs —— 命令行入口
 *
 * 子命令：
 *   audit      审计单个会话日志
 *   sweep      批量审计一个目录下的会话日志并聚合
 *   spec-check 拿会话原文回查保留契约本身有没有写错
 *   init-spec  生成一份保留契约模板
 *   rules      列出全部规则
 *
 * 退出码：
 *   0  通过（无 error 级问题）
 *   1  发现问题（有 error 级行为问题）
 *   2  用法错误
 *   3  证据不可信（日志本身不完整）—— 与 1 分开，CI 才能区分
 *      「代码有问题」和「日志不完整」
 *
 * 注意：统一用 process.exitCode 而不是 process.exit()，
 * 否则管道场景下 Node 可能丢掉尚未 flush 的 stdout。
 */

import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, join, basename } from 'node:path';

import { parseSpecText, validateSpecAgainstCorpus, SpecError } from './spec.mjs';
import { parseSessionLog } from './log.mjs';
import { analyzeSession, aggregateSessions } from './analyze.mjs';
import { renderText, renderMarkdown, renderJson, renderRules } from './report.mjs';
import {
  compareToBaseline,
  createBaseline,
  gateExitCode,
  GATE_VERDICTS,
} from './gate.mjs';
import { exportCases } from './export.mjs';

const USAGE = `ctxretain —— 上下文压缩保真度契约审计器

用法:
  ctxretain audit        --log <session.jsonl> [--spec <spec.json>] [选项]
  ctxretain sweep        --dir <dir> [--spec <spec.json>] [选项]
  ctxretain spec-check   --spec <spec.json> --log <session.jsonl>
  ctxretain init-spec    [--out <spec.json>]
  ctxretain rules        [--format text|json]
  ctxretain baseline     --log <session.jsonl> --spec <spec.json> --out <baseline.json>
  ctxretain gate         --log <session.jsonl> --spec <spec.json> --baseline <baseline.json>
  ctxretain export-cases --log <session.jsonl> --spec <spec.json> [--out <cases.json>]

选项:
  --log <path>         会话日志（JSONL）
  --dir <path>         批量审计的目录（递归找 .jsonl）
  --spec <path>        保留契约（JSON）
  --format <fmt>       text（默认） | json | markdown
  --out <path>         把结果写到文件而不是标准输出
  --baseline <path>    基线快照 JSON 文件（gate 用）
  --discover           开启启发式事实发现（默认只审计契约里声明的事实）
  --discover-kinds <l> 启发式发现的事实类型，逗号分隔
                       constraint,identifier,artifact,decision
  --survived-at <n>    判定"存活"的覆盖率阈值（默认 0.85）
  --weakened-at <n>    判定"削弱"的覆盖率下界（默认 0.4）
  --fail-on <mode>     什么算失败: error（默认）| any | none
  --include-weakened   export-cases 时也导出"削弱"的事实
  --include-recovered  export-cases 时也导出"已重新获取恢复"的事实
  --quiet              不打印报告，只用退出码
  -h, --help           显示帮助

退出码:
  0 通过 · 1 发现问题 · 2 用法错误 · 3 证据不可信

  gate 的退出码 3 还覆盖"基线过期"（契约或阈值变了）——
  那不是代码有问题，是比较的前提不成立，混成 1 会让人去修不存在的问题。
`;

const SPEC_TEMPLATE = {
  version: '1.0',
  meta: {
    note: '保留契约：声明「什么必须穿越压缩存活」。id 唯一，kind 决定判定方式。',
  },
  facts: [
    {
      id: 'example-constraint',
      kind: 'constraint',
      severity: 'error',
      description: '例：禁止改动计费表结构',
      match: { kind: 'literal', literal: '不要碰 billing schema' },
    },
    {
      id: 'example-endpoint',
      kind: 'identifier',
      severity: 'error',
      description: '例：登录接口路径不能变',
      match: { kind: 'regex', regex: '/api/auth/[a-z/]+', flags: 'i' },
    },
  ],
};

export function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    // -h 单破折号也要认：USAGE 里写了 "-h, --help"，
    // 只认 --help 的话用户敲 -h 会被当成未知子命令。
    if (token === '-h') {
      args.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const key = token.slice(2);
    if (key === 'help' || key === 'h') {
      args.help = true;
      continue;
    }
    if (key === 'quiet' || key === 'discover') {
      args[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

class UsageError extends Error {}

function readText(path, label) {
  if (!path) throw new UsageError(`缺少 ${label} 参数（--${label} <path>）`);
  const full = resolve(String(path));
  try {
    return { full, text: readFileSync(full, 'utf8') };
  } catch (err) {
    throw new UsageError(`读取 ${label} 失败：${full}（${err.message}）`);
  }
}

function loadSpec(path) {
  if (!path) return null;
  const { full, text } = readText(path, 'spec');
  try {
    return parseSpecText(text);
  } catch (err) {
    if (err instanceof SpecError) {
      throw new UsageError(`保留契约不合法：${err.message}`);
    }
    throw err;
  }
}

function output(text, args) {
  if (args.out) {
    const full = resolve(String(args.out));
    writeFileSync(full, `${text}\n`, 'utf8');
    if (!args.quiet) process.stderr.write(`已写入 ${full}\n`);
  } else if (!args.quiet) {
    process.stdout.write(`${text}\n`);
  }
}

function thresholds(args) {
  const t = {};
  if (args['survived-at'] !== undefined) {
    const v = Number(args['survived-at']);
    if (!Number.isFinite(v) || v <= 0 || v > 1) {
      throw new UsageError('--survived-at 必须是 0 到 1 之间的数');
    }
    t.survivedAt = v;
  }
  if (args['weakened-at'] !== undefined) {
    const v = Number(args['weakened-at']);
    if (!Number.isFinite(v) || v < 0 || v > 1) {
      throw new UsageError('--weakened-at 必须是 0 到 1 之间的数');
    }
    t.weakenedAt = v;
  }
  return t;
}

function discoverKinds(args) {
  if (!args['discover-kinds']) return undefined;
  const kinds = String(args['discover-kinds'])
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (kinds.length === 0) throw new UsageError('--discover-kinds 不能为空');
  return kinds;
}

function listJsonl(dir) {
  const out = [];
  const walk = (d) => {
    let entries;
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const name of entries.sort()) {
      const full = join(d, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full);
      else if (name.endsWith('.jsonl')) out.push(full);
    }
  };
  walk(resolve(dir));
  return out;
}

/**
 * 主流程。返回退出码。
 */
export function run(argv) {
  const args = parseArgs(argv);
  const command = args._[0];

  // 显式 --help 与"没给子命令"是两回事：
  // 前者是用户主动求助 → 退出码 0；后者是用法错误 → 退出码 2。
  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (!command) {
    process.stdout.write(USAGE);
    return 2;
  }

  try {
    switch (command) {
      case 'audit':
        return cmdAudit(args);
      case 'sweep':
        return cmdSweep(args);
      case 'spec-check':
        return cmdSpecCheck(args);
      case 'init-spec':
        return cmdInitSpec(args);
      case 'rules':
        return cmdRules(args);
      case 'baseline':
        return cmdBaseline(args);
      case 'gate':
        return cmdGate(args);
      case 'export-cases':
        return cmdExportCases(args);
      default:
        process.stderr.write(`未知子命令：${command}\n\n${USAGE}`);
        return 2;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`用法错误：${err.message}\n\n${USAGE}`);
      return 2;
    }
    throw err;
  }
}

function analyzeOne(file, spec, args) {
  const { text } = readText(file, 'log');
  const session = parseSessionLog(text);
  return analyzeSession(session, spec, {
    thresholds: thresholds(args),
    discover: Boolean(args.discover),
    discoverKinds: discoverKinds(args),
  });
}

function cmdAudit(args) {
  if (!args.log) throw new UsageError('audit 需要 --log <session.jsonl>');
  const spec = loadSpec(args.spec);
  const result = analyzeOne(String(args.log), spec, args);
  const format = args.format || 'text';

  if (format === 'json') output(renderJson(result), args);
  else if (format === 'markdown') output(renderMarkdown(result, { sourceName: basename(String(args.log)) }), args);
  else output(renderText(result, { sourceName: basename(String(args.log)) }), args);

  return decideExit(result, args);
}

function cmdSweep(args) {
  if (!args.dir) throw new UsageError('sweep 需要 --dir <dir>');
  const spec = loadSpec(args.spec);
  const files = listJsonl(String(args.dir));
  if (files.length === 0) {
    process.stderr.write(`目录里没有 .jsonl 文件：${resolve(String(args.dir))}\n`);
    return 2;
  }

  const results = [];
  const lines = [];
  for (const file of files) {
    const r = analyzeOne(file, spec, args);
    results.push(r);
    const bad = r.stats.errorIssues;
    const warn = r.stats.warnIssues;
    const mark = r.status === 'fail' ? '✗' : r.status === 'untrusted' ? '?' : r.status === 'degraded' ? '!' : '✓';
    lines.push(
      ` ${mark} ${basename(file).padEnd(38)} ${r.status.padEnd(9)} 错误 ${String(bad).padStart(2)} · 警告 ${String(warn).padStart(2)} · 净收益 ${r.accounting.summary.totalNetBenefit}`,
    );
  }

  const agg = aggregateSessions(results);
  lines.push('');
  lines.push(` 汇总 ${agg.sessions} 个会话 · 存活 ${agg.survival.successes}/${agg.survival.total}`);
  lines.push(` ${agg.accounting.note}`);

  if (args.format === 'json') {
    output(
      JSON.stringify(
        {
          sessions: results.map((r) => ({
            status: r.status,
            stats: r.stats,
            survival: r.survival.summary,
            accounting: r.accounting.summary,
            blame: r.blame,
          })),
          aggregate: agg,
        },
        null,
        2,
      ),
      args,
    );
  } else {
    output(lines.join('\n'), args);
  }

  const failOn = args['fail-on'] || 'error';
  if (failOn === 'none') return 0;
  const anyUntrusted = results.some((r) => !r.trustworthy);
  const anyError = results.some((r) => r.stats.errorIssues > 0);
  const anyWarn = results.some((r) => r.stats.warnIssues > 0);
  if (failOn === 'any' && (anyError || anyWarn)) return 1;
  if (anyError) return 1;
  if (anyUntrusted) return 3;
  return 0;
}

function cmdSpecCheck(args) {
  if (!args.spec) throw new UsageError('spec-check 需要 --spec <spec.json>');
  if (!args.log) throw new UsageError('spec-check 需要 --log <session.jsonl>');
  const spec = loadSpec(args.spec);
  const { text } = readText(args.log, 'log');
  const session = parseSessionLog(text);
  const corpus = session.events
    .filter((e) => e.kind !== 'compaction')
    .map((e) => e.text || '')
    .join('\n');

  const issues = validateSpecAgainstCorpus(spec, [corpus]);
  const lines = [];
  lines.push('── 保留契约回查 ' + '─'.repeat(52));
  lines.push(` 契约事实 ${spec.facts.length} 条`);
  if (issues.length === 0) {
    lines.push(' ✓ 契约里的每条规则都能在会话原文中找到依据');
  } else {
    for (const i of issues) {
      const mark = i.severity === 'warn' ? '!' : '·';
      lines.push(` ${mark} ${i.code} [${i.id}] ${i.message}`);
    }
  }
  output(lines.join('\n'), args);
  return issues.some((i) => i.severity === 'warn') ? 1 : 0;
}

function cmdInitSpec(args) {
  const text = JSON.stringify(SPEC_TEMPLATE, null, 2);
  output(text, args);
  return 0;
}

function cmdRules(args) {
  output(renderRules(args.format || 'text'), args);
  return 0;
}

/**
 * 生成基线快照。
 *
 * 基线里**不含时间戳参与比较**（决策 6）：快照文件的元数据可以有生成时间，
 * 但比较只看事实判定 —— 时间戳一变就报回归是荒谬的。
 */
function cmdBaseline(args) {
  if (!args.log) throw new UsageError('baseline 需要 --log <session.jsonl>');
  if (!args.spec) throw new UsageError('baseline 需要 --spec <spec.json>');
  if (!args.out) throw new UsageError('baseline 需要 --out <baseline.json>');
  const spec = loadSpec(args.spec);
  const result = analyzeOne(String(args.log), spec, args);
  const baseline = createBaseline(result, {
    spec,
    thresholds: thresholds(args),
    sourceName: basename(String(args.log)),
  });
  const text = JSON.stringify(baseline, null, 2);
  const full = resolve(String(args.out));
  writeFileSync(full, `${text}\n`, 'utf8');
  if (!args.quiet) {
    const s = baseline.stats;
    process.stderr.write(
      `已写入基线 ${full}（${s.factCount} 条事实：存活 ${s.survived} · 削弱 ${s.weakened} · 丢失 ${s.lost} · 反转 ${s.inverted}）\n`,
    );
  }
  // 基线本身不判定通过与否：它是快照，不是结论。
  // 但证据不可信时也不能拿它当基线 —— 否则下一次比较是在跟不可信的数据比。
  return result.trustworthy ? 0 : 3;
}

/**
 * 与基线比较，判定压缩保真度是否退化。
 */
function cmdGate(args) {
  if (!args.log) throw new UsageError('gate 需要 --log <session.jsonl>');
  if (!args.spec) throw new UsageError('gate 需要 --spec <spec.json>');
  if (!args.baseline) throw new UsageError('gate 需要 --baseline <baseline.json>');
  const spec = loadSpec(args.spec);

  let baseline;
  try {
    baseline = JSON.parse(readFileSync(resolve(String(args.baseline)), 'utf8'));
  } catch (err) {
    throw new UsageError(`读取基线失败：${args.baseline}（${err.message}）`);
  }

  const result = analyzeOne(String(args.log), spec, args);
  const comparison = compareToBaseline(baseline, result, {
    spec,
    thresholds: thresholds(args),
  });

  if (args.format === 'json') {
    output(
      JSON.stringify(
        {
          comparison,
          result: {
            status: result.status,
            trustworthy: result.trustworthy,
            stats: result.stats,
            survival: { summary: result.survival.summary, findings: result.survival.findings },
            blame: result.blame,
            accounting: result.accounting,
            integrity: result.integrity,
            issues: result.issues,
            recovery: result.recovery,
          },
        },
        null,
        2,
      ),
      args,
    );
  } else {
    output(renderGate(comparison, { sourceName: basename(String(args.log)) }), args);
  }

  return gateExitCode(comparison, { failOn: args['fail-on'] || 'regression' });
}

/**
 * 把丢失的约束导出成 promptregress 用例，形成闭环。
 */
function cmdExportCases(args) {
  if (!args.log) throw new UsageError('export-cases 需要 --log <session.jsonl>');
  if (!args.spec) throw new UsageError('export-cases 需要 --spec <spec.json>');
  const spec = loadSpec(args.spec);
  const result = analyzeOne(String(args.log), spec, args);
  const cases = exportCases(result, {
    includeWeakened: Boolean(args['include-weakened']),
    includeRecovered: Boolean(args['include-recovered']),
  });
  const text = JSON.stringify(cases, null, 2);
  if (args.out) {
    const full = resolve(String(args.out));
    writeFileSync(full, `${text}\n`, 'utf8');
    if (!args.quiet) {
      process.stderr.write(
        `已导出 ${cases.cases.length} 条用例到 ${full}（跳过 ${cases.meta.skippedCount} 条）\n`,
      );
      process.stderr.write(
        `下一步：promptregress run --cases ${full}\n`,
      );
    }
  } else {
    output(text, args);
  }
  return 0;
}

/**
 * 渲染门禁比较结果。
 */
function renderGate(comparison, opts = {}) {
  const lines = [];
  const name = opts.sourceName || 'session';
  const LABEL = {
    [GATE_VERDICTS.PASS]: 'PASS（没有退化）',
    [GATE_VERDICTS.REGRESSION]: 'REGRESSION（有退化）',
    [GATE_VERDICTS.STALE]: 'STALE（基线过期，无法比较）',
    [GATE_VERDICTS.UNTRUSTED]: 'UNTRUSTED（证据不可信，无法判定）',
    [GATE_VERDICTS.INSUFFICIENT]: 'INSUFFICIENT（没有可比对的事实）',
  };
  const VERDICT_LABEL = {
    survived: '存活',
    weakened: '削弱',
    lost: '丢失',
    inverted: '反转',
    'not-applicable': '不适用',
  };

  lines.push('═'.repeat(74));
  lines.push(' ctxretain · 压缩保真度回归门禁');
  lines.push('═'.repeat(74));
  lines.push(` 会话   ${name}`);
  lines.push(` 判定   ${LABEL[comparison.verdict] || comparison.verdict}`);
  lines.push(` 说明   ${comparison.reason}`);
  lines.push('');

  if (comparison.verdict === GATE_VERDICTS.REGRESSION) {
    lines.push('── 退化明细 ' + '─'.repeat(58));
    lines.push(` 事实           基线判定 → 当前判定`);
    for (const r of comparison.regressions) {
      lines.push(
        ` ${r.id.padEnd(14)} ${(VERDICT_LABEL[r.baselineVerdict] || r.baselineVerdict).padEnd(6)} → ${(VERDICT_LABEL[r.currentVerdict] || r.currentVerdict).padEnd(6)} ${r.reason}`,
      );
    }
    lines.push('');
  }

  if (comparison.verdict === GATE_VERDICTS.PASS && comparison.improvements?.length) {
    lines.push('── 改善明细 ' + '─'.repeat(58));
    for (const r of comparison.improvements) {
      lines.push(
        ` ${r.id.padEnd(14)} ${(VERDICT_LABEL[r.baselineVerdict] || r.baselineVerdict).padEnd(6)} → ${(VERDICT_LABEL[r.currentVerdict] || r.currentVerdict).padEnd(6)}`,
      );
    }
    lines.push('');
  }

  const c = comparison.counts;
  if (c) {
    lines.push('── 汇总 ' + '─'.repeat(62));
    lines.push(` 可比 ${c.compared} 条 · 退化 ${c.regressions} · 改善 ${c.improvements} · 未变 ${c.unchanged}`);
    if (c.added > 0) lines.push(` 新增事实 ${c.added} 条（不计入退化）`);
    if (c.removed > 0) lines.push(` 移除事实 ${c.removed} 条（不计入退化）`);
    lines.push('');
  }

  lines.push('═'.repeat(74));
  return lines.join('\n');
}

/**
 * 退出码判定。
 */
function decideExit(result, args) {
  const failOn = args['fail-on'] || 'error';
  if (failOn === 'none') return 0;
  if (!result.trustworthy) return 3;
  if (failOn === 'any') {
    return result.stats.errorIssues + result.stats.warnIssues > 0 ? 1 : 0;
  }
  return result.stats.errorIssues > 0 ? 1 : 0;
}

const invokedDirectly = process.argv[1] && process.argv[1].endsWith('cli.mjs');
if (invokedDirectly) {
  process.exitCode = run(process.argv.slice(2));
}

export { USAGE };
