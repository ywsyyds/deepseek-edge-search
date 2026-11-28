// 一致性检查：把「在 Edge 里加载才会炸」的问题提前抓出来。
//
// 用法：node tools/check-integrity.mjs
// 退出码 0 = 全部通过，1 = 有问题（会打印清单）。
//
// 检查项：
//   1. manifest.json 是合法 JSON，且引用的每个文件真实存在
//   2. HTML 里 script src / link href 指向的文件存在
//   3. HTML 不含 inline script 与 on* 事件属性（MV3 CSP 会直接拒绝）
//   4. JS 里用到的 chrome.storage 键都在允许集合内
//   5. search.html 里 JS 引用的元素 id 都真实存在（拼错 id 会静默失效）
//   6. lib/ 下的纯逻辑库不触碰 chrome / document / window
//   7. 图标是合法 PNG，且尺寸与文件名一致

import { readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

const problems = [];
const checks = [];

function pass(msg) {
  checks.push("  ✓ " + msg);
}

function fail(msg) {
  problems.push(msg);
}

function read(rel) {
  return readFileSync(join(root, rel), "utf8");
}

function exists(rel) {
  try {
    return statSync(join(root, rel)).isFile();
  } catch {
    return false;
  }
}

/* ------------------------- 1. manifest ------------------------- */

let manifest = null;
try {
  manifest = JSON.parse(read("manifest.json"));
  pass("manifest.json 是合法 JSON");
} catch (e) {
  fail("manifest.json 无法解析：" + e.message);
}

if (manifest) {
  if (manifest.manifest_version !== 3) {
    fail("manifest_version 应为 3，实际是 " + manifest.manifest_version);
  } else {
    pass("manifest_version = 3");
  }

  const refs = [];
  const push = (p, where) => {
    if (typeof p === "string" && p) refs.push({ path: p, where });
  };

  if (manifest.background && manifest.background.service_worker) {
    push(manifest.background.service_worker, "background.service_worker");
  }
  if (manifest.action && manifest.action.default_popup) {
    push(manifest.action.default_popup, "action.default_popup");
  }
  if (manifest.options_ui && manifest.options_ui.page) {
    push(manifest.options_ui.page, "options_ui.page");
  }
  if (manifest.icons) {
    for (const [size, p] of Object.entries(manifest.icons)) push(p, `icons.${size}`);
  }
  if (manifest.action && manifest.action.default_icon) {
    const di = manifest.action.default_icon;
    if (typeof di === "string") push(di, "action.default_icon");
    else for (const [size, p] of Object.entries(di)) push(p, `action.default_icon.${size}`);
  }

  const missing = refs.filter((r) => !exists(r.path));
  if (missing.length) {
    for (const m of missing) fail(`manifest 引用的文件不存在：${m.path}（${m.where}）`);
  } else {
    pass(`manifest 引用的 ${refs.length} 个文件都存在`);
  }

  // 权限取最小集合
  const allowedPerms = new Set(["storage", "contextMenus", "omnibox", "tabs"]);
  const perms = manifest.permissions || [];
  const extra = perms.filter((p) => !allowedPerms.has(p));
  if (extra.length) {
    fail("manifest 里有预期之外的权限：" + extra.join("、"));
  } else {
    pass("permissions 在允许集合内：" + perms.join("、"));
  }

  if (manifest.default_locale && !exists("_locales/" + manifest.default_locale + "/messages.json")) {
    fail("声明了 default_locale 但没有对应的 _locales 目录");
  } else if (!manifest.default_locale) {
    pass("没有声明 default_locale（无需 _locales 目录）");
  }

  if (manifest.key) {
    pass("manifest 带有固定的 key，扩展 ID 不随安装路径变化");
  } else {
    fail("manifest 缺少 key，扩展 ID 会随安装路径变化，搜索引擎 URL 会失效");
  }
}

/* ------------------------- 2-3. HTML ------------------------- */

const htmlFiles = ["search.html", "options.html", "popup.html"];

for (const file of htmlFiles) {
  if (!exists(file)) {
    fail("缺少页面文件：" + file);
    continue;
  }
  const html = read(file);

  // script src / link href 引用的本地文件
  const localRefs = [];
  for (const m of html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)) {
    if (!/^https?:|^chrome-extension:/.test(m[1])) localRefs.push(m[1]);
  }
  for (const m of html.matchAll(/<link[^>]*\shref="([^"]+)"/g)) {
    if (!/^https?:/.test(m[1])) localRefs.push(m[1]);
  }
  for (const m of html.matchAll(/<img[^>]*\ssrc="([^"]+)"/g)) {
    if (!/^https?:|^data:/.test(m[1])) localRefs.push(m[1]);
  }

  const bad = localRefs.filter((p) => !exists(p));
  if (bad.length) {
    for (const p of bad) fail(`${file} 引用的文件不存在：${p}`);
  } else {
    pass(`${file} 的 ${localRefs.length} 个本地资源引用都存在`);
  }

  // inline script：<script> 后面直接跟内容
  const inlineScript = /<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let inlineCount = 0;
  for (const m of html.matchAll(inlineScript)) {
    if (m[1].trim()) inlineCount += 1;
  }
  if (inlineCount > 0) {
    fail(`${file} 含有 ${inlineCount} 段 inline script（MV3 CSP 会拒绝执行）`);
  } else {
    pass(`${file} 没有 inline script`);
  }

  // on* 内联事件属性
  const handlerAttrs = [...html.matchAll(/\son([a-z]+)\s*=/gi)].map((m) => m[0].trim());
  if (handlerAttrs.length > 0) {
    fail(`${file} 含有内联事件属性：${handlerAttrs.join("、")}`);
  } else {
    pass(`${file} 没有内联事件属性`);
  }
}

