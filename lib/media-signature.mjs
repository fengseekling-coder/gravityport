import { open } from "node:fs/promises";

import { readSvgDocument } from "./svg-input.js";
import { inspectMovie } from "./video-metadata.js";
import { assetStoreError } from "./asset-version-history.mjs";
import { IMAGE_EXTENSIONS, VIDEO_EXTENSIONS } from "./library-location.mjs";

// Task 366: the import path used to trust the file extension alone, so plain
// text saved as "fake.png" became a card that could never render (task 364
// acceptance). This module reads the head of the source file and checks the
// bytes against the real format signatures before an asset is created. Only
// the media class is checked (image extensions must hold image bytes, video
// extensions must hold video bytes) — an extension/content mismatch inside a
// class stays accepted, because many sites store PNG bytes under .jpg names.

// Only XML with a long prolog needs more than the normal binary header.
// Bound the extra read even when the opening comment never closes.
const SNIFF_LIMIT = 4096;
const SVG_HEADER_LIMIT = 1024 * 1024;
const XML_START_BYTES = new Set([0xef, 0x3c, 0x20, 0x09, 0x0a, 0x0d]); // BOM, "<" or XML whitespace

/** The EBML DocType string sits within the first bytes of every WebM/Matroska file. */
const EBML_DOCTYPE_WINDOW = 64;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Task 377: a complete PNG stream ends with the IEND chunk — length 0, the
// four "IEND" bytes, and the chunk CRC (PNG spec, ISO/IEC 15948 §5.3). Files
// whose bytes stop short of it were cut off mid-transfer and fail halfway
// through every decode, so the store refuses them at the gate.
const PNG_IEND_TRAILER = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
// How far back from the end of a PNG the IEND trailer may sit.
const PNG_TAIL_WINDOW = 64 * 1024;
const EBML_MAGIC = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);

/** ftyp brands that mean a still image: AVIF (ISO/IEC 14496-12 + AV1 Image File
 * Format spec) and task 413's HEIF/HEIC families (ISO/IEC 23008-12 — heic/heix
 * are HEVC-coded stills, heim/heis their layered/multi-image variants, hevc/hevx
 * the HEVC-coded sequence containers phones may emit, mif1/msf1 the generic
 * Multi-Image/Application still brands). */
const IMAGE_FTYP_BRANDS = new Set(["avif", "avis", "heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"]);

function isPng(buffer) {
  // APNG is a valid PNG stream, so one check covers both extensions. The PNG
  // signature must be followed by the IHDR chunk (PNG spec, ISO/IEC 15948
  // §5.2: the first chunk is always IHDR) — a file holding only the 8-byte
  // signature is rejected.
  return buffer.length >= 16
    && buffer.subarray(0, 8).equals(PNG_SIGNATURE)
    && buffer.readUInt32BE(8) === 13
    && buffer.toString("latin1", 12, 16) === "IHDR";
}

function isJpeg(buffer) {
  // SOI (FF D8 FF) followed by an APPn marker (JFIF/Exif SPIFF...), DQT, SOFn,
  // DRI, SOS or COM. Requiring 12 bytes keeps a 4-byte truncated header out;
  // real JFIF/Exif files carry a ≥12-byte application segment (JFIF spec §2).
  // COM (FF FE) first is real-world JPEG: ffmpeg ≥8 MJPEG writes its encoder
  // comment as the first segment when there is no JFIF header (task 366
  // rework 1). 00/FF filler bytes stay rejected.
  if (buffer.length < 12) return false;
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) return false;
  const marker = buffer[3];
  return (marker >= 0xe0 && marker <= 0xef)
    || marker === 0xdb
    || (marker >= 0xc0 && marker <= 0xcf)
    || marker === 0xda
    || marker === 0xdd
    || marker === 0xfe;
}

function isGif(buffer) {
  if (buffer.length < 6) return false;
  const header = buffer.toString("latin1", 0, 6);
  return header === "GIF87a" || header === "GIF89a";
}

function isWebp(buffer) {
  // RIFF container with a WEBP form id (WebP container spec §2).
  return buffer.length >= 12
    && buffer.toString("latin1", 0, 4) === "RIFF"
    && buffer.toString("latin1", 8, 12) === "WEBP";
}

function isFtypBox(buffer) {
  return buffer.length >= 12 && buffer.toString("latin1", 4, 8) === "ftyp";
}

function ftypBrand(buffer) {
  return buffer.toString("latin1", 8, 12);
}

function isAvif(buffer) {
  return isFtypBox(buffer) && IMAGE_FTYP_BRANDS.has(ftypBrand(buffer));
}

