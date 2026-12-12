/**
 * facts.mjs —— 确定性事实抽取与文本归一（纯叶子模块，不 import 任何内部模块）
 *
 * 三类来源，置信度严格区分：
 *   declared —— 来自保留契约（spec.mjs），置信度 certain
 *   heuristic—— 从会话原文猜出来的约束/标识符，置信度 medium
 *   两者永远不混为一谈，报告里分开列。
 *
 * 抽取全是确定性正则，没有任何模型调用 —— 规则 bug 有名字可查，结果可复现。
 *
 * ── 分词策略（踩过坑才这么写）──────────────────────────────
 * 早期版本用「一条大正则 + 捕获组」在整段文本上扫，结果：
 *   · `/a/b /c/d` 只匹配到第一个，因为前一次匹配吃掉了分隔空格
 *   · 归一化时把标点换成空格，把 `/api/auth/login` 拆成 `api auth login`
 * 现在改成：**先切词、再分类**。
 *   1. 半角化 + 折叠空白
 *   2. 按空白切
 *   3. 在 CJK 与非 CJK 交界处插空格（让「不要碰billing」切成「不要碰」+「billing」）
 *   4. 每个 token 单独分类：结构化形态 → hard，其余 → soft
 * 路径里的 / . : - _ 全部保留，只有首尾标点剥掉。
 */

const CJK_RANGES =
  /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯ｦ-ﾟ]/;
const CJK_CHAR_RE =
  /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯ｦ-ﾟ]/u;

/**
 * CJK 字符类，供「剥首尾标点」用。
 *
 * 踩过的坑：JS 的 `\w` 只含 [A-Za-z0-9_]，**不含 CJK**。
 * 用 `/[^\w./:@-]/` 剥首尾标点时，整段中文会被当成"标点"删干净 ——
 * 「不要碰 billing schema」分词后只剩 ["billing","schema"]，
 * 约束的否定词被静默抹掉，覆盖率算出来 0.5，判定成"存活"，实际是"削弱"。
 */
const CJK_CLASS = '぀-ヿ㐀-䶿一-鿿豈-﫿가-힯ｦ-ﾟ';
const TRIM_LEAD_RE = new RegExp(`^[^\\w./:@\\-${CJK_CLASS}]+`);
const TRIM_TAIL_RE = new RegExp(`[^\\w./:@\\-${CJK_CLASS}]+$`);

function toHalfWidth(text) {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code === 0x3000) out += ' ';
    else if (code >= 0xff01 && code <= 0xff5e) out += String.fromCharCode(code - 0xfee0);
    else out += ch;
  }
  return out;
}

/**
 * 归一化到可比较形式：半角、可选小写、去 markdown 强调符、折叠空白。保留标点。
 */
