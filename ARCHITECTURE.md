# ARCHITECTURE — ctxretain

> 设计决策、依赖图、以及**为什么不做的事**。
> 读代码之前先读这篇，能省掉一半的"为什么要这样"。

---

## 一、分层

```
                        ┌──────────────────────────────────────┐
   外部世界              │             cli.mjs                  │  唯一接触文件系统的层
   ─────────────        │  audit / sweep / spec-check          │  （读 JSONL、写报告）
                        │  init-spec / rules                   │
                        │  baseline / gate / export-cases      │
                        └──────────────────┬───────────────────┘
                                           │
                        ┌──────────────────▼───────────────────┐
                        │           analyze.mjs                 │  编排层：把结论分成两层
                        │  collectFacts → 两层结论               │  不含判定逻辑
                        │  → 可恢复性分层（v0.2.0）              │
                        └──┬─────────────┬──────────────┬──────┘
                           │             │              │
        ┌──────────────────▼──┐  ┌───────▼─────────┐  ┌─▼──────────────────┐
        │    survival.mjs    │  │  accounting.mjs  │  │    recover.mjs     │
        │  四态判定 + 归因     │  │ 直接节省 − 重取惩罚 │  │ 可恢复性分层        │
        └─────────┬──────────┘  └───────┬─────────┘  └─────┬─────────────┘
                  │                     │                   │
   叶子模块（不 import 任何内部模块）   │                   │
   ┌───────────────────┬────────────────┬──────┴───────┬───┴──────────────┐
   │ facts.mjs         │ log.mjs        │ fingerprint  │  tokens.mjs      │
   │ 切词/分类/覆盖率    │ JSONL 解析      │ .mjs 指纹    │  token 估算      │
   ├───────────────────┼────────────────┼──────────────┼──────────────────┤
   │ spec.mjs          │ integrity.mjs  │  stats.mjs   │  gate.mjs        │
   │ 契约解析/校验      │ 证据层 CT00x   │  Wilson 区间 │  基线指纹/回归判定 │
   │ + recovery 字段   │                │              │  export.mjs       │
   │                   │                │              │  promptregress 导出│
   └───────────────────┴────────────────┴──────────────┴──────────────────┘
```

**v0.2.0 的依赖纪律**：

- `recover.mjs` / `gate.mjs` / `export.mjs` 三个新模块**都是纯叶子**（零内部 import），
  与 v0.1.0 的叶子规则一致。`gate.mjs` 需要 `VERDICTS`（判定枚举），
  `export.mjs` 需要 `significantTokens`（切词）—— 这两个 import **指向叶子模块**，
  不构成环。
- `spec.mjs` 里 `RECOVERY_MODE_VALUES`（字符串数组）与 `recover.mjs` 里
  `RECOVERY_MODES`（键值对象）**刻意不同名**。同名导出两个语义不同的东西是定时炸弹：
  早晚有人 `RECOVERY_MODES.MUST_CARRY` 拿到 undefined。改名让错误在 import 时就暴露。
- 两边的取值必须保持一致，由 `test/spec.test.mjs` 的对账用例钉死 ——
  **宁可字面量重复，也不要循环依赖**。

**叶子模块规则**：底层模块**不 import 任何内部模块**。

这不是洁癖，是有具体收益的：

- 杜绝循环依赖，不需要工具链帮忙解决 import 顺序；
- 每个叶子模块可以单独测，不需要 mock 上层；
- 想换掉某个叶子（比如把词法覆盖率换成向量检索），只需要改一个文件 + 一个接口。

代价是**字面量重复**。比如"中文算 2 个显示宽度"这条规则，
在 `report.mjs`（表格对齐）和 `facts.mjs`（token 估算）里各写了一遍。

> Day 5 的决策：宁可字面量重复，也不要循环依赖。

---

## 二、核心数据流

