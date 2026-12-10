import { apiUrl } from "@client/api/client";

/**
 * AI tender dashboard inside Coal & Ash: TenderMatch UI (matching tenders + scraper console) served from this
 * server under /api/tendermatch — embedded in-process, not a separate localhost service.
 */
export default function AiDashboardPage() {
  return (
    <section className="tm-frame">
      <iframe title="AI tender dashboard" src={apiUrl("/tendermatch/dashboard.html")} />
    </section>
  );
}