/* ------------------------- 4. storage 键 ------------------------- */

const storageSource = read("lib/storage.js");
const declaredKeys = (() => {
  const m = /var\s+DEFAULTS\s*=\s*\{([\s\S]*?)\};/.exec(storageSource);
  if (!m) return null;
  return [...m[1].matchAll(/^\s*([A-Za-z_$][\w$]*)\s*:/gm)].map((x) => x[1]);
})();

if (!declaredKeys || declaredKeys.length === 0) {
  fail("无法从 lib/storage.js 解析出默认设置键");
} else {
  pass("从 storage.js 解析到设置键：" + declaredKeys.join("、"));

  const jsFiles = ["search.js", "options.js", "popup.js", "background.js"];
  const known = new Set(declaredKeys);

  for (const file of jsFiles) {
    if (!exists(file)) {
      fail("缺少脚本：" + file);
      continue;
    }
    const src = read(file);

    // 只查对 chrome.storage 的直接调用里出现的中括号字面键
    const used = new Set();
    for (const m of src.matchAll(/chrome\.storage\.local\.(?:get|set|remove)\(\s*\[([^\]]*)\]/g)) {
      for (const k of m[1].split(",")) {
        const key = k.trim().replace(/^["']|["']$/g, "");
        if (key) used.add(key);
      }
    }
    const unknown = [...used].filter((k) => !known.has(k));
    if (unknown.length) {
      for (const k of unknown) fail(`${file} 使用了未声明的 storage 键：${k}`);
    } else if (used.size > 0) {
      pass(`${file} 的 storage 键（${[...used].join("、")}）都已声明`);
    }
  }
}

/* ------------------------- 5. DOM id ------------------------- */

const html = read("search.html");
const htmlIds = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));

