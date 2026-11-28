// Run with: npx tsx src/utils/checks/historyStorage.check.ts (from the app root).
// Found in the 28 Nov 2026 audit: the whole saved history was ONE storage value, and a value over about 2 MB can be written
// on Android but not read back, which switches saving off and leaves clearing everything as the only way out. It is now kept
// in shards. This pins how: splitting, migration from the old single key, writing only what changed, and never guessing
// when something stored cannot be read.
import type { FlipRecord } from "../../features/vehicles/models/FlipRecord";
import {
  INDEX_KEY,
  LEGACY_KEY,
  SHARD_SIZE,
  clearHistoryStorage,
  loadHistory,
  saveHistory,
  shardKey,
  startingState,
  type KeyValueStorage,
} from "../../features/vehicles/utils/historyStorage";

let fail = 0;
const eq = (label: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) { fail++; console.log("FAIL", label, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
};

// A stand-in for AsyncStorage that counts what is written.
function fakeStorage(opts: { failGet?: (key: string) => boolean; corruptWrites?: boolean } = {}) {
  const data = new Map<string, string>();
  const writes: string[] = [];
  const storage: KeyValueStorage = {
    getItem: async (k) => { if (opts.failGet?.(k)) throw new Error("read failed"); return data.get(k) ?? null; },
    setItem: async (k, v) => { writes.push(k); data.set(k, v); },
    removeItem: async (k) => { data.delete(k); },
    multiGet: async (keys) => { for (const k of keys) if (opts.failGet?.(k)) throw new Error("read failed"); return keys.map((k) => [k, data.get(k) ?? null] as const); },
    multiSet: async (pairs) => { for (const [k, v] of pairs) { writes.push(k); data.set(k, opts.corruptWrites ? v.slice(0, -1) : v); } },
    multiRemove: async (keys) => { for (const k of keys) data.delete(k); },
    getAllKeys: async () => [...data.keys()],
  };
  return { storage, data, writes };
}

const flip = (n: number): FlipRecord => ({ id: `id-${n}`, title: `Thing ${n}`, buyPrice: null, sellPrice: null, timestamp: "2026-11-28T10:00:00Z" });
const flips = (n: number) => Array.from({ length: n }, (_, i) => flip(i));
const ids = (list: FlipRecord[]) => list.map((f) => f.id);

(async () => {
  // ---- nothing stored
  {
    const { storage } = fakeStorage();
    eq("nothing stored", (await loadHistory(storage)).status, "empty");
  }

  // ---- a round trip, split into shards
  {
    const { storage, data } = fakeStorage();
    const state = startingState({ status: "empty" });
    await saveHistory(storage, flips(60), state);
    eq("60 flips are 3 shards of at most " + SHARD_SIZE, [...data.keys()].filter((k) => k.includes("shard")).length, 3);
    eq("each shard holds at most SHARD_SIZE", [0, 1, 2].every((i) => JSON.parse(data.get(shardKey(i))!).length <= SHARD_SIZE), true);
    const back = await loadHistory(storage);
    eq("loads back in the same order", back.status === "ok" ? ids(back.list) : "not ok", ids(flips(60)));
  }

  // ---- a very long history stays in small values
  {
    const { storage, data } = fakeStorage();
    const big = flips(1000).map((f) => ({ ...f, fullDescription: "x".repeat(4000) }));
    await saveHistory(storage, big, startingState({ status: "empty" }));
    const biggest = Math.max(...[...data.entries()].filter(([k]) => k.includes("shard")).map(([, v]) => v.length));
    eq("no single stored value is anywhere near 2 MB (1000 flips of 4 KB each)", biggest < 200_000, true);
    const back = await loadHistory(storage);
    eq("and all 1000 come back", back.status === "ok" ? back.list.length : -1, 1000);
  }

  // ---- migration from the old single key
  {
    const { storage, data } = fakeStorage();
    data.set(LEGACY_KEY, JSON.stringify(flips(30)));
    const loaded = await loadHistory(storage);
    eq("old layout is read", loaded.status === "ok" ? ids(loaded.list) : "not ok", ids(flips(30)));
    if (loaded.status !== "ok") throw new Error("no load");
    const state = startingState(loaded);
    eq("...and the old key is still there until the new layout is saved", data.has(LEGACY_KEY), true);
    await saveHistory(storage, loaded.list, state);
    eq("after a verified save the old key is gone", data.has(LEGACY_KEY), false);
    const again = await loadHistory(storage);
    eq("and the same flips load from the new layout", again.status === "ok" ? ids(again.list) : "not ok", ids(flips(30)));
  }

  // ---- the old key is kept if the new layout does not read back the same
  {
    const { storage, data } = fakeStorage({ corruptWrites: true });
    data.set(LEGACY_KEY, JSON.stringify(flips(5)));
    const loaded = await loadHistory(storage);
    if (loaded.status !== "ok") throw new Error("no load");
    await saveHistory(storage, loaded.list, startingState(loaded));
    eq("a layout that does not verify never costs the old copy", data.has(LEGACY_KEY), true);
  }

  // ---- only what changed is written
  {
    const { storage, writes } = fakeStorage();
    const state = startingState({ status: "empty" });
    const list = flips(60);
    await saveHistory(storage, list, state);
    writes.length = 0;
    const edited = list.map((f, i) => (i === 55 ? { ...f, title: "Edited" } : f));
    await saveHistory(storage, edited, state);
    eq("editing one flip in the last shard rewrites that shard (and the index only if needed)", writes.filter((k) => k.includes("shard")), [shardKey(2)]);
    writes.length = 0;
    await saveHistory(storage, edited, state);
    eq("saving the same list again writes nothing", writes, []);
  }

  // ---- a shorter list removes the shards that are no longer needed
  {
    const { storage, data } = fakeStorage();
    const state = startingState({ status: "empty" });
    await saveHistory(storage, flips(60), state);
    await saveHistory(storage, flips(10), state);
    eq("shards past the end are removed", [...data.keys()].filter((k) => k.includes("shard")), [shardKey(0)]);
    await saveHistory(storage, [], state);
    const empty = await loadHistory(storage);
    eq("an empty history loads as empty list", empty.status === "ok" ? empty.list.length : "not ok", 0);
  }

  // ---- never guess when something cannot be read
  {
    const { storage, data } = fakeStorage();
    await saveHistory(storage, flips(60), startingState({ status: "empty" }));
    data.delete(shardKey(1));
    eq("a missing shard is unreadable, not a shorter history", (await loadHistory(storage)).status, "unreadable");
  }
  {
    const { storage, data } = fakeStorage();
    await saveHistory(storage, flips(60), startingState({ status: "empty" }));
    data.set(shardKey(1), "{ not json");
    const r = await loadHistory(storage);
    eq("a damaged shard is unreadable and its text is handed back for a backup", r.status === "unreadable" ? r.raw : "", "{ not json");
  }
  {
    const { storage, data } = fakeStorage();
    data.set(INDEX_KEY, "garbage");
    eq("a damaged index is unreadable", (await loadHistory(storage)).status, "unreadable");
  }
  {
    const { storage } = fakeStorage({ failGet: (k) => k === INDEX_KEY });
    eq("a failed read is reported as read-failed", (await loadHistory(storage)).status, "read-failed");
  }
  {
    const { storage, data } = fakeStorage();
    await saveHistory(storage, flips(30), startingState({ status: "empty" }));
    const withJunk = JSON.parse(data.get(shardKey(0))!);
    withJunk.push("not a flip", null, { title: "no id" });
    data.set(shardKey(0), JSON.stringify(withJunk));
    const r = await loadHistory(storage);
    eq("entries that are not flips are left out and flagged for a backup", r.status === "ok" ? [r.list.length, r.dropped] : "not ok", [30, true]);
  }

  // ---- clearing removes everything, in either layout
  {
    const { storage, data } = fakeStorage();
    data.set(LEGACY_KEY, "[]");
    data.set("@something_else", "keep me");
    await saveHistory(storage, flips(60), startingState({ status: "empty" }));
    data.set(LEGACY_KEY, "[]");
    await clearHistoryStorage(storage);
    eq("clear removes the index, every shard and the old key, and nothing else", [...data.keys()], ["@something_else"]);
  }

  console.log(fail ? `${fail} FAILED` : "ALL PASS");
  process.exit(fail ? 1 : 0);
})();
