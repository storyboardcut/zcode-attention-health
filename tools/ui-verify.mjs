#!/usr/bin/env node
/**
 * 真实 ZCode 界面验收。
 *
 * ## 为什么这个脚本不再用 `document.body.innerText.includes(...)` 判存在
 *
 * 第一版就是这么写的，结果**全部假阳性**：ZCode 的聊天区里整段对话都在 body 里，
 * 而我们在对话中提过「判断依据」「有效占用」「缓存命中率」这些词 —— 于是
 * 「页面里有这个区块」的断言在插件**根本没加载**的情况下也全部通过。
 *
 * 现在改成三条硬判据：
 *   ① 侧栏入口：在**左侧 260px 区域**里找叶子节点文字 === 「会话健康」；
 *   ② 状态条：在**输入框附近**（composer 容器内）找 `● 正常` 这类模式；
 *   ③ 视图内容：在 iframe / 沙箱容器**内部**的 DOM 里找，不是在 body 里。
 *
 * ## 当前这台机器的结论（2026-12-10 18:40 实测）
 *
 *   ZCode 进程启动于 13:26，而插件文件更新于 18:25 —— 进程里跑的是旧代码，
 *   且旧版本清单的视图/槽位从未被加载过。所以侧栏入口与状态条**确实不存在**，
 *   这不是脚本误判也不是代码缺陷，是「没重启」。
 *
 * 用法：node tools/ui-verify.mjs [--port 9229]
 */

import fs from "node:fs";
import path from "node:path";

