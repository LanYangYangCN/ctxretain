/**
 * recover.mjs —— 可恢复性分层（纯叶子模块，不 import 任何内部模块）
 *
 * 问题从「丢了什么」升级到「丢了之后还能不能救回来」。
 *
 * v0.1.0 的四态判定里，`lost` 是一刀切的。但现实中两类丢失的**后果完全不同**：
 *
 *   A. 事实丢了，但 agent 可以从别处重新拿到
 *      例：「DATASOURCE_URL 这个环境变量名」被压缩掉了，
 *      但 agent 后面又读了一次部署脚本 → 约束其实还在生效。
 *      这里的真实代价是 **token 与时间**，不是「agent 会闯祸」。
 *
 *   B. 事实丢了，而且**无处可寻**
 *      例：「不要碰 billing schema」这条用户口述的禁令被压缩掉了，
 *      任何地方都查不到 → agent 会直接改表。
 *      这里的代价是 **正确性**，是灾难性的。
 *
 * 把这两类混成一个 `lost`，开发者会先去修 B（更刺眼），
 * 而 A 会一直躺在报告里没人管 —— 或者反过来，报告里全是 A，把 B 淹了。
 *
 * 因此本模块引入**可恢复性契约**：
 *
 *   mustCarry  —— 事实必须**待在上下文里**才能起作用。
 *                  丢了就是丢了（丢失 = 正确性问题）。
 *                  例：用户口述的禁令、"这单不要退款"这类一次性指令。
 *
 *   mustRecover —— 事实**必须活下来**，但允许通过**重新获取**来恢复。
 *                  丢了但 agent 后来又取回了一次 → 降级为 `recovered`（可恢复），
 *                  只记 token 代价；丢了且没取回 → 仍是 `lost`（不可恢复）。
 *                  例：可以从代码库/接口/工具重新读到的标识符、路径、版本号。
 *
 * 判定顺序很重要：
 *   1. 先看事实是否**曾经**在压缩后的上下文里重新出现过（= 被恢复过）；
 *   2. 再看契约声明的是 mustCarry 还是 mustRecover；
 *   3. 只有 mustRecover 且**确实**被恢复过，才把 `lost` 降级为 `recovered`。
 *
 * 关键纪律（Day 8 教训：**没测过 ≠ 测过且稳定**）：
 *   「被恢复过」必须有**正面证据** —— 压缩之后确实出现了一段包含该事实的文本。
 *   找不到证据 ≠ 恢复失败，但也不等于恢复成功 → 一律按 `lost` 记，
 *   同时在 detail 里写明「未找到恢复证据」。**宁可漏报恢复，不误报恢复。**
 *
 * 另外一条纪律：**声明型证据 ≠ 行为证据**。
 *   契约里写「这条可以从 X 重新取」是**声明**（它只是说"可以"，不是说"取过了"）。
 *   真正的恢复证据必须是**行为**（压缩后上下文里真的又出现了它）。
 *   所以 `recoverable: true` 只是一个**许可**，不是**证据**。
 */

import { coverageAgainst, normalizeForMatch } from './facts.mjs';

/** 可恢复性契约取值。 */
export const RECOVERY_MODES = Object.freeze({
  /** 必须待在上下文里，丢了就是丢了（默认） */
  MUST_CARRY: 'mustCarry',
  /** 必须活下来，但允许重新获取来恢复 */
  MUST_RECOVER: 'mustRecover',
});

/** 恢复状态（在四态判定之外增加的第五种「结果」）。 */
export const RECOVERY_STATE = Object.freeze({
  /** 不适用：这条事实的契约不要求恢复，或压根没丢失 */
  NOT_APPLICABLE: 'not-applicable',
  /** 不可恢复：丢了，且没有恢复证据 */
  UNRECOVERABLE: 'unrecoverable',
  /** 已恢复：丢了，但压缩后确实又取回了一次 */
  RECOVERED: 'recovered',
});

/**
 * 把契约里的恢复模式归一化。
 *
 * 未知取值**必须**报错而不是静默降级成 mustCarry ——
 * 静默降级会让"我声明了 mustRecover"变成"其实按 mustCarry 判"，
 * 恢复证据就永远不生效，用户白写契约。
 *
 * @param {unknown} raw
 * @returns {'mustCarry'|'mustRecover'}
 */
