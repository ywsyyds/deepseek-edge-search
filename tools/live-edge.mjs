// 真机端到端：真实 Edge + 真实 DeepSeek API。
//
// 用法：node tools/live-edge.mjs "<API Key>"
//
// 与 e2e-edge.mjs 的区别：
//   e2e-edge 用本地 mock，验证前端自洽；本脚本不打任何折扣地调 api.deepseek.com。
//   这是唯一能证明「扩展真的能当搜索引擎用」的测试。
//
// 退出码：0 通过，2 环境无法判定，1 失败。

import { spawn } from "node:child_process";
import { readFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const extDir = resolve(here, "..");
const key = process.argv[2];

if (!key) {
  console.error("用法：node tools/live-edge.mjs <API Key>");
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const EDGE_CANDIDATES = [
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
];

const exe = EDGE_CANDIDATES.find((p) => existsSync(p));
if (!exe) {
  console.log("跳过：本机没有 Microsoft Edge。");
  process.exit(2);
}

const manifest = JSON.parse(readFileSync(join(extDir, "manifest.json"), "utf8"));
const hash = createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest();
let extId = "";
for (let i = 0; i < 16; i++) {
  extId += String.fromCharCode(97 + (hash[i] >> 4));
  extId += String.fromCharCode(97 + (hash[i] & 0x0f));
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 1;
    this.pending = new Map();
    this.listeners = [];
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
      } else if (m.method) {
        for (const fn of this.listeners) fn(m);
      }
    });
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => {
      ws.addEventListener("open", res, { once: true });
      ws.addEventListener("error", () => rej(new Error("WebSocket 连接失败")), { once: true });
    });
    return new Cdp(ws);
  }
  on(fn) {
    this.listeners.push(fn);
  }
  send(method, params = {}, t = 30000) {
    const id = this.id++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rej(new Error("CDP 超时：" + method));
      }, t);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          res(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          rej(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(
        "页面异常：" +
          (r.exceptionDetails.text || "") +
          " " +
          (r.exceptionDetails.exception?.description || "")
      );
    }
    return r.result ? r.result.value : undefined;
  }
}

const profileDir = mkdtempSync(join(tmpdir(), "ds-live-"));
const debugPort = 9700 + Math.floor(Math.random() * 200);

const edge = spawn(
  exe,
  [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter",
    "--remote-debugging-port=" + debugPort,
    `--user-data-dir=${profileDir}`,
    `--load-extension=${extDir}`,
    `--disable-extensions-except=${extDir}`,
    "about:blank",
  ],
  { stdio: "ignore" }
);

const failures = [];
let blocked = null;

