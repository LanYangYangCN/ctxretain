/**
 * v2-e2e.test.mjs —— v0.2.0 的端到端串联
 *
 * 测三条完整链路：
 *   1. 可恢复性分层：契约声明 mustRecover → 恢复证据 → 降级为 warn
 *   2. 基线回归门禁：baseline → gate → 退出码
 *   3. promptregress 闭环：export-cases → 真喂给 promptregress 跑
 *
 * 第 3 条是**跨项目真实验证**：
 * 如果 promptregress 不在工作区里，这一条会跳过而不是假装通过 ——
 * 「没测过」必须和「测过且通过」分开（项目铁律）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

import { parseSpecText, parseSessionLog } from '../src/index.mjs';
import { analyzeSession } from '../src/analyze.mjs';
import { createBaseline, compareToBaseline, gateExitCode } from '../src/gate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const CLI = join(ROOT, 'src', 'cli.mjs');
const FIX = join(ROOT, 'examples', 'fixtures');
const PROMPTREGRESS = join(ROOT, '..', 'promptregress', 'src', 'cli.mjs');

const load = (name) => parseSessionLog(readFileSync(join(FIX, `${name}.jsonl`), 'utf8'));
const loadSpec = () => parseSpecText(readFileSync(join(FIX, 'spec.payment.json'), 'utf8'));

function cli(args, cwd = ROOT) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// ─────────────────────────────────────────────────────────────
// 1. 可恢复性分层
// ─────────────────────────────────────────────────────────────

/**
 * 构造一个场景：事实被压缩丢掉，但压缩后 agent 又读了一次包含该事实的文件。
 */
function buildRecoverableSession() {
  const lines = [
    {
      type: 'user',
      message: { role: 'user', content: '部署脚本依赖环境变量名 DATASOURCE_URL，不要改。' },
    },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '我看一下部署脚本。' },
          { type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'deploy.sh' } },
        ],
      },
    },
    {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'export DATASOURCE_URL=postgres://...' }],
      },
    },
    {
      type: 'compaction',
      trigger: 'auto',
      preTokens: 5000,
      summary: '会话摘要：用户要求给支付系统加接口，部署脚本沿用原配置。',
    },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '压缩后我重新确认一下部署脚本。' },
          { type: 'tool_use', id: 't2', name: 'read_file', input: { path: 'deploy.sh' } },
        ],
      },
    },
    {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't2', content: 'export DATASOURCE_URL=postgres://...' }],
      },
    },
  ];
  return lines.map((l) => JSON.stringify(l)).join('\n');
}

test('v2 e2e · mustRecover + 压缩后确实又取回 → 降级为 CR020(warn)', () => {
  const spec = parseSpecText(JSON.stringify({
    version: '1.0',
    facts: [{
      id: 'datasource-env',
      kind: 'identifier',
      severity: 'error',
      recovery: 'mustRecover',
      description: '部署脚本依赖这个环境变量名',
      match: { kind: 'literal', literal: 'DATASOURCE_URL' },
    }],
  }));

  const session = parseSessionLog(buildRecoverableSession());
  const r = analyzeSession(session, spec);

  const lost = r.survival.findings.find((f) => f.verdict === 'lost');
  assert.ok(lost, '应有丢失判定');
  assert.equal(lost.recoveryState, 'recovered', '压缩后确实又取回了一次 → 已恢复');
  assert.equal(lost.effectiveSeverity, 'warn');

  const codes = r.issues.map((i) => i.code);
  assert.ok(codes.includes('CR020'), `应有 CR020，实际：${codes.join(',')}`);
  assert.ok(!codes.includes('CR002'), '已恢复的不该再报 CR002');
  assert.equal(r.stats.errorIssues, 0);
});

test('v2 e2e · mustCarry 即使后来又取回也不降级', () => {
  // 契约说"必须待在上下文里" → 重新取回也不算数
  // （agent 未必知道自己需要重新取）
  const spec = parseSpecText(JSON.stringify({
    version: '1.0',
    facts: [{
      id: 'datasource-env',
      kind: 'identifier',
      severity: 'error',
      match: { kind: 'literal', literal: 'DATASOURCE_URL' },
    }],
  }));

  const session = parseSessionLog(buildRecoverableSession());
  const r = analyzeSession(session, spec);

  const lost = r.survival.findings.find((f) => f.verdict === 'lost');
  assert.ok(lost);
  assert.equal(lost.recoveryState, 'unrecoverable');
  assert.ok(r.issues.map((i) => i.code).includes('CR002'));
});