```
契约 JSON ──parseSpec──► spec.facts ─┐
                                      ├──collectFacts──► facts[]
会话 JSONL ─parseSessionLog─► session ├─
                                      │
                                      ├─checkIntegrity──► 证据层 issues
                                      │
                                      ├─evaluateSurvival──► findings[]（四态判定）
                                      │        │
                                      │        └─attributeBlame──► blame[]（归因）
                                      │
                                      └─computeAccounting──► perCompaction[]（净收益）
                                                                       │
                                                          analyzeSession ─┴─► 两层结论
                                                                       │
                                                                       ▼
                                                            renderText / renderMarkdown / renderJson
                                                                       │
                                                                       ▼
                                                                  退出码 0/1/2/3
```

---

## 三、关键设计决策

### 决策 1：证据层优先，行为层让位

**问题**：日志被截断（工具调用没有配对结果），会让"压缩前的事实"看起来"不存在"，
于是报一堆"事实丢失"。开发者一看就去改摘要 prompt —— 改不好，因为根本不是摘要的问题。

**做法**：`checkIntegrity` 先跑。不可信就直接把状态置为 `untrusted`，
行为层的结论仍然算、仍然输出，但明确标注「低置信，不能据此下判断」。

**代价**：多一层概念。回报是——不会把人引向错误的修复方向。

> Day 4 replayguard 的教训直接搬过来的。

### 决策 2：四态而不是二态

**问题**：论文里的口径通常是"压缩后事实还在吗"，二值。
但"不要碰 billing schema"被摘要写成"billing 表不要动它的结构"，
二值口径会判"还在"（有 `billing`、有"不要动"），人看是"降级"，机器看是"通过"。

**做法**：

| 判定 | 覆盖率 | 语义 |
|---|---|---|
| `survived` | ≥ 0.85 | 完整保留 |
| `weakened` | [0.40, 0.85) | 还在，但限定被削 |
| `lost` | < 0.40 | 关键成分没了 |
| `inverted` | ≥ 0.60 且否定→肯定 | **方向反了** |

**额外一层**：强形态（路径 / URL / 版本 / 表名）缺失**优先于**覆盖率直接判死。
`/api/auth/login` 被换成 `/api/auth/lo`，周边文字覆盖率再高也是丢了。

### 决策 3：`inverted` 独立成态

**问题**：反转是丢失的特例吗？不是。**丢失会让 agent 停下来问，反转会让 agent 直接闯祸。**
把它们混在 `lost` 里，报告上就看不出"这次压缩比丢个变量名严重得多"。

**做法**：`inverted` 单独一态 + 单独一条规则 `CR001`（error 级，高于 `CR002`）。

判定条件是三个都要满足，缺一不可（避免误报）：

1. 原文含否定标记（`不要` / `不许` / `禁止` / `never` / `don't` / …）；
2. 摘要**不含**否定标记，且含许可标记（`可以` / `允许` / `必须` / `may` / `must` / …）；
3. 覆盖率 ≥ 0.60（摘要确实在讲同一件事，不是换了话题）。

### 决策 4：`not-applicable` 独立成态

**问题**：某条事实如果在这次压缩**之前根本不存在**，那这次压缩不可能弄丢它。
不区分这一档，"压缩前没说过的东西"全被算成丢失，误报率直接爆炸。

**做法**：判定前先算"压缩前覆盖率"，低于 `presentAt`（0.85）判 `not-applicable`，
不参与存活率分母、不产生 issue。

**副作用**：报告里会出现 `· 不适用` 行。这是**有意为之**——
让人看见"这两条事实这次压缩管不着"，而不是以为工具漏检了。

### 决策 5：净收益可以为负

**问题**：所有竞品都在算"压缩省了多少 token"。但省下的 token 如果被
"agent 又把同样的东西拉了一遍"赔回去，压缩就是**净亏**。
业界共识是 tokens-per-task 而不是 tokens-per-request，但**没有任何现成工具算这个数**。

**做法**：

```
净收益 = 直接节省 − 重取惩罚
```

**重取怎么判定才不冤枉人**？用**中断检测**：

