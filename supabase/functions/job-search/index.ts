// job-search: the "agent" step. For each user with a search profile it
//   1. searches job sources by the profile's roles/locations (Himalayas for remote, Adzuna for local),
//   2. scores new job leads (from search AND the watchlist) against the resume with Claude.
//
// Called two ways:
//   - from the app (signed-in user's token): { action: 'run' } (search + score) or { action: 'score' }
//   - by pg_cron daily (header x-cron-secret, same Vault secret as scan-watchlist): every user
//
// Secrets (Edge Functions → Secrets):
//   ANTHROPIC_API_KEY  required for scoring (set a monthly spend limit in the Anthropic console)
//   ADZUNA_APP_ID, ADZUNA_APP_KEY  optional, enables Adzuna (free at developer.adzuna.com)
//   SCORE_MODEL (default claude-haiku-5-5), SCORE_DAILY_LIMIT (default 100 leads per user per day)
// Deploy with JWT verification off (it checks the token itself):
//   npx supabase functions deploy job-search --no-verify-jwt
import { createClient } from 'npm:@supabase/supabase-js@2';
import {
  adzunaUrl, dealbreakerHit, fromAdzuna, fromHimalayas, himalayasUrl, parseScores, readProfile, SCORE_SYSTEM, scorePrompt,
} from './sources.js';

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const env = (k: string, d = '') => Deno.env.get(k) || d;

const CORS = {
  'Access-Control-Allow-Origin': env('ALLOWED_ORIGIN', '*'),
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
async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}
async function getJson(url: string) {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res.json();
}

type Lead = {
  source: string; external_id: string; title: string; company_name: string; location: string; url: string;
  description: string; salary: string; posted_at: string | null; expires_at: string | null;
};
type UserRow = { user_id: string; settings: { profile?: Record<string, unknown> }; resume: { text?: string } };
const CURRENCY: Record<string, string> = { CA: 'CAD', US: 'USD', GB: 'GBP', AU: 'AUD', DE: 'EUR', FR: 'EUR', NL: 'EUR' };

// ---------- 1. search ----------
async function search(u: UserRow) {
  const p = readProfile(u.settings?.profile);
  if (!p.roles.length) return { found: 0, newLeads: 0, errors: ['Add target roles in your search profile.'] };
  const tasks: { label: string; run: () => Promise<Lead[]> }[] = [];
  if (p.remote) {
    for (const role of p.roles) tasks.push({ label: `Himalayas "${role}"`, run: async () => fromHimalayas(await getJson(himalayasUrl(role, p.country))) });
  }
  const appId = env('ADZUNA_APP_ID'), appKey = env('ADZUNA_APP_KEY');
  if (appId && appKey) {
    const places = p.locations.length ? p.locations : [''];
    for (const role of p.roles) for (const where of places) {
      tasks.push({
        label: `Adzuna "${role}"${where ? ` in ${where}` : ''}`,
        run: async () => fromAdzuna(await getJson(adzunaUrl({ appId, appKey, country: p.country, role, where })), CURRENCY[p.country]),
      });
    }
  }
  const errors: string[] = [];
  const batches = await pool(tasks, 3, async t => {
    try { return await t.run(); } catch (e) { errors.push(`${t.label}: ${(e as Error).message}`); return []; }
  });
  const byKey = new Map<string, Lead>();
  for (const l of batches.flat()) byKey.set(`${l.source}:${l.external_id}`, l);
  const leads = [...byKey.values()];
  if (!leads.length) return { found: 0, newLeads: 0, errors };

  // Count what's new, then upsert without touching status/score of leads we already have.
  const known = new Set<string>();
  for (const src of ['himalayas', 'adzuna']) {
    const ids = leads.filter(l => l.source === src).map(l => l.external_id);
    for (let i = 0; i < ids.length; i += 200) {
      const rows = must(await admin.from('job_leads').select('external_id')
        .eq('user_id', u.user_id).eq('source', src).in('external_id', ids.slice(i, i + 200))) as { external_id: string }[];
      rows.forEach(r => known.add(`${src}:${r.external_id}`));
    }
  }
  const rows = leads.map(l => ({ ...l, user_id: u.user_id, company_id: null }));
  for (let i = 0; i < rows.length; i += 200) {
    must(await admin.from('job_leads').upsert(rows.slice(i, i + 200), { onConflict: 'user_id,source,external_id' }));
  }
  return { found: leads.length, newLeads: leads.filter(l => !known.has(`${l.source}:${l.external_id}`)).length, errors };
}