function isTiff(buffer) {
  // TIFF magic: little-endian "II" + 42, or big-endian "MM" + 42 (TIFF spec,
  // section 2 — the byte order mark and the version word are the whole check).
  // The version word 42 follows the byte order: "II" stores it as 2a 00,
  // "MM" as 00 2a.
  return buffer.length >= 4
    && ((buffer[0] === 0x49 && buffer[1] === 0x49 && buffer[2] === 0x2a && buffer[3] === 0x00)
      || (buffer[0] === 0x4d && buffer[1] === 0x4d && buffer[2] === 0x00 && buffer[3] === 0x2a));
}

function isVideoFtyp(buffer) {
  // A non-image ftyp identifies a movie container candidate. Import also
  // inspects its track handlers, since audio-only files share these brands.
  // Media extensions only contain these families, so an unknown movie brand
  // stays accepted while image brands never pass as video.
  return isFtypBox(buffer) && !IMAGE_FTYP_BRANDS.has(ftypBrand(buffer));
}

// QuickTime predates ftyp. Follow actual atom boundaries, never a "moov"
// string inside arbitrary bytes. Padding alone is not a movie signature.
const QUICKTIME_ATOMS = new Set(["wide", "free", "skip", "mdat", "moov"]);
function isQuickTimeHead(buffer) {
  let offset = 0;
  for (let count = 0; count < 16 && offset + 8 <= buffer.length; count++) {
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    if (!QUICKTIME_ATOMS.has(type)) return false;
    let size = buffer.readUInt32BE(offset);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > buffer.length) return false;
      size = Number(buffer.readBigUInt64BE(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = buffer.length - offset;
    }
    if (!Number.isSafeInteger(size) || size < header) return false;
    if (type === "moov") return size >= header + 8;
    // A large mdat can hide the entire movie index beyond the sniff window.
    if (type === "mdat" && offset + size > buffer.length) return true;
    offset += size;
  }
  return false;
}

function isWebm(buffer) {
  // EBML magic plus the Matroska/WebM DocType string (IETF CELLAR EBML spec;
  // matches what file(1) reports as "WebM" / "Matroska").
  if (buffer.length < 4 || !buffer.subarray(0, 4).equals(EBML_MAGIC)) return false;
  const head = buffer.toString("latin1", 0, Math.min(buffer.length, EBML_DOCTYPE_WINDOW));
  return head.includes("webm") || head.includes("matroska");
}

// Scan only the bounded prolog, without resolving any entity or external ID.
// In a DTD even "]>" can be literal text inside a comment, PI or quoted value.
function svgDoctypeEnd(text) {
  const start = /^<!DOCTYPE\s+svg(?=\s|>|\[)/.exec(text);
  if (!start) return -1;
  let subset = false;
  for (let i = start[0].length; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      i = text.indexOf(ch, i + 1);
      if (i === -1) return -1;
    } else if (text.startsWith("<!--", i) || text.startsWith("<?", i)) {
      const comment = text.startsWith("<!--", i);
      const end = text.indexOf(comment ? "-->" : "?>", i + (comment ? 4 : 2));
      if (end === -1) return -1;
      i = end + (comment ? 2 : 1);
    } else if (ch === "[" && !subset) {
      subset = true;
    } else if (ch === "]" && subset) {
      const close = /^\]\s*>/.exec(text.slice(i));
      return close ? i + close[0].length : -1;
    } else if (ch === ">" && !subset) {
      return i + 1;
    }
  }
  return -1;
}

function isSvgText(buffer) {
  // Consume the prolog in order: an <svg> inside a comment or nested
  // inside HTML must not be mistaken for the document's root element.
  if (!XML_START_BYTES.has(buffer[0])) return false;
  let text = buffer.toString("utf8", 0, SVG_HEADER_LIMIT).trimStart();
  while (text.startsWith("<")) {
    if (/^<svg[\s/>]/.test(text)) return true;
    if (text.startsWith("<!DOCTYPE")) {
      const end = svgDoctypeEnd(text);
      if (end === -1) return false;
      text = text.slice(end).trimStart();
      continue;
    }
    const closing = text.startsWith("<!--") ? "-->" : text.startsWith("<?") ? "?>" : "";
    if (!closing) return false;
    const end = text.indexOf(closing, 2);
    if (end === -1) return false;
    text = text.slice(end + closing.length).trimStart();
  }
  return false;
}

/**
 * "image", "video" or "" for the given file head. Exported for tests; the
 * stores only consume assertMediaSignature below.
 */
