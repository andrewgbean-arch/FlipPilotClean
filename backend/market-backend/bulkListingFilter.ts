/* --------------------------------------------------
   ⭐ Bulk/multipack listing filter and pack-size price adjustment

   Cheap consumables (groceries, toiletries, cleaning products, nicotine
   lozenges) get their price badly skewed on eBay/Google/Amazon because search
   results mix single-unit listings with bulk lots, catering packs and
   multipacks of the same product — e.g. searching "washing up liquid" returns
   "5L", "6 x 1L", "(2Pcs) 10L", "Pack of 5" alongside genuine single bottles,
   and a plain price average has no way to tell a £6 single item from a
   £6-for-a-case-of-5 item.

   Nicotine lozenges sold at £3.49 a pack were being priced at about £15,
   because nearly every listing found was an 80-lozenge box or a multiple of
   them ("6x ... 80s - Total 480 Lozenges"). So when the pack size of the
   scanned item is known (read off the label or the barcode record):
     - a listing that says how many units it holds is scaled to the scanned
       pack ("£21.19 for 80" is about £5.30 for 20), and
     - obvious wholesale wording, or a size we can't work out, is dropped.
   When the pack size is NOT known, the old rule applies: multiplier wording
   ("pack of 5", "6 x 1L", "x12") is treated as bulk and dropped.
-------------------------------------------------- */

// Wording that means "not a single retail unit", whatever the size. "Bundle" is deliberately not
// here: for electronics it overwhelmingly means one retail SKU sold with its official accessories
// ("PS5 Console Bundle"), not a wholesale lot — a genuinely wholesale one is still caught by
// "job lot", "wholesale", "bulk buy/lot/pack" or one of the others below.
const BULK_WORDING = [
  /\bmulti[- ]?packs?\b/i,
  /\bvalue\s*packs?\b/i,
  /\bcase of\b/i,
  /\bjob\s*lot\b/i,
  /\bwholesale\b/i,
  /\bbulk\s*(buy|lot|pack)?\b/i,
  /\blot of\b/i,
  /\bfamily\s*packs?\b/i,
  /\bsaver\s*packs?\b/i,
  /\btwin\s*packs?\b/i,
  /\btriple\s*packs?\b/i,
  /\bmega\s*packs?\b/i,
];

const BOX_OF = /\bbox(?:es)?\s+of\s+(\d+)\b/i;

const X = "[x×X]"; // listings use a plain x, a capital X and the multiplication sign

// A genuine "6x"/"2 x" multiplier is followed by nothing significant, a product name (letters), or —
// when it states a size — a volume/weight/count unit ("2 x 500ml", "4 x 40 Tablets"). It is never
// followed by another bare number (at most with a LENGTH unit) — that is a physical dimension or a
// clothing size ("34x32", "120 x 60cm", "30 x 20 x 10cm"), not a multipack. Checked against whatever
// comes after a candidate "Nx" match before it is trusted.
const LENGTH_UNIT = "cm|mm|m|in|inch(?:es)?|[\"″]";
function looksLikeDimensionTail(tail: string, countStems: string): boolean {
  const m = tail.match(new RegExp(`^\\s*(\\d+(?:\\.\\d+)?)(?:\\s*(?:${LENGTH_UNIT}))?\\b`, "i"));
  if (!m) return false; // no second bare number right away (or it's glued to a non-length unit like "ml") — not a dimension
  const after = tail.slice(m[0].length);
  return !new RegExp(`^\\s*(?:${countStems})\\b`, "i").test(after);
}

// Quantity multipliers: "pack of 5", "6 x 1L", "6x Nicorette", "x12", "(2Pcs)", "3 pack".
const X_MULTIPLIER = [
  new RegExp(`\\b(\\d+)\\s*${X}(?![a-zA-Z])`, "gi"), // "6x ", "2 X(80)", "40 x Nicotine", "2×"
  new RegExp(`\\b${X}\\s?(\\d+)\\b`, "gi"), //        "x12", "x 12"
];
const NON_X_MULTIPLIER = [
  /\bpack of\s*(\d+)/i,
  /\(\s*(\d+)\s*p(?:c|cs|iece|ieces)?\s*\)/i, // "(2Pcs)"
  /\b(\d+)\s*(?:packs?|pk)\b/i, //               "3 pack", "4pk"
  /\bbox(?:es)?\s+of\s+(\d+)/i, //                "Box of 12" (see BOX_OF in isBulkListing)
];

// Words for the thing being counted. Only words that clearly mean "one of the
// thing in the box"; "Lozengse" and similar typos are common in listings.
const COUNT_STEMS =
  "lozen\\w*|tablets?|capsules?|caplets?|sachets?|pouches|pastilles?|softgels?|pcs|pieces?|" +
  "count|units?|doses?|servings?|portions?|gums?|strips?|patches|tea\\s?bags?|" +
  "nappies|diapers?|swabs?|refills?|wipes?";
// "ct" on its own means "count" ("80ct"), but is exactly how gold purity is written ("9ct", "18ct
// gold") — kept apart so it can be excluded specifically when it's plainly a carat mark, not merged
// into COUNT_STEMS where every use would be trusted equally.
const COUNT_STEMS_WITH_CT = `${COUNT_STEMS}|ct`;
// "Rolls" counts as a pack size ("Andrex 9 Rolls", "4 x 9 Rolls") but is deliberately kept OUT of
// COUNT_STEMS: that list also decides when a bare "NNs" is a count rather than a decade or a style
// number, and "Roll Neck Jumper 80s" is not 80 rolls. "Rolls Royce" is a car, not a count.
const ROLLS = "rolls?(?!\\s+royce\\b)";
// Every word that can follow a number to make it a count.
const COUNT_UNITS = `${COUNT_STEMS_WITH_CT}|${ROLLS}`;
// "pack"/"packs" belongs ONLY to the dimension guard below, never to COUNT_STEMS itself: it once
// lived there (to stop "6 X3 Packs" reading as a dimension like "34x32"), but COUNT_STEMS also
// feeds COUNT_WORD ("N <stem>" = a stated total count) — with "pack" in it, COUNT_WORD started
// matching "6 Pack" as if it meant "6 units", on top of the SAME "6 Pack" already being read as a
// x6 multiplier elsewhere, squaring a real 6-pack into 36 (found live: a genuine Sainsbury's Old
// Spice 6-pack priced as if it were a 36-pack). "Pack" is a container word, not a unit-of-the-thing
// word like "lozenge" or "tablet", so it must never reach COUNT_WORD.
const DIMENSION_GUARD_STEMS = `${COUNT_STEMS_WITH_CT}|${ROLLS}|packs?`;
const HAS_COUNT_STEM = new RegExp(`\\b(?:${COUNT_STEMS})\\b`, "i");

