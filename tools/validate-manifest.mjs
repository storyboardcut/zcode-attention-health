#!/usr/bin/env node
/**
 * 清单严格校验（自己写，因为本机没有可用的 `zcode plugins validate` 命令）。
 *
 * 规则**不是猜的**：全部从 ZCode 客户端 `app.asar` 里的 zod schema 逐条读出来，
 * 抄在下面。这样即使官方 CLI 不可用，也能保证清单不会被宿主静默拒收。
 *
 * 已知 schema（asar 内提取）：
 *   extension.main           相对路径，不得越出插件根目录
 *   extension.engines.zcode  ^x.y.z 或 x.y.z
 *   extension.activationEvents  每条匹配 ^(onAvailable|onCommand:<id>|onView:<id>)$
 *   extension.grants         sessions.read | sessions.write | sessions.fullAccess | notifications
 *   extension.contributes.commands  { id, title }
 *   extension.contributes.views     { id, title, icon?, scope?='app' }
 *   id                       ^[a-z0-9._-]{1,64}$
 *   title                    字符串(1~80) 或 语言映射 { "<lang 2~16>": string }
 *   icon                     ^[a-z0-9-]{1,48}$
 *   slots                    composer.status{command,≤1} / sidePane.launcher{view,≤5}
 *                            nav.primary{view|surface,≤1} / file.viewer{...}
 *   slots patch              { text≤40, tooltip≤200, visible, badge:number|"dot" }
 *
 * 用法：node tools/validate-manifest.mjs
 */

import fs from 'node:fs';
import path from 'node:path';

