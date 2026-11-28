/* DeepSeek 搜索 —— 设置的读写
 *
 * 所有设置放在 chrome.storage.local（不同步到云端，Key 不离开本机）。
 * 依赖 chrome.storage，因此在 Node 里测试时请注入一个假的 chrome。
 *
 * 挂到 globalThis.DeepSeekSettings。
 */
(function (root) {
  "use strict";

  var DEFAULTS = {
    apiKey: "",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-flash",
    thinking: true,
    readUrl: true,
    safetyLevel: "high"
  };

  var ALL_KEYS = Object.keys(DEFAULTS);

  function storageArea() {
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) {
      throw new Error("chrome.storage.local 不可用");
    }
    return chrome.storage.local;
  }

  /** 读出全部设置，缺失的用默认值补齐，并去掉不是设置项的残留键。 */
  function load() {
    return new Promise(function (resolve, reject) {
      storageArea().get(ALL_KEYS, function (items) {
        var err = typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.lastError;
        if (err) {
          reject(new Error(err.message || String(err)));
          return;
        }
        var merged = {};
        for (var i = 0; i < ALL_KEYS.length; i++) {
          var key = ALL_KEYS[i];
          merged[key] = items && items[key] !== undefined ? items[key] : DEFAULTS[key];
        }
        resolve(merged);
      });
    });
  }

  /** 只写入传入的字段，其余保持不变。 */
  function save(patch) {
    return new Promise(function (resolve, reject) {
      var clean = {};
      for (var i = 0; i < ALL_KEYS.length; i++) {
        var key = ALL_KEYS[i];
        if (patch && Object.prototype.hasOwnProperty.call(patch, key)) clean[key] = patch[key];
      }
      storageArea().set(clean, function () {
        var err = typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.lastError;
        if (err) {
          reject(new Error(err.message || String(err)));
          return;
        }
        resolve();
      });
    });
  }

  function clear() {
    return new Promise(function (resolve, reject) {
      storageArea().remove(ALL_KEYS, function () {
        var err = typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.lastError;
        if (err) {
          reject(new Error(err.message || String(err)));
          return;
        }
        resolve();
      });
    });
  }

  /** 「测试连接」用的最小请求：一问一答，不联网、不流式。 */
  function testConnection(settings) {
    var base = String((settings && settings.baseUrl) || DEFAULTS.baseUrl).trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(base)) base = DEFAULTS.baseUrl;
    var started = Date.now();
    return fetch(base + "/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + String((settings && settings.apiKey) || "").trim()
      },
      body: JSON.stringify({
        model: (settings && settings.model) || DEFAULTS.model,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 16,
        stream: false
      })
    }).then(function (res) {
      var elapsed = Date.now() - started;
      return res.text().then(function (bodyText) {
        if (!res.ok) {
          var parsed = null;
          try {
            parsed = JSON.parse(bodyText);
          } catch (e) {
            parsed = null;
          }
          return {
            ok: false,
            status: res.status,
            elapsed: elapsed,
            detail: parsed && parsed.error ? String(parsed.error.message || parsed.error) : bodyText.slice(0, 200)
          };
        }
        return { ok: true, status: res.status, elapsed: elapsed, detail: "" };
      });
    });
  }

  var api = {
    DEFAULTS: DEFAULTS,
    ALL_KEYS: ALL_KEYS,
    load: load,
    save: save,
    clear: clear,
    testConnection: testConnection
  };

  root.DeepSeekSettings = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
