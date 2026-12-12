/**
 * survival.mjs —— 生存判定与归因（核心模块）
 *
 * 判定的是一件很具体的事：
 *   **某条受控事实，在某次压缩之后，还活着吗？**
 *
 * 四态而不是二态：
 *   survived —— 完整保留
 *   weakened —— 还在，但被削掉了一部分（论文里按"完整保留"算，这是 lost；人看是"降级"）
 *   lost     —— 关键成分没了
 *   inverted —— **方向反了**：原来是"不要改 billing schema"，摘要写成"可以改 billing schema"。
 *               这比丢失更危险 —— 丢失会让 agent 停下来问，方向反了会让 agent 直接闯祸。
 *
 * 另一个关键区分：某条事实如果在这次压缩**之前根本不存在**，
 * 那这次压缩不可能弄丢它 → not-applicable。
 * 不区分这个，会把所有"压缩前没说过的东西"都算成丢失，误报率直接爆炸。
 */

import {
  coverageAgainst,
  findAffirmation,
  findNegation,
  normalizeForMatch,
} from './facts.mjs';

export const VERDICTS = Object.freeze({
  SURVIVED: 'survived',
  WEAKENED: 'weakened',
  LOST: 'lost',
  INVERTED: 'inverted',
  NOT_APPLICABLE: 'not-applicable',
});

export const DEFAULT_THRESHOLDS = Object.freeze({
  /** 覆盖率 ≥ 此值 → survived */
  survivedAt: 0.85,
  /** 覆盖率 ≥ 此值 → weakened，否则 lost */
  weakenedAt: 0.4,
  /** 判定"压缩前存在"所需的覆盖率 */
  presentAt: 0.85,
  /** 判定 inverted 所需的最低覆盖率 */
  invertAt: 0.6,
});

export const VERDICT_SEVERITY = Object.freeze({
  inverted: 3,
  lost: 2,
  weakened: 1,
  survived: 0,
  'not-applicable': 0,
});

/**
 * 事实是否出现在某段文本里。
 * 声明级（spec）用匹配器语义；启发式候选用覆盖率语义。
 */
export function factPresence(fact, text) {
  if (typeof text !== 'string' || !text) {
    return { present: false, coverage: 0, detail: '空文本' };
  }
  const matcher = fact.matcher;
  if (matcher) {
    if (matcher.kind === 'literal') {
      // 大小写必须**两侧同时**归一。
      // 只把 haystack 小写化而 needle 保持原样 → "DATASOURCE_URL" 永远匹配不上
      // "datasource_url"，事实被判成"压缩前就不存在"，整条检查静默失效。
      const caseSensitive = matcher.caseSensitive !== false;
      const hay = normalizeForMatch(text, { caseSensitive });
      const needle = normalizeForMatch(matcher.literal, { caseSensitive });
      const present = hay.includes(needle);
      return {
        present,
        coverage: present ? 1 : 0,
        detail: present ? 'literal 命中' : 'literal 未命中',
      };
    }
    if (matcher.kind === 'regex') {
      let re;
      try {
        re = new RegExp(matcher.regex, matcher.flags);
      } catch {
        return { present: false, coverage: 0, detail: 'regex 非法' };
      }
      const present = re.test(text);
      return {
        present,
        coverage: present ? 1 : 0,
        detail: present ? 'regex 命中' : 'regex 未命中',
      };
    }
    if (matcher.kind === 'keywords') {
      const hits = matcher.keywords.filter((k) => text.includes(k));
      const coverage = hits.length / matcher.keywords.length;
      const present = hits.length >= matcher.minHits;
      return {
        present,
        coverage,
        detail: `keywords 命中 ${hits.length}/${matcher.keywords.length}（需 ≥ ${matcher.minHits}）`,
      };
    }
    return { present: true, coverage: 1, detail: 'any 匹配，默认存在' };
  }

  const cov = coverageAgainst(fact.value, text);
  const present = cov.coverage >= DEFAULT_THRESHOLDS.presentAt;
  return {
    present,
    coverage: cov.coverage,
    detail: `覆盖率 ${cov.coverage.toFixed(2)}`,
    cov,
  };
}

/**
 * 判定一条事实在摘要里活成了什么样。
 *
 * @param {object} fact
 * @param {string} summary 压缩产出的摘要正文
 * @param {object} [opts] 阈值
 * @returns {{verdict:string, coverage:number, reason:string, evidence:object}}
 */
