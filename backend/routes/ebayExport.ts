import { Express, Request, Response } from "express";
import crypto from "crypto";

import {
  buildAuthorizeUrl,
  disconnect,
  ebaySellConfigured,
  exchangeCodeForTokens,
  getValidAccessToken,
  isConnected,
} from "../ebay/ebaySellAuth";
import { exportListingToEbay } from "../ebay/ebaySellApi";
import { loadListings } from "./publishedListings";
import { rateLimit } from "../middleware/rateLimit";
import { sellingGate } from "../middleware/sellingGate";

/** States handed out for an eBay sign-in that has not come back yet: state -> the device it was made for, and when it runs out. */
const pendingStates = new Map<string, { deviceId: string; expires: number }>();
const STATE_LIFE_MS = 10 * 60_000;
const MAX_PENDING_STATES = 2000;

function newState(deviceId: string): string {
  const now = Date.now();
  for (const [s, p] of pendingStates) if (p.expires <= now) pendingStates.delete(s);
  // Full of live ones: the oldest goes (a Map keeps insertion order), so it can never grow without limit.
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldest = pendingStates.keys().next().value;
    if (oldest === undefined) break;
    pendingStates.delete(oldest);
  }
  const state = crypto.randomBytes(16).toString("hex");
  pendingStates.set(state, { deviceId, expires: now + STATE_LIFE_MS });
  return state;
}

/** True once, for a state made for this device that has not run out. The state is used up either way. */
function takeState(state: string, deviceId: string): boolean {
  const found = pendingStates.get(state);
  pendingStates.delete(state);
  return !!found && found.deviceId === deviceId && found.expires > Date.now();
}

export default function registerEbayExportRoute(app: Express) {
  /* -------------------------------------------------------
     CONNECT: the app opens the returned URL in an auth session
     (expo-web-browser's openAuthSessionAsync), then posts the code
     it gets back to /ebay/callback.
  ------------------------------------------------------- */
  app.get("/ebay/connect-url", (req: Request, res: Response) => {
    if (!ebaySellConfigured()) {
      return res.json({ ok: false, error: "not-configured", message: "eBay export isn't set up yet." });
    }
    const deviceId = String(req.query.deviceId ?? "");
    if (!deviceId) return res.status(400).json({ ok: false, error: "Missing deviceId" });

    // The state round-trips through eBay unchanged. It is a one-time number the SERVER remembers for this device, and the
    // callback only accepts a code that comes with it (see newState / takeState): without that, anyone could post THEIR
    // eBay code against someone else's device id and connect their own eBay account to it.
    const state = newState(deviceId);
    res.json({
      ok: true,
      url: buildAuthorizeUrl(state),
      // The app watches for the browser reaching this exact page to know
      // sign-in is done, then reads the ?code= eBay appended to it.
      redirectUrl: process.env.EBAY_SELL_REDIRECT_URL ?? null,
    });
  });

  app.post("/ebay/callback", rateLimit(10), async (req: Request, res: Response) => {
    const { deviceId, code, state } = req.body ?? {};
    if (typeof deviceId !== "string" || typeof code !== "string") {
      return res.status(400).json({ ok: false, error: "Missing deviceId or code" });
    }
    // A state that comes with the code must be one this server gave out for THIS device, once. A request with none is
    // refused too, unless EBAY_REQUIRE_STATE=off (for an app build from before 30 Nov 2026, which does not send it back).
    const stateRequired = !/^(off|0|false|no)$/i.test((process.env.EBAY_REQUIRE_STATE ?? "").trim());
    if (state !== undefined || stateRequired) {
      if (typeof state !== "string" || !takeState(state, deviceId)) {
        return res.status(400).json({ ok: false, error: "bad-state", message: "That eBay sign-in has run out. Please try connecting again." });
      }
    }

    try {
      await exchangeCodeForTokens(deviceId, code);
      res.json({ ok: true, connected: true });
    } catch (err: any) {
      console.log("eBay OAuth exchange failed:", err?.response?.data ?? err?.message);
      res.json({ ok: false, error: "oauth-failed", message: "Couldn't connect your eBay account. Please try again." });
    }
  });

  app.get("/ebay/status", (req: Request, res: Response) => {
    const deviceId = String(req.query.deviceId ?? "");
    res.json({ connected: deviceId ? isConnected(deviceId) : false, configured: ebaySellConfigured() });
  });

  app.post("/ebay/disconnect", (req: Request, res: Response) => {
    const { deviceId } = req.body ?? {};
    if (typeof deviceId === "string") disconnect(deviceId);
    res.json({ ok: true });
  });

  /* -------------------------------------------------------
     EXPORT a FlipPilot listing to the seller's own eBay account.
     sellingGate applies here too - exporting is still selling.
  ------------------------------------------------------- */
  app.post("/ebay/export/:listingId", rateLimit(10), sellingGate, async (req: Request, res: Response) => {
    const { deviceId } = req.body ?? {};
    if (typeof deviceId !== "string") {
      return res.status(400).json({ ok: false, error: "Missing deviceId" });
    }

    const listing = loadListings().find((l: any) => String(l.id) === req.params.listingId);
    if (!listing) {
      return res.status(404).json({ ok: false, error: "not-found", message: "Listing not found." });
    }
    if (listing.deviceId && listing.deviceId !== deviceId) {
      return res.status(403).json({ ok: false, error: "not-yours", message: "That's not your listing." });
    }

    const accessToken = await getValidAccessToken(deviceId);
    if (!accessToken) {
      return res.json({
        ok: false,
        error: "not-connected",
        message: "Connect your eBay account first.",
      });
    }

    const result = await exportListingToEbay(accessToken, {
      id: listing.id,
      title: listing.title,
      price: Number(listing.price),
      description: listing.description,
    });

    res.json(result);
  });
}
