#!/usr/bin/env node
/**
 * 守卫端到端验证：**造一个假的 sqlite 库**，里面放一段死循环思考，
 * 然后让扩展真的去轮询 → 真的调 interruptSession。
 *
 * 为什么必须造库而不是等真实事故：守卫是"宁可漏报不许误杀"的保守判据，
 * 真实会话里几乎不会出现 8 次完全相同的整行。不造库就等于这条链路从没验证过。
 *
 * 用法：node tools/guard-e2e.mjs
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire, Module } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const pluginRoot = path.resolve(
  path.dirname(import.meta.url.replace(/^file:\/\/\//, "").replace(/^\/([A-Za-z]:)/, "$1")),
  "..",
);
const importAbs = (p) => import(pathToFileURL(path.join(pluginRoot, p)).href);

let pass = 0;
const failures = [];
const ok = (cond, label, extra) => {
  if (cond) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${label}`); }
  else { failures.push(label + (extra ? ` — ${extra}` : "")); console.log(`  \x1b[31m✗\x1b[0m ${label}${extra ? ` — ${extra}` : ""}`); }
};
const section = (s) => console.log(`\n\x1b[1m${s}\x1b[0m`);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "attention-health-guard-"));
const dbPath = path.join(tmp, "fake.sqlite");

console.log("\x1b[1m守卫端到端验证\x1b[0m");
console.log(`假库：${dbPath}`);

/* ── 1. 造库：形状与 ZCode 真实库一致（只建用到的表和列） ── */
section("1. 构造假库（ZCode 真实表结构）");
{
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL DEFAULT '', workspace_id TEXT,
      parent_id TEXT, slug TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL DEFAULT '',
      path TEXT, title TEXT NOT NULL DEFAULT '', version TEXT NOT NULL DEFAULT '',
      share_url TEXT, summary_additions INTEGER, summary_deletions INTEGER,
      summary_files INTEGER, summary_diffs TEXT, revert TEXT, permission TEXT,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
      time_compacting INTEGER, time_archived INTEGER,
      task_type TEXT NOT NULL DEFAULT 'interactive',
      title_source TEXT NOT NULL DEFAULT 'first_input',
      title_message_id TEXT, time_title_updated INTEGER, trace_id TEXT,
      time_deleted INTEGER, last_outcome TEXT, owner_project_path TEXT
    );
    CREATE TABLE message (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL, data TEXT NOT NULL, sequence INTEGER
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
      data TEXT NOT NULL, sequence INTEGER
    );
    CREATE TABLE model_usage (
      id TEXT PRIMARY KEY, logical_request_id TEXT NOT NULL,
      attempt_index INTEGER NOT NULL DEFAULT 0, session_id TEXT NOT NULL,
      turn_id TEXT, trace_id TEXT, span_id TEXT, assistant_message_id TEXT,
      parent_user_message_id TEXT, query_source TEXT NOT NULL DEFAULT '',
      provider_id TEXT NOT NULL DEFAULT '', model_id TEXT NOT NULL DEFAULT '',
      variant TEXT, agent TEXT, mode TEXT, task_type TEXT, status TEXT NOT NULL,
      started_at INTEGER NOT NULL, first_token_at INTEGER, completed_at INTEGER,
      duration_ms INTEGER, time_to_first_token_ms INTEGER, finish_reason TEXT,
      tool_call_count INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
      provider_total_tokens INTEGER, computed_total_tokens INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0, retryable INTEGER NOT NULL DEFAULT 0,
      cancelled_by_user INTEGER NOT NULL DEFAULT 0, context_exceeded INTEGER NOT NULL DEFAULT 0,
      error_type TEXT, error_code TEXT, error_message TEXT, raw_usage_json TEXT,
      provider_metadata_json TEXT
    );
    CREATE TABLE tool_usage (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT, trace_id TEXT,
      tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL, side_effect_scope TEXT,
      read_only INTEGER, destructive INTEGER, approval_status TEXT, status TEXT NOT NULL,
      started_at INTEGER NOT NULL, first_output_at INTEGER, completed_at INTEGER,
      duration_ms INTEGER, time_to_first_output_ms INTEGER, exit_code INTEGER,
      output_bytes INTEGER NOT NULL DEFAULT 0, stdout_bytes INTEGER NOT NULL DEFAULT 0,
      stderr_bytes INTEGER NOT NULL DEFAULT 0, truncated INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0, retryable INTEGER NOT NULL DEFAULT 0,
      cancelled_by_user INTEGER NOT NULL DEFAULT 0, error_type TEXT, error_code TEXT,
      error_message TEXT
    );
    CREATE TABLE todo (
      session_id TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'medium', position INTEGER NOT NULL,
      time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL,
      PRIMARY KEY (session_id, position)
    );
  `);

  const SID = "sess_guard_test_0001";
  const TURN = "turn_guard_test_0001";
  const now = Date.now();

  db.prepare(
    `INSERT INTO session (id, directory, title, time_created, time_updated)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(SID, "E:\\fake", "守卫端到端验证", now - 60000, now);

  const LOOP_LINE = "这是合成测试里的重复思考内容，尚未进入下一步。\n";
  const loopText = LOOP_LINE.repeat(12);
  const normalText = "先确认输入边界，再整理已完成项。\n最后列出可复现的下一步。\n";

  // 正常块（老一点）+ 死循环块（最新）
  const blocks = [
    { id: "part_reason_normal", text: normalText, at: now - 45000 },
    { id: "part_reason_loop", text: loopText, at: now - 3000 },
  ];
  for (const b of blocks) {
    const msgId = "msg_" + b.id;
    db.prepare(
      `INSERT INTO message (id, session_id, time_created, time_updated, data, sequence)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      msgId, SID, b.at, b.at,
      JSON.stringify({
        role: "assistant",
        time: { created: b.at, completed: b.at + 500 },
        tokens: { total: 20000, input: 19000, output: 1000, reasoning: 800, cache: { read: 15000, write: 0 } },
        anchor: { turnId: TURN },
        semantics: { origin: "agent_runtime", kind: "assistant_response", uiVisibility: "visible" },
      }),
      blocks.indexOf(b),
    );
    db.prepare(
      `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      b.id, msgId, SID, b.at, b.at + 500,
      JSON.stringify({ type: "reasoning", text: b.text, time: { start: b.at, end: b.at + 500 } }),
      0,
    );
  }

  // 一条真人请求 + 用量
  db.prepare(
    `INSERT INTO message (id, session_id, time_created, time_updated, data, sequence)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    "msg_user_1", SID, now - 60000, now - 60000,
    JSON.stringify({
      role: "user",
      time: { created: now - 60000 },
      anchor: { turnId: TURN },
      semantics: { origin: "real_user", kind: "user_prompt", uiVisibility: "visible" },
    }),
    -1,
  );
  db.prepare(
    `INSERT INTO part (id, message_id, session_id, time_created, time_updated, data, sequence)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "part_user_text", "msg_user_1", SID, now - 60000, now - 60000,
    JSON.stringify({ type: "text", text: "把这件事做完。" }), 0,
  );
  db.prepare(
    `INSERT INTO model_usage (id, logical_request_id, session_id, turn_id, query_source,
       provider_id, model_id, status, started_at, finish_reason, input_tokens, output_tokens,
       cache_read_input_tokens, computed_total_tokens)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    "usage_1", "lr_1", SID, TURN, "chat", "magpie", "auto/deepseek-v4.1-flash",
    "completed", now - 30000, "tool-calls", 19000, 1000, 15000, 20000,
  );

  // 「这一轮还活着」的证据：守卫要求有 status='running' 的请求才动手，
  // 否则会拿旧思考块去掐一个新的轮次。这里造一条运行中的记录。
  db.prepare(
    `INSERT INTO model_usage (id, logical_request_id, session_id, turn_id, query_source,
       provider_id, model_id, status, started_at, input_tokens, output_tokens,
       cache_read_input_tokens, computed_total_tokens)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    "usage_running", "lr_2", SID, TURN, "chat", "magpie", "auto/deepseek-v4.1-flash",
    "running", now - 1000, 20000, 0, 15000, 20000,
  );

  db.close();
  ok(fs.existsSync(dbPath), "假库已建立");
}

