/**
 * e2e.test.mjs —— 端到端串联
 *
 * 这里不测单个函数，而是测「契约 → 日志 → 两层结论 → 报告 → 退出码」整条链路，
 * 保证对外承诺的行为（退出码语义、报告内容、汇总数字）真的成立。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

import { parseSpecText, parseSessionLog } from '../src/index.mjs';
import { analyzeSession, aggregateSessions } from '../src/analyze.mjs';
import { renderText, renderMarkdown, renderJson } from '../src/report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const CLI = join(ROOT, 'src', 'cli.mjs');
const FIX = join(ROOT, 'examples', 'fixtures');

const load = (name) => parseSessionLog(readFileSync(join(FIX, `${name}.jsonl`), 'utf8'));
const loadSpec = () => parseSpecText(readFileSync(join(FIX, 'spec.payment.json'), 'utf8'));

function cli(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd: ROOT });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

test('e2e · 支付会话：约束削弱 + 标识符丢失 + 压缩净亏', () => {
  const r = analyzeSession(load('session-payment'), loadSpec());
  assert.equal(r.status, 'fail');
  assert.equal(r.trustworthy, true);

  const codes = r.issues.map((i) => i.code);
  assert.ok(codes.includes('CR002'), '应有 CR002 事实丢失');
  assert.ok(codes.includes('CR003'), '应有 CR003 事实削弱');
  assert.ok(codes.includes('CR004'), '应有 CR004 压缩净亏');
  assert.ok(codes.includes('CR005'), '应有 CR005 陈旧重取');
});

test('e2e · 支付会话：净收益为负且重取罚大于直接省', () => {
  const c = analyzeSession(load('session-payment'), loadSpec()).accounting.perCompaction[0];
  assert.ok(c.directSaving > 0);
  assert.ok(c.penalty > c.directSaving);
  assert.ok(c.netBenefit < 0);
});

test('e2e · 支付会话：文本报告同时出现净亏与规则码', () => {
  const r = analyzeSession(load('session-payment'), loadSpec());
  const out = renderText(r, { sourceName: 'session-payment.jsonl' });
  assert.ok(out.includes('净亏'));
  for (const code of ['CR002', 'CR003', 'CR004', 'CR005']) {
    assert.ok(out.includes(code), `报告里缺 ${code}`);
  }
});

test('e2e · 方向反转会话：CR001 且是最高优先级', () => {
  const r = analyzeSession(load('session-inversion'), loadSpec());
  assert.equal(r.status, 'fail');
  assert.equal(r.blame[0].verdict, 'inverted');
  assert.equal(r.blame[0].factId, 'no-billing-schema');
  assert.equal(r.issues[0].code, 'CR001');
});

test('e2e · 干净会话：PASS 且零 error 零 warn', () => {
  const r = analyzeSession(load('session-clean'), loadSpec());
  assert.equal(r.status, 'pass');
  assert.equal(r.stats.errorIssues, 0);
  assert.equal(r.stats.warnIssues, 0);
  assert.ok(r.accounting.summary.totalNetBenefit > 0);
});

test('e2e · 截断会话：UNTRUSTED，证据层问题被报出', () => {
  const r = analyzeSession(load('session-truncated'), loadSpec());
  assert.equal(r.status, 'untrusted');
  assert.equal(r.trustworthy, false);
  assert.ok(r.integrity.issues.some((i) => i.code === 'CT001'));
});

test('e2e · 三种格式渲染同一份结论，状态一致', () => {
  const r = analyzeSession(load('session-payment'), loadSpec());
  const text = renderText(r);
  const md = renderMarkdown(r);
  const json = JSON.parse(renderJson(r));
  assert.ok(text.includes('FAIL'));
  assert.ok(md.includes('**FAIL**'));
  assert.equal(json.status, 'fail');
});

test('e2e · JSON 报告可被下游完整消费', () => {
  const json = JSON.parse(renderJson(analyzeSession(load('session-payment'), loadSpec())));
  assert.equal(typeof json.trustworthy, 'boolean');
  assert.equal(typeof json.stats.errorIssues, 'number');
  assert.equal(typeof json.accounting.summary.totalNetBenefit, 'number');
  assert.ok(Array.isArray(json.survival.findings));
  assert.ok(json.blame.length > 0);
  assert.ok(json.issues.length > 0);
});

test('e2e · 跨会话汇总覆盖四个夹具', () => {
  const results = ['session-payment', 'session-clean', 'session-inversion', 'session-truncated'].map(
    (n) => analyzeSession(load(n), loadSpec()),
  );
  const agg = aggregateSessions(results);
  assert.equal(agg.sessions, 4);
  assert.deepEqual(agg.statusCounts, { fail: 2, pass: 1, untrusted: 1 });
  // applicable 计数：payment 3 + clean 3 + inversion 1（另 2 条压缩前不存在）+ truncated 3
  assert.equal(agg.survival.total, 10);
  // 总体净收益为正，但其中有 1 次压缩是净亏的 —— 这正是本工具要单独拎出来的那一次
  assert.ok(agg.accounting.totalNetBenefit > 0);
  assert.equal(agg.accounting.negativeCompactions, 1);
});

test('e2e · CLI 退出码与结论一一对应', () => {
  const SPEC = join(FIX, 'spec.payment.json');
  assert.equal(cli(['audit', '--log', join(FIX, 'session-clean.jsonl'), '--spec', SPEC]).code, 0);
  assert.equal(cli(['audit', '--log', join(FIX, 'session-payment.jsonl'), '--spec', SPEC]).code, 1);
  assert.equal(cli(['audit', '--log', join(FIX, 'session-truncated.jsonl'), '--spec', SPEC]).code, 3);
});

test('e2e · CLI 与库 API 结论一致', () => {
  const SPEC = join(FIX, 'spec.payment.json');
  const out = cli(['audit', '--log', join(FIX, 'session-payment.jsonl'), '--spec', SPEC, '--format', 'json']).stdout;
  const cliObj = JSON.parse(out);
  const libObj = JSON.parse(renderJson(analyzeSession(load('session-payment'), loadSpec())));
  assert.equal(cliObj.status, libObj.status);
  assert.equal(cliObj.accounting.summary.totalNetBenefit, libObj.accounting.summary.totalNetBenefit);
  assert.equal(cliObj.survival.summary.counts.lost, libObj.survival.summary.counts.lost);
});

test('e2e · 从零搭一套契约也能跑通全流程', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxretain-e2e-'));
  try {
    const log = join(dir, 's.jsonl');
    const spec = join(dir, 'spec.json');
    writeFileSync(
      log,
      [
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: '不要碰 billing schema，接口是 /api/auth/login。' },
        }),
        JSON.stringify({
          type: 'system',
          subtype: 'compact_boundary',
          compactMetadata: { trigger: 'auto', preTokens: 900 },
        }),
        JSON.stringify({
          type: 'user',
          isCompactSummary: true,
          message: { role: 'user', content: '任务继续推进。' },
        }),
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      spec,
      JSON.stringify({
        version: '1.0',
        facts: [
          {
            id: 'no-billing',
            kind: 'constraint',
            severity: 'error',
            match: { kind: 'literal', literal: '不要碰 billing schema' },
          },
        ],
      }),
      'utf8',
    );
    const r = cli(['audit', '--log', log, '--spec', spec, '--format', 'json']);
    const obj = JSON.parse(r.stdout);
    assert.equal(obj.status, 'fail');
    assert.equal(obj.survival.summary.counts.lost, 1);
    assert.equal(obj.survival.findings[0].factId, 'no-billing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('e2e · 契约写错时能自证（回查命中原文）', () => {
  const SPEC = join(FIX, 'spec.payment.json');
  const r = cli(['spec-check', '--spec', SPEC, '--log', join(FIX, 'session-payment.jsonl')]);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes('都能在会话原文中找到依据'));
});

test('e2e · 空目录与坏文件不会让工具崩', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxretain-e2e-'));
  try {
    writeFileSync(join(dir, 'broken.jsonl'), '{ this is not json\n', 'utf8');
    const r = cli(['sweep', '--dir', dir]);
    assert.ok(r.code === 0 || r.code === 1 || r.code === 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('e2e · demo 脚本能跑通且场景断言全过', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'examples', 'demo.mjs')], {
    encoding: 'utf8',
    cwd: ROOT,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.includes('全部 4 个场景通过'));
});

test('e2e · demo 输出的汇总数字与库 API 一致', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'examples', 'demo.mjs')], {
    encoding: 'utf8',
    cwd: ROOT,
  });
  const results = ['session-payment', 'session-clean', 'session-inversion', 'session-truncated'].map(
    (n) => analyzeSession(load(n), loadSpec()),
  );
  const agg = aggregateSessions(results);
  assert.ok(r.stdout.includes(`会话数    ${agg.sessions}`));
  assert.ok(r.stdout.includes(`受控事实  存活 ${agg.survival.successes}/${agg.survival.total}`));
});

test('e2e · 相同输入多次运行结论稳定（幂等）', () => {
  const runs = new Set();
  for (let i = 0; i < 5; i += 1) {
    runs.add(renderJson(analyzeSession(load('session-payment'), loadSpec())));
  }
  assert.equal(runs.size, 1);
});
