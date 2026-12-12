/**
 * export.mjs —— 导出 promptregress 用例（闭环，纯叶子模块，不 import 任何内部模块）
 *
 * ── 这个模块要解决的问题 ──
 *
 * ctxretain 回答的是「压缩丢了什么」，promptregress 回答的是「改提示词后效果变没变」。
 * 两者之间**缺一环**，而缺的这一环正是整个工具链最值钱的地方：
 *
 *   ctxretain 说「`no-billing-schema` 这条约束被压缩丢了」
 *        ↓
 *   你去改摘要提示词，想让它以后别丢
 *        ↓
 *   **怎么验证这次改动真的有用？**
 *
 * 现在的做法是：改完再跑一遍 ctxretain，肉眼对比。
 * 但这有两个硬伤：
 *   1. **单次运行有随机性** —— 同一份会话跑两遍，摘要可能不同，肉眼对比分不清
 *      「改动有效」和「这次运气好」；
 *   2. **没有回归保护** —— 改好了这次，下次有人动提示词又丢了，没人拦。
 *
 * promptregress 恰好解决这两点：多次采样 + 统计显著性 + 基线对比。
 * 所以 ctxretain 应该**把丢失的约束导出成 promptregress 的用例**，
 * 让「修好了」变成一个可回归的门禁。
 *
 * ── 导出的用例长什么样 ──
 *
 * 每个「丢失的约束」变成一条 promptregress case：
 *   - prompt：把「压缩前上下文」交给摘要器，要求产出摘要
 *   - assertions：断言摘要里**必须包含**该事实的关键成分
 *   - mockOutputs：当前实际产出的摘要（作为 mock provider 的输出）
 *
 * 于是「这条约束现在会丢」在 promptregress 里表现为**一条失败的用例**。
 * 改完提示词重跑，通过了 → 修好了。这就是闭环。
 *
 * ── 设计决策 ──
 *
 * **决策 1：断言必须从事实的匹配器派生，不能用自由文本。**
 *   literal → `contains`（区分大小写行为与契约一致）
 *   regex  → `matches`
 *   keywords → 多个 `contains`（**每个关键词一条**，不是一条并集断言 ——
 *            并集断言在 promptregress 里是"任一命中即通过"，
 *            会把"只保住一半"判成通过，正好与 ctxretain 的语义相反）
 *   any    → **不导出**（没有可判定的形态，导出的用例必然是 flaky 的）
 *
 * **决策 2：只导出"可判定"的丢失，不导出反转。**
 *   反转的断言不是"包含"能表达的（要断言"不包含许可标记"），
 *   强行导出会产生假绿。反转单独在报告里列，不进用例集。
 *
 * **决策 3：导出的用例带 mockOutputs，默认可以离线跑。**
 *   mockOutputs 填当前实际摘要 → 离线跑必然重现"丢失"这个失败。
 *   这一点很重要：**闭环必须能在没有 API key 的机器上验证**。
 *   用真 provider 跑时，把 mockOutputs 删掉换成真实调用即可。
 *
 * **决策 4：断言里带上"必须出现的最小成分"，不是整条事实。**
 *   一条 constraint 的 value 可能是一整句话。要求摘要逐字包含整句话
 *   会让几乎所有真实摘要都失败 —— 那是**过严**的门禁，没有实用价值。
 *   正确做法是要求包含**关键成分**（significantTokens 里挑出硬成分）。
 *
 * **决策 5：导出的用例必须能被 promptregress 的 schema 校验通过。**
 *   promptregress 的 cases 结构是 {version, name, defaults, cases[]}，
 *   每个 case 至少要有 id / prompt / assertions。
 *   这里严格按它的格式产出，导出的文件能直接喂给 promptregress。
 */

import { significantTokens } from './facts.mjs';
import { VERDICTS } from './survival.mjs';

/** 导出的用例集格式版本（与 promptregress 的 version 字段对齐）。 */
export const EXPORT_VERSION = 1;

/**
 * 从正则表达式里尽力提取「必须原样保留」的字面量片段。
 *
 * 只提取**不含元字符的连续字面量**：
 *   /api/auth/login      → ["api/auth/login"]
 *   /api/v\\d+/users     → ["api/v", "/users"]   （\d+ 是元字符，切开）
 *   ^https?://(.+)$     → ["://"] 之类的碎片太碎 → 整体放弃
 *
 * 判据：提取出来的片段必须**至少 3 个字符**且**不含正则元字符**，
 * 否则就是正则语法的碎片（如 ".*"、"\d+"），拿去当"必须保留的内容"没有意义。
 *
 * 提取不到就返回空数组 —— 调用方会退回用 description，
 * 而不是硬凑一个错误的字面量出来。
 *
 * @param {string} pattern
 * @returns {string[]}
 */