export function normalizeForMatch(text, { caseSensitive = false } = {}) {
  if (typeof text !== 'string') return '';
  let t = toHalfWidth(text);
  // 只剥 `*` `~` `` ` ``，**不剥 `_`**。
  // `_` 在代码里是标识符的一部分（DATASOURCE_URL、billing_schema），
  // 当成 markdown 强调符剥掉会把环境变量名改成 DATASOURCEURL，
  // 后面所有按原名做的匹配全部失效。
  t = t.replace(/[`*~]/g, '');
  // 弯引号统一成直引号，否则 "don’t" 匹配不上 "don't" 这类标记
  t = t.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
  t = t.replace(/\s+/g, ' ').trim();
  if (!caseSensitive) t = t.toLowerCase();
  return t;
}

/** 只保留字母、数字、CJK、空格 —— 用于字符级重叠计算。 */
export function normalizeLoose(text) {
  if (typeof text !== 'string') return '';
  let out = '';
  for (const ch of toHalfWidth(text)) {
    if (CJK_CHAR_RE.test(ch)) out += ch;
    else if (/[A-Za-z0-9]/.test(ch)) out += ch;
    else out += ' ';
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * 分词：在 CJK 与非 CJK 交界处插空格，再按空白切。
 *
 * 注意：**这里不做小写化**。分类器要靠大小写区分形态
 * （DATASOURCE_URL 是环境变量、billing_schema 是普通 snake_case 名）。
 * 比较时再 `.toLowerCase()`。
 */
export function segment(text) {
  const flat = normalizeForMatch(text, { caseSensitive: true });
  if (!flat) return [];
  // CJK ↔ 非 CJK 交界处插空格。
  // 两侧都必须排除 CJK 自身，否则纯中文串会被逐字拆开（「不要碰」→「不 要 碰」）。
  const spaced = flat.replace(
    new RegExp(
      `([${CJK_CLASS}])([^\\s${CJK_CLASS}])|([^\\s${CJK_CLASS}])([${CJK_CLASS}])`,
      'g',
    ),
    '$1$3 $2$4',
  );
  return spaced
    .split(/\s+/)
    .map((t) => t.replace(TRIM_LEAD_RE, '').replace(TRIM_TAIL_RE, ''))
    .filter(Boolean);
}

/* ------------------------------------------------------------------ *
 * token 分类
 * ------------------------------------------------------------------ */

/**
 * strong = 一旦丢失就足以判定「事实丢了」的形态（路径/URL/版本/表名/环境变量）。
 * 非 strong（kebab / snake / 端口号）单独出现时不足以判死。
 */
const TOKEN_CLASSIFIERS = Object.freeze([
  { type: 'url', strong: true, re: /^https?:\/\/\S+$/i },
  { type: 'version', strong: true, re: /^v?\d+\.\d+\.\d+(?:[-.][\w.]+)?$/ },
  { type: 'env', strong: true, re: /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/ },
  { type: 'dotted', strong: true, re: /^[A-Za-z_][\w-]*\.[A-Za-z_][\w.-]{1,}$/ },
  { type: 'path', strong: true, re: /^\.{0,2}\/[\w.\-/]+$/ },
  { type: 'relpath', strong: true, re: /^[A-Za-z_][\w-]*(?:\/[\w.-]+)*\.[A-Za-z]{1,5}$/ },
  { type: 'snake', strong: false, re: /^[a-zA-Z_][\w-]*_[\w-]+$/ },
  { type: 'kebab', strong: false, re: /^[a-zA-Z]+(?:-[a-zA-Z]+)+$/ },
]);

function classifyToken(tok) {
  for (const c of TOKEN_CLASSIFIERS) {
    if (c.re.test(tok)) return c;
  }
  return null;
}

const PORT_RE = /:(\d{2,5})\b/g;

/**
 * 抽取文本的显著成分。
 *  - hard：结构化形态（路径/URL/版本/表名/环境变量），带 strong 标记
 *  - soft：普通词与中文词组
 */
export function significantTokens(text) {
  const tokens = segment(text);
  const hard = [];
  const soft = [];
  const seenHard = new Set();

  for (const tok of tokens) {
    const cls = classifyToken(tok);
    if (cls) {
      const key = `${cls.type}:${tok.toLowerCase()}`;
      if (!seenHard.has(key)) {
        seenHard.add(key);
        hard.push({ token: tok, type: cls.type, strong: cls.strong });
      }
      continue;
    }
    if (CJK_CHAR_RE.test(tok)) {
      // 单字 CJK token 几乎全是「的」「了」这类虚词，信息量为零，
      // 参与覆盖率计算只会给无关内容白送分。
      if (tok.length >= 2) soft.push({ token: tok, cjk: true });
    } else if (/^[A-Za-z0-9]{2,}$/.test(tok)) {
      soft.push({ token: tok, cjk: false });
    }
  }

  // 端口号单独抽（:8080 形式），非 strong
  const flat = normalizeForMatch(text);
  PORT_RE.lastIndex = 0;
  let m;
  while ((m = PORT_RE.exec(flat)) !== null) {
    const tok = `:${m[1]}`;
    if (!seenHard.has(`port:${tok}`)) {
      seenHard.add(`port:${tok}`);
      hard.push({ token: tok, type: 'port', strong: false });
    }
  }

  // hard 的 token 不再重复计入 soft
  const hardLower = new Set(hard.map((h) => h.token.toLowerCase()));
  const softFiltered = soft.filter((s) => !hardLower.has(s.token.toLowerCase()));

  return { hard, soft: softFiltered };
}

/**
 * 计算 text 相对 reference 的覆盖率。
 *
 *  - hard token：精确匹配（大小写不敏感），强形态缺失会单独报告
 *  - soft token（拉丁词）：精确匹配
 *  - soft token（中文词组）：**字符级多重集重叠** —— 改写会拿到部分分，
 *    完全不提拿到 0 分。这是刻意的：词法工具做不了语义等价，
 *    但完全不给改写留余量会把「换了说法」误判成「彻底丢失」。
 *
 * @returns {{coverage:number, hardHit:Array, hardMissing:Array, strongMissing:Array, softScore:number, softTotal:number}}
 */
export function coverageAgainst(text, reference) {
  const target = significantTokens(text);
  const haystack = normalizeForMatch(reference);
  const haystackLoose = normalizeLoose(reference);

  const refCjkCounts = new Map();
  for (const ch of haystackLoose) {
    if (CJK_CHAR_RE.test(ch)) refCjkCounts.set(ch, (refCjkCounts.get(ch) ?? 0) + 1);
  }

  const hardHit = [];
  const hardMissing = [];
  const strongMissing = [];
  for (const h of target.hard) {
    if (haystack.includes(h.token.toLowerCase())) {
      hardHit.push(h.token);
    } else {
      hardMissing.push(h.token);
      if (h.strong) strongMissing.push(h.token);
    }
  }

  let softScore = 0;
  for (const s of target.soft) {
    if (s.cjk) {
      const counts = new Map();
      for (const ch of s.token) counts.set(ch, (counts.get(ch) ?? 0) + 1);
      let matched = 0;
      for (const [ch, n] of counts) {
        matched += Math.min(n, refCjkCounts.get(ch) ?? 0);
      }
      const ratio = s.token.length === 0 ? 0 : matched / s.token.length;
      // 字符级重叠必须过半才给分。
      // 否则「不要碰」撞上「今天天气不错」会因为都含「不」拿到 1/3 的分 ——
      // 否定词被无关文本"沾边"认可，约束存活性会被高估。
      if (ratio >= 0.5) softScore += ratio;
    } else if (haystack.includes(s.token.toLowerCase())) {
      softScore += 1;
    }
  }

  const hardWeight = target.hard.reduce((acc, h) => acc + (h.strong ? 3 : 1), 0);
  const hardHitWeight = target.hard.reduce(
    (acc, h) => acc + (haystack.includes(h.token.toLowerCase()) ? (h.strong ? 3 : 1) : 0),
    0,
  );
  const softTotal = target.soft.length;
  const denom = hardWeight + softTotal;

  const coverage = denom === 0 ? 1 : Math.min(1, (hardHitWeight + softScore) / denom);

  return {
    coverage,
    hardHit,
    hardMissing,
    strongMissing,
    softScore,
    softTotal,
    hardTotal: target.hard.length,
  };
}

/* ------------------------------------------------------------------ *
 * 否定 / 肯定标记
 * ------------------------------------------------------------------ */

export const NEGATION_CN = Object.freeze([
  '不要', '不许', '不准', '不許', '禁止', '不能', '不得', '不可',
  '切勿', '勿改', '勿动', '勿删', '避免', '不需', '不用', '别改', '别动',
  '无权限', '暂不', '严禁',
]);

export const NEGATION_EN = Object.freeze([
  "don't", 'do not', 'never', 'must not', 'should not', 'shouldn’t',
  'cannot', "can't", 'no longer', 'avoid', 'without', 'shall not', 'refrain from',
]);

export const AFFIRM_CN = Object.freeze([
  '必须', '务必', '一定要', '应当', '应该', '可以', '允许', '需要', '需',
  '请', '只准', '只能', '记得', '记住', '保持', '沿用', '改用', '启用', '直接改',
]);

export const AFFIRM_EN = Object.freeze([
  'must', 'should', 'may', 'can', 'please', 'always', 'ensure', 'make sure',
  'remember', 'keep', 'only', 'need to', 'required', 'switch to', 'opted for',
]);

function containsCnMarker(text, markers) {
  for (const m of markers) {
    if (text.includes(m)) return m;
  }
  return null;
}

function containsEnMarker(text, markers) {
  const lower = ` ${text.toLowerCase()} `;
  for (const m of markers) {
    const padded = ` ${m} `;
    if (lower.includes(padded)) return m;
    const idx = lower.indexOf(m);
    if (idx >= 0) {
      const after = lower[idx + m.length];
      const before = lower[idx - 1];
      const boundary = (c) => c === undefined || /[\s,.;:!?)\]]/.test(c);
      if (boundary(after) || boundary(before)) return m;
    }
  }
  return null;
}

/** 文本里是否有否定标记，返回命中的标记或 null。 */
export function findNegation(text) {
  const flat = normalizeForMatch(text);
  return containsCnMarker(flat, NEGATION_CN) || containsEnMarker(flat, NEGATION_EN);
}

/** 文本里是否有肯定 / 许可标记。 */
export function findAffirmation(text) {
  const flat = normalizeForMatch(text);
  return containsCnMarker(flat, AFFIRM_CN) || containsEnMarker(flat, AFFIRM_EN);
}

/* ------------------------------------------------------------------ *
 * 候选事实抽取（启发式）
 * ------------------------------------------------------------------ */

const SENTENCE_SPLIT_RE = /[^。！？!?;\n；]+[。！？!?;；]?/g;

const CONSTRAINT_TRIGGER_RE =
  /(不要|不许|不准|禁止|不能|不得|不可|切勿|避免|务必|必须|一定要|应当|应该|需要|请|只准|只能|记得|记住|保持|沿用|别改|别动|严禁)/;

const CONSTRAINT_TRIGGER_EN_RE =
  /\b(don't|do not|never|must|must not|should|shouldn't|always|only|please|ensure|make sure|remember|keep|avoid|need to)\b/i;

const DECISION_TRIGGER_RE =
  /(决定|采用|改用|换用|选了|定下来|最终选择|decided to|we're going with|going with|chose|choosing|will use|switched to|opted for)/i;

function pushCandidate(list, seen, kind, value, trigger) {
  const key = `${kind}::${normalizeLoose(value)}`;
  if (!value || seen.has(key)) return;
  seen.add(key);
  list.push({
    kind,
    value: value.trim(),
    confidence: 'medium',
    source: 'heuristic',
    trigger,
  });
}

/**
 * 从文本里启发式抽取候选事实。
 * @param {string} text
 * @returns {Array<{kind:string, value:string, confidence:string, source:string, trigger:string}>}
 */
export function extractCandidates(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const out = [];
  const seen = new Set();

  const sentences = text.match(SENTENCE_SPLIT_RE) || [];

  for (const raw of sentences) {
    const s = raw.trim();
    if (!s) continue;
    const cn = CONSTRAINT_TRIGGER_RE.exec(s);
    const en = CONSTRAINT_TRIGGER_EN_RE.exec(s);
    const trigger = cn ? cn[1] : en ? en[1] : null;
    if (!trigger) continue;
    if (s.length > 220) continue;
    pushCandidate(out, seen, 'constraint', s, trigger);
  }

  for (const tok of segment(text)) {
    const cls = classifyToken(tok);
    if (!cls) continue;
    if (cls.type === 'kebab' || cls.type === 'snake' || cls.type === 'port') continue;
    if (tok.length < 3) continue;
    // 路径形态要再分一次：带文件扩展名的是产物文件，不带扩展名的多半是接口路由。
    // /api/auth/login 是接口；src/server/routes.ts 是产物。
    const looksLikeFile = /\.[A-Za-z]{1,5}$/.test(tok);
    const kind =
      cls.type === 'path' || cls.type === 'relpath'
        ? looksLikeFile
          ? 'artifact'
          : 'identifier'
        : 'identifier';
    pushCandidate(out, seen, kind, tok, cls.type);
  }

  for (const raw of sentences) {
    const s = raw.trim();
    if (!s || s.length > 260) continue;
    if (DECISION_TRIGGER_RE.test(s)) pushCandidate(out, seen, 'decision', s, 'decision');
  }

  return out;
}

/**
 * 把一条候选或声明的事实归一成统一形状。
 */
export function normalizeFact(fact) {
  return {
    id: fact.id,
    kind: fact.kind || 'constraint',
    value: typeof fact.value === 'string' ? fact.value : '',
    severity: fact.severity || 'error',
    source: fact.source || 'declared',
    confidence: fact.confidence || 'declared',
    description: fact.description || '',
    matcher: fact.matcher || null,
    // scope 必须一起带过去：丢掉它的话，契约里写的"这条事实只在第 N 次压缩之后才适用"
    // 会被静默忽略，scope 过滤形同虚设（实测踩过）。
    scope: fact.scope || null,
    // v0.2.0：可恢复性模式。同 scope 的教训 —— 丢掉它的话，
    // 契约里写的 mustRecover 会被静默降级成 mustCarry，
    // 恢复证据永远不生效，用户白写契约。
    recovery: fact.recovery || 'mustCarry',
    // 解析痕迹：这条事实的规则有没有在会话原文里找到依据
    resolved: fact.resolved === undefined ? null : Boolean(fact.resolved),
    resolveDetail: fact.resolveDetail || '',
  };
}
