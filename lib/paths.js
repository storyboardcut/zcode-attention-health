/**
 * 本插件自己的落盘位置（移植时新增的唯一「宿主相关」自由函数）。
 *
 * ## 为什么单独成一个模块
 *
 * 原版把这几个路径各自写死在 `history.js` / `guard-log.js` / `prices.js` 里，
 * 三处都是 `process.env.DSH_HOME || ~/.dsh`。移植到 ZCode 后落点换了，
 * 若继续三处各写一遍，下次再换宿主又要改三遍 —— 这正是上游刚花力气拆掉的
 * "同一职责两份实现"老坑，这里不再重复。
 *
 * ## 解析顺序
 *
 *   1. `ATTENTION_HEALTH_HOME`（测试与高级用户显式指定，最高优先）
 *   2. `ZCODE_PLUGIN_DATA`（ZCode 宿主给扩展注入的插件私有数据目录）
 *   3. `<home>/.zcode/cli/plugins/data/attention-health@*`（**扩展实际用的落点**）
 *   4. `~/.zcode/attention-health`（都没有时的兜底）
 *
 * 目录在首次写入时由 `jsonl.js` 的 `appendJsonl` 自动创建（`recursive: true`），
 * 所以这里只负责算路径，不产生副作用。
 *
 * @module paths
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 找 ZCode 给本插件分配的数据目录。
 *
 * ## 为什么需要这一层（2026-12-10 修复）
 *
 * 扩展（跑在 ZCode 进程里）拿得到 `ctx.extension.dataPath`，落点在
 * `<home>/.zcode/cli/plugins/data/attention-health@<市场名>/`；
 * 而 CLI（`node handoff.mjs`）没有这个变量，会落到 `~/.zcode/attention-health`。
 *
 * 实测后果：往扩展目录写 1 条守卫记录后，扩展侧读到 1 条、CLI 侧读到 0 条 ——
 * 也就是「界面说中止过、命令行生成的文档说没中止」这条分叉在 CLI 上仍然存在。
 *
 * 所以 CLI 侧主动去插件目录里找同名目录。取**最新修改**的那个（多市场并存时
 * 用最近在用的），找不到再回落到旧位置。
 *
 * @returns {string|null}
 */
function findPluginDataDir() {
  const root = path.join(os.homedir(), '.zcode', 'cli', 'plugins', 'data');
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  let best = null;
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (!e.name.startsWith('attention-health@')) continue;
    const dir = path.join(root, e.name);
    let mtime = 0;
    try { mtime = fs.statSync(dir).mtimeMs; } catch { continue; }
    if (!best || mtime > best.mtime) best = { dir, mtime };
  }
  return best ? best.dir : null;
}

/** 插件数据根目录（所有落档文件都在它下面）。 */
export function dataHome() {
  const explicit = process.env.ATTENTION_HEALTH_HOME;
  if (typeof explicit === 'string' && explicit.trim()) return path.resolve(explicit.trim());

  const host = process.env.ZCODE_PLUGIN_DATA;
  if (typeof host === 'string' && host.trim()) return path.resolve(host.trim());

  // CLI 路径：主动找扩展实际用的那个目录，避免两边各写一套
  const pluginDir = findPluginDataDir();
  if (pluginDir) return pluginDir;

  return path.join(os.homedir(), '.zcode', 'attention-health');
}

/**
 * 某个落档文件的绝对路径。
 *
 * @param {string} name - 文件名，如 `handoff-history.jsonl`
 * @returns {string}
 */
export function dataFile(name) {
  return path.join(dataHome(), name);
}