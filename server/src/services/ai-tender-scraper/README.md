# AI Tender Scraper

Runs inside every "Search all sites" / scheduled website pass (awaited so the pass covers the full master list).
Keyword-readable sites (NIC/PAGE) are scanned first; then every MANUAL site is AI-read. Results go into the same
search results table: Coal / Ash from the AI, keyword column `AI: <reason>`, amount when known or “Value not given”.

What it does
1. Titles the keyword search read but no keyword matched → OpenAI picks the coal / ash ones.
2. Every MANUAL website on the master list (~100+ of ~147) → OpenAI reads the tender page (like Ai Tender Scraper),
   keeps open coal / ash tenders, applies the heading amount threshold, and stores `tenderValue` when known.
   When the amount is not on the page, Portals shows **Value not given** (same as Ai Tender Scraper’s “Amount not found”).

No duplicates, no re-adding
- A tender already in the results (new, approved, ignored, excluded, failed) is never added again.
- Every title / page the AI has read is stored in `AiCheckedTender`, so it is never sent (or paid for) twice.
  A company page is read again only when its text changes.
- Exclude words and closed tenders are skipped.

Setup: OpenAI key is set manually in `ai.ts` (not from env), so live and local both run without Cloud Run env vars.
Optional emergency stop: `AI_TENDER_SCRAPER=off`.
Files: `ai.ts` (the two OpenAI calls), `index.ts` (the pass).
