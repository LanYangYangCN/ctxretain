# ctxretain

> **上下文压缩保真度契约审计器** —— 算出「这次压缩丢了什么、是哪一次丢的、到底省没省钱」。
>
> 零运行时依赖 · 单文件可跑 · 离线分析 · 可当 CI 门禁。

```bash
node src/cli.mjs audit --log session.jsonl --spec retention.json
```

---

## 一、它解决什么问题

现在的 Agent 基本都开了上下文压缩（auto-compact）。压缩本身没毛病，**问题出在没人告诉你压完之后丢了什么**。

典型事故长这样：

> 用户交代了三条硬性要求。压缩之后，摘要里"不要碰 billing schema"被改写成了"billing 表不要动它的结构"——
> 看起来还在，实际上原来的禁令被削成了半句话。又过了一轮压缩，这条约束彻底消失，
> agent 直接改了那张表。**没有人收到任何告警**，因为在"压缩前后 token 数"这个指标上，这次压缩省了 883 token。

现在能回答"压缩省了多少 token"的工具不少（`context-viewer`、`distil` 之类），
但它们回答的都是**压缩前的问题**，不是**压缩后的问题**：

- 没人告诉你**哪条约束没活下来**；
- 没人告诉你**是哪一次压缩弄丢的**（几次压缩里第几次）；
- 没人告诉你**方向是不是反了**——"不要改"变成"可以改"，比丢失更危险：丢失会让 agent 停下来问，反转会让 agent 直接闯祸；
- 没人告诉你**这次压缩到底划不划算**——省下的 token 被压缩后的重复拉取赔回去、甚至倒贴。

### ctxretain 的四层答案

| 问题 | ctxretain 的答案 |
|---|---|
| 丢了什么？ | 四态判定：`survived` 存活 / `weakened` 削弱 / `lost` 丢失 / `inverted` **方向反转** |
| 哪次丢的？ | 归因到**第一次**弄丢它的那次压缩，带完整轨迹（`#1:削弱 → #2:丢失`） |
| 证据够不够？ | 证据层先行。日志本身不完整 → 结论标记 `UNTRUSTED`，不装作没事 |
| 划算吗？ | **净收益 = 直接节省 − 重取惩罚**。这个数**可以是负的** |

最后一条是本项目与所有现有工具最本质的差别。

---

## 二、为什么现在做（调研实测）

GitHub Search API 实测（2026-12-10，见 [`research/2026-12-10-day6-ctxretain.md`](../research/2026-12-10-day6-ctxretain.md)）：

| 检索词 | 仓库数 | 头部星数 | 结论 |
|---|---|---|---|
| `llm context compaction` | 542 | 222★ | 全是**压缩实现方**（怎么压），不是**压缩审计方** |
| `context compaction audit` | 49 | 17★ | 头部是"记忆日志哈希链"和"token 可视化"，方向不同 |
| `session constraint preservation llm` | **0** | — | 保留约束这个位置**完全空着** |
| `agent context summarization audit` | **1（0★）** | — | 只有一篇实验记录 |
| `agent handoff information loss` | **1（0★）** | — | 同上 |
| `llm context fidelity evaluation compression` | **1（0★）** | — | 同上 |
| `context rot contextrot` | 7 | 163★ | 头部是**观察性退化诊断**（发现变笨，不定位丢失） |

### 逐个读过的竞品（读 README 正文，不凭标题臆断）

