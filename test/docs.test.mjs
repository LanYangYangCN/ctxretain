/**
 * docs.test.mjs —— 文档与代码的一致性门禁
 *
 * Day 4 的教训：README 里的示例输出和真实运行结果对不上（一次改了 3 处）。
 * 这里把「文档对不对」变成一个会失败的测试，而不是靠人肉复核。
 *
 * 校验两件事：
 *   1. README 的规则表 ↔ 代码的 RULES / INTEGRITY_RULES
 *   2. README 的示例输出 ↔ 真实 CLI 输出（逐字）
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { checkRulesSync } from '../scripts/check-rules-sync.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const CLI = join(ROOT, 'src', 'cli.mjs');
const FIX = join(ROOT, 'examples', 'fixtures');
const README = join(ROOT, 'README.md');

const readme = readFileSync(README, 'utf8');

function cli(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: ROOT });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/** 取 README 里某个小节之后第一个围栏代码块的内容。 */
function blockAfter(heading, lang) {
  const at = readme.indexOf(heading);
  assert.ok(at >= 0, `README 里找不到小节：${heading}`);
  const fence = '```' + (lang || '');
  const start = readme.indexOf(fence, at);
  assert.ok(start >= 0, `README 里找不到代码块：${heading}`);
  const bodyStart = start + fence.length;
  const end = readme.indexOf('```', bodyStart);
  assert.ok(end > bodyStart, `README 里代码块没闭合：${heading}`);
  return readme.slice(bodyStart, end).replace(/^\n/, '').replace(/\n$/, '');
}

test('docs · README 规则表与代码 RULES 一致', () => {
  const res = checkRulesSync(README);
  const detail = res.diffs.map((d) => `${d.code} ${d.type}`).join(', ');
  assert.ok(res.ok, `规则表不一致：${detail}`);
});

test('docs · 规则对账脚本自身能跑通', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'check-rules-sync.mjs')], {
    encoding: 'utf8',
    cwd: ROOT,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.includes('README 规则表与代码一致'));
});

test('docs · README 单会话示例输出与真实运行逐字一致', () => {
  const actual = cli([
    'audit',
    '--log',
    join(FIX, 'session-payment.jsonl'),
    '--spec',
    join(FIX, 'spec.payment.json'),
  ]).stdout.replace(/\n$/, '');
  const documented = blockAfter('### 7.1 单会话审计', 'text').replace(/\n$/, '');
  assert.equal(documented, actual);
});

test('docs · README 批量审计示例输出与真实运行逐字一致', () => {
  const actual = cli([
    'sweep',
    '--dir',
    FIX,
    '--spec',
    join(FIX, 'spec.payment.json'),
  ]).stdout.replace(/\n$/, '');
  const documented = blockAfter('### 7.2 批量审计', 'text').replace(/\n$/, '');
  assert.equal(documented, actual);
});

test('docs · README 方向反转示例与真实输出片段一致', () => {
  const full = cli([
    'audit',
    '--log',
    join(FIX, 'session-inversion.jsonl'),
    '--spec',
    join(FIX, 'spec.payment.json'),
  ]).stdout;
  const from = full.indexOf('── 生存判定');
  const to = full.indexOf('── 净收益核算');
  assert.ok(from >= 0 && to > from);
  const actual = full.slice(from, to).replace(/\n+$/, '');
  const documented = blockAfter('### 7.3 方向反转', 'text').replace(/\n+$/, '');
  assert.equal(documented, actual);
});

test('docs · README JSON 示例与真实输出开头一致', () => {
  const full = cli([
    'audit',
    '--log',
    join(FIX, 'session-payment.jsonl'),
    '--spec',
    join(FIX, 'spec.payment.json'),
    '--format',
    'json',
  ]).stdout.replace(/\n$/, '');
  const actual = full.split('\n').slice(0, 24).join('\n');
  const documented = blockAfter('### 7.4 JSON 输出', 'json').replace(/\n$/, '');
  assert.equal(documented, actual);
});

test('docs · README 声明的用例数与真实测试数一致', () => {
  // 不能直接 spawn `node --test`：那会把本文件也跑一遍，
  // 本文件再 spawn 一次 → 无限递归。
  // 改成逐个测试文件跑、累加计数，再补上本文件自身的用例数。
  const TEST_DIR = join(ROOT, 'test');
  const files = readdirSync(TEST_DIR).filter(
    (f) => f.endsWith('.test.mjs') && f !== 'docs.test.mjs',
  );
  // 父进程是 test runner 时会给子进程注入 NODE_TEST_CONTEXT，
  // 子进程就会以为自己是"子测试"，输出格式变成嵌套 TAP，拿不到 `# tests N` 汇总行。
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  let total = 0;
  for (const f of files) {
    const r = spawnSync(
      process.execPath,
      ['--test', '--test-reporter=tap', join(TEST_DIR, f)],
      { encoding: 'utf8', cwd: ROOT, env },
    );
    const m = r.stdout.match(/^# tests (\d+)$/m);
    assert.ok(m, `拿不到 ${f} 的用例数`);
    total += Number(m[1]);
  }
  // 本文件的用例数：直接数顶层 test( 调用（自举时不能再 spawn 自己）
  const self = (readFileSync(fileURLToPath(import.meta.url), 'utf8').match(/^test\(/gm) || []).length;
  total += self;

  assert.ok(readme.includes(`**${total} 个用例全绿**`), `README 里的用例数不是 ${total}`);
});

test('docs · README 声明的公开导出数与 index.mjs 实际一致', async () => {
  // Day 10 补的漏洞：README 的「优化前后对比」表里「公开导出」写的是 89，
  // 实际 index.mjs 导出 92 —— 规则表对账脚本只管 CR/IT 两张表，管不到这里。
  // 导出数是动态的（改一行 export 就变），必须实跑拿，不能数 `export {` 的行数
  // （一个 export { } 块里可以有多个名字）。
  const mod = await import('../src/index.mjs');
  const actual = Object.keys(mod).length;

  // 注意：这张表同时写着「优化前」和「优化后」两个数字，
  // 必须只取**第二个**（加粗的那个）——否则把代码回退到旧值反而能骗过检查。
  const m = readme.match(/\|\s*公开导出\s*\|[^|]*\|\s*\*\*(\d+)\*\*\s*\|/);
  assert.ok(m, 'README 的对比表里找不到「公开导出」行');
  assert.equal(
    Number(m[1]),
    actual,
    `README 声明的公开导出数是 ${m[1]}，index.mjs 实际导出 ${actual} 个`,
  );
});

test('docs · README 里出现的文件都真实存在', () => {
  const linked = [...readme.matchAll(/\]\(\.\/([^)#]+)\)/g)].map((m) => m[1]);
  for (const rel of linked) {
    assert.ok(readFileSync(join(ROOT, rel), 'utf8'), `README 链接的文件不存在：${rel}`);
  }
});
