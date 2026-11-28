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
import scanStepsRoute from "../routes/scanSteps";
import { trySaveUpload } from "../utils/uploadStore";
import { addFeedback } from "../utils/feedbackStore";
import { addPriceReport } from "../utils/priceReportStore";
import { shouldCount, resetEventGate } from "../utils/advertEventGate";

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