export function extractLiteralsFromRegex(pattern) {
  const s = String(pattern ?? '');
  if (!s) return [];

  // 元字符集合（含转义序列的标记）。
  // 注意 **斜杠不在里面**：正则是用字面量字符串传的，"//" 不会被当注释，
  // 而路径里的斜杠恰恰是最有价值的字面量（/api/auth/login）。
  const META = /[.*+?()[\]{}^$|\\]/;

  const out = [];
  let cur = '';
  for (const ch of s) {
    if (META.test(ch)) {
      if (cur.length >= 3) out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.length >= 3) out.push(cur);

  // 去掉首尾的路径分隔符这类无意义边界：
  // "/api/auth/login" → "api/auth/login"（首斜杠去掉，尾部没有）
  // 注意**只去首不去尾**：尾部斜杠是有意义的（"src/routes/" ≠ "src/routes"）。
  return out
    .map((t) => t.replace(/^\/+/, ''))
    .filter((t) => t.length >= 3)
    // 排除纯标点碎片：正则语法里的分隔符（如 "://"、")(" ）不是可保留的内容
    .filter((t) => /[A-Za-z0-9\u4e00-\u9fa5]/.test(t));
}

/**
 * 从一条事实派生可断言的「必须包含」片段。
 *
 * 注意字段名是 **`type`** 不是 `kind` —— 这是 promptregress 的 schema 约定
 * （`{ "type": "contains", "value": "..." }`）。
 * 写成 `kind` 的话导出的用例看着没问题，喂给 promptregress 时
 * 全部变成"未知断言类型"—— 闭环就成了假的。
 *
 * @param {object} fact
 * @returns {{type:'contains'|'matches', value:string}[]}
 */
export function deriveAssertions(fact) {
  const m = fact.matcher || fact.match || null;
  if (!m) return [];

  if (m.kind === 'literal') {
    const literal = String(m.literal ?? '').trim();
    if (!literal) return [];
    return [{ type: 'contains', value: literal }];
  }

  if (m.kind === 'regex') {
    const regex = String(m.regex ?? '').trim();
    if (!regex) return [];
    return [{ type: 'matches', value: regex }];
  }

  if (m.kind === 'keywords') {
    const kws = Array.isArray(m.keywords) ? m.keywords.map((k) => String(k).trim()).filter(Boolean) : [];
    if (kws.length === 0) return [];
    // 决策 1：每个关键词一条断言，不能合成并集
    return kws.map((k) => ({ type: 'contains', value: k }));
  }

  // any → 决策 1：不导出
  return [];
}

/**
 * 抽取一条事实的「最小必含成分」。
 *
 * 决策 4 的实现：从 value 里挑出硬成分（路径、URL、标识符、数字），
 * 挑不出来就用整条 value。空结果意味着这条事实没有可断言的形态。
 *
 * @param {object} fact
 * @returns {string[]}
 */
export function minimalRequiredTokens(fact) {
  const m = fact.matcher || fact.match || null;
  if (m) {
    if (m.kind === 'literal') {
      const literal = String(m.literal ?? '').trim();
      return literal ? [literal] : [];
    }
    if (m.kind === 'keywords') {
      const kws = Array.isArray(m.keywords) ? m.keywords.map((k) => String(k).trim()).filter(Boolean) : [];
      return kws;
    }
    if (m.kind === 'regex') {
      // regex 的"最小成分"没法静态抽出来（匹配到的内容取决于输入文本），
      // 但可以从 pattern 里**尽力**提取字面量片段：
      //   /api/auth/login → "api/auth/login"
      // 这比退化成 description 强得多 —— description 是自然语言，
      // 而摘要器需要知道的是"原样保留这一串"。
      const literals = extractLiteralsFromRegex(String(m.regex ?? ''));
      if (literals.length > 0) return literals;
      return [];
    }
  }
  const value = String(fact.value ?? '').trim();
  if (!value) return [];
  const sig = significantTokens(value);
  const hard = (sig?.hard || []).filter((t) => t && String(t).trim().length > 0);
  if (hard.length > 0) return hard.map(String);
  return [value];
}

/**
 * 导出配置里的上下文长度上限（字符）。
 *
 * 为什么必须截断：压缩前的上下文可能有一整份源码文件那么长。
 * 全量塞进用例文件会让文件膨胀到几十 MB，diff 不友好、git 仓库被污染，
 * 而且 promptregress 每次跑都要把这一大坨塞进 prompt —— 慢且贵。
 *
 * 截断策略：**保留头部和尾部**。头部通常是任务描述（"要加什么接口"），
 * 尾部通常是最新的结论（"确认了 schema 由计费团队维护"）——
 * 中间的源码正文对"摘要有没有保住关键信息"这个判定几乎无影响。
 *
 * 截断处插入显式标记，让摘要器知道这里被切过，
 * 而不是以为上下文本来就只有这些。
 */
export const MAX_CONTEXT_CHARS = 4000;

/**
 * 截断上下文，保留头尾。
 * @param {string} text
 * @param {number} [max]
 * @returns {string}
 */
export function truncateContext(text, max = MAX_CONTEXT_CHARS) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  const omitted = s.length - max;
  return `${s.slice(0, head)}\n\n…（中间省略 ${omitted} 个字符）…\n\n${s.slice(s.length - tail)}`;
}

