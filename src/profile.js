// Career profile: everything you've done, organized. The source the tailorer picks from.
//
// Shape (stored as JSON in user_state.profile):
// {
//   experience: [Entry], projects: [Entry], education: [Entry],
//   skills: [{ id, name, category, level, years, used: [entryId] }],
//   notes: ''          // free text: stories, context, preferences — never copied as-is
// }
// Entry: { id, title, org, location, start, end, link, tech, bullets, details }
//   bullets: one per line (resume-ready achievements)
//   details: background that isn't resume text (context, decisions, numbers you can't publish)

export const KINDS = {
  experience: {
    label: 'Experience', one: 'role',
    fields: { title: 'Role / title', org: 'Company', location: 'Location', start: 'Start', end: 'End', link: '', tech: 'Technologies', bullets: 'Achievements', details: 'Background' },
  },
  projects: {
    label: 'Projects', one: 'project',
    fields: { title: 'Project name', org: 'Your role / context', location: '', start: 'Start', end: 'End', link: 'Link', tech: 'Technologies', bullets: 'Achievements', details: 'Background' },
  },
  education: {
    label: 'Education', one: 'entry',
    fields: { title: 'Degree / certificate', org: 'School / issuer', location: 'Location', start: 'Start', end: 'End', link: 'Link', tech: '', bullets: 'Highlights', details: 'Background' },
  },
};

export const LEVELS = ['', 'Expert', 'Advanced', 'Intermediate', 'Familiar'];

export const newId = () => crypto.randomUUID().slice(0, 8);

export const emptyEntry = () => ({ id: newId(), title: '', org: '', location: '', start: '', end: '', link: '', tech: '', bullets: '', details: '' });
export const emptySkill = () => ({ id: newId(), name: '', category: '', level: '', years: '', used: [] });

export function normalizeProfile(p = {}) {
  const entries = list => (Array.isArray(list) ? list : []).map(e => ({ ...emptyEntry(), ...e, id: e.id || newId() }));
  return {
    experience: entries(p.experience),
    projects: entries(p.projects),
    education: entries(p.education),
    skills: (Array.isArray(p.skills) ? p.skills : []).map(s => ({ ...emptySkill(), ...s, id: s.id || newId(), used: Array.isArray(s.used) ? s.used : [] })),
    notes: typeof p.notes === 'string' ? p.notes : '',
  };
}

export function isProfileEmpty(p) {
  return !p || (!p.experience?.length && !p.projects?.length && !p.education?.length && !p.skills?.length && !p.notes?.trim());
}

export const entryLabel = e => [e.title, e.org].filter(Boolean).join(' — ') || 'Untitled';
export const dates = e => [e.start, e.end].filter(Boolean).join(' – ');
export const splitList = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);

// Compact text version for the AI.
export function profileToText(p) {
  if (isProfileEmpty(p)) return '';
  const byId = new Map([...p.experience, ...p.projects].map(e => [e.id, e]));
  const entry = e => {
    const head = [entryLabel(e), e.location, dates(e), e.link].filter(Boolean).join(' | ');
    const bullets = String(e.bullets || '').split('\n').map(b => b.replace(/^\s*[-•*]\s*/, '').trim()).filter(Boolean);
    return [`### ${head}`,
      e.tech?.trim() && `Technologies: ${e.tech.trim()}`,
      ...bullets.map(b => `- ${b}`),
      e.details?.trim() && `Background (context, not resume text): ${e.details.trim().replace(/\n+/g, ' ')}`,
    ].filter(Boolean).join('\n');
  };
  const section = (title, list) => (list.length ? `## ${title}\n\n${list.map(entry).join('\n\n')}` : '');
  const skills = p.skills.filter(s => s.name.trim()).map(s => {
    const used = s.used.map(id => byId.get(id)).filter(Boolean).map(entryLabel);
    return `- ${s.name.trim()}${s.category ? ` [${s.category}]` : ''}${[s.level, s.years && `${s.years} yrs`].filter(Boolean).length ? ` — ${[s.level, s.years && `${s.years} yrs`].filter(Boolean).join(', ')}` : ''}${used.length ? ` — used in: ${used.join('; ')}` : ''}`;
  });
  return [
    section('Experience', p.experience),
    section('Projects', p.projects),
    skills.length ? `## Skills\n\n${skills.join('\n')}` : '',
    section('Education & certifications', p.education),
    p.notes.trim() ? `## Other notes (context, not resume text)\n\n${p.notes.trim()}` : '',
  ].filter(Boolean).join('\n\n');
}

// Skills mentioned in "Technologies" fields that aren't in the skills list yet, with the entries that use them.
export function missingSkills(p) {
  const have = new Set(p.skills.map(s => s.name.trim().toLowerCase()));
  const found = new Map();
  for (const e of [...p.experience, ...p.projects]) {
    for (const name of splitList(e.tech)) {
      const k = name.toLowerCase();
      if (have.has(k)) continue;
      if (!found.has(k)) found.set(k, { ...emptySkill(), name, used: [] });
      found.get(k).used.push(e.id);
    }
  }
  return [...found.values()];
}

// Merge an AI-extracted profile into the current one (adds entries; skills merged by name).
export function mergeProfile(cur, add) {
  const out = normalizeProfile(cur);
  const inc = normalizeProfile(add);
  for (const k of Object.keys(KINDS)) out[k].push(...inc[k]);
  const byName = new Map(out.skills.map(s => [s.name.trim().toLowerCase(), s]));
  for (const s of inc.skills) {
    const hit = byName.get(s.name.trim().toLowerCase());
    if (hit) hit.used = [...new Set([...hit.used, ...s.used])];
    else if (s.name.trim()) { out.skills.push(s); byName.set(s.name.trim().toLowerCase(), s); }
  }
  if (inc.notes.trim()) out.notes = [out.notes.trim(), inc.notes.trim()].filter(Boolean).join('\n\n');
  return out;
}

// The AI returns skills with "used_in" as entry titles; turn them into entry ids.
export function fromExtracted(json) {
  const p = normalizeProfile({
    experience: json.experience, projects: json.projects, education: json.education, notes: '',
  });
  for (const k of Object.keys(KINDS)) {
    p[k].forEach(e => {
      for (const f of ['bullets', 'tech']) if (Array.isArray(e[f])) e[f] = e[f].join(f === 'bullets' ? '\n' : ', ');
      for (const f of Object.keys(emptyEntry())) e[f] = e[f] == null ? '' : String(e[f]);
    });
  }
  const all = [...p.experience, ...p.projects];
  const find = name => {
    const n = String(name).toLowerCase();
    return all.find(e => e.title.toLowerCase() === n || entryLabel(e).toLowerCase() === n)
      || all.find(e => n.includes(e.title.toLowerCase()) && e.title);
  };
  p.skills = (Array.isArray(json.skills) ? json.skills : []).filter(s => s?.name).map(s => ({
    ...emptySkill(), name: String(s.name), category: String(s.category || ''),
    used: (s.used_in || []).map(find).filter(Boolean).map(e => e.id),
  }));
  return p;
}
