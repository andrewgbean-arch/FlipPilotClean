import { Router, type NextFunction, type Request, type Response } from "express";
import { estimateVehiclePrice, type VehicleCondition } from "../vehicle-pricing/estimateVehiclePrice";
import { paidLookupBudget } from "../middleware/dailyBudget";
import { rateLimit } from "../middleware/rateLimit";

const router = Router();

const CONDITIONS = new Set<string>(["excellent", "good", "fair", "poor"]);

// A request that is plainly not a car is turned away BEFORE it counts against the day's shared budget:
// the budget counts every request that reaches it, so empty or oversized ones would use it up for nothing.
const MAX_NAME_LENGTH = 60;
function checkBodyFirst(req: Request, res: Response, next: NextFunction) {
  const { make, model, year } = req.body ?? {};
  if (typeof make !== "string" || !make.trim() || typeof model !== "string" || !model.trim()) {
    return res.json({ ok: false, error: "missing-fields", message: "Make and model are needed." });
  }
  if (make.length > MAX_NAME_LENGTH || model.length > MAX_NAME_LENGTH) {
    return res.json({ ok: false, error: "missing-fields", message: "That make or model is too long." });
  }
  const yearN = Number(year);
  if (!Number.isFinite(yearN) || yearN < 1950 || yearN > new Date().getFullYear() + 1) {
    return res.json({ ok: false, error: "missing-fields", message: "A valid year is needed." });
  }
  next();
}

// A count of MOT advisories or failures is never below zero (a negative one would RAISE the estimate).
const countOf = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(50, Math.max(0, Math.floor(n))) : 0;
};

router.post("/vehicle-price", rateLimit(20), checkBodyFirst, paidLookupBudget, async (req, res) => {
  try {
    const { make, model, year, mileage, condition, motAdvisoryCount, motFailureCount } = req.body ?? {};

    if (typeof make !== "string" || !make.trim() || typeof model !== "string" || !model.trim()) {
      return res.json({ ok: false, error: "missing-fields", message: "Make and model are needed." });
    }
    const yearN = Number(year);
    if (!Number.isFinite(yearN) || yearN < 1950 || yearN > new Date().getFullYear() + 1) {
      return res.json({ ok: false, error: "missing-fields", message: "A valid year is needed." });
    }

    const result = await estimateVehiclePrice({
      make: make.trim(),
      model: model.trim(),
      year: yearN,
      // Unknown mileage stays unknown: Number(null) is 0, which would price the car as brand new (+20%).
      mileage: mileage === null || mileage === undefined || mileage === "" ? null : Number.isFinite(Number(mileage)) ? Number(mileage) : null,
      condition: (typeof condition === "string" && CONDITIONS.has(condition) ? condition : "good") as VehicleCondition,
      motAdvisoryCount: countOf(motAdvisoryCount),
      motFailureCount: countOf(motFailureCount),
    });

    res.json(result);
  } catch (err: any) {
    console.log("VEHICLE PRICE ERROR:", err?.message || err);
    res.json({ ok: false, error: "server-error", message: "Something went wrong. Please try again." });
  }
});

export default router;
