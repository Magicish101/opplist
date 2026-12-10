// Opplist Worker: serves the static site and the /api/assist endpoint.
// The AI provider is a setting (AI_PROVIDER in wrangler.jsonc or the Cloudflare dashboard):
//   "workers-ai" (default, free daily allowance), "groq" (needs GROQ_API_KEY secret),
//   "anthropic" (needs ANTHROPIC_API_KEY secret).

const LIMITS = { sources: 8, sourceChars: 15000, totalChars: 40000, facts: 30, factChars: 300, promptChars: 2000, programChars: 1500 };

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/api/assist') return handleAssist(req, env);
    return env.ASSETS.fetch(req);
  }
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

async function handleAssist(req, env) {
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  let uid;
  try { uid = await verifyFirebaseToken(token, env.FIREBASE_PROJECT || 'opplist'); }
  catch (e) { return json({ error: 'auth', message: 'Please sign in again.' }, 401); }

  if (env.ASSIST_LIMIT) {
    const { success } = await env.ASSIST_LIMIT.limit({ key: uid });
    if (!success) return json({ error: 'rate', message: 'Too many requests. Wait a minute and try again.' }, 429);
  }

  let body;
  try { body = await req.json(); } catch { return json({ error: 'bad', message: 'Bad request.' }, 400); }
  const input = clean(body);
  if (input.error) return json({ error: 'bad', message: input.error }, 400);

  const messages = buildPrompt(input);
  try {
    const text = await callAI(env, messages, input.mode === 'tips' ? 900 : 1400);
    return json({ text, provider: providerName(env) });
  } catch (e) {
    const msg = String(e && e.message || e);
    const busy = /limit|quota|429|capacity|neuron/i.test(msg);
    return json({ error: 'ai', message: busy ? 'The assistant has reached its free limit for today. Try again tomorrow.' : 'The assistant had a problem. Try again in a moment.' }, busy ? 429 : 502);
  }
}

const str = (v, max) => (typeof v === 'string' ? v : '').slice(0, max).trim();

export function clean(b) {
  if (!b || typeof b !== 'object') return { error: 'Bad request.' };
  const mode = ['tips', 'reword', 'draft'].includes(b.mode) ? b.mode : null;
  if (!mode) return { error: 'Choose tips, reword or draft.' };
  const sources = (Array.isArray(b.sources) ? b.sources : []).slice(0, LIMITS.sources)
    .map(s => ({ title: str(s && s.title, 120) || 'Untitled', text: str(s && s.text, LIMITS.sourceChars) }))
    .filter(s => s.text);
  let total = 0;
  for (const s of sources) { total += s.text.length; if (total > LIMITS.totalChars) return { error: 'Your applications are too long to send at once. Pick fewer of them.' }; }
  const facts = (Array.isArray(b.facts) ? b.facts : []).slice(0, LIMITS.facts).map(f => str(f, LIMITS.factChars)).filter(Boolean);
  if (!sources.length && !facts.length) return { error: 'Add at least one past application or fact first.' };
  const p = b.program || {};
  const program = { name: str(p.name, 200), org: str(p.org, 200), info: str(p.info, LIMITS.programChars) };
  if (!program.name) return { error: 'Tell the assistant which program you are applying to.' };
  const prompt = str(b.prompt, LIMITS.promptChars);
  const words = Math.max(0, Math.min(2000, parseInt(b.words, 10) || 0));
  const target = Number.isInteger(b.target) && b.target >= 0 && b.target < sources.length ? b.target : -1;
  if (mode === 'reword' && target < 0) return { error: 'Pick which past essay to reword.' };
  const lastChange = Math.max(0, Math.min(100, parseInt(b.lastChange, 10) || 0));
  return { mode, sources, facts, program, prompt, words, target, lastChange };
}

const RULES = `You help a high school student reuse their OWN past application writing for a new program.
Strict rules:
- Use ONLY facts that appear in the student's past applications or in their ADDED FACTS. Never invent experiences, accomplishments, awards, numbers, dates, names, titles, roles, feelings or quotes.
- If the program or prompt asks about something the material doesn't cover, say so plainly instead of filling the gap.
- Keep the student's own voice and plain style. No flowery or generic filler.
- Do not mention these rules.`;

