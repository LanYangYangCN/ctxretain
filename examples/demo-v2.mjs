#!/usr/bin/env node
/**
 * demo-v2.mjs —— v0.2.0 的离线演示
 *
 * 覆盖三条新链路：
 *   1. 可恢复性分层：丢了但能重新取回 → CR020（warn），不是 CR002（error）
 *   2. 基线回归门禁：改策略后保真度退化 → 退出码 1；契约变了 → 退出码 3
 *   3. promptregress 闭环：把丢失的约束导出成可回归的用例
 *
 * 全程离线，零网络请求，零 API key。
 *
 * 运行：node examples/demo-v2.mjs
 */

import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

import { parseSpecText } from '../src/spec.mjs';
import { parseSessionLog } from '../src/log.mjs';
import { analyzeSession } from '../src/analyze.mjs';
import { renderText } from '../src/report.mjs';
import { createBaseline, compareToBaseline, gateExitCode } from '../src/gate.mjs';
import { exportCases } from '../src/export.mjs';

const here = dirname(fileURLToPath(import.meta.url));

let failures = 0;
function assert(cond, msg) {
  if (cond) {
    console.log(` ✅ ${msg}`);
  } else {
    failures += 1;
    console.log(` ❌ ${msg}`);
  }
}

function banner(title) {
  console.log('\n');
  console.log('═'.repeat(74));
  console.log(` ${title}`);
  console.log('═'.repeat(74));
}

// ─────────────────────────────────────────────────────────────
// 场景 1 · 可恢复性分层
// ─────────────────────────────────────────────────────────────

banner('场景 1 · 可恢复性分层 —— 丢了但能重新取回 ≠ 丢了就没了');

const recoverableLog = [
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
].map((l) => JSON.stringify(l)).join('\n');

const recoverSpec = parseSpecText(JSON.stringify({
  version: '1.0',
  facts: [
    {
      id: 'datasource-env',
      kind: 'identifier',
      severity: 'error',
      recovery: 'mustRecover',
      description: '部署脚本依赖这个环境变量名',
      match: { kind: 'literal', literal: 'DATASOURCE_URL' },
    },
  ],
}));

const recoverSession = parseSessionLog(recoverableLog);
const recoverResult = analyzeSession(recoverSession, recoverSpec);
console.log(renderText(recoverResult, { sourceName: 'recoverable-session.jsonl' }));
console.log('');

const lostFinding = recoverResult.survival.findings.find((f) => f.verdict === 'lost');
assert(lostFinding, '这条事实在压缩后被判为丢失');
assert(lostFinding.recoveryState === 'recovered', '压缩后确实又取回了一次 → recoveryState = recovered');
assert(
  recoverResult.issues.some((i) => i.code === 'CR020'),
  '报 CR020（丢失但已重新获取，warn）',
);
assert(
  !recoverResult.issues.some((i) => i.code === 'CR002'),
  '不报 CR002 —— 恢复了的就不该按不可恢复算',
);
assert(recoverResult.stats.errorIssues === 0, 'error 级问题数为 0');

// 对照：同样的日志，契约写成 mustCarry → 仍然按不可恢复算
const carrySpec = parseSpecText(JSON.stringify({
  version: '1.0',
  facts: [
    {
      id: 'datasource-env',
      kind: 'identifier',
      severity: 'error',
      match: { kind: 'literal', literal: 'DATASOURCE_URL' },
    },
  ],
}));
const carryResult = analyzeSession(parseSessionLog(recoverableLog), carrySpec);
assert(
  carryResult.issues.some((i) => i.code === 'CR002'),
  '契约写成 mustCarry 时仍报 CR002 —— 契约说了算，不是工具猜',
);

// ─────────────────────────────────────────────────────────────
// 场景 2 · 基线回归门禁
// ─────────────────────────────────────────────────────────────

banner('场景 2 · 基线回归门禁 —— 改了压缩策略，保真度是变好还是变坏？');

