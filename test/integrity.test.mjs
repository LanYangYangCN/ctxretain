import test from 'node:test';
import assert from 'node:assert/strict';

import { checkIntegrity, INTEGRITY_RULES } from '../src/integrity.mjs';
import { parseSessionLog } from '../src/log.mjs';

const line = (o) => JSON.stringify(o);

function session(lines) {
  return parseSessionLog(lines.join('\n'));
}

test('integrity · 干净日志没有 issue 且 trustworthy', () => {
  const s = session([
    line({ type: 'user', message: { role: 'user', content: '你好' } }),
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } }),
    line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
  ]);
  const r = checkIntegrity(s);
  assert.equal(r.issues.length, 0);
  assert.equal(r.trustworthy, true);
});

test('integrity · 工具调用没有配对结果报 CT001', () => {
  const s = session([
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } }),
  ]);
  const r = checkIntegrity(s);
  assert.ok(r.issues.some((i) => i.code === 'CT001'));
  assert.equal(r.trustworthy, false);
  assert.equal(r.unmatchedCallCount, 1);
});

test('integrity · 工具结果没有配对调用报 CT002', () => {
  const s = session([
    line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ghost', content: 'ok' }] } }),
  ]);
  const r = checkIntegrity(s);
  assert.ok(r.issues.some((i) => i.code === 'CT002'));
});

test('integrity · 压缩缺摘要报 CT003', () => {
  const s = session([
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 10 } }),
  ]);
  const r = checkIntegrity(s);
  assert.ok(r.issues.some((i) => i.code === 'CT003'));
});

test('integrity · 压缩缺 preTokens 报 CT004', () => {
  const s = session([
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: '摘要' } }),
  ]);
  const r = checkIntegrity(s);
  assert.ok(r.issues.some((i) => i.code === 'CT004'));
  assert.equal(r.trustworthy, true, 'CT004 是 warn，不应让证据层变成不可信');
});

test('integrity · 工具调用 id 重复报 CT005', () => {
  const s = session([
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'dup', name: 'Read', input: {} }] } }),
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'dup', name: 'Read', input: {} }] } }),
  ]);
  const r = checkIntegrity(s);
  assert.ok(r.issues.some((i) => i.code === 'CT005'));
});

test('integrity · 坏行报 CT006', () => {
  const s = parseSessionLog('{bad');
  const r = checkIntegrity(s);
  assert.ok(r.issues.some((i) => i.code === 'CT006'));
  assert.equal(r.trustworthy, false);
});

test('integrity · 压缩后没有工具调用报 CT007', () => {
  const s = session([
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 10 } }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: '摘要' } }),
  ]);
  const r = checkIntegrity(s);
  assert.ok(r.issues.some((i) => i.code === 'CT007'));
});

test('integrity · affectedCompactions 指向受影响的压缩', () => {
  const s = session([
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto', preTokens: 10 } }),
  ]);
  const r = checkIntegrity(s);
  assert.deepEqual(r.affectedCompactions, [0]);
});

test('integrity · error / warn 计数正确', () => {
  const s = session([
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } }),
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
  ]);
  const r = checkIntegrity(s);
  assert.ok(r.errorCount >= 1);
  assert.ok(r.warnCount >= 1);
});

test('integrity · 规则表每条都有必需字段', () => {
  for (const [code, meta] of Object.entries(INTEGRITY_RULES)) {
    assert.equal(meta.code, code);
    assert.ok(meta.title);
    assert.ok(meta.detail);
    assert.ok(['error', 'warn'].includes(meta.severity));
  }
});
