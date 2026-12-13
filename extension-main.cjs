"use strict";
/**
 * attention-health —— ZCode 扩展入口。
 *
 * ## 这是什么
 *
 * 移植自 `donghangxunlang-cmd/dsh-attention-health`（DSH 版，MIT）。
 * 原版的判定算法（健康评分 / 退化判据 / 成本模型 / 交接渲染 / 思考守卫）是**纯函数**，
 * 一个字符都没改，原样放在 `lib/` 下。本文件是**唯一**的宿主适配层，负责三件事：
 *
 *   1. **数据源**：从 ZCode 的 sqlite（`lib/session-source.js`）把会话翻译成原算法认识的事件；
 *   2. **展示**：输入框状态条（`composer.status` 槽位）+ 一个可打开的视图；
 *   3. **实时守卫**：轮询库里的思考块 → 发现复读 → 中断当前轮。
 *
 * ## 与原版的三个真实差异（不粉饰）
 *
 * | 能力 | DSH 原版 | ZCode 移植版 |
 * |---|---|---|
 * | 思考复读拦截时机 | 逐帧流式，读到第 8 次重复**当场掐断** | 库里只有**已完成**的思考块，发现后掐断**当前轮** |
 * | 提示条位置 | 输入框下方 composer dock | 输入框状态条 `composer.status`（文字上限 40 字） |
 * | 会话读取 | 宿主内存快照 / zstd 日志 | 只读本地 sqlite（不干扰运行中的 ZCode） |
 *
 * 守卫止损粒度变粗是**宿主能力差异**，不是实现偷懒 —— 实测依据见
 * `lib/session-source.js` 的 `latestReasoningBlock` 注释。
 *
 * ## 安全边界
 *
 * - 全程**零模型调用**、零 token、不联网、不上传；
 * - 数据库只读打开，不改 ZCode 任何文件；
 * - 守卫默认**开启**但可关（`config.json` 的 `guard.enabled`），关闭后只保留提示与交接；
 * - 任何异常都吞掉并记日志，绝不影响正在使用的会话（与原版同一姿态）。
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/* ─────────────────────────── 常量 ─────────────────────────── */

/** 状态条文字上限：宿主 schema 硬限制 40 字（超了 patch 会被拒）。 */
const SLOT_TEXT_MAX = 40;
/** 状态条提示上限 200 字。 */
const SLOT_TOOLTIP_MAX = 200;
/** 守卫轮询周期。ZCode 的思考块要整段落库才可见，轮询太密只会空转。 */
const GUARD_POLL_MS = 4000;
/** 同一条思考块只判一次（按 id，与探测窗口解耦）。 */
const GUARD_SEEN_MAX = 200;
/**
 * 交给 `shapeGuardTail` 的源文本上限。
 *
 * 上游默认只保留尾部 500 字，所以这里给 2000 字足够覆盖（多给的部分由 shapeGuardTail 自己截）。
 * 设成 0 不落原文时，它仍需要原始长度来算 `tailChars` 与首尾特征，所以不能传空串。
 */
const GUARD_TAIL_SOURCE_CHARS = 2000;

/**
 * `ctx.context.get()` 的超时上限。
 *
 * 宿主这个接口在超大会话上会卡住（实测约 2 万事件时不返回），而它只是用来取
 * 「权威窗口/精确占用」的加分项。2.5 秒拿不到就按模型名兜底，不能让它拖死整个面板。
 */
const HOST_CONTEXT_TIMEOUT_MS = 2500;

/**
 * 「最新目标」兜底时对读者说的话（问题 6）。
 *
 * ZCode 的会话库里没有原版那种 `goal/change` 事件，插件拿不到"机器可读的目标对象"，
 * 只能取最近一条实质性请求。这两件事在**语义上不等价**：前者是用户/系统明确设定的目标
 * （带阶段、轮次、阻塞原因），后者只是"最近说了句要干嘛"。所以文案里必须讲清楚。
 */
const GOAL_FALLBACK_NOTE =
  "ZCode 的会话记录里没有 goal 事件，这里取最近一条**实质性**请求代替" +
  "（不是同一概念：它只是最近说了要做什么，没有阶段/轮次/阻塞信息）";

/* ─────────────────────────── 工具函数 ─────────────────────────── */

/** 读 JSON（容忍 BOM，宿主配置文件带 BOM 会把整份 parse 成 null）。 */
function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