// "9ct gold", "18ct white gold": a carat mark. Stripped before any count/multiplier check runs, so
// it can never be misread as "9 count" — an actual pack rarely if ever states its size as "Nct" this
// way, and even a mis-strip here just means the pack size falls back to "not stated", not a wrong one.
const GOLD_CARAT = /\b\d{1,2}\s?ct\b(?=\s*(?:yellow|white|rose)?\s*gold\b)/gi;
const dropCaratMarks = (text: string) => text.replace(GOLD_CARAT, "");

// "Pampers Size 4 Nappies 44 Pack" is a 44-pack of size-4 nappies, not "4 nappies" (which then
// multiplied by the 44 into a bogus 176). Only a SMALL number directly before nappies/diapers/pants is a
// size: "Berocca Family Size 90 Tablets" really is 90 tablets, so it is left alone.
const SIZE_MARK = /\bsizes?\s+\d{1,2}\+?(?=\s*(?:nappies|diapers?|pants)\b)/gi;
const dropSizeMarks = (text: string) => text.replace(SIZE_MARK, "");

// "72 lozenges", "210 Gums", "80ct" (but not "9ct gold" — see dropCaratMarks above).
// Not a scale ratio either: the 36 in "Corgi 1:36 Rolls Royce" is a model scale. (A clothing/nappy SIZE
// is dropped before any of this runs, see dropSizeMarks.)
const COUNT_WORD = new RegExp(`(?<![:/])\\b(\\d{1,4})\\s?(?:${COUNT_UNITS})\\b`, "i");
// The trailing-s style: "Lozenges 80s" — only trusted when a real count-stem word is ALSO somewhere
// in the text; bare "NNs" alone is just as often a style number ("Levi's 501s") or a decade ("80s").
const COUNT_S = /\b(\d{2,3})['’]?s\b/i;
// "40 x Nicotine Lozenges": the number in front of the x is the count.
const NX_COUNT = new RegExp(`\\b(\\d{1,4})\\s*${X}\\s*(?:[a-z0-9%.-]+\\s+){0,3}(?:${COUNT_UNITS})\\b`, "i");
// "2x80 Lozenges", "4 x 20 Tablets": the two numbers multiply.
const AXB_COUNT = new RegExp(`(\\d+)\\s*${X}\\s*(\\d+)\\s*(?:${COUNT_UNITS})\\b`, "i");
// "(4 x 40 Packs)": says how the count in front of it is made up, so it is not a further multiple.
const PACK_MAKEUP = new RegExp(`(\\d+)\\s*${X}\\s*(\\d+)`, "g");
// "Total 480 Lozenges"
const TOTAL = /\btotal\s*(?:of\s*)?(\d{1,4})\b/i;
// "2 X(80) ..." — a bracketed count, only trusted next to a multiplier.
const BRACKETED = /\(\s*(\d{2,3})\s*\)/;

// A single retail unit of a consumable is essentially never 2+ litres or 2+ kg — that's a
// catering/bulk container even when it's listed as "one" item. But a scan for something that is
// itself naturally that size (a 5.2L air fryer, a 3kg dumbbell) must not have its own genuine match
// thrown out on the same rule — see the `ownSize` parameter on isBulkListing/priceForPack below.
const OVERSIZED_VOLUME = /\b(\d+(?:\.\d+)?)\s?(?:l|litre|litres|kg|kilograms?)\b/i;
const OVERSIZED_THRESHOLD = 2;

// Appliances and other durable goods where a stated kg/l is a completely normal single-unit
// spec (load capacity, internal volume, weight) and never a sign of a bulk/catering container.
// `ownVolume` above can't protect these the way it protects a labelled air fryer or dumbbell:
// the photo-identify step only states a scanned item's own size when it's printed on the
// OUTSIDE (see extractVolume), and an appliance's capacity is on an internal rating plate, never
// visible in a photo — real Hotpoint/Bosch/etc tumble dryer and washing machine listings that
// state their genuine 7-9kg load size were being dropped as "bulk" wholesale, on every single
// one, leaving only mismatched or spares listings to price the whole appliance from.
const CAPACITY_RATED_GOODS =
  /\b(tumble dryer|washing machine|dishwasher|fridge|freezer|refrigerator|dryer|cooker|oven|dumbbell|kettlebell|weight plate|barbell|gas bottle|gas cylinder|generator|water tank|fish tank|aquarium|suitcase|holdall|rucksack|backpack)\b/i;

/** Whether the SCANNED item (by its own query/title) is one of these — the caller passes this
 *  through to isBulkListing/priceForPack so the oversized-volume rule is skipped for it entirely. */
export function isCapacityRatedGoods(query: string | null | undefined): boolean {
  return !!query && CAPACITY_RATED_GOODS.test(query);
}

// Goods whose TITLE normally states a size over the 2 litre / 2 kg bulk line ("Ninja AF300UK 5.2L Air Fryer", "Meaco 20L Dehumidifier",
// "KitchenAid Artisan 4.8L Stand Mixer", "Dyson V8 Absolute Vacuum 2.6kg"), and which a photo or a model number never states. Found 28 Nov 2026:
// every such listing was dropped as a "bulk" container unless it left its size out. Kept apart from CAPACITY_RATED_GOODS on purpose: that list also
// switches on the appliance PARTS words (drawer, handle, container, pump...), and a dual DRAWER air fryer or a vacuum with a HANDLE is the whole item.
const SIZE_STATED_GOODS =
  /\b(air fryer|airfryer|pressure cooker|slow cooker|multi.?cooker|rice cooker|dehumidifier|humidifier|air purifier|stand mixer|food mixer|vacuum|hoover|steam cleaner|pressure washer|treadmill|cool ?box|paddling pool)\b/i;

/** True for the scanned item when a size over the bulk line is normal for it (see SIZE_STATED_GOODS), as well as for isCapacityRatedGoods. */
export function statesItsOwnSize(query: string | null | undefined): boolean {
  return isCapacityRatedGoods(query) || (!!query && SIZE_STATED_GOODS.test(query));
}

// Chairs and similar seating: found live searching "Herman Miller Aeron Chair" — every "new
// condition" eBay listing was a spare part (a headrest, a gas cylinder, a lumbar pad, arm pads,
// seat foam, touch-up paint), none caught by NOT_THE_ITEM, dragging the whole chair's own new
// price down to a few pounds. Unlike the appliance-parts words above, several of these are
// completely ordinary things to mention on a WHOLE chair's own listing ("with lumbar support",
// "smooth-rolling casters", "adjustable arm pads" are selling points, not spare-part listings),
// so — same as APPLIANCE_PARTS_EXTRA — they're only checked when the scanned item is genuinely
// seating, never added to the list every product gets checked against.
const SEATING_GOODS = /\b(chair|armchair|recliner|stool|bench|sofa|settee|couch)\b/i;
export function isSeatingGoods(query: string | null | undefined): boolean {
  return !!query && SEATING_GOODS.test(query);
}
const SEATING_PARTS_EXTRA =
  /\b(headrest|head\s?rest|gas cylinder|gas lift|lumbar(?:\s+\w+){0,3}\s+(?:pad|cushion)|arm\s?pads?|armrest pads?|wheel|wheels|castors?|casters?|touch[\s-]?up|spray paint)\b/gi;

// "foam"/"cushion" ARE a real spare-part signal for a chair (found live on the Aeron Chair: "Seat
// Cushion for...", loose replacement foam) — but not for a sofa/settee/couch, where "reversible
// seat cushions" and "high-density foam" are ordinary whole-item selling points, exactly the kind
// of false positive the comment on APPLIANCE_PARTS_EXTRA above already warns this whole mechanism
// against. Kept out of SEATING_PARTS_EXTRA and checked separately, only for non-sofa seating.
const CHAIR_ONLY_PARTS_EXTRA = /\b(foam|cushions?)\b/gi;
const SOFA_GOODS = /\b(sofa|settee|couch)\b/i;
function isSofaGoods(query: string): boolean {
  return SOFA_GOODS.test(query);
}

// Luggage shares the appliance's own "its own capacity never shows in a photo" reasoning (so it
// stays in CAPACITY_RATED_GOODS, above, for the oversized-volume exemption) — but that's where
// the similarity ends. A suitcase or backpack's own "handle" (a telescopic handle, a comfort carry
// handle) is a completely ordinary, positive thing to mention on a whole real listing, not a
// spare-part word the way it is for a washing machine's own switch/timer/handle. Found live
// 2026-09-30: a real "Antler Clifton... with TSA Lock and Telescopic Handle" listing was being
// excluded from its own item's comparison pool.
const LUGGAGE_GOODS = /\b(suitcase|holdall|rucksack|backpack)\b/i;
function isLuggageGoods(query: string): boolean {
  return LUGGAGE_GOODS.test(query);
}

// A listing this many times the size of the scanned pack has a bulk discount
// so deep that scaling its price down tells us nothing useful.
const MAX_SCALE = 30;

function firstNumber(text: string, patterns: RegExp[], min: number, max: number): number | null {
  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n >= min && n <= max) return n;
    }
  }
  return null;
}

