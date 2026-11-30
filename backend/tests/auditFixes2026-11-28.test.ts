import "./setupEnv";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import http from "http";
import express from "express";
import type { AddressInfo } from "net";
import { dataPath } from "../config/dataDir";
import { deleteAccount, findOrCreateAccount } from "../utils/accountStore";
import { freeScanRecordFor, freeScanStatus, takeFreeScan, accountFreeKey } from "../middleware/freeScanLimit";
import vehiclePriceRoute from "../routes/vehiclePrice";
import vehiclePhotoRoute from "../routes/vehiclePhotoAnalysis";
import scanStepsRoute from "../routes/scanSteps";
import { trySaveUpload } from "../utils/uploadStore";
import { addFeedback } from "../utils/feedbackStore";
import { addPriceReport } from "../utils/priceReportStore";
import { shouldCount, resetEventGate } from "../utils/advertEventGate";
import { checkReviewCode, clearReviewAttemptsForTests } from "../utils/reviewAccount";
import registerEbayExportRoute from "../routes/ebayExport";

// Found in the 28 Nov 2026 audit. Each of these once let something through that should not have got in.

describe("an account cannot take a dealership's id as its own", () => {
  test("a dealer: id sent at sign-up is not adopted", () => {
    const { account } = findOrCreateAccount("dealer-id-test@example.com", "dealer:dlr-12345678");
    assert.notEqual(account.canonicalDeviceId, "dealer:dlr-12345678");
  });

  test("a system: id is still refused", () => {
    const { account } = findOrCreateAccount("system-id-test@example.com", "system:something-long");
    assert.notEqual(account.canonicalDeviceId, "system:something-long");
  });
});

describe("the free-scan counter never guesses when its file cannot be read", () => {
  const file = dataPath("freeScans.json");
  let before: string | null = null;

  test("setup", () => {
    before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  });

  test("a damaged file throws instead of giving everyone a fresh allowance", () => {
    fs.writeFileSync(file, "{ this is not json");
    assert.throws(() => freeScanRecordFor("acct:someone"));
    assert.throws(() => takeFreeScan(accountFreeKey("someone"), 5));
    // and the damaged file is still there to be looked at, not overwritten
    assert.equal(fs.readFileSync(file, "utf8"), "{ this is not json");
  });

  test("a missing file is simply empty", () => {
    fs.rmSync(file, { force: true });
    assert.equal(freeScanRecordFor("acct:someone"), null);
  });

  test("restore", () => {
    if (before === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, before);
  });
});

describe("vehicle routes turn away junk before it can use the shared daily budget", () => {
  let server: http.Server;
  let base = "";

  before(async () => {
    const app = express();
    app.use(express.json({ limit: "10mb" }));
    app.use(vehiclePriceRoute);
    app.use(vehiclePhotoRoute);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const post = async (path: string, body: unknown) => (await fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })).json() as Promise<any>;

  test("/vehicle-price: no make, a huge make, or a bad year is refused", async () => {
    assert.equal((await post("/vehicle-price", {})).ok, false);
    assert.equal((await post("/vehicle-price", { make: "x".repeat(5000), model: "Golf", year: 2015 })).ok, false);
    assert.equal((await post("/vehicle-price", { make: "VW", model: "Golf", year: 1800 })).ok, false);
  });

  test("/vehicle-photo-analysis: a missing, short or non-text image is refused", async () => {
    assert.equal((await post("/vehicle-photo-analysis", {})).error, "Invalid or missing image");
    assert.equal((await post("/vehicle-photo-analysis", { imageBase64: "abc" })).error, "Invalid or missing image");
    assert.equal((await post("/vehicle-photo-analysis", { imageBase64: Array(60).fill("a") })).error, "Invalid or missing image");
  });
});

