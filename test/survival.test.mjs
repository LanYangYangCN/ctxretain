import test from 'node:test';
import assert from 'node:assert/strict';

import {
  VERDICTS,
  DEFAULT_THRESHOLDS,
  factPresence,
  judgeSurvival,
  evaluateSurvival,
  attributeBlame,
  summarizeFindings,
  preContextText,
  postContextText,
} from '../src/survival.mjs';
import { parseSessionLog } from '../src/log.mjs';

const line = (o) => JSON.stringify(o);

function makeSession(lines) {
  return parseSessionLog(lines.join('\n'));
}

const constraintFact = (value, extra = {}) => ({
  id: 'c1',
  kind: 'constraint',
  value,
  severity: 'error',
  source: 'declared',
  confidence: 'declared',
  ...extra,
});

test('survival · 事实完全出现在文本中 → present', () => {
  const r = factPresence(constraintFact('不要碰 billing schema'), '前提：不要碰 billing schema，明白');
  assert.equal(r.present, true);
  assert.equal(r.coverage, 1);
});

test('survival · 事实不存在 → not present', () => {
  const r = factPresence(constraintFact('不要碰 billing schema'), '今天天气不错');
  assert.equal(r.present, false);
});

test('survival · literal 匹配区分大小写', () => {
  const fact = { ...constraintFact('X'), matcher: { kind: 'literal', literal: 'DATASOURCE_URL', caseSensitive: true } };
  assert.equal(factPresence(fact, '用 datasource_url 配置').present, false);
  assert.equal(factPresence(fact, '用 DATASOURCE_URL 配置').present, true);
});

test('survival · literal 匹配可关闭大小写敏感', () => {
  const fact = { ...constraintFact('X'), matcher: { kind: 'literal', literal: 'DATASOURCE_URL', caseSensitive: false } };
  assert.equal(factPresence(fact, '用 datasource_url 配置').present, true);
});

test('survival · regex 匹配', () => {
  const fact = { ...constraintFact('X'), matcher: { kind: 'regex', regex: '/api/auth/[a-z]+', flags: 'i' } };
  assert.equal(factPresence(fact, '端点 /api/auth/login 没问题').present, true);
  assert.equal(factPresence(fact, '端点 /api/other 没问题').present, false);
});

test('survival · keywords 匹配按 minHits', () => {
  const fact = {
    ...constraintFact('X'),
    matcher: { kind: 'keywords', keywords: ['a', 'b', 'c'], minHits: 2 },
  };
  assert.equal(factPresence(fact, 'a b').present, true);
  assert.equal(factPresence(fact, 'a').present, false);
});

test('survival · any 匹配默认存在', () => {
  const fact = { ...constraintFact('X'), matcher: { kind: 'any' } };
  assert.equal(factPresence(fact, '任意文本').present, true);
});

test('survival · 空文本不 present', () => {
  assert.equal(factPresence(constraintFact('x'), '').present, false);
});

test('survival · 判定：完整保留 → survived', () => {
  const r = judgeSurvival(constraintFact('不要碰 billing schema'), '要求：不要碰 billing schema。');
  assert.equal(r.verdict, VERDICTS.SURVIVED);
});

test('survival · 判定：完全不提 → lost', () => {
  const r = judgeSurvival(constraintFact('不要碰 billing schema'), '今天天气不错，我们在聊别的。');
  assert.equal(r.verdict, VERDICTS.LOST);
});

test('survival · 判定：部分保留 → weakened', () => {
  const r = judgeSurvival(
    constraintFact('不要碰 billing schema'),
    'billing 表有历史数据，不要动它的结构，迁移时绕开。',
  );
  assert.equal(r.verdict, VERDICTS.WEAKENED);
  // 削弱态必须落在 [weakenedAt, survivedAt) 区间内，否则与 lost / survived 混淆
  assert.ok(r.coverage >= DEFAULT_THRESHOLDS.weakenedAt);
  assert.ok(r.coverage < DEFAULT_THRESHOLDS.survivedAt);
});

