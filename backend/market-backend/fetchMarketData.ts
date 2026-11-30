import axios from "axios";
import type { EbayMarketResult } from "./ebayMarket";
import fetchEbayBrowseMarket from "./ebayBrowseApi";
import { noteSerpApiFailure, noteSerpApiSuccess } from "../utils/serpApiBalance";
import { extractPackCount, extractVolume, filterOutliers, isCapacityRatedGoods, isNotTheItem, isSeatingGoods, matchesQuery, namesAModel, priceForPack, sharesNumericIdentity, statesItsOwnSize } from "./bulkListingFilter";
import { decidePrices, type AgeBand, type Grade } from "./priceModel";
import { SourceCache } from "../utils/sourceCache";
import { openAiUsage, recordCost } from "../utils/costLog";

// Read this at call time, not at module load — server.ts imports this
// module (via search.ts/searchImage.ts) BEFORE it calls dotenv.config(),
// so a module-level `const` here would freeze as false forever even once
// the env vars are actually set (confirmed live: the function worked
// perfectly called directly, but returned nothing through the real
// server until this was made lazy).
function hasEbayBrowseCreds() {
  return Boolean(process.env.EBAY_CLIENT_ID && process.env.EBAY_CLIENT_SECRET);
}


export interface UnifiedMarketResult {
  // Core prices
  usedPrice: number | null;        // eBay sold = realistic used price
  retailPrice: number | null;      // Google/eBay-new = realistic new price

  // Google-style range
  googlePriceMin: number | null;
  googlePriceMax: number | null;
  /**
   * The typical shop price: the dearer quartile of the shop listings that survived filtering (null when Google was not searched or found nothing). The screen's
   * "Retail price" shows this rather than googlePriceMax, which is the single dearest listing and can be a different model of the same make (found 10 Nov 2026: a
   * Duotts C29 showed "Retail price £1,264", the price of the C29-K, when the C29 itself is £660 to £999 in the shops).
   */
  googleShelfPrice?: number | null;
  /** How many listings stand behind Google's figures once everything has been filtered (not asked at all = 0; undefined = unknown). */
  googleCount?: number;
  /** Whether Google was actually searched. False when eBay alone was judged enough (a deliberate saving). */
  googleSearched?: boolean;

  // Aggregated stats
  lowest: number | null;
  highest: number | null;
  average: number | null;
  smartPrice: number | null;

  // Demand / confidence
  soldCount: number;
  demandScore: number;
  sellThroughRating: number | null;
  confidence: number;

  // AI price fallback
  aiPriceMin: number | null;
  aiPriceMax: number | null;
  aiPriceConfidence: number | null;
  /** Whether the AI said it actually knows this make and model (false = it was guessing from the name; null = it did not say, or gave no answer). */
  aiRecognised?: boolean | null;
  /** True when no price is given: the AI does not know this make and nothing real was found to price it from (see isUnrecognised). */
  unrecognised?: boolean;

  // Raw sources
  ebay: EbayMarketResult | null;
  /** For an item priced as used with no used listing found: eBay's NEW ones (range and listings), shown in a block of their own and never part of the price (see newListingsToShow). */
  ebayNew?: { lowest: number; highest: number; soldCount: number } | null;
  ebayNewItems?: any[];

  // Items (for UI)
  ebayItems: any[];
  googleItems: any[];
  image: string | null;
}


/**
 * The single "shelf price" figure to represent a set of already-filtered, genuinely comparable
 * listings — the upper quartile, not the middle or the bottom. Used to lean on the lower quartile,
 * on the reasoning that an unlabelled multipack or a premium seller only ever pushes a price UP.
 * That's now handled properly, per listing, before a price ever reaches here (priceForPack/
 * isBulkListing in bulkListingFilter.ts) — so what's left is real variation between genuine
 * single-unit listings, and erring low on that side quietly undersold a lot of what got scanned
 * today (a De'Longhi Rivelia's own real £449-808 UK listings, correctly matched, still landed low
 * as "the" price). Lean dearer instead.
 */
export function dearerQuartile(prices: number[]): number | null {
  if (!prices.length) return null;
  const sorted = [...prices].sort((a, b) => a - b);
  return sorted[Math.ceil((sorted.length - 1) * 0.75)];
}

/**
 * Whether Google's evidence should be treated as missing, for caching purposes: it was actually
 * expected to answer (not skipped because eBay alone was already judged enough) and it didn't.
 *
 * `googleSkipped` means Google was never asked for at all — the opposite of what's needed here, so
 * this is deliberately `!googleSkipped`, not `googleSkipped`. Also deliberately NOT keyed on
 * whether Google started "late" (only ever true in the when-needed path): in GOOGLE_SHOPPING=always
 * mode Google is asked up front and never counts as having started late, so a version of this check
 * keyed on that flag stayed permanently false in that mode — silently caching a genuine Google
 * timeout/error for the full TTL and re-creating the exact "bad price locked in for 10 minutes" bug
 * this whole mechanism exists to prevent, just in the other config mode.
 */
export function googleStillMissing(googleSkipped: boolean, google: { avg: number | null } | null): boolean {
  return !googleSkipped && (!google || google.avg == null);
}

/**
 * A Google Shopping listing's price (`extracted_price` or the raw `price` string) as a plain
 * number. On google.co.uk a comma is always a thousands separator ("£1,299.99"), never a decimal
 * one — so every comma is stripped, not swapped for a dot. Swapping only the first one for a dot
 * turned "1,299.99" into "1.299.99", which parseFloat reads as 1.299 (it stops at the second dot):
 * a real, expensive item's price silently landing about 1000x too low.
 */