> 同一个工具调用指纹的出现序列里，如果某两次**相邻**出现之间正好夹着一次压缩，
> 那么这个重复就是被压缩打断的。

- 相邻性用**该指纹自己的序列**判定（`iFirst === iLast + 1`），
  不用全局事件序列 —— 否则别的工具的调用会干扰判断。
- 指纹在压缩前后连续出现、没被打断 → agent 自己的周期性行为，不算压缩的锅。
- 一旦被打断，该指纹在压缩之后的**全部**出现都算重复获取。
- 同一次调用只归给**最早**打断它的那次压缩（`claimed` 集合），不重复计罚。

**权重**：结果实质一致（相似度 ≥ 0.999）算陈旧重取，权重 1.0；
结果变了算刷新重取，权重 0.5（可能是合理刷新，不该重罚）。

### 决策 6：token 估算必须标注来源

**问题**：绝对 token 数需要真 tokenizer（tiktoken 之类），那就有依赖、有版本漂移。
但"压缩前 vs 压缩后"的**差值**不需要。

**做法**：默认用启发式估算器（CJK 1 字 1 token，ASCII 4 字符 1 token），
两侧用**同一个**估算器求差。报告里 `tokenSource: "estimated"` 明示。
provider 上报了 `preTokens` 就带上，作为交叉校验。

**代价**：绝对值不可信。**收益**：零依赖、确定性、可复现。

### 决策 7：规则码是公开契约，且自动对账

`CR001`–`CR010` / `CT001`–`CT007` 是用户会写进 CI 断言、会贴进 issue 的东西。
文档和代码一旦漂移，契约就失效了。

**做法**：`scripts/check-rules-sync.mjs` 解析 README 的规则表，
跟代码里的 `RULES` / `INTEGRITY_RULES` 逐条比对（码 / 级别 / 标题），
并作为 `test/docs.test.mjs` 的一部分在 CI 里跑。改代码忘了改文档 → 测试直接失败。

### 决策 8：先切词、再分类

**问题**：最初用"一条大正则 + 捕获组"扫全文找事实，两个坑：
`/a/b /c/d` 只匹配第一个；归一化时把标点换成空格会把 `/api/auth/login` 拆散。

**做法**：改成两步——先 `segment()` 切成词，再逐词分类（路径 / URL / 版本 / 环境变量 / 表名…）。
分类器带 `strong` 标记，强形态参与"缺失即判死"的逻辑。

### 决策 9：CJK 字符重叠必须 ≥ 0.5 才给分

**问题**：`coverageAgainst('不要碰 billing schema', '今天天气不错')` 曾经算出 0.111——
因为"不错"里有个"不"，一个字的偶然重合就白送分。

**做法**：CJK token 用**字符多重集重叠率**，重叠率 < 0.5 直接判 0 分；
单个字的 CJK token 整体丢弃。

**副作用**：单字中文约束（如"别改"）无法用覆盖率判定 —— 所以契约支持 `keywords` 模式，
把规则写准比让工具猜更靠谱。

### 决策 10：`process.exitCode` 而不是 `process.exit()`

`process.exit()` 会立刻终止进程，stdout 可能还没 flush 就被砍掉。
管道场景（`ctxretain audit ... | tee log.txt`）下会丢输出。

**做法**：所有子命令 `return` 退出码，由最外层统一赋给 `process.exitCode`。

### 决策 11（v0.2.0）：可恢复性是**正交**的一层，不并进四态

v0.1.0 的四态（survived / weakened / lost / inverted）回答的是
「**内容还在不在**」。v0.2.0 的可恢复性回答的是「**内容不在了之后还能不能救回来**」。

两个问题正交，所以**不能并进四态** —— 硬并进去会出现"survivedButRecoverable"
这种没法解释的组合。做法是加一个**独立字段** `recoveryState`：

| 四态 | 可恢复性 | 含义 |
|---|---|---|
| survived / weakened | not-applicable | 内容还在，不用谈恢复 |
| lost | unrecoverable | 丢了且没救回来 → error |
| lost | recovered | 丢了但救回来了 → warn（CR020） |
| inverted | unrecoverable | **反转永远不可恢复** |

