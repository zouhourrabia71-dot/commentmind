// CommentMind AI - خادم Node (يتطلب Node 18+)
// متغيرات البيئة: YT_API_KEY (مطلوب)، ANTHROPIC_API_KEY (اختياري: يفعّل الذكاء الاصطناعي داخل الموقع)
// اختيارية: MAX_FETCH, MAX_AI, RATE_LIMIT, CLAUDE_MODEL, PORT
const http = require('http'), fs = require('fs'), path = require('path');
const YT_KEY = process.env.YT_API_KEY, AI_KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-4-6';
const MAX_AI = +process.env.MAX_AI || 400, MAX_FETCH = +process.env.MAX_FETCH || 5000, RATE = +process.env.RATE_LIMIT || 30;

// ---------- YouTube ----------
async function yt(endpoint, params) {
  const u = new URL('https://www.googleapis.com/youtube/v3/' + endpoint);
  Object.entries({ ...params, key: YT_KEY }).forEach(([k, v]) => v && u.searchParams.set(k, v));
  const r = await fetch(u);
  if (!r.ok) throw new Error((await r.text()).slice(0, 300));
  return r.json();
}
async function getVideo(id) {
  const v = await yt('videos', { part: 'snippet', id });
  if (!v.items.length) throw new Error('video not found');
  const { title, description } = v.items[0].snippet, comments = [];
  let pageToken;
  while (comments.length < MAX_FETCH) {
    const r = await yt('commentThreads', { part: 'snippet', videoId: id, maxResults: 100, order: 'relevance', textFormat: 'plainText', pageToken });
    r.items.forEach(it => comments.push(it.snippet.topLevelComment.snippet.textDisplay.replace(/\s+/g, ' ').trim()));
    pageToken = r.nextPageToken;
    if (!pageToken) break;
  }
  return { title, description, comments };
}

// ---------- حماية وتخزين مؤقت ----------
const hits = new Map(), cache = new Map();
function allow(ip) {
  const now = Date.now(), arr = (hits.get(ip) || []).filter(t => now - t < 3600e3);
  if (arr.length >= RATE) { hits.set(ip, arr); return false; }
  arr.push(now); hits.set(ip, arr); return true;
}
async function getVideoCached(id) {
  const c = cache.get(id);
  if (c && Date.now() - c.t < 600e3) return c.v;
  const v = await getVideo(id);
  if (cache.size > 30) cache.delete(cache.keys().next().value);
  cache.set(id, { t: Date.now(), v });
  return v;
}

// ---------- Claude (اختياري) ----------
async function claude(system, user, max = 4000) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': AI_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: max, system, messages: [{ role: 'user', content: user }] })
  });
  const j = await r.json();
  if (!r.ok) throw new Error(JSON.stringify(j).slice(0, 300));
  return j.content.map(b => b.text || '').join('');
}
const parse = t => JSON.parse(t.replace(/```json|```/g, '').trim());
const KEYS = ['positive', 'negative', 'suggestion', 'question', 'constructive', 'off', 'spam'];
const LNAME = { ar: 'Arabic', en: 'English', fr: 'French' };

async function videoAI(title, desc, ln) {
  if (!title && !desc) return {};
  return parse(await claude('You are Video AI. Return ONLY JSON: {"topic":"one short ' + ln + ' sentence naming the video subject","goal":"one short ' + ln + ' sentence: what the creator wants from the audience","questions":["every question or call to action the creator addresses to viewers, in ' + ln + '"],"terms":["up to 8 key names or terms comments may mention"]}.',
    `Title: ${title}\nDescription: ${String(desc).slice(0, 2500)}`, 800));
}
const ctxStr = (title, c, ask) => `Video title: "${title}". Topic: "${c.topic || ''}". Creator goal: "${c.goal || ''}". Key terms: ${(c.terms || []).join(', ') || '-'}. Creator question to the audience: "${ask}".`;

