// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  detectWikiTrigger,
  filterWikiTargets,
  insertWikiCompletion,
  isSafeUrl,
  parseInlineTokens,
  parseMarkdownBlocks,
  prefixMarkdownLines,
  resolveWikiTarget,
  toggleMarkdownCheckbox,
  type WikiTarget,
} from "../src/markdown.ts";
import { MarkdownView } from "../src/ui/MarkdownView.tsx";

afterEach(cleanup);

describe("inline tokens", () => {
  it("parses bold, italic, strike, code and links", () => {
    const tokens = parseInlineTokens(
      "**жирный** *курсив* ~~зачёркнуто~~ `код` [ссылка](https://example.com)",
    );
    expect(tokens.map((token) => token.type)).toEqual([
      "bold",
      "text",
      "italic",
      "text",
      "strike",
      "text",
      "code",
      "text",
      "link",
    ]);
    const link = tokens.find((token) => token.type === "link");
    expect(link).toMatchObject({ text: "ссылка", href: "https://example.com" });
  });

  it("drops unsafe link schemes entirely", () => {
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,<script>1</script>",
      "vbscript:msgbox(1)",
    ]) {
      expect(isSafeUrl(url)).toBe(false);
      const tokens = parseInlineTokens(`[опасно](${url})`);
      expect(tokens.some((token) => token.type === "link")).toBe(false);
      expect(
        tokens.some(
          (token) => token.type === "text" && token.text.includes(url),
        ),
      ).toBe(false);
    }
    expect(isSafeUrl("mailto:hi@example.com")).toBe(true);
  });
});

describe("regressions", () => {
  it("does not italicize snake_case identifiers", () => {
    const tokens = parseInlineTokens("diagrams_move_folder и a_b_c");
    expect(tokens).toEqual([
      { type: "text", text: "diagrams_move_folder и a_b_c" },
    ]);
    const italic = parseInlineTokens("это _курсив_ текст");
    expect(italic.some((token) => token.type === "italic")).toBe(true);
  });

  it("rejects control characters in URLs", () => {
    expect(isSafeUrl("https://example.com/a\nb")).toBe(false);
    expect(isSafeUrl("https://example.com/\u0000")).toBe(false);
    expect(isSafeUrl("https://example.com")).toBe(true);
  });

  it("parses pathological bracket input in linear time", () => {
    const start = performance.now();
    parseInlineTokens("[".repeat(50_000));
    parseInlineTokens("[a](".repeat(12_500));
    const elapsed = performance.now() - start;
    // O(n²) backtracking took seconds here; 200 ms already catches it.
    expect(elapsed).toBeLessThan(200);
  });
});

