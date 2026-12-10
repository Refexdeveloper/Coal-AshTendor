/** Normalize portal / GeM ids for comparison. */
export const normId = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
export const normText = (value: string) => value.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * Stable keys for a search listing so "1 GEM/… Supply of Coal" and "2 GEM/… Supply of Coal"
 * (same GeM / portal id under another AI key) are treated as one. Used to stop Ignore / Import
 * from coming back as a new To review row.
 *
 * When a GEM bid number is present, only that (plus portal/ref ids) is used — two different
 * GeM bids with similar titles stay separate.
 */
export function listingFingerprints(title: string, refNo = "", portalId = ""): string[] {
  const keys: string[] = [];
  const blob = `${title} ${refNo} ${portalId}`;
  // GeM bids and reverse auctions: GEM/2026/B/… and GEM/2026/R/…
  const gem = blob.toLowerCase().match(/gem\/\d{4}\/[a-z]\/\d+/);
  if (gem) keys.push(`gem:${gem[0]}`);
  const id = normId(portalId);
  if (id.length >= 6) keys.push(`id:${id}`);
  const ref = normId(refNo);
  if (ref.length >= 6) keys.push(`ref:${ref}`);
  // Title body only when there is no GEM id (else near-identical GeM titles would wrongly merge).
  if (!gem) {
    const stripped = normText(title)
      .replace(/^\(?\d{1,3}\)?[.):\-]\s*/, "")
      .replace(/^(item|sl|s\.?\s*no\.?|tender)\s*\d+\s*/i, "")
      .replace(/\s+/g, " ")
      .trim();
    if (stripped) keys.push(`title:${stripped}`);
  }
  return keys;
}

/** Primary fingerprint (first key), or "" when nothing usable. */
export function listingFingerprint(title: string, refNo = "", portalId = "") {
  return listingFingerprints(title, refNo, portalId)[0] || "";
}

/** True when two listings share any fingerprint key. */
export function sameListing(
  a: { title: string; refNo?: string; portalId?: string },
  b: { title: string; refNo?: string; portalId?: string },
) {
  const left = new Set(listingFingerprints(a.title, a.refNo || "", a.portalId || ""));
  if (!left.size) return false;
  return listingFingerprints(b.title, b.refNo || "", b.portalId || "").some((key) => left.has(key));
}
