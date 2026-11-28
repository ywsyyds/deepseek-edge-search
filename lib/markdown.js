/* DeepSeek 搜索 —— Markdown 渲染（安全优先）
 *
 * 模型输出属于不可信内容，所以流程严格是：
 *   1. 先整体 HTML 转义
 *   2. 在转义后的文本上识别受支持的 markdown 子集
 *   3. 生成的标签全部由本文件写死，没有任何用户可控的属性名
 * 不引入第三方库，也不需要构建步骤。
 *
 * 挂到 globalThis.DeepSeekMarkdown。
 */
(function (root) {
  "use strict";

  var ESCAPE_MAP = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  };

  function escapeHtml(text) {
    return String(text == null ? "" : text).replace(/[&<>"']/g, function (ch) {
      return ESCAPE_MAP[ch];
    });
  }

  /** 链接只放行 http/https。已经过 HTML 转义，这里只看协议前缀。 */
  function safeHref(raw) {
    var s = String(raw == null ? "" : raw).trim();
    if (!/^https?:\/\//i.test(s)) return "";
    return s;
  }

  /* 引用角标用不可见的哨兵字符标记，渲染时再换成 HTML。
     为什么不用 [1] 这种文本形式：真实响应里正文根本没有这种标记，
     引用位置只由 annotations 的 start_index/end_index 给出。
     哨兵用 \u0000 包住，markdown 的各种行内规则都不会吃掉它。 */
  var CITE_OPEN = "\u0000CITE:";
  var CITE_CLOSE = "\u0000";

  /** 生成一个分段结束处的引用标记。 */
  function citationMarker(numbers) {
    var list = (numbers || []).join(",");
    return CITE_OPEN + list + CITE_CLOSE;
  }

  function renderCitationMarker(numbers) {
    var out = "";
    for (var i = 0; i < numbers.length; i++) {
      var n = numbers[i];
      out +=
        '<a class="citation" href="#source-' +
        n +
        '" data-cite="' +
        n +
        '" title="查看第 ' +
        n +
        ' 个来源">' +
        n +
        "</a>";
    }
    return out;
  }

  /**
   * 行内元素。输入必须是「已转义」的文本。
   * 顺序很重要：先处理代码，避免代码里的星号被当成强调。
   */
  function renderInline(text, ctx) {
    var placeholders = [];

    function stash(html) {
      placeholders.push(html);
      return "\u0001" + (placeholders.length - 1) + "\u0001";
    }

    var out = text;

    // 引用角标：区间分段时插入的哨兵，先摘出来占位，避免被后续规则破坏
    out = out.replace(/\u0000CITE:([\d,]*)\u0000/g, function (_m, nums) {
      var numbers = String(nums)
        .split(",")
        .filter(function (x) {
          return x !== "";
        })
        .map(function (x) {
          return parseInt(x, 10);
        })
        .filter(function (n) {
          return n > 0;
        });
      return stash(renderCitationMarker(numbers));
    });

    // 行内代码
    out = out.replace(/`([^`\n]+)`/g, function (_m, code) {
      return stash("<code>" + code + "</code>");
    });

    // 链接 [文字](地址)
    out = out.replace(/\[([^\]\n]*)\]\(([^)\s]+)\)/g, function (_m, label, href) {
      var safe = safeHref(href);
      if (!safe) return label;
      return stash(
        '<a href="' + safe + '" target="_blank" rel="noopener noreferrer nofollow">' + label + "</a>"
      );
    });

    // 粗体 / 斜体（允许 **_混排** 这类简单嵌套）
    out = out.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
    out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    out = out.replace(/(^|[^_])_([^_\n]+)_(?!_)/g, "$1<em>$2</em>");

    // 还原占位符
    out = out.replace(/\u0001(\d+)\u0001/g, function (_m, i) {
      return placeholders[parseInt(i, 10)];
    });

    return out;
  }

  function isTableSeparator(line) {
    return /^\s*\|?[\s:-]*\|[\s:|-]*\|?\s*$/.test(line) && line.indexOf("-") !== -1;
  }

  function splitTableRow(line) {
    var s = line.trim();
    if (s.charAt(0) === "|") s = s.slice(1);
    if (s.charAt(s.length - 1) === "|") s = s.slice(0, -1);
    return s.split("|").map(function (c) {
      return c.trim();
    });
  }

  /**
   * 渲染 markdown 子集。支持：标题、段落、粗体、斜体、行内代码、代码块、
   * 无序列表、有序列表、引用、分隔线、表格、引用角标。
   *
   * @param {string} src 原始文本（未转义）
   * @param {{citationCount?:number}} ctx
   * @returns {string} 安全的 HTML
   */
  function render(src, ctx) {
    var context = ctx || {};
    var text = String(src == null ? "" : src).replace(/\r\n?/g, "\n");
    var lines = text.split("\n");
    var html = [];
    var i = 0;
    var listBuffer = null; // {type:'ul'|'ol', items:[]}
    var paraBuffer = [];

    function flushList() {
      if (!listBuffer) return;
      html.push("<" + listBuffer.type + ">");
      for (var k = 0; k < listBuffer.items.length; k++) {
        html.push("<li>" + renderInline(escapeHtml(listBuffer.items[k]), context) + "</li>");
      }
      html.push("</" + listBuffer.type + ">");
      listBuffer = null;
    }

    function flushPara() {
      if (paraBuffer.length === 0) return;
      html.push("<p>" + renderInline(escapeHtml(paraBuffer.join("\n")).replace(/\n/g, "<br>"), context) + "</p>");
      paraBuffer = [];
    }

    while (i < lines.length) {
      var raw = lines[i];

      // 代码块
      var fence = /^\s*```([\w+-]*)\s*$/.exec(raw);
      if (fence) {
        flushList();
        flushPara();
        var lang = fence[1] || "";
        var code = [];
        i += 1;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
          code.push(lines[i]);
          i += 1;
        }
        i += 1; // 跳过结束的 ```
        var cls = lang ? ' class="language-' + escapeHtml(lang) + '"' : "";
        html.push("<pre><code" + cls + ">" + escapeHtml(code.join("\n")) + "</code></pre>");
        continue;
      }

      // 空行
      if (/^\s*$/.test(raw)) {
        flushList();
        flushPara();
        i += 1;
        continue;
      }

      // 分隔线
      if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(raw)) {
        flushList();
        flushPara();
        html.push("<hr>");
        i += 1;
        continue;
      }

      // 标题
      var heading = /^\s*(#{1,6})\s+(.*)$/.exec(raw);
      if (heading) {
        flushList();
        flushPara();
        var level = heading[1].length;
        html.push(
          "<h" + level + ">" + renderInline(escapeHtml(heading[2].trim()), context) + "</h" + level + ">"
        );
        i += 1;
        continue;
      }

      // 表格：当前行含 | 且下一行是分隔行
      if (raw.indexOf("|") !== -1 && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        flushList();
        flushPara();
        var headers = splitTableRow(raw);
        i += 2;
        var rows = [];
        while (i < lines.length && lines[i].indexOf("|") !== -1 && !/^\s*$/.test(lines[i])) {
          rows.push(splitTableRow(lines[i]));
          i += 1;
        }
        var t = ["<table><thead><tr>"];
        for (var h = 0; h < headers.length; h++) {
          t.push("<th>" + renderInline(escapeHtml(headers[h]), context) + "</th>");
        }
        t.push("</tr></thead><tbody>");
        for (var r = 0; r < rows.length; r++) {
          t.push("<tr>");
          for (var c = 0; c < headers.length; c++) {
            t.push("<td>" + renderInline(escapeHtml(rows[r][c] || ""), context) + "</td>");
          }
          t.push("</tr>");
        }
        t.push("</tbody></table>");
        html.push(t.join(""));
        continue;
      }

      // 引用
      var quote = /^\s*>\s?(.*)$/.exec(raw);
      if (quote) {
        flushList();
        flushPara();
        var quoteLines = [quote[1]];
        i += 1;
        while (i < lines.length) {
          var q2 = /^\s*>\s?(.*)$/.exec(lines[i]);
          if (!q2) break;
          quoteLines.push(q2[1]);
          i += 1;
        }
        html.push(
          "<blockquote>" +
            renderInline(escapeHtml(quoteLines.join("\n")).replace(/\n/g, "<br>"), context) +
            "</blockquote>"
        );
        continue;
      }

      // 无序列表
      var ul = /^\s*[-*+]\s+(.*)$/.exec(raw);
      if (ul) {
        flushPara();
        if (!listBuffer || listBuffer.type !== "ul") {
          flushList();
          listBuffer = { type: "ul", items: [] };
        }
        listBuffer.items.push(ul[1]);
        i += 1;
        continue;
      }

      // 有序列表
      var ol = /^\s*\d+[.)]\s+(.*)$/.exec(raw);
      if (ol) {
        flushPara();
        if (!listBuffer || listBuffer.type !== "ol") {
          flushList();
          listBuffer = { type: "ol", items: [] };
        }
        listBuffer.items.push(ol[1]);
        i += 1;
        continue;
      }

      // 普通段落行
      flushList();
      paraBuffer.push(raw);
      i += 1;
    }

    flushList();
    flushPara();

    return html.join("\n");
  }

  var api = { escapeHtml: escapeHtml, safeHref: safeHref, render: render, renderInline: renderInline, citationMarker: citationMarker };
  root.DeepSeekMarkdown = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
