/* DeepSeek 搜索 —— 搜索页逻辑
 *
 * 形态是搜索引擎，不是聊天室：
 *   输入一个查询 → 顶部 AI 摘要 + 下方结果列表 → 结束。
 * 没有对话历史、没有追问框、没有多轮上下文。
 * 每次搜索都是一次独立检索，刷新即重来。
 */
"use strict";

(function () {
  var Core = globalThis.DeepSeekCore;
  var Md = globalThis.DeepSeekMarkdown;
  var Settings = globalThis.DeepSeekSettings;

  if (!Core || !Md || !Settings) {
    document.body.textContent = "扩展脚本加载失败，请重新加载扩展。";
    return;
  }

  var $ = function (id) {
    return document.getElementById(id);
  };

  var el = {
    queryForm: $("query-form"),
    queryInput: $("query-input"),
    askBtn: $("ask-btn"),
    settingsBtn: $("settings-btn"),

    toolbar: $("toolbar"),
    resultCount: $("result-count"),
    thinkingToggle: $("thinking-toggle"),
    modelSelect: $("model-select"),

    noKeyCard: $("no-key-card"),
    openOptionsBtn: $("open-options-btn"),
    emptyState: $("empty-state"),
    heroForm: $("hero-form"),
    heroInput: $("hero-input"),

    resultArea: $("result-area"),
    currentQuestion: $("current-question"),

    summary: $("summary"),
    summaryHead: $("summary-head"),
    summaryLabel: $("summary-label"),
    summaryMeta: $("summary-meta"),
    summaryBody: $("summary-body"),

    thinkingPanel: $("thinking-panel"),
    thinkingToggleBtn: $("thinking-toggle-btn"),
    thinkingLabel: $("thinking-label"),
    thinkingMeta: $("thinking-meta"),
    thinkingBody: $("thinking-body"),

    answer: $("answer"),

    errorBox: $("error-box"),
    errorTitle: $("error-title"),
    errorMessage: $("error-message"),
    errorDetailWrap: $("error-detail-wrap"),
    errorDetail: $("error-detail"),
    retryBtn: $("retry-btn"),

    summaryActions: $("summary-actions"),
    copyBtn: $("copy-btn"),
    regenBtn: $("regen-btn"),
    usageNote: $("usage-note"),

    results: $("results"),
    resultsList: $("results-list"),

    statusLine: $("status-line"),
    status: $("status")
  };

  var settings = null;
  var controller = null;

  /** 当前这次搜索的结果。 */
  var current = {
    query: "",
    answer: "",
    sources: [],
    segments: [],
    searchQueries: [],
    startedAt: 0,
    summaryOpen: true,
    thinkingOpen: false
  };

  var renderQueued = false;

  /* ------------------------------ 工具 ------------------------------ */

  function setStatus(text) {
    el.status.textContent = text;
  }

  function show(node, visible) {
    if (node) node.hidden = !visible;
  }

  function formatDuration(ms) {
    if (ms < 1000) return ms + " 毫秒";
    var s = ms / 1000;
    if (s < 60) return s.toFixed(1) + " 秒";
    return Math.floor(s / 60) + " 分 " + Math.round(s % 60) + " 秒";
  }

  function hostOf(url) {
    try {
      return new URL(url).hostname.replace(/^www\./, "");
    } catch (e) {
      return "";
    }
  }

  /** published_at 是 ISO 时间，显示成 2026-10-16。 */
  function formatDate(raw) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(raw || ""));
    return m ? m[1] + "-" + m[2] + "-" + m[3] : "";
  }

  /* ------------------------------ 初始化 ------------------------------ */

  function fillModels(selected) {
    el.modelSelect.textContent = "";
    for (var i = 0; i < Core.MODELS.length; i++) {
      var m = Core.MODELS[i];
      var opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.label;
      el.modelSelect.appendChild(opt);
    }
    var known = Core.MODELS.some(function (m) {
      return m.id === selected;
    });
    if (selected && !known) {
      var extra = document.createElement("option");
      extra.value = selected;
      extra.textContent = selected;
      el.modelSelect.appendChild(extra);
    }
    el.modelSelect.value = selected || Core.MODELS[0].id;
  }

  function applySettings(s) {
    settings = s;
    fillModels(s.model);
    el.thinkingToggle.checked = !!s.thinking;
    var hasKey = !!(s.apiKey && String(s.apiKey).trim());
    show(el.noKeyCard, !hasKey);
    if (!hasKey) show(el.emptyState, false);
  }

  function init() {
    var params = new URLSearchParams(location.search);
    var q = (params.get("q") || "").trim();

    Settings.load()
      .then(function (s) {
        applySettings(s);

        el.modelSelect.addEventListener("change", function () {
          Settings.save({ model: el.modelSelect.value }).catch(function () {});
        });
        el.thinkingToggle.addEventListener("change", function () {
          Settings.save({ thinking: el.thinkingToggle.checked }).catch(function () {});
        });

        if (q) {
          el.queryInput.value = q;
          el.heroInput.value = q;
          if (s.apiKey && String(s.apiKey).trim()) startSearch(q);
        }
      })
      .catch(function (err) {
        showError({
          title: "读不到设置",
          message: "扩展的本地存储不可用，试着重新加载扩展。",
          detail: String((err && err.message) || err),
          retryable: false
        });
      });
  }

  /* ------------------------------ 渲染 ------------------------------ */

  function renderAnswer(final) {
    var text = current.answer;
    if (!text.trim()) {
      el.answer.innerHTML = "";
      return;
    }

    // 引用按字符区间定位：把正文切成段，每段末尾挂角标。
    // 流式阶段还没有 annotations（只在最后一帧出现），先按纯文本渲染。
    if (current.segments.length === 0) {
      el.answer.innerHTML = Md.render(text, {});
    } else {
      var pieces = Core.segmentContent(text, current.segments);
      var assembled = "";
      for (var i = 0; i < pieces.length; i++) {
        assembled += pieces[i].text;
        if (pieces[i].cites.length > 0) assembled += Md.citationMarker(pieces[i].cites);
      }
      el.answer.innerHTML = Md.render(assembled, {});
    }

    if (!final) {
      var doc = document.scrollingElement || document.documentElement;
      if (doc.scrollHeight - doc.scrollTop - doc.clientHeight < 140) {
        doc.scrollTop = doc.scrollHeight;
      }
    }
  }

  function queueRender(final) {
    if (final) {
      renderQueued = false;
      renderAnswer(true);
      return;
    }
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(function () {
      renderQueued = false;
      renderAnswer(false);
    });
  }

  /** 结果列表：搜索引擎的主体。被摘要引用过的排在前面并标出序号。 */
  function renderResults() {
    el.resultsList.textContent = "";

    if (current.sources.length === 0) {
      show(el.results, false);
      return;
    }
    show(el.results, true);

    var cited = current.sources.filter(function (s) {
      return s.cited;
    });
    var others = current.sources.filter(function (s) {
      return !s.cited;
    });

    el.resultCount.textContent =
      "找到 " + current.sources.length + " 条结果" +
      (cited.length > 0 ? "，摘要引用了其中 " + cited.length + " 条" : "");

    function appendResult(src) {
      var li = document.createElement("li");
      li.className = "result" + (src.cited ? " is-cited" : "");
      li.id = "source-" + src.index;

      // 站点行：序号 + 图标 + 站点名 + 网址 + 时间
      var meta = document.createElement("div");
      meta.className = "result-meta";

      if (src.cited) {
        var num = document.createElement("span");
        num.className = "result-num";
        num.textContent = String(src.index);
        meta.appendChild(num);
      }

      if (src.siteIcon) {
        var icon = document.createElement("img");
        icon.className = "result-icon";
        icon.src = src.siteIcon;
        icon.alt = "";
        icon.loading = "lazy";
        icon.referrerPolicy = "no-referrer";
        icon.addEventListener("error", function () {
          if (icon.parentNode) icon.parentNode.removeChild(icon);
        });
        meta.appendChild(icon);
      }

      var site = document.createElement("span");
      site.className = "result-site";
      site.textContent = src.siteName || hostOf(src.url);
      meta.appendChild(site);

      var urlText = document.createElement("span");
      urlText.className = "result-url";
      urlText.textContent = src.url;
      meta.appendChild(urlText);

      var date = formatDate(src.pageAge);
      if (date) {
        var dateEl = document.createElement("span");
        dateEl.className = "result-date";
        dateEl.textContent = date;
        meta.appendChild(dateEl);
      }

      li.appendChild(meta);

      var link = document.createElement("a");
      link.className = "result-title";
      link.textContent = src.title;
      var href = Core.safeUrl(src.url);
      if (href) {
        link.href = href;
        link.target = "_blank";
        link.rel = "noopener noreferrer nofollow";
      }
      li.appendChild(link);

      if (src.snippet) {
        var snippet = document.createElement("p");
        snippet.className = "result-snippet";
        snippet.textContent = src.snippet;
        li.appendChild(snippet);
      }

      el.resultsList.appendChild(li);
    }

    for (var i = 0; i < cited.length; i++) appendResult(cited[i]);

    if (others.length > 0) {
      var divider = document.createElement("li");
      divider.className = "results-divider";
      divider.textContent = "其余检索结果";
      el.resultsList.appendChild(divider);
      for (var j = 0; j < others.length; j++) appendResult(others[j]);
    }
  }

  function showError(err) {
    el.errorTitle.textContent = err.title || "出错了";
    el.errorMessage.textContent = err.message || "";
    if (err.detail) {
      el.errorDetail.textContent = String(err.detail).slice(0, 1500);
      show(el.errorDetailWrap, true);
    } else {
      show(el.errorDetailWrap, false);
    }
    show(el.errorBox, true);
  }

  function clearError() {
    show(el.errorBox, false);
    el.errorDetail.textContent = "";
  }

  function setBusy(busy) {
    el.answer.setAttribute("aria-busy", busy ? "true" : "false");
    el.answer.classList.toggle("is-streaming", busy);
    el.askBtn.disabled = busy;
    el.queryInput.disabled = busy;
  }

  /* ------------------------------ 搜索 ------------------------------ */

  function startSearch(query) {
    var q = String(query || "").trim();
    if (!q) return;

    if (controller) controller.abort();

    var ac = new AbortController();
    controller = ac;

    current = {
      query: q,
      answer: "",
      sources: [],
      segments: [],
      searchQueries: [],
      startedAt: Date.now(),
      summaryOpen: true,
      thinkingOpen: false
    };

    // 地址栏里同步反映当前查询，方便复制/分享/前进后退
    try {
      var u = new URL(location.href);
      u.searchParams.set("q", q);
      history.replaceState(null, "", u.toString());
    } catch (e) {
      /* 忽略 */
    }
    document.title = q + " - DeepSeek 搜索";

    el.queryInput.value = q;
    el.currentQuestion.textContent = q;
    show(el.emptyState, false);
    show(el.resultArea, true);
    show(el.toolbar, true);
    show(el.summary, true);
    show(el.results, false);
    show(el.summaryActions, false);
    show(el.statusLine, false);
    show(el.thinkingPanel, false);
    show(el.thinkingBody, false);
    clearError();

    el.summaryBody.hidden = false;
    el.summaryHead.setAttribute("aria-expanded", "true");
    el.summaryLabel.textContent = "AI 摘要";
    el.summaryMeta.textContent = "";
    el.thinkingBody.textContent = "";
    el.thinkingLabel.textContent = "深度搜索过程";
    el.thinkingMeta.textContent = "";
    el.thinkingToggleBtn.setAttribute("aria-expanded", "false");
    el.answer.innerHTML = "";
    el.usageNote.textContent = "";
    el.resultCount.textContent = "";

    setBusy(true);
    setStatus("正在搜索：" + q);

    var state = Core.createStreamState();

    var parser = Core.createSseParser(state, function (evt) {
      if (evt.type === "reasoning") {
        show(el.thinkingPanel, true);
        el.thinkingBody.textContent = state.reasoning;
        el.thinkingMeta.textContent = state.reasoning.length + " 字";
        if (!el.thinkingBody.hidden) {
          var body = el.thinkingBody;
          body.scrollTop = body.scrollHeight;
        }
        return;
      }
      if (evt.type === "content") {
        current.answer = state.content;
        queueRender(false);
        return;
      }
      // annotations / server_tool_calls 只在最后一帧，收尾时统一处理
    });

    var req;
    try {
      req = Core.buildRequest({
        query: q,
        history: [],
        model: settings.model,
        thinking: settings.thinking,
        baseUrl: settings.baseUrl,
        readUrl: settings.readUrl,
        safetyLevel: settings.safetyLevel
      });
    } catch (e) {
      finishWithError({
        title: "请求构造失败",
        message: "检查设置页里的模型与接口地址。",
        detail: String((e && e.message) || e),
        retryable: false
      });
      return;
    }

    fetch(req.url, {
      method: "POST",
      signal: ac.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Authorization: "Bearer " + String(settings.apiKey || "").trim()
      },
      body: JSON.stringify(req.body)
    })
      .then(function (res) {
        if (!res.ok) {
          return res.text().then(function (body) {
            throw { __http: Core.normalizeError(res.status, body, null) };
          });
        }
        if (!res.body) {
          throw {
            __http: {
              title: "浏览器不支持流式读取",
              message: "当前浏览器的 fetch 响应没有可读流。",
              detail: "",
              retryable: false
            }
          };
        }

        var reader = res.body.getReader();
        var decoder = new TextDecoder("utf-8");

        function pump() {
          return reader.read().then(function (r) {
            if (r.done) {
              parser.end();
              return null;
            }
            parser.feed(decoder.decode(r.value, { stream: true }));
            return pump();
          });
        }

        return pump().then(function () {
          finishWithState(state, false);
        });
      })
      .catch(function (err) {
        if (err && err.name === "AbortError") {
          // 用户又发起了新搜索，这次作废即可
          return;
        }
        if (err && err.__http) {
          finishWithError(err.__http);
          return;
        }
        finishWithError({
          title: "请求中断",
          message: "连接 DeepSeek 的过程中断开了。检查网络后重试。",
          detail: String((err && err.message) || err || ""),
          retryable: true
        });
      });
  }

  function finishWithState(state, aborted) {
    setBusy(false);
    controller = null;

    var elapsed = Date.now() - current.startedAt;

    // 收尾：这里才拿得到 annotations 与 server_tool_calls
    var citations = Core.buildCitations(state.annotations, state.serverToolCalls);
    current.sources = citations.sources;
    current.segments = citations.segments;
    current.searchQueries = Core.collectSearchQueries(state.serverToolCalls);
    current.answer = state.content;

    // 思考面板
    if (state.reasoning) {
      show(el.thinkingPanel, true);
      el.thinkingMeta.textContent = state.reasoning.length + " 字 · " + formatDuration(elapsed);
      el.thinkingBody.textContent = state.reasoning;
    } else {
      show(el.thinkingPanel, false);
    }

    renderResults();
    queueRender(true);

    var wordCount = current.answer.replace(/\s/g, "").length;
    el.summaryMeta.textContent = wordCount > 0 ? wordCount + " 字 · " + formatDuration(elapsed) : "";

    // 状态行：检索词
    var bits = [];
    if (current.searchQueries.length > 0) {
      bits.push("检索词：" + current.searchQueries.join("、"));
    }
    if (state.usage && state.usage.total_tokens != null) {
      bits.push(state.usage.total_tokens + " tokens");
    }
    if (state.usage && state.usage.server_tool_use && state.usage.server_tool_use.tool_search) {
      bits.push("搜索 " + state.usage.server_tool_use.tool_search + " 次");
    }
    el.usageNote.textContent = bits.join(" · ");

    if (state.refusal) {
      showError(Core.refusalError(state.refusal));
    }

    var hasAnswer = current.answer.trim().length > 0;
    show(el.summaryActions, hasAnswer);

    if (!hasAnswer && !state.refusal) {
      showError({
        title: "没有拿到结果",
        message: aborted
          ? "搜索被中断了。"
          : "接口返回成功但没有正文。可能是问题被过滤了，换个问法试试。",
        detail: state.finishReason ? "finish_reason: " + state.finishReason : "",
        retryable: true
      });
    }

    if (hasAnswer && current.sources.length === 0) {
      // 没有任何来源 = 模型没真正联网检索（常见于短查询被当成闲聊）。
      // 不能只说「没有来源」就完事，得告诉用户发生了什么、能怎么办。
      var didSearch = state.usage && state.usage.server_tool_use && state.usage.server_tool_use.tool_search > 0;
      show(el.statusLine, true);
      if (didSearch) {
        el.statusLine.textContent =
          "这次检索执行了，但模型没有列出可引用的网页。换个更具体的问法通常能拿到来源。";
      } else {
        el.statusLine.textContent =
          "模型这次没有联网检索，直接用了自己的知识回答（查询太短时容易这样）。" +
          "把问题写具体些，比如「deepseek 是什么公司」而不是「deepseek」，再搜一次。";
      }
    } else {
      show(el.statusLine, false);
    }

    el.summaryLabel.textContent = "AI 摘要";
    setStatus(hasAnswer ? "搜索完成" : "没有得到结果");
  }

  function finishWithError(err) {
    setBusy(false);
    controller = null;
    showError(err);
    el.summaryLabel.textContent = "AI 摘要";
    setStatus(err.title || "出错了");
  }

  /* ------------------------------ 交互 ------------------------------ */

  function submitFrom(input) {
    var q = input.value.trim();
    if (!q) return;
    if (!settings || !String(settings.apiKey || "").trim()) {
      show(el.noKeyCard, true);
      show(el.emptyState, false);
      return;
    }
    startSearch(q);
  }

  el.queryForm.addEventListener("submit", function (e) {
    e.preventDefault();
    submitFrom(el.queryInput);
  });

  el.heroForm.addEventListener("submit", function (e) {
    e.preventDefault();
    submitFrom(el.heroInput);
  });

  el.settingsBtn.addEventListener("click", function () {
    if (chrome.runtime && chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
    else window.open("options.html", "_blank");
  });

  el.openOptionsBtn.addEventListener("click", function () {
    if (chrome.runtime && chrome.runtime.openOptionsPage) chrome.runtime.openOptionsPage();
    else window.open("options.html", "_blank");
  });

  // 摘要折叠
  el.summaryHead.addEventListener("click", function () {
    current.summaryOpen = !current.summaryOpen;
    el.summaryBody.hidden = !current.summaryOpen;
    el.summaryHead.setAttribute("aria-expanded", current.summaryOpen ? "true" : "false");
  });

  // 深度搜索过程折叠
  el.thinkingToggleBtn.addEventListener("click", function () {
    current.thinkingOpen = !current.thinkingOpen;
    el.thinkingBody.hidden = !current.thinkingOpen;
    el.thinkingToggleBtn.setAttribute("aria-expanded", current.thinkingOpen ? "true" : "false");
  });

  el.retryBtn.addEventListener("click", function () {
    clearError();
    startSearch(current.query);
  });

  el.regenBtn.addEventListener("click", function () {
    clearError();
    startSearch(current.query);
  });

  el.copyBtn.addEventListener("click", function () {
    if (!current.answer) return;
    var done = function () {
      el.copyBtn.textContent = "已复制";
      setTimeout(function () {
        el.copyBtn.textContent = "复制摘要";
      }, 1400);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(current.answer).then(done, function () {
        el.copyBtn.textContent = "复制失败";
      });
    } else {
      el.copyBtn.textContent = "复制失败";
    }
  });

  // 点摘要里的角标 → 滚到对应结果并高亮
  el.answer.addEventListener("click", function (e) {
    var target = e.target;
    while (target && target !== el.answer) {
      if (target.classList && target.classList.contains("citation")) {
        e.preventDefault();
        var n = target.getAttribute("data-cite");
        var item = document.getElementById("source-" + n);
        if (item) {
          item.scrollIntoView({ behavior: "smooth", block: "center" });
          item.classList.add("is-target");
          setTimeout(function () {
            item.classList.remove("is-target");
          }, 1800);
        }
        return;
      }
      target = target.parentNode;
    }
  });

  // 设置页改了就跟着变
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== "local") return;
      Settings.load()
        .then(function (s) {
          var wasKeyless = !settings || !settings.apiKey;
          applySettings(s);
          if (wasKeyless && s.apiKey) {
            var q = (new URLSearchParams(location.search).get("q") || "").trim();
            if (q) startSearch(q);
          }
        })
        .catch(function () {});
    });
  }

  init();
})();