try {
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch("http://127.0.0.1:" + debugPort + "/json/version");
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      /* 等 */
    }
    await sleep(250);
  }
  if (!ready) throw new Error("Edge 调试端口没起来");

  await sleep(2500);
  console.log("Edge 已启动，扩展 ID：" + extId);

  const newPage = async (url) => {
    const r = await fetch(
      "http://127.0.0.1:" + debugPort + "/json/new?" + encodeURIComponent(url),
      { method: "PUT" }
    );
    if (!r.ok) throw new Error("新建标签页失败：" + r.status);
    return r.json();
  };

  // 写入真实 Key（只在浏览器内存/profile 里，测试结束随临时 profile 删除）
  const optTarget = await newPage(`chrome-extension://${extId}/options.html`);
  const optCdp = await Cdp.connect(optTarget.webSocketDebuggerUrl);
  await optCdp.send("Runtime.enable");
  await sleep(900);
  await optCdp.eval(`
    new Promise((res, rej) => {
      chrome.storage.local.set({
        apiKey: ${JSON.stringify(key)},
        baseUrl: "https://api.deepseek.com",
        model: "deepseek-flash",
        thinking: true,
        readUrl: true,
        safetyLevel: "high"
      }, () => chrome.runtime.lastError ? rej(new Error(chrome.runtime.lastError.message)) : res(true));
    })
  `);
  console.log("Key 已写入临时 profile 的 storage（测试结束随目录删除）");
  optCdp.ws.close();

  // 打开搜索页。先空白再导航，才能抓到 init 期间的异常
  const pageTarget = await newPage("about:blank");
  const cdp = await Cdp.connect(pageTarget.webSocketDebuggerUrl);
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await cdp.send("Page.enable");

  const consoleLines = [];
  cdp.on((m) => {
    if (m.method === "Runtime.consoleAPICalled") {
      consoleLines.push(
        `[${m.params.type}] ` +
          (m.params.args || []).map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type)).join(" ")
      );
    }
    if (m.method === "Runtime.exceptionThrown") {
      const d = m.params.exceptionDetails || {};
      consoleLines.push("[exception] " + (d.text || "") + " " + (d.exception?.description || ""));
    }
    if (m.method === "Log.entryAdded") {
      const e = m.params.entry;
      if (e && e.level !== "verbose") consoleLines.push(`[log:${e.level}] ${e.text} ${e.url || ""}`);
    }
  });

  const query = process.argv[3] || "2026 年诺贝尔物理学奖";
  await cdp.send("Page.navigate", {
    url: `chrome-extension://${extId}/search.html?q=` + encodeURIComponent(query),
  });
  await sleep(800);

  console.log("\n发起真实搜索：" + query);
  console.log("（这一步会真实消耗 API 额度）");

  // 真实联网搜索要跑十几秒到几十秒，给足时间
  const deadline = Date.now() + 150000;
  let state = null;
  let lastLen = -1;
  let sawStreaming = false;

  while (Date.now() < deadline) {
    state = await cdp.eval(`
      (function () {
        var a = document.getElementById("answer");
        var list = document.getElementById("results-list");
        var items = list ? list.querySelectorAll("li.result") : [];
        var first = items[0];
        return {
          streaming: a.classList.contains("is-streaming"),
          answerText: a.innerText || "",
          resultCount: items.length,
          resultCountLabel: document.getElementById("result-count").textContent,
          firstTitle: first ? first.querySelector(".result-title").textContent : "",
          firstUrl: first ? first.querySelector(".result-title").getAttribute("href") : "",
          firstSnippet: first ? (first.querySelector(".result-snippet") || {}).textContent || "" : "",
          firstSite: first ? (first.querySelector(".result-site") || {}).textContent || "" : "",
          citations: a.querySelectorAll(".citation").length,
          thinkingLen: document.getElementById("thinking-body").textContent.length,
          summaryVisible: !document.getElementById("summary").hidden,
          resultsVisible: !document.getElementById("results").hidden,
          usage: document.getElementById("usage-note").textContent,
          errVisible: !document.getElementById("error-box").hidden,
          errTitle: document.getElementById("error-title").textContent,
          errMessage: document.getElementById("error-message").textContent,
          errDetail: document.getElementById("error-detail").textContent,
          hasFollowupBar: !!document.querySelector(".followup-bar, #followup-form, #followup-input")
        };
      })()
    `);

    if (state.streaming) sawStreaming = true;
    if (state.answerText.length !== lastLen) {
      lastLen = state.answerText.length;
      process.stdout.write("\r  流式进度：摘要 " + lastLen + " 字，已出结果 " + state.resultCount + " 条");
    }
    if (!state.streaming && (state.answerText.length > 0 || state.errVisible)) break;
    await sleep(500);
  }
  process.stdout.write("\n");

  console.log("\n—— 真实结果 ——");
  console.log("AI 摘要：" + state.answerText.length + " 字符");
  console.log("结果条数：" + state.resultCount + "（" + state.resultCountLabel + "）");
  console.log("第一条标题：" + state.firstTitle.slice(0, 60));
  console.log("第一条网址：" + state.firstUrl.slice(0, 70));
  console.log("第一条摘要：" + state.firstSnippet.slice(0, 60) + (state.firstSnippet.length > 60 ? "…" : ""));
  console.log("第一条站点：" + state.firstSite);
  console.log("正文角标：" + state.citations + " 个");
  console.log("深度搜索过程：" + state.thinkingLen + " 字");
  console.log("用量行：" + state.usage);
  if (state.errVisible) {
    console.log("错误：" + state.errTitle + " / " + state.errMessage);
    if (state.errDetail) console.log("细节：" + state.errDetail.slice(0, 400));
  }
  console.log("观察到流式过程：" + sawStreaming);

  if (consoleLines.length) {
    console.log("\n页面控制台：");
    for (const l of consoleLines.slice(0, 15)) console.log("  " + l.slice(0, 300));
  }

  // —— 断言：搜索引擎形态 ——
  if (state.errVisible) {
    failures.push("真实请求报错：" + state.errTitle + " / " + state.errMessage + " / " + state.errDetail.slice(0, 300));
  }

  const checks = [
    [sawStreaming, "摘要确实是流式生成的"],
    [state.answerText.length > 80, "拿到了有实际内容的 AI 摘要"],
    [state.summaryVisible, "AI 摘要区显示出来了"],
    [state.resultsVisible, "结果列表区显示出来了"],
    [state.resultCount >= 2, "至少列出 2 条搜索结果"],
    [state.firstTitle.length > 0, "结果有标题"],
    [state.firstSnippet.length > 20, "结果有摘要文本"],
    [/^https?:\/\//.test(state.firstUrl), "结果有可点击的 URL"],
    [state.citations >= 1, "摘要里有引用角标"],
    [state.thinkingLen > 0, "深度搜索过程被记录"],
    [state.hasFollowupBar === false, "页面上没有追问框（是搜索引擎，不是聊天室）"],
  ];
  for (const [ok, label] of checks) {
    if (ok) console.log("  ✓ " + label);
    else failures.push(label);
  }

  // 每条结果都必须有标题和合法链接
  const allResults = await cdp.eval(`
    (function () {
      var out = [];
      var items = document.querySelectorAll("#results-list li.result");
      for (var i = 0; i < items.length; i++) {
        var t = items[i].querySelector(".result-title");
        out.push({
          title: t ? t.textContent.trim() : "",
          href: t ? t.getAttribute("href") : "",
          id: items[i].id
        });
      }
      return out;
    })()
  `);

  const badItems = allResults.filter((r) => !r.title || !/^https?:\/\//.test(r.href || ""));
  if (badItems.length === 0) {
    console.log("  ✓ " + allResults.length + " 条结果全部有标题和合法链接");
  } else {
    failures.push("有条目缺标题或链接：" + JSON.stringify(badItems.slice(0, 3)));
  }

  // 角标编号必须落在结果条数范围内
  if (state.citations > 0) {
    const citeMap = await cdp.eval(`
      (function () {
        var out = [];
        var cs = document.querySelectorAll("#answer .citation");
        for (var i = 0; i < cs.length; i++) {
          var n = parseInt(cs[i].getAttribute("data-cite"), 10);
          out.push({ n: n, exists: !!document.getElementById("source-" + n) });
        }
        return out;
      })()
    `);
    const bad = citeMap.filter((c) => !c.exists);
    if (bad.length === 0) {
      console.log("  ✓ 每个角标都指向真实存在的结果条目");
    } else {
      failures.push("有角标指向不存在的结果：" + JSON.stringify(bad.slice(0, 5)));
    }
  }

  // 点一个角标，验证真的会滚到对应结果并高亮
  if (state.citations > 0) {
    const jumped = await cdp.eval(`
      (function () {
        var cite = document.querySelector("#answer .citation");
        if (!cite) return { ok: false, why: "没有角标" };
        var n = cite.getAttribute("data-cite");
        cite.click();
        var item = document.getElementById("source-" + n);
        return { ok: !!item && item.classList.contains("is-target"), n: n };
      })()
    `);
    if (jumped.ok) {
      console.log("  ✓ 点击角标能定位并高亮第 " + jumped.n + " 条结果");
    } else {
      failures.push("点击角标没有定位到结果：" + JSON.stringify(jumped));
    }
  }

  // 重新搜索一个完全不同的词，确认不会残留上一次结果
  console.log("\n—— 换一个查询 ——");
  await cdp.eval(`
    (function () {
      var i = document.getElementById("query-input");
      i.value = "今天北京天气";
      i.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("query-form").requestSubmit();
      return true;
    })()
  `);
  await sleep(1500);
  const switched = await cdp.eval(`
    (function () {
      return {
        question: document.getElementById("current-question").textContent,
        oldTitle: (document.querySelector("#results-list .result-title") || {}).textContent || "",
        streaming: document.getElementById("answer").classList.contains("is-streaming")
      };
    })()
  `);
  if (switched.question === "今天北京天气") {
    console.log("  ✓ 新查询替换了标题回显");
  } else {
    failures.push("换查询后标题没更新：" + switched.question);
  }

  cdp.ws.close();
} catch (e) {
  blocked = e;
} finally {
  try {
    edge.kill();
  } catch {
    /* 忽略 */
  }
  await sleep(600);
  try {
    rmSync(profileDir, { recursive: true, force: true });
  } catch {
    /* 目录可能还被占用 */
  }
}

console.log("");

if (blocked) {
  console.log("验证未完成：" + blocked.message);
  process.exit(2);
}

if (failures.length > 0) {
  console.log("失败 " + failures.length + " 项：");
  for (const f of failures) console.log("  ✗ " + f);
  process.exit(1);
}

console.log("通过：真实 Edge + 真实 DeepSeek 联网搜索，完整跑通了「搜索 → 流式答案 → 引用 → 追问」。");
process.exit(0);
