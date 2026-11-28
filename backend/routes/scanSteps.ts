import axios from "axios";
import { Router, type NextFunction, type Request, type Response } from "express";
import fetchMarketData from "../market-backend/fetchMarketData";
import { buildFlipMeta } from "../market-backend/buildFlipMeta";
import { extractPackCount } from "../market-backend/bulkListingFilter";
import { getEbayAccessToken } from "../market-backend/ebayBrowseApi";
import type { AgeBand, Grade } from "../market-backend/priceModel";
import { paidLookupBudget } from "../middleware/dailyBudget";
// What a lookup costs (100 free a month with an account, then Pro): on in production, off in development (see scanMeter).
import { callerDevice, scanMeter } from "../middleware/scanMeter";
import { requireScanToken, spendScanToken } from "../middleware/requireScanToken";
import { issueScanToken } from "../utils/scanToken";
import { rateLimit } from "../middleware/rateLimit";
import { askVision, DESCRIBE_PROMPT, IDENTIFY_PROMPT, identifiedTitle, NOT_RECOGNISED } from "./searchImage";
import { buildAiBlock, fetchOpenFoodFacts } from "./search";
import { recordCost, recordScan } from "../utils/costLog";
import { googleAccessFor } from "../utils/googleAccess";
import { cleanTypedTitle } from "../market-backend/typedTitle";

/* --------------------------------------------------
   The scan in two steps, so the phone has something to show quickly.

   STEP 1  "what is it?"   about half a second for a barcode, about two seconds
                           for a photo. The result screen opens straight away
                           with the name and picture.
   STEP 2  "what is it worth?"  the price lookups, while the result screen is
                           already on screen showing "Checking prices".

   The old single calls (/search and /search-image) still exist and do both.
-------------------------------------------------- */
const router = Router();

/* ---------------- barcode -> product ---------------- */

interface BarcodeIdentity {
  title: string;
  image: string | null;
  packCount: number | null;
  source: "openfoodfacts" | "ebay";
  off: any | null;
}

// A barcode never changes what it is, so remember it for the life of the server.
const identityCache = new Map<string, BarcodeIdentity | null>();
const IDENTITY_CACHE_MAX = 500;

// eBay knows the barcode of most things that are not food (games, tools,
// electronics, toys), which Open Food Facts does not.
async function ebayByBarcode(code: string): Promise<{ title: string; image: string | null } | null> {
  try {
    const token = await getEbayAccessToken();
    recordCost("ebay", "barcode-lookup");
    const res = await axios.get("https://api.ebay.com/buy/browse/v1/item_summary/search", {
      timeout: 3000,
      params: { gtin: code, limit: 5 },
      headers: { Authorization: `Bearer ${token}`, "X-EBAY-C-MARKETPLACE-ID": "EBAY_GB" },
    });
    const items: any[] = res.data.itemSummaries ?? [];
    if (!items.length) return null;

    // Sellers pad titles ("NEW SEALED FREE P&P"); the shortest of the first few is
    // the cleanest name.
    const shortest = [...items].sort((a, b) => String(a.title).length - String(b.title).length)[0];
    return {
      title: String(shortest.title).trim(),
      image: shortest.image?.imageUrl ?? items[0].image?.imageUrl ?? null,
    };
  } catch (err: any) {
    console.log("eBay barcode lookup:", err?.response?.status ?? err?.code ?? err?.message);
    return null;
  }
}

