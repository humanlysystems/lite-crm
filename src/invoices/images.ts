// Logo, icon and seal uploads (design §7). The type is read from the file's own bytes, never trusted from the
// request: an "image/png" header on an SVG or HTML file must not get through. SVG is refused outright because
// it can carry script.

export type ImageType = "image/png" | "image/jpeg" | "image/webp";
export const MAX_IMAGE_BYTES = 512 * 1024;

export interface ImageInfo {
  type: ImageType;
  width: number;
  height: number;
}

const u16be = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const u16le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const u24le = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const u32be = (b: Uint8Array, i: number) => ((b[i]! << 24) >>> 0) + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!);
const ascii = (b: Uint8Array, start: number, end: number) => String.fromCharCode(...b.subarray(start, end));

/** Type and pixel size from the bytes, or null when it isn't a PNG, JPEG or WebP we can read. */
export function readImageInfo(bytes: Uint8Array): ImageInfo | null {
  if (bytes.length >= 24 && bytes[0] === 0x89 && ascii(bytes, 1, 4) === "PNG" && ascii(bytes, 12, 16) === "IHDR") {
    return { type: "image/png", width: u32be(bytes, 16), height: u32be(bytes, 20) };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return jpegInfo(bytes);
  if (bytes.length >= 30 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP") return webpInfo(bytes);
  return null;
}

/** Walks JPEG segments to the first start-of-frame marker, which holds the size. */
function jpegInfo(bytes: Uint8Array): ImageInfo | null {
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1]!;
    // SOF0–SOF15 except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { type: "image/jpeg", height: u16be(bytes, i + 5), width: u16be(bytes, i + 7) };
    }
    i += 2 + u16be(bytes, i + 2);
  }
  return null;
}

function webpInfo(bytes: Uint8Array): ImageInfo | null {
  const chunk = ascii(bytes, 12, 16);
  if (chunk === "VP8X") return { type: "image/webp", width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
  if (chunk === "VP8L" && bytes[20] === 0x2f) {
    const b = bytes;
    const width = 1 + (((b[22]! & 0x3f) << 8) | b[21]!);
    const height = 1 + (((b[24]! & 0x0f) << 10) | (b[23]! << 2) | ((b[22]! & 0xc0) >> 6));
    return { type: "image/webp", width, height };
  }
  if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    return { type: "image/webp", width: u16le(bytes, 26) & 0x3fff, height: u16le(bytes, 28) & 0x3fff };
  }
  return null;
}

export type BusinessImage = "logo" | "icon" | "seal";

/** What each slot accepts. Null when fine, else a message for the person uploading. */
export function imageProblem(slot: BusinessImage, bytes: Uint8Array): string | null {
  if (bytes.length === 0) return "The file is empty.";
  if (bytes.length > MAX_IMAGE_BYTES) return "The file is over 512 KB. Save a smaller copy and try again.";
  const info = readImageInfo(bytes);
  if (!info) return "Use a PNG, JPEG or WebP file. SVG isn't accepted because it can carry script.";
  // A seal is drawn over the page, so it needs a transparent background, which only PNG gives reliably here.
  if (slot === "seal" && info.type !== "image/png") return "Use a PNG with a transparent background for the seal.";
  if (slot === "icon" && (info.width !== info.height || info.width < 256)) return "Use a square image of at least 256 × 256 pixels for the icon.";
  return null;
}

/** For embedding in invoice HTML: public views and PDFs then need no image route. */
export function dataUrl(type: string, bytes: ArrayBuffer): string {
  const chunk = 0x8000;
  const view = new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < view.length; i += chunk) binary += String.fromCharCode(...view.subarray(i, i + chunk));
  return `data:${type};base64,${btoa(binary)}`;
}