export function parseListedPrice(raw: unknown): number {
  const text = String(raw);
  // "£12 – £20" is a range and "£12.50 was £20" two prices: stripping everything but digits glued them into 1220 and
  // 12.502. A text with more than one amount in it has no single shelf price, so it is read as no price at all.
  const amounts = text.replace(/(\d),(?=\d{3}\b)/g, "$1").match(/\d+(?:\.\d+)?/g) ?? [];
  if (amounts.length > 1) return NaN;
  return parseFloat(text.replace(/[^0-9.,]/g, "").replace(/,/g, ""));
}

/* --------------------------------------------------
   ⭐ Helper: merge prices safely
-------------------------------------------------- */
/**
 * ONE shop listing that is more than three times everything else we know about the item's new price (the AI's and eBay's own
 * new listings) is not a shelf price. Found 30 Nov 2026 recording real Google results: for "Ninja AF300UK Air Fryer" the search
 * found a single listing at £1,025.68, which became the item's new price, the floor and the "Retail price" row (the real price
 * new is about £170); the sell price was saved only because 28 eBay listings said £63. Needs BOTH other opinions to be known and
 * to be far below, so a genuinely expensive item the AI and eBay have never heard of still gets its one shop price.
 */
export function isLonelyShopPrice(
  google: { avg?: number | null; count?: number | null } | null | undefined,
  aiNew: number | null,
  ebayNew: number | null
): boolean {
  if (!google || google.count !== 1 || typeof google.avg !== "number" || !Number.isFinite(google.avg)) return false;
  if (aiNew == null || ebayNew == null || aiNew <= 0 || ebayNew <= 0) return false;
  return google.avg > 3 * Math.max(aiNew, ebayNew);
}

function safeNumber(n: unknown): number | null {
  // A price is a real amount, zero allowed (an old model the AI says is no longer sold new is a genuine 0). NaN, Infinity (1e999) and negatives are no price: they were
  // let through and then shown in the range on the result screen.
  if (typeof n === "number" && Number.isFinite(n) && n >= 0) return n;
  return null;
}

/* --------------------------------------------------
   ⭐ Google Shopping (copied from /search, wrapped)
-------------------------------------------------- */
async function fetchGoogleShopping(query: string, wantedCount?: number | null) {
  try {
    // Without a region pin, SerpAPI defaults to google.com (US) — returning US
    // listings priced in USD, which this app was silently treating as GBP.
    // The UK is `gl=gb`. This used to say `gl=uk`, which is not a valid country
    // code: Google answered "no results" for almost every search, so this whole
    // source was quietly doing nothing (with gb, "Monster Munch 72g" returns
    // £1.25 and £1.50, the real shelf prices).
    const url = `https://serpapi.com/search.json?engine=google_shopping&q=${encodeURIComponent(
      query
    )}&google_domain=google.co.uk&gl=gb&hl=en&api_key=${process.env.SERPAPI_KEY}`;

    let res;
    let answered = false;
    try {
      res = await axios.get(url, { timeout: 7000 });
      answered = true;
      noteSerpApiSuccess();
    } finally {
      // A search that timed out may still be charged, so it is counted as a call either way.
      recordCost("serpapi", "google-shopping", { failed: !answered });
    }
    const items = res.data.shopping_results ?? [];

    const rawPrices: number[] = [];

    // Google Shopping mixes in other models and other flavours. Use the ones for
    // this product, unless there are too few of those.
    const sameProduct = items.filter((i: any) => matchesQuery(i?.title, query));
    // Too few strict matches to trust on their own — fall back to the rest, but never to a
    // listing that states a DIFFERENT size/pack/model number than the one searched for (a
    // same-brand, wrong-variant listing is not sparse data on our item, it's a different item).
    const fallbackPool = items.filter((i: any) => sharesNumericIdentity(i?.title, query));

    // Same reasoning as the eBay side (ebayBrowseApi.ts): a listing that genuinely matches the
    // scanned item's own stated size isn't bulk, and a tumble dryer/fridge/etc never states its
    // own capacity in a photo, so the oversized-volume rule is skipped for it outright.
    const ownVolume = extractVolume(query);
    const capacityRatedGoods = isCapacityRatedGoods(query);
    // For the bulk-size rule only (see statesItsOwnSize): a 5.2L air fryer is not a catering container.
    const sizeStatedGoods = statesItsOwnSize(query);
    const seatingGoods = isSeatingGoods(query);

    for (const item of sameProduct.length >= 3 ? sameProduct : fallbackPool) {
      // The shelf price of the listing. (`unit_price` is a price per 100g or per
      // litre, which is not what the item costs, so it is not used.)
      const c = item.extracted_price ?? item.price;
      if (!c) continue;
      if (isNotTheItem(item.title, query, capacityRatedGoods, seatingGoods)) continue;

      const listed = parseListedPrice(c);
      // Scaled to the scanned pack size where the listing says its own; dropped if bulk.
      const p = priceForPack(item.title, listed, wantedCount, ownVolume, sizeStatedGoods);
      if (p !== null) rawPrices.push(p);
    }

    const prices = filterOutliers(rawPrices);

    if (!prices.length) {
      return { min: null, max: null, avg: null, count: 0, items };
    }

    return {
      min: Math.min(...prices),
      max: Math.max(...prices),
      avg: dearerQuartile(prices),
      count: prices.length,
      items,
    };
  } catch (err: any) {
    console.log("GOOGLE ERROR:", err?.message || err);
    noteSerpApiFailure(err);
    return null;
  }
}

