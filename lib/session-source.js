/**
 * ZCode 会话数据源 —— 把本地 sqlite 里的会话折叠成**原插件认识的事件流**。
 *
 * ## 为什么需要这一层
 *
 * 原插件（DSH 版）吃的是 DSH 自己的 append-only 事件日志（`session/*.jsonl.zstd`），
 * 事件类型是 `turn/start`、`assistant/message`、`tool/call` 那一套。
 * ZCode 把会话存在 `~/.zcode/cli/db/db.sqlite` 里，结构完全不同：
 *
 *   session        会话行（id / title / directory / time_created）
 *   message        消息行（data 里是 role + tokens + anchor.turnId + semantics）
 *   part           消息的组成部分（text / reasoning / tool / step-start / compaction …）
 *   model_usage    逐次模型请求的真实账单（token 分解、finish_reason、错误）
 *   todo           待办快照
 *
 * 所以这里做的是**单向翻译**：sqlite 行 → 原算法的 15 种事件。
 * 翻译完就可以原样调用上游那套判据、折叠、渲染，一行算法都不改。
 *
 * ## 三个必须记住的字段口径差异（都踩过）
 *
 * 1. **`input_tokens` 已含缓存命中**。ZCode 的 `computed_total_tokens = input_tokens +
 *    output_tokens`，且全库 0 行出现 `cache_read > input`。上游 DSH 的
 *    `usage.inputTokens` 只算**未命中**部分，所以直接用上游的
 *    `contextTokensOf()` 会把命中算两遍（实测 21,424 → 报 25,935）。
 *    这里把 `input_tokens` 拆成 `inputTokens = input - cacheRead` 再交出去，口径就对齐了。
 *
 * 2. **用户消息必须过滤**。ZCode 的 `message` 表里 role=user 的行绝大多数是运行时塞的
 *    系统提醒（`semantics.origin === 'agent_runtime'`、`synthetic: true`）。只有
 *    `origin === 'real_user'` 才是人真正敲进去的话。
 *
 * 3. **轮次边界用 `anchor.turnId`**，不是时间戳。同一条 turn 里可以有几十条消息。
 *
 * ## 与上游一样：全程零模型调用、不联网
 *
 * @module session-source
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
// ⚠️ 本模块是 ESM，**没有全局 `require`**。要同步加载 CJS 内置模块（node:sqlite）
// 必须用 createRequire —— 直接写 `require(...)` 会抛 ReferenceError，
// 而这个错被外层 catch 吞掉后表现为「一个会话都找不到」，极难查（实测踩过）。
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** 一次读取里 part 的默认上限（防超大数据库把内存吃满）。 */
const DEFAULT_PART_LIMIT = 200000;

/* ─────────────────────────── 数据库定位 ─────────────────────────── */

/**
 * 候选数据库路径（按优先级）。
 *
 * ZCode 桌面版把库放在 `<HOME>/.zcode/cli/db/db.sqlite`；`ZCODE_DB_PATH` 可显式覆盖，
 * 供测试与多安装目录使用。
 *
 * @returns {string[]}
 */