// 从 search.js 里取 $("xxx") 的用法
const searchSrc = read("search.js");
const usedIds = new Set();
for (const m of searchSrc.matchAll(/\$\("([^"]+)"\)/g)) usedIds.add(m[1]);
for (const m of searchSrc.matchAll(/getElementById\("([^"]+)"\)/g)) usedIds.add(m[1]);

// getElementById("source-" + n) 是动态的，跳过
usedIds.delete("source-" + " + n");

const missingIds = [...usedIds].filter((id) => !htmlIds.has(id));
if (missingIds.length) {
  for (const id of missingIds) fail(`search.js 引用的元素 id 在 search.html 里不存在：${id}`);
} else {
  pass(`search.js 引用的 ${usedIds.size} 个元素 id 都存在于 search.html`);
}

// options.js 同理
const optionsHtml = read("options.html");
const optionsIds = new Set([...optionsHtml.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
const optionsSrc = read("options.js");
const optUsed = new Set();
for (const m of optionsSrc.matchAll(/\$\("([^"]+)"\)/g)) optUsed.add(m[1]);
for (const m of optionsSrc.matchAll(/getElementById\("([^"]+)"\)/g)) optUsed.add(m[1]);
const optMissing = [...optUsed].filter((id) => !optionsIds.has(id));
if (optMissing.length) {
  for (const id of optMissing) fail(`options.js 引用的元素 id 在 options.html 里不存在：${id}`);
} else {
  pass(`options.js 引用的 ${optUsed.size} 个元素 id 都存在于 options.html`);
}

// popup.js
const popupHtml = read("popup.html");
const popupIds = new Set([...popupHtml.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
const popupSrc = read("popup.js");
const popUsed = new Set();
for (const m of popupSrc.matchAll(/\$\("([^"]+)"\)/g)) popUsed.add(m[1]);
const popMissing = [...popUsed].filter((id) => !popupIds.has(id));
if (popMissing.length) {
  for (const id of popMissing) fail(`popup.js 引用的元素 id 在 popup.html 里不存在：${id}`);
} else {
  pass(`popup.js 引用的 ${popUsed.size} 个元素 id 都存在于 popup.html`);
}

/* ------------------------- 6. 纯逻辑库无 DOM ------------------------- */

for (const lib of ["lib/deepseek.js", "lib/markdown.js"]) {
  const src = read(lib);
  // 去掉注释再查，避免注释里的说明文字误报
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

  const banned = [];
  if (/\bchrome\./.test(code)) banned.push("chrome.");
  if (/\bdocument\./.test(code)) banned.push("document.");
  if (/\bwindow\./.test(code) && !/typeof\s+window/.test(code)) banned.push("window.");
  if (/\bfetch\(/.test(code)) banned.push("fetch(");

  if (banned.length) {
    fail(`${lib} 是纯逻辑库，不应出现：${banned.join("、")}`);
  } else {
    pass(`${lib} 没有引用 chrome / document / window / fetch`);
  }

  // 库挂在 globalThis 上，页面才拿得到。两种写法都算：
  //   globalThis.Xxx = api        —— 直接赋值
  //   root.Xxx = api（root 来自 IIFE 的入参）—— 本项目用的写法
  const iifeGetsGlobal =
    /\(\s*typeof\s+globalThis\s*!==\s*["']undefined["']\s*\?\s*globalThis\s*:\s*this\s*\)/.test(src);
  const assignsOnRoot = /\broot\.[A-Za-z_$][\w$]*\s*=\s*[A-Za-z_$][\w$]*\s*;/.test(src);
  const assignsOnGlobal = /\bglobalThis\.[A-Za-z_$][\w$]*\s*=/.test(src);

  if (assignsOnGlobal || (iifeGetsGlobal && assignsOnRoot)) {
    const name = /root\.([A-Za-z_$][\w$]*)\s*=/.exec(src) || /globalThis\.([A-Za-z_$][\w$]*)\s*=/.exec(src);
    pass(`${lib} 挂到了 globalThis` + (name ? `（${name[1]}）` : ""));
  } else {
    fail(`${lib} 没有挂到 globalThis，页面里拿不到它`);
  }
}

/* ------------------------- 7. 图标 ------------------------- */

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

for (const size of [16, 48, 128]) {
  const rel = `icons/${size}.png`;
  if (!exists(rel)) {
    fail("缺少图标：" + rel);
    continue;
  }
  const buf = readFileSync(join(root, rel));
  if (!buf.subarray(0, 8).equals(PNG_SIG)) {
    fail(`${rel} 不是合法 PNG`);
    continue;
  }
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  if (w !== size || h !== size) {
    fail(`${rel} 尺寸是 ${w}x${h}，应为 ${size}x${size}`);
  } else {
    pass(`${rel} 是 ${w}x${h} PNG（${buf.length} 字节）`);
  }
}

/* ------------------------- 输出 ------------------------- */

console.log("一致性检查：" + root);
console.log(checks.join("\n"));

if (problems.length === 0) {
  console.log("\n全部通过。");
  process.exit(0);
}

console.log("\n发现 " + problems.length + " 个问题：");
for (const p of problems) console.log("  ✗ " + p);
process.exit(1);