/** How many multiples of the item a listing sells ("6x", "pack of 3"), or null — never a physical
 *  dimension or clothing size ("34x32", "120 x 60cm") mistaken for one. */
function multiplierOf(title: string): number | null {
  for (const re of X_MULTIPLIER) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(title))) {
      const n = parseInt(m[1], 10);
      const head = title.slice(0, m.index);
      const tail = title.slice(m.index + m[0].length);
      // A bare number right before this "x" ("30 x 20 x 10cm") means this "x" is the middle of an
      // N x M x P dimension chain, not a standalone "xN" multiplier — already judged by the earlier
      // "N x" pairing, so it must not be re-approved here just because THIS number's own tail
      // happens to be another "x" rather than a bare digit.
      const precededByNumber = /\d\s*$/.test(head);
      if (n >= 2 && n <= 1000 && !precededByNumber && !looksLikeDimensionTail(tail, DIMENSION_GUARD_STEMS)) return n;
    }
  }
  return firstNumber(title, NON_X_MULTIPLIER, 2, 1000);
}

/**
 * The total number of units a piece of text says it holds ("72 lozenges" → 72,
 * "6x ... 80s" → 480, "Total 480 Lozenges" → 480), or null when it doesn't say.
 */
function unitsOf(rawText: string): number | null {
  // "Total 1,200 Lozenges" and "Vitamin C 1,000 Tablets": a comma between thousands is part of the number (the patterns
  // below stop at it, so the first read as a total of 1 and the second as no count at all).
  const text = dropSizeMarks(dropCaratMarks(rawText)).replace(/(\d),(?=\d{3}\b)/g, "$1");
  const total = text.match(TOTAL);
  if (total) return parseInt(total[1], 10);

  const mult = multiplierOf(text);
  const per =
    firstNumber(text, [COUNT_WORD], 1, 1000) ??
    // "Lozenges 80s": only trusted when a real count-stem word is somewhere in the text too —
    // bare "NNs" alone is just as often a style number ("501s") or a decade ("80s").
    (HAS_COUNT_STEM.test(text) ? firstNumber(text, [COUNT_S], 1, 1000) : null) ??
    (mult !== null ? firstNumber(text, [BRACKETED], 2, 1000) : null);
  if (per !== null) {
    // "160 Pieces (4 x 40 Packs)": the 4 x 40 explains the 160, it doesn't multiply it.
    for (const m of text.matchAll(PACK_MAKEUP)) {
      if (parseInt(m[1], 10) * parseInt(m[2], 10) === per) return per;
    }
    return per * (mult ?? 1);
  }

  const axb = text.match(AXB_COUNT);
  if (axb) return parseInt(axb[1], 10) * parseInt(axb[2], 10);

  // "40 x Nicotine Lozenges": the 40 is itself the count.
  return firstNumber(text, [NX_COUNT], 2, 1000);
}

