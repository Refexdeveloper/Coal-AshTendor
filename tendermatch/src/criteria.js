/**
 * Amount criteria from the matching-criteria Excel (all values in crore).
 *   "> 10 Crore" / ">=5CR" / "above 2 cr"      -> { min: 10 }
 *   "< 50 Cr" / "upto 50 crore" / "below 50"   -> { max: 50 }
 *   "10 - 50 Cr" / "10 to 50 crore" / "between 10 and 50 Cr" -> { min: 10, max: 50 }
 *   "50 Lakh"                                  -> { min: 0.5 }   (bare value = minimum, as before)
 */
const NUM = String.raw`(\d+(?:\.\d+)?)\s*(crores?|cr\b|lakhs?|lacs?|l\b|rs\.?|inr|₹)?`;

function toCrore(n, unit) {
  const v = parseFloat(n);
  if (!Number.isFinite(v)) return null;
  if (unit && /^l/i.test(unit)) return v / 100;
  if (unit && /^(rs|inr|₹)/i.test(unit)) return v / 1e7;
  return v;
}

/** Text or number cell -> { min, max } (either may be null). Returns null when nothing usable. */
function parseAmountRange(input) {
  if (input == null || input === "") return null;
  if (typeof input === "number") return { min: input, max: null };
  const s = String(input).replace(/,/g, "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!s) return null;
  const nums = [...s.matchAll(new RegExp(NUM, "gi"))];
  if (!nums.length) return null;
  // Unit written once for a range ("10-50 Cr") applies to both numbers
  const unitOf = (m) => m[2] || (nums[nums.length - 1] && nums[nums.length - 1][2]) || null;
  const rupees = /(?:rs\.?|inr|₹)\s*\d/.test(s) && !/(cr\b|crore|lakh|lac)/.test(s); // "Rs 50000000"
  const vals = nums.map((m) => (rupees ? parseFloat(m[1]) / 1e7 : toCrore(m[1], unitOf(m)))).filter((v) => v != null);
  if (vals.length >= 2 && /(-|–|to|and|between)/.test(s)) {
    const [a, b] = vals;
    return { min: Math.min(a, b), max: Math.max(a, b) };
  }
  const v = vals[0];
  if (/(<|below|less|upto|up to|under|max|not exceed)/.test(s)) return { min: null, max: v };
  return { min: v, max: null };
}

/**
 * Amount check for one tender.
 *   "Qualified"         – amount inside [min, max]
 *   "Below threshold"   – amount < min
 *   "Above range"       – amount > max
 *   "Amount not found"  – portal did not publish a value (never assumed)
 */
function amountStatus(amountCrore, minCrore, maxCrore) {
  if (amountCrore == null || !Number.isFinite(Number(amountCrore))) return "Amount not found";
  const a = Number(amountCrore);
  if (minCrore != null && a < Number(minCrore)) return "Below threshold";
  if (maxCrore != null && Number(maxCrore) > 0 && a > Number(maxCrore)) return "Above range";
  return "Qualified";
}

const rangeLabel = (min, max) =>
  min && max ? `₹${min}–${max} Cr` : max ? `≤ ₹${max} Cr` : min ? `≥ ₹${min} Cr` : "any amount";

module.exports = { parseAmountRange, amountStatus, rangeLabel };