export async function identifyBarcode(code: string): Promise<BarcodeIdentity | null> {
  if (identityCache.has(code)) return identityCache.get(code) ?? null;

  // Both at once: whichever knows the product answers.
  const [off, ebay] = await Promise.all([fetchOpenFoodFacts(code), ebayByBarcode(code)]);

  let identity: BarcodeIdentity | null = null;
  if (off?.title) {
    // "brands" often lists the manufacturer first ("Mars Wrigley Confectionery UK
    // Limited, Snickers"): take the shortest name that isn't a company.
    const brand =
      String(off.brand ?? "")
        .split(",")
        .map((x) => x.trim())
        .filter((x) => x && !/\b(ltd|limited|gmbh|sa\/nv|inc|plc|services|company|group)\b/i.test(x))
        .sort((x, y) => x.length - y.length)[0] ?? "";
    const name = String(off.title).trim();
    const title = [brand && !name.toLowerCase().includes(brand.toLowerCase()) ? brand : "", name, off.quantity ?? ""]
      .filter(Boolean)
      .join(" ");
    identity = {
      title,
      image: off.image ?? ebay?.image ?? null,
      packCount: extractPackCount(off.quantity ?? "") ?? extractPackCount(name),
      source: "openfoodfacts",
      off,
    };
  } else if (ebay) {
    identity = {
      title: ebay.title,
      image: ebay.image,
      packCount: extractPackCount(ebay.title),
      source: "ebay",
      off: null,
    };
  }

  if (identityCache.size >= IDENTITY_CACHE_MAX) {
    const oldest = identityCache.keys().next().value;
    if (oldest !== undefined) identityCache.delete(oldest);
  }
  // Only remember hits: a miss may be a slow service, worth asking again.
  if (identity) identityCache.set(code, identity);
  return identity;
}

// A barcode is 6 to 14 digits (the longest, a GTIN-14). Anything else is turned away BEFORE the meter and the day's
// shared budget, so a made-up code of thousands of digits costs nothing and is never sent on to eBay.
function barcodeFirst(req: Request, res: Response, next: NextFunction) {
  const code = String(req.query.q ?? "").replace(/\D/g, "");
  if (code.length < 6 || code.length > 14) {
    return res.json({ error: "bad-barcode", message: "That doesn't look like a barcode. Try scanning it again." });
  }
  next();
}

router.get("/identify-barcode", rateLimit(30), barcodeFirst, scanMeter, paidLookupBudget, async (req, res) => {
  try {
    const code = String(req.query.q ?? "").replace(/\D/g, "");

    const identity = await identifyBarcode(code);
    if (!identity) {
      return res.json({
        error: "unknown-barcode",
        message: "We don't recognise that barcode yet. Try the photo scan instead.",
      });
    }

    recordScan("barcode");
    return res.json({
      ok: true,
      // Proof for the price step that this scan happened (see utils/scanToken.ts).
      scanToken: issueScanToken(callerDevice(req) ?? ""),
      barcode: code,
      title: identity.title,
      image: identity.image,
      packCount: identity.packCount,
      source: identity.source,
    });
  } catch (err: any) {
    console.log("IDENTIFY BARCODE ERROR:", err?.message || err);
    return res.json({ error: "Lookup failed" });
  }
});

/* ---------------- photo -> product ---------------- */

router.post("/identify-image", rateLimit(6), scanMeter, paidLookupBudget, async (req, res) => {
  try {
    const { imageBase64 } = req.body ?? {};
    if (!imageBase64 || typeof imageBase64 !== "string" || imageBase64.length < 50) {
      return res.json({ error: "Invalid or missing image" });
    }

    const startedAt = Date.now();
    const identified = await askVision(IDENTIFY_PROMPT, imageBase64, { maxTokens: 120, timeoutMs: 12000, purpose: "photo-identify" });
    const photoTitle = identifiedTitle(identified);
    if (!identified || !photoTitle) {
      return res.json({ ...NOT_RECOGNISED });
    }
    console.log(`identify-image: photo ${Math.round(imageBase64.length / 1024)}KB, ${Date.now() - startedAt}ms`);

    recordScan("photo");
    const packCount = Number(identified.packCount);
    return res.json({
      ok: true,
      scanToken: issueScanToken(callerDevice(req) ?? ""),
      title: photoTitle,
      packCount: Number.isFinite(packCount) && packCount >= 1 ? Math.round(packCount) : null,
      condition: identified.condition ?? null,
      category: identified.category ?? null,
      confidence: Number(identified.confidence) || 50,
    });
  } catch (err: any) {
    console.log("IDENTIFY IMAGE ERROR:", err?.message || err);
    return res.json({ error: "Lookup failed" });
  }
});

