/* DeepSeek 搜索 —— service worker
 *
 * 只做三件事：装好时写默认设置、管 omnibox 关键字、加右键菜单。
 * 长连接的流式请求不放在这里：MV3 的 service worker 会空闲回收，
 * 流式请求一律在扩展页面（search.html）里发起。
 */
"use strict";

const SEARCH_PAGE = "search.html";

/** 打开搜索页。用当前窗口的新标签，避免打断用户正在看的东西。 */
function openSearch(query) {
  const url = chrome.runtime.getURL(SEARCH_PAGE) + "?q=" + encodeURIComponent(query || "");
  chrome.tabs.create({ url: url });
}

chrome.runtime.onInstalled.addListener(function (details) {
  // 首次安装时补齐默认设置，避免页面读到 undefined
  if (details.reason === "install" || details.reason === "update") {
    chrome.storage.local.get(["apiKey"], function (items) {
      if (!items || items.apiKey === undefined) {
        chrome.storage.local.set({ apiKey: "" }, function () {
          if (chrome.runtime.lastError) {
            console.warn("写入默认设置失败：", chrome.runtime.lastError.message);
          }
        });
      }
    });
  }

  if (details.reason === "install") {
    // 首次安装直接打开设置页，让人先填 Key，否则第一次搜索只会看到引导
    chrome.runtime.openOptionsPage();
  }

  // 右键菜单：用选中文字搜索。先清掉旧的，避免更新后重复
  chrome.contextMenus.removeAll(function () {
    chrome.contextMenus.create({
      id: "deepseek-search-selection",
      title: "用 DeepSeek 搜索「%s」",
      contexts: ["selection"]
    });
  });
});

chrome.contextMenus.onClicked.addListener(function (info) {
  if (info.menuItemId === "deepseek-search-selection" && info.selectionText) {
    openSearch(info.selectionText.trim());
  }
});

/* ------------------------------ omnibox ------------------------------ *
 *
 * 这是本扩展当「搜索引擎」用的主入口。
 * Edge 的搜索引擎列表不接受 chrome-extension:// 地址（只收 http/https），
 * 所以没法设成默认搜索引擎，omnibox 关键字是唯一可靠的地址栏入口。
 *
 * 用法：地址栏输入 ds → Tab（或空格）→ 打问题 → 回车。
 */

chrome.omnibox.setDefaultSuggestion({
  description: "用 DeepSeek 联网搜索「%s」"
});

chrome.omnibox.onInputChanged.addListener(function (text, suggest) {
  var q = String(text || "").trim();
  if (!q) {
    suggest([]);
    return;
  }
  // 首条 = 直接搜索；第二条给一个「追问式」的写法提示，帮用户知道能问完整问题
  suggest([
    {
      content: q,
      description: "搜索「<match>" + q + "</match>」— DeepSeek 联网检索并给出带来源的答案"
    },
    {
      content: q + " 最新进展 2026",
      description: "搜索「<match>" + q + " 最新进展 2026</match>」— 想找近期消息时用这个"
    }
  ]);
});

chrome.omnibox.onInputEntered.addListener(function (text) {
  var q = String(text || "").trim();
  if (q) openSearch(q);
});

/* --------------------------- 来自弹窗的消息 --------------------------- */

chrome.runtime.onMessage.addListener(function (message, _sender, sendResponse) {
  if (message && message.type === "open-search") {
    openSearch(message.query);
    sendResponse({ ok: true });
    return true;
  }
  if (message && message.type === "open-options") {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return true;
  }
  return false;
});
