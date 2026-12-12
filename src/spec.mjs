/**
 * spec.mjs —— 保留契约（Retention Contract）解析与校验（纯叶子模块）
 *
 * 竞品的做法是「从会话里猜约束」（句式启发式：不要X / 必须Y / 只准Z）。
 * 猜有两条不可回避的问题：
 *   ① 猜错的约束会误报，开发者去修一个不存在的约束；
 *   ② 猜漏的约束会漏报，而且**永远不知道自己漏了**。
 *
 * 本项目的主张：**「什么必须活着」应该是显式声明的契约文件**，
 * 可以进版本控制、可以评审、可以进 CI、可以精确对账。
 * 猜出来的只作为「候选」，置信度单独标注，不能与声明级混为一谈。
 */

export const SPEC_VERSION = '1.0';

export const FACT_KINDS = Object.freeze({
  constraint: '约束/指令',
  identifier: '标识符（路径/URL/版本/变量名）',
  artifact: '产物（文件路径）',
  decision: '决策',
});

export const SEVERITIES = Object.freeze(['error', 'warn', 'info']);

export const MATCH_KINDS = Object.freeze(['literal', 'regex', 'keywords', 'any']);

/**
 * 可恢复性模式的**可选取值列表**（v0.2.0 新增）。
 *
 *   mustCarry  —— 事实必须待在上下文里才能起作用。丢了就是丢了。
 *   mustRecover —— 事实必须活下来，但允许通过重新获取来恢复。
 *
 * 注意与 `src/recover.mjs` 导出的 `RECOVERY_MODES` **刻意不同名**：
 *   这里是 `RECOVERY_MODE_VALUES`（字符串数组，给校验和报错信息用），
 *   那里是 `RECOVERY_MODES`（键值对象，给代码里查默认值用）。
 *
 * 同名导出两个语义不同的东西是**定时炸弹**：
 * 早晚有人 `import { RECOVERY_MODES } from './spec.mjs'` 然后
 * `Object.values(RECOVERY_MODES)` 拿到 `['mustCarry','mustRecover']`（碰巧对），
 * 或者 `RECOVERY_MODES.MUST_CARRY` 拿到 undefined（错）。
 * 改名让这个错误在 import 时就暴露，而不是在运行时静默。
 *
 * spec.mjs 是纯叶子模块，**不 import** recover.mjs，避免循环依赖。
 * 两边的取值必须保持一致，由 test/spec.test.mjs 的对账用例钉死 ——
 * 宁可字面量重复，也不要循环依赖。
 */
export const RECOVERY_MODE_VALUES = Object.freeze(['mustCarry', 'mustRecover']);

export class SpecError extends Error {
  constructor(message, path) {
    super(path ? `${path}: ${message}` : message);
    this.name = 'SpecError';
    this.path = path;
  }
}

/**
 * 校验并规范化一份保留契约。
 * @param {unknown} raw 解析后的 JSON
 * @returns {{version:string, facts:Array, meta:object}}
 * @throws {SpecError}
 */
export function parseSpec(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SpecError('保留契约必须是一个 JSON 对象');
  }
  const version = raw.version === undefined ? SPEC_VERSION : String(raw.version);
  if (version !== SPEC_VERSION) {
    throw new SpecError(`不支持的契约版本 ${version}（本工具只支持 ${SPEC_VERSION}）`);
  }
  if (!Array.isArray(raw.facts)) {
    throw new SpecError('缺少 facts 数组');
  }

  const seenIds = new Set();
  const facts = raw.facts.map((item, i) => parseFact(item, i, seenIds));

  return {
    version,
    facts,
    meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : {},
  };
}

