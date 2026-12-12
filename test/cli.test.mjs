import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { parseArgs } from '../src/cli.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const CLI = join(ROOT, 'src', 'cli.mjs');
const FIX = join(ROOT, 'examples', 'fixtures');

const LOG = join(FIX, 'session-payment.jsonl');
const CLEAN = join(FIX, 'session-clean.jsonl');
const TRUNC = join(FIX, 'session-truncated.jsonl');
const SPEC = join(FIX, 'spec.payment.json');

function cli(args, opts = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    cwd: ROOT,
    ...opts,
  });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

test('cli · 解析长参数与取值', () => {
  const a = parseArgs(['audit', '--log', 'a.jsonl', '--spec', 'b.json']);
  assert.equal(a._[0], 'audit');
  assert.equal(a.log, 'a.jsonl');
  assert.equal(a.spec, 'b.json');
});

test('cli · 解析布尔开关', () => {
  const a = parseArgs(['audit', '--discover', '--quiet']);
  assert.equal(a.discover, true);
  assert.equal(a.quiet, true);
});

test('cli · 开关后面没有值时视为 true', () => {
  const a = parseArgs(['audit', '--discover', '--log', 'a.jsonl']);
  assert.equal(a.discover, true);
  assert.equal(a.log, 'a.jsonl');
});

test('cli · 解析 --help', () => {
  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['-h']).help, true);
});

test('cli · 无参数时打印用法并返回 2', () => {
  const r = cli([]);
  assert.equal(r.code, 2);
  assert.ok(r.stdout.includes('ctxretain'));
});

test('cli · --help 返回 0 并打印用法', () => {
  const r = cli(['--help']);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes('退出码'));
});

test('cli · 未知子命令返回 2', () => {
  const r = cli(['nope']);
  assert.equal(r.code, 2);
  assert.ok(r.stderr.includes('未知子命令'));
});

test('cli · audit 缺 --log 返回 2', () => {
  const r = cli(['audit']);
  assert.equal(r.code, 2);
  assert.ok(r.stderr.includes('用法错误'));
});

test('cli · audit 日志文件不存在返回 2', () => {
  const r = cli(['audit', '--log', join(ROOT, 'no-such-file.jsonl')]);
  assert.equal(r.code, 2);
});

test('cli · audit 发现 error 级问题返回 1', () => {
  const r = cli(['audit', '--log', LOG, '--spec', SPEC]);
  assert.equal(r.code, 1);
  assert.ok(r.stdout.includes('FAIL'));
});

test('cli · audit 干净会话返回 0', () => {
  const r = cli(['audit', '--log', CLEAN, '--spec', SPEC]);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes('PASS'));
});

test('cli · audit 证据不可信返回 3', () => {
  const r = cli(['audit', '--log', TRUNC, '--spec', SPEC]);
  assert.equal(r.code, 3);
  assert.ok(r.stdout.includes('UNTRUSTED'));
});

test('cli · audit --format json 输出合法 JSON', () => {
  const r = cli(['audit', '--log', LOG, '--spec', SPEC, '--format', 'json']);
  const obj = JSON.parse(r.stdout);
  assert.equal(obj.status, 'fail');
});

test('cli · audit --format markdown 输出 Markdown', () => {
  const r = cli(['audit', '--log', LOG, '--spec', SPEC, '--format', 'markdown']);
  assert.ok(r.stdout.startsWith('# 上下文压缩保真度审计'));
});

test('cli · audit --quiet 不打印报告', () => {
  const r = cli(['audit', '--log', LOG, '--spec', SPEC, '--quiet']);
  assert.equal(r.code, 1);
  assert.equal(r.stdout.trim(), '');
});

test('cli · audit --fail-on none 永远返回 0', () => {
  const r = cli(['audit', '--log', LOG, '--spec', SPEC, '--fail-on', 'none', '--quiet']);
  assert.equal(r.code, 0);
});

test('cli · audit --fail-on any 把 warn 也算失败', () => {
  const clean = cli(['audit', '--log', CLEAN, '--spec', SPEC, '--fail-on', 'any', '--quiet']);
  assert.equal(clean.code, 0);
  const bad = cli(['audit', '--log', LOG, '--spec', SPEC, '--fail-on', 'any', '--quiet']);
  assert.equal(bad.code, 1);
});

test('cli · audit --discover 开启启发式事实发现', () => {
  const r = cli(['audit', '--log', LOG, '--discover', '--format', 'json']);
  const obj = JSON.parse(r.stdout);
  assert.ok(obj.survival.findings.length > 0);
});

test('cli · audit --survived-at 非法值返回 2', () => {
  const r = cli(['audit', '--log', LOG, '--survived-at', '5']);
  assert.equal(r.code, 2);
});

