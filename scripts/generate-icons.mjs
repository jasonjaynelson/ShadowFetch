#!/usr/bin/env node
/**
 * Generate minimal PNG icons (no external deps) for extension + Tauri.
 * Purple "SF" style mark — solid rounded square.
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : c >>> 1;
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const t = Buffer.from(type);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}

function png(size, rgbaFn) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    raw[row] = 0; // filter none
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = rgbaFn(x, y, size);
      const i = row + 1 + x * 4;
      raw[i] = r;
      raw[i + 1] = g;
      raw[i + 2] = b;
      raw[i + 3] = a;
    }
  }

  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Rounded purple square with subtle gradient. */
function mark(x, y, size) {
  const r = size * 0.22;
  const inside = roundedRect(x, y, size, r);
  if (!inside) return [0, 0, 0, 0];
  const t = (x + y) / (2 * size);
  const R = Math.round(108 + (162 - 108) * t);
  const G = Math.round(92 + (155 - 92) * t);
  const B = Math.round(231 + (254 - 231) * t);
  // simple "pixel font" SF-ish bars for larger sizes
  if (size >= 32) {
    const nx = x / size;
    const ny = y / size;
    const ink = letterSF(nx, ny);
    if (ink) return [255, 255, 255, 255];
  }
  return [R, G, B, 255];
}

function roundedRect(x, y, size, rad) {
  if (x >= rad && x < size - rad && y >= 0 && y < size) return true;
  if (y >= rad && y < size - rad && x >= 0 && x < size) return true;
  const corners = [
    [rad, rad],
    [size - rad - 1, rad],
    [rad, size - rad - 1],
    [size - rad - 1, size - rad - 1],
  ];
  for (const [cx, cy] of corners) {
    const dx = x - cx;
    const dy = y - cy;
    if (dx * dx + dy * dy <= rad * rad) return true;
  }
  // edges already covered; corners checked
  if (x < 0 || y < 0 || x >= size || y >= size) return false;
  // For mid-edge strips outside corner circles near corners — handled
  // Full fill inside bounding box with corner exclusion is trickier; use:
  const inBox = x >= 0 && y >= 0 && x < size && y < size;
  if (!inBox) return false;
  // Exclude outside corner circles
  if (x < rad && y < rad) return (x - rad) ** 2 + (y - rad) ** 2 <= rad ** 2;
  if (x >= size - rad && y < rad) return (x - (size - rad - 1)) ** 2 + (y - rad) ** 2 <= rad ** 2;
  if (x < rad && y >= size - rad) return (x - rad) ** 2 + (y - (size - rad - 1)) ** 2 <= rad ** 2;
  if (x >= size - rad && y >= size - rad)
    return (x - (size - rad - 1)) ** 2 + (y - (size - rad - 1)) ** 2 <= rad ** 2;
  return true;
}

function letterSF(nx, ny) {
  // very rough block letters in center
  const x0 = 0.22,
    x1 = 0.78,
    y0 = 0.28,
    y1 = 0.72;
  if (nx < x0 || nx > x1 || ny < y0 || ny > y1) return false;
  // S-ish on left, F-ish on right
  const mid = 0.5;
  if (nx < mid) {
    // S
    const local = (nx - x0) / (mid - x0);
    if (ny < 0.38 || (ny > 0.46 && ny < 0.54) || ny > 0.62) {
      if (local > 0.15 && local < 0.85) return true;
    }
    if (ny < 0.5 && local < 0.25) return true;
    if (ny > 0.5 && local > 0.75) return true;
    return false;
  }
  // F
  const local = (nx - mid) / (x1 - mid);
  if (local < 0.28) return true;
  if (ny < 0.38 && local < 0.9) return true;
  if (ny > 0.46 && ny < 0.54 && local < 0.7) return true;
  return false;
}

const extDir = join(root, "extension", "public", "icons");
const tauriDir = join(root, "companion", "src-tauri", "icons");
mkdirSync(extDir, { recursive: true });
mkdirSync(tauriDir, { recursive: true });

for (const size of [16, 32, 48, 128]) {
  const buf = png(size, (x, y, s) => mark(x, y, s));
  writeFileSync(join(extDir, `icon-${size}.png`), buf);
}

for (const size of [32, 128]) {
  const buf = png(size, (x, y, s) => mark(x, y, s));
  writeFileSync(join(tauriDir, `${size}x${size}.png`), buf);
}
writeFileSync(join(tauriDir, "128x128@2x.png"), png(256, (x, y, s) => mark(x, y, s)));
writeFileSync(join(tauriDir, "icon.png"), png(512, (x, y, s) => mark(x, y, s)));

// Minimal ICO (PNG-in-ICO for 32x32)
const png32 = png(32, (x, y, s) => mark(x, y, s));
const ico = Buffer.alloc(6 + 16 + png32.length);
ico.writeUInt16LE(0, 0);
ico.writeUInt16LE(1, 2); // icon
ico.writeUInt16LE(1, 4); // count
ico[6] = 32;
ico[7] = 32;
ico[8] = 0;
ico[9] = 0;
ico.writeUInt16LE(1, 10);
ico.writeUInt16LE(32, 12);
ico.writeUInt32LE(png32.length, 14);
ico.writeUInt32LE(22, 18);
png32.copy(ico, 22);
writeFileSync(join(tauriDir, "icon.ico"), ico);

// ICNS is complex; copy PNG as placeholder named icon.icns for non-mac builds
writeFileSync(join(tauriDir, "icon.icns"), png(512, (x, y, s) => mark(x, y, s)));

console.log("Icons written to extension/public/icons and companion/src-tauri/icons");
