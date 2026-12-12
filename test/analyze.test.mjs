import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  analyzeSession,
  aggregateSessions,
  collectFacts,
  resolveFactValue,
  RULES,
} from '../src/analyze.mjs';
import { parseSpecText, parseSessionLog } from '../src/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, '..', 'examples', 'fixtures');

const load = (name) => parseSessionLog(readFileSync(join(FIX, `${name}.jsonl`), 'utf8'));
const loadSpec = () => parseSpecText(readFileSync(join(FIX, 'spec.payment.json'), 'utf8'));

const line = (o) => JSON.stringify(o);

test('analyze · 规则表前缀与级别完整', () => {
  assert.deepEqual(
    Object.keys(RULES).sort(),
    ['CR001', 'CR002', 'CR003', 'CR004', 'CR005', 'CR010', 'CR020', 'CR021'],
  );
  assert.equal(RULES.CR001.severity, 'error');
  assert.equal(RULES.CR002.severity, 'error');
  assert.equal(RULES.CR003.severity, 'warn');
  assert.equal(RULES.CR004.severity, 'warn');
  assert.equal(RULES.CR005.severity, 'warn');
  assert.equal(RULES.CR010.severity, 'info');
  // v0.2.0 新增：可恢复性两条
  assert.equal(RULES.CR020.severity, 'warn');
  assert.equal(RULES.CR021.severity, 'error');
});

test('analyze · 规则表每条都有标题与说明', () => {
  for (const [code, r] of Object.entries(RULES)) {
    assert.equal(r.code, code);
    assert.ok(r.title && r.title.length > 0, `${code} 缺标题`);
    assert.ok(r.detail && r.detail.length > 0, `${code} 缺说明`);
  }
});

test('analyze · resolveFactValue 解析 literal', () => {
  const spec = loadSpec();
  const f = spec.facts[0];
  const r = resolveFactValue(f, '不要碰 billing schema 是硬要求');
  assert.equal(r.value, '不要碰 billing schema');
  assert.equal(r.resolved, true);
});

test('analyze · resolveFactValue literal 未出现时 resolved=false', () => {
  const spec = loadSpec();
  const r = resolveFactValue(spec.facts[0], '今天天气不错');
  assert.equal(r.resolved, false);
});

test('analyze · resolveFactValue 解析 regex 并回填命中文本', () => {
  const spec = loadSpec();
  const r = resolveFactValue(spec.facts[1], '登录接口是 /api/auth/login，别动');
  assert.equal(r.value, '/api/auth/login');
  assert.equal(r.resolved, true);
});

test('analyze · resolveFactValue regex 未命中', () => {
  const spec = loadSpec();
  const r = resolveFactValue(spec.facts[1], '没有提到任何接口');
  assert.equal(r.resolved, false);
});

test('analyze · resolveFactValue 非法 regex 不抛异常', () => {
  const r = resolveFactValue(
    { id: 'x', kind: 'constraint', match: { kind: 'regex', regex: '([', flags: '' } },
    'abc',
  );
  assert.equal(r.resolved, false);
  assert.ok(r.detail.includes('regex 非法'));
});

test('analyze · resolveFactValue 无匹配器时取显式 value', () => {
  const r = resolveFactValue({ id: 'x', kind: 'constraint', value: '不要动它' }, 'abc');
  assert.equal(r.value, '不要动它');
  assert.equal(r.resolved, true);
});

test('analyze · collectFacts 只用契约事实', () => {
  const s = load('session-payment');
  const facts = collectFacts(loadSpec(), s, {});
  assert.equal(facts.length, 3);
  assert.equal(facts.filter((f) => f.source === 'declared').length, 3);
});

test('analyze · collectFacts 启发式发现补充事实', () => {
  const s = load('session-payment');
  const facts = collectFacts(null, s, { discover: true });
  assert.ok(facts.length > 0);
  assert.equal(facts.filter((f) => f.source === 'heuristic').length, facts.length);
  assert.equal(facts.filter((f) => f.source === 'declared').length, 0);
});