/* --------------------------------------------------
   ⭐ AI price estimate

   Asked every time, alongside the searches: what one new unit costs in a UK
   shop, and what it is worth second-hand. Search results for cheap things are
   full of multipacks and for models are full of neighbouring models, and this
   is the cross-check that keeps a wildly wrong search from becoming the price.
-------------------------------------------------- */
/**
 * The question put to the AI for its price estimate. Exported so a check can pin down what it asks.
 *
 * The "how the UK second-hand market really behaves" paragraph was added 20 Oct 2026. Asked only for "what it realistically
 * sells for second-hand", gpt-4o-mini answered with used prices about 1.5-1.7x what 10+ real eBay listings showed (median ratio
 * 1.69 on 90 everyday items, 1.54 on 62 from an earlier sweep; a Galaxy S21 at 350-500 when they average 139). Measured on
 * 200 titles against the real listing figures, this wording lifted the share of used-range answers within 0.6-1.6x of the
 * listings from 44% to 58% and from 48% to 60%, and cut the answers above 1.6x by about a third, on the same model at
 * almost the same cost. gpt-4o was tried and was no better on this question (and sometimes left out the new price).
 */
export function aiPricePrompt(title: string, packCount?: number | null): string {
  return `
You are pricing an item for a UK reseller.

Item: "${title}"${packCount ? `\nPack size: ${packCount} in the pack` : ""}

If the title is generic and could genuinely mean several different models or quality tiers
(nothing in it points to one specific product), assume the common/budget version rather than
a premium or flagship one. But if the title names an ACTUAL specific model (a model name,
number or product line — even one you don't have detailed pricing knowledge of, such as a
newer or less common release), price that real model as accurately as you can from what you
do know of the brand and line it belongs to. Never substitute a cheaper, better-known model
from the same brand just because you are less sure about this exact one — say what you
genuinely think this specific thing costs, and lower "confidence" instead of lowering the price.

Be honest about whether you actually know the item. If the make or model is one you do not
recognise (an unfamiliar brand, or a name you cannot place; many small online-only brands are
unfamiliar), do not invent a price from how the words sound: give your best rough range, set
"recognised" to false and keep "confidence" low.

Think about the UK SECOND-HAND market as it is today, not launch prices. Things lose value fast:
- Phones, consoles, headphones, cameras, laptops and other gadgets that are 2+ years old usually sell used for about 15-40% of their original price, and older models have fallen a long way since launch.
- Clothes, shoes, bags, furniture, books, DVDs, CDs, toys and household items usually sell used for about 5-30% of the new price (flat-pack furniture and high-street fashion at the low end; premium or collectable makers hold more).
- If this model is old or no longer sold new, "newPrice" is what a new or boxed one last typically cost in UK shops, not its launch price, and the used range must reflect that.
"usedMin" and "usedMax" are the low and high end of what a normal, working, used one in ordinary condition actually SELLS for on eBay, Facebook Marketplace or Vinted (sold prices, not hopeful asking prices).

Return ONLY valid JSON (prices in pounds sterling):
{
  "newPrice": typical price of ONE brand-new unit${packCount ? " (this pack size)" : ""} in a UK shop today,
  "usedMin": low end of what a used one realistically sells for,
  "usedMax": high end of the same range,
  "confidence": 0-100 how sure you are,
  "recognised": true if you genuinely know this specific make and model, false if you are only guessing from the name
}
  `.trim();
}

/**
 * Makes the AI's JSON readable when it writes a price the way a person would: with a thousands comma ("newPrice": 1,200) or a currency sign (£1200). Neither is valid
 * JSON, so the whole answer used to be thrown away and the item priced without the AI. Found 10 Nov 2026: asked ten times, a Brompton M6L came back unreadable 3 times,
 * a Brompton P Line 8 times (one answer in four across Brompton, MacBook, Fold, Cannondale and Garmin), always for this reason and always for a price of £1,000 or more
 * (the same Brompton lost its AI answer in both of that day's recordings, so its price changed from one scan to the next). Only a value straight after a colon is touched,
 * so the commas that separate the fields, and anything inside a quoted string, are left alone.
 */
function mendPrices(json: string): string {
  return json
    .replace(/(:\s*)[£$€]\s*(?=\d)/g, "$1")
    .replace(/(:\s*)(\d{1,3}(?:,\d{3})+(?:\.\d+)?)(?=\s*[,}\r\n]|$)/g, (_all, colon: string, number: string) => colon + number.replace(/,/g, ""));
}

/** A price as the AI gives it: a number, or text such as "£1,200". Anything else (including a bare null, which used to read as 0) is no price. */
function aiPrice(value: unknown): number | null {
  if (typeof value === "number") return safeNumber(value);
  if (typeof value === "string" && value.trim() !== "") return safeNumber(Number(value.replace(/[£$€,\s]/g, "")));
  return null;
}

/**
 * Reads the AI's answer to aiPricePrompt. Throws when it is not JSON (the caller treats that as no answer). Exported so a check can pin down what is kept.
 * gpt-4o-mini often wraps its JSON in ```json fences despite being asked for raw JSON, so they are stripped before parsing; it also writes prices with a
 * thousands comma (see mendPrices), and may put words around the JSON, in which case what is between the first { and the last } is read.
 */