**为什么反转不可恢复**：反转的危害不在"信息有没有"，而在"agent 已经按错的理解行动了"。
把它降级成 recovered 会让最危险的一类问题被当成"已解决"放过。

**为什么契约声明只是许可不是证据**：`recovery: "mustRecover"` 是声明型证据，
它只说"可以"，不说"取过了"。真正的恢复证据必须是行为型证据 ——
压缩后上下文里确实又出现了这条事实。**声明 ≠ 证据**这条纪律从 v0.1.0 的
语义层一直延续到这里。

**为什么找不到证据按不可恢复记**：误报恢复（把没恢复的说成恢复了）会直接洗白一个
真实存在的正确性问题。漏报恢复只是让一条已恢复的事实继续显示为 error ——
代价是报告里多一行噪音。**宁可漏报，不误报**。

### 决策 12（v0.2.0）：恢复判定的口径必须比生存判定宽松

生存判定问「摘要有没有**完整**保留这条事实」→ 覆盖率阈值 0.85。
恢复判定问「上下文里**有没有**这条事实的痕迹」→ 出现过就算。

用同一个阈值去判两者会两头出错：
- 用覆盖率阈值判恢复 → 漏掉"只恢复了一半"的情况；
- 用"出现过"判生存 → 把"只出现了一半"当成完整保留。

两个问题不能共用一个阈值。实现上 `factRecoveredIn` 的 keywords 分支
**命中 1 个即算出现**（不要求达到 `minHits`），但**至少要命中 1 个** ——
0 个命中说明这条信息根本没出现过。

### 决策 13（v0.2.0）：基线必须与契约指纹 + 阈值指纹绑定

契约一改，基线就作废。理由：

- 新契约里多出来的事实在旧基线里**根本不存在** —— 不是"新丢失的"，
  而是"本来就不在比较范围内"。当成退化是**伪回归**。
- 旧契约里有、新契约里没有的事实，消失也**不代表"修好了"**。

阈值同理：`survived-at` 从 0.85 调到 0.70 会让一批事实从 weakened 变成 survived。
那是**判定口径变了**，不是**行为变好了**。

不匹配时报 `STALE` 并**放弃比较**（不产出任何退化清单），
退出码 3 —— 因为「比较的前提不成立」不是「代码有问题」，
混成 1 会让人去修一个根本没坏的地方。

### 决策 14（v0.2.0）：对比取**最差判定**，不取"任一次变差"

一条事实在 3 次压缩里依次 `survived → weakened → survived`，它整体是"存活"的。

- 用"任一次变差就算退化" → 抖动被全报成退化，门禁很快被关掉；
- 用"最后一次" → 中间那次丢了又救回来的情况会漏判。

取**最差判定**（与 v0.1.0 的 `attributeBlame` 归因口径一致），
既不放过真实退化，也不被抖动干扰。

### 决策 15（v0.2.0）：导出的断言用 `type` 字段，不是 `kind`

promptregress 的断言 schema 是 `{ "type": "contains", "value": "..." }`。
写成 `kind` 的话导出的用例**看着完全正常**，喂给 promptregress 时全部变成
"未知断言类型" —— 闭环就成了假的。

这个 bug 是真跑出来的：`test/export.test.mjs` 里那条"断言类型都在 promptregress
的合法集合里"的用例，第一版用 `kind` 写断言字段，测试直接失败。
**闭环必须用对方的真 schema 验证，不能靠"看着对"。**

### 决策 16（v0.2.0）：导出的用例必须带 `mockOutputs`，默认离线可跑

闭环的价值前提是"能在没有 API key 的机器上验证"。mock provider 用
`mockOutputs` 里的当前实际摘要回放 → 离线跑**必然重现"丢失"这个失败**。

于是"这条约束现在会丢"在 promptregress 里表现为一条**失败的用例**；
改完提示词重跑通过了 → 修好了。整条闭环零成本、零网络。