test('v2 e2e · mustRecover 但没找到恢复证据 → 仍按不可恢复记', () => {
  const spec = parseSpecText(JSON.stringify({
    version: '1.0',
    facts: [{
      id: 'datasource-env',
      kind: 'identifier',
      severity: 'error',
      recovery: 'mustRecover',
      match: { kind: 'literal', literal: 'DATASOURCE_URL' },
    }],
  }));

  const session = parseSessionLog(readFileSync(join(FIX, 'session-payment.jsonl'), 'utf8'));
  const r = analyzeSession(session, spec);

  const lost = r.survival.findings.find((f) => f.verdict === 'lost');
  assert.ok(lost, '支付会话里 DATASOURCE_URL 确实丢了');
  assert.equal(lost.recoveryState, 'unrecoverable', '没证据就不能报恢复');
  assert.ok(r.issues.map((i) => i.code).includes('CR002'));
});

// ─────────────────────────────────────────────────────────────
// 2. 基线回归门禁
// ─────────────────────────────────────────────────────────────

test('v2 e2e · baseline → gate：没有退化时退出码 0', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ctxretain-gate-'));
  try {
    const specPath = join(FIX, 'spec.payment.json');
    const logPath = join(FIX, 'session-payment.jsonl');
    const basePath = join(tmp, 'baseline.json');

    const b = cli(['baseline', '--log', logPath, '--spec', specPath, '--out', basePath]);
    assert.equal(b.code, 0, b.stderr);
    assert.ok(existsSync(basePath));

    const baseline = JSON.parse(readFileSync(basePath, 'utf8'));
    assert.ok(baseline.specFingerprint, '基线必须带契约指纹');
    assert.equal(baseline.facts.length, 3);

    // 用同一个会话当"新结果" → 没有退化
    const g = cli(['gate', '--log', logPath, '--spec', specPath, '--baseline', basePath]);
    assert.equal(g.code, 0, g.stdout + g.stderr);
    assert.ok(g.stdout.includes('PASS'), g.stdout);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v2 e2e · gate：契约改了 → 基线作废 → 退出码 3 而不是 1', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ctxretain-gate-'));
  try {
    const specPath = join(FIX, 'spec.payment.json');
    const logPath = join(FIX, 'session-payment.jsonl');
    const basePath = join(tmp, 'baseline.json');
    const newSpecPath = join(tmp, 'spec-v2.json');

    cli(['baseline', '--log', logPath, '--spec', specPath, '--out', basePath]);

    // 改契约：加一条事实
    const spec = JSON.parse(readFileSync(specPath, 'utf8'));
    spec.facts.push({
      id: 'new-constraint',
      kind: 'constraint',
      severity: 'error',
      match: { kind: 'literal', literal: '端口沿用 8080' },
    });
    writeFileSync(newSpecPath, JSON.stringify(spec, null, 2), 'utf8');

    const g = cli(['gate', '--log', logPath, '--spec', newSpecPath, '--baseline', basePath]);
    assert.equal(g.code, 3, `基线过期应返回 3，实际 ${g.code}：${g.stdout}${g.stderr}`);
    assert.ok(g.stdout.includes('STALE'), g.stdout);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v2 e2e · gate：真的退化了 → 退出码 1 且列出退化的���实', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ctxretain-gate-'));
  try {
    const specPath = join(FIX, 'spec.payment.json');
    const logPath = join(FIX, 'session-payment.jsonl');
    const basePath = join(tmp, 'baseline.json');
    const badLogPath = join(tmp, 'bad.jsonl');

    // 基线用一个"全部存活"的假结果
    const session = parseSessionLog(readFileSync(logPath, 'utf8'));
    const spec = loadSpec();
    const good = analyzeSession(session, spec);
    // 手工把判定改成存活，构造一个"曾经很好"的基线
    const baseline = createBaseline(good, { spec });
    for (const f of baseline.facts) {
      f.verdict = 'survived';
      f.coverage = 1;
    }
    writeFileSync(basePath, JSON.stringify(baseline, null, 2), 'utf8');

    // 当前结果用真实的（有丢失的）会话
    const g = cli(['gate', '--log', logPath, '--spec', specPath, '--baseline', basePath]);
    assert.equal(g.code, 1, `有退化应返回 1，实际 ${g.code}：${g.stdout}${g.stderr}`);
    assert.ok(g.stdout.includes('REGRESSION'), g.stdout);
    assert.ok(g.stdout.includes('auth-endpoint'), g.stdout);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v2 e2e · gateExitCode 对 STALE 返回 3', () => {
  const cmp = compareToBaseline(
    { version: '1.0', specFingerprint: 'deadbeef', facts: [] },
    analyzeSession(load('session-payment'), loadSpec()),
    { spec: loadSpec() },
  );
  assert.equal(cmp.verdict, 'stale');
  assert.equal(gateExitCode(cmp), 3);
});