/* ---------------- typed make and model -> product ---------------- */

// Someone who knows what it is can type the make and model number instead of scanning: a typed model number prices
// better than a photo guess, and it works for a phone whose camera is off. It is the same first step as a barcode or a
// photo: it counts as one scan and hands back the scan token the price step needs, with the cleaned title to price.
// Nothing is looked up here, so it answers at once.
// No paidLookupBudget here: nothing is looked up, so it costs nothing, and the budget counts every request that
// reaches it (junk text here used to use up the whole day's allowance for everyone).
router.post("/identify-text", rateLimit(30), scanMeter, async (req, res) => {
  try {
    const typed = cleanTypedTitle(req.body?.text);
    // An error reply, so the scan the meter has just taken is handed straight back (see scanMeter.ts).
    if (!typed.ok) return res.json({ error: "bad-text", message: typed.message });

    recordScan("text");
    return res.json({
      ok: true,
      scanToken: issueScanToken(callerDevice(req) ?? ""),
      title: typed.title,
      packCount: extractPackCount(typed.title),
      source: "typed",
    });
  } catch (err: any) {
    console.log("IDENTIFY TEXT ERROR:", err?.message || err);
    return res.json({ error: "Lookup failed" });
  }
});

/* ---------------- the prices ---------------- */

const GRADES = new Set<string>(["perfect", "good", "poor", "not-working"]);
const AGES = new Set<string>(["new", "like-new", "within-6-months", "over-1-year"]);

// The AI's one-word photo guess ("New"/"Like New"/"Good"/"Fair"/"Poor"), used only
// as a default until the app sends the grade the user actually picked on the two
// Condition / Age boxes.
const gradeOf = (condition: unknown) => {
  const c = String(condition ?? "");
  return /like new/i.test(c) ? "perfect" : /poor/i.test(c) ? "poor" : /fair/i.test(c) ? "poor" : "good";
};

/**
 * Works out how to price this request: as a sealed shelf item (Condition ignored), or as the
 * specific used item being described (Condition and Age both apply).
 *
 * The app sends both Condition and Age together on every recheck (see scan-results.tsx's
 * recheckPrice), and neither on the very first, automatic lookup. That first lookup, before
 * anyone has told us anything about this actual item, is a fair moment for a barcode's shelf
 * price. But the whole point of the Condition and Age boxes is that changing either is meant
 * to change the price — so once this is a recheck, always price it as the real, specific item
 * being described, not a sealed shelf one. Without this, "New" in Age silenced Condition
 * completely: Perfect and Poor priced identically, whatever was chosen.
 */
export function priceAs(input: { barcode: unknown; condition: unknown; grade: unknown; age: unknown }): {
  isNew: boolean;
  grade: Grade;
  age: AgeBand | null;
} {
  const gradeGiven = typeof input.grade === "string" && GRADES.has(input.grade);
  const ageGiven = typeof input.age === "string" && AGES.has(input.age);
  return {
    isNew:
      gradeGiven || ageGiven
        ? false
        : input.barcode
        ? true
        : /^new$/i.test(String(input.condition ?? "").trim()),
    grade: (gradeGiven ? input.grade : gradeOf(input.condition)) as Grade,
    age: (ageGiven ? input.age : null) as AgeBand | null,
  };
}

/**
 * Whether a price request asks for "no price" on a make the AI does not know (see isUnrecognised). `retitled` says whether the person has just changed the
 * name, to say what the thing is: then they get the AI's rough guess instead. Only a build that sends it (false on the first lookup) can show the note that
 * explains "no price", so a build that sends nothing keeps the old answer.
 */
export const wantsUnknownMakeWithheld = (retitled: unknown): boolean => retitled === false;