---

---

## 四、为什么不做的事

明确列出来，避免以后有人（包括我自己）觉得"这功能怎么没有"。

| 没做 | 原因 |
|---|---|
| **内置向量检索 / 语义相似度** | 要么引入依赖（模型下载、维度管理、索引），要么引入不确定性（浮点相似度跨版本不可复现）。**语义判定交给契约作者**：用 `regex` / `keywords` 把规则写准，比让工具猜靠谱。 |
| **自动改摘要 prompt** | 本工具是审计器不是压缩器。自动改 prompt 会把"我该改什么"的责任从人身上拿走，而压缩策略的取舍高度依赖业务。 |
| **接 provider 真实 tokenizer** | 会带来依赖与版本漂移。差值分析不需要绝对精度。provider 上报的 `preTokens` 已经作为交叉校验输出了。 |
| **实时监控 / Web UI** | 本地 CLI + CI 门禁覆盖了 90% 的需求，上 UI 会把"零依赖单文件"这个优势全丢掉，还多一套服务要维护。 |
| **跨会话的 LLM 仲裁** | 多模型仲裁能提高判定准确率，但把"确定性、零成本、可复现"三个属性全牺牲掉了。判定不确定的工具没法做 CI 门禁。 |
| **把 `weakened` 归入 `lost`** | 论文口径是二值的，但二值会让人去修"没坏"的东西。四态是对论文口径的**有意的偏离**，README 里写明了。 |
| **自动生成契约** | 可以用启发式从历史会话里抽候选（`--discover` 就是），但**自动生成的契约直接当门禁太危险** —— 抽错一条就制造误报。所以启发式结果的 `confidence` 标 `medium`，与 `declared` 严格区分。 |
| **自动修摘要 prompt**（v0.2.0） | `export-cases` 只说"应该保住什么"，不生成"怎么摘要"。自动改 prompt 会把取舍责任从人身上拿走，而压缩策略的取舍高度依赖业务。**验证 ≠ 生成**。 |
| **验证 `mustRecover` 是否属实**（v0.2.0） | 契约说"这条可以重新取回"是你的声明。工具能验证的是"压缩后上下文里有没有又出现它"，**不能验证"它到底取不取得到"** —— 那需要跑真实 agent。工具只做日志层面的判定，不越界。 |
| **给恢复证据做语义判定**（v0.2.0） | 恢复判定刻意用**词法**口径（出现过即可），刻意不用语义相似度。语义判定会引入不确定性，让"已恢复"变成一个模糊结论 —— 而门禁需要确定的红绿。 |
| **基线跨契约复用**（v0.2.0） | 契约一改基线就作废（决策 13）。这让"改契约"和"改策略"必须分两次提交 —— 略麻烦，但换来的是**永不产生伪回归**。 |

---

## 五、模块职责速查

| 文件 | 职责 | 叶子模块 |
|---|---|---|
| `tokens.mjs` | token 估算、provider usage 提取、稳定序列化 | ✅ |
| `facts.mjs` | 切词、分类、覆盖率、否定/肯定检测、候选抽取 | ✅ |
| `spec.mjs` | 契约解析与校验、SP001–SP004 回查规则 | ✅ |
| `log.mjs` | JSONL 解析、事件归一、压缩检测 | ✅ |
| `integrity.mjs` | 证据层检查 CT001–CT007 | ✅ |
| `fingerprint.mjs` | 工具调用指纹、易变内容剥离、结果相似度 | ✅ |
| `stats.mjs` | Wilson 得分区间、比例聚合 | ✅ |
| `recover.mjs` | **（v0.2.0）**可恢复性分层、恢复证据查找 | ✅ |
| `gate.mjs` | **（v0.2.0）**基线指纹、回归判定、退出码分级 | ❌ 依赖 survival |
| `export.mjs` | **（v0.2.0）**promptregress 用例导出、断言派生 | ❌ 依赖 facts/survival |
| `survival.mjs` | 四态判定、归因、轨迹 | ❌ 依赖 facts |
| `accounting.mjs` | 直接节省、中断检测、净收益核算 | ❌ 依赖 tokens/fingerprint/survival |
| `analyze.mjs` | 编排：两层结论、规则触发、跨会话聚合 | ❌ 依赖多层 |
| `report.mjs` | 三种格式渲染、规则表 | ❌ 依赖 analyze/integrity |
| `cli.mjs` | 参数解析、子命令、退出码、文件读写 | ❌ 依赖 analyze/report/spec |