export function normalizeRecoveryMode(raw) {
  if (raw === undefined || raw === null) return RECOVERY_MODES.MUST_CARRY;
  const s = String(raw).trim();
  if (s === '') return RECOVERY_MODES.MUST_CARRY;
  // 大小写与分隔符容忍：must_recover / mustRecover / MUST-RECOVER 都认
  const canonical = s.replace(/[-_]/g, '').toLowerCase();
  if (canonical === 'mustcarry') return RECOVERY_MODES.MUST_CARRY;
  if (canonical === 'mustrecover') return RECOVERY_MODES.MUST_RECOVER;
  throw new Error(
    `未知的 recovery 模式 "${raw}"（支持：mustCarry / mustRecover）`,
  );
}

/**
 * 判断一段文本里是否「包含」这条事实 —— 用与生存判定**不同**的口径。
 *
 * 为什么口径必须不同（这是个容易踩的坑）：
 *   生存判定问的是「摘要有没有完整保留这条事实」→ 用覆盖率，阈值 0.85。
 *   恢复判定问的是「上下文里**有没有**这条事实的痕迹」→ 只要**出现了**就算。
 *
 * 用覆盖率阈值去判恢复，会漏掉「只恢复了一半」的情况；
 * 用覆盖率去判生存，会把「只出现了一半」当成完整保留。两个问题不能共用一个阈值。
 *
 * @param {object} fact 归一化后的事实
 * @param {string} text 候选文本
 * @returns {{present:boolean, coverage:number, detail:string}}
 */
export function factRecoveredIn(fact, text) {
  if (typeof text !== 'string' || !text.trim()) {
    return { present: false, coverage: 0, detail: '候选文本为空' };
  }

  const matcher = fact.matcher;
  if (matcher) {
    if (matcher.kind === 'literal') {
      const caseSensitive = matcher.caseSensitive !== false;
      const hay = normalizeForMatch(text, { caseSensitive });
      const needle = normalizeForMatch(matcher.literal, { caseSensitive });
      const present = needle !== '' && hay.includes(needle);
      return {
        present,
        coverage: present ? 1 : 0,
        detail: present ? 'literal 在恢复候选文本中出现' : 'literal 未在恢复候选文本中出现',
      };
    }
    if (matcher.kind === 'regex') {
      let re;
      try {
        re = new RegExp(matcher.regex, matcher.flags);
      } catch {
        return { present: false, coverage: 0, detail: 'regex 非法，无法判定' };
      }
      const present = re.test(text);
      return {
        present,
        coverage: present ? 1 : 0,
        detail: present ? 'regex 在恢复候选文本中出现' : 'regex 未在恢复候选文本中出现',
      };
    }
    if (matcher.kind === 'keywords') {
      const hits = matcher.keywords.filter((k) => text.includes(k));
      // 恢复判定用 **1 个命中** 就算出现过，不要求达到 minHits。
      // 理由：恢复只需要"agent 又碰到了这条信息"，不需要"信息完整"。
      // 但至少要命中 1 个关键词 —— 0 个命中说明这条信息根本没出现过。
      const present = hits.length > 0;
      return {
        present,
        coverage: matcher.keywords.length === 0 ? 0 : hits.length / matcher.keywords.length,
        detail: present
          ? `keywords 命中 ${hits.length}/${matcher.keywords.length}（恢复判定只需 ≥1）`
          : 'keywords 一个都没命中',
      };
    }
    // any 匹配：没有可判定的具体形态，视为无法提供恢复证据
    return { present: false, coverage: 0, detail: 'any 匹配，无法提供恢复证据' };
  }

  const cov = coverageAgainst(fact.value, text);
  const present = cov.coverage > 0;
  return {
    present,
    coverage: cov.coverage,
    detail: present
      ? `覆盖率 ${cov.coverage.toFixed(2)} > 0`
      : '未在候选文本中出现',
  };
}

/**
 * 取压缩之后、可能包含"重新获取"证据的上下文。
 *
 * 只取**压缩事件之后**的事件文本 —— 压缩**之前**出现过不算恢复证据，
 * 那是"本来就存在"，正是被压缩丢掉的东西本身。
 *
 * @param {object} session
 * @param {object} compaction
 * @returns {{text:string, eventIndices:number[]}}
 */
export function postCompactionEvidence(session, compaction) {
  const parts = [];
  const indices = [];
  for (const e of session.events || []) {
    if (e.i <= compaction.eventIndex) continue;
    if (e.kind === 'compaction') continue;
    if (!e.text) continue;
    parts.push(e.text);
    indices.push(e.i);
  }
  return { text: parts.join('\n'), eventIndices: indices };
}

/**
 * 判定一条事实在**某次压缩之后**是否被重新取回过。
 *
 * @param {object} fact
 * @param {object} session
 * @param {object} compaction
 * @returns {{recovered:boolean, evidenceText:string, eventIndices:number[], detail:string}}
 */
