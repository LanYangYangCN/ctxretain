import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  computeAccounting,
  computeDirectSaving,
  findInterruptedRefetches,
  groupCallsByFingerprint,
  aggregateAccounting,
  DEFAULT_ACCOUNTING,
} from '../src/accounting.mjs';
import { parseSessionLog } from '../src/log.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, '..', 'examples', 'fixtures');

const line = (o) => JSON.stringify(o);
const load = (name) => parseSessionLog(readFileSync(join(FIX, `${name}.jsonl`), 'utf8'));

/** 造一条工具调用事件（assistant 侧 tool_use）。 */
function toolUse(eventIndex, id, name, input) {
  return line({
    type: 'assistant',
    uuid: `a${eventIndex}`,
    timestamp: '2026-12-10T09:00:00.000Z',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  });
}

/** 造一条工具结果事件（user 侧 tool_result）。 */
function toolResult(eventIndex, id, content) {
  return line({
    type: 'user',
    uuid: `r${eventIndex}`,
    timestamp: '2026-12-10T09:00:01.000Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
  });
}

/** 造一次压缩边界 + 摘要。 */
function compaction(eventIndex, summary, preTokens = 1000) {
  return [
    line({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: `c${eventIndex}`,
      timestamp: '2026-12-10T09:10:00.000Z',
      compactMetadata: { trigger: 'auto', preTokens },
    }),
    line({
      type: 'user',
      uuid: `s${eventIndex}`,
      timestamp: '2026-12-10T09:10:01.000Z',
      isCompactSummary: true,
      message: { role: 'user', content: summary },
    }),
  ];
}

test('accounting · 默认配置常量', () => {
  assert.equal(DEFAULT_ACCOUNTING.staleWeight, 1);
  assert.equal(DEFAULT_ACCOUNTING.refreshWeight, 0.5);
  assert.equal(DEFAULT_ACCOUNTING.sameThreshold, 0.999);
});

test('accounting · 直接节省为正（摘要比原文短）', () => {
  const s = load('session-clean');
  const r = computeDirectSaving(s, s.compactions[0]);
  assert.ok(r.beforeTokens > r.afterTokens);
  assert.equal(r.directSaving, r.beforeTokens - r.afterTokens);
});

test('accounting · 直接节省透传 provider 上报的 preTokens', () => {
  const s = load('session-clean');
  const r = computeDirectSaving(s, s.compactions[0]);
  assert.equal(r.providerPreTokens, 52318);
});

test('accounting · 直接节省可切换估算档位', () => {
  const s = load('session-clean');
  const h = computeDirectSaving(s, s.compactions[0], { profile: 'heuristic' });
  const a = computeDirectSaving(s, s.compactions[0], { profile: 'aggressive' });
  assert.notEqual(h.beforeTokens, a.beforeTokens);
});

test('accounting · 按指纹分组调用', () => {
  const s = load('session-payment');
  const groups = groupCallsByFingerprint(s);
  assert.equal(groups.size, 3);
  const readRoutes = [...groups.entries()].find(([fp]) => fp.includes('routes.ts'));
  assert.ok(readRoutes);
  assert.equal(readRoutes[1].length, 3);
});

test('accounting · 分组内按事件顺序排列', () => {
  const s = load('session-payment');
  for (const list of groupCallsByFingerprint(s).values()) {
    for (let i = 1; i < list.length; i += 1) {
      assert.ok(list[i].eventIndex > list[i - 1].eventIndex);
    }
  }
});

test('accounting · 无压缩时没有重取', () => {
  const s = parseSessionLog(
    [
      toolUse(0, 't1', 'Read', { file_path: 'a.ts' }),
      toolResult(1, 't1', 'x'),
      toolUse(2, 't2', 'Read', { file_path: 'a.ts' }),
      toolResult(3, 't2', 'x'),
    ].join('\n'),
  );
  assert.deepEqual(findInterruptedRefetches(s), []);
});

test('accounting · 压缩后重复拉取被识别为陈旧重取', () => {
  const s = load('session-payment');
  const r = findInterruptedRefetches(s);
  assert.equal(r.length, 2);
  assert.equal(r[0].kind, 'stale');
  assert.equal(r[0].similarity, 1);
  assert.ok(r[0].penaltyTokens > 0);
});

test('accounting · 压缩后重取全部计入惩罚', () => {
  const s = load('session-payment');
  const r = findInterruptedRefetches(s);
  // 压缩后同一指纹出现两次 → 两次都算重复获取
  assert.equal(r.length, 2);
  assert.equal(r[0].compactionIndex, 0);
  assert.equal(r[1].compactionIndex, 0);
});

