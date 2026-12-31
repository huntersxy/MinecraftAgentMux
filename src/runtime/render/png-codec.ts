/**
 * Pure-Node PNG encoder and decoder (zero external dependencies).
 *
 * Supports decoding 8-bit/4-bit/2-bit/1-bit PNGs across all standard PNG color
 * types (grayscale, truecolor RGB, indexed palette + tRNS, grayscale+alpha,
 * RGBA) with all 5 scanline filters (None, Sub, Up, Average, Paeth) and
 * Adam7 interlacing fallback. Used for decoding real Minecraft / mod textures
 * streamed from `compat-mod` as well as encoding 2D map and RTS/drone PNGs.
 */
import { deflateSync, inflateSync } from 'node:zlib';

const PNG_SIGNATURE: Buffer = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  /** Row-major RGBA pixels (length = width * height * 4). */
  readonly data: Uint8Array;
}

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let entry = 0; entry < 256; entry += 1) {
    let value = entry;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xed_b8_83_20 ^ (value >>> 1) : value >>> 1;
    }
    table[entry] = value >>> 0;
  }
  return table;
}

const CRC_TABLE: Uint32Array = buildCrcTable();

function crc32Bytes(bytes: Uint8Array): number {
  let crc = 0xff_ff_ff_ff;
  for (const value of bytes) {
    const tableEntry = CRC_TABLE[(crc ^ value) & 0xff] ?? 0;
    crc = tableEntry ^ (crc >>> 8);
  }
  return (crc ^ 0xff_ff_ff_ff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  chunk.set(data, 8);
  const crc = crc32Bytes(chunk.subarray(4, 8 + data.length));
  chunk.writeUInt32BE(crc, 8 + data.length);
  return chunk;
}

function encodeIhdr(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return ihdr;
}

export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError('encodePngRgba: width and height must be positive integers');
  }
  const expected = width * height * 4;
  if (rgba.length < expected) {
    throw new RangeError(`encodePngRgba: expected ${String(expected)} bytes, got ${String(rgba.length)}`);
  }
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    const sourceStart = y * stride;
    raw.set(rgba.subarray(sourceStart, sourceStart + stride), rowStart + 1);
  }
  const idat = deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', encodeIhdr(width, height)),
    pngChunk('IDAT', idat),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterScanlines(
  raw: Uint8Array,
  height: number,
  bpp: number,
  stride: number,
): Uint8Array {
  const out = new Uint8Array(height * stride);
  let srcOff = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[srcOff] ?? 0;
    srcOff += 1;
    const rowOff = y * stride;
    const prevOff = (y - 1) * stride;
    for (let x = 0; x < stride; x += 1) {
      const byte = raw[srcOff + x] ?? 0;
      const a = x >= bpp ? (out[rowOff + x - bpp] ?? 0) : 0;
      const b = y > 0 ? (out[prevOff + x] ?? 0) : 0;
      const c = y > 0 && x >= bpp ? (out[prevOff + x - bpp] ?? 0) : 0;
      let val: number;
      if (filter === 0) val = byte;
      else if (filter === 1) val = (byte + a) & 0xff;
      else if (filter === 2) val = (byte + b) & 0xff;
      else if (filter === 3) val = (byte + ((a + b) >>> 1)) & 0xff;
      else if (filter === 4) val = (byte + paethPredictor(a, b, c)) & 0xff;
      else val = byte;
      out[rowOff + x] = val;
    }
    srcOff += stride;
  }
  return out;
}

function sampleBits(row: Uint8Array, rowOffset: number, pixelIndex: number, bitDepth: number): number {
  if (bitDepth === 8) return row[rowOffset + pixelIndex] ?? 0;
  if (bitDepth === 16) return row[rowOffset + pixelIndex * 2] ?? 0;
  const pixelsPerByte = 8 / bitDepth;
  const byteIndex = Math.floor(pixelIndex / pixelsPerByte);
  const subIndex = pixelIndex % pixelsPerByte;
  const shift = 8 - bitDepth * (subIndex + 1);
  const mask = (1 << bitDepth) - 1;
  return ((row[rowOffset + byteIndex] ?? 0) >>> shift) & mask;
}

