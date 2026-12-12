import test from 'node:test';
import assert from 'node:assert/strict';

import { fingerprintToolCall, stripVolatile, compareResults } from '../src/fingerprint.mjs';
import { wilsonInterval, confidentlyBelow, aggregateRate, isSufficientSample } from '../src/stats.mjs';

test('fingerprint · 相同调用得到相同指纹', () => {
  const a = fingerprintToolCall('Read', { file_path: 'a.ts' });
  const b = fingerprintToolCall('Read', { file_path: 'a.ts' });
  assert.equal(a.fingerprint, b.fingerprint);
});

test('fingerprint · 参数顺序不影响指纹', () => {
  const a = fingerprintToolCall('Read', { path: 'x', limit: 10 });
  const b = fingerprintToolCall('Read', { limit: 10, path: 'x' });
  assert.equal(a.fingerprint, b.fingerprint);
});

test('fingerprint · 不同工具名指纹不同', () => {
  assert.notEqual(
    fingerprintToolCall('Read', { a: 1 }).fingerprint,
    fingerprintToolCall('Write', { a: 1 }).fingerprint,
  );
});

test('fingerprint · 时间戳被抹掉', () => {
  const a = fingerprintToolCall('Bash', { cmd: 'date -I 2026-12-10T09:00:00Z' });
  const b = fingerprintToolCall('Bash', { cmd: 'date -I 2026-12-11T11:22:33Z' });
  assert.equal(a.fingerprint, b.fingerprint);
});

test('fingerprint · UUID 被抹掉', () => {
  const a = fingerprintToolCall('X', { id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301' });
  const b = fingerprintToolCall('X', { id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' });
  assert.equal(a.fingerprint, b.fingerprint);
});

test('fingerprint · 临时目录被抹掉', () => {
  const a = fingerprintToolCall('Read', { path: '/tmp/build123/a.txt' });
  const b = fingerprintToolCall('Read', { path: '/tmp/build999/b.txt' });
  assert.equal(a.fingerprint, b.fingerprint);
});

test('fingerprint · 长 hex 被抹掉', () => {
  const a = fingerprintToolCall('X', { hash: 'a1b2c3d4e5f6a7b8c9d0' });
  const b = fingerprintToolCall('X', { hash: 'f1e2d3c4b5a6f7e8d9c0' });
  assert.equal(a.fingerprint, b.fingerprint);
});

test('fingerprint · 行号差异保留（不能把读第 1 行和读第 2000 行当成同一件事）', () => {
  const a = fingerprintToolCall('Read', { path: 'a.ts', offset: 1 });
  const b = fingerprintToolCall('Read', { path: 'a.ts', offset: 2000 });
  assert.notEqual(a.fingerprint, b.fingerprint);
});

test('fingerprint · 命令参数差异保留', () => {
  const a = fingerprintToolCall('Bash', { cmd: 'ls -la /var/log' });
  const b = fingerprintToolCall('Bash', { cmd: 'ls -la /etc' });
  assert.notEqual(a.fingerprint, b.fingerprint);
});

test('fingerprint · stripVolatile 直接可用', () => {
  assert.ok(!stripVolatile('at 2026-12-10T09:00:00Z').includes('2026-12-10'));
});

test('fingerprint · compareResults 相同内容相同', () => {
  assert.equal(compareResults('a\nb', 'a\nb').same, true);
});

test('fingerprint · compareResults 空对空视为相同', () => {
  assert.equal(compareResults(null, null).same, true);
});

test('fingerprint · compareResults 一空一非空视为不同', () => {
  assert.equal(compareResults('', 'x').same, false);
});

test('fingerprint · compareResults 相似度高但不完全相同', () => {
  const r = compareResults('a\nb\nc', 'a\nb\nd');
  assert.equal(r.same, false);
  assert.ok(r.similarity >= 0.5);
  assert.ok(r.similarity < 1);
});

test('stats · Wilson 区间在 [0,1] 内', () => {
  const w = wilsonInterval(5, 10);
  assert.ok(w.lower >= 0 && w.upper <= 1);
  assert.equal(w.point, 0.5);
});

test('stats · Wilson 区间宽度随样本量增大而变小', () => {
  assert.ok(wilsonInterval(5, 10).width > wilsonInterval(500, 1000).width);
});

test('stats · Wilson 零样本返回全区间', () => {
  const w = wilsonInterval(0, 0);
  assert.equal(w.lower, 0);
  assert.equal(w.upper, 1);
  assert.equal(w.n, 0);
});

test('stats · Wilson 全成功时上界封顶为 1，下界明显大于 0', () => {
  const w = wilsonInterval(10, 10);
  assert.equal(w.upper, 1);
  assert.ok(w.lower > 0.5);
  assert.ok(w.lower < 1);
});

test('stats · Wilson 全失败时下界封底为 0，上界明显小于 1', () => {
  const w = wilsonInterval(0, 10);
  assert.equal(w.lower, 0);
  assert.ok(w.upper < 0.5);
});

test('stats · 小样本不会给出负下界（正态近似会）', () => {
  const w = wilsonInterval(1, 3);
  assert.ok(w.lower >= 0);
});

test('stats · confidentlyBelow：上界低于阈值才下结论', () => {
  const r = confidentlyBelow(0, 20, 0.3);
  assert.equal(r.confidentlyBelow, true);
  assert.equal(r.insufficient, false);
});

test('stats · confidentlyBelow：样本不足时不下结论', () => {
  const r = confidentlyBelow(0, 0, 0.3);
  assert.equal(r.confidentlyBelow, false);
  assert.equal(r.insufficient, true);
});

test('stats · confidentlyBelow：比例不低时不下结论', () => {
  const r = confidentlyBelow(9, 10, 0.3);
  assert.equal(r.confidentlyBelow, false);
});

test('stats · aggregateRate 合并独立观测', () => {
  const a = aggregateRate([{ successes: 1, total: 2 }, { successes: 3, total: 4 }]);
  assert.equal(a.successes, 4);
  assert.equal(a.total, 6);
  assert.ok(Math.abs(a.point - 4 / 6) < 1e-9);
});

test('stats · aggregateRate 空输入', () => {
  const a = aggregateRate([]);
  assert.equal(a.total, 0);
  assert.equal(a.point, 0);
});

test('stats · isSufficientSample 小样本不足', () => {
  assert.equal(isSufficientSample(3, 0.3), false);
});

test('stats · isSufficientSample 大样本足够', () => {
  assert.equal(isSufficientSample(200, 0.3), true);
});

test('stats · isSufficientSample 对非法输入返回 false', () => {
  assert.equal(isSufficientSample(0, 0.3), false);
  assert.equal(isSufficientSample(NaN, 0.3), false);
});
