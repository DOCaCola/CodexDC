import assert from "node:assert/strict";
import test from "node:test";
import {
  canUpdateFromStore,
  createTweakStoreClient,
  describeStoreUpdateCheck,
  orderStoreEntries,
  type TweakStoreEntryView,
} from "../src/preload/tweak-store-client";

function entry(
  id: string,
  status: "update" | "current" | null,
  overrides: { unseen?: boolean; source?: "store" | "development" | "manual"; compatible?: boolean } = {},
) {
  return {
    id,
    manifest: { id, name: id, version: "2.0.0" },
    unseen: overrides.unseen ?? false,
    platform: { current: "win32", supported: null, compatible: overrides.compatible ?? true, reason: null },
    installed: status === null
      ? null
      : { version: "1.0.0", enabled: true, source: overrides.source ?? "store", checkout: null, status, replaces: [] },
  } as unknown as TweakStoreEntryView;
}

function catalog(...entries: unknown[]) {
  return { schemaVersion: 1, sourceUrl: "store", fetchedAt: "now", entries };
}

test("subscribers follow the number of installed tweaks with updates", async () => {
  const responses: Array<() => Promise<unknown>> = [
    async () => catalog(entry("a", "update"), entry("b", "update"), entry("c", "current"), entry("d", null)),
    async () => {
      throw new Error("offline");
    },
  ];
  const store = createTweakStoreClient(() => responses.shift()!());
  const counts: Array<number | null> = [];
  store.subscribe((count) => counts.push(count));
  assert.equal(store.updateCount(), null);

  await store.load();
  assert.equal(store.updateCount(), 2);
  store.markInstalled("a");
  store.markInstalled("d");
  assert.equal(store.updateCount(), 1);
  assert.equal(await store.load(), store.current());

  await assert.rejects(store.load(true), /offline/);
  assert.equal(store.current(), null);
  assert.deepEqual(counts, [2, 1, null]);
});

test("only the latest catalog request updates subscribers", async () => {
  const resolvers: Array<(value: unknown) => void> = [];
  const store = createTweakStoreClient(() => new Promise((resolve) => resolvers.push(resolve)));
  const counts: Array<number | null> = [];
  store.subscribe((count) => counts.push(count));
  const first = store.load();
  assert.equal(store.load(), first);
  const second = store.load(true);
  resolvers[1](catalog(entry("a", "current")));
  await second;
  resolvers[0](catalog(entry("a", "update")));
  await first;
  assert.equal(store.updateCount(), 0);
  assert.deepEqual(counts, [0]);
});

test("Update All only covers Store-owned installs that can take the approved update", () => {
  assert.equal(canUpdateFromStore(entry("store", "update")), true);
  assert.equal(canUpdateFromStore(entry("current", "current")), false);
  assert.equal(canUpdateFromStore(entry("absent", null)), false);
  assert.equal(canUpdateFromStore(entry("dev", "update", { source: "development" })), false);
  assert.equal(canUpdateFromStore(entry("manual", "update", { source: "manual" })), false);
  assert.equal(canUpdateFromStore(entry("locked", "update", { compatible: false })), false);
});

test("a manual check names every installed tweak with a newer version", () => {
  const check = (...entries: TweakStoreEntryView[]) => describeStoreUpdateCheck(catalog(...entries) as never);
  assert.deepEqual(check(entry("a", "current"), entry("b", null)), { title: "Installed tweaks are up to date" });
  assert.deepEqual(check(entry("a", "update"), entry("b", "current")), { title: "1 tweak update available", description: "a" });
  assert.deepEqual(
    check(entry("dev", "update", { source: "development" }), entry("a", "update")),
    { title: "2 tweak updates available", description: "a, dev" },
  );
});

test("Store lists updates first, then unseen tweaks, in catalog order otherwise", () => {
  const ordered = orderStoreEntries([
    entry("a", null),
    entry("b", null, { unseen: true }),
    entry("c", "current"),
    entry("d", "update"),
    entry("e", null, { unseen: true }),
    entry("f", "update"),
  ]);
  assert.deepEqual(ordered.map((e) => e.id), ["d", "f", "b", "e", "a", "c"]);
});

test("seen entries stay seen in the loaded catalog", async () => {
  const store = createTweakStoreClient(async () => catalog(entry("a", null, { unseen: true })));
  await store.load();
  store.markSeen("a");
  assert.equal(store.current()!.entries[0].unseen, false);
});
