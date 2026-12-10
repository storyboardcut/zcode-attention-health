#!/usr/bin/env node
/**
 * 离线交接文档生成器（ZCode 版）。
 *
 * 对应原版的 `handoff.mjs`：从会话记录里**机械提炼**一份结构化交接文档，
 * **不调用任何模型**。区别只在数据源 —— 原版读 `$DSH_HOME/sessions/*.jsonl.zstd`，
 * 这里读 ZCode 的本地 sqlite。
 *
 * ## 用法
 *
 * ```bash
 * node handoff.mjs                        # 当前工作目录的最新会话 → stdout
 * node handoff.mjs --list                 # 列出最近的会话
 * node handoff.mjs <会话id或前缀>          # 指定会话
 * node handoff.mjs -o HANDOFF.md          # 写入文件
 * node handoff.mjs --health               # 只做健康自检，不生成文档
 * node handoff.mjs --full                 # 完整版（默认精简版）
 * node handoff.mjs --calibration          # 汇总历史交接记录
 * ```
 *
 * ## 为什么保留 CLI
 *
 * 三个理由：① 不打开界面也能用（比如在别的主机、或界面出问题时）；
 * ② 交接文档要能进脚本/进 CI；③ 它是**验证算法层是否还健康**的最短路径。
 *
 * @module handoff-cli
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(import.meta.url.replace(/^file:\/\/\//, '').replace(/^\/([A-Za-z]:)/, '$1'));
const lib = (name) => import(pathToFileURL(path.join(here, 'lib', name)).href);

/* ─────────────────────────── 参数解析 ─────────────────────────── */

function parseArgs(argv) {
  const out = { positional: [], list: false, health: false, full: false, calibration: false, out: null, cwd: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') out.list = true;
    else if (a === '--health') out.health = true;
    else if (a === '--full') out.full = true;
    else if (a === '--calibration') out.calibration = true;
    else if (a === '-o' || a === '--out') out.out = argv[++i];
    else if (a === '--cwd') out.cwd = argv[++i];
    else if (a === '-h' || a === '--help') out.help = true;
    else if (!a.startsWith('-')) out.positional.push(a);
  }
  return out;
}

const USAGE = `attention-health 交接文档生成器（零模型调用）

用法：
  node handoff.mjs                        当前目录最新会话 → 标准输出
  node handoff.mjs <会话id或前缀>          指定会话
  node handoff.mjs -o HANDOFF.md          写入文件
  node handoff.mjs --list                 列出最近会话
  node handoff.mjs --health               只做健康自检
  node handoff.mjs --full                 完整版（默认精简版）
  node handoff.mjs --calibration          汇总历史交接记录

环境变量：
  ZCODE_DB_PATH      指定会话数据库（默认 ~/.zcode/cli/db/db.sqlite）
  ATTENTION_HEALTH_HOME  插件数据目录（历史/守卫记录/价格表）`;

