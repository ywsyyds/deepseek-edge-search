// 从真实流里提炼出「结构指纹」，作为实现与测试的唯一依据。
// 用法：node tools/describe-fixture.mjs

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

const fixture = JSON.parse(readFileSync(join(root, "tests/fixtures/real-stream.json"), "utf8"));
const frames = fixture.assembled
  .split(/\r?\n\r?\n/)
  .map((s) => s.trim())
  .filter(Boolean);

const objs = [];
for (const fr of frames) {
  const m = /^data:\s*([\s\S]*)$/.exec(fr);
  if (!m) continue;
  const data = m[1].trim();
  if (data === "[DONE]") continue;
  try {
    objs.push(JSON.parse(data));
  } catch {
    /* 忽略 */
  }
}

console.log("=== 真实流的结构指纹 ===\n");
console.log("总帧数（不含 [DONE]）：" + objs.length);

const sample = objs[0];
console.log("\n[顶层字段]");
console.log("  " + Object.keys(sample).join(", "));

console.log("\n[choices[0] 字段]");
console.log("  " + Object.keys(sample.choices[0]).join(", "));

const deltaKeys = new Set();
for (const o of objs) {
  const d = o.choices && o.choices[0] && o.choices[0].delta;
  if (d) for (const k of Object.keys(d)) deltaKeys.add(k);
}
console.log("\n[delta 出现过的全部键]");
console.log("  " + [...deltaKeys].join(", "));

const last = objs[objs.length - 1];
const d = last.choices[0].delta;

console.log("\n[最后一帧 delta 的键]");
console.log("  " + Object.keys(d).join(", "));

console.log("\n[annotations 的真实结构]");
const ann = d.annotations;
console.log("  类型：Array，长度 " + (ann ? ann.length : 0));
if (ann && ann[0]) {
  console.log("  单条：");
  console.log(JSON.stringify(ann[0], null, 2).split("\n").map((l) => "    " + l).join("\n"));
  const urls = new Set();
  for (const a of ann) if (a.url_citation) urls.add(a.url_citation.url);
  console.log("  唯一 URL 数：" + urls.size + "（同一 URL 会因引用区间不同而重复出现）");
}

console.log("\n[server_tool_calls 的真实结构]");
const stc = d.server_tool_calls;
console.log("  类型：" + (Array.isArray(stc) ? "Array" : typeof stc) + "，长度 " + (stc ? stc.length : 0));
if (stc && stc[0]) {
  const one = stc[0];
  console.log("  第 0 项顶层键：" + Object.keys(one).join(", "));
  const call = (one.calls || [])[0];
  if (call) {
    console.log("  calls[0] 键：" + Object.keys(call).join(", "));
    console.log("    id: " + call.id);
    console.log("    type: " + call.type);
    console.log("    kind: " + call.kind);
    console.log("    action.type: " + (call.action && call.action.type));
    console.log("    action.queries: " + JSON.stringify(call.action && call.action.queries));
    console.log("    status: " + call.status);
    console.log("    sources 条数: " + ((call.sources || []).length));
    if (call.sources && call.sources[0]) {
      console.log("    sources[0] 键：" + Object.keys(call.sources[0]).join(", "));
      console.log("    sources[0] 样例：");
      console.log(
        JSON.stringify(call.sources[0], null, 2)
          .split("\n")
          .map((l) => "      " + l)
          .join("\n")
      );
    }
  }
}

console.log("\n[title]");
console.log("  " + JSON.stringify(d.title));

console.log("\n[usage]");
console.log("  " + JSON.stringify(last.usage, null, 2).split("\n").join("\n  "));

console.log("\n[finish_reason]");
console.log("  " + JSON.stringify(last.choices[0].finish_reason));

console.log("\n[推理内容]");
let rcFrames = 0;
let rcText = "";
for (const o of objs) {
  const dd = o.choices && o.choices[0] && o.choices[0].delta;
  if (dd && typeof dd.reasoning_content === "string" && dd.reasoning_content) {
    rcFrames += 1;
    rcText += dd.reasoning_content;
  }
}
console.log("  有 reasoning_content 的帧数：" + rcFrames);
console.log("  推理文本总长：" + rcText.length + " 字符");

console.log("\n[正文]");
let content = "";
for (const o of objs) {
  const dd = o.choices && o.choices[0] && o.choices[0].delta;
  if (dd && typeof dd.content === "string") content += dd.content;
}
console.log("  content 总长：" + content.length + " 字符");
console.log("  首 120 字：" + JSON.stringify(content.slice(0, 120)));

console.log("\n[引用角标标记]");
// 正文里是否存在 [1] 这类数字标记
const bracketMarks = content.match(/\[\d+\]/g) || [];
console.log("  正文里的 [n] 形式标记：" + (bracketMarks.length ? bracketMarks.slice(0, 10).join(" ") : "（没有）"));