/** The pack size a piece of text states ("72 lozenges" → 72, "pack of 4" → 4), or null. */
export function extractPackCount(text: string | null | undefined): number | null {
  if (!text) return null;
  return unitsOf(text) ?? multiplierOf(dropSizeMarks(dropCaratMarks(text)));
}

/** The total number of units a listing sells, or null when it doesn't say
 *  (a multiplier with no size, like "pack of 3", can't be scaled reliably). */
export function listingUnits(title: string): number | null {
  return unitsOf(title);
}

/** The volume or weight (litres or kg) a piece of text itself states, if any — so a listing for
 *  something the SCANNED item is genuinely this size is never called bulk on that alone. */
export function extractVolume(text: string | null | undefined): number | null {
  if (!text) return null;
  const m = text.match(OVERSIZED_VOLUME);
  return m ? parseFloat(m[1]) : null;
}

// A BOOK about the item is not the item: "The UK Instant Pot Duo Electric Pressure Cooker Cookbook For Beginners" (£9) and "Instant Pot Cookbook Lot ... 2 Books" matched
// the search for an Instant Pot and were 4 of the 15 listings behind a median price of £10 (found live 28 Nov 2026, replaying the filters on eBay UK). Only a COOKBOOK or RECIPE
// BOOK, and not one the appliance comes WITH ("Thermomix TM6 with cookbook", "incl. recipe book", "& cookbook", "free cookbook"); not when the search itself is for a book.
const COOKBOOK_WORD = /\b(cook ?books?|recipe books?)\b/i;
const COOKBOOK_COMES_WITH = /(?:\bwith\b|\bincl\w*\.?|\bplus\b|\bfree\b|\+|&)\s*(?:[\w-]+\s+){0,2}(?:cook ?books?|recipe books?)\b/i;
export function isCookbookListing(title: string, query: string): boolean {
  if (/book/i.test(query) || /\brecipes?\b/i.test(query)) return false;
  return COOKBOOK_WORD.test(title) && !COOKBOOK_COMES_WITH.test(title);
}

// The same problem in other languages: "Philips Airfryer XXL" had Dutch ("Kookboek"), German ("Rezeptbuch", "Kochbuch") and French ("Le livre de cuisine ... recettes") cookbooks
// among its 13 listings behind a median of £12 (28 Nov 2026), and no English word to catch them by. eBay names the CATEGORY of every listing, and "Books, Comics & Magazines" is
// category 267 whatever the language the title or the name is in. So a listing in it is dropped, unless the search is for a book itself: either it says so, or most of what came
// back IS books (a search for "Harry Potter and the Philosopher's Stone" must keep its own listings).
const BOOK_CATEGORY_ID = "267";
const SEARCH_IS_FOR_A_BOOK = /book|comic|magazine|novel|annual|manual|guide|dvd|cd\b|vinyl|poster|print/i;
export const isInBookCategory = (item: any): boolean =>
  Array.isArray(item?.categories) && item.categories.some((c: any) => String(c?.categoryId) === BOOK_CATEGORY_ID);

/** True when books in the results should be dropped: the search is not for a book and books are a minority of what came back. */
export function dropBookCategory(query: string, summaries: any[]): boolean {
  if (SEARCH_IS_FOR_A_BOOK.test(query) || summaries.length === 0) return false;
  const books = summaries.filter(isInBookCategory).length;
  return books > 0 && books / summaries.length < 0.5;
}

// Listings for something that goes WITH the item, or for a broken one, are not
// the item: a "JBL Charge 4 case" or "JBL Charge 4 for parts" says nothing about
// what a working speaker is worth, but it matches the search and drags the price down.
// A large appliance's own spares (a motor, a control board, a drum bearing) are the same
// problem in different words: a search for "Hotpoint Tumble Dryer" with no model number found
// eBay's whole first page of results was every one of these, none caught by the words above —
// they name a component, not an accessory, and none of the words below were on the list.
const NOT_THE_ITEM =
  /\b(case|cover|pouch|sleeve|skin|strap|lanyard|stand|mount|holder|bracket|cable|charger|charging|adapter|adaptor|battery|batteries|replacement|spare|spares|parts|repair|faulty|broken|damaged|untested|manual|sticker|decal|box only|empty box|not working|no power|dead|clip|hook|chuck|bits|brushes|gasket|nozzle|tank|filter|filters|descaler|descaling|valve|seal|seals|pipe|hose|jug|carafe|portafilter|group\s?head|3d model|3d render|digital model|cad model|stl file|render pack|motor|control board|circuit board|pcb|module|drum bearing|bearing|heater element|heating element|condenser unit|condenser box|drive belt|thermostat|thermistor|thermal fuse|capacitor|carbon brush|hinge|door|interlock|control panel)\b/gi;

// The PLURAL of the accessory words "skin" and "cover" above, and "decal", "sticker" ("Sony WH-1000XM4 Headphones Skins Matrix Black", "Skins, Wraps & Covers", "Trek Marlin 7 2025 Decals"). The
// list above only has the singular, so every one of these got through: found 10 Nov 2026 on a "Sony WH-1000XM4" scan with the shop search on, where eleven identical £25 "Headphones Skins"
// listings were the biggest cluster, outvoted the real £130 and £205 headphones and made the price £44.50 against 38 eBay listings averaging £92. Kept apart from the list above so that a
// word the search itself contains in the singular ("phone skin") still lets the plural through, which the list above does not do (see isNotTheItem).
// Only these four on purpose. Replayed over 1,795 real shop titles (46 items), the plural of "cable", "charger", "adapter", "stand", "mount", "holder", "clip" or "hook" would also have
// dropped genuine consoles sold "with cables" (two Xbox Series S listings), because a whole item often lists what comes with it in the plural; skins, covers and decals are never that.
const NOT_THE_ITEM_PLURALS = /\b(skins|covers|decals|stickers)\b/gi;
const singularOf = (word: string) =>
  word.endsWith("ies") ? word.slice(0, -3) + "y" : /(?:ches|shes|sses|xes|zes)$/.test(word) ? word.slice(0, -2) : word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;

