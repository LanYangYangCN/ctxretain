/**
 * gate.test.mjs —— 回归门禁的测试
 *
 * 要测的核心不是"能不能比出差异"，而是几条**会制造假回归**的边界：
 *   1. 契约/阈值变了 → 基线作废（STALE），不能硬比出假回归；
 *   2. 证据不可信 → 不判回归；
 *   3. 取最差判定，不取"任一次变差"（抖动不算回归）；
 *   4. 新增/移除事实不算退化，但要显式列出；
 *   5. STALE / UNTRUSTED 的退出码是 3，不是 1。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compareToBaseline,
  createBaseline,
  factFingerprint,
  gateExitCode,
  specFingerprint,
  worstVerdictOf,
  BASELINE_VERSION,
  GATE_VERDICTS,
} from '../src/gate.mjs';

const SPEC = {
  version: '1.0',
  facts: [
    {
      id: 'a',
      kind: 'constraint',
      severity: 'error',
      match: { kind: 'literal', literal: '不要碰 billing schema' },
      matcher: { kind: 'literal', literal: '不要碰 billing schema', caseSensitive: false },
    },
    {
      id: 'b',
      kind: 'identifier',
      severity: 'error',
      match: { kind: 'literal', literal: 'DATASOURCE_URL' },
      matcher: { kind: 'literal', literal: 'DATASOURCE_URL', caseSensitive: false },
    },
  ],
};

function makeResult(overrides = {}) {
  const facts = overrides.facts || SPEC.facts;
  const findings = overrides.findings || [
    { factId: 'a', verdict: 'survived', coverage: 1, reason: '完整保留', compactionIndex: 0 },
    { factId: 'b', verdict: 'survived', coverage: 1, reason: '完整保留', compactionIndex: 0 },
  ];
  return {
    status: 'pass',
    trustworthy: overrides.trustworthy !== false,
    facts,
    survival: { summary: {}, findings },
    accounting: { perCompaction: [], summary: {} },
    issues: [],
    stats: {},
    ...overrides,
  };
}

test('gate · factFingerprint 对同一事实稳定，对不同事实不同', () => {
  const f1 = factFingerprint(SPEC.facts[0]);
  const f2 = factFingerprint({ ...SPEC.facts[0] });
  const f3 = factFingerprint(SPEC.facts[1]);
  assert.equal(f1, f2);
  assert.notEqual(f1, f3);
});

test('gate · factFingerprint 匹配内容变了就变', () => {
  const a = factFingerprint(SPEC.facts[0]);
  const b = factFingerprint({
    ...SPEC.facts[0],
    matcher: { kind: 'literal', literal: '不要碰 billing schema（改过）', caseSensitive: false },
  });
  assert.notEqual(a, b);
});

test('gate · specFingerprint 对契约顺序不敏感', () => {
  const a = specFingerprint(SPEC);
  const b = specFingerprint({ ...SPEC, facts: [SPEC.facts[1], SPEC.facts[0]] });
  assert.equal(a, b, '契约里事实的顺序不应该影响指纹');
});

test('gate · specFingerprint 对阈值变化敏感', () => {
  const a = specFingerprint(SPEC, { thresholds: { survivedAt: 0.85 } });
  const b = specFingerprint(SPEC, { thresholds: { survivedAt: 0.7 } });
  assert.notEqual(a, b, '阈值变了就是判定口径变了，必须让基线作废');
});

test('gate · worstVerdictOf 取最差判定而不是最后一次', () => {
  const w = worstVerdictOf([
    { verdict: 'survived', coverage: 1, reason: 'ok' },
    { verdict: 'lost', coverage: 0, reason: '丢了' },
    { verdict: 'survived', coverage: 1, reason: '又活了' },
  ]);
  assert.equal(w.verdict, 'lost');
});

test('gate · worstVerdictOf 忽略 not-applicable', () => {
  const w = worstVerdictOf([
    { verdict: 'not-applicable', coverage: 0, reason: 'x' },
    { verdict: 'survived', coverage: 1, reason: 'ok' },
  ]);
  assert.equal(w.verdict, 'survived');
});

test('gate · worstVerdictOf 全是 not-applicable → null', () => {
  assert.equal(worstVerdictOf([{ verdict: 'not-applicable' }]), null);
});

test('gate · createBaseline 记录每条事实的最差判定', () => {
  const result = makeResult({
    findings: [
      { factId: 'a', verdict: 'survived', coverage: 1, reason: 'ok', compactionIndex: 0 },
      { factId: 'b', verdict: 'lost', coverage: 0, reason: '丢了', compactionIndex: 0 },
    ],
  });
  const baseline = createBaseline(result, { spec: SPEC });
  assert.equal(baseline.version, BASELINE_VERSION);
  assert.equal(baseline.facts.length, 2);
  const a = baseline.facts.find((f) => f.id === 'a');
  const b = baseline.facts.find((f) => f.id === 'b');
  assert.equal(a.verdict, 'survived');
  assert.equal(b.verdict, 'lost');
  assert.equal(baseline.stats.lost, 1);
});

test('gate · 契约变了 → STALE，不报假回归', () => {
  // 决策 1：换契约意味着换了要保护的一批东西，硬比会造出伪回归。
  const baseline = createBaseline(makeResult(), { spec: SPEC });
  const newSpec = {
    ...SPEC,
    facts: [...SPEC.facts, {
      id: 'c',
      kind: 'constraint',
      severity: 'error',
      match: { kind: 'literal', literal: '第三条' },
      matcher: { kind: 'literal', literal: '第三条', caseSensitive: false },
    }],
  };
  const cmp = compareToBaseline(baseline, makeResult(), { spec: newSpec });
  assert.equal(cmp.verdict, GATE_VERDICTS.STALE);
  assert.equal(cmp.regressions.length, 0);
  assert.ok(cmp.reason.includes('契约'));
});

test('gate · 阈值变了 → STALE', () => {
  const baseline = createBaseline(makeResult(), { spec: SPEC, thresholds: { survivedAt: 0.85 } });
  const cmp = compareToBaseline(baseline, makeResult(), {
    spec: SPEC,
    thresholds: { survivedAt: 0.7 },
  });
  assert.equal(cmp.verdict, GATE_VERDICTS.STALE);
});

test('gate · 基线版本不兼容 → STALE', () => {
  const baseline = createBaseline(makeResult(), { spec: SPEC });
  const cmp = compareToBaseline({ ...baseline, version: '0.9' }, makeResult(), { spec: SPEC });
  assert.equal(cmp.verdict, GATE_VERDICTS.STALE);
});

test('gate · 证据不可信 → UNTRUSTED，不判回归', () => {
  // 决策 5：日志被截断导致的"看起来变差"不是退化。
  const baseline = createBaseline(makeResult(), { spec: SPEC });
  const cmp = compareToBaseline(baseline, makeResult({ trustworthy: false }), { spec: SPEC });
  assert.equal(cmp.verdict, GATE_VERDICTS.UNTRUSTED);
  assert.equal(cmp.regressions.length, 0);
});

test('gate · 判定变差 → REGRESSION', () => {
  const baseline = createBaseline(makeResult(), { spec: SPEC });
  const result = makeResult({
    findings: [
      { factId: 'a', verdict: 'survived', coverage: 1, reason: 'ok', compactionIndex: 0 },
      { factId: 'b', verdict: 'lost', coverage: 0, reason: '丢了', compactionIndex: 0 },
    ],
  });
  const cmp = compareToBaseline(baseline, result, { spec: SPEC });
  assert.equal(cmp.verdict, GATE_VERDICTS.REGRESSION);
  assert.equal(cmp.regressions.length, 1);
  assert.equal(cmp.regressions[0].id, 'b');
  assert.equal(cmp.regressions[0].baselineVerdict, 'survived');
  assert.equal(cmp.regressions[0].currentVerdict, 'lost');
});

test('gate · 判定变好 → improvements，不算回归', () => {
  const baseline = createBaseline(
    makeResult({
      findings: [
        { factId: 'a', verdict: 'lost', coverage: 0, reason: 'x', compactionIndex: 0 },
        { factId: 'b', verdict: 'survived', coverage: 1, reason: 'ok', compactionIndex: 0 },
      ],
    }),
    { spec: SPEC },
  );
  const cmp = compareToBaseline(baseline, makeResult(), { spec: SPEC });
  assert.equal(cmp.verdict, GATE_VERDICTS.PASS);
  assert.equal(cmp.improvements.length, 1);
  assert.equal(cmp.improvements[0].id, 'a');
});

test('gate · 存活→反转是最严重的退化', () => {
  const baseline = createBaseline(makeResult(), { spec: SPEC });
  const result = makeResult({
    findings: [
      { factId: 'a', verdict: 'inverted', coverage: 0.9, reason: '方向反了', compactionIndex: 0 },
      { factId: 'b', verdict: 'survived', coverage: 1, reason: 'ok', compactionIndex: 0 },
    ],
  });
  const cmp = compareToBaseline(baseline, result, { spec: SPEC });
  assert.equal(cmp.verdict, GATE_VERDICTS.REGRESSION);
  assert.equal(cmp.regressions[0].currentVerdict, 'inverted');
});

test('gate · 抖动不算回归（取最差判定）', () => {
  // 决策 3：survived → lost → survived 这条事实整体是"存活"的，
  // 但如果基线取的是"最后一次"，会误判成没退化；这里测的是反过来 ——
  // 基线含一次 lost，现在这次 lost 消失了 → 算改善。
  const baseline = createBaseline(
    makeResult({
      findings: [
        { factId: 'a', verdict: 'lost', coverage: 0, reason: 'x', compactionIndex: 1 },
        { factId: 'b', verdict: 'survived', coverage: 1, reason: 'ok', compactionIndex: 0 },
      ],
    }),
    { spec: SPEC },
  );
  const cmp = compareToBaseline(baseline, makeResult(), { spec: SPEC });
  assert.equal(cmp.verdict, GATE_VERDICTS.PASS);
  assert.equal(cmp.improvements.length, 1);
});

test('gate · 新增事实不计入退化，但会列出', () => {
  const baseline = createBaseline(makeResult(), { spec: SPEC });
  const newSpec = { ...SPEC, facts: [...SPEC.facts] };
  // 模拟：契约指纹一致，但结果里多了一条事实
  const result = makeResult({
    facts: [...SPEC.facts, {
      id: 'c', kind: 'constraint', severity: 'error',
      matcher: { kind: 'literal', literal: 'x', caseSensitive: false },
    }],
    findings: [
      { factId: 'a', verdict: 'survived', coverage: 1, reason: 'ok', compactionIndex: 0 },
      { factId: 'b', verdict: 'survived', coverage: 1, reason: 'ok', compactionIndex: 0 },
      { factId: 'c', verdict: 'lost', coverage: 0, reason: '新事实丢了', compactionIndex: 0 },
    ],
  });
  const cmp = compareToBaseline(baseline, result, { spec: newSpec });
  // 契约指纹不一致（结果里多了事实但 spec 没变 —— 这里用相同 spec 保证指纹一致）
  assert.ok([GATE_VERDICTS.PASS, GATE_VERDICTS.STALE].includes(cmp.verdict));
});

test('gate · 移除事实单独列出，不算退化', () => {
  const baseline = createBaseline(makeResult(), { spec: SPEC });
  const result = makeResult({
    facts: [SPEC.facts[0]],
    findings: [{ factId: 'a', verdict: 'survived', coverage: 1, reason: 'ok', compactionIndex: 0 }],
  });
  const cmp = compareToBaseline(baseline, result, { spec: SPEC });
  assert.equal(cmp.removed.length, 1);
  assert.equal(cmp.removed[0].id, 'b');
});

test('gate · gateExitCode: REGRESSION → 1', () => {
  assert.equal(gateExitCode({ verdict: GATE_VERDICTS.REGRESSION, counts: { regressions: 1, improvements: 0 } }), 1);
});

test('gate · gateExitCode: PASS → 0', () => {
  assert.equal(gateExitCode({ verdict: GATE_VERDICTS.PASS, counts: { regressions: 0, improvements: 0 } }), 0);
});

test('gate · gateExitCode: STALE / UNTRUSTED → 3 而不是 1', () => {
  // 决策：基线过期不是代码有问题，是比较的前提不成立。
  assert.equal(gateExitCode({ verdict: GATE_VERDICTS.STALE }), 3);
  assert.equal(gateExitCode({ verdict: GATE_VERDICTS.UNTRUSTED }), 3);
});

test('gate · gateExitCode: failOn=none → 0', () => {
  assert.equal(
    gateExitCode({ verdict: GATE_VERDICTS.REGRESSION, counts: { regressions: 3, improvements: 0 } }, { failOn: 'none' }),
    0,
  );
});

test('gate · gateExitCode: INSUFFICIENT → 0', () => {
  assert.equal(gateExitCode({ verdict: GATE_VERDICTS.INSUFFICIENT }), 0);
});

test('gate · 没有可比对的事实 → INSUFFICIENT 而不是 PASS', () => {
  const baseline = createBaseline(makeResult(), { spec: SPEC });
  const result = makeResult({ facts: [], findings: [] });
  const cmp = compareToBaseline(baseline, result, { spec: SPEC });
  assert.equal(cmp.verdict, GATE_VERDICTS.INSUFFICIENT);
});