test('accounting · 指纹只在压缩前连续出现 → 不计重取', () => {
  const s = parseSessionLog(
    [
      toolUse(0, 't1', 'Read', { file_path: 'a.ts' }),
      toolResult(1, 't1', 'x'),
      toolUse(2, 't2', 'Read', { file_path: 'a.ts' }),
      toolResult(3, 't2', 'x'),
      ...compaction(4, '摘要'),
    ].join('\n'),
  );
  assert.deepEqual(findInterruptedRefetches(s), []);
});

test('accounting · 指纹只在压缩后连续出现 → 不计重取', () => {
  const s = parseSessionLog(
    [
      ...compaction(0, '摘要'),
      toolUse(2, 't1', 'Read', { file_path: 'a.ts' }),
      toolResult(3, 't1', 'x'),
      toolUse(4, 't2', 'Read', { file_path: 'a.ts' }),
      toolResult(5, 't2', 'x'),
    ].join('\n'),
  );
  assert.deepEqual(findInterruptedRefetches(s), []);
});

test('accounting · 结果变了算刷新重取，权重减半', () => {
  const s = parseSessionLog(
    [
      toolUse(0, 't1', 'Read', { file_path: 'a.ts' }),
      toolResult(1, 't1', '第一版内容\n'.repeat(20)),
      ...compaction(2, '摘要'),
      toolUse(4, 't2', 'Read', { file_path: 'a.ts' }),
      toolResult(5, 't2', '第二版完全不同的内容\n'.repeat(20)),
    ].join('\n'),
  );
  const r = findInterruptedRefetches(s);
  assert.equal(r.length, 1);
  assert.equal(r[0].kind, 'refresh');
  assert.ok(r[0].similarity < DEFAULT_ACCOUNTING.sameThreshold);
});

test('accounting · 刷新重取惩罚 = 结果 token × 0.5', () => {
  const s = parseSessionLog(
    [
      toolUse(0, 't1', 'Read', { file_path: 'a.ts' }),
      toolResult(1, 't1', '第一版内容\n'.repeat(20)),
      ...compaction(2, '摘要'),
      toolUse(4, 't2', 'Read', { file_path: 'a.ts' }),
      toolResult(5, 't2', '第二版完全不同的内容\n'.repeat(20)),
    ].join('\n'),
  );
  const r = findInterruptedRefetches(s)[0];
  assert.equal(r.penaltyTokens, Math.round(r.rawResultTokens * DEFAULT_ACCOUNTING.refreshWeight));
});

test('accounting · 陈旧重取惩罚 = 结果 token × 1.0', () => {
  const s = load('session-payment');
  const r = findInterruptedRefetches(s)[0];
  assert.equal(r.penaltyTokens, Math.round(r.rawResultTokens * DEFAULT_ACCOUNTING.staleWeight));
});

test('accounting · 同一次调用只归给最早打断它的压缩', () => {
  const s = parseSessionLog(
    [
      toolUse(0, 't1', 'Read', { file_path: 'a.ts' }),
      toolResult(1, 't1', 'x'),
      ...compaction(2, '摘要一'),
      toolUse(4, 't2', 'Read', { file_path: 'a.ts' }),
      toolResult(5, 't2', 'x'),
      ...compaction(6, '摘要二'),
      toolUse(8, 't3', 'Read', { file_path: 'a.ts' }),
      toolResult(9, 't3', 'x'),
    ].join('\n'),
  );
  const r = findInterruptedRefetches(s);
  // 压缩 #1 打断了这个模式 → 压缩 #1 之后的**全部**出现都算重复获取
  assert.equal(r.length, 2);
  assert.equal(r[0].compactionIndex, 0);
  assert.equal(r[1].compactionIndex, 0);
  assert.equal(r[0].afterCall.eventIndex, 4);
  assert.equal(r[1].afterCall.eventIndex, 8);
  // 关键：同一次调用不能被两次压缩重复计罚
  const seen = new Set(r.map((x) => x.afterCall.eventIndex));
  assert.equal(seen.size, r.length);
});

test('accounting · 第二次压缩不再对已被计罚的调用重复计罚', () => {
  const s = parseSessionLog(
    [
      toolUse(0, 't1', 'Read', { file_path: 'a.ts' }),
      toolResult(1, 't1', 'x'),
      ...compaction(2, '摘要一'),
      toolUse(4, 't2', 'Read', { file_path: 'a.ts' }),
      toolResult(5, 't2', 'x'),
      ...compaction(6, '摘要二'),
    ].join('\n'),
  );
  const r = findInterruptedRefetches(s);
  // 压缩 #2 之前没有任何新的 Read 出现 → 没有新的重取可罚
  assert.equal(r.length, 1);
  assert.equal(r[0].compactionIndex, 0);
  assert.equal(r[0].afterCall.eventIndex, 4);
});