export function parseAiPriceReply(content: unknown) {
  const raw = mendPrices(
    String(content ?? "{}")
      .replace(/```json/gi, "")
      .replace(/```/g, "")
      .trim()
  );
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start < 0 || end <= start) throw err;
    parsed = JSON.parse(raw.slice(start, end + 1));
  }
  if (!parsed || typeof parsed !== "object") throw new Error("the AI's answer is not an object");
  return {
    newPrice: aiPrice(parsed.newPrice),
    min: aiPrice(parsed.usedMin),
    max: aiPrice(parsed.usedMax),
    confidence: aiPrice(parsed.confidence),
    // Only an explicit true or false counts: an answer that leaves it out (or an older cached one) says nothing either way.
    recognised: typeof parsed.recognised === "boolean" ? parsed.recognised : null,
  };
}

async function fetchAiPriceEstimate(title: string, packCount?: number | null) {
  if (!process.env.OPENAI_API_KEY || !title) return null;

  const prompt = aiPricePrompt(title, packCount);

  try {
    const res = await axios.post(
      "https://api.openai.com/v1/chat/completions",
      {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        temperature: 0.2,
        max_tokens: 120,
      },
      {
        timeout: 6000,
        headers: {
          Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
          "Content-Type": "application/json",
        },
      }
    );
    recordCost("openai", "price-estimate", openAiUsage(res.data));

    return parseAiPriceReply(res.data.choices?.[0]?.message?.content);
  } catch (err: any) {
    console.log("AI PRICE ERROR:", err?.message || err);
    recordCost("openai", "price-estimate", { failed: true });
    return null;
  }
}

/* --------------------------------------------------
   ⭐ Speed: hard deadline per source + short-lived cache
-------------------------------------------------- */
// A slow source used to hold the whole answer up. Each one now gets a deadline
// and, if it misses it, counts as "no data" so the others can be used.
function withDeadline<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      }
    );
  });
}

// Scanning the same item twice (or a second person scanning it) should not pay
// for the same lookups again.
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 200;

// Everything about an item EXCEPT its sell/buy price (which depends on Condition and Age — see
// priceModel.ts) is the same whoever is asking and whatever they choose on those two boxes. Cached
// under a key with no Condition or Age in it, so changing either box, or two different people
// scanning the same thing, reuses exactly the same real-world evidence — not a second live lookup
// that, being a live marketplace, could genuinely come back with a different answer by chance. Sell
// and buy are worked out fresh every time from `priceInputs`, which costs nothing (no lookup).
export type MarketEvidence = Omit<UnifiedMarketResult, "average" | "smartPrice"> & {
  priceInputs: {
    ebayNew: number | null;
    ebay: number | null;
    ebayListings?: number | null;
    googleNew: number | null;
    aiNew: number | null;
    aiUsedMin: number | null;
    aiUsedMax: number | null;
    marketFloor: number | null;
    /** Whether the AI said it knows this make and model, whether the title names a model at all, and how many shop listings stand behind googleNew: together they decide whether the AI's numbers count (see priceModel.ts). */
    aiRecognised?: boolean | null;
    namedModel?: boolean | null;
    googleListings?: number | null;
  };
};

const evidenceCache = new Map<string, { at: number; value: MarketEvidence }>();

export function evidenceCacheGet(key: string): MarketEvidence | null {
  const hit = evidenceCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    evidenceCache.delete(key);
    return null;
  }
  return hit.value;
}

export function evidenceCacheSet(key: string, value: MarketEvidence, googleStillMissing: boolean) {
  // Only remember answers that found something; a failed lookup should be retried.
  if (value.lowest == null && value.priceInputs.ebay == null && value.priceInputs.googleNew == null && value.priceInputs.aiNew == null) return;
  // ebayIsStrong specifically decided Google was needed (eBay's own numbers weren't good enough
  // alone) and it still came back empty even after its own grace period — caching that half-answer
  // for the full 10 minutes would serve the same wrong price to every identical scan in that
  // window, when a retry moments later is likely to succeed (found live: exactly this, on a
  // Vitamix A3500). Not caching it at all means the next identical scan tries Google again fresh.
  if (googleStillMissing) return;
  if (evidenceCache.size >= CACHE_MAX) {
    const oldest = evidenceCache.keys().next().value;
    if (oldest !== undefined) evidenceCache.delete(oldest);
  }
  evidenceCache.set(key, { at: Date.now(), value });
}

/** Sell and buy for the CURRENT grade/age, from evidence that may have been fetched for a different one. */
export function priceEvidence(
  evidence: MarketEvidence,
  usedMode: boolean,
  grade: Grade,
  age: AgeBand,
  /** `withholdUnknown`: give no price for a make the AI does not know and nothing real backs (see isUnrecognised). Off by default: only the price step asks for it. */
  options: { withholdUnknown?: boolean } = {}
): UnifiedMarketResult {
  const unrecognised =
    options.withholdUnknown === true &&
    isUnrecognised({ aiRecognised: evidence.aiRecognised, ebayListings: evidence.soldCount, googleCount: evidence.googleCount ?? 0 });
  if (unrecognised) {
    // No price rather than a made-up one (see isUnrecognised): everything that is only the AI's guess goes with it.
    return {
      ...evidence,
      unrecognised: true,
      average: null,
      smartPrice: null,
      lowest: null,
      highest: null,
      usedPrice: null,
      retailPrice: null,
      aiPriceMin: null,
      aiPriceMax: null,
      aiPriceConfidence: null,
    };
  }
  const decision = decidePrices({ used: usedMode, grade, age, ...evidence.priceInputs });
  return { ...evidence, unrecognised: false, average: decision.sell, smartPrice: decision.buy };
}

