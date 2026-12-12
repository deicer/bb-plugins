// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useState } from "react";
import { ActionTooltip } from "../src/ui/Tooltip.tsx";

afterEach(cleanup);

describe("ActionTooltip", () => {
  it("shows in a body portal after the hover delay and closes on leave", async () => {
    render(
      <ActionTooltip label="Создать диаграмму">
        <button type="button">Кнопка</button>
      </ActionTooltip>,
    );
    const button = screen.getByRole("button", { name: "Кнопка" });

    fireEvent.pointerEnter(button);
    // 120 ms delay: nothing on the very first frame.
    expect(screen.queryByRole("tooltip")).toBeNull();

    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toContain("Создать диаграмму");
    expect(tooltip.parentElement).toBe(document.body);
    expect(tooltip.style.position).toBe("fixed");

    fireEvent.pointerLeave(button);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("opens instantly on keyboard focus and closes on Escape", async () => {
    render(
      <ActionTooltip label="Отменить" shortcut="⌘Z">
        <button type="button">Назад</button>
      </ActionTooltip>,
    );
    const button = screen.getByRole("button", { name: "Назад" });
    fireEvent.focus(button);
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toContain("Отменить");
    expect(tooltip.querySelector("kbd")?.textContent).toBe("⌘Z");

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).toBeNull();
    });
  });

  it("closes as soon as the trigger is pressed", async () => {
    render(
      <ActionTooltip label="Сохранить">
        <button type="button">Сохранить</button>
      </ActionTooltip>,
    );
    const button = screen.getByRole("button", { name: "Сохранить" });
    fireEvent.focus(button);
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.pointerDown(button);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("keeps the original click handler of the trigger", async () => {
    let clicks = 0;
    render(
      <ActionTooltip label="Нажать">
        <button type="button" onClick={() => (clicks += 1)}>
          Жми
        </button>
      </ActionTooltip>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Жми" }));
    expect(clicks).toBe(1);
  });
});

function DisabledHarness() {
  const [disabled, setDisabled] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setDisabled(true)}>
        Отключить
      </button>
      <ActionTooltip label="Недоступное действие">
        <button type="button" disabled={disabled}>
          Цель
        </button>
      </ActionTooltip>
    </div>
  );
}

describe("ActionTooltip on disabled triggers", () => {
  it("shows over a disabled button through its wrapper", async () => {
    render(<DisabledHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Отключить" }));
    const target = screen.getByRole("button", { name: "Цель" });
    expect((target as HTMLButtonElement).disabled).toBe(true);

    fireEvent.pointerEnter(target.parentElement as HTMLElement);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toContain("Недоступное действие");

    fireEvent.pointerLeave(target.parentElement as HTMLElement);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("closes an open tooltip when the trigger becomes disabled", async () => {
    render(<DisabledHarness />);
    const target = screen.getByRole("button", { name: "Цель" });
    fireEvent.focus(target);
    expect(screen.getByRole("tooltip")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Отключить" }));
    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).toBeNull();
    });
    expect((screen.getByRole("button", { name: "Цель" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