---

## 六、数据格式

### 保留契约

```json
{
  "version": "1.0",
  "meta": { "project": "payment-api" },
  "facts": [
    {
      "id": "no-billing-schema",
      "kind": "constraint",
      "severity": "error",
      "description": "计费表由计费发布线维护，schema 不能动",
      "match": { "kind": "literal", "literal": "不要碰 billing schema" },
      "scope": { "turns": 5, "from": null, "to": null },
      "recovery": "mustCarry"
    }
  ]
}
```

- `version` 当前只接受 `"1.0"`
- `kind`：`constraint` / `identifier` / `artifact` / `decision`
- `severity`：`error` / `warn` / `info`
- `match.kind`：`literal` / `regex` / `keywords` / `any`
  （`any` 必须额外给 `value`，否则报错——`any` 的语义是"只要提到就算"，不给 `value` 就没法定位原文）
- `scope`：可选，限定这条事实适用的压缩范围（按 turn 或按压缩序号）
- `recovery`：**（v0.2.0）**可选，`mustCarry`（默认）/ `mustRecover`。
  `mustCarry` = 事实必须待在上下文里，丢了就是丢了；
  `mustRecover` = 事实必须活下来，但允许通过重新获取恢复。
  未知取值**报错**而不是静默降级 —— 静默降级会让"我声明了 mustRecover"
  变成"其实按 mustCarry 判"，恢复证据永远不生效，用户白写契约。

### 基线快照（v0.2.0）

```json
{
  "version": "1.0",
  "specFingerprint": "a3f1c2d4e5b6a7c8",
  "thresholds": { "survivedAt": 0.85 },
  "sourceName": "session.jsonl",
  "facts": [
    {
      "id": "auth-endpoint",
      "kind": "identifier",
      "severity": "error",
      "source": "declared",
      "fingerprint": "b1e2d3c4a5f6e7d8",
      "verdict": "survived",
      "coverage": 1,
      "compactionIndex": 0,
      "reason": "标识符在摘要中完整存在"
    }
  ],
  "stats": { "factCount": 3, "survived": 3, "weakened": 0, "lost": 0, "inverted": 0 }
}
```

- `specFingerprint`：契约内容 + 判定阈值的哈希。**不匹配就作废基线**（决策 13）。
- `factFingerprint`：单条事实的哈希（id + kind + 匹配内容），用于跨快照对齐。
- **基线里不含参与比较的时间戳**。快照可以有 `sourceName` 之类的元数据，
  但比较只看事实判定 —— 时间戳一变就报回归是荒谬的。

### promptregress 用例集（v0.2.0）

```json
{
  "version": 1,
  "name": "ctxretain 压缩保真度回归",
  "defaults": { "system": "你是一个会话压缩器，产出精炼但完整的摘要。" },
  "cases": [
    {
      "id": "ctxretain-auth-endpoint",
      "prompt": "把下面的会话压缩成一份摘要。必须原样保留以下关键信息：api/auth/login\n\n会话内容：\n{{context}}",
      "vars": { "context": "任务：给支付系统加一个新接口…" },
      "assertions": [{ "type": "matches", "value": "/api/auth/login" }],
      "tags": ["ctxretain", "identifier"],
      "metadata": {
        "factId": "auth-endpoint",
        "verdict": "lost",
        "recoveryState": "unrecoverable",
        "mockOutputs": ["## 会话摘要\n用户要给支付系统加一个 POST /api/v2/charge 接口。…"]
      }
    }
  ],
  "meta": { "exportedFrom": "ctxretain", "exportedCount": 1, "skippedCount": 0, "skipped": [] }
}
```