async function commentAI(ctx, comments, ln) {
  const parts = [];
  for (let i = 0; i < comments.length; i += 60) parts.push(comments.slice(i, i + 60));
  const sys = 'You are Comment AI, an expert analyst of Arabic and multilingual YouTube comments. Classify EVERY numbered comment. Fields: c = positive | negative | suggestion | question | constructive | off | spam (constructive = specific actionable criticism; suggestion = asks for or recommends something, or answers the creator question; question = needs an answer; negative = dislike without useful detail; positive = praise without actionable detail; off = unrelated to the video; spam = ads, links, self-promotion, bots). m = tone pos | neg | neu. s = usefulness 0-100 (spam 0, off 5-15, generic praise 15-35, specific praise 40-60, question 50-75, specific suggestion 70-90, specific constructive criticism 80-100). t = 0-2 short ' + ln + ' topic tags. Judge meaning, not keywords; negation flips tone; sarcasm is negative; praise mixed with a specific criticism is constructive. Return ONLY JSON {"items":[{"i":0,"c":"...","m":"...","s":0,"t":[]}]}, one item per comment.';
  const out = [];
  for (let i = 0; i < parts.length; i += 3) {
    const res = await Promise.all(parts.slice(i, i + 3).map(async p => {
      try { return parse(await claude(sys, `Video context: ${ctx}\n\nComments:\n` + p.map((t, k) => `${k}: ${t.slice(0, 220)}`).join('\n'))).items || []; }
      catch (e) { return []; }
    }));
    res.forEach((it, k) => parts[i + k].forEach((t, j) => {
      const a = it.find(x => x.i === j);
      out.push(a && KEYS.includes(a.c) ? { t, c: a.c, m: ['pos', 'neg', 'neu'].includes(a.m) ? a.m : 'neu', s: Math.max(0, Math.min(100, +a.s || 0)), tp: Array.isArray(a.t) ? a.t.slice(0, 2) : [] } : { t, c: 'off', m: 'neu', s: 10, tp: [], fb: true });
    }));
  }
  return out;
}
function digest(items) {
  const cnt = {}; KEYS.forEach(k => cnt[k] = 0); items.forEach(d => cnt[d.c]++);
  const tone = { pos: 0, neg: 0, neu: 0 }; items.forEach(d => { if (d.c !== 'spam' && d.c !== 'off') tone[d.m]++; });
  const tp = {}; items.forEach(d => (d.tp || []).forEach(x => tp[x] = (tp[x] || 0) + 1));
  const best = (k, n) => items.filter(d => d.c === k).sort((a, b) => b.s - a.s).slice(0, n).map(d => '- ' + d.t.slice(0, 200)).join('\n') || '(none)';
  return `Total: ${items.length}. Counts: ${KEYS.map(k => k + '=' + cnt[k]).join(', ')}. Tone: pos=${tone.pos}, neg=${tone.neg}, neu=${tone.neu}. Top topics: ${Object.entries(tp).sort((a, b) => b[1] - a[1]).slice(0, 8).map(x => x[0] + ' (' + x[1] + ')').join(', ')}.\n\nConstructive:\n${best('constructive', 8)}\n\nSuggestions:\n${best('suggestion', 12)}\n\nQuestions:\n${best('question', 6)}\n\nNegative:\n${best('negative', 5)}\n\nPositive:\n${best('positive', 5)}`;
}
const SEC = {
  ar: '1) ملخص عام 2) الجواب عن سؤالك للجمهور 3) أبرز الإيجابيات 4) أبرز الانتقادات 5) ما تحسّنه في الفيديو القادم 6) لماذا وصلت لهذه النتائج',
  en: '1) General summary 2) Answer to your question to the audience 3) Main positives 4) Main criticisms 5) What to improve next time 6) Why these results',
  fr: '1) Résumé général 2) Réponse à votre question 3) Points positifs 4) Critiques principales 5) À améliorer 6) Pourquoi ces résultats'
};
const reportAI = (ctx, items, ln, lang) => claude('You are Report AI. Write in ' + ln + ' a clear, accurate report for a YouTube creator. Use ONLY the figures and comments provided and never invent counts. Sections: ' + (SEC[lang] || SEC.ar) + '. Quote 2-3 supporting comments. Plain text only: short lines starting with "-", no markdown symbols.', `Video context: ${ctx}\n${digest(items)}`, 1500);
const askAI = (q, ctx, items, ln) => claude('You are Questions AI. Answer in ' + ln + ' ONLY from the figures and comments provided. If they do not contain the answer, say so. Mention approximate counts and quote 1-3 short comments. Plain text.',
  `Video context: ${ctx}\n${digest(items)}\n\nComments:\n` + items.filter(d => d.c !== 'spam').slice(0, 250).map(d => `[${d.c}] ${d.t.slice(0, 200)}`).join('\n') + `\n\nQuestion: ${q}`, 1200);

