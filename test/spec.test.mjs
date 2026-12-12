import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseSpec,
  parseSpecText,
  validateSpecAgainstCorpus,
  SpecError,
  SPEC_VERSION,
  FACT_KINDS,
  SEVERITIES,
} from '../src/spec.mjs';

const base = {
  version: '1.0',
  facts: [{ id: 'a', kind: 'constraint', match: { kind: 'literal', literal: 'x' } }],
};

test('spec · 解析最小契约', () => {
  const s = parseSpec(base);
  assert.equal(s.version, SPEC_VERSION);
  assert.equal(s.facts.length, 1);
  assert.equal(s.facts[0].source, 'declared');
  assert.equal(s.facts[0].confidence, 'declared');
});

test('spec · 缺 version 时用默认版本', () => {
  const s = parseSpec({ facts: base.facts });
  assert.equal(s.version, SPEC_VERSION);
});

test('spec · 非对象抛错', () => {
  assert.throws(() => parseSpec(null), SpecError);
  assert.throws(() => parseSpec([]), SpecError);
  assert.throws(() => parseSpec('x'), SpecError);
});

test('spec · 不支持的版本抛错', () => {
  assert.throws(() => parseSpec({ version: '9.9', facts: [] }), /不支持的契约版本/);
});

test('spec · 缺 facts 抛错', () => {
  assert.throws(() => parseSpec({ version: '1.0' }), /缺少 facts 数组/);
});

test('spec · 未知 kind 抛错', () => {
  assert.throws(
    () => parseSpec({ facts: [{ id: 'x', kind: 'nope', match: { literal: 'a' } }] }),
    /未知 kind/,
  );
});

test('spec · 未知 severity 抛错', () => {
  assert.throws(
    () =>
      parseSpec({
        facts: [{ id: 'x', severity: 'fatal', match: { literal: 'a' } }],
      }),
    /未知 severity/,
  );
});

test('spec · id 非法字符抛错', () => {
  assert.throws(
    () => parseSpec({ facts: [{ id: 'a b', match: { literal: 'a' } }] }),
    /id 只能包含/,
  );
});

test('spec · id 重复抛错', () => {
  assert.throws(
    () =>
      parseSpec({
        facts: [
          { id: 'dup', match: { literal: 'a' } },
          { id: 'dup', match: { literal: 'b' } },
        ],
      }),
    /id 重复/,
  );
});

test('spec · 缺 match 抛错', () => {
  assert.throws(() => parseSpec({ facts: [{ id: 'x' }] }), /缺少 match 对象/);
});

test('spec · 未知 match.kind 抛错', () => {
  assert.throws(
    () => parseSpec({ facts: [{ id: 'x', match: { kind: 'fuzzy' } }] }),
    /未知 match.kind/,
  );
});

test('spec · literal 为空抛错', () => {
  assert.throws(
    () => parseSpec({ facts: [{ id: 'x', match: { kind: 'literal', literal: '' } }] }),
    /literal 必须是非空字符串/,
  );
});

test('spec · 非法 regex 抛错', () => {
  assert.throws(
    () => parseSpec({ facts: [{ id: 'x', match: { kind: 'regex', regex: '([' } }] }),
    /regex 非法/,
  );
});

test('spec · keywords 为空抛错', () => {
  assert.throws(
    () => parseSpec({ facts: [{ id: 'x', match: { kind: 'keywords', keywords: [] } }] }),
    /keywords 必须是非空数组/,
  );
});

test('spec · any 匹配必须给出 value', () => {
  assert.throws(
    () => parseSpec({ facts: [{ id: 'x', match: { kind: 'any' } }] }),
    /必须额外给出 value/,
  );
  const s = parseSpec({ facts: [{ id: 'x', match: { kind: 'any' }, value: '文本' }] });
  assert.equal(s.facts[0].value, '文本');
});

test('spec · 猜 match 类型：literal', () => {
  const s = parseSpec({ facts: [{ id: 'x', match: { literal: 'abc' } }] });
  assert.equal(s.facts[0].match.kind, 'literal');
});

test('spec · 猜 match 类型：regex', () => {
  const s = parseSpec({ facts: [{ id: 'x', match: { regex: 'a+' } }] });
  assert.equal(s.facts[0].match.kind, 'regex');
});

