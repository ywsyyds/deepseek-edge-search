# DeepSeek 搜索 · Edge 扩展

把 Address Bar 变成 DeepSeek 联网搜索的入口。输入一个查询，得到：

- 顶部一份 **AI 摘要**（流式生成，带引用角标）
- 下方一份 **搜索结果列表**（标题、网址、摘要、站点、日期）

形态是搜索引擎，不是聊天窗口。每次搜索都是一次独立检索，没有对话历史。

---

## 它是什么，不是什么

**是**：一个直接调用 DeepSeek 官方联网搜索接口的浏览器扩展。搜索一次，得到一份带来源的答案和一份网页结果清单。

**不是**：
- 不是 DeepSeek 官方产品，非官方扩展
- 不建自己的索引，不做网页爬虫
- 不是聊天室：没有多轮对话、没有上下文记忆
- 不联网搜索时不产生任何网络请求（除了你主动搜索）

---

## 安装（约 1 分钟）

1. 打开 Edge，地址栏输入 `edge://extensions`
2. 打开左下角的 **开发人员模式**
3. 点 **加载解压缩的扩展**，选择本文件夹（`deepseek-search`）
4. 安装后会自动打开设置页

---

## 配置 API Key

1. 打开 <https://platform.deepseek.com/api_keys> 创建一个 Key
2. 在设置页把它粘进 **API Key** 输入框，点 **保存**
3. 点 **测试连接**，看到「连接成功，用时 xxx 毫秒」就配好了

如果测试失败：
| 提示 | 原因 |
| --- | --- |
| API Key 无效（401） | Key 复制错了，或者带了多余空格 |
| 余额不足（402） | 去 platform.deepseek.com 充值 |
| 请求太频繁（429） | 等一下再试 |
| 连不上 | 检查网络，或自定义接口地址是否可访问 |

---

## 怎么当搜索引擎用

> **先说清楚**：Edge 的搜索引擎列表（`edge://settings/searchEngines`）只接受
> **http / https** 地址，**不接受 `chrome-extension://` 开头的地址**。
> 你在「添加搜索引擎」对话框里填扩展地址，一定会被拒绝并提示「网站格式不正确」。
> 这是浏览器的限制，不是配置错了。所以「设为默认搜索引擎」这条路走不通。

### 方式一：地址栏关键字（推荐，零配置）

1. 地址栏输入 `ds`
2. 按 **Tab**（或空格）——地址栏会变成「搜索 DeepSeek」
3. 输入问题，回车

这是最接近「像百度那样用」的方式，不需要任何设置。

### 方式二：右键搜索选中文字

任意网页选中文字 → 右键 → **用 DeepSeek 搜索「…」**。

### 方式三：把搜索页装成应用

打开搜索页 → 地址栏右侧「…」→ 应用 → 安装此站点为应用。
之后从任务栏一键打开，输入框自动聚焦。

### 如果你一定要「默认搜索引擎」

那需要一个 **https 中转页**：你自己部署一个页面，接收 `?q=` 参数后跳转到
`chrome-extension://<扩展ID>/search.html?q=...`，再把这个 https 地址填进 Edge。
设置页里能复制到扩展搜索页地址，作为中转页的跳转目标。

这条路要自己维护一个域名，**大多数人不需要**——`ds` + `Tab` 已经等于默认搜索引擎的体验。

---

## 界面说明

| 区域 | 作用 |
| --- | --- |
| 顶部搜索框 | 换查询词，回车重新搜 |
| **AI 摘要** | DeepSeek 联网检索后生成的答案，可折叠 |
| 深度搜索过程 | 模型的推理过程，默认折叠，展开可看它怎么想 |
| 引用角标 `[1]` | 点一下会滚到下方对应的结果条目并高亮 |
| **相关结果** | 模型实际检索到的网页，被摘要引用的排在最前并带序号 |
| 重试 / 重新生成 | 用同一个查询重新搜一次 |
| 复制摘要 | 把摘要正文复制到剪贴板 |

**关于结果排序**：被摘要引用的结果固定排在最前面，编号 `1..N` 与正文角标一一对应；
其余检索到的结果排在「其余检索结果」分隔线之后。这样点 `[1]` 一定跳到第 1 条。

---

## 设置项

| 项 | 说明 |
| --- | --- |
| 模型 | `DeepSeek Flash`（快、便宜）或 `DeepSeek V4 Pro`（复杂问题更强） |
| 深度搜索 | 开启后模型先推理再检索，更慢但更扎实 |
| 允许读取网页正文 | 让模型打开结果页读全文，答案更准，更耗时 |
| 内容安全等级 | 低 / 中 / 高（默认高） |
| 接口地址 | 默认 `https://api.deepseek.com`，一般不用改 |

