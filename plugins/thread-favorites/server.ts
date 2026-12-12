import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { FAVORITES_TAG, rpcContract, type FavoritesState } from "./lib/contract.ts";
import {
  FAVORITES_KV_KEY,
  normalizeFavorites,
  removeFavorite,
  setFavorites,
  toggleFavorite,
} from "./lib/store.ts";

export default async function plugin(bb: BbPluginApi) {
  let queue: Promise<unknown> = Promise.resolve();

  function serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  }

  async function readState(): Promise<FavoritesState> {
    return normalizeFavorites(await bb.storage.kv.get<unknown>(FAVORITES_KV_KEY));
  }

  async function writeState(state: FavoritesState): Promise<void> {
    await bb.storage.kv.set(FAVORITES_KV_KEY, state);
    bb.rpc.experimental_invalidate([FAVORITES_TAG]);
  }

  bb.rpc.register(rpcContract, {
    favorites_list: async () => readState(),
    favorites_toggle: ({ threadId }) => serialized(async () => {
      const current = await readState();
      const result = toggleFavorite(current, threadId, Date.now());
      await writeState(result.state);
      return { favorited: result.favorited, items: result.state.items };
    }),
    favorites_set: ({ threadIds, favorited }) => serialized(async () => {
      const current = await readState();
      const next = setFavorites(current, threadIds, favorited, Date.now());
      await writeState(next);
      return next;
    }),
  });

  bb.events.on("thread.deleted", async ({ thread }) => {
    await serialized(async () => {
      const current = await readState();
      const result = removeFavorite(current, thread.id);
      if (!result.changed) return;
      await writeState(result.state);
    }).catch((cause: unknown) => {
      bb.log.warn(`thread-favorites cleanup failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    });
  });
}
