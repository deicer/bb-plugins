// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it } from "vitest";
import { ICONS, Icon, type IconName } from "../components/ui/icon.tsx";

afterEach(cleanup);

describe("icon set", () => {
  it("renders every icon as a real, non-empty and unique svg", () => {
    const names = Object.keys(ICONS) as IconName[];
    expect(names.length).toBeGreaterThan(30);
    const markup = new Set<string>();

    for (const name of names) {
      const { container, unmount } = render(<Icon name={name} />);
      const svg = container.querySelector("svg");
      expect(svg, `missing svg for ${name}`).not.toBeNull();
      expect(svg?.getAttribute("data-icon")).toBe(name);
      // A fallback glyph would be a single empty shell; every real icon draws.
      expect(svg?.children.length, `empty drawing for ${name}`).toBeGreaterThan(0);
      expect(container.innerHTML, `no inline markup for ${name}`).not.toBe("");
      markup.add(svg?.innerHTML ?? "");
      unmount();
    }

    // Distinct names must not collapse onto one shared (fallback) drawing.
    expect(markup.size).toBe(names.length);
  });

  it("renders the terminal shape as a wide stadium", () => {
    const { container } = render(<Icon name="TerminalShape" />);
    const rect = container.querySelector("rect");
    expect(rect?.getAttribute("width")).toBe("20");
    expect(rect?.getAttribute("height")).toBe("12");
    expect(rect?.getAttribute("rx")).toBe("6");
  });

  it("bundles the panel toggle glyphs", () => {
    for (const name of [
      "PanelLeftClose",
      "PanelLeftOpen",
      "PanelRightClose",
      "PanelRightOpen",
    ] as const) {
      const { container, unmount } = render(<Icon name={name} />);
      expect(
        container.querySelector(`svg[data-icon="${name}"]`),
        `missing ${name}`,
      ).not.toBeNull();
      unmount();
    }
  });

  it("bundles the spacing glyphs", () => {
    for (const name of [
      "FoldVertical",
      "SlidersHorizontal",
      "UnfoldVertical",
    ] as const) {
      const { container, unmount } = render(<Icon name={name} />);
      const svg = container.querySelector(`svg[data-icon="${name}"]`);
      expect(svg, `missing ${name}`).not.toBeNull();
      expect(svg?.children.length, `empty drawing for ${name}`).toBeGreaterThan(
        0,
      );
      unmount();
    }
  });

  it("marks decorative icons for accessibility and testability", () => {
    const { container } = render(<Icon name="Settings" />);
    const svg = container.querySelector("svg");
    expect(svg?.getAttribute("data-icon-root")).toBe("");
    expect(svg?.getAttribute("data-icon")).toBe("Settings");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");

    const { container: terminal } = render(<Icon name="TerminalShape" />);
    const shape = terminal.querySelector("svg");
    expect(shape?.getAttribute("aria-hidden")).toBe("true");
    expect(shape?.getAttribute("focusable")).toBe("false");
  });
});

describe("plugin logo", () => {
  it("registers a custom icon and uses it for the nav panel", async () => {
    const app = await loadPluginApp(() => import("../app"));
    expect(app.icons.map((icon) => icon.name)).toContain("flow-diagrams/logo");
    expect(app.navPanels[0]?.icon).toBe("flow-diagrams/logo");

    const registration = app.icons.find(
      (icon) => icon.name === "flow-diagrams/logo",
    );
    expect(registration).toBeTruthy();
    const Logo = registration!.component;
    const { container } = render(<Logo />);
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("stroke")).toBe("currentColor");
    expect(svg?.getAttribute("stroke-width")).toBe("1.9");
    expect(container.querySelectorAll("rect")).toHaveLength(3);
    expect(container.querySelectorAll("path")).toHaveLength(4);
  });
});

describe("search, selection and link glyphs", () => {
  it("bundles every V4 control as a real svg", () => {
    for (const name of [
      "Search",
      "Hand",
      "MousePointer2",
      "BookOpen",
      "CopyPlus",
      "Unlink",
      "Network",
    ] as const) {
      const { container, unmount } = render(<Icon name={name} />);
      const svg = container.querySelector(`svg[data-icon="${name}"]`);
      expect(svg, `missing ${name}`).not.toBeNull();
      expect(svg?.getAttribute("data-icon-root")).toBe("");
      expect(svg?.getAttribute("aria-hidden")).toBe("true");
      expect(
        svg?.children.length,
        `empty drawing for ${name}`,
      ).toBeGreaterThan(0);
      unmount();
    }
  });

  it("bundles the frame, minimap and clipboard glyphs", () => {
    for (const name of ["Frame", "Map", "ClipboardCopy"] as const) {
      const { container, unmount } = render(<Icon name={name} />);
      const svg = container.querySelector(`svg[data-icon="${name}"]`);
      expect(svg, `missing ${name}`).not.toBeNull();
      expect(svg?.getAttribute("data-icon-root")).toBe("");
      expect(svg?.getAttribute("aria-hidden")).toBe("true");
      expect(
        svg?.children.length,
        `empty drawing for ${name}`,
      ).toBeGreaterThan(0);
      unmount();
    }
  });

  it("bundles the image-upload glyph", () => {
    const { container } = render(<Icon name="ImagePlus" />);
    const svg = container.querySelector('svg[data-icon="ImagePlus"]');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("data-icon-root")).toBe("");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
    expect(svg?.children.length).toBeGreaterThan(0);
  });

  it("keeps each new glyph distinct", () => {
    const drawings = (
      ["Search", "Hand", "MousePointer2", "BookOpen", "CopyPlus", "Unlink"] as const
    ).map((name) => {
      const { container, unmount } = render(<Icon name={name} />);
      const markup = container.querySelector("svg")?.innerHTML ?? "";
      unmount();
      return markup;
    });
    expect(new Set(drawings).size).toBe(drawings.length);
  });
});
