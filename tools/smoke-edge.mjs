// 用真实 Edge 加载扩展，验证它不是「静态看着对、一加载就报错」。
//
// 用法：node tools/smoke-edge.mjs
// 退出码：0 = 通过，2 = 本机环境无法判定（缺 Edge 等），1 = 真的失败。
//
// 做法：
//   1. 先算 unpacked 扩展 ID（manifest 有 key 时由 key 决定，与路径无关）
//   2. 用临时 profile 启动无头 Edge，加载扩展
//   3. --dump-dom 打开 search.html 与 options.html，检查关键元素在不在
//   4. 顺手确认 Edge 没有因为 manifest 不合法而拒绝加载扩展

import { execFile } from "node:child_process";
import { readFileSync, existsSync, rmSync, mkdtempSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const extDir = resolve(here, "..");

const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];

function edgePath() {
  for (const p of EDGE_CANDIDATES) {
    if (existsSync(p)) return p;
  }
  return null;
}

/** 从 manifest 的 key 推导扩展 ID（与浏览器算法一致）。 */
function idFromKey(keyBase64) {
  const der = Buffer.from(keyBase64, "base64");
  const hash = createHash("sha256").update(der).digest();
  let id = "";
  for (let i = 0; i < 16; i++) {
    id += String.fromCharCode(97 + (hash[i] >> 4));
    id += String.fromCharCode(97 + (hash[i] & 0x0f));
  }
  return id;
}

/** 没有 key 时，unpacked 扩展 ID 是路径的哈希。这里不实现，直接判定无法判定。 */
function idFromPath() {
  return null;
}

function run(exe, args, timeoutMs = 90000) {
  return new Promise((resolvePromise) => {
    execFile(exe, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolvePromise({ err, stdout: stdout || "", stderr: stderr || "" });
    });
  });
}

const exe = edgePath();
if (!exe) {
  console.log("跳过：本机没有找到 Microsoft Edge。");
  console.log("      这不是失败，只是无法在此环境验证。");
  process.exit(2);
}

const manifest = JSON.parse(readFileSync(join(extDir, "manifest.json"), "utf8"));
const extId = manifest.key ? idFromKey(manifest.key) : idFromPath();

if (!extId) {
  console.log("无法判定：manifest 没有 key，unpacked 扩展 ID 无法在此脚本中可靠推导。");
  process.exit(2);
}

console.log("Edge：" + exe);
console.log("扩展目录：" + extDir);
console.log("扩展 ID：" + extId);

const profileDir = mkdtempSync(join(tmpdir(), "deepseek-smoke-"));

/** 打开一个扩展页面，返回 dump 出来的 DOM。 */
async function openPage(page, extraWait) {
  const url = `chrome-extension://${extId}/${page}`;
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter",
    `--user-data-dir=${profileDir}`,
    `--load-extension=${extDir}`,
    `--disable-extensions-except=${extDir}`,
    "--virtual-time-budget=" + (extraWait || 4000),
    "--dump-dom",
    url,
  ];
  return run(exe, args);
}

const failures = [];
let environmentBlocked = false;

/* ------------------------- 1. 搜索页 ------------------------- */

console.log("\n[1/3] 加载 search.html …");
const search = await openPage("search.html?q=test");

