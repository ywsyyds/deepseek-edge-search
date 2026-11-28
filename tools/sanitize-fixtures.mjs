// 清洗 fixture：发布到公开仓库前，必须去掉所有能关联到个人账户的痕迹。
//
// 去掉什么：
//   - responseHeaders：含 eo-log-uuid、x-ds-trace-id 等服务端追踪 ID
//   - capturedAt：抓取时间戳
//   - requestBody：只是重复的请求参数，不需要留
//   - query：用户当时的搜索词，属于个人行为
//
// 保留什么：
//   - chunks / assembled：帧格式本身，这是测试唯一需要的
//
// 用法：node tools/sanitize-fixtures.mjs

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

const names = ["real-stream", "real-stream-2"];
let changed = 0;

/**
 * 去掉 URL 里的推广/追踪查询参数。
 * 例如 api-docs.deepseek.com/news/x/?fpid=fp_abc&fid=default&var=A
 * 这些参数和内容无关，公开仓库里没必要留。
 */
function stripTracking(url) {
  return url
    .replace(/([?&])(fpid|fid|var|trk|scm|spm|_trans_|spm_id_from|from_spmid)=[^&#]*/gi, "$1")
    .replace(/[?&]+(?=#|$)/g, "")
    .replace(/&&+/g, "&")
    .replace(/\?&/g, "?");
}

for (const name of names) {
  const path = join(root, "tests", "fixtures", name + ".json");
  const f = JSON.parse(readFileSync(path, "utf8"));

  // 逐块清洗，保留原始的网络切分位置——那是测试跨 chunk 解析的关键价值
  const chunks = f.chunks.map((c) =>
    String(c).replace(/"url":"([^"]+)"/g, (_m, u) => '"url":"' + stripTracking(u) + '"')
  );
  const assembled = chunks.join("");

  const clean = {
    note: "真实录制的 DeepSeek 联网搜索流式响应，已脱敏。可以当作帧格式的权威样本。",
    chunks,
    assembled,
  };

  writeFileSync(path, JSON.stringify(clean, null, 2), "utf8");
  writeFileSync(path.replace(/\.json$/, ".txt"), assembled, "utf8");

  console.log(name + ".json");
  console.log("  chunks：" + chunks.length + " 段（保留原始切分）");
  console.log("  总长：" + assembled.length + " 字符");
  changed += 1;
}

// 全局再扫一遍有没有遗漏的追踪 ID 或凭据形态。
// 注意：这里用字符串拼接而不是字面量，避免清洗脚本自己被当成「含追踪 ID」。
const PATTERNS = [
  [/sk-[A-Za-z0-9_-]{16,}/g, "疑似 API Key"],
  [new RegExp("eo" + "-log-uuid", "gi"), "EO 日志 UUID"],
  [new RegExp("x-" + "ds-trace", "gi"), "DeepSeek trace id"],
  [/fpid=fp_[a-z0-9]+/gi, "推广追踪参数"],
  [/\bfid=[a-z0-9]+/gi, "追踪参数 fid"],
];

let hits = 0;
for (const name of names) {
  for (const ext of [".json", ".txt"]) {
    const p = join(root, "tests", "fixtures", name + ext);
    let text;
    try {
      text = readFileSync(p, "utf8");
    } catch {
      continue;
    }
    for (const [re, label] of PATTERNS) {
      const m = text.match(re);
      if (m) {
        console.log(`  ⚠ ${name}${ext} 里发现 ${label}：${m.slice(0, 2).join(", ")}`);
        hits += 1;
      }
    }
  }
}

console.log("");
if (hits === 0) {
  console.log("清洗完成，没有残留的凭据或追踪标识。");
} else {
  console.log(`发现 ${hits} 处需要人工处理。`);
  process.exitCode = 1;
}
