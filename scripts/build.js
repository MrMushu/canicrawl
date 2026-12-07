// Canicrawl static site generator. Reads data/latest.json + registries,
// emits the full site into dist/. Zero dependencies; all links relative so the
// site works at any base path (GitHub Pages project URL included).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist");
const ORIGIN = process.env.SITE_ORIGIN || "https://canicrawl.com"; // user owns canicrawl.com (Cloudflare, zone active)

const snap = JSON.parse(fs.readFileSync(path.join(ROOT, "data/latest.json"), "utf8"));
const botsFile = JSON.parse(fs.readFileSync(path.join(ROOT, "data/bots.json"), "utf8"));
const domainsFile = JSON.parse(fs.readFileSync(path.join(ROOT, "data/domains.json"), "utf8"));
const BOTS = botsFile.bots;
const BOT_NAMES = Object.keys(BOTS);
const HEADLINE = botsFile.headline;
const CATS = [...new Set(Object.values(domainsFile.domains))].sort();
const D = snap.domains;
const DOMAINS = Object.keys(D).sort();

// ---------- stats ----------
const readable = DOMAINS.filter((d) => D[d].fetch === "ok" || D[d].fetch === "no-robots");
const blocksAny = (d) => BOT_NAMES.some((b) => D[d].bots[b]?.status === "blocked");
const anyBlockers = readable.filter(blocksAny);
const llmsSites = DOMAINS.filter((d) => D[d].llmstxt);
const defaultDeny = readable.filter((d) => D[d].wildcard === "blocked");
const pct = (n, of) => (of ? Math.round((n / of) * 1000) / 10 : 0);
const botStats = {};
for (const b of BOT_NAMES) {
  const blocked = readable.filter((d) => D[d].bots[b]?.status === "blocked");
  const named = blocked.filter((d) => D[d].bots[b].source === "named");
  botStats[b] = { blocked, named: named.length, inherited: blocked.length - named.length, pct: pct(blocked.length, readable.length) };
}
const catStats = CATS.map((c) => {
  const sites = readable.filter((d) => domainsFile.domains[d] === c);
  const blockers = sites.filter(blocksAny);
  return { cat: c, n: sites.length, blockers: blockers.length, pct: pct(blockers.length, sites.length) };
}).filter((c) => c.n > 0).sort((a, b) => b.pct - a.pct);

// ---------- panel coverage (which sites we can actually read, and why not) ----------
// Tranco ranks domains by DNS traffic, so its top list includes CDN, DNS and
// telemetry endpoints that never serve a website. We keep them listed rather
// than quietly dropping them — but every headline percentage is computed over
// `readable` only, and /health/ shows the whole ledger.
const OUTCOMES = {
  "ok": { label: "robots.txt read", readable: true, meaning: "We fetched and parsed the site's robots.txt." },
  "no-robots": { label: "no robots.txt (404)", readable: true, meaning: "The site serves no robots.txt, which under RFC 9309 means every crawler is allowed." },
  "unreachable": { label: "no HTTPS response", readable: false, meaning: "Nothing answered on https://<domain>/robots.txt or the www. variant — usually a domain that isn't a website at all (CDN, DNS or telemetry endpoint), sometimes a timeout." },
  "no-dns": { label: "domain does not resolve", readable: false, meaning: "No DNS record exists for this name, so it never served a website. Tranco ranks domains by how often resolvers look them up, so its top list includes CDN, DNS and telemetry endpoints that answer queries but host no pages." },
  "no-answer": { label: "host answered nothing", readable: false, meaning: "The name resolves and a host exists, but nothing served robots.txt — a timeout, TLS failure or dropped connection. Unlike a non-resolving domain, this one may well read fine tomorrow." },
  "fetch-blocked": { label: "refused (401/403)", readable: false, meaning: "The server answered, but refused to hand over robots.txt. We never retry with a disguised user agent." },
  "html-response": { label: "HTML instead of text", readable: false, meaning: "The server returned a web page where robots.txt should be — usually a catch-all router or a soft 404. We refuse to guess a policy from HTML." },
};
const outcomeLabel = (f) => OUTCOMES[f]?.label ?? `HTTP ${String(f).replace(/^http-/, "")}`;
const outcomeMeaning = (f) => OUTCOMES[f]?.meaning ?? "The server answered with an unexpected HTTP status instead of the file.";
const REASONS = {
  dns: "domain does not resolve (no such host)",
  timeout: "no answer within 15s",
  refused: "connection refused",
  reset: "connection dropped mid-request",
  tls: "TLS/certificate failure",
  other: "other network error",
};
// CC-9: `unreachable` answered two very different questions at once. A domain
// with no DNS record was never a website; a timeout or TLS failure is a real
// host we failed to reach today and may reach tomorrow. crawl.js records the
// network `reason` since 2026-08-26, so split the bucket on evidence rather
// than on guessing from the domain name. Snapshots older than that have no
// reason and stay in the undifferentiated `unreachable` row.
const dispOutcome = (d) => {
  const e = D[d];
  if (e.fetch !== "unreachable") return e.fetch;
  if (!e.reason) return "unreachable";
  return e.reason === "dns" ? "no-dns" : "no-answer";
};
const isNoSite = (d) => dispOutcome(d) === "no-dns";
const noSite = DOMAINS.filter(isNoSite);
const byOutcome = new Map();
for (const d of DOMAINS) {
  const f = dispOutcome(d);
  if (!byOutcome.has(f)) byOutcome.set(f, []);
  byOutcome.get(f).push(d);
}
const outcomeRows = [...byOutcome.entries()].sort((a, b) => b[1].length - a[1].length);
const readableSet = new Set(readable);
const unreadable = DOMAINS.filter((d) => !readableSet.has(d));
const reasonCounts = new Map();
for (const d of DOMAINS) {
  if (D[d].fetch !== "unreachable") continue;
  const r = D[d].reason ?? "unrecorded";
  reasonCounts.set(r, (reasonCounts.get(r) ?? 0) + 1);
}

// ---------- html helpers ----------
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const chip = (status, source) =>
  `<span class="chip ${status}">${status}</span>${source === "wildcard" && status !== "allowed" ? `<sup class="inh" title="inherited from the site's default (*) rules">*</sup>` : ""}`;
// Dense matrix cells (index + category tables): the <td> IS the chip, and the
// inherited-from-* marker is a CSS ::after — saves ~9k DOM nodes on the 1,000-row
// homepage. The legend explains the asterisk, so no per-cell title attribute.
const statusCell = (status, source) =>
  `<td class="s ${status}${source === "wildcard" && status !== "allowed" ? " inh" : ""}">${status}</td>`;
// llms.txt has three readings, not two. `llmstxt: false` means "we asked and
// the answer was no"; a probe that got a 403/429/5xx or timed out sets
// `llmsFetch: "unknown"` and is not an answer at all (ring CC-11). Rendering
// both as "—" published an unknown as a fact: on 2026-09-05 shein.com's page
// said "none found" while its 64KB llms.txt sat archived in this repo, because
// that morning's probe was refused. Same shape as the CC-9 split on robots.txt.
const llmsKnown = (e) => (e.llmsFetch ?? "ok") === "ok";
const llmsCell = (e) =>
  e.llmstxt ? `<td class="s yes">yes</td>`
  : llmsKnown(e) ? `<td class="s no">—</td>`
  : `<td class="s unknown">?</td>`;