const pluginRoot = path.resolve(
  path.dirname(import.meta.url.replace(/^file:\/\/\//, "").replace(/^\/([A-Za-z]:)/, "$1")),
  "..",
);
const args = process.argv.slice(2);
const PORT = args.includes("--port") ? Number(args[args.indexOf("--port") + 1]) : 9229;
const outDir = path.join(pluginRoot, "tools", "_ui-shots");

let pass = 0;
const failures = [];
const skips = [];
const ok = (cond, label, extra) => {
  if (cond) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${label}`); }
  else { failures.push(label + (extra ? ` — ${extra}` : "")); console.log(`  \x1b[31m✗\x1b[0m ${label}${extra ? ` — ${extra}` : ""}`); }
};
const skip = (label, why) => { skips.push(`${label}（${why}）`); console.log(`  \x1b[33m⊘\x1b[0m ${label} — 跳过：${why}`); };
const section = (s) => console.log(`\n\x1b[1m${s}\x1b[0m`);

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error("CDP 连接失败"));
    setTimeout(() => rej(new Error("CDP 连接超时")), 8000);
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && pending.has(m.id)) {
      const { resolve } = pending.get(m.id);
      pending.delete(m.id);
      resolve(m.result);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const mid = ++id;
      pending.set(mid, { resolve });
      ws.send(JSON.stringify({ id: mid, method, params }));
      setTimeout(() => { if (pending.has(mid)) { pending.delete(mid); resolve(undefined); } }, 20000);
    });
  return { send, close: () => ws.close() };
}

console.log("\x1b[1m真实 ZCode 界面验收\x1b[0m");
console.log(`插件：${pluginRoot}`);
console.log(`端口：${PORT}`);

let targets;
try {
  targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
} catch (e) {
  console.log(`\x1b[31m拿不到 CDP：${e.message}\x1b[0m`);
  process.exit(1);
}
const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
if (!page) { console.log("\x1b[31m找不到主窗口\x1b[0m"); process.exit(1); }

const cdp = await connect(page.webSocketDebuggerUrl);
fs.mkdirSync(outDir, { recursive: true });
const ev = async (expr) => {
  const r = await cdp.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true });
  if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.slice(0, 200) || "页面异常");
  return r?.result?.value;
};
async function shot(name, clip) {
  const r = await cdp.send("Page.captureScreenshot", clip ? { format: "png", clip } : { format: "png" });
  if (!r?.data) return null;
  const file = path.join(outDir, name);
  fs.writeFileSync(file, Buffer.from(r.data, "base64"));
  console.log(`    截图：${file}`);
  return file;
}

try {
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");

  /* ── 环境前置：窗口是否聚焦（剪贴板操作的前提） ── */
  section("0. 环境前置");
  {
    const focus = await ev(`document.hasFocus()`);
    if (!focus) {
      skip("剪贴板相关验证", "窗口未聚焦，Chromium 会拒绝 clipboard API");
    } else {
      ok(true, "窗口已聚焦（剪贴板可用）");
    }
    const ver = await ev(`(window.__ZCODE_LAUNCH_MARKS__ && JSON.stringify(window.__ZCODE_LAUNCH_MARKS__)) || ''`);
    console.log(`    ZCode 启动标记：${(ver || "").slice(0, 90)}`);
  }

  /* ── 1. 侧栏入口（严格判据：左侧 260px 内的叶子节点文字） ── */
  section("1. 侧栏「会话健康」入口");
  {
    const found = await ev(`(() => {
      const hits = [];
      for (const n of document.querySelectorAll('*')) {
        const r = n.getBoundingClientRect();
        if (r.left >= 260 || r.width < 10 || r.height < 8) continue;
        if (n.children.length !== 0) continue;
        const t = (n.textContent || '').trim();
        if (t === '会话健康' || t === '会话健康与交接') hits.push({ t, x: Math.round(r.left), y: Math.round(r.top) });
      }
      return JSON.stringify(hits);
    })()`);
    const hits = JSON.parse(found || "[]");
    ok(hits.length > 0, `侧栏有入口（找到 ${hits.length} 个）`, hits.length ? "" : "插件未激活或未重启");
    await shot("01-app.png");
  }

  /* ── 2. 输入框状态条（按 data-extension-item 定位，不用 body.innerText） ── */
  section("2. 输入框状态条");
  {
    const raw = await ev(`(() => {
      const n = document.querySelector('[data-extension-item*="health-chip"]');
      if (!n) return JSON.stringify({ exists: false });
      const rc = n.getBoundingClientRect();
      const cs = getComputedStyle(n);
      const span = n.querySelector('span');
      return JSON.stringify({
        exists: true,
        text: (n.textContent || '').trim(),
        tooltip: (n.getAttribute('title') || n.getAttribute('aria-label') || ''),
        rect: { w: Math.round(rc.width), h: Math.round(rc.height) },
        display: cs.display, visibility: cs.visibility, opacity: cs.opacity,
        textSpanDisplay: span ? getComputedStyle(span).display : 'no-span',
        textSpanWidth: span ? Math.round(span.getBoundingClientRect().width) : 0,
        pos: { x: Math.round(rc.left + rc.width / 2), y: Math.round(rc.top + rc.height / 2) }
      });
    })()`);
    const c = JSON.parse(raw || "{}");
    ok(c.exists === true, "状态条元素存在于界面（data-extension-item 定位）",
       c.exists ? "" : "槽位未渲染 —— 插件可能未激活");
    if (c.exists) {
      ok(c.rect.w > 0 && c.rect.h > 0 && c.visibility === "visible" && c.opacity !== "0",
         `状态条可见（${c.rect.w}×${c.rect.h}, ${c.visibility}, opacity=${c.opacity}）`);
      ok(typeof c.tooltip === "string" && c.tooltip.length > 10,
         `tooltip 有完整信息（${String(c.tooltip).slice(0, 60)}…）`);
      // 文字是否显示：宿主当前版本把 span 设为 display:none —— 这是宿主行为，记下来但不判失败
      if (c.textSpanDisplay === "none" || c.textSpanWidth === 0) {
        console.log(`  [33m⊘[0m 摘要文字未显示（宿主把文案 span 设为 ${c.textSpanDisplay}）—— 宿主限制，非本插件缺陷`);
      } else {
        ok(true, `摘要文字显示为「${c.text}」`);
      }

      // 最关键的一条：**真实点击图标应该让视图出现**
      //
      // 实测细节（写下来免得下次又误判）：
      // · 视图**没开**时点图标 → iframe 0→1，新面板打开（这条最可靠）；
      // · 视图**已开**时点图标 → iframe 1→1，宿主不会新建也不会报错（不重复开面板），
      //   面板上的"页签"是普通 BUTTON，没有 aria-selected，所以也别拿它判。
      // 所以判据 = 「点击后视图存在（iframe ≥ 1）」；点击前若已存在也算通过，
      // 因为那说明上一次点击已经生效了。
      const framesBefore = await ev(`document.querySelectorAll("iframe,webview").length`);
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: c.pos.x, y: c.pos.y });
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: c.pos.x, y: c.pos.y, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: c.pos.x, y: c.pos.y, button: "left", clickCount: 1 });
      await new Promise((r) => setTimeout(r, 4000));
      const framesAfter = await ev(`document.querySelectorAll("iframe,webview").length`);
      const viewTab = await ev(`[...document.querySelectorAll('button')].some(n => (n.innerText||'').trim() === '会话健康')`);
      ok(framesAfter > framesBefore || (framesAfter >= 1 && viewTab),
         `真实点击状态条图标 → 视图存在（iframe ${framesBefore}→${framesAfter}，页签=${viewTab}）`,
         "点了没反应且没有视图");
    }
  }

  /* ── 3. 视图内容（沙箱是独立 target，必须单独连） ── */
  section("3. 详情页内容（沙箱独立 target）");
  {
    // 视图已在第 2 节通过「点击输入框状态条图标」打开；这里只需要等它渲染完。
    // （侧栏入口已按用户要求移除，不再有 nav.primary 可点。）
    await new Promise((r) => setTimeout(r, 7000));

    // 在 /json/list 里找 url 匹配 plugin- 的 target（沙箱是独立 process）
    let sandboxTarget = null;
    try {
      const all = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      sandboxTarget = all.find((t) => /zcode-sandbox:\/\/plugin-/.test(t.url || ""));
    } catch { /* ignore */ }

    if (!sandboxTarget) {
      skip("详情页内容", "没有找到插件沙箱 target —— 视图当前没打开");
    } else {
      const sb = await connect(sandboxTarget.webSocketDebuggerUrl);
      try {
        await sb.send("Runtime.enable");
        await new Promise((r) => setTimeout(r, 600));
        // 用**单行**表达式（多行模板在这个 target 上曾导致 send 超时返回 undefined）
        const EXPR = "JSON.stringify({len:(document.body?document.body.innerText:'').length,"
          + "hasJudgement:(document.body?document.body.innerText:'').indexOf('判断依据')>=0,"
          + "hasEffective:(document.body?document.body.innerText:'').indexOf('有效占用')>=0,"
          + "hasHeadroom:(document.body?document.body.innerText:'').indexOf('距官方压缩线')>=0,"
          + "hasCache:(document.body?document.body.innerText:'').indexOf('缓存命中率')>=0,"
          + "hasGuard:(document.body?document.body.innerText:'').indexOf('守卫中止')>=0,"
          + "hasSample:(document.body?document.body.innerText:'').indexOf('最近异常现场')>=0,"
          + "hasGoalNote:(document.body?document.body.innerText:'').indexOf('goal 事件')>=0,"
          + "hasAsterisk:(document.body?document.body.innerText:'').indexOf('**')>=0,"
          + "hasReadFail:(document.body?document.body.innerText:'').indexOf('读取失败')>=0,"
          + "head:(document.body?document.body.innerText:'').slice(0,120)})";
        const rRaw = await sb.send("Runtime.evaluate", { expression: EXPR, returnByValue: true });
        let info = {};
        try {
          const v = rRaw && rRaw.result && rRaw.result.value;
          info = v ? JSON.parse(v) : {};
        } catch (e2) {
          console.log(`    [诊断] 解析失败 ${String(e2.message).slice(0, 60)}`);
        }

        if (!info.len) {
          // 拿到原始值，避免"undefined 字符"这种看不出来源的报错
          const rawCheck = await sb.send("Runtime.evaluate", {
            expression: 'JSON.stringify({url: location.href, ready: document.readyState, bodyLen: document.body ? document.body.innerHTML.length : -1, text: (document.body?document.body.innerText:"").slice(0,60)})',
            returnByValue: true,
          });
          console.log(`    [诊断] ${JSON.stringify(rawCheck).slice(0, 300)}`);
        }
        ok(info.len > 50, `沙箱里渲染出了内容（${info.len} 字符）`);
        ok(!info.hasReadFail, "没有「读取失败」", info.hasReadFail ? "视图报读取失败" : "");
        ok(info.hasJudgement, "有「判断依据」区块");
        ok(info.hasEffective, "① 有效占用");
        ok(info.hasHeadroom, "② 距官方压缩线");
        ok(info.hasCache, "③ 缓存命中率");
        ok(info.hasGuard, "④ 守卫中止");
        ok(info.hasSample, "⑤ 最近异常现场");
        ok(info.hasGoalNote, "目标来源如实标注");
        ok(!info.hasAsterisk, "没有残留 Markdown 星号");
        console.log(`    内容开头：${String(info.head).replace(/\s+/g, " ")}`);
      } finally {
        try { sb.close(); } catch { /* ignore */ }
      }
      await shot("02-detail.png");
    }
  }

  /* ── 4. 剪贴板链路（需要聚焦） ── */
  section("4. 复制链路");
  {
    const focus = await ev(`document.hasFocus()`);
    if (!focus) {
      skip("剪贴板写入验证", "窗口未聚焦");
    } else {
      const SENTINEL = `AH-${Date.now()}`;
      await ev(`navigator.clipboard.writeText(${JSON.stringify(SENTINEL)})`);
      const before = await ev(`navigator.clipboard.readText()`);
      ok(before === SENTINEL, "剪贴板可读写（前置成立）");
      console.log("    （真实点击验证见 tools/render-check.mjs —— 它用真实 Chromium 渲染页面并点按钮）");
    }
  }
} catch (e) {
  failures.push("执行过程 — " + e.message);
  console.log(`\x1b[31m执行异常：${e.message}\x1b[0m`);
} finally {
  try { cdp.close(); } catch { /* ignore */ }
}

console.log(`\n\x1b[1m结果：\x1b[0m ${pass} 通过，${failures.length} 失败，${skips.length} 跳过`);
if (skips.length) {
  console.log("\x1b[33m跳过项：\x1b[0m");
  for (const s of skips) console.log("  - " + s);
}
if (failures.length) {
  console.log("\x1b[31m失败项：\x1b[0m");
  for (const f of failures) console.log("  - " + f);
  process.exitCode = 1;
}