import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_ASSET_BYTES,
  bytesToBase64,
  decodeImageBase64,
  detectImageMime,
  extractAssetNameFromSrc,
  pickClipboardImage,
  relativeAssetSrc,
  rewriteRelativeAssetPaths,
  validateAssetName,
} from "../src/assets.ts";
import { createFsStore } from "../src/fs-storage.ts";
import { createDefaultDiagram } from "../src/graph.ts";
import { createKvStore, migrateStore } from "../src/storage-backend.ts";
import type { KvLike } from "../src/storage.ts";

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x00]);
const WEBP = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

/** The real host caps one KV value at 256 KB of JSON. */
const KV_VALUE_MAX_BYTES = 256 * 1024;

interface MemoryKv extends KvLike {
  map: Map<string, unknown>;
  /** Number of `set` calls that were rejected for exceeding the value limit. */
  rejected: number;
}

/**
 * KV double with the host's per-value limit. `failOnKey` makes one write fail,
 * so partial-chunk cleanup can be asserted.
 */
function memoryKv(
  options: { maxBytes?: number; failOnKey?: string } = {},
): MemoryKv {
  const map = new Map<string, unknown>();
  const maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY;
  const kv: MemoryKv = {
    map,
    rejected: 0,
    async get<T>(key: string) {
      return map.get(key) as T | undefined;
    },
    async set(key: string, value: unknown) {
      if (options.failOnKey !== undefined && key === options.failOnKey) {
        throw new Error("kv write failed");
      }
      if (Buffer.byteLength(JSON.stringify(value) ?? "", "utf8") > maxBytes) {
        kv.rejected += 1;
        throw new Error("kv value too large");
      }
      map.set(key, value);
    },
    async delete(key: string) {
      map.delete(key);
    },
    async list(prefix = "") {
      return [...map.keys()].filter((key) => key.startsWith(prefix));
    },
  };
  return kv;
}

/** ~350 KB PNG: bigger than one 256 KB KV value, so it must be chunked. */
function bigPng(bytes = 350_000): Uint8Array {
  const image = new Uint8Array(bytes);
  image.set(PNG);
  return image;
}

let root = "";

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "flow-assets-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("magic-byte detection", () => {
  it("accepts PNG, JPEG, WebP and GIF", () => {
    expect(detectImageMime(PNG)).toBe("image/png");
    expect(detectImageMime(JPEG)).toBe("image/jpeg");
    expect(detectImageMime(WEBP)).toBe("image/webp");
    expect(detectImageMime(GIF)).toBe("image/gif");
    expect(detectImageMime(Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]))).toBe(
      "image/gif",
    );
  });

  it("rejects SVG, HTML, plain text and truncated headers", () => {
    const samples = [
      text('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'),
      text("<html><body>hi</body></html>"),
      text("просто текст"),
      Uint8Array.from([0x89, 0x50]),
      Uint8Array.from([0xff, 0xd8]),
      Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x38, 0x61]),
      Uint8Array.from([0x52, 0x49, 0x46, 0x46, 1, 2]),
      new Uint8Array(0),
    ];
    for (const sample of samples) {
      expect(detectImageMime(sample)).toBeNull();
    }
  });
});

describe("base64 decoding", () => {
  it("decodes a valid PNG and returns the detected mime", () => {
    const decoded = decodeImageBase64(bytesToBase64(PNG));
    expect(decoded.mime).toBe("image/png");
    expect([...decoded.bytes]).toEqual([...PNG]);
  });

  it("rejects an SVG payload disguised as base64", () => {
    expect(() =>
      decodeImageBase64(bytesToBase64(text("<svg></svg>"))),
    ).toThrow(/PNG, JPEG, WebP или GIF/u);
  });

  it("rejects data URLs, broken base64 and oversized payloads", () => {
    expect(() =>
      decodeImageBase64(`data:image/png;base64,${bytesToBase64(PNG)}`),
    ).toThrow(/base64/u);
    expect(() => decodeImageBase64("@@@@")).toThrow(/base64/u);
    expect(() => decodeImageBase64("")).toThrow(/Пустые/u);
    // One byte over the limit, encoded honestly.
    const huge = new Uint8Array(MAX_ASSET_BYTES + 1);
    huge.set(PNG);
    expect(() => decodeImageBase64(bytesToBase64(huge))).toThrow(/5 МБ/u);
  });
});

