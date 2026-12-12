export const FAV_MOUNT_ATTR = "data-bb-favorites-mount";
export const FAV_LIST_ATTR = "data-bb-fav-list";
export const FAV_ITEM_ATTR = "data-bb-fav-item";
export const FAV_ROW_ATTR = "data-bb-fav-row";

/**
 * Извлекает threadId из `[data-sidebar-windowed-item]` (работает как для
 * смонтированной строки `a[data-sidebar-thread-id]`, так и для offscreen-заглушки
 * с `data-sidebar-windowed-nav="thr_xxx:prj_yyy ..."`).
 */
export function extractWindowedThreadIds(item: Element): string[] {
  const mounted = item.querySelectorAll("a[data-sidebar-thread-id]");
  if (mounted.length > 0) {
    const ids: string[] = [];
    for (const anchor of mounted) {
      const id = anchor.getAttribute("data-sidebar-thread-id");
      if (id) ids.push(id);
    }
    if (ids.length > 0) return ids;
  }
  const nav = item.getAttribute("data-sidebar-windowed-nav");
  if (!nav) return [];
  return nav
    .split(/\s+/)
    .map((entry) => entry.split(":")[0] ?? "")
    .filter((id) => id.length > 0);
}

/**
 * Находит верхний контейнер `.space-y-4` внутри `[data-bb-plugin="thread-list"]`,
 * в котором лежат секции «Треды» и проекты (исключая `<form>` в модалках).
 */
export function findSidebarSectionsContainer(root: ParentNode = document): HTMLElement | null {
  const threadList = root.querySelector('[data-bb-plugin="thread-list"]');
  if (!threadList) return null;
  const candidates = threadList.querySelectorAll<HTMLElement>(".space-y-4:not(form)");
  for (const el of candidates) {
    if (el.closest("form")) continue;
    if (el.querySelector('[data-sidebar-sticky-group], [data-sidebar-project-id]')) {
      return el;
    }
  }
  return candidates[0] ?? null;
}

/**
 * Поднимает избранные чаты в начало их списка (внутри каждого проекта и «Треды»)
 * через CSS Flexbox `order` без мутации React-дерева `thread-list`.
 */
export function syncProjectFavoriteOrder(
  root: ParentNode,
  favoriteRank: ReadonlyMap<string, number>,
): void {
  const threadList = root.querySelector('[data-bb-plugin="thread-list"]');
  if (!threadList) return;

  const listsWithFavorites = new Set<HTMLElement>();
  const allItems = threadList.querySelectorAll<HTMLElement>("[data-sidebar-windowed-item]");

  for (const item of allItems) {
    if (item.closest(`[${FAV_MOUNT_ATTR}]`)) continue;
    const ids = extractWindowedThreadIds(item);
    let bestRank: number | undefined;
    for (const id of ids) {
      const rank = favoriteRank.get(id);
      if (rank !== undefined && (bestRank === undefined || rank < bestRank)) {
        bestRank = rank;
      }
    }

    if (bestRank !== undefined) {
      const orderValue = String(-10_000 + bestRank);
      if (item.getAttribute(FAV_ITEM_ATTR) !== "1") {
        item.setAttribute(FAV_ITEM_ATTR, "1");
      }
      if (item.style.order !== orderValue) {
        item.style.order = orderValue;
      }
      const parent = item.parentElement;
      if (parent) listsWithFavorites.add(parent);
    } else {
      if (item.hasAttribute(FAV_ITEM_ATTR)) {
        item.removeAttribute(FAV_ITEM_ATTR);
      }
      if (item.style.order !== "") {
        item.style.order = "";
      }
    }
  }

  for (const parent of listsWithFavorites) {
    if (parent.getAttribute(FAV_LIST_ATTR) !== "1") {
      parent.setAttribute(FAV_LIST_ATTR, "1");
    }
  }

  const markedLists = threadList.querySelectorAll<HTMLElement>(`[${FAV_LIST_ATTR}]`);
  for (const list of markedLists) {
    if (!listsWithFavorites.has(list)) {
      list.removeAttribute(FAV_LIST_ATTR);
    }
  }

  // Помечаем конкретную строку избранного треда (чтобы не цеплять дочерние ветки).
  for (const anchor of threadList.querySelectorAll<HTMLElement>("a[data-sidebar-thread-id]")) {
    if (anchor.closest(`[${FAV_MOUNT_ATTR}]`)) continue;
    const id = anchor.getAttribute("data-sidebar-thread-id");
    const row = anchor.closest<HTMLElement>("[data-sidebar-rename-row]") ?? anchor.parentElement;
    if (!row) continue;
    const isFav = id !== null && favoriteRank.has(id);
    if (isFav) {
      if (row.getAttribute(FAV_ROW_ATTR) !== "1") row.setAttribute(FAV_ROW_ATTR, "1");
    } else if (row.hasAttribute(FAV_ROW_ATTR)) {
      row.removeAttribute(FAV_ROW_ATTR);
    }
  }
}

/**
 * Если клик/pointerdown пришёлся в область встроенной звёздочки (`::before` у `.bb-thread-title`),
 * возвращает `threadId` этой строки; иначе `null`.
 */
export function findInlineStarHitThreadId(event: {
  target: EventTarget | null;
  clientX: number;
  clientY: number;
}): string | null {
  if (!(event.target instanceof Element)) return null;
  if (event.target.closest(`[${FAV_MOUNT_ATTR}]`)) return null;
  const threadList = event.target.closest('[data-bb-plugin="thread-list"]');
  if (!threadList) return null;
  const row = event.target.closest<HTMLElement>('[data-sidebar-rename-row]:not([data-sidebar-sticky-group])');
  if (!row || row.querySelector("input")) return null;
  const titleEl = row.querySelector<HTMLElement>(".bb-thread-title");
  if (!titleEl) return null;
  const anchor = row.querySelector<HTMLElement>("a[data-sidebar-thread-id]");
  const threadId = anchor?.getAttribute("data-sidebar-thread-id");
  if (!threadId) return null;
  const rect = titleEl.getBoundingClientRect();
  if (
    event.clientX >= rect.left - 2
    && event.clientX <= rect.left + 17
    && event.clientY >= rect.top - 5
    && event.clientY <= rect.bottom + 5
  ) {
    return threadId;
  }
  return null;
}

export function clearProjectFavoriteOrder(root: ParentNode = document): void {
  const threadList = root.querySelector('[data-bb-plugin="thread-list"]');
  if (!threadList) return;
  for (const item of threadList.querySelectorAll<HTMLElement>(`[${FAV_ITEM_ATTR}]`)) {
    item.removeAttribute(FAV_ITEM_ATTR);
    item.style.order = "";
  }
  for (const list of threadList.querySelectorAll<HTMLElement>(`[${FAV_LIST_ATTR}]`)) {
    list.removeAttribute(FAV_LIST_ATTR);
  }
  for (const row of threadList.querySelectorAll<HTMLElement>(`[${FAV_ROW_ATTR}]`)) {
    row.removeAttribute(FAV_ROW_ATTR);
  }
}
