// Generates minimal solid-color PNG icons for LiftLog
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function makeCRCTable() {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
}
const CRC_TABLE = makeCRCTable();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const tb = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tb, data])));
  return Buffer.concat([lenBuf, tb, data, crcBuf]);
}

function createPNG(w, h, bg, accent) {
  const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 2;  // color type: RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  // Draw a simple "L" shape in accent color on bg
  const pixels = Buffer.alloc(w * h * 3);
  const [br, bg2, bb] = bg;
  const [ar, ag, ab] = accent;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 3;
      // Margin = 20% of size
      const m = Math.round(w * 0.2);
      const strokeW = Math.max(1, Math.round(w * 0.12));
      const isVertical = x >= m && x < m + strokeW && y >= m && y < h - m;
      const isHorizontal = y >= h - m - strokeW && y < h - m && x >= m && x < w - m;
      if (isVertical || isHorizontal) {
        pixels[idx] = ar; pixels[idx+1] = ag; pixels[idx+2] = ab;
      } else {
        pixels[idx] = br; pixels[idx+1] = bg2; pixels[idx+2] = bb;
      }
    }
  }

  // Build raw image data with filter byte 0 per row
  const rawRows = [];
  for (let y = 0; y < h; y++) {
    const filterByte = Buffer.alloc(1); // filter type 0 = None
    const rowData = pixels.slice(y * w * 3, (y + 1) * w * 3);
    rawRows.push(Buffer.concat([filterByte, rowData]));
  }
  const raw = Buffer.concat(rawRows);
  const compressed = zlib.deflateSync(raw, { level: 6 });

  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

const publicDir = path.join(__dirname, '..', 'public');
fs.mkdirSync(publicDir, { recursive: true });

// bg: #1E2128, accent: #34D1C4
const BG = [30, 33, 40];
const ACCENT = [52, 209, 196];

fs.writeFileSync(path.join(publicDir, 'icon-192.png'), createPNG(192, 192, BG, ACCENT));
fs.writeFileSync(path.join(publicDir, 'icon-512.png'), createPNG(512, 512, BG, ACCENT));
fs.writeFileSync(path.join(publicDir, 'apple-touch-icon.png'), createPNG(180, 180, BG, ACCENT));

console.log('Icons generated in public/');
