/*
 * Portal review for TenderMatch's "Matching tenders" table. Added to TenderMatch's dashboard page only when it is
 * shown inside the Coal & Ash portal (see tendermatch.ts); TenderMatch on its own is unchanged.
 *
 * - Tabs above the table: To review / Already added / Ignored / All, with counts.
 * - A Review column: To review, Added (with the tender record), Ignored, Import failed.
 * - Click a row: it opens under itself with the tender's details and documents from the portal, Import as tender
 *   (with optional files), Ignore (reason + comment), Restore, and TenderMatch's own full details.
 *
 * Uses the page's own globals: D, $, esc, filtered, renderResults, openTender.
 */
(function () {
  if (typeof D === "undefined" || !document.getElementById("resTable")) return;
  var API = "/api/tm-review";
  var review = { rows: {}, reasons: [] };
  var view = "review";
  var expanded = new Set();
  var details = {}; // key -> { loading, error, row, info, message, tone, ignoring }
  var baseFiltered = filtered;
  var baseOpen = openTender;

  var css = document.createElement("style");
  css.textContent = [
    ".tmr-tabs{display:flex;gap:8px;flex-wrap:wrap;margin:4px 0 12px}",
    ".tmr-tabs .btn b{font-weight:600;background:var(--chip);border-radius:99px;padding:0 7px;font-size:12px;color:#3a4256}",
    ".tmr-tabs .btn.primary b{background:rgba(255,255,255,.22);color:#fff}",
    "tr.tmr-open>td{background:#f7f9ff}",
    "tr.tmr-x>td{background:#fbfcff;padding:14px 16px 18px;border-bottom:2px solid var(--brand-soft)}",
    ".tmr-grid{display:grid;grid-template-columns:minmax(280px,.9fr) minmax(0,1.35fr);gap:18px;position:sticky;left:16px;width:var(--tmr-w,auto);box-sizing:border-box}",
    ".tmr-box{background:#fff;border:1px solid var(--line);border-radius:12px;padding:12px 14px}",
    ".tmr-box h4{margin:0 0 8px;font-size:13.5px}",
    ".tmr-fields{display:grid;grid-template-columns:minmax(120px,auto) 1fr;gap:4px 12px;font-size:12.5px;margin:0}",
    ".tmr-fields dt{color:var(--muted)} .tmr-fields dd{margin:0;overflow-wrap:anywhere}",
    /* Portal-style document menu (GeM / site watch): section labels + file chips + preview */
    ".tmr-portal-docs{display:grid;grid-template-columns:minmax(160px,.42fr) minmax(0,1fr);gap:12px;min-height:280px}",
    ".tmr-doc-menu{display:flex;flex-direction:column;gap:4px;max-height:420px;overflow:auto;padding:2px;border:1px solid var(--line);border-radius:10px;background:#f7f8fb}",
    ".tmr-doc-sec{font-size:10.5px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);padding:8px 10px 4px}",
    ".tmr-doc-item{display:flex;align-items:center;gap:8px;width:100%;text-align:left;border:0;border-left:3px solid transparent;background:transparent;padding:8px 10px;font:inherit;font-size:12.5px;font-weight:600;color:inherit;cursor:pointer;border-radius:0}",
    ".tmr-doc-item:hover{background:#fff}",
    ".tmr-doc-item.is-on{background:#fff;border-left-color:var(--brand,#2563eb);box-shadow:inset 0 0 0 1px var(--line)}",
    ".tmr-doc-ext{flex:none;min-width:36px;text-align:center;font-size:10px;font-weight:700;letter-spacing:.03em;border-radius:5px;padding:3px 5px;background:#8a8178;color:#fff}",
    ".tmr-doc-ext.pdf{background:#c2410c} .tmr-doc-ext.sheet{background:#15803d} .tmr-doc-ext.word{background:#1d4ed8} .tmr-doc-ext.zip{background:#6b7280}",
    ".tmr-doc-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
    ".tmr-doc-meta{display:block;font-size:11px;font-weight:500;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
    ".tmr-doc-view{display:flex;flex-direction:column;gap:8px;min-width:0;border:1px solid var(--line);border-radius:10px;background:#fafafa;overflow:hidden}",
    ".tmr-doc-view-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid var(--line);background:#fff;font-size:12.5px}",
    ".tmr-doc-view-head b{flex:1;min-width:120px;overflow-wrap:anywhere}",
    ".tmr-doc-frame{flex:1;width:100%;min-height:320px;height:360px;border:0;background:#e8eaef}",
    ".tmr-doc-empty{padding:28px 16px;text-align:center;font-size:13px;color:var(--muted)}",
    ".tmr-acts{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px}",
    ".tmr-msg{margin-top:10px;padding:8px 12px;border-radius:9px;font-size:13px} .tmr-msg.ok{background:var(--green-soft);color:var(--green)} .tmr-msg.bad{background:var(--red-soft);color:var(--red)}",
    ".tmr-ignore{display:grid;gap:8px;margin-top:10px} .tmr-ignore select,.tmr-ignore textarea{font:inherit;padding:7px 9px;border:1px solid var(--line);border-radius:8px;width:100%;box-sizing:border-box}",
    ".tmr-file{font-size:12.5px}",
    "@media (max-width:1100px){.tmr-grid{grid-template-columns:1fr}.tmr-portal-docs{grid-template-columns:1fr}}",
  ].join("\n");
  document.head.appendChild(css);

  function stateOf(key) {
    var row = review.rows[key];
    return row ? row.status : "NEW";
  }
  function inView(key, which) {
    var s = stateOf(key);
    if (which === "review") return s === "NEW" || s === "FAILED";
    if (which === "added") return s === "IMPORTED";
    if (which === "ignored") return s === "IGNORED";
    return true;
  }
  function pill(key) {
    var row = review.rows[key];
    var s = stateOf(key);
    if (s === "IMPORTED") return '<span class="pill ok">Added</span>' + (row && row.recordId ? '<div class="small"><a target="_top" href="/tenders/' + esc(row.tenderId) + '" onclick="event.stopPropagation()">' + esc(row.recordId) + "</a></div>" : "");
    if (s === "IGNORED") return '<span class="pill">Ignored</span>';
    if (s === "FAILED") return '<span class="pill bad">Import failed</span>';
    return '<span class="pill warn">To review</span>';
  }

  // ---- tabs ----
  var tabs = document.createElement("div");
  tabs.className = "tmr-tabs";
  var tw = document.getElementById("resTable").parentElement;
  tw.parentElement.insertBefore(tabs, tw);
  function drawTabs(list) {
    var names = [["review", "To review"], ["added", "Already added"], ["ignored", "Ignored"], ["all", "All"]];
    tabs.innerHTML = names
      .map(function (n) {
        var count = list.filter(function (t) { return inView(t.key, n[0]); }).length;
        return '<button type="button" class="btn' + (view === n[0] ? " primary" : "") + '" data-v="' + n[0] + '">' + n[1] + " <b>" + nf(count) + "</b></button>";
      })
      .join("");
  }
  tabs.addEventListener("click", function (e) {
    var b = e.target.closest("button[data-v]");
    if (!b) return;
    view = b.dataset.v;
    renderResults();
  });

  // The page's filters, then the review tab.
  filtered = function () {
    var list = baseFiltered();
    drawTabs(list);
    return list.filter(function (t) { return inView(t.key, view); });
  };

  // ---- the Review column and opened rows, after every render of the table ----
  function decorate() {
    var table = document.getElementById("resTable");
    var head = table.querySelector("thead tr");
    if (head && !head.querySelector(".tmr-h")) {
      var th = document.createElement("th");
      th.className = "tmr-h";
      th.textContent = "Review";
      head.appendChild(th);
    }
    table.querySelectorAll("tbody tr[data-k]").forEach(function (tr) {
      if (tr.querySelector(".tmr-c")) return;
      var td = document.createElement("td");
      td.className = "tmr-c small";
      td.innerHTML = pill(tr.dataset.k) + '<div class="muted small">' + (expanded.has(tr.dataset.k) ? "▾ close" : "▸ review") + "</div>";
      tr.appendChild(td);
      if (expanded.has(tr.dataset.k)) drawOpen(tr);
    });
    table.querySelectorAll("tbody td[colspan]").forEach(function (td) { td.colSpan = 9; });
  }
  var observing = false;
  var observer = new MutationObserver(function () {
    if (observing) return;
    observing = true;
    try { decorate(); } finally { observing = false; observer.takeRecords(); }
  });
  observer.observe(document.getElementById("resTable"), { childList: true, subtree: true });

  // ---- opening a row ----
  openTender = function (key) {
    if (expanded.has(key)) expanded.delete(key);
    else {
      expanded.add(key);
      if (!details[key]) load(key);
    }
    renderResults();
  };

  function drawOpen(tr) {
    var key = tr.dataset.k;
    tr.classList.add("tmr-open");
    var x = document.createElement("tr");
    x.className = "tmr-x";
    x.innerHTML = '<td colspan="9">' + body(key) + "</td>";
    // The table scrolls sideways; the panel stays the width of the visible area.
    x.style.setProperty("--tmr-w", Math.max(320, tw.clientWidth - 34) + "px");
    tr.after(x);
    wire(x, key);
  }
  function redraw(key) {
    var tr = document.querySelector('#resTable tr[data-k="' + CSS.escape(key) + '"]');
    if (!tr) return;
    var next = tr.nextElementSibling;
    if (next && next.classList.contains("tmr-x")) next.remove();
    var cell = tr.querySelector(".tmr-c");
    if (cell) cell.remove();
    decorate();
  }

  async function json(url, opts) {
    var r = await fetch(url, Object.assign({ credentials: "include" }, opts || {}));
    var text = await r.text();
    var body = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch (e) {
      throw new Error(r.status === 401 ? "Sign in to the portal again." : "The portal answered unexpectedly (" + r.status + ").");
    }
    if (!r.ok) throw new Error(body.error || "Request failed (" + r.status + ")");
    return body;
  }

  async function load(key) {
    var d = (details[key] = { loading: true });
    redraw(key);
    try {
      d.row = await json(API + "/link", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: key }) });
      review.rows[key] = d.row;
      await readDocs(d);
    } catch (e) {
      d.error = e.message;
    }
    d.loading = false;
    redraw(key);
  }

  // The tender's documents: a GeM bid's PDF and the files it links to, or the website / TenderMatch tender page.
  async function readDocs(d, refresh) {
    var row = d.row;
    d.info = null;
    d.infoError = "";
    d.gemLinks = null;
    try {
      if (row.kind === "gem") {
        var out = await json("/api/gem-bids/" + encodeURIComponent(row.id) + "/links");
        d.gemLinks = out.links || [];
      } else if (row.kind === "site") {
        d.info = await json("/api/site-tenders/" + encodeURIComponent(row.id) + "/details" + (refresh ? "?refresh=1" : ""));
      }
    } catch (e) {
      d.infoError = e.message;
    }
  }

  function tenderOf(key) {
    return D.tenders.find(function (t) { return t.key === key; }) || {};
  }

  function docExt(it) {
    var raw = String(it.ext || it.description || it.name || it.href || "").toLowerCase();
    var m = raw.match(/\b(pdf|docx?|xlsx?|xls|zip|rar|csv|pptx?)\b/);
    if (m) return m[1].replace("docx", "doc").replace("xlsx", "xls").replace("pptx", "ppt");
    if (/\.pdf(\?|$)/i.test(String(it.href || ""))) return "pdf";
    return "file";
  }
  function docTone(ext) {
    if (ext === "pdf") return "pdf";
    if (ext === "xls" || ext === "csv") return "sheet";
    if (ext === "doc") return "word";
    if (ext === "zip" || ext === "rar") return "zip";
    return "";
  }
  function docLabel(ext) {
    return (ext || "FILE").toUpperCase();
  }
  function isPdfDoc(it) {
    return docExt(it) === "pdf";
  }
  function docMenuHtml(docs, selected) {
    var html = '<nav class="tmr-doc-menu" aria-label="Tender documents">';
    var last = "";
    docs.forEach(function (doc, i) {
      if (doc.section && doc.section !== last) {
        last = doc.section;
        html += '<div class="tmr-doc-sec">' + esc(doc.section) + "</div>";
      }
      var it = doc.item || {};
      var ext = docExt(it);
      var name = it.name || it.description || "Document";
      var meta = [it.description && it.description !== it.name ? it.description : "", it.sizeKb ? it.sizeKb + " KB" : ""].filter(Boolean).join(" · ");
      html +=
        '<button type="button" role="listitem" class="tmr-doc-item' +
        (i === selected ? " is-on" : "") +
        '" data-doc="' +
        i +
        '" title="' +
        esc(name) +
        '"><span class="tmr-doc-ext ' +
        docTone(ext) +
        '">' +
        esc(docLabel(ext)) +
        '</span><span class="tmr-doc-name">' +
        esc(name) +
        (meta ? '<span class="tmr-doc-meta">' + esc(meta) + "</span>" : "") +
        "</span></button>";
    });
    return html + "</nav>";
  }
  function docViewHtml(docs, selected, portalUrl) {
    var doc = docs[selected];
    if (!doc) return '<div class="tmr-doc-view"><div class="tmr-doc-empty">Select a document from the menu.</div></div>';
    var it = doc.item || {};
    var name = it.name || it.description || "Document";
    var href = it.href || "";
    var pdf = isPdfDoc(it) && href;
    var head =
      '<div class="tmr-doc-view-head"><b>' +
      esc(name) +
      "</b>" +
      (href
        ? '<a class="btn" href="' + esc(href) + (it.own && !pdf ? "?download=1" : "") + '" target="_blank" rel="noopener">' + (pdf ? "Open ↗" : "Download ↓") + "</a>"
        : portalUrl
          ? '<a class="btn" href="' + esc(portalUrl) + '" target="_blank" rel="noopener">Open on portal ↗</a>'
          : "") +
      "</div>";
    if (pdf) {
      return '<div class="tmr-doc-view">' + head + '<iframe class="tmr-doc-frame" title="' + esc(name) + '" src="' + esc(href) + '"></iframe></div>';
    }
    if (href) {
      return (
        '<div class="tmr-doc-view">' +
        head +
        '<div class="tmr-doc-empty">This file downloads from the portal menu. Use <b>Download</b> above, or open the portal for the full document list.</div></div>'
      );
    }
    return (
      '<div class="tmr-doc-view">' +
      head +
      '<div class="tmr-doc-empty">This file needs the portal security code. Open the portal, download it there, then add it with Import as tender.</div></div>'
    );
  }

  function body(key) {
    var d = details[key] || {};
    var t = tenderOf(key);
    if (d.loading) return '<span class="muted">Reading the tender from the portal…</span>';
    if (d.error) return '<div class="tmr-msg bad">' + esc(d.error) + '</div><div class="tmr-acts"><button class="btn" data-a="retry">Try again</button><button class="btn" data-a="tm">TenderMatch details</button></div>';
    var row = d.row || review.rows[key] || {};
    var info = d.info;
    var left = "";
    var fields = (info && info.fields) || [];
    if (fields.length) {
      left += '<dl class="tmr-fields">' + fields.slice(0, 24).map(function (f) { return "<dt>" + esc(f[0]) + "</dt><dd>" + esc(f[1]) + "</dd>"; }).join("") + "</dl>";
    } else {
      left +=
        '<dl class="tmr-fields">' +
        [["Tender ID", t.tender_id], ["Reference no.", t.reference_no], ["Organisation", t.organization], ["Amount", t.amountCrore != null ? cr(t) : "Not published"], ["Closing", t.closing_date], ["Heading / keyword", [t.category, t.keyword].filter(Boolean).join(" · ")], ["Website", t.portal]]
          .filter(function (f) { return f[1]; })
          .map(function (f) { return "<dt>" + esc(f[0]) + "</dt><dd>" + esc(f[1]) + "</dd>"; })
          .join("") +
        "</dl>";
    }
    if (d.infoError) left += '<div class="small muted" style="margin-top:8px">' + (row.kind === "gem" ? "GeM linked documents could not be read: " : "Portal page could not be read: ") + esc(d.infoError) + "</div>";
    else if (info && info.note) left += '<div class="small muted" style="margin-top:8px">' + esc(info.note) + "</div>";

    var docs = [];
    if (row.kind === "gem") {
      var base = "/api/gem-bids/" + encodeURIComponent(row.id);
      docs.push({ section: "GeM bid", item: { name: "Bid document" + (row.bidNumber ? " – " + row.bidNumber : ""), description: "PDF from GeM", href: base + "/document", own: true, ext: "pdf" } });
      (d.gemLinks || []).forEach(function (link, i) {
        docs.push({ section: "Linked in the bid", item: { name: link.label, description: (link.ext || "").toUpperCase(), href: base + "/linked/" + i, own: true, ext: link.ext || "" } });
      });
    }
    ((info && info.documents) || []).forEach(function (sec) { (sec.items || []).forEach(function (it) { docs.push({ section: sec.section, item: it }); }); });
    var portalUrl = (info && info.portalUrl) || t.link || t.portal_url || "";
    d.docs = docs;
    if (d.docIndex == null || d.docIndex >= docs.length) d.docIndex = docs.length ? 0 : -1;
    var right = "<h4>Documents" + (docs.length ? " (" + docs.length + ")" : "") + "</h4>";
    if (docs.length) {
      right += '<div class="tmr-portal-docs">' + docMenuHtml(docs, d.docIndex) + docViewHtml(docs, d.docIndex, portalUrl) + "</div>";
      if (docs.some(function (doc) { return !doc.item.href; })) {
        right += '<div class="small muted" style="margin-top:6px">Some files open on the portal after its security code. Download them there, then add them below with Import as tender.</div>';
      }
    } else {
      right += '<div class="small muted">' + (row.kind === "tender" ? "This tender is already in the register; its documents are on the tender record." : d.infoError ? "Documents could not be read. Open the tender to download them, then add them below." : "No documents were found on the tender page. Open the tender to download them, then add them below.") + "</div>";
    }
    right += '<div class="tmr-acts">' + (portalUrl ? '<a class="btn" href="' + esc(portalUrl) + '" target="_blank" rel="noopener">Open on portal ↗</a>' : "") + (t.link && t.link !== portalUrl ? '<a class="btn" href="' + esc(t.link) + '" target="_blank" rel="noopener">Open tender ↗</a>' : "") + "</div>";

    var s = stateOf(key);
    var acts = '<div class="tmr-acts">';
    if (s === "IMPORTED") {
      acts += '<span class="pill ok">Already added</span>' + (row.recordId ? ' <a class="btn primary" target="_top" href="/tenders/' + esc(row.tenderId) + '">Open ' + esc(row.recordId) + " ↗</a>" : "");
      if (row.kind !== "tender") acts += '<label class="tmr-file">Add documents <input type="file" multiple data-f></label><button class="btn" data-a="import">Add to tender</button>';
    } else if (s === "IGNORED") {
      acts += '<span class="pill">Ignored</span> <span class="small">' + esc(row.ignoreReason || "") + (row.ignoreComment ? " – " + esc(row.ignoreComment) : "") + (row.ignoredBy ? ' <span class="muted">· ' + esc(row.ignoredBy) + "</span>" : "") + "</span>";
      acts += '<button class="btn" data-a="restore">Restore to review</button>';
    } else {
      acts += '<label class="tmr-file">Tender files (optional) <input type="file" multiple data-f></label>';
      acts += '<button class="btn primary" data-a="import">Import as tender</button><button class="btn" data-a="ignore">Ignore</button>';
    }
    acts += '<button class="btn" data-a="tm">TenderMatch details</button><button class="btn" data-a="refresh">Read portal again</button></div>';
    if (s === "FAILED" && row.note) acts += '<div class="tmr-msg bad">Last import failed: ' + esc(row.note) + "</div>";
    if (d.ignoring) {
      acts +=
        '<div class="tmr-ignore"><select data-reason><option value="">Choose a reason</option>' +
        review.reasons.map(function (r) { return "<option>" + esc(r) + "</option>"; }).join("") +
        '</select><textarea data-comment rows="2" placeholder="Why it is ignored (required)"></textarea><div class="tmr-acts" style="margin:0"><button class="btn primary" data-a="ignore-save">Ignore tender</button><button class="btn" data-a="ignore-cancel">Cancel</button></div></div>';
    }
    if (d.message) acts += '<div class="tmr-msg ' + (d.tone || "ok") + '">' + d.message + "</div>";

    return '<div class="tmr-grid"><div class="tmr-box"><h4>Tender details</h4>' + left + acts + '</div><div class="tmr-box">' + right + "</div></div>";
  }

  function wire(x, key) {
    x.addEventListener("click", function (e) { e.stopPropagation(); });
    x.querySelectorAll("[data-a]").forEach(function (b) {
      b.addEventListener("click", function () { act(key, b.dataset.a, x, b); });
    });
    x.querySelectorAll("[data-doc]").forEach(function (b) {
      b.addEventListener("click", function () {
        var d = details[key] || (details[key] = {});
        var next = Number(b.dataset.doc);
        if (!Number.isFinite(next) || next === d.docIndex) return;
        d.docIndex = next;
        redraw(key);
      });
    });
  }

  async function action(row, fields, files) {
    if (row.kind === "tender") throw new Error("This tender is already in the register.");
    var gem = row.kind === "gem";
    fields[gem ? "bidId" : "siteTenderId"] = row.id;
    var form = new FormData();
    Object.keys(fields).forEach(function (k) { form.append(k, fields[k]); });
    (files || []).forEach(function (f) { form.append("files", f); });
    var r = await fetch(gem ? "/api/actions/gem" : "/api/actions/site-watch", { method: "POST", credentials: "include", body: form });
    var out = await r.json().catch(function () { return {}; });
    if (!r.ok || out.error) throw new Error(out.error || "The action could not be completed.");
    return out;
  }

  async function act(key, what, x, button) {
    var d = details[key] || (details[key] = {});
    var row = d.row || review.rows[key];
    if (what === "tm") return baseOpen(key);
    if (what === "retry" || what === "refresh") {
      if (what === "refresh" && row) {
        d.row = row;
        d.loading = true;
        redraw(key);
        await readDocs(d, true);
        d.loading = false;
        return redraw(key);
      }
      return load(key);
    }
    if (what === "ignore") { d.ignoring = true; d.message = ""; return redraw(key); }
    if (what === "ignore-cancel") { d.ignoring = false; return redraw(key); }
    if (!row) return;
    button.disabled = true;
    var old = button.textContent;
    button.textContent = "Working…";
    try {
      var out;
      if (what === "import") {
        var input = x.querySelector("[data-f]");
        out = await action(row, { intent: "import" }, input ? Array.prototype.slice.call(input.files) : []);
      } else if (what === "ignore-save") {
        out = await action(row, { intent: "ignore", ignoreReason: x.querySelector("[data-reason]").value, ignoreComment: x.querySelector("[data-comment]").value });
        d.ignoring = false;
      } else if (what === "restore") {
        out = await action(row, { intent: "restore" });
      }
      d.message = esc(out.ok || "Done.") + (out.tenderId ? ' <a target="_top" href="/tenders/' + esc(out.tenderId) + '">Open the tender ↗</a>' : "");
      d.tone = "ok";
      await refreshStatus();
      d.row = review.rows[key] || d.row;
    } catch (e) {
      d.message = esc(e.message);
      d.tone = "bad";
      button.disabled = false;
      button.textContent = old;
    }
    renderResults();
  }

  async function refreshStatus() {
    try {
      var out = await json(API + "/status");
      review.rows = out.rows || {};
      review.reasons = out.reasons || review.reasons;
    } catch (e) {
      console.warn("Portal review status", e);
    }
  }

  refreshStatus().then(function () { if (D) renderResults(); });
  // Keep the Review column current when others import or ignore tenders.
  setInterval(function () { refreshStatus().then(function () { if (D && !document.querySelector(".tmr-ignore")) renderResults(); }); }, 60000);
})();