describe("scan steps turn away impossible input before it costs anything", () => {
  let server: http.Server;
  let base = "";
  before(async () => {
    const app = express();
    app.use(express.json({ limit: "10mb" }));
    app.use(scanStepsRoute);
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  test("a barcode of thousands of digits (or too few) is not a barcode", async () => {
    for (const q of ["1".repeat(5000), "123", ""]) {
      const body: any = await (await fetch(`${base}/identify-barcode?q=${q}`)).json();
      assert.equal(body.error, "bad-barcode");
    }
  });

  test("/price refuses a missing or enormous title", async () => {
    for (const title of [undefined, "", "x".repeat(5000), 42]) {
      const body: any = await (await fetch(`${base}/price`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-device-id": "device-for-tests-1" },
        body: JSON.stringify({ title }),
      })).json();
      assert.equal(body.error, "Missing title");
    }
  });
});

describe("photo uploads stop before the disk is full", () => {
  test("past the total limit a photo is refused with a message", () => {
    const before = process.env.UPLOADS_MAX_TOTAL_MB;
    process.env.UPLOADS_MAX_TOTAL_MB = "0.000001";
    try {
      const result = trySaveUpload("device-for-tests-1", Buffer.alloc(2000), "jpg");
      assert.ok("error" in result);
    } finally {
      if (before === undefined) delete process.env.UPLOADS_MAX_TOTAL_MB;
      else process.env.UPLOADS_MAX_TOTAL_MB = before;
    }
  });
});

describe("feedback and price-report files are never overwritten when unreadable", () => {
  test("a damaged feedback file throws and is left as it was", () => {
    const file = dataPath("feedback.json");
    fs.writeFileSync(file, "not json");
    assert.throws(() => addFeedback("device-for-tests-1", { kind: "feedback", rating: null, text: "hello" }));
    assert.equal(fs.readFileSync(file, "utf8"), "not json");
    fs.rmSync(file, { force: true });
  });

  test("a damaged price-report file throws and is left as it was", () => {
    const file = dataPath("price-reports.json");
    fs.writeFileSync(file, "not json");
    assert.throws(() => addPriceReport("device-for-tests-1", {} as any));
    assert.equal(fs.readFileSync(file, "utf8"), "not json");
    fs.rmSync(file, { force: true });
  });
});

describe("the advert event gate has a ceiling", () => {
  test("one address still counts up to its limit, then stops", () => {
    resetEventGate();
    let counted = 0;
    for (let i = 0; i < 60; i++) if (shouldCount("ad-1", "click", null, "1.2.3.4")) counted++;
    assert.equal(counted, 40);
  });
});

describe("deleting an account does not reset the month's free scans", () => {
  const MONTH = 5;
  const count = (accountId: string) => freeScanStatus(accountFreeKey(accountId), MONTH).used;

  test("the same email signing up again keeps what it had used", () => {
    const email = "reset-test-1@example.com";
    const first = findOrCreateAccount(email, undefined).account;
    for (let i = 0; i < 3; i++) takeFreeScan(accountFreeKey(first.id), MONTH);
    assert.equal(count(first.id), 3);

    assert.equal(deleteAccount(first.id), true);
    // the old account's own counter is gone, and nothing readable (no email) is left in the file
    assert.equal(freeScanRecordFor(accountFreeKey(first.id)), null);
    assert.ok(!fs.readFileSync(dataPath("freeScans.json"), "utf8").includes(email));

    const second = findOrCreateAccount(email, undefined).account;
    assert.notEqual(second.id, first.id);
    assert.equal(count(second.id), 3);
    // and it carries on from there
    takeFreeScan(accountFreeKey(second.id), MONTH);
    assert.equal(count(second.id), 4);
  });

  test("a different email starts at zero", () => {
    const other = findOrCreateAccount("reset-test-2@example.com", undefined).account;
    assert.equal(count(other.id), 0);
  });

  test("an account that used nothing leaves nothing behind", () => {
    const email = "reset-test-3@example.com";
    const a = findOrCreateAccount(email, undefined).account;
    deleteAccount(a.id);
    const file = dataPath("freeScans.json");
    const store = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    assert.equal(Object.keys(store).filter((k) => k.startsWith("mail:")).length, 0); // the earlier email's was picked up again by its new account, and this one used nothing
  });

  test("the kept count is used once: after a second delete it is kept again, not doubled", () => {
    const email = "reset-test-1@example.com";
    const again = findOrCreateAccount(email, undefined).account;
    assert.equal(count(again.id), 4);
    deleteAccount(again.id);
    const third = findOrCreateAccount(email, undefined).account;
    assert.equal(count(third.id), 4);
  });
});

describe("the Play reviewers' sign-in cannot be locked by one network", () => {
  const env = { REVIEW_ACCOUNT_EMAIL: "reviewer@example.com", REVIEW_ACCOUNT_CODE: "482915" };
  const MIN = 60_000;

  test("five wrong codes shut THAT network only", () => {
    clearReviewAttemptsForTests();
    const t0 = Date.parse("2026-11-30T10:00:00Z");
    for (let i = 0; i < 4; i++) assert.equal(checkReviewCode("000001", t0 + i, env, "1.1.1.1").ok, false);
    assert.deepEqual(checkReviewCode("000001", t0 + 5, env, "1.1.1.1"), { ok: false, reason: "locked" });
    assert.deepEqual(checkReviewCode("482915", t0 + MIN, env, "1.1.1.1"), { ok: false, reason: "locked" }, "the attacker's network stays shut, right code or not");
    assert.deepEqual(checkReviewCode("482915", t0 + MIN, env, "2.2.2.2"), { ok: true }, "the reviewers, on their own network, are not locked out");
  });

  test("a guesser with many networks is stopped by the backstop for everyone", () => {
    clearReviewAttemptsForTests();
    const t0 = Date.parse("2026-11-30T11:00:00Z");
    for (let n = 0; n < 10; n++) for (let i = 0; i < 5; i++) checkReviewCode("000001", t0 + n * 10 + i, env, `10.0.0.${n}`);
    assert.deepEqual(checkReviewCode("482915", t0 + MIN, env, "9.9.9.9"), { ok: false, reason: "locked" });
    assert.deepEqual(checkReviewCode("482915", t0 + 31 * MIN, env, "9.9.9.9"), { ok: true }, "and it opens again after half an hour");
  });
});

describe("the eBay sign-in is only accepted with the state the server issued", () => {
  let server: http.Server;
  let base = "";
  const saved: Record<string, string | undefined> = {};

  before(async () => {
    for (const k of ["EBAY_SELL_CLIENT_ID", "EBAY_SELL_CLIENT_SECRET", "EBAY_SELL_RUNAME", "TOKEN_ENCRYPTION_KEY", "EBAY_REQUIRE_STATE"]) saved[k] = process.env[k];
    process.env.EBAY_SELL_CLIENT_ID = "id";
    process.env.EBAY_SELL_CLIENT_SECRET = "secret";
    process.env.EBAY_SELL_RUNAME = "runame";
    process.env.TOKEN_ENCRYPTION_KEY = process.env.TOKEN_ENCRYPTION_KEY || "k".repeat(40);
    delete process.env.EBAY_REQUIRE_STATE;
    const app = express();
    app.use(express.json());
    registerEbayExportRoute(app);
    await new Promise<void>((ok) => { server = app.listen(0, "127.0.0.1", () => ok()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    server?.close();
  });

  const stateFor = async (deviceId: string) => new URL(((await (await fetch(`${base}/ebay/connect-url?deviceId=${deviceId}`)).json()) as any).url).searchParams.get("state")!;
  const callback = async (body: unknown) => (await fetch(`${base}/ebay/callback`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<any>;

  test("a code with no state is refused", async () => {
    assert.equal((await callback({ deviceId: "device-aaaa-1111", code: "x" })).error, "bad-state");
  });

  test("a made-up state is refused", async () => {
    assert.equal((await callback({ deviceId: "device-aaaa-1111", code: "x", state: "f".repeat(32) })).error, "bad-state");
  });

  test("a state made for ANOTHER device is refused (and used up)", async () => {
    const s = await stateFor("victim-device-1111");
    assert.equal((await callback({ deviceId: "attacker-device-2222", code: "x", state: s })).error, "bad-state");
    assert.equal((await callback({ deviceId: "victim-device-1111", code: "x", state: s })).error, "bad-state", "it was used up by the failed try");
  });

  test("the right state passes the check (the eBay exchange itself then fails here, offline), and works once", async () => {
    const s = await stateFor("device-bbbb-2222");
    const first = await callback({ deviceId: "device-bbbb-2222", code: "x", state: s });
    assert.equal(first.error, "oauth-failed", "it got past the state check and on to eBay");
    assert.equal((await callback({ deviceId: "device-bbbb-2222", code: "x", state: s })).error, "bad-state");
  });

  test("EBAY_REQUIRE_STATE=off lets an older app build (no state) through to eBay", async () => {
    process.env.EBAY_REQUIRE_STATE = "off";
    assert.equal((await callback({ deviceId: "device-cccc-3333", code: "x" })).error, "oauth-failed");
    delete process.env.EBAY_REQUIRE_STATE;
  });
});
