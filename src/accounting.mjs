/**
 * accounting.mjs —— 压缩的净收益核算（核心模块）
 *
 * 这是本项目与所有现有工具最本质的差别。
 *
 * 所有竞品看的是「压缩前后 token 数」—— 直接节省。
 * 但省下来的 token 如果被「agent 又把同样的东西拉了一遍」赔回去，
 * 压缩就是**净亏**。业界共识是 tokens-per-task 而不是 tokens-per-request，
 * 但没有任何现成工具算这个数。
 *
 * 净收益 = 直接节省 − 重取惩罚
 *
 * 「重取」怎么判定才不冤枉人？用的是**中断检测**：
 *   同一个工具调用指纹的出现序列里，如果某两次相邻出现之间正好夹着一次压缩，
 *   那么这个重复就是被压缩打断的 —— 压缩前 agent 记得不用再拉，
 *   压缩后忘了，于是又拉了一遍。
 *   指纹在压缩前后都连续出现（没被打断）→ 是 agent 自己的周期性行为，不算压缩的锅。
 *
 * 这样定义能把「本来就该重复调用」和「被压缩逼出来的重复」分开。
 */

import { estimateTokens } from './tokens.mjs';
import { compareResults, fingerprintToolCall } from './fingerprint.mjs';
import { preContextText } from './survival.mjs';

export const DEFAULT_ACCOUNTING = Object.freeze({
  /** 结果内容一致（相似度 ≥ 0.999）时按全额计入惩罚 */
  staleWeight: 1,
  /** 结果内容变了时按此系数计入（可能是合理刷新） */
  refreshWeight: 0.5,
  /** 判定"结果实质一致"的相似度阈值 */
  sameThreshold: 0.999,
  /** 净收益小于此值算「打平」，避免浮点噪声 */
  epsilon: 1,
});

/**
 * 计算一次压缩的直接节省。
 * 两侧都用同一个估算器从日志推算 —— 绝对值可能偏，但**差值有意义**。
 * provider 上报的 preTokens 单独作为交叉校验输出。
 */
export function computeDirectSaving(session, compaction, opts = {}) {
  const profile = opts.profile || 'heuristic';
  const beforeText = preContextText(session, compaction);
  const beforeTokens = estimateTokens(beforeText, profile);
  const afterTokens = estimateTokens(compaction.summary || '', profile);
  return {
    beforeTokens,
    afterTokens,
    directSaving: beforeTokens - afterTokens,
    providerPreTokens: compaction.preTokens ?? null,
    crossCheck: null,
  };
}

/**
 * 把工具调用按指纹分组，并按出现顺序排列。
 */
export function groupCallsByFingerprint(session) {
  const map = new Map();
  for (const call of session.toolCalls || []) {
    const { fingerprint } = fingerprintToolCall(call.name, call.input);
    if (!map.has(fingerprint)) map.set(fingerprint, []);
    map.get(fingerprint).push(call);
  }
  for (const list of map.values()) {
    list.sort((a, b) => a.eventIndex - b.eventIndex);
  }
  return map;
}

/**
 * 找出所有「被压缩打断」的重复调用。
 *
 * 判定规则（两级）：
 *   1. **模式被打断**：同一个指纹的出现序列里，如果某两次**相邻**出现之间正好夹着一次压缩，
 *      说明 agent 原本的调用节奏被压缩打断了 —— 压缩前记得不用再拉，压缩后忘了。
 *      若该指纹在压缩前后连续出现（没被打断），那是 agent 自己的周期性行为，不算压缩的锅。
 *   2. **归因范围**：模式一旦被打断，该指纹在压缩之后的**全部**出现都算重复获取
 *      （agent 已经读过一遍了，再读就是纯开销）。
 *      同一次调用只归给**最早**打断它的那次压缩，不重复计罚。
 *
 * @returns {Array<{fingerprint:string, toolName:string, beforeCall:object, afterCall:object, compactionIndex:number, kind:'stale'|'refresh', similarity:number, penaltyTokens:number}>}
 */
export function findInterruptedRefetches(session, opts = {}) {
  const cfg = { ...DEFAULT_ACCOUNTING, ...(opts.accounting || {}) };
  const profile = opts.profile || 'heuristic';
  const byFingerprint = groupCallsByFingerprint(session);
  const claimed = new Set();
  const out = [];

  for (const [fingerprint, calls] of byFingerprint) {
    if (calls.length < 2) continue;

    for (const c of session.compactions || []) {
      const before = calls.filter((call) => call.eventIndex < c.eventIndex);
      const after = calls.filter(
        (call) => call.eventIndex > c.eventIndex && !claimed.has(call.eventIndex),
      );
      if (before.length === 0 || after.length === 0) continue;

      const lastBefore = before[before.length - 1];
      const firstAfter = after[0];
      // 「相邻」判定：在该指纹自己的序列里，lastBefore 与 firstAfter 之间不能有别的出现
      const iLast = calls.indexOf(lastBefore);
      const iFirst = calls.indexOf(firstAfter);
      if (iFirst !== iLast + 1) continue;

      for (const call of after) {
        const cmp = compareResults(lastBefore.resultContent, call.resultContent);
        const isStale = cmp.similarity >= cfg.sameThreshold;
        const resultTokens = estimateTokens(call.resultContent || '', profile);
        const weight = isStale ? cfg.staleWeight : cfg.refreshWeight;
        claimed.add(call.eventIndex);
        out.push({
          fingerprint,
          toolName: call.name,
          beforeCall: lastBefore,
          afterCall: call,
          compactionIndex: c.index,
          kind: isStale ? 'stale' : 'refresh',
          similarity: cmp.similarity,
          penaltyTokens: Math.round(resultTokens * weight),
          rawResultTokens: resultTokens,
        });
      }
    }
  }

  out.sort((a, b) => a.compactionIndex - b.compactionIndex || a.afterCall.eventIndex - b.afterCall.eventIndex);
  return out;
}