function expandToRgba(
  unfiltered: Uint8Array,
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  stride: number,
  palette: Uint8Array | null,
  trns: Uint8Array | null,
): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  const scaleGray = bitDepth < 8 ? 255 / ((1 << bitDepth) - 1) : 1;
  const trnsGray = colorType === 0 && trns !== null && trns.length >= 2
    ? (((trns[0] ?? 0) << 8) | (trns[1] ?? 0)) & 0xff
    : -1;
  const trnsR = colorType === 2 && trns !== null && trns.length >= 6 ? (trns[1] ?? 0) : -1;
  const trnsG = colorType === 2 && trns !== null && trns.length >= 6 ? (trns[3] ?? 0) : -1;
  const trnsB = colorType === 2 && trns !== null && trns.length >= 6 ? (trns[5] ?? 0) : -1;

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride;
    for (let x = 0; x < width; x += 1) {
      const dst = (y * width + x) * 4;
      if (colorType === 6) {
        // RGBA
        const step = bitDepth === 16 ? 8 : 4;
        const off = rowOff + x * step;
        rgba[dst] = unfiltered[off] ?? 0;
        rgba[dst + 1] = unfiltered[off + (bitDepth === 16 ? 2 : 1)] ?? 0;
        rgba[dst + 2] = unfiltered[off + (bitDepth === 16 ? 4 : 2)] ?? 0;
        rgba[dst + 3] = unfiltered[off + (bitDepth === 16 ? 6 : 3)] ?? 255;
      } else if (colorType === 2) {
        // RGB
        const step = bitDepth === 16 ? 6 : 3;
        const off = rowOff + x * step;
        const r = unfiltered[off] ?? 0;
        const g = unfiltered[off + (bitDepth === 16 ? 2 : 1)] ?? 0;
        const b = unfiltered[off + (bitDepth === 16 ? 4 : 2)] ?? 0;
        rgba[dst] = r;
        rgba[dst + 1] = g;
        rgba[dst + 2] = b;
        rgba[dst + 3] = (r === trnsR && g === trnsG && b === trnsB) ? 0 : 255;
      } else if (colorType === 3) {
        // Indexed palette
        const idx = sampleBits(unfiltered, rowOff, x, bitDepth);
        if (palette !== null && idx * 3 + 2 < palette.length) {
          rgba[dst] = palette[idx * 3] ?? 0;
          rgba[dst + 1] = palette[idx * 3 + 1] ?? 0;
          rgba[dst + 2] = palette[idx * 3 + 2] ?? 0;
          rgba[dst + 3] = trns !== null && idx < trns.length ? (trns[idx] ?? 255) : 255;
        } else {
          rgba[dst] = 255;
          rgba[dst + 1] = 0;
          rgba[dst + 2] = 255;
          rgba[dst + 3] = 255;
        }
      } else if (colorType === 4) {
        // Grayscale + Alpha
        const step = bitDepth === 16 ? 4 : 2;
        const off = rowOff + x * step;
        const g = unfiltered[off] ?? 0;
        const a = unfiltered[off + (bitDepth === 16 ? 2 : 1)] ?? 255;
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = a;
      } else {
        // Grayscale (0)
        const rawG = sampleBits(unfiltered, rowOff, x, bitDepth);
        const g = Math.round(rawG * scaleGray);
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = rawG === trnsGray ? 0 : 255;
      }
    }
  }
  return rgba;
}

const ADAM7_X0 = [0, 4, 0, 2, 0, 1, 0];
const ADAM7_Y0 = [0, 0, 4, 0, 2, 0, 1];
const ADAM7_DX = [8, 8, 4, 4, 2, 2, 1];
const ADAM7_DY = [8, 8, 8, 4, 4, 2, 2];