// ONE of a pair of earbuds or headphones ("Apple Airpods 2nd Generation Right Side Only A2032", "Genuine Apple Airpods Left Earbud Only", "Airpods White With Only Left
// Headphone"): a single earbud, or one cup, is a part and not the pair. Found 10 Nov 2026 on an "Apple AirPods Pro 2nd generation" scan: of the six shop listings that survived
// filtering, five were a lone left or right earbud at £25 to £59, so the "typical" price was £56 for a pair that sells used for about £100.
// Only a title that names an earbud or headphone AND exactly one side is caught: a car's wing mirror, a Joy-Con, a hearing aid or a golf club are sold one at a time and are the item
// ("Joy-Con Left only"), "Left & Right Earbuds" is a pair, "2 left" is stock, and a search that names a side is looking for one.
const EARBUD_WORD = /\b(?:air\s?pods?|ear\s?buds?|buds|earphones?|headphones?|earpieces?)\b/i;
const ONE_SIDE =
  /\b(?:left|right)\s+(?:side|ear|earbuds?|air\s?pods?|buds?|headphones?|earphones?|earpiece|only)\b|\bonly\s+(?:the\s+)?(?:left|right)\b/i;
export function isOneOfAPair(title: string | null | undefined, query: string | null | undefined): boolean {
  if (!title) return false;
  if (!EARBUD_WORD.test(title) || !ONE_SIDE.test(title)) return false;
  if (/\bleft\b/i.test(title) && /\bright\b/i.test(title)) return false; // both sides named: a pair
  return !/\b(?:left|right|single|one)\b/i.test(query ?? "");
}

// Earbuds and headphones are SOLD WITH a case: "Apple AirPods Pro 2nd Generation with MagSafe Wireless Charging Case" is the pair, not a case, but the accessory words above ("case", "charging")
// dropped it. Found 10 Nov 2026 on live eBay used listings: of 41 matching AirPods 2nd generation listings only 4 were kept, of 43 AirPods 3rd generation 9, of 50 Sony WF-1000XM4 12 (17 of the
// dropped ones mention only a case, charging or a cable), so the price rested on a handful of odd listings and moved from scan to scan. A pair is recognised by saying it comes WITH a case
// ("with", "w", "w/", "&", "+", "incl" before "case", up to three words apart; a "+" stuck to a name, as in "Beats Studio Buds+", is part of the name and not a connector) and by not being a case on its own ("only", "cradle", "empty"; a "replacement", a "spare" or something made "for" the earbuds is held against a listing by the rules above); a case listed with no such word
// ("AirPods Pro 2nd Generation A2968 Charging Case - USB C", £33) stays out. Only for a title that names earbuds or headphones, and only the words "case" and "charging" are forgiven.
const WITH_CASE = /(?:\b(?:with|incl\.?|including)\b|(?<=\s)[&+]|\bw\/|\bw\b)\s*(?:[a-z0-9-]+\s+){0,3}?case\b/i;
const CASE_ONLY = /\b(?:only|cradle|empty)\b/i;
const AUDIO_OWN_PARTS = new Set(["case", "charging"]);
export function isAudioSetWithCase(title: string | null | undefined): boolean {
  return !!title && EARBUD_WORD.test(title) && WITH_CASE.test(title) && !CASE_ONLY.test(title);
}

// More appliance-specific spares — deliberately kept OUT of the list above and only checked when
// capacityRatedGoods says this really is a tumble dryer/fridge/etc: a "switch", "handle",
// "container" or "timer" is a completely ordinary, positive thing to mention on countless
// unrelated whole items (a games "switch" console, a suitcase "handle", a lunch "container"), so
// blacklisting them for every product would do more harm than good — but for THIS category they
// only ever name a spare part (found live: several more real spare listings this narrowly missed).
const APPLIANCE_PARTS_EXTRA = /\b(water container|drawer|pump|micro switch|switch|heat exchanger?|timer|handle|container)\b/gi;

// A listing bundling the scanned item together with an entirely different, separately-sold major
// product isn't comparable to the item on its own — the price covers both, not one. Found live on
// a real "Edifier R1280T...Speaker" scan: genuine single-speaker-set listings clustered £80-£120,
// but a real "with Sub-out T5 Active Subwoofer" listing and two "Turntable + Edifier R1280T"
// listings were priced at £229.99-£399.99 and none of the checks above catch this shape of
// problem — these are real, whole, unbroken items, just two of them sold together. Checked
// unconditionally, not gated by category: the same self-correction as NOT_THE_ITEM above already
// covers it — a word the search itself contains (someone actually scanning a turntable) is never
// held against a listing, so this can't wrongly exclude a genuine match in that category.
const BUNDLE_WORDING = /\b(turntable|subwoofer|amplifier|receiver|soundbar|projector|bundle|combo|package deal)\b/gi;