/**
 * 逐次压缩做净收益核算。
 *
 * @param {object} session
 * @param {object} [opts]
 * @returns {{perCompaction:Array, refetches:Array, summary:object}}
 */
export function computeAccounting(session, opts = {}) {
  const cfg = { ...DEFAULT_ACCOUNTING, ...(opts.accounting || {}) };
  const compactions = session.compactions || [];
  const refetches = findInterruptedRefetches(session, opts);

  const perCompaction = compactions.map((c) => {
    const saving = computeDirectSaving(session, c, opts);
    const mine = refetches.filter((r) => r.compactionIndex === c.index);
    const penalty = mine.reduce((acc, r) => acc + r.penaltyTokens, 0);
    const staleCount = mine.filter((r) => r.kind === 'stale').length;
    const refreshCount = mine.filter((r) => r.kind === 'refresh').length;
    const net = saving.directSaving - penalty;
    const ratio = saving.directSaving > 0 ? penalty / saving.directSaving : null;

    let verdict;
    if (net > cfg.epsilon) verdict = 'positive';
    else if (net < -cfg.epsilon) verdict = 'negative';
    else verdict = 'neutral';

    return {
      compactionIndex: c.index,
      eventIndex: c.eventIndex,
      turn: c.turn,
      trigger: c.trigger,
      kind: c.kind,
      beforeTokens: saving.beforeTokens,
      afterTokens: saving.afterTokens,
      directSaving: saving.directSaving,
      providerPreTokens: saving.providerPreTokens,
      penalty,
      penaltyStale: mine.filter((r) => r.kind === 'stale').reduce((a, r) => a + r.penaltyTokens, 0),
      penaltyRefresh: mine.filter((r) => r.kind === 'refresh').reduce((a, r) => a + r.penaltyTokens, 0),
      refetchCount: mine.length,
      staleRefetchCount: staleCount,
      refreshRefetchCount: refreshCount,
      netBenefit: net,
      penaltyRatio: ratio,
      verdict,
      reason: buildReason(verdict, saving.directSaving, penalty, staleCount, refreshCount),
    };
  });

  const totalDirect = perCompaction.reduce((a, x) => a + x.directSaving, 0);
  const totalPenalty = perCompaction.reduce((a, x) => a + x.penalty, 0);
  const totalNet = totalDirect - totalPenalty;
  const negativeCount = perCompaction.filter((x) => x.verdict === 'negative').length;

  return {
    perCompaction,
    refetches,
    summary: {
      compactionCount: perCompaction.length,
      totalDirectSaving: totalDirect,
      totalRefetchPenalty: totalPenalty,
      totalNetBenefit: totalNet,
      negativeCompactions: negativeCount,
      positiveCompactions: perCompaction.filter((x) => x.verdict === 'positive').length,
      neutralCompactions: perCompaction.filter((x) => x.verdict === 'neutral').length,
      totalRefetchCount: refetches.length,
      staleRefetchCount: refetches.filter((r) => r.kind === 'stale').length,
      refreshRefetchCount: refetches.filter((r) => r.kind === 'refresh').length,
      tokenSource: 'estimated',
    },
  };
}

function buildReason(verdict, saving, penalty, staleCount, refreshCount) {
  const shape = `直接省 ${saving} token，重取罚 ${penalty} token（陈旧 ${staleCount} 次 / 刷新 ${refreshCount} 次）`;
  if (verdict === 'negative') {
    return `净亏：${shape} —— 这次压缩省下的不够赔的`;
  }
  if (verdict === 'neutral') {
    return `打平：${shape}`;
  }
  return `净赚：${shape}`;
}

/**
 * 跨多次会话聚合，给出「这次压缩到底划不划算」的统计结论。
 * 样本不足时明确说样本不足（沿用 promptregress 的纪律）。
 *
 * @param {Array<object>} accountingResults
 * @param {object} [opts]
 */
export function aggregateAccounting(accountingResults, opts = {}) {
  const cfg = { ...DEFAULT_ACCOUNTING, ...(opts.accounting || {}) };
  const list = accountingResults || [];
  let direct = 0;
  let penalty = 0;
  let net = 0;
  let compactions = 0;
  let negative = 0;
  for (const r of list) {
    const s = r?.summary;
    if (!s) continue;
    direct += s.totalDirectSaving || 0;
    penalty += s.totalRefetchPenalty || 0;
    net += s.totalNetBenefit || 0;
    compactions += s.compactionCount || 0;
    negative += s.negativeCompactions || 0;
  }
  return {
    sessions: list.length,
    compactions,
    totalDirectSaving: direct,
    totalRefetchPenalty: penalty,
    totalNetBenefit: net,
    negativeCompactions: negative,
    netPositiveRatio: compactions === 0 ? null : (compactions - negative) / compactions,
    note:
      compactions === 0
        ? '没有可核算的压缩'
        : `净收益 ${net >= 0 ? '+' : ''}${net} token（直接省 ${direct}，重取罚 ${penalty}）`,
  };
}
