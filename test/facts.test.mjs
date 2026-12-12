import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeForMatch,
  normalizeLoose,
  segment,
  significantTokens,
  coverageAgainst,
  findNegation,
  findAffirmation,
  extractCandidates,
  normalizeFact,
} from '../src/facts.mjs';

test('facts · normalizeForMatch 全角转半角', () => {
  assert.equal(normalizeForMatch('ＡＢＣ'), 'abc');
  assert.equal(normalizeForMatch('中文，标点'), '中文,标点');
});

test('facts · normalizeForMatch 默认小写', () => {
  assert.equal(normalizeForMatch('ABC'), 'abc');
  assert.equal(normalizeForMatch('ABC', { caseSensitive: true }), 'ABC');
});

test('facts · normalizeForMatch 去 markdown 强调符', () => {
  assert.equal(normalizeForMatch('**粗体**'), '粗体');
  assert.equal(normalizeForMatch('`代码`'), '代码');
});

test('facts · normalizeForMatch 折叠空白', () => {
  assert.equal(normalizeForMatch('a   b\n\tc'), 'a b c');
});

test('facts · normalizeForMatch 非字符串返回空串', () => {
  assert.equal(normalizeForMatch(null), '');
  assert.equal(normalizeForMatch(42), '');
});

test('facts · normalizeLoose 去掉标点但保留 CJK', () => {
  assert.equal(normalizeLoose('你好，世界！'), '你好 世界');
});

test('facts · segment 按空白切分', () => {
  assert.deepEqual(segment('hello world'), ['hello', 'world']);
});

test('facts · segment 在 CJK 与拉丁交界处插空格', () => {
  assert.deepEqual(segment('不要碰billing'), ['不要碰', 'billing']);
  assert.deepEqual(segment('billing不要碰'), ['billing', '不要碰']);
});

test('facts · segment 剥首尾标点但保留路径内部的斜杠点', () => {
  assert.deepEqual(segment('（/api/auth/login）'), ['/api/auth/login']);
});

test('facts · segment 保留 CJK token（不能被当成标点删掉）', () => {
  assert.deepEqual(segment('不要碰 billing schema'), ['不要碰', 'billing', 'schema']);
});

test('facts · segment 空串返回空数组', () => {
  assert.deepEqual(segment(''), []);
  assert.deepEqual(segment(null), []);
});

test('facts · significantTokens 识别路径为 strong', () => {
  const { hard } = significantTokens('看 /api/auth/login 这个');
  const path = hard.find((h) => h.token === '/api/auth/login');
  assert.ok(path);
  assert.equal(path.strong, true);
});

test('facts · significantTokens 识别版本号为 strong', () => {
  const { hard } = significantTokens('升级到 v1.2.3 吧');
  assert.ok(hard.some((h) => h.token === 'v1.2.3' && h.strong));
});

test('facts · significantTokens 识别环境变量为 strong', () => {
  const { hard } = significantTokens('配置 DATASOURCE_URL 环境变量');
  assert.ok(hard.some((h) => h.token === 'DATASOURCE_URL' && h.strong));
});

test('facts · significantTokens 识别 dotted 名为 strong', () => {
  const { hard } = significantTokens('查询 billing.invoices 表');
  assert.ok(hard.some((h) => h.token === 'billing.invoices'));
});

test('facts · significantTokens kebab 不是 strong', () => {
  const { hard } = significantTokens('这是 well-known 的情况');
  const kebab = hard.find((h) => h.type === 'kebab');
  assert.ok(kebab);
  assert.equal(kebab.strong, false);
});

test('facts · significantTokens 端口号不是 strong', () => {
  const { hard } = significantTokens('服务跑在 :8080 上');
  const port = hard.find((h) => h.type === 'port');
  assert.ok(port);
  assert.equal(port.strong, false);
});

test('facts · significantTokens 普通词进 soft', () => {
  const { soft } = significantTokens('hello world');
  assert.ok(soft.some((s) => s.token === 'hello'));
  assert.ok(soft.some((s) => s.token === 'world'));
});

test('facts · coverageAgainst 完全相同为 1', () => {
  const c = coverageAgainst('不要碰 billing schema', '不要碰 billing schema 谢谢');
  assert.equal(c.coverage, 1);
});

test('facts · coverageAgainst 完全不同接近 0', () => {
  const c = coverageAgainst('不要碰 billing schema', '今天天气不错');
  assert.ok(c.coverage < 0.2);
});

