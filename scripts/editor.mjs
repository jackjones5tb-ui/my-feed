// AI editor: a free OpenRouter model reads the collected headlines,
// throws out junk and duplicates, picks the best stories per topic,
// writes one-line summaries and a short "briefing" for the top of the page.
// If there's no key or the model fails, the feed simply stays unedited.

// Providers, in order. Google Gemini (own free quota per key) is tried first when its key exists;
// OpenRouter free models share capacity with everyone, so they are the backup.
const OR_API = "https://openrouter.ai/api/v1";
const OR_KEY = process.env.OPENROUTER_API_KEY;
const GEM_API = "https://generativelanguage.googleapis.com/v1beta/openai";
const GEM_KEY = process.env.GEMINI_API_KEY;

const PREFERRED = (process.env.EDITOR_MODELS || "").split(",").map(s => s.trim()).filter(Boolean);
// "openrouter/free" lets OpenRouter pick whichever free model is working right now
const DEFAULTS = ["openrouter/free", "z-ai/glm-5.3:free"];
// specialised models that can't do this job
const SKIP = /vision|image|audio|embed|guard|coder|toolcall|decider|rerank|raven|flint|omni|-vl|nano|1\.7b|^~/i;

async function freeModels() {
  try {
    const r = await fetch(`${OR_API}/models`, { headers: { authorization: `Bearer ${OR_KEY}` } });
    const j = await r.json();
    return (j.data || [])
      .filter(m => m.id.endsWith(":free") && (m.context_length || 0) >= 32000)
      .filter(m => !SKIP.test(m.id))
      .sort((a, b) => (b.context_length || 0) - (a.context_length || 0))
      .map(m => m.id);
  } catch { return []; }
}