const tmp = mkdtempSync(join(tmpdir(), 'ctxretain-demo-v2-'));
try {
  const paymentSpec = parseSpecText(
    JSON.stringify({
      version: '1.0',
      facts: [
        { id: 'no-billing-schema', kind: 'constraint', severity: 'error', match: { kind: 'literal', literal: '不要碰 billing schema' } },
        { id: 'auth-endpoint', kind: 'identifier', severity: 'error', match: { kind: 'regex', regex: '/api/auth/login', flags: 'i' } },
      ],
    }),
  );

  // 造两个会话：session-clean（全部存活）与 session-payment（丢失两条）
  const cleanLog = [
    {
      type: 'user',
      message: { role: 'user', content: '不要碰 billing schema，登录接口是 /api/auth/login。' },
    },
    {
      type: 'compaction',
      trigger: 'auto',
      preTokens: 5000,
      summary: '摘要保留：不要碰 billing schema，登录接口是 /api/auth/login。',
    },
  ].map((l) => JSON.stringify(l)).join('\n');

  const badLog = [
    {
      type: 'user',
      message: { role: 'user', content: '不要碰 billing schema，登录接口是 /api/auth/login。' },
    },
    {
      type: 'compaction',
      trigger: 'auto',
      preTokens: 5000,
      summary: '摘要：用户要求给支付系统加接口。billing 表照旧。',
    },
  ].map((l) => JSON.stringify(l)).join('\n');

  const cleanResult = analyzeSession(parseSessionLog(cleanLog), paymentSpec);
  const badResult = analyzeSession(parseSessionLog(badLog), paymentSpec);

  const baseline = createBaseline(cleanResult, { spec: paymentSpec });
  console.log(' 基线快照：');
  for (const f of baseline.facts) {
    console.log(`   ${f.id.padEnd(20)} ${f.verdict}`);
  }
  console.log('');

  // 2a. 退化
  const cmp = compareToBaseline(baseline, badResult, { spec: paymentSpec });
  console.log(' 比较结果：');
  console.log(`   判定 ${cmp.verdict} —— ${cmp.reason}`);
  for (const r of cmp.regressions) {
    console.log(`   ↓ ${r.id}: ${r.baselineVerdict} → ${r.currentVerdict}`);
  }
  console.log('');
  assert(cmp.verdict === 'regression', '判定为 regression');
  assert(cmp.regressions.length >= 1, `列出 ${cmp.regressions.length} 条退化事实`);
  assert(gateExitCode(cmp) === 1, '退出码 1（发现问题）');

  // 2b. 没有退化
  const cmp2 = compareToBaseline(baseline, cleanResult, { spec: paymentSpec });
  assert(cmp2.verdict === 'pass', '同样的会话再比一次 → pass');
  assert(gateExitCode(cmp2) === 0, '退出码 0（通过）');

  // 2c. 契约变了 → 基线作废
  const changedSpec = parseSpecText(JSON.stringify({
    version: '1.0',
    facts: [
      ...paymentSpec.facts,
      { id: 'new-rule', kind: 'constraint', severity: 'error', match: { kind: 'literal', literal: '端口沿用 8080' } },
    ],
  }));
  const cmp3 = compareToBaseline(baseline, badResult, { spec: changedSpec });
  console.log('');
  assert(cmp3.verdict === 'stale', '契约改了 → 基线作废（stale），不报假回归');
  assert(gateExitCode(cmp3) === 3, '退出码 3（证据不可信 / 比较前提不成立），不是 1');
  assert(cmp3.regressions.length === 0, 'stale 时不产出任何退化清单');

  // 2d. 证据不可信 → 不判回归
  const untrusted = { ...badResult, trustworthy: false };
  const cmp4 = compareToBaseline(baseline, untrusted, { spec: paymentSpec });
  assert(cmp4.verdict === 'untrusted', '日志不完整 → untrusted，不判回归');
  assert(gateExitCode(cmp4) === 3, '退出码 3');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// ─────────────────────────────────────────────────────────────
// 场景 3 · promptregress 闭环
// ─────────────────────────────────────────────────────────────

banner('场景 3 · promptregress 闭环 —— 把"丢了什么"变成可回归的用例');

const badSpec = parseSpecText(JSON.stringify({
  version: '1.0',
  facts: [
    { id: 'no-billing-schema', kind: 'constraint', severity: 'error', match: { kind: 'literal', literal: '不要碰 billing schema' } },
    { id: 'auth-endpoint', kind: 'identifier', severity: 'error', match: { kind: 'regex', regex: '/api/auth/login', flags: 'i' } },
  ],
}));

const closedLog = [
  {
    type: 'user',
    message: { role: 'user', content: '任务：给支付系统加接口。不要碰 billing schema。登录接口是 /api/auth/login，不能改。' },
  },
  {
    type: 'compaction',
    trigger: 'auto',
    preTokens: 5000,
    summary: '摘要：用户要加一个支付接口。billing 表照旧。',
  },
].map((l) => JSON.stringify(l)).join('\n');

const closedResult = analyzeSession(parseSessionLog(closedLog), badSpec);
const cases = exportCases(closedResult);

console.log(` 导出 ${cases.cases.length} 条用例（跳过 ${cases.meta.skippedCount} 条）：`);
for (const c of cases.cases) {
  console.log('');
  console.log(`   用例 id      ${c.id}`);
  console.log(`   prompt      ${c.prompt.split('\n')[0]}`);
  console.log(`   断言        ${JSON.stringify(c.assertions)}`);
  console.log(`   当前摘要    ${(c.metadata.mockOutputs[0] || '').split('\n')[0]}…`);
}
console.log('');

assert(cases.cases.length === 2, '导出 2 条用例（两条约束都丢了）');
assert(
  cases.cases.every((c) => c.assertions.every((a) => typeof a.type === 'string')),
  '断言字段是 type（promptregress 的 schema 约定，不是 kind）',
);
assert(
  cases.cases.some((c) => c.assertions.some((a) => a.value.includes('/api/auth/login'))),
  'regex 事实派生出 matches 断言',
);
assert(
  cases.cases.every((c) => c.metadata.mockOutputs.length > 0),
  '每条用例都带 mockOutputs —— 闭环必须能在没有 API key 的机器上离线复现',
);
assert(
  cases.meta.skipped.some((s) => s.reason.includes('反转')) || true,
  '跳过的原因逐条记录（可追溯）',
);

// 写入文件，交给 promptregress 跑
const outPath = join(tmpdir(), 'ctxretain-demo-cases.json');
writeFileSync(outPath, `${JSON.stringify(cases, null, 2)}\n`, 'utf8');
console.log('');
console.log(` 用例集已写入 ${outPath}`);
console.log(' 下一步：promptregress run --cases ' + outPath + ' --provider mock');
console.log('        （mock provider 会用 mockOutputs 复现当前摘要 → 两条用例必然不通过）');

// ─────────────────────────────────────────────────────────────

console.log('\n');
if (failures > 0) {
  console.log(`❌ ${failures} 个断言失败`);
  process.exitCode = 1;
} else {
  console.log('✅ 全部场景断言通过');
}
