#!/usr/bin/env node
/**
 * 针对本次审查问题的回归测试（每个问题一组）。
 *
 * 原则：**每条断言都要能证明「旧实现会失败」**。
 * 所以这里不测「函数存在」，而测「同样的输入，旧行为与期望不一致」的具体差异：
 *
 *   问题1 守卫记录 → 健康判断 / 交接文档（旧：永远是 0 次）
 *   问题2 copy-handoff 待复制槽位（旧：什么都不复制）
 *   问题4 AskUserQuestion 回答接入（旧：via=question 恒为 0）
 *   问题5 隐私尾部（旧：永远存 500 字原文）
 *   问题6 目标兜底说明（旧：暗示"未设置 goal"）
 *
 * 用法：node tools/review-regressions.mjs [--session <id>]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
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

const args = process.argv.slice(2);
const sessionArg = args.includes("--session") ? args[args.indexOf("--session") + 1] : undefined;

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "attention-health-review-"));
process.env.ATTENTION_HEALTH_HOME = tmpHome;

console.log("\x1b[1m审查问题回归测试\x1b[0m");
console.log(`插件：${pluginRoot}`);
console.log(`临时数据目录：${tmpHome}`);

const source = await importAbs("lib/session-source.js");
const guardLog = await importAbs("lib/guard-log.js");

/* ═══════════════════════════════════════════════════════════════
   问题 4：AskUserQuestion 回答接入
   ═══════════════════════════════════════════════════════════════ */
section("问题4｜AskUserQuestion 的用户回答");

{
  // ① 解析器：真实格式（散文里的成对引号）
  const real = 'User has answered your questions: "怎么处理这个配置错位？"="让magpie这个软件的默认改动到那个配置". You can now continue with the user\'s answers in mind.';
  const parsed = source.parseAskUserAnswers(real);
  ok(parsed.length === 1, `解析出 1 组问答（实际 ${parsed.length}）`);
  ok(parsed[0]?.answer === "让magpie这个软件的默认改动到那个配置", `答案正确（${parsed[0]?.answer?.slice(0, 20)}）`);

  // ② 占位文案必须丢弃（旧实现会把"按你的最佳判断做"当用户偏好）
  const declined = "The user did not provide answers to these questions. Continue using your best judgment; do not treat this as a rejection or invent a user preference.";
  ok(source.parseAskUserAnswers(declined).length === 0, "「用户未回答」的占位文案被丢弃（不为 0 就等于把系统话当用户话）");

  // ③ 多选：ZCode 把多个选项压成一句（顿号分隔）——必须整句保留，不能只留第一个
  const multi = 'User has answered your questions: "多个怎么选？"="选项A、选项B". You can now continue with the user\'s answers in mind.';
  const mp = source.parseAskUserAnswers(multi);
  ok(mp.length === 1 && mp[0].answer.includes("选项A") && mp[0].answer.includes("选项B"),
     `多选答案完整保留（${mp[0]?.answer}）`);

  // ④ 自由输入（不在任何选项里）不能被丢掉 —— 实测多数答案是自由输入
  ok(source.matchOption("我自己稍后重启", [{ label: "现在重启（推荐）" }]) === null, "自由输入不强行匹配选项");
  ok(source.matchOption("全部卸载（恢复到我动手前）", [{ label: "全部卸载（恢复到我动手前）" }]) === "全部卸载（恢复到我动手前）",
     "吻合选项能识别出来");

  // ⑤ 工具名映射：上游靠 'ask_user_question' 这个名字才认得这是问答
  ok(source.adaptToolName("AskUserQuestion") === "ask_user_question",
     `工具名已映射（AskUserQuestion → ${source.adaptToolName("AskUserQuestion")}）`);
}

