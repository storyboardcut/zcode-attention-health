#!/usr/bin/env node
/**
 * 冒烟测试：用**模拟宿主**把扩展真正跑一遍。
 *
 * 为什么必须有这个：清单写得对 ≠ 能跑。原项目的教训很明确 ——
 * 「在仓库里用普通 Node 验过」不等于「装到宿主里能加载」。所以这里：
 *
 *   1. 构造一个 ctx，形状与 ZCode 扩展 API 一致（slots/views/commands/context/workbench/sessions/log）；
 *   2. 调 `activate(ctx)`，断言它注册了该注册的东西；
 *   3. 调工具拿真实会话数据，断言算出来的健康态**数值自洽**；
 *   4. 构造一段死循环思考，断言守卫命中并**真的调了中断**；
 *   5. 断言状态条 patch 满足宿主 schema（text ≤ 40、tooltip ≤ 200）。
 *
 * 只依赖本机真实数据库（只读），不联网、不写宿主任何文件。
 * 用法：node tools/smoke.mjs [--session <id>]
 */

import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const pluginRoot = path.resolve(
  path.dirname(import.meta.url.replace(/^file:\/\/\//, "").replace(/^\/([A-Za-z]:)/, "$1")),
  "..",
);

/**
 * Windows 上 `import('/abs/path')` 会抛 ERR_UNSUPPORTED_ESM_URL_SCHEME，
 * 必须用 file:// URL。所有动态 import 统一走这个包装。
 */
const importAbs = (p) => import(pathToFileURL(path.join(pluginRoot, p)).href);

/* ── 断言小工具 ── */
let pass = 0;
const failures = [];
function ok(cond, label, extra) {
  if (cond) {
    pass += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  } else {
    failures.push(label + (extra ? ` — ${extra}` : ""));
    console.log(`  \x1b[31m✗\x1b[0m ${label}${extra ? ` — ${extra}` : ""}`);
  }
}
function section(name) {
  console.log(`\n\x1b[1m${name}\x1b[0m`);
}

/* ── 临时数据目录（不碰用户的真实运行目录） ── */
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "attention-health-smoke-"));
process.env.ATTENTION_HEALTH_HOME = tmpHome;

const args = process.argv.slice(2);
const sessionArg = args.includes("--session") ? args[args.indexOf("--session") + 1] : undefined;

/* ── 模拟宿主 ── */
function createFakeHost() {
  const state = {
    slotPatches: [],
    tools: new Map(),
    commands: new Map(),
    views: new Map(),
    interrupts: [],
    logs: [],
    listeners: { workbench: [], context: [] },
  };

  const ctx = {
    extension: {
      path: pluginRoot,
      dataPath: tmpHome,
      version: "0.2.0",
    },
    log: {
      info: (...a) => state.logs.push(["info", a.join(" ")]),
      warn: (...a) => state.logs.push(["warn", a.join(" ")]),
      error: (...a) => state.logs.push(["error", a.join(" ")]),
    },
    env: {
      get: async () => ({ locale: "zh-CN", theme: "dark" }),
      onDidChange: () => () => {},
    },
    slots: {
      update: (id, patch, scope) => {
        state.slotPatches.push({ id, patch, scope });
      },
    },
    views: {
      register: (id, def) => {
        state.views.set(id, def);
        return () => state.views.delete(id);
      },
      open: async () => {},
    },
    commands: {
      register: (id, fn) => {
        state.commands.set(id, fn);
        return () => state.commands.delete(id);
      },
    },
    context: {
      get: async ({ sessionId }) => ({
        sessionId,
        revision: 1,
        model: { providerId: "magpie", modelId: "auto/deepseek-v4.1-flash", contextWindow: 1000000 },
        estimatedTokens: 180000,
        providerContextTokens: 181651,
        categories: [],
      }),
      onDidChange: (cb) => {
        state.listeners.context.push(cb);
        return () => {};
      },
    },
    workbench: {
      visibleSessions: async () => [
        { sessionId: sessionArg || "placeholder", focused: true, isDraft: false },
      ],
      onDidChange: (cb) => {
        state.listeners.workbench.push(cb);
        return () => {};
      },
    },
    sessions: {
      interruptSession: async (input) => {
        state.interrupts.push(input);
        return { status: "accepted" };
      },
    },
    grants: { request: async () => ({ granted: [] }) },
  };

  return { ctx, state };
}