/** 原子写：先写临时文件再 rename；Windows 上被占用时短重试。 */
function writeJsonAtomic(file, obj) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.tmp.${process.pid}.${Date.now()}`);
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  for (let i = 1; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      const transient = e && (e.code === "EPERM" || e.code === "EBUSY" || e.code === "EACCES");
      if (!transient || i >= 5) {
        try { fs.unlinkSync(tmp); } catch { /* ignore */ }
        throw e;
      }
    }
  }
}

/** 截断到 N 个字（按码点，避免把 emoji / 汉字切坏）。 */
function clipText(s, max) {
  const str = typeof s === "string" ? s : String(s ?? "");
  const chars = Array.from(str);
  return chars.length <= max ? str : chars.slice(0, Math.max(0, max - 1)).join("") + "…";
}

/** 把扩展错误包成一句人话（绝不上抛给宿主）。 */
function errMsg(e) {
  if (!e) return "unknown";
  return String(e.message || e.code || e);
}

/* ─────────────────────────── 主入口 ─────────────────────────── */

/**
 * 激活扩展。
 *
 * @param {object} ctx - 宿主注入的扩展上下文
 * @returns {Promise<() => void>} 停用函数
 */
async function activate(ctx, deps = {}) {
  const disposables = [];
  const log = {
    info: (...a) => { try { ctx.log?.info?.("[attention-health]", ...a); } catch { /* ignore */ } },
    warn: (...a) => { try { ctx.log?.warn?.("[attention-health]", ...a); } catch { /* ignore */ } },
    error: (...a) => { try { ctx.log?.error?.("[attention-health]", ...a); } catch { /* ignore */ } },
  };

  /* ── 只在装了 ZCode 侧扩展的宿主里工作；其它宿主直接退出 ── */
  if (!ctx || !ctx.extension) {
    log.warn("宿主没有 extension 上下文，插件不激活");
    return () => {};
  }

  /* ── 数据目录：与 lib/paths.js 同一口径 ── */
  const dataHome = ctx.extension.dataPath
    ? path.resolve(ctx.extension.dataPath)
    : process.env.ATTENTION_HEALTH_HOME || path.join(os.homedir(), ".zcode", "attention-health");
  // lib 里的 paths.js 读环境变量，这里把宿主的权威目录注入进去，
  // 避免「宿主给了一个目录、插件写到另一个目录」这种最难查的分叉。
  process.env.ATTENTION_HEALTH_HOME = dataHome;

  const configPath = path.join(dataHome, "config.json");
  /**
   * 配置**热读**（2026-12-10 修复）。
   *
   * 原来只在 activate 时读一次就缓存，于是用户按 README 改了 `config.json`
   * （比如 `{"guard":false}` 关守卫）**不生效且无任何提示** —— 文档说能关，
   * 实际关不掉，属于最让人困惑的那种不一致。
   *
   * 现在按 mtime 判断是否重新读；读失败沿用上一次的有效配置（不因半秒的写盘抖动
   * 把守卫开关闪回去）。
   */
  let config = readJsonSafe(configPath) || {};
  let configMtime = (() => {
    try { return fs.statSync(configPath).mtimeMs; } catch { return 0; }
  })();

  function readConfigHot() {
    let mtime = 0;
    try { mtime = fs.statSync(configPath).mtimeMs; } catch { return config; }
    if (mtime !== configMtime) {
      const fresh = readJsonSafe(configPath);
      if (fresh && typeof fresh === "object") {
        config = fresh;
        configMtime = mtime;
      }
    }
    return config;
  }

  /* ── 延迟加载算法层（ESM，用动态 import；失败只禁用对应功能，不拖垮整体） ── */
  const lib = await loadLib(log);
  if (!lib) {
    log.error("算法层加载失败，插件只保留空壳");
    return () => {};
  }

  /* ─────────────────── 状态条 ─────────────────── */

  /** 最近一次算出的健康态（供视图与命令复用，避免重复查询）。 */
  let lastSnapshot = null;
  let lastSlotText = null;
  let lastSlotTooltip = null;

  /**
   * 守卫状态：提前声明，因为 `computeHealth` 会读它们，
   * 而那个函数远早于守卫小节定义 —— 放后面会变成 TDZ 风险（首次调用碰巧在定时器里，
   * 一旦有人同步调用一次就炸，属于"能跑但不该这么写"）。
   */
  /**
   * 守卫计数**必须按会话隔离**（2026-12-10 修复）。
   *
   * 原来是两个进程级全局变量 `guardTripsThisSession` / `lastGuardReason`，
   * 后果：会话 A 被中止过 1 次后切到会话 B，B 的健康报告会显示「守卫中止 1 次」
   * 并带出 **A 的中止原因** —— 用户在完全无关的会话里看到虚假退化信号。
   * 现在按 sessionId 存，只留最近 50 个会话（防长时间运行无限增长）。
   */
  const guardStatsBySession = new Map(); // sessionId -> { count, reason, at }
  const GUARD_STATS_MAX = 50;
  function bumpGuardStat(sessionId, reason) {
    if (!sessionId) return;
    const prev = guardStatsBySession.get(sessionId);
    guardStatsBySession.set(sessionId, {
      count: (prev?.count ?? 0) + 1,
      reason: reason ?? prev?.reason ?? null,
      at: Date.now(),
    });
    // 超上限时淘汰最旧的（Map 保持插入序）
    while (guardStatsBySession.size > GUARD_STATS_MAX) {
      guardStatsBySession.delete(guardStatsBySession.keys().next().value);
    }
  }
  function guardStatOf(sessionId) {
    return guardStatsBySession.get(sessionId) ?? { count: 0, reason: null };
  }
  /**
   * 「待复制」的交接文档（问题 2）。
   *
   * 命令无法直接写剪贴板（扩展协议没有该接口），所以由命令生成、塞进这里，
   * 视图打开后调 `attention_health_take_pending_copy` 取走并执行复制。
   * 有效期 2 分钟：避免用户过很久打开视图时，突然把一份旧文档塞进剪贴板。
   */
  let pendingCopy = null;
  const PENDING_COPY_TTL_MS = 2 * 60 * 1000;
  const guardSeen = new Set();

  /**
   * 更新输入框状态条。
   *
   * ⚠️ 文字有 40 字硬上限（宿主 schema），超了 patch 直接被拒 —— 所以这里**永远先截断**。
   * 完整信息放 tooltip（上限 200 字），再往后只能点开视图看。
   */
  function pushSlot(snapshot, sessionId) {
    if (!snapshot) return;
    const advice = snapshot.advice || "continue";
    const glyph = { continue: "●", costNote: "·", prepare: "○", handoff: "●", compact: "●" }[advice] || "●";
    const levelText = { ok: "正常", watch: "留意", warn: "偏大", critical: "过大" }[snapshot.level] || "正常";

    // 新会话（草稿阶段）没有任何数据 → 说「新会话」，不能显示「0k」
    // （「0k」会被读成"上下文很空"，而真相是"还没开始，无从判断"）
    const sizeText =
      snapshot.usedTokensSource === "no-data" || !snapshot.usedTokens
        ? "新会话"
        : `${Math.round(snapshot.usedTokens / 1000)}k`;
    const signals = (snapshot.signals || []).slice(0, 1).join("、");

    let text = `${glyph} ${levelText} · ${sizeText}`;
    if (signals) text += ` · ${signals}`;
    text = clipText(text, SLOT_TEXT_MAX);

    const tooltip = clipText(
      [
        `评分 ${snapshot.score}/100（${levelText}）`,
        snapshot.windowPercent !== null && snapshot.windowPercent !== undefined
          ? `占窗口 ${snapshot.windowPercent.toFixed(1)}%${snapshot.windowSource === "guessed" ? "（估算）" : ""}`
          : "窗口未知",
        `${(snapshot.usedTokens || 0).toLocaleString("en-US")} token`,
        // 建议文案来自上游文档层，含 `**加粗**`；tooltip 是纯文本，
        // 不剥就会在界面上看到字面星号（实测出现过）。
        `建议：${String(snapshot.adviceText || "继续").replace(/\*\*/g, "").replace(/[*`]/g, "")}`,
        ...(snapshot.signals || []).slice(0, 2).map((s) => s),
        "点开看详情与交接文档（本地规则，零模型调用）",
      ]
        .filter(Boolean)
        .join(" · "),
      SLOT_TOOLTIP_MAX,
    );

    if (text === lastSlotText && tooltip === lastSlotTooltip) return;
    lastSlotText = text;
    lastSlotTooltip = tooltip;
    try {
      ctx.slots.update("health-chip", { text, tooltip }, sessionId ? { sessionId } : "app");
    } catch (e) {
      log.warn("状态条更新失败：", errMsg(e));
    }
  }

  /* ─────────────────── 核心：算健康态 ─────────────────── */

  /**
   * 对一个会话算健康态。
   *
   * 流程：宿主 context.get（拿权威窗口）→ sqlite 读事件 → 上游 foldSession
   *       → 上游 scoreContextHealth + deriveCompactionPlan。
   *
   * @param {string} sessionId
   * @returns {Promise<object|null>}
   */
  /**
   * 会话事件的内存缓存（**只在本进程内用，不走 IPC**）。
   *
   * 为什么需要：生成交接文档必须拿原始事件重新折叠，而事件动辄上万条、序列化十几 MB，
   * 塞进给视图的快照会让跨进程传输直接失败（实测过）。所以快照只带汇总结果，
   * 原始事件留在这里，供同一进程内的 `buildHandoffDoc` 取用。
   */
  const eventCache = new Map();
  const EVENT_CACHE_MAX = 3;
  function rememberEvents(sessionId, events) {
    if (!sessionId || !Array.isArray(events)) return;
    eventCache.set(sessionId, { events, at: Date.now() });
    // 只留最近 3 个会话，防内存无限增长
    while (eventCache.size > EVENT_CACHE_MAX) {
      eventCache.delete(eventCache.keys().next().value);
    }
  }
  function recallEvents(sessionId) {
    const hit = eventCache.get(sessionId);
    if (!hit) return null;
    // 5 分钟内有效：用户点开面板后通常紧接着点「生成」
    if (Date.now() - hit.at > 5 * 60 * 1000) {
      eventCache.delete(sessionId);
      return null;
    }
    return hit.events;
  }

  /**
   * 健康态结果缓存（2026-12-10 性能修复）。
   *
   * ## 为什么需要
   *
   * `computeHealth` 每次都「全量读库 + 全量折叠」。实测：
   *   · 1,503 事件的会话：读库 126ms + 折叠 57ms ≈ 183ms
   *   · 20,178 事件的会话：读库 1,494ms + 折叠 551ms ≈ **2 秒**
   * 而它被 `workbench.onDidChange`（400ms 防抖）与 `context.onDidChange`（1200ms 防抖）
   * 频繁触发 —— 大会话上每次界面变化都卡 2 秒，还在和运行中的 ZCode 抢 SQLite 的 IO。
   *
   * ## 缓存键怎么定
   *
   * 用「数据库文件的 mtime + size」而不是单纯的时间窗：
   *   · mtime 变了 = 真的有新记录写进来 → 必须重算（否则状态条会停在旧值）；
   *   · mtime 没变 = 数据没动 → 结果必然相同，直接复用。
   * 再加一个 3 秒的兜底 TTL，防止某些文件系统 mtime 精度不足导致漏更新。
   *
   * 只缓存 3 个会话，防内存膨胀。
   */
  const healthCache = new Map(); // sessionId -> { at, mtimeMs, size, snap }
  const HEALTH_CACHE_MAX = 3;
  const HEALTH_CACHE_TTL_MS = 3000;

  /**
   * 数据库指纹 —— 缓存键。
   *
   * ⚠️ 为什么光有 mtime + size 不够（2026-12-13 修复压缩后数值不对）：
   * 压缩（compaction）**改写的是已有行**，part 的 data 被替换成摘要，
   * 总字节数可能几乎不变（甚至因为写摘要而略增），而 mtime 精度在某些文件系统上
   * 也可能同毫秒 —— 于是「压缩发生了」这件事在指纹里体现不出来，缓存继续返回压缩前的旧快照。
   * 表现：压缩横幅显示 91%→3%，状态条却还写着压缩前的大数。
   *
   * 所以额外把「压缩次数」和「最后一次压缩的 ID」并进指纹：
   * 只要压缩发生，这两个值必变，缓存必然失效。
   */
  function dbFingerprint(sessionId) {
    const found = lib.locateDb();
    if (!found.ok) return null;
    let mtimeMs = 0;
    let size = 0;
    try {
      const st = fs.statSync(found.path);
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {
      return null;
    }
    return { mtimeMs, size, compactSig: compactionSignature(sessionId) };
  }

  /**
   * 压缩签名（按会话）：`次数:最后一次的 pre/post token`。
   * 压缩一发生这串必变 → 缓存必然失效。取不到返回空串，不影响其它失效条件。
   */
  function compactionSignature(sessionId) {
    try {
      const st = lib.compactionStats({ sessionId });
      if (!st || !st.ok) return "";
      return `${st.count}:${st.lastPre ?? ""}:${st.lastPost ?? ""}`;
    } catch {
      return "";
    }
  }

  async function computeHealth(sessionId) {
    if (!sessionId) return null;

    // 命中缓存：库没动 且 3 秒内算过
    //
    // ⚠️ 但「库没动」不代表「结论没变」（2026-12-11）：新会话发出第一条消息时，
    // 宿主的 phase 会从 `draft-preview` 切到 `request`，此时**没写入任何新 part**的可能存在
    // （系统提示已经在库里了），于是快照被误当成"没变"沿用旧值 ——
    // 表现正是「新会话占用数值要过一会儿才对」。
    // 所以缓存命中时额外比一次 phase：变了就作废缓存。
    const fp = dbFingerprint(sessionId);
    const hit = healthCache.get(sessionId);
    if (
      hit &&
      fp &&
      hit.mtimeMs === fp.mtimeMs &&
      hit.size === fp.size &&
      hit.compactSig === fp.compactSig &&
      Date.now() - hit.at < HEALTH_CACHE_TTL_MS
    ) {
      // phase 是「同一份库、不同语义」的唯一信号，必须核对
      let samePhase = true;
      try {
        const comp = await Promise.race([
          ctx.context.get({ sessionId }),
          new Promise((r) => setTimeout(() => r(null), 600)),
        ]);
        const nowPhase = typeof comp?.phase === "string" ? comp.phase : null;
        if (nowPhase !== hit.hostPhase) samePhase = false;
      } catch { /* 探不到就信缓存，避免为一次探测拖慢 */ }
      if (samePhase) return hit.snap;
      healthCache.delete(sessionId);
    }

    try {
      const snap = await computeHealthInner(sessionId);
      if (snap && fp) {
        healthCache.set(sessionId, {
          at: Date.now(),
          mtimeMs: fp.mtimeMs,
          size: fp.size,
          hostPhase: snap.hostPhase ?? null,   // 缓存命中要比对 phase
          compactSig: fp.compactSig,           // 压缩发生就必须重算
          snap,
        });
        while (healthCache.size > HEALTH_CACHE_MAX) {
          healthCache.delete(healthCache.keys().next().value);
        }
      }
      return snap;
    } catch (e) {
      // 任何算法层异常都不能让界面只显示「拿不到数据」——必须留下真正的原因
      log.warn(`computeHealth 异常（sessionId=${sessionId}）：${errMsg(e)}`);
      return null;
    }
  }

  async function computeHealthInner(sessionId) {

    // ① 权威上下文窗口（宿主给多少算多少；给不出就交给数据层猜并标注）
    // ⚠️ 必须带超时：实测 `ctx.context.get()` 对超大历史会话（约 2 万事件）
    // 会长时间不返回，而它一挂整个 computeHealth 就永远不给结果 ——
    // 界面表现为「读取失败」并反复重试（日志里能连续看到 snapshot 请求却没有结果）。
    // 宿主这个接口只是"锦上添花"（提供权威窗口），拿不到就按模型名兜底，绝不能拖住主流程。
    let contextWindow;
    let usedTokensFromHost;
    let hostPhase = null;
    try {
      const comp = await Promise.race([
        ctx.context.get({ sessionId }),
        new Promise((resolve) => setTimeout(() => resolve(null), HOST_CONTEXT_TIMEOUT_MS)),
      ]);
      if (comp) {
        const win = comp?.model?.contextWindow;
        if (typeof win === "number" && win > 0) contextWindow = win;

        // ── 新会话的数值为什么不准（2026-12-11 修复）──
        //
        // 宿主这个接口的 `phase` 有两种取值：`request`（已有真实请求）与
        // `draft-preview`（还没发消息，只是**草稿预览的估算**）。
        // 早期代码完全没读 phase，把草稿阶段的估算当成真实占用 —— 新会话刚打开时，
        // 那个数只包含系统提示等固定部分，和实际差很多；等用户发出第一条消息、
        // phase 切到 `request` 后才变准，表现就是「过一会儿才对」。
        //
        // 处置：草稿阶段的用量**不可信**，标记出来，交给下面的逻辑跟折叠值比对。
        hostPhase = typeof comp?.phase === "string" ? comp.phase : null;
        const used = comp?.providerContextTokens ?? comp?.providerInputTokens ?? comp?.estimatedTokens;
        if (typeof used === "number" && Number.isFinite(used) && used > 0 && hostPhase !== "draft-preview") {
          usedTokensFromHost = used;
        }
      }
    } catch { /* 拿不到就走兜底 */ }

    // ② 事件流（打点：这一步在超大会话上可能是瓶颈，实测扩展进程里比本地慢很多）
    const read = lib.readSessionEvents({ sessionId, contextWindow });
    if (!read.ok) return null;

    // ③ 折叠 + 判定（上游算法，一字未改）
    const x = lib.foldSession(read.events);
    const foldedTokens = x.usage?.lastContextTokens ?? 0;
    const cw = contextWindow ?? x.requestContext?.contextWindow ?? null;

    // ── 用量口径校验（2026-12-10 修「占窗口 540.9%」）──
    //
    // 真实故障：界面显示「占窗口 540.9% · 5,409,350 token」，而窗口才 1,000,000。
    // 5,409,350 ≈ 最近 8 次请求的 computed_total 累加 —— 也就是宿主某条链路
    // 把「多次请求的 token 相加」当成了「当前上下文占用」。
    // 上下文占用**必须是单次快照**，累加在物理上没有意义（上下文不会越用越大到 5 倍窗口，
    // 超了会被自动压缩）。
    //
    // 处置：宿主值明显大于折叠值（>1.5 倍）时，以折叠值为准。
    // 折叠值是「最后一次 assistant/message 的 usage」，语义明确、可复核。
    // 两者的正常差异很小（宿主可能含系统提示的估算差），1.5 倍是安全余量。
    let usedTokens = usedTokensFromHost ?? foldedTokens;
    let usedTokensSource = usedTokensFromHost ? "host" : "folded";
    if (
      typeof usedTokensFromHost === "number" &&
      foldedTokens > 0 &&
      usedTokensFromHost > foldedTokens * 1.5
    ) {
      // 宿主值明显异常（疑似累加），改用折叠值，并记录以便排查
      log.warn(
        `宿主用量异常（${usedTokensFromHost} vs 折叠 ${foldedTokens}，` +
          `差 ${(usedTokensFromHost / foldedTokens).toFixed(1)} 倍），改用折叠值`,
      );
      usedTokens = foldedTokens;
      usedTokensSource = "folded-override";
    }
    // 新会话还没发消息（草稿阶段）且没有任何折叠值 → **真的没有数据**。
    // 此时不能显示「0k / 占窗口 0%」——那会被读成"很空、随便用"，
    // 而真相是"还没开始，无从判断"。与上游「缺数据就说不确定」同一原则。
    if (usedTokens === 0 && foldedTokens === 0 && hostPhase === "draft-preview") {
      usedTokensSource = "no-data";
    }

    // ── 守卫记录接回判定链（问题 1）──
    //
    // 原版靠 `agent.cancel({kind:'hook',reason})` 让宿主把原因写进 `turn/end`，
    // 折叠时从那里读回 `guardTripCount` / `lastGuardReason`。
    // ZCode 的 `interruptSession` **不会**把原因写进任何会话事件，所以那条路走不通 ——
    // 后果是：守卫明明中止过，健康评分和交接文档却永远是 0 次（审查指出的正是这个）。
    //
    // 处置：从插件自己的 `guard-trips.jsonl` 读回来。它是同一份事实，只是存放位置不同。
    // 计数取「落档条数」与「本次进程内计数」的较大值：
    //   · 落档是持久的（跨重启可见）；
    //   · 进程内计数可能在落档失败时仍然有效（磁盘不可写）。
    const trips = (() => {
      try {
        return lib.readGuardTrips().filter((r) => r && r.sessionId === sessionId);
      } catch {
        return [];
      }
    })();
    // 计数 = max(落档条数, 本次进程内该会话的计数)
    // 两者都**按同一个 sessionId** 取，不再混入其它会话的数据
    const mine = guardStatOf(sessionId);
    const tripCount = Math.max(trips.length, mine.count);
    const latestTrip = trips.length ? trips[trips.length - 1] : null;
    const guardReason = latestTrip?.reason ?? mine.reason ?? null;

    const degradedSamples = trips.slice(-5).map((t) => ({
      turn: typeof t.turn === "number" ? t.turn : null,
      kind: "guard",
      excerpt: String(t.reason ?? "").slice(0, 200),
    }));

    const health = lib.scoreContextHealth({
      usedTokens,
      usedTokensSource,
      foldedTokens,
      contextWindow: cw,
      repeatWorst: x.repeatWorst,
      degradedReplies: x.degradedReplies,
      reasoningLoop: x.reasoningLoop,
      reasoningFlags: x.reasoningFlags,
      reasoningWorstRepeat: x.reasoningWorstRepeat,
      summaryCount: x.summaryCount,
      // ⚠️ 守卫中止必须参与打分：原版 `scoreContextHealth` 不直接扣分（它只认
      // repeatWorst/degradedReplies/reasoning*），守卫是通过 `compactionInputOf` 的
      // `guardTripCount` 影响「维度 A 质量结论」的。两处都要给，界面与文档才一致。
      guardTripCount: tripCount,
    });

    const plan = lib.deriveCompactionPlan(
      lib.compactionInputOf(x, {
        header: read.header,
        health: {
          usedTokens,
          contextWindow: cw,
          repeatWorst: x.repeatWorst,
          degradedReplies: x.degradedReplies,
          reasoningLoop: x.reasoningLoop,
          reasoningFlags: x.reasoningFlags,
          reasoningWorstRepeat: x.reasoningWorstRepeat,
          summaryCount: x.summaryCount,
          guardTripCount: tripCount,
        },
      }),
    );

    const signals = [];
    if (x.repeatWorst >= 3) signals.push(`连续 ${x.repeatWorst} 次相同工具调用`);
    if (x.degradedReplies > 0) signals.push(`${x.degradedReplies} 条回复异常`);
    if (x.reasoningLoop > 0) signals.push(`思考打转 ${x.reasoningLoop} 次`);
    // 守卫计数用 tripCount（含从 guard-trips.jsonl 读回的），不用 x.guardTripCount ——
    // 后者只认 turn/end 里的 hook 原因，ZCode 上永远是 0（这就是问题 1）。
    if (tripCount > 0) signals.push(`守卫中止 ${tripCount} 次`);
    if (x.summaryCount > 0) signals.push(`已压缩 ${x.summaryCount} 次`);

    // 交接文档要用原始事件，但**不能塞进返回值**（会撑爆 IPC，见上）。
    // 存在进程内存里，按会话 id + 时间取，过期自动清。
    rememberEvents(sessionId, read.events);

    return {
      sessionId,
      title: read.header.title,
      cwd: read.header.cwd,
      model: x.requestContext?.model ?? null,
      // 渲染层要的完整健康态：在这里一次算好，调用处直接传，不再各拼一遍
      healthState: lib.buildHealthState(
        { ...x, guardTripCount: tripCount, lastGuardReason: guardReason },
        health,
        { usedTokens, contextWindow: cw },
      ),
      score: health.score,
      level: health.level,
      findings: health.findings,
      usedTokens,
      usedTokensSource,
      foldedTokens,
      hostPhase,
      contextWindow: cw,
      windowPercent: health.windowPercent,
      effectivePercent: health.effectivePercent,
      windowSource: x.requestContext?.contextWindowSource ?? (contextWindow ? "host" : "unknown"),
      advice: plan?.final?.advice ?? "continue",
      adviceText: plan?.final?.text ?? plan?.final?.reason ?? "继续",
      signals,
      summaryCount: x.summaryCount ?? 0,
      turns: x.turns?.length ?? 0,
      toolCalls: (x.toolCounts ?? []).reduce((a, b) => a + b[1], 0),
      health,
      plan,
      header: read.header,
      eventsCount: read.events.length,
      // 会话过大被截断时，界面要如实提示（否则用户以为「只有这些」）
      truncated: Boolean(read.stats?.truncated),
      partLimit: read.stats?.partLimit ?? null,
      // ⚠️ **不要把 events 放进快照**。
      // 实测某会话 20,178 个事件 → 快照序列化 14 MB，跨进程传给视图时直接把 IPC 撑爆，
      // 表现是界面「读取失败」且反复重试、日志里只有请求没有结果（查了很久才定位到）。
      // events 只在「生成交接文档」时需要，而那条路径在同一个进程里，
      // 所以用下面这个**内存表**按会话 id 取，不走 IPC。
      // 见 `handoffEvents` 表。
      // 视图要显示守卫的当前状态（开/关、本会话中止过几次、最近一次原因）
      guardEnabled: guardEnabled(),
      // 统一口径：界面与文档都读这一个数（来自 guard-trips.jsonl，跨重启可见）
      guardTrips: tripCount,
      lastGuardReason: guardReason,
      degradedSamples,
      // ── 原版展开区要的判断依据（问题 3）：全部取自 deriveCompactionPlan 的真实计算 ──
      // 拿不到就是 null，界面显示「未知」，绝不填占位数字。
      effectiveWindow: plan?.window?.effectiveWindow ?? null,
      effectiveBasis: plan?.quality?.basis ?? null,
      officialLine: plan?.window?.officialLine ?? null,
      headroomToOfficial: plan?.window?.headroomToOfficial ?? null,
      headroomRounds: plan?.window?.headroomRounds ?? null,
      avgRoundGrowth: plan?.window?.avgRoundGrowth ?? null,
      cacheHitRate: typeof plan?.usage?.hitRate === "number" ? plan.usage.hitRate : null,
      cacheHitBasis: plan?.usage?.hitRateBasis ?? null,
      cacheHitSamples: plan?.usage?.windowSamples ?? 0,
      cacheLastHit: plan?.usage?.lastCacheReadTokens ?? null,
      cacheLastMiss: plan?.usage?.lastCacheMissTokens ?? null,
      qualityAdvice: plan?.quality?.advice ?? null,
      qualityReason: plan?.quality?.reason ?? null,
      qualitySignals: plan?.quality?.signals ?? [],
      compactBand: plan?.compact?.band ?? null,
      compactBandText: plan?.compact?.bandText ?? null,
      compactReason: plan?.compact?.reason ?? null,
      adviceReason: plan?.final?.reason ?? null,
      adviceNote: plan?.final?.note ?? null,
      adviceDrivenBy: plan?.final?.drivenBy ?? null,
      // 成本（有价才显示；模型不认识时 plan 自己会标不可用）
      costPriceKnown: plan?.cost?.priceKnown ?? null,
      costPriceTier: plan?.cost?.tier ?? null,
      costSavingYuan: typeof plan?.cost?.savingYuan === "number" ? plan.cost.savingYuan : null,
      costFreshWinsOnCost: plan?.cost?.freshWinsOnCost ?? null,
      // 目标来源：ZCode 没有 goal/change 事件，只能拿最近一条实质性请求兜底。
      // 如实标注，别让文档读起来像"这两个是一回事"。
      goalSource: x.goal ? "goal" : "latest-request-fallback",
      computedAt: Date.now(),
    };
  }

  /* ─────────────────── 交接文档 ─────────────────── */

  /**
   * 生成交接 Markdown（上游 `buildHandoff`，零模型）。
   *
   * @param {object} snapshot - computeHealth 的结果
   * @param {string} [profile] - `slim` | `full`
   * @returns {{ok: boolean, markdown?: string, stats?: object, error?: string}}
   */
  function buildHandoffDoc(snapshot, profile = "slim") {
    if (!snapshot) return { ok: false, error: "没有可用的会话数据" };
    try {
      // ⚠️ 必须传**算好的健康态**（快照里的 healthState）。
      // 传 scoreContextHealth 的入参进去会让文档头印出「评分 undefined/100」——
      // 不报错、只是数字没了，属于最难发现的那类错。
      // 事件来源：优先内存表（快省），**缓存没有就现读**。
      // ⚠️ 必须能现读：视图可能在新实例里打开（面板关掉再开、或扩展重载），
      //    那时内存表是空的，只靠缓存会导致「生成按钮点了没反应 / 文档 0 字符」。
      let events = recallEvents(snapshot.sessionId);
      if (!events || !events.length) {
        const fresh = lib.readSessionEvents({ sessionId: snapshot.sessionId });
        if (fresh.ok) {
          events = fresh.events;
          rememberEvents(snapshot.sessionId, events);
        } else {
          return { ok: false, error: `读不到会话记录：${fresh.reason}` };
        }
      }
      const out = lib.buildHandoff({
        events,
        header: snapshot.header,
        health: snapshot.healthState,
        // 问题 6：ZCode 的会话记录里**没有** goal/change 事件（原版靠它拿真实目标），
        // 所以这里只能拿最近一条实质性请求兜底。文案必须说明这一点，
        // 否则读者会以为"这两个语义一样"，或者以为"设置一下就会有 goal"。
        options: { profile, goalFallbackNote: GOAL_FALLBACK_NOTE },
        source: "log",
        now: Date.now(),
      });
      // 交接历史留痕（上游 history.js，落点在插件数据目录）
      try {
        lib.recordHandoff({
          at: new Date().toISOString(),
          sessionId: snapshot.sessionId,
          score: out.stats.score,
          level: out.stats.level,
          effectivePercent: out.stats.effectivePercent,
          summaryCount: out.stats.summaryCount,
          chars: out.stats.chars,
          profile,
          advice: snapshot.advice,
          windowSource: snapshot.windowSource,
        });
      } catch { /* 留痕失败不影响交接 */ }
      return { ok: true, markdown: out.markdown, stats: out.stats };
    } catch (e) {
      return { ok: false, error: errMsg(e) };
    }
  }

  /* ─────────────────── 当前会话解析 ─────────────────── */

  let currentSessions = [];
  try {
    const list = await ctx.workbench?.visibleSessions?.();
    if (Array.isArray(list)) currentSessions = list;
  } catch { /* host-unavailable */ }

  /** 取视图/命令要作用的会话 id。 */
  function pickSessionId(scope) {
    if (scope && typeof scope === "object" && typeof scope.sessionId === "string" && scope.sessionId) {
      return scope.sessionId;
    }
    // 宿主给的聚焦会话优先（与 zusage 同一套逻辑）
    const focused = currentSessions.find((s) => s.focused) || currentSessions[0];
    if (focused && typeof focused.sessionId === "string" && focused.sessionId) return focused.sessionId;

    // ── 兜底：直接查库里的「最近活动会话」 ──
    //
    // 为什么必须加这层：`workbench.visibleSessions()` 在实测中会返回空数组
    // （激活瞬间、或视图以 scope=app 打开而当前是草稿时），于是界面显示
    // 「拿不到健康数据」—— 可数据库里明明有会话。这与 CLI 的选法一致，
    // 保证「界面上看到的」和「命令行算出来的」是同一个会话。
    try {
      const sessions = lib.listSessions({ limit: 50 });
      const latest = sessions.find((s) => s && typeof s.id === "string" && s.id);
      if (latest) return latest.id;
    } catch { /* 查库也失败就真的没有 */ }

    return null;
  }

  /* ─────────────────── 视图 ─────────────────── */

  const healthViews = new Set();
  const STATE_URI = "ui://attention-health/state";

  disposables.push(
    ctx.views.register("health", {
      entry: "./extension-view-health.js",
      onDidOpen(view) {
        healthViews.add(view);
        view.onDidClose(() => healthViews.delete(view));
      },
      tools: {
        attention_health_snapshot: {
          description:
            "读取当前会话的健康度（评分、上下文占用、退化信号、建议）。全部本地规则计算，不调用模型。",
          inputSchema: {
            type: "object",
            properties: {
              sessionId: { type: "string", description: "可选；缺省用当前聚焦会话" },
            },
          },
          run: async (input, call) => {
            const sid = pickSessionId(input?.sessionId ? { sessionId: input.sessionId } : call?.view);
            const snap = await computeHealth(sid);
            if (!snap) {
              // 把「为什么拿不到」写进日志，否则界面只有一句笼统的失败
              let why = "unknown";
              try {
                const probe = lib.readSessionEvents({ sessionId: sid || "" });
                why = probe.ok ? "read-ok-but-compute-null" : String(probe.reason);
              } catch (e) { why = "probe-error:" + errMsg(e); }
              log.warn(`snapshot 失败：sid=${sid || "(空)"} 原因=${why}`);
              return { ok: false, code: "no-session", error: sid ? `这个会话读不到数据（${why}）` : "当前还没有打开的会话。先发一条消息、或从左侧任务列表打开一个会话，再回来看这里。" };
            }
            const { events, header, health, plan, ...rest } = snap;
            return { ok: true, health: rest };
          },
        },
        attention_health_handoff: {
          description:
            "生成会话交接文档（Markdown）。零模型调用：全部从本地会话日志机械提炼，可直接粘进新会话。",
          inputSchema: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
              profile: { type: "string", enum: ["slim", "full"], description: "slim=精简（默认），full=完整" },
            },
          },
          run: async (input, call) => {
            const sid = pickSessionId(input?.sessionId ? { sessionId: input.sessionId } : call?.view);
            const snap = await computeHealth(sid);
            if (!snap) return { ok: false, code: "no-session", error: sid ? "这个会话读不到数据（可能刚创建或已删除）" : "当前还没有打开的会话。先发一条消息、或从左侧任务列表打开一个会话，再回来看这里。" };
            const profile = input?.profile === "full" ? "full" : "slim";
            return buildHandoffDoc(snap, profile);
          },
        },
        attention_health_take_pending_copy: {
          // 问题 2 的配套：命令生成文档后交给视图取走。
          // 只有「刚刚由 copy-handoff 命令发起」才返回内容，过期返回空 ——
          // 绝不能让视图在任意时刻把旧文档塞进剪贴板。
          description: "取走由 copy-handoff 命令生成的待复制文档（一次性、2 分钟有效）",
          inputSchema: { type: "object", properties: {} },
          run: async () => {
            if (!pendingCopy) return { ok: true, markdown: null, reason: "no-pending-copy" };
            const age = Date.now() - pendingCopy.at;
            if (age > PENDING_COPY_TTL_MS) {
              pendingCopy = null;
              return { ok: true, markdown: null, reason: "expired" };
            }
            const markdown = pendingCopy.markdown;
            const sessionId = pendingCopy.sessionId;
            pendingCopy = null; // 一次性：取走即清，避免重复复制或误复制
            return { ok: true, markdown, sessionId };
          },
        },
      },
      resources: {
        [STATE_URI]: {
          mimeType: "application/json",
          read: async () => JSON.stringify({ ts: Date.now() }),
        },
      },
    }),
  );

  /* ─────────────────── 命令 ─────────────────── */

  disposables.push(
    ctx.commands.register("open-health", async () => {
      try {
        await ctx.views.open("health", "app");
      } catch (e) {
        log.warn("打开视图失败：", errMsg(e));
      }
    }),
  );

  disposables.push(
    ctx.commands.register("copy-handoff", async () => {
      const sid = pickSessionId(null);
      if (!sid) {
        log.warn("copy-handoff：没有可用会话，未生成任何内容");
        return;
      }

      const snap = await computeHealth(sid);
      const doc = buildHandoffDoc(snap, "slim");
      if (!doc.ok) {
        log.warn("copy-handoff：生成交接失败：" + (doc.error || "未知原因"));
        return;
      }

      // ── 为什么命令里不能直接复制 ──
      //
      // 查过 ZCode 的扩展协议（asar 里的 protocol 表）：可用方法只有
      // context / models / workbench / env / settings / sessions / grants /
      // notifications / views —— **没有剪贴板接口**。命令进程写不了系统剪贴板。
      //
      // 唯一可行路径：把刚生成的文档放进"待复制"槽位 → 打开视图 →
      // 视图读到后执行 navigator.clipboard.writeText。视图侧失败会明确报错，
      // 不会显示"已复制"（不能假装成功）。
      pendingCopy = { sessionId: sid, markdown: doc.markdown, at: Date.now() };
      log.info(`copy-handoff：文档已就绪（${doc.markdown.length} 字符），交给视图执行复制`);

      try {
        await ctx.views.open("health", "app");
      } catch (e) {
        pendingCopy = null;
        log.warn("copy-handoff：打开视图失败，无法完成复制：" + errMsg(e));
      }
    }),
  );

  /* ─────────────────── 刷新：会话变化就重算状态条 ─────────────────── */

  let refreshTimer = null;
  let refreshing = false;
  /** 刷新期间又被调度过（算完要补一次，见 refreshSlot 的注释）。 */
  let refreshPending = false;

  async function refreshSlot() {
    if (refreshing) return;
    refreshing = true;
    try {
      const sid = pickSessionId(null);
      if (!sid) return;
      const snap = await computeHealth(sid);
      if (snap) {
        lastSnapshot = snap;
        pushSlot(snap, sid);
      }
    } catch (e) {
      log.warn("刷新状态条失败：", errMsg(e));
    } finally {
      refreshing = false;
      // ⚠️ 算完再看一眼有没有「算的期间又来了新变化」（2026-12-11）。
      //
      // 上面 `if (refreshing) return` 会把并发请求直接丢掉。新会话刚发消息时恰恰是
      // 事件连发的时刻：第一次刷新还在跑，后来的全部被吞 —— 于是状态条停在旧值，
      // 要等下一次事件才更新（表现就是「过一会儿才对」）。
      // 现在改成：如果等待期间被调度过，算完立刻补一次。
      if (refreshPending) {
        refreshPending = false;
        scheduleRefresh(120);
      }
    }
  }

  function scheduleRefresh(delay = 800) {
    // 正在算的时候先记一笔：算完会立刻补一次（否则这次请求被白吞）
    if (refreshing) {
      refreshPending = true;
      return;
    }
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refreshSlot();
    }, delay);
    if (typeof refreshTimer.unref === "function") refreshTimer.unref();
  }

  disposables.push(
    ctx.workbench.onDidChange((e) => {
      if (e && Array.isArray(e.sessions)) currentSessions = e.sessions;
      scheduleRefresh(400);
    }),
  );

  disposables.push(
    ctx.context.onDidChange((e) => {
      if (!e || !e.sessionId) return;
      // ⚠️ 必须清掉这个会话的缓存（2026-12-11 修复「新会话数值要等一会儿才对」）。
      //
      // 健康态缓存的有效期是 3 秒，而宿主在「发消息 → phase 切到 request」时
      // 会连发多次 context 变化。若不清缓存，刷新拿到的是发消息前的旧快照，
      // 用户看到的就是「数值过一会儿才变」。
      // 文件没变但**语义变了**（草稿估算 → 真实请求），所以这里按事件主动失效。
      healthCache.delete(e.sessionId);
      // 视图开着就通知它重取
      for (const v of healthViews) {
        try { v.notify(STATE_URI); } catch { /* ignore */ }
      }
      // 缩短延迟：新会话发完消息后要尽快反映出真实占用
      scheduleRefresh(300);
    }),
  );

  // 首屏算一次
  scheduleRefresh(1500);

  /* ─────────────────── 实时思考守卫 ─────────────────── */

  /**
   * 守卫：轮询「最近一块已完成思考」→ 上游 `createLoopGuard` 判复读 → 中断当前轮。
   *
   * ⚠️ 与原版的**关键差异**：ZCode 不暴露逐帧思考流，库里只有整块落库的思考文本，
   * 所以止损粒度是「这一轮」而不是「这个块的剩余部分」。这一点在视图里明写，不藏。
   */

  let guardTimer = null;

  function guardEnabled() {
    // 默认开启；显式 false 才关（配置损坏按开启处理，与上游「失败不改变行为」一致）
    const cfg = readConfigHot();
    const g = cfg && typeof cfg === "object" ? cfg.guard : undefined;
    if (g === false) return false;
    if (g && typeof g === "object" && g.enabled === false) return false;
    return true;
  }

  let guardBusy = false;

  async function guardTick() {
    // 重入保护：本函数内部会 await 宿主的 interruptSession，若它超过一个轮询周期（4s），
    // 下一拍会并发进入，同一个块可能被判两次。用一个简单互斥挡住。
    if (guardBusy) return;
    guardBusy = true;
    try {
      await guardTickInner();
    } finally {
      guardBusy = false;
    }
  }

  async function guardTickInner() {
    if (!guardEnabled()) return;
    const sid = pickSessionId(null);
    if (!sid) return;

    // 先问「这一轮还活着吗」：思考块是**生成完**才落库的，
    // 不先确认运行状态，就会拿十分钟前的旧证据去掐一个新的轮次。
    try {
      const live = lib.hasRunningRequest(sid);
      if (!live.ok || !live.running) return;
    } catch {
      return;
    }

    let res;
    try {
      res = lib.latestReasoningBlock({ sessionId: sid, withinMs: 10 * 60 * 1000 });
    } catch (e) {
      log.warn("守卫读取失败：", errMsg(e));
      return;
    }
    if (!res || !res.ok || !res.block) return;

    const block = res.block;
    if (guardSeen.has(block.id)) return;
    guardSeen.add(block.id);
    while (guardSeen.size > GUARD_SEEN_MAX) {
      guardSeen.delete(guardSeen.values().next().value);
    }

    // 上游守卫：同一实例喂完整文本（它按字符推进，能正确处理分片）
    let hit = null;
    try {
      const guard = lib.createLoopGuard();
      hit = guard.push(block.text);
    } catch (e) {
      log.warn("守卫判定失败：", errMsg(e));
      return;
    }
    if (!hit) return;

// ── 身份与文本尾部 ──
    //
    // ① id 必须有确定身份：`ttlMs` 是滚动窗口，会把「上一次判过的块」挤出去，
    //    挤出去之后同一个块会被重新判一遍、再中断一次（重复中止）。所以另开一份
    //    纯 id 记录，只做「这个块处理过了」的判定。
    // ② 尾部按原版 `shapeGuardTail` 加工：默认 500 字；设
    //    `ATTENTION_HEALTH_GUARD_TAIL=0` 时只留哈希 + 长度 + 首尾 40 字特征，
    //    不落思考原文（原版的隐私控制，之前被我写死成「永远存 500 字」）。
    const hitId = `zcode:${sid}:${block.id}`;
    try {
      lib.recordGuardTrip({
        id: hitId,
        at: Date.now(),
        kind: hit.kind,
        reason: hit.reason,
        detail: hit.detail,
        ...lib.shapeGuardTail(block.text.slice(-GUARD_TAIL_SOURCE_CHARS)),
        sessionId: sid,
        turn: null,
        source: "zcode-poll",
      });
    } catch { /* 落档失败不影响止损 */ }

    bumpGuardStat(sid, hit.reason);
    log.warn(`思考复读命中（${hit.kind}：${hit.reason}），中断当前轮`);

    try {
      if (ctx.sessions && typeof ctx.sessions.interruptSession === "function") {
        await ctx.sessions.interruptSession({ session: { kind: "app", sessionId: sid } });
      } else {
        log.warn("宿主没有 interruptSession，只能记录不中断");
      }
    } catch (e) {
      log.warn("中断会话失败：", errMsg(e));
    }

    // 立刻重算状态条，让用户看到"守卫中止过"
    scheduleRefresh(600);
  }

  function startGuard() {
    if (guardTimer) return;
    guardTimer = setInterval(() => {
      void guardTick();
    }, GUARD_POLL_MS);
    if (typeof guardTimer.unref === "function") guardTimer.unref();
  }

  function stopGuard() {
    if (guardTimer) clearInterval(guardTimer);
    guardTimer = null;
  }

  startGuard();

  /* ─────────────────── 对外句柄（供视图/测试调用） ─────────────────── */

  const api = {
    computeHealth,
    buildHandoffDoc,
    refresh: refreshSlot,
    getSnapshot: () => lastSnapshot,
    getConfig: () => readConfigHot(),
    setConfig: (next) => {
      config = { ...config, ...(next || {}) };
      try { writeJsonAtomic(configPath, config); } catch (e) { log.warn("写配置失败：", errMsg(e)); }
      return config;
    },
    guardStats: () => ({
      enabled: guardEnabled(),
      sessions: guardStatsBySession.size,
      tripCountOf: (sid) => guardStatOf(sid).count,
      seen: guardSeen.size,
    }),
    dataHome,
  };
  // 视图通过 resources 拿不到函数，这里挂在 ctx 上供同进程的扩展方复用
  try { ctx.attentionHealth = api; } catch { /* ignore */ }

  log.info(`已激活（数据目录 ${dataHome}，守卫 ${guardEnabled() ? "开" : "关"}）`);

  /* ─────────────────── 停用 ─────────────────── */

  function dispose() {
    stopGuard();
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = null;
    // ⚠️ 所有进程内缓存都要清（2026-12-13 审查发现原先一个都没清）。
    // 扩展重载时会重新 activate，旧实例的缓存若留着：
    //   · healthCache 会把「上一次激活时算的快照」当成有效缓存返回；
    //   · eventCache 占着数万个事件对象不放（大会话一份就是几十 MB）；
    //   · guardStatsBySession / guardSeen 让新实例误以为"这些块已经判过"。
    healthCache.clear();
    eventCache.clear();
    guardStatsBySession.clear();
    guardSeen.clear();
    pendingCopy = null;
    lastSnapshot = null;
    lastSlotText = null;
    lastSlotTooltip = null;
    refreshing = false;
    refreshPending = false;
    for (const d of disposables) {
      try { if (typeof d === "function") d(); } catch { /* ignore */ }
    }
    healthViews.clear();
  }

  return dispose;
}

