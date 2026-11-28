// 用 Node 内置模块生成扩展图标，不需要任何图形库或 npm 依赖。
//
// 用法：node tools/make-icons.mjs
//
// 画的是一个深色圆角方块，中间是放大镜，镜片里有一道对话符号的弧线——
// 表达「搜索 + 对话」。全部用像素运算画，先算 4x 再降采样，边缘不会太毛。

import { deflateSync } from "node:zlib";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "icons");

const SIZES = [16, 48, 128];
const SS = 4; // 超采样倍数

// 配色：和界面主题一致的深蓝底 + 亮青高光
const BG_TOP = [26, 35, 126];
const BG_BOTTOM = [13, 18, 71];
const RING = [124, 231, 255];
const HANDLE = [124, 231, 255];
const ARC = [255, 255, 255];

function mix(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

/** 圆角矩形的有向距离场：<0 在内部。 */
function roundedRectSdf(x, y, cx, cy, halfW, halfH, radius) {
  const dx = Math.abs(x - cx) - (halfW - radius);
  const dy = Math.abs(y - cy) - (halfH - radius);
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  return outside + Math.min(Math.max(dx, dy), 0) - radius;
}

/** 线段的有向距离。 */
function segmentDist(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const len2 = vx * vx + vy * vy || 1;
  let t = (wx * vx + wy * vy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
}

/**
 * 在归一化坐标（0..1）里判断一个采样点的颜色。
 * 返回 [r,g,b,a]，a 为 0 表示透明。
 */
function shade(nx, ny) {
  const cx = 0.5;
  const cy = 0.5;

  // 底板：圆角方块，留一点边距
  const d = roundedRectSdf(nx, ny, cx, cy, 0.47, 0.47, 0.22);
  if (d > 0.012) return [0, 0, 0, 0];

  const edge = Math.min(1, Math.max(0, (0.012 - d) / 0.02));

  // 垂直渐变底色
  let rgb = mix(BG_TOP, BG_BOTTOM, ny);

  // 放大镜：镜片圆心略偏左上，柄指向右下
  const lensX = 0.44;
  const lensY = 0.43;
  const lensR = 0.215;
  const ringW = 0.062;

  const distLens = Math.hypot(nx - lensX, ny - lensY);
  const ringHit = Math.abs(distLens - lensR) < ringW / 2;

  // 柄
  const hx0 = lensX + lensR * Math.cos(Math.PI / 4);
  const hy0 = lensY + lensR * Math.sin(Math.PI / 4);
  const handleHit = segmentDist(nx, ny, hx0, hy0, 0.79, 0.79) < 0.052;

  if (ringHit || handleHit) {
    // 镜片内部有一点淡淡的填充，让放大镜不至于只有一圈线
    rgb = mix(rgb, RING, 0.92);
  } else if (distLens < lensR - ringW / 2) {
    rgb = mix(rgb, RING, 0.13);

    // 镜片里的对话弧线：两段同心圆弧，像气泡里的对话符号
    const arcR = lensR * 0.46;
    const dd = Math.abs(distLens - arcR);
    const ang = Math.atan2(ny - lensY, nx - lensX);
    const inTopArc = ang > -Math.PI * 0.92 && ang < Math.PI * 0.02;
    if (dd < 0.028 && inTopArc) {
      rgb = mix(rgb, ARC, 0.86);
    }
  }

  return [rgb[0], rgb[1], rgb[2], Math.round(255 * edge)];
}

/** 生成一个尺寸的 RGBA 像素缓冲（超采样后求平均）。 */
function render(size) {
  const w = size;
  const buf = Buffer.alloc(w * w * 4);

  for (let y = 0; y < w; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const nx = (x + (sx + 0.5) / SS) / w;
          const ny = (y + (sy + 0.5) / SS) / w;
          const [pr, pg, pb, pa] = shade(nx, ny);
          const af = pa / 255;
          // 预乘 alpha 后再平均，避免透明边缘发黑
          r += pr * af;
          g += pg * af;
          b += pb * af;
          a += pa;
        }
      }
      const n = SS * SS;
      const avgA = a / n;
      const af = avgA / 255;
      const idx = (y * w + x) * 4;
      if (af > 0) {
        buf[idx] = Math.round(r / n / af);
        buf[idx + 1] = Math.round(g / n / af);
        buf[idx + 2] = Math.round(b / n / af);
      }
      buf[idx + 3] = Math.round(avgA);
    }
  }
  return buf;
}

/* ------------------------------ PNG 编码 ------------------------------ */

function crc32(buf) {
  let c;
  const table = crc32.table || (crc32.table = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })());
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const body = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(rgba, size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // 每行 filter type = None
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

mkdirSync(outDir, { recursive: true });

for (const size of SIZES) {
  const rgba = render(size);
  const png = encodePng(rgba, size);
  const path = join(outDir, `${size}.png`);
  writeFileSync(path, png);
  console.log(`已生成 ${path}（${size}x${size}，${png.length} 字节）`);
}
