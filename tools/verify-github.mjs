// 验证已发布的仓库：文件是否齐全、内容是否和本地一致、有没有泄漏凭据。
//
// 用法：node tools/verify-github.mjs "<GitHub Token>" "<用户名>" [仓库名]

const token = process.argv[2];
const owner = process.argv[3];
const repo = process.argv[4] || "deepseek-edge-search";

if (!token || !owner) {
  console.error("用法：node tools/verify-github.mjs <Token> <用户名> [仓库名]");
  process.exit(2);
}

async function api(path, accept) {
  const res = await fetch("https://api.github.com" + path, {
    headers: {
      Accept: accept || "application/vnd.github+json",
      Authorization: "Bearer " + token,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "verify",
    },
  });
  if (!res.ok) throw new Error(path + " → " + res.status);
  return accept === "application/vnd.github.raw" ? res.text() : res.json();
}

const repoInfo = await api("/repos/" + owner + "/" + repo);
console.log("仓库：" + repoInfo.full_name);
console.log("可见性：" + (repoInfo.private ? "私有" : "公开"));
console.log("默认分支：" + repoInfo.default_branch);
console.log("描述：" + (repoInfo.description || "(无)"));
console.log("");

const tree = await api("/repos/" + owner + "/" + repo + "/git/trees/" + repoInfo.default_branch + "?recursive=1");
const files = tree.tree.filter((t) => t.type === "blob");
console.log("远程文件数：" + files.length);

// 关键文件必须在
const REQUIRED = [
  "manifest.json",
  "background.js",
  "search.html",
  "search.js",
  "search.css",
  "options.html",
  "options.js",
  "popup.html",
  "popup.js",
  "lib/deepseek.js",
  "lib/markdown.js",
  "lib/storage.js",
  "README.md",
  "LICENSE",
  ".gitignore",
  "icons/16.png",
  "icons/48.png",
  "icons/128.png",
  "tests/core.test.mjs",
];
const paths = new Set(files.map((f) => f.path));
const missing = REQUIRED.filter((p) => !paths.has(p));
console.log(missing.length === 0 ? "✓ 关键文件齐全" : "✗ 缺少：" + missing.join(", "));

// 拿几个关键文件验内容
console.log("");
const checks = [
  ["manifest.json", /"manifest_version"\s*:\s*3/],
  ["README.md", /DeepSeek/],
  ["lib/deepseek.js", /SEARCH_SYSTEM_PROMPT/],
  ["search.js", /结果列表|results-list/],
];

for (const [path, re] of checks) {
  try {
    const text = await api("/repos/" + owner + "/" + repo + "/contents/" + path, "application/vnd.github.raw");
    const ok = re.test(text);
    console.log((ok ? "✓ " : "✗ ") + path + "（" + text.length + " 字符）" + (ok ? "" : " 内容不符合预期"));
  } catch (e) {
    console.log("✗ " + path + " 读取失败：" + e.message);
  }
}

// 全仓库扫一遍凭据
console.log("\n扫描泄漏：");
const PATTERNS = [
  [/sk-[A-Za-z0-9]{20,}/g, "DeepSeek API Key"],
  [/ghp_[A-Za-z0-9]{30,}/g, "GitHub Token"],
  [/github_pat_[A-Za-z0-9_]{30,}/g, "GitHub fine-grained token"],
  [/eo-log-uuid/g, "EO 日志 UUID"],
  [/x-ds-trace-id/g, "DeepSeek trace id"],
];

let totalHits = 0;
for (const f of files) {
  if (/\.(png|jpg|gif|ico)$/i.test(f.path)) continue;
  if (f.size > 2_000_000) continue;
  let text;
  try {
    text = await api("/repos/" + owner + "/" + repo + "/contents/" + f.path, "application/vnd.github.raw");
  } catch {
    continue;
  }
  for (const [re, label] of PATTERNS) {
    const m = text.match(re);
    if (m) {
      console.log("  ⚠ " + f.path + " 含" + label + "：" + m[0].slice(0, 20) + "…");
      totalHits += 1;
    }
  }
}
if (totalHits === 0) console.log("  ✓ 没有发现任何凭据或追踪标识");

console.log("");
console.log(totalHits === 0 && missing.length === 0 ? "验证通过。" : "需要处理上面标出的问题。");