export function candidateDbPaths() {
  // 显式指定的路径是**权威**的：设了它就不再回落到默认位置。
  // 理由：悄悄回落会让「我明明指了库，它却读了另一个」这种问题极难查
  //（上游对同类问题的结论是「缺数据就说缺，不要假装成功」）。
  const explicit = process.env.ZCODE_DB_PATH;
  if (typeof explicit === 'string' && explicit.trim()) return [path.resolve(explicit.trim())];

  const out = [];
  if (process.env.ZCODE_HOME) {
    out.push(path.join(process.env.ZCODE_HOME, 'cli', 'db', 'db.sqlite'));
  }
  out.push(path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite'));
  return out;
}

/**
 * 找到实际可用的数据库文件。
 *
 * @returns {{ok: true, path: string} | {ok: false, reason: string}}
 */
export function locateDb() {
  const tried = [];
  for (const p of candidateDbPaths()) {
    tried.push(p);
    try {
      if (fs.statSync(p).isFile()) return { ok: true, path: p };
    } catch {
      /* 下一个 */
    }
  }
  return { ok: false, reason: `找不到 ZCode 会话数据库（试过：${tried.join(' / ')}）` };
}

/* ─────────────────────────── 行解析小工具 ─────────────────────────── */

const parseJson = (text) => {
  if (typeof text !== 'string' || !text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** 有限正数，否则 0（上游对 NaN 有明确戒备，这里提前挡住）。 */
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const int = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * 把 ZCode 的 token 口径翻译成上游期望的 DSH 口径。
 *
 * 关键：`input_tokens` 含缓存命中，必须先减掉，否则 `contextTokensOf()`
 * 会把它和 `cacheReadTokens` 再相加一遍。
 *
 * @param {object} usage - ZCode 的一次请求用量（来自 message.tokens 或 model_usage 行）
 * @returns {object} 上游 `usage` 形状
 */
export function adaptUsage(usage) {
  if (!usage || typeof usage !== 'object') {
    return { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0 };
  }
  const total = num(usage.total ?? usage.computedTotal ?? usage.totalTokens);
  const out = num(usage.output ?? usage.outputTokens ?? usage.output_tokens);
  const reasoning = num(usage.reasoning ?? usage.reasoningTokens ?? usage.reasoning_tokens);
  // ⚠️ message.tokens 的缓存字段是**嵌套的** `cache: { read, write }`；
  //    model_usage 的才是平铺的 `cache_read_input_tokens`。两种都要认。
  const cacheRead = num(
    usage.cacheRead ?? usage.cache_read_input_tokens ?? usage.cacheReadTokens ?? usage.cache?.read,
  );
  const rawInput = num(usage.input ?? usage.inputTokens ?? usage.input_tokens);

  // 未命中 = 输入总量 − 缓存命中（负数夹到 0：畸形数据不该算出负值）
  const missInput = Math.max(0, rawInput - cacheRead);

  return {
    // 上游 contextTokensOf 优先读 totalTokens；没有就三项相加，所以这里给准确的 total
    totalTokens: total > 0 ? total : rawInput + out,
    inputTokens: missInput,
    outputTokens: out,
    cacheReadTokens: cacheRead,
    reasoningTokens: reasoning,
  };
}

/**
 * 判一条 message 行是不是**人真正写的话**。
 *
 * ZCode 把所有运行时注入（环境快照、系统提醒、日期、hook 背景）都记成 role=user，
 * 直接把它们当"用户请求"会让交接文档全是噪声 —— 实测一条会话 39 条 user 行里只有 1 条是
 * 真人输入。
 */
function isRealUserMessage(data) {
  if (!data || data.role !== 'user') return false;
  const semantics = data.semantics;
  if (!semantics) return false;
  if (semantics.origin === 'real_user') return true;
  // 兼容：显式标了 uiVisibility=visible 且不 synthetic 的也算（不同版本字段略有差异）
  return semantics.uiVisibility === 'visible' && data.synthetic !== true;
}

/**
 * 从 tool part 里取出文件名与操作（用于「涉及的文件」一节）。
 *
 * ⚠️ 上游 `foldSession` 只认**小写**工具名（`write` / `edit` / `str_replace_editor`），
 * 而 ZCode 的工具名是 `Write` / `Edit`。所以这里在**翻译阶段**就把名字映射成小写，
 * 而不是去改上游算法 —— 上游那套判据要跟原版逐字对得上，改它等于让移植版失去可比性。
 *
 * @returns {{path: string, op: string} | undefined}
 */
function fileMutationOf(tool, input) {
  if (!input || typeof input !== 'object') return undefined;
  const p = input.file_path ?? input.path ?? input.filePath;
  if (typeof p !== 'string' || !p) return undefined;
  if (tool === 'Write') return { path: p, op: 'create/overwrite' };
  if (tool === 'Edit' || tool === 'MultiEdit' || tool === 'NotebookEdit') return { path: p, op: 'edit' };
  return undefined;
}

/**
 * ZCode 工具名 → 上游认识的工具名。
 *
 * 上游的文件清单与「命令行写文件」启发式都按 DSH 的工具名硬编码（见 `handoff-fold.js`
 * 的 `fileMutationOf` / `COMMAND_TOOLS`）。统一在这里翻译，上游一个字符都不动。
 *
 * @param {string} name
 * @returns {string}
 */
export function adaptToolName(name) {
  if (typeof name !== 'string' || !name) return String(name ?? 'unknown');
  const map = {
    Write: 'write',
    Edit: 'edit',
    MultiEdit: 'edit',
    NotebookEdit: 'edit',
    Bash: 'bash',
    Shell: 'bash',
    Read: 'read',
    Grep: 'grep',
    Glob: 'glob',
    // 上游 `foldSession` 靠这个名字判断「这条工具结果里装的是用户问答」，
    // 名字对不上就整段丢掉（实测：不改这里，219 条问答一条都进不了交接文档）。
    AskUserQuestion: 'ask_user_question',
  };
  return map[name] ?? name;
}

/** 能从命令行里看出"在写文件"的 shell 工具名（与上游 COMMAND_TOOLS 对应）。 */
export const SHELL_TOOLS = new Set(['Bash', 'Shell', 'bash', 'pwsh', 'powershell']);

/* ─────────────────────────── 读库 ─────────────────────────── */

/**
 * 打开数据库（只读）。
 *
 * 用 Node 内置 `node:sqlite`（Node ≥ 22.5），不引第三方依赖。
 * 只读打开 = 不会干扰正在运行的 ZCode。
 *
 * @param {string} file
 * @returns {import('node:sqlite').DatabaseSync}
 */
function openReadOnly(file) {
  // 动态 require：不让模块加载期就硬依赖 node:sqlite，便于在旧 Node 上给出人话错误
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch {
    const err = new Error(
      '当前 Node 没有内置 node:sqlite（需要 ≥ 22.5）。请用 ZCode 自带的运行时，或用 node 22.5+ 运行。',
    );
    err.code = 'SQLITE_UNAVAILABLE';
    throw err;
  }
  return new DatabaseSync(file, { readOnly: true });
}

/**
 * 列出最近的会话（供界面选择/诊断）。
 *
 * @param {object} [options]
 * @param {number} [options.limit]
 * @returns {Array<{id: string, title: string, directory: string, timeCreated: number, timeUpdated: number}>}
 */
export function listSessions({ limit = 20 } = {}) {
  const found = locateDb();
  if (!found.ok) return [];
  let db;
  try {
    db = openReadOnly(found.path);
    return db
      .prepare(
        `SELECT id, title, directory, time_created, time_updated
           FROM session
          WHERE time_deleted IS NULL
          ORDER BY time_updated DESC
          LIMIT ?`,
      )
      .all(Math.max(1, Math.min(200, limit)))
      .map((r) => ({
        id: r.id,
        title: r.title,
        directory: r.directory,
        timeCreated: r.time_created,
        timeUpdated: r.time_updated,
      }));
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * 窗口猜测的**自洽性校正**（移植时新增，原版没有这个问题）。
 *
 * ## 为什么必须有
 *
 * 原版从 DSH 的 `request/context` 事件里拿的窗口是**模型自己声明的真值**，不存在猜。
 * 移植后宿主不给窗口时只能按模型名猜 —— 而猜错会产生**物理上不可能**的结论：
 * 实测某会话真实用量 274,811 token，按 `deepseek → 128000` 猜，算出「占用 214%」、
 * 评分 25/critical。可这个会话当时正在正常运行，说明窗口必然 ≥ 274,811。
 *
 * 「已用 token 超过窗口」这件事本身**不可能发生**（压缩是瞬时事件，稳态不会越界），
 * 所以它反过来证明**猜的窗口是错的**。正确的处置不是照单全收这个百分比，
 * 而是把它降级成「窗口未知」—— 上游的原则同样是「不确定就不判」，不是「拿错的数硬判」。
 *
 * @param {number|null} window - 候选窗口（可能是猜的）
 * @param {number} observedMaxTokens - 该会话实际观测到的最大 token 用量
 * @param {'host'|'guessed'|'unknown'} source - 窗口来源
 * @returns {{window: number|null, source: 'host'|'guessed'|'unknown', corrected: boolean}}
 */
export function reconcileWindow(window, observedMaxTokens, source) {
  // 宿主给的是权威值，不做推断性校正（宿主可能知道压缩后的真实窗口）
  if (source === 'host' && typeof window === 'number' && window > 0) {
    return { window, source: 'host', corrected: false };
  }
  const observed = num(observedMaxTokens);
  if (typeof window !== 'number' || window <= 0) {
    return { window: null, source: 'unknown', corrected: false };
  }
  // 猜的窗口小于实测用量 → 这个猜测已被证伪，不能再拿来算百分比
  if (observed > 0 && observed > window) {
    return { window: null, source: 'unknown', corrected: true };
  }
  return { window, source, corrected: false };
}

/**
 * 这个会话**现在是否正在跑模型请求**。
 *
 * ## 为什么守卫必须先问这一句
 *
 * 守卫的证据是「库里最近的思考块」，而思考块**生成完才落库**。于是存在一个危险时序：
 * 用户看到某段思考复读 → 中止 → 十分钟后回来继续干别的 →
 * 守卫又扫到那块**旧证据**，把**新的这一轮**给掐了。
 *
 * 「有正在跑的请求」是唯一能证明"证据归属于当前活动轮"的廉价信号
 * （`visibleSessions()` 里没有运行状态字段，只有 sessionId/workspace/isDraft/focused）。
 *
 * @param {string} sessionId
 * @returns {{ok: true, running: boolean} | {ok: false, reason: string}}
 */
export function hasRunningRequest(sessionId) {
  const found = locateDb();
  if (!found.ok) return { ok: false, reason: found.reason };
  let db;
  try {
    db = openReadOnly(found.path);
    const row = db
      .prepare(
        `SELECT
           (SELECT count(*) FROM model_usage
             WHERE session_id = ? AND status = 'running') AS running_models,
           (SELECT count(*) FROM tool_usage
             WHERE session_id = ? AND status = 'running') AS running_tools`,
      )
      .get(sessionId, sessionId);
    // 工具在跑也算「这一轮还活着」——思考复读往往发生在工具循环里
    const running = int(row?.running_models) > 0 || int(row?.running_tools) > 0;
    return { ok: true, running };
  } catch (e) {
    return { ok: false, reason: `查询运行状态失败：${e?.message ?? e}` };
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * 解析 ZCode `AskUserQuestion` 的回答。
 *
 * ## 为什么需要专门解析（与原版的根本差异）
 *
 * 原版（DSH）里 `ask_user_question` 的工具结果是**结构化 JSON**：
 * `{"answers":[{"selected":["A","B"],"custom":"…"}]}` —— 直接读字段就行。
 *
 * ZCode 完全不是这样。实测 219 条 AskUserQuestion 记录，真实结构是：
 *
 * ```json
 * { "output": "User has answered your questions: \"问题原文\"=\"用户答案\". You can now continue…" }
 * ```
 *
 * 即**一句话散文**，答案嵌在引号里。而且：
 *   · 答案可能是**自由输入**（根本不在选项 label 里），比如
 *     「暂时不激活，但要给我永久性的去掉或隐藏」——三个选项里都没有这句；
 *   · 多选题的多个选项在 ZCode 里通常也压成一句（选项间用顿号）；
 *   · 还有 14 条是「用户没有回答」的占位文案，这种**必须丢弃**，
 *     否则会把系统的「继续按你的最佳判断做」当成用户偏好写进交接文档。
 *
 * 所以这里做的是**从散文中还原「问了什么 → 答了什么」**，而不是读字段。
 * 还原不出的部分不猜：宁可少一条，也不能编一条用户没说过的话。
 *
 * @param {string} output - `part.state.output`
 * @returns {Array<{question: string, answer: string}>} 解析出的问答对（可能为空）
 */
export function parseAskUserAnswers(output) {
  const text = String(output ?? '');
  if (!text) return [];

  // 「用户没有回答」的占位文案：不是用户输入，一条都不能收
  if (/did not provide answers?/i.test(text)) return [];
  if (/no answer/i.test(text) && !/answered your questions/.test(text)) return [];

  const seg = text.match(/User has answered your questions:\s*([\s\S]*?)(?:\.\s*You can now continue|$)/);
  const body = seg ? seg[1] : text;

  const out = [];
  // 引号内可能还有转义引号，用非贪婪 + 成对匹配
  const pairRe = /"([^"]*)"\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = pairRe.exec(body)) !== null) {
    const question = m[1].trim();
    const answer = m[2].trim();
    if (!answer) continue;
    // 占位式答案（"User declined…" 之类）不算真实回答
    if (/^(declined|skipped|no answer|cancelled)/i.test(answer)) continue;
    out.push({ question, answer });
  }

  // 兜底：没有成对结构但有内容，也不当成答案（避免把整段散文变成「用户请求」）
  return out;
}

/**
 * 判断一次 AskUserQuestion 的回答是否**吻合某个选项**（用于标记选择来源）。
 *
 * ZCode 里答案可能自由输入，所以不能让「没匹配上」变成「丢掉了」——
 * 匹配不上就原样保留答案，只是不标选项名。
 *
 * @param {string} answer
 * @param {Array<{label?: string}>} options
 * @returns {string|null} 匹配到的选项 label
 */
export function matchOption(answer, options) {
  const a = String(answer ?? '').trim();
  if (!a || !Array.isArray(options)) return null;
  for (const o of options) {
    if (typeof o?.label !== 'string') continue;
    if (a === o.label || a.includes(o.label) || o.label.includes(a)) return o.label;
  }
  return null;
}

/**
 * 把折叠结果 + 评分结果组装成**渲染层要求的健康态**。
 *
 * ## 为什么必须有这个函数（移植时踩过的坑）
 *
 * `renderHandoff()` 期望的 `meta.health` 是一个**已经算好的健康态**
 * （有 `score` / `level` / `effectivePercent` / `repeatWorst` …），
 * 不是 `scoreContextHealth()` 的**入参**。两者形状只差几个字段，混用不会报错，
 * 但文档头部会印出 `评分 **undefined/100**` —— 实测就这么漏出去过一次。
 *
 * 而且渲染层只有在 `health === null` 时才自己补算（`healthFromLog` 分支），
 * 传一个"半成品"对象进去它会当成"宿主给的权威态"直接用。
 *
 * 所以：**CLI 与扩展统一走这里**，不要各自拼对象。
 *
 * @param {object} x - `foldSession()` 的返回
 * @param {object} scored - `scoreContextHealth()` 的返回
 * @param {object} [opts]
 * @param {number} [opts.usedTokens] - 覆盖用量（宿主给的值可能更准）
 * @param {number|null} [opts.contextWindow]
 * @returns {object} 渲染层可直接用的健康态
 */
export function buildHealthState(x, scored, opts = {}) {
  const usedTokens =
    typeof opts.usedTokens === 'number' && opts.usedTokens > 0
      ? opts.usedTokens
      : (x?.usage?.lastContextTokens ?? 0);
  const contextWindow =
    typeof opts.contextWindow === 'number' && opts.contextWindow > 0
      ? opts.contextWindow
      : (x?.requestContext?.contextWindow ?? null);

  return {
    score: scored.score,
    level: scored.level,
    findings: scored.findings,
    usedTokens,
    contextWindow,
    effectivePercent: scored.effectivePercent,
    windowPercent: scored.windowPercent,
    // 退化信号：渲染层要用它们决定写哪几行
    repeatWorst: x?.repeatWorst ?? 0,
    degradedReplies: x?.degradedReplies ?? 0,
    replyReasons: x?.replyReasons ?? [],
    reasoningLoop: x?.reasoningLoop ?? 0,
    reasoningFlags: x?.reasoningFlags ?? 0,
    reasoningWorstRepeat: x?.reasoningWorstRepeat ?? 0,
    reasoningWorstTokens: x?.reasoningWorstTokens ?? 0,
    reasoningReasons: x?.reasoningReasons ?? [],
    summaryCount: scored.summaryCount ?? x?.summaryCount ?? 0,
    guardTripCount: x?.guardTripCount ?? 0,
    // 最近一次中止原因也要带上：渲染层会写进「（最近一次：…）」，
    // 只给次数不给原因，读者不知道当时到底拦了什么。
    lastGuardReason: x?.lastGuardReason ?? null,
    model: x?.requestContext?.model ?? null,
  };
}

/**
 * 会话的**压缩统计**（供扩展判断"压缩是否刚发生"，决定缓存要不要失效）。
 *
 * ## 为什么要单独一个轻量查询
 *
 * 压缩会改写已有 part（内容替换成摘要），**总字节数几乎不变、mtime 也可能同毫秒**，
 * 所以「mtime + size」这个缓存键**感知不到压缩**。结果是：压缩横幅显示 91%→3%，
 * 状态条却还挂着压缩前的大数（2026-12-13 用户报告）。
 *
 * 这里只查 `count + 最后一次的 pre/post token`，按 time_created 排序取一条，
 * 代价远低于全量折叠。
 *
 * @param {object} options
 * @param {string} options.sessionId
 * @returns {{ok: true, count: number, lastPre: number|null, lastPost: number|null, lastId: string|null}
 *          | {ok: false, reason: string}}
 */
export function compactionStats({ sessionId }) {
  const found = locateDb();
  if (!found.ok) return { ok: false, reason: found.reason };
  let db;
  try {
    db = openReadOnly(found.path);
    const row = db
      .prepare(
        // 只数**真正的压缩记录**：同一次压缩会产生两个 part ——
        // 一个「边界标记」（有 compactBoundary、没有 timelineStatus），
        // 一个「摘要记录」（有 timelineStatus）。全算会把次数虚增近一倍
        // （实测某会话 17 个 part，实际只有 9 次压缩）。
        // 判据用 `"timelineStatus"`：它同时覆盖 completed 与 interrupted，
        // 而边界标记完全没有这个字段。
        `SELECT count(*) AS c FROM part
          WHERE session_id = ?
            AND data LIKE '{"type":"compaction"%'
            AND data LIKE '%"timelineStatus"%'`,
      )
      .get(sessionId);

    // 最后一次带 token 数的压缩记录（边界标记那种没有 pre/post，必须过滤）
    const last = db
      .prepare(
        `SELECT data, time_created FROM part
          WHERE session_id = ?
            AND data LIKE '{"type":"compaction"%'
            AND data LIKE '%"timelineStatus"%'
          ORDER BY time_created DESC LIMIT 1`,
      )
      .get(sessionId);

    let lastPre = null;
    let lastPost = null;
    let lastId = null;
    if (last) {
      const d = parseJson(last.data);
      if (d) {
        lastPre = typeof d.preCompactTokenCount === 'number' ? d.preCompactTokenCount : null;
        lastPost = typeof d.truePostCompactTokenCount === 'number' ? d.truePostCompactTokenCount : null;
        lastId = typeof d.operationId === 'string' ? d.operationId : null;
      }
    }
    return { ok: true, count: int(row?.c), lastPre, lastPost, lastId };
  } catch (e) {
    return { ok: false, reason: `读取压缩统计失败：${e?.message ?? e}` };
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * 取「ZCode 界面那个上下文占用数」—— 也就是最后一次请求的真实输入 token。
 *
 * ## 为什么必须单独查（2026-12-14 定案）
 *
 * 扩展 API `ctx.context.get()` 返回的 `estimatedTokens` **不是**界面上的那个数。
 * 实测同一个会话同一时刻：
 *
 *   | 来源 | 值 |
 *   |---|---|
 *   | ZCode 界面 `data-usage-used` | 649,909 |
 *   | 扩展 API `estimatedTokens` | 1,283,332 |
 *   | 最后一次请求的 `message.tokens.input` | 649,816 |
 *
 * `estimatedTokens` 是把**整段历史重新估算一遍**（它的 categories 里
 * `messages` 一项就有 117 万 token / 337 万字符），所以压缩过的会话会翻倍。
 * 界面用的是 `contextWindow.usedTokens`，语义是"最近一次请求实际送进去多少"，
 * 等于最后一条带用量的 assistant 消息的 `tokens.input`。
 *
 * 结论：要和界面一致，就必须查这个字段，不能用 `estimatedTokens`。
 * （这也解释了为什么之前"偶尔对上"——只在对齐的瞬间碰巧相等。）
 *
 * @param {object} options
 * @param {string} options.sessionId
 * @returns {{ok: true, usedTokens: number|null, at: number|null} | {ok: false, reason: string}}
 */
export function lastRequestUsage({ sessionId }) {
  const found = locateDb();
  if (!found.ok) return { ok: false, reason: found.reason };
  let db;
  try {
    db = openReadOnly(found.path);
    // 倒序扫一批，找最后一条 tokens.input > 0 的 assistant 消息。
    // 为什么不能只取 LIMIT 1：会话末尾常有刚写入、还没跑完的消息（input 为 0 或缺失）。
    const rows = db
      .prepare(
        `SELECT data FROM message
          WHERE session_id = ?
          ORDER BY sequence DESC LIMIT 40`,
      )
      .all(sessionId);

    for (const r of rows) {
      const d = parseJson(r.data);
      if (!d) continue;
      const t = d.tokens;
      if (!t || typeof t !== 'object') continue;
      const inp = typeof t.input === 'number' ? t.input : 0;
      // ⚠️ input_tokens **已包含缓存命中**（ZCode 的口径），不要加 cache.read，
      // 加了会正好多出一倍（cache.read ≈ input，实测 649,728 vs 649,816）。
      if (inp > 0) {
        return { ok: true, usedTokens: inp, at: typeof d.time === 'number' ? d.time : null };
      }
    }
    return { ok: true, usedTokens: null, at: null };
  } catch (e) {
    return { ok: false, reason: `读取最后一次请求用量失败：${e?.message ?? e}` };
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * 取一个会话**最近的思考块**（守卫用）。
 *
 * ## 为什么需要专门的查询
 *
 * 实测（2026-12-10，本机）：ZCode 把一个思考块**整段写进库**时，`time_created` 与
 * `time_updated` 几乎同时（差值 < 1s），随后才在一次请求结束时把整块落库。
 * 也就是说：**库里的思考块永远是"已经生成完的"**，不存在"边写边能读到半截"的版本。
 *
 * 这直接决定了守卫在 ZCode 上的形态：
 *   · 原版 DSH：逐帧读 `reasoning-delta`，发现复读**当场取消**（省下剩余的 token 钱）；
 *   · 本移植：轮询库里**最新一块已完成的思考**，发现复读就中断**当前这一轮**——
 *     止损的粒度从「这个思考块的剩余部分」变成「这一轮的剩余步骤」。
 * 两种都能止住后续烧钱，但**不可能**把损失压到原版那么细。这一点必须如实交代。
 *
 * @param {object} options
 * @param {string} options.sessionId
 * @param {number} [options.withinMs] - 只认这个时间窗内产生的思考块（默认 15 分钟）
 * @returns {{ok: true, block: {id: string, text: string, at: number} | null} | {ok: false, reason: string}}
 */
export function latestReasoningBlock({ sessionId, withinMs = 15 * 60 * 1000 }) {
  const found = locateDb();
  if (!found.ok) return { ok: false, reason: found.reason };
  let db;
  try {
    db = openReadOnly(found.path);
    const since = Date.now() - Math.max(1000, withinMs);
    const row = db
      .prepare(
        `SELECT id, data, time_created, time_updated FROM part
          WHERE session_id = ? AND time_created >= ?
            AND data LIKE '{"type":"reasoning"%'
          ORDER BY time_created DESC LIMIT 1`,
      )
      .get(sessionId, since);
    if (!row) return { ok: true, block: null };
    const data = parseJson(row.data);
    const text = typeof data?.text === 'string' ? data.text : '';
    if (!text) return { ok: true, block: null };
    return {
      ok: true,
      block: { id: row.id, text, at: row.time_created, endedAt: data?.time?.end ?? row.time_updated },
    };
  } catch (e) {
    return { ok: false, reason: `读取思考块失败：${e?.message ?? e}` };
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * 找「当前工作目录的最新会话」或指定 id 的会话。
 *
 * @param {object} [options]
 * @param {string} [options.sessionId]
 * @param {string} [options.cwd]
 * @returns {object|undefined}
 */
export function resolveSession({ sessionId, cwd } = {}) {
  const all = listSessions({ limit: 200 });
  if (!all.length) return undefined;
  if (sessionId) {
    return all.find((s) => s.id === sessionId) ?? all.find((s) => s.id.startsWith(sessionId));
  }
  if (cwd) {
    const norm = (p) => String(p ?? '').replace(/[\\/]+$/, '').toLowerCase();
    const hit = all.find((s) => norm(s.directory) === norm(cwd));
    if (hit) return hit;
  }
  return all[0];
}

/**
 * 读一个会话，翻译成上游事件流。
 *
 * @param {object} options
 * @param {string} options.sessionId
 * @param {number} [options.partLimit]
 * @returns {{ok: true, header: object, events: object[], stats: object} | {ok: false, reason: string}}
 */
export function readSessionEvents({ sessionId, partLimit = DEFAULT_PART_LIMIT, contextWindow }) {
  const found = locateDb();
  if (!found.ok) return { ok: false, reason: found.reason };

  let db;
  try {
    db = openReadOnly(found.path);
    return readWith(db, sessionId, partLimit, { contextWindow });
  } catch (e) {
    return { ok: false, reason: `读取会话失败：${e?.message ?? e}` };
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

/** 真正干活的部分（已持有 db）。 */
function readWith(db, sessionId, partLimit, options = {}) {
  const sessionRow = db
    .prepare(
      `SELECT id, title, directory, time_created, time_updated, parent_id
         FROM session WHERE id = ?`,
    )
    .get(sessionId);
  if (!sessionRow) return { ok: false, reason: `会话不存在：${sessionId}` };

  const messages = db
    .prepare(
      `SELECT id, sequence, time_created, data FROM message
        WHERE session_id = ? ORDER BY sequence, rowid LIMIT ?`,
    )
    .all(sessionId, partLimit);

  const parts = db
    .prepare(
      `SELECT id, message_id, sequence, time_created, data FROM part
        WHERE session_id = ? ORDER BY sequence, rowid LIMIT ?`,
    )
    .all(sessionId, partLimit);

  const usages = db
    .prepare(
      `SELECT turn_id, model_id, provider_id, status, started_at,
              input_tokens, output_tokens, reasoning_tokens,
              cache_read_input_tokens, cache_creation_input_tokens,
              computed_total_tokens, finish_reason, error_message, cancelled_by_user,
              context_exceeded
         FROM model_usage WHERE session_id = ? ORDER BY started_at, rowid`,
    )
    .all(sessionId);

  const todos = db
    .prepare(
      `SELECT content, status, position FROM todo
        WHERE session_id = ? ORDER BY position`,
    )
    .all(sessionId);

  const events = [];
  let seq = 0;
  const push = (type, data, time) => {
    seq += 1;
    events.push({ type, seq, time: time ?? Date.now(), data });
  };

  // ── 上下文来源：模型名 + 窗口 ──
  const firstUsage = usages[0];
  const lastUsage = usages[usages.length - 1];
  const modelId = lastUsage?.model_id ?? firstUsage?.model_id ?? undefined;
  const providerId = lastUsage?.provider_id ?? firstUsage?.provider_id ?? undefined;

  // 窗口：宿主权威值由调用方注入（`options.contextWindow`，来自 ctx.context.get()）；
  // 没注入才按模型名猜 —— 但猜完必须做**自洽性校正**：如果猜的窗口比本会话实测用量还小，
  // 这个猜测已被证伪（会话明明跑得动），宁可报「窗口未知」也不能报「占用 214%」。
  const observedMax = usages.reduce((m, u) => Math.max(m, int(u.computed_total_tokens)), 0);
  const hostWindow = typeof options?.contextWindow === 'number' && options.contextWindow > 0
    ? { window: options.contextWindow, source: 'host', corrected: false }
    : null;
  const guess = hostWindow ? null : guessContextWindow(modelId);
  const resolvedWindow = hostWindow ?? reconcileWindow(guess.window, observedMax, guess.source);

  push('request/context', {
    provider: providerId,
    model: modelId,
    contextWindow: resolvedWindow.window,
    contextWindowSource: resolvedWindow.source,
    contextWindowCorrected: resolvedWindow.corrected,
  });

  // ── 标题 ──
  push('session/title', { title: sessionRow.title });

  // ── 消息与 part 按 (sequence) 合并成一条时间线 ──
  const partsByMessage = new Map();
  for (const p of parts) {
    if (!partsByMessage.has(p.message_id)) partsByMessage.set(p.message_id, []);
    partsByMessage.get(p.message_id).push(p);
  }

  // turnId → 轮次序号（上游用数字 turn，这里保持稳定递增）
  const turnOrder = new Map();
  const turnIndex = (turnId) => {
    if (!turnId) return undefined;
    if (!turnOrder.has(turnId)) turnOrder.set(turnId, turnOrder.size + 1);
    return turnOrder.get(turnId);
  };

  const toolCallNames = new Map(); // callID → tool 名（tool 结果里要用）

  for (const m of messages) {
    const data = parseJson(m.data);
    if (!data) continue;
    const turnId = data.anchor?.turnId;
    const turn = turnIndex(turnId);
    const ts = data.time?.created ?? m.time_created;

    if (data.role === 'user') {
      if (!isRealUserMessage(data)) continue;
      const userParts = (partsByMessage.get(m.id) ?? []).map((p) => parseJson(p.data)).filter(Boolean);

      // ① 普通输入：text part
      const inlineText = userParts
        .filter((p) => p.type === 'text' && typeof p.text === 'string' && !p.synthetic)
        .map((p) => p.text)
        .join('\n')
        .trim();

      // ② **粘贴成附件**的输入（2026-12-11 修复）
      //
      // 实测：把一大段文字（比如交接文档）粘进输入框时，ZCode 会把它当**附件**存成
      // `pasted-text-*.txt`，part 变成 `{type:'file', filename, metadata.preview.text}`，
      // 而原本的 text part 是**空字符串**。
      //
      // 后果一：会话标题取不到首条输入 → 显示成 "Untitled session"（ZCode 自身行为）。
      // 后果二（本插件）：只读 text part 会把整段内容当成"用户没说任何话"而丢掉 ——
      //   交接文档里的「最新目标 / 待办」在新会话的健康报告里全看不见。
      //
      // 所以补上：从 `metadata.preview.text` 取（那是宿主已解析好的纯文本）。
      const attachmentText = userParts
        .filter(
          (p) =>
            p.type === 'file' &&
            typeof p.mime === 'string' &&
            p.mime.startsWith('text/') &&
            typeof p.metadata?.preview?.text === 'string' &&
            p.metadata.preview.text.trim(),
        )
        .map((p) => p.metadata.preview.text)
        .join('\n')
        .trim();

      const text = [inlineText, attachmentText].filter(Boolean).join('\n').trim();
      if (!text) continue;
      if (turn !== undefined) push('turn/start', { turn }, ts);
      push('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] }, ts);
      continue;
    }

    if (data.role !== 'assistant') continue;

    // assistant：把这一条消息的所有 part 折成「一段正文 + 一段思考 + 若干工具调用」
    const msgParts = (partsByMessage.get(m.id) ?? []).map((p) => parseJson(p.data)).filter(Boolean);

    const texts = [];
    const reasonings = [];
    for (const p of msgParts) {
      if (p.type === 'text' && typeof p.text === 'string' && p.text.trim()) texts.push(p.text);
      else if (p.type === 'reasoning' && typeof p.text === 'string' && p.text.trim()) reasonings.push(p.text);
    }

    // 思考块先落地（上游 scanReasoning 只看 reasoning 块）
    if (reasonings.length) {
      push(
        'assistant/message',
        {
          turn,
          message: {
            content: [
              ...reasonings.map((t) => ({ type: 'reasoning', text: t })),
              ...texts.map((t) => ({ type: 'text', text: t })),
            ],
          },
          usage: adaptUsage(data.tokens),
        },
        ts,
      );
    } else if (texts.length) {
      push(
        'assistant/message',
        {
          turn,
          message: { content: texts.map((t) => ({ type: 'text', text: t })) },
          usage: adaptUsage(data.tokens),
        },
        ts,
      );
    }

    // 工具调用：每个 tool part 一条 tool/call（+ 结果里带错误就补一条 tool/result）
    for (const p of msgParts) {
      if (p.type !== 'tool' || !p.tool) continue;
      const callId = p.callID ?? p.id ?? `${m.id}:${p.tool}`;
      toolCallNames.set(callId, p.tool);
      // 工具名翻译成上游认识的名字（Write→write、Edit→edit、Bash→bash），
      // 否则「涉及的文件」与「命令行写文件」两节都会是空的（实测踩过）。
      const adaptedName = adaptToolName(p.tool);
      push(
        'tool/call',
        {
          turn,
          name: adaptedName,
          callId,
          arguments: JSON.stringify(p.state?.input ?? {}),
        },
        p.state?.time?.start ?? ts,
      );

      const st = p.state;
      const isError = st?.status === 'error' || st?.status === 'failed';
      if (isError) {
        const detail = st?.error ?? st?.output ?? '';
        push(
          'tool/result',
          {
            turn,
            callId,
            error: { name: p.tool, message: String(detail).slice(0, 400) },
            message: { content: [{ type: 'text', text: String(detail).slice(0, 800) }] },
          },
          st?.time?.end ?? ts,
        );
      } else if (p.tool === 'TodoWrite' && Array.isArray(st?.input?.todos)) {
        // 待办快照：上游从 todo/write 事件取最后一份
        push(
          'todo/write',
          {
            todos: st.input.todos.map((t) => ({
              content: t.content,
              status: t.status,
            })),
          },
          st?.time?.end ?? ts,
        );
      } else if (p.tool === 'AskUserQuestion') {
        // ── 用户的结构化回答 → 上游「用户请求主线」与「关键决策」 ──
        // 上游 `foldSession` 认的形态是 `tool/result` 里
        // `message.content[0].text` 为 `{"answers":[{selected:[],custom:""}]}` 的 JSON。
        // ZCode 给的是散文，所以先解析再**按上游认的 JSON 形状**交出去 ——
        // 这样折叠算法一行不改就能把回答纳入主线与决策（原版的核心好处）。
        const pairs = parseAskUserAnswers(st?.output);
        if (pairs.length) {
          const questions = Array.isArray(st?.input?.questions) ? st.input.questions : [];
          const answers = pairs.map((pair, i) => {
            const q = questions[i] ?? questions.find((x) => x?.question === pair.question);
            const opt = matchOption(pair.answer, q?.options);
            // 吻合选项 → selected；自由输入 → custom。
            // ⚠️ 不要因为「不在选项里」就丢掉：实测多数答案是自由输入。
            return opt ? { selected: [opt], custom: undefined } : { selected: [], custom: pair.answer };
          });
          push(
            'tool/result',
            {
              turn,
              callId,
              message: {
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({ answers }),
                    // 上游按 `block.toolCallId` 反查工具名，缺了就认不出这是问答结果
                    toolCallId: callId,
                    toolName: adaptedName,
                  },
                ],
              },
            },
            st?.time?.end ?? ts,
          );
        }
      }
    }

    // 压缩：part.type === 'compaction' 落成上游的 compaction/summary
    for (const p of msgParts) {
      if (p.type !== 'compaction') continue;
      push(
        'compaction/summary',
        {
          compactionId: p.operationId,
          shadowedTokenCount: num(p.preCompactTokenCount) - num(p.truePostCompactTokenCount),
          summary: [{ type: 'text', text: '（ZCode 自动压缩，摘要正文见会话日志）' }],
          provider: providerId,
          model: modelId,
          usage: {
            inputTokens: num(p.preCompactTokenCount),
            outputTokens: Math.max(0, num(p.postCompactTokenCount) - num(p.preCompactTokenCount)),
          },
          sourceCommandId: p.trigger === 'manual' ? 'manual' : undefined,
        },
        p.time?.start ?? ts,
      );
    }
  }

  // ── 轮次结束原因：拿该轮**最后一次**请求的 status ──
  // ⚠️ 只看 `status`，不能看 `error_message` 是否为空：
  //    ZCode 会把「重试前那次失败」也留在库里，而最终 status 是 completed。
  //    按 error_message 判会把这种「重试成功」的轮次误报成 error（实测踩过：
  //    4 轮全被标成 error，而那几轮其实都正常结束）。
  const usageByTurn = new Map();
  for (const u of usages) {
    const prev = usageByTurn.get(u.turn_id);
    // 同一轮可能有多条（重试/分步），按 started_at 取最新一条
    if (!prev || int(u.started_at) >= int(prev.started_at)) usageByTurn.set(u.turn_id, u);
  }
  for (const [turnId, turnNo] of turnOrder.entries()) {
    const u = usageByTurn.get(turnId);
    if (!u) continue;
    let reason;
    if (u.status === 'cancelled' || u.cancelled_by_user) reason = { kind: 'aborted' };
    else if (u.status === 'error') {
      reason = { kind: 'error', error: { message: String(u.error_message ?? '模型请求失败').slice(0, 300) } };
    } else if (u.context_exceeded) reason = { kind: 'context-exceeded' };
    else reason = { kind: 'completed' };
    push('turn/end', { turn: turnNo, reason }, u.started_at);
  }

  // ── 待办：库里还有一份最终快照，补一条（与 part 里的合并，后写覆盖）──
  if (todos.length) {
    push('todo/write', {
      todos: todos.map((t) => ({ content: t.content, status: t.status })),
    });
  }

  events.sort((a, b) => (a.time ?? 0) - (b.time ?? 0) || a.seq - b.seq);
  // 排序后重建 seq，保证折叠时顺序单调
  events.forEach((e, i) => {
    e.seq = i + 1;
  });

  const header = {
    id: sessionRow.id,
    title: sessionRow.title,
    cwd: sessionRow.directory,
    createdAt: sessionRow.time_created,
    updatedAt: sessionRow.time_updated,
  };

  return {
    ok: true,
    header,
    events,
    stats: {
      messages: messages.length,
      parts: parts.length,
      usages: usages.length,
      modelRequests: usages.length,
      observedMaxTokens: observedMax,
      // 是否发生了**静默截断**：超过 partLimit 时会丢掉尾部记录，
      // 「各轮进度/涉及文件/待办」会少算。必须让上层能知道并如实提示。
      partLimit,
      truncated: parts.length >= partLimit || messages.length >= partLimit,
      // 窗口猜测被证伪的标记要留在**出口**上：`foldSession` 只保留
      // provider/model/contextWindow 三个字段，这个标记进去就丢了（实测踩过）。
      contextWindow: resolvedWindow.window,
      contextWindowSource: resolvedWindow.source,
      contextWindowCorrected: resolvedWindow.corrected,
    },
  };
}

/**
 * 按模型名猜上下文窗口 —— **仅在拿不到宿主权威值时兜底**。
 *
 * ⚠️ 这是**猜测**，而且实测很不可靠：本机真实会话跑到过 93 万 token，
 * 按 `deepseek` 猜 128k 会把一个「正常长会话」误判成「严重超限」（评分 25/critical）。
 * 所以：
 *   · 能问宿主（`context.get().model.contextWindow`）时，**一定用宿主的**；
 *   · 猜出来的值必须带 `windowSource: 'guessed'` 标记，交给界面/文档如实标注；
 *   · 认不出的模型返回 `null`（走上游「无法判断」分支），**绝不瞎填**。
 *
 * @param {string|undefined} modelId
 * @returns {{window: number|null, source: 'guessed'|'unknown'}}
 */
export function guessContextWindow(modelId) {
  if (typeof modelId !== 'string' || !modelId) return { window: null, source: 'unknown' };
  const id = modelId.toLowerCase();
  if (id.includes('deepseek')) return { window: 128000, source: 'guessed' };
  if (id.includes('claude')) return { window: 200000, source: 'guessed' };
  if (id.includes('gpt-4.1') || id.includes('gpt-5')) return { window: 1000000, source: 'guessed' };
  if (id.includes('glm')) return { window: 200000, source: 'guessed' };
  if (id.includes('kimi') || id.includes('moonshot')) return { window: 256000, source: 'guessed' };
  if (id.includes('qwen')) return { window: 128000, source: 'guessed' };
  return { window: null, source: 'unknown' };
}