---

## 隐私

- API Key 存在 `chrome.storage.local`，**不上传、不同步、不写日志**
- 只有你按下搜索时，查询词才会发给你配置的接口地址
- 不收集浏览记录，没有第三方统计
- 每次搜索的费用由你自己的 DeepSeek 账户承担
- 自定义接口地址时，Key 会被发到那个地址，请只填你信任的服务

---

## 开发者

### 目录结构

```
deepseek-search/
├── manifest.json          MV3 清单（key 固定扩展 ID）
├── background.js          service worker：omnibox、右键菜单、安装初始化
├── search.html/.css/.js   搜索页（结果页主体）
├── options.html/.css/.js  设置页
├── popup.html/.css/.js    工具栏弹窗
├── lib/
│   ├── deepseek.js        纯逻辑：请求构造、SSE 解析、引用区间、错误归一化
│   ├── markdown.js        安全 markdown 渲染（先转义再解析）
│   └── storage.js         设置读写 + 测试连接
├── icons/                 16/48/128 PNG（脚本生成）
├── tools/
│   ├── make-key.mjs       生成 manifest key 与扩展 ID
│   ├── make-icons.mjs     用 Node 内置 zlib 画图标
│   ├── check-integrity.mjs  静态一致性审计
│   ├── smoke-edge.mjs     无头 Edge 加载冒烟
│   ├── live-edge.mjs      真实 API 端到端（需 Key）
│   ├── capture-frames.mjs 抓真实响应落成 fixture
│   ├── check-cors.mjs     验证扩展源能否直连接口
│   ├── describe-fixture.mjs 打印真实帧结构指纹
│   └── shot.mjs           截图
└── tests/
    ├── core.test.mjs      46 个单元测试
    └── fixtures/          真实录制的响应（已脱敏）
```

### 三条自检命令

```bash
node --test "tests/*.test.mjs"          # 单元测试（用真实录制数据）
node tools/check-integrity.mjs          # manifest / HTML / DOM id / CSP 一致性
node tools/smoke-edge.mjs               # 无头 Edge 加载扩展
```

需要真实 API 的验证：

```bash
node tools/live-edge.mjs "<你的 Key>"   # 真实搜索 + 摘要 + 结果 + 角标跳转
```

### 关键技术事实（都是实测得到的，不是猜的）

1. **DeepSeek 没有独立的搜索端点**。联网搜索是 `POST /chat/completions` 上的服务端工具：
   ```json
   "tools": [{"type": "deepseek_web_search"}, {"type": "deepseek_read_url"}]
   ```
2. **`annotations` 与 `server_tool_calls` 只在最后一帧出现**，不是逐帧推送。
3. **`annotations` 是按字符区间标注的**，没有 `[1]` 这种文本角标：
   ```json
   {"type":"url_citation","url_citation":{"url":"...","title":"...","start_index":0,"end_index":120}}
   ```
   区间连续铺满正文，同一区间可挂多个来源。索引按 UTF-16 码元（`String.slice`）。
4. **来源的富元数据在 `server_tool_calls[].calls[].sources[]` 里**，不在 annotations 里：
   `{url, title, snippet, site_name, site_icon, published_at}`。
5. **`server_tool_calls` 要原样回传**才能复用上一轮搜索上下文（本扩展是单轮搜索，不需要）。
6. **服务端 CORS 精确回显 `chrome-extension://<id>`**，`Allow-Headers` 含 `authorization`。实测通过。
7. **没有 `server_tool_event`** 这种实时进度事件，所以界面上不做虚假的搜索进度动画。

改这些逻辑之前，先看 `tests/fixtures/real-stream.json` 和 `tests/core.test.mjs`。

---

## 排错

| 现象 | 处理 |
| --- | --- |
| 页面白屏 | 到 `edge://extensions` 点扩展的「重新加载」，再看控制台 |
| 一直提示先填 Key | 设置页保存后刷新搜索页 |
| 搜索转圈很久 | 联网搜索本身要 10–40 秒，深度搜索更久，属正常 |
| 结果列表是空的 | 有些查询模型只给摘要不给来源，界面会提示 |
| 扩展 ID 变了 | 重新到设置页复制搜索引擎 URL，更新 Edge 里的那条记录 |

---

## 免责声明

非官方扩展。调用的是 DeepSeek 官方公开 API，费用与配额由你的账户承担，请遵守
[DeepSeek 服务条款](https://platform.deepseek.com/)。
