/** Checks the AI tender scraper's OpenAI key and both AI calls: npx tsx scripts/test-ai-tender-scraper.ts */
import { aiConfigured, AI_MODEL, classifyTitles } from "../src/services/ai-tender-scraper/ai";

(async () => {
  if (!aiConfigured()) {
    console.log("No OPENAI_API_KEY: paste it into server/src/services/ai-tender-scraper/.env");
    process.exit(1);
  }
  console.log(`Model: ${AI_MODEL}`);
  const titles = [
    { title: "Lifting and transportation of pond ash from ash dyke to NHAI road project", organisation: "NTPC Ltd" },
    { title: "Supply of spares for coal handling plant conveyor gearbox", organisation: "MAHAGENCO" },
    { title: "Hiring of tippers for transportation of coal from Ashok OCP siding to railway siding", organisation: "CCL" },
    { title: "Annual maintenance of air conditioners at Ashok OCP office", organisation: "CCL" },
    { title: "Disposal of dry fly ash through bulkers to cement plants", organisation: "RRVUNL" },
    { title: "Construction of staff quarters at colony", organisation: "NLC India" },
  ];
  const verdicts = await classifyTitles("Coal transportation: coal transportation\nFly ash: fly ash", titles);
  for (const [index, item] of titles.entries()) {
    const verdict = verdicts.find((entry) => entry.i === index);
    console.log(`${verdict ? `ADD  ${verdict.line.padEnd(4)}` : "skip     "} ${item.title}${verdict ? `  (${verdict.reason})` : ""}`);
  }
  process.exit(0);
})().catch((error) => {
  console.error("Failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
