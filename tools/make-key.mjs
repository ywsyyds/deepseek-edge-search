// 生成 manifest.json 里用的 "key"，以及由它推导出的扩展 ID。
//
// 用法：node tools/make-key.mjs
//
// 为什么要有 key：不写 key 时，扩展 ID 由安装路径哈希得出，换个文件夹就换 ID，
// 用户已经填进 Edge 的搜索引擎 URL 会失效。写上 key 之后 ID 固定，重装不变。
//
// 注意：换 key 就会换 ID，已经保存的搜索引擎 URL 会失效。没有特殊理由不要重新生成。

import { generateKeyPairSync, createHash } from "node:crypto";

const { publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const der = publicKey.export({ type: "spki", format: "der" });

// Chrome / Edge 的扩展 ID 算法：公钥 DER 的 SHA-256 取前 16 字节，
// 每个字节拆成两个 0-15 的数，各自映射到 a-p。
const hash = createHash("sha256").update(der).digest();
let id = "";
for (let i = 0; i < 16; i++) {
  const b = hash[i];
  id += String.fromCharCode(97 + (b >> 4));
  id += String.fromCharCode(97 + (b & 0x0f));
}

console.log("扩展 ID：", id);
console.log("manifest key：");
console.log(der.toString("base64"));
console.log("");
console.log("搜索引擎 URL：");
console.log(`chrome-extension://${id}/search.html?q=%s`);