describe("asset names", () => {
  it("accepts simple image names and rejects traversal", () => {
    expect(validateAssetName("shot_2024-01.png")).toBe("shot_2024-01.png");
    expect(validateAssetName("a.webp")).toBe("a.webp");
    for (const bad of [
      "../evil.png",
      "dir/img.png",
      "dir\\img.png",
      "img.svg",
      "img.PNG",
      ".hidden.png",
      "a b.png",
      "img.png\0.png",
      `${"a".repeat(81)}.png`,
      "",
    ]) {
      expect(() => validateAssetName(bad), bad).toThrow();
    }
  });

  it("extracts names at depth 0, 1 and 2 and rejects everything else", () => {
    expect(extractAssetNameFromSrc(".assets/img.png")).toBe("img.png");
    expect(extractAssetNameFromSrc("../.assets/img.png")).toBe("img.png");
    expect(extractAssetNameFromSrc("../../.assets/img.png")).toBe("img.png");
    expect(extractAssetNameFromSrc("../../.assets/img.gif")).toBe("img.gif");
    for (const bad of [
      "../../../.assets/img.png",
      "../img.png",
      ".assets/../secret.png",
      "https://example.com/a.png",
      ".assets/img.svg",
      ".assets/sub/img.png",
      "",
    ]) {
      expect(extractAssetNameFromSrc(bad), bad).toBeNull();
    }
  });

  it("builds relative paths for every folder depth", () => {
    expect(relativeAssetSrc(0, "img.png")).toBe(".assets/img.png");
    expect(relativeAssetSrc(1, "img.png")).toBe("../.assets/img.png");
    expect(relativeAssetSrc(2, "img.png")).toBe("../../.assets/img.png");
    expect(() => relativeAssetSrc(0, "../x.png")).toThrow();
  });
});

describe("fs store assets", () => {
  it("writes a real file into .assets/ and reads it back", async () => {
    const store = createFsStore(root);
    const saved = await store.saveAsset(PNG, "image/png");
    expect(saved.fileName).toMatch(/^img_[a-z0-9_]+\.png$/u);
    expect(saved.bytes).toBe(PNG.length);

    const files = await readdir(path.join(root, ".assets"));
    expect(files).toContain(saved.fileName);

    const read = await store.readAsset(saved.fileName);
    expect(read?.mime).toBe("image/png");
    expect([...Buffer.from(read?.dataBase64 ?? "", "base64")]).toEqual([...PNG]);
    expect(await store.listAssets()).toContain(saved.fileName);
  });

  it("ignores non-image files in .assets/ and bad stored bytes", async () => {
    const store = createFsStore(root);
    await mkdir(path.join(root, ".assets"), { recursive: true });
    await writeFile(path.join(root, ".assets", "note.txt"), "hi");
    await writeFile(path.join(root, ".assets", "fake.png"), "<svg></svg>");

    expect(await store.listAssets()).toEqual(["fake.png"]);
    expect(await store.readAsset("fake.png")).toBeNull();
    expect(await store.readAsset("missing.png")).toBeNull();
    await expect(store.readAsset("../evil.png")).rejects.toThrow();
  });

  it("rejects a mismatch between the claimed mime and the bytes", async () => {
    const store = createFsStore(root);
    await expect(store.saveAsset(PNG, "image/jpeg")).rejects.toThrow(
      /не совпадает/u,
    );
    await expect(
      store.saveAsset(text("<svg/>"), "image/png"),
    ).rejects.toThrow(/PNG, JPEG, WebP или GIF/u);
  });

  it("keeps an explicit filename verbatim", async () => {
    const store = createFsStore(root);
    const saved = await store.saveAsset(PNG, "image/png", "diagram-shot.png");
    expect(saved.fileName).toBe("diagram-shot.png");
    expect(await store.listAssets()).toEqual(["diagram-shot.png"]);
  });
});