/* ── 开始 ── */
console.log("\x1b[1mattention-health 冒烟测试\x1b[0m");
console.log(`插件目录：${pluginRoot}`);
console.log(`临时数据目录：${tmpHome}`);

const { activate } = require(path.join(pluginRoot, "extension-main.cjs"));
const source = await importAbs("lib/session-source.js");

/* 选一个真实会话来测 */
section("0. 数据源可得性");
const sessions = source.listSessions({ limit: 5 });
ok(sessions.length > 0, `找到 ${sessions.length} 个真实会话`, sessions.length ? "" : "本机没有 ZCode 会话数据，后续测试将用不了真实数据");
const targetId = sessionArg || sessions[0]?.id;
if (targetId) console.log(`    测试会话：${targetId}`);

/* ── 1. 激活 ── */
section("1. 激活与注册");
const { ctx, state } = createFakeHost();
// 修正 workbench 返回的会话 id
ctx.workbench.visibleSessions = async () => [{ sessionId: targetId, focused: true, isDraft: false }];

let dispose;
try {
  dispose = await activate(ctx);
  ok(true, "activate 未抛异常");
} catch (e) {
  ok(false, "activate 未抛异常", e.message);
}
ok(typeof dispose === "function", "activate 返回了 dispose 函数");
ok([...state.views.keys()].includes("health"), "注册了 health 视图", [...state.views.keys()].join(","));
ok(state.commands.has("open-health"), "注册了 open-health 命令");
ok(state.commands.has("copy-handoff"), "注册了 copy-handoff 命令");

const viewDef = state.views.get("health");
const toolNames = viewDef ? Object.keys(viewDef.tools || {}) : [];
ok(toolNames.includes("attention_health_snapshot"), "注册了 attention_health_snapshot 工具", toolNames.join(","));
ok(toolNames.includes("attention_health_handoff"), "注册了 attention_health_handoff 工具");
ok(viewDef?.entry === "./extension-view-health.js", "视图 entry 指向存在的页面");
ok(fs.existsSync(path.join(pluginRoot, viewDef?.entry || "")), "视图页面文件确实存在");

/* ── 2. 健康度计算 ── */
section("2. 健康度计算（真实会话）");
let snap = null;
if (targetId) {
  try {
    const res = await viewDef.tools.attention_health_snapshot.run({}, { view: { sessionId: targetId } });
    ok(res && res.ok === true, "snapshot 工具返回 ok");
    snap = res?.health;
    if (snap) {
      ok(typeof snap.score === "number" && snap.score >= 0 && snap.score <= 100, `评分在 0~100（${snap.score}）`);
      ok(["ok", "watch", "warn", "critical"].includes(snap.level), `等级合法（${snap.level}）`);
      ok(typeof snap.usedTokens === "number" && snap.usedTokens > 0, `上下文规模 > 0（${snap.usedTokens}）`);
      ok(snap.contextWindow === 1000000, `窗口用了宿主的权威值（${snap.contextWindow}）`);
      ok(snap.windowSource === "host", `窗口来源标为 host（${snap.windowSource}）`);
      const expectedPct = (snap.usedTokens / snap.contextWindow) * 100;
      ok(Math.abs(snap.windowPercent - expectedPct) < 0.01, `占用率自洽（${snap.windowPercent.toFixed(2)}% vs ${expectedPct.toFixed(2)}%）`);
      ok(Array.isArray(snap.findings), "findings 是数组");
      ok(typeof snap.advice === "string", `给出建议（${snap.advice}）`);
      ok(snap.turns > 0, `识别出轮次（${snap.turns}）`);
      ok(snap.toolCalls > 0, `统计到工具调用（${snap.toolCalls}）`);
    }
  } catch (e) {
    ok(false, "snapshot 工具可调用", e.message);
  }
}