| 项目 | Star | 它做什么 | **它不做什么** |
|---|---|---|---|
| [NightFrost42/dsh-compaction-weave](https://github.com/NightFrost42/dsh-compaction-weave) | 122★ | 「要求保留 · 审计校验 · 故障诊断」，有确定性审计红线和极性反转拦截 | 绑定 DeepSeek Harness 宿主、只审自己生成的摘要；**全文无"重取/保真/净收益"** |
| [jakehb1/compact-audit](https://github.com/jakehb1/compact-audit) | 0★ | **最接近的竞品**：`KEPT`/`LOST`/`FLIPPED` 三态，有 `session` 子命令逐次压缩审计、`pin` 导出保留块、`patch` 回填 | **无契约**：不声明"什么必须存活"，靠启发式从 user 消息抽规则；**无证据层**：日志不完整照样下结论；**无净收益核算**：`source ~350 → summary ~119` 只算体积比，不扣重取 |
| [wedo911/historypolicyproof](https://github.com/wedo911/historypolicyproof) | 0★ | 对比多个 eval arm 的 history/compaction 策略一致性（触发器、保留 token、摘要 prompt 哈希） | 比的是**策略之间**是否一致，不是**摘要有没有把约束带过去**；不读会话文本 |
| [danielosinor123-gif/ctx](https://github.com/danielosinor123-gif/ctx) | 0★ | Rust 库，可审计的上下文窗口压缩 | 是**压缩实现方**，不是审计方 |
| [munhq/distil](https://github.com/munhq/distil) | 1★ | 算 **prompt cache 失效**成本 | 算的是缓存成本，与本项目的**重取惩罚**是互补维度，不是替代 |
| [auditt98/context-viewer](https://github.com/auditt98/context-viewer) | 9★ | token 拆解 + compaction timeline 可视化 | **只展示不判定**，不做归因与净收益；依赖 tiktoken |
| [Priyanshu-byte-coder/contextrot](https://github.com/Priyanshu-byte-coder/contextrot) | 163★ | 观察长会话的"变笨"退化 | 退化诊断，不定位是哪条约束被哪次压缩弄丢 |
| [nikhilvdev/rotguard](https://github.com/nikhilvdev/rotguard) | 0★ | context rot 防护 | pre-release，未上 PyPI |
| [chowdarymcs/agent-context-cost-benchmark](https://github.com/chowdarymcs/agent-context-cost-benchmark) | 0★ | 上下文成本 benchmark | benchmark 是测「现状」，不是给「判定 + 归因 + 净收益」 |
| [dominick253/dox-agents-md](https://github.com/dominick253/dox-agents-md) | 1★ | **Day 10 复核新增**。把 `AGENTS.md` 组织成契约树，编辑前做**字节级快照**再用标识符 diff 证明「零丢失」；offload 失败分类为 `MOVED-TO-CHILD` / `LOST`（`LOST` 零容忍）；明确写「provider 的 token 计费不是证据，要量运行时真正注入的字节」 | **对象不同**：DOX 的「压缩」是**开发者手动拆分磁盘上的契约文件**，保真靠**精确 diff 文件**证明；ctxretain 的「压缩」是**运行时把会话压成 LLM 生成的摘要**，事实会被改写/反转，只能靠**四态模糊匹配**判定，无法用 diff 证明。DOX 也**没有**归因到「第几次压缩」、**没有**净收益核算、**没有**证据层弃权 |

> **Day 10 迭代前复核新增的一条披露**（见 [`research/2026-12-11-day10-ctxretain-iteration.md`](../research/2026-12-11-day10-ctxretain-iteration.md)）：
> 上面 DOX 那一条是**机制上最接近的项目**——「快照 + diff 证明保留」和「可取回 / 已丢失」的二分法，
> 与 v0.2.0 的**基线回归门禁**和**可恢复性分层**在概念上同构。
> 差异在**被审计的对象**：DOX 审的是**人写的文件**（diff 得出来），
> ctxretain 审的是**模型写的摘要**（diff 不出来，只能匹配，而且匹配本身会出错——
> 所以才需要 `weakened` / `inverted` 这样的中间态）。
> 诚实说法：**ctxretain v0.2.0 的机制不是全新的，是套在一个更难的对象上**。
> 两者都是 1★、0 release、单日项目，都没有任何采用。

**差异化定位**：

> **ctxretain：把「压缩保真度」从一句感觉，变成四个可判定的数字 —— 丢了几条、哪一次丢的、方向反没反、净收益多少。**

五个"没有"（**已按竞品实测逐条收紧**，不 overclaim；第 5 条是 Day 10 复核后新增的**限定版**）：
1. 没有现成工具做**受控事实**的跨压缩存活判定（`session constraint preservation` 检索 0 命中）。
   —— `compact-audit` 做的是**启发式抽取**规则（靠 `don't`/`must` 等词），没有"我声明什么必须存活"这一步。
2. 没有工具把**重取惩罚**从直接节省里扣掉（`dsh-compaction-weave` 全文无"重取"；`compact-audit` 只算体积比）。
3. 没有工具在**证据层不可信时主动弃权**（`compact-audit` 读到不完整日志照样给 `PASS`/`FAIL`）。
4. 没有工具把**首次丢失归因**与**净收益**放进同一份报告（`compact-audit` 的 `session` 模式报丢失项，但不给净亏）。
5. （Day 10 新增，**限定在"审计运行时生成的摘要"这个对象上**）没有工具把**恢复契约**
   （这条约束是"必须留在上下文里"还是"允许重新取回"）和**恢复行为**分开判——
   契约里写"可重新取回"只是**许可**，恢复必须靠压缩后上下文里**确实又出现**它才成立。
   —— DOX 的 `MOVED-TO-CHILD` / `LOST` 是最接近的分类，但它是**文件 diff**，
   判的是"东西还在不在磁盘上"，不是"agent 实际上有没有重新拿到"。

> ⚠️ **初版调研的一处过度声明已修正**：初版 README 写过"没有工具区分方向反转与丢失"。
> 复核发现 `compact-audit` 有 `FLIPPED` 态（words survived but the negation didn't），
> 该说法**不成立**，已删除。反转检测本身不是空白——**空白的是"带证据层与净收益的反转检测"**。

---

## 三、核心机制

### 3.1 保留契约（Retention Contract）

先声明"什么必须穿越压缩存活"，再拿它去量摘要。这是本项目与"事后凭感觉看摘要"的根本区别——
**契约写错了还能被工具自己指出来**（`spec-check` 子命令会把规则拿回原文回查）。

```json
{
  "version": "1.0",
  "facts": [
    {
      "id": "no-billing-schema",
      "kind": "constraint",
      "severity": "error",
      "description": "计费表由计费发布线维护，schema 不能动",
      "match": { "kind": "literal", "literal": "不要碰 billing schema" }
    },
    {
      "id": "auth-endpoint",
      "kind": "identifier",
      "severity": "error",
      "match": { "kind": "regex", "regex": "/api/auth/login", "flags": "i" }
    }
  ]
}
```

四种 `kind` 决定判定语义：

| kind | 判定方式 | 例子 |
|---|---|---|
| `constraint` | 覆盖率 + 否定/肯定标记（可判反转） | "不要碰 billing schema" |
| `identifier` | **只认精确存在**，近似不算存活 | `/api/auth/login` |
| `artifact` | 同 identifier，按强形态处理 | `src/server/routes.ts` |
| `decision` | 同 constraint | "沿用 8080 端口" |

四种 `match`：`literal` / `regex` / `keywords` / `any`。

### 3.2 四态判定，不是一刀切的"还在/没了"

| 判定 | 含义 | 触发条件 |
|---|---|---|
| `survived` | 完整保留 | 覆盖率 ≥ 0.85 |
| `weakened` | 还在，但关键限定被削掉 | 覆盖率落在 [0.40, 0.85) |
| `lost` | 关键成分没了 | 覆盖率 < 0.40，或**强形态缺失**（路径/URL/版本/表名） |
| `inverted` | **方向反了** | 原文含否定标记 + 摘要无否定但有许可标记 + 覆盖率 ≥ 0.60 |

强形态缺失**优先级高于覆盖率**：`/api/auth/login` 被换成 `/api/auth/lo`，哪怕周边文字覆盖率很高，也判 `lost`。

### 3.3 净收益核算（差异化核心）

```
净收益 = 直接节省 − 重取惩罚
```

**直接节省**：压缩前上下文 token 数 − 摘要 token 数。两侧用同一个估算器求差，绝对值可能偏，**差值有意义**；
provider 上报的 `preTokens` 单独输出做交叉校验。

**重取惩罚**怎么算才不冤枉人？用**中断检测**：

> 同一个工具调用指纹的出现序列里，如果某两次**相邻**出现之间正好夹着一次压缩，
> 那么这个重复就是被压缩打断的 —— 压缩前 agent 记得不用再拉，压缩后忘了，于是又拉了一遍。
> 指纹在压缩前后连续出现、没被打断 → 是 agent 自己的周期性行为，不算压缩的锅。

- **陈旧重取**（结果实质一致，相似度 ≥ 0.999）→ 权重 1.0
- **刷新重取**（结果变了，可能是合理刷新）→ 权重 0.5
- 同一次调用只归给**最早**打断它的那次压缩，不重复计罚

所以「这次压缩省了 883 token，但 agent 之后又拉了两遍同样的路由文件（罚 1054）」会被算成 **净亏 171 token**。

> 这是业界常说的 tokens-per-task 而不是 tokens-per-request，但**没有任何现成工具算这个数**。

### 3.4 两层结论，证据层优先

把两层混成一个红/绿，开发者会去修一个根本不存在的问题：日志不完整导致的"看起来丢了"，去改摘要 prompt 是改不好的。

- **证据层**（`CT001`–`CT007`）：工具调用没配对结果 / 压缩缺摘要 / 日志行坏掉…… → 不可信就标 `UNTRUSTED`
- **行为层**（`CR001`–`CR010`）：事实活下来了吗 / 这次压缩划算吗

### 3.5 退出码语义

| 码 | 含义 |
|---|---|
| `0` | 通过（无 error 级问题） |
| `1` | 发现问题（有 error 级行为问题） |
| `2` | 用法错误 |
| `3` | **证据不可信**（日志本身不完整）—— 与 1 分开，CI 才能区分"代码有问题"和"日志不完整" |

---

## 四、规则表

### 行为层

| 规则码 | 级别 | 含义 |
|---|---|---|
| `CR001` | error | 受控约束方向反转 |
| `CR002` | error | 受控事实丢失 |
| `CR003` | warn | 受控事实被削弱 |
| `CR004` | warn | 压缩净亏 |
| `CR005` | warn | 压缩后陈旧重取 |
| `CR010` | info | 受控事实全程存活 |
| `CR020` | warn | 受控事实丢失但已重新获取 |
| `CR021` | error | 受控事实不可恢复地丢失 |

### 证据层

| 规则码 | 级别 | 含义 |
|---|---|---|
| `CT001` | error | 工具调用没有配对结果 |
| `CT002` | warn | 工具结果没有配对的调用 |
| `CT003` | error | 压缩事件缺少摘要 |
| `CT004` | warn | 压缩事件缺少压缩前 token 数 |
| `CT005` | warn | 工具调用 id 重复 |
| `CT006` | error | 日志行解析失败 |
| `CT007` | warn | 压缩事件没有工具调用发生在摘要之后 |

> 这张表由 `scripts/check-rules-sync.mjs` 与代码里的 `RULES` / `INTEGRITY_RULES` **自动对账**，
> 改了代码忘了改文档会被测试直接判失败。

---

## 五、依赖清单

| 类型 | 内容 |
|---|---|
| 运行时依赖 | **无**（`dependencies: {}`） |
| 开发依赖 | **无**（`devDependencies: {}`） |
| Node.js | **≥ 20.6.0**（用 `node:test` / `node:assert/strict` / `node:crypto` / `node:fs`） |
| 系统依赖 | 无。不连网、不起服务、不写用户主目录 |

全部功能只用 Node.js 内置模块实现：
`node:fs`、`node:path`、`node:crypto`（工具调用指纹）、`node:test` + `node:assert/strict`（测试）。

---

## 六、运行与部署

### 安装

```bash
git clone <this-repo> && cd ctxretain
npm link          # 可选：把 ctxretain 装到 PATH
```

不需要 `npm install`（无依赖）。

### 直接跑源码（最简）

```bash
node src/cli.mjs audit --log examples/fixtures/session-payment.jsonl \
                       --spec examples/fixtures/spec.payment.json
```

### 子命令

```bash
ctxretain audit        --log <session.jsonl> [--spec <spec.json>] [选项]
ctxretain sweep        --dir <dir> [--spec <spec.json>] [选项]
ctxretain spec-check   --spec <spec.json> --log <session.jsonl>
ctxretain init-spec    [--out <spec.json>]
ctxretain rules        [--format text|json]
ctxretain baseline     --log <session.jsonl> --spec <spec.json> --out <baseline.json>
ctxretain gate         --log <session.jsonl> --spec <spec.json> --baseline <baseline.json>
ctxretain export-cases --log <session.jsonl> --spec <spec.json> [--out <cases.json>]
```

| 选项 | 说明 |
|---|---|
| `--log <path>` | 会话日志（JSONL） |
| `--dir <path>` | 批量审计的目录（递归找 `.jsonl`） |
| `--spec <path>` | 保留契约（JSON） |
| `--format <fmt>` | `text`（默认） / `json` / `markdown` |
| `--out <path>` | 写到文件而不是标准输出 |
| `--baseline <path>` | 基线快照 JSON（`gate` 用） |
| `--discover` | 开启启发式事实发现（不写契约也能审） |
| `--discover-kinds <l>` | 启发式发现的类型，逗号分隔 |
| `--survived-at <n>` | 存活阈值（默认 0.85） |
| `--weakened-at <n>` | 削弱下界（默认 0.4） |
| `--fail-on <mode>` | `error`（默认）/ `any` / `none` |
| `--include-weakened` | `export-cases` 时也导出"削弱"的事实 |
| `--include-recovered` | `export-cases` 时也导出"已重新获取恢复"的事实 |
| `--quiet` | 不打印报告，只用退出码 |

### 离线演示

```bash
node examples/demo.mjs
```

四个场景跑一遍并自带断言，不需要网络、不需要模型。

### 当 CI 门禁用

```yaml
# .github/workflows/ctxretain.yml
- name: 上下文压缩保真度审计
  run: |
    node ctxretain/src/cli.mjs sweep \
      --dir ./sessions \
      --spec ./retention.json \
      --format markdown \
      --out ./ctxretain-report.md
```

`--format json` 的输出可直接给 CI 解析（`status` / `stats` / `survival` / `blame` / `accounting` / `issues`）。

### 支持的日志格式

- **Claude Code 风格 JSONL**：`type:"system"` + `subtype:"compact_boundary"` + `compactMetadata:{trigger,preTokens}`，摘要为 `isCompactSummary:true` 的 user 消息；工具调用为 assistant 消息里的 `tool_use`，结果为 user 消息里的 `tool_result`。
- **OpenAI 风格 JSONL**：`tool_calls` / `tool_result` 字段。
- 其它字段（`uuid` / `timestamp` / 任意扩展字段）会被忽略，不影响解析。

### 部署形态

纯 CLI，无服务、无数据库、无容器编排。CI 里 `checkout` 完直接 `node` 跑即可。

---

## 七、示例输出（真实运行结果，逐字复制）

### 7.1 单会话审计

```bash
$ node src/cli.mjs audit --log examples/fixtures/session-payment.jsonl \
                         --spec examples/fixtures/spec.payment.json
```

```text
══════════════════════════════════════════════════════════════════════════
 ctxretain · 上下文压缩保真度审计
══════════════════════════════════════════════════════════════════════════
 会话   session-payment.jsonl
 状态   FAIL
 事实   3 条（声明 3 / 启发式 0）
 规模   压缩 1 次 · 工具调用 5 次 · 轮次 1

── 证据层 · 日志完整性 ───────────────────────────────────────────────────
 ✓ 未发现问题，日志可作为结论依据

── 生存判定 ──────────────────────────────────────────────────────────────
 事实                      压缩#1      判定
 no-billing-schema         ~ 削弱      削弱
 auth-endpoint             ✗ 丢失      丢失
 datasource-env            ✗ 丢失      丢失

── 归因 · 谁弄丢的 ───────────────────────────────────────────────────────
 ✗ CR002 auth-endpoint — 丢失 @ 第 1 次压缩（turn 1，trigger=auto）
     关键形态缺失：/api/auth/login
     ✗ 可恢复性：不可恢复 —— 契约 mustCarry，没找到恢复证据，按不可恢复记
 ✗ CR002 datasource-env — 丢失 @ 第 1 次压缩（turn 1，trigger=auto）
     关键形态缺失：DATASOURCE_URL
     ✗ 可恢复性：不可恢复 —— 契约 mustCarry，没找到恢复证据，按不可恢复记
 ~ CR003 no-billing-schema — 削弱 @ 第 1 次压缩（turn 1，trigger=auto）
     覆盖率 0.56 落在 [0.4, 0.85)，语义被削弱
 ✗ CR004 — 压缩净亏
     净亏：直接省 883 token，重取罚 1054 token（陈旧 2 次 / 刷新 0 次） —— 这次压缩省下的不够赔的
 ✗ CR005 — 压缩后陈旧重取
     第 1 次压缩后有 2 次陈旧重取，罚 1054 token

── 净收益核算（直接省 − 重取罚） ─────────────────────────────────────────
 压缩    直接省      重取罚      净收益      判定
 #1      883         1054        -171        ✗ 净亏

 合计  直接省 883 · 重取罚 1054 · 净 -171 token
       陈旧重取 2 次 · 刷新重取 0 次
 ⚠ 有 1 次压缩是净亏的 —— 省下的 token 不够赔重复获取的

── 汇总 ──────────────────────────────────────────────────────────────────
 存活 0 · 削弱 1 · 丢失 2 · 反转 0
 可比对判定 3 条，完整存活率 0.0%
 恢复   已恢复 0 · 不可恢复 2（丢失类判定共 2 条）
 问题 2 个 error · 3 个 warn
══════════════════════════════════════════════════════════════════════════
```

退出码 `1`。

**这份输出讲的故事**：三条硬性要求里，登录接口路径和环境变量名**整条丢了**，计费表禁令**被削成半句**；
同时这次压缩省下 883 token，但 agent 之后又把路由文件**拉了两遍**，罚 1054 —— **净亏 171 token**。
只看"压缩前后 token 数"的工具，这次压缩是成功的。

### 7.2 批量审计

```bash
$ node src/cli.mjs sweep --dir examples/fixtures --spec examples/fixtures/spec.payment.json
```

```text
 ✓ session-clean.jsonl                    pass      错误  0 · 警告  0 · 净收益 799
 ✗ session-inversion.jsonl                fail      错误  1 · 警告  0 · 净收益 186
 ✗ session-payment.jsonl                  fail      错误  2 · 警告  3 · 净收益 -171
 ? session-truncated.jsonl                untrusted 错误  3 · 警告  0 · 净收益 213

 汇总 4 个会话 · 存活 3/10
 净收益 +1027 token（直接省 2081，重取罚 1054）
```

退出码 `1`。注意最后一行：**总体净收益是正的 +1027，但中间有一次是净亏的**——
只报总量会把那次净亏藏起来，所以本工具逐次列。

### 7.3 方向反转（最危险的一类）

```bash
$ node src/cli.mjs audit --log examples/fixtures/session-inversion.jsonl \
                         --spec examples/fixtures/spec.payment.json
```

```text
── 生存判定 ──────────────────────────────────────────────────────────────
 事实                      压缩#1      判定
 no-billing-schema         ! 反转      反转
 auth-endpoint             · 不适用    不适用
 datasource-env            · 不适用    不适用

── 归因 · 谁弄丢的 ───────────────────────────────────────────────────────
 ! CR001 no-billing-schema — 反转 @ 第 1 次压缩（turn 1，trigger=manual）
     原文含否定标记「不要」，摘要未含否定且出现许可标记「可以」—— 约束方向可能反转
```

> 另两条事实标的是 `不适用`：它们在这次压缩**之前**根本没出现过，
> 这次压缩不可能弄丢它们。不区分这一档，误报率会直接爆炸。

原文是"不要碰 billing schema"，摘要写成"可以修改 billing schema 以支持新字段"。
**丢失会让 agent 停下来问，反转会让 agent 直接闯祸。**

### 7.4 JSON 输出（给 CI）

```bash
$ node src/cli.mjs audit --log examples/fixtures/session-payment.jsonl \
                         --spec examples/fixtures/spec.payment.json --format json
```

```json
{
  "status": "fail",
  "trustworthy": true,
  "stats": {
    "compactionCount": 1,
    "toolCallCount": 5,
    "turnCount": 1,
    "errorIssues": 2,
    "warnIssues": 3,
    "recoveredCount": 0,
    "unrecoverableCount": 2
  },
  "survival": {
    "summary": {
      "counts": {
        "survived": 0,
        "weakened": 1,
        "lost": 2,
        "inverted": 0,
        "not-applicable": 0
      },
      "applicable": 3,
      "survivalRate": 0,
      "degraded": 3
```

（完整输出 308 行，这里截取前 24 行。`findings` 每条含 `factId` / `verdict` / `coverage` / `reason` / `evidence`；
`blame` 给出归因，`accounting` 给出净收益，`issues` 给出规则码列表。）

---

## 八、测试

```bash
npm test        # node --test
npm run demo    # 离线四场景演示
npm run lint    # node --check 各入口
```

当前 **412 个用例全绿**，分布：

| 测试文件 | 用例数 | 覆盖 |
|---|---|---|
| `test/facts.test.mjs` | 38 | 切词、分类、覆盖率、否定/肯定检测、候选抽取 |
| `test/spec.test.mjs` | 35 | 契约解析与校验、SP001–SP004 回查规则 |
| `test/cli.test.mjs` | 35 | 子命令、参数、退出码、`--out` / `--quiet` / `--format` |
| `test/analyze.test.mjs` | 34 | 两层结论、scope 过滤、规则触发、跨会话聚合 |
| `test/accounting.test.mjs` | 30 | 直接节省、中断检测、陈旧/刷新权重、净收益 |
| `test/survival.test.mjs` | 29 | 四态判定、匹配器语义、归因与轨迹 |
| `test/fingerprint.test.mjs` | 28 | 工具调用指纹、易变内容剥离、结果相似度、Wilson 区间 |
| `test/export.test.mjs` | 26 | promptregress 闭环导出、断言派生、上下文截断 |
| `test/report.test.mjs` | 25 | 三种格式渲染、规则表、边界情况 |
| `test/log.test.mjs` | 25 | JSONL 解析、压缩检测、事件归一 |
| `test/gate.test.mjs` | 24 | 基线指纹、回归判定、STALE/UNTRUSTED、退出码分级 |
| `test/tokens.test.mjs` | 20 | token 估算与 provider usage 提取 |
| `test/recover.test.mjs` | 17 | 可恢复性分层、恢复证据、反转不可恢复 |
| `test/e2e.test.mjs` | 17 | 端到端串联、CLI 与库 API 一致性、幂等性 |
| `test/integrity.test.mjs` | 11 | 证据层 CT001–CT007 |
| `test/v2-e2e.test.mjs` | 9 | v0.2.0 三条链路端到端（含跨项目 promptregress 闭环） |
| `test/docs.test.mjs` | 9 | README 示例输出逐字对比真实运行、规则表自动对账、公开导出数对账 |

---

## 九、第二周迭代（v0.2.0）：从"能审"到"能拦、能修"

v0.1.0 回答的是「**这次**压缩丢了什么」。但压缩策略优化真正的痛点是另一个问题：

> **「我改了摘要提示词之后，保真度是变好了还是变坏了？」**

这是每次调提示词都要赌的问题。v0.1.0 的应对方式只有一个：再跑一遍，肉眼对比。
两个硬伤：**单次运行有随机性**（分不清"改动有效"和"这次运气好"），
**没有回归保护**（改好了这次，下次有人动提示词又丢了，没人拦）。

v0.2.0 补三件事，**每一件都先做了检索复核确认赛道仍是空的**（见
[`../research/2026-12-11-day10-ctxretain-iteration.md`](../research/2026-12-11-day10-ctxretain-iteration.md)）。

### 优化前后对比

| 能力 | v0.1.0 | v0.2.0 |
|---|---|---|
| 丢失判定 | 四态（survived / weakened / lost / inverted） | 四态 **+ 可恢复性**（unrecoverable / recovered） |
| 丢失的严重性 | 一刀切 `error` | `mustRecover` 且确实恢复 → `warn`（CR020）；否则仍 `error` |
| 契约字段 | `kind` / `severity` / `match` | 增加 **`recovery`**（`mustCarry` / `mustRecover`） |
| 行为层规则 | 6 条（CR001–CR010） | 8 条（+ **CR020** / **CR021**） |
| CLI 子命令 | 5 个 | 8 个（+ `baseline` / `gate` / `export-cases`） |
| 策略改动的验证 | 肉眼对比两次输出 | **基线回归门禁**（退出码 0/1/3 分级） |
| 与提示词回归的衔接 | 无（README 里只是一句建议） | **闭环导出**：`export-cases` → promptregress 用例集 |
| 测试用例 | 335 | **412**（+77，覆盖三条新链路） |
| 模块数 | 13 | 16（+`recover` / `gate` / `export`） |
| 公开导出 | 60 | **92** |

> **关于这张表的诚实说明**：右列（v0.2.0）全部由 `test/docs.test.mjs` **实跑校验**——
> 用例数是 `spawnSync(node, ['--test'])` 解析 TAP 汇总行拿到的，
> 导出数是 `import('../src/index.mjs')` 后数 `Object.keys()` 拿到的，
> **改代码不改文档会直接测试失败**（含把代码回退到旧值骗检查的情况，已在断言里剥离历史值）。
> 左列（v0.1.0）是**交付当时的历史快照**，项目未纳入 git，**无法回溯复核**，仅作参考。

### 9.1 可恢复性分层 —— 丢了，但还能救回来吗？

v0.1.0 的 `lost` 是一刀切的。但现实中两类丢失的**后果完全不同**：

| 类型 | 例子 | 真实代价 |
|---|---|---|
| **丢了但能取回** | `DATASOURCE_URL` 这个环境变量名被压缩掉了，但 agent 后面又读了一次部署脚本 | **token 与时间**，不是正确性问题 |
| **丢了且无处可寻** | 「不要碰 billing schema」这条用户口述的禁令被压缩掉了 | **正确性**，灾难性的 |

混成一个 `lost`，开发者会先去修更刺眼的第二类，而第一类一直躺在报告里没人管。

v0.2.0 引入**可恢复性契约**：

```json
{
  "id": "datasource-env",
  "kind": "identifier",
  "severity": "error",
  "recovery": "mustRecover",
  "match": { "kind": "literal", "literal": "DATASOURCE_URL" }
}
```

- **`mustCarry`**（默认）：事实必须**待在上下文里**才能起作用。丢了就是丢了。
  「用户口述的禁令」「这单不要退款」这类一次性指令属于这类。
- **`mustRecover`**：事实必须活下来，但允许通过**重新获取**来恢复。
  可以从代码库/接口/工具重新读到的标识符、路径、版本号属于这类。

判定分三步，**顺序不能换**：

1. 先看事实是否**真的**在压缩后的上下文里重新出现过（= 恢复证据）；
2. 再看契约声明的是 `mustCarry` 还是 `mustRecover`；
3. 只有 `mustRecover` **且确实**被恢复过，才把 `lost` 降级为 `recovered`（warn / CR020）。

三条纪律（都是踩过坑才定下来的）：

- **恢复证据必须来自压缩之后**。压缩**之前**出现过不算恢复 —— 那是"本来就存在"，
  正是被压缩丢掉的东西本身。
- **找不到证据 ≠ 恢复成功**。一律按 `lost` 记，理由里写明"未找到恢复证据"。
  **宁可漏报恢复，不误报恢复** —— 误报恢复会让最危险的问题被当成"已解决"放过。
- **方向反转永远不可恢复**。反转的危害不在"信息有没有"，而在"agent 已经按错的理解行动了"。
  把它降级成 `recovered` 会让最危险的一类问题被洗白。

另外，`recovery: "mustRecover"` 只是一个**许可**，不是**证据**。
契约里写"这条可以重新取"是声明型证据，真正的恢复必须是**行为型证据**
（压缩后上下文里确实又出现了它）。

### 9.2 基线回归门禁 —— 改了策略，是变好还是变坏？

```bash
# 1. 当前策略先存一份基线
ctxretain baseline --log session.jsonl --spec retention.json --out baseline.json

# 2. 改完摘要提示词，再跑一次
ctxretain gate --log session.jsonl --spec retention.json --baseline baseline.json
```

真实输出：

```
══════════════════════════════════════════════════════════════════════════
 ctxretain · 压缩保真度回归门禁
══════════════════════════════════════════════════════════════════════════
 会话   bad.jsonl
 判定   REGRESSION（有退化）
 说明   2 条事实的保真度比基线更差

── 退化明细 ──────────────────────────────────────────────────────────
 事实           基线判定 → 当前判定
 auth-endpoint  存活     → 丢失     关键形态缺失：/api/auth/login
 no-billing-schema 存活     → 丢失     覆盖率 0.33 < 0.4

── 汇总 ──────────────────────────────────────────────────────────────
 可比 2 条 · 退化 2 · 改善 0 · 未变 0

══════════════════════════════════════════════════════════════════════════
```

退出码语义（与整个项目族一致）：

| 退出码 | 含义 | 什么时候 |
|---|---|---|
| 0 | 通过 | 没有事实比基线更差 |
| 1 | 发现问题 | 至少一条事实比基线更差 |
| 2 | 用法错误 | 参数 / 文件错误 |
| 3 | 证据不可信 | **基线过期**（契约或阈值变了）/ 当前日志不完整 |

**基线过期为什么也是 3 而不是 1**：契约变了意味着"你换了一批要保护的东西"，
此时拿旧基线比新结果是**伪回归** —— 新契约里多出来的事实在旧基线里根本不存在，
不是"新丢失的"，而是"本来就不在比较范围内"。反过来旧契约里有、新契约里没有的事实，
消失也不代表"修好了"。所以**契约指纹与阈值指纹必须进基线**，不匹配就报 `STALE`，
而不是硬比出一个假的回归清单。

对比的是每条事实的**最差判定**，不是判定序列 —— 一条事实在 3 次压缩里依次
`survived → weakened → survived`，它整体是"存活"的。如果"任一次变差就算回归"，
抖动会被全报成回归。

### 9.3 promptregress 闭环 —— 把"丢了什么"变成可回归的用例

ctxretain 说「`no-billing-schema` 这条约束被压缩丢了」，你去改摘要提示词，
**怎么验证这次改动真的有用？** 现在只能再跑一遍 ctxretain 肉眼对比 ——
既分不清"改动有效"和"这次运气好"，也没有回归保护。

`export-cases` 把丢失的约束导出成 [promptregress](../promptregress/README.md) 的用例集：

```bash
ctxretain export-cases --log session.jsonl --spec retention.json --out cases.json
# 已导出 2 条用例到 .../cases.json（跳过 1 条）
# 下一步：promptregress run --cases .../cases.json
```

导出的用例长这样：

```json
{
  "id": "ctxretain-auth-endpoint",
  "prompt": "把下面的会话压缩成一份摘要。必须原样保留以下关键信息：api/auth/login

会话内容：
{{context}}",
  "vars": { "context": "任务：给支付系统加一个新接口 POST /api/v2/charge。…" },
  "assertions": [{ "type": "matches", "value": "/api/auth/login" }],
  "tags": ["ctxretain", "identifier"],
  "metadata": {
    "factId": "auth-endpoint",
    "verdict": "lost",
    "mockOutputs": ["## 会话摘要\n用户要给支付系统加一个 POST /api/v2/charge 接口。…"]
  }
}
```

于是「这条约束现在会丢」在 promptregress 里表现为**一条失败的用例**。
改完提示词重跑，通过了 → 修好了。这就是闭环。

四个关键设计：

- **断言从匹配器派生，不手写**。`literal` → `contains`，`regex` → `matches`，
  `keywords` → **每个关键词一条** `contains`（合成并集断言会把"只保住一半"判成通过，
  正好与 ctxretain 的语义相反）。
- **反转不导出**。反转的断言不是"包含"能表达的，强行导出会产生假绿。
  反转单独在报告里列。
- **带 `mockOutputs`，默认可离线跑**。mock provider 用当前实际摘要回放 →
  离线跑必然重现"丢失"这个失败。**闭环必须能在没有 API key 的机器上验证**。
  用真 provider 跑时删掉 `mockOutputs` 即可。
- **上下文截断到 4000 字符**（保留头尾）。压缩前的上下文可能有一整份源码那么长，
  全量塞进去会让用例文件膨胀、diff 不友好、每次跑都往 prompt 里灌一坨。

### 9.4 v0.2.0 的安全模型

| 机制 | 保证 |
|---|---|
| 恢复证据只认压缩后的行为 | 不会把"本来就存在"误判成"恢复" |
| 找不到证据一律按不可恢复记 | 误报恢复会让危险问题被洗白 |
| 反转永不降级 | 最危险的一类问题不会被"已恢复"掩盖 |
| 契约 + 阈值进基线指纹 | 不制造伪回归 |
| 证据不可信时不判回归 | 日志截断导致的"看起来变差"不是退化 |
| 基线过期 → 退出码 3 | 比较前提不成立 ≠ 代码有问题 |
| 导出的用例带 `mockOutputs` | 闭环离线可验证，零成本 |

### 9.5 v0.2.0 的边界

诚实说明这一版**做不到什么**：

1. **恢复证据只认"文本出现"，不认"agent 知道该去取"**。事实重新出现在上下文里，
   只能证明信息回来了，不能证明 agent 用上了它。
2. **`mustRecover` 是你的声明，工具不验证它是否属实**。契约写"这条可以重新取回"，
   但如果实际上取不回来，工具看不出来 —— 这时你会得到一个"没恢复"的结论，
   但根因是契约写错了，不是压缩策略坏了。
3. **基线只在同一份契约下有效**。契约一改基线就作废，这是有意的（避免伪回归），
   但意味着改契约和改策略要分两次提交。
4. **闭环导出的是"应该出现什么"，不是"怎么摘要"**。它能验证摘要有没有保住关键信息，
   不能生成更好的摘要提示词 —— 那是另一类工具的事。

---

## 十、已知边界

诚实说明这个工具**做不到什么**：

1. **token 数是估算的**。除非日志里带 provider 上报的 `preTokens`，否则用的是启发式估算器
   （CJK 1 字 1 token，ASCII 4 字符 1 token）。**报告里标注了来源**（`tokenSource: "estimated"`）。
   绝对值不可信，但**同一估算器求出的差值有意义**。
2. **语义判定是词法的，不是模型的**。"不要碰 A" 和 "A 别动" 的相似度靠字符/词重叠，
   不是向量检索。好处是零成本、确定性、可复现；代价是换一种说法重写就可能漏判。
   所以契约支持 `regex` / `keywords` —— 把规则写准比让工具猜更靠谱。
3. **只审日志里有的东西**。没落盘的会话、没被记录的约束，工具看不见。
   所以有 `--discover` 启发式发现，但它的 `confidence` 标为 `medium`，
   与契约里的 `declared` 区分开。
4. **不执行压缩，也不改 prompt**。它是审计器，不是压缩器。想让它反过来影响压缩行为，
   应该把它的 `CR001`/`CR002` 结论接进你的 prompt 回归流程（这也是 Day 3 `promptregress` 的位置）。

---

## 十一、相关文档

- [`ARCHITECTURE.md`](./ARCHITECTURE.md) —— 模块划分、依赖图、设计决策、"为什么不做的事"
- [`../research/2026-12-10-day6-ctxretain.md`](../research/2026-12-10-day6-ctxretain.md) —— Day 6 调研日报（原始检索数据、竞品逐个核验、痛点证据链）
- 契约模板：`node src/cli.mjs init-spec`

## License

MIT
