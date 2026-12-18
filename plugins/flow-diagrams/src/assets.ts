/**
 * Image assets embedded in `.md` notes: validation, magic-byte detection and
 * the relative `.assets/…` paths that keep a note readable in Obsidian or
 * VS Code.
 *
 * Only raster formats are accepted. SVG is deliberately NOT allowed: an SVG
 * file is a scriptable document, so a pasted "image" could run code.
 */

/** Decoded limit for one pasted image (5 MB). */
export const MAX_ASSET_BYTES = 5 * 1024 * 1024;

export const ALLOWED_IMAGE_MIMES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export type AllowedImageMime = (typeof ALLOWED_IMAGE_MIMES)[number];

export const EXTENSION_FOR_MIME: Record<AllowedImageMime, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/** One asset filename: no directories, no traversal, no NUL bytes. */
export const ASSET_NAME_RE = /^[a-zA-Z0-9_-]{1,80}\.(png|jpg|jpeg|webp|gif)$/u;

const ASSET_SRC_RE =
  /^(?:\.\.\/){0,2}\.assets\/([a-zA-Z0-9_-]{1,80}\.(?:png|jpg|jpeg|webp|gif))$/u;

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/u;

function startsWith(bytes: Uint8Array, prefix: ReadonlyArray<number>): boolean {
  if (bytes.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix[index]) return false;
  }
  return true;
}

/**
 * Reads the real magic bytes of an image. A file extension or a declared MIME
 * type proves nothing, so nothing else is trusted.
 */
export function detectImageMime(bytes: Uint8Array): AllowedImageMime | null {
  if (bytes.length === 0) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  // GIF87a / GIF89a
  if (
    startsWith(bytes, [0x47, 0x49, 0x46, 0x38]) &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF .... WEBP
  if (
    bytes.length >= 12 &&
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

function binaryString(bytes: Uint8Array): string {
  // 8 KB per `apply` call: small enough to stay well under the argument limit.
  const chunk = 0x2000;
  let out = "";
  for (let index = 0; index < bytes.length; index += chunk) {
    out += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return out;
}

/** Base64 encode without a Node-only `Buffer`, so the app bundle stays clean. */
export function bytesToBase64(bytes: Uint8Array): string {
  return btoa(binaryString(bytes));
}

function base64ToBytes(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * Rejects anything that is not a plain asset filename, including `../`,
 * separators, control characters and NUL bytes. Returns the name unchanged.
 */
export function validateAssetName(name: string): string {
  if (name.includes("\0")) throw new Error("Имя файла содержит NUL-символ");
  if (name.includes("/") || name.includes("\\")) {
    throw new Error("Имя файла не может содержать путь");
  }
  if (name.startsWith(".")) {
    throw new Error("Имя файла не может начинаться с точки");
  }
  if (!ASSET_NAME_RE.test(name)) {
    throw new Error(
      "Допустимы только изображения .png, .jpg, .jpeg, .webp, .gif с простым именем",
    );
  }
  return name;
}

/**
 * Extracts the asset name from a Markdown image source that points inside a
 * sibling `.assets/` folder at depth 0, 1 or 2. Anything else returns `null`.
 */
export function extractAssetNameFromSrc(src: string): string | null {
  const match = ASSET_SRC_RE.exec(src.trim());
  return match?.[1] ?? null;
}

/**
 * Path written into the Markdown file. Folders up to 2 levels deep are
 * supported, so `.md` files stay readable on disk outside BB.
 */
export function relativeAssetSrc(
  folderDepth: 0 | 1 | 2,
  fileName: string,
): string {
  const name = validateAssetName(fileName);
  const prefix = "../".repeat(Math.min(2, Math.max(0, folderDepth)));
  return `${prefix}.assets/${name}`;
}

/** True when a stored/declared string is one of the four image MIME types. */
export function isAllowedImageMime(value: unknown): value is AllowedImageMime {
  return (
    typeof value === "string" &&
    (ALLOWED_IMAGE_MIMES as readonly string[]).includes(value)
  );
}

/**
 * Matches a relative asset reference only: `.assets/x.png`, `../.assets/x.png`
 * or `../../.assets/x.png`. An absolute path or an `https://…/.assets/…` URL is
 * left alone (the lookbehind rejects a preceding path/URL character).
 */
const RELATIVE_ASSET_SRC_RE =
  /(?<![A-Za-z0-9_./~-])(?:\.\.\/){0,2}\.assets\/([a-zA-Z0-9_-]{1,80}\.(?:png|jpg|jpeg|webp|gif))/gu;

/**
 * Rewrites every relative `.assets/…` image reference for a new folder depth.
 * Moving a note between folders must keep its images readable on disk, so the
 * `../` prefix follows the note.
 */
export function rewriteRelativeAssetPaths(
  markdown: string,
  targetDepth: 0 | 1 | 2,
): string {
  return markdown.replace(RELATIVE_ASSET_SRC_RE, (_match, fileName: string) =>
    relativeAssetSrc(targetDepth, fileName),
  );
}

/** Minimal shape of a clipboard payload; keeps this file DOM-type free. */
export interface ClipboardImageSource {
  files?: ArrayLike<File> | null;
  items?: ArrayLike<{
    kind: string;
    type: string;
    getAsFile(): File | null;
  }> | null;
}

/**
 * Finds the first image in a clipboard payload. `files` is preferred, but some
 * hosts only fill `items` (screenshots on macOS), so both are checked.
 */
export function pickClipboardImage(
  source: ClipboardImageSource | null | undefined,
): File | null {
  if (source === null || source === undefined) return null;
  const files =
    source.files === null || source.files === undefined
      ? []
      : Array.from(source.files);
  const direct = files.find((file) => file.type.startsWith("image/"));
  if (direct !== undefined) return direct;

  const items =
    source.items === null || source.items === undefined
      ? []
      : Array.from(source.items);
  for (const item of items) {
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    const file = item.getAsFile();
    if (file !== null) return file;
  }
  return null;
}

/**
 * Validates and decodes a pasted base64 payload. A declared MIME type is never
 * trusted: the decoded magic bytes decide, so a renamed `.svg`, an HTML file
 * or a truncated image is rejected.
 */
export function decodeImageBase64(dataBase64: string): {
  bytes: Uint8Array;
  mime: AllowedImageMime;
} {
  const data = dataBase64.trim();
  if (data === "") throw new Error("Пустые данные изображения");
  // Reject an oversized payload before allocating a decoded copy.
  const maxEncoded = Math.ceil(MAX_ASSET_BYTES / 3) * 4;
  if (data.length > maxEncoded) throw new Error("Файл больше 5 МБ");
  if (!BASE64_RE.test(data) || data.length % 4 !== 0) {
    throw new Error("Некорректные данные изображения (base64)");
  }
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(data);
  } catch {
    throw new Error("Некорректные данные изображения (base64)");
  }
  if (bytes.length === 0) throw new Error("Пустые данные изображения");
  if (bytes.length > MAX_ASSET_BYTES) throw new Error("Файл больше 5 МБ");
  const mime = detectImageMime(bytes);
  if (mime === null) {
    throw new Error(
      "Это не PNG, JPEG, WebP или GIF: такие файлы вставлять нельзя",
    );
  }
  return { bytes, mime };
}