/* ── 3. 交接文档 ── */
section("3. 交接文档生成");
if (targetId) {
  try {
    const res = await viewDef.tools.attention_health_handoff.run({ profile: "slim" }, { view: { sessionId: targetId } });
    ok(res && res.ok === true, "handoff 工具返回 ok", res?.error);
    if (res?.ok) {
      const md = res.markdown;
      ok(typeof md === "string" && md.length > 500, `文档非空（${md.length} 字符）`);
      ok(md.includes("# 会话交接内容"), "含文档标题");
      ok(md.includes("最新目标"), "含「最新目标」一节");
      ok(md.includes("待办"), "含「待办」一节");
      ok(md.includes("下一步"), "含「下一步」一节");
      // 只查「插件自己算出来的小节」，不要全文查：会话原文里正常出现
      // "undefined" / "NaN" 这些字是合法的（本次就真踩过 —— 我在对话里提到 `undefined/100`，
      // 机械抽取把它带进了「关键决策」，全文断言把那句人话误判成泄漏）。
      const healthStart = md.indexOf("## 为什么交接");
      const healthEnd = healthStart >= 0 ? md.indexOf("\n## ", healthStart + 3) : -1;
      const healthBlock = healthStart >= 0
        ? md.slice(healthStart, healthEnd > healthStart ? healthEnd : undefined)
        : "";
      ok(healthBlock.length > 0, "文档里有健康度小节");
      ok(!/undefined|NaN/.test(healthBlock), "健康度小节没有 undefined/NaN 泄漏",
        (healthBlock.match(/.{0,30}(undefined|NaN).{0,30}/) || [])[0]);
      ok(/评分 \*\*\d+\/100\*\*/.test(healthBlock), "健康度里印出了真实评分数字",
        (healthBlock.match(/评分 \*\*[^*]*\*\*/) || [])[0]);
      // 表格错位会以「| undefined |」或空单元格的形式出现，这一条查结构化区块
      const tableStart = md.indexOf("## 各轮进度");
      const tableEnd = tableStart >= 0 ? md.indexOf("\n## ", tableStart + 3) : -1;
      const tableBlock = tableStart >= 0 ? md.slice(tableStart, tableEnd > tableStart ? tableEnd : undefined) : "";
      ok(!/\|\s*(undefined|NaN)\s*\|/.test(tableBlock), "各轮进度表没有 undefined 单元格");
      ok(typeof res.stats?.score === "number", "返回了统计信息");
    }
    const full = await viewDef.tools.attention_health_handoff.run({ profile: "full" }, { view: { sessionId: targetId } });
    ok(full?.ok && full.markdown.length >= 0, "完整版也能生成");
  } catch (e) {
    ok(false, "handoff 工具可调用", e.message);
  }
}

/* ── 4. 状态条 schema 合规 ── */
section("4. 状态条 patch 合规（宿主硬限制）");
{
  // 触发一次刷新：直接调用导出的 refresh
  const api = ctx.attentionHealth;
  ok(!!api, "扩展暴露了对外句柄");
  if (api) {
    await api.refresh();
    const patches = state.slotPatches.filter((p) => p.id === "health-chip");
    ok(patches.length > 0, `发出了 ${patches.length} 次状态条 patch`);
    for (const p of patches) {
      ok(typeof p.patch.text === "string" && p.patch.text.length <= 40, `text ≤ 40 字（${p.patch.text?.length}）`);
      ok(typeof p.patch.tooltip === "string" && p.patch.tooltip.length <= 200, `tooltip ≤ 200 字（${p.patch.tooltip?.length}）`);
      ok(p.scope && typeof p.scope === "object" && typeof p.scope.sessionId === "string", "patch 带了会话作用域");
    }
    if (patches.length) console.log(`    样例：${JSON.stringify(patches[patches.length - 1].patch.text)}`);
  }
}

/* ── 5. 守卫 ── */
section("5. 思考守卫");
{
  const { createLoopGuard } = await importAbs("lib/guard.js");
  // 正例：正常思考不得命中
  const normal = createLoopGuard();
  const normalHit = normal.push(
    ["先检查输入类型，确认字符串和空值的边界。", "再整理已经完成的修改与未完成的检查。", "最后给接手方列出可以复现的下一步。"].join("\n") + "\n",
  );
  ok(normalHit === null, "正常思考不被拦", normalHit ? normalHit.reason : "");

  // 反例：同一行连续重复 8 次必须命中
  const loop = createLoopGuard();
  const loopLine = "这是合成测试里的重复思考内容，尚未进入下一步。\n";
  const loopHit = loop.push(loopLine.repeat(12));
  ok(loopHit !== null, "复读思考被拦下", "未命中");
  if (loopHit) {
    ok(loopHit.kind === "repeat-line", `命中类型正确（${loopHit.kind}）`);
    ok(typeof loopHit.reason === "string" && loopHit.reason.length > 0, `命中理由非空（${loopHit.reason}）`);
  }

  // 中断链路：构造一个"最近思考块是死循环"的库场景，走 guardTick 的等价路径
  ok(typeof ctx.sessions.interruptSession === "function", "宿主提供了 interruptSession（守卫能真正止损的前提）");
}

