// Run with: npx tsx market-backend/checks/pricingAudit2026-11-28.check.ts (from the backend folder).
// Pins the pricing fixes from the 28 Nov 2026 audit. Nothing real is called.
import "./tempDataDir";
import { dropBookCategory, isBulkListing, isInBookCategory, isNotTheItem, listingUnits, priceForPack, statesItsOwnSize } from "../bulkListingFilter";
import { parseListedPrice, parseAiPriceReply } from "../fetchMarketData";
import { NOT_COMPARABLE } from "../../vehicle-pricing/estimateVehiclePrice";

let fail = 0;
const eq = (label: string, got: unknown, want: unknown) => {
  if (got !== want) { fail++; console.log("FAIL", label, "got", got, "want", want); }
};

// A size over 2 L / 2 kg is normal for these, so their own listings are not "bulk" containers
for (const [query, title] of [
  ["Ninja AF300UK Air Fryer", "Ninja AF300UK 5.2L Air Fryer"],
  ["Instant Pot Duo Pressure Cooker", "Instant Pot Duo 5.7L Pressure Cooker"],
  ["Meaco Dehumidifier", "Meaco 20L Dehumidifier"],
  ["KitchenAid Artisan Stand Mixer", "KitchenAid Artisan 4.8L Stand Mixer"],
  ["Dyson V8 Absolute Vacuum", "Dyson V8 Absolute Vacuum 2.6kg"],
] as const) {
  eq(`${query}: recognised as stating its own size`, statesItsOwnSize(query), true);
  eq(`${title}: kept for that search`, isBulkListing(title, null, null, statesItsOwnSize(query)), false);
}
eq("still dropped for a grocery", isBulkListing("Fairy Washing Up Liquid 5L", null, null, statesItsOwnSize("Fairy Washing Up Liquid")), true);
eq("a wholesale job lot of air fryers is still bulk", isBulkListing("Job Lot of 5 Air Fryers Wholesale", null, null, statesItsOwnSize("Ninja Air Fryer")), true);

// Thousands commas in a count
eq("Total 1,200 Lozenges", listingUnits("Nicorette Lozenges Total 1,200 Lozenges"), 1200);
eq("1,000 Tablets", listingUnits("Vitamin C 1,000 Tablets"), 1000);
eq("1,200 listing against a scan of 20 is bulk, not priced as one", priceForPack("Nicorette Lozenges Total 1,200 Lozenges", 60, 20), null);
eq("plain 80 lozenges unchanged", listingUnits("Nicorette 80 Lozenges"), 80);

// A price text with two amounts is no price
eq("range", Number.isNaN(parseListedPrice("£12 – £20")), true);
eq("was price", Number.isNaN(parseListedPrice("£12.50 was £20")), true);
eq("thousands comma still one price", parseListedPrice("£1,299.99"), 1299.99);
eq("plain price", parseListedPrice("£24.99"), 24.99);

// AI prices that are not real amounts
const ai = (s: string) => parseAiPriceReply(s) as any;
const negative = ai('{"newPrice":-20,"usedMin":-5,"usedMax":10}');
eq("negative new price is no price", negative?.newPrice ?? null, null);
eq("negative used minimum is no price", negative?.usedMin ?? null, null);
eq("a real price still reads", ai('{"newPrice":1,"usedMin":0.5,"usedMax":2}')?.newPrice, 1);

// Vehicles: modern written-off categories (Cat S, Cat N) are not comparables either
for (const t of ["VW Golf 2.0 TDI Cat S Repaired", "Ford Fiesta CAT N 2016", "Audi A3 Category S", "Golf Cat D"]) eq(t + " excluded", NOT_COMPARABLE.test(t), true);
for (const t of ["VW Golf 2.0 TDI GTD 2016", "Ford Fiesta Titanium 1.0", "Cat 5 cable car lead"]) eq(t + " kept", NOT_COMPARABLE.test(t), false);

// A book about the item is not the item (found live on eBay UK: cookbooks were 4 of 15 Instant Pot listings)
const IP = "Instant Pot Duo Pressure Cooker";
for (const t of ["The UK Instant Pot Duo Electric Pressure Cooker Cookbook For Beginners", "Instant Pot Cookbook Lot Pressure Cooker Recipes Instant Pot Obsession 2 Books", "Instant Pot Recipe Book Duo 60"]) eq(t.slice(0, 40) + " is a book", isNotTheItem(t, IP), true);
for (const t of ["Thermomix TM6 with cookbook", "Instant Pot Duo 5.7L incl. recipe book", "Instant Pot Duo 5.7L & cookbook", "Instant Pot Duo 5.7L Pressure Cooker", "Kindle Paperwhite 8GB", "Dell Notebook Laptop"]) eq(t + " is kept", isNotTheItem(t, IP), false);
eq("a scan for a cookbook keeps cookbooks", isNotTheItem("Jamie Oliver 5 Ingredients Cookbook", "Jamie Oliver Cookbook"), false);
// Parts named by what they are
eq("thermistor only is a part", isNotTheItem("Instant Pot Duo Nova 7-in-1 Multicooker 5.7L Thermistor Only", IP), true);
eq("thermal fuse only is a part", isNotTheItem("Instant Pot Duo Nova Multicooker / Power Socket And Thermal Fuse Only", IP), true);

// eBay's own category 267 (Books, Comics & Magazines) catches books in any language
const book = { title: "Das XXL Philips Airfryer Rezeptbuch", categories: [{ categoryId: "261186", categoryName: "Bücher" }, { categoryId: "267", categoryName: "Bücher & Zeitschriften" }] };
const fryer = { title: "Philips Airfryer XXL HD9650", categories: [{ categoryId: "185033", categoryName: "Fryers" }] };
eq("a book is in the book category", isInBookCategory(book), true);
eq("a fryer is not", isInBookCategory(fryer), false);
eq("a listing with no categories is not", isInBookCategory({ title: "x" }), false);
eq("books are dropped when they are a minority of a non-book search", dropBookCategory("Philips Airfryer XXL", [book, fryer, fryer, fryer]), true);
eq("...but not when most of what came back is books (a search for a book)", dropBookCategory("Harry Potter and the Philosopher's Stone", [book, book, book, fryer]), false);
eq("...nor when the search says it is for a book", dropBookCategory("Philips Airfryer Cookbook", [book, fryer, fryer, fryer]), false);
eq("nothing to drop when there are no books", dropBookCategory("Philips Airfryer XXL", [fryer, fryer]), false);
eq("no results is not an error", dropBookCategory("x", []), false);

console.log(fail ? fail + " FAILED" : "ALL PASS");
process.exit(fail ? 1 : 0);
