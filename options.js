/* DeepSeek 搜索 —— 设置页逻辑 */
"use strict";

(function () {
  var Core = globalThis.DeepSeekCore;
  var Settings = globalThis.DeepSeekSettings;

  if (!Core || !Settings) {
    document.body.textContent = "扩展脚本加载失败，请重新加载扩展。";
    return;
  }

  var $ = function (id) {
    return document.getElementById(id);
  };

  var el = {
    apiKey: $("api-key"),
    toggleKeyBtn: $("toggle-key-btn"),
    keyState: $("key-state"),
    saveKeyBtn: $("save-key-btn"),
    testBtn: $("test-btn"),
    testResult: $("test-result"),

    modelSelect: $("model-select"),
    thinkingToggle: $("thinking-toggle"),
    readUrlToggle: $("read-url-toggle"),
    safetySelect: $("safety-select"),
    baseUrl: $("base-url"),

    engineUrl: $("engine-url"),
    copyEngineBtn: $("copy-engine-btn"),
    openSearchPageBtn: $("open-search-page-btn"),

    clearBtn: $("clear-btn")
  };

  var settings = null;

  function setTestResult(text, cls) {
    el.testResult.textContent = text;
    el.testResult.className = "test-result" + (cls ? " " + cls : "");
  }

  function maskKey(key) {
    var s = String(key || "");
    if (!s) return "";
    if (s.length <= 10) return s.slice(0, 2) + "••••";
    return s.slice(0, 6) + "••••••••" + s.slice(-4);
  }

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
      extra.textContent = selected + "（自定义）";
      el.modelSelect.appendChild(extra);
    }
    el.modelSelect.value = selected || Core.MODELS[0].id;
  }

  function describeKeyState(key) {
    if (!key) {
      el.keyState.textContent = "还没有配置 Key，搜索页会显示引导。";
      return;
    }
    el.keyState.textContent = "已保存：" + maskKey(key);
  }

  function apply(s) {
    settings = s;
    el.apiKey.value = s.apiKey || "";
    el.apiKey.type = "password";
    el.toggleKeyBtn.textContent = "显示";
    describeKeyState(s.apiKey);

    fillModels(s.model);
    el.thinkingToggle.checked = !!s.thinking;
    el.readUrlToggle.checked = !!s.readUrl;
    el.safetySelect.value = s.safetyLevel || "high";
    el.baseUrl.value = s.baseUrl || Core.DEFAULT_BASE_URL;
  }

  function engineUrl() {
    var id = "";
    try {
      id = chrome.runtime.id;
    } catch (e) {
      id = "";
    }
    if (!id) return "（拿不到扩展 ID，请重新加载扩展）";
    return "chrome-extension://" + id + "/search.html?q=%s";
  }

  /* ------------------------------ 加载 ------------------------------ */

  Settings.load()
    .then(function (s) {
      apply(s);
      el.engineUrl.value = engineUrl();
    })
    .catch(function (err) {
      setTestResult("读不到设置：" + (err && err.message ? err.message : err), "is-fail");
    });

  /* ------------------------------ 事件 ------------------------------ */

  el.toggleKeyBtn.addEventListener("click", function () {
    var showing = el.apiKey.type === "text";
    el.apiKey.type = showing ? "password" : "text";
    el.toggleKeyBtn.textContent = showing ? "显示" : "隐藏";
  });

  el.saveKeyBtn.addEventListener("click", function () {
    var key = el.apiKey.value.trim();
    setTestResult("正在保存…", "is-pending");
    Settings.save({ apiKey: key })
      .then(function () {
        describeKeyState(key);
        setTestResult(key ? "Key 已保存。" : "已清空 Key。", "is-ok");
      })
      .catch(function (err) {
        setTestResult("保存失败：" + (err && err.message ? err.message : err), "is-fail");
      });
  });

  el.testBtn.addEventListener("click", function () {
    var key = el.apiKey.value.trim();
    if (!key) {
      setTestResult("请先填入 API Key。", "is-fail");
      return;
    }
    setTestResult("正在连接 DeepSeek…", "is-pending");
    el.testBtn.disabled = true;

    Settings.testConnection({
      apiKey: key,
      baseUrl: el.baseUrl.value.trim(),
      model: el.modelSelect.value
    })
      .then(function (res) {
        if (res.ok) {
          setTestResult("连接成功，用时 " + res.elapsed + " 毫秒。", "is-ok");
        } else {
          var info = Core.normalizeError(res.status, "", {
            error: res.detail ? { message: res.detail } : null
          });
          setTestResult(info.title + "：" + (res.detail || info.message), "is-fail");
        }
      })
      .catch(function (err) {
        setTestResult("连不上：" + (err && err.message ? err.message : err), "is-fail");
      })
      .then(function () {
        el.testBtn.disabled = false;
      });
  });

  // 下面这些改动即时保存，不需要再点保存按钮
  el.modelSelect.addEventListener("change", function () {
    Settings.save({ model: el.modelSelect.value }).catch(function () {});
  });

  el.thinkingToggle.addEventListener("change", function () {
    Settings.save({ thinking: el.thinkingToggle.checked }).catch(function () {});
  });

  el.readUrlToggle.addEventListener("change", function () {
    Settings.save({ readUrl: el.readUrlToggle.checked }).catch(function () {});
  });

  el.safetySelect.addEventListener("change", function () {
    Settings.save({ safetyLevel: el.safetySelect.value }).catch(function () {});
  });

  el.baseUrl.addEventListener("change", function () {
    var url = Core.normalizeBaseUrl(el.baseUrl.value);
    el.baseUrl.value = url;
    Settings.save({ baseUrl: url }).catch(function () {});
  });

  el.copyEngineBtn.addEventListener("click", function () {
    var text = engineUrl();
    var done = function () {
      el.copyEngineBtn.textContent = "已复制";
      setTimeout(function () {
        el.copyEngineBtn.textContent = "复制";
      }, 1500);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, function () {
        el.copyEngineBtn.textContent = "复制失败";
      });
    } else {
      el.engineUrl.select();
      try {
        document.execCommand("copy");
        done();
      } catch (e) {
        el.copyEngineBtn.textContent = "复制失败";
      }
    }
  });

  el.openSearchPageBtn.addEventListener("click", function () {
    var url = chrome.runtime.getURL("search.html");
    if (chrome.tabs && chrome.tabs.create) {
      chrome.tabs.create({ url: url });
    } else {
      window.open(url, "_blank");
    }
  });

  el.clearBtn.addEventListener("click", function () {
    var ok = window.confirm("要清除本机保存的 API Key 和全部设置吗？这个操作不能撤销。");
    if (!ok) return;
    Settings.clear()
      .then(function () {
        Settings.load().then(apply);
        setTestResult("已清除全部设置。", "is-ok");
      })
      .catch(function (err) {
        setTestResult("清除失败：" + (err && err.message ? err.message : err), "is-fail");
      });
  });
})();