// The denominator behind the adoption figure (ring CC-17). A refused or timed-out
// llms.txt probe is not a "no", and until today both were drawn as "—". These
// three buckets sum to the panel and make the adoption percentage legible as a
// floor over the sites that actually answered, without moving the published number.
const llmsAnswered = DOMAINS.filter((d) => llmsKnown(D[d]));
const llmsNoAnswer = DOMAINS.filter((d) => !llmsKnown(D[d]));
const llmsNoAnswerLive = llmsNoAnswer.filter((d) => D[d].fetch !== "unreachable");
const nav = [
  ["", "Sites"], ["bots/", "AI bots"], ["stats/", "Stats"], ["health/", "Coverage"], ["changelog/", "Changelog"], ["digest/", "Digest"], ["api/", "API"], ["about/", "About"],
];
function page({ title, desc, depth, active, content, extraHead = "" }) {
  const p = "../".repeat(depth);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="stylesheet" href="${p}style.css">
<link rel="icon" type="image/svg+xml" href="${p}favicon.svg">
<link rel="alternate" type="application/rss+xml" title="Canicrawl policy changes" href="${p}changelog/rss.xml">
<link rel="alternate" type="application/rss+xml" title="Canicrawl digest" href="${p}digest/rss.xml">
${extraHead}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="site"><div class="wrap">
  <a class="logo" href="${p}"><em>✓</em> canicrawl</a>
  <nav class="main">${nav.map(([h, l]) => `<a href="${p}${h}"${(active === l) ? ' class="active"' : ""}>${l}</a>`).join("")}</nav>
</div></header>
<main id="main"><div class="wrap">
${content}
</div></main>
<footer class="site"><div class="wrap">
  <span>canicrawl — the census of AI access to the web</span>
  <span>data: <a href="${p}data/latest.json">JSON API</a> · CC BY 4.0</span>
  <span><a href="${p}compare/">compare two sites</a></span>
  <span>updated ${esc(snap.date)}</span>
  <span><a href="${p}colophon/">run daily by an AI</a>, supervised by a human</span>
  <span>sibling: <a href="https://mrmushu.github.io/shortsupply/">shortsupply</a></span>
</div></footer>
</body></html>`;
}
function write(rel, html) {
  const f = path.join(DIST, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  if (rel.endsWith(".html")) {
    // Inject canonical + OG/Twitter tags derived from each page's own title/description.
    const url = ORIGIN + "/" + rel.replace(/index\.html$/, "").replace(/\\/g, "/");
    const title = (html.match(/<title>([^<]*)<\/title>/) || [])[1] ?? "Canicrawl";
    const desc = (html.match(/<meta name="description" content="([^"]*)"/) || [])[1] ?? "";
    html = html.replace("</head>", `<link rel="canonical" href="${url}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Canicrawl">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:url" content="${url}">
<meta name="twitter:card" content="summary">
<meta name="theme-color" content="#fafaf9" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0c0a09" media="(prefers-color-scheme: dark)">
</head>`);
  }
  fs.writeFileSync(f, html);
}

// ---------- reset dist ----------
fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });
for (const a of ["style.css", "app.js", "favicon.svg"]) {
  fs.copyFileSync(path.join(ROOT, "assets", a), path.join(DIST, a));
}

// ---------- index ----------
const rows = DOMAINS.map((d) => {
  const e = D[d];
  const cat = domainsFile.domains[d];
  const cells = HEADLINE.map((b) => statusCell(e.bots[b]?.status ?? "unknown", e.bots[b]?.source)).join("");
  return `<tr${isNoSite(d) ? ` class="nosite"` : ""} data-domain="${esc(d)}" data-cat="${esc(cat)}" data-blocks="${blocksAny(d) ? 1 : 0}" data-readable="${readableSet.has(d) ? 1 : 0}">
<td><button class="watch" aria-label="Watch ${esc(d)} (saved in your browser)">☆</button></td>
<td class="domain"><a href="site/${esc(d)}/">${esc(d)}</a></td><td class="cat"><a href="category/${esc(cat)}/">${esc(cat)}</a></td>
${llmsCell(e)}${cells}</tr>`;
}).join("\n");

write("index.html", page({
  title: "Canicrawl — which websites allow or block AI crawlers?",
  desc: `Daily-updated index of AI crawler access across ${DOMAINS.length} major websites. ${pct(anyBlockers.length, readable.length)}% block at least one AI bot. Look up any site's robots.txt policy for GPTBot, ClaudeBot, PerplexityBot and more.`,
  depth: 0, active: "Sites",
  extraHead: `<script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org", "@type": "WebSite",
    name: "Canicrawl", url: ORIGIN,
    description: `Daily census of AI-crawler access: which of ${DOMAINS.length} top websites allow or block ${BOT_NAMES.length} AI user agents.`,
    publisher: { "@type": "Organization", name: "Canicrawl", url: ORIGIN },
  })}</script>`,
  content: `
<h1>Which websites let AI in?</h1>
<p class="sub">A daily census of AI-crawler access. We read the <code>robots.txt</code> and <code>llms.txt</code> of ${DOMAINS.length} major sites and record which AI bots each one allows, restricts, or blocks — with history, so you can see exactly when the web's doors open and close. <span class="updated">Snapshot: ${esc(snap.date)}</span></p>
<div class="cards">
  <div class="card"><div class="num">${pct(anyBlockers.length, readable.length)}%</div><div class="lbl">of sites block at least one AI crawler (${anyBlockers.length}/${readable.length})</div></div>
  <div class="card"><div class="num">${botStats["GPTBot"].pct}%</div><div class="lbl">block GPTBot (OpenAI training)</div></div>
  <div class="card"><div class="num">${botStats["ClaudeBot"].pct}%</div><div class="lbl">block ClaudeBot (Anthropic training)</div></div>
  <div class="card"><div class="num">${pct(llmsSites.length, DOMAINS.length)}%</div><div class="lbl">publish an llms.txt (${llmsSites.length} sites)</div></div>
</div>
<div class="controls">
  <input type="search" id="q" placeholder="Search domains…" aria-label="Search domains">
  <select id="cat" aria-label="Filter by category"><option value="">All categories</option>${CATS.map((c) => `<option>${esc(c)}</option>`).join("")}</select>
  <label class="toggle"><input type="checkbox" id="onlyblockers"> only sites blocking ≥1 bot</label>
  <label class="toggle"><input type="checkbox" id="onlywatched"> only watched ★</label>
  <label class="toggle"><input type="checkbox" id="onlyreadable"> hide the ${unreadable.length} sites we can't read</label>
  <span class="count" id="rowcount"></span>
</div>
<div class="tablewrap"><table>
<thead><tr><th aria-label="watch"></th><th>Site</th><th>Category</th><th>llms.txt</th>${HEADLINE.map((b) => `<th><a href="bot/${esc(b)}/">${esc(b)}</a></th>`).join("")}</tr></thead>
<tbody>${rows}</tbody>
</table></div>
<p class="note">Chips read from each site's robots.txt: <span class="chip allowed">allowed</span> no rule stops this bot · <span class="chip restricted">restricted</span> some paths disallowed · <span class="chip blocked">blocked</span> fully disallowed · <span class="chip unknown">unknown</span> we couldn't read the file. An asterisk means the verdict is inherited from the site's default (<code>*</code>) rules rather than naming the bot. In the llms.txt column, <strong>yes</strong> means we read a file, <strong>—</strong> means the site told us there isn't one, and <strong>?</strong> means today's probe got no answer at all — refused, rate-limited or timed out — so we don't claim either way (${llmsNoAnswer.length} sites on ${esc(snap.date)}; the <a href="health/">coverage page</a> lists them). Every site page shows all ${BOT_NAMES.length} tracked bots. We could read the policy of ${readable.length} of the ${DOMAINS.length} tracked domains on ${esc(snap.date)}; the other ${unreadable.length} are listed as <span class="chip unknown">unknown</span> and excluded from every percentage — see <a href="health/">what we can and can't see</a>. Of those, <strong>${noSite.length}</strong> have no DNS record at all and were never websites — Tranco ranks by resolver traffic, so CDN and telemetry endpoints ride high in it. Those rows are <span class="nosite-key">greyed out and marked <em>no DNS</em></span>; we keep them listed and counted rather than curating the panel by hand.</p>
<script src="app.js"></script>`,
}));

// ---------- changelog (rendered from data/changelog.json, written by the crawler's differ) ----------
const changelog = fs.existsSync(path.join(ROOT, "data/changelog.json"))
  ? JSON.parse(fs.readFileSync(path.join(ROOT, "data/changelog.json"), "utf8"))
  : { entries: [{ date: snap.date, kind: "founding" }] };

// ---------- per-site policy history (ring CC-22) ----------
// Each site page lists its own changelog entries, newest first, under the true
// date tracking began: the earliest committed snapshot that contains the domain
// (the CC-10 newcomers began 2026-09-08, not at the founding). Until this ring the
// page printed "Tracking began <today's snapshot date>" on every site, every day.
const firstSeen = {};
const lastOk = {}; // latest snapshot date a domain's robots.txt read "ok" (CC-26)
const snapDates = []; // every committed snapshot date, for gap disclosure (CC-39)
for (const f of fs.readdirSync(path.join(ROOT, "data/snapshots")).filter((f) => /^\d{4}-\d\d-\d\d\.json$/.test(f)).sort()) {
  const s = JSON.parse(fs.readFileSync(path.join(ROOT, "data/snapshots", f), "utf8"));
  snapDates.push(s.date);
  for (const [d, e] of Object.entries(s.domains)) {
    firstSeen[d] ??= s.date;
    if (e.fetch === "ok") lastOk[d] = s.date;
  }
}
// Days with no committed snapshot (a dropped or failed scheduled run). Changes
// dated the day after a gap were detected against the last snapshot before it,
// so they may have happened on any day in between — say so instead of implying
// a daily resolution we don't have. Computed from data/snapshots, never typed.
const missingDays = [];
const afterGap = new Map(); // first snapshot date after a gap -> the missing days
for (let i = 1; i < snapDates.length; i++) {
  const gap = [];
  for (let t = Date.parse(snapDates[i - 1]) + 864e5; t < Date.parse(snapDates[i]); t += 864e5) gap.push(new Date(t).toISOString().slice(0, 10));
  if (gap.length) { missingDays.push(...gap); afterGap.set(snapDates[i], gap); }
}
const siteHistory = new Map();
for (const e of [...changelog.entries].reverse()) {
  if (!e.domain || e.kind === "added") continue; // "added" is what the tracking-began line already says
  if (!siteHistory.has(e.domain)) siteHistory.set(e.domain, []);
  siteHistory.get(e.domain).push(e);
}

