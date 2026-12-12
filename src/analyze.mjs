/**
 * analyze.mjs —— 会话级分析总入口（核心模块）
 *
 * 两层结论，证据层优先（Day 4 的教训，不能重复犯）：
 *
 *   证据层：这份日志本身可不可信？
 *     · 工具调用没配对结果 / 日志被截断 → 后面所有行为结论都是低置信
 *     · 压缩没有摘要 → 这次压缩无法审计
 *
 *   行为层：受控事实活下来了吗？这次压缩划算吗？
 *
 * 把两层混成一个红/绿，开发者会去修一个根本不存在的问题：
 * 日志不完整导致的"看起来丢了"，去改摘要 prompt 是改不好的。
 */

import { extractCandidates, normalizeFact } from './facts.mjs';
import { checkIntegrity, INTEGRITY_RULES } from './integrity.mjs';
import {
  attributeBlame,
  evaluateSurvival,
  preContextText,
  VERDICTS,
  VERDICT_SEVERITY,
} from './survival.mjs';
import { aggregateAccounting, computeAccounting } from './accounting.mjs';
import {
  classifyRecovery,
  findRecoveryEvidence,
  summarizeRecovery,
  RECOVERY_MODES,
  RECOVERY_STATE,
} from './recover.mjs';

/** 行为层规则表。前缀 CR（Context Retention）。 */
export const RULES = Object.freeze({
  CR001: {
    code: 'CR001',
    severity: 'error',
    title: '受控约束方向反转',
    detail: '原文是禁止/不要，摘要里变成了允许/可以 —— 比丢失更危险，agent 会直接闯祸',
  },
  CR002: {
    code: 'CR002',
    severity: 'error',
    title: '受控事实丢失',
    detail: '受控事实的关键成分在压缩后没了',
  },
  CR003: {
    code: 'CR003',
    severity: 'warn',
    title: '受控事实被削弱',
    detail: '事实主体还在，但关键限定被削掉 —— 按论文口径算 lost，人看是降级',
  },
  CR004: {
    code: 'CR004',
    severity: 'warn',
    title: '压缩净亏',
    detail: '省下的 token 被压缩后的重复获取赔回去并倒贴',
  },
  CR005: {
    code: 'CR005',
    severity: 'warn',
    title: '压缩后陈旧重取',
    detail: '压缩打断了工具调用序列，agent 又把同样一份内容拉了一遍',
  },
  CR010: {
    code: 'CR010',
    severity: 'info',
    title: '受控事实全程存活',
    detail: '这条事实穿过了全部压缩，没有被削弱也没有被丢失',
  },
  CR020: {
    code: 'CR020',
    severity: 'warn',
    title: '受控事实丢失但已重新获取',
    detail:
      '契约声明 mustRecover，压缩后确实又取回了一次 —— 真实代价是 token 与时间，不是正确性问题',
  },
  CR021: {
    code: 'CR021',
    severity: 'error',
    title: '受控事实不可恢复地丢失',
    detail:
      '契约允许重新获取，但压缩后没有找到任何恢复证据 —— 仍然按不可恢复记（宁可漏报恢复，不误报恢复）',
  },
});

/**
 * 把声明级事实解析成「这条事实的具体文本」。
 * 契约里写的是"规则"（正则/关键词），这里要落成"原文里的哪一段"。
 */
export function resolveFactValue(fact, sessionText) {
  // spec 解析出来的字段名是 `match`，归一化后的事实字段名是 `matcher`。
  // 两者都要认 —— 只认一个的话，这条事实的 value 会解析成空字符串，
  // 覆盖率分母为 0 → coverage = 1 → 判定成"完整存活"，问题被静默吞掉。
  const m = fact.matcher || fact.match || null;
  if (!m) {
    return { value: fact.value, resolved: Boolean(fact.value), detail: '启发式候选，直接取值' };
  }
  if (m.kind === 'literal') {
    return {
      value: m.literal,
      resolved: sessionText.includes(m.literal),
      detail: sessionText.includes(m.literal) ? 'literal 在会话中出现' : 'literal 在会话中未出现',
    };
  }
  if (m.kind === 'regex') {
    let re;
    try {
      re = new RegExp(m.regex, m.flags);
    } catch (err) {
      return { value: m.literal || '', resolved: false, detail: `regex 非法：${err.message}` };
    }
    const hit = re.exec(sessionText);
    if (hit) {
      return {
        value: hit[0],
        resolved: true,
        detail: `regex 命中「${hit[0].slice(0, 80)}」`,
      };
    }
    return { value: m.literal || '', resolved: false, detail: 'regex 在会话中未命中' };
  }
  if (m.kind === 'keywords') {
    const lines = sessionText.split(/\r?\n/);
    let best = null;
    let bestHits = -1;
    for (const line of lines) {
      const hits = m.keywords.filter((k) => line.includes(k)).length;
      if (hits > bestHits) {
        bestHits = hits;
        best = line;
      }
    }
    if (best !== null && bestHits > 0) {
      return {
        value: best.trim().slice(0, 400),
        resolved: true,
        detail: `keywords 命中行（${bestHits}/${m.keywords.length}）`,
      };
    }
    return { value: m.keywords.join(' '), resolved: false, detail: 'keywords 未命中任何行' };
  }
  return { value: fact.value || '', resolved: Boolean(fact.value), detail: 'any 匹配，取显式 value' };
}

