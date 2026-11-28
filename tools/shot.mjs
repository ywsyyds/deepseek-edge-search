// 截一张真实搜索页的图，用来人眼确认排版。
// 用法：node tools/shot.mjs "<API Key>" "查询词" [输出文件名]

import { spawn } from "node:child_process";
import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const extDir = resolve(here, "..");
const key = process.argv[2];
const query = process.argv[3] || "2026 年诺贝尔物理学奖";
const outName = process.argv[4] || "shot.png";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EDGE = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Microsoft/Edge/Application/msedge.exe"].find((p) => existsSync(p));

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
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
      }
    });
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => {
      ws.addEventListener("open", res, { once: true });
      ws.addEventListener("error", () => rej(new Error("ws fail")), { once: true });
    });
    return new Cdp(ws);
  }
  send(method, params = {}, t = 40000) {
    const id = this.id++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => { this.pending.delete(id); rej(new Error("timeout " + method)); }, t);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); res(v); }, reject: (e) => { clearTimeout(timer); rej(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const r = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error("eval: " + JSON.stringify(r.exceptionDetails).slice(0, 400));
    return r.result ? r.result.value : undefined;
  }
}

const profileDir = mkdtempSync(join(tmpdir(), "ds-shot-"));
const debugPort = 9100 + Math.floor(Math.random() * 200);
const edge = spawn(EDGE, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--remote-debugging-port=" + debugPort,
  `--user-data-dir=${profileDir}`,
  `--load-extension=${extDir}`, `--disable-extensions-except=${extDir}`,
  "--window-size=1280,1400",
  "about:blank",
], { stdio: "ignore" });

try {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch("http://127.0.0.1:" + debugPort + "/json/version"); if (r.ok) break; } catch {}
    await sleep(250);
  }
  await sleep(2500);

  const mk = async (u) => (await fetch("http://127.0.0.1:" + debugPort + "/json/new?" + encodeURIComponent(u), { method: "PUT" })).json();

  const optT = await mk(`chrome-extension://${extId}/options.html`);
  const oc = await Cdp.connect(optT.webSocketDebuggerUrl);
  await oc.send("Runtime.enable");
  await sleep(800);
  await oc.eval(`new Promise((res, rej) => chrome.storage.local.set({
    apiKey: ${JSON.stringify(key)}, baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash", thinking: true, readUrl: true, safetyLevel: "high"
  }, () => chrome.runtime.lastError ? rej(new Error(chrome.runtime.lastError.message)) : res(true)))`);
  oc.ws.close();

  const t = await mk("about:blank");
  const cdp = await Cdp.connect(t.webSocketDebuggerUrl);
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 1400, deviceScaleFactor: 2, mobile: false });
  await cdp.send("Page.navigate", { url: `chrome-extension://${extId}/search.html?q=` + encodeURIComponent(query) });

  // 等真实搜索跑完
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    const s = await cdp.eval(`(function(){var a=document.getElementById("answer");
      return {streaming:a.classList.contains("is-streaming"), len:(a.innerText||"").length,
              results:document.querySelectorAll("#results-list li.result").length,
              err:!document.getElementById("error-box").hidden};})()`);
    process.stdout.write("\r  等待：摘要 " + s.len + " 字 / 结果 " + s.results + " 条   ");
    if (!s.streaming && (s.len > 0 || s.err)) break;
    await sleep(600);
  }
  process.stdout.write("\n");

  await sleep(1200);
  const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  const out = join(extDir, "..", outName);
  writeFileSync(out, Buffer.from(shot.data, "base64"));
  console.log("已保存 " + out);
  cdp.ws.close();
} finally {
  edge.kill();
  await sleep(400);
  try { rmSync(profileDir, { recursive: true, force: true }); } catch {}
}
