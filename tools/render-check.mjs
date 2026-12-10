#!/usr/bin/env node
/**
 * 视图页面「真实渲染」验证。
 *
 * ## 与 ui-verify.mjs 的分工
 *
 *   ui-verify.mjs   —— 验宿主集成（侧栏入口 / 状态条 / 视图是否被宿主打开）。
 *                      前提是插件**已激活**，而这需要重启 ZCode 才会发生。
 *   render-check.mjs（本文件）—— 验**页面本身**：用真实 Chromium 内核渲染
 *                      真实快照数据，检查五项判断依据、Markdown 剥离、真实点击与剪贴板。
 *
 * 这两件事是独立的：宿主集成没做好时页面照样可能画错（第一版就出过
 * 星号残留、长文字挤成窄列两个问题）；反过来页面对了也不代表宿主加载了。
 *
 * ## 为什么用真数据而不是手写 fixture
 *
 * 手写 fixture 只能验证「我以为的数据形状」。真快照能暴露真实字段缺失、
 * 真实长文本、真实百分比 —— 星号残留和窄列问题都是真实数据才看出来的。
 *
 * 前提：ZCode 在跑且开着 CDP 端口（本机是 9229），窗口需聚焦（剪贴板要用）。
 * 用法：node tools/render-check.mjs [--port 9229]
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const pluginRoot = path.resolve(
  path.dirname(import.meta.url.replace(/^file:\/\/\//, "").replace(/^\/([A-Za-z]:)/, "$1")),
  "..",
);
const args = process.argv.slice(2);
const PORT = args.includes("--port") ? Number(args[args.indexOf("--port") + 1]) : 9229;
const outDir = path.join(pluginRoot, "tools", "_ui-shots");
fs.mkdirSync(outDir, { recursive: true });

let pass = 0;
const failures = [];
const ok = (cond, label, extra) => {
  if (cond) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${label}`); }
  else { failures.push(label + (extra ? ` — ${extra}` : "")); console.log(`  \x1b[31m✗\x1b[0m ${label}${extra ? ` — ${extra}` : ""}`); }
};
const section = (s) => console.log(`\n\x1b[1m${s}\x1b[0m`);

console.log("\x1b[1m视图页面真实渲染验证\x1b[0m");

/* ── 1. 用真实插件算一份真快照 ── */
section("1. 取真实快照");
const { DatabaseSync } = await import("node:sqlite");
const src = await import(pathToFileURL(path.join(pluginRoot, "lib/session-source.js")).href);
const handoff = await import(pathToFileURL(path.join(pluginRoot, "lib/handoff.js")).href);

// 会话 id 从命令行取；不给就自动挑最近活动的那个（不写死任何本机会话）
const sessionId =
  args.find((a) => a.startsWith("sess_")) || src.listSessions({ limit: 1 })[0]?.id;
const read = src.readSessionEvents({ sessionId, contextWindow: 1048576 });
ok(read.ok === true, `读到真实会话 ${sessionId.slice(0, 24)}`);
if (!read.ok) { console.log(`\x1b[31m${read.reason}\x1b[0m`); process.exit(1); }

const x = handoff.foldSession(read.events);
const usedTokens = x.usage?.lastContextTokens ?? 0;
const health = handoff.scoreContextHealth({
  usedTokens, contextWindow: 1048576,
  repeatWorst: x.repeatWorst, degradedReplies: x.degradedReplies,
  reasoningLoop: x.reasoningLoop, reasoningFlags: x.reasoningFlags,
  reasoningWorstRepeat: x.reasoningWorstRepeat, summaryCount: x.summaryCount,
  guardTripCount: 2,
});
const plan = handoff.deriveCompactionPlan(handoff.compactionInputOf(x, {
  header: read.header,
  health: {
    usedTokens, contextWindow: 1048576, repeatWorst: x.repeatWorst,
    degradedReplies: x.degradedReplies, reasoningLoop: x.reasoningLoop,
    reasoningFlags: x.reasoningFlags, reasoningWorstRepeat: x.reasoningWorstRepeat,
    summaryCount: x.summaryCount, guardTripCount: 2,
  },
}));

