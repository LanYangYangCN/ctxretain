#!/usr/bin/env node
/**
 * demo.mjs —— 离线可跑的完整演示
 *
 * 覆盖四个场景：
 *   1. 约束被削弱 + 标识符丢失 + 压缩净亏   → FAIL
 *   2. 约束方向反转                         → FAIL（CR001）
 *   3. 全部存活且净赚                       → PASS
 *   4. 日志被截断，证据不可信                → UNTRUSTED（退出码 3）
 *
 * 运行：node examples/demo.mjs
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseSpecText } from '../src/spec.mjs';
import { parseSessionLog } from '../src/log.mjs';
import { analyzeSession, aggregateSessions } from '../src/analyze.mjs';
import { renderText } from '../src/report.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fix = join(here, 'fixtures');

const specText = readFileSync(join(fix, 'spec.payment.json'), 'utf8');
const spec = parseSpecText(specText);

const SCENES = [
  {
    file: 'session-payment.jsonl',
    title: '场景 1 · 约束被削弱 + 标识符丢失 + 压缩净亏',
    expect: 'FAIL',
  },
  {
    file: 'session-inversion.jsonl',
    title: '场景 2 · 约束方向反转（最危险的一类丢失）',
    expect: 'FAIL',
  },
  {
    file: 'session-clean.jsonl',
    title: '场景 3 · 全部存活且净赚',
    expect: 'PASS',
  },
  {
    file: 'session-truncated.jsonl',
    title: '场景 4 · 日志被截断 —— 证据层不可信，不能下行为结论',
    expect: 'UNTRUSTED',
  },
];

let failures = 0;
const results = [];

for (const scene of SCENES) {
  const text = readFileSync(join(fix, scene.file), 'utf8');
  const session = parseSessionLog(text);
  const result = analyzeSession(session, spec, {});

  console.log('\n');
  console.log('#'.repeat(74));
  console.log(`# ${scene.title}`);
  console.log(`# 预期结论：${scene.expect}    实际结论：${result.status.toUpperCase()}`);
  console.log('#'.repeat(74));
  console.log(renderText(result, { sourceName: scene.file }));

  const ok = result.status.toUpperCase() === scene.expect;
  if (!ok) {
    failures += 1;
    console.log(`\n❌ 场景断言失败：预期 ${scene.expect}，实际 ${result.status}`);
  } else {
    console.log(`\n✅ 场景断言通过：${result.status.toUpperCase()}`);
  }
  results.push(result);
}

const agg = aggregateSessions(results);
console.log('\n');
console.log('═'.repeat(74));
console.log(' 跨会话汇总');
console.log('═'.repeat(74));
console.log(` 会话数    ${agg.sessions}`);
console.log(` 状态分布  ${Object.entries(agg.statusCounts).map(([k, v]) => `${k}=${v}`).join(' · ')}`);
console.log(` 受控事实  存活 ${agg.survival.successes}/${agg.survival.total}`);
console.log(` 净收益    ${agg.accounting.note}`);
console.log('═'.repeat(74));

if (failures > 0) {
  console.log(`\n❌ ${failures} 个场景断言失败`);
  process.exitCode = 1;
} else {
  console.log(`\n✅ 全部 ${SCENES.length} 个场景通过`);
}
