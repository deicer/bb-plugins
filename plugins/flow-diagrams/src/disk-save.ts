import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { ALLOWED_SAVE_EXTENSIONS } from "./types.ts";

/** Hard ceiling for a single write; anything bigger is a bug, not an export. */
export const MAX_SAVE_BYTES = 10 * 1024 * 1024;

export interface DirectoryShortcut {
  id: "home" | "desktop" | "downloads" | "documents";
  label: string;
  path: string;
}

export interface DirectoryListing {
  currentDir: string;
  parentDir: string | null;
  shortcuts: DirectoryShortcut[];
  /** Absolute paths of subdirectories, sorted by name. */
  directories: string[];
  /** File names in the directory, sorted; used to warn before overwriting. */
  files: string[];
}

export interface SaveFileInput {
  dirPath?: string;
  fileName: string;
  content: string;
  encoding?: "utf8" | "base64";
}

export interface SaveFileResult {
  savedPath: string;
  bytes: number;
}

function shortcuts(): DirectoryShortcut[] {
  const home = homedir();
  return [
    { id: "home", label: "Дом", path: home },
    { id: "desktop", label: "Рабочий стол", path: path.join(home, "Desktop") },
    { id: "downloads", label: "Загрузки", path: path.join(home, "Downloads") },
    { id: "documents", label: "Документы", path: path.join(home, "Documents") },
  ];
}

function assertNoNullBytes(value: string, field: string): void {
  if (value.includes("\0")) {
    throw new Error(`Недопустимый символ NUL в ${field}`);
  }
}

/** Resolves `home`/`desktop`/`downloads`/`documents` and `~` prefixes. */
export function resolveDirectory(input?: string): string {
  const raw = (input ?? "").trim();
  assertNoNullBytes(raw, "пути");
  if (raw === "" || raw === "home") return homedir();
  const shortcut = shortcuts().find((entry) => entry.id === raw);
  if (shortcut !== undefined) return shortcut.path;
  const expanded =
    raw === "~"
      ? homedir()
      : raw.startsWith("~/") || raw.startsWith("~\\")
        ? path.join(homedir(), raw.slice(2))
        : raw;
  return path.resolve(expanded);
}

async function assertDirectory(dirPath: string): Promise<void> {
  let stats;
  try {
    stats = await fs.stat(dirPath);
  } catch {
    throw new Error(`Каталог не найден: ${dirPath}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`Путь не является каталогом: ${dirPath}`);
  }
}

export async function listDirectory(
  dirPath?: string,
): Promise<DirectoryListing> {
  const currentDir = resolveDirectory(dirPath);
  await assertDirectory(currentDir);

  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch (error) {
    throw new Error(
      `Не удалось прочитать каталог ${currentDir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const directories: string[] = [];
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    let isDirectory = entry.isDirectory();
    if (!isDirectory && entry.isSymbolicLink()) {
      // Broken or file symlinks must not break the whole listing.
      const target = await fs.stat(path.join(currentDir, entry.name)).catch(() => null);
      isDirectory = target?.isDirectory() ?? false;
      if (target !== null && !isDirectory) files.push(entry.name);
      if (isDirectory) directories.push(path.join(currentDir, entry.name));
      continue;
    }
    if (isDirectory) directories.push(path.join(currentDir, entry.name));
    else files.push(entry.name);
  }
  directories.sort((a, b) =>
    path.basename(a).localeCompare(path.basename(b), "ru", {
      sensitivity: "base",
    }),
  );
  files.sort((a, b) => a.localeCompare(b, "ru", { sensitivity: "base" }));

  const parent = path.dirname(currentDir);
  return {
    currentDir,
    parentDir: parent === currentDir ? null : parent,
    shortcuts: shortcuts(),
    directories,
    files,
  };
}

function validateFileName(fileName: string): string {
  assertNoNullBytes(fileName, "имени файла");
  const name = fileName.trim();
  if (name === "") throw new Error("Имя файла не может быть пустым");
  if (name.length > 200) throw new Error("Имя файла слишком длинное");
  if (name.includes("/") || name.includes("\\")) {
    throw new Error("Имя файла не может содержать разделители пути");
  }
  if (name.includes("..")) {
    throw new Error("Имя файла не может содержать «..»");
  }
  // Characters Windows rejects (and control characters everywhere).
  if (/[\u0000-\u001f\u007f<>:"|?*]/u.test(name)) {
    throw new Error("Имя файла содержит недопустимые символы");
  }
  if (/[. ]$/u.test(name)) {
    throw new Error("Имя файла не может заканчиваться точкой или пробелом");
  }
  const stem = path.parse(name).name.toUpperCase();
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/u.test(stem)) {
    throw new Error(`Зарезервированное имя файла: ${stem}`);
  }
  const extension = path.extname(name).toLowerCase();
  if (!(ALLOWED_SAVE_EXTENSIONS as readonly string[]).includes(extension)) {
    throw new Error(
      `Недопустимое расширение файла: допускаются ${ALLOWED_SAVE_EXTENSIONS.join(", ")}`,
    );
  }
  return name;
}

const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

function decodeContent(content: string, encoding: "utf8" | "base64"): Buffer {
  if (encoding === "base64") {
    const cleaned = content.replace(/\s+/gu, "");
    if (
      cleaned === "" ||
      cleaned.length % 4 !== 0 ||
      !BASE64_PATTERN.test(cleaned)
    ) {
      throw new Error("Некорректные данные base64");
    }
    return Buffer.from(cleaned, "base64");
  }
  return Buffer.from(content, "utf8");
}

/**
 * Writes one export next to its final name (temp file + rename), so a failed
 * write never leaves a half-written diagram behind.
 */
export async function saveFileToDisk(
  input: SaveFileInput,
): Promise<SaveFileResult> {
  const fileName = validateFileName(input.fileName);
  const dirPath = resolveDirectory(input.dirPath);
  await assertDirectory(dirPath);

  const buffer = decodeContent(input.content, input.encoding ?? "utf8");
  if (buffer.byteLength > MAX_SAVE_BYTES) {
    throw new Error(
      `Файл больше ${Math.round(MAX_SAVE_BYTES / 1024 / 1024)} МБ`,
    );
  }

  const targetPath = path.join(dirPath, fileName);
  const existing = await fs.lstat(targetPath).catch(() => null);
  if (existing?.isDirectory() === true) {
    throw new Error(`По пути ${targetPath} уже находится каталог`);
  }

  const tempPath = path.join(
    dirPath,
    `.${fileName}.${randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    await fs.writeFile(tempPath, buffer, { mode: 0o644 });
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw new Error(
      `Не удалось сохранить файл: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return { savedPath: targetPath, bytes: buffer.byteLength };
}