/**
 * 加载算法层（ESM）。
 *
 * 用动态 import 而不是 require：`lib/` 是 ESM（`export` 语法），CJS 里 require 会抛
 * ERR_REQUIRE_ESM。失败返回 null，由调用方降级 —— 不让一处加载失败拖垮整个扩展。
 *
 * @param {object} log
 * @returns {Promise<object|null>}
 */
async function loadLib(log) {
  try {
    const [handoff, source, guard, guardLog, history] = await Promise.all([
      import("./lib/handoff.js"),
      import("./lib/session-source.js"),
      import("./lib/guard.js"),
      import("./lib/guard-log.js"),
      import("./lib/history.js"),
    ]);
    return {
      // 折叠 / 评分 / 判定 / 渲染（上游原样）
      foldSession: handoff.foldSession,
      scoreContextHealth: handoff.scoreContextHealth,
      deriveCompactionPlan: handoff.deriveCompactionPlan,
      compactionInputOf: handoff.compactionInputOf,
      buildHandoff: handoff.buildHandoff,
      // 数据源（移植新增）
      readSessionEvents: source.readSessionEvents,
      locateDb: source.locateDb,
      listSessions: source.listSessions,
      latestReasoningBlock: source.latestReasoningBlock,
      hasRunningRequest: source.hasRunningRequest,
      compactionStats: source.compactionStats,
      buildHealthState: source.buildHealthState,
      // 守卫（上游原样）
      createLoopGuard: guard.createLoopGuard,
      recordGuardTrip: guardLog.recordGuardTrip,
      shapeGuardTail: guardLog.shapeGuardTail,
      readGuardTrips: guardLog.readGuardTrips,
      recordHandoff: history.recordHandoff,
    };
  } catch (e) {
    try { log.error("算法层加载失败：", errMsg(e)); } catch { /* ignore */ }
    return null;
  }
}

/** 停用（宿主在禁用/卸载扩展时调用）。 */
function deactivate() {
  /* 实际清理挂在 activate 返回的 dispose 上；宿主若只调这个，定时器靠 unref 不拖进程。 */
}

module.exports = { activate, deactivate, clipText, SLOT_TEXT_MAX, SLOT_TOOLTIP_MAX };