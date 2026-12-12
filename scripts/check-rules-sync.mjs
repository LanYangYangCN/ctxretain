#!/usr/bin/env node
/**
 * check-rules-sync.mjs —— README 规则表 ↔ 代码 RULES 表 自动对账
 *
 * 为什么需要这个：
 *   规则码（CR001 / CT001 …）是本工具对外的契约。
 *   代码里改了规则但 README 没改，文档就开始骗人；
 *   README 写了代码里没有的规则，读者按文档去查也对不上。
 *
 * 做法：解析 README 里的两张规则表，跟 src/analyze.mjs 的 RULES 和
 * src/integrity.mjs 的 INTEGRITY_RULES 逐条比对（码 / 级别 / 标题）。
 *
 * 运行：
 *   node scripts/check-rules-sync.mjs
 *   node scripts/check-rules-sync.mjs --json
 *
 * 退出码：
 *   0 一致 · 1 不一致 · 2 用法错误
 */

import { readFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RULES } from '../src/analyze.mjs';
import { INTEGRITY_RULES } from '../src/integrity.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const README = join(ROOT, 'README.md');

/**
 * 解析 README 里的规则表。
 * 目标行形如： | `CR001` | error | 受控约束方向反转 |
 */
function parseReadmeTables(text) {
  const behavior = new Map();
  const integrity = new Map();
  let current = null;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('### 行为层')) {
      current = behavior;
      continue;
    }
    if (line.startsWith('### 证据层')) {
      current = integrity;
      continue;
    }
    if (line.startsWith('#')) {
      current = null;
      continue;
    }
    if (!current) continue;

    const m = line.match(/^\|\s*`([A-Z]{2}\d{3})`\s*\|\s*(error|warn|info)\s*\|\s*(.+?)\s*\|$/);
    if (!m) continue;
    const [, code, severity, title] = m;
    if (current.has(code)) {
      throw new Error(`README 里 ${code} 出现了多次`);
    }
    current.set(code, { code, severity, title });
  }
  return { behavior, integrity };
}

function compare(name, readmeMap, codeMap) {
  const diffs = [];
  const readmeCodes = [...readmeMap.keys()].sort();
  const codeCodes = Object.keys(codeMap).sort();

  for (const code of codeCodes) {
    if (!readmeMap.has(code)) {
      diffs.push({ type: 'missing-in-readme', code, expected: codeMap[code] });
    }
  }
  for (const code of readmeCodes) {
    if (!codeMap[code]) {
      diffs.push({ type: 'not-in-code', code, actual: readmeMap.get(code) });
    }
  }
  for (const code of readmeCodes) {
    const r = readmeMap.get(code);
    const c = codeMap[code];
    if (!c) continue;
    if (r.severity !== c.severity) {
      diffs.push({ type: 'severity', code, expected: c.severity, actual: r.severity });
    }
    if (r.title !== c.title) {
      diffs.push({ type: 'title', code, expected: c.title, actual: r.title });
    }
  }

  return { name, diffs, readmeCount: readmeMap.size, codeCount: Object.keys(codeMap).length };
}

export function checkRulesSync(readmePath = README) {
  const text = readFileSync(readmePath, 'utf8');
  const tables = parseReadmeTables(text);
  const results = [
    compare('行为层', tables.behavior, RULES),
    compare('证据层', tables.integrity, INTEGRITY_RULES),
  ];
  const diffs = results.flatMap((r) => r.diffs);
  return { ok: diffs.length === 0, results, diffs };
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      '用法：node scripts/check-rules-sync.mjs [--json]\n\n' +
        '校验 README.md 里的规则表与代码里的 RULES / INTEGRITY_RULES 是否一致。\n',
    );
    return 0;
  }
  const res = checkRulesSync();
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }
  for (const r of res.results) {
    const mark = r.diffs.length === 0 ? '✓' : '✗';
    process.stdout.write(
      ` ${mark} ${r.name}  README ${r.readmeCount} 条 / 代码 ${r.codeCount} 条\n`,
    );
  }
  if (res.ok) {
    process.stdout.write(' ✓ README 规则表与代码一致\n');
    return 0;
  }
  for (const d of res.diffs) {
    process.stderr.write(
      ` ✗ ${d.code} ${d.type}` +
        (d.expected ? ` 代码=${JSON.stringify(d.expected)}` : '') +
        (d.actual ? ` README=${JSON.stringify(d.actual)}` : '') +
        '\n',
    );
  }
  process.stderr.write(` ✗ ${res.diffs.length} 处不一致\n`);
  return 1;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}
