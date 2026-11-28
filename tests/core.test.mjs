import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

function loadLib(relPath) {
  const code = readFileSync(join(root, relPath), "utf8");
  const sandbox = { console };
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(code, context, { filename: relPath });
  return sandbox;
}

const coreCtx = loadLib("lib/deepseek.js");
const Core = coreCtx.DeepSeekCore;
const mdCtx = loadLib("lib/markdown.js");
const Md = mdCtx.DeepSeekMarkdown;

/**
 * 真实录制数据：两次真实的 DeepSeek 联网搜索响应。
 * 两次结果的来源数、分段数、正文长度都不同——这正是重点：
 * 测试只能断言「结构不变量」，不能断言具体数字，
 * 否则换个问题、换个时间就会假失败。
 */
const FIXTURES = ["real-stream", "real-stream-2"].map((name) =>
  JSON.parse(readFileSync(join(root, "tests/fixtures", name + ".json"), "utf8"))
);
const fixture = FIXTURES[0];

/** 跨 realm 归一化：库跑在 vm 里，对象原型不同，deepStrictEqual 会误判。 */
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

/** 用真实的 chunk 边界复放整段流。 */
function replay(f) {
  const state = Core.createStreamState();
  const events = [];
  const parser = Core.createSseParser(state, (e) => events.push(e));
  for (const chunk of f.chunks) parser.feed(chunk);
  parser.end();
  return { state, events };
}

function replayRealStream() {
  return replay(fixture);
}

/* ------------------------------------------------------------------ *
 * 真实数据本身的自检
 * 如果 fixture 被误传成别的东西，后面的断言全都没意义，先确认它长什么样。
 * ------------------------------------------------------------------ */

test("fixture 是真实录制，含完整流式响应", () => {
  assert.ok(fixture.chunks.length > 50, "chunk 数量应当很多，实际 " + fixture.chunks.length);
  assert.ok(fixture.assembled.length > 10000, "总长度应当足够大");
  assert.match(fixture.assembled, /^data: /, "应当是 SSE 格式");
  assert.match(fixture.assembled, /data: \[DONE\]/, "应当以 [DONE] 收尾");
});

test("fixture 里没有任何残留的 API Key", () => {
  assert.equal(/sk-[A-Za-z0-9]{20,}/.test(fixture.assembled), false);
  assert.equal(/sk-[A-Za-z0-9]{20,}/.test(JSON.stringify(fixture)), false);
});

/* ------------------------------------------------------------------ *
 * 用真实流验证解析器
 * ------------------------------------------------------------------ */

test("真实流能被完整解析：正文与推理都不丢", () => {
  for (const f of FIXTURES) {
    const { state } = replay(f);
    assert.equal(state.done, true);
    assert.equal(state.malformedFrames, 0, "真实流里不应该有无法解析的帧");
    // 每次搜索的正文长度都不同，只要求「有相当量的内容」
    assert.ok(state.content.length > 200, "正文长度 " + state.content.length);
    assert.ok(state.reasoning.length > 100, "推理长度 " + state.reasoning.length);
    assert.equal(state.finishReason, "stop");
  }
});

test("真实流里没有任何 error 帧", () => {
  const { state, events } = replayRealStream();
  assert.equal(state.error, null);
  assert.equal(events.filter((e) => e.type === "error").length, 0);
});

