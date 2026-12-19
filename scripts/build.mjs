// Collects news for every topic in topics.json and writes data.json.
// Runs on GitHub Actions (Node 20+), no packages needed, no AI.
import { readFile, writeFile } from "node:fs/promises";

const FRESH_DAYS = 14;
const PER_TOPIC = 6;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const topics = JSON.parse(await readFile("topics.json", "utf8"));
let previous = { topics: [] };
try { previous = JSON.parse(await readFile("data.json", "utf8")); } catch {}
const knownImages = new Map();
for (const t of previous.topics || []) for (const it of t.items || []) if (it.image) knownImages.set(it.link, it.image);

async function get(url, ms = 12000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, redirect: "follow", headers: { "user-agent": UA, "accept-language": "en-US,en;q=0.9" } });
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
    return await r.text();
  } finally { clearTimeout(timer); }
}

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decode(s = "") {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m)
    .trim();
}
const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i")); return m ? decode(m[1]) : ""; };
const attr = (xml, name, a) => { const m = xml.match(new RegExp(`<${name}\\s[^>]*${a}=["']([^"']+)["']`, "i")); return m ? decode(m[1]) : ""; };

function realLink(link) {
  try {
    const u = new URL(link);
    const r = u.searchParams.get("url");
    if (/bing\.com$/.test(u.hostname) && r && /^https?:\/\//.test(r)) return r;
  } catch {}
  return link;
}
function bigBing(u) {
  if (!/bing\.com\/th/.test(u)) return u;
  return u.replace(/&(w|h|c)=[^&]*/g, "") + "&w=800&h=450&c=7";
}

function parseRss(xml) {
  const cutoff = Date.now() - FRESH_DAYS * 864e5;
  const blocks = xml.split(/<item[\s>]/i).slice(1).map(b => b.split(/<\/item>/i)[0]);
  return blocks.map(b => {
    let title = tag(b, "title");
    let source = tag(b, "News:Source") || tag(b, "source");
    const link = realLink(tag(b, "link"));
    if (source && title.endsWith(" - " + source)) title = title.slice(0, -(source.length + 3));
    else if (!source) { const m = title.match(/^(.*) - ([^-]{2,60})$/); if (m) { title = m[1]; source = m[2]; } }
    if (!source) { try { source = new URL(link).hostname.replace(/^www\./, ""); } catch {} }
    let image = tag(b, "News:Image") || attr(b, "media:thumbnail", "url") || attr(b, "media:content", "url") || attr(b, "enclosure", "url");
    if (!image) { const m = tag(b, "description").match(/<img[^>]+src=["']([^"']+)/i); if (m) image = m[1]; }
    const date = Date.parse(tag(b, "pubDate")) || 0;
    return { title, link, source, date, desc: tag(b, "description").replace(/<[^>]+>/g, " "), image: /^https?:\/\//.test(image) ? bigBing(image.replace(/^http:/, "https:")) : "" };
  }).filter(i => i.title && /^https?:\/\//.test(i.link) && (!i.date || i.date > cutoff))
    .sort((a, b) => b.date - a.date);
}

async function ogImage(url) {
  if (/news\.google\.com/.test(url)) return "";
  if (knownImages.has(url)) return knownImages.get(url);
  try {
    const html = (await get(url, 9000)).slice(0, 400000);
    const m = html.match(/<meta[^>]+(?:property|name)=["'](?:og:image(?::secure_url)?|twitter:image)["'][^>]+content=["']([^"']+)/i)
      || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)/i);
    let img = m ? decode(m[1]) : "";
    if (img.startsWith("//")) img = "https:" + img;
    else if (img.startsWith("/")) img = new URL(img, url).href;
    return /^https:\/\//.test(img) ? img : "";
  } catch { return ""; }
}

const isRss = q => /^https?:\/\//i.test(q);
const bingUrl = (q, newest) => "https://www.bing.com/news/search?format=rss&setlang=en-US&mkt=en-US&q=" + encodeURIComponent(q) + (newest ? "&qft=" + encodeURIComponent('sortbydate="1"') : "");
// Bing handles "A OR B" badly, so every part is searched on its own
const parts = q => q.split(/\s+OR\s+/i).map(x => x.trim()).filter(Boolean);
// keep only results that actually mention the topic
function relevant(item, q) {
  const text = (item.title + " " + (item.desc || "")).toLowerCase();
  return parts(q).some(p => {
    const phrase = p.replace(/"/g, "").toLowerCase();
    if (/^".*"$/.test(p)) return text.includes(phrase);
    return phrase.split(/\s+/).every(w => text.includes(w));
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const googleUrl = q => isRss(q) ? q : "https://news.google.com/rss/search?q=" + encodeURIComponent(`${q} when:${FRESH_DAYS}d`) + "&hl=en-US&gl=US&ceid=US:en";

function dedupe(items) {
  const seen = new Set();
  return items.filter(it => { const k = it.title.toLowerCase().replace(/\W+/g, " ").slice(0, 60); if (seen.has(k)) return false; seen.add(k); return true; });
}

async function collect(t) {
  let items = [];
  if (!isRss(t.query)) {
    for (const p of parts(t.query)) {
      for (const newest of [false, true]) {
        try { items.push(...parseRss(await get(bingUrl(p, newest)))); } catch (e) { console.warn(`[${t.name}] Bing "${p}" failed: ${e.message}`); }
        await sleep(400);
      }
    }
    items = items.filter(i => relevant(i, t.query));
  }
  // English only: skip headlines that are mostly non-Latin letters
  items = items.filter(i => { const letters = i.title.match(/\p{L}/gu) || []; return letters.filter(c => /[a-z]/i.test(c)).length >= letters.length * 0.7; });
  // and skip obvious Italian / Spanish / German / Dutch / French headlines
  const FOREIGN = /\b(si|una|und|der|die|das|het|een|los|las|della|nella|alla|avec|pour|dans|mit|für|auf|ist|voor|niet|nuevo|nueva|arriva|aggiorna|neue|nouveau|nouvelle)\b/i;
  items = items.filter(i => !FOREIGN.test(i.title));
  {
  }
  // not enough from Bing → fill up from Google News (headlines only, usually no pictures)
  if (items.length < PER_TOPIC) {
    try { items.push(...parseRss(await get(googleUrl(t.query)))); } catch (e) { console.warn(`[${t.name}] Google failed: ${e.message}`); }
  }
  // newest first, but stories with a picture win over picture-less ones from the same day
  items.sort((a, b) => (b.date + (b.image ? 864e5 : 0)) - (a.date + (a.image ? 864e5 : 0)));
  items = dedupe(items).slice(0, PER_TOPIC);
  // a real picture from the article page beats a small search thumbnail
  await Promise.all(items.map(async (it, i) => {
    const og = await ogImage(it.link);
    if (og) it.image = og;
  }));
  // prefer articles that have a picture for the main spot
  const firstWithImg = items.findIndex(i => i.image);
  if (firstWithImg > 0 && items[0].date - items[firstWithImg].date < 2 * 864e5) items.unshift(items.splice(firstWithImg, 1)[0]);
  console.log(`[${t.name}] ${items.length} items, ${items.filter(i => i.image).length} with pictures`);
  return { name: t.name, query: t.query, items: items.map(({ desc, ...rest }) => rest) };
}

const results = [];
for (const t of topics) results.push(await collect(t));   // one topic at a time: polite to the sites

// if a topic came back empty this time, keep what we had before
for (const r of results) {
  if (!r.items.length) {
    const old = (previous.topics || []).find(p => p.query === r.query);
    if (old) r.items = old.items;
  }
}
await writeFile("data.json", JSON.stringify({ updated: Date.now(), topics: results }, null, 1));
console.log("data.json written");