// ---------- 2. score ----------
async function askClaude(user: string) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal: AbortSignal.timeout(90000),
    headers: { 'content-type': 'application/json', 'x-api-key': env('ANTHROPIC_API_KEY'), 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: env('SCORE_MODEL', 'claude-haiku-5-5'), max_tokens: 2000, system: SCORE_SYSTEM,
      messages: [{ role: 'user', content: user }],
    }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${json?.error?.message || 'request failed'}`);
  return (json.content || []).map((c: { text?: string }) => c.text || '').join('');
}

async function score(u: UserRow) {
  if (!env('ANTHROPIC_API_KEY')) return { scored: 0, note: 'No ANTHROPIC_API_KEY secret yet, so new jobs are not scored.' };
  const resume = String(u.resume?.text || '');
  if (!resume.trim()) return { scored: 0, note: 'Add your base resume so jobs can be scored.' };

  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const { count } = await admin.from('job_leads').select('id', { count: 'exact', head: true })
    .eq('user_id', u.user_id).gte('scored_at', today.toISOString());
  const budget = Math.max(0, Number(env('SCORE_DAILY_LIMIT', '100')) - (count || 0));
  if (!budget) return { scored: 0, note: 'Daily scoring limit reached; the rest are scored tomorrow.' };

  const since = new Date(Date.now() - 21 * 86400_000).toISOString();
  const leads = must(await admin.from('job_leads')
    .select('id, title, company_name, location, salary, description')
    .eq('user_id', u.user_id).is('score', null).eq('status', 'new').is('closed_at', null).gte('first_seen_at', since)
    .order('first_seen_at', { ascending: false }).limit(budget)) as (Lead & { id: string })[];
  if (!leads.length) return { scored: 0 };

  const now = new Date().toISOString();
  const profile = u.settings?.profile || {};
  const updates: { id: string; score: number; reason: string }[] = [];
  const toAsk = leads.filter(l => {
    const hit = dealbreakerHit(l, profile);
    if (hit) updates.push({ id: l.id, score: 0, reason: `Dealbreaker: "${hit}".` });
    return !hit;
  });

  const batches: (typeof toAsk)[] = [];
  for (let i = 0; i < toAsk.length; i += 8) batches.push(toAsk.slice(i, i + 8));
  const errors: string[] = [];
  await pool(batches, 3, async batch => {
    try {
      const results = parseScores(await askClaude(scorePrompt({ resume, profile, leads: batch })), batch.length);
      for (const r of results) updates.push({ id: batch[r.index].id, score: r.score, reason: r.reason });
    } catch (e) { errors.push((e as Error).message); }
  });
  await pool(updates, 8, async up => {
    await admin.from('job_leads').update({ score: up.score, score_reason: up.reason, scored_at: now }).eq('id', up.id).eq('user_id', u.user_id);
  });
  return { scored: updates.length, ...(errors.length ? { errors: [...new Set(errors)] } : {}) };
}

async function runFor(u: UserRow, doSearch: boolean) {
  const s = doSearch ? await search(u) : null;
  const sc = await score(u);
  return { search: s, score: sc };
}

// ---------- entry point ----------
Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return reply({ error: 'POST only' }, 405);
  let body: { action?: string } = {};
  try { body = await req.json(); } catch { /* empty body */ }

  try {
    const cron = req.headers.get('x-cron-secret') || '';
    if (cron) {
      if (!sameSecret(cron, await getCronSecret())) return reply({ error: 'Bad cron secret' }, 401);
      const users = (must(await admin.from('user_state').select('user_id, settings, resume')) as UserRow[])
        .filter(u => readProfile(u.settings?.profile).roles.length || u.resume?.text);
      const results = [];
      for (const u of users) {
        try { results.push({ user: u.user_id, ...(await runFor(u, true)) }); }
        catch (e) { results.push({ user: u.user_id, error: (e as Error).message }); }
      }
      return reply({ users: results.length, results });
    }

    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const { data: { user } } = await admin.auth.getUser(token);
    if (!user) return reply({ error: 'Sign in first' }, 401);
    const u = must(await admin.from('user_state').select('user_id, settings, resume').eq('user_id', user.id).maybeSingle()) as UserRow | null;
    if (!u) return reply({ error: 'Save your settings or resume first.' }, 400);

    if (body.action === 'run') return reply(await runFor(u, true));
    if (body.action === 'score') return reply(await runFor(u, false));
    return reply({ error: 'Unknown action' }, 400);
  } catch (e) {
    return reply({ error: (e as Error).message }, 500);
  }
});