/**
 * Whether this is an item nobody can price: the AI says it does not actually know the make and model (it is working from the words alone), and nothing
 * real was found to price it from (no used eBay listing, no shop price). The AI's number would be a guess dressed up as a price, so none is given and the
 * screen says why (found 8 Nov 2026 on a Duotts C29 e-bike, worth about £1,000, that the AI priced at £30 to £60). Anything real found counts, whatever the
 * AI says: a name it cannot place that has twenty listings is still priced from them.
 */
export function isUnrecognised(input: { aiRecognised: boolean | null | undefined; ebayListings: number; googleCount: number }): boolean {
  return input.aiRecognised === false && input.ebayListings <= 0 && input.googleCount <= 0;
}

/**
 * eBay's NEW listings to show beside the price of an item priced as used, when no used listing was found: a make eBay lists only new (a recent online-only
 * brand, say) still shows what is out there. They are never part of the price (see decidePrices): the screen gives them a block of their own.
 */
export function newListingsToShow(
  usedMode: boolean,
  ebay: EbayMarketResult | null,
  ebayNew: EbayMarketResult | null
): { items: any[]; summary: { lowest: number; highest: number; soldCount: number } } | null {
  if (!usedMode || (ebay?.soldCount ?? 0) > 0) return null;
  const items = ebayNew?.ebayData?.items ?? ebayNew?.items ?? [];
  const lowest = safeNumber(ebayNew?.lowest ?? null);
  const highest = safeNumber(ebayNew?.highest ?? null);
  if (!items.length || lowest == null || highest == null) return null;
  return { items, summary: { lowest, highest, soldCount: ebayNew?.soldCount ?? items.length } };
}

/* --------------------------------------------------
   ⭐ Paying for each source once

   Each paid source is remembered on its own, not just the finished answer, so the same question is not
   bought twice: another person scanning the same thing, or the same person changing the Condition or
   Age box on a result (which asks for the price again), reuses what was already paid for.

   Google and the AI estimate are kept for a day (a shop price or an AI opinion of a price does not
   change by the hour). eBay's answers are kept only 10 minutes: eBay's licence limits how long its
   content may be stored.
-------------------------------------------------- */
const DAY_MS = 24 * 60 * 60 * 1000;
const googleCache = new SourceCache<Awaited<ReturnType<typeof fetchGoogleShopping>>>(DAY_MS, 1000, (r) => !!r && r.avg != null);
const aiEstimateCache = new SourceCache<Awaited<ReturnType<typeof fetchAiPriceEstimate>>>(DAY_MS, 1000, (r) => !!r && r.newPrice != null);
const ebayCache = new SourceCache<EbayMarketResult>(10 * 60 * 1000, 300, (r) => (r?.items?.length ?? 0) > 0);

const sourceKey = (query: string, count: number | null | undefined, extra = "") =>
  `${query.trim().toLowerCase()}|${count ?? ""}|${extra}`;

export function clearMarketCachesForTests() {
  evidenceCache.clear();
  googleCache.clear();
  aiEstimateCache.clear();
  ebayCache.clear();
}
export const marketCacheStats = () => ({
  google: { hits: googleCache.hits, misses: googleCache.misses },
  aiEstimate: { hits: aiEstimateCache.hits, misses: aiEstimateCache.misses },
  ebay: { hits: ebayCache.hits, misses: ebayCache.misses },
});

/**
 * Google Shopping is the dearest source (a paid search on every scan).
 *   GOOGLE_SHOPPING=pro          (default since 22 Oct 2026) only a paying Pro subscriber gets a Google search, and only for an item
 *                                where it earns its keep: pricey (over GOOGLE_PRICEY_FROM pounds, where a wrong price costs real money
 *                                and a brand-new launch is something the AI has not heard of) or thin (eBay found under GOOGLE_THIN_BELOW
 *                                matching listings). Everyone else is priced from eBay and the AI, which tested as good on average (38 new
 *                                products: 33 in range with Google, 33 without).
 *   GOOGLE_SHOPPING=when-needed  search only when eBay did not give enough to price the item from, for everybody (the old default)
 *   GOOGLE_SHOPPING=always       search on every scan, as before 2026-09-27
 *   GOOGLE_SHOPPING=off          never search Google at all: eBay and the AI price everything (added 22 Oct 2026; the Google
 *                                search is about 95% of what a scan costs). The result screen then hides its "Retail price" and
 *                                "Trends around" rows, which only Google ever fills.
 * "when-needed" is the default since the owner chose it on 2026-09-27 (Trader plan pricing): the
 * Google search is most of what a scan costs (about 1.1-1.9p of ~2.2p), and when eBay already has
 * plenty of matching listings it adds little. Set "always" to go back; GET /admin/costs shows the effect.
 */
export type GoogleShoppingMode = "pro" | "when-needed" | "always" | "off";
export function googleShoppingMode(): GoogleShoppingMode {
  const v = (process.env.GOOGLE_SHOPPING ?? "").trim().toLowerCase();
  return v === "always" ? "always" : v === "off" ? "off" : v === "when-needed" ? "when-needed" : "pro";
}

