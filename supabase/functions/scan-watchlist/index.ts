// scan-watchlist: checks the public job boards of the companies on each user's watchlist and saves
// new postings as job leads.
//
// Called two ways:
//   - from the app (signed-in user's token in Authorization):  { action: 'scan', companyId? }  or  { action: 'detect', input }
//   - by pg_cron once a day (header x-cron-secret): { action: 'scan' } for every user. The secret is
//     generated inside the database and kept in Vault (supabase/cron.sql); this function reads it
//     through the service-role-only RPC watchlist_cron_secret().
//
// Deploy with JWT verification off (this function checks the token itself, and cron has no user token):
//   npx supabase functions deploy scan-watchlist --no-verify-jwt
import { createClient } from 'npm:@supabase/supabase-js@2';
import { ATS, fetchBoard, findBoardLinks, slugGuesses, titleFromSlug, validSlug } from './boards.js';

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const CORS = {
  'Access-Control-Allow-Origin': Deno.env.get('ALLOWED_ORIGIN') || '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json' } });

const must = <T>({ data, error }: { data: T; error: { message: string } | null }) => {
  if (error) throw new Error(error.message);
  return data;
};

let cronSecret = '';
async function getCronSecret() {
  if (!cronSecret) {
    const { data, error } = await admin.rpc('watchlist_cron_secret');
    if (!error && data) cronSecret = String(data);
  }
  return cronSecret;
}

function sameSecret(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Run fn over items with at most `n` at a time.
async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

// ---------- scanning ----------
type Company = { id: string; user_id: string; name: string; ats: string; slug: string; last_checked_at: string | null };
type Posting = { external_id: string; title: string; location: string; url: string; description: string; posted_at: string | null };

async function saveScan(c: Company, postings: Posting[]) {
  const existing = must(await admin.from('job_leads').select('external_id, closed_at').eq('company_id', c.id)) as
    { external_id: string; closed_at: string | null }[];
  const known = new Set(existing.map(r => r.external_id));
  const now = new Set(postings.map(p => p.external_id));

  const rows = postings.map(p => ({ ...p, user_id: c.user_id, company_id: c.id, source: c.ats, company_name: c.name, closed_at: null }));
  for (let i = 0; i < rows.length; i += 200) {
    must(await admin.from('job_leads').upsert(rows.slice(i, i + 200), { onConflict: 'company_id,external_id' }));
  }
  const gone = existing.filter(r => !r.closed_at && !now.has(r.external_id)).map(r => r.external_id);
  for (let i = 0; i < gone.length; i += 200) {
    must(await admin.from('job_leads').update({ closed_at: new Date().toISOString() })
      .eq('company_id', c.id).in('external_id', gone.slice(i, i + 200)));
  }
  return postings.filter(p => !known.has(p.external_id)).length;
}

async function scanCompanies(companies: Company[]) {
  const boards = new Map<string, Promise<Posting[] | null>>(); // the same board is fetched once per run
  const results = await pool(companies, 4, async c => {
    const key = `${c.ats}:${c.slug.toLowerCase()}`;
    if (!boards.has(key)) boards.set(key, fetchBoard(c.ats, c.slug));
    let newLeads = 0, error: string | null = null, open: number | null = null;
    try {
      const postings = await boards.get(key)!;
      if (postings === null) error = 'Job board not found. The company may have moved to another board.';
      else { newLeads = await saveScan(c, postings); open = postings.length; }
    } catch (e) {
      error = (e as Error).message;
    }
    await admin.from('watch_companies').update({
      last_checked_at: new Date().toISOString(), last_error: error, ...(open === null ? {} : { open_jobs: open }),
    }).eq('id', c.id);
    return { id: c.id, name: c.name, newLeads, error };
  });
  return {
    scanned: results.length,
    newLeads: results.reduce((n, r) => n + r.newLeads, 0),
    errors: results.filter(r => r.error).map(r => ({ id: r.id, name: r.name, error: r.error })),
  };
}

// ---------- finding a company's board from a link or a name ----------
function safePageUrl(input: string) {
  let u: URL;
  try { u = new URL(input.startsWith('http') ? input : `https://${input}`); } catch { return null; }
  const h = u.hostname;
  if (u.protocol !== 'https:' || !h.includes('.') || /^[\d.]+$/.test(h) || h.includes(':') || /(^|\.)(localhost|internal|local)$/.test(h)) return null;
  return u.toString();
}

async function readPage(url: string) {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'Mozilla/5.0 (resume-tailor watchlist)' } });
  if (!res.ok) throw new Error(`That page answered ${res.status}.`);
  return (await res.text()).slice(0, 2_000_000);
}

