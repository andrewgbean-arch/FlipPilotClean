import "./setupEnv";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import http from "http";
import express from "express";
import type { AddressInfo } from "net";
import { dataPath } from "../config/dataDir";
import { findOrCreateAccount } from "../utils/accountStore";
import { freeScanRecordFor, takeFreeScan, accountFreeKey } from "../middleware/freeScanLimit";
import vehiclePriceRoute from "../routes/vehiclePrice";
import vehiclePhotoRoute from "../routes/vehiclePhotoAnalysis";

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
