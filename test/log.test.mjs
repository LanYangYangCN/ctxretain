import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseLogText,
  parseSessionLog,
  buildSession,
  normalizeEvent,
  detectCompaction,
} from '../src/log.mjs';

const line = (obj) => JSON.stringify(obj);

test('log · 解析单条 user 消息', () => {
  const { events } = parseLogText(line({ type: 'user', message: { role: 'user', content: '你好' } }));
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'user');
  assert.equal(events[0].text, '你好');
});

test('log · 解析 assistant 的文本', () => {
  const { events } = parseLogText(
    line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] } }),
  );
  assert.equal(events[0].kind, 'assistant');
  assert.equal(events[0].text, '好的');
});

test('log · 解析 tool_use', () => {
  const { events } = parseLogText(
    line({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } }],
      },
    }),
  );
  assert.equal(events[0].kind, 'tool_use');
  assert.equal(events[0].tool.name, 'Read');
  assert.deepEqual(events[0].tool.input, { file_path: 'a.ts' });
});

test('log · 解析 tool_result 并把正文放进 text', () => {
  const { events } = parseLogText(
    line({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '文件内容' }] },
    }),
  );
  assert.equal(events[0].kind, 'tool_result');
  assert.equal(events[0].text, '文件内容');
  assert.equal(events[0].toolResult.id, 't1');
});

test('log · tool_result 的多段内容会被拼接', () => {
  const { events } = parseLogText(
    line({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ text: 'A' }, { text: 'B' }] }] },
    }),
  );
  assert.equal(events[0].text, 'A\nB');
});

test('log · 解析 OpenAI 风格的 tool_calls', () => {
  const { events } = parseLogText(
    line({
      role: 'assistant',
      content: 'calling',
      tool_calls: [{ id: 'c1', function: { name: 'search', arguments: '{"q":"x"}' } }],
    }),
  );
  assert.equal(events[0].kind, 'tool_use');
  assert.equal(events[0].tool.name, 'search');
  assert.deepEqual(events[0].tool.input, { q: 'x' });
});

test('log · OpenAI 风格 arguments 解析失败时保留原文', () => {
  const { events } = parseLogText(
    line({ role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 's', arguments: '{bad' } }] }),
  );
  assert.equal(events[0].tool.input.__raw, '{bad');
});

test('log · 识别 Claude Code 的 compact_boundary', () => {
  const c = detectCompaction({
    type: 'system',
    subtype: 'compact_boundary',
    compactMetadata: { trigger: 'auto', preTokens: 12345 },
  });
  assert.ok(c);
  assert.equal(c.trigger, 'auto');
  assert.equal(c.preTokens, 12345);
});

test('log · 识别通用 compaction 事件', () => {
  const c = detectCompaction({ type: 'compaction', trigger: 'manual', summary: '摘要' });
  assert.ok(c);
  assert.equal(c.trigger, 'manual');
  assert.equal(c.summary, '摘要');
});

test('log · 普通 system 事件不是压缩', () => {
  assert.equal(detectCompaction({ type: 'system', subtype: 'other' }), null);
  assert.equal(detectCompaction(null), null);
  assert.equal(detectCompaction('x'), null);
});

test('log · 压缩事件会回填紧随其后的摘要', () => {
  const text = [
    line({ type: 'user', message: { role: 'user', content: '原始内容' } }),
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 100 } }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: '压缩后的摘要' } }),
  ].join('\n');
  const s = parseSessionLog(text);
  assert.equal(s.compactions.length, 1);
  assert.equal(s.compactions[0].summary, '压缩后的摘要');
});

test('log · 压缩事件没有摘要时 summary 为 null', () => {
  const text = [
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
  ].join('\n');
  const s = parseSessionLog(text);
  assert.equal(s.compactions[0].summary, null);
});

test('log · 工具调用与结果按 id 配对', () => {
  const text = [
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x1', name: 'Read', input: {} }] } }),
    line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x1', content: '结果' }] } }),
  ].join('\n');
  const s = parseSessionLog(text);
  assert.equal(s.toolCalls.length, 1);
  assert.equal(s.toolCalls[0].hasResult, true);
  assert.equal(s.toolCalls[0].resultContent, '结果');
});

test('log · 没有配对结果时 hasResult 为 false', () => {
  const text = line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'x1', name: 'Read', input: {} }] } });
  const s = parseSessionLog(text);
  assert.equal(s.toolCalls[0].hasResult, false);
});

test('log · turn 计数只算用户消息', () => {
  const text = [
    line({ type: 'user', message: { role: 'user', content: '第一轮' } }),
    line({ type: 'assistant', message: { content: [{ type: 'text', text: '回答' }] } }),
    line({ type: 'user', message: { role: 'user', content: '第二轮' } }),
  ].join('\n');
  const s = parseSessionLog(text);
  assert.equal(s.turns, 2);
});

test('log · 压缩摘要不计入 turn', () => {
  const text = [
    line({ type: 'user', message: { role: 'user', content: '第一轮' } }),
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: {} }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: '摘要' } }),
  ].join('\n');
  const s = parseSessionLog(text);
  assert.equal(s.turns, 1);
});

test('log · 坏行被记录而不是中断解析', () => {
  const text = ['{bad json', line({ type: 'user', message: { role: 'user', content: 'ok' } })].join('\n');
  const s = parseSessionLog(text);
  assert.equal(s.events.length, 1);
  assert.equal(s.malformed.length, 1);
  assert.equal(s.malformed[0].line, 1);
});

test('log · 非对象行被记为 malformed', () => {
  const s = parseSessionLog('[1,2,3]');
  assert.equal(s.malformed.length, 1);
});

test('log · 空行被忽略', () => {
  const s = parseSessionLog('\n\n' + line({ type: 'user', message: { content: 'x' } }) + '\n\n');
  assert.equal(s.events.length, 1);
  assert.equal(s.malformed.length, 0);
});

test('log · usage 被提取', () => {
  const s = parseSessionLog(
    line({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] }, usage: { input_tokens: 10, output_tokens: 2 } }),
  );
  assert.equal(s.events[0].usage.inputTokens, 10);
  assert.equal(s.events[0].usage.outputTokens, 2);
});

test('log · 压缩事件带 replacesFrom/replacesTo', () => {
  const s = parseSessionLog(
    line({ type: 'compaction', trigger: 'manual', replacesFrom: 3, replacesTo: 9, summary: 'x' }),
  );
  assert.equal(s.compactions[0].replacesFrom, 3);
  assert.equal(s.compactions[0].replacesTo, 9);
});

test('log · 压缩事件 kind 可自定义（handoff）', () => {
  const s = parseSessionLog(line({ type: 'compaction', kind: 'handoff', summary: '交接' }));
  assert.equal(s.compactions[0].kind, 'handoff');
});

test('log · buildSession 接受空数组', () => {
  const s = buildSession([]);
  assert.equal(s.events.length, 0);
  assert.equal(s.compactions.length, 0);
  assert.equal(s.turns, 0);
});

test('log · normalizeEvent 对未知角色归为 other', () => {
  const e = normalizeEvent({ foo: 'bar' }, 0);
  assert.equal(e.kind, 'other');
});

test('log · 事件序号连续', () => {
  const text = [
    line({ type: 'user', message: { content: 'a' } }),
    line({ type: 'assistant', message: { content: [{ type: 'text', text: 'b' }] } }),
  ].join('\n');
  const s = parseSessionLog(text);
  assert.deepEqual(s.events.map((e) => e.i), [0, 1]);
});
