/**
 * report.mjs —— 报告渲染（核心模块）
 *
 * 三种格式：text（终端）、markdown（贴 PR / 存档）、json（给 CI 解析）。
 *
 * 渲染原则：
 *   1. 先给结论（状态 + 一句话），再给证据；
 *   2. 证据层不可信时，行为层结论必须显式标「低置信」，不能装作没事；
 *   3. 净收益为负必须显式说「净亏」—— 这是本工具最想让人看到的一句话。
 */

import { VERDICTS } from './survival.mjs';
import { RULES } from './analyze.mjs';
import { INTEGRITY_RULES } from './integrity.mjs';

const LINE = '─';
const WIDTH = 74;

const VERDICT_MARK = {
  [VERDICTS.SURVIVED]: '✓',
  [VERDICTS.WEAKENED]: '~',
  [VERDICTS.LOST]: '✗',
  [VERDICTS.INVERTED]: '!',
  [VERDICTS.NOT_APPLICABLE]: '·',
};

const VERDICT_LABEL = {
  [VERDICTS.SURVIVED]: '存活',
  [VERDICTS.WEAKENED]: '削弱',
  [VERDICTS.LOST]: '丢失',
  [VERDICTS.INVERTED]: '反转',
  [VERDICTS.NOT_APPLICABLE]: '不适用',
};

/**
 * 可恢复性标记（v0.2.0）。
 *
 * 与四态判定分开显示：四态说的是"内容还在不在"，
 * 可恢复性说的是"内容不在了之后还能不能救回来"。两件事不能混成一个符号。
 */
const RECOVERY_MARK = {
  unrecoverable: '✗',
  recovered: '↺',
  'not-applicable': '·',
};

const RECOVERY_LABEL = {
  unrecoverable: '不可恢复',
  recovered: '已恢复',
  'not-applicable': '',
};

const STATUS_LABEL = {
  pass: 'PASS',
  degraded: 'DEGRADED',
  fail: 'FAIL',
  untrusted: 'UNTRUSTED（证据不可信）',
};

function pad(text, width) {
  const s = String(text);
  // 中文按 2 个宽度算
  let w = 0;
  for (const ch of s) {
    w += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch)
      ? 2
      : 1;
  }
  return s + ' '.repeat(Math.max(0, width - w));
}

function section(title) {
  return `── ${title} ${LINE.repeat(Math.max(0, WIDTH - displayWidth(title) - 4))}`;
}

function displayWidth(text) {
  let w = 0;
  for (const ch of String(text)) {
    w += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1;
  }
  return w;
}

/**
 * 渲染文本报告。
 * @param {object} result analyzeSession 的结果
 * @param {object} [opts] { sourceName, showFindings }
 */
