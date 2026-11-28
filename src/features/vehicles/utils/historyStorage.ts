import type { FlipRecord } from "../models/FlipRecord";

/**
 * How the saved flips are kept on the phone.
 *
 * They used to be ONE list under ONE storage key, rewritten whole on every change. On Android a single stored value has
 * a size limit when it is READ BACK (about 2 MB), so a heavy user's history could one day save fine and then refuse to
 * load, with the only way out being to clear everything. Now the list is split into shards of SHARD_SIZE flips, each its
 * own key, with a small index naming how many there are. Each value stays small however long the history grows, and a
 * change rewrites only the shards that changed.
 *
 * Moving across is safe: the old single key is still READ when there is no index, and it is only removed after the new
 * layout has been written AND read back identical.
 */

/** The old layout: the whole list under one key. Read for as long as there is no index; removed once the shards are verified. */
export const LEGACY_KEY = "@flippilot_vehicle_history_v1";
export const INDEX_KEY = "@flippilot_vehicle_history_v2_index";
const SHARD_PREFIX = "@flippilot_vehicle_history_v2_shard_";
export const shardKey = (i: number) => `${SHARD_PREFIX}${i}`;
export const SHARD_SIZE = 25;

/** The part of AsyncStorage this uses (so it can be tested with a plain object). */
export type KeyValueStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
  multiGet(keys: readonly string[]): Promise<readonly (readonly [string, string | null])[]>;
  multiSet(pairs: [string, string][]): Promise<void>;
  multiRemove(keys: readonly string[]): Promise<void>;
  getAllKeys(): Promise<readonly string[]>;
};

export type LoadedHistory =
  | { status: "empty" }
  | {
      status: "ok";
      list: FlipRecord[];
      /** Entries that were not flips and were left out: the caller keeps `raw` as a backup before anything is rewritten. */
      dropped: boolean;
      raw: string;
      /** What is stored now, shard by shard (so a save can skip the shards that have not changed). Empty for the old layout. */
      shards: string[];
      /** The index text as stored (null for the old layout). */
      index: string | null;
    }
  | { status: "read-failed" }
  | { status: "unreadable"; raw: string };

const isStoredFlip = (v: unknown): v is FlipRecord =>
  typeof v === "object" && v !== null && !Array.isArray(v) && typeof (v as { id?: unknown }).id === "string" && (v as { id: string }).id.length > 0;

const indexText = (shards: number) => JSON.stringify({ v: 2, shards });

function shardCount(index: string): number | null {
  try {
    const parsed = JSON.parse(index);
    const n = parsed?.shards;
    return parsed?.v === 2 && Number.isInteger(n) && n >= 0 && n < 100000 ? n : null;
  } catch {
    return null;
  }
}

/** Reads the saved flips. Never throws: what went wrong is the `status`. */
export async function loadHistory(storage: KeyValueStorage): Promise<LoadedHistory> {
  let index: string | null;
  try {
    index = await storage.getItem(INDEX_KEY);
  } catch {
    return { status: "read-failed" };
  }

  if (index !== null) {
    const n = shardCount(index);
    if (n === null) return { status: "unreadable", raw: index };
    let rows: readonly (readonly [string, string | null])[];
    try {
      rows = n === 0 ? [] : await storage.multiGet(Array.from({ length: n }, (_, i) => shardKey(i)));
    } catch {
      return { status: "read-failed" };
    }
    const shards: string[] = [];
    const list: FlipRecord[] = [];
    let dropped = false;
    const everything: unknown[] = [];
    for (const [, text] of rows) {
      // A shard the index names that is not there means part of the history is missing: nothing is guessed or overwritten.
      if (text === null) return { status: "unreadable", raw: index };
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { status: "unreadable", raw: text };
      }
      if (!Array.isArray(parsed)) return { status: "unreadable", raw: text };
      everything.push(...parsed);
      const good = parsed.filter(isStoredFlip);
      if (good.length !== parsed.length) dropped = true;
      list.push(...good);
      shards.push(text);
    }
    return { status: "ok", list, dropped, raw: JSON.stringify(everything), shards, index };
  }

  // The old layout.
  let raw: string | null;
  try {
    raw = await storage.getItem(LEGACY_KEY);
  } catch {
    return { status: "read-failed" };
  }
  if (!raw) return { status: "empty" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "unreadable", raw };
  }
  if (!Array.isArray(parsed)) return { status: "unreadable", raw };
  const list = parsed.filter(isStoredFlip);
  return { status: "ok", list, dropped: list.length !== parsed.length, raw, shards: [], index: null };
}

/** What is known to be stored, so a save writes only what changed. Start with `{ shards: [], index: null, verified: false }`, or from a load. */
export type WrittenState = { shards: string[]; index: string | null; verified: boolean };

// `verified` always starts false: the first save of every launch reads the layout back and removes the old single key if
// one is still lying around (a removal that failed last time), which is cheap and keeps a second copy from sitting on the phone.
export const startingState = (loaded: LoadedHistory): WrittenState =>
  loaded.status === "ok" ? { shards: loaded.shards, index: loaded.index, verified: false } : { shards: [], index: null, verified: false };

/**
 * Saves the list in the shard layout, writing only the shards that changed. Throws when a write fails (the caller shows
 * "couldn't be saved"); `state` is only updated after a write that worked. After the first complete write the layout is
 * read back, and only if it is identical is the old single key removed.
 */
export async function saveHistory(storage: KeyValueStorage, list: readonly FlipRecord[], state: WrittenState): Promise<void> {
  const shards: string[] = [];
  for (let i = 0; i < list.length; i += SHARD_SIZE) shards.push(JSON.stringify(list.slice(i, i + SHARD_SIZE)));
  const index = indexText(shards.length);

  const pairs: [string, string][] = [];
  shards.forEach((text, i) => {
    if (state.shards[i] !== text) pairs.push([shardKey(i), text]);
  });
  // The index goes in the same batch as the shards, so it never names shards that are not there.
  if (state.index !== index || pairs.length > 0) pairs.push([INDEX_KEY, index]);
  if (pairs.length > 0) await storage.multiSet(pairs);

  // Shards left over from a longer list. Not named by the index any more, so a failure to remove them costs only space.
  const stale = state.shards.slice(shards.length).map((_, k) => shardKey(shards.length + k));
  if (stale.length > 0) {
    try {
      await storage.multiRemove(stale);
    } catch {
      /* harmless: nothing reads a shard past the index */
    }
  }
  state.shards = shards;
  state.index = index;

  if (!state.verified) {
    const keys = [INDEX_KEY, ...shards.map((_, i) => shardKey(i))];
    const rows = await storage.multiGet(keys);
    const expected = [index, ...shards];
    const same = rows.length === expected.length && rows.every(([, value], i) => value === expected[i]);
    if (same) {
      try {
        await storage.removeItem(LEGACY_KEY);
      } catch {
        /* it is only a copy now; the next start tries again */
      }
      state.verified = true;
    }
  }
}

/** Deletes every saved flip, in either layout (and any shard left behind). */
export async function clearHistoryStorage(storage: KeyValueStorage): Promise<void> {
  const keys = await storage.getAllKeys();
  const mine = keys.filter((k) => k === LEGACY_KEY || k === INDEX_KEY || k.startsWith(SHARD_PREFIX));
  if (mine.length > 0) await storage.multiRemove(mine);
}
