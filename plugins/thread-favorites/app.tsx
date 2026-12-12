import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  definePluginApp,
  experimental_ProviderIcon as ProviderIcon,
  experimental_THREAD_ACTION_GROUPS,
  experimental_useProviders,
  experimental_useRpcQuery,
  experimental_useSidebarThreads,
  useBbContext,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { rpcContract, type FavoriteEntry } from "./lib/contract.ts";
import {
  clearProjectFavoriteOrder,
  FAV_MOUNT_ATTR,
  findInlineStarHitThreadId,
  findSidebarSectionsContainer,
  syncProjectFavoriteOrder,
} from "./lib/dom-order.ts";
import "./app.css";

const COLLAPSED_STORAGE_KEY = "bb:thread-favorites:collapsed";

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(COLLAPSED_STORAGE_KEY, collapsed ? "1" : "0");
  } catch {
    // Игнорируем ограничения storage.
  }
}

function useFavoritesActionData() {
  const rpc = useRpc<typeof rpcContract>();
  const query = experimental_useRpcQuery({
    contract: rpcContract,
    method: "favorites_list",
    input: null,
  });
  const favoriteIds = useMemo(
    () => new Set((query.data?.items ?? []).map((entry) => entry.threadId)),
    [query.data],
  );
  return { favoriteIds, rpc };
}

function StarOutlineIcon({ filled = false, className }: { filled?: boolean; className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z" />
    </svg>
  );
}

function FavoritesSection({
  items,
  onUnfavorite,
}: {
  items: readonly FavoriteEntry[];
  onUnfavorite: (threadId: string) => void;
}) {
  const sidebar = experimental_useSidebarThreads();
  const providersState = experimental_useProviders();
  const context = useBbContext();
  const navigate = useBbNavigate();
  const [collapsed, setCollapsed] = useState<boolean>(readCollapsed);

  const toggleCollapsed = useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev;
      writeCollapsed(next);
      return next;
    });
  }, []);

  const threadById = useMemo(() => {
    const map = new Map<string, PluginSidebarThread>();
    for (const thread of sidebar.threads) map.set(thread.id, thread);
    return map;
  }, [sidebar.threads]);

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of sidebar.projects) {
      if (!project.isPersonal) map.set(project.id, project.name);
    }
    return map;
  }, [sidebar.projects]);

  const providerById = useMemo(() => {
    const map = new Map<string, (typeof providersState.providers)[number]>();
    for (const provider of providersState.providers) map.set(provider.id, provider);
    return map;
  }, [providersState.providers]);

  const visibleThreads = useMemo(() => {
    const result: PluginSidebarThread[] = [];
    for (const entry of items) {
      const thread = threadById.get(entry.threadId);
      if (!thread || thread.archivedAt !== null || thread.isHidden) continue;
      result.push(thread);
    }
    return result;
  }, [items, threadById]);

  if (visibleThreads.length === 0) return null;

  return (
    <div className="bb-fav-section" data-bb-fav-collapsed={collapsed ? "1" : "0"}>
      <button
        type="button"
        className="bb-fav-header"
        aria-expanded={!collapsed}
        onClick={toggleCollapsed}
      >
        <span className="bb-fav-header-left">
          <StarOutlineIcon className="bb-fav-header-icon" />
          <span className="bb-fav-header-label">Избранное</span>
        </span>
        {collapsed ? <span className="bb-fav-count">{visibleThreads.length}</span> : null}
      </button>

      {!collapsed ? (
        <div className="bb-fav-list" role="list">
          {visibleThreads.map((thread) => {
            const isActive = context.threadId === thread.id;
            const projectName = projectNameById.get(thread.projectId);
            const provider = providerById.get(thread.providerId) ?? { id: thread.providerId };
            const isBusy =
              thread.status === "active"
              || thread.status === "starting"
              || thread.status === "stopping";
            const tooltip = projectName ? `${thread.displayTitle} — ${projectName}` : thread.displayTitle;

            return (
              <div
                key={thread.id}
                role="listitem"
                className={isActive ? "bb-fav-row bb-fav-row-active" : "bb-fav-row"}
              >
                <button
                  type="button"
                  className="bb-fav-row-main"
                  title={tooltip}
                  onClick={(event) => {
                    navigate.toThread(thread.id, { split: event.metaKey || event.ctrlKey });
                  }}
                >
                  <span className="bb-fav-provider-icon">
                    <ProviderIcon
                      providerKind="agent"
                      provider={provider}
                      className="size-3.5"
                      aria-hidden
                    />
                  </span>
                  <span className="bb-fav-row-title">{thread.displayTitle}</span>
                  {isBusy ? <span className="bb-fav-busy-dot" aria-label="Выполняется" /> : null}
                  {projectName ? <span className="bb-fav-project-badge">{projectName}</span> : null}
                </button>
                <button
                  type="button"
                  className="bb-fav-remove"
                  title="Убрать из избранного"
                  aria-label={`Убрать «${thread.displayTitle}» из избранного`}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onUnfavorite(thread.id);
                  }}
                >
                  <StarOutlineIcon filled className="bb-fav-remove-icon" />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function FavoritesOverlay() {
  const rpc = useRpc<typeof rpcContract>();
  const query = experimental_useRpcQuery({
    contract: rpcContract,
    method: "favorites_list",
    input: null,
  });
  const items = query.data?.items ?? [];

  const favoriteRank = useMemo(() => {
    const map = new Map<string, number>();
    items.forEach((entry, index) => map.set(entry.threadId, index));
    return map;
  }, [items]);

  const rankRef = useRef(favoriteRank);
  rankRef.current = favoriteRank;

  const [mountNode, setMountNode] = useState<HTMLElement | null>(null);

  useEffect(() => {
    let rafId = 0;

    const ensureMountAndSync = () => {
      const sectionsContainer = findSidebarSectionsContainer(document);
      const parent = sectionsContainer?.parentElement ?? null;

      if (sectionsContainer && parent) {
        let mount = parent.querySelector<HTMLElement>(`:scope > [${FAV_MOUNT_ATTR}]`);
        if (!mount) {
          mount = document.createElement("div");
          mount.setAttribute(FAV_MOUNT_ATTR, "1");
          parent.insertBefore(mount, sectionsContainer);
        } else if (mount.nextElementSibling !== sectionsContainer) {
          parent.insertBefore(mount, sectionsContainer);
        }
        setMountNode((prev) => (prev === mount ? prev : mount));
      } else {
        setMountNode((prev) => (prev === null ? null : null));
      }

      syncProjectFavoriteOrder(document, rankRef.current);
    };

    const scheduleSync = () => {
      if (rafId !== 0) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        ensureMountAndSync();
      });
    };

    ensureMountAndSync();

    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.target instanceof Element && record.target.closest(`[${FAV_MOUNT_ATTR}]`)) {
          continue;
        }
        scheduleSync();
        break;
      }
    });

    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-sidebar-thread-id", "data-sidebar-windowed-nav"],
    });

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      if (findInlineStarHitThreadId(event) !== null) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    const onClick = (event: MouseEvent) => {
      if (event.button !== 0) return;
      const threadId = findInlineStarHitThreadId(event);
      if (threadId === null) return;
      event.preventDefault();
      event.stopPropagation();
      void rpc.call("favorites_toggle", { threadId }).catch(() => undefined);
    };

    const onDoubleClick = (event: MouseEvent) => {
      if (findInlineStarHitThreadId(event) !== null) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("dblclick", onDoubleClick, true);

    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId);
      observer.disconnect();
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("dblclick", onDoubleClick, true);
      clearProjectFavoriteOrder(document);
      for (const el of document.querySelectorAll(`[${FAV_MOUNT_ATTR}]`)) {
        el.remove();
      }
    };
  }, [rpc]);

  useEffect(() => {
    syncProjectFavoriteOrder(document, favoriteRank);
  }, [favoriteRank]);

  const handleUnfavorite = useCallback(
    (threadId: string) => {
      void rpc.call("favorites_toggle", { threadId }).catch(() => undefined);
    },
    [rpc],
  );

  if (!mountNode) return null;
  return createPortal(<FavoritesSection items={items} onUnfavorite={handleUnfavorite} />, mountNode);
}

