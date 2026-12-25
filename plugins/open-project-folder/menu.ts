import type { PluginContentScriptContext } from "@get-bb/plugin-sdk/app";

const linkSelector = "a[data-open-project-folder]";

export function mountProjectMenu({ pluginId, signal }: PluginContentScriptContext) {
  const seen = new WeakSet<HTMLElement>();
  let disposed = false;

  async function addLinks(menu: HTMLElement, name: string, settings: HTMLElement) {
    const response = await fetch(`/api/v1/plugins/${encodeURIComponent(pluginId)}/rpc/folders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectName: name }),
      signal,
    });
    if (!response.ok) return;
    const { result } = await response.json();
    if (disposed || signal.aborted || !menu.isConnected || !Array.isArray(result)) return;

    // Rail Folders also decorates this menu. Either script may finish first.
    const anchor = menu.querySelector("[data-rail-folders-action]") ??
      Array.from(menu.querySelectorAll('[role="menuitem"]')).at(-1);
    for (const path of result) {
      if (typeof path !== "string" || !path || !anchor) continue;
      const link = document.createElement("a");
      link.dataset.openProjectFolder = "";
      link.href = "/plugins/file-manager-multi-host/files/" + path.split("/").map(encodeURIComponent).join("/");
      link.title = "~/" + path;
      link.textContent = result.length === 1 ? "Открыть папку" : "Открыть папку " + link.title;
      link.setAttribute("role", "menuitem");
      link.className = settings.className;
      link.addEventListener("pointerenter", () => {
        menu.querySelectorAll("[data-last-hovered]").forEach(row => row.removeAttribute("data-last-hovered"));
        link.setAttribute("data-last-hovered", "");
      });
      link.addEventListener("pointerleave", () => link.removeAttribute("data-last-hovered"));
      anchor.before(link);
    }
  }

  function scan() {
    for (const menu of document.querySelectorAll<HTMLElement>('[role="menu"]')) {
      if (seen.has(menu)) continue;
      const trigger = document.getElementById(menu.getAttribute("aria-labelledby") ?? "");
      const label = menu.getAttribute("aria-label") || trigger?.getAttribute("aria-label");
      const name = label?.match(/^(.+) actions$/)?.[1];
      if (!name) continue;
      const settings = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]'))
        .find(row => ["Project settings", "Настройки проекта"].includes(row.textContent?.trim() ?? ""));
      if (!settings) continue;
      seen.add(menu);
      // The dependency can be disabled or absent. Leave BB's own menu intact.
      void addLinks(menu, name, settings).catch(() => {});
    }
  }

  const observer = new MutationObserver(scan);
  observer.observe(document.body, { childList: true, subtree: true });
  scan();
  return () => {
    disposed = true;
    observer.disconnect();
    document.querySelectorAll(linkSelector).forEach(link => link.remove());
  };
}