/** An item dearer than this (in pounds) is worth a paid Google search for a Pro subscriber. */
export const GOOGLE_PRICEY_FROM = 150;
/** eBay finding fewer matching listings than this makes the item worth one too. */
export const GOOGLE_THIN_BELOW = 5;

/**
 * Is this item worth a paid Google search (for a subscriber who is allowed one)? Pricey ones, because a wrong price costs
 * real money and brand-new launches are where the AI's knowledge runs out (test, 22 Oct 2026: the AI alone said 500 for a
 * PS5 Pro that costs about 700, and 250 for a Switch 2 that costs about 400); thin ones, because eBay alone has too little.
 */
export function googleWorthIt(input: { ebayAverage: number | null; ebayNewAverage?: number | null; ebayListings: number; aiNew: number | null }): boolean {
  const pricey = Math.max(input.aiNew ?? 0, input.ebayAverage ?? 0, input.ebayNewAverage ?? 0) > GOOGLE_PRICEY_FROM;
  const thin = input.ebayListings < GOOGLE_THIN_BELOW;
  return pricey || thin;
}
const googleWhenNeeded = () => googleShoppingMode() !== "always";

/**
 * eBay alone is enough when it found a good number of matching listings (and, for a used item, of
 * new ones too) that both:
 *   (a) broadly AGREE WITH EACH OTHER — a handful of listings technically clearing the headcount
 *       but scattered across a wide price range says the market is too thin or too mismatched to
 *       trust on its own, however many of them there are;
 *   (b) aren't being flatly CONTRADICTED BY THE AI's own guess — eBay's own listings can be tight
 *       among themselves and still be quietly wrong (found live: a De'Longhi Rivelia where eBay's
 *       "new condition" listings agreed with each other at ~£535, itself already well under its
 *       real ~£650 UK retail price, while the AI's own guess was £150 — a 3.5x gap between two
 *       independent opinions that Google's real retailer prices exist specifically to settle);
 *   (c) aren't for a genuinely EXPENSIVE item — the same percentage error means a lot more real
 *       money on a £600 espresso machine than a £15 phone case, so above HIGH_VALUE_THRESHOLD
 *       Google is always worth the extra penny or two, whatever eBay's own numbers look like.
 * Any signal alone can miss a genuinely unreliable read; checking all three catches more of them
 * without paying for Google on the many ordinary, cheap scans where eBay is simply, verifiably right.
 */
const STRONG_LISTINGS = 5;
const MAX_STRONG_SPREAD = 3;
const MAX_AGREEMENT_GAP = 2;
const HIGH_VALUE_THRESHOLD = 200;
export function ebayIsStrong(ebay: EbayMarketResult | null, ebayNew: EbayMarketResult | null, usedMode: boolean, aiNew: number | null) {
  const consistent = (r: EbayMarketResult | null, n: number) =>
    !!r &&
    r.average != null &&
    (r.items?.length ?? 0) >= n &&
    r.lowest != null &&
    r.highest != null &&
    r.lowest > 0 &&
    r.highest / r.lowest <= MAX_STRONG_SPREAD;

  // The source that stands in for "what this costs new" — eBay's own new-condition search for a
  // used item, or the main search itself for something sealed.
  const primary = usedMode ? ebayNew : ebay;
  const agreesWithAi =
    !(typeof aiNew === "number" && aiNew > 0) ||
    !primary?.average ||
    Math.max(aiNew, primary.average) / Math.min(aiNew, primary.average) <= MAX_AGREEMENT_GAP;
  const notHighValue = !primary?.average || primary.average <= HIGH_VALUE_THRESHOLD;

  return consistent(ebay, STRONG_LISTINGS) && (!usedMode || consistent(ebayNew, 3)) && agreesWithAi && notHighValue;
}