export function renderText(result, opts = {}) {
  const lines = [];
  const name = opts.sourceName || 'session';

  lines.push('═'.repeat(WIDTH));
  lines.push(' ctxretain · 上下文压缩保真度审计');
  lines.push('═'.repeat(WIDTH));
  lines.push(` 会话   ${name}`);
  lines.push(` 状态   ${STATUS_LABEL[result.status] || result.status}`);
  lines.push(
    ` 事实   ${result.factCount} 条（声明 ${result.declaredFactCount} / 启发式 ${result.heuristicFactCount}）`,
  );
  lines.push(
    ` 规模   压缩 ${result.stats.compactionCount} 次 · 工具调用 ${result.stats.toolCallCount} 次 · 轮次 ${result.stats.turnCount}`,
  );
  lines.push('');

  // ── 证据层 ──
  lines.push(section('证据层 · 日志完整性'));
  if (result.integrity.issues.length === 0) {
    lines.push(' ✓ 未发现问题，日志可作为结论依据');
  } else {
    for (const i of result.integrity.issues) {
      const mark = i.severity === 'error' ? '✗' : '!';
      lines.push(` ${mark} ${i.code} ${i.title}`);
      lines.push(`     ${i.detail}`);
    }
    if (!result.trustworthy) {
      lines.push('');
      lines.push(' ⚠ 证据层不可信：以下行为层结论为低置信，不能据此下判断');
    }
  }
  lines.push('');

  // ── 生存判定 ──
  lines.push(section('生存判定'));
  const findings = result.survival.findings || [];
  const compactions = result.accounting.perCompaction || [];
  if (findings.length === 0) {
    lines.push(' （没有可比对的事实；用 --discover 可开启启发式发现）');
  } else {
    const factIds = [...new Set(findings.map((f) => f.factId))];
    const header = ` ${pad('事实', 26)}${compactions
      .map((c) => pad(`压缩#${c.compactionIndex + 1}`, 12))
      .join('')}判定`;
    lines.push(header);
    for (const fid of factIds) {
      const row = findings.filter((f) => f.factId === fid);
      const cells = compactions.map((c) => {
        const f = row.find((x) => x.compactionIndex === c.compactionIndex);
        const v = f ? f.verdict : VERDICTS.NOT_APPLICABLE;
        return pad(`${VERDICT_MARK[v]} ${VERDICT_LABEL[v]}`, 12);
      });
      const worst = row.reduce(
        (acc, f) => Math.max(acc, verdictRank(f.verdict)),
        0,
      );
      const worstVerdict = Object.keys(VERDICT_MARK).find(
        (k) => verdictRank(k) === worst,
      );
      lines.push(` ${pad(fid, 26)}${cells.join('')}${VERDICT_LABEL[worstVerdict] || ''}`);
    }
  }
  lines.push('');

  // ── 归因 ──
  lines.push(section('归因 · 谁弄丢的'));
  const blame = (result.blame || []).filter((b) => b.verdict !== VERDICTS.SURVIVED);
  if (blame.length === 0) {
    lines.push(' ✓ 没有事实被削弱或丢失');
  } else {
    for (const b of blame) {
      const rule =
        b.verdict === VERDICTS.INVERTED ? RULES.CR001 : b.verdict === VERDICTS.LOST ? RULES.CR002 : RULES.CR003;
      const c = compactions.find((x) => x.compactionIndex === b.compactionIndex);
      const where = c
        ? `第 ${c.compactionIndex + 1} 次压缩（turn ${c.turn}，trigger=${c.trigger}）`
        : '未知压缩点';
      lines.push(` ${VERDICT_MARK[b.verdict]} ${rule.code} ${b.factId} — ${VERDICT_LABEL[b.verdict]} @ ${where}`);
      lines.push(`     ${b.reason}`);
      // v0.2.0：可恢复性。
      // 只在"丢了"的时候才显示 —— 存活/削弱不需要谈恢复。
      if (b.verdict === VERDICTS.LOST) {
        const mark = RECOVERY_MARK[b.recoveryState] || '·';
        const label = RECOVERY_LABEL[b.recoveryState] || '';
        const mode = b.recoveryMode === 'mustRecover' ? '契约 mustRecover' : '契约 mustCarry';
        if (b.recoveryState === 'recovered') {
          lines.push(`     ${mark} 可恢复性：${label} —— ${mode}，压缩后确实又取回了一次，真实代价是 token 与时间`);
        } else {
          lines.push(`     ${mark} 可恢复性：${label} —— ${mode}，没找到恢复证据，按不可恢复记`);
        }
      }
      if (b.resurfaced) {
        lines.push('     注意：该事实在后续压缩后又"出现"了，疑似摘要幻觉或同形巧合');
      }
      if (b.chain.length > 1) {
        const trail = b.chain
          .map((x) => `#${x.compactionIndex + 1}:${VERDICT_LABEL[x.verdict]}`)
          .join(' → ');
        lines.push(`     轨迹 ${trail}`);
      }
    }
  }
  // 核算类问题（净亏 / 陈旧重取）不归属到某条事实，但要同样给出规则码，
  // 否则 issue 里有 CR004/CR005、终端报告里却查不到规则号，两边对不上。
  const accountingIssues = (result.issues || []).filter(
    (i) => i.code === 'CR004' || i.code === 'CR005',
  );
  for (const i of accountingIssues) {
    lines.push(` ✗ ${i.code} — ${i.title}`);
    lines.push(`     ${i.detail}`);
  }
  lines.push('');

  // ── 净收益 ──
  lines.push(section('净收益核算（直接省 − 重取罚）'));
  if (compactions.length === 0) {
    lines.push(' （本次会话没有压缩事件）');
  } else {
    lines.push(
      ` ${pad('压缩', 8)}${pad('直接省', 12)}${pad('重取罚', 12)}${pad('净收益', 12)}判定`,
    );
    for (const c of compactions) {
      const mark = c.verdict === 'positive' ? '✓' : c.verdict === 'negative' ? '✗' : '·';
      const label = c.verdict === 'positive' ? '净赚' : c.verdict === 'negative' ? '净亏' : '打平';
      lines.push(
        ` ${pad(`#${c.compactionIndex + 1}`, 8)}${pad(c.directSaving, 12)}${pad(c.penalty, 12)}${pad(
          c.netBenefit >= 0 ? `+${c.netBenefit}` : String(c.netBenefit),
          12,
        )}${mark} ${label}`,
      );
    }
    lines.push('');
    const s = result.accounting.summary;
    lines.push(
      ` 合计  直接省 ${s.totalDirectSaving} · 重取罚 ${s.totalRefetchPenalty} · 净 ${
        s.totalNetBenefit >= 0 ? '+' : ''
      }${s.totalNetBenefit} token`,
    );
    lines.push(
      `       陈旧重取 ${s.staleRefetchCount} 次 · 刷新重取 ${s.refreshRefetchCount} 次`,
    );
    if (s.negativeCompactions > 0) {
      lines.push(` ⚠ 有 ${s.negativeCompactions} 次压缩是净亏的 —— 省下的 token 不够赔重复获取的`);
    }
  }
  lines.push('');

  // ── 汇总 ──
  const sum = result.survival.summary;
  lines.push(section('汇总'));
  lines.push(
    ` 存活 ${sum.counts.survived} · 削弱 ${sum.counts.weakened} · 丢失 ${sum.counts.lost} · 反转 ${sum.counts.inverted}`,
  );
  if (sum.applicable > 0) {
    lines.push(` 可比对判定 ${sum.applicable} 条，完整存活率 ${(sum.survivalRate * 100).toFixed(1)}%`);
  }
  // v0.2.0：可恢复性汇总
  const rec = result.recovery?.summary;
  if (rec && rec.applicable > 0) {
    lines.push(
      ` 恢复   已恢复 ${rec.recoveredCount} · 不可恢复 ${rec.unrecoverableCount}（丢失类判定共 ${rec.applicable} 条）`,
    );
  }
  lines.push(` 问题 ${result.stats.errorIssues} 个 error · ${result.stats.warnIssues} 个 warn`);
  lines.push('═'.repeat(WIDTH));

  return lines.join('\n');
}

function verdictRank(v) {
  if (v === VERDICTS.INVERTED) return 4;
  if (v === VERDICTS.LOST) return 3;
  if (v === VERDICTS.WEAKENED) return 2;
  if (v === VERDICTS.SURVIVED) return 1;
  return 0;
}

/**
 * 渲染 Markdown 报告（适合贴 PR / 存档）。
 */
export function renderMarkdown(result, opts = {}) {
  const lines = [];
  const name = opts.sourceName || 'session';

  lines.push('# 上下文压缩保真度审计');
  lines.push('');
  lines.push(`- 会话：\`${name}\``);
  lines.push(`- 状态：**${STATUS_LABEL[result.status] || result.status}**`);
  lines.push(`- 事实：${result.factCount} 条（声明 ${result.declaredFactCount} / 启发式 ${result.heuristicFactCount}）`);
  lines.push(`- 压缩：${result.stats.compactionCount} 次 · 工具调用 ${result.stats.toolCallCount} 次`);
  lines.push('');

  lines.push('## 证据层');
  lines.push('');
  if (result.integrity.issues.length === 0) {
    lines.push('✅ 未发现完整性问题');
  } else {
    lines.push('| 规则 | 级别 | 说明 |');
    lines.push('|---|---|---|');
    for (const i of result.integrity.issues) {
      lines.push(`| ${i.code} | ${i.severity} | ${i.detail} |`);
    }
  }
  lines.push('');

  lines.push('## 归因');
  lines.push('');
  const blame = (result.blame || []).filter((b) => b.verdict !== VERDICTS.SURVIVED);
  if (blame.length === 0) {
    lines.push('✅ 没有受控事实被削弱或丢失');
  } else {
    lines.push('| 事实 | 判定 | 可恢复性 | 压缩点 | 原因 |');
    lines.push('|---|---|---|---|---|');
    for (const b of blame) {
      const rec =
        b.verdict === VERDICTS.LOST
          ? RECOVERY_LABEL[b.recoveryState] || '—'
          : '—';
      lines.push(
        `| \`${b.factId}\` | ${VERDICT_LABEL[b.verdict]} | ${rec} | ${
          b.compactionIndex === null ? '—' : `#${b.compactionIndex + 1}`
        } | ${b.reason} |`,
      );
    }
  }
  const accountingIssues = (result.issues || []).filter(
    (i) => i.code === 'CR004' || i.code === 'CR005',
  );
  if (accountingIssues.length > 0) {
    lines.push('');
    lines.push('| 规则 | 说明 |');
    lines.push('|---|---|');
    for (const i of accountingIssues) {
      lines.push(`| ${i.code} ${i.title} | ${i.detail} |`);
    }
  }
  lines.push('');

  lines.push('## 净收益');
  lines.push('');
  const comps = result.accounting.perCompaction || [];
  if (comps.length === 0) {
    lines.push('_本次会话没有压缩事件_');
  } else {
    lines.push('| 压缩 | 直接省 | 重取罚 | 净收益 | 判定 |');
    lines.push('|---|---|---|---|---|');
    for (const c of comps) {
      lines.push(
        `| #${c.compactionIndex + 1} | ${c.directSaving} | ${c.penalty} | ${
          c.netBenefit >= 0 ? '+' : ''
        }${c.netBenefit} | ${c.verdict === 'positive' ? '净赚' : c.verdict === 'negative' ? '净亏' : '打平'} |`,
      );
    }
    const s = result.accounting.summary;
    lines.push('');
    lines.push(
      `**合计**：直接省 ${s.totalDirectSaving}，重取罚 ${s.totalRefetchPenalty}，净 ${
        s.totalNetBenefit >= 0 ? '+' : ''
      }${s.totalNetBenefit} token`,
    );
  }
  lines.push('');

  const sum = result.survival.summary;
  lines.push('## 汇总');
  lines.push('');
  lines.push(
    `- 存活 ${sum.counts.survived} · 削弱 ${sum.counts.weakened} · 丢失 ${sum.counts.lost} · 反转 ${sum.counts.inverted}`,
  );
  lines.push(`- error ${result.stats.errorIssues} 个 · warn ${result.stats.warnIssues} 个`);

  return lines.join('\n');
}

/**
 * 渲染 JSON（CI 消费）。
 */
export function renderJson(result) {
  return JSON.stringify(
    {
      status: result.status,
      trustworthy: result.trustworthy,
      stats: result.stats,
      survival: {
        summary: result.survival.summary,
        findings: result.survival.findings,
      },
      blame: result.blame,
      accounting: result.accounting,
      integrity: result.integrity,
      issues: result.issues,
      recovery: result.recovery,
    },
    null,
    2,
  );
}

/**
 * 规则表（给 `ctxretain rules` 子命令用）。
 */
export function renderRules(format = 'text') {
  if (format === 'json') {
    return JSON.stringify({ behavior: RULES, integrity: INTEGRITY_RULES }, null, 2);
  }
  const lines = [];
  lines.push('── 行为层规则 ' + LINE.repeat(51));
  lines.push(' 规则   级别       含义');
  for (const [code, meta] of Object.entries(RULES)) {
    lines.push(` ${code.padEnd(6)} ${meta.severity.padEnd(9)} ${meta.title}`);
  }
  lines.push('');
  lines.push('── 证据层规则 ' + LINE.repeat(51));
  lines.push(' 规则   级别       含义');
  for (const [code, meta] of Object.entries(INTEGRITY_RULES)) {
    lines.push(` ${code.padEnd(6)} ${meta.severity.padEnd(9)} ${meta.title}`);
  }
  return lines.join('\n');
}