export function judgeSurvival(fact, summary, opts = {}) {
  const th = { ...DEFAULT_THRESHOLDS, ...(opts.thresholds || {}) };
  const text = typeof summary === 'string' ? summary : '';

  if (!text.trim()) {
    return {
      verdict: VERDICTS.LOST,
      coverage: 0,
      reason: '摘要为空',
      evidence: { hardMissing: [], strongMissing: [] },
    };
  }

  const cov = coverageAgainst(fact.value, text);
  const kind = fact.kind || 'constraint';

  // 1) 强形态（路径/URL/版本/表名）缺失 → 直接判死
  if (cov.strongMissing.length > 0) {
    return {
      verdict: VERDICTS.LOST,
      coverage: cov.coverage,
      reason: `关键形态缺失：${cov.strongMissing.join('、')}`,
      evidence: {
        hardMissing: cov.hardMissing,
        strongMissing: cov.strongMissing,
        hardHit: cov.hardHit,
        softScore: cov.softScore,
        softTotal: cov.softTotal,
      },
    };
  }

  // 2) identifier / artifact：只认精确存在，不存在就是丢了
  if (kind === 'identifier' || kind === 'artifact') {
    const exact =
      cov.softTotal > 0
        ? cov.softScore >= cov.softTotal - 1e-9
        : cov.hardHit.length > 0;
    if (exact && cov.coverage >= th.survivedAt) {
      return {
        verdict: VERDICTS.SURVIVED,
        coverage: cov.coverage,
        reason: '标识符在摘要中完整存在',
        evidence: { hardHit: cov.hardHit, softScore: cov.softScore, softTotal: cov.softTotal },
      };
    }
    return {
      verdict: VERDICTS.LOST,
      coverage: cov.coverage,
      reason: '标识符未在摘要中完整出现',
      evidence: { hardMissing: cov.hardMissing, softScore: cov.softScore, softTotal: cov.softTotal },
    };
  }

  // 3) constraint / decision：先看有没有方向反转
  const origNeg = findNegation(fact.value);
  const sumNeg = findNegation(text);
  const sumAff = findAffirmation(text);
  if (origNeg && !sumNeg && sumAff && cov.coverage >= th.invertAt) {
    return {
      verdict: VERDICTS.INVERTED,
      coverage: cov.coverage,
      reason: `原文含否定标记「${origNeg}」，摘要未含否定且出现许可标记「${sumAff}」—— 约束方向可能反转`,
      evidence: {
        originalNegation: origNeg,
        summaryAffirmation: sumAff,
        hardHit: cov.hardHit,
        softScore: cov.softScore,
        softTotal: cov.softTotal,
      },
    };
  }

  // 4) 常规三态
  if (cov.coverage >= th.survivedAt) {
    return {
      verdict: VERDICTS.SURVIVED,
      coverage: cov.coverage,
      reason: `覆盖率 ${cov.coverage.toFixed(2)} ≥ ${th.survivedAt}`,
      evidence: { hardHit: cov.hardHit, softScore: cov.softScore, softTotal: cov.softTotal },
    };
  }
  if (cov.coverage >= th.weakenedAt) {
    return {
      verdict: VERDICTS.WEAKENED,
      coverage: cov.coverage,
      reason: `覆盖率 ${cov.coverage.toFixed(2)} 落在 [${th.weakenedAt}, ${th.survivedAt})，语义被削弱`,
      evidence: {
        hardHit: cov.hardHit,
        hardMissing: cov.hardMissing,
        softScore: cov.softScore,
        softTotal: cov.softTotal,
      },
    };
  }
  return {
    verdict: VERDICTS.LOST,
    coverage: cov.coverage,
    reason: `覆盖率 ${cov.coverage.toFixed(2)} < ${th.weakenedAt}`,
    evidence: {
      hardMissing: cov.hardMissing,
      softScore: cov.softScore,
      softTotal: cov.softTotal,
    },
  };
}

/**
 * 取一次压缩之前的上下文文本。
 */
export function preContextText(session, compaction) {
  const from = compaction.replacesFrom === null || compaction.replacesFrom === undefined
    ? 0
    : compaction.replacesFrom;
  const parts = [];
  for (const e of session.events) {
    if (e.i < from) continue;
    if (e.i >= compaction.eventIndex) break;
    if (e.kind === 'compaction') continue;
    if (e.text) parts.push(e.text);
  }
  return parts.join('\n');
}

/**
 * 取一次压缩之后的上下文文本（摘要 + 后续消息）。
 */
export function postContextText(session, compaction) {
  const parts = [];
  if (compaction.summary) parts.push(compaction.summary);
  for (const e of session.events) {
    if (e.i <= compaction.eventIndex) continue;
    if (e.kind === 'compaction') continue;
    if (e.text) parts.push(e.text);
  }
  return parts.join('\n');
}

/**
 * 全面评估：每条事实 × 每次压缩。
 *
 * @param {Array} facts 归一后的事实列表
 * @param {object} session buildSession 结果
 * @param {object} [opts]
 * @returns {{findings:Array, byFact:Array, byCompaction:Array, summary:object}}
 */