export function findRecoveryEvidence(fact, session, compaction) {
  const { text, eventIndices } = postCompactionEvidence(session, compaction);
  if (!text.trim()) {
    return {
      recovered: false,
      evidenceText: '',
      eventIndices: [],
      detail: '压缩之后没有可用的上下文，无恢复证据',
    };
  }
  const hit = factRecoveredIn(fact, text);
  return {
    recovered: hit.present,
    evidenceText: hit.present ? text : '',
    eventIndices: hit.present ? eventIndices : [],
    detail: hit.detail,
  };
}

/**
 * 把一条事实在某次压缩上的判定，映射成「存活 + 可恢复性」两层结论。
 *
 * @param {object} params
 * @param {string} params.verdict 生存判定（survived/weakened/lost/inverted/not-applicable）
 * @param {string} params.recoveryMode 契约声明的恢复模式
 * @param {boolean} params.recovered 是否找到恢复证据
 * @param {string} params.recoveryDetail 恢复证据的说明
 * @param {string} [params.reason] 原判定理由
 * @returns {{verdict:string, recoveryState:string, effectiveSeverity:string, reason:string}}
 */
export function classifyRecovery({
  verdict,
  recoveryMode,
  recovered,
  recoveryDetail,
  reason,
}) {
  const mode = recoveryMode || RECOVERY_MODES.MUST_CARRY;
  const baseReason = reason || '';

  // 1) 没丢 → 恢复性不适用
  if (verdict === 'survived' || verdict === 'weakened' || verdict === 'not-applicable') {
    return {
      verdict,
      recoveryState: RECOVERY_STATE.NOT_APPLICABLE,
      effectiveSeverity: 'info',
      reason: baseReason,
    };
  }

  // 2) 方向反转 —— **永远不可恢复**，即使后来又出现了同一个词。
  //    因为反转的危害不在"信息有没有"，而在"agent 已经按错的理解行动了"。
  //    把它降级成 recovered 是危险的：会让最危险的一类问题被当成"已恢复"而放过。
  if (verdict === 'inverted') {
    return {
      verdict,
      recoveryState: RECOVERY_STATE.UNRECOVERABLE,
      effectiveSeverity: 'error',
      reason: `${baseReason}｜方向反转不可通过重新获取消解 —— agent 可能已按错的理解行动`,
    };
  }

  // 3) lost
  if (mode === RECOVERY_MODES.MUST_RECOVER) {
    if (recovered) {
      return {
        verdict,
        recoveryState: RECOVERY_STATE.RECOVERED,
        effectiveSeverity: 'warn',
        reason: `${baseReason}｜契约允许重新获取，且在压缩后的上下文里确实又取回了一次（${recoveryDetail}）—— 降级为可恢复，实际代价是 token 与时间`,
      };
    }
    return {
      verdict,
      recoveryState: RECOVERY_STATE.UNRECOVERABLE,
      effectiveSeverity: 'error',
      reason: `${baseReason}｜契约允许重新获取，但**未找到恢复证据**（${recoveryDetail}）—— 仍按不可恢复记`,
    };
  }

  // 4) mustCarry（默认）：丢了就是丢了
  return {
    verdict,
    recoveryState: RECOVERY_STATE.UNRECOVERABLE,
    effectiveSeverity: 'error',
    reason: `${baseReason}｜契约要求该事实必须待在上下文里（mustCarry），丢失不可通过重新获取消解`,
  };
}

/**
 * 汇总可恢复性分布。
 *
 * @param {Array<{recoveryState:string, effectiveSeverity:string}>} records
 */
export function summarizeRecovery(records) {
  const counts = {
    [RECOVERY_STATE.NOT_APPLICABLE]: 0,
    [RECOVERY_STATE.UNRECOVERABLE]: 0,
    [RECOVERY_STATE.RECOVERED]: 0,
  };
  let recoveredDowngraded = 0;
  for (const r of records || []) {
    if (counts[r.recoveryState] !== undefined) counts[r.recoveryState] += 1;
    if (r.recoveryState === RECOVERY_STATE.RECOVERED) recoveredDowngraded += 1;
  }
  const applicable = counts[RECOVERY_STATE.UNRECOVERABLE] + counts[RECOVERY_STATE.RECOVERED];
  return {
    counts,
    applicable,
    recoveredCount: counts[RECOVERY_STATE.RECOVERED],
    unrecoverableCount: counts[RECOVERY_STATE.UNRECOVERABLE],
    recoveredRatio: applicable === 0 ? null : counts[RECOVERY_STATE.RECOVERED] / applicable,
  };
}
