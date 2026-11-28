import crypto from "crypto";
import { Express, Request, Response } from "express";
import { rateLimit } from "../middleware/rateLimit";
import {
  Advert,
  DEFAULT_RADIUS_MILES,
  MAX_IMAGES,
  PLACEMENTS,
  Placement,
  RADIUS_OPTIONS_MILES,
  Viewer,
  addAdvertReport,
  bootfairAdverts,
  feedAdverts,
  placementFull,
  allPictures,
  advertiserKey,
  trustKey,
  imagesOf,
  isPaidUp,
  isTrusted,
  loadAdverts,
  messagesAdverts,
  performanceReport,
  recordEvent,
  saveAdverts,
  scanAdverts,
  toPublicAdvert,
  totals,
} from "../utils/advertStore";
import { adminOk } from "../utils/adminAuth";
import { requireAccount } from "../middleware/accountGuard";
import { checkAdvert, blocking } from "../utils/advertCheck";
import { reviewAdvert } from "../utils/advertReview";
import { cleanPostcode, geocodePostcode, looksLikeUkPoint } from "../utils/geocode";
import { imageSize } from "../utils/imageSize";
import { mediaForAdvert } from "../utils/media";
import { deleteUploads, sniffImage, trySaveUpload } from "../utils/uploadStore";
import { callerDeviceId } from "./messages";
import { REPORT_REASONS } from "./safety";
import { accountById } from "../utils/accountStore";
import { advertEmails } from "../utils/advertEmails";
import { approveForPayment, extendPaidTime, freeMonthState, markPaid, rejectBooking } from "../utils/advertBooking";
import { billing } from "../utils/advertBilling";
import { shouldCount } from "../utils/advertEventGate";
import { networkOf } from "../utils/clientAddress";

/**
 * Adverts.
 *
 * The public side only ever returns what is booked, approved, in date and
 * within reach of the phone asking, so an advert that has ended, was never
 * approved, or is for another part of the country simply isn't there.
 *
 * Where a phone is: it may send a rounded position in the x-approx-location
 * header ("lat,lng"). It is used to pick adverts for that one request and is
 * never stored or logged (a header, not the address, so the request log does not
 * carry it). A phone that sends none is only shown nationwide adverts.
 *
 * The admin side is for whoever runs FlipPilot: off unless ADMIN_TOKEN is set,
 * and then it needs that token in the x-admin-token header. Every advert goes
 * through three checks on the way to being live:
 *   1. wording and link rules (swearing is always refused; scam wording and
 *      dodgy links are refused unless the approver says they have looked),
 *   2. an AI look at the wording and pictures, saved with the advert,
 *   3. a person approving it. Nothing else can approve an advert.
 * And once live, enough different people reporting it takes it off again.
 */

// A "system:" owner can never be a phone (see uploadStore), so no request can name it to list or delete these.
export const IMAGE_OWNER = "system:advert-images";
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

export const text = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 && t.length <= max ? t : null;
};

