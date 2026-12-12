/**
 * fingerprint.mjs —— 工具调用指纹（纯叶子模块，不 import 任何内部模块）
 *
 * 用途：判断「压缩之后 agent 又把同样的东西拉了一遍」。
 *
 * 难点在于「同样的东西」不等于「字符串完全相同」：
 *   - 时间戳每次都变
 *   - 临时目录名每次都变
 *   - 随机 id 每次都变
 *   - key 的顺序可能变
 * 但路径里的行号、命令里的参数是有语义的，不能抹掉（抹了会把
 * 「读第 1 行」和「读第 2000 行」当成同一个，那等于把真实的重复读取洗掉）。
 *
 * 归一原则：**只抹掉确定是易变的部分，其余一律保留。**
 */

import { stableStringify } from './tokens.mjs';

/** 易变片段：时间戳、临时路径、随机 hex、UUID、临时端口。 */
const VOLATILE_RULES = Object.freeze([
  { re: /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, tag: 'ts' },
  { re: /\b\d{10,13}\b/g, tag: 'epoch' },
  { re: /\/tmp\/[^\s"'`)]+/g, tag: 'tmp' },
  { re: /\/var\/folders\/[^\s"'`)]+/g, tag: 'tmp' },
  { re: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, tag: 'uuid' },
  { re: /\b[0-9a-f]{16,}\b/gi, tag: 'hex' },
  { re: /\bport[=: ]\d{2,5}\b/gi, tag: 'port' },
]);

/**
 * 抹掉易变片段。
 */
export function stripVolatile(text) {
  let out = String(text);
  for (const { re } of VOLATILE_RULES) {
    out = out.replace(re, `«${'volatile'}»`);
  }
  return out;
}

/**
 * 计算工具调用的指纹。
 * @param {string} name 工具名
 * @param {unknown} input 工具参数
 * @returns {{fingerprint:string, normalized:string}}
 */
export function fingerprintToolCall(name, input) {
  const normalizedInput = stripVolatile(stableStringify(input ?? {}));
  const normalized = `${String(name || 'unknown')}::${normalizedInput}`;
  return { fingerprint: normalized, normalized };
}

/**
 * 判断两次调用的「结果」是否实质相同。
 * @param {string|null} a
 * @param {string|null} b
 * @returns {{same:boolean, similarity:number}}
 */
export function compareResults(a, b) {
  const ta = typeof a === 'string' ? a : '';
  const tb = typeof b === 'string' ? b : '';
  if (ta === '' && tb === '') return { same: true, similarity: 1 };
  if (ta === '' || tb === '') return { same: false, similarity: 0 };
  if (ta === tb) return { same: true, similarity: 1 };

  // 行级 Jaccard：足够便宜，且对「同一份文件改了 3 行」敏感
  const sa = new Set(ta.split('\n').map((l) => l.trim()).filter(Boolean));
  const sb = new Set(tb.split('\n').map((l) => l.trim()).filter(Boolean));
  if (sa.size === 0 || sb.size === 0) return { same: false, similarity: 0 };
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter += 1;
  const union = sa.size + sb.size - inter;
  const similarity = union === 0 ? 0 : inter / union;
  return { same: similarity >= 0.999, similarity };
}