function parseFact(item, index, seenIds) {
  const at = `facts[${index}]`;
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new SpecError('必须是对象', at);
  }
  const id = item.id === undefined ? `fact-${index}` : String(item.id);
  if (!/^[A-Za-z0-9._:-]+$/.test(id)) {
    throw new SpecError(`id 只能包含字母数字和 . _ : -，实际是 "${id}"`, at);
  }
  if (seenIds.has(id)) {
    throw new SpecError(`id 重复："${id}"`, at);
  }
  seenIds.add(id);

  const kind = item.kind === undefined ? 'constraint' : String(item.kind);
  if (!Object.prototype.hasOwnProperty.call(FACT_KINDS, kind)) {
    throw new SpecError(
      `未知 kind "${kind}"，可选：${Object.keys(FACT_KINDS).join(' / ')}`,
      at,
    );
  }

  const severity = item.severity === undefined ? 'error' : String(item.severity);
  if (!SEVERITIES.includes(severity)) {
    throw new SpecError(
      `未知 severity "${severity}"，可选：${SEVERITIES.join(' / ')}`,
      at,
    );
  }

  const match = item.match;
  if (!match || typeof match !== 'object' || Array.isArray(match)) {
    throw new SpecError('缺少 match 对象', at);
  }
  const matchKind = match.kind === undefined ? guessMatchKind(match) : String(match.kind);
  if (!MATCH_KINDS.includes(matchKind)) {
    throw new SpecError(
      `未知 match.kind "${matchKind}"，可选：${MATCH_KINDS.join(' / ')}`,
      at,
    );
  }

  const parsed = {
    id,
    kind,
    severity,
    match: { kind: matchKind },
    description: typeof item.description === 'string' ? item.description : '',
    source: 'declared',
    confidence: 'declared',
    // v0.2.0：可恢复性模式，默认 mustCarry（丢了就是丢了）
    recovery: 'mustCarry',
  };

  if (item.recovery !== undefined) {
    const raw = String(item.recovery).trim();
    const canonical = raw.replace(/[-_]/g, '').toLowerCase();
    if (canonical === 'mustcarry') parsed.recovery = 'mustCarry';
    else if (canonical === 'mustrecover') parsed.recovery = 'mustRecover';
    else {
      throw new SpecError(
        `未知的 recovery "${item.recovery}"，可选：mustCarry / mustRecover`,
        at,
      );
    }
  }

  if (matchKind === 'literal') {
    if (typeof match.literal !== 'string' || match.literal.length === 0) {
      throw new SpecError('literal 必须是非空字符串', at);
    }
    parsed.match.literal = match.literal;
    parsed.match.caseSensitive = match.caseSensitive !== false;
  } else if (matchKind === 'regex') {
    if (typeof match.regex !== 'string' || match.regex.length === 0) {
      throw new SpecError('regex 必须是非空字符串', at);
    }
    try {
      // eslint-disable-next-line no-new
      new RegExp(match.regex, match.flags || 'i');
    } catch (err) {
      throw new SpecError(`regex 非法：${err.message}`, at);
    }
    parsed.match.regex = match.regex;
    parsed.match.flags = match.flags || 'i';
  } else if (matchKind === 'keywords') {
    if (!Array.isArray(match.keywords) || match.keywords.length === 0) {
      throw new SpecError('keywords 必须是非空数组', at);
    }
    parsed.match.keywords = match.keywords.map((k) => String(k));
    parsed.match.minHits = Number.isFinite(match.minHits)
      ? match.minHits
      : Math.max(1, Math.ceil(match.keywords.length / 2));
  } else {
    parsed.match.any = true;
    if (typeof item.value !== 'string' || item.value.length === 0) {
      throw new SpecError(
        'match.kind = "any" 时必须额外给出 value —— 契约要指明「保护的是哪段文本」',
        at,
      );
    }
    parsed.value = item.value;
  }

  if (item.scope !== undefined) {
    const scope = item.scope;
    if (typeof scope === 'string') {
      parsed.scope = { from: null, to: null, turns: null };
    } else if (scope && typeof scope === 'object') {
      parsed.scope = {
        from: scope.from === undefined ? null : Number(scope.from),
        to: scope.to === undefined ? null : Number(scope.to),
        turns: scope.turns === undefined ? null : Number(scope.turns),
      };
      for (const [k, v] of Object.entries(parsed.scope)) {
        if (v !== null && !Number.isFinite(v)) {
          throw new SpecError(`scope.${k} 必须是数字`, at);
        }
      }
    } else {
      throw new SpecError('scope 必须是对象或字符串', at);
    }
  }

  return parsed;
}

function guessMatchKind(match) {
  if (typeof match.literal === 'string') return 'literal';
  if (typeof match.regex === 'string') return 'regex';
  if (Array.isArray(match.keywords)) return 'keywords';
  return 'any';
}

/**
 * 校验一份契约里事实与来源文本是否真的对得上（避免契约本身写错却查不出来）。
 * @param {object} spec
 * @param {string[]} corpusTexts 用来回查的原始文本片段
 * @returns {Array<{id:string, code:string, message:string, severity:string}>}
 */
export function validateSpecAgainstCorpus(spec, corpusTexts) {
  const issues = [];
  const corpus = (corpusTexts || []).join('\n');
  for (const fact of spec.facts) {
    if (fact.match.kind === 'literal') {
      if (!corpus.includes(fact.match.literal)) {
        issues.push({
          id: fact.id,
          code: 'SP001',
          severity: 'warn',
          message: `literal "${fact.match.literal}" 在会话原文里没有出现过 —— 契约可能写错了`,
        });
      }
    } else if (fact.match.kind === 'keywords') {
      const hits = fact.match.keywords.filter((k) => corpus.includes(k)).length;
      if (hits === 0) {
        issues.push({
          id: fact.id,
          code: 'SP002',
          severity: 'warn',
          message: 'keywords 一个都没在会话原文里命中 —— 契约可能写错了',
        });
      } else if (hits < fact.match.minHits) {
        issues.push({
          id: fact.id,
          code: 'SP003',
          severity: 'info',
          message: `keywords 命中 ${hits}/${fact.match.keywords.length}，低于 minHits=${fact.match.minHits}`,
        });
      }
    } else if (fact.match.kind === 'regex') {
      let re;
      try {
        re = new RegExp(fact.match.regex, fact.match.flags);
      } catch {
        continue;
      }
      if (!re.test(corpus)) {
        issues.push({
          id: fact.id,
          code: 'SP004',
          severity: 'warn',
          message: `regex /${fact.match.regex}/ 在会话原文里没有命中 —— 契约可能写错了`,
        });
      }
    }
  }
  return issues;
}

/**
 * 把一份原始 JSON 串转成契约，附带更友好的错误信息。
 */
export function parseSpecText(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new SpecError(`JSON 解析失败：${err.message}`);
  }
  return parseSpec(raw);
}