/* ── 2. 指向假库，验证数据层能读到 ── */
section("2. 数据层读取假库");
process.env.ZCODE_DB_PATH = dbPath;
process.env.ATTENTION_HEALTH_HOME = path.join(tmp, "data");
{
  const src = await importAbs("lib/session-source.js");
  const list = src.listSessions({ limit: 5 });
  ok(list.length === 1, `列出 1 个会话（实际 ${list.length}）`);
  const blk = src.latestReasoningBlock({ sessionId: "sess_guard_test_0001", withinMs: 600000 });
  ok(blk.ok === true, "取到最近思考块");
  ok(blk.block && blk.block.text.includes("重复思考内容"), "取到的正是死循环那一块");
  ok(blk.block && blk.block.text.split("\n").filter(Boolean).length >= 12, `块内 12 行（${blk.block?.text.split("\n").filter(Boolean).length}）`);
}

/* ── 3. 跑扩展，验证守卫真的中断 ── */
section("3. 扩展激活 → 守卫轮询 → 中断");
{
  const SID = "sess_guard_test_0001";
  const state = { patches: [], interrupts: [], logs: [], timers: [] };
  const ctx = {
    extension: { path: pluginRoot, dataPath: path.join(tmp, "data"), version: "0.2.0" },
    log: {
      info: (...a) => state.logs.push(["info", a.join(" ")]),
      warn: (...a) => state.logs.push(["warn", a.join(" ")]),
      error: (...a) => state.logs.push(["error", a.join(" ")]),
    },
    env: { get: async () => ({ theme: "dark" }), onDidChange: () => () => {} },
    slots: { update: (id, patch, scope) => state.patches.push({ id, patch, scope }) },
    views: { register: (id, def) => { state.view = def; return () => {}; }, open: async () => {} },
    commands: { register: () => () => {} },
    context: {
      get: async () => ({
        sessionId: SID, revision: 1,
        model: { providerId: "magpie", modelId: "auto/deepseek-v4.1-flash", contextWindow: 1000000 },
        estimatedTokens: 20000, providerContextTokens: 20000, categories: [],
      }),
      onDidChange: () => () => {},
    },
    workbench: {
      visibleSessions: async () => [{ sessionId: SID, focused: true, isDraft: false }],
      onDidChange: () => () => {},
    },
    sessions: {
      interruptSession: async (input) => { state.interrupts.push(input); return { status: "accepted" }; },
    },
  };

  const { activate } = require(path.join(pluginRoot, "extension-main.cjs"));
  const dispose = await activate(ctx);
  ok(typeof dispose === "function", "扩展激活成功");

  // 守卫是定时器驱动的（4s 周期）。等一个周期 + 余量。
  console.log("    等待守卫轮询（约 5 秒）…");
  await new Promise((r) => setTimeout(r, 5200));

  ok(state.interrupts.length >= 1, `守卫调用了 interruptSession（${state.interrupts.length} 次）`);
  if (state.interrupts.length) {
    const arg = state.interrupts[0];
    const sid = arg?.session?.sessionId ?? arg?.sessionId;
    ok(sid === SID, `中断的是正确的会话（${sid}）`);
  }
  const warnLogs = state.logs.filter(([lvl]) => lvl === "warn").map(([, m]) => m);
  ok(warnLogs.some((m) => m.includes("复读") || m.includes("中断")), `日志记录了命中（${warnLogs.length} 条 warn）`);

  // 守卫落档
  const tripsFile = path.join(tmp, "data", "guard-trips.jsonl");
  ok(fs.existsSync(tripsFile), "守卫命中已落档");
  if (fs.existsSync(tripsFile)) {
    const line = fs.readFileSync(tripsFile, "utf8").split("\n").filter(Boolean)[0];
    const rec = JSON.parse(line);
    ok(rec.kind === "repeat-line", `落档类型正确（${rec.kind}）`);
    ok(rec.sessionId === SID, "落档带会话 id");
    ok(typeof rec.tail === "string" && rec.tail.length > 0, "落档保留了文本尾部（可事后复核是否误杀）");
  }

  // 唯一性：同一块不得反复中断
  const before = state.interrupts.length;
  await new Promise((r) => setTimeout(r, 4600));
  ok(state.interrupts.length === before, `同一思考块不会重复中断（${before} → ${state.interrupts.length}）`);

  /* ── 问题 1 的真实链路：中止之后，健康判断与交接文档必须看到这次中止 ── */
  const api = ctx.attentionHealth;
  ok(!!api, "扩展暴露了对外句柄（用于复查）");
  if (api) {
    const snap = await api.computeHealth(SID);
    ok(!!snap, "能算出健康态");
    if (snap) {
      ok(snap.guardTrips >= 1, `健康态里守卫计数 ≥1（实际 ${snap.guardTrips}）`,
         "旧实现这里恒为 0 —— 这正是审查指出的问题");
      ok(typeof snap.lastGuardReason === "string" && snap.lastGuardReason.length > 0,
         `带出了最近一次中止原因（${snap.lastGuardReason}）`);
      ok(Array.isArray(snap.degradedSamples) && snap.degradedSamples.length >= 1,
         `异常现场明细有内容（${snap.degradedSamples?.length} 条）`);

      const doc = api.buildHandoffDoc(snap, "full");
      ok(doc.ok === true, "交接文档生成成功");
      if (doc.ok) {
        ok(!/评分 \*\*undefined/.test(doc.markdown), "文档头评分不是 undefined");
        // ⚠️ 不能写 /思考守卫|守卫/：文档里本来就到处有"守卫"字样
        //（「关于思考守卫的差异」说明段、候选段等），那样的断言恒真、等于没测。
        // 必须匹配**只有计数行才会出现的模式**。
        ok(/思考守卫\*\*：已中止空转 \*\*\d+ 次\*\*/.test(doc.markdown),
           "文档里有守卫计数行（「思考守卫：已中止空转 N 次」）",
           (doc.markdown.match(/- \*\*思考守卫\*\*：[^\r\n]*/) || ["(未找到计数行)"])[0].slice(0, 80));
        // 并且次数必须与界面一致（用字符串包含，避免正则里 `**` 被当成量词）
        ok(doc.markdown.includes(`已中止空转 **${snap.guardTrips} 次**`),
           `文档里的次数与界面一致（${snap.guardTrips} 次）`,
           (doc.markdown.match(/已中止空转[^\r\n]{0,20}/) || ["(未找到)"])[0]);
      }
    }
  }

  dispose();
}

