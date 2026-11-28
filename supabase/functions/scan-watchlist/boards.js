// Public job-board APIs (no keys needed) and helpers to turn their postings into one shape:
//   { external_id, title, location, url, description, posted_at }
// Plain JS with no imports, so it runs both in the Edge Function (Deno) and in Node tests.

export const ATS = ['greenhouse', 'lever', 'ashby'];
const MAX_DESC = 20000;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export const validSlug = s => SLUG_RE.test(String(s || ''));

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const decodeEntities = s => String(s || '')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&([a-z0-9#]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);

// HTML -> readable plain text (keeps paragraphs and bullets).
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

const clip = s => (s.length > MAX_DESC ? `${s.slice(0, MAX_DESC)}…` : s);
const iso = v => {
  if (v == null || v === '') return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

// ---------- per-board normalizers (exported for tests) ----------
export function fromGreenhouse(json) {
  // Greenhouse returns `content` as entity-escaped HTML.
  return (json?.jobs || []).map(j => ({
    external_id: String(j.id),
    title: j.title || 'Untitled',
    location: j.location?.name || '',
    url: j.absolute_url || '',
    description: clip(htmlToText(decodeEntities(j.content))),
    posted_at: iso(j.first_published || j.updated_at),
  }));
}

export function fromLever(json) {
  return (Array.isArray(json) ? json : []).map(j => {
    const c = j.categories || {};
    const lists = (j.lists || []).map(l => `${l.text}\n${htmlToText(l.content)}`).join('\n\n');
    const location = [c.location || (c.allLocations || []).join(' / '), j.workplaceType === 'remote' ? 'Remote' : '']
      .filter(Boolean).join(' · ');
    return {
      external_id: String(j.id),
      title: j.text || 'Untitled',
      location,
      url: j.hostedUrl || '',
      description: clip([j.descriptionPlain || htmlToText(j.description), lists, j.additionalPlain || htmlToText(j.additional)]
        .filter(Boolean).join('\n\n').trim()),
      posted_at: iso(j.createdAt),
    };
  });
}

export function fromAshby(json) {
  return (json?.jobs || []).filter(j => j.isListed !== false).map(j => {
    const pay = j.compensation?.compensationTierSummary || j.compensation?.scrapeableCompensationSalarySummary || '';
    const location = [j.location, j.isRemote || j.workplaceType === 'Remote' ? 'Remote' : ''].filter(Boolean)
      .filter((v, i, a) => a.indexOf(v) === i).join(' · ');
    return {
      external_id: String(j.id),
      title: j.title || 'Untitled',
      location,
      url: j.jobUrl || j.applyUrl || '',
      description: clip([pay ? `Compensation: ${pay}` : '', j.descriptionPlain || htmlToText(j.descriptionHtml)].filter(Boolean).join('\n\n')),
      posted_at: iso(j.publishedAt),
    };
  });
}

// ---------- fetching ----------
async function getJson(url, fetchFn) {
  const res = await fetchFn(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  if (res.status === 404) return { notFound: true };
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return { json: await res.json() };
}

// Returns the board's current postings, or throws. `null` means the board doesn't exist.
export async function fetchBoard(ats, slug, fetchFn = fetch) {
  if (!validSlug(slug)) throw new Error('Invalid board name');
  const s = encodeURIComponent(slug);
  if (ats === 'greenhouse') {
    const r = await getJson(`https://boards-api.greenhouse.io/v1/boards/${s}/jobs?content=true`, fetchFn);
    return r.notFound ? null : fromGreenhouse(r.json);
  }
  if (ats === 'lever') {
    let r = await getJson(`https://api.lever.co/v0/postings/${s}?mode=json`, fetchFn);
    if (r.notFound) r = await getJson(`https://api.eu.lever.co/v0/postings/${s}?mode=json`, fetchFn); // EU-hosted accounts
    return r.notFound ? null : fromLever(r.json);
  }
  if (ats === 'ashby') {
    const r = await getJson(`https://api.ashbyhq.com/posting-api/job-board/${s}?includeCompensation=true`, fetchFn);
    return r.notFound ? null : fromAshby(r.json);
  }
  throw new Error(`Unknown board type: ${ats}`);
}

// ---------- finding a company's board ----------
// Recognizes job-board links anywhere in a string (a URL the user pasted, or a careers page's HTML).
/** @type {[string, RegExp][]} */
const LINK_PATTERNS = [
  ['greenhouse', /(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/(?:embed\/job_board(?:\/js)?\?for=)?([A-Za-z0-9._-]+)/i],
  ['greenhouse', /boards-api\.greenhouse\.io\/v1\/boards\/([A-Za-z0-9._-]+)/i],
  ['lever', /jobs(?:\.eu)?\.lever\.co\/([A-Za-z0-9._-]+)/i],
  ['lever', /api(?:\.eu)?\.lever\.co\/v0\/postings\/([A-Za-z0-9._-]+)/i],
  ['ashby', /jobs\.ashbyhq\.com\/([A-Za-z0-9._%-]+)/i],
  ['ashby', /api\.ashbyhq\.com\/posting-api\/job-board\/([A-Za-z0-9._-]+)/i],
];
const IGNORE_SLUGS = new Set(['embed', 'api', 'v1', 'js', 'jobs', 'job_board']);

const safeDecode = s => { try { return decodeURIComponent(s); } catch { return s; } };

export function findBoardLinks(text) {
  const found = [];
  for (const [ats, re] of LINK_PATTERNS) {
    const g = new RegExp(re.source, 'gi');
    for (const m of String(text || '').matchAll(g)) {
      const slug = safeDecode(m[1]).replace(/[^A-Za-z0-9._-].*$/, '');
      if (validSlug(slug) && !IGNORE_SLUGS.has(slug.toLowerCase()) && !found.some(f => f.ats === ats && f.slug === slug)) {
        found.push({ ats, slug });
      }
    }
  }
  return found;
}

// Board-name guesses from a company name: "Epic Games" -> epicgames, epic-games, epic
export function slugGuesses(name) {
  const words = String(name || '').toLowerCase().replace(/[^a-z0-9\s-]/g, '').split(/[\s-]+/).filter(Boolean);
  if (!words.length) return [];
  return [...new Set([words.join(''), words.join('-'), words[0]])].filter(validSlug);
}

export function titleFromSlug(slug) {
  return slug.replace(/[-_.]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}