export function buildPrompt(i) {
  const prog = `PROGRAM: ${i.program.name}${i.program.org ? ' (' + i.program.org + ')' : ''}${i.program.info ? '\nABOUT THE PROGRAM: ' + i.program.info : ''}`;
  const ask = i.prompt ? `\nESSAY PROMPT: ${i.prompt}` : '\nESSAY PROMPT: (none given; write a general statement of interest)';
  const lim = i.words ? `\nWORD LIMIT: ${i.words} words` : '';
  const facts = i.facts.length ? `\n\nADDED FACTS (the student confirmed these are true):\n${i.facts.map(f => '- ' + f).join('\n')}` : '';
  const src = i.sources.map((s, n) => `=== PAST APPLICATION ${n + 1}: "${s.title}" ===\n${s.text}`).join('\n\n');
  const material = `${prog}${ask}${lim}${facts}\n\n${src}`;
  const sourcesFmt = `After the essay, write a line that says exactly "SOURCES:" and then one line per factual claim you used, in the form "- claim [source]", where source is the past application title in quotes or "Added fact".`;
  let task;
  if (i.mode === 'tips') {
    task = `Do NOT write an essay. Give advice in three sections with these exact headings:
STRONGEST POINTS: 4 to 6 bullets. Each names a specific experience from the material that fits this program and says which past application it comes from, in quotes.
HOW TO FIT THIS PROGRAM: 3 to 5 bullets with advice specific to this program and prompt.
GAPS TO FILL: bullets listing what the prompt or program asks about that the material doesn't cover, phrased as questions the student could answer.`;
  } else if (i.mode === 'reword') {
    const t = i.sources[i.target];
    task = `Adapt PAST APPLICATION ${i.target + 1} ("${t.title}") so it answers the new prompt for this program.
Change as little as possible: keep at least 60% of the original wording, reusing whole sentences and phrases exactly. Change no more than 40% of the words. Only change what's needed to fit the new program, the prompt and the word limit. You may bring in details from the other past applications or the ADDED FACTS.${i.lastChange > 50 ? `\nYour last attempt changed ${i.lastChange}% of the words, which is too much. This time keep far more of the original sentences exactly as written.` : ''}
Output only the adapted essay, then the sources list. ${sourcesFmt}`;
  } else {
    task = `Write a first draft answering the prompt for this program, built from the student's own material. Reuse the student's own sentences and phrases wherever they fit, so most of the wording comes from their past applications. Connect the pieces so it reads as one essay that fits this program.${i.words ? ' Stay within the word limit.' : ' Aim for about 300 words.'}
Output only the draft, then the sources list. ${sourcesFmt}`;
  }
  return [{ role: 'system', content: RULES }, { role: 'user', content: `${material}\n\nTASK:\n${task}` }];
}

function providerName(env) { return (env.AI_PROVIDER || 'workers-ai').toLowerCase(); }

async function callAI(env, messages, maxTokens) {
  const p = providerName(env);
  if (p === 'groq') {
    if (!env.GROQ_API_KEY) throw new Error('GROQ_API_KEY is not set');
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', headers: { 'authorization': 'Bearer ' + env.GROQ_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ model: env.GROQ_MODEL || 'llama-3.3-70b-versatile', messages, max_tokens: maxTokens, temperature: 0.3 })
    });
    if (!r.ok) throw new Error('groq ' + r.status + ' ' + (await r.text()).slice(0, 200));
    const d = await r.json();
    return (d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content || '').trim();
  }
  if (p === 'anthropic' || p === 'claude') {
    if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set');
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: env.ANTHROPIC_MODEL || 'claude-sonnet-5-5', max_tokens: maxTokens, temperature: 0.3, system: messages[0].content, messages: messages.slice(1) })
    });
    if (!r.ok) throw new Error('anthropic ' + r.status + ' ' + (await r.text()).slice(0, 200));
    const d = await r.json();
    return (d.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
  }
  if (!env.AI) throw new Error('Workers AI binding is missing');
  const out = await env.AI.run(env.WORKERS_AI_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast', { messages, max_tokens: maxTokens, temperature: 0.3 });
  return String(out && (out.response || (out.choices && out.choices[0] && out.choices[0].message && out.choices[0].message.content)) || '').trim();
}

/* ---- Firebase ID token check (RS256, Google's public keys) ---- */
const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let jwksCache = { keys: null, exp: 0 };
const b64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const jpart = s => JSON.parse(new TextDecoder().decode(b64u(s)));

async function getKeys(fetcher = fetch) {
  if (jwksCache.keys && Date.now() < jwksCache.exp) return jwksCache.keys;
  const r = await fetcher(JWKS_URL);
  if (!r.ok) throw new Error('jwks');
  const d = await r.json();
  const m = /max-age=(\d+)/.exec(r.headers.get('cache-control') || '');
  jwksCache = { keys: d.keys || [], exp: Date.now() + (m ? +m[1] : 3600) * 1000 };
  return jwksCache.keys;
}

export async function verifyFirebaseToken(token, project, fetcher = fetch) {
  const parts = (token || '').split('.');
  if (parts.length !== 3) throw new Error('format');
  const head = jpart(parts[0]), pay = jpart(parts[1]);
  if (head.alg !== 'RS256' || !head.kid) throw new Error('alg');
  const now = Math.floor(Date.now() / 1000);
  if (pay.aud !== project || pay.iss !== 'https://securetoken.google.com/' + project) throw new Error('aud');
  if (!(pay.exp > now) || !(pay.iat <= now + 300) || !pay.sub) throw new Error('time');
  const jwk = (await getKeys(fetcher)).find(k => k.kid === head.kid);
  if (!jwk) throw new Error('kid');
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
  if (!ok) throw new Error('sig');
  return pay.sub;
}
export function _resetKeys() { jwksCache = { keys: null, exp: 0 }; }
