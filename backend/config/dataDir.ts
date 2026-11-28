import dotenv from "dotenv";
import fs from "fs";
import path from "path";

/**
 * Where every data file lives: listings, accounts, credits, messages, photos and the rest.
 *
 *   DATA_DIR=/some/path   put it there (on a host, mount the persistent disk at this path)
 *   (not set)             backend/data, the same place whether the server is run from the source
 *                         (npm run dev) or from the compiled code in dist (npm start)
 *
 * Without a persistent disk a host wipes these files at every redeploy, so on a real server set DATA_DIR
 * to the disk. The server says where it is using at start-up, and the launch check warns if it is not set.
 *
 * This is read the moment it is first imported, which is before server.ts loads the .env file, so it loads
 * the .env itself (loading it twice is harmless).
 */
dotenv.config();

const backendRoot = (() => {
  const here = path.resolve(__dirname, "..");
  // In compiled code this file is backend/dist/config, so the backend folder is one level further up.
  return path.basename(here) === "dist" ? path.resolve(here, "..") : here;
})();

const configured = process.env.DATA_DIR?.trim();

export const DATA_DIR = configured ? path.resolve(configured) : path.join(backendRoot, "data");
export const DATA_DIR_IS_CONFIGURED = Boolean(configured);

// Several stores write without making the folder first, so a brand-new disk must not be missing it.
fs.mkdirSync(DATA_DIR, { recursive: true });

/**
 * Saves JSON so a crash or a full disk can never leave a half-written file: it is written to a temporary file
 * first and then renamed over the real one (a rename is all-or-nothing).
 */
export function writeJsonAtomic(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    // Forced to the disk BEFORE the rename: without that, a power cut or host crash just after the rename can leave the real
    // file empty (the new name on disk, its contents not yet).
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeSync(fd, JSON.stringify(data, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    renameWithRetry(tmp, file);
  } catch (err) {
    // A full disk or a failed rename must not leave the temporary file behind to eat what space is left.
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* nothing more to do */
    }
    throw err;
  }
}

// On Windows a rename over a file that something else has open at that instant (a virus scanner, the
// search indexer, another reader) fails with EPERM/EBUSY/EACCES, and works a few milliseconds later. Linux
// hosts never hit this; for a development machine a short retry avoids spurious "could not save" errors.
const TRANSIENT_RENAME_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"]);
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err: any) {
      if (attempt >= 6 || !TRANSIENT_RENAME_ERRORS.has(err?.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * (attempt + 1));
    }
  }
}

/** A file inside the data folder. */
export const dataPath = (...parts: string[]): string => path.join(DATA_DIR, ...parts);
