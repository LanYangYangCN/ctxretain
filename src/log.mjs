/**
 * log.mjs —— 会话日志（JSONL）解析与事件归一（纯叶子模块，不 import 任何内部模块）
 *
 * 支持两类来源：
 *   1) Claude Code / 通用 agent CLI 的 JSONL 转录
 *      {"type":"assistant","message":{"content":[{"type":"tool_use",...}]}, "usage":{...}}
 *   2) 通用 OpenAI 风格
 *      {"role":"assistant","content":"...","tool_calls":[...]}
 *
 * 统一成一条事件流，压缩（compaction）作为一等事件被显式标出来。
 *
 * 为什么必须显式标出压缩：整个项目都在回答「压缩丢了什么」，
 * 如果压缩在日志里长得跟普通消息一样，就永远定位不到是哪一步丢的。
 */

import { extractUsage } from './tokens.mjs';

export const EVENT_KINDS = Object.freeze([
  'user',
  'assistant',
  'tool_use',
  'tool_result',
  'compaction',
  'other',
]);

function asText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return '';
}

function extractToolUses(message) {
  const out = [];
  if (!message || typeof message !== 'object') return out;
  const content = message.content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part && part.type === 'tool_use') {
        out.push({
          id: part.id || part.tool_use_id || null,
          name: String(part.name || 'unknown'),
          input: part.input ?? part.arguments ?? {},
        });
      }
    }
  }
  return out;
}

function extractToolResults(message) {
  const out = [];
  if (!message || typeof message !== 'object') return out;
  const content = message.content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part && part.type === 'tool_result') {
        out.push({
          id: part.tool_use_id || part.id || null,
          content:
            typeof part.content === 'string'
              ? part.content
              : Array.isArray(part.content)
                ? part.content
                    .map((p) => (typeof p === 'string' ? p : p?.text || ''))
                    .join('\n')
                : part.content === undefined
                  ? ''
                  : JSON.stringify(part.content),
          isError: part.is_error === true || part.isError === true,
        });
      }
    }
  }
  return out;
}

function extractToolCallsOpenAI(message) {
  const out = [];
  if (!message || typeof message !== 'object') return out;
  if (!Array.isArray(message.tool_calls)) return out;
  for (const call of message.tool_calls) {
    if (!call || typeof call !== 'object') continue;
    let args = call.function?.arguments ?? {};
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        args = { __raw: args };
      }
    }
    out.push({
      id: call.id || null,
      name: String(call.function?.name || call.name || 'unknown'),
      input: args,
    });
  }
  return out;
}

function readNumber(...values) {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  }
  return null;
}

/**
 * 判断一条原始记录是不是压缩事件。
 * @returns {null|{trigger:string, preTokens:number|null, kind:string, replacesFrom:number|null, replacesTo:number|null, summary:string|null}}
 */
export function detectCompaction(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const type = String(raw.type ?? '');
  const subtype = String(raw.subtype ?? '');

  if (type === 'compaction' || raw.event === 'compaction' || raw.is_compaction === true) {
    const meta = raw.compactMetadata || raw.compact_metadata || raw.metadata || {};
    return {
      trigger: String(raw.trigger || meta.trigger || 'unknown'),
      preTokens: readNumber(raw.preTokens, raw.pre_tokens, meta.preTokens, meta.pre_tokens),
      kind: String(raw.kind || 'compaction'),
      replacesFrom: readNumber(raw.replacesFrom, raw.replaces_from),
      replacesTo: readNumber(raw.replacesTo, raw.replaces_to),
      summary: typeof raw.summary === 'string' ? raw.summary : null,
    };
  }

  if (type === 'system' && (subtype === 'compact_boundary' || subtype === 'context_compaction')) {
    const meta = raw.compactMetadata || raw.compact_metadata || raw.metadata || {};
    return {
      trigger: String(raw.trigger || meta.trigger || 'auto'),
      preTokens: readNumber(raw.preTokens, raw.pre_tokens, meta.preTokens, meta.pre_tokens),
      kind: String(raw.kind || 'compaction'),
      replacesFrom: readNumber(raw.replacesFrom, raw.replaces_from),
      replacesTo: readNumber(raw.replacesTo, raw.replaces_to),
      summary: typeof raw.summary === 'string' ? raw.summary : null,
    };
  }

  return null;
}

/**
 * 把一条原始 JSONL 记录归一成事件。
 * @param {object} raw
 * @param {number} index 在日志中的序号
 * @returns {object} 事件
 */
