// تشغيل: انظر الخطوات في الرسالة. يتطلب Node 18+
const http = require('http'), fs = require('fs'), path = require('path');
const YT_KEY = process.env.YT_API_KEY, AI_KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = 'claude-sonnet-4-6', MAX_AI = 300, MAX_FETCH = 50000;

// ---------- YouTube ----------
async function yt(endpoint, params) {
  const u = new URL('https://www.googleapis.com/youtube/v3/' + endpoint);
  Object.entries({ ...params, key: YT_KEY }).forEach(([k, v]) => v && u.searchParams.set(k, v));
  const r = await fetch(u);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}
async function getVideo(id) {
  const v = await yt('videos', { part: 'snippet', id });
  if (!v.items.length) throw new Error('video not found');
  const { title, description } = v.items[0].snippet;
  const comments = [];
  let pageToken;
  while (comments.length < MAX_FETCH) {
    const r = await yt('commentThreads', { part: 'snippet', videoId: id, maxResults: 100,
      order: 'relevance', textFormat: 'plainText', pageToken });
    r.items.forEach(it => comments.push(
      it.snippet.topLevelComment.snippet.textDisplay.replace(/\s+/g, ' ').trim()));
    pageToken = r.nextPageToken;
    if (!pageToken) break;
  }
  return { title, description, comments };
}

// ---------- Claude ----------
async function claude(system, user, max = 4000) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': AI_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: max, system, messages: [{ role: 'user', content: user }] })
  });
  const j = await r.json();
  if (!r.ok) throw new Error(JSON.stringify(j));
  return j.content.map(b => b.text || '').join('');
}
const parse = t => JSON.parse(t.replace(/```json|```/g, '').trim());

// Video AI: يفهم موضوع الفيديو وهدفه
async function videoAI(v) {
  const out = await claude(
    'You are Video AI. From the video title and description, return ONLY JSON: ' +
    '{"topic":"...","goal":"...","questions":["questions the creator asks the audience"]}. Write values in Arabic.',
    `Title: ${v.title}\nDescription: ${v.description.slice(0, 2000)}`, 800);
  return parse(out);
}

// Comment AI: يصنّف كل تعليق ويعطيه درجة فائدة
async function commentAI(ctx, comments) {
  const CHUNK = 80, jobs = [];
  for (let s = 0; s < comments.length; s += CHUNK) {
    const part = comments.slice(s, s + CHUNK);
    jobs.push(claude(
      'You are Comment AI. Classify each YouTube comment using the video context. Categories (use exactly): ' +
      'positive, negative, suggestion, question, constructive (criticism with a useful point), ' +
      'off (unrelated to the video), spam. "s" is usefulness to the creator, 0-100. ' +
      'Return ONLY a JSON array: [{"i":0,"c":"positive","s":35}, ...] with one entry per comment.',
      JSON.stringify({ video: ctx, comments: part.map((t, i) => ({ i, t })) }), 4000
    ).then(parse).then(arr => part.map((t, i) => {
      const a = arr.find(x => x.i === i) || {};
      return { t, c: a.c || 'off', s: a.s ?? 0 };
    })));
  }
  return (await Promise.all(jobs)).flat();
}

// Report AI: التقرير والجواب على سؤال المبدع
async function reportAI(ctx, ask, items) {
  const sample = items.filter(x => x.c !== 'spam').sort((a, b) => b.s - a.s).slice(0, 150)
    .map(x => `[${x.c}] ${x.t.slice(0, 200)}`).join('\n');
  const out = await claude(
    'You are Report AI. Answer the creator\'s question using ONLY the classified comments. ' +
    'Return ONLY JSON {"answer":"...","why":"..."} in Arabic: "answer" is a direct answer with counts, ' +
    '"why" explains the evidence behind it.',
    `Video: ${JSON.stringify(ctx)}\nCreator question: ${ask}\nComments:\n${sample}`, 1200);
  return parse(out);
}

// Questions AI
async function questionsAI(q, ctx, items) {
  const all = items.filter(x => x.c !== 'spam').map(x => `[${x.c}] ${x.t.slice(0, 200)}`).join('\n');
  return claude(
    'You are Questions AI. Answer in Arabic ONLY from the provided comments and video context. ' +
    'If the comments do not contain the answer, say so. Mention approximate counts and quote 1-3 short comments.',
    `Video: ${JSON.stringify(ctx)}\nComments:\n${all}\n\nQuestion: ${q}`, 1200);
}

// ---------- Server ----------
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const body = req => new Promise(ok => { let d = ''; req.on('data', c => d += c); req.on('end', () => ok(JSON.parse(d || '{}'))); });

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/analyze') {
      const v = await getVideo(url.searchParams.get('v'));
      try {
        if (!AI_KEY) throw new Error('no Claude key');
        const ctx = await videoAI(v);
        const items = await commentAI(ctx, v.comments.slice(0, MAX_AI));
        const report = await reportAI(ctx, url.searchParams.get('ask') || ctx.questions?.[0] || '', items);
        return send(res, 200, { title: v.title, description: v.description, ctx, items, report });
      } catch (e) {
        // وضع مجاني: نرجع التعليقات فقط، والصفحة تحلّلها بالقواعد
        console.log('Claude غير متاح، الوضع المجاني:', String(e.message).slice(0, 150));
        return send(res, 200, { title: v.title, description: v.description, ctx: { topic: v.title }, items: v.comments.map(t => ({ t })), report: null });
      }
    }
    if (url.pathname === '/api/ask' && req.method === 'POST') {
      const { q, ctx, items } = await body(req);
      return send(res, 200, { answer: await questionsAI(q, ctx, items) });
    }
  } catch (e) { return send(res, 500, { error: String(e.message) }); }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(path.join(__dirname, 'commentmind.html')));
}).listen(3000, () => console.log('http://localhost:3000'));
