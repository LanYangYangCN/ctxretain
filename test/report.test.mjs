import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { renderText, renderMarkdown, renderJson, renderRules } from '../src/report.mjs';
import { analyzeSession, RULES } from '../src/analyze.mjs';
import { INTEGRITY_RULES } from '../src/integrity.mjs';
import { parseSpecText, parseSessionLog } from '../src/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, '..', 'examples', 'fixtures');

const load = (name) => parseSessionLog(readFileSync(join(FIX, `${name}.jsonl`), 'utf8'));
const loadSpec = () => parseSpecText(readFileSync(join(FIX, 'spec.payment.json'), 'utf8'));
const analyze = (name) => analyzeSession(load(name), loadSpec());

test('report · 文本报告包含状态与规模', () => {
  const out = renderText(analyze('session-payment'), { sourceName: 'session-payment.jsonl' });
  assert.ok(out.includes('ctxretain'));
  assert.ok(out.includes('session-payment.jsonl'));
  assert.ok(out.includes('FAIL'));
  assert.ok(out.includes('压缩 1 次'));
});

test('report · 文本报告四个段落都在', () => {
  const out = renderText(analyze('session-payment'));
  assert.ok(out.includes('证据层'));
  assert.ok(out.includes('生存判定'));
  assert.ok(out.includes('归因'));
  assert.ok(out.includes('净收益核算'));
  assert.ok(out.includes('汇总'));
});

test('report · 文本报告列出三条事实与判定', () => {
  const out = renderText(analyze('session-payment'));
  assert.ok(out.includes('no-billing-schema'));
  assert.ok(out.includes('auth-endpoint'));
  assert.ok(out.includes('datasource-env'));
  assert.ok(out.includes('削弱'));
  assert.ok(out.includes('丢失'));
});

test('report · 文本报告显式写出净亏', () => {
  const out = renderText(analyze('session-payment'));
  assert.ok(out.includes('净亏'));
  assert.ok(out.includes('省下的 token 不够赔重复获取的'));
});

test('report · 文本报告净赚时不出现净亏警告', () => {
  const out = renderText(analyze('session-clean'));
  assert.ok(out.includes('PASS'));
  assert.ok(!out.includes('省下的 token 不够赔重复获取的'));
});

test('report · 证据层不可信时给出低置信提示', () => {
  const out = renderText(analyze('session-truncated'));
  assert.ok(out.includes('UNTRUSTED'));
  assert.ok(out.includes('低置信'));
});

test('report · 证据层无问题时给出肯定结论', () => {
  const out = renderText(analyze('session-clean'));
  assert.ok(out.includes('未发现问题，日志可作为结论依据'));
});

test('report · 方向反转在文本报告里用 ! 标记', () => {
  const out = renderText(analyze('session-inversion'));
  assert.ok(out.includes('CR001'));
  assert.ok(out.includes('反转'));
});

test('report · 归因段落列出规则码', () => {
  const out = renderText(analyze('session-payment'));
  assert.ok(out.includes('CR002'));
  assert.ok(out.includes('CR003'));
  assert.ok(out.includes('CR004'));
  assert.ok(out.includes('CR005'));
});

test('report · 没有事实时提示开启启发式发现', () => {
  const s = parseSessionLog(
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }),
  );
  const out = renderText(analyzeSession(s, null, {}));
  assert.ok(out.includes('--discover'));
});

test('report · 无压缩会话提示没有压缩事件', () => {
  const s = parseSessionLog(
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }),
  );
  const out = renderText(analyzeSession(s, null, {}));
  assert.ok(out.includes('本次会话没有压缩事件'));
});

test('report · 净收益表格给出正负号', () => {
  const out = renderText(analyze('session-payment'));
  assert.ok(out.includes('-171'));
});

test('report · 汇总段落给出完整存活率', () => {
  const out = renderText(analyze('session-clean'));
  assert.ok(out.includes('完整存活率 100.0%'));
});

test('report · Markdown 报告有标题与关键小节', () => {
  const out = renderMarkdown(analyze('session-payment'), { sourceName: 'a.jsonl' });
  assert.ok(out.startsWith('# 上下文压缩保真度审计'));
  assert.ok(out.includes('## 证据层'));
  assert.ok(out.includes('## 归因'));
  assert.ok(out.includes('## 净收益'));
  assert.ok(out.includes('## 汇总'));
});

test('report · Markdown 归因用表格', () => {
  const out = renderMarkdown(analyze('session-payment'));
  // v0.2.0：多了「可恢复性」一列
  assert.ok(out.includes('| 事实 | 判定 | 可恢复性 | 压缩点 | 原因 |'));
  assert.ok(out.includes('`auth-endpoint`'));
});

test('report · Markdown 净收益用表格', () => {
  const out = renderMarkdown(analyze('session-payment'));
  assert.ok(out.includes('| 压缩 | 直接省 | 重取罚 | 净收益 | 判定 |'));
  assert.ok(out.includes('净亏'));
});

test('report · Markdown 干净会话给勾', () => {
  const out = renderMarkdown(analyze('session-clean'));
  assert.ok(out.includes('✅ 没有受控事实被削弱或丢失'));
});

test('report · Markdown 无压缩时给说明文字', () => {
  const s = parseSessionLog(
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } }),
  );
  const out = renderMarkdown(analyzeSession(s, null, {}));
  assert.ok(out.includes('_本次会话没有压缩事件_'));
});

test('report · JSON 报告是合法 JSON', () => {
  const out = renderJson(analyze('session-payment'));
  const obj = JSON.parse(out);
  assert.equal(obj.status, 'fail');
  assert.equal(obj.trustworthy, true);
});

test('report · JSON 报告含 CI 需要的字段', () => {
  const obj = JSON.parse(renderJson(analyze('session-payment')));
  assert.ok(obj.stats);
  assert.ok(obj.survival.summary);
  assert.ok(Array.isArray(obj.survival.findings));
  assert.ok(Array.isArray(obj.blame));
  assert.ok(obj.accounting.summary);
  assert.ok(Array.isArray(obj.issues));
  assert.ok(obj.integrity);
});

test('report · JSON 报告保留证据层问题', () => {
  const obj = JSON.parse(renderJson(analyze('session-truncated')));
  assert.equal(obj.trustworthy, false);
  assert.ok(obj.integrity.issues.length > 0);
});

test('report · 规则表文本列出全部行为层规则', () => {
  const out = renderRules('text');
  for (const code of Object.keys(RULES)) {
    assert.ok(out.includes(code), `缺 ${code}`);
  }
});

test('report · 规则表文本列出全部证据层规则', () => {
  const out = renderRules('text');
  for (const code of Object.keys(INTEGRITY_RULES)) {
    assert.ok(out.includes(code), `缺 ${code}`);
  }
});

test('report · 规则表 JSON 可解析且分两组', () => {
  const obj = JSON.parse(renderRules('json'));
  assert.equal(Object.keys(obj.behavior).length, Object.keys(RULES).length);
  assert.equal(Object.keys(obj.integrity).length, Object.keys(INTEGRITY_RULES).length);
});

test('report · 规则表文本含级别列', () => {
  const out = renderRules('text');
  assert.ok(out.includes('error'));
  assert.ok(out.includes('warn'));
  assert.ok(out.includes('info'));
});
