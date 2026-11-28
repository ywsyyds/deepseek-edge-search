// 抓一次真实的 DeepSeek 联网搜索流式响应，落成 fixture。
//
// 用法：node tools/capture-frames.mjs "<API Key>" "问题" [输出名]
//
// 注意：
//   - Key 只从 argv 读，不写入任何文件、不打日志、不进 fixture
//   - 输出的是原始字节块（含 SSE 帧边界），供解析器回归测试复放
//   - 落盘前会把任何形如 sk-... 的字符串替换掉，双保险

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

const key = process.argv[2];
const query = process.argv[3] || "DeepSeek 最新的模型是什么";
const outName = process.argv[4] || "real-stream";

if (!key) {
  console.error("缺少 API Key");
  process.exit(2);
}

const outDir = join(root, "tests", "fixtures");
mkdirSync(outDir, { recursive: true });

/** 擦掉任何可能出现在响应里的凭据形态。 */
function redact(text) {
  return text.replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-REDACTED");
}

const body = {
  model: "deepseek-flash",
  messages: [{ role: "user", content: query }],
  tools: [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }],
  safety_check: { level: "high" },
  title: { enabled: true },
  stream: true,
  stream_options: { include_usage: true },
};

console.log("请求：POST https://api.deepseek.com/chat/completions");
console.log("模型：deepseek-flash");
console.log("问题：" + query);
console.log("（Key 已传入，日志中不显示）\n");

let res;
try {
  res = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Authorization: "Bearer " + key,
    },
    body: JSON.stringify(body),
  });
} catch (e) {
  console.error("请求失败（网络层）：" + e.message);
  process.exit(1);
}

console.log("HTTP 状态：" + res.status + " " + res.statusText);
console.log("Content-Type：" + (res.headers.get("content-type") || "(无)"));
console.log("有 body 流：" + !!res.body);

// 记录响应头，CORS 是否允许扩展直连的关键证据就在这里
const headersOut = {};
for (const [k, v] of res.headers.entries()) headersOut[k] = v;
console.log("响应头：");
for (const [k, v] of Object.entries(headersOut)) {
  console.log("  " + k + ": " + v);
}

if (!res.ok) {
  const text = await res.text();
  console.error("\n错误响应体：\n" + redact(text).slice(0, 2000));
  process.exit(1);
}

if (!res.body) {
  console.error("\n没有可读的 body 流，无法继续。");
  process.exit(1);
}

// 逐块读，同时记录每块的边界，这样 fixture 能复现真实的切分位置
const chunks = [];
const decoder = new TextDecoder("utf-8");
let assembled = "";
const reader = res.body.getReader();
let reads = 0;

while (true) {
  const r = await reader.read();
  if (r.done) break;
  reads += 1;
  const text = decoder.decode(r.value, { stream: true });
  chunks.push(text);
  assembled += text;
}

const tail = decoder.decode();
if (tail) {
  chunks.push(tail);
  assembled += tail;
}

console.log("\n读了 " + reads + " 次，总长 " + assembled.length + " 字符");

const fixture = {
  capturedAt: new Date().toISOString(),
  model: body.model,
  query,
  requestBody: body,
  responseHeaders: headersOut,
  chunks,
  assembled: redact(assembled),
};

const outPath = join(outDir, outName + ".json");
writeFileSync(outPath, JSON.stringify(fixture, null, 2), "utf8");
console.log("已写入 " + outPath);

// 同时存一份纯文本，方便人眼直接看帧结构
writeFileSync(join(outDir, outName + ".txt"), redact(assembled), "utf8");
console.log("已写入 " + join(outDir, outName + ".txt"));

// 把「帧的分类」粗略统计一下，先看出最后几帧带了什么
const frames = redact(assembled)
  .split(/\r?\n\r?\n/)
  .map((f) => f.trim())
  .filter(Boolean);

console.log("\n共 " + frames.length + " 帧。最后 3 帧：");
for (const f of frames.slice(-3)) {
  console.log("  ---");
  console.log("  " + f.slice(0, 1200).replace(/\n/g, "\n  "));
}
