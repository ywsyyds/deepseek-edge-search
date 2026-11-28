// 验证 CORS：扩展页面（chrome-extension://<id>）能否直连 api.deepseek.com。
// 这是整个方案能否成立的前提——如果预检不通过，浏览器会拦掉请求。
//
// 用法：node tools/check-cors.mjs "<API Key>"

const key = process.argv[2];
if (!key) {
  console.error("缺少 API Key");
  process.exit(2);
}

const EXT_ID = "gbohfhbnkcflhfjjnddjabjegiekgjme";
const ORIGIN = "chrome-extension://" + EXT_ID;
const URL_ = "https://api.deepseek.com/chat/completions";

function dump(label, headers) {
  console.log(label);
  let found = false;
  for (const [k, v] of headers.entries()) {
    if (k.startsWith("access-control") || k === "vary" || k === "content-type") {
      console.log("    " + k + ": " + v);
      found = true;
    }
  }
  if (!found) console.log("    （没有任何 access-control-* 头）");
}

async function main() {
  console.log("模拟来源：" + ORIGIN);
  console.log("");

  // 1. 预检
  console.log("[1] OPTIONS 预检");
  const opt = await fetch(URL_, {
    method: "OPTIONS",
    headers: {
      Origin: ORIGIN,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type,authorization",
    },
  });
  console.log("    状态：" + opt.status);
  dump("    响应头：", opt.headers);
  const optAcao = opt.headers.get("access-control-allow-origin");
  const optAcah = opt.headers.get("access-control-allow-headers");
  console.log("");

  // 2. 真实 POST
  console.log("[2] POST 实际请求");
  const post = await fetch(URL_, {
    method: "POST",
    headers: {
      Origin: ORIGIN,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Authorization: "Bearer " + key,
    },
    body: JSON.stringify({
      model: "deepseek-flash",
      messages: [{ role: "user", content: "只回答两个字：收到" }],
      stream: true,
      max_tokens: 16,
    }),
  });
  console.log("    状态：" + post.status);
  dump("    响应头：", post.headers);
  const acao = post.headers.get("access-control-allow-origin");
  const acac = post.headers.get("access-control-allow-credentials");

  let snippet = "";
  if (post.body) {
    const reader = post.body.getReader();
    const dec = new TextDecoder();
    const { value } = await reader.read();
    snippet = dec.decode(value || new Uint8Array());
    reader.cancel().catch(() => {});
  }
  console.log("    首块内容：" + JSON.stringify(snippet.slice(0, 160)));
  console.log("");

  // 3. 结论
  console.log("[结论]");
  const acaoOk = acao === "*" || acao === ORIGIN;
  if (acaoOk) {
    console.log("  ✓ Access-Control-Allow-Origin 允许扩展来源（" + acao + "）");
  } else if (!acao) {
    console.log("  ✗ 响应里没有 Access-Control-Allow-Origin");
    console.log("    浏览器会拦掉扩展页面的跨域请求。");
  } else {
    console.log("  ✗ Access-Control-Allow-Origin 是 " + acao + "，不匹配扩展来源");
  }

  if (optAcao) {
    console.log("  ✓ 预检通过（" + optAcao + "）");
  } else {
    console.log("  ! 预检没有返回 ACAO，但真实请求里有（部分服务端如此）");
  }
  if (optAcah) console.log("    Allow-Headers: " + optAcah);
  if (acac) console.log("    Allow-Credentials: " + acac);

  console.log("");
  console.log("说明：这里测的是服务端响应头。浏览器实际放行与否还取决于扩展 manifest 的");
  console.log("host_permissions；MV3 下扩展页面请求 host_permissions 内的域名会绕过 CORS，");
  console.log("但看得到 ACAO 头能说明服务端本身也愿意接受这个来源。");
}

main().catch((e) => {
  console.error("请求失败：" + e.message);
  process.exit(1);
});