export function classifyMediaSignature(buffer) {
  if (isPng(buffer) || isJpeg(buffer) || isGif(buffer) || isWebp(buffer) || isAvif(buffer) || isTiff(buffer) || isSvgText(buffer)) return "image";
  if (isVideoFtyp(buffer) || isWebm(buffer) || isQuickTimeHead(buffer)) return "video";
  return "";
}

function familyForExtension(extension) {
  const normalized = String(extension || "").toLowerCase();
  if (IMAGE_EXTENSIONS.has(normalized)) return "image";
  if (VIDEO_EXTENSIONS.has(normalized)) return "video";
  return "";
}

async function readSniffBuffer(handle) {
  const buffer = Buffer.alloc(SNIFF_LIMIT);
  const { bytesRead } = await handle.read(buffer, 0, SNIFF_LIMIT, 0);
  if (bytesRead < SNIFF_LIMIT) return buffer.subarray(0, bytesRead);
  if (!XML_START_BYTES.has(buffer[0]) || isSvgText(buffer)) return buffer;
  const extended = Buffer.alloc(SVG_HEADER_LIMIT);
  buffer.copy(extended);
  const extra = await handle.read(extended, bytesRead, extended.length - bytesRead, bytesRead);
  return extended.subarray(0, bytesRead + extra.bytesRead);
}

/**
 * Task 377: a file whose head is a PNG stream must also end with the IEND
 * chunk somewhere in its last 64 KB (positioned read, never the whole
 * file); JPEG keeps no tail check — trailing metadata after EOI is common and
 * would falsely reject real files.
 */
async function assertPngComplete(handle) {
  const { size } = await handle.stat();
  if (size < PNG_IEND_TRAILER.length) throw imageFileIncompleteError();
  // Some tools append bytes after IEND (extra metadata, padding); those files
  // decode fine, so the trailer only has to appear somewhere in the tail
  // window. A file cut off mid-transfer never reached IEND at all.
  const windowSize = Math.min(size, PNG_TAIL_WINDOW);
  const tail = Buffer.alloc(windowSize);
  const { bytesRead } = await handle.read(tail, 0, windowSize, size - windowSize);
  if (tail.subarray(0, bytesRead).lastIndexOf(PNG_IEND_TRAILER) === -1) throw imageFileIncompleteError();
}

function imageFileIncompleteError() {
  return assetStoreError(
    "IMAGE_FILE_INCOMPLETE",
    `The image file is incomplete (it may have been cut off while downloading or copying).`,
  );
}

/**
 * Throws IMAGE_CONTENT_NOT_MEDIA unless the file's bytes look like the media
 * class its extension promises, and IMAGE_FILE_INCOMPLETE when those bytes are
 * a PNG stream that stops short of its IEND trailer. Called by both stores'
 * resolveReadableImagePath after the path checks; files the extension gate
 * already rejects never reach this read. A read error (the file vanished
 * between stat and open) propagates as-is so a vanished source is not
 * misreported as fake media. For movies the result carries the parsed
 * metadata (possibly null) so the store need not scan the index again.
 */
export async function assertMediaSignature(filePath, extension) {
  const family = familyForExtension(extension);
  if (!family) return; // Unregistered extensions are rejected earlier (IMAGE_PATH_UNSUPPORTED_TYPE).
  const handle = await open(filePath, "r");
  try {
    // A gzip header alone could be any archive. Check the inflated root
    // before accepting SVGZ, including when the compressed file is tiny.
    const unsupported = () => assetStoreError(
      "IMAGE_CONTENT_NOT_MEDIA",
      `File content is not a supported image or video: ${filePath}`,
    );
    if (extension.toLowerCase() === ".svgz") {
      const document = await readSvgDocument(handle, true);
      if (!document || !isSvgText(document)) throw unsupported();
      return;
    }
    const buffer = await readSniffBuffer(handle);
    const legacyMovie = family === "video" && buffer.length >= 8
      && QUICKTIME_ATOMS.has(buffer.toString("latin1", 4, 8));
    // For legacy files require a real video track, even when a long leading
    // atom pushed moov out of the sniff window. The reader seeks past mdat.
    const movie = legacyMovie || (family === "video" && isVideoFtyp(buffer));
    if (movie) {
      const { track, metadata } = await inspectMovie(handle, buffer);
      // Retain ftyp compatibility for missing indexes, but never turn an
      // exhausted scan into permission to import an unverified movie.
      if (track === "limit" || track === "other" || (legacyMovie && track !== "video")) throw unsupported();
      return metadata;
    }
    if (classifyMediaSignature(buffer) !== family) throw unsupported();
    if (isPng(buffer)) await assertPngComplete(handle);
  } finally {
    await handle.close();
  }
}
