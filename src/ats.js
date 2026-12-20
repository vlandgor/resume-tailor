// ATS check: deterministic keyword scoring of a resume against the keyword plan the AI extracted from the posting.
// No AI here — the same text always gets the same score, so edits can be re-scored instantly.

const WEIGHT = { must: 3, nice: 1 };

const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Plain-text normalisation: lowercase, unify dashes/quotes, collapse whitespace.
const norm = s => String(s || '')
  .toLowerCase()
  .replace(/[\u2010-\u2015]/g, '-')
  .replace(/[\u2018\u2019]/g, "'")
  .replace(/\*\*?/g, '')
  .replace(/[⇥↵]/g, ' ')
  .replace(/\s+/g, ' ');

// One term → a regex that matches it as a whole word/phrase, tolerating "-"/" " differences and simple word endings.
// Boundaries apply only where the term starts/ends with a letter or digit, so ".NET" matches inside "ASP.NET" and "C#" works.
function termRe(term) {
  const t = norm(term).trim();
  const parts = t.split(/[\s-]+/).filter(Boolean).map(escRe);
  if (!parts.length) return null;
  const body = parts.join('[\\s-]?');
  const pre = /^[a-z0-9]/.test(t) ? '(?<![a-z0-9])' : '';
  const alnumEnd = /[a-z0-9]$/.test(t);
  // Short terms and acronyms (AI, SQL, EDI) only take a plural; longer words also -ing/-ed ("mentor" → "mentoring").
  const suffix = !alnumEnd ? '' : t.length >= 4 && /[a-z]$/.test(t) ? '(?:s|es|ing|ed)?' : '(?:s|es)?';
  const post = alnumEnd ? '(?![a-z0-9])' : '';
  return new RegExp(`${pre}${body}${suffix}${post}`, 'i');
}

export function hasTerm(text, kw) {
  const t = norm(text);
  return [kw.term, ...(kw.aliases || [])].some(x => termRe(x)?.test(t));
}

// Characters that some ATS parsers garble or drop.
const RISKY = /[↔→←⇒➜★☆✓✔•▪◆■●♦]|[\u{1F300}-\u{1FAFF}]/gu;

export function formatWarnings(text) {
  const out = [];
  const risky = [...new Set(String(text || '').match(RISKY) || [])].filter(c => c !== '•');
  if (risky.length) out.push(`Symbols some ATS parsers garble: ${risky.join(' ')}. Use plain words instead ("to", "and").`);
  return out;
}

// Score: share of the posting's keyword weight the resume contains (what a keyword scanner sees),
// plus which missing terms the candidate could truthfully add vs. real gaps.
export function scoreResume(text, analysis) {
  const kws = analysis?.keywords || [];
  if (!kws.length) return null;
  let total = 0, got = 0;
  const matched = [], addable = [], gaps = [];
  for (const kw of kws) {
    const w = WEIGHT[kw.weight] || 1;
    total += w;
    if (hasTerm(text, kw)) { got += w; matched.push(kw); }
    else if (kw.status === 'have') addable.push(kw);
    else gaps.push(kw); // 'adjacent' (related experience, framed in other words) or 'missing'
  }
  // The best score this candidate can honestly reach: every term they truly have, plus any others already matched.
  const reachable = kws.filter(k => k.status === 'have' || matched.includes(k)).reduce((s, k) => s + (WEIGHT[k.weight] || 1), 0);
  const title = analysis.title && !hasTerm(text, { term: analysis.title }) ? analysis.title : '';
  return {
    score: Math.round((got / total) * 100),
    ceiling: Math.round((reachable / total) * 100),
    matched, addable, gaps,
    missingTitle: title,
    warnings: formatWarnings(text),
  };
}

// <analysis>{json}</analysis> → object (tolerates code fences and trailing prose).
export function parseAnalysis(raw) {
  const inner = raw.match(/<analysis>([\s\S]*?)<\/analysis>/i)?.[1] ?? raw;
  const json = inner.slice(inner.indexOf('{'), inner.lastIndexOf('}') + 1);
  let d;
  try { d = JSON.parse(json); } catch { throw new Error('The model did not return a readable job analysis. Try again or pick a stronger model.'); }
  const keywords = (Array.isArray(d.keywords) ? d.keywords : [])
    .map(k => ({
      term: String(k.term || '').trim(),
      aliases: (Array.isArray(k.aliases) ? k.aliases : []).map(String).filter(Boolean),
      weight: k.weight === 'must' ? 'must' : 'nice',
      status: ['have', 'adjacent', 'missing'].includes(k.status) ? k.status : 'missing',
      note: String(k.note || '').trim(),
    }))
    .filter(k => k.term);
  if (!keywords.length) throw new Error('The job analysis came back without keywords. Try again or pick a stronger model.');
  const f = d.fit && typeof d.fit === 'object' ? d.fit : {};
  const score = Math.round(Number(f.score));
  const list = x => (Array.isArray(x) ? x : []).map(s => String(s).trim()).filter(Boolean);
  return {
    title: String(d.title || '').trim(),
    company: String(d.company || '').trim(),
    fit: score >= 1 ? {
      score: Math.min(100, score),
      skills: Math.min(100, Math.round(Number(f.skills))) || null,
      screening: ['low', 'medium', 'high'].includes(f.screening?.risk) ? { risk: f.screening.risk, reasons: list(f.screening.reasons) } : null,
      verdict: String(f.verdict || '').trim(), strengths: list(f.strengths), concerns: list(f.concerns),
    } : null,
    workMode: String(d.workMode || 'unknown'),
    location: String(d.location || ''),
    requirements: (Array.isArray(d.requirements) ? d.requirements : []).map(String),
    angle: String(d.angle || '').trim(),
    keywords,
  };
}

// Compact plan the tailoring prompt reads.
export function planText(analysis) {
  const row = k => `- ${k.term}${k.aliases.length ? ` (also: ${k.aliases.join(', ')})` : ''} — ${k.weight}${k.note ? ` — ${k.note}` : ''}`;
  const group = s => analysis.keywords.filter(k => k.status === s).map(row).join('\n') || '(none)';
  return `Target title: ${analysis.title || '(not given)'}
Work mode: ${analysis.workMode}${analysis.location ? ` · Location: ${analysis.location}` : ''}
Hard requirements: ${analysis.requirements.join('; ') || '(none listed)'}
Positioning angle: ${analysis.angle || '(none)'}

HAVE — the candidate has this; the exact term MUST appear in the resume:
${group('have')}

ADJACENT — the term itself can't be claimed, but related real experience exists; describe that experience in the posting's vocabulary (see notes), never as the tool/term itself:
${group('adjacent')}

GAPS — the candidate does not have these; do NOT claim them:
${group('missing')}`;
}