describe("kv store assets", () => {
  it("stores, reads and lists images by filename", async () => {
    const kv = memoryKv();
    const store = createKvStore(kv);
    const saved = await store.saveAsset(WEBP, "image/webp", "shot.webp");
    expect(saved).toEqual({ fileName: "shot.webp", mime: "image/webp", bytes: WEBP.length });

    const read = await store.readAsset("shot.webp");
    expect(read?.mime).toBe("image/webp");
    expect(bytesToBase64(WEBP)).toBe(read?.dataBase64);
    expect(await store.listAssets()).toEqual(["shot.webp"]);
    expect(await store.readAsset("nope.webp")).toBeNull();
  });

  it("lists assets straight from the keys, ignoring chunk rows", async () => {
    const kv = memoryKv();
    const store = createKvStore(kv);
    await store.saveAsset(GIF, "image/gif", "anim.gif");
    await store.saveAsset(PNG, "image/png", "shot.png");
    expect(await store.listAssets()).toEqual(["anim.gif", "shot.png"]);
    // Chunk keys of a real payload are never mistaken for images…
    await store.saveAsset(bigPng(), "image/png", "big.png");
    expect(await store.listAssets()).toEqual([
      "anim.gif",
      "big.png",
      "shot.png",
    ]);
    // …and foreign keys are ignored entirely.
    await kv.set("asset:notes:chunk:0", "x");
    await kv.set("asset:not-an-image.txt", "x");
    expect(await store.listAssets()).toEqual([
      "anim.gif",
      "big.png",
      "shot.png",
    ]);
  });

  it("stores a 350 KB image as chunks under the 256 KB host limit", async () => {
    const kv = memoryKv({ maxBytes: KV_VALUE_MAX_BYTES });
    const store = createKvStore(kv);
    const image = bigPng();

    const saved = await store.saveAsset(image, "image/png", "big.png");
    expect(saved.fileName).toBe("big.png");
    expect(kv.rejected).toBe(0);
    expect(kv.map.has("asset:big.png:chunk:1")).toBe(true);
    // The manifest stays tiny; the payload never sits in one value.
    expect(kv.map.has("asset:big.png")).toBe(true);

    const read = await store.readAsset("big.png");
    expect(read?.mime).toBe("image/png");
    expect(read?.dataBase64).toBe(bytesToBase64(image));
    expect(await store.listAssets()).toEqual(["big.png"]);
  });

  it("keeps reading a legacy single-value asset row", async () => {
    const kv = memoryKv();
    const store = createKvStore(kv);
    await kv.set("asset:legacy.png", {
      dataBase64: bytesToBase64(PNG),
      mime: "image/png",
    });
    expect((await store.readAsset("legacy.png"))?.mime).toBe("image/png");
    expect(await store.listAssets()).toEqual(["legacy.png"]);
  });

  it("drops every chunk when a manifest write fails", async () => {
    const kv = memoryKv({ failOnKey: "asset:broken.png" });
    const store = createKvStore(kv);
    await expect(
      store.saveAsset(bigPng(), "image/png", "broken.png"),
    ).rejects.toThrow(/kv write failed/u);
    expect(kv.map.has("asset:broken.png")).toBe(false);
    expect([...kv.map.keys()].some((key) => key.startsWith("asset:broken.png:chunk:"))).toBe(
      false,
    );
    expect(await store.listAssets()).toEqual([]);
  });

  it("deletes stale chunks when an asset shrinks", async () => {
    const kv = memoryKv();
    const store = createKvStore(kv);
    await store.saveAsset(bigPng(), "image/png", "shot.png");
    expect(kv.map.has("asset:shot.png:chunk:1")).toBe(true);
    await store.saveAsset(PNG, "image/png", "shot.png");
    expect(kv.map.has("asset:shot.png:chunk:1")).toBe(false);
    expect((await store.readAsset("shot.png"))?.dataBase64).toBe(
      bytesToBase64(PNG),
    );
  });

  it("rejects empty and oversized payloads before writing", async () => {
    const kv = memoryKv();
    const store = createKvStore(kv);
    await expect(store.saveAsset(new Uint8Array(0), "image/png")).rejects.toThrow(
      /Пустой/u,
    );
    const huge = new Uint8Array(MAX_ASSET_BYTES + 1);
    huge.set(PNG);
    await expect(store.saveAsset(huge, "image/png")).rejects.toThrow(/5 МБ/u);
    expect(kv.map.size).toBe(0);
  });

  it("rejects corrupted stored rows instead of returning them", async () => {
    const kv = memoryKv();
    const store = createKvStore(kv);
    await kv.set("asset:broken.png", { dataBase64: "////", mime: "image/png" });
    expect(await store.readAsset("broken.png")).toBeNull();
  });
});

