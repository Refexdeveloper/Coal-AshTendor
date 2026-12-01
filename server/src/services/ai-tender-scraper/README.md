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

Setup: the OpenAI key is `OPENAI_API_KEY`, never written in code (OpenAI switches off a key pushed to GitHub).
- Live (Cloud Run): the Cloud Build trigger's substitution variable `_OPENAI_API_KEY` (Cloud Build → Triggers → edit →
  Substitution variables); `cloudbuild.yaml` passes it to the service on every deploy.
- Local: `OPENAI_API_KEY=...` in this folder's `.env` (git-ignored).
Optional: `AI_TENDER_MODEL` (default gpt-4o-mini), `AI_TENDER_SCRAPER=off` to stop it.
Files: `ai.ts` (the two OpenAI calls), `index.ts` (the pass).
