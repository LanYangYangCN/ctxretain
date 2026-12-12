/**
 * tokens.mjs —— token 计量（纯叶子模块，不 import 任何内部模块）
 *
 * 设计原则：**永远不假装精确**。
 *  - 日志里 provider 自己报的 usage（Anthropic / OpenAI 风格）→ source = 'exact'
 *  - 没有 usage 只能估算 → source = 'estimated'
 *  - 报告里必须显式标注来源，估算值不能和精确值混在同一个加法里而不加说明。
 *
 * 估算器是可解释的字符启发式（不是 BPE）：
 *   CJK / 全角字符  ≈ 1 token/字
 *   ASCII           ≈ 1 token / 4 字符
 *   其它 Unicode    ≈ 1 token / 2 字符
 * 它有系统性偏差，但**单调**（文本变长 → 估算值不降），
 * 这条性质比绝对精度更重要：净收益核算要比较两个数，估算器至少不能自己翻转符号。
 */

const CJK_RE =
  /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯＀-￯]/u;

/** 可调档位：cjk 权重固定，ascii/other 按经验值给几档。 */
export const PROFILES = Object.freeze({
  heuristic: Object.freeze({ asciiPerToken: 4, otherPerToken: 2 }),
  conservative: Object.freeze({ asciiPerToken: 3, otherPerToken: 2 }),
  aggressive: Object.freeze({ asciiPerToken: 5, otherPerToken: 3 }),
});

export const DEFAULT_PROFILE = 'heuristic';

/**
 * 估算一段文本的 token 数。
 * @param {string} text
 * @param {string} [profileName]
 * @returns {number} 整数，至少 0
 */
export function estimateTokens(text, profileName = DEFAULT_PROFILE) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  const profile = PROFILES[profileName] || PROFILES[DEFAULT_PROFILE];

  let cjk = 0;
  let other = 0;
  let ascii = 0;

  for (let i = 0; i < text.length; i += 1) {
    const code = text.codePointAt(i);
    const ch = text[i];
    if (code > 0xffff) {
      // 代理对（emoji 等）按 2 个 UTF-16 单元算 other
      other += 2;
      i += 1;
      continue;
    }
    if (CJK_RE.test(ch)) {
      cjk += 1;
    } else if (code < 128) {
      ascii += 1;
    } else {
      other += 1;
    }
  }

  const raw =
    cjk / 1 + ascii / profile.asciiPerToken + other / profile.otherPerToken;
  return Math.max(1, Math.ceil(raw));
}

/**
 * 估算任意可 JSON 化值的 token 数（工具参数等）。
 */
export function estimateValueTokens(value, profileName = DEFAULT_PROFILE) {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'string') return estimateTokens(value, profileName);
  if (typeof value === 'number' || typeof value === 'boolean') {
    return estimateTokens(String(value), profileName);
  }
  try {
    return estimateTokens(stableStringify(value), profileName);
  } catch {
    return 0;
  }
}

/**
 * 稳定序列化：键排序，保证同一对象两次估算结果一致。
 */
export function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const key of keys) {
    const v = value[key];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${stableStringify(v)}`);
  }
  return `{${parts.join(',')}}`;
}

/**
 * 从原始 usage 字段里抠出 token 数。兼容多种 provider 命名。
 * @returns {{inputTokens:number|null, outputTokens:number|null, cacheReadTokens:number|null, cacheWriteTokens:number|null}}
 */
export function extractUsage(raw) {
  const empty = {
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
  };
  if (!raw || typeof raw !== 'object') return empty;

  const pick = (...names) => {
    for (const name of names) {
      const v = raw[name];
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    return null;
  };

  // Anthropic: usage.input_tokens / output_tokens / cache_read_input_tokens
  let inputTokens = pick('input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens');
  let outputTokens = pick('output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens');
  const cacheReadTokens = pick(
    'cache_read_input_tokens',
    'cacheReadInputTokens',
    'cached_tokens',
    'cache_read_tokens',
  );
  const cacheWriteTokens = pick(
    'cache_creation_input_tokens',
    'cacheCreationInputTokens',
    'cache_write_tokens',
  );

  // 部分厂商把 input tokens 拆成 cache_read + cache_creation + 非缓存部分
  if (inputTokens === null && cacheReadTokens !== null) {
    inputTokens = cacheReadTokens;
  }
  if (inputTokens === null && raw.prompt_tokens_details?.cached_tokens !== undefined) {
    inputTokens = raw.prompt_tokens_details.cached_tokens;
  }

  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
}

/**
 * 判定一批 usage 的来源：
 *   exact    —— 全部来自 provider 上报
 *   mixed    —— 一部分来自 provider，一部分只能估算
 *   estimated—— 全部只能估算
 *   unknown  —— 连估算都不做（数据缺失）
 */
export function classifyTokenSource(usages) {
  const list = Array.isArray(usages) ? usages : [];
  let exact = 0;
  let estimated = 0;
  for (const u of list) {
    if (u && typeof u.inputTokens === 'number') exact += 1;
    else estimated += 1;
  }
  if (exact === 0 && estimated === 0) return 'unknown';
  if (exact === 0) return 'estimated';
  if (estimated === 0) return 'exact';
  return 'mixed';
}