/* ─────────────────────────── 主流程 ─────────────────────────── */

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }

  const source = await lib('session-source.js');
  const handoff = await lib('handoff.js');
  const history = await lib('history.js');
  // 守卫命中记录在 guard-log.js（不是 history.js —— 两个文件职责不同）
  const guardLog = await lib('guard-log.js');

  /* --list：列会话 */
  if (args.list) {
    const sessions = source.listSessions({ limit: 20 });
    if (!sessions.length) {
      console.error('没有找到任何 ZCode 会话记录。');
      return 1;
    }
    console.log('最近的会话（按最后活动时间）：\n');
    for (const s of sessions) {
      const when = new Date(s.timeUpdated).toISOString().replace('T', ' ').slice(0, 19);
      const title = (s.title || '（无标题）').replace(/\s+/g, ' ').slice(0, 50);
      console.log(`  ${s.id}  ${when}  ${title}`);
      console.log(`    ${s.directory}`);
    }
    return 0;
  }

  /* --calibration：历史汇总 */
  if (args.calibration) {
    let rows = [];
    try {
      rows = history.readHistory();
    } catch {
      rows = [];
    }
    if (!rows.length) {
      console.log('还没有交接历史记录（生成过一次交接文档之后才会有）。');
      return 0;
    }
    const sum = history.summarizeHistory(rows);
    console.log(`交接历史：共 ${rows.length} 条\n`);
    for (const [key, value] of Object.entries(sum)) {
      const v = typeof value === 'object' ? JSON.stringify(value) : String(value);
      console.log(`  ${key}: ${v}`);
    }
    return 0;
  }

  /* 选会话 */
  const target = source.resolveSession({
    sessionId: args.positional[0],
    cwd: args.cwd || process.cwd(),
  });
  if (!target) {
    console.error('没有找到可用的会话。用 --list 看看有哪些。');
    return 1;
  }

  /* 读事件 */
  const read = source.readSessionEvents({ sessionId: target.id });
  if (!read.ok) {
    console.error(`读取会话失败：${read.reason}`);
    return 1;
  }

  const x = handoff.foldSession(read.events);
  /* ── 守卫记录：CLI 也必须读回（问题 1 的另一半）──
   *
   * ZCode 的 `interruptSession` 不写任何会话事件，所以折叠层永远算不出守卫次数。
   * 扩展侧是从 `guard-trips.jsonl` 读回的；CLI 走的是**同一条事实**，
   * 必须同样读回，否则「界面说中止过 1 次、命令行文档说 0 次」——正是审查指出的分叉。
   */
  const trips = (() => {
    try {
      return guardLog
        .readGuardTrips()
        .filter((r) => r && r.sessionId === target.id);
    } catch {
      return [];
    }
  })();
  const guardTrips = trips.length;
  const lastGuardReason = trips.length ? trips[trips.length - 1].reason ?? null : null;

  const healthInput = {
    usedTokens: x.usage?.lastContextTokens ?? 0,
    contextWindow: x.requestContext?.contextWindow ?? null,
    repeatWorst: x.repeatWorst,
    degradedReplies: x.degradedReplies,
    reasoningLoop: x.reasoningLoop,
    reasoningFlags: x.reasoningFlags,
    reasoningWorstRepeat: x.reasoningWorstRepeat,
    summaryCount: x.summaryCount,
    // 守卫次数既影响评分链，也要进文档
    guardTripCount: guardTrips,
  };
  const health = handoff.scoreContextHealth(healthInput);

  /* --health：只自检 */
  if (args.health) {
    const pct = health.windowPercent;
    console.log(`会话：${target.id}`);
    console.log(`标题：${read.header.title || '（无标题）'}`);
    console.log(`评分：${health.score}/100（${health.level}）`);
    console.log(
      pct === null
        ? '窗口：未知（无法判断占用率 —— 不猜数）'
        : `窗口：占 ${pct.toFixed(1)}%（${healthInput.usedTokens} / ${healthInput.contextWindow} token）`,
    );
    // 窗口来源与「猜测被证伪」的标记都在 read.stats 上（折叠层会丢掉它们）
    if (read.stats?.contextWindowSource === 'guessed') {
      console.log('注意：窗口是按模型名估算的，仅供参考。');
    }
    if (read.stats?.contextWindowCorrected) {
      // 窗口被证伪时，给一个**有证据的**下界，而不是只留一个"未知"让人无从判断。
      // ⚠️ 不要说"猜的窗口是 null"——null 是降级后的结果，不是猜的值。
      const observed = read.stats.observedMaxTokens || 0;
      console.log(
        `注意：按模型名猜的窗口比本会话实测用量（${observed.toLocaleString('en-US')} token）还小，` +
          '已被证伪；实际窗口必然不小于这个用量，插件不再拿它算百分比。',
      );
    }
    const plan = handoff.deriveCompactionPlan(
      handoff.compactionInputOf(x, { header: read.header, health: healthInput }),
    );
    console.log(`建议：${plan?.final?.text ?? plan?.final?.advice ?? '继续'}`);
    if (health.findings.length) {
      console.log('\n依据：');
      for (const f of health.findings) console.log(`  · ${f}`);
    } else {
      console.log('\n未检出异常信号。');
    }
    // ⚠️ 窗口未知时 100 分**不代表"完美健康"**：占用率这一维根本没参与计算。
    // 不把这件事说清楚，用户会把"100 分"当成"还能撑很久"的证据 —— 那是误读。
    // scoreContextHealth 不返回 contextWindow，判空要看输入侧
    if (healthInput.contextWindow === null || healthInput.contextWindow === undefined) {
      console.log('\n⚠️ 这条会话没有可用的窗口数据，所以「占用率」这一维没参与评分；');
      console.log('   100 分只代表「未检出退化信号」，不代表「上下文还很空」。');
    }
    console.log(`\n规模：${x.turns.length} 轮 · ${(x.toolCounts ?? []).reduce((a, b) => a + b[1], 0)} 次工具调用`);
    const peak = Math.max(0, ...(x.turns ?? []).map((t) => t.contextTokens ?? 0));
    if (peak > 0) {
      console.log(`峰值上下文：约 ${peak.toLocaleString('en-US')} token（本会话实测最高）`);
    }
    return 0;
  }

  /* 生成文档 */
  const profile = args.full ? 'full' : 'slim';
  // ⚠️ 这里必须传**算好的健康态**（buildHealthState），不是评分的入参。
  // 传错形状不会报错，但文档头会印出 `评分 undefined/100`（实测漏出去过一次）。
  const healthState = source.buildHealthState(
    { ...x, guardTripCount: guardTrips, lastGuardReason },
    health,
    { usedTokens: healthInput.usedTokens, contextWindow: healthInput.contextWindow },
  );
  const built = handoff.buildHandoff({
    events: read.events,
    header: read.header,
    health: healthState,
    // 问题 6：CLI 走的是同一份会话库，同样没有 goal 事件，说明必须一致
    options: {
      profile,
      goalFallbackNote:
        "ZCode 的会话记录里没有 goal 事件，这里取最近一条**实质性**请求代替" +
        "（不是同一概念：它只是最近说了要做什么，没有阶段/轮次/阻塞信息）",
    },
    source: 'log',
    now: Date.now(),
  });

  if (args.out) {
    const outPath = path.resolve(args.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, built.markdown + '\n', 'utf8');
    console.error(`已写入：${outPath}（${built.markdown.length} 字符）`);
  } else {
    process.stdout.write(built.markdown + '\n');
  }
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code ?? 0;
  },
  (e) => {
    console.error('生成失败：', e?.message ?? e);
    process.exitCode = 1;
  },
);