// newest Gemini "flash" model this key can use (names change between versions)
async function geminiModels() {
  try {
    const r = await fetch(`${GEM_API}/models`, { headers: { authorization: `Bearer ${GEM_KEY}` } });
    const j = await r.json();
    const ids = (j.data || []).map(m => String(m.id).replace(/^models\//, ""));
    const ver = id => parseFloat((id.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
    const pick = re => ids.filter(id => re.test(id) && !/image|tts|live|audio|embed|thinking/.test(id)).sort((a, b) => ver(b) - ver(a) || a.length - b.length);
    const flash = pick(/^gemini-[\d.]+-flash(-preview[\w-]*)?$/), lite = pick(/^gemini-[\d.]+-flash-lite/);
    return [...new Set([flash[0], lite[0], "gemini-flash-latest"].filter(Boolean))].slice(0, 2);
  } catch { return ["gemini-flash-latest"]; }
}

// finds the JSON object in the reply; if the model was cut off mid-way,
// closes the open brackets so the finished part can still be used
function extractJson(text) {
  const t = String(text || "").replace(/```(?:json)?/g, "");
  const a = t.indexOf("{");
  if (a < 0) throw new Error("no JSON in reply");
  const body = t.slice(a);
  try { return JSON.parse(body.slice(0, body.lastIndexOf("}") + 1)); } catch {}
  for (let end = body.length; end > 0; end = body.lastIndexOf("}", end - 1)) {
    const piece = body.slice(0, end + 1);
    const stack = []; let inStr = false, esc = false;
    for (const c of piece) {
      if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true; else if (c === "{" || c === "[") stack.push(c); else if (c === "}" || c === "]") stack.pop();
    }
    if (inStr) continue;
    const closed = piece.replace(/,\s*$/, "") + stack.reverse().map(c => c === "{" ? "}" : "]").join("");
    try { return JSON.parse(closed); } catch {}
    if (end <= 0) break;
  }
  throw new Error("broken JSON in reply");
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function ask({ api, key, gemini }, model, prompt) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 240000);
  try {
    const r = await fetch(`${api}/chat/completions`, {
      method: "POST",
      signal: ctl.signal,
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "HTTP-Referer": "https://jackjones5tb-ui.github.io/my-feed/",
        "X-Title": "My Feed"
      },
      body: JSON.stringify(gemini
        ? { model, temperature: 0.2, max_tokens: 16000, reasoning_effort: "low", response_format: { type: "json_object" }, messages: [{ role: "user", content: prompt }] }
        : { model, temperature: 0.2, max_tokens: 16000, reasoning: { effort: "low", exclude: true }, response_format: { type: "json_object" }, messages: [{ role: "user", content: prompt }] })
    });
    let j = await r.json().catch(() => ({}));
    if (Array.isArray(j)) j = j[0] || {};
    if (!r.ok || j.error) {
      const raw = j.error?.metadata?.raw ? " — " + String(j.error.metadata.raw).slice(0, 160) : "";
      const err = new Error(`${j.error?.message || "HTTP " + r.status}${raw}`);
      err.retry = r.status === 429 || r.status >= 500 || /provider returned error|rate/i.test(j.error?.message || "");
      throw err;
    }
    const msg = j.choices?.[0]?.message || {};
    const text = msg.content || msg.reasoning || "";
    if (!text) throw new Error(`empty reply (finish: ${j.choices?.[0]?.finish_reason || "?"})`);
    return text;
  } finally { clearTimeout(timer); }
}

export async function edit(topics, { language = "English", keep = 6 } = {}) {
  if (!OR_KEY && !GEM_KEY) { console.log("[editor] no API key, skipping"); return null; }

  // short ids keep the prompt small and let us check the answer
  const lines = [];
  topics.forEach((t, ti) => {
    lines.push(`\n## T${ti} ${t.name}`);
    t.items.forEach((it, ii) => {
      const age = it.date ? Math.round((Date.now() - it.date) / 36e5) + "h" : "?";
      lines.push(`T${ti}.${ii} | ${it.title} | ${it.source || ""} | ${age}${it.image ? " | pic" : ""}${it.desc ? " | " + it.desc.slice(0, 100) : ""}`);
    });
  });

  const prompt = `You are the editor of a personal news feed for a car enthusiast and creator interested in these topics.
Below are candidate headlines grouped by topic (id | title | source | age | pic = has picture | snippet).

For EACH topic pick up to ${keep} stories, best first:
- prefer real news, reviews, releases and announcements from proper publications;
- drop clickbait, hashtag spam, "secret locations / where to find" farming, low-effort video reposts and off-topic items;
- NEVER keep two stories about the same event or announcement: keep only the best article about it;
- slightly prefer stories marked "pic" for the first spot;
- write a one-sentence summary (max 20 words) in ${language} for every story you keep.

Then write a "briefing": the 3-5 most important or interesting stories across ALL topics, each as a short headline (max 10 words) and one sentence (max 25 words) in ${language}, with the id of the story.

Reply with JSON only, no comments:
{"topics":{"T0":[{"id":"T0.3","summary":"..."}]},"briefing":[{"id":"T2.0","headline":"...","text":"..."}]}

Candidates:${lines.join("\n")}`;

  // list of {provider, model} to try: Gemini first (if key), then OpenRouter free models
  const OR = { api: OR_API, key: OR_KEY, name: "openrouter" }, GEM = { api: GEM_API, key: GEM_KEY, gemini: true, name: "gemini" };
  const tries = [];
  if (GEM_KEY) for (const m of await geminiModels()) tries.push([GEM, m]);
  if (OR_KEY) for (const m of [...PREFERRED, ...DEFAULTS, ...(await freeModels())].filter((m, i, a) => a.indexOf(m) === i)) tries.push([OR, m]);
  if (!tries.length) { console.log("[editor] no models available"); return null; }

  // one try per model (a rate-limited free model stays limited), at most 6 calls per update
  for (const [prov, model] of tries.slice(0, 6)) {
    try {
      console.log(`[editor] asking ${prov.name}: ${model}`);
      const out = extractJson(await ask(prov, model, prompt));
      const result = applyEdits(topics, out, keep);
      if (!result) throw new Error("answer didn't match the candidates");
      console.log(`[editor] done with ${model}`);
      return { ...result, model: prov.gemini ? "google/" + model + ":free" : model };
    } catch (e) {
      console.warn(`[editor] ${model} failed: ${e.message}`);
      if (e.retry && /5\d\d|HTTP 5/.test(e.message)) await sleep(10000);
    }
  }
  return null;
}

function applyEdits(topics, out, keep) {
  const byId = id => { const m = /^T(\d+)\.(\d+)$/.exec(String(id).trim()); return m ? topics[+m[1]]?.items[+m[2]] : null; };
  let touched = 0;
  const edited = topics.map((t, ti) => {
    const picks = Array.isArray(out.topics?.[`T${ti}`]) ? out.topics[`T${ti}`] : null;
    if (!picks) return t;
    const chosen = [];
    for (const p of picks) {
      const it = byId(p.id);
      if (it && it === t.items[Number(String(p.id).split(".")[1])] && !chosen.includes(it)) {
        chosen.push({ ...it, summary: String(p.summary || "").slice(0, 220) });
      }
    }
    if (chosen.length < 2) return t;   // too few picks: keep the unedited list
    touched++;
    return { ...t, items: chosen.slice(0, keep), edited: true };
  });
  if (!touched) return null;
  const briefing = (Array.isArray(out.briefing) ? out.briefing : []).map(b => {
    const it = byId(b.id);
    if (!it) return null;
    const topic = topics[+String(b.id).match(/^T(\d+)/)[1]].name;
    return { headline: String(b.headline || it.title).slice(0, 120), text: String(b.text || "").slice(0, 260), link: it.link, image: it.image || "", topic, source: it.source || "" };
  }).filter(Boolean).slice(0, 5);
  return { topics: edited, briefing };
}
