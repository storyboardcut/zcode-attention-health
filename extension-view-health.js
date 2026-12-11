<!--
  attention-health 视图页面（宿主按纯文本读取本文件作为沙箱页面内容）。

  这个文件不是 JS，请不要对它做语法检查。
  它只通过 window.zcode 的四个能力工作：
    · callTool(name, input)      —— 调扩展注册的工具
    · ready()                    —— 宿主就绪
    · hostContext / subscribe()  —— 取主题与上下文
    · onResourceUpdated(uri)     —— 数据变化通知

  设计：一屏看完。上半是「现在健不健康 + 为什么」，下半是「要交接就点这里」。
  不堆按钮，不做折叠面板 —— 这个页面存在的唯一目的就是让人在 3 秒内决定
  「继续 / 压缩 / 交接」。
-->
<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>会话健康与交接</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: var(--color-background, #ffffff);
      --card: var(--color-card, #f7f8fa);
      --fg: var(--color-foreground, #171717);
      --muted: var(--color-foreground-subtle, #737373);
      --border: var(--color-border, rgba(128, 128, 128, 0.22));
      --accent: var(--color-primary, #3b82f6);
      --ok: #10b981;
      --watch: #3b82f6;
      --warn: #f59e0b;
      --crit: #ef4444;
    }
    html[data-theme="dark"] {
      --bg: var(--color-background, #141417);
      --card: var(--color-card, #1d1e23);
      --fg: var(--color-foreground, #f5f5f5);
      --muted: var(--color-foreground-subtle, #9ca3af);
      --border: var(--color-border, rgba(255, 255, 255, 0.14));
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; padding: 14px 16px 32px;
      background: var(--bg); color: var(--fg);
      font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .empty { color: var(--muted); padding: 24px 4px; text-align: center; }
    .head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; margin-bottom: 2px; }
    h1 { font-size: 15px; margin: 0; font-weight: 600; }
    .sub { color: var(--muted); font-size: 11px; }
    .card {
      background: var(--card); border: 1px solid var(--border);
      border-radius: 10px; padding: 12px 14px; margin-top: 12px;
    }
    .score-row { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
    .score { font-size: 30px; font-weight: 700; line-height: 1; letter-spacing: -1px; }
    .score small { font-size: 12px; font-weight: 400; color: var(--muted); }
    .verdict { font-size: 13px; font-weight: 600; }
    .meter { flex: 1; min-width: 140px; }
    .meter-bar { height: 6px; border-radius: 4px; background: rgba(128,128,128,.18); overflow: hidden; }
    .meter-fill { height: 100%; border-radius: 4px; transition: width .3s ease; }
    .meter-label { font-size: 11px; color: var(--muted); margin-top: 4px; }
    .kv { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; font-size: 12px; }
    .kv dt { color: var(--muted); }
    .kv dd { margin: 0; }
    ul.findings { margin: 6px 0 0; padding-left: 18px; font-size: 12px; }
    ul.findings li { margin: 2px 0; }
    .advice { margin-top: 10px; padding: 9px 11px; border-radius: 8px; font-size: 12.5px; line-height: 1.5; }
    .advice.continue { background: rgba(16,185,129,.10); border-left: 3px solid var(--ok); }
    .advice.costNote { background: rgba(59,130,246,.10); border-left: 3px solid var(--watch); }
    .advice.prepare { background: rgba(245,158,11,.12); border-left: 3px solid var(--warn); }
    .advice.handoff { background: rgba(239,68,68,.10); border-left: 3px solid var(--crit); }
    .btns { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 12px; }
    button {
      font: inherit; font-size: 12px; cursor: pointer;
      padding: 6px 12px; border-radius: 7px;
      border: 1px solid var(--border); background: var(--bg); color: var(--fg);
      transition: background .15s;
    }
    button:hover { background: rgba(128,128,128,.12); }
    button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    button.primary:hover { filter: brightness(1.08); }
    textarea {
      width: 100%; min-height: 220px; margin-top: 10px;
      font: 11.5px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      padding: 10px; border-radius: 8px; border: 1px solid var(--border);
      background: var(--bg); color: var(--fg); resize: vertical;
    }
    .note { font-size: 11px; color: var(--muted); margin-top: 8px; line-height: 1.55; }
    .warnbox {
      margin-top: 12px; padding: 9px 11px; border-radius: 8px; font-size: 11.5px; line-height: 1.55;
      background: rgba(245,158,11,.10); border: 1px solid rgba(245,158,11,.35);
    }
    .toast {
      position: fixed; left: 50%; bottom: 22px; transform: translateX(-50%) translateY(8px);
      background: rgba(20,20,24,.94); color: #fff; font-size: 12px;
      padding: 8px 16px; border-radius: 999px; opacity: 0; pointer-events: none;
      transition: opacity .2s, transform .2s;
    }
    .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
    /* ── 判断依据区 ── */
    .card-h { font-weight: 600; margin-bottom: 8px; }
    .kv-row { display: flex; gap: 10px; padding: 5px 0; border-bottom: 1px solid var(--border); font-size: 12px; }
    .kv-row:last-child { border-bottom: 0; }
    .kv-k { color: var(--muted); flex: 0 0 84px; }
    .kv-v { flex: 1; min-width: 0; }
    .kv-v b { font-variant-numeric: tabular-nums; }
    .why { display: block; color: var(--muted); font-size: 11px; margin-top: 2px; }
    /* 长说明整行块：标签在上、内容在下，不再被 84px 标签栏挤成窄列 */
    .kv-block { padding: 7px 0; border-bottom: 1px solid var(--border); font-size: 12px; }
    .kv-block:last-child { border-bottom: 0; }
    .kv-block .kv-k { display: block; margin-bottom: 3px; }
    .kv-block .kv-v { display: block; }
    .unk { color: var(--warn); }
    .ok { color: var(--ok); }
    .note-mini { font-size: 11px; color: var(--muted); margin-top: 8px; line-height: 1.5; }
    .samples { margin-top: 10px; }
    .samples-h { font-size: 11.5px; color: var(--muted); margin-bottom: 5px; }
    .sample { padding: 6px 8px; border-radius: 6px; background: rgba(128,128,128,.08); margin-bottom: 5px; }
    .sample-turn { font-size: 11px; font-weight: 600; }
    .sample-kind { font-size: 10.5px; color: var(--warn); margin-left: 6px; }
    .sample-ex {
      font: 11px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: var(--muted); margin-top: 3px; word-break: break-all;
    }
    .unk-line { padding: 2px 0; }
  </style>
</head>
<body>
  <div id="root"><div class="empty">正在读取会话…</div></div>
  <div class="toast" id="toast"></div>

<script>
(function () {
  "use strict";

  var LEVEL = {
    ok:       { text: "正常", color: "var(--ok)" },
    watch:    { text: "留意上下文", color: "var(--watch)" },
    warn:     { text: "上下文偏大", color: "var(--warn)" },
    critical: { text: "上下文过大", color: "var(--crit)" }
  };
  var ADVICE_LABEL = {
    continue:  "继续用",
    costNote:  "留意成本",
    prepare:   "准备交接",
    handoff:   "建议交接",
    compact:   "建议压缩"
  };

  var state = { health: null, handoff: null, busy: false, error: null };
  var root = document.getElementById("root");
  var toastEl = document.getElementById("toast");

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }
  function fmt(n) {
    return typeof n === "number" && isFinite(n) ? n.toLocaleString("en-US") : "—";
  }
  /**
   * 剥掉 Markdown 标记再上屏。
   *
   * 上游文案（`compactReason` / `qualityReason` 等）是**给文档写的**，里面有 `**加粗**`
   * 和反引号；直接塞进 HTML 会显示成字面星号（实测截图里就出现了「那**2 次**」）。
   * 原版 `client.js` 有同名函数，这里按它的规则补回：先剥 `**`，再剥单个 `*` 与反引号。
   */
  function stripMd(s) {
    return String(s == null ? "" : s)
      .replace(/\*\*/g, "")
      .replace(/[*`]/g, "");
  }
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    setTimeout(function () { toastEl.classList.remove("show"); }, 1800);
  }

  function applyTheme(ctx) {
    var t = ctx && ctx.theme;
    if (t === "dark" || t === "light") document.documentElement.setAttribute("data-theme", t);
  }

  /* ── 渲染 ── */

  function render() {
    if (state.error) {
      root.innerHTML = '<div class="empty">读取失败：' + esc(state.error) + "</div>";
      return;
    }
    var h = state.health;
    if (!h) { root.innerHTML = '<div class="empty">正在读取会话…</div>'; return; }

    var lv = LEVEL[h.level] || LEVEL.ok;
    var pct = typeof h.windowPercent === "number" ? Math.min(100, Math.max(0, h.windowPercent)) : null;
    var advice = h.advice || "continue";
    var adviceCls = ["continue", "costNote", "prepare", "handoff"].indexOf(advice) >= 0 ? advice : "continue";

    var isNewSession = h.usedTokensSource === "no-data" || (!h.usedTokens && h.hostPhase === "draft-preview");
    var meter = isNewSession
      // 新会话还没有任何对话，占用率无从谈起 —— 说清楚，别显示 0%
      ? '<div class="meter-label">新会话还没有对话记录 —— 占用率等发了第一条消息后再看</div>'
      : pct === null
      ? '<div class="meter-label">声明窗口未知 —— 无法判断占用率（不猜数）</div>'
      : '<div class="meter-bar"><div class="meter-fill" style="width:' + pct.toFixed(1) +
        "%;background:" + lv.color + '"></div></div>' +
        '<div class="meter-label">占声明窗口 ' + pct.toFixed(1) + "%" +
        (h.windowSource === "guessed" ? "（窗口按模型名估算，仅供参考）" : "") +
        " · 上下文 " + fmt(h.usedTokens) + " token</div>";

    var findings = (h.findings || []).length
      ? "<ul class='findings'>" + h.findings.map(function (f) { return "<li>" + esc(f) + "</li>"; }).join("") + "</ul>"
      : "<div class='sub'>未检出异常信号。</div>";

    var signals = (h.signals || []).length
      ? '<div class="sub" style="margin-top:6px">检出信号：' + esc(h.signals.join(" · ")) + "</div>"
      : "";

    /* ── 判断依据（对照原版 client.js 展开区）──
       统一规则：拿到数就显示，拿不到就写「未知」并说明为什么 —— 不编数。 */
    function row(label, valueHtml, wide) {
      // wide=true：长说明独占整行。质量维度 / 压缩档位的理由是整段话，
      // 挤在 84px 标签栏旁边会变成又窄又高的一列（实测截图里就是这个毛病）。
      if (wide) {
        return '<div class="kv-block"><div class="kv-k">' + label + '</div><div class="kv-v">' + valueHtml + "</div></div>";
      }
      return '<div class="kv-row"><span class="kv-k">' + label + "</span><span class=\"kv-v\">" + valueHtml + "</span></div>";
    }
    function unknown(why) {
      return '<span class="unk">未知</span>' + (why ? '<span class="why">' + esc(why) + "</span>" : "");
    }
    function pct(v) { return typeof v === "number" ? v.toFixed(1) + "%" : null; }

    var evRows = [];

    // ① 有效占用（分母 = 声明窗口 × 0.6，原版的「质量维度」口径）
    if (typeof h.effectivePercent === "number") {
      evRows.push(row("有效占用", "<b>" + h.effectivePercent.toFixed(1) + "%</b>" +
        '<span class="why">' + esc(h.effectiveBasis || "分母 = 声明窗口 × 0.6") + "</span>"));
    } else {
      evRows.push(row("有效占用", unknown("没有窗口数据，无法算占比")));
    }

    // ② 距官方压缩线的余量
    if (typeof h.headroomToOfficial === "number") {
      var hr = typeof h.headroomRounds === "number" ? "（约 " + h.headroomRounds + " 轮）" : "";
      evRows.push(row("距官方压缩线", "<b>" + fmt(h.headroomToOfficial) + "</b> token" + hr +
        (typeof h.avgRoundGrowth === "number" && h.avgRoundGrowth > 0
          ? '<span class="why">按每轮 +' + fmt(Math.round(h.avgRoundGrowth)) + " token 推</span>" : "")));
    } else {
      evRows.push(row("距官方压缩线", unknown("声明窗口未知")));
    }

    // ③ 缓存命中率
    if (typeof h.cacheHitRate === "number") {
      var basisTxt = h.cacheHitBasis === "tail"
        ? "最近 " + h.cacheHitSamples + " 次请求累计"
        : "样本不足 3 次，取最近一次";
      // ⚠️ 只有「命中+未命中 > 0」时才附加明细。
      // 实测截图里出现过「命中率 99.9%」旁边写「命中 0 / 未命中 0」——
      // 数字自相矛盾，读者会以为插件在编数。明细为 0 时不显示，别自打嘴巴。
      var hitN = typeof h.cacheLastHit === "number" ? h.cacheLastHit : 0;
      var missN = typeof h.cacheLastMiss === "number" ? h.cacheLastMiss : 0;
      var detail = hitN + missN > 0
        ? "：命中 " + fmt(hitN) + " / 未命中 " + fmt(missN)
        : "";
      evRows.push(row("缓存命中率", "<b>" + (h.cacheHitRate * 100).toFixed(1) + "%</b>" +
        '<span class="why">' + esc(basisTxt) + esc(detail) + "</span>"));
    } else {
      evRows.push(row("缓存命中率", unknown("没有用量读数")));
    }

    // ④ 最近一次守卫中止原因
    if (h.guardTrips > 0) {
      evRows.push(row("守卫中止", "<b>" + h.guardTrips + " 次</b>" +
        (h.lastGuardReason ? '<span class="why">最近一次：' + esc(h.lastGuardReason) + "</span>" : "")));
    } else {
      evRows.push(row("守卫中止", '<span class="ok">0 次</span>'));
    }

    // ⑤ 维度 A / B 结论（原版的双维度展示）
    if (h.qualityAdvice) {
      var qMap = { continue: "可继续", handoff: "建议交接", immediate: "建议立即新开" };
      evRows.push(row("质量维度", esc(stripMd(qMap[h.qualityAdvice] || h.qualityAdvice)) +
        (h.qualityReason ? '<span class="why">' + esc(stripMd(h.qualityReason)) + "</span>" : ""), true));
    }
    if (h.compactBand) {
      evRows.push(row("压缩档位", esc(stripMd(h.compactBandText || h.compactBand)), true));
    }
    if (typeof h.costSavingYuan === "number" && h.costPriceKnown) {
      evRows.push(row("交接可省", "¥" + h.costSavingYuan.toFixed(3) +
        '<span class="why">' + (h.costPriceTier === "peak" ? "高峰价" : "空闲价") + "</span>"));
    }

    var evidence = '<div class="kv">' + evRows.join("") + "</div>";

    // 目标来源如实标注（问题 6）：ZCode 没有 goal/change 事件
    if (h.goalSource === "latest-request-fallback") {
      evidence += '<div class="note-mini">「最新目标」取自最近一条实质性请求 —— ZCode 没有原版的 goal 事件，' +
                  "这不等于两者的语义完全一致。</div>";
    }

    // ⑥ 最近异常现场明细（原版 degradedSamples）
    var samples = Array.isArray(h.degradedSamples) ? h.degradedSamples : [];
    if (samples.length) {
      evidence += '<div class="samples"><div class="samples-h">最近异常现场（' + samples.length + " 条）</div>" +
        samples.map(function (s) {
          return '<div class="sample"><span class="sample-turn">' +
            (typeof s.turn === "number" ? "第 " + s.turn + " 轮" : "轮次未知") +
            '</span><span class="sample-kind">' + esc(s.kind || "") + "</span>" +
            '<div class="sample-ex">' + esc(s.excerpt || "") + "</div></div>";
        }).join("") + "</div>";
    } else {
      evidence += '<div class="samples"><div class="samples-h">最近异常现场</div>' +
        '<div class="sample-ex unk-line">未记录到异常现场。' +
        (h.guardTrips > 0 ? "（守卫中止过，但记录已被轮转或不在本机）" : "") + "</div></div>";
    }

    var html = "";
    html += '<div class="head"><h1>' + esc(h.title || "未命名会话") + "</h1>" +
            '<span class="sub">' + esc(h.model || "模型未知") + "</span></div>";
    html += '<div class="sub">' + esc(h.cwd || "") + "</div>";

    html += '<div class="card"><div class="score-row">' +
            '<div class="score" style="color:' + lv.color + '">' + h.score + "<small>/100</small></div>" +
            '<div><div class="verdict" style="color:' + lv.color + '">' + esc(lv.text) + "</div>" +
            '<div class="sub">' + h.turns + " 轮 · " + fmt(h.toolCalls) + " 次工具调用</div></div>" +
            '<div class="meter">' + meter + "</div>" +
            "</div>" + findings + signals +
            '<div class="advice ' + adviceCls + '"><b>' + esc(ADVICE_LABEL[advice] || "继续用") + "</b> —— " +
            esc(stripMd(h.adviceText || "")) + "</div></div>";

    // 判断依据独立成卡：这是「为什么是这个结论」的唯一出处
    html += '<div class="card"><div class="card-h">判断依据</div>' + evidence + "</div>";

    html += '<div class="card"><div style="font-weight:600;margin-bottom:6px">交接文档</div>' +
            '<div class="sub">零模型调用：全部从本地会话记录机械提炼，可直接粘进新会话。' +
            "生成内容<b>未经模型总结</b>，所以它不会因为上下文过大而失真。</div>" +
            '<div class="btns">' +
            '<button class="primary" data-act="gen-slim"' + (state.busy ? " disabled" : "") + ">生成精简版</button>" +
            '<button data-act="gen-full"' + (state.busy ? " disabled" : "") + ">生成完整版</button>" +
            '<button data-act="copy"' + (state.handoff ? "" : " disabled") + ">复制到剪贴板</button>" +
            '<button data-act="refresh"' + (state.busy ? " disabled" : "") + ">重新读取</button>" +
            "</div>" +
            (state.copyBlocked
              ? '<div class="btns"><button data-act="download">下载 .md</button></div>'
              : "") +
            (state.handoff
              ? '<textarea id="doc" readonly>' + esc(state.handoff) + "</textarea>" +
                '<div class="note">长度 ' + state.handoff.length + " 字符。粘进新会话后，接手方先读「最新目标」「待办」「下一步」三节即可。</div>"
              : '<div class="note">还没生成。点上面的按钮。</div>') +
            "</div>";

    // 会话过大被截断时如实提示：否则用户会以为「全部就这些」，少算的部分无从察觉
    if (h.truncated) {
      html += '<div class="warnbox"><b>会话过大，只分析了前 ' +
        (h.partLimit ? Number(h.partLimit).toLocaleString("en-US") : "N") +
        ' 条记录</b><br>更早的记录没有参与统计，所以「各轮进度 / 涉及的文件 / 待办」' +
        '可能少于真实数量。这是读取上限造成的，不是数据丢失。</div>';
    }

    html += '<div class="warnbox"><b>关于思考守卫（与原版的差异）</b><br>' +
            "原版在 DSH 上能<b>逐字</b>盯着思考过程，读到第 8 次重复就当场掐断。ZCode 本地库里只有" +
            "<b>已经生成完</b>的思考块，所以这里能做到的是：发现某段思考在死循环 → <b>立刻中断当前这一轮</b>。" +
            "止损依旧有效，但比原版粗一档 —— 这是宿主能力差异，不是偷懒。<br>" +
            "当前状态：<b>" + (h.guardEnabled === false ? "守卫已关闭" : "守卫已开启") + "</b>" +
            (h.guardTrips ? "，本会话已中止 " + h.guardTrips + " 次" : "") + "。</div>";

    html += '<div class="note">评分是启发式指标（阈值内部校准，未做回溯验证）：看同一会话的变化趋势可以，' +
            "不代表精确测量。全部计算在本机完成，不联网、不上传、不调用模型。</div>";

    root.innerHTML = html;
  }

  /* ── 动作 ── */

  /**
   * 调扩展工具并**解出真正的返回值**。
   *
   * ⚠️ 宿主给的是 MCP 协议包：`{ content: [...], structuredContent: {...} }`，
   * 不是我们 run() 返回的那个扁平对象。第一版直接读 `res.ok` 永远是 undefined，
   * 于是界面一直显示「读取失败」—— 而插件其实算得好好的（在沙箱里实测
   * `structuredContent` 里数据完全正确）。这个坑必须写在这里，别再踩。
   */
  async function callPluginTool(name, input) {
    var raw = await window.zcode.callTool(name, input || {});
    if (!raw) return { ok: false, error: "宿主没有返回任何内容" };
    // ① MCP 包 → 取 structuredContent
    if (raw.structuredContent && typeof raw.structuredContent === "object") return raw.structuredContent;
    // ② 退化：content 里是一段 JSON 文本
    if (Array.isArray(raw.content)) {
      for (var i = 0; i < raw.content.length; i++) {
        var c = raw.content[i];
        if (c && c.type === "text" && typeof c.text === "string") {
          try { return JSON.parse(c.text); } catch (e) { /* 继续找 */ }
        }
      }
    }
    // ③ 已经是扁平的（宿主行为变化的兜底）
    if (typeof raw.ok === "boolean") return raw;
    return { ok: false, error: "无法解析工具返回（" + Object.keys(raw).join(",") + "）" };
  }

  async function loadHealth() {
    try {
      var res = await callPluginTool("attention_health_snapshot", {});
      if (res && res.ok && res.health) {
        state.health = res.health;
        state.error = null;
      } else {
        state.error = (res && res.error) || "拿不到健康数据";
      }
    } catch (e) {
      state.error = String((e && e.message) || e);
    }
    render();
  }

  async function genHandoff(profile) {
    if (state.busy) return;
    state.busy = true;
    render();
    try {
      var res = await callPluginTool("attention_health_handoff", { profile: profile });
      if (res && res.ok && res.markdown) {
        state.handoff = res.markdown;
        toast(profile === "full" ? "完整版已生成" : "精简版已生成");
      } else {
        toast("生成失败：" + ((res && res.error) || "未知原因"));
      }
    } catch (e) {
      toast("生成失败：" + String((e && e.message) || e));
    } finally {
      state.busy = false;
      render();
    }
  }

  /**
   * 复制到剪贴板。
   *
   * ## 实测结论（2026-12-10 修正）
   *
   * **真实点击是可以复制的** —— 系统剪贴板里拿到了完整的交接文档（13,922 字符）。
   *
   * 之前误判成「沙箱限制」是我测法错了：我用 CDP 的 `Runtime.evaluate` **直接调用**
   * `navigator.clipboard.writeText`，那**没有用户手势**（不在点击事件链里），
   * 所以被判 `NotAllowedError: Document is not focused`。
   * 而用户真实点击按钮时天然带着手势，Clipboard API 直接成功，连 `hasFocus()` 都不用管。
   *
   * 所以三级回退的作用是「兜底」，不是「必需」：
   *   ① Clipboard API —— **正常路径就是它，实测成功**
   *   ② `document.execCommand('copy')` —— 兜底（旧环境 / 权限被拒时）
   *   ③ 全选文本 + 明确告知按 Ctrl+C + 提供「下载 .md」—— 最后兜底，**绝不谎称已复制**
   */
  async function copyDoc() {
    if (!state.handoff) return;

    // ① Clipboard API
    try {
      await navigator.clipboard.writeText(state.handoff);
      toast("已复制");
      return;
    } catch (e1) { /* 极少数环境会拒（无手势/无权限），走下一级兜底 */ }

    // ② execCommand：先选中 textarea
    var ta = document.getElementById("doc");
    if (ta) {
      try {
        ta.removeAttribute("readonly");
        ta.focus();
        ta.select();
        ta.setSelectionRange(0, ta.value.length);
        var okExec = false;
        try { okExec = document.execCommand("copy"); } catch (e2) { okExec = false; }
        ta.setAttribute("readonly", "readonly");
        if (okExec) { toast("已复制"); return; }
      } catch (e3) { /* 继续 */ }
    }

    // ③ 明确失败，不假装成功。同时给出**能用的出路**：
    //    · 全文已选中 → 用户按 Ctrl+C 即可；
    //    · 再补一个「下载成文件」，桥支持 downloadFile，这条路可靠。
    state.copyBlocked = true;
    render();
    // 重新渲染后 textarea 是新节点，必须再选中一次
    var ta2 = document.getElementById("doc");
    if (ta2) {
      ta2.removeAttribute("readonly");
      ta2.focus();
      ta2.select();
      ta2.setSelectionRange(0, ta2.value.length);
      ta2.setAttribute("readonly", "readonly");
    }
    toast("自动复制被拒，已选中全文，请按 Ctrl+C（或点「下载 .md」）");
  }

  /** 下载交接文档（桥支持 downloadFile；复制被拒时的可靠出路）。 */
  function downloadDoc() {
    if (!state.handoff) return;
    var name = "HANDOFF-" + new Date().toISOString().slice(0, 10) + ".md";
    try {
      if (window.zcode && typeof window.zcode.downloadFile === "function") {
        window.zcode.downloadFile({ filename: name, content: state.handoff, mimeType: "text/markdown" });
        toast("已发起下载：" + name);
        return;
      }
    } catch (e) { /* 继续兜底 */ }
    try {
      var blob = new Blob([state.handoff], { type: "text/markdown" });
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 3000);
      toast("已发起下载：" + name);
    } catch (e2) {
      toast("下载失败：" + ((e2 && e2.message) || e2));
    }
  }

  async function pickUpPendingCopy() {
    var res;
    try {
      res = await callPluginTool("attention_health_take_pending_copy", {});
    } catch (e) {
      return; // 工具不可用就当没有待复制内容，不打扰用户
    }
    if (!res || !res.ok || !res.markdown) return;

    state.handoff = res.markdown;
    render();
    try {
      await navigator.clipboard.writeText(res.markdown);
      toast("交接文档已复制（" + res.markdown.length + " 字符）");
    } catch (e1) {
      // 剪贴板被拒（无权限 / 非安全上下文）时，退回到"选中待手动复制"，
      // 并且**明确告诉用户没复制成功**。
      var ta = document.getElementById("doc");
      if (ta) {
        ta.removeAttribute("readonly");
        ta.focus();
        ta.select();
      }
      toast("自动复制失败，已为你选中全文，请按 Ctrl+C");
    }
  }

  /* ── 按钮事件（统一委托到根元素） ──
     注意：必须用「事件委托」而不是给每个按钮单独绑 —— 因为 render() 会整块替换
     innerHTML，单独绑的监听会随旧节点一起消失（实测过一次，点了没任何反应）。 */
  root.addEventListener("click", function (ev) {
    var btn = ev.target && ev.target.closest ? ev.target.closest("[data-act]") : null;
    if (!btn) return;
    var act = btn.getAttribute("data-act");
    if (act === "gen-slim") void genHandoff("slim");
    else if (act === "gen-full") void genHandoff("full");
    else if (act === "copy") void copyDoc();
    else if (act === "download") downloadDoc();
    else if (act === "refresh") { state.handoff = null; state.copyBlocked = false; void loadHealth(); }
  });

  /* ── 启动 ── */

  function boot() {
    if (!window.zcode) {
      root.innerHTML = '<div class="empty">宿主桥不可用（window.zcode 缺失），无法读取数据。</div>';
      return;
    }
    applyTheme(window.zcode.hostContext);
    try { window.zcode.subscribe(function (c) { applyTheme(c); }); } catch (e) { /* ignore */ }
    try {
      window.zcode.onResourceUpdated(function () { void loadHealth(); });
      if (window.zcode.subscribeResource) {
        void window.zcode.subscribeResource("ui://attention-health/state");
      }
    } catch (e) { /* ignore */ }
    void loadHealth();
    // copy-handoff 命令生成文档后会把内容放进"待复制"槽位并打开本页，
    // 这里主动取一次并执行复制。
    void pickUpPendingCopy();
  }

  if (window.zcode && typeof window.zcode.ready === "function") {
    window.zcode.ready().then(boot, boot);
  } else {
    boot();
  }
})();
</script>
</body>
</html>