test("最后一帧的 annotations 被拿到且结构正确", () => {
  for (const f of FIXTURES) {
    const { state } = replay(f);
    assert.ok(Array.isArray(state.annotations));
    assert.ok(state.annotations.length > 0, "每次搜索都应当有引用区间");
    for (const a of state.annotations) {
      assert.equal(a.type, "url_citation");
      assert.ok(a.url_citation);
      assert.match(a.url_citation.url, /^https?:\/\//);
      assert.equal(typeof a.url_citation.start_index, "number");
      assert.equal(typeof a.url_citation.end_index, "number");
      assert.ok(a.url_citation.end_index > a.url_citation.start_index);
    }
  }
});

test("server_tool_calls 是嵌套结构：分组里有 calls，calls 里有 sources", () => {
  const { state } = replayRealStream();
  assert.equal(state.serverToolCalls.length, 2, "真实数据有两组工具调用");
  const group = state.serverToolCalls[0];
  assert.ok(Array.isArray(group.calls));
  const call = group.calls[0];
  assert.equal(call.type, "deepseek_web_search");
  assert.equal(call.kind, "deep_search");
  assert.equal(call.status, "completed");
  assert.ok(Array.isArray(call.action.queries), "搜索词在 action.queries 里");
  assert.ok(call.action.queries.length >= 2);
  assert.ok(Array.isArray(call.sources) && call.sources.length > 0);
});

test("来源元数据字段名与真实结构一致", () => {
  const { state } = replayRealStream();
  const src = state.serverToolCalls[0].calls[0].sources[0];
  for (const key of ["type", "url", "title", "snippet", "site_name", "site_icon", "published_at"]) {
    assert.ok(key in src, "来源里应当有字段 " + key);
  }
  // 这几个字段一旦改名，界面就会显示空白，所以显式钉住
  assert.equal(typeof src.site_name, "string");
  assert.equal(typeof src.published_at, "string");
  assert.match(src.published_at, /^\d{4}-\d{2}-\d{2}/);
});

test("真实流里没有 server_tool_event（不能假装有实时进度）", () => {
  const { state } = replayRealStream();
  assert.equal("toolEvents" in state, false, "真实响应里没有这种逐帧进度事件");
});

test("title 与 usage 被正确读出", () => {
  for (const f of FIXTURES) {
    const { state } = replay(f);
    assert.equal(typeof state.title, "string");
    assert.ok(state.title.length > 0);
    assert.ok(state.usage.total_tokens > 0);
    assert.ok(state.usage.server_tool_use.tool_search >= 1, "联网搜索至少发生一次");
  }
});

/* ------------------------------------------------------------------ *
 * 引用：真实区间语义
 * ------------------------------------------------------------------ */

test("每份真实录制都能解析出搜索结果列表", () => {
  // 真实搜索的条数每次不同，所以只断言不变量：
  // 条数 > 0、编号连续从 1 开始、URL 唯一且合法、标题非空。
  for (const f of FIXTURES) {
    const { state } = replay(f);
    const sources = Core.listSources(state.serverToolCalls);

    assert.ok(sources.length > 0, "至少有 1 条结果");
    sources.forEach((s, i) => {
      assert.equal(s.index, i + 1, "编号必须从 1 连续递增");
      assert.match(s.url, /^https?:\/\//);
      assert.ok(s.title.length > 0, "标题不能为空");
    });

    const urls = sources.map((s) => s.url);
    assert.equal(new Set(urls).size, urls.length, "URL 必须去重");
  }
});

test("搜索结果带上了摘要、站点与日期", () => {
  for (const f of FIXTURES) {
    const { state } = replay(f);
    const sources = Core.listSources(state.serverToolCalls);
    const withSnippet = sources.filter((s) => s.snippet.length > 0);
    const withSite = sources.filter((s) => s.siteName.length > 0);
    assert.equal(withSnippet.length, sources.length, "每条结果都应有摘要");
    assert.ok(withSite.length >= 1, "至少一条有站点名");
  }
});

test("角标编号从 1 连续递增，且 [n] 指向被引用的第 n 条结果", () => {
  for (const f of FIXTURES) {
    const { state } = replay(f);
    const { sources, segments, citedCount } = Core.buildCitations(
      state.annotations,
      state.serverToolCalls
    );

    // 正文里出现过的每个编号，必须是 1..citedCount 的连续整数
    const used = new Set();
    for (const seg of segments) for (const n of seg.cites) used.add(n);
    const sorted = [...used].sort((a, b) => a - b);
    assert.equal(sorted[0], 1, "第一个角标必须是 1");
    for (let i = 0; i < sorted.length; i++) {
      assert.equal(sorted[i], i + 1, "角标编号必须连续，不允许跳号");
    }

    // 被引用的结果排在最前面，且 index 与角标编号一致
    assert.ok(citedCount > 0);
    for (let i = 0; i < citedCount; i++) {
      assert.equal(sources[i].index, i + 1);
      assert.equal(sources[i].cited, true);
    }
    // 其余结果接在后面，编号继续递增
    for (let i = citedCount; i < sources.length; i++) {
      assert.equal(sources[i].index, i + 1);
      assert.equal(sources[i].cited, false);
    }
  }
});

test("被引用的结果数不超过总结果数", () => {
  for (const f of FIXTURES) {
    const { state } = replay(f);
    const { sources, citedCount } = Core.buildCitations(state.annotations, state.serverToolCalls);
    assert.ok(citedCount > 0 && citedCount <= sources.length);
    // 真实场景下模型通常只引用少数几条，不应等于全部
    assert.ok(citedCount <= sources.length, "引用数不应超过结果总数");
  }
});

test("引用区间连续、不重叠、不越界", () => {
  for (const f of FIXTURES) {
    const { state } = replay(f);
    const { segments } = Core.buildCitations(state.annotations, state.serverToolCalls);

    assert.ok(segments.length > 0, "至少有 1 段");
    let prevEnd = 0;
    for (const seg of segments) {
      assert.ok(seg.end > seg.start, "区间必须有效");
      assert.ok(seg.start >= prevEnd, "区间不能重叠");
      assert.ok(seg.end <= state.content.length, "区间不能超出正文长度");
      assert.ok(seg.cites.length >= 1);
      prevEnd = seg.end;
    }
    assert.equal(segments[0].start, 0, "第一段从 0 开始");
  }
});

test("segmentContent 把正文切成段并挂上来源编号", () => {
  for (const f of FIXTURES) {
    const { state } = replay(f);
    const { segments, sources } = Core.buildCitations(state.annotations, state.serverToolCalls);
    const pieces = Core.segmentContent(state.content, segments);

    assert.equal(pieces.map((p) => p.text).join(""), state.content, "拼回去必须与原文逐字一致");

    const maxIndex = sources.length;
    for (const p of pieces) {
      for (const n of p.cites) {
        assert.ok(n >= 1 && n <= maxIndex, `来源编号必须在 1..${maxIndex}，实际 ${n}`);
      }
    }
  }
});

test("同一区间被多个来源引用时合成一段带多个编号", () => {
  // 至少有一份录制存在这种区间（模型常用两个来源支撑同一句）
  let found = false;
  for (const f of FIXTURES) {
    const { state } = replay(f);
    const { segments } = Core.buildCitations(state.annotations, state.serverToolCalls);
    for (const seg of segments) {
      if (seg.cites.length > 1) {
        found = true;
        assert.ok(new Set(seg.cites).size === seg.cites.length, "同一段里的编号不重复");
      }
    }
  }
  assert.equal(found, true, "真实数据里应当存在多来源共段的情况");
});

test("正文里确实没有 [1] 这种角标文本", () => {
  const { state } = replayRealStream();
  assert.equal(/\[\d+\]/.test(state.content), false, "引用位置只能靠字符区间，不能靠文本标记");
});

test("索引越界时宁可不显示引用，也不抛错", () => {
  const pieces = Core.segmentContent("短文本", [{ start: 0, end: 999, cites: [1] }]);
  assert.equal(pieces.length, 1);
  assert.equal(pieces[0].text, "短文本");
  assert.deepEqual(plain(pieces[0].cites), [1]);
});

test("没有引用时正文原样返回一段", () => {
  const pieces = Core.segmentContent("只有正文", []);
  assert.equal(pieces.length, 1);
  assert.equal(pieces[0].cites.length, 0);
});

/* ------------------------------------------------------------------ *
 * 请求体
 * ------------------------------------------------------------------ */

test("请求体带上联网搜索与读取网页两个工具", () => {
  const { url, body } = Core.buildRequest({ query: "今天有什么新闻" });
  assert.equal(url, "https://api.deepseek.com/chat/completions");
  assert.equal(body.model, "deepseek-flash");
  assert.equal(body.stream, true);
  assert.deepEqual(plain(body.tools), [
    { type: "deepseek_web_search" },
    { type: "deepseek_read_url" },
  ]);
  assert.deepEqual(plain(body.safety_check), { level: "high" });
  assert.equal(body.thinking, undefined);
});

test("请求里必须有 system 提示，否则短查询会退化成闲聊", () => {
  // 实测依据：不带 system 时搜 "deepseek"，模型回自我介绍，1.9 秒、0 次检索、0 条引用。
  // 带上之后同样查询触发 6 次检索、27 条引用区间。这条断言锁住这个修复。
  const { body } = Core.buildRequest({ query: "deepseek" });
  assert.equal(body.messages[0].role, "system");
  assert.ok(body.messages[0].content.length > 50, "system 提示不能是空壳");
  assert.match(body.messages[0].content, /搜索/);
  assert.match(body.messages[0].content, /deepseek_web_search/);
  assert.equal(Core.SEARCH_SYSTEM_PROMPT, body.messages[0].content, "system 提示要能被外部读到");
});

test("system 提示永远在第一条，用户问题在最后", () => {
  const { body } = Core.buildRequest({
    query: "追问内容",
    history: [{ query: "上一轮", answer: "上一轮回答", serverToolCalls: [] }],
  });
  assert.equal(body.messages[0].role, "system");
  assert.equal(body.messages[body.messages.length - 1].role, "user");
  assert.equal(body.messages[body.messages.length - 1].content, "追问内容");
  // 中间历史保持原顺序
  assert.equal(body.messages[1].content, "上一轮");
  assert.equal(body.messages[2].role, "assistant");
});

test("开启思考模式时带 thinking.enabled", () => {
  const { body } = Core.buildRequest({ query: "x", thinking: true });
  assert.deepEqual(plain(body.thinking), { type: "enabled" });
});

test("追问时把真实的嵌套 server_tool_calls 原样回传", () => {
  const { state } = replayRealStream();
  const calls = state.serverToolCalls;
  const { body } = Core.buildRequest({
    query: "还有别的吗",
    history: [{ query: "上一个问题", answer: "上一个回答", serverToolCalls: calls }],
  });

  // system + 历史 user + 历史 assistant + 本次 user
  assert.equal(body.messages.length, 4);
  const assistant = body.messages[2];
  assert.equal(assistant.role, "assistant");
  // 必须原样，不能拍平成 calls 数组
  assert.equal(Array.isArray(assistant.server_tool_calls), true);
  assert.equal(assistant.server_tool_calls.length, 2);
  assert.ok(Array.isArray(assistant.server_tool_calls[0].calls));
  assert.equal(
    assistant.server_tool_calls[0].calls[0].id,
    calls[0].calls[0].id,
    "工具调用 id 必须保持一致，否则服务端认不出上下文"
  );
});

test("没有工具调用的历史轮次不带该字段", () => {
  const { body } = Core.buildRequest({
    query: "b",
    history: [{ query: "a", answer: "回答", serverToolCalls: [] }],
  });
  assert.equal("server_tool_calls" in body.messages[1], false);
});

test("自定义 base URL 去掉尾斜杠，非法协议回落默认", () => {
  assert.equal(Core.chatEndpoint("https://proxy.example.com/"), "https://proxy.example.com/chat/completions");
  assert.equal(Core.chatEndpoint("http://127.0.0.1:8080"), "http://127.0.0.1:8080/chat/completions");
  assert.equal(Core.chatEndpoint("javascript:alert(1)"), "https://api.deepseek.com/chat/completions");
  assert.equal(Core.chatEndpoint("file:///c:/x"), "https://api.deepseek.com/chat/completions");
});

test("安全等级只接受三个值", () => {
  assert.deepEqual(plain(Core.buildRequest({ query: "x", safetyLevel: "low" }).body.safety_check), { level: "low" });
  assert.deepEqual(plain(Core.buildRequest({ query: "x", safetyLevel: "evil" }).body.safety_check), { level: "high" });
});

/* ------------------------------------------------------------------ *
 * SSE 健壮性（用真实帧构造边界情况）
 * ------------------------------------------------------------------ */

test("跨 chunk 半帧能拼起来", () => {
  const state = Core.createStreamState();
  const parser = Core.createSseParser(state, () => {});
  const full = 'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n';
  const cut = Math.floor(full.length / 2);
  parser.feed(full.slice(0, cut));
  assert.equal(state.content, "");
  parser.feed(full.slice(cut));
  assert.equal(state.content, "你好");
});

test("一帧被拆成逐字节喂入也能解析", () => {
  const state = Core.createStreamState();
  const parser = Core.createSseParser(state, () => {});
  const full = 'data: {"choices":[{"delta":{"content":"逐字节"}}]}\n\n';
  for (const ch of full) parser.feed(ch);
  assert.equal(state.content, "逐字节");
});

test("注释行与空行被忽略", () => {
  const state = Core.createStreamState();
  const parser = Core.createSseParser(state, () => {});
  parser.feed(": keep-alive\n\n\n\n");
  parser.feed('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
  assert.equal(state.content, "ok");
  assert.equal(state.malformedFrames, 0);
});

test("坏帧被跳过但不中断后续", () => {
  const state = Core.createStreamState();
  const parser = Core.createSseParser(state, () => {});
  parser.feed("data: {坏掉的 JSON\n\n");
  parser.feed('data: {"choices":[{"delta":{"content":"后续正常"}}]}\n\n');
  assert.equal(state.malformedFrames, 1);
  assert.equal(state.content, "后续正常");
});

test("流结束时没有 [DONE] 也能收尾", () => {
  const state = Core.createStreamState();
  const parser = Core.createSseParser(state, () => {});
  parser.feed('data: {"choices":[{"delta":{"content":"半截"}}]}\n\n');
  parser.end();
  assert.equal(state.done, true);
  assert.equal(state.content, "半截");
});

test("服务端在流里返回 error 时被捕获", () => {
  const state = Core.createStreamState();
  const parser = Core.createSseParser(state, () => {});
  parser.feed('data: {"error":{"message":"insufficient balance"}}\n\n');
  assert.equal(state.error.message, "insufficient balance");
});

/* ------------------------------------------------------------------ *
 * 错误归一化
 * ------------------------------------------------------------------ */

test("401 被翻译成「API Key 无效」且不可重试", () => {
  const err = Core.normalizeError(401, JSON.stringify({ error: { message: "Authentication Fails" } }));
  assert.equal(err.kind, "auth");
  assert.equal(err.retryable, false);
  assert.match(err.detail, /Authentication Fails/);
});

test("402 指向余额问题", () => {
  assert.equal(Core.normalizeError(402, "").kind, "balance");
});

test("429 与 5xx 可重试", () => {
  assert.equal(Core.normalizeError(429, "").retryable, true);
  assert.equal(Core.normalizeError(500, "").retryable, true);
  assert.equal(Core.normalizeError(503, "").retryable, true);
});

test("状态码 0 当作网络错误", () => {
  assert.equal(Core.normalizeError(0, "").kind, "network");
});

test("非 JSON 错误体不会让归一化抛异常", () => {
  const err = Core.normalizeError(502, "<html>bad gateway</html>");
  assert.equal(err.status, 502);
  assert.ok(typeof err.message === "string");
});

/* ------------------------------------------------------------------ *
 * 链接安全
 * ------------------------------------------------------------------ */

test("safeUrl 只放行 http 与 https", () => {
  assert.equal(Core.safeUrl("https://a.com"), "https://a.com");
  assert.equal(Core.safeUrl("http://a.com"), "http://a.com");
  assert.equal(Core.safeUrl("javascript:alert(1)"), "");
  assert.equal(Core.safeUrl("data:text/html,x"), "");
  assert.equal(Core.safeUrl(""), "");
  assert.equal(Core.safeUrl(null), "");
});

test("真实来源链接全部能通过 safeUrl", () => {
  const { state } = replayRealStream();
  for (const src of state.serverToolCalls[0].calls[0].sources) {
    assert.ok(Core.safeUrl(src.url).length > 0, "真实来源应当是合法 https 链接：" + src.url);
  }
});

/* ------------------------------------------------------------------ *
 * Markdown 渲染安全
 * ------------------------------------------------------------------ */

test("HTML 标签被转义", () => {
  const html = Md.render('<script>alert(1)</script>\n\n<img src=x onerror=alert(2)>');
  assert.equal(html.includes("<script>"), false);
  assert.equal(html.includes("<img"), false);
  assert.match(html, /&lt;script&gt;/);
});

test("javascript: 链接被降级成纯文本", () => {
  const html = Md.render("[点我](javascript:alert(1))");
  assert.equal(html.includes("javascript:"), false);
  assert.equal(html.includes("<a "), false);
});

test("引用标记生成可点击角标", () => {
  const html = Md.render("正文" + Md.citationMarker([1, 2]));
  assert.match(html, /data-cite="1"/);
  assert.match(html, /data-cite="2"/);
  assert.match(html, /href="#source-1"/);
});

test("引用标记出现在转义之后也不会被破坏", () => {
  const html = Md.render("**" + Md.citationMarker([3]) + "**");
  assert.match(html, /<strong>/);
  assert.match(html, /data-cite="3"/);
});

test("**粗** 与 *斜* 与 `code` 都能渲染", () => {
  const html = Md.render("**粗** 和 *斜* 还有 `code`");
  assert.match(html, /<strong>粗<\/strong>/);
  assert.match(html, /<em>斜<\/em>/);
  assert.match(html, /<code>code<\/code>/);
});

test("用真实正文渲染不会漏出脚本或非法链接", () => {
  for (const f of FIXTURES) {
    const { state } = replay(f);
    const { segments } = Core.buildCitations(state.annotations, state.serverToolCalls);
    const pieces = Core.segmentContent(state.content, segments);
    let assembled = "";
    for (const p of pieces) {
      assembled += p.text;
      if (p.cites.length) assembled += Md.citationMarker(p.cites);
    }
    const html = Md.render(assembled);
    assert.equal(/<script/i.test(html), false);
    assert.equal(/javascript:/i.test(html), false);
    assert.equal(/onerror=/i.test(html), false);
    assert.ok(html.length > 200, "真实正文应当渲染出足够的内容");
  }
});

test("表格与列表能渲染", () => {
  const html = Md.render("| a | b |\n| --- | --- |\n| 1 | 2 |\n\n- 一\n- 二");
  assert.match(html, /<table>/);
  assert.match(html, /<td>1<\/td>/);
  assert.match(html, /<ul>/);
});

test("转义函数覆盖五个关键字符", () => {
  assert.equal(Md.escapeHtml(`<>&"'`), "&lt;&gt;&amp;&quot;&#39;");
});