describe("block parsing", () => {
  it("parses headings, code fences, quotes, lists and rules", () => {
    const blocks = parseMarkdownBlocks(
      [
        "# H1",
        "## H2",
        "Текст **жирный**",
        "```mermaid",
        "flowchart TD",
        "```",
        "> цитата",
        "- один",
        "- [ ] два",
        "- [x] три",
        "1. первый",
        "---",
      ].join("\n"),
    );
    expect(blocks.map((block) => block.type)).toEqual([
      "heading",
      "heading",
      "paragraph",
      "code",
      "quote",
      "list",
      "list",
      "hr",
    ]);
    const code = blocks[3];
    expect(code).toMatchObject({ language: "mermaid", text: "flowchart TD" });
    const checklist = blocks[5];
    expect(checklist).toMatchObject({ type: "list", ordered: false });
    if (checklist?.type === "list") {
      expect(checklist.items.map((item) => item.checked)).toEqual([
        null,
        false,
        true,
      ]);
      expect(checklist.items[1]?.lineIndex).toBe(8);
    }
  });

  it("keeps checkbox toggling limited to the requested line", () => {
    const source = "# Список\n\n- [ ] один\n- [x] два\n- обычный";
    const toggled = toggleMarkdownCheckbox(source, 2);
    expect(toggled).toBe("# Список\n\n- [x] один\n- [x] два\n- обычный");
    expect(toggleMarkdownCheckbox(toggled, 3)).toContain("- [ ] два");
    expect(toggleMarkdownCheckbox(source, 0)).toBe(source);
    expect(toggleMarkdownCheckbox(source, 99)).toBe(source);
  });

  it("toggles CRLF lines without losing the carriage return", () => {
    const source = "# Список\r\n\r\n- [ ] один\r\n- [x] два\r\n";
    const toggled = toggleMarkdownCheckbox(source, 2);
    expect(toggled).toBe("# Список\r\n\r\n- [x] один\r\n- [x] два\r\n");
    expect(toggleMarkdownCheckbox(toggled, 3)).toBe(
      "# Список\r\n\r\n- [x] один\r\n- [ ] два\r\n",
    );
  });

  it("toggles an empty task item and parses it", () => {
    const source = "- [ ]";
    expect(toggleMarkdownCheckbox(source, 0)).toBe("- [x]");
    const blocks = parseMarkdownBlocks(source);
    const list = blocks[0];
    expect(list?.type).toBe("list");
    if (list?.type === "list") {
      expect(list.items[0]?.checked).toBe(false);
      expect(list.items[0]?.tokens).toEqual([]);
    }
  });

  it("prefixes from the real start of a leading-newline document", () => {
    expect(prefixMarkdownLines("\nТекст", 0, 0, "## ")).toEqual({
      next: "## \nТекст",
      caret: 3,
    });
    expect(prefixMarkdownLines("a\nb", 2, 3, "- ").next).toBe("a\n- b");
  });
});