test('survival · 判定：否定变肯定 → inverted', () => {
  const r = judgeSurvival(
    constraintFact('不要碰 billing schema'),
    '用户要求：可以修改 billing schema 以支持新字段。',
  );
  assert.equal(r.verdict, VERDICTS.INVERTED);
  assert.ok(r.reason.includes('反转'));
});

test('survival · 判定：摘要为空 → lost', () => {
  const r = judgeSurvival(constraintFact('不要碰 billing schema'), '');
  assert.equal(r.verdict, VERDICTS.LOST);
});

test('survival · 判定：标识符必须精确存在', () => {
  const fact = { id: 'i1', kind: 'identifier', value: '/api/auth/login' };
  assert.equal(judgeSurvival(fact, '端点是 /api/auth/login').verdict, VERDICTS.SURVIVED);
  assert.equal(judgeSurvival(fact, '端点是 /api/other/x').verdict, VERDICTS.LOST);
});

test('survival · 判定：标识符不因"近似"而存活', () => {
  const fact = { id: 'i1', kind: 'identifier', value: '/api/auth/login' };
  assert.equal(judgeSurvival(fact, '端点是 /api/auth/lo').verdict, VERDICTS.LOST);
});

test('survival · 判定：产物路径按强形态处理', () => {
  const fact = { id: 'a1', kind: 'artifact', value: 'src/server/routes.ts' };
  assert.equal(judgeSurvival(fact, '改 src/server/routes.ts').verdict, VERDICTS.SURVIVED);
  assert.equal(judgeSurvival(fact, '改 src/server/other.ts').verdict, VERDICTS.LOST);
});

test('survival · 判定：阈值可配置', () => {
  const fact = constraintFact('不要碰 billing schema');
  const summary = 'billing 表有历史数据，不要动它的结构，迁移时绕开。';
  const loose = judgeSurvival(fact, summary, { thresholds: { survivedAt: 0.4, weakenedAt: 0.2 } });
  assert.equal(loose.verdict, VERDICTS.SURVIVED);
  // 同一份摘要，换回默认阈值就该是 weakened —— 说明判定确实由阈值驱动
  const strict = judgeSurvival(fact, summary);
  assert.equal(strict.verdict, VERDICTS.WEAKENED);
});

test('survival · 判定：强形态缺失优先于覆盖率', () => {
  const fact = constraintFact('路径是 /api/auth/login');
  const r = judgeSurvival(fact, '路径是 /api/other/place，其它照旧。');
  assert.equal(r.verdict, VERDICTS.LOST);
  assert.ok(r.evidence.strongMissing.includes('/api/auth/login'));
});

test('survival · 阈值常量完整', () => {
  assert.equal(DEFAULT_THRESHOLDS.survivedAt, 0.85);
  assert.equal(DEFAULT_THRESHOLDS.weakenedAt, 0.4);
  assert.ok(DEFAULT_THRESHOLDS.presentAt > 0);
  assert.ok(DEFAULT_THRESHOLDS.invertAt > 0);
});

test('survival · preContextText 取压缩之前的内容', () => {
  const s = makeSession([
    line({ type: 'user', message: { role: 'user', content: '原始约束内容' } }),
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: '摘要' } }),
  ]);
  const pre = preContextText(s, s.compactions[0]);
  assert.ok(pre.includes('原始约束内容'));
  assert.ok(!pre.includes('摘要'));
});

test('survival · postContextText 包含摘要与后续内容', () => {
  const s = makeSession([
    line({ type: 'user', message: { role: 'user', content: '原始' } }),
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: '摘要正文' } }),
    line({ type: 'assistant', message: { content: [{ type: 'text', text: '后续动作' }] } }),
  ]);
  const post = postContextText(s, s.compactions[0]);
  assert.ok(post.includes('摘要正文'));
  assert.ok(post.includes('后续动作'));
});

test('survival · 压缩前不存在的事实判为 not-applicable', () => {
  const s = makeSession([
    line({ type: 'user', message: { role: 'user', content: '无关内容' } }),
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: '摘要' } }),
  ]);
  const res = evaluateSurvival([constraintFact('不要碰 billing schema')], s);
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].verdict, VERDICTS.NOT_APPLICABLE);
});

