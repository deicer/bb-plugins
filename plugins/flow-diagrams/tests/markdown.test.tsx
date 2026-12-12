// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isSafeUrl,
  parseInlineTokens,
  parseMarkdownBlocks,
  prefixMarkdownLines,
  toggleMarkdownCheckbox,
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
