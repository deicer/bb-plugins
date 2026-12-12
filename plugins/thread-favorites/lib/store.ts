import { favoritesStateSchema, type FavoriteEntry, type FavoritesState } from "./contract.ts";

export const FAVORITES_KV_KEY = "thread-favorites:v1";
export const MAX_FAVORITES = 500;

export function normalizeFavorites(raw: unknown): FavoritesState {
  const parsed = favoritesStateSchema.safeParse(raw);
  if (!parsed.success) return { items: [] };
  const seen = new Set<string>();
  const items: FavoriteEntry[] = [];
  for (const entry of parsed.data.items) {
    if (seen.has(entry.threadId)) continue;
    seen.add(entry.threadId);
    items.push(entry);
    if (items.length >= MAX_FAVORITES) break;
  }
  return { items };
}

export function toggleFavorite(
  state: FavoritesState,
  threadId: string,
  now = Date.now(),
): { favorited: boolean; state: FavoritesState } {
  const exists = state.items.some((entry) => entry.threadId === threadId);
  if (exists) {
    return {
      favorited: false,
      state: { items: state.items.filter((entry) => entry.threadId !== threadId) },
    };
  }
  // Новые избранные попадают в начало списка.
  const next = [{ threadId, addedAt: now }, ...state.items].slice(0, MAX_FAVORITES);
  return {
    favorited: true,
    state: { items: next },
  };
}

export function setFavorites(
  state: FavoritesState,
  threadIds: readonly string[],
  favorited: boolean,
  now = Date.now(),
): FavoritesState {
  const targets = new Set(threadIds);
  if (targets.size === 0) return state;
  if (!favorited) {
    return { items: state.items.filter((entry) => !targets.has(entry.threadId)) };
  }
  const existingIds = new Set(state.items.map((entry) => entry.threadId));
  const added: FavoriteEntry[] = [];
  for (const threadId of targets) {
    if (!existingIds.has(threadId)) added.push({ threadId, addedAt: now });
  }
  if (added.length === 0) return state;
  return { items: [...added, ...state.items].slice(0, MAX_FAVORITES) };
}

export function removeFavorite(state: FavoritesState, threadId: string): { changed: boolean; state: FavoritesState } {
  const next = state.items.filter((entry) => entry.threadId !== threadId);
  return next.length === state.items.length
    ? { changed: false, state }
    : { changed: true, state: { items: next } };
}