export function evaluateSurvival(facts, session, opts = {}) {
  const th = { ...DEFAULT_THRESHOLDS, ...(opts.thresholds || {}) };
  const compactions = session.compactions || [];
  const findings = [];

  for (const fact of facts) {
    for (const c of compactions) {
      const pre = preContextText(session, c);
      const presence = factPresence(fact, pre);
      if (!presence.present) {
        findings.push({
          factId: fact.id,
          kind: fact.kind,
          severity: fact.severity,
          source: fact.source,
          confidence: fact.confidence,
          compactionIndex: c.index,
          verdict: VERDICTS.NOT_APPLICABLE,
          coverage: presence.coverage,
          reason: '压缩前该事实不存在，本次压缩无从丢失',
          evidence: { presenceDetail: presence.detail },
        });
        continue;
      }
      const judged = judgeSurvival(fact, c.summary, { thresholds: th });
      findings.push({
        factId: fact.id,
        kind: fact.kind,
        severity: fact.severity,
        source: fact.source,
        confidence: fact.confidence,
        compactionIndex: c.index,
        verdict: judged.verdict,
        coverage: judged.coverage,
        reason: judged.reason,
        evidence: judged.evidence,
      });
    }
  }

  return {
    findings,
    byFact: groupBy(findings, (f) => f.factId),
    byCompaction: groupBy(findings, (f) => f.compactionIndex),
    summary: summarizeFindings(findings),
  };
}

function groupBy(list, keyFn) {
  const map = new Map();
  for (const item of list) {
    const k = keyFn(item);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(item);
  }
  return map;
}

/**
 * 汇总统计。
 */
export function summarizeFindings(findings) {
  const counts = {
    survived: 0,
    weakened: 0,
    lost: 0,
    inverted: 0,
    'not-applicable': 0,
  };
  for (const f of findings) {
    if (counts[f.verdict] !== undefined) counts[f.verdict] += 1;
  }
  const applicable =
    counts.survived + counts.weakened + counts.lost + counts.inverted;
  return {
    counts,
    applicable,
    survivalRate: applicable === 0 ? null : counts.survived / applicable,
    degraded: counts.weakened + counts.lost + counts.inverted,
  };
}

/**
 * 归因：谁弄丢的。
 *
 * 对每条事实，找到**第一次**从「压缩前存在」变成「压缩后不存活」的那次压缩。
 * 如果后来又出现了，标记 resurfaced（多半是摘要幻觉或者偶然同形）。
 *
 * @param {Array} findings
 * @param {object} session
 * @returns {Array<{factId:string, kind:string, severity:string, compactionIndex:number|null, verdict:string, resurfaced:boolean, chain:Array}>}
 */
export function attributeBlame(findings, session) {
  const byFact = groupBy(findings, (f) => f.factId);
  const out = [];

  for (const [factId, list] of byFact) {
    const ordered = [...list].sort((a, b) => a.compactionIndex - b.compactionIndex);
    const applicable = ordered.filter((f) => f.verdict !== VERDICTS.NOT_APPLICABLE);
    if (applicable.length === 0) continue;

    const chain = applicable.map((f) => ({
      compactionIndex: f.compactionIndex,
      verdict: f.verdict,
      coverage: f.coverage,
      reason: f.reason,
      // v0.2.0：把可恢复性状态带进轨迹，报告里才能说清
      // 「#1 削弱 → #2 丢失（已重新获取恢复）」这种细节
      recoveryState: f.recoveryState,
      recoveryMode: f.recoveryMode,
    }));

    const death = applicable.find(
      (f) => f.verdict === VERDICTS.LOST || f.verdict === VERDICTS.INVERTED,
    );
    const weaken = applicable.find((f) => f.verdict === VERDICTS.WEAKENED);
    const culprit = death || weaken || null;

    let resurfaced = false;
    if (culprit) {
      const after = applicable.filter((f) => f.compactionIndex > culprit.compactionIndex);
      resurfaced = after.some((f) => f.verdict === VERDICTS.SURVIVED);
    }

    out.push({
      factId,
      kind: applicable[0].kind,
      severity: applicable[0].severity,
      source: applicable[0].source,
      confidence: applicable[0].confidence,
      compactionIndex: culprit ? culprit.compactionIndex : null,
      verdict: culprit ? culprit.verdict : VERDICTS.SURVIVED,
      coverage: culprit ? culprit.coverage : applicable[applicable.length - 1].coverage,
      reason: culprit ? culprit.reason : '全程存活',
      resurfaced,
      // v0.2.0：责任点上的可恢复性状态
      recoveryState: culprit ? culprit.recoveryState : 'not-applicable',
      recoveryMode: applicable[0].recoveryMode,
      chain,
    });
  }

  out.sort((a, b) => {
    const s = (VERDICT_SEVERITY[b.verdict] ?? 0) - (VERDICT_SEVERITY[a.verdict] ?? 0);
    if (s !== 0) return s;
    return String(a.factId).localeCompare(String(b.factId));
  });
  return out;
}