// An electric bike's own title names its battery and motor ("DUOTTS C29 Bike, 48V 15Ah Battery, 750 Motor E Mountain Bike"): they are what it IS, not a
// spare part. Found 8 Nov 2026: every Duotts C29 on eBay UK was thrown out for saying "Battery" and "Motor", so the bike looked as if it had no listings at all.
// For a title that is plainly a whole electric bike those words are not held against it; a title that says it is only a part ("battery for", "charger",
// "only batt", a kit, a rack or a seat) is still one.
const EBIKE_OWN_PARTS = new Set(["battery", "batteries", "motor", "charger", "charging"]);
const BIKE_NOUN = /\b(e-?bike|ebike|electric\s+(?:\w+\s+){0,2}?(?:bike|bicycle|scooter)|e-?scooter|mountain\s+bike|folding\s+bike|bicycle|bike)\b/i;
const WHOLE_BIKE_WORD = /\b(mountain|road|city|folding|fat\s?(?:tyre|tire)|commuter|hybrid|adults?|shimano|\d+\s?speed|suspension|\d{2}(?:\.5)?\s?(?:inch|in|"|”|″))/i;
const PART_ONLY_WORD = /\b(for|fits?|fitting|compatible|replacement|spares?|only|kit|conversion|pack|charger|adapter|adaptor|rack|seat|pedals?)\b/i;
function isWholeElectricBike(title: string): boolean {
  return BIKE_NOUN.test(title) && WHOLE_BIKE_WORD.test(title) && !PART_ONLY_WORD.test(title);
}

// "Rear Child Seat For DUOTTS C29 Electric Bike", "Brake Pads to fit Trek Marlin 7": a title that says it is FOR the thing searched for is something that goes
// with it, however the part is named. Only when the make or model comes straight after "for" (or "fits", "to fit", "compatible with"), so "New for 2024 Sony
// WH-1000XM4" is left alone. A bare "fit" is not one of them: "Straight Fit Jeans" is a Levi's 501 listing.
const MADE_FOR = /\b(?:for|fits|to\s+fit|compatible\s+with)\s+(?:(?:the|your|a|an|all)\s+)?([a-z0-9][a-z0-9-]*)/gi;
function isMadeForQuery(title: string, query: string): boolean {
  const wanted = identifyingWords(query);
  if (wanted.length === 0) return false;
  for (const m of title.matchAll(MADE_FOR)) {
    const next = words(m[1]);
    if (next.some((n) => wanted.some((w) => sameWord(n, w)))) return true;
  }
  return false;
}

/**
 * True when a listing looks like an accessory, spare part or faulty unit rather than the item
 * searched for. A word the search itself contains does not count (searching "phone charger" must
 * keep listings that say "charger"). `capacityRatedGoods`/`seatingGoods` (see isCapacityRatedGoods/
 * isSeatingGoods above) also check narrower, category-only vocabulary that would be too broad for
 * every product.
 */
export function isNotTheItem(
  title: string | null | undefined,
  query: string,
  capacityRatedGoods?: boolean,
  seatingGoods?: boolean
): boolean {
  if (!title) return false;
  if (isMadeForQuery(title, query)) return true;
  if (isCookbookListing(title, query)) return true;
  const wanted = query.toLowerCase();
  // A capacity-rated item that's actually luggage doesn't get the appliance-only parts words (see
  // LUGGAGE_GOODS above); seating that's actually a sofa doesn't get the chair-only ones.
  const applianceGoods = capacityRatedGoods && !isLuggageGoods(query);
  const chairOnly = seatingGoods && !isSofaGoods(query);
  const found = [
    ...(title.match(NOT_THE_ITEM) ?? []),
    ...(title.match(BUNDLE_WORDING) ?? []),
    ...(applianceGoods ? title.match(APPLIANCE_PARTS_EXTRA) ?? [] : []),
    ...(seatingGoods ? title.match(SEATING_PARTS_EXTRA) ?? [] : []),
    ...(chairOnly ? title.match(CHAIR_ONLY_PARTS_EXTRA) ?? [] : []),
  ];
  // A plural accessory word is held against the listing unless the search has it, in the singular or the plural.
  const plurals = (title.match(NOT_THE_ITEM_PLURALS) ?? []).filter((word) => {
    const w = word.toLowerCase();
    return !wanted.includes(w) && !wanted.includes(singularOf(w));
  });
  if (plurals.length) return true;
  if (isOneOfAPair(title, wanted)) return true;
  if (!found.length) return false;
  const wholeBike = isWholeElectricBike(title);
  const audioSet = isAudioSetWithCase(title);
  return found.some(
    (word) =>
      !wanted.includes(word.toLowerCase()) &&
      !(wholeBike && EBIKE_OWN_PARTS.has(word.toLowerCase())) &&
      !(audioSet && AUDIO_OWN_PARTS.has(word.toLowerCase()))
  );
}

/**
 * True when a listing is not comparable to the item that was scanned and should be ignored. See the
 * note at the top for what `wantedCount` changes. `ownVolume` is the litres/kg the SCANNED item's own
 * title states, if any — so a real 5.2L air fryer's own listings aren't thrown out by the same rule
 * that (rightly) drops a 5L catering tub of washing-up liquid for a scan of a small bottle of it.
 * `capacityRatedGoods` skips that same rule outright for a tumble dryer, fridge or similar, where
 * `ownVolume` alone can't help (see isCapacityRatedGoods above).
 */
export function isBulkListing(
  title: string | null | undefined,
  wantedCount?: number | null,
  ownVolume?: number | null,
  capacityRatedGoods?: boolean
): boolean {
  if (!title) return false;
  if (BULK_WORDING.some((re) => re.test(title))) return true;

  // "Dairy Milk 180g (Box of 17)": a wholesale box, not a bar. Only when the scanned pack isn't
  // itself that size ("box of 12" doughnuts scanned as a 12-pack still match their own listings).
  const box = title.match(BOX_OF);
  if (box) {
    const n = parseInt(box[1], 10);
    if (n >= 2 && !(wantedCount && Math.abs(n - wantedCount) <= Math.max(1, wantedCount * 0.1))) return true;
  }

  if (!capacityRatedGoods) {
    const volumeMatch = title.match(OVERSIZED_VOLUME);
    if (volumeMatch) {
      const listingVolume = parseFloat(volumeMatch[1]);
      const allowed = ownVolume && ownVolume >= OVERSIZED_THRESHOLD ? ownVolume * 1.5 : OVERSIZED_THRESHOLD;
      if (listingVolume >= allowed) return true;
    }
  }

  if (wantedCount && wantedCount >= 1) {
    const units = listingUnits(title);
    if (units !== null) return units / wantedCount > MAX_SCALE;

    // A multiplier with no stated size ("pack of 3") is a multiple of something
    // unknown: fine only when it is the same size as the scanned pack.
    const mult = multiplierOf(title);
    return mult !== null && Math.abs(mult - wantedCount) > Math.max(1, wantedCount * 0.1);
  }

  return multiplierOf(title) !== null;
}

/**
 * The price to use for a listing, expressed as the scanned pack size, or null
 * when the listing should be ignored.
 *   - no pack size known: the listing's own price, unless it is bulk;
 *   - pack size known and the listing states its size: scaled to that size;
 *   - pack size known and the listing doesn't say: its own price.
 */
export function priceForPack(
  title: string | null | undefined,
  price: number,
  wantedCount?: number | null,
  ownVolume?: number | null,
  capacityRatedGoods?: boolean
): number | null {
  if (!Number.isFinite(price) || price <= 0) return null;
  if (isBulkListing(title, wantedCount, ownVolume, capacityRatedGoods)) return null;

  if (wantedCount && wantedCount >= 1 && title) {
    const units = listingUnits(title);
    if (units !== null && Math.abs(units - wantedCount) > Math.max(1, wantedCount * 0.1)) {
      return Number(((price * wantedCount) / units).toFixed(2));
    }
  }

  return price;
}

/* --------------------------------------------------
   Relevance: is this listing for the same product?

   A search for "JBL Charge 4" also returns the Charge 5, the Xtreme 4 and the
   Clip 4, and a search for one flavour of crisps returns the other flavours.
   Their prices say nothing about the scanned item. The words that identify the
   product (brand, model, flavour, size) must appear in the listing's title;
   words that only describe the kind of thing it is ("portable", "speaker") do not.
-------------------------------------------------- */
const GENERIC_WORDS = new Set(
  (
    "the a an and or for with of in on to by from new used pack set kit lot item items " +
    "black white blue red green grey gray silver gold pink purple orange yellow brown " +
    "bluetooth wireless portable speaker speakers multimedia system systems headphones earphones earbuds console phone mobile " +
    "laptop tablet camera watch toy toys game games mini large small medium big original classic " +
    "edition genuine official uk free delivery fast bargain boxed unboxed sealed working tested " +
    "great good condition quality high low super mega ultra pro plus max lozenge lozenges tablets tablet " +
    "snacks snack crisps flavour flavor flavoured size sized " +
    // Category words for appliances: what a listing calls the kind of thing varies a lot more than
    // for electronics ("espresso machine" and "bean-to-cup coffee machine" are the same product),
    // so treating them as identity-bearing was rejecting a real Rivelia listing for saying "coffee
    // machine" instead of "espresso machine", the SAME product a genuine match was thrown out for.
    "machine machines maker makers coffee espresso automatic manual cup"
  ).split(" ")
);

function words(text: string): string[] {
  return text
    .toLowerCase()
    // "72 g" and "72g" are the same thing
    .replace(/(\d)\s+(g|kg|ml|l|mg|cm|mm|gb|tb|w|cl)\b/g, "$1$2")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 || /\d/.test(w));
}

function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length < 4 || b.length < 4) return false;
  // plurals/endings (lozenge/lozenges) and a brand particle glued on the
  // front ("DeLonghi" vs "Longhi" when a listing drops the apostrophe or
  // space the query's own title has) - checked both ways round.
  return a.startsWith(b) || b.startsWith(a) || a.endsWith(b) || b.endsWith(a);
}