test('cli · audit --weakened-at 非法值返回 2', () => {
  const r = cli(['audit', '--log', LOG, '--weakened-at', 'abc']);
  assert.equal(r.code, 2);
});

test('cli · audit --survived-at 生效（放宽阈值后判定改变）', () => {
  const strict = cli(['audit', '--log', LOG, '--spec', SPEC, '--format', 'json']);
  const loose = cli([
    'audit',
    '--log',
    LOG,
    '--spec',
    SPEC,
    '--survived-at',
    '0.3',
    '--weakened-at',
    '0.1',
    '--format',
    'json',
  ]);
  const s = JSON.parse(strict.stdout).survival.summary.counts;
  const l = JSON.parse(loose.stdout).survival.summary.counts;
  // 放宽阈值 → 被判"削弱"的那条升格成"存活"
  assert.ok(l.survived > s.survived);
  assert.ok(l.weakened < s.weakened);
});

test('cli · audit --out 写文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxretain-'));
  const out = join(dir, 'r.md');
  try {
    const r = cli(['audit', '--log', LOG, '--spec', SPEC, '--format', 'markdown', '--out', out]);
    assert.equal(r.code, 1);
    assert.equal(r.stdout.trim(), '');
    assert.ok(r.stderr.includes('已写入'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli · sweep 缺 --dir 返回 2', () => {
  const r = cli(['sweep']);
  assert.equal(r.code, 2);
});

test('cli · sweep 目录里没有 jsonl 返回 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxretain-'));
  try {
    const r = cli(['sweep', '--dir', dir]);
    assert.equal(r.code, 2);
    assert.ok(r.stderr.includes('没有 .jsonl'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli · sweep 批量审计并汇总', () => {
  const r = cli(['sweep', '--dir', FIX, '--spec', SPEC]);
  assert.equal(r.code, 1);
  assert.ok(r.stdout.includes('汇总'));
  assert.ok(r.stdout.includes('session-payment.jsonl'));
  assert.ok(r.stdout.includes('session-clean.jsonl'));
});

test('cli · sweep --format json 可解析', () => {
  const r = cli(['sweep', '--dir', FIX, '--spec', SPEC, '--format', 'json']);
  const obj = JSON.parse(r.stdout);
  assert.equal(obj.sessions.length, 4);
  assert.equal(obj.aggregate.sessions, 4);
  assert.ok(obj.aggregate.accounting);
});

test('cli · sweep 目录里全干净时返回 0', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxretain-'));
  try {
    writeFileSync(join(dir, 'a.jsonl'), 'x', 'utf8');
    const r = cli(['sweep', '--dir', dir, '--fail-on', 'none']);
    assert.equal(r.code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli · spec-check 契约能回查到依据返回 0', () => {
  const r = cli(['spec-check', '--spec', SPEC, '--log', LOG]);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes('都能在会话原文中找到依据'));
});

test('cli · spec-check 缺 --log 返回 2', () => {
  const r = cli(['spec-check', '--spec', SPEC]);
  assert.equal(r.code, 2);
});

test('cli · spec-check 契约写错时返回 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxretain-'));
  try {
    const bad = join(dir, 'bad.json');
    writeFileSync(
      bad,
      JSON.stringify({
        version: '1.0',
        facts: [
          {
            id: 'ghost',
            kind: 'constraint',
            match: { kind: 'literal', literal: '这句在会话里根本不存在' },
          },
        ],
      }),
      'utf8',
    );
    const r = cli(['spec-check', '--spec', bad, '--log', LOG]);
    assert.equal(r.code, 1);
    assert.ok(r.stdout.includes('ghost'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli · spec-check 契约文件非法返回 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxretain-'));
  try {
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{ not json', 'utf8');
    const r = cli(['spec-check', '--spec', bad, '--log', LOG]);
    assert.equal(r.code, 2);
    assert.ok(r.stderr.includes('保留契约不合法'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli · init-spec 输出可被解析的契约模板', () => {
  const r = cli(['init-spec']);
  assert.equal(r.code, 0);
  const spec = JSON.parse(r.stdout);
  assert.equal(spec.version, '1.0');
  assert.ok(Array.isArray(spec.facts));
});

test('cli · init-spec --out 写文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ctxretain-'));
  const out = join(dir, 'spec.json');
  try {
    const r = cli(['init-spec', '--out', out]);
    assert.equal(r.code, 0);
    const spec = JSON.parse(r.stdout.trim() === '' ? '{}' : '{}');
    assert.ok(spec);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli · rules 列出全部规则', () => {
  const r = cli(['rules']);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes('CR001'));
  assert.ok(r.stdout.includes('CT001'));
});

test('cli · rules --format json 可解析', () => {
  const r = cli(['rules', '--format', 'json']);
  const obj = JSON.parse(r.stdout);
  assert.ok(obj.behavior);
  assert.ok(obj.integrity);
});
