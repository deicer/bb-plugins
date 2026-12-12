import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { FAVORITES_TAG } from "./lib/contract.ts";
import { normalizeFavorites, removeFavorite, setFavorites, toggleFavorite } from "./lib/store.ts";
import plugin from "./server.ts";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];

async function load() {
  const host = createFakePluginHost({ pluginId: "thread-favorites" });
  await plugin(host.bb);
  hosts.push(host);
  return host;
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

describe("store", () => {
  it("нормализует и дедуплицирует сохранённые записи", () => {
    assert.deepEqual(normalizeFavorites(null), { items: [] });
    assert.deepEqual(
      normalizeFavorites({
        items: [
          { threadId: "t1", addedAt: 10 },
          { threadId: "t1", addedAt: 20 },
          { threadId: "t2", addedAt: 30 },
        ],
      }),
      {
        items: [
          { threadId: "t1", addedAt: 10 },
          { threadId: "t2", addedAt: 30 },
        ],
      },
    );
  });

  it("toggleFavorite добавляет в начало и убирает повторным вызовом", () => {
    const first = toggleFavorite({ items: [] }, "t1", 100);
    assert.equal(first.favorited, true);
    const second = toggleFavorite(first.state, "t2", 200);
    assert.deepEqual(second.state.items.map((x) => x.threadId), ["t2", "t1"]);
    const removed = toggleFavorite(second.state, "t1", 300);
    assert.equal(removed.favorited, false);
    assert.deepEqual(removed.state.items.map((x) => x.threadId), ["t2"]);
  });

  it("setFavorites и removeFavorite работают корректно", () => {
    const added = setFavorites({ items: [] }, ["t1", "t2"], true, 100);
    assert.deepEqual(added.items.map((x) => x.threadId), ["t1", "t2"]);
    const removed = removeFavorite(added, "t1");
    assert.equal(removed.changed, true);
    assert.deepEqual(removed.state.items.map((x) => x.threadId), ["t2"]);
    assert.equal(removeFavorite(removed.state, "missing").changed, false);
  });
});

describe("RPC и lifecycle", () => {
  it("favorites_toggle, favorites_set и автоочистка по thread.deleted", async () => {
    const host = await load();

    assert.deepEqual(await host.harness.behavior.callRpc("favorites_list", null), { items: [] });

    const added = await host.harness.behavior.callRpc("favorites_toggle", { threadId: "thr_1" }) as {
      favorited: boolean;
      items: Array<{ threadId: string }>;
    };
    assert.equal(added.favorited, true);
    assert.deepEqual(added.items.map((x) => x.threadId), ["thr_1"]);
    assert.ok(
      host.harness.inspection.experimental_rpcInvalidations.some(
        (tags) => tags !== null && tags.length === 1 && tags[0] === FAVORITES_TAG,
      ),
    );

    await host.harness.behavior.callRpc("favorites_set", {
      threadIds: ["thr_2", "thr_3"],
      favorited: true,
    });
    const list = await host.harness.behavior.callRpc("favorites_list", null) as {
      items: Array<{ threadId: string }>;
    };
    assert.deepEqual(list.items.map((x) => x.threadId), ["thr_2", "thr_3", "thr_1"]);

    await host.harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "thr_2" }),
    });
    const afterDelete = await host.harness.behavior.callRpc("favorites_list", null) as {
      items: Array<{ threadId: string }>;
    };
    assert.deepEqual(afterDelete.items.map((x) => x.threadId), ["thr_3", "thr_1"]);
  });
});