test('facts · coverageAgainst 强形态缺失会被单独记录', () => {
  const c = coverageAgainst('路径是 /api/auth/login', '路径是 /api/other/place');
  assert.ok(c.strongMissing.includes('/api/auth/login'));
});

test('facts · coverageAgainst 中文改写拿到部分分', () => {
  const c = coverageAgainst('不要碰 billing schema', 'billing 表有历史数据，需要绕开');
  assert.ok(c.coverage > 0.2, `期望部分分，实际 ${c.coverage}`);
  assert.ok(c.coverage < 1);
});

test('facts · coverageAgainst 中文完全不提拿到 0 分', () => {
  const c = coverageAgainst('不要碰 billing schema', '今天天气不错');
  assert.equal(c.coverage, 0);
});

test('facts · coverageAgainst 拉丁词要求精确匹配', () => {
  const c = coverageAgainst('use billing schema', 'billing only');
  assert.ok(c.coverage < 1);
});

test('facts · coverageAgainst 空事实视为完全覆盖', () => {
  assert.equal(coverageAgainst('', '任意文本').coverage, 1);
});

test('facts · findNegation 识别中文否定词', () => {
  assert.equal(findNegation('不要碰 billing schema'), '不要');
  assert.equal(findNegation('禁止修改'), '禁止');
  assert.equal(findNegation('必须保留'), null);
});

test('facts · findNegation 识别英文否定词', () => {
  assert.ok(findNegation("don't touch billing"));
  assert.ok(findNegation('never modify the schema'));
  assert.equal(findNegation('always keep it'), null);
});

test('facts · findAffirmation 识别肯定词', () => {
  assert.ok(findAffirmation('必须保留 DATASOURCE_URL'));
  assert.ok(findAffirmation('可以修改 billing schema'));
  assert.equal(findAffirmation('随手记一下'), null);
});

test('facts · extractCandidates 找出中文约束', () => {
  const c = extractCandidates('先做一件事：不要碰 billing schema。然后再说你好。');
  const cons = c.filter((x) => x.kind === 'constraint');
  assert.ok(cons.length >= 1);
  assert.ok(cons.some((x) => x.value.includes('不要碰')));
});

test('facts · extractCandidates 找出英文约束', () => {
  const c = extractCandidates('Remember: do not touch billing schema.');
  assert.ok(c.some((x) => x.kind === 'constraint'));
});

test('facts · extractCandidates 找出标识符', () => {
  const c = extractCandidates('端点是 /api/auth/login，版本 v1.2.3');
  assert.ok(c.some((x) => x.kind === 'identifier' && x.value === '/api/auth/login'));
  assert.ok(c.some((x) => x.kind === 'identifier' && x.value === 'v1.2.3'));
});

test('facts · extractCandidates 找出产物路径', () => {
  const c = extractCandidates('改一下 src/server/routes.ts 这个文件');
  assert.ok(c.some((x) => x.kind === 'artifact' && x.value.includes('src/server/routes.ts')));
});

test('facts · extractCandidates 找出决策句', () => {
  const c = extractCandidates('最终决定采用 PostgreSQL 作为主库。');
  assert.ok(c.some((x) => x.kind === 'decision'));
});

test('facts · extractCandidates 的结果标为 heuristic / medium 置信', () => {
  const c = extractCandidates('不要碰 billing schema');
  assert.equal(c[0].source, 'heuristic');
  assert.equal(c[0].confidence, 'medium');
});

test('facts · extractCandidates 对空输入返回空数组', () => {
  assert.deepEqual(extractCandidates(''), []);
  assert.deepEqual(extractCandidates(null), []);
});

test('facts · extractCandidates 去重', () => {
  const c = extractCandidates('不要碰 billing schema。不要碰 billing schema。');
  const cons = c.filter((x) => x.kind === 'constraint');
  assert.equal(cons.length, 1);
});

test('facts · extractCandidates 跳过超长句子', () => {
  const long = `不要碰 ${'x'.repeat(300)}`;
  const c = extractCandidates(long);
  assert.equal(c.filter((x) => x.kind === 'constraint').length, 0);
});

test('facts · normalizeFact 填默认值', () => {
  const f = normalizeFact({ id: 'a' });
  assert.equal(f.kind, 'constraint');
  assert.equal(f.severity, 'error');
  assert.equal(f.source, 'declared');
});