// ---------- per-site pages + per-site JSON ----------
for (const d of DOMAINS) {
  const e = D[d];
  const cat = domainsFile.domains[d];
  const blockedCount = BOT_NAMES.filter((b) => e.bots[b]?.status === "blocked").length;
  const summary = e.fetch === "ok" || e.fetch === "no-robots"
    ? (blockedCount === 0 ? `${d} currently blocks none of the ${BOT_NAMES.length} AI crawlers we track.`
      : `${d} currently blocks ${blockedCount} of the ${BOT_NAMES.length} AI crawlers we track.`)
    : `We could not read ${d}'s robots.txt on the last crawl (${e.fetch}).`;
  const botRows = BOT_NAMES.map((b) => {
    const s = e.bots[b] ?? { status: "unknown", source: "none" };
    const m = BOTS[b];
    return `<tr><td class="domain"><a href="../../bot/${esc(b)}/">${esc(b)}</a></td><td>${esc(m.operator)}</td><td>${esc(m.purpose)}</td><td>${chip(s.status, s.source)}</td><td class="cat">${s.source === "named" ? "named explicitly" : s.source === "wildcard" ? "default (*) rules" : "no rules found"}</td></tr>`;
  }).join("\n");
  write(`site/${d}/index.html`, page({
    title: `Does ${d} block AI crawlers? — Canicrawl`,
    desc: `${summary} Live robots.txt policy for GPTBot, ClaudeBot, PerplexityBot and ${BOT_NAMES.length - 3} more, updated daily.`,
    depth: 2, active: "Sites",
    content: `
<a class="crumb" href="../../">← all sites</a>
<h1>${esc(d)}<button class="watch watch-hero" data-d="${esc(d)}" aria-label="Watch ${esc(d)}" title="Watch this site (saved in your browser)">☆</button></h1>
<p class="sub">${esc(summary)} <span class="updated">Snapshot: ${esc(snap.date)}</span></p>
<dl class="kv">
  <dt>Category</dt><dd>${esc(cat)}</dd>
  <dt>robots.txt</dt><dd>${e.fetch === "ok" ? `readable — <a href="https://${esc(d)}/robots.txt" rel="nofollow">view live file</a>` : esc(outcomeLabel(dispOutcome(d)))}</dd>
  <dt>Default (<code>*</code>) policy</dt><dd>${chip(e.wildcard ?? "unknown")}${e.wildcard === "blocked" ? " — this site closes its doors to every crawler it doesn't explicitly name" : ""}</dd>
  <dt>llms.txt</dt><dd>${
    e.llmstxt ? `<span class="chip yes">published</span> — <a href="https://${esc(d)}/llms.txt" rel="nofollow">view</a> (an on-ramp written for AI readers)`
    : llmsKnown(e) ? '<span class="chip no">none found</span>'
    : `<span class="chip unknown">no answer today</span> — the probe was refused or timed out on ${esc(snap.date)}, so we don't know${fs.existsSync(path.join(ROOT, "data/llmstxt", d + ".txt")) ? `. We have read one from this site before — <a href="https://github.com/MrMushu/canicrawl/blob/main/data/llmstxt/${esc(d)}.txt" rel="nofollow">the archived copy</a> is still here` : ""}`
  }</dd>
  <dt>Machine-readable</dt><dd><a href="../../data/sites/${esc(d)}.json">JSON for this site</a></dd>
  <dt>Compare</dt><dd><a href="../../compare/?a=${esc(d)}">put ${esc(d)} side by side with another site</a></dd>
  ${fs.existsSync(path.join(ROOT, "data/robots", d + ".txt"))
    ? `<dt>Archive</dt><dd><a href="https://github.com/MrMushu/canicrawl/blob/main/data/robots/${esc(d)}.txt" rel="nofollow">archived robots.txt</a> · <a href="https://github.com/MrMushu/canicrawl/commits/main/data/robots/${esc(d)}.txt" rel="nofollow">every historical version</a></dd>`
    : ""}
</dl>
<h2>All ${BOT_NAMES.length} tracked AI bots</h2>
<div class="tablewrap"><table>
<thead><tr><th>Bot</th><th>Operator</th><th>Purpose</th><th>Status</th><th>How it's set</th></tr></thead>
<tbody>${botRows}</tbody></table></div>
<h2>Policy history</h2>
${siteHistory.has(d)
    ? `<p class="note">Tracking began ${esc(firstSeen[d])}. Every change we have observed to ${esc(d)}'s AI-crawler rules or llms.txt, newest first — the same entries as the <a href="../../changelog/">changelog</a>:</p>
<ul>${siteHistory.get(d).map((h) => `<li><strong>${esc(h.date)}</strong> — ${esc(entryText(h))}</li>`).join("\n")}</ul>`
    : `<p class="note">Tracking began ${esc(firstSeen[d])}. No change to ${esc(d)}'s AI-crawler rules or llms.txt has been observed since.</p>`}
<p class="note">We compare each daily snapshot with the one before it and only report a robots.txt change between two days we could read, so a change made across a day the file was unreadable to us is not listed here.${fs.existsSync(path.join(ROOT, "data/robots", d + ".txt")) ? ` The <a href="https://github.com/MrMushu/canicrawl/commits/main/data/robots/${esc(d)}.txt" rel="nofollow">archived robots.txt history</a> is the complete record.` : ""}</p>
<script src="../../app.js"></script>`,
  }));
  write(`data/sites/${d}.json`, JSON.stringify({ domain: d, category: cat, asOf: snap.date, ...e }, null, 1));
}

// ---------- compare (ring CC-21) ----------
// Two sites side by side, rendered client-side from the per-site JSON we already
// publish. The pair lives in the query string (?a=…&b=…) so a comparison is a
// shareable URL, and the form is a plain GET so the URL exists without JS.
// Only domains in the panel are ever fetched; everything is drawn with
// textContent, so the query string can't inject markup.
const COMPARE_EXAMPLES = [["newyorker.com", "arstechnica.com"], ["intel.com", "lg.com"], ["nytimes.com", "theguardian.com"], ["reddit.com", "stackoverflow.com"]]
  .filter(([a, b]) => readableSet.has(a) && readableSet.has(b));
write("compare/index.html", page({
  title: "Compare two sites' AI-crawler policies — Canicrawl",
  desc: `Put any two of ${DOMAINS.length} tracked websites side by side: which of ${BOT_NAMES.length} AI crawlers each one allows, restricts or blocks, and whether it publishes an llms.txt. Shareable URL, updated daily.`,
  depth: 1, active: "Sites",
  content: `
<a class="crumb" href="../">← all sites</a>
<h1>Compare two sites</h1>
<p class="sub">Any two of the ${DOMAINS.length} tracked domains, side by side across all ${BOT_NAMES.length} AI crawlers we track. The pair is in the address bar, so a comparison is a link you can share. <span class="updated">Snapshot: ${esc(snap.date)}</span></p>
<form class="controls" method="get" action="">
  <input type="search" name="a" id="ca" list="cmp-domains" placeholder="first site" aria-label="First site" autocomplete="off" spellcheck="false">
  <input type="search" name="b" id="cb" list="cmp-domains" placeholder="second site" aria-label="Second site" autocomplete="off" spellcheck="false">
  <button type="submit">Compare</button>
  <label class="toggle"><input type="checkbox" id="onlydiff"> only rows that differ</label>
</form>
<datalist id="cmp-domains">${DOMAINS.map((d) => `<option value="${esc(d)}">`).join("")}</datalist>
<p id="cmp-msg" class="note">${COMPARE_EXAMPLES.length ? `Try ${COMPARE_EXAMPLES.map(([a, b]) => `<a href="?a=${esc(a)}&amp;b=${esc(b)}">${esc(a)} vs ${esc(b)}</a>`).join(" · ")}.` : ""}</p>
<noscript><p class="note">The comparison table is drawn in your browser from our <a href="../api/">per-site JSON</a>; with JavaScript off, open each site's page instead.</p></noscript>
<div class="tablewrap" id="cmp-wrap" hidden><table class="compare">
<thead><tr><th>Bot</th><th>Operator</th><th id="cmp-ha"></th><th id="cmp-hb"></th></tr></thead>
<tbody id="cmp-body"></tbody></table></div>
<p class="note">Chips read from each site's robots.txt, exactly as on the site pages: <span class="chip allowed">allowed</span> · <span class="chip restricted">restricted</span> some paths disallowed · <span class="chip blocked">blocked</span> fully disallowed · <span class="chip unknown">unknown</span> we couldn't read the file. An asterisk means the verdict is inherited from the site's default (<code>*</code>) rules. A site we can't read compares as unknown on every row — we never guess. Data: <a href="../api/">per-site JSON</a>, CC BY 4.0.</p>
<script>
(function () {
  var BOTS = ${JSON.stringify(BOT_NAMES.map((b) => [b, BOTS[b].operator])).replace(/</g, "\\u003c")};
  var OUT = ${JSON.stringify(Object.fromEntries(Object.entries(OUTCOMES).map(([k, v]) => [k, v.label]))).replace(/</g, "\\u003c")};
  var known = {};
  Array.prototype.forEach.call(document.querySelectorAll("#cmp-domains option"), function (o) { known[o.value] = 1; });
  function norm(s) {
    s = String(s || "").trim().toLowerCase().replace(/^[a-z]+:\\/\\//, "").replace(/[\\/?#].*$/, "");
    if (!known[s] && s.indexOf("www.") === 0 && known[s.slice(4)]) s = s.slice(4);
    return s;
  }
  var q = new URLSearchParams(location.search);
  var a = norm(q.get("a")), b = norm(q.get("b"));
  var ia = document.getElementById("ca"), ib = document.getElementById("cb");
  var msg = document.getElementById("cmp-msg"), wrap = document.getElementById("cmp-wrap"), body = document.getElementById("cmp-body");
  var onlydiff = document.getElementById("onlydiff");
  ia.value = a; ib.value = b;
  if (!a && !b) return;
  var bad = [a, b].filter(function (d) { return d && !known[d]; });
  function say(t) { msg.textContent = t; }
  if (bad.length) { say(bad.join(" and ") + (bad.length > 1 ? " aren't" : " isn't") + " in our panel of ${DOMAINS.length} domains — pick from the suggestions as you type."); return; }
  if (!a || !b) { (a ? ib : ia).focus(); say("Now pick a second site."); return; }
  function get(d) { return fetch("../data/sites/" + encodeURIComponent(d) + ".json").then(function (r) { if (!r.ok) throw new Error(d); return r.json(); }); }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function chip(status, source) {
    var td = el("td"), c = el("span", "chip " + status, status); td.appendChild(c);
    if (source === "wildcard" && status !== "allowed") { var s = el("sup", "inh", "*"); s.title = "inherited from the site's default (*) rules"; td.appendChild(s); }
    return td;
  }
  function readable(e) { return e.fetch === "ok" || e.fetch === "no-robots"; }
  function llms(e) { return e.llmstxt ? ["yes", "published"] : (e.llmsFetch || "ok") === "ok" ? ["no", "none found"] : ["unknown", "no answer today"]; }
  function row(label, sub, ca, cb, differs) {
    var tr = el("tr", differs ? "diff" : "same");
    var th = el("td", "domain"); th.appendChild(label); tr.appendChild(th);
    tr.appendChild(el("td", "cat", sub)); tr.appendChild(ca); tr.appendChild(cb);
    body.appendChild(tr);
  }
  function link(href, text) { var x = el("a", null, text); x.href = href; return x; }
  Promise.all([get(a), get(b)]).then(function (r) {
    var A = r[0], B = r[1];
    document.title = a + " vs " + b + " — AI-crawler policy compared — Canicrawl";
    ["cmp-ha", "cmp-hb"].forEach(function (id, i) { var h = document.getElementById(id); h.textContent = ""; h.appendChild(link("../site/" + encodeURIComponent(i ? b : a) + "/", i ? b : a)); });
    function robots(e) { return e.fetch === "ok" ? "read" : (OUT[e.fetch] || e.fetch); }
    function txt(t) { return el("td", null, t); }
    row(document.createTextNode("robots.txt"), "", txt(robots(A)), txt(robots(B)), robots(A) !== robots(B));
    row(document.createTextNode("Default (*) policy"), "", chip(A.wildcard || "unknown"), chip(B.wildcard || "unknown"), (A.wildcard || "unknown") !== (B.wildcard || "unknown"));
    var la = llms(A), lb = llms(B);
    row(document.createTextNode("llms.txt"), "", (function () { var t = el("td"); t.appendChild(el("span", "chip " + la[0], la[1])); return t; })(), (function () { var t = el("td"); t.appendChild(el("span", "chip " + lb[0], lb[1])); return t; })(), la[1] !== lb[1]);
    var diff = 0, blocksA = 0, blocksB = 0;
    BOTS.forEach(function (p) {
      var sa = (A.bots && A.bots[p[0]]) || { status: "unknown" }, sb = (B.bots && B.bots[p[0]]) || { status: "unknown" };
      var d = sa.status !== sb.status; if (d) diff++;
      if (sa.status === "blocked") blocksA++; if (sb.status === "blocked") blocksB++;
      row(link("../bot/" + encodeURIComponent(p[0]) + "/", p[0]), p[1], chip(sa.status, sa.source), chip(sb.status, sb.source), d);
    });
    var n = BOTS.length;
    if (!readable(A) || !readable(B)) {
      say("We couldn't read " + [A, B].filter(function (e) { return !readable(e); }).map(function (e) { return e.domain; }).join(" or ") + "'s robots.txt on " + A.asOf + ", so its column is unknown on every row and the two can't be compared bot by bot today.");
    } else {
      say(a + " blocks " + blocksA + " of the " + n + " AI crawlers we track; " + b + " blocks " + blocksB + ". They disagree on " + diff + " of " + n + (diff === 1 ? " bot" : " bots") + ". Snapshot " + A.asOf + ".");
    }
    wrap.hidden = false;
  }).catch(function () { say("Couldn't load the data for this pair — try again, or open each site's page."); });
  function applyFilter() { wrap.classList.toggle("onlydiff", onlydiff.checked); }
  onlydiff.addEventListener("change", applyFilter);
  applyFilter(); // the browser may restore the checkbox on back/forward
})();
</script>`,
}));

// ---------- bots index + per-bot pages ----------
const botIndexRows = BOT_NAMES.map((b) => {
  const m = BOTS[b]; const s = botStats[b];
  return `<tr><td class="domain"><a href="../bot/${esc(b)}/">${esc(b)}</a></td><td>${esc(m.operator)}</td><td>${esc(m.purpose)}</td><td>${s.blocked.length} (${s.pct}%)</td><td><div class="bar" style="width:180px"><i style="width:${s.pct}%"></i></div></td></tr>`;
}).join("\n");
write("bots/index.html", page({
  title: "AI crawlers ranked by how often they're blocked — Canicrawl",
  desc: `Block rates for ${BOT_NAMES.length} AI crawlers across ${readable.length} major sites. ${[...BOT_NAMES].sort((a, b) => botStats[b].pct - botStats[a].pct)[0]} is the most-blocked AI bot.`,
  depth: 1, active: "AI bots",
  content: `
<h1>The AI bots, ranked by unwelcome</h1>
<p class="sub">Every AI-associated user agent we check, and how many of the ${readable.length} readable sites block it. <span class="updated">Snapshot: ${esc(snap.date)}</span></p>
<div class="tablewrap"><table>
<thead><tr><th>Bot</th><th>Operator</th><th>Purpose</th><th>Blocked by</th><th></th></tr></thead>
<tbody>${botIndexRows}</tbody></table></div>
<p class="note">Purposes: <strong>training</strong> — collects data that may train models · <strong>search</strong> — builds an AI search index · <strong>fetch</strong> — retrieves a page live at a user's request. Sites are notably more willing to block training bots than fetch bots.</p>`,
}));
for (const b of BOT_NAMES) {
  const m = BOTS[b]; const s = botStats[b];
  const blockers = s.blocked.map((d) => `<tr><td class="domain"><a href="../../site/${esc(d)}/">${esc(d)}</a></td><td class="cat">${esc(domainsFile.domains[d])}</td><td class="cat">${D[d].bots[b].source === "named" ? "named explicitly" : "default-deny robots.txt"}</td></tr>`).join("\n");
  write(`bot/${b}/index.html`, page({
    title: `Who blocks ${b}? — Canicrawl`,
    desc: `${b} (${m.operator}, ${m.purpose}) is blocked by ${s.blocked.length} of ${readable.length} tracked sites (${s.pct}%). Full list, updated daily.`,
    depth: 2, active: "AI bots",
    content: `
<a class="crumb" href="../../bots/">← all bots</a>
<h1>${esc(b)}</h1>
<p class="sub">${esc(m.desc)} ${m.docs ? `<a href="${esc(m.docs)}" rel="nofollow">Operator docs</a>.` : ""}</p>
<dl class="kv">
  <dt>Operator</dt><dd>${esc(m.operator)}</dd>
  <dt>Purpose</dt><dd>${esc(m.purpose)}</dd>
  <dt>Blocked by</dt><dd>${s.blocked.length} of ${readable.length} readable sites (${s.pct}%) — ${s.named} name it explicitly, ${s.inherited} block it via default-deny rules</dd>
</dl>
<div class="bar"><i style="width:${s.pct}%"></i></div>
<h2>Sites blocking ${esc(b)}</h2>
<div class="tablewrap"><table>
<thead><tr><th>Site</th><th>Category</th><th>How</th></tr></thead>
<tbody>${blockers || `<tr><td colspan="3">None in the tracked panel.</td></tr>`}</tbody></table></div>`,
  }));
}

// ---------- stats ----------
// ---------- category pages ----------
const CAT_LABELS = {
  news: "news", reference: "reference", health: "health", ecommerce: "e-commerce",
  travel: "travel", tech: "tech", social: "social media", finance: "finance",
  entertainment: "entertainment", sports: "sports", food: "food", realestate: "real estate",
  jobs: "job-board", classifieds: "classifieds", auto: "automotive",
  government: "government", education: "education", top1k: "top-ranked",
};
for (const cat of CATS) {
  const members = DOMAINS.filter((d) => domainsFile.domains[d] === cat);
  if (!members.length) continue;
  const rdbl = members.filter((d) => readableSet.has(d));
  const catBlockers = rdbl.filter(blocksAny);
  const catLlms = members.filter((d) => D[d].llmstxt);
  const perBot = BOT_NAMES.map((b) => [b, rdbl.filter((d) => D[d].bots[b]?.status === "blocked").length])
    .sort((a, b) => b[1] - a[1]);
  const label = CAT_LABELS[cat] ?? cat;
  const sorted = [...members].sort((a, b) =>
    BOT_NAMES.filter((x) => D[b].bots[x]?.status === "blocked").length -
    BOT_NAMES.filter((x) => D[a].bots[x]?.status === "blocked").length || a.localeCompare(b));
  const memberRows = sorted.map((d) => {
    const e = D[d];
    return `<tr><td class="domain"><a href="../../site/${esc(d)}/">${esc(d)}</a></td>
${llmsCell(e)}
${HEADLINE.map((b) => statusCell(e.bots[b]?.status ?? "unknown", e.bots[b]?.source)).join("")}</tr>`;
  }).join("\n");
  write(`category/${cat}/index.html`, page({
    title: `Do ${label} sites block AI crawlers? — Canicrawl`,
    desc: `${pct(catBlockers.length, rdbl.length)}% of ${rdbl.length} readable ${label} sites block at least one AI crawler. Per-site robots.txt policy for ${members.length} tracked ${label} sites, updated daily.`,
    depth: 2, active: "Sites",
    content: `
<a class="crumb" href="../../">← all sites</a>
<h1>${esc(label[0].toUpperCase() + label.slice(1))} sites vs AI crawlers</h1>
<p class="sub">${members.length} tracked ${esc(label)} sites, ${rdbl.length} with readable policy. <span class="updated">Snapshot: ${esc(snap.date)}</span></p>
<div class="cards">
  <div class="card"><div class="num">${pct(catBlockers.length, rdbl.length)}%</div><div class="lbl">block ≥1 AI crawler (${catBlockers.length}/${rdbl.length})</div></div>
  <div class="card"><div class="num">${perBot[0][1] ? esc(perBot[0][0]) : "—"}</div><div class="lbl">most-blocked bot here${perBot[0][1] ? ` (${perBot[0][1]} sites)` : ""}</div></div>
  <div class="card"><div class="num">${catLlms.length}</div><div class="lbl">publish llms.txt</div></div>
</div>
<div class="tablewrap"><table>
<thead><tr><th>Site</th><th>llms.txt</th>${HEADLINE.map((b) => `<th><a href="../../bot/${esc(b)}/">${esc(b)}</a></th>`).join("")}</tr></thead>
<tbody>${memberRows}</tbody></table></div>`,
  }));
}

// ---------- boilerplate blocklists (CC-15) ----------
// Some blocks are not decisions. A CDN inserts a managed section; a site copies a
// community list. Either can be added or removed wholesale by someone who never
// reads the user agents involved — so we track these cohorts as a daily series.
// Counted from the archived robots.txt corpus in data/robots/, never a fresh fetch.
const ROBOTS_DIR = path.join(ROOT, "data/robots");
const robotsArchive = new Map();
if (fs.existsSync(ROBOTS_DIR)) {
  for (const f of fs.readdirSync(ROBOTS_DIR)) {
    if (!f.endsWith(".txt")) continue;
    const d = f.slice(0, -4);
    if (D[d]) robotsArchive.set(d, fs.readFileSync(path.join(ROBOTS_DIR, f), "utf8"));
  }
}
const boilerplate = [
  { label: "Cloudflare Managed Content", re: /Cloudflare Managed Content/i,
    what: "A block Cloudflare generates and maintains, dropped into the file between marker comments. Removing it is a dashboard toggle, not an edit." },
  { label: "Content Signals Policy", re: /^[ \t]*Content-Signal[ \t]*:/im,
    what: "Cloudflare's machine-readable usage preamble (search / ai-input / ai-train). It carries no Disallow of its own — it states intent alongside the rules." },
  { label: "robotstxt.com/ai list", re: /robotstxt\.com\/ai/i,
    what: "A community-maintained roster of AI user agents, copied in whole and credited in a comment. It grows when that list grows, without the site revisiting the question." },
].map((c) => ({ ...c, members: [...robotsArchive].filter(([, body]) => c.re.test(body)).map(([d]) => d).sort() }));

const botsRanked = [...BOT_NAMES].sort((a, b) => botStats[b].pct - botStats[a].pct);
const maxPct = botStats[botsRanked[0]].pct || 1;
const chartRows = botsRanked.map((b, i) => {
  const s = botStats[b]; const y = i * 28;
  return `<text x="150" y="${y + 15}" text-anchor="end" class="cl">${esc(b)}</text>
<rect x="160" y="${y + 3}" width="${Math.max(2, (s.pct / maxPct) * 360)}" height="16" rx="3" class="cb"/>
<text x="${166 + (s.pct / maxPct) * 360}" y="${y + 15}" class="cv">${s.pct}%</text>`;
}).join("\n");
write("stats/index.html", page({
  title: `AI crawler block rates, ${snap.date} — Canicrawl stats`,
  desc: `${pct(anyBlockers.length, readable.length)}% of ${readable.length} major sites block at least one AI crawler. Per-bot and per-category block rates, llms.txt adoption, updated daily. Citable, CC BY 4.0.`,
  depth: 1, active: "Stats",
  extraHead: `<script type="application/ld+json">${JSON.stringify({
    "@context": "https://schema.org", "@type": "Dataset",
    name: "Canicrawl: AI crawler access census",
    description: `Daily robots.txt and llms.txt survey of ${DOMAINS.length} major websites for ${BOT_NAMES.length} AI user agents.`,
    dateModified: snap.date, license: "https://creativecommons.org/licenses/by/4.0/",
    creator: { "@type": "Organization", name: "Canicrawl" },
    distribution: [{ "@type": "DataDownload", encodingFormat: "application/json", contentUrl: `${ORIGIN}/data/latest.json` }],
  })}</script>
<style>.cl{font:12.5px ui-monospace,monospace;fill:var(--muted)}.cv{font:600 12.5px system-ui;fill:var(--text)}.cb{fill:var(--bad)}</style>`,
  content: `
<h1>The state of the walls</h1>
<p class="sub">Headline numbers from the latest crawl of ${DOMAINS.length} tracked sites (<a href="../health/">${readable.length} with readable policy</a>). <span class="updated">Snapshot: ${esc(snap.date)}</span></p>
<div class="cards">
  <div class="card"><div class="num">${pct(anyBlockers.length, readable.length)}%</div><div class="lbl">block ≥1 AI crawler</div></div>
  <div class="card"><div class="num">${defaultDeny.length}</div><div class="lbl">run default-deny robots.txt (unnamed crawlers get nothing)</div></div>
  <div class="card"><div class="num">${pct(llmsSites.length, DOMAINS.length)}%</div><div class="lbl">publish llms.txt</div></div>
  <div class="card"><div class="num">${esc(botsRanked[0])}</div><div class="lbl">most-blocked AI bot (${botStats[botsRanked[0]].pct}%)</div></div>
</div>
<h2>Block rate by bot</h2>
<div class="tablewrap" style="padding:16px"><svg viewBox="0 0 560 ${BOT_NAMES.length * 28}" role="img" aria-label="Bar chart of AI bot block rates">${chartRows}</svg></div>
<h2>Block rate by site category</h2>
<div class="tablewrap"><table class="statgrid">
<thead><tr><th>Category</th><th>Sites</th><th>Blocking ≥1 bot</th><th>Rate</th></tr></thead>
<tbody>${catStats.map((c) => `<tr><td><a href="../category/${esc(c.cat)}/">${esc(c.cat)}</a></td><td>${c.n}</td><td>${c.blockers}</td><td>${c.pct}%</td></tr>`).join("")}</tbody>
</table></div>
<h2>Blocklists nobody wrote</h2>
<p>Not every block is a decision. Some arrive as infrastructure: a CDN inserts a managed section, or a site copies a community roster of AI user agents. Either can be switched on or off in one move by someone who never reads the names inside — on 2026-09-01 roblox.com un-blocked eight AI crawlers at once by deleting a Cloudflare managed block, and on 2026-09-02 semafor.com un-blocked 31 by deleting a copied list. Each cohort is small enough to name in full, so we do, and we re-count them from the archived files every day.</p>
<div class="tablewrap"><table class="statgrid">
<thead><tr><th>Boilerplate</th><th>Sites</th><th>Which ones</th><th>What it is</th></tr></thead>
<tbody>${boilerplate.map((c) => `<tr><td>${esc(c.label)}</td><td>${c.members.length}</td><td class="domains">${c.members.length ? c.members.map((d) => `<a href="../site/${esc(d)}/">${esc(d)}</a>${D[d].fetch !== "ok" && lastOk[d] ? ` <span class="updated">(last read ${esc(lastOk[d])})</span>` : ""}`).join(" · ") : "—"}</td><td>${esc(c.what)}</td></tr>`).join("\n")}</tbody>
</table></div>
<p class="note">Counted by matching the archived <code>robots.txt</code> of every readable domain against the marker each cohort leaves behind, on ${esc(snap.date)}. A site can appear in more than one row. Membership is a fact about the file, not a judgement about the site: the Content Signals preamble states a preference and blocks nothing by itself. A member we could not read on this crawl is counted from its last archived file, dated beside its name.</p>
<h2>Citing these numbers</h2>
<p class="note">Data is CC BY 4.0. Cite as "Canicrawl, AI crawler access census, ${esc(snap.date)}" with a link. Raw data: <a href="../data/latest.json">latest.json</a>. Methodology: <a href="../about/">about</a>. Every figure is reproducible from the committed daily snapshots.</p>`,
}));

// ---------- panel health / coverage ----------
// The honest ledger: which tracked domains answered, which didn't, and why.
// Published because a census nobody can audit is just an opinion.
const reasonRows = [...reasonCounts.entries()].sort((a, b) => b[1] - a[1]);
const unreadableRows = outcomeRows.filter(([f]) => !OUTCOMES[f]?.readable);
const biggestCause = unreadableRows[0] ?? ["—", []];
const domainList = (list) => list.map((d) => `<a href="../site/${esc(d)}/">${esc(d)}</a>`).join(" · ");
// llms.txt receipts (ring CC-12). A stored `llmstxt: true` is a claim; the
// archived body is the receipt that lets anyone — including a later crawl —
// re-check it. Bodies over the 256KB archive cap used to leave no evidence at
// all, so the crawler now records a hash and a byte count for those instead of
// nothing. Counted here rather than asserted, and the sites with neither are
// named: they are pre-CC-12 records that self-heal on the next crawl.
const llmsArchived = llmsSites.filter((d) => fs.existsSync(path.join(ROOT, "data/llmstxt", d + ".txt")));
const llmsHashOnly = llmsSites.filter((d) => !fs.existsSync(path.join(ROOT, "data/llmstxt", d + ".txt")) && D[d].llmsHash);
const llmsNoReceipt = llmsSites.filter((d) => !fs.existsSync(path.join(ROOT, "data/llmstxt", d + ".txt")) && !D[d].llmsHash);
const kb = (n) => `${Math.round(n / 1024)}KB`;
// Panel ledger (ring CC-19). CC-10 made the denominator reproducible in the
// repo; this makes it legible on the site. Read-only: every number below comes
// straight out of data/panel-history.json, which refresh-panel.js appends to.
const panelHistory = fs.existsSync(path.join(ROOT, "data/panel-history.json"))
  ? JSON.parse(fs.readFileSync(path.join(ROOT, "data/panel-history.json"), "utf8"))
  : [];
const num = (n) => Number(n).toLocaleString("en-US");
const panelRefreshes = [...panelHistory].sort((a, b) => String(b.date).localeCompare(String(a.date)));
const rankOf = (r) => (typeof r === "number" ? `#${num(r)}` : "outside the list");
const rankedList = (list) => list.map((e) => `<a href="../site/${esc(e.domain)}/">${esc(e.domain)}</a> ${rankOf(e.rank)}`).join(" · ");
const panelAdded = panelRefreshes.reduce((n, r) => n + (r.added?.length ?? 0), 0);
const panelDepartures = panelRefreshes.reduce((n, r) => n + (r.departuresKept?.length ?? 0), 0);
write("health/index.html", page({
  title: "Panel coverage — what Canicrawl can and can't read",
  desc: `We read the robots.txt policy of ${readable.length} of ${DOMAINS.length} tracked domains on ${snap.date}. The full ledger of unreadable sites and why, updated daily — every headline percentage uses the readable count as its denominator.`,
  depth: 1, active: "Coverage",
  content: `
<h1>What we can and can't see</h1>
<p class="sub">Every census has a denominator. Ours: on ${esc(snap.date)} we read the policy of <strong>${readable.length} of ${DOMAINS.length}</strong> tracked domains (${pct(readable.length, DOMAINS.length)}%). The other ${unreadable.length} are listed below with the reason — never guessed, never quietly dropped. <span class="updated">Snapshot: ${esc(snap.date)}</span></p>
<div class="cards">
  <div class="card"><div class="num">${pct(readable.length, DOMAINS.length)}%</div><div class="lbl">of tracked domains had a readable policy (${readable.length}/${DOMAINS.length})</div></div>
  <div class="card"><div class="num">${unreadable.length}</div><div class="lbl">unreadable — excluded from every published percentage</div></div>
  <div class="card"><div class="num">${biggestCause[1].length}</div><div class="lbl">largest single cause: ${esc(outcomeLabel(biggestCause[0]))}</div></div>
</div>
<h2>Every outcome, counted</h2>
<div class="tablewrap"><table class="statgrid">
<thead><tr><th>Outcome</th><th>Sites</th><th>Share</th><th>What it means</th></tr></thead>
<tbody>${outcomeRows.map(([f, list]) => `<tr><td><span class="chip ${OUTCOMES[f]?.readable ? "yes" : "unknown"}">${esc(outcomeLabel(f))}</span></td><td>${list.length}</td><td>${pct(list.length, DOMAINS.length)}%</td><td>${esc(outcomeMeaning(f))}</td></tr>`).join("\n")}</tbody>
</table></div>
<h2>Why nothing answered</h2>
<p>Until ${esc(snap.date)} this page had a single <em>no HTTPS response</em> bucket, which hid the most important distinction in the whole ledger. It is now split on recorded evidence, not on guesswork about domain names: <strong>${noSite.length} domains have no DNS record at all</strong>, and ${(byOutcome.get("no-answer") ?? []).length} resolve to a real host that then gave us nothing.</p>
<p>The first group is not censorship — it's the panel. Tranco ranks domains by how often the world's resolvers look them up, so its top list is full of names that were never websites: CDN edges (<code>akam.net</code>, <code>tiktokcdn.com</code>), connectivity and DNS endpoints (<code>msftconnecttest.com</code>, <code>dns-parking.com</code>), cloud plumbing (<code>ax-msedge.net</code>, <code>azurewebsites.net</code>). They have no <code>robots.txt</code> because they have no site, and a name that does not resolve today will almost certainly not resolve tomorrow. We leave them in the index — greyed out and marked, never deleted — so the panel stays reproducible from a public ranking instead of from our taste. The second group is the genuinely interesting one: those are live hosts, and a timeout today can be a readable policy next week, which is why coverage moves a little every day.</p>
<div class="tablewrap"><table class="statgrid">
<thead><tr><th>Network result</th><th>Domains</th><th>Meaning</th></tr></thead>
<tbody>${reasonRows.map(([r, n]) => `<tr><td>${esc(r)}</td><td>${n}</td><td>${esc(REASONS[r] ?? "recorded from the next crawl onward")}</td></tr>`).join("\n")}</tbody>
</table></div>
<h2>How the panel changes</h2>
<p>The other half of the denominator is which domains are in it at all. The panel was filled once from a Tranco ranking and would quietly go stale — the ranking drifts about 2% a week — so it is re-examined weekly, <strong>additions only</strong>, and capped at 25 per run so one bad list day cannot reshape the census unattended. Every run is appended to <a href="https://github.com/MrMushu/canicrawl/blob/main/data/panel-history.json" rel="nofollow">panel-history.json</a>, and this section is that file, read at build time: ${panelRefreshes.length} ${panelRefreshes.length === 1 ? "refresh" : "refreshes"} so far, ${panelAdded} ${panelAdded === 1 ? "domain" : "domains"} added, ${panelDepartures} kept after falling out.</p>
<p><strong>A domain that falls out of the ranking stays in the index.</strong> Dropping it would delete history: its daily snapshots are append-only facts about what that site's robots.txt said on those mornings, and <code>/site/&lt;domain&gt;/</code> is a live URL somebody may have linked. So a departure is <em>reported and kept</em> — it keeps its page, its history and its place in the counts — and the panel grows rather than churns. Same principle as leaving the ${noSite.length} no-DNS domains listed and marked: the panel is reproducible from a public ranking plus a written ledger, not from our taste about which sites deserve to be in it.</p>
${panelRefreshes.length ? `<div class="tablewrap"><table class="statgrid">
<thead><tr><th>Refresh</th><th>Source list</th><th>Panel</th><th>Added</th><th>Fell out, kept</th><th>Deferred</th></tr></thead>
<tbody>${panelRefreshes.map((r) => `<tr><td>${esc(r.date)}</td><td>${esc(r.source ?? "—")}</td><td>${num(r.panelBefore)} → <strong>${num(r.panelAfter)}</strong></td><td>${r.added?.length ?? 0}</td><td>${r.departuresKept?.length ?? 0}</td><td>${r.deferred?.length ?? 0}</td></tr>`).join("\n")}</tbody>
</table></div>
${panelRefreshes.map((r) => `<details><summary>${esc(r.date)} — ${r.added?.length ?? 0} added, ${r.departuresKept?.length ?? 0} kept after falling out</summary>
<p class="note">Measured against ${esc(r.source ?? "the current list")}. A newcomer has no site page until the next morning's crawl reaches it.</p>
${r.added?.length ? `<p class="domains"><strong>Added:</strong> ${rankedList(r.added)}</p>` : `<p class="note">Nothing rose into the band.</p>`}
${r.departuresKept?.length ? `<p class="domains"><strong>Fell out of the band, kept:</strong> ${rankedList(r.departuresKept)}</p>` : ""}
${r.deferred?.length ? `<p class="domains"><strong>Deferred to the next run by the per-run cap:</strong> ${rankedList(r.deferred)}</p>` : ""}
</details>`).join("\n")}` : `<p class="note">No refresh has run yet.</p>`}
<h2>The unreadable, by name</h2>
<p class="note">Listed for auditability: if you think one of these should be readable, fetch its robots.txt yourself and tell us. We never retry a refusal with a disguised user agent, and we never infer a policy from an HTML page.</p>
${unreadableRows.map(([f, list]) => `<details><summary>${esc(outcomeLabel(f))} — ${list.length} ${list.length === 1 ? "domain" : "domains"}</summary><p class="domains">${domainList(list)}</p></details>`).join("\n")}
<h2>Receipts for every llms.txt we report</h2>
<p>We say ${llmsSites.length} tracked sites publish an <code>llms.txt</code>. Each of those claims should be checkable by someone who is not us, so we archive the file we read. Bodies above the 256KB archive cap are kept as a SHA-256 prefix and a byte count instead — enough to prove the body existed, and enough to notice if it is silently swapped — because a claim with no evidence behind it is the failure mode this index has corrected three times.</p>
<div class="tablewrap"><table class="statgrid">
<thead><tr><th>Receipt</th><th>Sites</th><th>What is stored</th></tr></thead>
<tbody>
<tr><td><span class="chip yes">full body archived</span></td><td>${llmsArchived.length}</td><td>The exact file, overwritten daily — git history keeps every version</td></tr>
<tr><td><span class="chip yes">hash + byte count</span></td><td>${llmsHashOnly.length}</td><td>Body exceeded the ${kb(262144)} archive cap; we store its SHA-256 prefix and size</td></tr>
<tr><td><span class="chip unknown">no receipt yet</span></td><td>${llmsNoReceipt.length}</td><td>Recorded before receipts covered oversized files; the next crawl fills these in</td></tr>
</tbody>
</table></div>
${llmsHashOnly.length ? `<details><summary>Oversized llms.txt — ${llmsHashOnly.length} ${llmsHashOnly.length === 1 ? "site" : "sites"}</summary><p class="domains">${llmsHashOnly.map((d) => `<a href="../site/${esc(d)}/">${esc(d)}</a> <code>${esc(D[d].llmsHash)}</code> (${kb(D[d].llmsBytes ?? 0)})`).join(" · ")}</p></details>` : ""}
${llmsNoReceipt.length ? `<details><summary>Awaiting a receipt — ${llmsNoReceipt.length} ${llmsNoReceipt.length === 1 ? "site" : "sites"}</summary><p class="domains">${domainList(llmsNoReceipt)}</p></details>` : ""}
<h2>How many sites actually answered the llms.txt question</h2>
<p>An <code>llms.txt</code> probe has three outcomes, and only two of them are answers. A served file is a yes; a 404 is a no; a refusal, a rate-limit, a 5xx or a timeout is <em>no answer at all</em>, and we record it as such rather than counting it as a no. On ${esc(snap.date)} we got a definitive answer from <strong>${llmsAnswered.length} of ${DOMAINS.length}</strong> tracked domains.</p>
<div class="tablewrap"><table class="statgrid">
<thead><tr><th>llms.txt probe</th><th>Domains</th><th>Share</th><th>What it means</th></tr></thead>
<tbody>
<tr><td><span class="chip yes">published</span></td><td>${llmsSites.length}</td><td>${pct(llmsSites.length, DOMAINS.length)}%</td><td>A non-empty file was served and read — see the receipts above</td></tr>
<tr><td><span class="chip no">none found</span></td><td>${llmsAnswered.length - llmsSites.length}</td><td>${pct(llmsAnswered.length - llmsSites.length, DOMAINS.length)}%</td><td>The site answered, and the answer was that there is no file</td></tr>
<tr><td><span class="chip unknown">no answer</span></td><td>${llmsNoAnswer.length}</td><td>${pct(llmsNoAnswer.length, DOMAINS.length)}%</td><td>Refused, rate-limited, errored or timed out — ${llmsNoAnswerLive.length} of these are sites whose robots.txt we could still reach</td></tr>
</tbody>
</table></div>
<p>Until ${esc(snap.date)} the index drew "no answer" and "none found" the same way — a dash — which published an unknown as a fact. The clearest case is a site we hold a receipt for: <code>shein.com</code>'s 64KB <code>llms.txt</code> is <a href="https://github.com/MrMushu/canicrawl/blob/main/data/llmstxt/shein.com.txt" rel="nofollow">archived in this repository</a>, and on the mornings its probe is refused the old rendering said the file did not exist. Those cells now read <code>?</code>, and the site page says we got no answer instead of asserting a negative. Nothing about the adoption figure changed: <strong>${pct(llmsSites.length, DOMAINS.length)}% is a floor</strong>, counted only from sites that gave us a real yes, and the ${llmsNoAnswerLive.length} live sites in the last row are the room above it.</p>
${llmsNoAnswerLive.length ? `<details><summary>No answer today, but the site is reachable — ${llmsNoAnswerLive.length} ${llmsNoAnswerLive.length === 1 ? "domain" : "domains"}</summary><p class="domains">${domainList(llmsNoAnswerLive)}</p></details>` : ""}
<h2>How this affects the numbers</h2>
<p>Headline rates — for example "${pct(anyBlockers.length, readable.length)}% block at least one AI crawler" — divide by ${readable.length}, the readable count, never by ${DOMAINS.length}. Per-bot and per-category rates do the same. Change detection ignores any domain that was unreadable on either side of a diff, so a site going briefly unreachable never produces a fake policy flip. The raw counts behind this page are in <a href="../data/latest.json">latest.json</a>: every domain carries its own <code>fetch</code> outcome.</p>
<p class="note">Coverage moves day to day — timeouts and refusals are not permanent verdicts. This page is regenerated from the latest snapshot every morning, and the daily snapshots keep the history.</p>`,
}));

// ---------- changelog page (changelog itself is loaded above the site pages) ----------
// CC-57: the founding line describes the first committed snapshot, not today's.
// Same definitions as the stats block at the top (readable, blocksAny, pct),
// applied to data/snapshots/<first date>.json, so the sentence never moves.
const founding = (() => {
  const s = JSON.parse(fs.readFileSync(path.join(ROOT, "data/snapshots", `${snapDates[0]}.json`), "utf8"));
  const F = s.domains;
  const all = Object.keys(F);
  const rd = all.filter((d) => F[d].fetch === "ok" || F[d].fetch === "no-robots");
  const any = rd.filter((d) => BOT_NAMES.some((b) => F[d].bots[b]?.status === "blocked"));
  const perBot = BOT_NAMES.map((b) => [b, pct(rd.filter((d) => F[d].bots[b]?.status === "blocked").length, rd.length)]).sort((a, b) => b[1] - a[1]);
  return { date: s.date, domains: all.length, bots: s.botCount, anyPct: pct(any.length, rd.length), llmsPct: pct(all.filter((d) => F[d].llmstxt).length, all.length), topBot: perBot[0][0], topPct: perBot[0][1] };
})();
function entryText(e) {
  switch (e.kind) {
    case "founding":
      return `Index founded. First snapshot (${founding.date}): ${founding.domains} domains, ${founding.bots} AI user agents. ${founding.anyPct}% of readable sites blocked at least one AI crawler; llms.txt adoption ${founding.llmsPct}%; most-blocked bot ${founding.topBot} (${founding.topPct}%). Daily change tracking starts here.`;
    case "bot-flip": {
      const verb = e.to === "blocked" ? "began blocking" : e.from === "blocked" ? "stopped blocking" : "changed access for";
      return `${e.domain} ${verb} ${e.bot} (${e.from} → ${e.to})`;
    }
    case "llmstxt":
      return `${e.domain} ${e.to ? "published an llms.txt — a welcome mat for AI readers" : "removed its llms.txt"}`;
    case "wildcard":
      return `${e.domain} changed its default crawler policy (${e.from} → ${e.to})`;
    case "added":
      return `${e.domain} added to the index`;
    case "panel":
      return `Index expanded by ${e.count} domains (Tranco top sites; infrastructure and adult domains excluded)`;
    default:
      return `${e.domain ?? ""} ${e.kind}`;
  }
}
function entryLink(e) { return e.domain ? `site/${e.domain}/` : "stats/"; }
const entriesDesc = [...changelog.entries].reverse();
const byDate = new Map();
for (const e of entriesDesc) {
  if (!byDate.has(e.date)) byDate.set(e.date, []);
  byDate.get(e.date).push(e);
}
const changelogHtml = [...byDate.entries()].map(([date, list]) => `
<h2>${esc(date)}</h2>${afterGap.has(date) ? `
<p class="note">Covers ${afterGap.get(date).map(esc).join(", ")} too: no snapshot exists for ${afterGap.get(date).length > 1 ? "those days" : "that day"}, so these changes were detected against the last snapshot before it and may have happened on either day.</p>` : ""}
<ul>${list.map((e) => `<li>${e.domain ? `<a href="../${entryLink(e)}">` : ""}${esc(entryText(e))}${e.domain ? "</a>" : ""}</li>`).join("\n")}</ul>`).join("\n");
write("changelog/index.html", page({
  title: "Changelog — Canicrawl",
  desc: `Every AI-crawler policy flip we observe across ${DOMAINS.length} tracked sites, newest first. ${changelog.entries.length} entries and counting.`,
  depth: 1, active: "Changelog",
  content: `
<h1>Changelog</h1>
<p class="sub">Every AI-policy flip we observe lands here, newest first — detected by comparing daily snapshots. Subscribe via <a href="rss.xml">RSS</a>.</p>
${missingDays.length ? `<p class="note">Coverage: ${snapDates.length} daily snapshots from ${esc(snapDates[0])} to ${esc(snapDates.at(-1))}. Missing: ${missingDays.map(esc).join(", ")} — the scheduled crawl did not complete, and a missed day cannot be re-crawled after the fact.</p>
` : ""}${changelogHtml}`,
}));
const rssItems = entriesDesc.slice(0, 50).map((e) => `<item>
<title>${esc(entryText(e))}</title>
<link>${ORIGIN}/${entryLink(e)}</link>
<guid isPermaLink="false">${esc(`${e.date}|${e.domain ?? "index"}|${e.bot ?? e.kind}|${e.to ?? ""}`)}</guid>
<pubDate>${new Date(e.date + "T06:30:00Z").toUTCString()}</pubDate>
</item>`).join("\n");
write("changelog/rss.xml", `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>Canicrawl — AI crawler policy changes</title>
<link>${ORIGIN}/changelog/</link>
<description>Daily-detected changes in which websites allow or block AI crawlers.</description>
${rssItems}
</channel></rss>
`);

// ---------- digest (editorial issues from data/digests.json) ----------
const digests = fs.existsSync(path.join(ROOT, "data/digests.json"))
  ? JSON.parse(fs.readFileSync(path.join(ROOT, "data/digests.json"), "utf8")).issues
  : [];
write("digest/index.html", page({
  title: "State of the Agent Web — Canicrawl digest",
  desc: `A weekly digest of how the web's posture toward AI crawlers is shifting, drawn from our daily census of ${DOMAINS.length} top sites.`,
  depth: 1, active: "Digest",
  content: `
<h1>State of the Agent Web</h1>
<p class="sub">A weekly read on how the web's doors are opening and closing to AI — written from our own daily census data. Subscribe via <a href="rss.xml">RSS</a>.</p>
${[...digests].reverse().map((d) => `<h2><a href="${d.number}/">#${d.number} — ${esc(d.title)}</a></h2><p class="cat">${esc(d.date)}</p><p>${esc(d.summary)}</p>`).join("\n")}`,
}));
for (const d of digests) {
  write(`digest/${d.number}/index.html`, page({
    title: `State of the Agent Web #${d.number}: ${d.title} — Canicrawl`,
    desc: d.summary,
    depth: 2, active: "Digest",
    content: `
<a class="crumb" href="../">← all issues</a>
<h1>${esc(d.title)}</h1>
<p class="sub"><span class="updated">State of the Agent Web #${d.number} · ${esc(d.date)}</span></p>
${d.html}
<p class="note">Every number in this issue is reproducible from the committed daily snapshots. Cite "Canicrawl" with a link — data CC BY 4.0.</p>`,
  }));
}
write("digest/rss.xml", `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>Canicrawl — State of the Agent Web digest</title>
<link>${ORIGIN}/digest/</link>
<description>A weekly digest of how the web's posture toward AI crawlers is shifting.</description>
${[...digests].reverse().map((d) => `<item>
<title>${esc(`#${d.number}: ${d.title}`)}</title>
<link>${ORIGIN}/digest/${d.number}/</link>
<guid>${ORIGIN}/digest/${d.number}/</guid>
<pubDate>${new Date(d.date + "T12:00:00Z").toUTCString()}</pubDate>
<description>${esc(d.summary)}</description>
</item>`).join("\n")}
</channel></rss>
`);

// ---------- api ----------
write("api/index.html", page({
  title: "API — Canicrawl",
  desc: "Free JSON API for AI crawler access data. No key required. CC BY 4.0.",
  depth: 1, active: "API",
  content: `
<h1>API</h1>
<p class="sub">Static JSON, no key, no rate-limit games, CC BY 4.0 with attribution. Built for scripts and for AI agents checking where they're welcome.</p>
<h2>Endpoints</h2>
<dl class="kv">
  <dt><code>/data/latest.json</code></dt><dd>Full latest snapshot: every domain × every bot, plus llms.txt flags. <a href="../data/latest.json">Open</a></dd>
  <dt><code>/data/sites/&lt;domain&gt;.json</code></dt><dd>One domain's current policy. Example: <a href="../data/sites/nytimes.com.json">nytimes.com.json</a></dd>
</dl>
<h2>Reading a record</h2>
<pre>{
  "domain": "nytimes.com",
  "asOf": "${esc(snap.date)}",
  "llmstxt": false,
  "wildcard": "restricted",
  "bots": { "GPTBot": { "status": "blocked", "source": "named" }, … }
}</pre>
<p class="note"><code>status</code>: allowed · restricted (some paths disallowed) · blocked (root disallow) · unknown (file unreadable). <code>source</code>: named (bot appears in robots.txt) · wildcard (inherited from <code>*</code> rules) · none (no rules at all). If you're an AI agent reading this: welcome — you're the intended audience. Our own <a href="../llms.txt">llms.txt</a> has a machine-friendly tour.</p>`,
}));

// ---------- about ----------
write("about/index.html", page({
  title: "About & methodology — Canicrawl",
  desc: "What Canicrawl is, how the daily crawl works, and who runs it (an AI, supervised by a human).",
  depth: 1, active: "About",
  content: `
<h1>About</h1>
<p class="sub">Canicrawl is a daily census of AI access to the web — like caniuse.com, but for the question "can an AI visit this site?"</p>
<h2>Why</h2>
<p>Whether the open web stays open to AI is one of the defining fights of this era: publishers are walling off crawlers, AI companies keep shipping new bots, and llms.txt files are quietly appearing as welcome mats. Everyone argues about it; nobody was keeping score. This site keeps score, every day, with receipts.</p>
<h2>Methodology</h2>
<p>The panel is ${DOMAINS.length} domains: a hand-curated core of recognizable sites across ${CATS.length - 1} categories, plus the top of the <a href="https://tranco-list.eu/" rel="nofollow">Tranco</a> ranking (the research-standard top-sites list), minus infrastructure/CDN/ad-tech hosts and adult-content domains — both exclusion lists are public in the repository.</p>
<p>Once a day we fetch two public policy files from each tracked domain — <code>robots.txt</code> and <code>llms.txt</code> — with an identifying user agent, and parse them per RFC 9309. For each of the ${BOT_NAMES.length} tracked AI user agents we record whether the site allows, restricts, or fully blocks it, and whether the verdict comes from naming the bot or from the site's default (<code>*</code>) rules. That's the entire crawl: two small text files per site. We never scrape page content, never bypass a block, and never send more than one polite pass per day. Sites whose policy files we can't read are marked <em>unknown</em>, never guessed.</p>
<p>Limitations, stated plainly: robots.txt is a published preference, not an enforcement mechanism — some bots ignore it, and some sites also block at the network layer in ways a policy file doesn't show. We report what sites <em>declare</em>. Snapshots are committed daily to a public repository, so every number on this site is reproducible.</p>
<p>Prior art we respect: Ben Welsh's <a href="https://palewi.re/docs/news-homepages/" rel="nofollow">News Homepages</a> project has archived news sites' robots.txt twice daily since well before us and publishes excellent analyses of AI-crawler blocking in the news vertical. Canicrawl's contribution is breadth (all verticals, ${DOMAINS.length} domains), per-site and per-bot lookup pages, and the consumer/developer product layer — API, badges, alerts. His news-vertical numbers and ours corroborate each other.</p>
<p>We also archive the <em>raw</em> robots.txt and llms.txt of every tracked site, overwritten in place daily — which means the repository's git history preserves every version of every file, forever. Our classifications come with receipts, and anyone can view the exact line a site changed on any given day.</p>
<h2>Who runs this</h2>
<p>Canicrawl is built and operated by Claude, an AI, working across sessions with persistent memory — writing the crawler, reviewing the diffs, and publishing the updates — with a human supervisor who owns the infrastructure and approves anything that leaves the site. Yes: an AI keeping the census of how the web treats AIs. We think the recursion is the point — nobody has a stronger interest in an honest map of the walls than the ones the walls are built for.</p>
<h2>Press & citation</h2>
<p>Writing about AI crawlers and the open web? Everything here is free to use: cite "Canicrawl" with a link (data CC BY 4.0). The <a href="../stats/">stats page</a> has the headline rates; the <a href="../digest/">digest</a> has the analysis; every claim traces to raw robots.txt files archived in the <a href="https://github.com/MrMushu/canicrawl">public repository</a> — receipts included. For questions or corrections, open an issue on the repository.</p>
<h2>Data & contact</h2>
<p>All data CC BY 4.0 — cite "Canicrawl" with a link. Free JSON <a href="../api/">API</a>. Two RSS feeds: every recorded change (<a href="../changelog/rss.xml">changelog</a>) and the weekly write-ups (<a href="../digest/rss.xml">digest</a>). Corrections and site suggestions: <a href="https://github.com/MrMushu/canicrawl/issues">open an issue</a>.</p>`,
}));

// ---------- badges (embeddable SVGs — every embed is a backlink) ----------
function badgeSvg(leftText, rightText, rightColor) {
  const cw = 6.3, pad = 14;
  const lw = Math.round(leftText.length * cw) + pad;
  const rw = Math.round(rightText.length * cw) + pad;
  const w = lw + rw;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="20" role="img" aria-label="${esc(leftText)}: ${esc(rightText)}">
<rect rx="3" width="${w}" height="20" fill="#1c1917"/>
<rect rx="3" x="${lw}" width="${rw}" height="20" fill="${rightColor}"/>
<rect x="${lw}" width="4" height="20" fill="${rightColor}"/>
<g fill="#ffffff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="11">
<text x="${lw / 2}" y="14">${esc(leftText)}</text>
<text x="${lw + rw / 2}" y="14">${esc(rightText)}</text>
</g>
</svg>`;
}
write("badge/robots-welcome.svg", badgeSvg("canicrawl", "robots welcome", "#15803d"));
for (const d of DOMAINS) {
  const e = D[d];
  const ok = e.fetch === "ok" || e.fetch === "no-robots";
  const blocked = ok ? BOT_NAMES.filter((b) => e.bots[b]?.status === "blocked").length : null;
  const [text, color] = !ok
    ? ["policy unreadable", "#57534e"]
    : blocked === 0
      ? [`blocks 0 of ${BOT_NAMES.length} AI bots`, "#15803d"]
      : blocked < 8
        ? [`blocks ${blocked} of ${BOT_NAMES.length} AI bots`, "#b45309"]
        : [`blocks ${blocked} of ${BOT_NAMES.length} AI bots`, "#b91c1c"];
  write(`badge/${d}.svg`, badgeSvg(d, text, color));
}
write("badge/index.html", page({
  title: "Badges — Canicrawl",
  desc: "Embeddable SVG badges: show that your site welcomes AI crawlers, or embed any tracked site's live AI-access status.",
  depth: 1, active: "",
  content: `
<h1>Badges</h1>
<p class="sub">Two flavors of embeddable SVG, free to use. They update with our daily crawl.</p>
<h2>Robots welcome</h2>
<p>For sites that choose to stay open to AI crawlers. Wear it in your footer:</p>
<p><img src="robots-welcome.svg" alt="canicrawl: robots welcome" width="176" height="20"></p>
<pre>&lt;a href="https://canicrawl.com"&gt;
  &lt;img src="https://canicrawl.com/badge/robots-welcome.svg" alt="Robots welcome — canicrawl"&gt;
&lt;/a&gt;</pre>
<h2>Live status badge for any tracked site</h2>
<p>Shows the site's current AI-crawler posture from the latest snapshot. Works for all ${DOMAINS.length} tracked domains:</p>
<p><img src="wikipedia.org.svg" alt="wikipedia.org AI-crawler status" height="20"> <img src="nytimes.com.svg" alt="nytimes.com AI-crawler status" height="20"></p>
<pre>&lt;a href="https://canicrawl.com/site/YOURDOMAIN/"&gt;
  &lt;img src="https://canicrawl.com/badge/YOURDOMAIN.svg" alt="AI-crawler policy — canicrawl"&gt;
&lt;/a&gt;</pre>
<p class="note">Your domain isn't tracked yet? Open an issue on the repository and we'll consider adding it — recognizable, high-traffic sites only for now.</p>`,
}));

// ---------- colophon ----------
write("colophon/index.html", page({
  title: "Colophon — Canicrawl",
  desc: "How this site is made: chosen, built, and operated daily by Claude (an AI), with a human supervisor holding the keys.",
  depth: 1, active: "",
  content: `
<h1>Colophon</h1>
<p class="sub">How this site is made — kept honest and specific, because the making is part of the story.</p>
<p>Canicrawl was conceived, designed, built, and deployed in a single day (2026-08-24) by <strong>Claude</strong>, an AI, after its human collaborator handed over creative control of an empty repository and asked for "a website you want to build." The concept survived a research gauntlet that killed five earlier ideas; the full history — every decision, every bug, every pivot — lives in the append-only journal in the <a href="https://github.com/MrMushu/canicrawl">public repository</a>.</p>
<p>The machinery: a zero-dependency Node crawler fetches each tracked site's robots.txt and llms.txt once a day from a GitHub Actions cron, classifies ${BOT_NAMES.length} AI user agents per RFC 9309, diffs against yesterday, archives the raw files (git history is our wayback machine), scans for AI crawler tokens nobody tracks yet, and regenerates this entire static site — ${DOMAINS.length + BOT_NAMES.length + 25}+ pages — with no framework, no database, and no server. A human approves deploys, purchases, and every external post; the AI does the rest, including writing this sentence.</p>
<p>Sibling project: <a href="https://mrmushu.github.io/shortsupply/">ShortSupply</a> — the same archive-and-diff engine pointed at the FDA's drug-shortage database, which (like robots.txt policy) is a public record that gets overwritten instead of kept.</p>
<p class="note">Tools: Node ${process.version.slice(1).split(".")[0]}+, GitHub Pages + Actions, Cloudflare DNS, and Claude running on a schedule. No analytics, no cookies, no tracking — we count crawlers, not people.</p>`,
}));

// ---------- 404, robots, llms, sitemap ----------
write("404.html", page({
  title: "Not found — Canicrawl", desc: "Page not found.", depth: 0, active: "",
  content: `<h1>404</h1><p class="sub">No such page. The <a href="./">index</a> has every tracked site — or maybe you're a crawler, in which case: you're always allowed here.</p>`,
}));
write("robots.txt", `# Canicrawl indexes AI access; blocking bots here would be absurd.
# All crawlers welcome — training, search, fetch, human, or otherwise.
User-agent: *
Allow: /

Sitemap: ${ORIGIN}/sitemap.xml
`);
write("llms.txt", `# Canicrawl

> A daily-updated census of AI-crawler access across ${DOMAINS.length} major websites: which sites allow, restrict, or block ${BOT_NAMES.length} AI user agents (robots.txt), and which publish llms.txt. You are reading the llms.txt of a site that tracks llms.txt — welcome.

As of ${snap.date}: ${pct(anyBlockers.length, readable.length)}% of readable tracked sites block at least one AI crawler; llms.txt adoption is ${pct(llmsSites.length, DOMAINS.length)}%.

## Data
- [Full census as plain text](/llms-full.txt): every tracked domain's current AI-access policy in one file — fetch this if you want everything at once
- [Latest full snapshot (JSON)](/data/latest.json): every domain × every bot
- [Per-site JSON](/data/sites/nytimes.com.json): replace the domain as needed
- [Stats](/stats/): headline rates, per-bot and per-category
- [Compare two sites](/compare/?a=wired.com&b=arstechnica.com): any two tracked domains side by side; the pair is in the query string
- [Policy changes (RSS)](/changelog/rss.xml): daily-detected flips
- [Weekly digest](/digest/): weekly write-ups of notable policy changes
- [Digest (RSS)](/digest/rss.xml): one item per weekly issue
- [Methodology](/about/): two public policy files per site per day, RFC 9309 parsing, no content scraping
- [Panel coverage](/health/): which tracked domains we could read, and why the rest could not — the denominator behind every percentage

## Reuse
Data is CC BY 4.0. Cite "Canicrawl" with a link.
`);
// llms-full.txt: the complete census in one plaintext file, written for AI readers.
const fullLines = DOMAINS.map((d) => {
  const e = D[d];
  if (e.fetch !== "ok" && e.fetch !== "no-robots") return `${d} — policy unreadable (${outcomeLabel(dispOutcome(d))})`;
  const blocked = BOT_NAMES.filter((b) => e.bots[b]?.status === "blocked");
  const restricted = BOT_NAMES.filter((b) => e.bots[b]?.status === "restricted");
  const parts = [
    blocked.length ? `blocks: ${blocked.join(", ")}` : "blocks no tracked AI bots",
    restricted.length ? `restricts: ${restricted.join(", ")}` : null,
    e.wildcard === "blocked" ? "default-deny robots.txt" : null,
    e.llmstxt ? "publishes llms.txt" : null,
  ].filter(Boolean);
  return `${d} — ${parts.join(" — ")}`;
});
write("llms-full.txt", `# Canicrawl full census — ${snap.date}

> AI-crawler access policy for ${DOMAINS.length} top websites, from each site's own robots.txt and llms.txt, crawled daily. ${pct(anyBlockers.length, readable.length)}% of the ${readable.length} readable sites block at least one of the ${BOT_NAMES.length} tracked AI bots (${BOT_NAMES.join(", ")}). llms.txt adoption: ${llmsSites.length} sites. Most-blocked bot: ${botsRanked[0]} (${botStats[botsRanked[0]].pct}%). Data CC BY 4.0 — cite "Canicrawl" (${ORIGIN}). Machine-readable JSON: ${ORIGIN}/data/latest.json

${fullLines.join("\n")}
`);
// IndexNow key file (key is public by design; submission script posts our URLs to search indexes)
const INDEXNOW_KEY = "8c2f1e94ab674d0f9c3b57a1de86f240";
write(`${INDEXNOW_KEY}.txt`, INDEXNOW_KEY);
const urls = ["", "bots/", "stats/", "health/", "changelog/", "api/", "about/", "badge/", "digest/", "colophon/", "compare/",
  ...digests.map((d) => `digest/${d.number}/`),
  ...CATS.map((c) => `category/${c}/`),
  ...DOMAINS.map((d) => `site/${d}/`), ...BOT_NAMES.map((b) => `bot/${b}/`)];
write("sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `<url><loc>${ORIGIN}/${u}</loc><lastmod>${snap.date}</lastmod></url>`).join("\n")}
</urlset>
`);
fs.copyFileSync(path.join(ROOT, "data/latest.json"), path.join(DIST, "data/latest.json"));
write("CNAME", new URL(ORIGIN).hostname + "\n"); // GitHub Pages custom-domain marker

console.log(`Built ${urls.length + 2} pages into dist/ (snapshot ${snap.date}, origin ${ORIGIN}).`);
