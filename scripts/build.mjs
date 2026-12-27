// Collects news for every topic in topics.json and writes data.json.
// Runs on GitHub Actions (Node 20+), no packages needed, no AI.
import { readFile, writeFile } from "node:fs/promises";
import { edit } from "./editor.mjs";

const FRESH_DAYS = 14;
const PER_TOPIC = 6;
const CANDIDATES = 10;   // collected per topic; the AI editor (if on) picks the best PER_TOPIC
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


/* ---------- YouTube: newest videos from chosen channels ---------- */
async function channelId(handle) {
  if (/^UC[\w-]{22}$/.test(handle)) return handle;
  const url = "https://www.youtube.com/" + (handle.startsWith("@") ? handle : "@" + handle);
  const html = await get(url);
  const m = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/) || html.match(/"externalId":"(UC[\w-]{22})"/) || html.match(/"channelId":"(UC[\w-]{22})"/);
  if (!m) throw new Error("channel not found");
  return m[1];
}
async function collectYouTube(t) {
  const items = [], errors = [];
  const cutoff = Date.now() - FRESH_DAYS * 864e5;
  for (const ch of t.channels || []) {
    try {
      const id = await channelId(ch);
      const xml = await get("https://www.youtube.com/feeds/videos.xml?channel_id=" + id);
      const author = tag(xml.split(/<entry>/i)[0], "name") || ch;
      for (const e of xml.split(/<entry>/i).slice(1)) {
        const vid = tag(e, "yt:videoId");
        const date = Date.parse(tag(e, "published")) || 0;
        if (!vid || date < cutoff) continue;
        items.push({ title: tag(e, "title"), link: "https://www.youtube.com/watch?v=" + vid, source: author, date, image: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` });
      }
    } catch (e) { errors.push(`${ch}: ${e.message}`); console.warn(`[${t.name}] ${ch} failed: ${e.message}`); }
    await sleep(300);
  }
  items.sort((a, b) => b.date - a.date);
  // max 2 videos per channel so one busy channel doesn't fill everything
  const perCh = {}, out = items.filter(i => (perCh[i.source] = (perCh[i.source] || 0) + 1) <= 2).slice(0, t.limit || 8);
  console.log(`[${t.name}] ${out.length} videos`);
  return { name: t.name, query: "youtube:" + (t.channels || []).join(","), layout: t.layout, items: out, errors };
}

/* ---------- Google Trends: what people search right now ---------- */
async function collectTrends(t) {
  const geo = t.geo || "US";
  const xml = await get(`https://trends.google.com/trending/rss?geo=${geo}`);
  const items = xml.split(/<item>/i).slice(1).map(b => {
    const term = tag(b, "title");
    const traffic = tag(b, "ht:approx_traffic");
    const news = b.split(/<ht:news_item>/i)[1] || "";
    const newsTitle = tag(news, "ht:news_item_title");
    const newsUrl = tag(news, "ht:news_item_url");
    const pic = tag(news, "ht:news_item_picture") || tag(b, "ht:picture");
    return {
      title: newsTitle || term.replace(/^./, c => c.toUpperCase()),
      link: /^https?:\/\//.test(newsUrl) ? newsUrl : `https://www.google.com/search?q=${encodeURIComponent(term)}`,
      source: ["🔥 " + term, traffic && traffic + " searches", tag(news, "ht:news_item_source")].filter(Boolean).join(" · "),
      date: Date.parse(tag(b, "pubDate")) || 0,
      image: /^https:\/\//.test(pic) ? pic : ""
    };
  }).filter(i => i.title).slice(0, t.limit || 8);
  console.log(`[${t.name}] ${items.length} trends`);
  return { name: t.name, query: "trends:" + geo, layout: t.layout, items };
}

const isRss = q => /^https?:\/\//i.test(q);
const bingUrl = (q, newest) => "https://www.bing.com/news/search?format=rss&setlang=en-US&mkt=en-US&q=" + encodeURIComponent(q) + (newest ? "&qft=" + encodeURIComponent('sortbydate="1"') : "");
// Bing handles "A OR B" badly, so every part is searched on its own
const parts = q => q.split(/\s+OR\s+|\s*,\s*/i).map(x => x.trim()).filter(Boolean);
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
  items = dedupe(items).slice(0, CANDIDATES);
  console.log(`[${t.name}] ${items.length} candidates`);
  return { name: t.name, query: t.query, items, news: true };
}

// final touches for a news topic: trim, real article pictures, picture-first
async function finalize(r) {
  let items = r.items.slice(0, PER_TOPIC);
  await Promise.all(items.map(async it => { const og = await ogImage(it.link); if (og) it.image = og; }));
  if (!r.edited) {
    const firstWithImg = items.findIndex(i => i.image);
    if (firstWithImg > 0 && items[0].date - items[firstWithImg].date < 2 * 864e5) items.unshift(items.splice(firstWithImg, 1)[0]);
  }
  console.log(`[${r.name}] ${items.length} items, ${items.filter(i => i.image).length} with pictures${r.edited ? ", edited" : ""}`);
  const { news, edited, ...rest } = r;
  return { ...rest, items: items.map(({ desc, ...it }) => it) };
}
const results = [];
for (const t of topics) {   // one topic at a time: polite to the sites
  try {
    if (t.type === "youtube") results.push(await collectYouTube(t));
    else if (t.type === "trends") results.push(await collectTrends(t));
    else results.push({ ...(await collect(t)), layout: t.layout });
  } catch (e) {
    console.warn(`[${t.name}] failed: ${e.message}`);
    results.push({ name: t.name, query: t.query || t.type + ":" + (t.geo || (t.channels || []).join(",")), layout: t.layout, items: [], errors: [e.message] });
  }
}

// AI editor (free OpenRouter model) — optional, the feed works without it
const newsIdx = results.map((r, i) => r.news && r.items.length ? i : -1).filter(i => i >= 0);
let briefing = [], editorModel = null;
try {
  const ed = await edit(newsIdx.map(i => results[i]), { language: "English", keep: PER_TOPIC });
  if (ed) {
    ed.topics.forEach((t, k) => { results[newsIdx[k]] = t; });
    briefing = ed.briefing; editorModel = ed.model;
  }
} catch (e) { console.warn(`[editor] skipped: ${e.message}`); }
for (let i = 0; i < results.length; i++) if (results[i].news) results[i] = await finalize(results[i]);
// briefing pictures come from the finalized items
const allItems = results.flatMap(r => r.items);
briefing = briefing.map(b => ({ ...b, image: allItems.find(i => i.link === b.link)?.image || b.image }));

// if a topic came back empty this time, keep what we had before
for (const r of results) {
  if (!r.items.length) {
    const old = (previous.topics || []).find(p => p.query === r.query);
    if (old) r.items = old.items;
  }
}
// editor didn't answer this time: keep the last good briefing (up to a day old)
let briefingAt = briefing.length ? Date.now() : null;
if (!briefing.length && previous.briefing?.length && previous.briefingAt && Date.now() - previous.briefingAt < 2 * 864e5) {
  briefing = previous.briefing; briefingAt = previous.briefingAt; editorModel = previous.editor || null;
  console.log("[editor] kept the previous briefing");
}
await writeFile("data.json", JSON.stringify({ updated: Date.now(), editor: editorModel, briefing, briefingAt, topics: results }, null, 1));
console.log("data.json written");