describe("MarkdownView", () => {
  it("never injects raw HTML", () => {
    const { container } = render(
      <MarkdownView source={'<img src="x" onerror="alert(1)"> и <script>alert(2)</script>'} />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain("<img");
  });

  it("renders safe links and rejects javascript links", () => {
    const { container } = render(
      <MarkdownView
        source={
          "[ok](https://example.com) и [bad](javascript:alert(1))"
        }
      />,
    );
    const links = container.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("https://example.com");
    expect(links[0]?.getAttribute("rel")).toContain("noopener");
    expect(container.textContent).toContain("bad");
    expect(container.innerHTML).not.toContain("javascript:");
  });

  it("toggles a checklist item through React state", () => {
    const onToggle = vi.fn();
    render(
      <MarkdownView
        source={"- [ ] первый\n- [x] второй"}
        onToggleCheckbox={onToggle}
      />,
    );
    const checkbox = screen.getByRole("checkbox", {
      name: "Отметить пункт выполненным",
    });
    fireEvent.click(checkbox);
    expect(onToggle).toHaveBeenCalledWith(0);
  });
});

describe("wiki-links", () => {
  const targets: WikiTarget[] = [
    { kind: "diagram", id: "diag_1", title: "Спека" },
    { kind: "note", id: "note_1", title: "Спека" },
    { kind: "note", id: "note_2", title: "Идеи" },
  ];

  it("parses [[Target]] and [[Target|Alias]]", () => {
    expect(parseInlineTokens("См. [[Идеи]]")).toEqual([
      { type: "text", text: "См. " },
      { type: "wikilink", target: "Идеи", label: "Идеи" },
    ]);
    expect(parseInlineTokens("[[Идеи|список идей]]")).toEqual([
      { type: "wikilink", target: "Идеи", label: "список идей" },
    ]);
    expect(parseInlineTokens("[[ Спека.md ]]")).toEqual([
      { type: "wikilink", target: "Спека.md", label: "Спека.md" },
    ]);
  });

  it("keeps an empty [[  ]] as literal text", () => {
    expect(parseInlineTokens("[[  ]]")).toEqual([
      { type: "text", text: "[[  ]]" },
    ]);
  });

  it("does not treat a wiki-link as a Markdown link", () => {
    const tokens = parseInlineTokens("[[Идеи]] и [сайт](https://example.com)");
    expect(tokens[0]).toMatchObject({ type: "wikilink", target: "Идеи" });
    expect(tokens.at(-1)).toMatchObject({
      type: "link",
      href: "https://example.com",
    });
  });

  it("scans 100k opening brackets in linear time (no ReDoS)", () => {
    const start = performance.now();
    parseInlineTokens("[[".repeat(50_000));
    parseInlineTokens("[[a|".repeat(25_000));
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(50);
  });

  it("resolves case-insensitively, ignoring whitespace and .md", () => {
    expect(resolveWikiTarget(" идеи ", targets)).toMatchObject({
      id: "note_2",
    });
    expect(resolveWikiTarget("спека", targets)).toMatchObject({
      kind: "note",
      id: "note_1",
    });
    expect(resolveWikiTarget("Спека.md", targets)).toMatchObject({
      id: "note_1",
    });
    expect(resolveWikiTarget("Неизвестно", targets)).toBeNull();
    expect(resolveWikiTarget("   ", targets)).toBeNull();
  });

  it("renders clickable resolved and unresolved links", () => {
    const onOpen = vi.fn();
    const { unmount } = render(
      <MarkdownView
        source="См. [[Идеи]] и [[Новая схема.md]]"
        wikiTargets={targets}
        onOpenWikiLink={onOpen}
      />,
    );

    fireEvent.click(screen.getByLabelText("Открыть «Идеи»"));
    expect(onOpen).toHaveBeenLastCalledWith("Идеи", {
      kind: "note",
      id: "note_2",
      title: "Идеи",
    });

    fireEvent.click(
      screen.getByLabelText("Создать заметку «Новая схема».md и открыть"),
    );
    expect(onOpen).toHaveBeenLastCalledWith("Новая схема.md", null);
    unmount();
  });

  it("renders alias labels and plain text without a handler", () => {
    const onOpen = vi.fn();
    const first = render(
      <MarkdownView
        source="[[Идеи|нажми меня]]"
        wikiTargets={targets}
        onOpenWikiLink={onOpen}
      />,
    );
    expect(screen.getByText("нажми меня")).toBeTruthy();
    first.unmount();

    const plain = render(<MarkdownView source="[[Идеи]]" />);
    expect(plain.container.querySelector("button")).toBeNull();
    expect(plain.container.textContent).toContain("Идеи");
  });
});

describe("review regressions: wiki-link resolution", () => {
  it("prefers an exact-case title before a case-insensitive one", () => {
    const targets: WikiTarget[] = [
      { kind: "note", id: "note_lower", title: "спека" },
      { kind: "note", id: "note_exact", title: "Спека" },
    ];
    expect(resolveWikiTarget("Спека", targets)?.id).toBe("note_exact");
    expect(resolveWikiTarget("СПЕКА", targets)?.id).toBe("note_lower");
  });

  it("keeps [[.md]] literal instead of offering an empty note name", () => {
    const onOpen = vi.fn();
    const { container } = render(
      <MarkdownView
        source="См. [[.md]]"
        wikiTargets={targetsFixture()}
        onOpenWikiLink={onOpen}
      />,
    );
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).toContain(".md");
  });
});

function targetsFixture(): WikiTarget[] {
  return [{ kind: "note", id: "note_1", title: "Идеи" }];
}

