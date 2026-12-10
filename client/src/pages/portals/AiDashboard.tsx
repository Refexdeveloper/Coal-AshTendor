import { apiUrl } from "@client/api/client";

/**
 * The AI tender scraper (TenderMatch) inside the portal: its own dashboard, Coal & Ash tender list and scraper
 * console, passed through this server under /api/tendermatch so it looks and works exactly as it does on its own.
 */
export default function AiDashboardPage() {
  return (
    <section className="tm-frame">
      <iframe title="AI tender dashboard" src={apiUrl("/tendermatch/dashboard.html")} />
    </section>
  );
}
