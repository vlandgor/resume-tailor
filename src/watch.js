// Company watchlist + job leads. Unlike applications, these aren't all loaded into memory:
// a watched board can have hundreds of postings, so the views query what they show.
// Leads are written by the scan-watchlist Edge Function; the app only changes their status.
import { sb } from './supabase.js';

const must = ({ data, error }) => { if (error) throw new Error(error.message); return data; };

export const BOARD_LABEL = { greenhouse: 'Greenhouse', lever: 'Lever', ashby: 'Ashby' };
export const boardUrl = (ats, slug) => ({
  greenhouse: `https://job-boards.greenhouse.io/${slug}`,
  lever: `https://jobs.lever.co/${slug}`,
  ashby: `https://jobs.ashbyhq.com/${slug}`,
}[ats] || '');

// Calls the Edge Function; turns its error responses into readable messages.
async function callFn(name, body) {
  const { data, error } = await sb.functions.invoke(name, { body });
  if (!error) return data;
  let msg = error.message;
  try { msg = (await error.context.json()).error || msg; } catch { /* not JSON */ }
  if (/failed to send|not found|404/i.test(msg)) {
    msg = `The ${name} function isn't reachable. Deploy it first (see README).`;
  }
  throw new Error(msg);
}

export const watch = {
  // ---------- companies ----------
  async listCompanies() {
    return must(await sb.from('watch_companies')
      .select('id, name, ats, slug, careers_url, last_checked_at, last_error, open_jobs, created_at')
      .order('name'));
  },
  // input: a careers/job link or a company name -> { ats, slug, name, openJobs }
  detect(input) { return callFn('scan-watchlist', { action: 'detect', input }); },
  async addCompany({ name, ats, slug, careersUrl = '' }) {
    const row = must(await sb.from('watch_companies').insert({ name, ats, slug, careers_url: careersUrl }).select().single());
    return row;
  },
  async renameCompany(id, name) { must(await sb.from('watch_companies').update({ name }).eq('id', id)); },
  async removeCompany(id) { must(await sb.from('watch_companies').delete().eq('id', id)); },
  scan(companyId) { return callFn('scan-watchlist', { action: 'scan', ...(companyId ? { companyId } : {}) }); },

  // ---------- leads ----------
  // Everything except descriptions (those are loaded when a lead is opened).
  async listLeads() {
    return must(await sb.from('job_leads')
      .select('id, company_id, source, company_name, title, location, url, salary, posted_at, expires_at, first_seen_at, closed_at, status, application_id, score, score_reason')
      .order('first_seen_at', { ascending: false })
      .order('posted_at', { ascending: false, nullsFirst: false })
      .limit(2000));
  },
  async getDescription(id) {
    return must(await sb.from('job_leads').select('description').eq('id', id).single()).description;
  },
  // Job search + AI scoring (job-search function): searches by your search profile, then scores new leads.
  runAgent() { return callFn('job-search', { action: 'run' }); },
  async setStatus(id, status, applicationId) {
    must(await sb.from('job_leads').update({ status, ...(applicationId ? { application_id: applicationId } : {}) }).eq('id', id));
  },
};

// ---------- filters (saved in settings.watch) ----------
export const DEFAULT_FILTERS = { include: '', exclude: '', locations: '' };
const words = s => String(s || '').toLowerCase().split(',').map(w => w.trim()).filter(Boolean);

export function makeMatcher(f = DEFAULT_FILTERS) {
  const inc = words(f.include), exc = words(f.exclude), loc = words(f.locations);
  return lead => {
    const title = lead.title.toLowerCase();
    const where = (lead.location || '').toLowerCase();
    if (inc.length && !inc.some(w => title.includes(w))) return false;
    if (exc.some(w => title.includes(w))) return false;
    if (loc.length && where && !loc.some(w => where.includes(w))) return false; // no location listed: keep it
    return true;
  };
}
export const SOURCE_LABEL = { ...BOARD_LABEL, himalayas: 'Himalayas', adzuna: 'Adzuna' };
export const isSearchLead = l => !l.company_id;
export const isClosed = l => !!l.closed_at || (!!l.expires_at && new Date(l.expires_at) < new Date());

// Same job found by search and on a watched board: keep the watchlist copy.
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
export function dedupeLeads(leads, companyName) {
  const seen = new Set(leads.filter(l => !isSearchLead(l)).map(l => `${norm(l.title)}|${norm(companyName(l))}`));
  return leads.filter(l => !isSearchLead(l) || !seen.has(`${norm(l.title)}|${norm(companyName(l))}`));
}

export const hasFilters = f => !!(words(f?.include).length || words(f?.exclude).length || words(f?.locations).length);