/**
 * 组装本次分析要用的全部事实。
 *
 * @param {object|null} spec 保留契约（可为 null）
 * @param {object} session
 * @param {object} [opts] { discover:boolean, discoverKinds:string[], maxCandidates:number }
 */
export function collectFacts(spec, session, opts = {}) {
  const sessionText = session.events
    .filter((e) => e.kind !== 'compaction')
    .map((e) => e.text || '')
    .join('\n');

  const facts = [];

  if (spec) {
    for (const f of spec.facts) {
      const resolved = resolveFactValue(f, sessionText);
      facts.push(
        normalizeFact({
          id: f.id,
          kind: f.kind,
          value: resolved.value,
          severity: f.severity,
          source: 'declared',
          confidence: 'declared',
          description: f.description,
          matcher: f.match,
          scope: f.scope || null,
          // v0.2.0：把契约声明的恢复模式带进事实，判定时才拿得到
          recovery: f.recovery || RECOVERY_MODES.MUST_CARRY,
          resolved: resolved.resolved,
          resolveDetail: resolved.detail,
        }),
      );
    }
  }

  if (opts.discover) {
    const kinds = opts.discoverKinds || ['constraint', 'identifier', 'artifact', 'decision'];
    const max = opts.maxCandidates ?? 40;
    const seen = new Set(facts.map((f) => `${f.kind}::${f.value}`));
    let count = 0;
    for (const ev of session.events) {
      if (ev.kind === 'compaction') continue;
      if (!ev.text) continue;
      for (const c of extractCandidates(ev.text)) {
        if (!kinds.includes(c.kind)) continue;
        const key = `${c.kind}::${c.value}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (count >= max) break;
        facts.push(
          normalizeFact({
            id: `auto:${c.kind}:${count + 1}`,
            kind: c.kind,
            value: c.value,
            severity: 'info',
            source: 'heuristic',
            confidence: 'medium',
            description: `启发式发现（触发词：${c.trigger}）`,
            // 启发式事实一律 mustCarry：它们是猜出来的，
            // 没有依据断言"这条可以重新取回" —— 猜测已经够不可靠了，
            // 再叠一层乐观假设会直接制造假绿。
            recovery: RECOVERY_MODES.MUST_CARRY,
          }),
        );
        count += 1;
      }
      if (count >= max) break;
    }
  }

  return facts;
}

/**
 * 事实是否适用于某次压缩（scope 过滤）。
 */
function inScope(fact, compaction) {
  const scope = fact.scope;
  if (!scope) return true;
  if (scope.turns !== null && scope.turns !== undefined) {
    return compaction.turn <= scope.turns;
  }
  if (scope.from !== null && scope.from !== undefined) {
    if (compaction.index < scope.from) return false;
  }
  if (scope.to !== null && scope.to !== undefined) {
    if (compaction.index > scope.to) return false;
  }
  return true;
}

/**
 * 主分析。
 *
 * @param {object} session buildSession / parseSessionLog 的结果
 * @param {object|null} spec 保留契约
 * @param {object} [opts]
 * @returns {object} 分析结果
 */
export function analyzeSession(session, spec, opts = {}) {
  const integrity = checkIntegrity(session);
  const facts = collectFacts(spec, session, opts);

  // scope 过滤：把不在范围内的事实从本次评估里摘掉
  const scoped = facts.map((f) => ({ ...f }));
  const scopedFacts = scoped.filter((f) => {
    if (!f.scope) return true;
    return (session.compactions || []).some((c) => inScope(f, c));
  });

  const survival = evaluateSurvival(scopedFacts, session, opts);
  const accounting = computeAccounting(session, opts);

  // ── v0.2.0：可恢复性分层 ──
  //
  // 这一步把「四态判定」升级成「四态 + 可恢复性」两层结论。
  //
  // 关键点：**恢复证据必须在行为层算完之后再回填**，不能提前。
  // 因为「这条事实丢了」这个前提，本身来自 judgeSurvival 的判定结果。
  // 先判存活、再找证据，顺序反了会出现"没丢却去找恢复证据"的荒谬逻辑。
  const factById = new Map(scopedFacts.map((f) => [f.id, f]));
  const findings = survival.findings.map((f) => {
    const fact = factById.get(f.factId);
    const recoveryMode = fact?.recovery || RECOVERY_MODES.MUST_CARRY;

    // 只有丢失类判定才需要找恢复证据。
    // 存活/削弱/不适用 → 不适用；反转 → 不可恢复（classifyRecovery 内部处理）。
    let recovered = false;
    let recoveryDetail = '';
    if (f.verdict === VERDICTS.LOST) {
      const compaction = (session.compactions || [])[f.compactionIndex];
      if (!compaction) {
        recoveryDetail = '找不到对应的压缩事件';
      } else {
        const evidence = findRecoveryEvidence(fact, session, compaction);
        recovered = evidence.recovered;
        recoveryDetail = evidence.detail;
      }
    } else if (f.verdict === VERDICTS.INVERTED) {
      recoveryDetail = '方向反转不适用重新获取';
    } else {
      recoveryDetail = '该判定不涉及丢失';
    }

    const classified = classifyRecovery({
      verdict: f.verdict,
      recoveryMode,
      recovered,
      recoveryDetail,
      reason: f.reason,
    });

    return {
      ...f,
      recoveryMode,
      recoveryState: classified.recoveryState,
      effectiveSeverity: classified.effectiveSeverity,
      recoveryDetail,
      // 导出用例时需要：压缩前的上下文 + 当前实际摘要
      preContext:
        f.verdict === VERDICTS.NOT_APPLICABLE
          ? ''
          : preContextText(session, (session.compactions || [])[f.compactionIndex] || { eventIndex: 0, replacesFrom: null }),
      actualSummary:
        (session.compactions || [])[f.compactionIndex]?.summary ?? '',
    };
  });

  const byFactRecovery = new Map();
  for (const f of findings) {
    if (!byFactRecovery.has(f.factId)) byFactRecovery.set(f.factId, []);
    byFactRecovery.get(f.factId).push(f);
  }

  // 归因必须用**带可恢复性信息**的 findings —— 否则 blame 里只有四态，
  // 后面判断"这次丢失是不是已恢复"就没有依据。
  const blame = attributeBlame(findings, session);

  // 行为层问题
  const issues = [];
  for (const b of blame) {
    if (b.verdict === VERDICTS.INVERTED) {
      issues.push({ ...RULES.CR001, factId: b.factId, compactionIndex: b.compactionIndex, detail: b.reason });
    } else if (b.verdict === VERDICTS.LOST) {
      // v0.2.0：丢失要不要算 error，取决于可恢复性。
      const related = byFactRecovery.get(b.factId) || [];
      const lostOnes = related.filter((x) => x.verdict === VERDICTS.LOST);
      const anyRecovered = lostOnes.some((x) => x.recoveryState === RECOVERY_STATE.RECOVERED);
      const anyUnrecoverable = lostOnes.some((x) => x.recoveryState === RECOVERY_STATE.UNRECOVERABLE);
      if (anyRecovered && !anyUnrecoverable) {
        // 全部丢失都已被重新获取恢复 → 降级为 warn
        const rec = lostOnes.find((x) => x.recoveryState === RECOVERY_STATE.RECOVERED);
        issues.push({
          ...RULES.CR020,
          factId: b.factId,
          compactionIndex: b.compactionIndex,
          detail: rec ? rec.reason : b.reason,
        });
      } else {
        issues.push({
          ...RULES.CR002,
          factId: b.factId,
          compactionIndex: b.compactionIndex,
          detail: b.reason,
          recoveryState: anyRecovered ? RECOVERY_STATE.UNRECOVERABLE : RECOVERY_STATE.UNRECOVERABLE,
          mixed: anyRecovered,
        });
        if (anyRecovered && anyUnrecoverable) {
          // 混合同一条事实在多次压缩上的可恢复性 → 单独说明
          issues.push({
            ...RULES.CR021,
            factId: b.factId,
            compactionIndex: b.compactionIndex,
            detail: `这条事实在不同压缩上的可恢复性不一致（有的取回了，有的没有）—— 仍按不可恢复记`,
          });
        }
      }
    } else if (b.verdict === VERDICTS.WEAKENED) {
      issues.push({ ...RULES.CR003, factId: b.factId, compactionIndex: b.compactionIndex, detail: b.reason });
    } else {
      issues.push({ ...RULES.CR010, factId: b.factId, compactionIndex: null, detail: b.reason });
    }
  }
  for (const c of accounting.perCompaction) {
    if (c.verdict === 'negative') {
      issues.push({
        ...RULES.CR004,
        compactionIndex: c.compactionIndex,
        detail: c.reason,
      });
    }
    if (c.staleRefetchCount > 0) {
      issues.push({
        ...RULES.CR005,
        compactionIndex: c.compactionIndex,
        detail: `第 ${c.compactionIndex + 1} 次压缩后有 ${c.staleRefetchCount} 次陈旧重取，罚 ${c.penaltyStale} token`,
      });
    }
  }

  // 两层结论
  const errorIssues = issues.filter((i) => i.severity === 'error');
  const warnIssues = issues.filter((i) => i.severity === 'warn');

  let status;
  if (!integrity.trustworthy) {
    status = 'untrusted';
  } else if (errorIssues.length > 0) {
    status = 'fail';
  } else if (warnIssues.length > 0) {
    status = 'degraded';
  } else {
    status = 'pass';
  }

  return {
    status,
    trustworthy: integrity.trustworthy,
    integrity,
    facts: scopedFacts,
    factCount: scopedFacts.length,
    declaredFactCount: scopedFacts.filter((f) => f.source === 'declared').length,
    heuristicFactCount: scopedFacts.filter((f) => f.source === 'heuristic').length,
    survival: {
      summary: survival.summary,
      findings,
      byCompaction: survival.byCompaction,
    },
    blame,
    accounting,
    issues,
    // v0.2.0：可恢复性汇总
    recovery: {
      summary: summarizeRecovery(
        findings.map((f) => ({
          recoveryState: f.recoveryState,
          effectiveSeverity: f.effectiveSeverity,
        })),
      ),
      byFact: Object.fromEntries(
        [...byFactRecovery.entries()].map(([k, v]) => [
          k,
          v.map((x) => ({
            compactionIndex: x.compactionIndex,
            verdict: x.verdict,
            recoveryState: x.recoveryState,
            recoveryMode: x.recoveryMode,
            recoveryDetail: x.recoveryDetail,
          })),
        ]),
      ),
    },
    stats: {
      compactionCount: (session.compactions || []).length,
      toolCallCount: (session.toolCalls || []).length,
      turnCount: session.turns ?? 0,
      errorIssues: errorIssues.length,
      warnIssues: warnIssues.length,
      recoveredCount: findings.filter((f) => f.recoveryState === RECOVERY_STATE.RECOVERED).length,
      unrecoverableCount: findings.filter((f) => f.recoveryState === RECOVERY_STATE.UNRECOVERABLE).length,
    },
  };
}

/**
 * 跨多次会话汇总（用于 CI 门禁与阈值建议）。
 */
export function aggregateSessions(results) {
  const list = results || [];
  const accounting = aggregateAccounting(list.map((r) => r.accounting));
  const observations = [];
  for (const r of list) {
    for (const b of r.blame || []) {
      if (b.verdict === VERDICTS.NOT_APPLICABLE) continue;
      observations.push({
        successes: b.verdict === VERDICTS.SURVIVED ? 1 : 0,
        total: 1,
      });
    }
  }
  const successes = observations.reduce((a, o) => a + o.successes, 0);
  const total = observations.reduce((a, o) => a + o.total, 0);
  return {
    sessions: list.length,
    survival: { successes, total },
    accounting,
    statusCounts: list.reduce((acc, r) => {
      acc[r.status] = (acc[r.status] ?? 0) + 1;
      return acc;
    }, {}),
  };
}

export { INTEGRITY_RULES, VERDICTS, VERDICT_SEVERITY };