test('accounting · 逐次压缩核算长度对齐', () => {
  const s = load('session-payment');
  const r = computeAccounting(s);
  assert.equal(r.perCompaction.length, s.compactions.length);
  assert.equal(r.perCompaction[0].compactionIndex, 0);
});

test('accounting · 净收益可以为负（核心差异化）', () => {
  const s = load('session-payment');
  const r = computeAccounting(s);
  const c = r.perCompaction[0];
  assert.equal(c.verdict, 'negative');
  assert.ok(c.netBenefit < 0);
  assert.ok(c.penalty > c.directSaving);
  assert.equal(c.netBenefit, c.directSaving - c.penalty);
});

test('accounting · 净亏时惩罚比例大于 1', () => {
  const s = load('session-payment');
  const c = computeAccounting(s).perCompaction[0];
  assert.ok(c.penaltyRatio > 1);
});

test('accounting · 净赚判定', () => {
  const s = load('session-clean');
  const c = computeAccounting(s).perCompaction[0];
  assert.equal(c.verdict, 'positive');
  assert.ok(c.netBenefit > 0);
  assert.equal(c.penalty, 0);
});

test('accounting · 打平判定（epsilon 容差）', () => {
  const s = load('session-clean');
  const r = computeAccounting(s, { accounting: { epsilon: 1e9 } });
  assert.equal(r.perCompaction[0].verdict, 'neutral');
});

test('accounting · 直接省为 0 时惩罚比例为 null', () => {
  const s = parseSessionLog(compaction(0, '').join('\n'));
  const c = computeAccounting(s).perCompaction[0];
  assert.equal(c.penaltyRatio, null);
});

test('accounting · 汇总字段完整', () => {
  const s = load('session-payment');
  const sum = computeAccounting(s).summary;
  assert.equal(sum.compactionCount, 1);
  assert.equal(sum.totalRefetchCount, 2);
  assert.equal(sum.staleRefetchCount, 2);
  assert.equal(sum.refreshRefetchCount, 0);
  assert.equal(sum.negativeCompactions, 1);
  assert.equal(sum.totalNetBenefit, sum.totalDirectSaving - sum.totalRefetchPenalty);
});

test('accounting · 汇总区分陈旧与刷新', () => {
  const s = load('session-clean');
  const sum = computeAccounting(s).summary;
  assert.equal(sum.staleRefetchCount, 0);
  assert.equal(sum.refreshRefetchCount, 0);
  assert.equal(sum.positiveCompactions, 1);
});

test('accounting · 汇总标注 token 来源为估算', () => {
  const s = load('session-clean');
  assert.equal(computeAccounting(s).summary.tokenSource, 'estimated');
});

test('accounting · 理由文本区分净赚与净亏', () => {
  const pay = computeAccounting(load('session-payment')).perCompaction[0];
  const clean = computeAccounting(load('session-clean')).perCompaction[0];
  assert.ok(pay.reason.includes('净亏'));
  assert.ok(clean.reason.includes('净赚'));
});

test('accounting · 跨会话聚合', () => {
  const results = [load('session-payment'), load('session-clean')].map((s) =>
    computeAccounting(s),
  );
  const agg = aggregateAccounting(results);
  assert.equal(agg.sessions, 2);
  assert.equal(agg.compactions, 2);
  assert.equal(agg.negativeCompactions, 1);
  assert.equal(agg.totalNetBenefit, results[0].summary.totalNetBenefit + results[1].summary.totalNetBenefit);
});

test('accounting · 聚合净正比例', () => {
  const results = [load('session-payment'), load('session-clean')].map((s) =>
    computeAccounting(s),
  );
  const agg = aggregateAccounting(results);
  assert.equal(agg.netPositiveRatio, 0.5);
});

test('accounting · 聚合空输入', () => {
  const agg = aggregateAccounting([]);
  assert.equal(agg.sessions, 0);
  assert.equal(agg.netPositiveRatio, null);
  assert.equal(agg.note, '没有可核算的压缩');
});

test('accounting · 聚合说明文本带符号', () => {
  const agg = aggregateAccounting([computeAccounting(load('session-payment'))]);
  assert.ok(agg.note.includes('-'));
  assert.ok(agg.note.includes('重取罚'));
});