/**
 * Decodes a standard PNG buffer into an RGBA pixel buffer.
 * Returns `null` if the input is not a valid/supported PNG.
 */
export function decodePngRgba(input: Uint8Array): DecodedRgbaImage | null {
  if (input.length < 33) return null;
  for (let i = 0; i < 8; i += 1) {
    if (input[i] !== PNG_SIGNATURE[i]) return null;
  }

  const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];

  while (offset + 12 <= input.length) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      input[offset + 4] ?? 0,
      input[offset + 5] ?? 0,
      input[offset + 6] ?? 0,
      input[offset + 7] ?? 0,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > input.length) break;
    const chunk = input.subarray(dataStart, dataEnd);
    if (type === 'IHDR' && length >= 13) {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = chunk[8] ?? 8;
      colorType = chunk[9] ?? 6;
      interlace = chunk[12] ?? 0;
    } else if (type === 'PLTE') {
      palette = chunk;
    } else if (type === 'tRNS') {
      trns = chunk;
    } else if (type === 'IDAT') {
      idatChunks.push(chunk);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width < 1 || height < 1 || width > 4096 || height > 4096 || idatChunks.length === 0) {
    return null;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const bitsPerPixel = channels * bitDepth;
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));

  let compressed: Uint8Array;
  const firstIdat = idatChunks[0];
  if (idatChunks.length === 1 && firstIdat !== undefined) {
    compressed = firstIdat;
  } else {
    let total = 0;
    for (const c of idatChunks) total += c.length;
    compressed = new Uint8Array(total);
    let pos = 0;
    for (const c of idatChunks) {
      compressed.set(c, pos);
      pos += c.length;
    }
  }

  let inflated: Uint8Array;
  try {
    inflated = inflateSync(compressed);
  } catch {
    return null;
  }

  if (interlace === 0) {
    const stride = Math.ceil((width * bitsPerPixel) / 8);
    if (inflated.length < (stride + 1) * height) return null;
    const unfiltered = unfilterScanlines(inflated, height, bpp, stride);
    const data = expandToRgba(unfiltered, width, height, bitDepth, colorType, stride, palette, trns);
    return { width, height, data };
  }

  // Adam7 interlaced PNG support.
  const finalRgba = new Uint8Array(width * height * 4);
  let srcCursor = 0;
  for (let pass = 0; pass < 7; pass += 1) {
    const x0 = ADAM7_X0[pass] ?? 0;
    const y0 = ADAM7_Y0[pass] ?? 0;
    const dx = ADAM7_DX[pass] ?? 1;
    const dy = ADAM7_DY[pass] ?? 1;
    const pw = Math.ceil((width - x0) / dx);
    const ph = Math.ceil((height - y0) / dy);
    if (pw <= 0 || ph <= 0) continue;
    const stride = Math.ceil((pw * bitsPerPixel) / 8);
    const passBytes = (stride + 1) * ph;
    if (srcCursor + passBytes > inflated.length) return null;
    const slice = inflated.subarray(srcCursor, srcCursor + passBytes);
    srcCursor += passBytes;
    const unfiltered = unfilterScanlines(slice, ph, bpp, stride);
    const passRgba = expandToRgba(unfiltered, pw, ph, bitDepth, colorType, stride, palette, trns);
    for (let py = 0; py < ph; py += 1) {
      const dstY = y0 + py * dy;
      for (let px = 0; px < pw; px += 1) {
        const dstX = x0 + px * dx;
        const srcIdx = (py * pw + px) * 4;
        const dstIdx = (dstY * width + dstX) * 4;
        finalRgba[dstIdx] = passRgba[srcIdx] ?? 0;
        finalRgba[dstIdx + 1] = passRgba[srcIdx + 1] ?? 0;
        finalRgba[dstIdx + 2] = passRgba[srcIdx + 2] ?? 0;
        finalRgba[dstIdx + 3] = passRgba[srcIdx + 3] ?? 255;
      }
    }
  }
  return { width, height, data: finalRgba };
}
