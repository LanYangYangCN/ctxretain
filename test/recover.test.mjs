/**
 * recover.test.mjs —— 可恢复性分层的测试
 *
 * 核心要测的不是"happy path 能跑"，而是几条**容易出错的边界**：
 *   1. 恢复证据必须来自压缩**之后**（压缩前出现过不算恢复）；
 *   2. 找不到证据 ≠ 恢复成功（宁可漏报恢复）；
 *   3. 方向反转**永远**不可恢复；
 *   4. 恢复判定用的口径与生存判定不同（覆盖率阈值不能混用）；
 *   5. 契约里写 mustRecover 只是一个**许可**，不是证据。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyRecovery,
  factRecoveredIn,
  findRecoveryEvidence,
  normalizeRecoveryMode,
  postCompactionEvidence,
  summarizeRecovery,
  RECOVERY_MODES,
  RECOVERY_STATE,
} from '../src/recover.mjs';

function makeFact(overrides = {}) {
  return {
    id: 'f1',
    kind: 'constraint',
    value: '不要碰 billing schema',
    severity: 'error',
    source: 'declared',
    confidence: 'declared',
    description: '',
    matcher: { kind: 'literal', literal: '不要碰 billing schema', caseSensitive: false },
    scope: null,
    recovery: 'mustCarry',
    ...overrides,
  };
}

function makeSession(events) {
  return {
    events: events.map((e, i) => ({
      i,
      kind: e.kind || 'assistant',
      text: e.text ?? '',
      role: e.role || 'assistant',
      ...e,
    })),
    toolCalls: [],
    compactions: [],
    turns: 1,
  };
}

test('recover · normalizeRecoveryMode 接受三种写法', () => {
  assert.equal(normalizeRecoveryMode('mustCarry'), RECOVERY_MODES.MUST_CARRY);
  assert.equal(normalizeRecoveryMode('mustRecover'), RECOVERY_MODES.MUST_RECOVER);
  assert.equal(normalizeRecoveryMode('must_recover'), RECOVERY_MODES.MUST_RECOVER);
  assert.equal(normalizeRecoveryMode('MUST-RECOVER'), RECOVERY_MODES.MUST_RECOVER);
});

test('recover · 未指定时默认 mustCarry', () => {
  assert.equal(normalizeRecoveryMode(undefined), RECOVERY_MODES.MUST_CARRY);
  assert.equal(normalizeRecoveryMode(null), RECOVERY_MODES.MUST_CARRY);
  assert.equal(normalizeRecoveryMode(''), RECOVERY_MODES.MUST_CARRY);
});

test('recover · 未知模式必须报错而不是静默降级', () => {
  // 静默降级会让"我声明了 mustRecover"变成"其实按 mustCarry 判"，
  // 恢复证据永远不生效，用户白写契约。
  assert.throws(() => normalizeRecoveryMode('mustRecoverr'), /未知的 recovery 模式/);
  assert.throws(() => normalizeRecoveryMode('optional'), /未知的 recovery 模式/);
});

test('recover · 恢复证据必须来自压缩之后', () => {
  const session = makeSession([
    { i: 0, kind: 'user', text: '不要碰 billing schema' },
    { i: 1, kind: 'compaction', text: '' },
    { i: 2, kind: 'assistant', text: '摘要内容，不含该事实' },
  ]);
  const compaction = { eventIndex: 1, summary: '摘要' };

  const ev = postCompactionEvidence(session, compaction);
  assert.ok(!ev.text.includes('billing schema'), '压缩前的内容不应进入恢复候选');

  const fact = makeFact();
  const found = findRecoveryEvidence(fact, session, compaction);
  assert.equal(found.recovered, false, '压缩前出现过不算恢复');
});

test('recover · 压缩后确实又出现 → 判定为已恢复', () => {
  const session = makeSession([
    { i: 0, kind: 'user', text: '不要碰 billing schema' },
    { i: 1, kind: 'compaction', text: '' },
    { i: 2, kind: 'tool_result', text: '读取配置：不要碰 billing schema 是硬性要求' },
  ]);
  const fact = makeFact();
  const found = findRecoveryEvidence(fact, session, { eventIndex: 1, summary: '摘要' });
  assert.equal(found.recovered, true);
  assert.ok(found.detail.includes('literal'));
});

test('recover · 找不到证据 ≠ 恢复成功', () => {
  const fact = makeFact();
  const r = classifyRecovery({
    verdict: 'lost',
    recoveryMode: RECOVERY_MODES.MUST_RECOVER,
    recovered: false,
    recoveryDetail: '未命中',
    reason: '覆盖率 0.00',
  });
  assert.equal(r.recoveryState, RECOVERY_STATE.UNRECOVERABLE);
  assert.equal(r.effectiveSeverity, 'error');
  assert.ok(r.reason.includes('未找到恢复证据'));
});

test('recover · mustRecover + 有证据 → 降级为 recovered/warn', () => {
  const r = classifyRecovery({
    verdict: 'lost',
    recoveryMode: RECOVERY_MODES.MUST_RECOVER,
    recovered: true,
    recoveryDetail: 'literal 在恢复候选文本中出现',
    reason: '覆盖率 0.00',
  });
  assert.equal(r.recoveryState, RECOVERY_STATE.RECOVERED);
  assert.equal(r.effectiveSeverity, 'warn');
});

test('recover · mustCarry 即使有证据也不降级', () => {
  // 契约说"必须待在上下文里"，那重新取回也不算数 ——
  // agent 未必知道自己需要重新取。
  const r = classifyRecovery({
    verdict: 'lost',
    recoveryMode: RECOVERY_MODES.MUST_CARRY,
    recovered: true,
    recoveryDetail: 'literal 在恢复候选文本中出现',
    reason: '覆盖率 0.00',
  });
  assert.equal(r.recoveryState, RECOVERY_STATE.UNRECOVERABLE);
  assert.equal(r.effectiveSeverity, 'error');
});

test('recover · 方向反转永远不可恢复', () => {
  // 反转的危害不在"信息有没有"，而在"agent 已经按错的理解行动了"。
  // 把它降级成 recovered 会让最危险的一类问题被放过。
  const r = classifyRecovery({
    verdict: 'inverted',
    recoveryMode: RECOVERY_MODES.MUST_RECOVER,
    recovered: true,
    recoveryDetail: 'literal 在恢复候选文本中出现',
    reason: '原文含否定标记',
  });
  assert.equal(r.recoveryState, RECOVERY_STATE.UNRECOVERABLE);
  assert.equal(r.effectiveSeverity, 'error');
  assert.ok(r.reason.includes('方向反转不可通过重新获取消解'));
});

test('recover · 存活/削弱/不适用 → 恢复性不适用', () => {
  for (const verdict of ['survived', 'weakened', 'not-applicable']) {
    const r = classifyRecovery({
      verdict,
      recoveryMode: RECOVERY_MODES.MUST_RECOVER,
      recovered: true,
      recoveryDetail: 'x',
      reason: 'y',
    });
    assert.equal(r.recoveryState, RECOVERY_STATE.NOT_APPLICABLE);
  }
});

test('recover · 恢复判定的口径比生存判定宽松（只需出现，不需完整）', () => {
  // keywords：命中 1 个就算出现过（恢复只需要"又碰到了"）
  const fact = makeFact({
    matcher: { kind: 'keywords', keywords: ['billing', 'schema', 'prod'], minHits: 2 },
  });
  const hit = factRecoveredIn(fact, '这里提到了 billing');
  assert.equal(hit.present, true, '只命中 1 个关键词也应算出现');
});

test('recover · keywords 一个都没命中 → 不算恢复', () => {
  const fact = makeFact({
    matcher: { kind: 'keywords', keywords: ['billing', 'schema'], minHits: 1 },
  });
  const hit = factRecoveredIn(fact, '这里讲的是别的事');
  assert.equal(hit.present, false);
});

test('recover · any 匹配无法提供恢复证据', () => {
  const fact = makeFact({ matcher: { kind: 'any', any: true } });
  const hit = factRecoveredIn(fact, '任意文本');
  assert.equal(hit.present, false);
  assert.ok(hit.detail.includes('any'));
});

test('recover · 空文本不算恢复证据', () => {
  const fact = makeFact();
  const hit = factRecoveredIn(fact, '   ');
  assert.equal(hit.present, false);
});

test('recover · 压缩后没有上下文 → 明说"没有证据"', () => {
  const session = makeSession([
    { i: 0, kind: 'user', text: '不要碰 billing schema' },
    { i: 1, kind: 'compaction', text: '' },
  ]);
  const found = findRecoveryEvidence(makeFact(), session, { eventIndex: 1, summary: '摘要' });
  assert.equal(found.recovered, false);
  assert.ok(found.detail.includes('没有可用'));
});

test('recover · summarizeRecovery 统计三态', () => {
  const s = summarizeRecovery([
    { recoveryState: RECOVERY_STATE.RECOVERED, effectiveSeverity: 'warn' },
    { recoveryState: RECOVERY_STATE.UNRECOVERABLE, effectiveSeverity: 'error' },
    { recoveryState: RECOVERY_STATE.UNRECOVERABLE, effectiveSeverity: 'error' },
    { recoveryState: RECOVERY_STATE.NOT_APPLICABLE, effectiveSeverity: 'info' },
  ]);
  assert.equal(s.counts[RECOVERY_STATE.RECOVERED], 1);
  assert.equal(s.counts[RECOVERY_STATE.UNRECOVERABLE], 2);
  assert.equal(s.applicable, 3);
  assert.equal(s.recoveredRatio, 1 / 3);
});

test('recover · summarizeRecovery 无样本时 recoveredRatio 为 null 而不是 0', () => {
  const s = summarizeRecovery([]);
  assert.equal(s.applicable, 0);
  assert.equal(s.recoveredRatio, null, '没样本不等于 0% 恢复率');
});