// ---------- Gemini (اختياري: ذكاء اصطناعي عبر الخادم؛ المفتاح لا يغادر الخادم أبدًا) ----------
const GEMINI_KEY = process.env.GEMINI_API_KEY, GEMINI_BASE = process.env.GEMINI_BASE || 'https://generativelanguage.googleapis.com/v1beta';
// أسماء النماذج تتغير كثيرًا: نجرّب القائمة بالترتيب ونتذكر أول نموذج ينجح. يمكنك تحديد نموذجك بالمتغير GEMINI_MODEL
const MODELS = [process.env.GEMINI_MODEL, 'gemini-flash-lite-latest', 'gemini-flash-latest', 'gemini-3.5-flash-lite', 'gemini-2.5-flash-lite', 'gemini-2.5-flash'].filter(Boolean);
const GAP = +process.env.GEMINI_GAP_MS || 4200, DAILY = +process.env.DAILY_AI || 200, RATE_AI = +process.env.RATE_AI || 60;
const ALLOW = (process.env.ALLOW_ORIGIN || 'https://zouhourrabia71-dot.github.io').split(',').map(s => s.trim());
let good = null, nextAt = 0, day = '', dayN = 0;
const aiHits = new Map(), sleep = ms => new Promise(r => setTimeout(r, ms));
async function gemini(prompt, wantJson) {
  const today = new Date().toISOString().slice(0, 10);
  if (day !== today) { day = today; dayN = 0; }
  if (dayN >= DAILY) { const e = new Error('daily AI limit reached'); e.status = 429; throw e; }
  dayN++;
  const now = Date.now(), slot = Math.max(nextAt, now); nextAt = slot + GAP;   // مسافة بين الطلبات لتفادي حدّ الدقيقة المجاني
  if (slot > now) await sleep(slot - now);
  const order = good ? [good, ...MODELS.filter(m => m !== good)] : MODELS;
  let last = new Error('no model available');
  for (const m of order) {
    const r = await fetch(`${GEMINI_BASE}/models/${m}:generateContent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.2, maxOutputTokens: 8192, ...(wantJson ? { responseMimeType: 'application/json' } : {}) } })
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      const t = ((((j.candidates || [])[0] || {}).content || {}).parts || []).map(p => p.text || '').join('');
      if (t) { good = m; return t; }
      last = new Error('empty response'); last.status = 502; continue;
    }
    last = new Error((j.error && j.error.message) || ('HTTP ' + r.status)); last.status = r.status;
    if (![404, 429, 503].includes(r.status)) break;      // 400/401/403: تجربة نموذج آخر لن تفيد
  }
  throw last;
}
const okOrigin = req => { const o = req.headers.origin; if (!o) return true; try { return ALLOW.includes(o) || new URL(o).host === req.headers.host; } catch (e) { return false; } };

// ---------- الخادم ----------
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const body = req => new Promise((ok, no) => { let d = ''; req.on('data', c => { d += c; if (d.length > 5e6) { no(new Error('too large')); req.destroy(); } }); req.on('end', () => { try { ok(JSON.parse(d || '{}')); } catch (e) { no(e); } }); });
const ipOf = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const origin = req.headers.origin;
  if (origin && ALLOW.includes(origin)) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type'); res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS'); }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  try {
    if (url.pathname === '/api/status') return send(res, 200, { ai: !!AI_KEY, gemini: !!GEMINI_KEY });
    if (url.pathname === '/api/ai-test') {                      // افتح هذا العنوان في المتصفح لتتأكد أن Gemini يعمل
      if (!GEMINI_KEY) return send(res, 501, { ok: false, error: 'GEMINI_API_KEY is not set' });
      if (!allow(ipOf(req))) return send(res, 429, { ok: false, error: 'Too many requests' });
      try { const t = await gemini('Reply with the single word: ok', false); return send(res, 200, { ok: true, model: good, reply: t.slice(0, 40) }); }
      catch (e) { return send(res, 200, { ok: false, error: String(e.message).slice(0, 300) }); }
    }
    if (url.pathname === '/api/ai' && req.method === 'POST') {
      if (!GEMINI_KEY) return send(res, 501, { error: 'Gemini key not configured' });
      if (!okOrigin(req)) return send(res, 403, { error: 'origin not allowed' });
      const ip = ipOf(req), now = Date.now(), arr = (aiHits.get(ip) || []).filter(t => now - t < 3600e3);
      if (arr.length >= RATE_AI) return send(res, 429, { error: 'Too many AI requests, try later' });
      arr.push(now); aiHits.set(ip, arr);
      const b = await body(req), prompt = String(b.prompt || '');
      if (!prompt || prompt.length > 100000) return send(res, 400, { error: 'bad prompt' });
      try { return send(res, 200, { text: await gemini(prompt, !!b.json) }); }
      catch (e) { return send(res, e.status === 429 ? 429 : 502, { error: String(e.message).slice(0, 300) }); }
    }
    if (url.pathname === '/api/video') {
      const id = url.searchParams.get('v') || '';
      if (!/^[\w-]{11}$/.test(id)) return send(res, 400, { error: 'invalid video id' });
      if (!allow(ipOf(req))) return send(res, 429, { error: 'Too many requests / طلبات كثيرة' });
      return send(res, 200, await getVideoCached(id));
    }
    if (url.pathname === '/api/analyze' && req.method === 'POST') {
      if (!AI_KEY) return send(res, 501, { error: 'AI key not configured' });
      if (!allow(ipOf(req))) return send(res, 429, { error: 'Too many requests / طلبات كثيرة' });
      const b = await body(req), lang = LNAME[b.lang] ? b.lang : 'ar', ln = LNAME[lang];
      const all = (b.comments || []).map(String), L = all.slice(0, MAX_AI);
      const v = await videoAI(b.title || '', b.description || '', ln);
      const ctx = ctxStr(b.title || '', { ...v, topic: b.topic || v.topic }, b.ask || (v.questions || [])[0] || '');
      const items = await commentAI(ctx, L, ln);
      const report = await reportAI(ctx, items, ln, lang);
      return send(res, 200, { ctx: v, items, report, cut: all.length > L.length });
    }
    if (url.pathname === '/api/ask' && req.method === 'POST') {
      if (!AI_KEY) return send(res, 501, { error: 'AI key not configured' });
      if (!allow(ipOf(req))) return send(res, 429, { error: 'Too many requests / طلبات كثيرة' });
      const b = await body(req), ln = LNAME[b.lang] || 'Arabic';
      return send(res, 200, { answer: await askAI(String(b.q || ''), String(b.ctx || ''), b.items || [], ln) });
    }
  } catch (e) { return send(res, 500, { error: String(e.message).slice(0, 400) }); }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(path.join(__dirname, 'commentmind.html'), 'utf8').replace('</head>', '<script>window.CM_SITE=true</script></head>'));
}).listen(process.env.PORT || 3000, () => console.log('CommentMind running on port ' + (process.env.PORT || 3000)));
