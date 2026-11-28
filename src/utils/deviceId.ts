import "react-native-get-random-values";
import AsyncStorage from "@react-native-async-storage/async-storage";

// A stable, self-generated id for this install. Before someone signs in it is
// all that names them; once they sign in the account's own id replaces it (see
// adoptDeviceId below), and the free scans, which are counted per account, follow
// the account. It is not a security credential (clearing app storage gets a
// fresh one); see backend/middleware/freeScanLimit.ts.
const STORAGE_KEY = "flippilot.deviceId";

let cached: string | null = null;

function randomId(): string {
  // The phone's own random-number source where there is one (the polyfill above makes it available), not Math.random,
  // which is predictable. A guessed id is all it would take to borrow an unowned phone's subscription.
  const bytes = new Uint8Array(16);
  const source = (globalThis as any).crypto;
  if (source?.getRandomValues) source.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${Date.now().toString(16)}-${hex}`;
}

// Two screens asking for the id at the same moment on a first launch used to each make their own, and a scan token
// minted under one was then refused under the other. Everyone now waits on the same lookup.
let inFlight: Promise<string> | null = null;

export function getDeviceId(): Promise<string> {
  if (cached) return Promise.resolve(cached);
  if (!inFlight) {
    inFlight = loadDeviceId().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

async function loadDeviceId(): Promise<string> {
  if (cached) return cached;

  try {
    const stored = await AsyncStorage.getItem(STORAGE_KEY);
    if (stored) {
      cached = stored;
      return stored;
    }
  } catch {
    // Fall through and generate one for this session; it just won't persist.
  }

  const id = randomId();
  cached = id;
  try {
    await AsyncStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Storage failed — the id still works for this session.
  }
  return id;
}

/**
 * Signing in hands the phone the id its account owns; from then on that is the id it uses.
 */
export async function adoptDeviceId(id: string): Promise<void> {
  cached = id;
  try {
    await AsyncStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Storage failed — the id still works for this session.
  }
}

/**
 * After signing out or deleting an account the phone can no longer use that account's id (it is
 * protected), so it starts again with a fresh one of its own.
 */
export async function resetDeviceId(): Promise<string> {
  const id = randomId();
  await adoptDeviceId(id);
  return id;
}