/** The words in a search that identify the product. Empty when the search is generic. */
export function identifyingWords(query: string): string[] {
  return Array.from(new Set(words(query).filter((w) => !GENERIC_WORDS.has(w))));
}

/** True when a listing title contains (nearly) all of the search's identifying words. */
export function matchesQuery(title: string | null | undefined, query: string): boolean {
  const wanted = identifyingWords(query);
  if (wanted.length === 0) return true; // a generic search: nothing to match on
  if (!title) return false;

  // NOT done, on purpose (28 Nov 2026 audit): "Pro", "Plus", "Max", "Ultra", "Mini" and "Lite" are on the generic list, so
  // "PlayStation 5 Pro" matches a plain "PlayStation 5 Slim". A rule that rejects a variant word on one side only was tried and
  // broke fetchMarketData.shelfPrice.check.ts: for "Duotts C29" it dropped the C29 Lite listings, the pool fell under 3 and the
  // fallback pool (which has no variant check at all) took everything, so the price got WORSE (213 against 383). It needs a
  // measured test on real scans, not a guess.

  const have = words(title);
  const found = wanted.filter((w) => have.some((h) => sameWord(h, w))).length;
  return found >= Math.ceil(wanted.length * 0.8);
}

// A unit stuck to a number is a size or a rating ("750W", "24cm", "64GB", "3rd"), and "4K", "5G", "3D" name a feature: none of them is the name of a model.
const SPEC_TOKEN =
  /^(?:\d+(?:\.\d+)?(?:cm|mm|m|km|kg|g|mg|l|ml|cl|w|kw|v|a|ah|mah|wh|gb|tb|mb|hz|khz|mhz|ghz|inch|in|ft|pack|pcs|pc|x|st|nd|rd|th)|[2-8]k|[2-5]g|3d|[2-5]in1)$/;

/**
 * True when a title names a specific MODEL: a word that mixes letters and digits ("C29", "XM4", "F20", "S21", "250D") or a plain number of three or more digits
 * ("501", "1460", "75257"), not counting sizes and ratings ("750W", "24cm", "64GB"), 4-digit years, or a bare one- or two-digit number ("Giant Escape 3").
 * A generic description ("Pine chest of drawers", "Oak coffee table", "Russell Hobbs toaster", "Electric Mountain Bike") names none: what comes back for it is a
 * mixed bag of listings, so nothing a search finds can stand in for what the AI says about that kind of thing (see decidePrices in priceModel.ts).
 */
export function namesAModel(title: string | null | undefined): boolean {
  if (!title) return false;
  return title
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .some((raw) => {
      const t = raw.replace(/^\.+|\.+$/g, "");
      if (!t || SPEC_TOKEN.test(t)) return false;
      if (/^(?:19|20)\d\d$/.test(t)) return false; // a year
      if (/^\d{3,}$/.test(t)) return true;
      return /[a-z]/.test(t) && /\d/.test(t);
    });
}

/** The items that match the search, or all of them when too few do (so a odd title still gets an answer). */
export function relevantOrAll<T>(
  items: T[],
  titleOf: (item: T) => string | null | undefined,
  query: string,
  minimum = 3
): T[] {
  const relevant = items.filter((item) => matchesQuery(titleOf(item), query));
  return relevant.length >= minimum ? relevant : items;
}

