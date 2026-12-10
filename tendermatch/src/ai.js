const OpenAI = require("openai");
const cfg = require("./config");

let client = null;
function getClient() {
  if (!cfg.openaiKey) {
    throw new Error("OPENAI_API_KEY is missing. Set it on the server or in tendermatch/.env.");
  }
  return (client ??= new OpenAI({ apiKey: cfg.openaiKey }));
}

async function askJSON(system, user) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await getClient().chat.completions.create({
        model: cfg.model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
      });
      return JSON.parse(r.choices[0].message.content || "{}");
    } catch (e) {
      if (attempt === 2) throw e;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}

const SYSTEM_CLASSIFY = `You screen Indian government tender/auction portal snippets for a coal, ash and logistics company.
For each snippet decide if it is an actual tender / NIT / auction / RFQ / EOI notice (not a menu item, help text, news or generic page link)
AND if its work genuinely belongs to one of the given headings (coal transportation, coal handling, crushing, railway/RCR, OB removal/mining,
coal supply, fly ash/pond ash/bottom ash work or sale, ash handling plant O&M).
The MAIN scope of work must itself be moving/handling/loading/crushing/supplying/selling coal or ash, mining/OB removal, or operating/maintaining AHP/CHP plants.
Be strict: when in doubt, relevant=false. A keyword appearing in the text is NOT enough.
NOT relevant: construction/repair/widening/spraying of roads (even "coal transportation road"), civil/building works, using fly ash bricks
or fly ash as construction material, ventilation stoppings, electrical/pump/vehicle repair, consultancy, security, housekeeping,
supply of spare parts / belts / equipment / chemicals for coal mills, CHP or AHP (only O&M or operation contracts count), testing / sampling /
inspection / third-party agencies, surveys, studies, hiring of cars or staff, results/award notices, corrigenda without the tender itself.
Give "relevance" 0-100 = how sure you are this tender's main work is one of the headings (90+ clear match, below 70 = doubtful).
Extract the tender value. Indian formats: "Rs. 12,34,56,789" = INR; "5.2 Cr"/"crore" x 1e7; "lakh" x 1e5. If only EMD is given, do NOT use it as value (put it in emd_inr).
Reply JSON: {"results":[{"id":number,"relevant":boolean,"relevance":number,"heading":string|null,"matched_keyword":string|null,"title":string,"reference_no":string|null,
"organization":string|null,"amount_inr":number|null,"amount_text":string|null,"emd_inr":number|null,"closing_date":string|null,"published_date":string|null,"location":string|null,"state":string|null,"reason":string}]}
"published_date" = e-Published / bid start / NIT date if shown. "state" = Indian state of the work site or organisation if you can tell.`;

/** candidates: [{id, text, link, hints:[keyword...]}] */
async function classifyCandidates(site, candidates, headings) {
  const out = [];
  for (let i = 0; i < candidates.length; i += 20) {
    const batch = candidates.slice(i, i + 20);
    const user = `Portal: ${site.name} (${site.url})
Headings with value range: ${headings.map((h) => `${h.heading} (${h.maxCrore ? `${h.minCrore || 0}-${h.maxCrore}` : `> ${h.minCrore}`} Cr)`).join("; ")}
Snippets:
${batch.map((c) => `#${c.id} [keyword hits: ${c.hints.join(", ")}] ${c.text.slice(0, 900)}`).join("\n")}`;
    const res = await askJSON(SYSTEM_CLASSIFY, user);
    out.push(...(res.results || []));
  }
  return out;
}

const SYSTEM_DETAIL = `Extract tender details from an Indian tender detail page. Value formats: "Rs. 12,34,56,789"; "Cr"/"crore" x 1e7; "lakh" x 1e5.
Use "Tender Value", "Estimated Cost", "ECV", "Contract Value", "Put to tender value". Never use EMD or tender fee as value.
Reply JSON: {"amount_inr":number|null,"amount_text":string|null,"emd_inr":number|null,"closing_date":string|null,"published_date":string|null,"reference_no":string|null,"organization":string|null,"location":string|null,"state":string|null,"title":string|null}`;

async function extractDetail(text) {
  return askJSON(SYSTEM_DETAIL, text);
}

const SYSTEM_VERIFY = `You check tenders for a company whose business is:
A) coal transportation (road / rail / RCR / RSR / MGR / conveyor operation), coal loading, unloading, lifting, handling at sidings, stockyards or track hoppers, coal crushing
B) overburden (OB) removal, mining / MDO contracts, surface-miner coal extraction, hiring of HEMM / tippers / pay loaders for coal or OB
C) coal supply, coal sale, coal e-auction, fuel management, washery reject transport
D) fly ash / pond ash / bottom ash: lifting, shifting, transportation (road or rake), disposal, evacuation, utilisation, and
   SALE / E-AUCTION / EOI / allotment of fly ash, pond ash or bottom ash by a power plant (the company BUYS ash – always bid=true, including extension / amendment / QR notices of such auctions)
E) operation, operation assistance, O&M or AMC/maintenance contracts of an Ash Handling Plant (AHP) or Coal Handling Plant (CHP)
For EACH tender answer bid=true when its main work belongs to A–E.
bid=false ONLY when the main work is clearly something else: supply of materials / spares / refractory / pipes / pumps / equipment,
design or modification or augmentation of a single system or component, control system / electrical / instrumentation, housekeeping or cleaning,
civil / road / building construction, road widening / repair / water spraying on roads (even "coal transportation road"),
a buyer purchasing finished products made with fly ash (cement, PPC, bricks, blocks), security / watch and ward / traffic marshal, meter or level readings,
sampling / analysis / testing / third-party inspection of coal, studies, consultancy, scheme documents or terms and conditions without a tender,
vessels / barges / pipe laying / dismantling / scrap removal, sale of overburden dust, limestone mining not involving coal, scrap sale.
If coal or ash appears only as a location or product name, bid=false.
Think about each one first, then decide. Reply JSON: {"results":[{"n":number,"why":string,"bid":boolean}]}`;

/** Second pass: returns Set of indexes (into tenders) to keep. */
async function verifyTenders(tenders) {
  const keep = new Set();
  for (let i = 0; i < tenders.length; i += 8) {
    const batch = tenders.slice(i, i + 8);
    const res = await askJSON(SYSTEM_VERIFY, batch.map((t, j) => `n=${j + 1} | ${t.title}`).join("\n"));
    for (const r of res.results || []) if (r.bid && r.n >= 1 && r.n <= batch.length) keep.add(i + r.n - 1);
  }
  return keep;
}

module.exports = { classifyCandidates, extractDetail, verifyTenders };