export function normalizeEvent(raw, index) {
  const compaction = detectCompaction(raw);
  const message = raw.message && typeof raw.message === 'object' ? raw.message : raw;
  const role = String(message.role || raw.role || (raw.type === 'user' ? 'user' : raw.type === 'assistant' ? 'assistant' : '') || 'other');
  const text = asText(message.content ?? raw.content ?? raw.text);
  const usage = extractUsage(raw.usage || message.usage || {});
  const toolUses = [...extractToolUses(message), ...extractToolCallsOpenAI(message)];
  const toolResults = extractToolResults(message);
  const isCompactSummary = raw.isCompactSummary === true || raw.is_compact_summary === true;

  const base = {
    i: index,
    role,
    kind: 'other',
    text,
    ts: raw.timestamp || raw.ts || null,
    usage,
    tool: null,
    toolResult: null,
    compaction: null,
    isCompactSummary,
    turn: 0,
  };

  if (compaction) {
    return { ...base, kind: 'compaction', compaction };
  }
  if (toolUses.length > 0) {
    return { ...base, kind: 'tool_use', tool: toolUses[0], toolUses };
  }
  if (toolResults.length > 0) {
    return {
      ...base,
      kind: 'tool_result',
      // 工具结果正文也是上下文的一部分，必须进 text，
      // 否则「压缩前存在不存在」会判断错 —— 标识符常常只出现在工具返回里。
      text: toolResults.map((r) => r.content || '').join('\n'),
      toolResult: toolResults[0],
      toolResults,
    };
  }
  if (isCompactSummary) {
    return { ...base, kind: 'other', role: 'user' };
  }
  if (role === 'user') return { ...base, kind: 'user' };
  if (role === 'assistant') return { ...base, kind: 'assistant' };
  return base;
}

/**
 * 解析 JSONL 日志文本。
 * @param {string} text
 * @returns {{events:Array, malformed:Array<{line:number, reason:string}>}}
 */
export function parseLogText(text) {
  const events = [];
  const malformed = [];
  const lines = String(text).split(/\r?\n/);
  let index = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let raw;
    try {
      raw = JSON.parse(line);
    } catch (err) {
      malformed.push({ line: i + 1, reason: err.message });
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      malformed.push({ line: i + 1, reason: '不是 JSON 对象' });
      continue;
    }
    events.push(normalizeEvent(raw, index));
    index += 1;
  }
  return { events, malformed };
}

/**
 * 归一后的完整会话视图。
 *
 *  - compaction 事件带上 summary（Claude Code 把 summary 放在紧随其后的
 *    isCompactSummary 消息里，这里做一次回填）
 *  - tool_use 与 tool_result 按 id 配对
 *  - turn 计数：每个「非工具结果、非压缩摘要」的用户消息算新的一轮
 */
export function buildSession(events) {
  const list = Array.isArray(events) ? events.map((e) => ({ ...e })) : [];

  // 1) 回填压缩摘要
  for (let i = 0; i < list.length; i += 1) {
    if (list[i].kind !== 'compaction') continue;
    if (list[i].compaction.summary) continue;
    for (let j = i + 1; j < Math.min(i + 4, list.length); j += 1) {
      const cand = list[j];
      if (cand.isCompactSummary && cand.text) {
        list[i].compaction.summary = cand.text;
        list[i].compaction.summaryEventIndex = cand.i;
        break;
      }
      if (cand.kind === 'compaction') break;
    }
  }

  // 2) 工具调用与结果配对
  const resultsById = new Map();
  for (const e of list) {
    if (e.kind === 'tool_result' && e.toolResult?.id) {
      resultsById.set(e.toolResult.id, e);
    }
  }

  // 3) turn 计数
  let turn = 0;
  for (const e of list) {
    if (e.kind === 'user' && !e.isCompactSummary) turn += 1;
    e.turn = turn;
  }

  const toolCalls = list
    .filter((e) => e.kind === 'tool_use')
    .map((e) => {
      const resultEvent = e.tool?.id ? resultsById.get(e.tool.id) : null;
      return {
        eventIndex: e.i,
        turn: e.turn,
        id: e.tool?.id ?? null,
        name: e.tool?.name ?? 'unknown',
        input: e.tool?.input ?? {},
        resultContent: resultEvent?.toolResult?.content ?? null,
        resultEventIndex: resultEvent?.i ?? null,
        resultIsError: resultEvent?.toolResult?.isError ?? false,
        hasResult: Boolean(resultEvent),
      };
    });

  const compactions = list
    .filter((e) => e.kind === 'compaction')
    .map((e, idx) => ({
      index: idx,
      eventIndex: e.i,
      turn: e.turn,
      trigger: e.compaction?.trigger ?? 'unknown',
      kind: e.compaction?.kind ?? 'compaction',
      preTokens: e.compaction?.preTokens ?? null,
      summary: e.compaction?.summary ?? null,
      summaryEventIndex: e.compaction?.summaryEventIndex ?? null,
      replacesFrom: e.compaction?.replacesFrom ?? null,
      replacesTo: e.compaction?.replacesTo ?? null,
    }));

  return {
    events: list,
    toolCalls,
    compactions,
    malformed: [],
    turns: turn,
  };
}

/**
 * 一次性解析 + 归一。
 */
export function parseSessionLog(text) {
  const { events, malformed } = parseLogText(text);
  const session = buildSession(events);
  session.malformed = malformed;
  return session;
}