/**
 * True when the listing shares at least one of the search's own numbers — a size, a pack count,
 * a model number, anything with a digit in it. False only when the query states such a number
 * and the listing states a DIFFERENT one (or none at all).
 *
 * Found live: with too few strict matches (matchesQuery, above) for a search, the Google/eBay
 * code falls back to using every listing rather than none, so an odd title still gets a price.
 * That fallback has no product-identity check at all, so a listing for a genuinely different
 * variant of the same brand — a search for "Old Spice ... 50ml - 6 Pack" pulling in "Old Spice
 * ... 96ml (3 Pack)" — was passing straight through: same brand and product words, wrong item
 * entirely, and its price (scaled to look like it matched our pack count) was quietly used as
 * the shown "retail price". Size/pack/model numbers are the one part of a title neither
 * `matchesQuery`'s generic-word list nor `isNotTheItem`'s accessory list ever screens for, so a
 * fallback pool needs its own, narrower check: not "does this look related", but "does this at
 * least NOT contradict the one number that tells these variants apart".
 */
export function sharesNumericIdentity(title: string | null | undefined, query: string): boolean {
  const queryNumbers = words(query).filter((w) => /\d/.test(w));
  if (!queryNumbers.length) return true; // nothing numeric in the search to disagree on
  if (!title) return false;
  const titleWords = words(title);
  return queryNumbers.some((qn) => titleWords.some((tw) => sameWord(tw, qn)));
}

/**
 * The last line of defence, after everything above: a numeric safety net over whatever prices
 * are left once bulk/mismatched listings are already dropped or scaled. Real listings still
 * disagree by more than the title alone can explain — a pricier seller, one that bundles postage
 * in, a size close enough to pass sharesNumericIdentity but not quite the same — and a single
 * survivor of that kind can otherwise become the shown price outright.
 *
 * Anchored on the MEDIAN, with a ratio cap on BOTH sides. This used to anchor on the cheapest
 * price and cap everything at 3x it, on the reasoning that a bulk lot or a mismatched listing
 * only ever pushes a price UP. True of groceries, badly false of everything else: a 101-item live
 * sweep found a PS5 shown at £29.99, a 55in TV at £30, a Dyson V8 at £9.73 and a washing machine
 * at £8.65 — each with a dozen real £430+ listings, all deleted, because ONE cheap
 * skin/brush/part/ad slipped through and its 3x cap sat below every real price. Cheap junk under
 * a product's name is as common as inflated junk. The median doesn't care which end the junk is
 * at, as long as the real listings are the majority.
 *
 * The band is asymmetric on purpose: the shown Retail price is the DEARDEST survivor, so a loose
 * upper cap lets one inflated listing become the price (a first median-3x version showed an iPad
 * at £976, a 55in TV at £1,303). Tested offline on 79 real captured Google result sets, a 1.75x
 * upper cap (real UK spreads like the Rivelia's £498-£937 sit at about 1.6x the median) left the
 * fewest items out of range; the lower side stays at a third because cheap junk (skins, parts)
 * is 10x-30x under, not 2x.
 *
 * Two prices is the one case with no median worth trusting (either could be the junk), so it
 * keeps the old rule — drop the dearer if it's over 3x the cheaper — because a two-listing
 * result is overwhelmingly a grocery item, where that rule's reasoning does hold.
 */
const OUTLIER_RATIO = 3;
const UPPER_RATIO = 1.75;

// Between neighbouring prices, a jump of more than this starts a new group (see filterOutliers).
const GAP_RATIO = 2.5;

/** The biggest run of prices with no jump of more than GAP_RATIO between neighbours. `sorted` is ascending. */
function largestCluster(sorted: number[]): number[] {
  let best: number[] = [];
  let current: number[] = [];
  for (const p of sorted) {
    if (current.length && p > current[current.length - 1] * GAP_RATIO) current = [];
    current.push(p);
    if (current.length > best.length) best = current;
  }
  return best;
}

function medianOf(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function filterOutliers(prices: number[]): number[] {
  if (prices.length < 2) return prices;

  const sorted = [...prices].sort((a, b) => a - b);
  let byRatio: number[];
  if (sorted.length === 2) {
    byRatio = prices.filter((p) => p <= sorted[0] * OUTLIER_RATIO);
  } else {
    const m = medianOf(sorted);
    const nearMedian = prices.filter((p) => p <= m * UPPER_RATIO && p >= m / OUTLIER_RATIO);
    if (nearMedian.length >= 2 && nearMedian.length * 4 >= prices.length) {
      byRatio = nearMedian;
    } else {
      // The median only means something when a fair share of the listings sit near it. When the sample
      // splits into groups, it can land in the gap between them and the band around it holds little or
      // nothing (found by review 2026-10-09: [1.75, 2.0, 15.12, 15.5] came back empty, so Google lost
      // its prices altogether and every Condition/Age change bought another search). So: split the
      // prices wherever they jump by more than GAP_RATIO, and trust the biggest group if it holds a
      // clear majority (real listings of one product are dense; accessories and adverts sit far off).
      // With no majority at all nothing is thrown away: neither group can be told from the junk.
      const main = largestCluster(sorted);
      byRatio = main.length * 2 > prices.length ? main : prices;
    }
  }

  if (byRatio.length < 4) return byRatio;

  // With 4+ survivors, also apply the standard IQR (interquartile range) check — but never on its
  // OWN: with a small-to-medium sample the one outlier can define its own quartile boundary (found
  // live on a real Double Decker 4-pack: 3 genuine £1.75-£2.27 listings plus one £15.12 is only 4
  // prices, so the outlier became q3 and its own upper bound was drawn around itself). Computed
  // on the ratio-cleaned set so junk at either end can't widen its bounds.
  const cleaned = [...byRatio].sort((a, b) => a - b);
  const q1 = cleaned[Math.floor(cleaned.length * 0.25)];
  const q3 = cleaned[Math.floor(cleaned.length * 0.75)];
  const iqr = q3 - q1;

  const min = q1 - iqr * 1.5;
  const max = q3 + iqr * 1.5;

  return byRatio.filter((p) => p >= min && p <= max);
}