test('analyze · collectFacts 启发式发现受类型白名单约束', () => {
  const s = load('session-payment');
  const facts = collectFacts(null, s, { discover: true, discoverKinds: ['constraint'] });
  assert.ok(facts.length > 0);
  assert.equal(facts.filter((f) => f.kind !== 'constraint').length, 0);
});

test('analyze · collectFacts 启发式发现有数量上限', () => {
  const s = load('session-payment');
  const facts = collectFacts(null, s, { discover: true, maxCandidates: 5 });
  assert.ok(facts.length <= 5);
});

test('analyze · collectFacts 契约与启发式去重', () => {
  const s = load('session-payment');
  const facts = collectFacts(loadSpec(), s, { discover: true });
  const keys = facts.map((f) => `${f.kind}::${f.value}`);
  assert.equal(new Set(keys).size, keys.length);
});

test('analyze · 干净会话判定为 pass', () => {
  const r = analyzeSession(load('session-clean'), loadSpec());
  assert.equal(r.status, 'pass');
  assert.equal(r.trustworthy, true);
  assert.equal(r.stats.errorIssues, 0);
  assert.equal(r.stats.warnIssues, 0);
});

test('analyze · 干净会话三条事实全部存活', () => {
  const r = analyzeSession(load('session-clean'), loadSpec());
  assert.equal(r.survival.summary.counts.survived, 3);
  assert.equal(r.survival.summary.survivalRate, 1);
});

test('analyze · 丢失事实触发 CR002', () => {
  const r = analyzeSession(load('session-payment'), loadSpec());
  const cr2 = r.issues.filter((i) => i.code === 'CR002');
  assert.equal(cr2.length, 2);
  assert.ok(cr2.every((i) => i.severity === 'error'));
});

test('analyze · 削弱事实触发 CR003', () => {
  const r = analyzeSession(load('session-payment'), loadSpec());
  const cr3 = r.issues.filter((i) => i.code === 'CR003');
  assert.equal(cr3.length, 1);
  assert.equal(cr3[0].factId, 'no-billing-schema');
});

test('analyze · 净亏触发 CR004', () => {
  const r = analyzeSession(load('session-payment'), loadSpec());
  const cr4 = r.issues.filter((i) => i.code === 'CR004');
  assert.equal(cr4.length, 1);
  assert.equal(r.accounting.perCompaction[0].verdict, 'negative');
});

test('analyze · 陈旧重取触发 CR005', () => {
  const r = analyzeSession(load('session-payment'), loadSpec());
  const cr5 = r.issues.filter((i) => i.code === 'CR005');
  assert.equal(cr5.length, 1);
  assert.ok(cr5[0].detail.includes('陈旧重取'));
});

test('analyze · 方向反转触发 CR001 且优先级最高', () => {
  const r = analyzeSession(load('session-inversion'), loadSpec());
  const cr1 = r.issues.filter((i) => i.code === 'CR001');
  assert.equal(cr1.length, 1);
  assert.equal(cr1[0].severity, 'error');
  assert.equal(r.blame[0].verdict, 'inverted');
});

test('analyze · 全程存活触发 CR010', () => {
  const r = analyzeSession(load('session-clean'), loadSpec());
  const cr10 = r.issues.filter((i) => i.code === 'CR010');
  assert.equal(cr10.length, 3);
  assert.ok(cr10.every((i) => i.severity === 'info'));
});

test('analyze · 证据层不可信时状态为 untrusted', () => {
  const r = analyzeSession(load('session-truncated'), loadSpec());
  assert.equal(r.status, 'untrusted');
  assert.equal(r.trustworthy, false);
});

test('analyze · 证据层不可信时行为层结论仍然给出但不参与定级', () => {
  const r = analyzeSession(load('session-truncated'), loadSpec());
  // 行为层照样算，但 status 被证据层接管
  assert.ok(r.survival.findings.length > 0);
  assert.equal(r.status, 'untrusted');
});

