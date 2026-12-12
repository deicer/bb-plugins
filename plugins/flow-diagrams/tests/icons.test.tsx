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