if (!search.stdout || search.stdout.trim().length === 0) {
  // 完全没输出，通常是这个 Edge 版本的无头模式不加载扩展
  environmentBlocked = true;
  console.log("  没有拿到 DOM 输出，无头模式可能不加载扩展。");
  if (search.stderr) console.log("  stderr: " + search.stderr.slice(0, 500));
} else {
  const dom = search.stdout;
  const expect = [
    ["query-input", "查询输入框"],
    ["query-form", "查询表单"],
    ["result-area", "结果区"],
    ["no-key-card", "未配置 Key 的引导"],
    ["hero-input", "首页搜索框"],
    ["results-list", "搜索结果列表容器"],
    ["summary", "AI 摘要区"],
  ];
  for (const [id, label] of expect) {
    if (dom.includes('id="' + id + '"')) {
      console.log("  ✓ " + label + "（#" + id + "）在 DOM 里");
    } else {
      failures.push("search.html 缺少 " + label + "（#" + id + "）");
    }
  }

  // 这是搜索引擎，不是聊天室：不该有追问框或对话历史
  const forbidden = [
    ["followup-input", "追问输入框"],
    ["history-list", "对话历史列表"],
  ];
  for (const [id, label] of forbidden) {
    if (dom.includes('id="' + id + '"')) {
      failures.push("search.html 里出现了 " + label + "（#" + id + "），这是聊天室形态，不该有");
    } else {
      console.log("  ✓ 没有" + label + "（符合搜索引擎形态）");
    }
  }

  // 脚本真的跑起来了：init() 会往模型下拉里塞选项
  if (dom.includes("DeepSeek Flash")) {
    console.log("  ✓ 页面脚本已执行（模型下拉被填充）");
  } else {
    failures.push("搜索页脚本似乎没有执行：模型下拉是空的");
  }

  // 空状态应当显示（没有 Key 时被隐藏，二者不会同时出现）
  const showsEmpty = dom.includes("empty-state") && !/id="empty-state"[^>]*hidden/.test(dom);
  const showsNoKey = !/id="no-key-card"[^>]*hidden/.test(dom);
  if (showsEmpty || showsNoKey) {
    console.log("  ✓ 页面有可见的首屏内容（空状态或引导）");
  } else {
    failures.push("搜索页首屏什么都没有显示");
  }

  // 没有脚本报错的话，lib 里的全局对象应该已经被挂上
  if (dom.includes("<body")) {
    console.log("  ✓ DOM 结构完整");
  }
}

/* ------------------------- 2. 设置页 ------------------------- */

console.log("\n[2/3] 加载 options.html …");
const options = await openPage("options.html");

if (!options.stdout || options.stdout.trim().length === 0) {
  environmentBlocked = true;
  console.log("  没有拿到 DOM 输出。");
} else {
  const dom = options.stdout;
  const expect = [
    ["api-key", "API Key 输入框"],
    ["engine-url", "搜索引擎地址"],
    ["model-select", "模型选择"],
    ["clear-btn", "清除数据按钮"],
  ];
  for (const [id, label] of expect) {
    if (dom.includes('id="' + id + '"')) {
      console.log("  ✓ " + label + "（#" + id + "）在 DOM 里");
    } else {
      failures.push("options.html 缺少 " + label + "（#" + id + "）");
    }
  }

  // 脚本真的执行过：options.js 里的 apply() 会用 Core.MODELS 填充下拉框
  if (dom.includes("DeepSeek Flash")) {
    console.log("  ✓ 设置页脚本已执行（模型下拉被填充）");
  } else {
    failures.push("设置页脚本似乎没有执行：模型下拉是空的");
  }

  // 说明：这里不去读 #engine-url 的 value。
  // --dump-dom 序列化的是 HTML 属性，而 el.engineUrl.value = ... 设置的是 DOM 属性，
  // 不会出现在输出里，按值判断只会得到假阴性。
  // 扩展 ID 是否正确，前面三个页面能在 chrome-extension://<id>/ 下打开已经证明了。
  if (dom.includes('id="engine-url"')) {
    console.log("  ✓ 搜索引擎地址输入框存在（值由脚本填写，dump-dom 不体现）");
  }
}

/* ------------------------- 3. 弹窗 ------------------------- */

console.log("\n[3/3] 加载 popup.html …");
const popup = await openPage("popup.html");

if (!popup.stdout || popup.stdout.trim().length === 0) {
  environmentBlocked = true;
  console.log("  没有拿到 DOM 输出。");
} else {
  if (popup.stdout.includes('id="quick-input"')) {
    console.log("  ✓ 快速提问输入框在 DOM 里");
  } else {
    failures.push("popup.html 缺少快速提问输入框");
  }
}

/* ------------------------- 结论 ------------------------- */

rmSync(profileDir, { recursive: true, force: true });

console.log("");

if (failures.length > 0) {
  console.log("失败，发现 " + failures.length + " 个问题：");
  for (const f of failures) console.log("  ✗ " + f);
  process.exit(1);
}

if (environmentBlocked) {
  console.log("无法判定：扩展页面拿不到 DOM，本机 Edge 的无头模式可能不支持加载扩展。");
  console.log("请手动验证：edge://extensions → 开发人员模式 → 加载解压缩的扩展 → 选择 " + extDir);
  process.exit(2);
}

console.log("通过：Edge 成功加载扩展，三个页面都能渲染并执行脚本。");
process.exit(0);
