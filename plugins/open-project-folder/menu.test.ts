// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { mountProjectMenu } from "./menu";

const context = { pluginId: "open-project-folder", generation: 1, signal: new AbortController().signal };
let dispose: () => void;

afterEach(() => {
  dispose();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("opens a project without a thread above Copy path, preserving special characters", async () => {
  const path = "Work/Тест #1?%";
  const request = vi.fn().mockResolvedValue(Response.json({ result: [path] }));
  vi.stubGlobal("fetch", request);
  dispose = mountProjectMenu(context);
  document.body.innerHTML = `
    <button id="trigger" aria-label="StudyNika actions"></button>
    <div role="menu" aria-labelledby="trigger">
      <div role="menuitem">Настройки проекта</div>
      <div role="menuitem" data-rail-folders-action="copy">Скопировать путь</div>
      <div role="menuitem">Убрать</div>
    </div>`;
  await vi.waitFor(() => expect(document.querySelector("a")).toBeTruthy());
  const link = document.querySelector("a")!;
  expect(link.textContent).toBe("Открыть папку");
  expect(link.nextElementSibling?.textContent).toBe("Скопировать путь");
  expect(request).toHaveBeenCalledExactlyOnceWith("/api/v1/plugins/open-project-folder/rpc/folders",
    expect.objectContaining({ body: JSON.stringify({ projectName: "StudyNika" }) }));
  let target = "";
  link.addEventListener("click", event => {
    event.preventDefault();
    target = link.pathname;
  });
  link.click();
  expect(target).toBe("/plugins/file-manager-multi-host/files/Work/" + encodeURIComponent("Тест #1?%"));
  dispose();
  expect(document.querySelector("a")).toBeNull();
});

it("distinguishes identical project names and also works without Rail Folders", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ result: ["A/app", "B/app"] })));
  document.body.innerHTML = `<div role="menu" aria-label="app actions">
    <div role="menuitem">Project settings</div><div role="menuitem">Remove</div></div>`;
  dispose = mountProjectMenu(context);
  await vi.waitFor(() => expect(document.links).toHaveLength(2));
  expect(Array.from(document.links, a => a.textContent)).toEqual(["Открыть папку ~/A/app", "Открыть папку ~/B/app"]);
});

it("leaves other menus alone", () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  document.body.innerHTML = '<div role="menu" aria-label="Thread actions"><div role="menuitem">Rename</div></div>';
  dispose = mountProjectMenu(context);
  expect(request).not.toHaveBeenCalled();
});
