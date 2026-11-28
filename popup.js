/* DeepSeek 搜索 —— 弹窗逻辑
 *
 * 弹窗只负责收集问题并打开搜索页；真正的请求在搜索页里发，
 * 这样即使弹窗关掉，流式回答也不会断。
 */
"use strict";

(function () {
  var Settings = globalThis.DeepSeekSettings;

  if (!Settings) {
    document.body.textContent = "扩展脚本加载失败，请重新加载扩展。";
    return;
  }

  var $ = function (id) {
    return document.getElementById(id);
  };

  var el = {
    form: $("quick-form"),
    input: $("quick-input"),
    btn: $("quick-btn"),
    badge: $("key-badge"),
    hint: $("hint"),
    optionsBtn: $("options-btn"),
    fullBtn: $("full-btn")
  };

  function openSearch(query) {
    var url = chrome.runtime.getURL("search.html") + "?q=" + encodeURIComponent(query || "");
    chrome.tabs.create({ url: url });
    window.close();
  }

  Settings.load()
    .then(function (s) {
      if (s.apiKey && String(s.apiKey).trim()) {
        el.badge.textContent = "Key 已配置";
        el.badge.className = "badge is-ok";
        el.hint.textContent = "也可以直接在地址栏输入 ds 再按 Tab 搜索。";
        el.input.focus();
      } else {
        el.badge.textContent = "未配置 Key";
        el.badge.className = "badge is-warn";
        el.hint.textContent = "先去设置里填一个 API Key 才能搜索。";
        el.hint.className = "popup-hint is-warn";
      }
    })
    .catch(function () {
      el.badge.textContent = "读取失败";
      el.badge.className = "badge is-warn";
    });

  el.form.addEventListener("submit", function (e) {
    e.preventDefault();
    var q = el.input.value.trim();
    if (!q) return;
    openSearch(q);
  });

  el.input.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      el.form.requestSubmit();
    }
  });

  el.optionsBtn.addEventListener("click", function () {
    chrome.runtime.openOptionsPage();
    window.close();
  });

  el.fullBtn.addEventListener("click", function () {
    var q = el.input.value.trim();
    var url = chrome.runtime.getURL("search.html") + (q ? "?q=" + encodeURIComponent(q) : "");
    chrome.tabs.create({ url: url });
    window.close();
  });
})();