// The price step needs the token the identify step handed out, so it can't be used on its own as a
// free price service. The token is LOOKED AT first (requireScanToken, which counts nothing), then the
// server's daily lookup budget, then the token use is COUNTED (spendScanToken). That order matters both ways:
//   - a request with no valid token is refused before it can touch the day's budget (found by review
//     2026-10-09: refused requests, 30 a minute from one address, were using the whole 3000 up and
//     turning every paid route into "busy" until midnight);
//   - if the budget is what refuses a request, the customer's own token use (one of their 8,
//     30-minute-limited rechecks) is not spent on a request that never ran (found live earlier: 503s
//     near the cap burned 2-3 of someone's rechecks on nothing).
// The most a name can be: the title goes straight into the AI prompt, the eBay and Google searches and the cache keys,
// so an enormous one is a cost and a memory problem. (Typed names are already cut to 100 by cleanTypedTitle.)
const MAX_TITLE_LENGTH = 300;
// Checked after the token is LOOKED AT but before the day's budget and before the token use is COUNTED: a request that
// is missing its name must not use up a slot, nor one of the customer's own 8 uses.
function titleFirst(req: Request, res: Response, next: NextFunction) {
  const title = req.body?.title;
  if (!title || typeof title !== "string") return res.json({ error: "Missing title" });
  if (title.length > MAX_TITLE_LENGTH) return res.json({ error: "Missing title" });
  next();
}

router.post("/price", rateLimit(30), requireScanToken, titleFirst, paidLookupBudget, spendScanToken, async (req, res) => {
  try {
    const { title, packCount, condition, barcode, grade, age, retitled } = req.body ?? {};
    // A photo is text (base64) or nothing: anything else is treated as no photo.
    const imageBase64 = typeof req.body?.imageBase64 === "string" ? req.body.imageBase64 : undefined;

    const startedAt = Date.now();
    const { isNew, grade: chosenGrade, age: chosenAge } = priceAs({ barcode, condition, grade, age });
    const count = Number(packCount);

    // The description is written while the prices are looked up.
    const identity = barcode ? identityCache.get(String(barcode)) ?? null : null;
    const describing: Promise<any> = imageBase64
      ? askVision(DESCRIBE_PROMPT, imageBase64, { maxTokens: 260, timeoutMs: 15000, purpose: "photo-describe" })
      : identity?.off
      ? buildAiBlock(identity.off, null)
      : Promise.resolve(null);

    const [details, market] = await Promise.all([
      describing,
      fetchMarketData(title, {
        packCount: Number.isFinite(count) && count >= 1 && count <= 1000 ? Math.round(count) : null,
        condition: isNew ? "new" : "used",
        grade: chosenGrade,
        age: chosenAge ?? "within-6-months",
        googleAllowed: () => googleAccessFor(callerDevice(req)),
        withholdUnknownMake: wantsUnknownMakeWithheld(retitled),
      }),
    ]);

    const flipMeta = buildFlipMeta(market);
    // Timing only: what was being priced stays out of the host's log (the Privacy Policy says so).
    console.log(`price: ${Date.now() - startedAt}ms`);

    const ai: any = { ...(details ?? {}) };
    if (details) {
      ai.description = ai.description ?? "";
      ai.fullDescription = ai.fullDescription ?? ai.description;
      ai.conditionScore = Math.max(1, Math.min(10, Number(ai.conditionScore) || 5));
    }

    return res.json({
      ok: true,
      ai,
      market,
      pricing: {
        recommendedBuyPrice: market.smartPrice,
        recommendedSellPrice: market.average ?? market.googlePriceMax,
        predictedProfit: flipMeta.predictedProfit,
      },
      flipScore: flipMeta.flipScore,
      flipPotential: flipMeta.flipPotential,
      sellSpeed: flipMeta.sellSpeed,
      rarity: flipMeta.rarity,
      insights: ai.fullDescription ?? ai.description ?? flipMeta.insights,
      aiPriceMin: market.aiPriceMin,
      aiPriceMax: market.aiPriceMax,
      aiPriceConfidence: market.aiPriceConfidence,
    });
  } catch (err: any) {
    console.log("PRICE ERROR:", err?.message || err);
    return res.json({ error: "Lookup failed" });
  }
});

export default router;
