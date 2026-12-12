/**
 * integrity.mjs —— 日志完整性检查（纯叶子模块，不 import 任何内部模块）
 *
 * 为什么需要这一层（Day 4 教训）：
 * 把「证据不可信」和「行为真变了」混进一个红/绿，开发者会去修一个根本不存在的问题。
 *
 * 典型场景：日志被截断 → 后面的工具调用没有结果 → 你以为「压缩丢了工具结果」，
 * 其实是**日志本身不完整**。这两个结论必须分开报。
 */

/** 完整性规则表。code 前缀 CT（Context Trace）。 */
export const INTEGRITY_RULES = Object.freeze({
  CT001: {
    code: 'CT001',
    severity: 'error',
    title: '工具调用没有配对结果',
    detail: '出现 tool_use 但找不到 tool_result —— 日志很可能被截断，后续所有结论都不可信',
  },
  CT002: {
    code: 'CT002',
    severity: 'warn',
    title: '工具结果没有配对的调用',
    detail: '出现 tool_result 但找不到对应 tool_use —— 日志可能不完整或被拼接',
  },
  CT003: {
    code: 'CT003',
    severity: 'error',
    title: '压缩事件缺少摘要',
    detail: '找不到摘要正文，无法判断压缩丢了什么 —— 这次压缩无法审计',
  },
  CT004: {
    code: 'CT004',
    severity: 'warn',
    title: '压缩事件缺少压缩前 token 数',
    detail: '没有 preTokens，净收益无法核算，只能给出定性判断',
  },
  CT005: {
    code: 'CT005',
    severity: 'warn',
    title: '工具调用 id 重复',
    detail: '同一个 id 出现两次，配对关系不可信',
  },
  CT006: {
    code: 'CT006',
    severity: 'error',
    title: '日志行解析失败',
    detail: '有行不是合法 JSON，日志可能被写坏',
  },
  CT007: {
    code: 'CT007',
    severity: 'warn',
    title: '压缩事件没有工具调用发生在摘要之后',
    detail: '压缩后没有任何工具调用，无法核算重取惩罚（可能是会话已被终止）',
  },
});

/**
 * @typedef {object} IntegrityIssue
 * @property {string} code
 * @property {string} severity
 * @property {string} title
 * @property {string} detail
 * @property {number} [eventIndex]
 * @property {number} [compactionIndex]
 */

/**
 * 检查会话日志完整性。
 * @param {object} session buildSession 的结果
 * @returns {{issues:IntegrityIssue[], trustworthy:boolean, errorCount:number, warnCount:number, affectedCompactions:number[]}}
 */
export function checkIntegrity(session) {
  const issues = [];
  const calls = session?.toolCalls ?? [];
  const compactions = session?.compactions ?? [];
  const malformed = session?.malformed ?? [];

  // CT006 —— 解析失败的行
  for (const m of malformed) {
    issues.push({
      ...INTEGRITY_RULES.CT006,
      detail: `${INTEGRITY_RULES.CT006.detail}（第 ${m.line} 行：${m.reason}）`,
      line: m.line,
    });
  }

  // CT001 —— tool_use 没有结果
  const unmatchedCalls = [];
  for (const call of calls) {
    if (!call.hasResult) {
      unmatchedCalls.push(call);
      issues.push({
        ...INTEGRITY_RULES.CT001,
        eventIndex: call.eventIndex,
        detail: `${INTEGRITY_RULES.CT001.detail}（工具 ${call.name}，事件 #${call.eventIndex}）`,
      });
    }
  }

  // CT002 —— tool_result 没有调用
  const callIds = new Set(calls.map((c) => c.id).filter(Boolean));
  for (const e of session?.events ?? []) {
    if (e.kind !== 'tool_result') continue;
    const id = e.toolResult?.id;
    if (id && !callIds.has(id)) {
      issues.push({
        ...INTEGRITY_RULES.CT002,
        eventIndex: e.i,
        detail: `${INTEGRITY_RULES.CT002.detail}（结果 id ${id}）`,
      });
    }
  }

  // CT005 —— id 重复
  const idCounts = new Map();
  for (const call of calls) {
    if (!call.id) continue;
    idCounts.set(call.id, (idCounts.get(call.id) ?? 0) + 1);
  }
  for (const [id, n] of idCounts) {
    if (n > 1) {
      issues.push({
        ...INTEGRITY_RULES.CT005,
        detail: `${INTEGRITY_RULES.CT005.detail}（id ${id} 出现 ${n} 次）`,
      });
    }
  }

  // CT003 / CT004 —— 压缩事件自身
  for (const c of compactions) {
    if (!c.summary) {
      issues.push({
        ...INTEGRITY_RULES.CT003,
        compactionIndex: c.index,
        eventIndex: c.eventIndex,
        detail: `${INTEGRITY_RULES.CT003.detail}（第 ${c.index + 1} 次压缩，事件 #${c.eventIndex}）`,
      });
    }
    if (c.preTokens === null || c.preTokens === undefined) {
      issues.push({
        ...INTEGRITY_RULES.CT004,
        compactionIndex: c.index,
        eventIndex: c.eventIndex,
        detail: `${INTEGRITY_RULES.CT004.detail}（第 ${c.index + 1} 次压缩）`,
      });
    }
  }

  // CT007 —— 压缩之后没有任何工具调用
  for (const c of compactions) {
    const after = calls.filter((call) => call.eventIndex > c.eventIndex);
    if (after.length === 0) {
      issues.push({
        ...INTEGRITY_RULES.CT007,
        compactionIndex: c.index,
        eventIndex: c.eventIndex,
        detail: `${INTEGRITY_RULES.CT007.detail}（第 ${c.index + 1} 次压缩）`,
      });
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warnCount = issues.filter((i) => i.severity === 'warn').length;
  const affectedCompactions = [
    ...new Set(
      issues
        .map((i) => i.compactionIndex)
        .filter((v) => v !== undefined && v !== null),
    ),
  ].sort((a, b) => a - b);

  return {
    issues,
    trustworthy: errorCount === 0,
    errorCount,
    warnCount,
    affectedCompactions,
    unmatchedCallCount: unmatchedCalls.length,
  };
}