const pluginRoot = path.resolve(
  path.dirname(import.meta.url.replace(/^file:\/\/\//, '').replace(/^\/([A-Za-z]:)/, '$1')),
  '..',
);

let pass = 0;
const failures = [];
const ok = (cond, label, extra) => {
  if (cond) { pass++; }
  else { failures.push(label + (extra ? ` — ${extra}` : '')); }
  console.log(`  ${cond ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m'} ${label}${!cond && extra ? ` — ${extra}` : ''}`);
};
const section = (s) => console.log(`\n\x1b[1m${s}\x1b[0m`);

const ID_RE = /^[a-z0-9._-]{1,64}$/;
const ICON_RE = /^[a-z0-9-]{1,48}$/;
const ACTIVATION_RE = /^(onAvailable|onCommand:[a-z0-9._-]{1,64}|onView:[a-z0-9._-]{1,64})$/;
const ENGINE_RE = /^(\^)?(\d+)\.(\d+)\.(\d+)$/;
const GRANTS = ['sessions.read', 'sessions.write', 'sessions.fullAccess', 'notifications'];
const SLOT_RULES = {
  'composer.status': { targets: ['command'], max: 1 },
  'sidePane.launcher': { targets: ['view'], max: 5 },
  'nav.primary': { targets: ['view', 'surface'], max: 1 },
};

const titleOk = (t) =>
  (typeof t === 'string' && t.length >= 1 && t.length <= 80) ||
  (t && typeof t === 'object' && !Array.isArray(t) && Object.keys(t).length > 0 &&
    Object.entries(t).every(([k, v]) => k.length >= 2 && k.length <= 16 && typeof v === 'string' && v.length >= 1 && v.length <= 80));

console.log('\x1b[1m清单严格校验（规则取自 app.asar 的 zod schema）\x1b[0m');
console.log(`插件：${pluginRoot}`);

/* ── 1. 基本字段 ── */
section('1. 清单基本字段');
const manifestPath = path.join(pluginRoot, '.zcode-plugin', 'plugin.json');
const raw = fs.readFileSync(manifestPath, 'utf8');
let j;
try {
  j = JSON.parse(raw.replace(/^\uFEFF/, ''));
  ok(true, 'plugin.json 是合法 JSON（且无 BOM）');
} catch (e) {
  ok(false, 'plugin.json 是合法 JSON', e.message);
  process.exit(1);
}

ok(ID_RE.test(j.name), `name 合法（${j.name}）`);
ok(/^\d+\.\d+\.\d+$/.test(j.version), `version 是 x.y.z（${j.version}）`);
ok(typeof j.description === 'string' && j.description.length > 0, '有 description');

// 已装副本的布局是 `<市场>/<插件名>/<版本号>/`，目录名是版本号、外面也没有 marketplace.json。
// 这两条检查只对**源码目录**有意义，装好的副本按布局识别后跳过 ——
// 否则每次在已装副本上跑都会得到两条假失败，久了就会习惯性忽略失败。
const installedLayout = /^\d+\.\d+\.\d+$/.test(path.basename(pluginRoot));
if (installedLayout) {
  console.log(`  \x1b[90m·\x1b[0m 检测到已装副本布局（父目录 ${path.basename(path.dirname(pluginRoot))}），跳过源码目录专属检查`);
} else {
  ok(path.basename(pluginRoot) === j.name, `目录名与 name 一致（${path.basename(pluginRoot)}）`);
}

/* ── 2. extension 块 ── */
section('2. extension 块（strictObject，多一个字段都会被拒）');
const ext = j.extension;
ok(ext && typeof ext === 'object', '有 extension 块');
if (ext) {
  const allowed = ['engines', 'main', 'activationEvents', 'grants', 'protocols', 'contributes'];
  const extra = Object.keys(ext).filter((k) => !allowed.includes(k));
  ok(extra.length === 0, 'extension 没有多余字段', extra.join(','));

  ok(ext.engines && ENGINE_RE.test(ext.engines.zcode), `engines.zcode 合法（${ext.engines?.zcode}）`);

  const main = ext.main;
  ok(typeof main === 'string' && main.length > 0, '声明了 main');
  ok(!/^([a-zA-Z]:|[\\/])/.test(main || ''), 'main 不是绝对路径');
  ok(!(main || '').split(/[\\/]+/).includes('..'), 'main 不含 ..');
  ok(fs.existsSync(path.join(pluginRoot, main || '')), `main 文件存在（${main}）`);

  for (const ev of ext.activationEvents || []) {
    ok(ACTIVATION_RE.test(ev), `激活事件合法（${ev}）`);
  }
  // onCommand/onView 必须指向已声明的 id
  const cmdIds = new Set((ext.contributes?.commands || []).map((c) => c.id));
  const viewIds = new Set((ext.contributes?.views || []).map((v) => v.id));
  for (const ev of ext.activationEvents || []) {
    const [kind, id] = ev.split(':');
    if (kind === 'onCommand') ok(cmdIds.has(id), `onCommand:${id} 指向已声明命令`);
    if (kind === 'onView') ok(viewIds.has(id), `onView:${id} 指向已声明视图`);
  }

  for (const g of ext.grants || []) ok(GRANTS.includes(g), `授权合法（${g}）`);

  const contribKeys = Object.keys(ext.contributes || {});
  const extraContrib = contribKeys.filter((k) => !['commands', 'views'].includes(k));
  ok(extraContrib.length === 0, 'contributes 没有多余字段', extraContrib.join(','));

  const seenCmd = new Set();
  for (const c of ext.contributes?.commands || []) {
    ok(ID_RE.test(c.id), `命令 id 合法（${c.id}）`);
    ok(!seenCmd.has(c.id), `命令 id 不重复（${c.id}）`);
    seenCmd.add(c.id);
    ok(titleOk(c.title), `命令 title 合法（${c.id}）`);
  }
  const seenView = new Set();
  for (const v of ext.contributes?.views || []) {
    ok(ID_RE.test(v.id), `视图 id 合法（${v.id}）`);
    ok(!seenView.has(v.id), `视图 id 不重复（${v.id}）`);
    seenView.add(v.id);
    ok(titleOk(v.title), `视图 title 合法（${v.id}）`);
    if (v.icon !== undefined) ok(ICON_RE.test(v.icon), `视图 icon 合法（${v.icon}）`);
    if (v.scope !== undefined) ok(v.scope === 'app', `视图 scope 只能是 app（${v.scope}）`);
  }
}

/* ── 3. slots ── */
section('3. slots（槽位与目标类型必须匹配）');
for (const [slot, items] of Object.entries(j.slots || {})) {
  const rule = SLOT_RULES[slot];
  ok(!!rule, `槽位名已知（${slot}）`);
  if (!rule) continue;
  ok(Array.isArray(items) && items.length <= rule.max, `${slot} 条数 ≤ ${rule.max}（${items?.length}）`);
  for (const it of items || []) {
    ok(ID_RE.test(it.id), `${slot} 条目 id 合法（${it.id}）`);
    ok(titleOk(it.title), `${slot} 条目 title 合法（${it.id}）`);
    if (it.icon !== undefined) ok(ICON_RE.test(it.icon), `${slot} 条目 icon 合法（${it.icon}）`);
    const targetKind = Object.keys(it.target || {})[0];
    ok(rule.targets.includes(targetKind), `${slot} 条目目标类型合法（${it.id}: ${targetKind}）`);
    // 目标必须指向已声明的 id
    if (targetKind === 'command') {
      const ids = new Set((j.extension?.contributes?.commands || []).map((c) => c.id));
      ok(ids.has(it.target.command), `目标命令已声明（${it.target.command}）`);
    }
    if (targetKind === 'view') {
      const ids = new Set((j.extension?.contributes?.views || []).map((v) => v.id));
      ok(ids.has(it.target.view), `目标视图已声明（${it.target.view}）`);
    }
  }
}

/* ── 4. 声明的资源真实存在 ── */
section('4. 声明的资源真实存在');
if (j.skills) {
  const dir = path.join(pluginRoot, j.skills);
  ok(fs.existsSync(dir), `skills 目录存在（${j.skills}）`);
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const skillFile = path.join(dir, name, 'SKILL.md');
    ok(fs.existsSync(skillFile), `技能 ${name} 有 SKILL.md`);
    if (fs.existsSync(skillFile)) {
      const txt = fs.readFileSync(skillFile, 'utf8');
      const fm = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      ok(!!fm, `技能 ${name} 有 frontmatter`);
      if (fm) {
        ok(/^name:\s*\S+/m.test(fm[1]), `技能 ${name} frontmatter 有 name`);
        ok(/^description:\s*\S+/m.test(fm[1]), `技能 ${name} frontmatter 有 description`);
        const declared = (fm[1].match(/^name:\s*(\S+)/m) || [])[1];
        ok(declared === name, `技能 name 与目录名一致（${declared} vs ${name}）`);
      }
    }
  }
}
if (j.commands) {
  const dir = path.join(pluginRoot, j.commands);
  ok(fs.existsSync(dir), `commands 目录存在（${j.commands}）`);
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const txt = fs.readFileSync(path.join(dir, f), 'utf8');
    ok(/^---\r?\n[\s\S]*?description:/.test(txt), `命令 ${f} 有 description frontmatter`);
  }
}