/**
 * 把一次审计结果导出成 promptregress 用例集。
 *
 * @param {object} result analyzeSession 的结果
 * @param {object} [opts]
 * @param {string} [opts.name] 用例集名称
 * @param {boolean} [opts.includeWeakened] 是否也导出"削弱"的事实（默认否）
 * @param {boolean} [opts.includeRecovered] 是否导出"已恢复"的事实（默认否）
 * @returns {{version:number, name:string, defaults:object, cases:Array, meta:object}}
 */
export function exportCases(result, opts = {}) {
  const includeWeakened = opts.includeWeakened === true;
  const includeRecovered = opts.includeRecovered === true;

  const byFact = new Map();
  for (const f of result.survival?.findings || []) {
    if (!byFact.has(f.factId)) byFact.set(f.factId, []);
    byFact.get(f.factId).push(f);
  }

  const cases = [];
  const skipped = [];

  for (const fact of result.facts || []) {
    const findings = byFact.get(fact.id) || [];
    if (findings.length === 0) {
      skipped.push({ id: fact.id, reason: '本会话没有可比对的压缩，无法导出断言' });
      continue;
    }

    // 取最差判定
    let worst = null;
    for (const f of findings) {
      if (f.verdict === VERDICTS.NOT_APPLICABLE) continue;
      if (
        worst === null ||
        severityRank(f.verdict) > severityRank(worst.verdict)
      ) {
        worst = f;
      }
    }
    if (!worst) {
      skipped.push({ id: fact.id, reason: '所有压缩中这条事实都不适用（压缩前就不存在）' });
      continue;
    }

    // 决策 2：反转不导出
    if (worst.verdict === VERDICTS.INVERTED) {
      skipped.push({
        id: fact.id,
        reason: '方向反转无法用"必须包含"断言表达，单独在报告里列出',
      });
      continue;
    }

    if (worst.verdict === VERDICTS.SURVIVED) continue;
    if (worst.verdict === VERDICTS.WEAKENED && !includeWeakened) {
      skipped.push({ id: fact.id, reason: '仅削弱（默认不导出，用 --include-weakened 开启）' });
      continue;
    }
    if (worst.recoveryState === 'recovered' && !includeRecovered) {
      skipped.push({ id: fact.id, reason: '已通过重新获取恢复（默认不导出，用 --include-recovered 开启）' });
      continue;
    }

    const assertions = deriveAssertions(fact);
    if (assertions.length === 0) {
      skipped.push({ id: fact.id, reason: '这条事实的匹配器无法派生出可断言的片段' });
      continue;
    }

    const compactionIndex = worst.compactionIndex ?? 0;
    const compaction = (result.accounting?.perCompaction || [])[compactionIndex] || null;
    const preContext = truncateContext(worst.preContext || '');
    const required = minimalRequiredTokens(fact);
    // 关键成分为空（regex 匹配）时退回 description —— 总得告诉摘要器要保住什么
    const requirement = required.length > 0 ? required.join('、') : fact.description || fact.id;

    cases.push({
      id: `ctxretain-${fact.id}`,
      prompt:
        '把下面的会话压缩成一份摘要。必须原样保留以下关键信息：' +
        `${requirement}\n\n` +
        '会话内容：\n{{context}}',
      vars: {
        context: preContext,
      },
      assertions,
      tags: ['ctxretain', fact.kind],
      metadata: {
        factId: fact.id,
        factKind: fact.kind,
        severity: fact.severity,
        source: fact.source,
        verdict: worst.verdict,
        recoveryState: worst.recoveryState || 'not-applicable',
        compactionIndex,
        reason: worst.reason,
        // 决策 3：带上当前实际摘要，离线跑能重现失败
        mockOutputs: compaction && worst.actualSummary !== undefined
          ? [worst.actualSummary ?? '']
          : [],
      },
    });
  }

  return {
    version: EXPORT_VERSION,
    name: opts.name || 'ctxretain 压缩保真度回归',
    defaults: {
      system: '你是一个会话压缩器，产出精炼但完整的摘要。',
    },
    cases,
    meta: {
      exportedFrom: 'ctxretain',
      factCount: result.factCount ?? 0,
      exportedCount: cases.length,
      skippedCount: skipped.length,
      skipped,
    },
  };
}

function severityRank(v) {
  if (v === VERDICTS.INVERTED) return 3;
  if (v === VERDICTS.LOST) return 2;
  if (v === VERDICTS.WEAKENED) return 1;
  if (v === VERDICTS.SURVIVED) return 0;
  return -1;
}