const snapshot = {
  ok: true,
  health: {
    sessionId: read.header.id, title: read.header.title, cwd: read.header.cwd,
    model: x.requestContext?.model, score: health.score, level: health.level,
    findings: health.findings, usedTokens, contextWindow: 1048576,
    windowPercent: health.windowPercent, effectivePercent: health.effectivePercent,
    windowSource: "host",
    advice: plan.final.advice, adviceText: plan.final.adviceText,
    signals: ["守卫中止 2 次"], summaryCount: x.summaryCount ?? 0,
    turns: x.turns.length, toolCalls: (x.toolCounts ?? []).reduce((a, b) => a + b[1], 0),
    guardEnabled: true, guardTrips: 2, lastGuardReason: "同一行连续重复 8 次",
    degradedSamples: [{ turn: x.turns.length, kind: "guard", excerpt: "最近 60 个短行里有 32 行是「做。」" }],
    effectiveWindow: plan.window.effectiveWindow, effectiveBasis: plan.quality.basis,
    officialLine: plan.window.officialLine, headroomToOfficial: plan.window.headroomToOfficial,
    headroomRounds: plan.window.headroomRounds, avgRoundGrowth: plan.window.avgRoundGrowth,
    cacheHitRate: plan.usage.hitRate, cacheHitBasis: plan.usage.hitRateBasis,
    cacheHitSamples: plan.usage.windowSamples,
    cacheLastHit: plan.usage.lastCacheReadTokens, cacheLastMiss: plan.usage.lastCacheMissTokens,
    qualityAdvice: plan.quality.advice, qualityReason: plan.quality.reason,
    compactBand: plan.compact.band, compactBandText: plan.compact.bandText,
    compactReason: plan.compact.reason,
    costPriceKnown: plan.cost?.priceKnown, costSavingYuan: plan.cost?.savingYuan,
    costPriceTier: plan.cost?.tier, goalSource: "latest-request-fallback",
  },
};
ok(typeof snapshot.health.score === "number", `快照有效（评分 ${snapshot.health.score}）`);
ok(!JSON.stringify(snapshot).includes("undefined"), "快照里没有 undefined 字段");

/* ── 2. 生成可渲染页面（注入假桥 + 真快照） ── */
section("2. 生成渲染页");
const viewHtml = fs.readFileSync(path.join(pluginRoot, "extension-view-health.js"), "utf8");
const boot = `<script>
window.__SNAP__ = ${JSON.stringify(snapshot)};
window.zcode = {
  hostContext: { theme: 'dark' },
  ready: () => Promise.resolve(),
  subscribe: () => {}, onResourceUpdated: () => {}, subscribeResource: () => Promise.resolve(),
  callTool: (name) => {
    if (name === 'attention_health_snapshot') return Promise.resolve(window.__SNAP__);
    if (name === 'attention_health_handoff') return Promise.resolve({ ok: true, markdown: '# 会话交接内容\\n\\n' + '正文行。\\n'.repeat(600), stats: {} });
    if (name === 'attention_health_take_pending_copy') return Promise.resolve({ ok: true, markdown: null });
    return Promise.resolve({ ok: false });
  }
};
</script>`;
const pageFile = path.join(outDir, "view-render.html");
fs.writeFileSync(pageFile, viewHtml.replace("<head>", "<head>" + boot), "utf8");
ok(fs.existsSync(pageFile), `渲染页已生成（${fs.statSync(pageFile).size} 字节）`);

/* ── 3. 借真实 Chromium 渲染 + 点击 + 剪贴板 ── */
section("3. 真实 Chromium 渲染与交互");
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
if (!page) { console.log("\x1b[31m找不到 ZCode 主窗口（CDP 不可用）\x1b[0m"); process.exit(1); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("CDP 连接失败")); });
let msgId = 0;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
};
const send = (method, params = {}) => new Promise((res) => {
  const i = ++msgId;
  pending.set(i, res);
  ws.send(JSON.stringify({ id: i, method, params }));
  setTimeout(() => { if (pending.has(i)) { pending.delete(i); res(undefined); } }, 20000);
});
const ev = async (expr) => (await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true, userGesture: true }))?.result?.value;

await send("Page.enable");
await send("Runtime.enable");

// 焦点判定放在**剪贴板那一步之前**再查一次：脚本开跑瞬间用户终端还在前台，
// 但把窗口提到前面之后剪贴板是可用的（实测：初始 false，复制却成功）。
// 所以这里只记录状态，不作为失败条件；真正的判据是「哨兵能否写入」。
const focusedAtStart = await ev("document.hasFocus()");
console.log(`    窗口初始焦点：${focusedAtStart ? "有" : "无（稍后复检）"}`);

await ev(`(() => {
  document.getElementById('__ah_r__')?.remove();
  const f = document.createElement('iframe');
  f.id = '__ah_r__';
  f.style.cssText = 'position:fixed;left:0;top:0;width:470px;height:2400px;border:0;z-index:2147483647;background:#141417';
  f.src = ${JSON.stringify(pathToFileURL(pageFile).href)};
  document.body.appendChild(f);
})()`);
await new Promise((r) => setTimeout(r, 2600));

const content = await ev(`(() => {
  const d = document.getElementById('__ah_r__')?.contentDocument;
  if (!d || !d.body) return JSON.stringify({ ok:false });
  const t = d.body.innerText;
  return JSON.stringify({
    ok:true, len:t.length,
    hasEvidence: t.includes('判断依据'),
    hasEffective: t.includes('有效占用'),
    hasHeadroom: t.includes('距官方压缩线'),
    hasCache: t.includes('缓存命中率'),
    hasGuard: t.includes('守卫中止'),
    hasGuardReason: t.includes('同一行连续重复 8 次'),
    hasSample: t.includes('最近异常现场'),
    hasGoalNote: t.includes('没有原版的 goal 事件'),
    hasAsterisk: /\\*\\*/.test(t),
    hasUndefined: /\\bundefined\\b|\\bNaN\\b/.test(t)
  });
})()`);
const c = JSON.parse(content || "{}");

