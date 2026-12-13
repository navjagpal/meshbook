// Generates crisp PNG icons (3x3 mesh grid motif) in multiple status variants
// using pure Node.js + zlib so builds have zero native image dependencies.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const iconsDir = path.join(rootDir, "extension", "icons");
fs.mkdirSync(iconsDir, { recursive: true });

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

// Active dot color per status variant:
// - default (manifest icon / WASM ready): blue (#4c8dff)
// - off (disconnected/stopped): muted slate (#7c8aa3)
// - ok (ChromeOS VPN connected): green (#2ecc71)
// - warn (connecting / needs login): amber (#f5a623)
// - err (error): red (#ff5c6c)
const VARIANTS = [
  { prefix: "icon", active: [76, 141, 255], dim: [58, 71, 94], sizes: [16, 48, 128] },
  { prefix: "icon-off", active: [124, 138, 163], dim: [52, 62, 80], sizes: [16, 48] },
  { prefix: "icon-ok", active: [46, 204, 113], dim: [38, 86, 62], sizes: [16, 48] },
  { prefix: "icon-warn", active: [245, 166, 35], dim: [96, 74, 40], sizes: [16, 48] },
  { prefix: "icon-err", active: [255, 92, 108], dim: [96, 46, 54], sizes: [16, 48] },
];

function makePng(size, activeRgb, dimRgb) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const cornerR = size * 0.22;
  const grid = [
    [0.28, 0.28, false],
    [0.5, 0.28, true],
    [0.72, 0.28, false],
    [0.28, 0.5, true],
    [0.5, 0.5, true],
    [0.72, 0.5, true],
    [0.28, 0.72, false],
    [0.5, 0.72, true],
    [0.72, 0.72, false],
  ];
  const dotR = size * 0.088;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      const dx = Math.max(0, cornerR - x, x - (size - 1 - cornerR));
      const dy = Math.max(0, cornerR - y, y - (size - 1 - cornerR));
      if (dx * dx + dy * dy > cornerR * cornerR) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      let r = 21;
      let g = 28;
      let b = 40;

      for (const [gx, gy, active] of grid) {
        const cx = gx * size;
        const cy = gy * size;
        const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        if (dist <= dotR) {
          [r, g, b] = active ? activeRgb : dimRgb;
          break;
        }
      }

      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

for (const v of VARIANTS) {
  for (const size of v.sizes) {
    const filename =
      v.prefix === "icon" ? `icon${size}.png` : `${v.prefix}-${size}.png`;
    fs.writeFileSync(
      path.join(iconsDir, filename),
      makePng(size, v.active, v.dim)
    );
  }
}
console.log(`Generated status PNG icons -> ${iconsDir}`);
