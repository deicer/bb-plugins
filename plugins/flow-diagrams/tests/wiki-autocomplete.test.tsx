// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WikiTarget } from "../src/markdown.ts";
import { WikiAutocomplete } from "../src/ui/WikiAutocomplete.tsx";

afterEach(cleanup);

interface FakeRect {
  top: number;
  bottom: number;
  left: number;
}

function makeAnchor(rect: FakeRect): HTMLTextAreaElement {
  const textarea = document.createElement("textarea");
  document.body.appendChild(textarea);
  // Read the LIVE object: a test mutates the rect, then fires resize/scroll.
  Object.defineProperty(textarea, "getBoundingClientRect", {
    configurable: true,
    value: () =>
      ({
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.left + 200,
        width: 200,
        height: rect.bottom - rect.top,
        x: rect.left,
        y: rect.top,
        toJSON: () => ({}),
      }) as DOMRect,
  });
  return textarea;
}

const TARGET: WikiTarget = { kind: "note", id: "note_1", title: "Идеи" };

function items() {
  return [
    { key: "note:note_1", kind: "note" as const, target: TARGET },
    {
      key: "diagram:diag_1",
      kind: "diagram" as const,
      target: { kind: "diagram" as const, id: "diag_1", title: "Схема" },
    },
  ];
}

describe("WikiAutocomplete popup", () => {
  it("renders a portal listbox with a row per item", () => {
    const anchor = makeAnchor({ top: 100, bottom: 180, left: 20 });
    render(
      <WikiAutocomplete
        anchor={anchor}
        items={items()}
        activeIndex={0}
        onSelect={() => undefined}
        onHover={() => undefined}
      />,
    );
    const listbox = screen.getByRole("listbox");
    expect(listbox.className).toContain("z-[58]");
    expect(listbox.style.position).toBe("fixed");
    expect(listbox.parentElement).toBe(document.body);
    expect(screen.getAllByRole("option")).toHaveLength(2);
    expect(
      screen.getByRole("option", { name: "Идеи" }).getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("commits a row on mouseDown without blurring the textarea", () => {
    const anchor = makeAnchor({ top: 100, bottom: 180, left: 20 });
    const onSelect = vi.fn();
    render(
      <WikiAutocomplete
        anchor={anchor}
        items={items()}
        activeIndex={0}
        onSelect={onSelect}
        onHover={() => undefined}
      />,
    );
    const row = screen.getByRole("option", { name: "Схема" });
    // `false` means the handler called preventDefault: the textarea keeps focus.
    expect(fireEvent.mouseDown(row)).toBe(false);
    expect(onSelect).toHaveBeenCalledWith(items()[1]);
  });

  it("keeps focus while the popup scrollbar is dragged", () => {
    const anchor = makeAnchor({ top: 100, bottom: 180, left: 20 });
    render(
      <WikiAutocomplete
        anchor={anchor}
        items={items()}
        activeIndex={0}
        onSelect={() => undefined}
        onHover={() => undefined}
      />,
    );
    expect(fireEvent.mouseDown(screen.getByRole("listbox"))).toBe(false);
  });

  it("repositions itself on window resize and scroll", async () => {
    const rect: FakeRect = { top: 100, bottom: 180, left: 20 };
    const anchor = makeAnchor(rect);
    render(
      <WikiAutocomplete
        anchor={anchor}
        items={items()}
        activeIndex={0}
        onSelect={() => undefined}
        onHover={() => undefined}
      />,
    );
    const listbox = screen.getByRole("listbox");
    await waitFor(() => expect(listbox.style.top).not.toBe(""));
    const below = listbox.style.top;
    expect(Number.parseInt(below, 10)).toBe(186);

    rect.top = 300;
    rect.bottom = 380;
    fireEvent(window, new Event("resize"));
    await waitFor(() => {
      expect(Number.parseInt(listbox.style.top, 10)).toBe(386);
    });

    // Near the viewport bottom the popup flips above the textarea.
    rect.top = 600;
    rect.bottom = 680;
    fireEvent.scroll(window);
    await waitFor(() => {
      expect(Number.parseInt(listbox.style.top, 10)).toBe(414);
    });
  });

  it("flips above the textarea when there is no room below", async () => {
    const anchor = makeAnchor({ top: 500, bottom: 740, left: 20 });
    render(
      <WikiAutocomplete
        anchor={anchor}
        items={items()}
        activeIndex={0}
        onSelect={() => undefined}
        onHover={() => undefined}
      />,
    );
    const listbox = screen.getByRole("listbox");
    await waitFor(() => expect(listbox.style.top).not.toBe(""));
    // Popup height 180 + gap 6 above the textarea top.
    expect(Number.parseInt(listbox.style.top, 10)).toBeLessThan(500);
  });

  it("renders nothing without an anchor or items", () => {
    const { container, rerender } = render(
      <WikiAutocomplete
        anchor={null}
        items={items()}
        activeIndex={0}
        onSelect={() => undefined}
        onHover={() => undefined}
      />,
    );
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    const anchor = makeAnchor({ top: 10, bottom: 40, left: 0 });
    rerender(
      <WikiAutocomplete
        anchor={anchor}
        items={[]}
        activeIndex={0}
        onSelect={() => undefined}
        onHover={() => undefined}
      />,
    );
    expect(document.querySelector('[role="listbox"]')).toBeNull();
  });
});