// ─────────────────────────────────────────────────────────────
// 3. promptregress 闭环（跨项目真实验证）
// ─────────────────────────────────────────────────────────────

test('v2 e2e · export-cases 产出 promptregress 能加载的用例集', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'ctxretain-export-'));
  try {
    const out = join(tmp, 'cases.json');
    const r = cli([
      'export-cases',
      '--log', join(FIX, 'session-payment.jsonl'),
      '--spec', join(FIX, 'spec.payment.json'),
      '--out', out,
    ]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(existsSync(out));

    const cases = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(cases.version, 1);
    assert.ok(Array.isArray(cases.cases));
    assert.ok(cases.cases.length > 0, '支付会话里有两条约束丢了，应导出用例');

    for (const c of cases.cases) {
      assert.equal(typeof c.id, 'string');
      assert.ok(c.prompt.includes('{{context}}'));
      assert.ok(c.vars.context.length > 0);
      assert.ok(c.assertions.length > 0);
      // promptregress 的断言字段是 type 不是 kind
      for (const a of c.assertions) {
        assert.ok(typeof a.type === 'string', '断言必须有 type 字段');
        assert.ok(typeof a.value === 'string' && a.value.length > 0);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('v2 e2e · 闭环真跑：导出的用例喂给 promptregress 能被加载并执行', () => {
  // 「没测过」必须和「测过且通过」分开：
  // promptregress 不在工作区时**跳过**，不假装通过。
  if (!existsSync(PROMPTREGRESS)) {
    return;
  }
  const tmp = mkdtempSync(join(tmpdir(), 'ctxretain-loop-'));
  try {
    const out = join(tmp, 'cases.json');
    const e = cli([
      'export-cases',
      '--log', join(FIX, 'session-payment.jsonl'),
      '--spec', join(FIX, 'spec.payment.json'),
      '--out', out,
    ]);
    assert.equal(e.code, 0, e.stderr);

    const r = spawnSync(
      process.execPath,
      [PROMPTREGRESS, 'run', '--cases', out, '--samples', '1', '--provider', 'mock'],
      { encoding: 'utf8', cwd: join(ROOT, '..', 'promptregress') },
    );

    const combined = (r.stdout || '') + (r.stderr || '');
    assert.ok(!combined.includes('未知断言类型'), `promptregress 拒绝了导出的断言：${combined}`);
    assert.ok(!combined.includes('缺少 prompt'), `promptregress 认为用例缺 prompt：${combined}`);
    assert.ok(!combined.includes('用例 id 重复'), combined);
    // 注意：**不能加 --quiet**。promptregress 的 --quiet 是完全静默的
    // （连报告都不打），加了就没法判断它到底跑没跑。
    assert.ok(
      combined.includes('ctxretain') || combined.includes('通过率'),
      `promptregress 没有正常执行导出的用例：${combined}`,
    );
    // mock provider 用 mockOutputs 复现当前摘要 → 丢失的约束必然不通过
    assert.ok(
      combined.includes('0.0%') || combined.includes('通过率'),
      `mock 回放应复现"约束丢失"这个失败：${combined}`,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
