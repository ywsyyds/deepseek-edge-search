/* DeepSeek 搜索 —— 纯逻辑核心
 *
 * 这里只做与界面无关的计算：构造请求体、解析 SSE、整理引用、归一化错误。
 * 不引用 chrome / document / window / fetch，因此可以在 Node 里直接加载测试。
 * 挂到 globalThis.DeepSeekCore。
 *
 * 本文件的结构依据是 tests/fixtures/real-stream.json —— 一次真实联网搜索的
 * 原始响应，不是按文档猜的。关键事实：
 *
 *   1. 帧格式是标准的 OpenAI chat.completion.chunk，delta 里可能有
 *      role / content / reasoning_content / annotations / server_tool_calls / title
 *   2. annotations 与 server_tool_calls 只在「最后一帧」出现，不是逐帧推送
 *   3. 没有 server_tool_event 这种进度事件，所以界面上不能假装有实时搜索进度
 *   4. annotations 里每条是 {type:"url_citation", url_citation:{url,title,
 *      start_index,end_index}}，用它标记正文中哪一段由哪个来源支撑
 *   5. 正文里没有 [1] 这种角标文本，引用位置完全靠 start_index/end_index
 *   6. 来源的富元数据（snippet / site_icon / published_at / site_name）
 *      在 server_tool_calls[].calls[].sources[] 里，不在 annotations 里
 */