**注意断言字段是 `type` 不是 `kind`**（决策 15）。这个格式与
[promptregress](../promptregress/README.md) 的 `cases.json` 完全一致，
导出的文件可以直接喂给它。

### 会话日志

Claude Code 风格 JSONL：

```jsonl
{"type":"user","message":{"role":"user","content":"不要碰 billing schema"}}
{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"src/db/billing.ts"}}]}}
{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"..."}]}}
{"type":"system","subtype":"compact_boundary","compactMetadata":{"trigger":"auto","preTokens":52318}}
{"type":"user","isCompactSummary":true,"message":{"role":"user","content":"## 会话摘要\n..."}}
```

其它字段（`uuid` / `timestamp` / 扩展字段）忽略。

---

## 七、扩展点

| 想改什么 | 改哪里 | 注意 |
|---|---|---|
| 加一条规则 | `analyze.mjs` 的 `RULES` + `integrity.mjs` 的 `INTEGRITY_RULES` | **同时改 README**，否则 `scripts/check-rules-sync.mjs` 会判失败 |
| 换 token 估算器 | `tokens.mjs` 的 `PROFILES` | 两侧必须用同一个估算器，否则差值无意义 |
| 换覆盖率算法 | `facts.mjs` 的 `coverageAgainst` | 会影响 `survival.mjs` 的四态判定，测试要一起跑 |
| 加日志格式 | `log.mjs` 的 `normalizeEvent` / `detectCompaction` | 新格式至少要能定位：压缩边界、摘要、工具调用、工具结果 |
| 加 CLI 子命令 | `cli.mjs` 的 `run()` switch | 退出码必须遵循 0/1/2/3 语义 |
| 换匹配语义 | `survival.mjs` 的 `factPresence` | 注意 literal 的大小写归一必须**两侧同时** |

---

## 八、测试策略

| 层 | 文件 | 策略 |
|---|---|---|
| 叶子模块 | `facts` / `spec` / `log` / `integrity` / `fingerprint` / `tokens` | 纯函数，直接断言输入输出 |
| 核心模块 | `survival` / `accounting` / `analyze` / `report` | 用内存构造的会话，不碰文件系统 |
| 命令行 | `cli` | `spawnSync` 真跑子进程，验退出码与 stdout |
| 端到端 | `e2e` | 契约 → 日志 → 结论 → 报告 → 退出码整条链路 |
| 文档 | `docs` | README 示例输出**逐字**对比真实运行；规则表自动对账 |

**不 mock 真实行为**：`cli.test.mjs` 和 `e2e.test.mjs` 全部起真进程跑真文件。
mock 出来的测试只能验证 mock 自己写对了。

**边界值要写死数学正确值**：比如 Wilson 区间全成功时上界必须恰好是 `1`
（浮点算出来是 `0.9999999999999999`，加 `EPS = 1e-12` 吸附）。
测试里写 `0.9999999999999999` 就等于把 bug 固化下来。

---

## 九、已知的技术债

诚实列出来：

1. **词法覆盖率的召回率有限**。同义改写（"不要动" vs "别碰"）会漏判。
   缓解：契约支持 `regex` / `keywords`；`--discover` 只能用来发现候选，不能当门禁。
2. **`scope` 的语义还比较粗**。只有 `turns` / `from` / `to` 三种粗粒度限定，
   没有"只在这段文件范围内有效"这种上下文语义。
3. **启发式候选的 `confidence` 只是标签，没有量化**。
   `medium` 是定性说法，不是概率。要量化得引模型，代价是失去确定性。
4. **`preTokens` 缺失时没有替代**。日志没带 provider 上报的 token 数，
   交叉校验就做不了，只能靠单侧估算。
5. **重取检测只看工具调用**，不看"agent 用自然语言重述了同样的内容"。
   后者更难判定，也更容易是合理行为。