/* ── 5. 硬编码路径 / 占位符检查 ── */
section('5. 可移植性检查');
{
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'tools') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      // 只扫代码与清单：文档（README/PORTING）里正常谈论「TODO/FIXME」不该算遗留标记
      else if (/\.(cjs|mjs|js|json)$/.test(e.name)) files.push(p);
    }
  };
  walk(pluginRoot);

  let absHits = [];
  let todoHits = [];
  for (const f of files) {
    const txt = fs.readFileSync(f, 'utf8');
    // 绝对路径（排除注释里的示例与 URL）
    for (const m of txt.matchAll(/["']([A-Za-z]:[\\/][^"'\n]{3,})["']/g)) {
      absHits.push(`${path.relative(pluginRoot, f)} → ${m[1]}`);
    }
    for (const m of txt.matchAll(/\b(TODO|FIXME|XXX)\b/g)) {
      todoHits.push(`${path.relative(pluginRoot, f)} → ${m[1]}`);
    }
  }
  ok(absHits.length === 0, '代码里没有硬编码绝对路径', absHits.slice(0, 3).join(' | '));
  ok(todoHits.length === 0, '没有遗留 TODO/FIXME', todoHits.slice(0, 3).join(' | '));
}

/* ── 6. 市场清单一致 ── */
section('6. 市场清单与插件清单一致');
if (installedLayout) {
  console.log('  \x1b[90m·\x1b[0m 已装副本不携带市场清单（市场清单属于源码目录），跳过');
} else {
  const mkPath = path.join(path.dirname(pluginRoot), 'marketplace.json');
  ok(fs.existsSync(mkPath), 'marketplace.json 存在');
  if (fs.existsSync(mkPath)) {
    const mk = JSON.parse(fs.readFileSync(mkPath, 'utf8').replace(/^\uFEFF/, ''));
    const entry = (mk.plugins || []).find((p) => p.name === j.name);
    ok(!!entry, '市场里有同名条目');
    if (entry) {
      ok(entry.version === j.version, `版本一致（${entry.version} vs ${j.version}）`);
      const src = path.resolve(path.dirname(mkPath), entry.source);
      ok(fs.existsSync(src), `source 指向的目录存在（${entry.source}）`);
      ok(path.resolve(src) === path.resolve(pluginRoot), 'source 指向本插件目录');
    }
  }
}

/* ── 结果 ── */
console.log(`\n\x1b[1m结果：\x1b[0m ${pass} 通过，${failures.length} 失败`);
if (failures.length) {
  console.log('\x1b[31m失败项：\x1b[0m');
  for (const f of failures) console.log('  - ' + f);
  process.exitCode = 1;
} else {
  console.log('\x1b[32m全部通过\x1b[0m');
}