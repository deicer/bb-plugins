import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_SAVE_BYTES,
  listDirectory,
  resolveDirectory,
  saveFileToDisk,
} from "../src/disk-save.ts";

let workDir = "";

beforeEach(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "flow-diagrams-"));
});

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

describe("resolveDirectory", () => {
  it("expands the named shortcuts", () => {
    expect(resolveDirectory("home")).toBe(resolveDirectory(""));
    expect(resolveDirectory("downloads")).toContain("Downloads");
    expect(resolveDirectory("desktop")).toContain("Desktop");
  });

  it("rejects NUL bytes", () => {
    expect(() => resolveDirectory("bad\0path")).toThrow(/NUL/u);
  });
});

describe("listDirectory", () => {
  it("lists only directories, sorted, with a parent link", async () => {
    await mkdir(path.join(workDir, "b-dir"));
    await mkdir(path.join(workDir, "a-dir"));
    await mkdir(path.join(workDir, ".hidden"));
    await writeFile(path.join(workDir, "note.txt"), "x");

    await writeFile(path.join(workDir, "note.txt"), "x");
    const listing = await listDirectory(workDir);
    expect(listing.currentDir).toBe(workDir);
    expect(listing.parentDir).toBe(path.dirname(workDir));
    expect(listing.files).toContain("note.txt");
    expect(listing.directories.map((entry) => path.basename(entry))).toEqual([
      "a-dir",
      "b-dir",
    ]);
    expect(listing.shortcuts.map((entry) => entry.id)).toEqual([
      "home",
      "desktop",
      "downloads",
      "documents",
    ]);
  });

  it("fails clearly for a missing directory", async () => {
    await expect(listDirectory(path.join(workDir, "missing"))).rejects.toThrow(
      /не найден/u,
    );
  });

  it("fails clearly for a file path", async () => {
    const file = path.join(workDir, "file.svg");
    await writeFile(file, "<svg/>");
    await expect(listDirectory(file)).rejects.toThrow(/не является каталогом/u);
  });
});

describe("saveFileToDisk", () => {
  it("writes UTF-8 exports atomically", async () => {
    const result = await saveFileToDisk({
      dirPath: workDir,
      fileName: "schema.svg",
      content: "<svg/>",
    });
    expect(result.savedPath).toBe(path.join(workDir, "schema.svg"));
    expect(result.bytes).toBe(6);
    expect(await readFile(result.savedPath, "utf8")).toBe("<svg/>");

    const again = await saveFileToDisk({
      dirPath: workDir,
      fileName: "schema.svg",
      content: "<svg>2</svg>",
    });
    expect(again.bytes).toBe(12);
    expect(await readFile(again.savedPath, "utf8")).toBe("<svg>2</svg>");
    expect((await readdir(workDir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("decodes base64 PNG bytes", async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const result = await saveFileToDisk({
      dirPath: workDir,
      fileName: "picture.png",
      content: bytes.toString("base64"),
      encoding: "base64",
    });
    expect(result.bytes).toBe(bytes.byteLength);
    expect(await readFile(result.savedPath)).toEqual(bytes);
  });

  it("accepts .puml, .mmd, .json and .md", async () => {
    for (const fileName of ["a.puml", "b.mmd", "c.json", "d.md"]) {
      const result = await saveFileToDisk({ dirPath: workDir, fileName, content: "x" });
      expect(result.bytes).toBe(1);
    }
  });

  it("rejects disallowed extensions", async () => {
    for (const fileName of ["evil.sh", "evil.exe", "notes.txt"]) {
      await expect(
        saveFileToDisk({ dirPath: workDir, fileName, content: "x" }),
      ).rejects.toThrow(/расширение/u);
    }
  });

  it("rejects path traversal, separators and NUL bytes", async () => {
    await expect(
      saveFileToDisk({ dirPath: workDir, fileName: "../evil.svg", content: "x" }),
    ).rejects.toThrow(/разделители|\.\./u);
    await expect(
      saveFileToDisk({ dirPath: workDir, fileName: "a/b.svg", content: "x" }),
    ).rejects.toThrow(/разделители/u);
    await expect(
      saveFileToDisk({ dirPath: workDir, fileName: "bad\0.svg", content: "x" }),
    ).rejects.toThrow(/NUL/u);
  });

  it("rejects a non-existent directory and oversized payloads", async () => {
    await expect(
      saveFileToDisk({
        dirPath: path.join(workDir, "missing"),
        fileName: "a.svg",
        content: "x",
      }),
    ).rejects.toThrow(/не найден/u);

    await expect(
      saveFileToDisk({
        dirPath: workDir,
        fileName: "big.svg",
        content: "a".repeat(MAX_SAVE_BYTES + 1),
      }),
    ).rejects.toThrow(/МБ/u);
  });

  it("rejects malformed, truncated and empty base64", async () => {
    for (const content of ["not-base64!!", "", "A", "==", "AAA", "AAAA="]) {
      await expect(
        saveFileToDisk({
          dirPath: workDir,
          fileName: "bad.png",
          content,
          encoding: "base64",
        }),
      ).rejects.toThrow(/base64/u);
    }
    await expect(
      saveFileToDisk({
        dirPath: workDir,
        fileName: "ok.png",
        content: "AAAA",
        encoding: "base64",
      }),
    ).resolves.toMatchObject({ bytes: 3 });
  });

  it("rejects Windows-forbidden characters and reserved device names", async () => {
    for (const fileName of ["a?b.svg", "a:b.svg", "a*b.svg", 'a"b.svg']) {
      await expect(
        saveFileToDisk({ dirPath: workDir, fileName, content: "x" }),
      ).rejects.toThrow(/недопустимые символы/u);
    }
    for (const fileName of ["CON.svg", "nul.json", "LPT9.puml", "aux.mmd"]) {
      await expect(
        saveFileToDisk({ dirPath: workDir, fileName, content: "x" }),
      ).rejects.toThrow(/Зарезервированное имя/u);
    }
  });

  it("writes exports with standard 0644 permissions", async () => {
    const result = await saveFileToDisk({
      dirPath: workDir,
      fileName: "mode.svg",
      content: "<svg/>",
    });
    const mode = (await stat(result.savedPath)).mode & 0o777;
    // Respect a restrictive umask: only assert the conventional mode when the
    // environment does not mask group/world read bits.
    if ((process.umask() & 0o077) === 0) {
      expect(mode).toBe(0o644);
    } else {
      expect(mode & 0o600).toBe(0o600);
    }
  });

  it("refuses to replace a directory", async () => {
    await mkdir(path.join(workDir, "taken.svg"));
    await expect(
      saveFileToDisk({ dirPath: workDir, fileName: "taken.svg", content: "x" }),
    ).rejects.toThrow(/каталог/u);
  });
});