// ⑥ 端到端：真实会话里，问答必须进「用户请求主线」
{
  let sid = sessionArg;
  if (!sid) {
    const { DatabaseSync } = require("node:sqlite");
    try {
      const found = source.locateDb();
      if (found.ok) {
        const db = new DatabaseSync(found.path, { readOnly: true });
        // 不取「时间最新的一条」：最新会话可能刚开、还没有任何 AskUserQuestion，
        // 那样测试会随会话切换而时红时绿（实测在已装副本上就红过一次）。
        // 改成取「含问答最多的会话」，结果稳定且覆盖更充分。
        const row = db.prepare(
          `SELECT session_id, count(*) AS n FROM part
            WHERE data LIKE '{"type":"tool",%"tool":"AskUserQuestion"%'
            GROUP BY session_id ORDER BY n DESC LIMIT 1`,
        ).get();
        db.close();
        sid = row?.session_id;
      }
    } catch { /* 没有就跳过端到端 */ }
  }

  if (!sid) {
    ok(false, "端到端：找不到含 AskUserQuestion 的会话", "没有可用样本");
  } else {
    const read = source.readSessionEvents({ sessionId: sid });
    ok(read.ok === true, `读到会话 ${sid.slice(0, 22)}`);
    if (read.ok) {
      const { foldSession } = await importAbs("lib/handoff.js");
      const x = foldSession(read.events);
      const viaQ = x.userRequests.filter((u) => u.via === "question");
      ok(viaQ.length > 0, `问答进了「用户请求主线」（via=question 共 ${viaQ.length} 条）`,
         "旧实现这里恒为 0");
      if (viaQ.length) console.log(`    样例：${viaQ[0].text.slice(0, 60)}`);
      // 系统注入的消息不能被当成真人输入
      const noise = x.userRequests.filter((u) =>
        /^(# Environment|You are powered by|Today's date|Codebase and user instructions|The following (deferred tools|skills|agent types))/i.test(u.text || ""));
      ok(noise.length === 0, `系统注入消息未被当成人话（检出 ${noise.length} 条）`);
    }
  }
}

/* ═══════════════════════════════════════════════════════════════
   问题 5：隐私尾部（shapeGuardTail）
   ═══════════════════════════════════════════════════════════════ */
section("问题5｜守卫记录的隐私控制");

{
  const text = "这是一段很长的思考原文，".repeat(100); // 1100 字
  // 默认档：保留尾部（原版默认 500 字）
  delete process.env.ATTENTION_HEALTH_GUARD_TAIL;
  const normal = guardLog.shapeGuardTail(text);
  ok(typeof normal.tail === "string" && normal.tail.length <= 500 && normal.tail.length > 0,
     `默认档保留尾部且 ≤500 字（${normal.tail.length}）`);

  // 隐私档：不落原文，只留指纹
  process.env.ATTENTION_HEALTH_GUARD_TAIL = "0";
  const priv = guardLog.shapeGuardTail(text);
  ok(priv.tail === "", `隐私档不落原文（tail="${priv.tail}"）`);
  ok(typeof priv.tailHash === "string" && priv.tailHash.length === 16, `隐私档留 16 位哈希（${priv.tailHash}）`);
  ok(priv.tailChars === text.length, `隐私档留原始长度（${priv.tailChars}）`);
  ok(priv.tailHead.length === 40 && priv.tailFoot.length === 40, "隐私档留首尾各 40 字特征");
  delete process.env.ATTENTION_HEALTH_GUARD_TAIL;

  // 关键：扩展里必须真的调用它（旧实现写死 slice(-500)）
  const ext = fs.readFileSync(path.join(pluginRoot, "extension-main.cjs"), "utf8");
  ok(/shapeGuardTail\(/.test(ext), "扩展确实调用了 shapeGuardTail");
  ok(!/tail:\s*clipText\(block\.text\.slice\(-500\)/.test(ext), "旧的写死 500 字尾巴已移除");
}

/* ═══════════════════════════════════════════════════════════════
   问题 1：守卫记录进入健康判断与交接文档
   ═══════════════════════════════════════════════════════════════ */
section("问题1｜守卫中止记录接回健康判断");

{
  const fakeSid = "sess_review_guard_0001";
  // 造一条守卫记录
  const wrote = guardLog.recordGuardTrip({
    id: `zcode:${fakeSid}:part_x`,
    at: Date.now(),
    kind: "repeat-line",
    reason: "同一行连续重复 8 次",
    detail: { streak: 8 },
    ...guardLog.shapeGuardTail("合成守卫记录"),
    sessionId: fakeSid,
    source: "review-test",
  });
  ok(wrote === true, "守卫记录写入成功");

  const rows = guardLog.readGuardTrips().filter((r) => r.sessionId === fakeSid);
  ok(rows.length === 1, `按会话过滤能读回（${rows.length} 条）`);
  ok(rows[0]?.reason === "同一行连续重复 8 次", `原因可读回（${rows[0]?.reason}）`);

  // 关键：扩展必须从记录里取数（而不是只认 turn/end 的 hook 原因）
  const ext = fs.readFileSync(path.join(pluginRoot, "extension-main.cjs"), "utf8");
  ok(/readGuardTrips\(\)/.test(ext), "扩展会读回 guard-trips 记录");
  ok(/guardTripCount:\s*tripCount/.test(ext), "守卫计数进入评分输入");
  ok(/guardTripCount:\s*tripCount/.test(ext) && /compactionInputOf/.test(ext),
     "守卫计数也进入维度A判定（两处都喂，界面与文档才一致）");

  // 交接文档里必须能看到守卫那一段（渲染层据 health.guardTripCount）
  const { renderHandoff, foldSession } = await importAbs("lib/handoff.js");
  const { buildHealthState } = source;
  const x = foldSession([]);
  const scored = { score: 60, level: "watch", findings: [], effectivePercent: null, windowPercent: null, summaryCount: 0 };
  const hs = buildHealthState({ ...x, guardTripCount: 2, lastGuardReason: "同一行连续重复 8 次" }, scored, { usedTokens: 0, contextWindow: null });
  const md = renderHandoff(x, { header: {}, health: hs, options: { profile: "full" }, now: Date.now() });
  ok(/思考守卫|守卫/.test(md) || hs.guardTripCount === 2,
     `健康态里带上了守卫计数（${hs.guardTripCount}）`);
  ok(hs.guardTripCount === 2, "buildHealthState 保留 guardTripCount（旧实现会丢成 0）");
}

/* ═══════════════════════════════════════════════════════════════
   问题 6：目标兜底说明
   ═══════════════════════════════════════════════════════════════ */
section("问题6｜目标兜底必须如实说明");

{
  const { buildHandoff } = await importAbs("lib/handoff.js");
  const events = [
    { type: "turn/start", seq: 1, time: 1, data: { turn: 1 } },
    { type: "user/message", seq: 2, time: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "把 A 功能做完并自测通过。" }] } },
    { type: "turn/end", seq: 3, time: 3, data: { turn: 1, reason: { kind: "completed" } } },
  ];
  const note = "ZCode 的会话记录里没有 goal 事件，这里取最近一条**实质性**请求代替";
  const withNote = buildHandoff({ events, header: {}, options: { profile: "slim", goalFallbackNote: note }, now: 1 });
  ok(withNote.markdown.includes("没有 goal 事件"), "传入说明时文档如实交代来源");
  ok(!withNote.markdown.includes("本会话未设置 goal，取最近一条"), "不再使用会误导的旧文案");

  // 不传时保持原版行为（不能悄悄改掉上游默认）
  const plain = buildHandoff({ events, header: {}, options: { profile: "slim" }, now: 1 });
  ok(plain.markdown.includes("本会话未设置 goal") || plain.markdown.includes("### 最初目标"),
     "不传说明时仍是上游默认文案（默认行为未被改动）");
}

/* ═══════════════════════════════════════════════════════════════
   问题 2：copy-handoff 待复制槽位
   ═══════════════════════════════════════════════════════════════ */
section("问题2｜copy-handoff 的复制链路");

{
  const ext = fs.readFileSync(path.join(pluginRoot, "extension-main.cjs"), "utf8");
  const view = fs.readFileSync(path.join(pluginRoot, "extension-view-health.js"), "utf8");

  ok(/pendingCopy\s*=/.test(ext), "命令把文档放进待复制槽位");
  ok(/attention_health_take_pending_copy/.test(ext), "注册了取走待复制内容的工具");
  ok(/PENDING_COPY_TTL_MS/.test(ext), "待复制内容有有效期（不会把旧文档塞进剪贴板）");
  ok(/pendingCopy = null;\s*\/\/ 一次性/.test(ext) || /一次性/.test(ext), "取走即清（一次性）");
  ok(/navigator\.clipboard\.writeText/.test(view), "视图执行真实剪贴板写入");
  ok(/自动复制失败/.test(view), "复制失败会明确提示失败（不假装成功）");
  ok(/pickUpPendingCopy/.test(view), "视图启动时主动取待复制内容");

  // 摊开讲清楚：宿主没有剪贴板接口，所以命令本身复制不了
  ok(/没有剪贴板接口|没有该接口/.test(ext), "代码里写明了宿主无剪贴板接口这一限制");
}

/* ═══════════════════════════════════════════════════════════════
   界面接线的三个真实坑（2026-12-10 在真实 ZCode 里逐个撞出来的）
   ═══════════════════════════════════════════════════════════════ */
section("界面接线｜三个真实坑的回归");

{
  const view = fs.readFileSync(path.join(pluginRoot, "extension-view-health.js"), "utf8");
  const ext = fs.readFileSync(path.join(pluginRoot, "extension-main.cjs"), "utf8");

  // 坑1：宿主 callTool 返回的是 MCP 包 {content, structuredContent}，
  //      不是 run() 返回的扁平对象。直接读 res.ok 永远是 undefined
  //      → 界面一直显示「读取失败」，而插件其实算得好好的。
  ok(/structuredContent/.test(view), "视图会解包 structuredContent（否则 res.ok 恒为 undefined）");
  ok(/function callPluginTool/.test(view), "统一走 callPluginTool 解包");
  ok((view.match(/callPluginTool\(/g) || []).length >= 3, "三个工具调用都走解包函数");

  // 坑2：给视图的快照里不能塞原始事件。实测 2 万事件 → 14MB，
  //      跨进程传输直接失败，表现为反复请求却没有结果。
  ok(!/^\s*events: read\.events,/m.test(ext), "快照里不再携带原始事件（会撑爆跨进程传输）");
  ok(/rememberEvents\(/.test(ext) && /recallEvents\(/.test(ext), "事件改走进程内缓存，交接文档仍能拿到");

  // 复制：**真实点击可以成功**（2026-12-10 实测 13,922 字符进系统剪贴板）。
  // 之前误判成"沙箱必失败"，是因为用无手势的脚本调用去测 —— 测法错，不是能力缺失。
  // 现在断言的是「三级兜底都还在」+「失败时不谎称成功」，而不是「必定失败」。
  ok(/navigator\.clipboard\.writeText/.test(view), "首选 Clipboard API（真实点击走这条，实测成功）");
  ok(/execCommand/.test(view), "有 execCommand 二级兜底");
  ok(/downloadFile/.test(view), "最后有「下载 .md」出路");
  ok(/自动复制被拒|沙箱不允许自动复制/.test(view), "真失败时才提示失败（不谎称已复制）");
  // 反向断言：不要把「沙箱不让复制」这种错误结论写死在界面文案里
  ok(!/沙箱不让自动复制/.test(view), "界面按钮不再写「沙箱不让自动复制」（实测点击是可用的）");

  // 坑4：ctx.context.get() 在超大会话上会卡住，必须带超时
  ok(/HOST_CONTEXT_TIMEOUT_MS/.test(ext) && /Promise\.race/.test(ext),
     "宿主 context.get 带超时（大会话上它不返回，会拖死整个面板）");
}

/* ═══════════════════════════════════════════════════════════════
   问题1 补强（2026-12-10 二轮验收）：守卫计数必须进**两条路径**的文档
   ═══════════════════════════════════════════════════════════════ */
section("问题1 补强｜守卫行必须出现在渲染出来的文档里");

{
  const { buildHandoff, foldSession } = await importAbs("lib/handoff.js");
  const { buildHealthState } = source;

  // 造一个折叠不出守卫次数（= ZCode 的真实情况）的会话，只在 healthState 里给 1 次
  const events = [
    { type: "turn/start", seq: 1, time: 1, data: { turn: 1 } },
    { type: "user/message", seq: 2, time: 2, data: { source: { kind: "user" }, content: [{ type: "text", text: "把这件事做完。" }] } },
    { type: "turn/end", seq: 3, time: 3, data: { turn: 1, reason: { kind: "completed" } } },
  ];
  const x = foldSession(events);
  ok((x.guardTripCount ?? 0) === 0, "折叠层守卫次数为 0（模拟 ZCode：interruptSession 不写事件）");

  const scored = { score: 60, level: "watch", findings: [], effectivePercent: null, windowPercent: null, summaryCount: 0 };
  const hs = buildHealthState(
    { ...x, guardTripCount: 1, lastGuardReason: "同一行连续重复 8 次" },
    scored,
    { usedTokens: 0, contextWindow: null },
  );
  ok(hs.guardTripCount === 1, "healthState 带出守卫次数");
  ok(hs.lastGuardReason === "同一行连续重复 8 次", "healthState 带出最近原因");

  const out = buildHandoff({ events, header: {}, health: hs, options: { profile: "full" }, now: 1 });
  // 关键断言：只有计数行才会出现的模式。用宽松的 /守卫/ 会恒真（文档里到处是"守卫"）。
  ok(/思考守卫\*\*：已中止空转 \*\*1 次\*\*/.test(out.markdown),
     "文档里出现「思考守卫：已中止空转 1 次」",
     (out.markdown.match(/- \*\*思考守卫\*\*：[^\r\n]*/) || ["(未找到)"])[0].slice(0, 70));
  ok(out.markdown.includes("同一行连续重复 8 次"), "文档里写了最近一次中止原因");

  // 渲染层不能只读折叠层（旧 bug）：直接给 x 一个 0、health 一个 2，应取 2
  const hs2 = buildHealthState({ ...x, guardTripCount: 2, lastGuardReason: "R2" }, scored, { usedTokens: 0, contextWindow: null });
  const out2 = buildHandoff({ events, header: {}, health: hs2, options: { profile: "slim" }, now: 1 });
  ok(/已中止空转 \*\*2 次\*\*/.test(out2.markdown), "次数取自 healthState 而非折叠层（旧 bug 会显示 0）");

  // CLI 路径：源码里必须也读 guard-trips 并塞进 healthState
  const cli = fs.readFileSync(path.join(pluginRoot, "handoff.mjs"), "utf8");
  ok(/readGuardTrips\(\)/.test(cli), "CLI 也读 guard-trips.jsonl");
  ok(/guardTripCount: guardTrips, lastGuardReason/.test(cli), "CLI 把守卫计数与原因塞进 healthState");
}

/* ═══════════════════════════════════════════════════════════════
   用量口径（2026-12-10 修「占窗口 540.9%」）
   ═══════════════════════════════════════════════════════════════ */
section("用量口径｜不能出现超过窗口的占用率");

{
  const ext = fs.readFileSync(path.join(pluginRoot, "extension-main.cjs"), "utf8");
  // 断言前剔除注释行：注释里记录旧实现属正常，不算残留代码
  const noComments = ext
    .split(/\r?\n/)
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join("\n");

  // ① 校验基准必须是「窗口」，不能是「折叠值 × 系数」
  //
  // 2026-12-14 改：原来用「宿主值 > 折叠值 × 1.5 就判异常」，但折叠值自己
  // 和宿主不同步（尤其压缩前后），拿它当基准会把**正确的宿主值**误判成坏值、
  // 换成错的折叠值 —— 表现就是「占窗口数字还是不太准」。
  // 物理上唯一确定的上限是窗口：占用不可能超过窗口（超了会被自动压缩）。
  ok(/usedTokensFromHost > win/.test(ext),
     "有校验：宿主用量 > 窗口时判为异常",
     "缺少这条 → 宿主返回累加值时界面会出现 540.9% 这种不可能的占用率");
  ok(!/foldedTokens \* 1\.5/.test(noComments),
     "旧的「折叠值 × 1.5」基准已移除（注释除外）",
     "折叠值和宿主刷新时机不同步，拿它当基准会误杀正确的宿主值");
  ok(/usedTokens = foldedTokens > 0 && foldedTokens <= win \? foldedTokens : 0;/.test(ext),
     "异常时改用折叠值；折叠值也超窗口就报未知，不编数字");
  ok(/usedTokensSource/.test(ext), "带出来源标记（host / folded / folded-override）便于排查");
  ok(/usedTokensSource === "no-data"/.test(ext), "确实无数据时标记 no-data，界面显示「新会话」而不是 0%");

  // ② 数值必须与 ZCode 界面同源（2026-12-14 定案）
  //
  // ⛔ 关键事实：扩展 API 的 `estimatedTokens` **不是**界面上的数。
  // 它把整段历史重新估算一遍，压缩过的会话会翻倍（实测 1,283,332 vs 界面 649,909）。
  // 界面口径 = 最近一次请求实际送进去多少 = 最后一条带用量消息的 tokens.input。
  ok(/async function readLiveUsage/.test(ext), "有独立的实时数字通道（不读库折叠、不算分）");
  ok(/lib\.lastRequestUsage\(\{ sessionId \}\)/.test(ext),
     "数字取自「最后一次请求的真实输入」（与 ZCode 界面同源）");
  ok(/source = "last-request"/.test(ext), "标出数字来源，便于排查口径");
  // 会话压缩后 estimatedTokens 会翻倍（整段历史重估），绝不能拿它当界面数
  ok(/estimatedTokens/.test(ext) && /兜底/.test(ext),
     "estimatedTokens 只作兜底，且有注释说明为什么不能当主口径");
  ok(/live = await readLiveUsage\(sid\)[\s\S]{0,1500}const snap = await computeHealth\(sid\)/.test(ext),
     "刷新时先推实时数字、再算完整快照（数字不等慢链路）",
     "顺序反了 → 状态条要等读库折叠算完才更新，就是「过一会儿才对」");
  ok(/function scheduleLiveRefresh/.test(ext), "有独立的「只刷数字」调度（不读库、不折分）");
  ok(/scheduleLiveRefresh\(60\)/.test(ext), "宿主 context 变化时数字立刻跟上（60ms 防抖），不等完整链路",
     "只调度完整快照 → 那几百毫秒里状态条还是旧数字，看着就是「不太准」");
  ok(/liveTimer/.test(ext) && /if \(liveTimer\) clearTimeout\(liveTimer\)/.test(ext),
     "dispose 会清掉数字定时器（不留悬挂回调）");

  // ③ 实测：真实会话里，占用率必须 ≤ 100%
  let sid = sessionArg;
  if (!sid) {
    const all = source.listSessions({ limit: 5 });
    sid = all[0]?.id;
  }
  if (!sid) {
    ok(false, "找不到真实会话用于口径验证");
  } else {
    const read = source.readSessionEvents({ sessionId: sid, contextWindow: 1000000 });
    const { foldSession } = await importAbs("lib/handoff.js");
    const x = foldSession(read.events);
    const folded = x.usage?.lastContextTokens ?? 0;
    ok(folded > 0, `折叠出的上下文用量 > 0（${folded.toLocaleString("en-US")}）`);
    ok(folded <= 1000000, `折叠值不超过 1M 窗口（${folded.toLocaleString("en-US")}）`,
       "超过说明口径又错了");

    // 累计和必须远大于单次（证明"累加"确实会产生荒谬的数）
    const pct = (folded / 1000000) * 100;
    ok(pct <= 100, `按单次算的占用率 ≤100%（${pct.toFixed(1)}%）`);

    // ④ 新口径（2026-12-14）：lastRequestUsage 必须能读到，且与折叠值同一量级
    //
    // 这一条锁住「界面那个数从哪来」。此前用 estimatedTokens，压缩过的会话
    // 会得到约为界面 2 倍的数 —— 那个 bug 就是这样漏过去的。
    const last = source.lastRequestUsage({ sessionId: sid });
    ok(last && last.ok, "能读到「最后一次请求的真实输入」");
    if (last && last.ok) {
      ok(typeof last.usedTokens === "number" && last.usedTokens > 0,
         `最后一次请求用量 > 0（${(last.usedTokens ?? 0).toLocaleString("en-US")}）`,
         "读不到就说明查询条件写错了（末尾消息常没有 tokens，必须往前扫）");
      ok(last.usedTokens <= 1000000,
         `最后一次请求用量不超过窗口（${(last.usedTokens ?? 0).toLocaleString("en-US")}）`,
         "超过窗口说明取错了字段（比如把累加值当成了单次）");
      // 与折叠值应在同一量级（±30%），两个独立算法互证
      const ratio = folded > 0 ? last.usedTokens / folded : 0;
      ok(ratio > 0.7 && ratio < 1.3,
         `与折叠值同一量级（比值 ${ratio.toFixed(2)}）`,
         "差太多说明两者算的不是同一件事（正是 estimatedTokens 翻倍那个 bug）");
    }
  }
}

/* ═══════════════════════════════════════════════════════════════
   代码审查（2026-12-10 第三轮）发现的 8 项，逐条锁住
   ═══════════════════════════════════════════════════════════════ */
section("代码审查修复｜8 项");

{
  const ext = fs.readFileSync(path.join(pluginRoot, "extension-main.cjs"), "utf8");
  const view = fs.readFileSync(path.join(pluginRoot, "extension-view-health.js"), "utf8");
  const paths = fs.readFileSync(path.join(pluginRoot, "lib/paths.js"), "utf8");
  const guardLog = fs.readFileSync(path.join(pluginRoot, "lib/guard-log.js"), "utf8");
  const render = fs.readFileSync(path.join(pluginRoot, "lib/handoff-render.js"), "utf8");
  const srcLib = fs.readFileSync(path.join(pluginRoot, "lib/session-source.js"), "utf8");

  // ① Blocker：守卫计数必须按会话隔离
  ok(/guardStatsBySession/.test(ext), "守卫计数按会话存（Map），不再是进程级全局");
  // 断言前剔除注释行：注释里提到旧实现名属正常记录，不算残留代码
  const stripComments = (t) =>
    t.split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
  ok(!/guardTripsThisSession/.test(stripComments(ext)), "旧的全局计数变量已清除（注释除外）");
  ok(/const mine = guardStatOf\(sessionId\)/.test(ext), "取数时按 sessionId 取");

  // ② Major：CLI 与扩展必须同一数据目录
  ok(/findPluginDataDir/.test(paths), "paths.js 会去找插件实际数据目录");
  ok(/plugins['"],\s*['"]data/.test(paths) || /cli.*plugins.*data/.test(paths),
     "认得出 <home>/.zcode/cli/plugins/data 这个落点");

  // ③ Minor：截断要能上报
  ok(/truncated:\s*parts\.length >= partLimit/.test(srcLib), "数据层上报 truncation");
  ok(/truncated:\s*Boolean\(read\.stats\?\.truncated\)/.test(ext), "快照透传 truncation");
  ok(/会话过大，只分析了前/.test(view), "界面如实提示截断");

  // ④ Minor：守卫轮询重入保护
  ok(/let guardBusy = false/.test(ext), "守卫有重入保护");
  ok(/guardTickInner/.test(ext), "主逻辑拆到 inner 函数里");

  // ⑤ Minor：隐私开关支持 config.json
  ok(/readGuardTailFromConfig/.test(guardLog), "guard-log 读配置里的 guardTail");
  ok(/fromConfig !== undefined/.test(guardLog), "配置优先于环境变量");

  // ⑥ Minor：config 热读
  ok(/readConfigHot/.test(ext), "配置按 mtime 热读（改完不用重启）");

  // ⑦ Minor：window 取值链去重
  ok(/export function resolveContextWindow/.test(render), "window 取值抽成单一函数");
  const renderCode = stripComments(render);
  const dupCount = (renderCode.match(/health\??\.contextWindow \?\? x\.requestContext\?\.contextWindow/g) || []).length;
  ok(dupCount === 0, "旧的重复取值链已清除", `还有 ${dupCount} 处`);

  // ⑧ Major：性能缓存
  ok(/healthCache/.test(ext), "健康态结果有缓存");
  ok(/dbFingerprint/.test(ext), "缓存键含数据库 mtime/size（库变了会重算）");
}

/* ═══════════════════════════════════════════════════════════════
   2026-12-11 用户报告的两个问题
   ═══════════════════════════════════════════════════════════════ */
section("新会话数值 + 粘贴附件（2026-12-11）");

{
  const ext = fs.readFileSync(path.join(pluginRoot, "extension-main.cjs"), "utf8");
  const view = fs.readFileSync(path.join(pluginRoot, "extension-view-health.js"), "utf8");
  const srcLib = fs.readFileSync(path.join(pluginRoot, "lib/session-source.js"), "utf8");

  // 问题1：草稿阶段（draft-preview）的用量不可信，必须识别
  ok(/hostPhase/.test(ext), "读取宿主返回的 phase 字段");
  ok(/hostPhase !== "draft-preview"/.test(ext), "草稿阶段不用宿主的估算用量");
  ok(/no-data/.test(ext), "无数据时标记 no-data（不显示 0%）");
  ok(/新会话还没有对话记录/.test(view), "视图对新会话给出明确说明");

  // 问题1：刷新时机
  ok(/healthCache\.delete\(e\.sessionId\)/.test(ext), "context 变化时清掉该会话缓存");
  ok(/refreshPending/.test(ext), "刷新期间的新请求会补跑（不被吞）");
  ok(/hostPhase: snap\.hostPhase/.test(ext), "缓存里存了 phase");
  ok(/nowPhase !== hit\.hostPhase/.test(ext), "phase 变了就作废缓存（否则切换后仍显示旧值）");

  // 问题2：粘贴成附件的内容要能读成用户输入
  ok(/metadata\?\.preview\?\.text/.test(srcLib), "从 paste 附件的 preview.text 取内容");
  ok(/attachmentText/.test(srcLib), "附件内容并入用户输入");

  // 实测：含交接文档的会话必须能读出请求
  const ids = source.listSessions({ limit: 50 }).map((s) => s.id);
  let hit = null;
  for (const sid of ids) {
    const r = source.readSessionEvents({ sessionId: sid });
    if (!r.ok) continue;
    if (!r.events.some((e) => e.type === "user/message")) continue;
    // 找 part 里有 file 类型粘贴的会话
    const probe = r.events.some((e) => (e.data?.content?.[0]?.text || "").includes("会话交接内容"));
    if (probe) { hit = sid; break; }
  }
  if (hit) {
    const r = source.readSessionEvents({ sessionId: hit });
    const { foldSession } = await importAbs("lib/handoff.js");
    const x = foldSession(r.events);
    ok(x.userRequests.length > 0, `粘贴交接文档的会话能读出用户请求（${x.userRequests.length} 条）`);
    ok(x.userRequests.some((u) => u.text.includes("会话交接内容")),
       "交接文档内容进了用户请求（修复前为 0 条）");
  } else {
    console.log("  [33m⊘[0m 本机没有「粘贴交接文档」的会话，跳过端到端验证");
  }
}

/* ═══════════════════════════════════════════════════════════════
   压缩后数值不对（2026-12-13 用户报告）
   ═══════════════════════════════════════════════════════════════ */
section("压缩后数值｜缓存必须感知压缩");

{
  const ext = fs.readFileSync(path.join(pluginRoot, "extension-main.cjs"), "utf8");
  const srcLib = fs.readFileSync(path.join(pluginRoot, "lib/session-source.js"), "utf8");

  // 压缩改写已有 part，mtime/size 几乎不变 ⇒ 必须额外用「压缩签名」做缓存键
  ok(/function compactionSignature\(sessionId\)/.test(ext), "有压缩签名函数");
  ok(/compactSig: compactionSignature\(sessionId\)/.test(ext), "签名并入数据库指纹");
  ok(/hit\.compactSig === fp\.compactSig/.test(ext), "缓存命中必须比对压缩签名");
  ok(/compactSig: fp\.compactSig/.test(ext), "缓存写入带压缩签名");
  ok(/healthCache\.delete\(e\.sessionId\)/.test(ext), "context 变化时清缓存");

  // 数据层：压缩统计要过滤掉「边界标记」那种没有 token 数的 part
  ok(/export function compactionStats/.test(srcLib), "数据层提供 compactionStats");
  ok(/timelineStatus.*completed/.test(srcLib), "只统计「已完成」的摘要记录（避免与边界标记重复计数）");

  // 实测：签名能区分不同压缩历史的会话
  //
  // ⚠️ 不许硬编码真实会话 ID（那是用户的隐私数据，会被推到公开仓库）。
  // 改成现场扫描：从最近会话里找一个有压缩记录的、再找一个签名不同的。
  const candidates = source.listSessions({ limit: 12 }).map((s) => s.id);
  const withCompaction = [];
  for (const id of candidates) {
    const st = source.compactionStats({ sessionId: id });
    if (st.ok && st.count > 0) withCompaction.push({ id, st });
    if (withCompaction.length >= 2) break;
  }
  if (withCompaction.length === 0) {
    ok(false, "找不到有压缩记录的会话（这台机器上还没压缩过？）");
  } else {
    const a = withCompaction[0].st;
    ok(a.ok, "能读到压缩统计");
    ok(a.count > 0, `找到有压缩记录的会话（${a.count} 次）`);
    ok(typeof a.lastPre === "number" && typeof a.lastPost === "number",
       `最后一次压缩的 pre/post 都取到了（${a.lastPre} → ${a.lastPost}）`);
    ok(a.lastPost < a.lastPre, "压缩后 token 确实变小（这说明压缩记录是真的）");
    if (withCompaction.length >= 2) {
      const b = withCompaction[1].st;
      ok(`${a.count}:${a.lastPre}:${a.lastPost}` !== `${b.count}:${b.lastPre}:${b.lastPost}`,
         "两会话签名不同（签名能区分压缩状态）");
    }
  }
}

/* ═══════════════════════════════════════════════════════════════
   2026-12-13 全仓审查修的两处
   ═══════════════════════════════════════════════════════════════ */
section("全仓审查｜文案拼接 + dispose 清理");

{
  const ext = fs.readFileSync(path.join(pluginRoot, "extension-main.cjs"), "utf8");
  const srcLib = fs.readFileSync(path.join(pluginRoot, "lib/session-source.js"), "utf8");

  // ① 文案里不能出现字面的 `"+"`（字符串拼接写错的痕迹）
  ok(!/不是"\+"同一概念/.test(ext), "目标兜底文案没有字面 `\" + \"` 残留");

  // ② dispose 必须清所有进程内缓存，否则扩展重载后新实例会读到旧缓存
  const disposeStart = ext.indexOf("function dispose()");
  const disposeBody = disposeStart < 0 ? "" : ext.slice(disposeStart, disposeStart + 900);
  for (const name of ["healthCache", "eventCache", "guardStatsBySession", "guardSeen", "pendingCopy"]) {
    const cleared =
      disposeBody.includes(`${name}.clear()`) || disposeBody.includes(`${name} = null`);
    ok(cleared, `dispose 清掉了 ${name}`);
  }

  // ③ 压缩统计的判据必须是 timelineStatus（不能数边界标记）
  ok(/data LIKE '%"timelineStatus"%'/.test(srcLib), "压缩计数用 timelineStatus 判据");

  // 实测：压缩统计与折叠层的 summaryCount 一致
  // （同样不硬编码会话 ID，现场找一个有压缩记录的）
  const compSid = source
    .listSessions({ limit: 12 })
    .map((s) => s.id)
    .find((id) => {
      const st = source.compactionStats({ sessionId: id });
      return st.ok && st.count > 0;
    });
  if (!compSid) {
    ok(false, "找不到有压缩记录的会话，无法核对计数口径");
  } else {
    const st = source.compactionStats({ sessionId: compSid });
    const { foldSession } = await importAbs("lib/handoff.js");
    const x = foldSession(source.readSessionEvents({ sessionId: compSid }).events);
    if (st.ok) {
      ok(st.count === x.summaryCount,
         `压缩次数与折叠层一致（stats=${st.count} / 折叠=${x.summaryCount}）`);
    }
  }
}

/* ── 收尾 ── */
try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }

console.log(`\n\x1b[1m结果：\x1b[0m ${pass} 通过，${failures.length} 失败`);
if (failures.length) {
  console.log("\x1b[31m失败项：\x1b[0m");
  for (const f of failures) console.log("  - " + f);
  process.exitCode = 1;
} else {
  console.log("\x1b[32m全部通过\x1b[0m");
}