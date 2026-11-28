// 通过 GitHub API 把扩展发布成一个新仓库。
//
// 这台机器上没有 git、没有 gh CLI，github.com 网页也不通，
// 只有 api.github.com 可用，所以全程走 REST API。
//
// 用法：node tools/publish-github.mjs "<GitHub Token>" "<用户名>" [仓库名]
//
// Token 需要 repo 权限（Classic）或 Contents: Read and write（Fine-grained）。
// Token 只存在于本次进程的内存里，不写任何文件。
//
// 做法：用 Git Data API 一次性提交所有文件（而不是逐个 Contents API 调用）：
//   1. 创建仓库（自动初始化一个空 commit）
//   2. 二进制文件（PNG）先建 blob
//   3. 建一棵包含全部文件的 tree（文本文件用内联 content）
//   4. 用这棵树建 commit，再把 main 指过去
// 这样文件是「一次性」提交上去的，历史干净。

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

const token = process.argv[2];
const owner = process.argv[3];
const repoName = process.argv[4] || "deepseek-edge-search";

if (!token || !owner) {
  console.error("用法：node tools/publish-github.mjs <GitHub Token> <用户名> [仓库名]");
  process.exit(2);
}

const API = "https://api.github.com";

function headers(extra) {
  return Object.assign(
    {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + token,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "deepseek-edge-search-publisher",
    },
    extra || {}
  );
}

async function api(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: headers(body ? { "Content-Type": "application/json" } : null),
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const msg = data && data.message ? data.message : text.slice(0, 300);
    const err = new Error(`${method} ${path} → ${res.status}: ${msg}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/** 递归列出要发布的所有文件（相对路径）。 */
function listFiles(dir, out) {
  out = out || [];
  for (const name of readdirSync(dir)) {
    if (name === ".git" || name === "node_modules") continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      listFiles(full, out);
    } else {
      out.push(relative(root, full).split(sep).join("/"));
    }
  }
  return out;
}

function isBinary(relPath) {
  return /\.(png|jpg|jpeg|gif|ico|zip|webp)$/i.test(relPath);
}

async function main() {
  console.log("发布到 GitHub：" + owner + "/" + repoName);
  console.log("源目录：" + root);

  // 1. 确认 token 有效，并拿到真实用户名（用于校验传入的 owner）
  let me;
  try {
    me = await api("GET", "/user");
    console.log("Token 对应账号：" + me.login);
  } catch (e) {
    if (e.status === 401) {
      console.error("\nToken 无效或已过期（401）。请重新生成一个带 repo 权限的 token。");
      process.exit(1);
    }
    throw e;
  }

  if (me.login.toLowerCase() !== owner.toLowerCase()) {
    console.log("注意：传入的用户名是 " + owner + "，token 属于 " + me.login);
    console.log("      将以 " + me.login + " 的身份创建仓库。");
  }
  const realOwner = me.login;

  // 2. 创建仓库
  let repo;
  try {
    // auto_init: 让 GitHub 建一个空的初始提交，这样后面能拿到父提交，
    // 用 Git Data API 一次性把所有文件提交上去（而不是逐个 Contents API）
    repo = await api("POST", "/user/repos", {
      name: repoName,
      description:
        "Edge 扩展：把 DeepSeek 的联网搜索接到地址栏。输入 ds + Tab 即可搜索，返回 AI 摘要 + 网页结果列表。",
      private: false,
      has_issues: true,
      has_projects: false,
      has_wiki: false,
      auto_init: true,
    });
    console.log("仓库已创建：" + repo.html_url);
  } catch (e) {
    if (e.status === 422) {
      console.log("仓库 " + repoName + " 已存在，改为向现有仓库追加提交。");
      repo = await api("GET", "/repos/" + realOwner + "/" + repoName);
      console.log("现有仓库：" + repo.html_url);
    } else if (e.status === 403) {
      console.error("\n没有创建仓库的权限（403）。");
      console.error("Classic token 需要 repo 权限；Fine-grained token 无法创建仓库，");
      console.error("请先在网页上手动建一个空仓库，再重跑本脚本。");
      process.exit(1);
    } else {
      throw e;
    }
  }

  const branch = repo.default_branch || "main";

  // 3. 收集文件
  const files = listFiles(root).sort();
  console.log("\n待上传 " + files.length + " 个文件");

  // 4. 二进制文件先建 blob
  const treeEntries = [];
  let binCount = 0;

  for (const rel of files) {
    const full = join(root, rel);
    const buf = readFileSync(full);

    if (isBinary(rel)) {
      const blob = await api("POST", "/repos/" + realOwner + "/" + repoName + "/git/blobs", {
        content: buf.toString("base64"),
        encoding: "base64",
      });
      treeEntries.push({ path: rel, mode: "100644", type: "blob", sha: blob.sha });
      binCount += 1;
      console.log("  [blob] " + rel + "（" + buf.length + " 字节）");
    } else {
      treeEntries.push({
        path: rel,
        mode: "100644",
        type: "blob",
        content: buf.toString("utf8"),
      });
    }
  }
  console.log("  文本文件 " + (files.length - binCount) + " 个，二进制 " + binCount + " 个");

  // 5. 建树
  const tree = await api("POST", "/repos/" + realOwner + "/" + repoName + "/git/trees", {
    tree: treeEntries,
  });
  console.log("tree 已创建：" + tree.sha.slice(0, 8) + "（" + treeEntries.length + " 项）");

  // 6. 建 commit（父提交是空仓库的初始提交，如果有的话）
  let parentSha = null;
  try {
    const ref = await api("GET", "/repos/" + realOwner + "/" + repoName + "/git/ref/heads/" + branch);
    parentSha = ref.object.sha;
  } catch {
    parentSha = null;
  }

  const commitBody = {
    message:
      "feat: DeepSeek 搜索 Edge 扩展\n\n" +
      "把 DeepSeek 官方联网搜索接到浏览器地址栏：\n" +
      "- 地址栏输入 ds + Tab 触发搜索\n" +
      "- 结果页为 AI 摘要 + 网页结果列表（搜索引擎形态，非聊天）\n" +
      "- 摘要按字符区间标注引用，角标可定位到对应结果\n" +
      "- 零构建、零依赖、纯静态 MV3 扩展\n\n" +
      "测试基于两次真实 API 响应录制（已脱敏）。",
    tree: tree.sha,
    parents: parentSha ? [parentSha] : [],
  };
  const commit = await api("POST", "/repos/" + realOwner + "/" + repoName + "/git/commits", commitBody);
  console.log("commit 已创建：" + commit.sha.slice(0, 8));

  // 7. 移动分支引用
  if (parentSha) {
    await api("PATCH", "/repos/" + realOwner + "/" + repoName + "/git/refs/heads/" + branch, {
      sha: commit.sha,
      force: true,
    });
  } else {
    await api("POST", "/repos/" + realOwner + "/" + repoName + "/git/refs", {
      ref: "refs/heads/" + branch,
      sha: commit.sha,
    });
  }
  console.log("分支 " + branch + " 已更新到最新提交");

  console.log("\n完成：" + repo.html_url);
  console.log("克隆地址（如果网络可达）：" + repo.clone_url);
}

main().catch((e) => {
  console.error("\n发布失败：" + e.message);
  if (e.data && e.data.errors) {
    console.error("详情：" + JSON.stringify(e.data.errors).slice(0, 600));
  }
  process.exit(1);
});
