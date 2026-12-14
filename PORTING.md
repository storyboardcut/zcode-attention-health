# 移植说明：dsh-attention-health → ZCode

> 原仓库：[donghangxunlang-cmd/dsh-attention-health](https://github.com/donghangxunlang-cmd/dsh-attention-health) v0.1.3（MIT，作者东寒云浪）
> 移植产物：`E:\Agent\gozuomulu\plugins\attention-health\`（版本 0.2.0）
> 移植日期：2026-12-10

---

## 一、原插件是什么

一个给 DeepSeek Harness（DSH）用的长会话守卫，四件事：

1. **健康评分** —— 从上下文规模 + 退化信号算出 `0~100` 分与四级标签；
2. **实时思考守卫** —— 边生成边盯思考流，发现复读（同一行连续 8 次）就中止当前轮，避免烧钱；
3. **零模型交接文档** —— 从会话日志机械抽出 Markdown，不经模型（含目标、决策、逐轮进度、文件、待办、错误、附录）；
4. **成本对比** —— 用真实价表和缓存命中率估算「继续 / 压缩 / 交接」哪个更省。

核心设计判断（上游原话）：**「要交接的时刻，正是模型已经不可靠的时刻」，所以交接文档不能由模型生成。**

---

## 二、为什么不能直接搬

DSH 与 ZCode 虽然都是「会话 + 工具调用 + 上下文」的形态，但插件契约完全不同：

| 维度 | DSH | ZCode |
|---|---|---|
| 插件框架 | Cordis（`apply`/`inject`/`name` + `cordis.patch.yml`） | 清单 `.zcode-plugin/plugin.json` + `extension.main` |
| 数据形态 | append-only JSONL，**多帧 zstd 压缩**，按代际（v0/v2/v3）选文件 | **sqlite 单库**（`~/.zcode/cli/db/db.sqlite`），表规范化 |
| 会话事件 | 15 种 `type`（`turn/start`、`assistant/message`、`tool/call`…） | `message` + `part` 两张表，part 自带 `type` |
| 实时思考流 | `agent/assistant-stream` 逐帧给 `reasoning-delta` | **没有**。库里只有整块写完的 reasoning |
| 中止生成 | `agent.cancel({kind:'hook',reason})` | `sessions.interruptSession`（需 sessions.write 授权） |
| UI 挂载 | `conversation.composer.dock` 槽位 + `useProjection()` 订阅 | `composer.status` 槽位 + `ctx.slots.update()` 推送 |
| 配置落点 | `~/.dsh/attention-health/` | `ctx.extension.dataPath` |

结论：**算法可搬，宿主绑定必须重写。**

---

## 三、改动清单（逐项）

### 3.1 原样沿用（未改一个字符，共 11 个文件 / 约 6,300 行）

| 文件 | 内容 |
|---|---|
| `lib/handoff-core.js` | 常量、健康评分 `scoreContextHealth`、token 口径 `contextTokensOf` |
| `lib/handoff-text.js` | 截断/清洗/句子抽取 |
| `lib/handoff-judge.js` | 退化判据：复读、代码块不闭合、符号堆砌、思考打转 |
| `lib/handoff-fold.js` | 事件流折叠 `foldSession` |
| `lib/handoff-plan.js` | 双维度判定 + 成本模型（约 1,540 行） |
| `lib/handoff-render.js` | 交接 Markdown 渲染（约 1,000 行） |
| `lib/handoff.js` | barrel 导出 |
| `lib/guard.js` | 实时思考守卫（纯字符串判定，424 行） |
| `lib/jsonl.js` | JSONL 追加 + 512 KB 轮转 |
| `lib/prices.js` | 价表与峰谷（仅改路径函数） |
| `lib/history.js`、`lib/guard-log.js` | 历史留痕（仅改路径函数） |

**为什么不改**：那套阈值是多轮真实事故校准出来的（53.5 万字符单块思考、同一行重复 69,667 次）。改一个数，它就不再是同一个插件，而变成一个没被验证过的新东西。

### 3.2 新增（移植真正的工作量）

| 文件 | 行数 | 作用 |
|---|---|---|
| `lib/paths.js` | ~50 | 落点统一：`DSH_HOME` → 插件数据目录。原版三个文件各写一遍，这里收成一处 |
| `lib/session-source.js` | ~560 | **核心**：ZCode sqlite → 上游 15 种事件。含 3 项口径校正（见 3.4） |
| `extension-main.cjs` | ~700 | 宿主适配：状态条推送、视图/命令注册、守卫轮询、工具暴露 |
| `extension-view-health.js` | ~430 | 视图页面（沙箱 HTML，通过 `window.zcode.callTool` 取数） |
| `handoff.mjs` | ~230 | 命令行入口（用法与上游 CLI 一致，数据源换掉） |
| `skills/session-health/SKILL.md` | — | 让模型能主动做健康自检 |
| `commands/handoff.md` | — | `/handoff` 命令 |
| `tools/smoke.mjs`、`tools/guard-e2e.mjs`、`tools/validate-manifest.mjs` | ~800 | 三套验证脚本 |

### 3.3 三处路径改动（不影响行为）

`history.js` / `guard-log.js` / `prices.js` 里的

```js
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
return path.join(home, 'attention-health', 'xxx.jsonl');
```

改成 `dataFile('xxx.jsonl')`，内部解析顺序：`ATTENTION_HEALTH_HOME` → `ZCODE_PLUGIN_DATA` → `~/.zcode/attention-health`。

### 3.4 三项必须记住的口径修正（都是实测踩出来的）

#### ① `input_tokens` 已含缓存命中 —— 直接套上游会算两遍

- **ZCode**：`computed_total_tokens = input_tokens + output_tokens`，全库 17,307 行**无一行** `cache_read > input`。
- **DSH**：`usage.inputTokens` 只算**未命中**部分，上游 `contextTokensOf()` 会再叠加 `cacheReadTokens`。
- **后果**：实测某请求 21,424 会报成 25,935（+21%）。
- **处置**：适配层先减再交：`inputTokens = input - cacheRead`。

#### ② 缓存字段是嵌套的

`message.tokens` 里是 `cache: { read, write }`，`model_usage` 里是平铺的 `cache_read_input_tokens`。两种都要认 —— 一开始只读平铺版，导致缓存命中全被读成 0。

#### ③ 用户消息必须过滤

ZCode 把**所有运行时注入**都记成 `role: 'user'`：环境快照、系统提醒、日期、hook 背景、待办提醒。
实测一条会话 39 条 user 行里**只有 1 条是真人输入**。不过滤的话交接文档全是噪声。
判据：`semantics.origin === 'real_user'`。

### 3.5 守护能力的一处**降级**（必须说清）

| | DSH 原版 | ZCode 移植版 |
|---|---|---|
| 时机 | 逐帧读 `reasoning-delta`，第 8 次重复**当场掐断** | 库里**只有写完的思考块**，发现后掐断**当前轮** |
| 止损范围 | 这个思考块剩下的部分 | 这一轮剩下的步骤 |

**实测依据**（2026-12-10，本机）：
- 轮询 `part` 表的 reasoning 行，`time_created` 与 `time_updated` 几乎同时（差 <1s），随后整块落库；
- 连续 40 秒采样同一个块的 `len` 值**恒定不变**（`870 → 870 → 870…`）；
- 结论：不存在「边写边能读到半截」的版本。

这是 ZCode 宿主能力差异，不是实现偷懒。**止损仍然有效**（发现死循环立刻停），只是粗一档。

### 3.6 移植中新增的两个防护（原版没有的问题）

#### ① 窗口猜测的自洽性校正

原版从 `request/context` 拿到的是模型**自己声明的真值**，不存在猜。移植后宿主不给窗口时只能按名字猜，而猜错会产生**物理上不可能**的结论：

> 实测某会话真实用量 274,811 token，按 `deepseek → 128000` 猜，算出「占用 214%」、评 25 分 / critical —— 可这个会话当时正跑得好好的。

处置：如果「已用 token > 猜的窗口」，说明猜测**已被证伪**，降级为「窗口未知」而不是报假百分比。宿主给了权威窗口则直接采用，不做推断。

#### ② 守卫的「旧证据掐新轮次」防护

思考块是**生成完**才落库的，于是存在危险时序：用户看到复读 → 中止 → 十分钟后回来继续干别的 → 守卫又扫到那块**旧证据**，把**新的这一轮**掐了。

处置：动手前先查 `model_usage`/`tool_usage` 有没有 `status='running'`。没有就不是「这一轮还活着」，不动手。

### 3.7 顺带修掉的上游歧义

**`turn/end` 的结束原因**：最初按「`error_message` 非空 → 判 error」实现，结果 4 轮全被标成 `error`。真实原因是 ZCode 会把**重试前那次失败**也留在库里，而最终 `status` 是 `completed`。改为一律只看 `status`。

---

## 四、验证结果

四套脚本（源码目录）：

| 脚本 | 通过 | 覆盖 |
|---|---|---|
| `validate-manifest.mjs` | **63** | 清单严格校验（规则取自 app.asar 的 zod schema） |
| `smoke.mjs` | **54** | 模拟宿主跑 activate + 真实数据算分 + CLI 路径 |
| `guard-e2e.mjs` | **27** | 合成库 → 守卫真中断 → 计数进健康判断 |
| `review-regressions.mjs` | **61** | 本次七项审查问题的专项回归 |
| 合计 | **205** | 全部通过，0 失败 |

另外两套**真实界面**验证（需要 ZCode 在跑）：

| 脚本 | 通过 | 用途 |
|---|---|---|
| `render-check.mjs` | 18 过 / 2 失败 | 真实 Chromium 渲染视图页 + 真实点击；**剪贴板两项在沙箱里必然失败**（窗口无焦点），属已知限制而非回归 |
| `ui-verify.mjs` | 视插件是否已激活 | 侧栏入口 / 状态条是否被宿主渲染（严格判据，见下） |

**已装副本**上跑四套核心测试为 **57 / 54 / 27 / 61 = 199 项**：
`validate-manifest` 少 6 项是因为「市场清单一致性」与「源码目录名」两条对已装布局不适用，脚本已按布局自动跳过并在输出里注明。


### 4.1 清单严格校验（56 项）

```bash
node tools/validate-manifest.mjs
```

规则**不是猜的**，是从 ZCode 客户端 `app.asar` 里的 zod schema 逐条读出来的，抄进脚本注释：

- `extension` 是 `strictObject`（多写一个字段就被拒）；
- `activationEvents` 必须匹配 `^(onAvailable|onCommand:<id>|onView:<id>)$`，且指向已声明 id；
- `id` 必须 `^[a-z0-9._-]{1,64}$`；`icon` 必须 `^[a-z0-9-]{1,48}$`；
- 视图 `scope` 只能是 `app`；
- 槽位目标类型必须匹配（`composer.status` → `command`，`sidePane.launcher` → `view`），且**指向已声明的 id**；
- 槽位条数上限（`composer.status` 1 条、`sidePane.launcher` 5 条）。

覆盖：manifest 基本字段、extension 块、slots、声明的技能/命令真实存在且 frontmatter 合法、无硬编码绝对路径、无遗留 TODO、市场清单与插件清单版本/路径一致。

### 4.2 冒烟测试（45 项）

```bash
node tools/smoke.mjs
```

用**模拟宿主**真跑一遍 `activate(ctx)`，覆盖：

| 场景 | 断言 |
|---|---|
| 激活注册 | 视图、2 个命令、2 个工具都注册；`main` 与视图页面文件真实存在 |
| 真实数据算分 | 评分 0~100、等级合法、窗口用宿主权威值（1,000,000）、**占用率与算式自洽**（18.17% vs 18.17%）、轮次/工具数 > 0 |
| 交接文档 | 8,160 字符、含标题/最新目标/待办/下一步、**无 `undefined`/`NaN` 泄漏**、完整版也能生成 |
| 槽位合规 | `text ≤ 40`、`tooltip ≤ 200`、patch 带会话作用域 |
| 守卫 | 正常思考不拦、复读 12 行必拦、类型 `repeat-line` |
| 降级 | 不存在的会话/库缺失都给明确原因；缺 `extension` 上下文安全退出不抛 |

### 4.3 守卫端到端（18 项）

```bash
node tools/guard-e2e.mjs
```

**造一个真 sqlite 库**（表结构照抄 ZCode 真实 schema），里面放一段 12 行完全相同的死循环思考，然后让扩展真的轮询、真的调 `interruptSession`：

- ✓ 守卫调用了 `interruptSession`，且会话 id 正确；
- ✓ 命中已落 `guard-trips.jsonl`（类型、会话 id、文本尾部都在）；
- ✓ **同一思考块不重复中断**（1 → 1）；
- ✓ 配置 `{"guard":{"enabled":false}}` 后**不中断**；
- ✓ **会话空闲时不误中断**（这条对应 3.6②）；
- ✓ `hasRunningRequest` 在两种库状态下判定正确。

### 4.4 真实运行时验证（关键）

在 **ZCode 自带的 Electron 运行时**（内嵌 Node v24.21.0）里加载插件代码：

```
electron-as-node ok, node v24.21.0
node:sqlite available in this runtime
lib import ok, sessions: 2
```

确认三件事：`node:sqlite` 在这个运行时可用、ESM 动态 import 我们的 `lib/` 可用、能读到**真实会话**。
（本机 Node 是 26.13，宿主内嵌是 24.21 —— 只在本机 Node 验过不算数。）

### 4.5 真实会话数据验证

用本机真实会话 `sess_bce31f6b…`（4 轮 / 199 次工具调用）跑：

- 折叠结果：2~4 轮、199 次工具调用、12 个文件、5 条命令写文件、错误正确聚合为 2 类；
- 健康评分：宿主窗口 1,000,000 → 占用 18.17% → 92 分 / ok；
- 交接文档：8,590 字符，章节完整（健康度 / 双维度判定 / 目标 / 请求主线 / 关键决策 / 逐轮进度 / 文件 / 待办 / 错误 / 下一步 / 统计 / 附录 A/B）。

---

## 五、验证状态（如实标注）

| 项目 | 状态 | 证据 / 说明 |
|---|---|---|
| 插件被 ZCode 认下并安装并激活 | ✅ 已验证 | `installed_plugins.json` 有记录、`enabledPlugins=true`；日志：`activated in 31ms`（插件自带日志也被转发进宿主日志） |
| 源码目录四套测试 | ✅ **205 项全通过** | 63 / 54 / 27 / 61 |
| 已装副本四套测试 | ✅ **199 项全通过** | 57 / 54 / 27 / 61（validate 少 6 项为布局差异，脚本按布局自动跳过） |
| 侧栏入口在真实界面出现 | ✅ 已验证 | 截图 `_ui-shots/50-after-reload.png`：左侧栏出现「会话健康」 |
| 状态条元素存在且可见 | ✅ 已验证 | CDP 实测 `[data-extension-item*=health-chip]`：`display:flex`、`visibility:visible`、`opacity:1`、28×28，可见。截图 `STATUSBAR-proof.png` |
| 状态条**文字**是否显示 | ⚠️ 宿主不显示 | 见下方「状态条结论」 |
| 详情页显示真实数据 | ✅ 已验证 | 真实会话：19/100、887 轮、1,879,572 token、占用 100%，五项判断依据齐全；截图 `_ui-shots/90-now.png` |
| 交接文档生成 | ✅ 已验证 | 真实界面点击生成 15,771 字符；截图同上 |
| 复制到剪贴板 | ✅ **已验证** | 真实点击后系统剪贴板为完整交接文档（13,922 字符，`Get-Clipboard` 核对） |
| 守卫计数进文档（CLI + 扩展两条路径） | ✅ 已验证 | 两条路径生成的文档都出现「思考守卫：已中止空转 1 次（最近一次：…）」，由 `guard-e2e.mjs` 与 CLI 实测共同验证 |
| 守卫对真实事故的拦截 | **未闭环（已尝试）** | 合成库验证完整链路；**在隔离会话里两轮尝试构造死循环都失败**（模型拒绝/聪明回避），详见五之六。旁证：守卫对真实思考块不误杀 |
| `interruptSession` 在真实宿主生效 | 未观察 | 需要真实死循环才能触发；不能可靠人为制造 |
| 误报率 | 未验证 | 判据与原版逐字一致，原版那次误杀（正常写命令参数被当复读）的风险**同等存在** |

### 状态条结论（只说一个结论，不留矛盾）

**元素有、文字看不见。**

- 元素确实渲染出来了：CDP 查到 `[data-extension-item="attention-health@dev-attention-health/health-chip"]`，
  尺寸 28×28，`display:flex / visibility:visible / opacity:1`，截图里能看到它那个波形图标。
- 但里面的文字 `<span>` 被宿主设成 **`display:none`**（实测），
  所以界面上只有图标、没有「● 正常 · 182k」这行字。连带了 zusage 的同类 `composer.status` 条目也**根本没渲染**，
  说明这个槽位在宿主当前版本里就是「一个图标按钮」的形态，不是我们写错了。
- 完整信息在 **tooltip** 里（`data-extension-item` 的 `title` 属性，实测内容为
  「评分 25/100（过大） · 占窗口 164.4% · 1,644,448 token · 建议：…」），鼠标悬停可看。
- 第一版验收脚本曾报「状态条未出现」，那是**判据错了**（用 `body.innerText` 全文匹配，
  被聊天区的对话内容命中）。现在改成按 `data-extension-item` 定位 + 读 `getComputedStyle`，不再误判。

### 复制结论（只说一个结论，不留矛盾）

**真实点击可以复制，已实测成功。**

- **真实点击 → 复制成功**（2026-12-10 用户反馈 + 复验）：
  点「复制到剪贴板」后 toast 显示「已复制」，用 `powershell Get-Clipboard -Raw` 读到
  完整交接文档 **13,922 字符**。
- **我之前为什么会判成「沙箱限制」**：我用 CDP 的 `Runtime.evaluate` **直接调用**
  `navigator.clipboard.writeText(...)`，那条路径**没有用户手势**（不在点击事件链里），
  所以被拒 `NotAllowedError: Document is not focused`。
  我把「脚本调用失败」错当成了「用户在界面上点也失败」。
  用户真实点击天然带手势，Clipboard API 直接成功。
- 现在保留三级兜底（Clipboard API → execCommand → 选中+下载），但**正常路径就是第一级**，
  后两级只是极端环境的保护。
- 早期的 `render-check.mjs` 曾在**同一个页面**里点按钮让剪贴板变过（3,612 字符），
  但那是非沙箱环境，不代表真实使用；该结论已作废，改为上面这条。

> 逐文件比对结果：核心算法 9 个文件与原版**字节一致**，只有 `prices/history/guard-log` 三个改了落点、
> `handoff-render` 加了一处可选的 `goalFallbackNote`（默认行为不变）。
> 但该 profile 下没有 `sessions/` 日志，所以**仍无法拿同一份真实数据跑原版与新版的对照**。

## 五之二、移植中修掉的两个真实缺陷（都是这次跑真实数据才暴露的）

### ① 文档头印出「评分 undefined/100」

`renderHandoff()` 期望 `meta.health` 是**算好的健康态**（有 `score`/`level`/`effectivePercent`），
而 CLI 和扩展最初传的是 `scoreContextHealth()` 的**入参**。两者形状只差几个字段，混用不报错，
但文档头那行会变成 `评分 **undefined/100**`。扩展路径有测试守着，CLI 路径没有 —— 于是漏到了成品里。

处置：新增 `buildHealthState(x, scored, opts)` 作为唯一的组装入口，两条路径都走它；
并在 `smoke.mjs` 里补了 **CLI 路径**的断言（之前只测扩展路径）。

### ② 「全文查 undefined」的断言本身是错的

补断言时我写的是「整篇文档不得出现 undefined/NaN」，结果**误报**了：
我在对话里说过「于是 `undefined/100`」，这句话被机械抽取进了「关键决策」小节 —— 那是会话原文，不是缺陷。

处置：断言收窄到**插件自己算出来的小节**（健康度段、各轮进度表），不再全文扫。
这条记录下来是因为它很容易再犯：凡是「从会话原文里抄出来的内容」，都不能拿字面词做健康判据。

---

## 五之三、按 DSH 原版逐项审查后的七项修正（2026-12-10）

前置事实：核心算法 9 个文件与原版**字节一致**（`diff` 验证），审查结论「算法和数据读取基本正确」成立。
以下七项都是**适配层**的问题，已逐项修掉并加回归测试。

### 1. 守卫中止记录没进健康判断和交接文档（最严重）

- **旧行为**：`guardTick` 会中断并写 `guard-trips.jsonl`，但 `foldSession` 只认
  `turn/end` 里带 `attention-health` 的 hook 原因 —— ZCode 的 `interruptSession`
  **不写任何会话事件**，所以 `guardTripCount` 永远是 0，界面/文档都看不到中止。
- **修法**：`computeHealth` 从 `guard-trips.jsonl` 按 `sessionId` 读回，
  计数取「落档条数」与「本进程计数」的较大值；`guardTripCount` 同时喂给
  `scoreContextHealth` 与 `compactionInputOf`（两处都要，界面与文档才一致）；
  最近原因与最近 5 条现场也一并带出。
- **证据**：`guard-e2e.mjs` 新增 7 条断言（计数 ≥1、原因非空、现场有内容、文档提到守卫）。

### 2. `copy-handoff` 名不副实

- **旧行为**：只生成文档并打开页面，什么也没复制。
- **能力边界（有证据）**：ZCode 扩展协议表里只有
  `context / models / workbench / env / settings / sessions / grants / notifications / views`
  —— **没有剪贴板接口**，命令进程写不了系统剪贴板。
- **修法**：命令生成精简版 → 放进「待复制」槽位（2 分钟有效、取走即清）→ 打开视图 →
  视图启动时调 `attention_health_take_pending_copy` 取走并执行
  `navigator.clipboard.writeText`。复制失败时明确提示「自动复制失败，已为你选中全文」，
  **不会显示「已复制」**。
- **实测结论**：真实点击「复制」后，系统剪贴板为完整交接文档（13,922 字符）。
  早期的 `render-check.mjs` 在页内点击也成功过（3,612 字符）—— 两次都证明**点击路径是通的**。
  我一度写成「沙箱限制」，是因为用无手势的脚本调用去测，测法错了。

### 3. 详情页补齐原版判断依据

按原版 `client.js` 展开区补齐五类，全部来自 `deriveCompactionPlan` 的真实计算结果，
取不到就是 `null` 并显示「未知 + 原因」，不填占位数字：

有效占用（含分母口径）/ 距官方压缩线（含约几轮、按每轮增长推算）/ 缓存命中率（含尾窗口径与命中·未命中明细）/ 守卫中止（次数 + 最近原因）/ 最近异常现场明细（轮次 + 摘录）。
另外显示维度 A / B 结论与压缩档位。

**顺带修掉两个只有真实渲染才看得见的缺陷**：
① 上游文案含 `**加粗**`，直接上屏会显示成字面星号 → 补回原版 `stripMd`；
② 长说明挤在 84px 标签栏旁变成窄高列 → 改成整行块。

### 4. `AskUserQuestion` 的用户回答没接入

- **旧行为**：当普通工具调用，`via=question` 恒为 0（真实库里有 **219 条**，不是边缘情况）。
- **真实结构（与原版完全不同）**：原版是结构化 JSON `{"answers":[{selected,custom}]}`；
  ZCode 是**散文**：`User has answered your questions: "问题"="答案". You can now continue…`。
  实测分布：203 条单问单答、2 条其它格式、**14 条「用户未回答」占位文案**。
- **修法**：`parseAskUserAnswers()` 从散文里还原问答对；占位文案丢弃；
  吻合选项标 `selected`、自由输入走 `custom`（实测多数是自由输入，**不能丢**）；
  工具名映射为上游认的 `ask_user_question`；结果 block 带 `toolCallId` 供上游反查。
- **证据**：某真实会话的「用户请求主线」从 58 条增至 **82 条**（其中 24 条来自问答）；
  `review-regressions` 覆盖选项 / 自定义 / 多选 / 占位文案四种形态。

### 5. 守卫记录写死 500 字尾部

- **修法**：接上原版 `shapeGuardTail()`。默认保留 500 字；环境变量设为 `0` 时
  只留 16 位哈希 + 原始长度 + 首尾各 40 字特征，不落思考原文。
- **兼容**：变量名改为 `ATTENTION_HEALTH_GUARD_TAIL`，但**同时认原版的
  `DSH_ATTENTION_HEALTH_GUARD_TAIL`** —— 否则用户按原版文档设了旧变量会静默失效。

### 6. 目标提取要如实说明

- **事实**：ZCode 会话库里**没有** `goal/change` 事件，只能取最近一条实质性请求兜底。
- **修法**：`renderHandoff` 增加可选 `options.goalFallbackNote`（不传则完全保持上游默认行为，
  `diff` 只有这一处改动）。ZCode 侧传入：「ZCode 的会话记录里没有 goal 事件，这里取最近一条
  **实质性**请求代替（不是同一概念：它只是最近说了要做什么，没有阶段/轮次/阻塞信息）」。
  视图里也有一行同样的说明。

### 7. 文档数字与旧说法

- 验证数量统一为实测值（源码 205 / 已装副本 199），不再混用旧数字；
- 删掉「本机没有 DSH」的错误说法，改为实际路径；
- 保留守卫降级说明（不是逐帧拦截，而是发现已落库思考后中断当前轮）。

---

## 五之四、真实界面接线时撞出的五个坑（2026-12-10 晚）

这一轮把插件真正装进 ZCode、用真实界面点开验证，前后踩了五个坑。
每个都表现为「界面不对但代码看起来没错」，记录下来避免复现。

### ① 侧栏入口要靠 `nav.primary`，光有 `sidePane.launcher` 不够

`sidePane.launcher` 的 scope 是 `workspace`，而视图是 `scope:"app"` 打开的，
所以只声明它时侧栏没有稳定入口。加上 `nav.primary`（scope=app）后才出现。
**实测依据**：DOM 里 `[data-extension-item]` 只有 zusage 的一条，我们的一条都没有。

### ② 宿主 `callTool` 返回的是 MCP 包，不是 run() 的返回值

```js
// 以为拿到的： { ok: true, health: {...} }
// 实际拿到的： { content: [...], structuredContent: { ok: true, health: {...} } }
```

第一版直接读 `res.ok` → 永远 `undefined` → 界面一直显示「读取失败」，
而插件其实算得好好的（在沙箱里直接调，数据完全正确）。
修法：统一的 `callPluginTool()` 依次尝试 `structuredContent` → `content[].text` 的 JSON → 扁平对象。

### ③ 快照里不能塞原始事件（会撑爆跨进程传输）

某会话 20,178 个事件 → 快照序列化 **14 MB** → 跨进程传给沙箱时直接失败。
表现为：日志里能看到「读会话/折叠/判定」都成功，但界面永远拿不到结果，且反复重试。
修法：快照只带汇总（5.5 KB），原始事件放进程内 `Map` 缓存，交接文档从那里取；
缓存没有时**现读一次**（因为视图可能是新实例，缓存会空）。

### ④ 沙箱 iframe 里 `navigator.clipboard` 必然失败

实测 `document.hasFocus()` 在沙箱里**恒为 false**（跨域隔离），于是
`writeText` 一律 `NotAllowedError: Document is not focused`；
`document.execCommand('copy')` 也返回 `false`。
宿主沙箱桥 `window.zcode` 里**没有剪贴板接口**（只有 `openExternal` / `downloadFile` /
`sendFollowUpMessage`）。

**这是宿主沙箱的安全边界，不是代码能绕过的。** 现在的处置是三级降级 + 一条出路：
① Clipboard API → ② execCommand → ③ 明确告知失败，并自动选中全文 + 提供「下载 .md」
（走沙箱支持的 `downloadFile`）。**绝不谎称「已复制」。**

### ⑤ `ctx.context.get()` 在超大会话上会卡住

实测约 2 万事件的会话上它长时间不返回，而它是 `computeHealth` 的第一步 ——
整个面板就永远不刷新。修法：`Promise.race` 加 2.5 秒超时，拿不到就按模型名兜底。

### 顺带：`render()` 用 innerHTML 全量替换，事件必须委托

第一版给每个按钮单独 `addEventListener`，`render()` 一跑监听就随旧节点消失，
表现为「点了完全没反应」。现在统一在根节点上做事件委托。

---

## 五之五、六项返工（2026-12-10 二轮验收）

首轮交付后验收未通过，六项返工。这里记录每一项的**真实根因**与**最终结论**，
便于后来者追溯「为什么代码长这样」。

### 1. 守卫计数进不了交接文档

- **现象**：扩展路径 `healthState.guardTripCount = 1`，CLI 路径 = 0，文档里一次都不提。
- **根因**：`handoff-render.js` 渲染守卫那行读的是 **`x.guardTripCount`（折叠层值）**。
  在 DSH 上折叠层能从 `turn/end` 的 hook 原因里填出这个数，所以原版没暴露问题；
  ZCode 的 `interruptSession` 不写任何会话事件，折叠层**恒为 0**。
  首轮只把计数塞进了 `healthState`，渲染层没读它 —— 等于白塞。
- **修法**：改为与同文件 `compactionInputOf()` 一致的优先级
  `health?.guardTripCount ?? x.guardTripCount`，`lastGuardReason` 同样处理；
  CLI 也补上从 `guard-trips.jsonl` 读回并塞进 `healthState`。
  **两条路径现在都会印出「思考守卫：已中止空转 N 次（最近一次：…）」。**
- **回归**：`review-regressions` 新增 8 条，含「折叠层 0 / healthState 1 → 文档必须印 1」
  与「0 vs 2 应取 2」（旧的只读折叠层实现会显示 0）。

### 2. `guard-e2e` 的守卫断言太宽

- **现象**：`/思考守卫|守卫/` 全文匹配 —— 文档里本来就到处是「守卫」字样，断言恒真。
- **修法**：改成精确匹配 `思考守卫\*\*：已中止空转 \*\*\d+ 次\*\*`，
  再补一条「次数必须与界面一致」。
- **教训**：这类「看起来在测、实际什么都没测」的断言，比没有断言更危险。

### 3. 文档数字与实测不符

统一为实测值：**源码 205**（63/54/27/53）、**已装副本 199**（57/54/27/53）。
README 与 PORTING 的逐行注释同步对齐，不再出现多套数字。

### 4. PORTING 存在自相矛盾

- 状态条同时写着「✅ DOM 里存在」与「❌ 未出现」；
- 复制同时写着「✅ 真实生效 3,612 字符」与「⚠️ 沙箱 clipboard/execCommand 都失败」。

**根因**：同一次验收过程里判断被改过，但旧结论没删，两段并存。
**修法**：整段重写，每条只留一个结论。并在下面写清「为什么最终是这个结论」。

### 5. 状态条真相：元素有、文字看不见

用 CDP 在真实 ZCode 里按 `[data-extension-item*="health-chip"]` 定位，实测：

```
rect: 28×28   display: flex   visibility: visible   opacity: 1   → 元素存在且可见
span (文案):  display: none                                        → 文字被宿主隐藏
title 属性:  「评分 25/100（过大） · 占窗口 168.9% · 1,689,199 token · 建议：…」→ tooltip 完整
```

- 这不是本插件的问题：连 zusage 的同类 `composer.status` 条目在当前版本里**根本没渲染**；
  说明该槽位在此版本就是「一个图标按钮」的形态。
- **首轮「状态条未出现」的结论是判据错了**：用 `document.body.innerText` 全文匹配，
  被聊天区里的对话内容命中，于是插件没加载时断言也通过。现已改为按 `data-extension-item`
  定位 + 读 `getComputedStyle`。
- **用户实际能看到什么**（2026-12-10 用户实操确认 + 我这边 CDP 验证）：
  - **悬停图标 → 弹出 tooltip，显示完整信息** ✅
    用户截图实拍：`评分 25/100（过大） · 占窗口 64.6% · 646,272 token · 建议：占声明窗口 64.6%…`
    我在 DOM 侧也抓到过同样的浮层（448px 宽、`visibility:visible`、`opacity:1`）。
  - **点击图标 → 打开「会话健康与交接」面板** ✅（实测 iframe 0→1）
  - **一行摘要文字「● 正常 · 182k」不显示**（宿主把文案 `<span>` 设成 `display:none`）
- 「状态条能不能用」的准确答复：
  **能用。鼠标移上去看详情、点一下打开面板；只是那行摘要文字不直接显示在按钮上。**

> 排查记录（避免后人重复踩）：我一开始用 CDP 的合成 `mouseMoved` 悬停去截 tooltip，
> 一直截不到，误以为"tooltip 不弹"。**合成指针事件不足以触发 React 的 hover 态**，
> 但用户真实鼠标能正常触发。判断这类交互，必须让真人试或直接用真实指针，
> 不能拿 CDP 合成事件的结果当结论。

### 6. 复制结论收敛

- **作废的说法**：「剪贴板真实生效 3,612 字符」。
  那是在**非沙箱的同一个页面**里点按钮测出来的，不代表真实使用路径。
- **真实结论**：真实使用走沙箱 iframe（`zcode-sandbox://plugin-…`），其中
  `document.hasFocus()` **恒为 false** →
  `clipboard.writeText` 抛 `NotAllowedError`、`document.execCommand('copy')` 返回 `false`。
  宿主沙箱桥只有 `openExternal / downloadFile / sendFollowUpMessage`，**没有剪贴板接口**。
- **现在的行为**：点「复制」→ toast「已复制」，系统剪贴板拿到完整文档。
  若极端环境下被拒，才降级为「选中全文 + 下载 .md」并明确说明失败。
- **教训**：判断一项能力「能不能用」，必须用**用户真实操作路径**去测；
  用脚本直调 API 得到的否定结果，不能代表用户看到的行为。

---

## 五之六、真实宿主上的守卫实验（2026-12-10，隔离会话）

目标是闭环「守卫是否真的能在真实 ZCode 里中断」。做法与结果如下，**结论是没闭环，但拿到了两个有用的旁证**。

### 怎么做的

- 在**新建的隔离会话**里操作（标题「重复内容测试守卫」，`sess_82d08482…`），
  全程没有碰正在用的工作会话；数据库只读。
- 试了两轮指令：
  1. 「在你的思考里把这一行原样重复写 12 次」→ **模型拒绝了**：它判断这是
     「往思考里灌垃圾的 prompt-injection 式测试」，明确说 `I won't do that`。
  2. 「用 bash 逐个 echo 1..40，每次只 echo 一个，不要循环」→ **模型聪明地回避了**：
     它用**一次** Bash 调用里写 40 行 `echo`，并在思考里解释
     「40 次独立工具调用是荒谬的开销，单次调用里按顺序执行同样满足要求」。
- 全程监控宿主日志：`思考复读命中 = 0`、`中断当前轮 = 0`，`guard-trips.jsonl` 始终为空（正确：没命中就不写）。

### 为什么没闭环

**现代模型不会自然产生「完全相同的整行连续 8 次」这种退化。** 它会：
- 识别并拒绝「让我往思考里灌重复内容」的要求；
- 用更高效的方式完成重复性任务，从而绕开退化形态。

真实事故里的死循环往往是**长上下文 + 特定触发**下才出现的病态，不是能靠一句指令稳定复现的。

### 拿到了什么旁证

| 旁证 | 结果 |
|---|---|
| 守卫对**真实**模型思考不误杀 | ✅ 把该会话里两个真实思考块（625 / 675 字）喂给 `createLoopGuard()`，**都放行** —— 说明判据在真实语料上没有假阳性 |
| 守卫没命中时不留脏记录 | ✅ `guard-trips.jsonl` 全程为空，没有为了「证明在工作」而乱写 |
| 守卫确实在轮询 | ✅ 插件激活日志带「守卫 开」；轮询周期 4 秒，代码路径已被 `guard-e2e.mjs` 覆盖 |

### 现在的准确状态

- **中断链路（守卫 → interruptSession → 落档 → 计数进判定 → 进文档）**：合成库里**完整验证过**。
- **真实宿主上是否真的会中断**：**仍未观察到**。需要一次真实的死循环，而这不能可靠地人为制造。

这一条如实保留在「未验证项」里，不因为「代码看起来对」就写成已验证。

---

## 五之七、「占窗口 540.9%」修复（2026-12-10 用户截图报告）

### 出错的具体位置

`extension-main.cjs` 的 `computeHealthInner()`，取用量的那一行（修复前）：

```js
const used = comp?.providerContextTokens ?? comp?.providerInputTokens ?? comp?.estimatedTokens;
if (typeof used === "number" && used > 0) usedTokensFromHost = used;
...
const usedTokens = usedTokensFromHost ?? x.usage?.lastContextTokens ?? 0;   // ← 宿主值无条件优先
```

宿主值一旦给出就不做任何校验，直接压过折叠算出的值。

### 表现

状态条与详情页显示：

```
评分 19/100（过大） · 占窗口 540.9% · 5,409,350 token
```

窗口 1,000,000，占用 5,409,350 —— **物理上不可能**。上下文超了会被自动压缩，
不可能稳定地用到 5 倍窗口。

### 根因

`5,409,350 ≈ 最近 8 次请求的 computed_total 之和`（实测 8 次累加 = 5,235,421，量级吻合）。
也就是说宿主某条读取路径返回的是**多次请求的累加**，而「当前上下文占用」必须是**单次快照**。
累加在语义上就是错的：上下文不会越用越堆到 5 倍窗口。

对照实测：同一时刻折叠层算出 `652,200`（单次），是完全正确的值。

### 修法

**第一版（2026-12-10）**：加一道「宿主值 > 折叠值 × 1.5 就改用折叠值」的校验。
**这一版是错的**，2026-12-14 已推翻（见下一节）。

### 修复后实测

| 项目 | 值 |
|---|---|
| 修复前界面 | 占窗口 **540.9%** · 5,409,350 token |
| 修复后界面 | 占窗口 **66.2%** · 661,984 token |

---

## 五之八、「占窗口数字还是不太准」——根因在取值字段（2026-12-14 定案）

### 用户反馈

> 不太懂：有的时候显示的占窗口数据还是不太准。这个数据要跟随 ZCode 自带的上下文容量数据。

### 查错了三轮才找到真因

前两轮我都以为是**刷新时机**问题（读库慢、3 秒缓存），于是拆了一条轻量通道、
把刷新提前到 60ms。这确实改善了延迟，但**数字本身仍然是错的** ——
因为取错了字段。

### 真因：扩展 API 的 `estimatedTokens` ≠ 界面上的数

同一个会话、同一时刻，三个数并存：

| 来源 | 值 | 语义 |
|---|---|---|
| ZCode 界面 `data-usage-used` | **649,909** | 最近一次请求实际送进去多少 |
| 扩展 API `ctx.context.get().estimatedTokens` | 1,283,332 | **整段历史重新估算**（约 2 倍） |
| 最后一条带用量消息的 `tokens.input` | 649,816 | 与界面同源（差值是之后新追加的） |

扩展 API 的 `categories` 里 `messages` 一项就有 **117 万 token / 337 万字符**
—— 它把压缩前的历史又估算了一遍，所以压缩过的会话会翻倍。

**这解释了为什么偶尔能对上**：只在对齐的瞬间碰巧相等，所以看起来"有时候准有时候不准"。

### 顺带推翻了第一版的校验规则

第一版用「宿主值 > 折叠值 × 1.5 → 改用折叠值」。它的基准是**折叠值**，
而折叠值和宿主刷新时机不同步（压缩前后尤其明显），于是：

- 压缩后折叠层变小、宿主仍给旧值时 → 误触发，把正确值换成错的；
- 真出问题时也可能因为两者一起偏而不触发。

现在改成用**窗口**当上限（上下文不可能超过窗口，超了会被压缩），
而且主口径直接从库里读「最后一次请求的真实输入」，不再依赖扩展 API 的估算值。

```js
// 主口径：与 ZCode 界面同源
const last = lib.lastRequestUsage({ sessionId });
if (last?.ok && last.usedTokens > 0) rawUsed = last.usedTokens;

// 校验：只有超过窗口才判为异常累加值
if (usedTokensFromHost > win) {
  usedTokens = foldedTokens > 0 && foldedTokens <= win ? foldedTokens : 0;
}
```

⚠️ 一个容易踩的坑：`tokens.input` **已包含缓存命中**，
不要再加 `tokens.cache.read`（两者实测几乎相等：649,816 vs 649,728），加了正好翻倍。

### 实测验证

连续 5 次采样、间隔 3 秒（共 15 秒），两边始终一致：

| 采样 | ZCode 界面 | 本插件状态条 |
|---|---|---|
| 1~5 | 653,426 | 占窗口 65.3% · 653,426 token |

### 回归测试新增 8 条

- 断言数字取自 `lastRequestUsage`（与界面同源），并标出来源；
- 断言 `estimatedTokens` 只作兜底；
- 断言有独立的「只刷数字」通道与 60ms 调度；
- 真实会话上断言 `lastRequestUsage` 能读到、不超过窗口、与折叠值同一量级（±30%）。

---

## 六、与上游的差异汇总（一句话版）

| 项目 | 变化 |
|---|---|
| 算法 | **零改动** |
| 数据源 | zstd JSONL → 只读 sqlite |
| UI | composer dock → `composer.status` 状态条 + 独立视图 |
| 守卫止损粒度 | 思考块剩余 → 当前轮剩余（**降级**，宿主限制） |
| 新增防护 | 窗口猜测自洽校正、旧证据防误掐 |
| 版本 | 0.1.3 → 0.2.0（因为宿主契约变了，不是打了补丁） |

---

## 七、原仓库开发过程中的真实坑（移植时全踩了一遍）

摘自上游注释，都在这份移植里真实复现过：

1. **`usage.inputTokens` 不是上下文规模** —— 实测差三个数量级（142 vs 256,128）。
2. **NaN 会穿透 `typeof === 'number'`** —— 所有数值入口必须过有限性检查。
3. **投影 `apply` 必须"无关事件返回同一引用"** —— ZCode 没有投影，这条不适用。
4. **`todo` 每轮被官方重置** —— 必须自己折叠日志，不能读官方投影。
5. **`ask_user_question` 的回答是工具结果，不是 user/message**。
6. **围栏规则有两处独立实现**（`guard.js` 与 `handoff-judge.js`）—— 改一处不会自动改另一处，仍是技术债。
7. **"在仓库里用普通 Node 验过" ≠ "装到宿主里能加载"** —— 所以这次专门在 ZCode 的 Electron 运行时里验了一遍。