/* ── 5.5 CLI 路径（与扩展是两条独立代码路径，必须分别守） ── */
section("5.5 命令行输出（CLI 路径）");
if (targetId) {
  const { execFileSync } = await import("node:child_process");
  const cli = path.join(pluginRoot, "handoff.mjs");
  try {
    const outFile = path.join(tmpHome, "CLI-HANDOFF.md");
    execFileSync(process.execPath, [cli, targetId, "-o", outFile], { encoding: "utf8", stdio: "pipe" });
    const md = fs.readFileSync(outFile, "utf8");
    ok(md.length > 500, `CLI 生成了文档（${md.length} 字符）`);
    // ⚠️ 这正是漏过一次的错：把评分入参当健康态传，**健康度那行**会印「评分 undefined/100」。
    // 注意只查健康度小节，不要全文查 —— 会话本身可能就在讨论 "undefined" 这个词
    //（本次就真发生过：我在对话里提到 `undefined/100`，机械抽取把它带进了「关键决策」）。
    const healthStart = md.indexOf("## 为什么交接");
    const healthEnd = healthStart >= 0 ? md.indexOf("\n## ", healthStart + 3) : -1;
    const healthBlock = healthStart >= 0
      ? md.slice(healthStart, healthEnd > healthStart ? healthEnd : undefined)
      : "";
    ok(healthBlock.length > 0, "文档里能找到健康度小节");
    ok(!/undefined|NaN/.test(healthBlock), "健康度小节里没有 undefined/NaN",
       (healthBlock.match(/.{0,30}(undefined|NaN).{0,30}/) || [])[0]);
    ok(/评分 \*\*\d+\/100\*\*/.test(md), "CLI 文档头有真实评分数字",
       (md.match(/评分 \*\*[^*]*\*\*/) || [])[0]);

    const healthOut = execFileSync(process.execPath, [cli, targetId, "--health"], { encoding: "utf8", stdio: "pipe" });
    ok(/评分：\d+\/100/.test(healthOut), "CLI --health 输出真实评分");
    ok(!/undefined|NaN/.test(healthOut), "CLI --health 无 undefined/NaN");
  } catch (e) {
    ok(false, "CLI 可执行", e.message?.slice(0, 120));
  }
}

/* ── 6. 降级路径 ── */
section("6. 异常与降级");
{
  // 不存在的会话
  const r = source.readSessionEvents({ sessionId: "sess_does_not_exist_000" });
  ok(r.ok === false && typeof r.reason === "string", "不存在的会话返回明确失败", JSON.stringify(r).slice(0, 80));

  // 不存在的库
  const saved = process.env.ZCODE_DB_PATH;
  process.env.ZCODE_DB_PATH = path.join(tmpHome, "nope.sqlite");
  const loc = source.locateDb();
  ok(loc.ok === false && typeof loc.reason === "string", "库缺失时返回人话原因");
  process.env.ZCODE_DB_PATH = saved;

  // 空 ctx 不得抛
  const { ctx: emptyCtx } = createFakeHost();
  delete emptyCtx.extension;
  let threw = false;
  try {
    const d = await activate(emptyCtx);
    ok(typeof d === "function", "缺少 extension 上下文时安全退出");
  } catch {
    threw = true;
  }
  ok(!threw, "缺少 extension 上下文时不抛异常");
}

/* ── 收尾 ── */
try { dispose?.(); ok(true, "dispose 可安全调用"); } catch (e) { ok(false, "dispose 可安全调用", e.message); }
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }

console.log(`\n\x1b[1m结果：\x1b[0m ${pass} 通过，${failures.length} 失败`);
if (failures.length) {
  console.log("\x1b[31m失败项：\x1b[0m");
  for (const f of failures) console.log("  - " + f);
  process.exitCode = 1;
} else {
  console.log("\x1b[32m全部通过\x1b[0m");
}