/** https only, with a real host and no embedded login. */
export function cleanWebsite(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 300) return null;
  try {
    const u = new URL(v.trim());
    if (u.protocol !== "https:" || u.username || u.password || !u.hostname.includes(".")) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export function cleanDate(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Where the phone says it is, rounded to about a mile. Nothing is kept. */
export function parseViewer(req: Request): Viewer {
  const raw = req.headers["x-approx-location"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const m = typeof value === "string" ? value.match(/^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/) : null;
  if (!m) return null;
  const lat = Math.round(Number(m[1]) * 100) / 100;
  const lng = Math.round(Number(m[2]) * 100) / 100;
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
    ? { lat, lng }
    : null;
}

/** Saves one picture sent as base64, judged by its own bytes. */
export function storeImage(raw: unknown): { path: string } | { error: string } {
  const encoded = typeof raw === "string" ? raw.replace(/^data:image\/[a-z+]+;base64,/i, "") : "";
  if (encoded.length < 100) return { error: "No picture received" };
  const buffer = Buffer.from(encoded, "base64");
  if (buffer.length > MAX_IMAGE_BYTES) return { error: "That picture is too large" };
  const type = sniffImage(buffer);
  if (!type) return { error: "Only JPEG, PNG or WebP pictures are allowed" };
  return trySaveUpload(IMAGE_OWNER, buffer, type);
}

// A designed full page is shown whole, so it can be portrait (about 9:16, like 1080 x 1920, which
// uses the most of the screen), square, or landscape (about 16:9, like 1920 x 1080, which shows
// smaller with dark space above and below). It must be big enough to stay sharp and not so thin a
// strip that it can't be read. Anything else is refused with the reason.
const MIN_ARTWORK_WIDTH = 720;
const MAX_ARTWORK_SIDE = 4500;
const MIN_ARTWORK_RATIO = 0.5; // height / width: nothing wider than 2:1
const MAX_ARTWORK_RATIO = 2.3; // nothing taller than about 9:21

export function storeArtwork(raw: unknown): { path: string } | { error: string } {
  const encoded = typeof raw === "string" ? raw.replace(/^data:image\/[a-z+]+;base64,/i, "") : "";
  if (encoded.length < 100) return { error: "No design received" };
  const buffer = Buffer.from(encoded, "base64");
  if (buffer.length > MAX_IMAGE_BYTES) return { error: "That design file is too large (3 MB at most)" };
  const type = sniffImage(buffer);
  if (!type) return { error: "A design must be a JPEG, PNG or WebP picture" };
  const size = imageSize(buffer, type);
  if (!size) return { error: "We couldn't read the size of that picture" };
  if (size.width < MIN_ARTWORK_WIDTH) {
    return { error: `That design is ${size.width} x ${size.height}: it must be at least ${MIN_ARTWORK_WIDTH} pixels wide to look sharp on a phone` };
  }
  if (size.width > MAX_ARTWORK_SIDE || size.height > MAX_ARTWORK_SIDE) {
    return { error: `That design is ${size.width} x ${size.height}: at most ${MAX_ARTWORK_SIDE} pixels on a side` };
  }
  const ratio = size.height / size.width;
  if (ratio < MIN_ARTWORK_RATIO || ratio > MAX_ARTWORK_RATIO) {
    return { error: `That design is ${size.width} x ${size.height}. It must be portrait (about 9:16, like 1080 x 1920), square, or landscape (about 16:9, like 1920 x 1080), and not wider than 2:1 or taller than about 9:21` };
  }
  return trySaveUpload(IMAGE_OWNER, buffer, type);
}

/** Saves up to MAX_IMAGES pictures; if any is bad, none are kept. */
export function storeImages(raw: unknown): { paths: string[] } | { error: string } {
  const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  if (list.length === 0) return { error: "No picture received" };
  if (list.length > MAX_IMAGES) return { error: `An advert can have at most ${MAX_IMAGES} pictures` };
  const paths: string[] = [];
  for (const item of list) {
    const one = storeImage(item);
    if ("error" in one) {
      deleteUploads(paths);
      return { error: one.error };
    }
    paths.push(one.path);
  }
  return { paths };
}

type Area = Pick<Advert, "scope" | "postcode" | "lat" | "lng" | "radiusMiles">;

/**
 * Works out where an advert is for from what the booking says. "local" needs a
 * point on the map, from a postcode (looked up once, then only the point is
 * kept) or given directly; "nationwide" needs nothing. Anything unclear is
 * refused rather than guessed, since a wrong area shows an advert to the wrong
 * people.
 */
export async function resolveArea(b: any, current?: Advert): Promise<{ area: Area } | { error: string }> {
  const scope = b.scope ?? current?.scope;
  if (scope !== "local" && scope !== "nationwide") {
    return { error: 'scope must be "local" (people near the advertiser) or "nationwide"' };
  }
  if (scope === "nationwide") {
    return { area: { scope, postcode: null, lat: null, lng: null, radiusMiles: DEFAULT_RADIUS_MILES } };
  }

  const radius = b.radiusMiles ?? current?.radiusMiles ?? DEFAULT_RADIUS_MILES;
  if (!(RADIUS_OPTIONS_MILES as readonly number[]).includes(radius)) {
    return { error: `radiusMiles must be one of: ${RADIUS_OPTIONS_MILES.join(", ")}` };
  }

  // The same place as before, unless a new postcode or point is given.
  const changingPlace = b.postcode !== undefined || b.lat !== undefined || b.lng !== undefined;
  if (!changingPlace && current?.scope === "local" && typeof current.lat === "number") {
    return { area: { scope, postcode: current.postcode ?? null, lat: current.lat, lng: current.lng ?? null, radiusMiles: radius } };
  }

  const postcode = b.postcode === undefined ? null : cleanPostcode(b.postcode);
  if (b.postcode !== undefined && !postcode) return { error: "That does not look like a UK postcode" };

  if (b.lat !== undefined || b.lng !== undefined) {
    const lat = Number(b.lat);
    const lng = Number(b.lng);
    if (!looksLikeUkPoint(lat, lng)) return { error: "lat and lng must be a point in the UK" };
    return { area: { scope, postcode, lat, lng, radiusMiles: radius } };
  }
  if (!postcode) return { error: "A local advert needs a postcode (or lat and lng) for where the advertiser is" };

  const point = await geocodePostcode(postcode);
  if (!point || !looksLikeUkPoint(point.lat, point.lng)) {
    return { error: `We could not find ${postcode} on the map. Check it, or give lat and lng.` };
  }
  return { area: { scope, postcode, lat: point.lat, lng: point.lng, radiusMiles: radius } };
}

export function stateOf(ad: Advert, now = new Date()): string {
  if (ad.pausedAt && !ad.approved) return "paused-by-reports";
  if (!ad.approved) return "awaiting-approval";
  // A business's own booking isn't live until it's paid for (and while it stays paid up).
  if (ad.booking && !isPaidUp(ad, now)) {
    if (ad.booking.status === "awaiting-payment") return "awaiting-payment";
    if (ad.booking.status === "active" || ad.booking.status === "cancelling") return ad.booking.paidThrough ? "payment-lapsed" : "awaiting-first-payment";
    return ad.booking.status;
  }
  if (now.getTime() >= new Date(ad.endsAt).getTime()) return "ended";
  if (now.getTime() < new Date(ad.startsAt).getTime()) return "scheduled";
  return "live";
}

function forAdmin(ad: Advert, req: Request, all: Advert[] = loadAdverts()) {
  const state = stateOf(ad);
  return {
    ...mediaForAdvert({ ...ad, images: imagesOf(ad), reports: undefined }, req),
    totals: totals(ad),
    state,
    // Something a person has to look at: not approved yet (or taken off), and not already over.
    // Or a business asking for the launch offer's free month.
    needsAttention: (!ad.approved && new Date(ad.endsAt).getTime() > Date.now()) || freeMonthState(ad).state === "asked",
    freeMonth: freeMonthState(ad).state,
    reportCount: new Set((ad.reports ?? []).map((r) => r.deviceId)).size,
    trustedAdvertiser: isTrusted(trustKey(ad), all),
    // Why people reported it: how many said each reason, and the words they added. Never who.
    reportReasons: (ad.reports ?? []).reduce<Record<string, number>>((acc, r) => {
      acc[r.reason] = (acc[r.reason] ?? 0) + 1;
      return acc;
    }, {}),
    reportNotes: (ad.reports ?? []).map((r) => r.details).filter(Boolean).slice(-10),
    // Booked through the portal: the business's email and where the booking has got to.
    ownerEmail: ad.ownerAccountId ? accountById(ad.ownerAccountId)?.email ?? null : null,
    booking: ad.booking ?? null,
    logo: ad.logo ?? null,
  };
}

export function fullReply(res: Response, full: NonNullable<ReturnType<typeof placementFull>>) {
  return res.status(409).json({
    ok: false,
    error: "placement-full",
    message: `${full.label} already has ${full.limit} advertisers sharing that area over those dates, so this would make ${full.count}. Choose other dates, another area or another placement.`,
  });
}

/** Async admin handlers: an error inside one (a corrupt file, a failed write) is a 500, not a dead server. */
export const safe =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response) => {
    fn(req, res).catch((err) => {
      console.error("advert route failed:", err?.message ?? err);
      if (!res.headersSent) res.status(500).json({ ok: false, error: "Something went wrong" });
    });
  };

export function contentReply(res: Response, problems: ReturnType<typeof checkAdvert>) {
  return res.status(422).json({
    ok: false,
    error: "advert-content",
    message: "This advert was not saved: " + problems.map((p) => p.message).join("; ") + ".",
    problems,
    // Swearing can never be waved through. The rest can, by someone who has looked: send reviewed: true.
    canOverride: problems.every((p) => p.kind !== "language"),
  });
}

export default function registerAdvertsRoute(app: Express) {
  /* ---------------- public ---------------- */

  app.get("/adverts", rateLimit(120), (req: Request, res: Response) => {
    const placement = String(req.query.placement ?? "");
    const viewer = parseViewer(req);
    const shape = (ads: Advert[]) => ads.map((a) => mediaForAdvert(toPublicAdvert(a), req));

    // Depends on who asks (where they are), so nothing may be shared between people.
    res.setHeader("Cache-Control", "private, no-store");
    if (placement === "scan") {
      const s = scanAdverts(undefined, undefined, viewer);
      return res.json({ ok: true, layout: s.layout, adverts: shape(s.adverts), panels: shape(s.panels) });
    }
    if (placement === "feed") {
      const f = feedAdverts(undefined, undefined, viewer);
      return res.json({ ok: true, adverts: shape(f.adverts) });
    }
    if (placement === "messages") {
      return res.json({ ok: true, adverts: shape(messagesAdverts(undefined, undefined, viewer).adverts) });
    }
    if (placement === "bootfairs") {
      return res.json({ ok: true, adverts: shape(bootfairAdverts(undefined, undefined, viewer)) });
    }
    return res.status(400).json({ ok: false, error: "Unknown placement" });
  });

  // A view or a tap. Counts only: who did it is never recorded. Each phone's view of an advert
  // counts once a day, and one address can't pile up an advert's figures (see advertEventGate).
  app.post("/adverts/:id/event", rateLimit(240), (req: Request, res: Response) => {
    const type = req.body?.type;
    if (type !== "view" && type !== "click" && type !== "save") {
      return res.status(400).json({ ok: false, error: "Unknown event" });
    }
    const id = String(req.params.id);
    const viewer = typeof req.body?.viewer === "string" ? req.body.viewer : null;
    // The caller's NETWORK, not its exact address: on IPv6 one connection owns a whole /64, and counting each address
    // would let a script dodge the per-address limit that keeps an advert's figures honest.
    if (!shouldCount(id, type, viewer, networkOf(req.ip) || "unknown")) return res.json({ ok: true, counted: false });
    res.json({ ok: true, counted: recordEvent(id, type) });
  });

  // "Report this advert". Private: the advertiser is never told who reported.
  app.post("/adverts/:id/report", rateLimit(10), requireAccount, (req: Request, res: Response) => {
    const caller = callerDeviceId(req);
    if (!caller) return res.status(401).json({ ok: false, error: "Missing device id" });

    const reason = String(req.body?.reason ?? "");
    if (!(REPORT_REASONS as readonly string[]).includes(reason)) {
      return res.status(400).json({ ok: false, error: "Pick a reason for the report" });
    }
    const details = typeof req.body?.details === "string" ? req.body.details.trim().slice(0, 500) : "";

    const filed = addAdvertReport(String(req.params.id), {
      deviceId: caller,
      reason,
      details,
      at: new Date().toISOString(),
    });
    if (!filed) return res.status(404).json({ ok: false, error: "That advert isn't showing any more" });
    res.json({ ok: true });
  });

  /* ---------------- admin ---------------- */

  app.get("/admin/adverts", (req: Request, res: Response) => {
    if (!adminOk(req, res)) return;
    const everything = loadAdverts();
    let ads = everything.map((a) => forAdmin(a, req, everything));
    // ?needs=attention: just what is waiting for a person to look at it.
    if (req.query.needs === "attention") ads = ads.filter((a) => a.needsAttention);
    res.json({ ok: true, adverts: ads });
  });

  // What to tell the advertiser about how their advert did.
  app.get("/admin/adverts/:id/report", (req: Request, res: Response) => {
    if (!adminOk(req, res)) return;
    const ad = loadAdverts().find((a) => a.id === req.params.id);
    if (!ad) return res.status(404).json({ ok: false, error: "No such advert" });
    res.json({ ok: true, report: performanceReport(ad) });
  });

  app.post("/admin/adverts", safe(async (req: Request, res: Response) => {
    if (!adminOk(req, res)) return;
    const b = req.body ?? {};

    const advertiser = text(b.advertiser, 80);
    const title = text(b.title, 80);
    const website = cleanWebsite(b.website);
    const startsAt = cleanDate(b.startsAt);
    const endsAt = cleanDate(b.endsAt);
    const given: unknown[] = Array.isArray(b.placements) ? [...new Set<unknown>(b.placements)] : [];
    const placements = given.filter((p): p is Placement => PLACEMENTS.includes(p as Placement));

    if (!advertiser) return res.status(400).json({ ok: false, error: "advertiser is required (80 characters at most)" });
    if (!title) return res.status(400).json({ ok: false, error: "title is required (80 characters at most)" });
    if (!website) return res.status(400).json({ ok: false, error: "website must be an https address" });
    if (!startsAt || !endsAt || new Date(endsAt) <= new Date(startsAt)) {
      return res.status(400).json({ ok: false, error: "startsAt and endsAt must be dates, with the end after the start" });
    }
    if (placements.length === 0 || placements.length !== given.length) {
      return res.status(400).json({ ok: false, error: `placements must be some of: ${PLACEMENTS.join(", ")}` });
    }
    const tagline = b.tagline === undefined || b.tagline === "" ? "" : text(b.tagline, 120);
    const description = b.description === undefined || b.description === "" ? "" : text(b.description, 300);
    if (tagline === null) return res.status(400).json({ ok: false, error: "tagline is too long (120 characters at most)" });
    if (description === null) return res.status(400).json({ ok: false, error: "description is too long (300 characters at most)" });

    const where = await resolveArea(b);
    if ("error" in where) return res.status(400).json({ ok: false, error: where.error });

    const advert: Advert = {
      id: crypto.randomBytes(8).toString("hex"),
      advertiser,
      title,
      tagline,
      description,
      images: [],
      image: "",
      website,
      placements,
      ...where.area,
      featured: b.featured === true,
      startsAt,
      endsAt,
      approved: false,
      createdAt: new Date().toISOString(),
      stats: {},
      reports: [],
      pausedAt: null,
    };

    const full = placementFull(advert, loadAdverts());
    if (full) return fullReply(res, full);

    // Rude or scammy wording is stopped before anything is saved.
    const problems = blocking(checkAdvert(advert), b.reviewed === true);
    if (problems.length > 0) return contentReply(res, problems);

    // A ready-made full-page design: only for the scan full page.
    let artworkPath: string | null = null;
    if (b.artworkBase64 !== undefined) {
      if (!placements.includes("scan-full")) {
        return res.status(400).json({ ok: false, error: "A designed full page only works for the scan-full placement" });
      }
      const art = storeArtwork(b.artworkBase64);
      if ("error" in art) return res.status(400).json({ ok: false, error: art.error });
      artworkPath = art.path;
    }

    // Pictures and words are optional extras with a design; without one they are required.
    const gaveExtras = b.imagesBase64 !== undefined || b.imageBase64 !== undefined;
    const stored: { paths: string[] } | { error: string } =
      gaveExtras || !artworkPath ? storeImages(b.imagesBase64 ?? b.imageBase64) : { paths: [artworkPath] };
    if ("error" in stored) {
      if (artworkPath) deleteUploads([artworkPath]);
      return res.status(400).json({ ok: false, error: stored.error });
    }
    advert.images = stored.paths;
    advert.image = stored.paths[0];
    advert.artwork = artworkPath;

    advert.aiReview = await reviewAdvert({ ...advert, images: allPictures(advert) });

    // Who lets it go live. Three cases:
    //  - approved: true    a person is asking for it. That sticks only if the AI found nothing to look at;
    //                      otherwise it waits, and they can approve it with PATCH after reading the AI's reasons.
    //  - approved: false   held for a person, whatever else is true.
    //  - not said          goes live by itself ONLY for a trusted advertiser (one a person has approved
    //                      before, never reported or overridden) when the wording rules are completely
    //                      clean and the AI says ok. Anyone else waits for a person.
    const existing = loadAdverts();
    const trusted = isTrusted(advertiserKey(website), existing);
    const clean = checkAdvert(advert).length === 0 && b.reviewed !== true;
    const aiOk = advert.aiReview.verdict === "ok";
    let note: string | undefined;

    if (b.approved === true) {
      advert.approved = aiOk;
      if (aiOk) advert.approvedBy = "person";
      else note = `Saved, but not approved: the AI check said "${advert.aiReview.verdict}". Read its reasons, then approve it yourself if you are happy.`;
    } else if (b.approved !== false && trusted && clean && aiOk) {
      advert.approved = true;
      advert.approvedBy = "auto";
      note = "Approved automatically: this advertiser is trusted (you approved an earlier advert of theirs) and the wording rules and the AI check are both clean.";
    } else if (b.approved !== false) {
      note = !trusted
        ? "Waiting for your approval: this is the first advert from this advertiser, so a person has to read it."
        : `Waiting for your approval: this advertiser is trusted, but ${!clean ? "the wording needed a look" : `the AI check said "${advert.aiReview.verdict}"`}.`;
    }
    if (advert.approved) advert.approvedAt = new Date().toISOString();

    saveAdverts([...existing, advert]);
    res.json({ ok: true, advert: forAdmin(advert, req, [...existing, advert]), ...(note ? { note } : {}) });
  }));

  app.patch("/admin/adverts/:id", safe(async (req: Request, res: Response) => {
    if (!adminOk(req, res)) return;
    const all = loadAdverts();
    const ad = all.find((a) => a.id === req.params.id);
    if (!ad) return res.status(404).json({ ok: false, error: "No such advert" });
    const b = req.body ?? {};
    const next: Advert = { ...ad, images: imagesOf(ad) };

    for (const [key, max] of [["advertiser", 80], ["title", 80]] as const) {
      if (b[key] !== undefined) {
        const v = text(b[key], max);
        if (!v) return res.status(400).json({ ok: false, error: `${key} is invalid` });
        next[key] = v;
      }
    }
    for (const [key, max] of [["tagline", 120], ["description", 300]] as const) {
      if (b[key] !== undefined) {
        const v = b[key] === "" ? "" : text(b[key], max);
        if (v === null) return res.status(400).json({ ok: false, error: `${key} is invalid` });
        next[key] = v;
      }
    }
    if (b.website !== undefined) {
      const v = cleanWebsite(b.website);
      if (!v) return res.status(400).json({ ok: false, error: "website must be an https address" });
      next.website = v;
    }
    if (b.startsAt !== undefined) {
      const v = cleanDate(b.startsAt);
      if (!v) return res.status(400).json({ ok: false, error: "startsAt is invalid" });
      next.startsAt = v;
    }
    if (b.endsAt !== undefined) {
      const v = cleanDate(b.endsAt);
      if (!v) return res.status(400).json({ ok: false, error: "endsAt is invalid" });
      next.endsAt = v;
    }
    if (new Date(next.endsAt) <= new Date(next.startsAt)) {
      return res.status(400).json({ ok: false, error: "The end must be after the start" });
    }
    if (b.placements !== undefined) {
      const list: unknown[] = Array.isArray(b.placements) ? [...new Set<unknown>(b.placements)] : [];
      if (list.length === 0 || !list.every((p) => PLACEMENTS.includes(p as Placement))) {
        return res.status(400).json({ ok: false, error: `placements must be some of: ${PLACEMENTS.join(", ")}` });
      }
      next.placements = list as Placement[];
    }
    if (b.featured !== undefined) next.featured = b.featured === true;

    if (["scope", "postcode", "lat", "lng", "radiusMiles"].some((k) => b[k] !== undefined)) {
      const where = await resolveArea(b, ad);
      if ("error" in where) return res.status(400).json({ ok: false, error: where.error });
      Object.assign(next, where.area);
    }

    // Only re-checked when where or when it shows changed: retitling or un-approving an advert in
    // an area that is already full must still be possible.
    const showsSame =
      JSON.stringify([next.placements, next.startsAt, next.endsAt, next.scope, next.lat, next.lng, next.radiusMiles]) ===
      JSON.stringify([ad.placements, ad.startsAt, ad.endsAt, ad.scope, ad.lat, ad.lng, ad.radiusMiles]);
    const full = showsSame ? null : placementFull(next, all);
    if (full) return fullReply(res, full);

    const wordingChanged = (["advertiser", "title", "tagline", "description", "website"] as const).some(
      (k) => next[k] !== ad[k]
    );
    const approving = b.approved === true && !ad.approved;
    if (b.approved === false) next.approved = false;

    // Changed wording is checked again, and so is anything about to go live.
    if (wordingChanged || approving) {
      const problems = blocking(checkAdvert(next), b.reviewed === true);
      if (problems.length > 0) return contentReply(res, problems);
    }

    let oldImages: string[] = [];
    const newPictures = b.imagesBase64 ?? b.imageBase64;
    if (newPictures !== undefined) {
      const stored = storeImages(newPictures);
      if ("error" in stored) return res.status(400).json({ ok: false, error: stored.error });
      oldImages = imagesOf(ad);
      next.images = stored.paths;
      next.image = stored.paths[0];
    }

    let oldArtwork: string | null = null;
    if (b.artworkBase64 !== undefined || b.removeArtwork === true) {
      oldArtwork = ad.artwork ?? null;
      if (b.artworkBase64 !== undefined) {
        const art = storeArtwork(b.artworkBase64);
        if ("error" in art) {
          if (oldImages.length > 0) deleteUploads(next.images);
          return res.status(400).json({ ok: false, error: art.error });
        }
        next.artwork = art.path;
        // When the old design was also the advert's only picture, the new one replaces it there too.
        if (oldArtwork) next.images = next.images.map((p) => (p === oldArtwork ? art.path : p));
        if (next.image === oldArtwork && oldArtwork) next.image = art.path;
      } else {
        next.artwork = null;
      }
    }
    if (next.artwork && !next.placements.includes("scan-full")) {
      deleteUploads([...(oldImages.length > 0 ? next.images : []), ...(oldArtwork && next.artwork !== ad.artwork ? [next.artwork] : [])]);
      return res.status(400).json({ ok: false, error: "A designed full page only works for the scan-full placement. Remove the design first." });
    }

    // Different words or pictures, or never looked at (an older record): the AI looks again.
    if (wordingChanged || oldImages.length > 0 || oldArtwork !== null || !ad.aiReview) {
      next.aiReview = await reviewAdvert({ ...next, images: allPictures(next) });
    }

    // Changing the words or pictures of an advert that is live must pass again. It stays live by itself
    // only for a trusted advertiser whose new wording is clean and the AI still says ok; otherwise it
    // goes back to waiting for a person, so a good advert can't be edited into a bad one unseen.
    let heldAfterEdit = false;
    const contentChanged = wordingChanged || oldImages.length > 0 || oldArtwork !== null;
    if (contentChanged && ad.approved && next.approved && !approving) {
      const trustedNow = isTrusted(trustKey(next), all.filter((a) => a.id !== ad.id));
      const cleanNow = checkAdvert(next).length === 0 && b.reviewed !== true;
      if (!(trustedNow && cleanNow && next.aiReview?.verdict === "ok")) {
        next.approved = false;
        next.approvedBy = null;
        heldAfterEdit = true;
      }
    }

    if (approving) {
      if (next.aiReview?.verdict === "reject" && b.reviewed !== true) {
        deleteUploads([...(oldImages.length > 0 ? next.images : []), ...(oldArtwork !== null && next.artwork && next.artwork !== ad.artwork ? [next.artwork] : [])]);
        return res.status(422).json({
          ok: false,
          error: "ai-rejected",
          message: "The AI check says this looks like a scam or is not suitable. Read its reasons; if you have looked and are sure, send reviewed: true.",
          aiReview: next.aiReview,
        });
      }
      next.approved = true;
      next.approvedBy = "person";
      next.approvedAt = new Date().toISOString();
      // A business's own booking now waits for them to pay (or, if already paid, goes back on).
      if (next.booking) {
        next.booking = { ...next.booking };
        approveForPayment(next, "person");
      }
      // Approving against the AI's advice is allowed, but the advertiser is never trusted after it.
      if (next.aiReview?.verdict === "reject") next.overrodeAi = true;
      next.pausedAt = null;
      // Old reports were about what was there before someone looked again.
      next.reports = [];
    }

    // The postcode and AI lookups above take seconds. Anything that changed meanwhile (a report, a
    // view count, a delete) must not be overwritten by the copy read before them, so read again and
    // apply only what THIS request changed.
    const latest = loadAdverts();
    const current = latest.find((a) => a.id === ad.id);
    if (!current) {
      deleteUploads(next.images.filter((p) => !imagesOf(ad).includes(p)));
      return res.status(404).json({ ok: false, error: "No such advert" });
    }
    const merged: Advert = { ...current };
    for (const key of Object.keys(next) as (keyof Advert)[]) {
      if (JSON.stringify(next[key]) !== JSON.stringify(ad[key])) (merged as any)[key] = next[key];
    }
    saveAdverts(latest.map((a) => (a.id === ad.id ? merged : a)));
    // Old files go, unless the saved advert still uses them.
    const stillUsed = new Set(allPictures(merged));
    deleteUploads([...oldImages, ...(oldArtwork ? [oldArtwork] : [])].filter((p) => !stillUsed.has(p)));
    if (approving && merged.booking && merged.ownerAccountId) {
      const to = accountById(merged.ownerAccountId)?.email;
      if (to && merged.booking.status === "awaiting-payment") void advertEmails.approved(merged, to).catch(() => {});
    }
    res.json({
      ok: true,
      advert: forAdmin(merged, req, latest.map((a) => (a.id === ad.id ? merged : a))),
      ...(heldAfterEdit ? { note: "Saved, but it is now waiting for your approval again: the wording or pictures changed and the checks did not all come back clean for a trusted advertiser." } : {}),
    });
  }));

  // Run the AI check again, for example after switching the key on.
  app.post("/admin/adverts/:id/review", safe(async (req: Request, res: Response) => {
    if (!adminOk(req, res)) return;
    const all = loadAdverts();
    const ad = all.find((a) => a.id === req.params.id);
    if (!ad) return res.status(404).json({ ok: false, error: "No such advert" });
    const review = await reviewAdvert({ ...ad, images: allPictures(ad) });
    // Read again after the slow call, so a delete or report in the meantime isn't undone.
    const latest = loadAdverts();
    const current = latest.find((a) => a.id === ad.id);
    if (!current) return res.status(404).json({ ok: false, error: "No such advert" });
    current.aiReview = review;
    saveAdverts(latest);
    res.json({ ok: true, advert: forAdmin(current, req, latest) });
  }));

  // Turn down a business's advert, saying why. They see the reason and can change it and send it again.
  app.post("/admin/adverts/:id/reject", (req: Request, res: Response) => {
    if (!adminOk(req, res)) return;
    const reason = text(req.body?.reason, 500);
    if (!reason) return res.status(400).json({ ok: false, error: "Say why, so they can put it right (500 characters at most)." });
    const all = loadAdverts();
    const ad = all.find((a) => a.id === req.params.id);
    if (!ad) return res.status(404).json({ ok: false, error: "No such advert" });
    if (!ad.booking) return res.status(400).json({ ok: false, error: "Only adverts booked through the portal are rejected this way; use PATCH approved: false or delete it." });
    rejectBooking(ad, reason);
    saveAdverts(all);
    const to = ad.ownerAccountId ? accountById(ad.ownerAccountId)?.email : null;
    if (to) void advertEmails.rejected(ad, to, reason).catch(() => {});
    res.json({ ok: true, advert: forAdmin(ad, req, all) });
  });

  // Paid by invoice (or any way outside card payments): it shows for this many months.
  app.post("/admin/adverts/:id/mark-paid", (req: Request, res: Response) => {
    if (!adminOk(req, res)) return;
    const months = Number(req.body?.months);
    if (!Number.isInteger(months) || months < 1 || months > 12) return res.status(400).json({ ok: false, error: "months must be 1 to 12" });
    const all = loadAdverts();
    const ad = all.find((a) => a.id === req.params.id);
    if (!ad || !ad.booking) return res.status(404).json({ ok: false, error: "No such portal booking" });
    if (!ad.approved) return res.status(409).json({ ok: false, error: "Approve it first: nothing shows until a person has approved it." });
    markPaid(ad, months);
    saveAdverts(all);
    const to = ad.ownerAccountId ? accountById(ad.ownerAccountId)?.email : null;
    if (to) void advertEmails.live(ad, to).catch(() => {});
    res.json({ ok: true, advert: forAdmin(ad, req, all) });
  });

  // The launch offer's free month, which a business asked for: add it (grant: true) or say why not.
  // Card payers get a credit that pays their next month; invoice payers get a month more of paid time.
  app.post("/admin/adverts/:id/free-month", safe(async (req: Request, res: Response) => {
    if (!adminOk(req, res)) return;
    const grant = req.body?.grant === true;
    const reason = grant ? null : text(req.body?.reason, 500);
    if (!grant && !reason) return res.status(400).json({ ok: false, error: "Say why not, so they understand (500 characters at most)." });
    const all = loadAdverts();
    const ad = all.find((a) => a.id === req.params.id);
    if (!ad || !ad.booking) return res.status(404).json({ ok: false, error: "No such portal booking" });
    if (freeMonthState(ad).state !== "asked") return res.status(409).json({ ok: false, error: "They haven't asked for a free month, or it's already been decided." });
    const byCard = !!ad.booking.stripe?.subscriptionId;
    if (grant && byCard && !ad.booking.stripe?.customerId) return res.status(409).json({ ok: false, error: "This card booking has no Stripe customer recorded, so the credit can't be added here. Add it in the Stripe dashboard instead." });
    // Decided before Stripe is called, so a second click can't add a second month.
    ad.booking.freeMonth = { ...ad.booking.freeMonth!, decidedAt: new Date().toISOString(), granted: grant, reason };
    if (grant && !byCard) extendPaidTime(ad, 1);
    saveAdverts(all);
    if (grant && byCard) {
      try {
        await billing.creditNextMonth(ad.booking.stripe!.customerId!, ad.booking.monthlyPence, ad.title);
      } catch (err: any) {
        console.error("free month credit failed:", err?.response?.data?.error?.message ?? err?.message ?? err);
        const latest = loadAdverts();
        const again = latest.find((a) => a.id === ad.id);
        if (again?.booking?.freeMonth) {
          again.booking.freeMonth = { ...again.booking.freeMonth, decidedAt: null, granted: null, reason: null };
          saveAdverts(latest);
        }
        return res.status(502).json({ ok: false, error: "Stripe didn't take the credit, so nothing was added. Try again, or add it in the Stripe dashboard." });
      }
    }
    const to = ad.ownerAccountId ? accountById(ad.ownerAccountId)?.email : null;
    if (to) void advertEmails.freeMonthDecided(ad, to, grant, byCard, reason).catch(() => {});
    const latest = loadAdverts();
    const now = latest.find((a) => a.id === ad.id) ?? ad;
    res.json({ ok: true, advert: forAdmin(now, req, latest), note: grant ? (byCard ? "Added: their next monthly payment is covered." : "Added: a month more of paid time.") : "Told them why." });
  }));

  app.delete("/admin/adverts/:id", (req: Request, res: Response) => {
    if (!adminOk(req, res)) return;
    const all = loadAdverts();
    const ad = all.find((a) => a.id === req.params.id);
    if (!ad) return res.status(404).json({ ok: false, error: "No such advert" });
    saveAdverts(all.filter((a) => a.id !== ad.id));
    deleteUploads(allPictures(ad));
    res.json({ ok: true });
  });
}
