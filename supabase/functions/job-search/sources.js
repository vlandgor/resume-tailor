// Job search sources and AI match scoring helpers. Plain JS, no imports: runs in the Edge Function
// (Deno) and in Node tests (node --test supabase/functions/job-search/sources.test.mjs).
//
// Every source returns leads in one shape:
//   { source, external_id, title, company_name, location, url, description, salary, posted_at, expires_at }

const MAX_DESC = 20000;
const clip = s => (s.length > MAX_DESC ? `${s.slice(0, MAX_DESC)}…` : s);
const list = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const decodeEntities = s => String(s || '')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&([a-z0-9#]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);

export function htmlToText(html) {
  return decodeEntities(String(html || '')
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|ul|ol|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Accepts ISO strings, unix seconds or unix milliseconds.
export function iso(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : /^\d+$/.test(String(v)) ? Number(v) : NaN;
  const d = Number.isNaN(n) ? new Date(v) : new Date(n < 1e12 ? n * 1000 : n);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function money(min, max, currency = '', period = '') {
  const f = n => (n >= 1000 ? `${Math.round(n / 1000)}K` : String(Math.round(n)));
  const lo = Number(min) || 0, hi = Number(max) || 0;
  if (!lo && !hi) return '';
  const range = lo && hi && lo !== hi ? `${f(lo)}–${f(hi)}` : f(lo || hi);
  const per = { annual: 'year', yearly: 'year', monthly: 'month', hourly: 'hour', weekly: 'week', daily: 'day' }[String(period).toLowerCase()]
    || String(period).toLowerCase();
  return [currency, range, per ? `/ ${per}` : ''].filter(Boolean).join(' ');
}

// ---------- search profile (settings.profile) ----------
export function readProfile(p = {}) {
  return {
    roles: list(p.roles).slice(0, 5),
    locations: list(p.locations).slice(0, 3),
    country: (String(p.country || 'CA').trim().slice(0, 2) || 'CA').toUpperCase(),
    remote: p.remote !== false,
    seniority: String(p.seniority || ''),
    salaryMin: String(p.salaryMin || ''),
    mustHave: String(p.mustHave || ''),
    dealbreakers: list(p.dealbreakers),
    notes: String(p.notes || ''),
  };
}

// ---------- Himalayas (remote jobs, no key) ----------
export const himalayasUrl = (role, country) =>
  `https://himalayas.app/jobs/api/search?q=${encodeURIComponent(role)}&country=${encodeURIComponent(country)}&sort=recent`;

export function fromHimalayas(json) {
  return (json?.jobs || []).filter(j => j.guid || j.applicationLink).map(j => {
    const places = Array.isArray(j.locationRestrictions) ? j.locationRestrictions : list(j.locationRestrictions);
    const where = places.length > 4 ? `${places.length} countries` : places.join(', ');
    return {
      source: 'himalayas',
      external_id: String(j.guid || j.applicationLink).slice(0, 500),
      title: j.title || 'Untitled',
      company_name: j.companyName || '',
      location: ['Remote', where || 'Worldwide'].join(' · '),
      url: j.applicationLink || '',
      description: clip(htmlToText(j.description || j.excerpt)),
      salary: money(j.minSalary, j.maxSalary, j.currency, j.salaryPeriod),
      posted_at: iso(j.pubDate),
      expires_at: iso(j.expiryDate),
    };
  });
}

// ---------- Adzuna (local jobs, needs a free app id + key) ----------
export const adzunaUrl = ({ appId, appKey, country, role, where }) =>
  `https://api.adzuna.com/v1/api/jobs/${country.toLowerCase()}/search/1?app_id=${encodeURIComponent(appId)}&app_key=${encodeURIComponent(appKey)}`
  + `&what=${encodeURIComponent(role)}${where ? `&where=${encodeURIComponent(where)}` : ''}`
  + '&results_per_page=50&max_days_old=14&sort_by=date&content-type=application/json';

export function fromAdzuna(json, currency = '') {
  return (json?.results || []).map(j => ({
    source: 'adzuna',
    external_id: String(j.id),
    title: htmlToText(j.title) || 'Untitled',
    company_name: j.company?.display_name || '',
    location: j.location?.display_name || '',
    url: j.redirect_url || '',
    description: clip(htmlToText(j.description)), // Adzuna only shares a snippet
    salary: j.salary_is_predicted === '1' ? '' : money(j.salary_min, j.salary_max, currency, 'year'),
    posted_at: iso(j.created),
    expires_at: null,
  }));
}

// ---------- AI match scoring ----------
export const SCORE_SYSTEM = `You are a career agent screening job postings for one candidate. For each posting, judge how good an opportunity it is FOR THIS CANDIDATE, using their resume and search profile.

Score 0–100:
- 85–100: excellent fit. Role, seniority, core skills and location/remote eligibility all match; worth applying now.
- 65–84: good fit with minor gaps.
- 40–64: partial fit (adjacent role, notable skill or seniority gap, or unclear eligibility).
- 0–39: poor fit, wrong field, or a dealbreaker.

Rules:
- Location matters: if the job requires being in a place the candidate isn't (or remote only from a country they don't live in), score it low and say so.
- Dealbreakers from the profile cap the score at 20.
- Judge only from what is written. Do not invent requirements.
- "reason": one plain sentence, max 25 words, naming the main fit and the main gap.

Respond with JSON only, no prose: {"results":[{"id":"j1","score":72,"reason":"..."}]}`;

export function scorePrompt({ resume, profile, leads }) {
  const p = readProfile(profile);
  const prefs = [
    p.roles.length && `Target roles: ${p.roles.join(', ')}`,
    p.seniority && `Seniority: ${p.seniority}`,
    `Lives in / wants to work in: ${[...p.locations, p.country].filter(Boolean).join(', ')}${p.remote ? ' (remote OK)' : ' (no remote)'}`,
    p.salaryMin && `Minimum salary: ${p.salaryMin}`,
    p.mustHave && `Must have: ${p.mustHave}`,
    p.dealbreakers.length && `Dealbreakers: ${p.dealbreakers.join(', ')}`,
    p.notes && `Other notes: ${p.notes}`,
  ].filter(Boolean).join('\n');
  const jobs = leads.map((l, i) => [
    `<job id="j${i + 1}">`,
    `Title: ${l.title}`,
    `Company: ${l.company_name || 'unknown'}`,
    `Location: ${l.location || 'not stated'}`,
    l.salary ? `Salary: ${l.salary}` : '',
    `Description:\n${String(l.description || '').slice(0, 2500)}`,
    '</job>',
  ].filter(Boolean).join('\n')).join('\n\n');
  return `<resume>\n${String(resume || '').slice(0, 8000)}\n</resume>\n\n<profile>\n${prefs}\n</profile>\n\n<jobs>\n${jobs}\n</jobs>`;
}

// Model reply -> [{ index, score, reason }] (index into the leads array). Ignores anything malformed.
export function parseScores(text, count) {
  const s = String(text || '');
  const start = s.indexOf('{'), end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return [];
  let json;
  try { json = JSON.parse(s.slice(start, end + 1)); } catch { return []; }
  const out = [];
  for (const r of json?.results || []) {
    const index = Number(String(r?.id || '').replace(/^j/, '')) - 1;
    const score = Math.round(Number(r?.score));
    if (!Number.isInteger(index) || index < 0 || index >= count || !Number.isFinite(score)) continue;
    out.push({ index, score: Math.max(0, Math.min(100, score)), reason: String(r.reason || '').slice(0, 300) });
  }
  return out;
}

// Cheap pre-check before spending AI tokens: a dealbreaker word in the title scores 0 straight away.
export function dealbreakerHit(lead, profile) {
  const t = `${lead.title} ${lead.company_name}`.toLowerCase();
  return readProfile(profile).dealbreakers.find(w => t.includes(w.toLowerCase())) || null;
}
