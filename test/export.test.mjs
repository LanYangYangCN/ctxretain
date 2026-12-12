/**
 * export.test.mjs —— promptregress 闭环导出的测试
 *
 * 最关键的一条：**导出的用例必须符合 promptregress 的 cases 结构**，
 * 否则闭环是假的。这里直接用 promptregress 的 loadCases 做校验 ——
 * 不 import（那是另一个项目），而是**按它的 schema 规则复刻校验**，
 * 并在 test/e2e.test.mjs 里做一次真跨项目验证。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  deriveAssertions,
  exportCases,
  extractLiteralsFromRegex,
  minimalRequiredTokens,
  truncateContext,
  EXPORT_VERSION,
  MAX_CONTEXT_CHARS,
} from '../src/export.mjs';

const ASSERTION_TYPES = [
  'contains', 'notContains', 'matches', 'notMatches', 'equals', 'notEquals',
  'jsonSchema', 'tokenF1', 'similar', 'maxTokens', 'minTokens',
];

function makeFact(overrides = {}) {
  return {
    id: 'no-billing-schema',
    kind: 'constraint',
    value: '不要碰 billing schema',
    severity: 'error',
    source: 'declared',
    confidence: 'declared',
    description: '计费表结构不能动',
    matcher: { kind: 'literal', literal: '不要碰 billing schema', caseSensitive: false },
    scope: null,
    recovery: 'mustCarry',
    ...overrides,
  };
}

function makeResult(findings, facts = [makeFact()]) {
  return {
    status: 'fail',
    trustworthy: true,
    facts,
    factCount: facts.length,
    survival: { summary: {}, findings },
    accounting: { perCompaction: [{ compactionIndex: 0, summary: '摘要正文' }], summary: {} },
    issues: [],
    stats: {},
    recovery: { summary: {} },
  };
}

test('export · deriveAssertions: literal → contains', () => {
  const a = deriveAssertions(makeFact());
  assert.deepEqual(a, [{ type: 'contains', value: '不要碰 billing schema' }]);
});

test('export · deriveAssertions: regex → matches', () => {
  const a = deriveAssertions(makeFact({ matcher: { kind: 'regex', regex: '/api/auth/login', flags: 'i' } }));
  assert.deepEqual(a, [{ type: 'matches', value: '/api/auth/login' }]);
});

test('export · deriveAssertions: keywords → 每个关键词一条断言', () => {
  // 决策 1：不能合成并集。并集断言在 promptregress 里是"任一命中即通过"，
  // 会把"只保住一半"判成通过，正好与 ctxretain 的语义相反。
  const a = deriveAssertions(makeFact({ matcher: { kind: 'keywords', keywords: ['billing', 'schema'] } }));
  assert.equal(a.length, 2);
  assert.deepEqual(a, [
    { type: 'contains', value: 'billing' },
    { type: 'contains', value: 'schema' },
  ]);
});

test('export · deriveAssertions: any → 不导出', () => {
  assert.deepEqual(deriveAssertions(makeFact({ matcher: { kind: 'any', any: true } })), []);
});

test('export · deriveAssertions: 空值不导出', () => {
  assert.deepEqual(deriveAssertions(makeFact({ matcher: { kind: 'literal', literal: '' } })), []);
});

test('export · deriveAssertions 产出的类型都在 promptregress 的合法集合里', () => {
  for (const matcher of [
    { kind: 'literal', literal: 'x' },
    { kind: 'regex', regex: 'x' },
    { kind: 'keywords', keywords: ['a'] },
  ]) {
    for (const a of deriveAssertions(makeFact({ matcher }))) {
      assert.ok(ASSERTION_TYPES.includes(a.type), `未知断言类型：${a.type}`);
    }
  }
});

test('export · minimalRequiredTokens: literal → 字面量本身', () => {
  assert.deepEqual(minimalRequiredTokens(makeFact()), ['不要碰 billing schema']);
});

test('export · minimalRequiredTokens: keywords → 全部关键词', () => {
  const t = minimalRequiredTokens(makeFact({ matcher: { kind: 'keywords', keywords: ['a', 'b'] } }));
  assert.deepEqual(t, ['a', 'b']);
});

test('export · minimalRequiredTokens: 没有 matcher 时挑硬成分', () => {
  const t = minimalRequiredTokens(makeFact({ matcher: null, value: '见 /api/v1/users 端点' }));
  assert.ok(t.length >= 1);
});

test('export · extractLiteralsFromRegex: 路径字面量完整保留', () => {
  // 斜杠是正则里最有价值的字面量，不能被当成元字符切开
  assert.deepEqual(extractLiteralsFromRegex('/api/auth/login'), ['api/auth/login']);
});

test('export · extractLiteralsFromRegex: 元字符处切开', () => {
  assert.deepEqual(extractLiteralsFromRegex('/api/v\\d+/users'), ['api/v', 'users']);
});

test('export · extractLiteralsFromRegex: 纯元字符 → 空', () => {
  assert.deepEqual(extractLiteralsFromRegex('.*'), []);
});

test('export · extractLiteralsFromRegex: 排除纯标点碎片', () => {
  // "://" 是正则语法的碎片，不是可保留的内容
  const out = extractLiteralsFromRegex('^https?://(.+)$');
  assert.ok(!out.includes('://'));
});

test('export · extractLiteralsFromRegex: 转义点号处切开', () => {
  assert.deepEqual(extractLiteralsFromRegex('src/routes/index\\.ts'), ['src/routes/index']);
});

test('export · truncateContext: 短文本原样返回', () => {
  assert.equal(truncateContext('短'), '短');
});

test('export · truncateContext: 长文本保留头尾并标注省略', () => {
  const long = 'A'.repeat(3000) + 'B'.repeat(3000);
  const out = truncateContext(long, 1000);
  assert.ok(out.length < long.length);
  assert.ok(out.includes('中间省略'));
  assert.ok(out.startsWith('A'));
  assert.ok(out.endsWith('B'));
});

test('export · 导出的 vars.context 被截断到上限内', () => {
  const huge = 'X'.repeat(50000);
  const result = makeResult([
    { factId: 'no-billing-schema', verdict: 'lost', coverage: 0, reason: 'x', compactionIndex: 0, preContext: huge },
  ]);
  const out = exportCases(result);
  assert.ok(out.cases[0].vars.context.length <= MAX_CONTEXT_CHARS + 200);
});

test('export · 导出结构符合 promptregress 的 cases schema', () => {
  const result = makeResult([
    { factId: 'no-billing-schema', verdict: 'lost', coverage: 0, reason: '丢了', compactionIndex: 0, preContext: '原始上下文', actualSummary: '摘要正文' },
  ]);
  const out = exportCases(result);
  assert.equal(out.version, EXPORT_VERSION);
  assert.equal(typeof out.name, 'string');
  assert.ok(Array.isArray(out.cases));
  assert.equal(out.cases.length, 1);

  const c = out.cases[0];
  assert.equal(typeof c.id, 'string');
  assert.equal(typeof c.prompt, 'string');
  assert.ok(c.prompt.includes('{{context}}'), 'prompt 必须引用 vars 里的占位符');
  assert.ok(c.vars && typeof c.vars.context === 'string');
  assert.ok(Array.isArray(c.assertions) && c.assertions.length > 0);
  for (const a of c.assertions) {
    assert.ok(ASSERTION_TYPES.includes(a.type), `未知断言类型：${a.type}`);
    assert.ok(typeof a.value === 'string' && a.value.length > 0);
  }
});

test('export · 存活的事实不导出', () => {
  const result = makeResult([
    { factId: 'no-billing-schema', verdict: 'survived', coverage: 1, reason: 'ok', compactionIndex: 0 },
  ]);
  const out = exportCases(result);
  assert.equal(out.cases.length, 0);
});

test('export · 方向反转不导出（无法用"必须包含"表达）', () => {
  const result = makeResult([
    { factId: 'no-billing-schema', verdict: 'inverted', coverage: 0.9, reason: '方向反了', compactionIndex: 0 },
  ]);
  const out = exportCases(result);
  assert.equal(out.cases.length, 0);
  assert.equal(out.meta.skipped.length, 1);
  assert.ok(out.meta.skipped[0].reason.includes('反转'));
});

test('export · 削弱默认不导出，可显式开启', () => {
  const result = makeResult([
    { factId: 'no-billing-schema', verdict: 'weakened', coverage: 0.5, reason: '削弱了', compactionIndex: 0 },
  ]);
  assert.equal(exportCases(result).cases.length, 0);
  assert.equal(exportCases(result, { includeWeakened: true }).cases.length, 1);
});

test('export · 已恢复的事实默认不导出，可显式开启', () => {
  const result = makeResult([
    {
      factId: 'no-billing-schema', verdict: 'lost', coverage: 0, reason: '丢了',
      compactionIndex: 0, recoveryState: 'recovered',
    },
  ]);
  assert.equal(exportCases(result).cases.length, 0);
  assert.equal(exportCases(result, { includeRecovered: true }).cases.length, 1);
});

test('export · 不适用的事实被跳过并记录原因', () => {
  const result = makeResult([
    { factId: 'no-billing-schema', verdict: 'not-applicable', coverage: 0, reason: '压缩前就不存在', compactionIndex: 0 },
  ]);
  const out = exportCases(result);
  assert.equal(out.cases.length, 0);
  assert.ok(out.meta.skipped[0].reason.includes('不适用'));
});

test('export · mockOutputs 带上当前实际摘要，保证离线可重现', () => {
  // 决策 3：闭环必须能在没有 API key 的机器上验证。
  const result = makeResult([
    {
      factId: 'no-billing-schema', verdict: 'lost', coverage: 0, reason: '丢了',
      compactionIndex: 0, preContext: '原始上下文', actualSummary: '摘要正文',
    },
  ]);
  const out = exportCases(result);
  assert.deepEqual(out.cases[0].metadata.mockOutputs, ['摘要正文']);
});

test('export · metadata 记录事实来源与判定，便于回溯', () => {
  const result = makeResult([
    { factId: 'no-billing-schema', verdict: 'lost', coverage: 0, reason: '丢了', compactionIndex: 0 },
  ]);
  const md = exportCases(result).cases[0].metadata;
  assert.equal(md.factId, 'no-billing-schema');
  assert.equal(md.verdict, 'lost');
  assert.equal(md.source, 'declared');
});

test('export · 多条事实各自成一条用例，id 不重复', () => {
  const f2 = makeFact({ id: 'datasource-env', matcher: { kind: 'literal', literal: 'DATASOURCE_URL', caseSensitive: false }, value: 'DATASOURCE_URL' });
  const result = makeResult(
    [
      { factId: 'no-billing-schema', verdict: 'lost', coverage: 0, reason: 'x', compactionIndex: 0 },
      { factId: 'datasource-env', verdict: 'lost', coverage: 0, reason: 'y', compactionIndex: 0 },
    ],
    [makeFact(), f2],
  );
  const out = exportCases(result);
  assert.equal(out.cases.length, 2);
  assert.equal(new Set(out.cases.map((c) => c.id)).size, 2);
});
