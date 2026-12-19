import { extractImages, extractText, getDocumentProxy } from "unpdf";
import { LIMITS } from "./config.mjs";
import { normalizeText } from "./text.mjs";

const realChars = (text) => text.replace(/\s+/g, "").length;

/**
 * Text of a PDF, page by page. Pages without a text layer (scans) are OCR'd: the page's largest
 * image is extracted, downscaled to grayscale PNG and passed to `ocr(pngBytes, "image/png")`.
 */
export async function extractPdf(bytes, { ocr = null, maxOcrPages = LIMITS.maxOcrPagesPerPdf } = {}) {
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  try {
    const { totalPages, text } = await extractText(pdf, { mergePages: false });
    const pages = text.map(normalizeText);
    let ocrPages = 0;
    let ocrSkipped = 0;
    for (let i = 0; i < pages.length; i++) {
      if (realChars(pages[i]) >= LIMITS.scannedPageMinChars) continue;
      if (!ocr || ocrPages >= maxOcrPages) {
        ocrSkipped++;
        continue;
      }
      let images = [];
      try {
        images = await extractImages(pdf, i + 1);
      } catch (error) {
        console.warn("PDF image extraction failed", i + 1, error.message);
      }
      const largest = images.sort((a, b) => b.width * b.height - a.width * a.height)[0];
      if (!largest || largest.width * largest.height < 200 * 200) continue;
      const png = await encodeGrayPng(largest.data, largest.width, largest.height, LIMITS.ocrMaxSide);
      ocrPages++;
      const recognized = normalizeText(await ocr(png, "image/png"));
      if (recognized) pages[i] = recognized;
    }
    let title = "";
    try {
      title = String((await pdf.getMetadata())?.info?.Title || "").trim();
    } catch {
      // no metadata
    }
    return { text: normalizeText(pages.filter(Boolean).join("\n\n")), totalPages, ocrPages, ocrSkipped, title };
  } finally {
    // Free PDF.js memory between documents (method name differs across PDF.js builds).
    if (typeof pdf.destroy === "function") await pdf.destroy();
    else if (typeof pdf.cleanup === "function") await pdf.cleanup();
  }
}

// ---- minimal PNG encoder (8-bit grayscale), so no canvas is needed in the Worker ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

async function zlibDeflate(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** RGBA pixels -> grayscale PNG, box-downscaled so the long side is at most maxSide. */
export async function encodeGrayPng(rgba, width, height, maxSide = LIMITS.ocrMaxSide) {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const raw = new Uint8Array((w + 1) * h); // each row: filter byte 0 + pixels
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y / scale);
    const y1 = Math.max(y0 + 1, Math.min(height, Math.floor((y + 1) / scale)));
    raw[y * (w + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x / scale);
      const x1 = Math.max(x0 + 1, Math.min(width, Math.floor((x + 1) / scale)));
      let sum = 0;
      let count = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const i = (sy * width + sx) * 4;
          const alpha = rgba[i + 3] / 255;
          const gray = (rgba[i] * 299 + rgba[i + 1] * 587 + rgba[i + 2] * 114) / 1000;
          sum += gray * alpha + 255 * (1 - alpha); // transparent -> white paper
          count++;
        }
      }
      raw[y * (w + 1) + 1 + x] = Math.round(sum / count);
    }
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, w);
  view.setUint32(4, h);
  header.set([8, 0, 0, 0, 0], 8); // 8-bit, grayscale, deflate, no filter, no interlace
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", await zlibDeflate(raw)),
    pngChunk("IEND", new Uint8Array()),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