test('spec · 猜 match 类型：keywords', () => {
  const s = parseSpec({ facts: [{ id: 'x', match: { keywords: ['a', 'b'] } }] });
  assert.equal(s.facts[0].match.kind, 'keywords');
});

test('spec · literal 默认区分大小写', () => {
  const s = parseSpec({ facts: [{ id: 'x', match: { literal: 'ABC' } }] });
  assert.equal(s.facts[0].match.caseSensitive, true);
});

test('spec · literal 可以显式关闭大小写敏感', () => {
  const s = parseSpec({
    facts: [{ id: 'x', match: { literal: 'ABC', caseSensitive: false } }],
  });
  assert.equal(s.facts[0].match.caseSensitive, false);
});

test('spec · keywords 的 minHits 默认是半数向上取整', () => {
  const s = parseSpec({ facts: [{ id: 'x', match: { keywords: ['a', 'b', 'c'] } }] });
  assert.equal(s.facts[0].match.minHits, 2);
});

test('spec · keywords 的 minHits 可显式指定', () => {
  const s = parseSpec({
    facts: [{ id: 'x', match: { keywords: ['a', 'b'], minHits: 2 } }],
  });
  assert.equal(s.facts[0].match.minHits, 2);
});

test('spec · regex 默认 flags 为 i', () => {
  const s = parseSpec({ facts: [{ id: 'x', match: { regex: 'abc' } }] });
  assert.equal(s.facts[0].match.flags, 'i');
});

test('spec · scope 可解析为对象', () => {
  const s = parseSpec({
    facts: [{ id: 'x', match: { literal: 'a' }, scope: { turns: 3 } }],
  });
  assert.equal(s.facts[0].scope.turns, 3);
  assert.equal(s.facts[0].scope.from, null);
});

test('spec · scope 里的非数字抛错', () => {
  assert.throws(
    () => parseSpec({ facts: [{ id: 'x', match: { literal: 'a' }, scope: { turns: 'x' } }] }),
    /scope.turns 必须是数字/,
  );
});

test('spec · meta 保留', () => {
  const s = parseSpec({ ...base, meta: { project: 'x' } });
  assert.equal(s.meta.project, 'x');
});

test('spec · parseSpecText 解析 JSON 串', () => {
  const s = parseSpecText(JSON.stringify(base));
  assert.equal(s.facts.length, 1);
});

test('spec · parseSpecText 对坏 JSON 抛 SpecError', () => {
  assert.throws(() => parseSpecText('{bad'), SpecError);
});

test('spec · FACT_KINDS / SEVERITIES 是冻结的', () => {
  assert.throws(() => {
    FACT_KINDS.newone = 'x';
  });
  assert.throws(() => {
    SEVERITIES.push('x');
  });
});

test('spec · 回查：literal 在原文中找不到时报 SP001', () => {
  const s = parseSpec({ facts: [{ id: 'x', match: { literal: 'NOT_IN_TEXT' } }] });
  const issues = validateSpecAgainstCorpus(s, ['完全无关的内容']);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].code, 'SP001');
});

test('spec · 回查：literal 命中则无问题', () => {
  const s = parseSpec({ facts: [{ id: 'x', match: { literal: 'billing' } }] });
  const issues = validateSpecAgainstCorpus(s, ['关于 billing 的说明']);
  assert.equal(issues.length, 0);
});

test('spec · 回查：keywords 全不命中报 SP002', () => {
  const s = parseSpec({ facts: [{ id: 'x', match: { keywords: ['a', 'b'] } }] });
  const issues = validateSpecAgainstCorpus(s, ['xyz']);
  assert.equal(issues[0].code, 'SP002');
});

test('spec · 回查：keywords 部分命中低于 minHits 报 SP003', () => {
  const s = parseSpec({ facts: [{ id: 'x', match: { keywords: ['a', 'b'], minHits: 2 } }] });
  const issues = validateSpecAgainstCorpus(s, ['只有 a']);
  assert.equal(issues[0].code, 'SP003');
});

test('spec · 回查：regex 不命中报 SP004', () => {
  const s = parseSpec({ facts: [{ id: 'x', match: { regex: '/api/[a-z]+' } }] });
  const issues = validateSpecAgainstCorpus(s, ['没有路径']);
  assert.equal(issues[0].code, 'SP004');
});

test('spec · 回查：空契约没有问题', () => {
  const s = parseSpec({ facts: [] });
  assert.deepEqual(validateSpecAgainstCorpus(s, ['x']), []);
});
