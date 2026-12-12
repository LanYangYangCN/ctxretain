import test from 'node:test';
import assert from 'node:assert/strict';

import {
  estimateTokens,
  estimateValueTokens,
  extractUsage,
  classifyTokenSource,
  stableStringify,
  PROFILES,
} from '../src/tokens.mjs';

test('tokens · 空输入返回 0', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens(null), 0);
  assert.equal(estimateTokens(undefined), 0);
  assert.equal(estimateTokens(123), 0);
});

test('tokens · 非空文本至少 1 token', () => {
  assert.equal(estimateTokens('a'), 1);
  assert.equal(estimateTokens('hi'), 1);
});

test('tokens · 纯 ASCII 按 4 字符一 token 向上取整', () => {
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens('a'.repeat(400)), 100);
});

test('tokens · CJK 按 1 字 1 token', () => {
  assert.equal(estimateTokens('中文'), 2);
  assert.equal(estimateTokens('不要碰'), 3);
});

test('tokens · 单调性：文本变长估算值不下降', () => {
  const base = 'hello world';
  let prev = 0;
  for (let i = 0; i < 40; i += 1) {
    const v = estimateTokens(base + 'x'.repeat(i));
    assert.ok(v >= prev, `第 ${i} 次变长后估算值下降：${prev} → ${v}`);
    prev = v;
  }
});

test('tokens · 不同档位给出不同的估算', () => {
  const text = 'a'.repeat(120);
  const aggressive = estimateTokens(text, 'aggressive');
  const conservative = estimateTokens(text, 'conservative');
  assert.ok(aggressive < conservative);
});

test('tokens · 未知档位回退到默认档', () => {
  assert.equal(estimateTokens('abcd', 'no-such-profile'), estimateTokens('abcd', 'heuristic'));
});

test('tokens · PROFILES 是冻结的', () => {
  assert.throws(() => {
    PROFILES.heuristic.asciiPerToken = 99;
  });
});

test('tokens · surrogate pair 按 2 个单元计入 other', () => {
  const v = estimateTokens('😀');
  assert.ok(v >= 1);
});

test('tokens · estimateValueTokens 处理各种类型', () => {
  assert.equal(estimateValueTokens(null), 0);
  assert.equal(estimateValueTokens(undefined), 0);
  assert.equal(estimateValueTokens('abcd'), 1);
  assert.equal(estimateValueTokens(1234), 1);
  assert.equal(estimateValueTokens(true), 1);
  assert.ok(estimateValueTokens({ a: 1 }) > 0);
  assert.ok(estimateValueTokens([1, 2, 3]) > 0);
});

test('tokens · estimateValueTokens 对对象是稳定的', () => {
  const a = estimateValueTokens({ x: 1, y: [1, 2] });
  const b = estimateValueTokens({ y: [1, 2], x: 1 });
  assert.equal(a, b);
});

test('tokens · stableStringify 对键排序', () => {
  assert.equal(stableStringify({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(stableStringify([1, 'x', null]), '[1,"x",null]');
  assert.equal(stableStringify(null), 'null');
  assert.equal(stableStringify(undefined), 'null');
});

test('tokens · stableStringify 丢弃 undefined 字段', () => {
  assert.equal(stableStringify({ a: undefined, b: 1 }), '{"b":1}');
});

test('tokens · extractUsage 兼容 Anthropic 命名', () => {
  const u = extractUsage({
    input_tokens: 100,
    output_tokens: 20,
    cache_read_input_tokens: 50,
    cache_creation_input_tokens: 10,
  });
  assert.equal(u.inputTokens, 100);
  assert.equal(u.outputTokens, 20);
  assert.equal(u.cacheReadTokens, 50);
  assert.equal(u.cacheWriteTokens, 10);
});

test('tokens · extractUsage 兼容 OpenAI 命名', () => {
  const u = extractUsage({ prompt_tokens: 30, completion_tokens: 7 });
  assert.equal(u.inputTokens, 30);
  assert.equal(u.outputTokens, 7);
});

test('tokens · extractUsage 兼容 camelCase', () => {
  const u = extractUsage({ inputTokens: 11, outputTokens: 3 });
  assert.equal(u.inputTokens, 11);
  assert.equal(u.outputTokens, 3);
});

test('tokens · extractUsage 处理空输入', () => {
  const u = extractUsage(null);
  assert.equal(u.inputTokens, null);
  assert.equal(u.outputTokens, null);
});

test('tokens · extractUsage 只认有限数字', () => {
  const u = extractUsage({ input_tokens: NaN, output_tokens: Infinity });
  assert.equal(u.inputTokens, null);
  assert.equal(u.outputTokens, null);
});

test('tokens · extractUsage 在只有 cache 字段时回填 inputTokens', () => {
  const u = extractUsage({ cache_read_input_tokens: 88 });
  assert.equal(u.inputTokens, 88);
});

test('tokens · classifyTokenSource 三种情况', () => {
  assert.equal(classifyTokenSource([{ inputTokens: 1 }, { inputTokens: 2 }]), 'exact');
  assert.equal(classifyTokenSource([{ inputTokens: null }]), 'estimated');
  assert.equal(classifyTokenSource([{ inputTokens: 1 }, { inputTokens: null }]), 'mixed');
  assert.equal(classifyTokenSource([]), 'unknown');
});