describe("wiki-link autocomplete", () => {
  it("detects an open [[ right before the caret", () => {
    const source = "См. [[Иде";
    expect(detectWikiTrigger(source, source.length)).toEqual({
      start: 4,
      query: "Иде",
    });
    expect(detectWikiTrigger("[[", 2)).toEqual({ start: 0, query: "" });
    // An auto-closed link keeps working while the caret sits on the `]]`.
    expect(detectWikiTrigger("[[Иде]]", 5)).toEqual({
      start: 0,
      query: "Иде",
    });
  });

  it("ignores closed links, other brackets, pipes and other lines", () => {
    for (const [source, caret] of [
      ["[[Идеи]]", 8],
      ["[[Идеи]] ещё", 11],
      ["[[a|b", 5],
      ["[[a[b", 5],
      ["первая строка\n[[Вторая", 23],
      ["без ссылок", 10],
      ["[[x", 0],
    ] as const) {
      expect(detectWikiTrigger(source, caret), source).toBeNull();
    }
  });

  it("never hijacks the caret inside an already closed link", () => {
    const closed = "См. [[Архитектура]] и ещё";
    // Offsets 6..16 are inside the typed title; 17/18 sit on the `]]`.
    for (const offset of [7, 10, 13, 16]) {
      expect(detectWikiTrigger(closed, offset), `offset ${offset}`).toBeNull();
    }
    // A different, still-open link on the same line is unaffected.
    const mixed = "[[Архитектура]] и [[Нов";
    expect(detectWikiTrigger(mixed, mixed.length)).toEqual({
      start: 18,
      query: "Нов",
    });
    // A closed link on the PREVIOUS line never blocks a new one.
    const multiline = "[[Архитектура]]\n[[Нов";
    expect(detectWikiTrigger(multiline, multiline.length)).toEqual({
      start: 16,
      query: "Нов",
    });
  });

  it("ranks exact, prefix and substring matches, notes first", () => {
    const targets: WikiTarget[] = [
      { kind: "diagram", id: "d1", title: "Идеи" },
      { kind: "note", id: "n1", title: "Идеи" },
      { kind: "note", id: "n2", title: "Идеи для схемы" },
      { kind: "note", id: "n3", title: "Мои идеи" },
      { kind: "note", id: "n4", title: "Другое" },
    ];
    expect(filterWikiTargets(targets, "идеи").map((entry) => entry.id)).toEqual(
      ["n1", "d1", "n2", "n3"],
    );
    expect(filterWikiTargets(targets, "Идеи для").map((entry) => entry.id)).toEqual([
      "n2",
    ]);
    // An empty query lists notes alphabetically before diagrams.
    expect(filterWikiTargets(targets, "", 2).map((entry) => entry.id)).toEqual([
      "n4",
      "n1",
    ]);
    expect(filterWikiTargets(targets, "идеи", 1).map((entry) => entry.id)).toEqual([
      "n1",
    ]);
    expect(filterWikiTargets(targets, "нет такого")).toEqual([]);
  });

  it("inserts a completion and swallows an auto-closed ]]", () => {
    const open = detectWikiTrigger("См. [[Иде", 9);
    expect(open).not.toBeNull();
    const plain = insertWikiCompletion("См. [[Иде", open!, 9, "Идеи");
    expect(plain.text).toBe("См. [[Идеи]]");
    expect(plain.nextCaret).toBe("См. [[Идеи]]".length);

    const closed = detectWikiTrigger("[[Иде", 5);
    const swallowed = insertWikiCompletion("[[Иде]] хвост", closed!, 5, "Идеи");
    expect(swallowed.text).toBe("[[Идеи]] хвост");
    expect(swallowed.nextCaret).toBe(8);
  });

  it("neutralizes brackets and pipes typed into a title", () => {
    const trigger = detectWikiTrigger("[[", 2);
    const result = insertWikiCompletion("[[", trigger!, 2, "a]]|b[c");
    expect(result.text).toBe("[[a b c]]");
    expect(insertWikiCompletion("[[", trigger!, 2, "   ").text).toBe("[[");
  });
});