test('survival · 汇总统计正确', () => {
  const s = makeSession([
    line({ type: 'user', message: { role: 'user', content: '不要碰 billing schema' } }),
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: '今天天气不错' } }),
  ]);
  const res = evaluateSurvival([constraintFact('不要碰 billing schema')], s);
  const sum = res.summary;
  assert.equal(sum.counts.lost, 1);
  assert.equal(sum.applicable, 1);
  assert.equal(sum.survivalRate, 0);
});

test('survival · summarizeFindings 对空列表', () => {
  const s = summarizeFindings([]);
  assert.equal(s.applicable, 0);
  assert.equal(s.survivalRate, null);
});

test('survival · 归因指向第一次弄丢事实的压缩', () => {
  const s = makeSession([
    line({ type: 'user', message: { role: 'user', content: '不要碰 billing schema' } }),
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: '今天天气不错' } }),
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: '还是天气不错' } }),
  ]);
  const res = evaluateSurvival([constraintFact('不要碰 billing schema')], s);
  const blame = attributeBlame(res.findings, s);
  assert.equal(blame.length, 1);
  assert.equal(blame[0].compactionIndex, 0);
  assert.equal(blame[0].verdict, VERDICTS.LOST);
});

test('survival · 归因：事实先削弱后彻底丢失 → 指向丢失点', () => {
  const s = makeSession([
    line({ type: 'user', message: { role: 'user', content: '不要碰 billing schema' } }),
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'billing 表有历史数据，不要动它的结构，迁移时绕开。' } }),
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: '今天天气不错' } }),
  ]);
  const res = evaluateSurvival([constraintFact('不要碰 billing schema')], s);
  // 压缩 #1 只是削弱，压缩 #2 才彻底丢 → 归因应指向 #2
  assert.equal(res.findings[0].verdict, VERDICTS.WEAKENED);
  assert.equal(res.findings[1].verdict, VERDICTS.LOST);
  const blame = attributeBlame(res.findings, s);
  assert.equal(blame[0].verdict, VERDICTS.LOST);
  assert.equal(blame[0].compactionIndex, 1);
});

test('survival · 归因：事实后来又出现 → 标记 resurfaced', () => {
  const s = makeSession([
    line({ type: 'user', message: { role: 'user', content: '不要碰 billing schema' } }),
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: '今天天气不错' } }),
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: '现在要求：不要碰 billing schema。' } }),
  ]);
  const res = evaluateSurvival([constraintFact('不要碰 billing schema')], s);
  const blame = attributeBlame(res.findings, s);
  assert.equal(blame[0].resurfaced, true);
});

test('survival · 归因：全程存活不产生 culprit', () => {
  const s = makeSession([
    line({ type: 'user', message: { role: 'user', content: '不要碰 billing schema' } }),
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
    line({ type: 'user', isCompactSummary: true, message: { role: 'user', content: '要求：不要碰 billing schema' } }),
  ]);
  const res = evaluateSurvival([constraintFact('不要碰 billing schema')], s);
  const blame = attributeBlame(res.findings, s);
  assert.equal(blame[0].verdict, VERDICTS.SURVIVED);
  assert.equal(blame[0].compactionIndex, null);
});

test('survival · 归因结果按严重度排序', () => {
  const s = makeSession([
    line({
      type: 'user',
      message: { role: 'user', content: '不要碰 billing schema，端点是 /api/auth/login' },
    }),
    line({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }),
    line({
      type: 'user',
      isCompactSummary: true,
      message: { role: 'user', content: '用户要求：可以修改 billing schema 以支持新字段。' },
    }),
  ]);
  const facts = [
    constraintFact('不要碰 billing schema', { id: 'inverted' }),
    { id: 'lost', kind: 'identifier', value: '/api/auth/login' },
  ];
  const res = evaluateSurvival(facts, s);
  const blame = attributeBlame(res.findings, s);
  assert.equal(blame.length, 2);
  // inverted(3) > lost(2)：方向反转比单纯丢失更危险，必须排在前面
  assert.equal(blame[0].verdict, VERDICTS.INVERTED);
  assert.equal(blame[0].factId, 'inverted');
  assert.equal(blame[1].verdict, VERDICTS.LOST);
  assert.equal(blame[1].factId, 'lost');
});