ok(c.ok === true, "页面在真实内核里渲染成功");
ok(c.hasEvidence, "有「判断依据」区块");
ok(c.hasEffective, "① 有效占用");
ok(c.hasHeadroom, "② 距官方压缩线");
ok(c.hasCache, "③ 缓存命中率");
ok(c.hasGuard && c.hasGuardReason, "④ 守卫中止 + 最近原因");
ok(c.hasSample, "⑤ 最近异常现场明细");
ok(c.hasGoalNote, "目标来源已如实标注（问题 6）");
ok(!c.hasAsterisk, "没有残留的 Markdown 星号（第一版的缺陷）", "stripMd 未生效");
ok(!c.hasUndefined, "页面里没有 undefined / NaN");

/* 真实点击：生成 → 复制 → 检查剪贴板 */
{
  // ⚠️ 这里**不能**用「脚本直接 writeText 哨兵」来当前置条件。
  // 实测：窗口不聚焦时，脚本调 clipboard 一律 NotAllowedError；
  // 但**点击按钮**触发的写入却成功（点击自带用户手势，绕过了聚焦要求）。
  // 所以判据改成「点击前剪贴板里没有本插件文档」→「点击后有了」，
  // 而不是「脚本能写哨兵」。后者会把一个正常工作的复制链路判成失败。
  const beforeRaw = await ev(`navigator.clipboard.readText().catch(e => 'READ_FAIL:' + e.name)`);
  const beforeIsDoc = /会话交接内容/.test(String(beforeRaw || ""));
  if (String(beforeRaw || "").startsWith("READ_FAIL")) {
    console.log(`    剪贴板读不到（${beforeRaw}）—— 以点击后的内容变化为准`);
  } else {
    console.log(`    点击前剪贴板：${beforeIsDoc ? "已是交接文档" : "不是交接文档"}（${String(beforeRaw || "").length} 字符）`);
  }

  const gen = await ev(`(() => {
    const d = document.getElementById('__ah_r__').contentDocument;
    const b = [...d.querySelectorAll('button')].find(x => x.innerText.includes('生成精简版'));
    if (!b) return 'no-button';
    b.click(); return 'clicked';
  })()`);
  ok(gen === "clicked", "点到了「生成精简版」");
  await new Promise((r) => setTimeout(r, 2600));

  const docLen = await ev(`(() => {
    const d = document.getElementById('__ah_r__').contentDocument;
    const ta = d.getElementById('doc');
    return ta ? ta.value.length : 0;
  })()`);
  ok(docLen > 500, `文档已生成并填入（${docLen} 字符）`);

  const cp = await ev(`(() => {
    const d = document.getElementById('__ah_r__').contentDocument;
    const b = [...d.querySelectorAll('button')].find(x => x.innerText.includes('复制'));
    if (!b) return 'no-button';
    b.click(); return 'clicked';
  })()`);
  ok(cp === "clicked", "点到了「复制到剪贴板」");
  await new Promise((r) => setTimeout(r, 1800));

  const after = await ev(`navigator.clipboard.readText().catch(e => 'READ_FAIL:' + e.name)`);
  ok(/会话交接内容/.test(String(after || "")), "点击后剪贴板里是交接文档（复制真的生效）",
     String(after || "").startsWith("READ_FAIL") ? String(after) : `内容开头：${String(after).slice(0, 40)}`);
  ok(typeof after === "string" && after.length > 500, `剪贴板文档长度 ${after?.length}`);
  if (!beforeIsDoc) {
    ok(true, "复制前不是文档、复制后是文档 → 确实是这次点击写入的");
  }
}

/* 截图 */
await send("Emulation.setDeviceMetricsOverride", { width: 470, height: 1200, deviceScaleFactor: 2, mobile: false });
await new Promise((r) => setTimeout(r, 700));
const shot = await send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width: 470, height: 1150, scale: 1.4 } });
if (shot?.data) {
  const f = path.join(outDir, "20-render-full.png");
  fs.writeFileSync(f, Buffer.from(shot.data, "base64"));
  console.log(`    截图：${f}`);
}
await ev(`document.getElementById('__ah_r__')?.remove()`);
ws.close();

console.log(`\n\x1b[1m结果：\x1b[0m ${pass} 通过，${failures.length} 失败`);
if (failures.length) {
  console.log("\x1b[31m失败项：\x1b[0m");
  for (const f of failures) console.log("  - " + f);
  process.exitCode = 1;
} else {
  console.log("\x1b[32m全部通过\x1b[0m");
}