async function firstWorking(candidates: { ats: string; slug: string }[]) {
  let fallback = null;
  for (const c of candidates.slice(0, 12)) {
    try {
      const jobs = await fetchBoard(c.ats, c.slug);
      if (jobs === null) continue;
      if (jobs.length) return { ...c, openJobs: jobs.length };
      fallback ??= { ...c, openJobs: 0 }; // board exists but has no openings right now
    } catch { /* try the next one */ }
  }
  return fallback;
}

async function detect(input: string) {
  input = input.trim();
  if (!input) throw new Error('Paste a careers page link or type the company name.');
  const looksLikeUrl = /^https?:\/\//i.test(input) || /^[\w-]+(\.[\w-]+)+(\/|$)/.test(input);

  if (looksLikeUrl) {
    const direct = findBoardLinks(input);
    if (direct.length) {
      const hit = await firstWorking(direct);
      if (hit) return { ...hit, name: titleFromSlug(hit.slug) };
      throw new Error('That job board link didn\'t work. Check it opens in your browser.');
    }
    const url = safePageUrl(input);
    if (!url) throw new Error('That doesn\'t look like a public https link.');
    const found = findBoardLinks(await readPage(url));
    const hit = await firstWorking(found);
    if (hit) return { ...hit, name: titleFromSlug(new URL(url).hostname.replace(/^(www|careers|jobs)\./, '').split('.')[0]) };
    throw new Error('No Greenhouse, Lever or Ashby board found on that page. Open the company\'s job list and paste the link of one posting instead.');
  }

  const guesses = slugGuesses(input).flatMap(slug => ATS.map(ats => ({ ats, slug })));
  const hit = await firstWorking(guesses);
  if (hit) return { ...hit, name: input };
  throw new Error(`Couldn't find a Greenhouse, Lever or Ashby board for "${input}". Paste their careers page link instead.`);
}

// ---------- entry point ----------
Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return reply({ error: 'POST only' }, 405);
  let body: { action?: string; companyId?: string; input?: string } = {};
  try { body = await req.json(); } catch { /* empty body */ }

  try {
    // Daily run for everyone
    const cron = req.headers.get('x-cron-secret') || '';
    if (cron) {
      if (!sameSecret(cron, await getCronSecret())) return reply({ error: 'Bad cron secret' }, 401);
      const companies = must(await admin.from('watch_companies').select('id, user_id, name, ats, slug, last_checked_at')) as Company[];
      return reply(await scanCompanies(companies));
    }

    // Signed-in user
    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const { data: { user } } = await admin.auth.getUser(token);
    if (!user) return reply({ error: 'Sign in first' }, 401);

    if (body.action === 'detect') return reply(await detect(String(body.input || '')));

    if (body.action === 'scan') {
      let q = admin.from('watch_companies').select('id, user_id, name, ats, slug, last_checked_at').eq('user_id', user.id);
      if (body.companyId) q = q.eq('id', body.companyId);
      let companies = must(await q) as Company[];
      // "Check all now" more than once in a couple of minutes: skip boards that were just checked.
      if (!body.companyId) {
        const recent = Date.now() - 2 * 60_000;
        companies = companies.filter(c => !c.last_checked_at || Date.parse(c.last_checked_at) < recent);
      }
      companies = companies.filter(c => ATS.includes(c.ats) && validSlug(c.slug));
      return reply(await scanCompanies(companies));
    }
    return reply({ error: 'Unknown action' }, 400);
  } catch (e) {
    return reply({ error: (e as Error).message }, 500);
  }
});