/* ── 4. 关掉守卫后不得中断 ── */
section("4. 配置关闭守卫 → 不得中断");
{
  const SID = "sess_guard_test_0001";
  const dataDir = path.join(tmp, "data2");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ guard: { enabled: false } }), "utf8");

  const state = { interrupts: [] };
  const ctx = {
    extension: { path: pluginRoot, dataPath: dataDir, version: "0.2.0" },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    env: { get: async () => ({}), onDidChange: () => () => {} },
    slots: { update: () => {} },
    views: { register: () => () => {}, open: async () => {} },
    commands: { register: () => () => {} },
    context: { get: async () => ({ model: { contextWindow: 1000000 }, providerContextTokens: 20000 }), onDidChange: () => () => {} },
    workbench: { visibleSessions: async () => [{ sessionId: SID, focused: true }], onDidChange: () => () => {} },
    sessions: { interruptSession: async (i) => { state.interrupts.push(i); return {}; } },
  };
  const { activate } = require(path.join(pluginRoot, "extension-main.cjs"));
  const dispose = await activate(ctx);
  await new Promise((r) => setTimeout(r, 5200));
  ok(state.interrupts.length === 0, `守卫关闭后没有中断（${state.interrupts.length} 次）`);
  dispose();
}

/* ── 4.5 关键负例：会话已经停了，不得拿旧证据去中断 ── */
section("4.5 会话不在运行 → 不得中断（防「旧证据掐新轮次」）");
{
  const SID = "sess_guard_test_0001";
  const idleDb = path.join(tmp, "idle.sqlite");
  fs.copyFileSync(dbPath, idleDb);
  {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(idleDb);
    db.prepare("UPDATE model_usage SET status='completed' WHERE status='running'").run();
    db.close();
  }

  const saved = process.env.ZCODE_DB_PATH;
  process.env.ZCODE_DB_PATH = idleDb;

  const state = { interrupts: [] };
  const ctx = {
    extension: { path: pluginRoot, dataPath: path.join(tmp, "data3"), version: "0.2.0" },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    env: { get: async () => ({}), onDidChange: () => () => {} },
    slots: { update: () => {} },
    views: { register: () => () => {}, open: async () => {} },
    commands: { register: () => () => {} },
    context: { get: async () => ({ model: { contextWindow: 1000000 }, providerContextTokens: 20000 }), onDidChange: () => () => {} },
    workbench: { visibleSessions: async () => [{ sessionId: SID, focused: true }], onDidChange: () => () => {} },
    sessions: { interruptSession: async (i) => { state.interrupts.push(i); return {}; } },
  };
  const { activate } = require(path.join(pluginRoot, "extension-main.cjs"));
  const dispose = await activate(ctx);
  await new Promise((r) => setTimeout(r, 5200));
  ok(state.interrupts.length === 0, `空闲会话没有被误中断（${state.interrupts.length} 次）`);
  dispose();

  process.env.ZCODE_DB_PATH = saved;
}

/* ── 5. 排查用：hasRunningRequest 本身 ── */
section("5. 运行状态判定");
{
  const saved = process.env.ZCODE_DB_PATH;
  process.env.ZCODE_DB_PATH = dbPath;
  const src = await importAbs("lib/session-source.js");
  const live = src.hasRunningRequest("sess_guard_test_0001");
  ok(live.ok === true && live.running === true, "有 running 记录时判定为运行中");
  process.env.ZCODE_DB_PATH = path.join(tmp, "idle.sqlite");
  const idle = src.hasRunningRequest("sess_guard_test_0001");
  ok(idle.ok === true && idle.running === false, "无 running 记录时判定为空闲");
  process.env.ZCODE_DB_PATH = saved;
}

/* ── 收尾 ── */
delete process.env.ZCODE_DB_PATH;
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }

console.log(`\n\x1b[1m结果：\x1b[0m ${pass} 通过，${failures.length} 失败`);
if (failures.length) {
  console.log("\x1b[31m失败项：\x1b[0m");
  for (const f of failures) console.log("  - " + f);
  process.exitCode = 1;
} else {
  console.log("\x1b[32m全部通过\x1b[0m");
}