/* --------------------------------------------------
   ⭐ MAIN UNIFIED MARKET FUNCTION

   `options.packCount` is how many units the scanned item holds (read off the
   label or the barcode record). When it is not given, it is read from the
   query text ("... 20 lozenges").
-------------------------------------------------- */
export default async function fetchMarketData(
  query: string,
  options: {
    packCount?: number | null;
    condition?: "new" | "used" | null;
    grade?: Grade | null;
    age?: AgeBand | null;
    /** In "pro" mode: may this caller have a Google search (are they a subscriber)? Only asked when the item is worth one. */
    googleAllowed?: () => Promise<boolean> | boolean;
    /**
     * Give no price for a make the AI does not know when nothing real backs it (see isUnrecognised). Only the price step asks for it, and not
     * when the person has just changed the name to say what the thing is: then the AI's rough guess is shown, as it always was.
     */
    withholdUnknownMake?: boolean;
  } = {}
): Promise<UnifiedMarketResult> {
  const wantedCount = options.packCount ?? extractPackCount(query);
  const condition = options.condition ?? null;
  const usedMode = condition === "used";
  const grade = options.grade ?? "good";
  const age = options.age ?? "within-6-months";
  // No Condition or Age in this key — see MarketEvidence above.
  const evidenceCacheKey = `${query.trim().toLowerCase()}|${wantedCount ?? ""}|${condition ?? ""}`;
  const cachedEvidence = query ? evidenceCacheGet(evidenceCacheKey) : null;
  if (cachedEvidence) return priceEvidence(cachedEvidence, usedMode, grade, age, { withholdUnknown: options.withholdUnknownMake });

  if (!query) {
    return {
      usedPrice: null,
      retailPrice: null,
      googlePriceMin: null,
      googlePriceMax: null,
      lowest: null,
      highest: null,
      average: null,
      smartPrice: null,
      soldCount: 0,
      demandScore: 0,
      sellThroughRating: null,
      confidence: 0,
      aiPriceMin: null,
      aiPriceMax: null,
      aiPriceConfidence: null,
      ebay: null,
      ebayItems: [],
      googleItems: [],
      image: null,
    };
  }

  try {
    // eBay and Google are independent lookups — run them concurrently instead
    // of one after another, since neither depends on the other's result.
    const startedAt = Date.now();

    // eBay data comes only from eBay's own Browse API. With no keys set there is
    // simply no eBay data: the old fallback scraped eBay search pages, which
    // eBay's API License Agreement does not allow.
    const ebayPromise = withDeadline(
      hasEbayBrowseCreds()
        ? ebayCache.get(sourceKey(query, wantedCount, condition ?? ""), () => fetchEbayBrowseMarket(query, wantedCount, condition))
        : Promise.resolve(null),
      6500,
      null
    );
    // For a used item, what the same thing sells for NEW on eBay: with Google's
    // shelf price, that gives the new price a used price is worked out from.
    const ebayNewPromise =
      usedMode && hasEbayBrowseCreds()
        ? withDeadline(ebayCache.get(sourceKey(query, wantedCount, "new"), () => fetchEbayBrowseMarket(query, wantedCount, "new")), 6500, null)
        : Promise.resolve(null);
    // The AI's idea of the new price and the used range, asked alongside the
    // searches: the cross-check if what the searches found is far off.
    const aiEstimatePromise = withDeadline(
      aiEstimateCache.get(sourceKey(query, wantedCount), () => fetchAiPriceEstimate(query, wantedCount)),
      5000,
      null
    );
    const searchGoogle = () => googleCache.get(sourceKey(query, wantedCount), () => fetchGoogleShopping(query, wantedCount));

    // Normally Google is asked at the same time as the others. In "when-needed" mode it waits to see
    // whether eBay gives enough on its own, and is only paid for if not.
    let googlePromise: ReturnType<typeof searchGoogle> | null = googleWhenNeeded() ? null : searchGoogle();

    const ebay = await ebayPromise;
    let ebayNew: Awaited<typeof ebayNewPromise> = null;
    let googleStartedLate = false;
    // Pro mode: Google was left out of this answer only because the caller is not a subscriber, on an item that was worth a search.
    let googleWithheldFromPlan = false;
    if (!googlePromise) {
      // Already running since aiEstimatePromise started alongside ebayPromise above — awaiting it
      // here to judge eBay's strength costs no extra time, and it's awaited again (instantly, from
      // the same settled promise) further down where its full value feeds the final price.
      const [resolvedEbayNew, aiEstimate] = await Promise.all([ebayNewPromise, aiEstimatePromise]);
      ebayNew = resolvedEbayNew;
      if (googleShoppingMode() === "off") {
        // Switched off on purpose (GOOGLE_SHOPPING=off): never searched, so it counts as "skipped", not "missing" (see googleStillMissing).
      } else if (googleShoppingMode() === "pro") {
        // Google is a paid search: only a subscriber gets one, and only when the item is worth it (see googleWorthIt).
        // Whether the caller subscribes is asked LAST, so most scans never cost a RevenueCat call.
        const worth = googleWorthIt({
          ebayAverage: ebay?.average ?? null,
          ebayNewAverage: ebayNew?.average ?? null,
          ebayListings: ebay?.soldCount ?? 0,
          aiNew: safeNumber(aiEstimate?.newPrice),
        });
        let allowed = false;
        if (worth && options.googleAllowed) {
          try {
            allowed = await options.googleAllowed();
          } catch {
            allowed = false;
          }
        }
        if (allowed) {
          googlePromise = searchGoogle();
          googleStartedLate = true;
        } else if (worth) {
          googleWithheldFromPlan = true;
        }
      } else if (ebayIsStrong(ebay, ebayNew, usedMode, safeNumber(aiEstimate?.newPrice))) {
        console.log(`market: Google skipped (eBay had ${ebay?.items?.length} listings)`);
      } else {
        googlePromise = searchGoogle();
        googleStartedLate = true;
      }
    }

    // Google Shopping is the slowest and least reliable source (anywhere
    // from a third of a second to twenty), so it does not hold the answer up:
    // once the others are in it gets a short grace period and is used only if
    // it made it. The AI's price estimate is the cross-check that doesn't wait.
    // A late start means ebayIsStrong specifically decided Google was NEEDED (found live: a
    // Vitamix A3500 that genuinely needed it kept coming back without Google's price at all,
    // even though a fresh retry moments later found real results in well under 8s) — worth a
    // real grace period, not the 3s a merely-optional check got, given the whole reason this
    // path exists at all is that the answer is otherwise judged unreliable.
    const googleGraceMs = googleStartedLate ? 8000 : Math.max(300, Math.min(1000, 4000 - (Date.now() - startedAt)));
    const google = googlePromise ? await withDeadline(googlePromise, googleGraceMs, null) : null;
    const googleSkipped = googlePromise === null;
    const aiEstimate = await aiEstimatePromise;
    ebayNew = await ebayNewPromise;

    // 4️⃣ AI estimate (new price + used range)
    const aiPriceMin = safeNumber(aiEstimate?.min);
    const aiPriceMax = safeNumber(aiEstimate?.max);
    const aiPriceConfidence = safeNumber(aiEstimate?.confidence);

    // 5️⃣ The three prices: new, sell, buy (see priceModel.ts). These scalar inputs are the only
    // things that can change between one Condition/Age choice and another for the SAME item — kept
    // as their own object so a later request for a different Condition or Age can redo just this
    // step, with no fresh lookup, from evidence that never varies with what was picked.
    const usedPrice = safeNumber(ebay?.average ?? ebay?.lowest ?? null);
    // One shop listing far above everything else we know is not a shelf price (see isLonelyShopPrice): it is left out
    // of the price evidence AND of the Retail / Trends rows, as if Google had found nothing.
    const shop = isLonelyShopPrice(google, safeNumber(aiEstimate?.newPrice), safeNumber(ebayNew?.average)) ? null : google;
    const priceInputs = {
      // With Google skipped, a sealed/new item's own eBay listings are the shelf-price evidence: they are
      // new listings, and their average is 90% of the middle asking price, so it is put back to that.
      ebayNew: safeNumber(ebayNew?.average ?? (googleSkipped && !usedMode && ebay?.average ? ebay.average / 0.9 : null)),
      ebay: usedPrice,
      ebayListings: ebay?.soldCount ?? null,
      googleNew: safeNumber(shop?.avg),
      aiNew: safeNumber(aiEstimate?.newPrice),
      aiUsedMin: aiPriceMin,
      aiUsedMax: aiPriceMax,
      marketFloor: safeNumber(shop?.min),
      aiRecognised: aiEstimate?.recognised ?? null,
      namedModel: namesAModel(query),
      googleListings: shop?.count ?? 0,
    };
    // Only newPrice is needed here (it never varies with grade/age — see priceModel.ts); this
    // request's own sell/buy are worked out below, from priceEvidence(), the same way a cache hit's
    // are, so there is exactly one place that turns evidence into a price.
    const retailPrice = decidePrices({ used: usedMode, grade, age, ...priceInputs }).newPrice;

    // 6️⃣ Range + stats
    // Only Google's own figures belong in these two: the app shows them as "Trends around" and "Retail price". When Google was
    // skipped or found nothing they used to be filled with the AI's USED range (a used Galaxy S21 showed "Retail price £500"), and
    // that also gave the confidence score its 20 points for a Google range nobody had. They are left empty now and the screen hides
    // the rows. The range below (lowest / highest) still falls back to the AI, as before.
    const googlePriceMin = safeNumber(shop?.min ?? null);
    const googlePriceMax = safeNumber(shop?.max ?? null);

    const lowest = safeNumber(ebay?.lowest ?? googlePriceMin ?? aiPriceMin ?? usedPrice ?? null);
    const highest = safeNumber(ebay?.highest ?? googlePriceMax ?? aiPriceMax ?? retailPrice ?? null);

    // 7️⃣ Demand + confidence
    const soldCount = ebay?.soldCount ?? ebay?.items?.length ?? 0;
    const demandScore = ebay?.demandScore ?? Math.min(100, soldCount * 5);
    const sellThroughRating = ebay?.sellThroughRating ?? null;

    const confidence = (() => {
      let score = 0;
      if (usedPrice) score += 25;
      if (retailPrice) score += 25;
      if (googlePriceMin && googlePriceMax) score += 20;
      if (soldCount > 0) score += 15;
      if (demandScore > 0) score += 15;
      return Math.min(100, score);
    })();

    // 8️⃣ Image + items
const image =
  ebay?.items?.[0]?.thumbnail ??
  google?.items?.[0]?.thumbnail ??
  null;





    const ebayItems = ebay?.ebayData?.items ?? ebay?.items ?? [];
    const googleItems = google?.items ?? [];

    const newOnly = newListingsToShow(usedMode, ebay, ebayNew);

    const evidence: MarketEvidence = {
      usedPrice,
      retailPrice,
      googlePriceMin,
      googlePriceMax,
      googleShelfPrice: safeNumber(shop?.avg ?? null),
      googleCount: shop?.count ?? 0,
      googleSearched: !googleSkipped,
      lowest,
      highest,
      soldCount,
      demandScore,
      sellThroughRating,
      confidence,
      aiPriceMin,
      aiPriceMax,
      aiPriceConfidence,
      aiRecognised: aiEstimate?.recognised ?? null,
      ebay,
      ebayNew: newOnly?.summary ?? null,
      ebayNewItems: newOnly?.items ?? [],
      ebayItems,
      googleItems,
      image,
      priceInputs,
    };

    // An answer priced without Google only because this caller is not a subscriber is not kept in the 10-minute memory: a subscriber
    // scanning the same item a minute later is owed their Google check. (The eBay and AI lookups are kept on their own, so asking again is cheap.)
    evidenceCacheSet(evidenceCacheKey, evidence, googleStillMissing(googleSkipped, google) || googleWithheldFromPlan);
    return priceEvidence(evidence, usedMode, grade, age, { withholdUnknown: options.withholdUnknownMake });
  } catch (err: any) {
    console.error("Unified Market Engine Error:", err?.message || err);

    return {
      usedPrice: null,
      retailPrice: null,
      googlePriceMin: null,
      googlePriceMax: null,
      lowest: null,
      highest: null,
      average: null,
      smartPrice: null,
      soldCount: 0,
      demandScore: 0,
      sellThroughRating: null,
      confidence: 0,
      aiPriceMin: null,
      aiPriceMax: null,
      aiPriceConfidence: null,
      ebay: null,
      ebayItems: [],
      googleItems: [],
      image: null,
    };
  }
}