describe("migrateStore keeps assets", () => {
  it("copies images KV → disk with the exact filename", async () => {
    const from = createKvStore(memoryKv());
    await from.saveAsset(PNG, "image/png", "shot.png");
    await from.saveDiagram(createDefaultDiagram("Схема", "diag_assets"));
    const to = createFsStore(root);

    const result = await migrateStore(from, to);
    expect(result.migratedAssets).toBe(1);
    expect(await to.listAssets()).toEqual(["shot.png"]);
    const read = await to.readAsset("shot.png");
    expect(read?.mime).toBe("image/png");
    expect(read?.dataBase64).toBe(bytesToBase64(PNG));

    // Idempotent: a second run copies nothing.
    const again = await migrateStore(from, to);
    expect(again.migratedAssets).toBe(0);
  });

  it("copies images disk → KV with the exact filename", async () => {
    const from = createFsStore(root);
    await from.saveAsset(JPEG, "image/jpeg", "photo.jpg");
    const to = createKvStore(memoryKv());

    expect((await migrateStore(from, to)).migratedAssets).toBe(1);
    expect(await to.listAssets()).toEqual(["photo.jpg"]);
    expect((await to.readAsset("photo.jpg"))?.dataBase64).toBe(
      bytesToBase64(JPEG),
    );
  });

  it("migrates a large image FS → KV without hitting the value limit", async () => {
    const from = createFsStore(root);
    const kv = memoryKv({ maxBytes: KV_VALUE_MAX_BYTES });
    const to = createKvStore(kv);
    await from.saveAsset(bigPng(), "image/png", "big-shot.png");

    expect((await migrateStore(from, to)).migratedAssets).toBe(1);
    expect(kv.rejected).toBe(0);
    expect(await to.listAssets()).toEqual(["big-shot.png"]);
    const read = await to.readAsset("big-shot.png");
    expect(read?.dataBase64).toBe(bytesToBase64(bigPng()));

    // And back: KV → disk keeps the exact filename for the Markdown link.
    const targetRoot = await mkdtemp(path.join(tmpdir(), "flow-assets-back-"));
    try {
      const back = createFsStore(targetRoot);
      expect((await migrateStore(to, back)).migratedAssets).toBe(1);
      expect(await back.listAssets()).toEqual(["big-shot.png"]);
    } finally {
      await rm(targetRoot, { recursive: true, force: true });
    }
  });
});

describe("relative asset paths", () => {
  it("re-points every local image at the new folder depth", () => {
    expect(rewriteRelativeAssetPaths("![a](.assets/x.png)", 1)).toBe(
      "![a](../.assets/x.png)",
    );
    expect(rewriteRelativeAssetPaths("![a](../.assets/x.png)", 2)).toBe(
      "![a](../../.assets/x.png)",
    );
    expect(rewriteRelativeAssetPaths("![a](../../.assets/x.webp)", 0)).toBe(
      "![a](.assets/x.webp)",
    );
    expect(
      rewriteRelativeAssetPaths("a\n![one](.assets/a.png) ![two](.assets/b.gif)\n", 2),
    ).toBe("a\n![one](../../.assets/a.png) ![two](../../.assets/b.gif)\n");
  });

  it("never touches absolute paths, URLs or non-image files", () => {
    for (const source of [
      "![a](https://example.com/.assets/x.png)",
      "![a](/var/media/.assets/x.png)",
      "![a](.assets/x.svg)",
      "![a](./pics/x.png)",
      "![a](.assets/sub/x.png)",
    ]) {
      expect(rewriteRelativeAssetPaths(source, 2), source).toBe(source);
    }
  });
});

describe("clipboard image picker", () => {
  const file = new File([Uint8Array.from(PNG)], "shot.png", {
    type: "image/png",
  });

  it("prefers files and falls back to items", () => {
    expect(pickClipboardImage({ files: [file] })).toBe(file);
    expect(
      pickClipboardImage({
        files: [],
        items: [
          { kind: "string", type: "text/plain", getAsFile: () => null },
          { kind: "file", type: "image/png", getAsFile: () => file },
        ],
      }),
    ).toBe(file);
  });

  it("returns null for text-only or empty payloads", () => {
    expect(pickClipboardImage(null)).toBeNull();
    expect(pickClipboardImage(undefined)).toBeNull();
    expect(pickClipboardImage({ files: [], items: [] })).toBeNull();
    expect(
      pickClipboardImage({
        files: [],
        items: [
          { kind: "string", type: "text/plain", getAsFile: () => null },
        ],
      }),
    ).toBeNull();
    expect(
      pickClipboardImage({
        files: [],
        items: [{ kind: "file", type: "image/png", getAsFile: () => null }],
      }),
    ).toBeNull();
  });
});

describe("asset symlink safety", () => {
  it("never reads, writes or lists through a symlink escaping the store", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "flow-outside-"));
    try {
      await symlink(outside, path.join(root, ".assets"), "dir");
      const store = createFsStore(root);

      expect(await store.listAssets()).toEqual([]);
      await expect(store.saveAsset(PNG, "image/png")).rejects.toThrow(
        /Символическая ссылка|пределы/u,
      );
      await expect(store.readAsset("evil.png")).rejects.toThrow(
        /Символическая ссылка|пределы/u,
      );
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("still creates .assets for a normal store", async () => {
    const store = createFsStore(root);
    await store.saveAsset(PNG, "image/png", "ok.png");
    expect((await stat(path.join(root, ".assets", "ok.png"))).isFile()).toBe(
      true,
    );
  });
});