(function (root) {
  "use strict";

  var DEFAULT_BASE_URL = "https://api.deepseek.com";
  var CHAT_PATH = "/chat/completions";

  /**
   * 搜索引擎必须带这段系统提示。
   *
   * 为什么需要（实测结论，不是猜的）：不带的时候，像 "deepseek" 这种
   * 短查询会被模型当成闲聊或自我介绍，1.9 秒直接吐出内部知识，
   * tool_search=0、annotations=0，界面上就是「没有结果」。
   * 带上之后同样的查询会触发 6 次检索、11.5 秒、27 条引用区间。
   *
   * 措辞要注意：明确身份（搜索引擎）、明确顺序（先检索后作答）、
   * 明确禁止（不要仅凭内部知识）。
   */
  var SEARCH_SYSTEM_PROMPT =
    "你是一个搜索引擎，不是聊天助手。用户输入的是搜索关键词或问题。" +
    "你必须先调用 deepseek_web_search 联网检索，再基于检索到的网页内容作答。" +
    "不要仅凭内部知识回答，即使你认为自己已经知道答案；也不要向用户做自我介绍或寒暄。" +
    "如果查询只是一个词或短语，把它当作搜索关键词来处理。" +
    "回答要客观、信息密度高，并在正文里标注引用来源。";

  var MODELS = [
    { id: "deepseek-flash", label: "DeepSeek Flash" },
    { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro" }
  ];

  function normalizeBaseUrl(raw) {
    var s = String(raw == null ? "" : raw).trim();
    if (!s) return DEFAULT_BASE_URL;
    s = s.replace(/\/+$/, "");
    // 只接受 http/https，避免把 Key 发到 file: 或 javascript: 之类的协议上
    if (!/^https?:\/\//i.test(s)) return DEFAULT_BASE_URL;
    return s;
  }

  function chatEndpoint(baseUrl) {
    return normalizeBaseUrl(baseUrl) + CHAT_PATH;
  }

  /* ------------------------------------------------------------------ *
   * 请求体
   * ------------------------------------------------------------------ */

  /**
   * 构造一次搜索请求。
   *
   * server_tool_calls 必须在下一轮原样回传：模型靠它复用上一轮的搜索上下文，
   * 不回传等于每轮重新搜一遍。（真实响应里它是嵌套结构，
   * 所以回传时必须把整个数组原样带上，不能拍平或改写。）
   */
  function buildRequest(opts) {
    var o = opts || {};
    var messages = [];
    var history = o.history || [];

    // 系统提示固定在最前面。它是「这是搜索引擎」的唯一保障，
    // 去掉之后短查询会退化成闲聊（有实测数据支撑，见文件顶部的说明）。
    messages.push({ role: "system", content: SEARCH_SYSTEM_PROMPT });

    for (var i = 0; i < history.length; i++) {
      var turn = history[i];
      messages.push({ role: "user", content: String(turn.query == null ? "" : turn.query) });

      var assistant = {
        role: "assistant",
        content: String(turn.answer == null ? "" : turn.answer)
      };
      if (Array.isArray(turn.serverToolCalls) && turn.serverToolCalls.length > 0) {
        assistant.server_tool_calls = turn.serverToolCalls;
      }
      messages.push(assistant);
    }

    messages.push({ role: "user", content: String(o.query == null ? "" : o.query) });

    var tools = [{ type: "deepseek_web_search" }];
    if (o.readUrl !== false) tools.push({ type: "deepseek_read_url" });

    var level = String(o.safetyLevel || "high");
    if (level !== "low" && level !== "medium" && level !== "high") level = "high";

    var body = {
      model: o.model || MODELS[0].id,
      messages: messages,
      tools: tools,
      safety_check: { level: level },
      title: { enabled: true },
      stream: true,
      stream_options: { include_usage: true }
    };

    if (o.thinking) body.thinking = { type: "enabled" };

    return { url: chatEndpoint(o.baseUrl), body: body };
  }

  /* ------------------------------------------------------------------ *
   * 流式状态
   * ------------------------------------------------------------------ */

  function createStreamState() {
    return {
      content: "",
      reasoning: "",
      annotations: [],
      serverToolCalls: [],
      title: null,
      usage: null,
      refusal: null,
      finishReason: null,
      done: false,
      error: null,
      malformedFrames: 0
    };
  }

  var FRAME_SEP = /\r?\n\r?\n/;

  function handleFrame(frameText, state, emit) {
    var lines = frameText.split(/\r?\n/);
    var dataLines = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line) continue;
      if (line.charAt(0) === ":") continue; // SSE 注释 / 心跳
      if (line.slice(0, 5) !== "data:") continue;
      var payload = line.slice(5);
      if (payload.charAt(0) === " ") payload = payload.slice(1);
      dataLines.push(payload);
    }
    if (dataLines.length === 0) return;

    var data = dataLines.join("\n");
    if (data === "[DONE]") {
      if (!state.done) {
        state.done = true;
        emit({ type: "done" });
      }
      return;
    }

    var chunk;
    try {
      chunk = JSON.parse(data);
    } catch (e) {
      // 单帧坏掉不该让整次搜索失败，记一笔继续往下读
      state.malformedFrames += 1;
      emit({ type: "malformed", raw: data.slice(0, 200) });
      return;
    }
    ingestChunk(chunk, state, emit);
  }

  function ingestChunk(chunk, state, emit) {
    if (!chunk || typeof chunk !== "object") return;

    if (chunk.error) {
      state.error = chunk.error;
      emit({ type: "error", error: chunk.error });
      return;
    }

    if (chunk.usage) state.usage = chunk.usage;

    var choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    for (var c = 0; c < choices.length; c++) {
      var choice = choices[c] || {};
      var delta = choice.delta || {};

      if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
        state.reasoning += delta.reasoning_content;
        emit({ type: "reasoning", text: delta.reasoning_content });
      }
      if (typeof delta.content === "string" && delta.content) {
        state.content += delta.content;
        emit({ type: "content", text: delta.content });
      }
      if (choice.finish_reason) state.finishReason = choice.finish_reason;

      // 真实响应里这些字段都在 delta 上；message / choice / 顶层 只是兼容性兜底
      var bags = [delta, choice.message, choice, chunk];
      for (var b = 0; b < bags.length; b++) {
        var bag = bags[b];
        if (!bag || typeof bag !== "object") continue;

        if (Array.isArray(bag.annotations) && bag.annotations.length > 0) {
          state.annotations = bag.annotations;
          emit({ type: "annotations", items: bag.annotations });
        }
        if (Array.isArray(bag.server_tool_calls) && bag.server_tool_calls.length > 0) {
          state.serverToolCalls = bag.server_tool_calls;
          emit({ type: "server_tool_calls", items: bag.server_tool_calls });
        }
        if (bag.refusal && !state.refusal) {
          state.refusal = bag.refusal;
          emit({ type: "refusal", refusal: bag.refusal });
        }
        if (bag.title && !state.title) {
          state.title = typeof bag.title === "string" ? bag.title : state.title;
        }
      }
    }
  }

  /**
   * 增量 SSE 解析器。chunk 边界可能切在任意位置（包括一帧中间、
   * 甚至 "\r\n" 的两个字符之间），所以必须缓冲到出现空行为止。
   */
  function createSseParser(state, emit) {
    var buffer = "";

    function feed(text) {
      buffer += String(text == null ? "" : text);
      var m;
      while ((m = FRAME_SEP.exec(buffer)) !== null) {
        var frame = buffer.slice(0, m.index);
        buffer = buffer.slice(m.index + m[0].length);
        handleFrame(frame, state, emit);
      }
    }

    function end() {
      var rest = buffer.trim();
      buffer = "";
      if (rest) handleFrame(rest, state, emit);
      if (!state.done) {
        state.done = true;
        emit({ type: "done" });
      }
    }

    return { feed: feed, end: end };
  }

  /* ------------------------------------------------------------------ *
   * 引用
   *
   * 这里的字段名全部来自真实响应，改动前请先看 tests/fixtures/real-stream.json。
   * ------------------------------------------------------------------ */

  /** 来源链接只放行 http / https。 */
  function safeUrl(raw) {
    var s = String(raw == null ? "" : raw).trim();
    if (!s) return "";
    if (!/^https?:\/\//i.test(s)) return "";
    return s;
  }

  /**
   * 把 server_tool_calls 里的来源拍成一个「搜索结果列表」。
   *
   * 这才是搜索引擎的本体：模型这一轮实际检索到的网页，按首次出现顺序排列、
   * 按 URL 去重。界面上的结果列表与正文里的引用角标共用这一套编号，
   * 所以角标 [3] 一定对应用户看到的第 3 条结果。
   *
   * @returns {Array<{index,url,title,snippet,siteName,siteIcon,pageAge}>}
   */
  function listSources(serverToolCalls) {
    var out = [];
    var seen = {};
    var list = Array.isArray(serverToolCalls) ? serverToolCalls : [];

    for (var i = 0; i < list.length; i++) {
      var group = list[i];
      if (!group || !Array.isArray(group.calls)) continue;

      for (var j = 0; j < group.calls.length; j++) {
        var call = group.calls[j];
        if (!call || !Array.isArray(call.sources)) continue;

        for (var k = 0; k < call.sources.length; k++) {
          var src = call.sources[k];
          if (!src) continue;
          var url = safeUrl(src.url);
          if (!url) continue;
          if (seen[url]) continue; // 同一条结果在多个搜索里出现时只保留一次
          seen[url] = true;
          out.push({
            index: out.length + 1,
            url: url,
            title: String(src.title || url),
            snippet: String(src.snippet || ""),
            siteName: String(src.site_name || ""),
            siteIcon: safeUrl(src.site_icon),
            pageAge: String(src.published_at || "")
          });
        }
      }
    }

    return out;
  }

  /**
   * 解析引用，并排定角标编号。
   *
   * 真实 annotations 是连续的字符区间，每条标记「正文的这一段来自哪个链接」：
   *   { type:"url_citation",
   *     url_citation:{ url, title, start_index, end_index } }
   *
   * 编号规则（重要）：
   *   角标必须从 1 开始连续，而且 [n] 要能跳到结果列表的第 n 条。
   *   所以不能直接拿「检索到的顺序」当编号——模型可能只引用了 39 条结果里的
   *   第 31 条，那样角标会是 [31]，用户点了还得往下翻。
   *
   *   做法：正文里真正引用到网页排前面（按首次引用顺序编号 1..N），
   *   其余检索到但没被引用的接在后面（编号 N+1..）。
   *   这样角标永远是 1,2,3… 连续的，且前 N 条结果就是被引用的那些。
   *
   * @returns {{sources:Array, segments:Array, citedCount:number}}
   */
  function buildCitations(annotations, serverToolCalls) {
    var all = listSources(serverToolCalls);
    var byUrl = {};
    for (var i = 0; i < all.length; i++) byUrl[all[i].url] = all[i];

    var list = Array.isArray(annotations) ? annotations : [];

    // 第一遍：按首次引用顺序，给正文里出现过的网页定编号
    var citedOrder = [];
    var citedIndexOf = {};
    var rawRanges = [];

    for (var a = 0; a < list.length; a++) {
      var item = list[a];
      if (!item) continue;
      var cite = item.url_citation || item;
      var url = safeUrl(cite.url);
      if (!url) continue;
      var start = Number(cite.start_index);
      var end = Number(cite.end_index);
      if (!isFinite(start) || !isFinite(end) || end <= start) continue;

      if (citedIndexOf[url] === undefined) {
        citedIndexOf[url] = citedOrder.length + 1;
        citedOrder.push(url);
      }
      rawRanges.push({ start: start, end: end, url: url, title: String(cite.title || "") });
    }

    // 第二遍：组装结果列表。被引用的在前，其余接后
    var sources = [];
    var used = {};

    for (var c = 0; c < citedOrder.length; c++) {
      var u = citedOrder[c];
      var known = byUrl[u];
      used[u] = true;
      sources.push({
        index: c + 1,
        url: u,
        title: known ? known.title : (rawRanges.filter(function (r) { return r.url === u; })[0] || {}).title || u,
        snippet: known ? known.snippet : "",
        siteName: known ? known.siteName : "",
        siteIcon: known ? known.siteIcon : "",
        pageAge: known ? known.pageAge : "",
        cited: true
      });
    }

    for (var d = 0; d < all.length; d++) {
      var s = all[d];
      if (used[s.url]) continue;
      s.index = sources.length + 1;
      s.cited = false;
      sources.push(s);
    }

    rawRanges.sort(function (x, y) {
      return x.start - y.start || x.end - y.end;
    });

    // 同一 (start,end) 的多个来源合并成一段，角标并排
    var segments = [];
    for (var r = 0; r < rawRanges.length; r++) {
      var rg = rawRanges[r];
      var n = citedIndexOf[rg.url];
      var last = segments.length > 0 ? segments[segments.length - 1] : null;
      if (last && last.start === rg.start && last.end === rg.end) {
        if (last.cites.indexOf(n) === -1) last.cites.push(n);
      } else {
        segments.push({ start: rg.start, end: rg.end, cites: [n] });
      }
    }

    return { sources: sources, segments: segments, citedCount: citedOrder.length };
  }

  /** 从 server_tool_calls 里取出这一轮实际用过的搜索词。 */
  function collectSearchQueries(serverToolCalls) {
    var out = [];
    var seen = {};
    var list = Array.isArray(serverToolCalls) ? serverToolCalls : [];

    for (var i = 0; i < list.length; i++) {
      var group = list[i];
      if (!group || !Array.isArray(group.calls)) continue;
      for (var j = 0; j < group.calls.length; j++) {
        var call = group.calls[j];
        var action = call && call.action;
        if (!action || !Array.isArray(action.queries)) continue;
        for (var k = 0; k < action.queries.length; k++) {
          var q = String(action.queries[k] || "").trim();
          if (q && !seen[q]) {
            seen[q] = true;
            out.push(q);
          }
        }
      }
    }

    return out;
  }

  /**
   * 把正文按引用区间切开，产出「文本 + 角标」的序列，供渲染层直接拼装。
   *
   * 注意：索引越界时宁可放弃引用也不能抛错——正文和区间来自两个字段，
   * 极端情况下（比如内容被截断）它们对不齐。
   *
   * @returns {Array<{text:string, cites:number[]}>}
   */
  function segmentContent(content, segments) {
    var text = String(content == null ? "" : content);
    var out = [];
    var segs = Array.isArray(segments) ? segments : [];

    if (segs.length === 0) {
      if (text) out.push({ text: text, cites: [] });
      return out;
    }

    var cursor = 0;
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i];
      var start = Math.max(0, Math.min(s.start, text.length));
      var end = Math.max(start, Math.min(s.end, text.length));

      if (start > cursor) {
        out.push({ text: text.slice(cursor, start), cites: [] });
      }
      if (end > start) {
        out.push({ text: text.slice(start, end), cites: s.cites || [] });
      }
      cursor = Math.max(cursor, end);
    }

    if (cursor < text.length) {
      out.push({ text: text.slice(cursor), cites: [] });
    }

    return out;
  }

  /* ------------------------------------------------------------------ *
   * 错误
   * ------------------------------------------------------------------ */

  function normalizeError(status, bodyText, extra) {
    var detail = "";
    try {
      var parsed = JSON.parse(String(bodyText || ""));
      if (parsed && parsed.error) {
        detail = String(parsed.error.message || parsed.error || "");
      } else if (parsed && parsed.message) {
        detail = String(parsed.message);
      }
    } catch (e) {
      detail = String(bodyText || "").slice(0, 300);
    }

    var byStatus = {
      400: { kind: "bad_request", title: "请求被拒绝", message: "接口认为这次请求有问题。可能是模型名不被支持，或自定义接口地址不对。" },
      401: { kind: "auth", title: "API Key 无效", message: "DeepSeek 没有接受这个 Key。请到设置页重新填写，注意不要带上多余的空格。" },
      402: { kind: "balance", title: "余额不足", message: "账户余额不足以完成这次请求。到 platform.deepseek.com 充值后再试。" },
      403: { kind: "forbidden", title: "没有权限", message: "这个 Key 没有调用该模型的权限。" },
      404: { kind: "not_found", title: "接口地址不存在", message: "自定义接口地址可能写错了，正常应为 https://api.deepseek.com。" },
      422: { kind: "bad_request", title: "请求参数不合法", message: "接口拒绝了这次请求的参数。" },
      429: { kind: "rate_limit", title: "请求太频繁", message: "触发了限流。等几秒再试，或降低连续搜索的频率。" },
      500: { kind: "server", title: "服务端出错", message: "DeepSeek 服务器返回了错误，通常稍等重试即可。" },
      502: { kind: "server", title: "服务端出错", message: "上游网关异常，稍后重试。" },
      503: { kind: "server", title: "服务繁忙", message: "服务暂时不可用，稍后重试。" },
      504: { kind: "timeout", title: "服务端超时", message: "这次请求超时了，重试一次通常就好。" }
    };

    var base = byStatus[status];
    var error = extra && extra.error;
    if (error && typeof error === "object" && error.message) {
      detail = String(error.message);
    }

    if (!base) {
      base = status === 0
        ? { kind: "network", title: "连不上 DeepSeek", message: "检查网络连接，或确认自定义接口地址可以访问。" }
        : { kind: "unknown", title: "请求失败", message: "接口返回了 HTTP " + status + "。" };
    }

    return {
      kind: base.kind,
      status: status,
      title: base.title,
      message: base.message,
      detail: detail,
      retryable: base.kind === "rate_limit" || base.kind === "server" || base.kind === "timeout" || base.kind === "network"
    };
  }

  function refusalError(refusal) {
    return {
      kind: "refusal",
      status: 200,
      title: "这次问题被拒绝了",
      message: "模型拒绝回答这个问题。换个说法或换个问题再试。",
      detail: typeof refusal === "string" ? refusal : JSON.stringify(refusal || ""),
      retryable: false
    };
  }

  var api = {
    DEFAULT_BASE_URL: DEFAULT_BASE_URL,
    SEARCH_SYSTEM_PROMPT: SEARCH_SYSTEM_PROMPT,
    MODELS: MODELS,
    normalizeBaseUrl: normalizeBaseUrl,
    chatEndpoint: chatEndpoint,
    buildRequest: buildRequest,
    createStreamState: createStreamState,
    createSseParser: createSseParser,
    ingestChunk: ingestChunk,
    listSources: listSources,
    buildCitations: buildCitations,
    segmentContent: segmentContent,
    collectSearchQueries: collectSearchQueries,
    safeUrl: safeUrl,
    normalizeError: normalizeError,
    refusalError: refusalError
  };

  root.DeepSeekCore = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
