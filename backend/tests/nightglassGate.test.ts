import "./setupEnv";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "http";
import express from "express";
import registerGamesRoute from "../routes/games";
import { accountGuard } from "../middleware/accountGuard";
import { createSession, findOrCreateAccount } from "../utils/accountStore";
import { grant } from "../utils/creditStore";
import { UNLOCK_CREDITS, unlockWithCredits } from "../utils/nightglassStore";

// Found in the 28 Nov 2026 audit: chapters 2 to 12 are paid for (28 days of waiting, or 25 credits) but the server handed
// them to anyone who knew the address; the unlock was only checked in the app. NIGHTGLASS_GATE=on makes the server check.

let server: http.Server;
let base = "";

before(async () => {
  const app = express();
  app.use(express.json());
  app.use(accountGuard);
  registerGamesRoute(app);
  await new Promise<void>((ok) => {
    server = app.listen(0, "127.0.0.1", () => ok());
  });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => {
  delete process.env.NIGHTGLASS_GATE;
  server?.close();
});

const get = async (path: string, token?: string) => {
  const res = await fetch(base + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return { status: res.status, cache: res.headers.get("cache-control") ?? "", text: await res.text() };
};

function player(email: string) {
  const { account } = findOrCreateAccount(email, undefined);
  return { account, token: createSession(account.id) };
}

describe("with the gate OFF (the default) nothing changes", () => {
  test("a chapter downloads without signing in", async () => {
    delete process.env.NIGHTGLASS_GATE;
    const r = await get("/games/nightglass/chapter2.html?v=1");
    assert.equal(r.status, 200);
    assert.match(r.cache, /public/);
  });
});

describe("with NIGHTGLASS_GATE=on", () => {
  test("setup", () => {
    process.env.NIGHTGLASS_GATE = "on";
  });

  test("a chapter after the first needs a signed-in account", async () => {
    const r = await get("/games/nightglass/chapter2.html?v=1");
    assert.equal(r.status, 401);
    assert.doesNotMatch(r.text, /<html/i);
  });

  test("an account that has not unlocked it is refused", async () => {
    const p = player("gate-locked@example.com");
    const r = await get("/games/nightglass/chapter2.html?v=1", p.token);
    assert.equal(r.status, 403);
    assert.doesNotMatch(r.text, /<html/i);
  });

  test("an account that has unlocked it gets it, and it is not kept by a shared cache", async () => {
    const p = player("gate-unlocked@example.com");
    grant(p.account.id, UNLOCK_CREDITS, "gift");
    assert.equal(unlockWithCredits(p.account.id, 2).ok, true);
    const r = await get("/games/nightglass/chapter2.html?v=1", p.token);
    assert.equal(r.status, 200);
    assert.match(r.text, /<html/i);
    assert.match(r.cache, /private/);
  });

  test("unlocking chapter 2 does not open chapter 3", async () => {
    const p = player("gate-in-order@example.com");
    grant(p.account.id, UNLOCK_CREDITS, "gift");
    unlockWithCredits(p.account.id, 2);
    assert.equal((await get("/games/nightglass/chapter3.html?v=1", p.token)).status, 403);
  });

  test("chapter one stays free for everyone", async () => {
    assert.equal((await get("/games/nightglass/chapter1.html?v=1")).status, 200);
  });

  test("a wrong token is the same as no sign-in", async () => {
    assert.equal((await get("/games/nightglass/chapter2.html?v=1", "fp_not-a-real-token")).status, 401);
  });
});
