# AI Tender Scraper

Runs automatically after every website search pass ("Re-run search" on Portals, and the scheduled pass).
Its results go into the same search results table, so they show on the Portals page with no UI change:
the Coal / Ash split comes from the AI, and the keyword column reads `AI: <reason>`.

What it does
1. Titles the keyword search read but no keyword matched → OpenAI picks the coal / ash ones.
2. Websites with no readable list ("check by hand") → OpenAI reads the tender page and lists open coal / ash tenders.

No duplicates, no re-adding
- A tender already in the results (new, approved, ignored, excluded, failed) is never added again.
- Every title / page the AI has read is stored in `AiCheckedTender`, so it is never sent (or paid for) twice.
  A company page is read again only when its text changes.
- Exclude words and closed tenders are skipped.

Setup: set `OPENAI_API_KEY` in `server/.env` (and on Cloud Run). Optional `AI_TENDER_MODEL`, `AI_TENDER_SCRAPER=off`.
Files: `ai.ts` (the two OpenAI calls), `index.ts` (the pass).