describe("image tokens", () => {
  it("parses ![alt](.assets/…) before Markdown links", () => {
    const tokens = parseInlineTokens(
      "Текст ![схема](../.assets/img.png) и [сайт](https://example.com)",
    );
    expect(tokens[1]).toEqual({
      type: "image",
      alt: "схема",
      src: "../.assets/img.png",
    });
    expect(tokens.at(-1)).toMatchObject({
      type: "link",
      href: "https://example.com",
    });
    expect(parseInlineTokens("![](./pic.png)")[0]).toEqual({
      type: "image",
      alt: "",
      src: "./pic.png",
    });
  });

  it("scans 100k opening image brackets in linear time (no ReDoS)", () => {
    const start = performance.now();
    parseInlineTokens("![".repeat(50_000));
    parseInlineTokens("![a](".repeat(25_000));
    const elapsed = performance.now() - start;
    // Quadratic backtracking took seconds here; 50 ms already catches it.
    expect(elapsed).toBeLessThan(50);
  });
});

describe("MarkdownView images", () => {
  it("loads a local .assets image through the store", async () => {
    const loadAsset = vi.fn(async () => ({
      dataBase64: "AAAA",
      mime: "image/png",
    }));
    const { container } = render(
      <MarkdownView
        source="![схема](.assets/img.png)"
        loadAsset={loadAsset}
        storageScope="fs:/tmp/store"
      />,
    );
    const image = await screen.findByRole("img");
    expect(loadAsset).toHaveBeenCalledWith("img.png");
    expect(image.getAttribute("src")).toBe("data:image/png;base64,AAAA");
    expect(image.getAttribute("alt")).toBe("схема");
    expect(container.innerHTML).not.toContain("javascript:");
  });

  it("never renders javascript: or raw data: images", () => {
    for (const source of [
      "![x](javascript:alert(1))",
      "![x](data:image/png;base64,AAAA)",
    ]) {
      const { container, unmount } = render(<MarkdownView source={source} />);
      expect(container.querySelector("img")).toBeNull();
      expect(container.innerHTML).not.toContain("javascript:");
      expect(container.innerHTML).not.toContain("data:image");
      unmount();
    }
  });

  it("renders an external https image as a safe link, never a request", async () => {
    const loadAsset = vi.fn(async () => null);
    const { container } = render(
      <MarkdownView
        source="![схема](https://example.com/a.png)"
        loadAsset={loadAsset}
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://example.com/a.png");
    expect(link?.getAttribute("rel")).toContain("noopener");
    expect(loadAsset).not.toHaveBeenCalled();
  });

  it("refuses a stored image with a non-allow-listed mime", async () => {
    const { container } = render(
      <MarkdownView
        source="![x](.assets/bad-mime.png)"
        loadAsset={async () => ({ dataBase64: "AAAA", mime: "text/html" })}
      />,
    );
    expect(
      await screen.findByText("Не удалось загрузить картинку"),
    ).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
    expect(container.innerHTML).not.toContain("data:text/html");
  });

  it("reloads the image when the storage scope changes", async () => {
    const loadAsset = vi.fn(async () => ({
      dataBase64: "AAAA",
      mime: "image/png",
    }));
    const { rerender } = render(
      <MarkdownView
        source="![a](.assets/scope-test.png)"
        loadAsset={loadAsset}
        storageScope="kv-scope-test"
      />,
    );
    const first = await screen.findByRole("img");
    expect(first.getAttribute("src")).toContain("AAAA");

    loadAsset.mockImplementation(async () => ({
      dataBase64: "BBBB",
      mime: "image/png",
    }));
    rerender(
      <MarkdownView
        source="![a](.assets/scope-test.png)"
        loadAsset={loadAsset}
        storageScope="fs-scope-test"
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("img").getAttribute("src")).toContain("BBBB");
    });
    expect(loadAsset).toHaveBeenCalledTimes(2);
  });

  it("shows a quiet placeholder when the asset is missing", async () => {
    render(
      <MarkdownView
        source="![схема](.assets/gone.png)"
        loadAsset={async () => null}
      />,
    );
    expect(
      await screen.findByText("Не удалось загрузить картинку"),
    ).toBeTruthy();
  });
});