export default definePluginApp((app) => {
  app.slots.experimental_threadAction({
    id: "toggle-favorite",
    title: "Избранное",
    icon: "Star",
    group: experimental_THREAD_ACTION_GROUPS.organize,
    order: 5,
    placement: "menu",
    useData: useFavoritesActionData,
    item: ({ thread, data }) => {
      if (thread.archivedAt !== null) return null;
      const isFavorite = data.favoriteIds.has(thread.id);
      return {
        label: isFavorite ? "Убрать из избранного" : "В избранное",
        icon: "Star",
        run: async () => {
          await data.rpc.call("favorites_toggle", { threadId: thread.id });
        },
      };
    },
    experimental_bulkItem: ({ threads, data }) => {
      const eligible = threads.filter((thread) => thread.archivedAt === null);
      if (eligible.length === 0) return null;
      const allFavorited = eligible.every((thread) => data.favoriteIds.has(thread.id));
      return {
        label: allFavorited ? "Убрать из избранного" : "В избранное",
        icon: "Star",
        run: async () => {
          await data.rpc.call("favorites_set", {
            threadIds: eligible.map((thread) => thread.id),
            favorited: !allFavorited,
          });
        },
      };
    },
  });

  app.slots.experimental_threadAction({
    id: "toggle-favorite-header",
    title: "Избранное",
    icon: "Star",
    group: experimental_THREAD_ACTION_GROUPS.organize,
    order: 5,
    placement: "header",
    useData: useFavoritesActionData,
    item: ({ thread, data }) => {
      if (thread.archivedAt !== null) return null;
      const isFavorite = data.favoriteIds.has(thread.id);
      return {
        label: isFavorite ? "В избранном" : "В избранное",
        icon: "Star",
        run: async () => {
          await data.rpc.call("favorites_toggle", { threadId: thread.id });
        },
      };
    },
  });

  app.slots.experimental_appOverlay({
    id: "favorites-sidebar",
    component: FavoritesOverlay,
  });
});