test('analyze · 无压缩会话不产生净收益条目', () => {
  const s = parseSessionLog(
    line({ type: 'user', message: { role: 'user', content: '随便说点什么' } }),
  );
  const r = analyzeSession(s, null, {});
  assert.equal(r.accounting.perCompaction.length, 0);
  assert.equal(r.stats.compactionCount, 0);
});

test('analyze · scope 限定 turn 范围', () => {
  const s = load('session-payment');
  const turn = s.compactions[0].turn;

  const inside = loadSpec();
  inside.facts[0].scope = { turns: turn };
  const r1 = analyzeSession(s, inside);
  assert.ok(r1.facts.some((f) => f.id === 'no-billing-schema'));

  const outside = loadSpec();
  outside.facts[0].scope = { turns: turn - 1 };
  const r2 = analyzeSession(s, outside);
  assert.equal(r2.facts.filter((f) => f.id === 'no-billing-schema').length, 0);
});

test('analyze · scope 限定压缩序号范围', () => {
  const spec = loadSpec();
  spec.facts[0].scope = { from: 5 };
  const r = analyzeSession(load('session-payment'), spec);
  // 唯一一次压缩的 index 是 0 < 5 → 整条事实被摘掉
  assert.equal(r.facts.filter((f) => f.id === 'no-billing-schema').length, 0);
});

test('analyze · 归因给出压缩点与判定', () => {
  const r = analyzeSession(load('session-payment'), loadSpec());
  const b = r.blame.find((x) => x.factId === 'no-billing-schema');
  assert.equal(b.verdict, 'weakened');
  assert.equal(b.compactionIndex, 0);
  assert.ok(b.reason.length > 0);
});

test('analyze · 归因轨迹包含每次压缩的判定', () => {
  const r = analyzeSession(load('session-payment'), loadSpec());
  const b = r.blame.find((x) => x.factId === 'no-billing-schema');
  assert.equal(b.chain.length, 1);
  assert.equal(b.chain[0].verdict, 'weakened');
});

test('analyze · 统计字段完整', () => {
  const r = analyzeSession(load('session-payment'), loadSpec());
  assert.equal(r.stats.compactionCount, 1);
  assert.equal(r.stats.toolCallCount, 5);
  assert.equal(r.stats.errorIssues, 2);
  assert.equal(r.stats.warnIssues, 3);
});

test('analyze · 声明事实与启发式事实计数分开', () => {
  const r = analyzeSession(load('session-payment'), loadSpec(), { discover: true });
  assert.equal(r.declaredFactCount, 3);
  assert.ok(r.heuristicFactCount > 0);
  assert.equal(r.factCount, r.declaredFactCount + r.heuristicFactCount);
});

test('analyze · 跨会话聚合统计存活比例', () => {
  const results = [
    analyzeSession(load('session-clean'), loadSpec()),
    analyzeSession(load('session-payment'), loadSpec()),
  ];
  const agg = aggregateSessions(results);
  assert.equal(agg.sessions, 2);
  assert.equal(agg.survival.total, 6);
  assert.equal(agg.survival.successes, 3);
});

test('analyze · 跨会话聚合统计状态分布', () => {
  const results = [
    analyzeSession(load('session-clean'), loadSpec()),
    analyzeSession(load('session-payment'), loadSpec()),
    analyzeSession(load('session-truncated'), loadSpec()),
  ];
  const agg = aggregateSessions(results);
  assert.deepEqual(agg.statusCounts, { pass: 1, fail: 1, untrusted: 1 });
});

test('analyze · 跨会话聚合空输入', () => {
  const agg = aggregateSessions([]);
  assert.equal(agg.sessions, 0);
  assert.equal(agg.survival.total, 0);
});

test('analyze · 净收益为负时汇总也反映为负', () => {
  const agg = aggregateSessions([analyzeSession(load('session-payment'), loadSpec())]);
  assert.ok(agg.accounting.totalNetBenefit < 0);
  assert.equal(agg.accounting.negativeCompactions, 1);
});
