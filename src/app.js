// Resume Tailor — static app (hash routing, Supabase accounts + storage, direct AI calls from the browser)
import { safeMd } from './safe.js';
import { store } from './store.js';
import { sb, configured } from './supabase.js';
import { listModels, complete, providerList, onUsage } from './providers.js';
import * as prompts from './prompts.js';
import { extractResumeText, downloadDocx, mdDocxBlob, printPdf, downloadBlob, fileBase } from './files.js';
import { PERIODS, toYearly, fromYearly, formatMoney } from './salary.js';
import { googlePdfConfigured, preloadGoogle, getToken, docxToPdf } from './gdrive.js';
import { parseTemplate, buildDocx, toB64, fromB64, linesToPlain, protectLinks } from './docxTemplate.js';
import { renderDocx, measureDocxPages, measureMdPages, printDocx } from './preview.js';
import { canListen, canSpeak, createDictation, speak, stopSpeaking } from './voice.js';
import { lineDiff, withContext } from './diff.js';
import { parseAnalysis, planText, scoreResume } from './ats.js';
import { watch, makeMatcher, hasFilters, DEFAULT_FILTERS, BOARD_LABEL, boardUrl } from './watch.js';

const $ = s => document.querySelector(s);
const main = $('#main');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STATUSES = ['draft', 'applied', 'interview', 'offer', 'rejected'];
const MAX_PAGES = 2;
// The browser estimate runs ~15% short of real Word/Docs layout, so enforce with a safety margin.
const PAGE_LIMIT = 1.85;
const state = { providers: [], settings: null, models: {}, user: null };

let toastTimer;
function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `show${isErr ? ' err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ''), isErr ? 8000 : 3000);
}
const setSaveStatus = text => { const el = $('#saveStatus'); if (el) el.textContent = text; };
const pagesBadge = p => (p ? `<span class="pages ${p > PAGE_LIMIT ? 'bad' : 'ok'}" title="Estimated from the on-screen layout. Over ${PAGE_LIMIT} risks spilling onto page 3 in Word/Docs.">≈ ${p.toFixed(1)} pages${p > PAGE_LIMIT ? ' — too long' : ''}</span>` : '');

// ---------- documents ----------
async function resumeBlob(a) {
  const tpl = store.getTemplate(a.templateId);
  if (!tpl) throw new Error('The style template for this application is missing. Re-upload your DOCX and re-tailor.');
  return buildDocx(tpl, a.lines);
}

async function measure(a) {
  if (a.mode === 'docx') return measureDocxPages(await resumeBlob(a), a.page, a.fonts);
  return measureMdPages(a.resumeMd);
}

const resumeAsText = a => (a.mode === 'docx' ? linesToPlain(a.lines) : a.resumeMd);

// The candidate materials every application task shares (base resume + career profile). Built the same way
// every time, so it's byte-identical across calls and the provider can cache it.
function candidateCtx() {
  const base = store.getBaseResume();
  const docx = base.mode === 'docx' && store.getTemplate(base.templateId);
  return prompts.candidateContext({ resume: docx ? base.lines : base.text, pages: base.pages, profile: store.getCareerProfile() });
}

// ---------- AI actions ----------
// Step 1: read the posting into a fit score (go / no-go) and a keyword plan (what an ATS will scan for, and what the
// candidate truly has). Tailoring reuses this analysis, so the decision and the tailoring see the same picture.
async function analyzeJob(id, { provider, model }) {
  const a = store.getApp(id);
  const base = store.getBaseResume();
  if (!base.text.trim()) throw new Error('Add your base resume first (sidebar → Base resume).');
  if (!a.jobText.trim()) throw new Error('This application has no job description.');
  const raw = await complete({
    provider, model, settings: store.getSettings(),
    system: prompts.ANALYZE_SYSTEM, context: candidateCtx(),
    user: prompts.analyzeUser({ jobText: a.jobText }),
  });
  const analysis = parseAnalysis(raw);
  const cur = store.getApp(id);
  return store.patchApp(id, { analysis, title: cur.title || analysis.title, company: cur.company || analysis.company });
}

const parseFor = (a, raw) => {
  if (a.mode === 'docx') {
    const out = prompts.parseTailorLines(raw);
    return { text: out.lines ? protectLinks(out.lines, a.lines) : '', changes: out.changes };
  }
  const out = prompts.parseTailor(raw);
  return { text: out.resumeMd, changes: out.changes };
};
const textField = (a, text) => (a.mode === 'docx' ? { lines: text } : { resumeMd: text });
const atsOf = a => scoreResume(resumeAsText(a), a.analysis);

async function tailor(id, { provider, model, instructions = '' }, onStep = () => {}) {
  const a0 = store.getApp(id);
  const base = store.getBaseResume();
  if (!base.text.trim()) throw new Error('Add your base resume first (sidebar → Base resume).');
  if (!a0.jobText.trim()) throw new Error('This application has no job description.');
  const docx = base.mode === 'docx' && store.getTemplate(base.templateId);

  let analysis = a0.analysis;
  if (!analysis?.keywords?.length) {
    onStep('Reading the job…');
    ({ analysis } = await analyzeJob(id, { provider, model }));
  }

  onStep('Tailoring…');
  const raw = await complete({
    provider, model, settings: store.getSettings(),
    system: docx ? prompts.TAILOR_DOCX_SYSTEM : prompts.TAILOR_SYSTEM, context: candidateCtx(),
    user: prompts.tailorUser({ jobText: a0.jobText, instructions, plan: planText(analysis) }),
  });

  let fields;
  if (docx) {
    const out = prompts.parseTailorLines(raw);
    if (!out.lines) throw new Error('The model did not return the resume in the expected format. Try again or pick a stronger model.');
    fields = { mode: 'docx', lines: protectLinks(out.lines, base.lines), resumeMd: '', templateId: base.templateId, page: base.page, fonts: base.fonts, changes: out.changes, company: out.company, title: out.title };
  } else {
    const out = prompts.parseTailor(raw);
    if (!out.resumeMd) throw new Error('The model returned an empty response. Try again or pick another model.');
    fields = { mode: 'text', resumeMd: out.resumeMd, lines: '', changes: out.changes, company: out.company, title: out.title };
  }

  const fresh = store.getApp(id); // re-read in case title/company were edited meanwhile
  store.saveApp({
    ...fresh, ...fields,
    resumeModel: `${provider}/${model}`,
    company: fresh.company || fields.company, title: fresh.title || fields.title || analysis.title,
  });
  await fixKeywords(id, { provider, model }, onStep);
  return enforceLength(id, { provider, model }, onStep);
}

// ATS pass: if keywords the candidate truly has are still missing, ask the model to work them in (one round).
async function fixKeywords(id, { provider, model }, onStep = () => {}) {
  const a = store.getApp(id);
  const ats = atsOf(a);
  // Only worth a full extra pass for a missing must-have or the title; nice-to-haves ride along when it runs.
  if (!ats || (!ats.addable.some(k => k.weight === 'must') && !ats.missingTitle)) return a;
  onStep(`Adding ${ats.addable.length || 1} missing keyword${ats.addable.length > 1 ? 's' : ''}…`);
  const raw = await complete({
    provider, model, settings: store.getSettings(),
    system: a.mode === 'docx' ? prompts.TAILOR_DOCX_SYSTEM : prompts.TAILOR_SYSTEM, context: candidateCtx(),
    user: prompts.keywordFixUser({
      resume: a.mode === 'docx' ? a.lines : a.resumeMd,
      plan: planText(a.analysis), missing: ats.addable, title: ats.missingTitle,
    }),
  });
  const out = parseFor(a, raw);
  if (!out.text) return a; // keep the version we have rather than failing the whole run
  const after = scoreResume(a.mode === 'docx' ? linesToPlain(out.text) : out.text, a.analysis);
  if (after.score < ats.score) return a; // never accept a pass that made coverage worse
  return store.patchApp(id, {
    ...textField(a, out.text),
    changes: `${a.changes}${out.changes ? `\n\n**ATS keywords added:**\n\n${out.changes}` : ''}`,
  });
}

// The 2-page hard rule: measure the rendered result; if it's too long, ask the model to cut (up to 2 rounds).
async function enforceLength(id, { provider, model }, onStep = () => {}) {
  for (let round = 0; ; round++) {
    const a = store.getApp(id);
    onStep('Checking length…');
    const pages = await measure(a);
    store.patchApp(id, { pages });
    if (pages <= PAGE_LIMIT) return store.getApp(id);
    if (round === 2) {
      toast(`Still about ${pages.toFixed(1)} pages after shortening twice. Trim it by hand or use "Fit to 2 pages" again.`, true);
      return store.getApp(id);
    }
    onStep(`${pages.toFixed(1)} pages — shortening…`);
    const raw = await complete({
      provider, model, settings: store.getSettings(),
      system: a.mode === 'docx' ? prompts.TAILOR_DOCX_SYSTEM : prompts.TAILOR_SYSTEM, context: candidateCtx(),
      user: prompts.shortenUser({ resume: a.mode === 'docx' ? a.lines : a.resumeMd, pages: pages.toFixed(1), plan: a.analysis ? planText(a.analysis) : '' }),
    });
    const out = parseFor(a, raw);
    if (!out.text) throw new Error('The model returned an unusable response while shortening.');
    store.patchApp(id, {
      ...textField(a, out.text),
      changes: `${a.changes}${out.changes ? `\n\n**Shortened to fit 2 pages:**\n\n${out.changes}` : ''}`,
    });
  }
}

async function writeCover(id, { provider, model, instructions = '' }) {
  const a = store.getApp(id);
  const resume = resumeAsText(a) || store.getBaseResume().text;
  if (!resume.trim()) throw new Error('Add your base resume first.');
  const raw = await complete({
    provider, model, settings: store.getSettings(),
    system: prompts.COVER_SYSTEM, context: candidateCtx(),
    user: prompts.coverUser({ resume, jobText: a.jobText, company: a.company, title: a.title, instructions, plan: a.analysis ? planText(a.analysis) : '' }),
  });
  return store.patchApp(id, { coverMd: prompts.parseCover(raw), coverModel: `${provider}/${model}` });
}

// What the AI may say about links, notice period and pay, in the period chosen for this application.
function aboutFor(a) {
  const me = store.getAboutMe();
  const period = a?.salaryPeriod || me.salaryPeriod || 'yearly';
  return {
    links: [me.linkedin, me.github, me.portfolio, ...String(me.otherLinks || '').split('\n')].map(x => x.trim()).filter(Boolean),
    notice: me.noticePeriod.trim(),
    current: me.baseYearly ? formatMoney(me.baseYearly, me.currency, period) : '',
    expected: a?.salary?.yearly ? formatMoney(a.salary.yearly, a.salary.currency, period) : '',
  };
}

async function suggestSalary(id, { provider, model }) {
  const a = store.getApp(id);
  const me = store.getAboutMe();
  const raw = await complete({
    provider, model, settings: store.getSettings(),
    system: prompts.SALARY_SYSTEM,
    user: prompts.salaryUser({
      resume: resumeAsText(a) || store.getBaseResume().text, jobText: a.jobText, company: a.company, title: a.title,
      base: me.baseYearly ? formatMoney(me.baseYearly, me.currency, 'yearly') : '',
    }),
  });
  const out = prompts.parseSalary(raw);
  return store.patchApp(id, { salary: { ...out, currency: out.currency || me.currency, edited: false } });
}

async function writeEmail(id, { provider, model, instructions = '' }) {
  const a = store.getApp(id);
  const resume = resumeAsText(a) || store.getBaseResume().text;
  if (!resume.trim()) throw new Error('Add your base resume first.');
  if (!a.jobText.trim() && !a.title && !a.company) throw new Error('Add the position or company first (top of the page), or a description in Job posting.');
  // Work out the expected salary for this job first, if you've set a base salary and there isn't one yet.
  if (!a.salary?.yearly && store.getAboutMe().baseYearly) {
    try { await suggestSalary(id, { provider, model }); } catch { /* the email can still ask */ }
  }
  const cur = store.getApp(id);
  const raw = await complete({
    provider, model, settings: store.getSettings(),
    system: prompts.EMAIL_SYSTEM, context: candidateCtx(),
    user: prompts.emailUser({
      resume, about: aboutFor(cur), jobText: a.jobText, company: a.company, title: a.title,
      toName: a.emailToName, context: a.emailContext, answers: { ...store.getEmailFacts(), ...(a.emailAnswers || {}) }, instructions,
    }),
  });
  const out = prompts.parseEmail(raw);
  // Missing details: keep the old draft and ask the questions instead of writing placeholders.
  if (out.questions.length) return store.patchApp(id, { emailQuestions: out.questions });
  return store.patchApp(id, { emailSubject: out.subject, emailBody: out.body, emailQuestions: [], emailModel: `${provider}/${model}` });
}

// Screening questions from an application form. Returns the new items (added after the existing ones).
async function answerQuestions(id, { provider, model, questions, instructions = '', notes = '' }) {
  const a = store.getApp(id);
  const resume = resumeAsText(a) || store.getBaseResume().text;
  if (!resume.trim()) throw new Error('Add your base resume first.');
  // A salary question needs an expected salary for this job: suggest one first if you've set your current salary.
  if (/salar|compensation|\bpay\b|\bctc\b|rate/i.test(questions) && !a.salary?.yearly && store.getAboutMe().baseYearly) {
    try { await suggestSalary(id, { provider, model }); } catch { /* answered without it */ }
  }
  const cur = store.getApp(id);
  const raw = await complete({
    provider, model, settings: store.getSettings(),
    system: prompts.QUESTIONS_SYSTEM, context: candidateCtx(),
    user: prompts.questionsUser({
      resume, about: aboutFor(cur), jobText: cur.jobText, company: cur.company, title: cur.title,
      answers: store.getEmailFacts(), questions, instructions, notes,
    }),
  });
  const items = prompts.parseQuestions(raw).map(x => ({ id: crypto.randomUUID(), ...x }));
  if (!items.length) throw new Error('The model didn\'t return any answers. Try again or pick another model.');
  return items;
}

// ---------- sidebar ----------
const ARCHIVE_ICON = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><rect x="1.5" y="2.5" width="13" height="3.5" rx="1"/><path d="M2.75 6v6.5a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1V6M6.5 9h3"/></svg>';
const appLabel = a => `${a.title || 'Untitled position'}${a.company ? ` at ${a.company}` : ''}`;

function setArchived(id, archived) {
  const a = store.patchApp(id, { archived, archivedAt: archived ? new Date().toISOString() : null });
  toast(archived ? `Archived "${appLabel(a)}"` : `Restored "${appLabel(a)}" to the list`);
  route();
}

function renderList() {
  const q = $('#search').value.toLowerCase();
  const cur = location.hash.split('/')[2];
  const all = store.listApps();
  const items = all.filter(a => !a.archived && `${a.title} ${a.company}`.toLowerCase().includes(q));
  $('#appList').innerHTML = items.map(a => `
    <a href="#/app/${a.id}" class="item ${a.id === cur ? 'active' : ''}">
      <div class="t">${esc(a.title || 'Untitled position')}</div>
      <div class="s"><span class="co">${esc(a.company || '—')}</span>
        <span class="status st-${a.status}">${a.status}</span></div>
      <button class="archive-btn" data-archive="${a.id}" title="Archive" aria-label="Archive ${esc(appLabel(a))}">${ARCHIVE_ICON}</button>
    </a>`).join('') || `<div class="empty">${q ? 'No matches' : 'No applications yet'}</div>`;
  $('#appList').querySelectorAll('[data-archive]').forEach(btn => (btn.onclick = e => {
    e.preventDefault(); e.stopPropagation();
    setArchived(btn.dataset.archive, true);
  }));
  const nArch = all.filter(a => a.archived).length;
  $('#archiveCount').textContent = nArch || '';
  document.querySelectorAll('[data-nav]').forEach(el =>
    el.classList.toggle('active', location.hash === `#/${el.dataset.nav}`));
}
$('#search').oninput = renderList;

// Phones: the sidebar is a drawer opened from the top bar.
const setNav = open => {
  document.body.classList.toggle('nav-open', open);
  $('#menuBtn').setAttribute('aria-expanded', String(open));
};
$('#menuBtn').onclick = () => setNav(!document.body.classList.contains('nav-open'));
$('#backdrop').onclick = () => setNav(false);
document.addEventListener('keydown', e => { if (e.key === 'Escape') setNav(false); });

// ---------- model picker ----------
function pickerHTML(p) {
  return `<div class="picker">
    <select id="${p}-prov" title="AI provider">${state.providers.map(x =>
      `<option value="${x.id}">${esc(x.label)}${x.hasKey ? '' : x.locked ? ' — locked' : ' — no key'}</option>`).join('')}</select>
    <input id="${p}-model" list="${p}-models" placeholder="Model (pick or type)" title="Model ID">
    <datalist id="${p}-models"></datalist>
  </div>`;
}
function initPicker(p) {
  const prov = $(`#${p}-prov`), model = $(`#${p}-model`), dl = $(`#${p}-models`);
  let last = null;
  try { last = JSON.parse(localStorage.getItem('rt.lastModel')); } catch { /* ignore */ }
  prov.value = last?.provider || state.settings.defaultProvider || 'anthropic';
  model.value = last?.model || state.settings.defaultModel || '';
  const load = async () => {
    const id = prov.value;
    dl.innerHTML = '';
    try {
      if (!state.models[id]) state.models[id] = await listModels(id, state.settings);
      if (prov.value === id) dl.innerHTML = state.models[id].map(m => `<option value="${esc(m)}">`).join('');
      model.placeholder = 'Model (pick or type)';
    } catch (e) {
      model.placeholder = 'Type model ID (list unavailable)';
      console.warn(e.message);
    }
  };
  prov.onchange = () => { model.value = ''; load(); };
  // A datalist only shows matches for the current text, so clear on focus to show the full list
  model.onfocus = () => { model.dataset.prev = model.value; model.value = ''; };
  model.onblur = () => { if (!model.value) model.value = model.dataset.prev || ''; };
  load();
  return () => {
    const v = { provider: prov.value, model: model.value.trim() };
    if (!v.model) throw new Error('Choose a model first');
    localStorage.setItem('rt.lastModel', JSON.stringify(v));
    return v;
  };
}

function busy(btn, on, label) {
  if (on) {
    btn.dataset.label = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner"></span>${esc(label || 'Working…')}`;
  } else {
    btn.disabled = false;
    btn.innerHTML = btn.dataset.label;
  }
}
const stepper = btn => text => { btn.innerHTML = `<span class="spinner"></span>${esc(text)}`; };

// Preview view mode: one continuous sheet, or split into pages. Remembered across visits.
const getView = () => localStorage.getItem('rt.view') || 'single';
const previewCol = id => `<div class="preview-col">
  <div class="seg" id="viewSeg"><button data-view="single">Single page</button><button data-view="pages">Split pages</button></div>
  <div id="${id}" class="docx-box"></div></div>`;
function initViewToggle(onChange) {
  const seg = $('#viewSeg');
  const sync = () => seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.view === getView()));
  sync();
  seg.onclick = e => {
    const v = e.target.dataset?.view;
    if (!v || v === getView()) return;
    localStorage.setItem('rt.view', v);
    sync();
    onChange();
  };
}

// Fit the 8.5in docx-preview page into its column.
function fitPreview(box) {
  const page = box.querySelector('section.docx');
  const wrap = box.querySelector('.docx-wrapper');
  if (!page || !wrap || !box.clientWidth) return; // hidden (e.g. Edit pane on a phone)
  const cs = getComputedStyle(wrap);
  const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight);
  wrap.style.zoom = Math.min(1, (box.clientWidth - 4) / (page.offsetWidth + pad));
}

// On phones the editor shows one pane at a time. Preview first; remembered while the page is open.
let pane = 'preview';
const paneSeg = () => `<div class="seg pane-seg" id="paneSeg">
  <button data-pane="edit">Edit</button><button data-pane="preview">Preview</button></div>`;
function initPaneToggle(onPreview) {
  const seg = $('#paneSeg'), editor = seg.nextElementSibling;
  const sync = () => {
    editor.dataset.pane = pane;
    seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.pane === pane));
  };
  sync();
  seg.onclick = e => {
    const v = e.target.closest('button')?.dataset.pane;
    if (!v || v === pane) return;
    pane = v;
    sync();
    if (v === 'preview') onPreview?.(); // the preview was laid out while hidden: redo it
  };
}

// ---------- views ----------
// Earlier applications for the same position: same posting link, same position at the same company, or the same pasted description.
const normUrl = u => {
  try {
    const x = new URL(u.trim());
    [...x.searchParams.keys()].filter(k => /^(utm_|ref|source|trk|src)/i.test(k)).forEach(k => x.searchParams.delete(k));
    return (x.host.replace(/^www\./, '') + x.pathname.replace(/\/+$/, '') + (x.searchParams.toString() ? `?${x.searchParams}` : '')).toLowerCase();
  } catch { return u.trim().toLowerCase(); }
};
const normTxt = t => (t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function findDuplicates({ jobUrl = '', title = '', company = '', jobText = '' }) {
  const url = jobUrl.trim() && normUrl(jobUrl), t = normTxt(title), c = normTxt(company), txt = normTxt(jobText);
  return store.listApps().filter(a =>
    (url && a.jobUrl && normUrl(a.jobUrl) === url)
    || (t && c && normTxt(a.title) === t && normTxt(a.company) === c)
    || (txt.length > 200 && normTxt(a.jobText) === txt));
}
const dupLabel = a => `${a.title || 'Untitled'}${a.company ? ` at ${a.company}` : ''} (${a.status}${a.archived ? ', archived' : ''}, ${ago(a.createdAt)})`;
const confirmDuplicate = dups => !dups.length
  || confirm(`You already have ${dups.length === 1 ? 'an application' : `${dups.length} applications`} for this position:\n\n${dups.map(a => '• ' + dupLabel(a)).join('\n')}\n\nCreate another one anyway?`);

function viewNew() {
  const base = store.getBaseResume();
  main.innerHTML = `<div class="narrow">
    <h1>New application</h1>
    <p class="muted">Paste the job description and check how well you fit. You decide whether to tailor after that.</p>
    ${base.text ? '' : '<div class="banner">You haven\'t added a base resume yet. <a href="#/resume">Add it first →</a></div>'}
    <div id="n-dup"></div>
    <label>Job description <span class="muted">(leave empty if there's no posting: then fill in Position and Company)</span></label>
    <textarea id="n-text" rows="14" placeholder="Paste the full job description here, or describe the role in a few lines."></textarea>
    <label>Job post link <span class="muted">(optional, for your reference)</span></label>
    <input id="n-url" type="url" placeholder="https://…">
    <div class="grid2">
      <div><label>Position <span class="muted">(optional — AI fills it in)</span></label><input id="n-title"></div>
      <div><label>Company <span class="muted">(optional)</span></label><input id="n-company"></div>
    </div>
    <label>Model</label>
    ${pickerHTML('n')}
    <div class="row" style="margin-top:20px; gap:16px">
      <button id="n-go" class="primary">Check fit</button>
      <span class="muted">Scores the job against your real experience (about 10–30 s).</span>
    </div>
  </div>`;
  const getModel = initPicker('n');

  const dupFields = () => ({ jobUrl: $('#n-url').value, title: $('#n-title').value, company: $('#n-company').value, jobText: $('#n-text').value });
  const showDup = () => {
    const dups = findDuplicates(dupFields());
    $('#n-dup').innerHTML = dups.length ? `<div class="banner err-banner"><b>You've already applied for this position:</b><ul>${
      dups.map(a => `<li><a href="#/app/${a.id}">${esc(dupLabel(a))}</a></li>`).join('')}</ul></div>` : '';
  };
  ['#n-url', '#n-title', '#n-company', '#n-text'].forEach(sel => $(sel).addEventListener('input', showDup));

  $('#n-go').onclick = async e => {
    const btn = e.currentTarget;
    let m;
    try { m = getModel(); } catch (err) { return toast(err.message, true); }
    const title = $('#n-title').value.trim(), company = $('#n-company').value.trim();
    const jobText = $('#n-text').value.trim()
      || (title || company ? `No job posting: applying by email.\nPosition: ${title || '(not specified)'}\nCompany: ${company || '(not specified)'}` : '');
    if (!jobText) return toast('Add the job description, or at least the position and company', true);
    if (!confirmDuplicate(findDuplicates(dupFields()))) return;

    const a = store.createApp({
      jobUrl: $('#n-url').value.trim(), jobText, title, company,
    });
    try {
      await withProgress(btn, 'Checking fit…', () => analyzeJob(a.id, m));
    } catch { /* shown in the panel; the draft is kept so nothing pasted is lost */ }
    location.hash = `#/app/${a.id}`;
  };
}

// Go / no-go card: the fit score from the analysis, the best keyword match the resume can honestly reach,
// and the choice to tailor (optionally with a cover letter / email) or drop the application.
const FIT_TARGET = 70;
const fitLevel = s => (s >= 75 ? 'ok' : s >= 55 ? 'mid' : 'bad');

function renderFitPanel(a) {
  const f = a.analysis.fit;
  const r = atsOf({ ...a, resumeMd: store.getBaseResume().text, mode: 'text' }); // the base resume, before tailoring
  const ceiling = r?.ceiling ?? 0;
  const li = xs => xs.map(x => `<li>${esc(x)}</li>`).join('');
  $('#tabBody').innerHTML = `<div class="gen-panel fit">
    <div class="fit-head">
      ${f ? `<div class="fit-score ${fitLevel(f.score)}"><b>${f.score}</b><span>/100 fit</span></div>` : ''}
      ${f?.skills ? `<div class="fit-score ${fitLevel(f.skills)}" title="Share of the day-to-day work you can do now, transferable skills included"><b>${f.skills}%</b><span>skills</span></div>` : ''}
      <div>
        <h3 style="margin:0">${f ? esc(f.verdict || 'Fit check') : 'Job analysed'}</h3>
        ${r ? `<p class="muted" style="margin:4px 0 0">Your base resume matches ${r.score}% of the ATS keywords now.
          Best honest match after tailoring ≈ <b>${ceiling}%</b>.</p>` : ''}
      </div>
    </div>
    ${ceiling < FIT_TARGET ? `<p class="ats-warn">Tailoring can't honestly reach ${FIT_TARGET}% for this posting: the rest would mean claiming experience you don't have.</p>` : ''}
    ${f?.screening ? `<p class="fit-screen ${f.screening.risk}"><b>Screening risk: ${f.screening.risk}</b>${f.screening.reasons.length ? ` · ${f.screening.reasons.map(esc).join(' · ')}` : ''}</p>` : ''}
    ${f ? `<div class="grid2 fit-lists">
      <div><span class="ats-lbl">Strengths</span><ul>${li(f.strengths) || '<li class="muted">—</li>'}</ul></div>
      <div><span class="ats-lbl">Concerns</span><ul>${li(f.concerns) || '<li class="muted">none</li>'}</ul></div>
    </div>` : ''}
    ${a.analysis.angle ? `<p class="muted"><b>Angle:</b> ${esc(a.analysis.angle)}</p>` : ''}
    <hr>
    ${pickerHTML('g')}
    <label>Extra instructions <span class="muted">(optional)</span></label>
    <input id="g-instr" placeholder="e.g. emphasize multiplayer/networking work">
    <div class="row" style="margin-top:16px; gap:16px; flex-wrap:wrap">
      <button id="g-go" class="primary">Tailor resume</button>
      <label class="chk"><input type="checkbox" id="g-cover"> Also write a cover letter</label>
      <label class="chk"><input type="checkbox" id="g-email"> Also write an application email</label>
      <button id="g-recheck" style="margin-left:auto" title="Read the job again against your current base resume and career profile">Re-check fit</button>
      <button id="g-skip">Not applying (archive)</button>
    </div>
  </div>`;
  const getModel = initPicker('g');
  $('#g-skip').onclick = () => setArchived(a.id, true);
  $('#g-recheck').onclick = e => runAction(e.currentTarget, getModel, 'Checking fit…', m => analyzeJob(a.id, m));
  $('#g-go').onclick = e => {
    const btn = e.currentTarget, cover = $('#g-cover').checked, email = $('#g-email').checked;
    runAction(btn, getModel, 'Tailoring…', async (m, onStep) => {
      await tailor(a.id, { ...m, instructions: $('#g-instr').value.trim() }, onStep);
      if (cover) { onStep('Writing cover letter…'); await writeCover(a.id, m); }
      if (email) { onStep('Writing email…'); await writeEmail(a.id, m); location.hash = `#/app/${a.id}/email`; }
    });
  };
}

// "What was changed": the AI tags each bullet [rephrased] / [stretch] / [gap]; show those as coloured labels.
const CHANGE_TAGS = { rephrased: 'Rephrased', stretch: 'Stretch', gap: 'Gap' };
function changesHTML(md) {
  const html = safeMd(md).replace(/\[(rephrased|stretch|gap)\]\s*/gi,
    (_, t) => `<span class="ctag ${t.toLowerCase()}">${CHANGE_TAGS[t.toLowerCase()]}</span> `);
  const n = (html.match(/class="ctag stretch"/g) || []).length;
  return { html, stretches: n, tagged: html.includes('class="ctag') };
}

function viewApp(id, tab = 'resume') {
  const a = store.getApp(id);
  if (!a) { location.hash = '#/new'; return; }
  const nMsg = (a.messages || []).length;
  const nQ = (a.screening || []).length;
  const TABS = { resume: 'Resume', cover: 'Cover letter', email: 'Email', questions: `Questions${nQ ? ` <span class="count">${nQ}</span>` : ''}`, messages: `Messages${nMsg ? ` <span class="count">${nMsg}</span>` : ''}`, job: 'Job posting' };
  main.innerHTML = `
    <header class="app-head">
      <div class="fields">
        <input id="f-title" class="h-title" value="${esc(a.title)}" placeholder="Position title">
        <input id="f-company" class="h-company" value="${esc(a.company)}" placeholder="Company">
      </div>
      <div class="head-actions">
        <select id="f-status" class="status-pick st-${a.status}" aria-label="Status">${STATUSES.map(s => `<option value="${s}" ${s === a.status ? 'selected' : ''}>${s[0].toUpperCase() + s.slice(1)}</option>`).join('')}</select>
        <button id="archBtn">${a.archived ? 'Unarchive' : 'Archive'}</button>
        <button id="delBtn" class="danger">Delete</button>
      </div>
    </header>
    ${a.archived ? `<div class="banner">This application is archived${a.archivedAt ? ` (${ago(a.archivedAt)})` : ''}, so it's hidden from the sidebar. <a href="#/archive">All archived →</a></div>` : ''}
    <nav class="tabs">${Object.entries(TABS).map(([k, v]) =>
      `<a href="#/app/${id}/${k}" class="${k === tab ? 'active' : ''}">${v}</a>`).join('')}</nav>
    <section id="tabBody"></section>`;

  const patch = fields => store.patchApp(id, fields);
  const patchAndList = fields => { patch(fields); renderList(); };
  $('#f-title').onchange = e => patchAndList({ title: e.target.value });
  $('#f-company').onchange = e => patchAndList({ company: e.target.value });
  $('#f-status').onchange = e => { e.target.className = `status-pick st-${e.target.value}`; patchAndList({ status: e.target.value }); };
  $('#archBtn').onclick = () => setArchived(id, !a.archived);
  $('#delBtn').onclick = () => {
    if (!confirm(`Delete "${a.title || 'this application'}"? This can't be undone.`)) return;
    store.deleteApp(id);
    location.hash = a.archived ? '#/archive' : '#/new';
  };

  if (tab === 'job') return renderJobTab(a, patch);
  if (tab === 'messages') return renderMessagesTab(a, patch);
  if (tab === 'cover') return renderCoverTab(a, patch);
  if (tab === 'email') return renderEmailTab(a, patch);
  if (tab === 'questions') return renderQuestionsTab(a, patch);
  return renderResumeTab(a, patch);
}

// Shared "nothing generated yet" panel
function genPanel(title, hint, placeholder, label, onGo) {
  $('#tabBody').innerHTML = `<div class="gen-panel">
    <h3 style="margin-top:0">${title}</h3>
    <p class="muted">${hint}</p>
    ${pickerHTML('g')}
    <label>Extra instructions <span class="muted">(optional)</span></label>
    <input id="g-instr" placeholder="${placeholder}">
    <div style="margin-top:16px"><button id="g-go" class="primary">${label}</button></div>
  </div>`;
  const getModel = initPicker('g');
  $('#g-go').onclick = e => onGo(e.currentTarget, getModel, $('#g-instr').value.trim());
}

// fn(model, onStep): onStep("Step…") updates the button and the progress panel. Errors show in the panel.
async function runAction(btn, getModel, label, fn) {
  let m;
  try { m = getModel(); } catch (err) { return toast(err.message, true); }
  try { await withProgress(btn, label, onStep => fn(m, onStep)); route(); } catch { /* shown in the panel */ }
}

function renderResumeTab(a, patch) {
  const hasResume = a.mode === 'docx' ? !!a.lines : !!a.resumeMd;
  const go = (btn, getModel, instructions) =>
    runAction(btn, getModel, 'Tailoring…', (m, onStep) => tailor(a.id, { ...m, instructions }, onStep));

  if (!hasResume) {
    if (a.analysis?.keywords?.length) return renderFitPanel(a);
    $('#tabBody').innerHTML = `<div class="gen-panel">
      <h3 style="margin-top:0">Check your fit</h3>
      <p class="muted">Scores this job against your real experience, so you can decide whether to tailor.</p>
      ${pickerHTML('g')}
      <div style="margin-top:16px"><button id="g-go" class="primary">Check fit</button></div>
    </div>`;
    const getModel = initPicker('g');
    $('#g-go').onclick = e => runAction(e.currentTarget, getModel, 'Checking fit…', m => analyzeJob(a.id, m));
    return;
  }
  const ch = a.changes ? changesHTML(a.changes) : null;

  const isDocx = a.mode === 'docx';
  $('#tabBody').innerHTML = `
    <div class="toolbar">
      ${pickerHTML('g')}
      <input id="g-instr" class="instr" placeholder="Instructions for re-tailoring (optional)">
      <button id="g-go">Re-tailor</button>
      <div class="toolbar-end">
        <span id="saveStatus"></span>
        <span id="pagesSlot">${pagesBadge(a.pages)}</span>
        <button id="g-fit" ${a.pages > PAGE_LIMIT ? '' : 'hidden'}>Fit to 2 pages</button>
        <button id="dl-docx">Download .docx</button>
        ${googlePdfConfigured ? '<button id="dl-print" title="Open the browser\'s print window">Print</button>' : ''}
        <button id="dl-pdf" class="primary" title="${googlePdfConfigured ? 'Made by Google Docs from your DOCX' : 'Opens the print window: choose Save as PDF'}">Save as PDF</button>
      </div>
    </div>
    <div id="atsSlot">${atsPanel(a)}</div>
    ${ch ? `<details class="changes" ${ch.stretches ? 'open' : ''}><summary>What was changed${ch.stretches
      ? ` <span class="ctag stretch">${ch.stretches} stretch${ch.stretches > 1 ? 'es' : ''} to review</span>` : ''}</summary>
      ${ch.tagged ? '<p class="muted ctag-legend"><span class="ctag rephrased">Rephrased</span> same experience, posting\'s words · <span class="ctag stretch">Stretch</span> beyond your resume\'s wording: be ready to defend it, or delete it · <span class="ctag gap">Gap</span> not claimed</p>' : ''}
      ${ch.html}</details>` : ''}
    <p class="meta-line">${a.resumeModel ? `Generated with ${esc(a.resumeModel)} · ` : ''}${isDocx
      ? 'Your own DOCX styling is kept. Edit text after "|" on the left; delete a line to remove it, or duplicate a line to add one with the same formatting. Edits save automatically.'
      : 'Edit the text and check the preview. Edits save automatically.'}</p>
    ${paneSeg()}
    <div class="editor ${isDocx ? 'docx-mode' : ''}">
      <textarea id="d-md" spellcheck="true"></textarea>
      ${isDocx ? previewCol('d-preview') : '<div id="d-preview" class="paper"></div>'}
    </div>`;
  const getModel = initPicker('g');
  const ta = $('#d-md'), pv = $('#d-preview');
  ta.value = isDocx ? a.lines : a.resumeMd;

  let renderSeq = 0;
  const render = async () => {
    const cur = store.getApp(a.id);
    if (!isDocx) { pv.innerHTML = safeMd(cur.resumeMd); return; }
    const seq = ++renderSeq;
    try {
      const blob = await resumeBlob(cur);
      if (seq !== renderSeq) return;
      await renderDocx(blob, pv, cur.fonts, getView());
      if (seq !== renderSeq) return;
      fitPreview(pv);
    } catch (e) { pv.innerHTML = `<p class="danger" style="padding:16px">${esc(e.message)}</p>`; }
  };
  const remeasure = async () => {
    try {
      const pages = await measure(store.getApp(a.id));
      patch({ pages });
      $('#pagesSlot').innerHTML = pagesBadge(pages);
      $('#g-fit').hidden = pages <= PAGE_LIMIT;
    } catch { /* preview shows the error */ }
    refreshAts();
  };
  const refreshAts = () => {
    const open = $('#atsSlot details')?.open;
    $('#atsSlot').innerHTML = atsPanel(store.getApp(a.id));
    if (open != null && $('#atsSlot details')) $('#atsSlot details').open = open;
    bindAts();
  };
  const bindAts = () => {
    $('#ats-fix')?.addEventListener('click', e => {
      e.preventDefault(); // the button sits in <summary>; don't toggle the panel
      const btn = e.currentTarget;
      runAction(btn, getModel, 'Adding keywords…', async (m, onStep) => { await fixKeywords(a.id, m, onStep); await enforceLength(a.id, m, onStep); });
    });
    $('#ats-run')?.addEventListener('click', e => runAction(e.currentTarget, getModel, 'Reading the job…', m => analyzeJob(a.id, m)));
  };
  render();
  bindAts();
  if (isDocx) initViewToggle(render);
  initPaneToggle(isDocx ? render : null);
  window.onresize = () => fitPreview(pv);

  let t;
  ta.oninput = () => {
    if (!isDocx) pv.innerHTML = safeMd(ta.value);
    setSaveStatus('Editing…');
    clearTimeout(t);
    t = setTimeout(async () => {
      try {
        patch(isDocx ? { lines: ta.value } : { resumeMd: ta.value });
        setSaveStatus('Saved');
        if (isDocx) await render();
        remeasure();
      } catch (e) { setSaveStatus('Save failed'); toast(e.message, true); }
    }, isDocx ? 700 : 500);
  };

  $('#dl-docx').onclick = async () => {
    try {
      const cur = store.getApp(a.id);
      if (isDocx) downloadBlob(await resumeBlob(cur), `${fileBase(cur, 'resume')}.docx`);
      else await downloadDocx(cur, 'resume');
    } catch (e) { toast(e.message, true); }
  };
  const printResume = async () => {
    const w = isDocx ? window.open('', '_blank') : null;
    try {
      const cur = store.getApp(a.id);
      if (isDocx) await printDocx(await resumeBlob(cur), fileBase(cur, 'resume'), cur.page, cur.fonts, w);
      else printPdf(cur, 'resume');
    } catch (e) { w?.close(); toast(e.message, true); }
  };
  if (googlePdfConfigured) {
    preloadGoogle();
    $('#dl-print').onclick = printResume;
    $('#dl-pdf').onclick = e => googlePdf(e.currentTarget, 'resume', cur => (isDocx ? resumeBlob(cur) : mdDocxBlob(cur, 'resume')), printResume);
  } else $('#dl-pdf').onclick = printResume;
  $('#g-go').onclick = e => {
    if (!confirm('This replaces the current version, including your manual edits. Continue?')) return;
    go(e.currentTarget, getModel, $('#g-instr').value.trim());
  };
  $('#g-fit').onclick = e => {
    const btn = e.currentTarget;
    runAction(btn, getModel, 'Shortening…', (m, onStep) => enforceLength(a.id, m, onStep));
  };
}

// ATS check panel: keyword coverage of the current resume text (recomputed on every edit, no AI call).
function atsPanel(a) {
  if (!a.analysis) {
    return `<div class="ats"><div class="ats-head"><b>ATS check</b><span class="muted">Not run for this version.</span>
      <button id="ats-run" class="sm">Run ATS check</button></div></div>`;
  }
  const r = atsOf(a);
  if (!r) return '';
  const lvl = r.score >= 75 ? 'ok' : r.score >= 55 ? 'mid' : 'bad';
  const chip = (k, cls) => `<span class="kw ${cls}" title="${esc(k.note || '')}">${esc(k.term)}${k.weight === 'must' ? '' : ' <i>asset</i>'}</span>`;
  const adj = r.gaps.filter(k => k.status === 'adjacent'), miss = r.gaps.filter(k => k.status !== 'adjacent');
  return `<details class="ats" ${r.addable.length || r.missingTitle ? 'open' : ''}>
    <summary class="ats-head"><b>ATS check</b>
      ${a.analysis.fit ? `<span class="ats-score ${fitLevel(a.analysis.fit.score)}" title="${esc(a.analysis.fit.verdict)}">Fit ${a.analysis.fit.score}/100${a.analysis.fit.skills ? ` · skills ${a.analysis.fit.skills}%` : ''}</span>` : ''}
      <span class="ats-score ${lvl}">${r.score}% keyword match</span>
      <span class="muted">best honest score ≈ ${r.ceiling}% · ${r.matched.length}/${a.analysis.keywords.length} terms</span>
      ${r.addable.length || r.missingTitle ? '<button id="ats-fix" class="sm primary">Add missing keywords</button>' : ''}
    </summary>
    ${r.score < FIT_TARGET && r.ceiling < FIT_TARGET ? `<p class="ats-warn">${FIT_TARGET}% isn't honestly reachable for this posting (best ≈ ${r.ceiling}%). The remaining terms are real gaps.</p>` : ''}
    ${r.missingTitle ? `<p class="ats-warn">The target title <b>${esc(r.missingTitle)}</b> isn't in the resume. Put it in the headline or summary.</p>` : ''}
    ${r.warnings.map(w => `<p class="ats-warn">${esc(w)}</p>`).join('')}
    ${r.addable.length ? `<div class="ats-row"><span class="ats-lbl">You have these, but they're missing</span>${r.addable.map(k => chip(k, 'add')).join('')}</div>` : ''}
    <div class="ats-row"><span class="ats-lbl">Found</span>${r.matched.map(k => chip(k, 'hit')).join('') || '<span class="muted">none</span>'}</div>
    ${adj.length ? `<div class="ats-row"><span class="ats-lbl">Related experience, not the exact term</span>${adj.map(k => chip(k, 'adj')).join('')}</div>` : ''}
    ${miss.length ? `<div class="ats-row"><span class="ats-lbl">Real gaps: cover them in the letter or interview</span>${miss.map(k => chip(k, 'gap')).join('')}</div>` : ''}
    ${a.analysis.angle ? `<p class="muted ats-angle"><b>Angle:</b> ${esc(a.analysis.angle)}</p>` : ''}
  </details>`;
}

function renderCoverTab(a, patch) {
  const go = (btn, getModel, instructions) =>
    runAction(btn, getModel, 'Writing…', m => writeCover(a.id, { ...m, instructions }));

  if (!a.coverMd) {
    return genPanel('Write a cover letter', 'Uses the tailored resume (or your base resume) and this job posting.',
      'e.g. mention I can relocate, mention a referral from …', 'Write cover letter', go);
  }

  $('#tabBody').innerHTML = `
    <div class="toolbar">
      ${pickerHTML('g')}
      <input id="g-instr" class="instr" placeholder="Instructions for rewriting (optional)">
      <button id="g-go">Rewrite</button>
      <div class="toolbar-end">
        <span id="saveStatus"></span>
        <button id="dl-docx">Download .docx</button>
        ${googlePdfConfigured ? '<button id="dl-print" title="Open the browser\'s print window">Print</button>' : ''}
        <button id="dl-pdf" class="primary" title="${googlePdfConfigured ? 'Made by Google Docs from your DOCX' : 'Opens the print window: choose Save as PDF'}">Save as PDF</button>
      </div>
    </div>
    ${a.coverModel ? `<p class="meta-line">Generated with ${esc(a.coverModel)} · edits save automatically.</p>` : ''}
    ${paneSeg()}
    <div class="editor">
      <textarea id="d-md" spellcheck="true"></textarea>
      <div id="d-preview" class="paper"></div>
    </div>`;
  const getModel = initPicker('g');
  initPaneToggle();
  const ta = $('#d-md'), pv = $('#d-preview');
  ta.value = a.coverMd;
  pv.innerHTML = safeMd(a.coverMd);
  let t;
  ta.oninput = () => {
    pv.innerHTML = safeMd(ta.value);
    setSaveStatus('Editing…');
    clearTimeout(t);
    t = setTimeout(() => {
      try { patch({ coverMd: ta.value }); setSaveStatus('Saved'); } catch (e) { toast(e.message, true); }
    }, 500);
  };
  $('#dl-docx').onclick = async () => { try { await downloadDocx(store.getApp(a.id), 'cover'); } catch (e) { toast(e.message, true); } };
  const printCover = () => { try { printPdf(store.getApp(a.id), 'cover'); } catch (e) { toast(e.message, true); } };
  if (googlePdfConfigured) {
    preloadGoogle();
    $('#dl-print').onclick = printCover;
    $('#dl-pdf').onclick = e => googlePdf(e.currentTarget, 'cover', cur => mdDocxBlob(cur, 'cover'), printCover);
  } else $('#dl-pdf').onclick = printCover;
  $('#g-go').onclick = e => {
    if (!confirm('This replaces the current letter, including your manual edits. Continue?')) return;
    go(e.currentTarget, getModel, $('#g-instr').value.trim());
  };
}

// ---------- recruiter messages: paste in, AI drafts, you send it yourself ----------
async function draftReply(id, { provider, model, instructions = '' }) {
  const a = store.getApp(id);
  const thread = a.messages || [];
  if (!thread.some(m => m.dir === 'in')) throw new Error('Paste a message from the recruiter first.');
  const raw = await complete({
    provider, model, settings: store.getSettings(),
    system: prompts.REPLY_SYSTEM, context: candidateCtx(),
    user: prompts.replyUser({
      resume: resumeAsText(a) || store.getBaseResume().text,
      about: aboutFor(a),
      jobText: a.jobText, company: a.company, title: a.title, notes: a.notes, thread, instructions,
    }),
  });
  const out = prompts.parseReply(raw);
  return store.patchApp(id, { replyDraft: out.reply, replyNotes: out.notes, replyModel: `${provider}/${model}` });
}

// Application email: for positions you apply to by writing to someone, not through a website.
function renderEmailTab(a, patch) {
  const facts = store.getEmailFacts();
  const placeholders = prompts.findPlaceholders(`${a.emailSubject}\n${a.emailBody}`);
  $('#tabBody').innerHTML = `<div class="narrow">
    <p class="muted" style="margin-top:0">For positions you apply to by email. Uses your tailored resume (or base resume), career profile and
      the job posting if there is one. Attach the resume PDF yourself: email apps can't receive attachments from a link.</p>
    <div class="grid2">
      <div><label>Recipient name <span class="muted">(optional)</span></label><input id="e-name" value="${esc(a.emailToName)}" placeholder="e.g. Anna Smith"></div>
      <div><label>Recipient email</label><input id="e-to" type="email" value="${esc(a.emailTo)}" placeholder="jobs@company.com"></div>
    </div>
    <label>Context <span class="muted">(optional: how you heard about it, referral, what you know about the role)</span></label>
    <textarea id="e-ctx" rows="3" placeholder="e.g. Met Anna at the Toronto Unity meetup; they're hiring a VR developer for a training product">${esc(a.emailContext)}</textarea>
    <p class="muted" style="font-size:12px;margin:8px 0 0">${a.salary?.yearly
      ? `Expected salary for this job: <b>${esc(formatMoney(a.salary.yearly, a.salary.currency, a.salaryPeriod || store.getAboutMe().salaryPeriod))}</b> · <a href="#/app/${a.id}/job">change</a>`
      : `No expected salary yet: ${store.getAboutMe().baseYearly ? 'it will be suggested when you write the email' : 'set your current salary in <a href="#/profile">Career profile</a>'}, or set it in <a href="#/app/${a.id}/job">Job posting</a>.`}</p>
    <div class="toolbar" style="margin-top:12px">
      ${pickerHTML('g')}
      <input id="e-instr" class="instr" placeholder="Instructions (optional), e.g. mention I can start in January">
      <button id="e-go" class="primary">${a.emailBody ? 'Rewrite' : 'Write email'}</button>
    </div>
    ${(a.emailQuestions || []).length ? `<div class="banner" id="e-qs">
      <b>Before I write this email, I need a few details</b> (the posting asks for them and they aren't in your resume or profile):
      ${a.emailQuestions.map((q, i) => `<label>${esc(q)}</label><input data-q="${i}" value="${esc((a.emailAnswers || {})[q] || '')}">`).join('')}
      <div class="row" style="margin-top:10px;gap:12px;flex-wrap:wrap">
        <button id="e-answer" class="primary">Write email with these answers</button>
        <label class="chk"><input type="checkbox" id="e-remember"> Remember these answers for future emails</label>
      </div></div>` : ''}
    ${placeholders.length ? `<div class="banner err-banner">This email still has placeholders: <b>${placeholders.map(esc).join(', ')}</b>.
      Replace them before sending, or press Rewrite so I ask you for the missing details.</div>` : ''}
    <label>Subject</label>
    <input id="e-subj" value="${esc(a.emailSubject)}" placeholder="The subject appears here">
    <label>Email</label>
    <textarea id="e-body" rows="14" placeholder="The email appears here. Edit it freely; it saves automatically.">${esc(a.emailBody)}</textarea>
    <div class="row" style="margin-top:8px;gap:8px;flex-wrap:wrap">
      <button id="e-copy-s">Copy subject</button>
      <button id="e-copy-b">Copy email</button>
      <a id="e-open" class="btn primary" href="#">Open in email app</a>
      <a class="btn" href="#/app/${a.id}/resume">Resume PDF →</a>
      <span class="muted" style="font-size:12px">${a.emailModel ? `Written with ${esc(a.emailModel)}. ` : ''}</span>
      <span id="saveStatus" class="muted"></span>
    </div>
    ${Object.keys(facts).length ? `<details style="margin-top:18px"><summary class="muted">Saved answers used in every email and screening question (${Object.keys(facts).length})</summary>
      ${Object.entries(facts).map(([q, v]) => `<div class="row" style="gap:8px;margin:6px 0"><span style="flex:1"><b>${esc(q)}</b> ${esc(v)}</span>
        <button class="icon-btn" data-forget="${esc(q)}" title="Forget this answer" aria-label="Forget this answer">✕</button></div>`).join('')}
    </details>` : ''}
  </div>`;
  const getModel = initPicker('g');
  const fields = [['emailToName', '#e-name'], ['emailTo', '#e-to'], ['emailContext', '#e-ctx'], ['emailSubject', '#e-subj'], ['emailBody', '#e-body']];
  const mailto = () => {
    const q = new URLSearchParams({ subject: $('#e-subj').value, body: $('#e-body').value }).toString().replace(/\+/g, '%20');
    $('#e-open').href = `mailto:${encodeURIComponent($('#e-to').value.trim()).replace(/%40/g, '@')}?${q}`;
  };
  mailto();
  for (const [key, sel] of fields) {
    let t;
    $(sel).oninput = () => {
      mailto();
      setSaveStatus('Editing…');
      clearTimeout(t);
      t = setTimeout(() => { patch({ [key]: $(sel).value }); setSaveStatus('Saved'); }, 400);
    };
  }
  const copy = async (sel, what) => {
    try { await navigator.clipboard.writeText($(sel).value); toast(`${what} copied`); } catch { toast('Copy failed: select the text and copy it manually', true); }
  };
  $('#e-copy-s').onclick = () => copy('#e-subj', 'Subject');
  $('#e-copy-b').onclick = () => copy('#e-body', 'Email');
  $('#e-open').onclick = e => { if (!$('#e-body').value.trim()) { e.preventDefault(); toast('Write the email first', true); } };
  const write = btn => {
    for (const [key, sel] of fields.slice(0, 3)) patch({ [key]: $(sel).value });
    runAction(btn, getModel, 'Writing…', m => writeEmail(a.id, { ...m, instructions: $('#e-instr').value.trim() }));
  };
  $('#e-go').onclick = e => {
    if (a.emailBody && !confirm('This replaces the current email, including your edits. Continue?')) return;
    write(e.currentTarget);
  };
  if ($('#e-answer')) $('#e-answer').onclick = e => {
    const answers = { ...(a.emailAnswers || {}) };
    document.querySelectorAll('#e-qs [data-q]').forEach(el => { answers[a.emailQuestions[+el.dataset.q]] = el.value.trim(); });
    const empty = a.emailQuestions.filter(q => !answers[q]);
    if (empty.length) return toast(`Please answer: ${empty.join(' / ')}`, true);
    patch({ emailAnswers: answers });
    if ($('#e-remember').checked) store.saveEmailFacts({ ...facts, ...Object.fromEntries(a.emailQuestions.map(q => [q, answers[q]])) });
    write(e.currentTarget);
  };
  document.querySelectorAll('[data-forget]').forEach(b => (b.onclick = () => {
    const next = store.getEmailFacts();
    delete next[b.dataset.forget];
    store.saveEmailFacts(next);
    route();
  }));
}

// ---------- screening questions: paste the form's questions, get answers to copy back ----------
function renderQuestionsTab(a, patch) {
  const items = a.screening || [];
  const facts = store.getEmailFacts();
  const rows = t => Math.min(12, Math.max(1, Math.ceil(String(t).length / 90) + (String(t).match(/\n/g) || []).length));
  $('#tabBody').innerHTML = `<div class="msgs">
    <p class="muted" style="margin:0">For application forms with extra questions (LinkedIn Easy Apply, Workday, Greenhouse…).
      Answers use your tailored resume (or base resume), career profile, About me, the expected salary for this job and your saved answers.</p>
    ${items.length ? `<div class="qa-list">${items.map((x, i) => `
      <div class="qa ${x.need && !x.a ? 'qa-need' : ''}" data-id="${x.id}">
        <div class="qa-q"><span class="qa-n">${i + 1}</span><b>${esc(x.q)}</b>
          <button class="icon-btn" data-del="${x.id}" title="Delete question" aria-label="Delete question">✕</button></div>
        ${x.need && !x.a ? `<p class="qa-ask">Needs your answer: ${esc(x.need)}</p>` : ''}
        <textarea data-a="${x.id}" rows="${rows(x.a)}" placeholder="${x.need ? 'Type your answer' : 'Answer'}">${esc(x.a)}</textarea>
        <label class="qa-notes-label">Notes for this question <span class="muted">(new details or how to answer, used when you regenerate)</span></label>
        <textarea class="qa-notes" data-notes="${x.id}" rows="${Math.max(2, rows(x.notes || ''))}" placeholder="${x.need ? esc(x.need) : 'e.g. also mention the RoboTag multiplayer work, keep it under 200 characters'}">${esc(x.notes || '')}</textarea>
        <div class="row qa-actions">
          <button data-copy="${x.id}">Copy</button>
          <button data-redo="${x.id}" class="primary">Regenerate</button>
          <button data-keep="${x.id}" title="Use this answer for the same question in future applications and emails">${facts[x.q] === x.a && x.a ? 'Remembered ✓' : 'Remember'}</button>
        </div>
      </div>`).join('')}</div>
      <div class="row" style="justify-content:flex-end"><span id="saveStatus" class="muted"></span><button id="q-clear" class="link danger">Clear all</button></div>`
    : ''}
    <div class="gen-panel">
      <h3>${items.length ? 'Add more questions' : 'Paste the questions'}</h3>
      <textarea id="q-in" rows="7" placeholder="Copy the questions from the form and paste them here, one or many at once. Options like Yes / No can stay in, they help.
e.g.
How many years of work experience do you have with Unity?
Are you legally authorized to work in Canada? Yes / No
Why do you want to join our team?"></textarea>
      <div class="toolbar" style="margin:10px 0 0">
        ${pickerHTML('g')}
        <input id="q-instr" class="instr" placeholder="Instructions (optional), e.g. keep open answers under 300 characters">
        <button id="q-go" class="primary">Answer questions</button>
      </div>
    </div>
    ${Object.keys(facts).length ? `<details><summary class="muted">Saved answers used everywhere (${Object.keys(facts).length})</summary>
      ${Object.entries(facts).map(([q, v]) => `<div class="row" style="gap:8px;margin:6px 0"><span style="flex:1"><b>${esc(q)}</b> ${esc(v)}</span>
        <button class="icon-btn" data-forget="${esc(q)}" title="Forget this answer" aria-label="Forget this answer">✕</button></div>`).join('')}
    </details>` : ''}
  </div>`;
  const getModel = initPicker('g');
  const list = () => store.getApp(a.id).screening || [];
  const save = next => patch({ screening: next });

  $('#q-go').onclick = e => {
    const text = $('#q-in').value.trim();
    if (!text) return toast('Paste the questions first', true);
    runAction(e.currentTarget, getModel, 'Answering…', async m => {
      const added = await answerQuestions(a.id, { ...m, questions: text, instructions: $('#q-instr').value.trim() });
      save([...list(), ...added]);
    });
  };
  // Answer and notes text: autosave a moment after typing stops.
  const autosave = (attr, field) => main.querySelectorAll(`[data-${attr}]`).forEach(ta => {
    let t;
    ta.oninput = () => {
      setSaveStatus('Editing…');
      clearTimeout(t);
      t = setTimeout(() => {
        save(list().map(x => (x.id === ta.dataset[attr] ? { ...x, [field]: ta.value } : x)));
        setSaveStatus('Saved');
      }, 400);
    };
  });
  autosave('a', 'a');
  autosave('notes', 'notes');
  const item = id => list().find(x => x.id === id);
  const valueOf = id => main.querySelector(`[data-a="${id}"]`).value;
  main.querySelectorAll('[data-copy]').forEach(b => (b.onclick = async () => {
    const v = valueOf(b.dataset.copy);
    if (!v.trim()) return toast('Nothing to copy yet', true);
    try { await navigator.clipboard.writeText(v); toast('Copied'); } catch { toast('Copy failed: select the text and copy it manually', true); }
  }));
  main.querySelectorAll('[data-redo]').forEach(b => (b.onclick = () => {
    const x = item(b.dataset.redo);
    const notes = main.querySelector(`[data-notes="${x.id}"]`).value;
    runAction(b, getModel, 'Regenerating…', async m => {
      const [fresh] = await answerQuestions(a.id, { ...m, questions: x.q, notes, instructions: $('#q-instr').value.trim() });
      save(list().map(y => (y.id === x.id ? { ...y, a: fresh.a, need: fresh.need, notes } : y)));
    });
  }));
  main.querySelectorAll('[data-keep]').forEach(b => (b.onclick = () => {
    const x = item(b.dataset.keep), v = valueOf(x.id).trim();
    if (!v) return toast('Write the answer first', true);
    store.saveEmailFacts({ ...store.getEmailFacts(), [x.q]: v });
    toast('Remembered for future applications');
    route();
  }));
  main.querySelectorAll('.qa [data-del]').forEach(b => (b.onclick = () => { save(list().filter(x => x.id !== b.dataset.del)); route(); }));
  if ($('#q-clear')) $('#q-clear').onclick = () => { if (confirm('Delete all questions and answers for this job?')) { save([]); route(); } };
  main.querySelectorAll('[data-forget]').forEach(b => (b.onclick = () => {
    const next = store.getEmailFacts();
    delete next[b.dataset.forget];
    store.saveEmailFacts(next);
    route();
  }));
}

function renderMessagesTab(a, patch) {
  const thread = a.messages || [];
  const fmt = d => new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  $('#tabBody').innerHTML = `<div class="msgs">
    <div class="thread">
      ${thread.length ? thread.map(m => `
        <div class="msg ${m.dir}">
          <div class="msg-head"><b>${m.dir === 'in' ? 'Recruiter' : 'You'}</b><span>${esc(fmt(m.date))}</span>
            <button class="icon-btn" data-del="${m.id}" title="Delete message" aria-label="Delete message">✕</button></div>
          <div class="msg-body">${esc(m.text)}</div>
        </div>`).join('') : `<p class="muted">No messages yet. When a recruiter writes to you about this job, paste their email below.
        The app never connects to your email: you copy messages in and copy replies out.</p>`}
    </div>

    <div class="gen-panel">
      <label style="margin-top:0">Paste the recruiter's message</label>
      <textarea id="m-in" rows="6" placeholder="Paste the email text here (the part they wrote, not the whole quoted history)."></textarea>
      <div class="row" style="margin-top:8px;gap:12px">
        <button id="m-add">Add to conversation</button>
        <label class="chk"><input type="checkbox" id="m-add-draft" checked> and draft a reply</label>
      </div>
    </div>

    <div class="gen-panel">
      <h3 style="margin-top:0">Your reply</h3>
      <div class="toolbar">
        ${pickerHTML('g')}
        <input id="m-instr" class="instr" placeholder="What to say, e.g. available Tue/Wed afternoons; ask about the salary range">
        <button id="m-draft" class="primary">${a.replyDraft ? 'Redraft' : 'Draft reply'}</button>
      </div>
      ${a.replyNotes ? `<div class="banner">${safeMd(a.replyNotes)}</div>` : ''}
      <textarea id="m-reply" rows="12" placeholder="The drafted reply appears here. Edit it freely; it saves automatically.">${esc(a.replyDraft || '')}</textarea>
      <div class="row" style="margin-top:8px;gap:8px">
        <button id="m-copy" class="primary">Copy reply</button>
        <button id="m-sent">Mark as sent</button>
        <span class="muted" style="font-size:12px">${a.replyModel ? `Drafted with ${esc(a.replyModel)}. ` : ''}Fill any [placeholders] before sending.</span>
        <span id="saveStatus" class="muted"></span>
      </div>
    </div>
  </div>`;
  const getModel = initPicker('g');
  const reply = $('#m-reply');

  const runDraft = async btn => {
    let m;
    try { m = getModel(); } catch (err) { return toast(err.message, true); }
    try { await withProgress(btn, 'Drafting reply…', () => draftReply(a.id, { ...m, instructions: $('#m-instr').value.trim() })); route(); }
    catch { /* shown in the panel */ }
  };

  $('#m-add').onclick = async e => {
    const text = $('#m-in').value.trim();
    if (!text) return toast('Paste the message first', true);
    const msg = { id: crypto.randomUUID(), dir: 'in', text, date: new Date().toISOString() };
    patch({ messages: [...(store.getApp(a.id).messages || []), msg] });
    if ($('#m-add-draft').checked) { $('#m-in').value = ''; return runDraft(e.currentTarget); }
    route();
  };
  $('#m-draft').onclick = e => {
    if (reply.value.trim() && !confirm('Replace the current draft?')) return;
    runDraft(e.currentTarget);
  };

  let t;
  reply.oninput = () => {
    setSaveStatus('Editing…');
    clearTimeout(t);
    t = setTimeout(() => { patch({ replyDraft: reply.value }); setSaveStatus('Saved'); }, 400);
  };
  $('#m-copy').onclick = async () => {
    if (/\[[^\]]+\]/.test(reply.value) && !confirm('The reply still has [placeholders]. Copy anyway?')) return;
    try { await navigator.clipboard.writeText(reply.value); toast('Copied. Paste it into your email and send.'); }
    catch { reply.select(); toast('Press Ctrl+C to copy', true); }
  };
  $('#m-sent').onclick = () => {
    const text = reply.value.trim();
    if (!text) return toast('Nothing to mark as sent', true);
    const msg = { id: crypto.randomUUID(), dir: 'out', text, date: new Date().toISOString() };
    patch({ messages: [...(store.getApp(a.id).messages || []), msg], replyDraft: '', replyNotes: '' });
    route();
  };
  document.querySelectorAll('[data-del]').forEach(b => (b.onclick = () => {
    if (!confirm('Delete this message?')) return;
    patch({ messages: (store.getApp(a.id).messages || []).filter(m => m.id !== b.dataset.del) });
    route();
  }));
}

// Floating step-by-step progress panel (bottom right), with a running timer.
// steps: [{ id, label }] known up front (determinate bar), or [] with step(label) adding steps as they happen
// (for AI actions whose steps depend on the result, e.g. an extra shortening round): the bar is then indeterminate.
// Returns { step(id or label), done(msg), fail(msg, fallback) }.
function progressPanel(title, steps = [], { doneTitle = 'Done', failTitle = 'Something went wrong' } = {}) {
  const el = $('#progress');
  const open = !steps.length;
  steps = steps.map(s => ({ ...s, st: 'pending' }));
  const icon = { pending: '○', active: '<span class="spinner" style="width:11px;height:11px;display:inline-block"></span>', done: '✓', failed: '✕' };
  const started = Date.now();
  const secs = () => Math.round((Date.now() - started) / 1000);
  let head = title, msg = '', kind = '', extra = null;
  const render = () => {
    if (el._owner !== token) return; // a newer task took over the panel
    const n = steps.filter(s => s.st === 'done').length;
    const active = steps.some(s => s.st === 'active') ? 0.5 : 0;
    const pct = kind ? 100 : Math.round(((n + active) / Math.max(1, steps.length)) * 100);
    const rows = steps.length ? steps : [{ label: title.replace(/…$/, ''), st: kind === 'fail' ? 'failed' : kind ? 'done' : 'active' }];
    el.className = `${kind}${open && !kind ? ' open' : ''}`;
    el.innerHTML = `<div class="p-head">${esc(head)}<span class="p-time">${secs()} s</span><button class="p-x" aria-label="Close">×</button></div>
      <div class="p-bar"><i style="width:${open && !kind ? 35 : pct}%"></i></div>
      <ol>${rows.map(s => `<li class="${s.st}"><span class="dot">${icon[s.st]}</span>${esc(s.label)}</li>`).join('')}</ol>
      ${msg ? `<p class="p-msg">${esc(msg)}${extra ? `<button id="p-extra">${esc(extra.label)}</button>` : ''}</p>` : ''}`;
    el.querySelector('.p-x').onclick = () => { el.hidden = true; };
    if (extra) $('#p-extra').onclick = () => { el.hidden = true; extra.run(); };
  };
  const token = {};
  el._owner = token;
  clearTimeout(el._hide);
  clearInterval(el._tick);
  el._tick = setInterval(render, 1000);
  const stop = () => { if (el._owner === token) clearInterval(el._tick); };
  el.hidden = false;
  render();
  return {
    step(id) {
      if (open) {
        const label = String(id).replace(/…$/, '');
        const cur = steps.find(s => s.st === 'active');
        if (cur?.label === label) return render();
        if (cur) cur.st = 'done';
        steps.push({ id: label, label, st: 'active' });
      } else {
        for (const s of steps) {
          if (s.id === id) { s.st = 'active'; break; }
          s.st = 'done';
        }
      }
      render();
    },
    done(text) {
      for (const s of steps) s.st = 'done';
      kind = 'ok'; head = doneTitle; msg = text ?? '';
      render(); stop();
      if (el._owner === token) el._hide = setTimeout(() => { el.hidden = true; }, 6000);
    },
    fail(text, fallback) {
      for (const s of steps) if (s.st === 'active') s.st = 'failed';
      kind = 'fail'; head = failTitle; msg = text; extra = fallback;
      render(); stop();
    },
  };
}

// Runs a long task with the progress panel and a busy button. fn(onStep) reports steps ("Tailoring…").
// On success the button is left busy (callers usually re-render); on failure it's reset and the error rethrown.
// Token use of the AI calls in one task, shown when it finishes (cached = read from the provider's cache, ~10% price).
const fmtN = n => n.toLocaleString('en-US');
const usageText = u => (u.calls ? `${u.calls} AI call${u.calls > 1 ? 's' : ''} · ${fmtN(u.input)} tokens in${u.cached ? ` (${fmtN(u.cached)} cached)` : ''} · ${fmtN(u.output)} out` : '');

async function withProgress(btn, title, fn) {
  const p = progressPanel(title, [], { doneTitle: `${title.replace(/…$/, '')}: done`, failTitle: `${title.replace(/…$/, '')}: failed` });
  if (btn) busy(btn, true, title);
  const onStep = text => { if (btn?.isConnected) stepper(btn)(text); p.step(text); };
  const usage = { calls: 0, input: 0, cached: 0, output: 0 };
  onUsage(u => { usage.calls++; usage.input += u.input; usage.cached += u.cached; usage.output += u.output; });
  try {
    const out = await fn(onStep);
    onUsage(null);
    p.done(usageText(usage));
    return out;
  } catch (err) {
    onUsage(null);
    p.fail(err.message);
    if (btn?.isConnected) busy(btn, false);
    throw err;
  }
}

// Save as PDF through Google Drive (Google Docs renders the DOCX). The token request must start in the click.
async function googlePdf(btn, kind, makeDocx, printFallback) {
  const auth = getToken(); // first, still inside the click
  auth.catch(() => {});
  const id = location.hash.split('/')[2];
  const p = progressPanel('Saving PDF…', [
    { id: 'auth', label: 'Signing in to Google' },
    { id: 'docx', label: 'Preparing the document' },
    { id: 'upload', label: 'Uploading to Google Drive' },
    { id: 'export', label: 'Google Docs is making the PDF' },
    { id: 'save', label: 'Downloading the file' },
  ], { doneTitle: 'PDF saved', failTitle: 'PDF failed' });
  busy(btn, true, 'Making PDF…');
  try {
    p.step('auth');
    await auth;
    p.step('docx');
    const cur = store.getApp(id);
    const name = fileBase(cur, kind);
    const blob = await makeDocx(cur);
    const pdf = await docxToPdf(blob, name, auth, stage => p.step(stage));
    p.step('save');
    downloadBlob(pdf, `${name}.pdf`);
    p.done(`${name}.pdf (${Math.max(1, Math.round(pdf.size / 1024))} KB) is in your Downloads.`);
  } catch (err) {
    p.fail(err.message, printFallback && { label: 'Print instead', run: printFallback });
  }
  busy(btn, false);
}

function salaryCardHTML(a) {
  const me = store.getAboutMe();
  const period = a.salaryPeriod || me.salaryPeriod || 'yearly';
  const sal = a.salary || {};
  return `<div class="gen-panel salary-card">
    <div class="salary-head"><h3>Expected salary for this job</h3>
      ${sal.yearly ? `<span class="tag">${sal.edited ? 'Set by you' : 'AI suggestion'}</span>` : ''}</div>
    ${me.baseYearly ? '' : '<p class="banner" style="margin-top:0">Add your current salary in <a href="#/profile">Career profile → About me</a> first, so suggestions start from it.</p>'}
    ${moneyFieldHTML('sal', { yearly: sal.yearly, currency: sal.currency || me.currency || 'CAD', period })}
    ${sal.reason ? `<p class="salary-reason">${esc(sal.reason)}</p>` : ''}
    <div class="toolbar" style="margin:12px 0 0">${pickerHTML('g')}<button id="s-go">${sal.yearly ? 'Suggest again' : 'Suggest from posting'}</button></div>
    <p class="muted" style="font-size:12px;margin:6px 0 0">Suggested from the posting's range (if any), the role and your current salary. Emails and replies use it in the period selected here.</p>
  </div>`;
}

function initSalaryCard(a, patch) {
  const getModel = initPicker('g');
  const me = store.getAboutMe();
  const sal = a.salary || {};
  initMoneyField('sal', {
    yearly: sal.yearly, currency: sal.currency || me.currency || 'CAD', period: a.salaryPeriod || me.salaryPeriod || 'yearly',
    extraHint: st => (me.baseYearly ? `current ${esc(formatMoney(me.baseYearly, me.currency, st.period))}` : ''),
    onChange: ({ yearly, currency }) => {
      const cur = store.getApp(a.id).salary || {};
      patch({ salary: yearly > 0 ? { ...cur, yearly, currency, edited: true } : null });
      setSaveStatus('Saved');
    },
    onPeriod: period => patch({ salaryPeriod: period }),
  });
  $('#s-go').onclick = e => runAction(e.currentTarget, getModel, 'Thinking…', m => suggestSalary(a.id, m));
}

// ---------- money field: currency + amount + Year/Month/Hour switch, with live conversions ----------
const CURRENCIES = ['CAD', 'USD', 'EUR', 'GBP', 'INR', 'UAH', 'PLN', 'AUD'];
const PERIOD_SHORT = { yearly: 'Year', monthly: 'Month', hourly: 'Hour' };
const UNIT = { yearly: '/yr', monthly: '/mo', hourly: '/hr' };
const fmtNum = (v, period) => (v ? v.toLocaleString('en-US', { maximumFractionDigits: period === 'hourly' ? 2 : 0 }) : '');
const parseNum = v => parseFloat(String(v).replace(/[^0-9.]/g, '')) || 0;

function moneyFieldHTML(id, { yearly = 0, currency = 'CAD', period = 'yearly' }) {
  const curs = CURRENCIES.includes(currency) ? CURRENCIES : [currency, ...CURRENCIES];
  return `<div class="money" id="${id}">
    <div class="money-input">
      <select class="money-cur" aria-label="Currency">${curs.map(c => `<option ${c === currency ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
      <input class="money-amt" type="text" inputmode="decimal" autocomplete="off" aria-label="Amount" placeholder="0"
        value="${fmtNum(fromYearly(yearly, period), period)}">
      <span class="money-unit">${UNIT[period]}</span>
    </div>
    <div class="seg money-period" role="group" aria-label="Pay period">${Object.keys(PERIODS).map(k =>
      `<button type="button" data-p="${k}" class="${k === period ? 'on' : ''}">${PERIOD_SHORT[k]}</button>`).join('')}</div>
  </div>
  <p class="money-hint" id="${id}-hint"></p>`;
}

// onChange({ yearly, currency }) after typing; onPeriod(period) when the switch changes (amount stays the same money).
function initMoneyField(id, { yearly = 0, currency = 'CAD', period = 'yearly', extraHint = () => '', onChange, onPeriod }) {
  const root = $(`#${id}`), amt = root.querySelector('.money-amt'), cur = root.querySelector('.money-cur'), hint = $(`#${id}-hint`);
  let state = { yearly, currency, period };
  const showHint = () => {
    const others = Object.keys(PERIODS).filter(k => k !== state.period).map(k => formatMoney(state.yearly, state.currency, k));
    const extra = extraHint(state);
    hint.innerHTML = state.yearly ? `≈ ${others.map(esc).join(' · ')}${extra ? ` <span class="sep">|</span> ${extra}` : ''}` : (extra || '');
  };
  let t;
  const commit = () => { clearTimeout(t); t = null; onChange({ yearly: state.yearly, currency: state.currency }); };
  amt.oninput = () => {
    state.yearly = Math.round(toYearly(parseNum(amt.value), state.period) * 100) / 100;
    showHint();
    clearTimeout(t);
    t = setTimeout(commit, 500);
  };
  amt.onblur = () => { if (t) commit(); amt.value = fmtNum(fromYearly(state.yearly, state.period), state.period); };
  amt.onkeydown = e => { if (e.key === 'Enter') amt.blur(); };
  cur.onchange = () => { state.currency = cur.value; showHint(); commit(); };
  root.querySelectorAll('.money-period button').forEach(b => (b.onclick = () => {
    state.period = b.dataset.p;
    root.querySelectorAll('.money-period button').forEach(x => x.classList.toggle('on', x === b));
    amt.value = fmtNum(fromYearly(state.yearly, state.period), state.period);
    root.querySelector('.money-unit').textContent = UNIT[state.period];
    showHint();
    onPeriod(state.period);
  }));
  showHint();
}

function renderJobTab(a, patch) {
  $('#tabBody').innerHTML = `<div class="narrow">
    ${salaryCardHTML(a)}
    <label style="margin-top:0">Job post link</label>
    <div class="row"><input id="j-url" type="url" value="${esc(a.jobUrl)}" placeholder="https://…">
      ${a.jobUrl ? `<a class="btn" href="${esc(a.jobUrl)}" target="_blank" rel="noopener">Open ↗</a>` : ''}</div>
    <label>Job description <span class="muted">(used for re-tailoring)</span></label>
    <textarea id="j-text" rows="22">${esc(a.jobText)}</textarea>
    <label>Notes</label>
    <textarea id="j-notes" rows="5" placeholder="Recruiter name, salary range, interview dates…">${esc(a.notes)}</textarea>
    <p class="muted" id="saveStatus"></p>
  </div>`;
  initSalaryCard(a, patch);
  for (const [key, sel] of [['jobUrl', '#j-url'], ['jobText', '#j-text'], ['notes', '#j-notes']]) {
    const el = $(sel);
    let t;
    el.oninput = () => {
      setSaveStatus('Editing…');
      clearTimeout(t);
      // A changed posting makes the fit score and keyword plan stale: drop them so the next tailoring re-reads the job.
      t = setTimeout(() => { patch(key === 'jobText' ? { jobText: el.value, analysis: null } : { [key]: el.value }); setSaveStatus('Saved'); }, 400);
    };
  }
}

function viewProfile() {
  const text = store.getCareerProfile();
  const me = store.getAboutMe();
  const words = t => (t.trim() ? t.trim().split(/\s+/).length : 0);
  main.innerHTML = `<div style="max-width:900px">
    <div class="row" style="justify-content:space-between;flex-wrap:wrap"><h1>Career profile</h1>
      <a href="#/interview" class="btn">🎤 Fill it in by interview</a></div>
    <p class="muted">Everything you've done, in as much detail as you like: every role, project, number and skill, including things
      that don't fit on 2 pages. Tailoring, cover letters and recruiter replies read this alongside your base resume and may only use
      facts from these two. Markdown works well. Notes like "don't mention X" are followed too.</p>
    <div class="gen-panel" style="margin-bottom:18px">
      <h3 style="margin-top:0">About me</h3>
      <p class="muted" style="margin-top:0">Used in application emails and recruiter replies (links, notice period, current and expected salary).</p>
      <div class="grid2">
        <div><label>LinkedIn</label><input id="a-linkedin" type="url" value="${esc(me.linkedin)}" placeholder="https://www.linkedin.com/in/…"></div>
        <div><label>GitHub</label><input id="a-github" type="url" value="${esc(me.github)}" placeholder="https://github.com/…"></div>
        <div><label>Portfolio</label><input id="a-portfolio" type="url" value="${esc(me.portfolio)}" placeholder="https://…"></div>
        <div><label>Notice period at current job</label><input id="a-notice" value="${esc(me.noticePeriod)}" placeholder="e.g. 2 weeks"></div>
      </div>
      <label>Other links <span class="muted">(one per line)</span></label>
      <textarea id="a-other" rows="2" placeholder="https://…">${esc(me.otherLinks)}</textarea>
      <label>Current (base) salary</label>
      ${moneyFieldHTML('base', { yearly: me.baseYearly, currency: me.currency, period: me.salaryPeriod })}
      <p class="muted" style="font-size:12px;margin:4px 0 0">Your current pay ("current CTC"). The Year / Month / Hour choice is also the default for new applications.</p>
    </div>
    <h3>Career history</h3>
    <textarea id="p-text" class="big" spellcheck="true" placeholder="## Experience\n### Title · Company · Dates\n- What you built, with numbers…">${esc(text)}</textarea>
    <div class="row" style="margin-top:8px"><span id="saveStatus" class="muted"></span><span style="flex:1"></span>
      <span class="muted" id="p-count" style="font-size:12px">${words(text)} words</span></div>
  </div>`;
  const ta = $('#p-text');
  let t = null;
  const save = () => { clearTimeout(t); t = null; store.saveCareerProfile(ta.value); setSaveStatus('Saved'); };
  ta.oninput = () => {
    setSaveStatus('Editing…');
    $('#p-count').textContent = `${words(ta.value)} words`;
    clearTimeout(t);
    t = setTimeout(save, 700);
  };
  ta.onblur = () => { if (t) save(); };

  let ta2;
  const saveAbout = () => {
    store.saveAboutMe({
      ...store.getAboutMe(),
      linkedin: $('#a-linkedin').value.trim(), github: $('#a-github').value.trim(), portfolio: $('#a-portfolio').value.trim(),
      otherLinks: $('#a-other').value, noticePeriod: $('#a-notice').value.trim(),
    });
    setSaveStatus('Saved');
  };
  for (const id of ['#a-linkedin', '#a-github', '#a-portfolio', '#a-notice', '#a-other']) {
    $(id).oninput = () => { setSaveStatus('Editing…'); clearTimeout(ta2); ta2 = setTimeout(saveAbout, 500); };
  }
  initMoneyField('base', {
    yearly: me.baseYearly, currency: me.currency, period: me.salaryPeriod,
    onChange: ({ yearly, currency }) => { store.saveAboutMe({ ...store.getAboutMe(), baseYearly: yearly, currency }); setSaveStatus('Saved'); },
    onPeriod: period => store.saveAboutMe({ ...store.getAboutMe(), salaryPeriod: period }),
  });
}

// ---------- career interview ----------
// Talk (or type) with an AI interviewer that asks only about real gaps; profile updates are reviewed before saving.
let viewCleanup = null; // the router calls this when leaving a view (stops the mic and speech)
const IV_LANGS = [['en-US', 'English (US)'], ['en-CA', 'English (Canada)'], ['en-GB', 'English (UK)'], ['uk-UA', 'Українська']];
const IV_PAUSE_MS = 3500; // hands-free: send after this much silence

function viewInterview() {
  let iv = store.getInterview();
  let alive = true, asking = false, prefix = '', pauseTimer = null;
  const savedLang = localStorage.getItem('rt.iv.lang')
    || (IV_LANGS.some(([c]) => c === navigator.language) ? navigator.language : 'en-US');

  main.innerHTML = `<div class="msgs iv">
    <div>
      <h1 style="margin-bottom:4px">Career interview</h1>
      <p class="muted" style="margin-top:0">Talk or type about your experience. The interviewer reads your career profile and base resume
        and asks only about real gaps, one question at a time. Remembered something later? Come back and just tell it.
        Nothing changes in your profile until you review and approve an update.</p>
    </div>
    <div class="toolbar" style="margin:0">
      ${pickerHTML('iv')}
      <select id="iv-lang" title="Language for dictation and the read-aloud voice" style="width:auto">
        ${IV_LANGS.map(([c, l]) => `<option value="${c}" ${c === savedLang ? 'selected' : ''}>${l}</option>`).join('')}</select>
      ${canSpeak ? '<label class="chk"><input type="checkbox" id="iv-speak"> Read questions aloud</label>' : ''}
      <span class="spacer"></span>
      <button id="iv-reset">New interview</button>
    </div>
    <div id="iv-review"></div>
    <div class="thread" id="iv-thread"></div>
    <div class="gen-panel" id="iv-compose">
      <textarea id="iv-in" rows="4" placeholder="${canListen ? 'Press Talk and speak, or type here. Your words appear as you talk, and you can fix them before sending.' : 'Type your answer here.'}"></textarea>
      <div class="row iv-actions">
        ${canListen ? '<button id="iv-mic" class="mic" title="Start or stop dictation">🎤 Talk</button>' : ''}
        <button id="iv-send" class="primary" title="Send (Ctrl+Enter)">Send</button>
        ${canListen ? `<label class="chk" title="After each question, the mic turns on by itself; your answer is sent after a ${IV_PAUSE_MS / 1000}-second pause">
          <input type="checkbox" id="iv-hands"> Hands-free</label>` : ''}
        <span id="iv-status" class="muted"></span>
      </div>
      <p class="muted iv-note">${canListen
        ? 'Dictation uses your browser\'s speech service (Chrome sends the audio to Google, Edge to Microsoft, Safari to Apple). Only the text goes to your AI model.'
        : 'This browser has no dictation. Voice input works in Chrome, Edge and Safari; typing works everywhere.'}</p>
    </div>
    <div class="gen-panel" id="iv-update" hidden></div>
  </div>`;

  const getModel = initPicker('iv');
  const input = $('#iv-in'), status = $('#iv-status'), mic = $('#iv-mic');
  const speakBox = $('#iv-speak'), hands = $('#iv-hands');
  const lang = () => $('#iv-lang').value;
  if (speakBox) speakBox.checked = localStorage.getItem('rt.iv.speak') === '1';
  if (hands) hands.checked = localStorage.getItem('rt.iv.hands') === '1';
  $('#iv-lang').onchange = () => localStorage.setItem('rt.iv.lang', lang());
  if (speakBox) speakBox.onchange = () => { localStorage.setItem('rt.iv.speak', speakBox.checked ? '1' : '0'); if (!speakBox.checked) stopSpeaking(); };
  if (hands) hands.onchange = () => {
    localStorage.setItem('rt.iv.hands', hands.checked ? '1' : '0');
    if (hands.checked && speakBox && !speakBox.checked) { speakBox.checked = true; speakBox.onchange(); }
  };

  // ----- dictation -----
  const setStatus = t => { status.textContent = t || ''; };
  const dict = canListen ? createDictation({
    onText: t => {
      input.value = prefix ? `${prefix} ${t}` : t;
      input.scrollTop = input.scrollHeight;
      clearTimeout(pauseTimer);
      if (hands?.checked && t) {
        setStatus('Listening… (pause to send)');
        pauseTimer = setTimeout(() => { if (dict.listening) send(); }, IV_PAUSE_MS);
      }
    },
    onState: (on, err) => {
      if (!alive) return;
      mic.classList.toggle('on', on);
      mic.innerHTML = on ? '■ Stop' : '🎤 Talk';
      setStatus(on ? 'Listening…' : '');
      if (!on) clearTimeout(pauseTimer);
      if (err) toast(err, true);
    },
  }) : null;
  const startMic = () => {
    if (!dict || dict.listening) return;
    stopSpeaking();
    prefix = input.value.trim();
    dict.start(lang());
  };
  if (mic) mic.onclick = () => (dict.listening ? dict.stop() : startMic());

  const say = (text, thenListen = false) => {
    if (dict?.listening) dict.stop();
    setStatus('Speaking…');
    speak(text, lang(), () => {
      if (!alive) return;
      setStatus('');
      if (thenListen && hands?.checked && !asking) startMic();
    });
  };

  // ----- conversation -----
  const renderThread = () => {
    const t = iv.turns;
    const parts = t.map((m, k) => `
      <div class="msg ${m.role === 'me' ? 'out' : ''}">
        <div class="msg-head"><b>${m.role === 'ai' ? 'Interviewer' : 'You'}</b>
          ${m.role === 'ai' && canSpeak ? `<button class="icon-btn say" data-say="${k}" title="Read aloud" aria-label="Read aloud">🔊</button>` : ''}</div>
        <div class="msg-body">${esc(m.text)}</div>
      </div>${k === iv.appliedUpTo - 1 && k < t.length - 1 ? '<div class="iv-divider">Saved to your profile up to here</div>' : ''}`);
    if (!t.length) {
      parts.push(`<div class="gen-panel iv-empty">
        <p style="margin-top:0">The interviewer will look at what's already in your profile and start with the biggest gap.
          You can also just start talking about something you remembered.</p>
        <button id="iv-start" class="primary">Start interview</button></div>`);
    }
    if (asking) parts.push('<div class="msg"><div class="msg-body muted"><span class="spinner"></span> Thinking…</div></div>');
    $('#iv-thread').innerHTML = parts.join('');
    document.querySelectorAll('[data-say]').forEach(b => (b.onclick = () => say(iv.turns[+b.dataset.say].text)));
    const st = $('#iv-start');
    if (st) st.onclick = () => ask();
    $('#iv-compose').scrollIntoView({ block: 'nearest' });
  };
  const setBusy = on => {
    asking = on;
    $('#iv-send').disabled = on;
    $('#iv-reset').disabled = on;
  };

  async function ask() {
    let m;
    try { m = getModel(); } catch (err) { return toast(err.message, true); }
    setBusy(true);
    renderThread();
    try {
      const raw = await complete({
        ...m, settings: store.getSettings(), system: prompts.INTERVIEW_SYSTEM,
        user: prompts.interviewUser({ profile: store.getCareerProfile(), resume: store.getBaseResume().text, turns: iv.turns }),
      });
      const out = prompts.parseInterview(raw);
      if (!out.text) throw new Error('The model returned an empty reply. Try again or pick another model.');
      iv = store.getInterview();
      iv = { ...iv, turns: [...iv.turns, { role: 'ai', text: out.text, date: new Date().toISOString(), ...(out.done ? { done: true } : {}) }] };
      store.saveInterview(iv);
      setBusy(false);
      if (!alive) return;
      renderThread();
      renderUpdate();
      if (speakBox?.checked) say(out.text, true);
    } catch (err) {
      setBusy(false);
      if (!alive) return;
      toast(err.message, true);
      renderThread();
    }
  }

  function send() {
    clearTimeout(pauseTimer);
    if (dict?.listening) dict.abort(); // what's in the box is what gets sent
    const text = input.value.trim();
    if (!text || asking) return;
    input.value = '';
    prefix = '';
    stopSpeaking();
    iv = store.getInterview();
    iv = { ...iv, turns: [...iv.turns, { role: 'me', text, date: new Date().toISOString() }] };
    store.saveInterview(iv);
    renderUpdate();
    ask();
  }
  $('#iv-send').onclick = send;
  input.onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } };
  // Typing while dictating: stop the mic so the two don't fight over the text box.
  input.addEventListener('keydown', e => { if (dict?.listening && e.key.length === 1) dict.stop(); });

  $('#iv-reset').onclick = () => {
    const unsaved = iv.turns.slice(iv.appliedUpTo).some(t => t.role === 'me');
    if (!iv.turns.length) return;
    if (!confirm(unsaved
      ? 'Start a new interview? Some answers are not in your profile yet and will be lost. (Use "Update profile" first to keep them.)'
      : 'Start a new interview? The conversation is cleared; everything already saved stays in your profile.')) return;
    stopSpeaking();
    dict?.abort();
    iv = { turns: [], appliedUpTo: 0, pending: null };
    store.saveInterview(iv);
    renderThread();
    renderUpdate();
  };

  // ----- profile update -----
  function renderUpdate() {
    const box = $('#iv-update');
    if (iv.pending) { box.hidden = true; return renderReview(); }
    $('#iv-review').innerHTML = '';
    const fresh = iv.turns.slice(iv.appliedUpTo).filter(t => t.role === 'me').length;
    box.hidden = !iv.turns.some(t => t.role === 'me');
    box.innerHTML = `<div class="row" style="gap:12px;flex-wrap:wrap">
      <div style="flex:1;min-width:220px"><b>Update your career profile</b>
        <div class="muted" style="font-size:13px">${fresh
          ? `${fresh} answer${fresh > 1 ? 's' : ''} not in your profile yet. You'll review the changes before anything is saved.`
          : 'Everything you said is already in your profile.'}</div></div>
      <button id="iv-merge" class="primary" ${fresh ? '' : 'disabled'}>Update profile</button></div>`;
    $('#iv-merge').onclick = e => merge(e.currentTarget);
  }

  async function merge(btn) {
    let m;
    try { m = getModel(); } catch (err) { return toast(err.message, true); }
    const upTo = iv.turns.length;
    const from = Math.max(0, iv.appliedUpTo - 1); // include the question that led to the first new answer
    try {
      await withProgress(btn, 'Updating profile…', async () => {
        const base = store.getCareerProfile();
        const raw = await complete({
          ...m, settings: store.getSettings(), system: prompts.PROFILE_MERGE_SYSTEM,
          user: prompts.profileMergeUser({ profile: base, turns: iv.turns.slice(from, upTo) }),
      });
      const out = prompts.parseProfileMerge(raw);
      if (!out.profile) throw new Error('The model did not return the profile in the expected format. Try again or pick a stronger model.');
      iv = { ...store.getInterview(), pending: { profile: out.profile, changes: out.changes, upTo, base, model: `${m.provider}/${m.model}` } };
      store.saveInterview(iv);
      });
    } catch {
      return; // shown in the panel
    }
    if (alive) { renderUpdate(); $('#iv-review').scrollIntoView({ block: 'start', behavior: 'smooth' }); }
  }

  function renderReview() {
    const p = iv.pending;
    const current = store.getCareerProfile();
    let draft = p.profile, mode = 'diff', t;
    const shrunk = current.trim() && draft.length < current.length * 0.85;
    $('#iv-review').innerHTML = `<div class="gen-panel iv-review">
      <h3 style="margin-top:0">Review the profile update</h3>
      ${current !== p.base ? '<div class="banner">Your profile was edited after this update was made. Saving replaces it with the version below, so check the removed lines.</div>' : ''}
      ${shrunk ? '<div class="banner">The updated profile is noticeably shorter than your current one. Check the removed lines before saving.</div>' : ''}
      ${p.changes ? `<div class="changes">${safeMd(p.changes)}</div>` : ''}
      <div class="seg" id="iv-rseg" style="margin-bottom:8px"><button data-v="diff" class="on">Changes</button><button data-v="edit">Edit full text</button></div>
      <div id="iv-rbody"></div>
      <div class="row" style="margin-top:12px;gap:8px;flex-wrap:wrap">
        <button id="iv-approve" class="primary">Approve and save</button>
        <button id="iv-discard">Discard</button>
        <span class="muted" style="font-size:12px">Made with ${esc(p.model)}</span>
      </div></div>`;
    const body = $('#iv-rbody');
    const show = () => {
      if (mode === 'diff') {
        const rows = withContext(lineDiff(current, draft));
        const changed = rows.some(r => r.type === 'add' || r.type === 'del');
        body.innerHTML = changed
          ? `<div class="diff">${rows.map(r => `<div class="d-${r.type}">${r.type === 'add' ? '+ ' : r.type === 'del' ? '− ' : r.type === 'skip' ? '' : '  '}${esc(r.text) || '&nbsp;'}</div>`).join('')}</div>`
          : '<p class="muted">No changes to your profile.</p>';
      } else {
        body.innerHTML = '<textarea id="iv-draft" class="big"></textarea>';
        const ta = $('#iv-draft');
        ta.value = draft;
        ta.oninput = () => {
          draft = ta.value;
          clearTimeout(t);
          t = setTimeout(() => { iv = { ...store.getInterview(), pending: { ...p, profile: draft } }; store.saveInterview(iv); }, 600);
        };
      }
    };
    $('#iv-rseg').onclick = e => {
      const v = e.target.closest('button')?.dataset.v;
      if (!v || v === mode) return;
      mode = v;
      $('#iv-rseg').querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.v === mode));
      show();
    };
    show();
    $('#iv-approve').onclick = () => {
      clearTimeout(t);
      store.saveCareerProfile(draft);
      iv = { ...store.getInterview(), appliedUpTo: p.upTo, pending: null };
      store.saveInterview(iv);
      toast('Career profile updated');
      renderThread();
      renderUpdate();
    };
    $('#iv-discard').onclick = () => {
      if (!confirm('Discard this update? Your answers stay in the conversation, so you can run the update again.')) return;
      clearTimeout(t);
      iv = { ...store.getInterview(), pending: null };
      store.saveInterview(iv);
      renderUpdate();
    };
  }

  renderThread();
  renderUpdate();
  viewCleanup = () => { alive = false; clearTimeout(pauseTimer); dict?.abort(); stopSpeaking(); };
}

function viewResume() {
  const r = store.getBaseResume();
  const isDocx = r.mode === 'docx' && store.getTemplate(r.templateId);
  main.innerHTML = `<div style="max-width:1200px">
    <h1>Base resume</h1>
    <p class="muted">Every tailored version starts from this.
      <b>To keep your own design</b> (colors, fonts, links, spacing), upload it as <b>DOCX</b> — from Google Docs:
      <i>File → Download → Microsoft Word (.docx)</i>. PDF, TXT or pasted text also work, but then the built-in layout is used.</p>
    <div class="row" style="margin:14px 0">
      <input type="file" id="b-file" accept=".docx,.pdf,.txt,.md" style="flex:0 1 auto">
      <span style="flex:1"></span>
      <span id="b-pages">${pagesBadge(r.pages)}</span>
      <span class="muted" style="font-size:12px">${r.updatedAt ? `${esc(r.fileName || 'Edited')} · ${isDocx ? 'style template' : 'plain text'} · updated ${new Date(r.updatedAt).toLocaleString()}` : 'Not set yet'}</span>
    </div>
    ${isDocx ? `
      ${paneSeg()}
      <div class="editor docx-mode">
        <div>
          <p class="muted" style="margin-top:0">What the AI sees: one line per paragraph. Edit the text after "| " and it saves automatically.
            The § number links each line to its formatting, so keep it. Delete a line to drop it, or duplicate a line to add one with the same style.
            Lines marked [link] contain hyperlinks; change those in Google Docs and re-upload.</p>
          <textarea id="b-lines" class="big" spellcheck="true">${esc(r.lines)}</textarea>
          <div class="row" style="margin-top:8px"><button id="b-reset">Reset to original</button><span id="saveStatus" class="muted"></span></div>
        </div>
        ${previewCol('b-preview')}
      </div>` : `
      <textarea id="b-text" class="big" placeholder="Paste your resume here…">${esc(r.text)}</textarea>
      <div class="row" style="margin-top:12px"><button id="b-save" class="primary">Save</button><span id="saveStatus"></span></div>`}
  </div>`;

  if (isDocx) {
    const pv = $('#b-preview'), ta = $('#b-lines');
    const tpl = store.getTemplate(r.templateId);
    let seq = 0;
    const renderBase = async () => {
      const mine = ++seq;
      try {
        const blob = await buildDocx(tpl, store.getBaseResume().lines);
        if (mine !== seq) return;
        await renderDocx(blob, pv, r.fonts, getView());
        fitPreview(pv);
      } catch (e) { pv.textContent = e.message; }
    };
    // Save edited lines: hyperlink lines always keep their original text (the DOCX keeps them unchanged anyway).
    const saveLines = async lines => {
      const original = (await parseTemplate(fromB64(tpl))).lines;
      const fixed = protectLinks(lines, original);
      const blob = await buildDocx(tpl, fixed);
      const pages = await measureDocxPages(blob, r.page, r.fonts);
      store.saveBaseResume({ ...store.getBaseResume(), lines: fixed, text: linesToPlain(fixed), pages });
      $('#b-pages').innerHTML = pagesBadge(pages);
      return fixed;
    };
    renderBase();
    initViewToggle(renderBase);
    initPaneToggle(renderBase);
    window.onresize = () => fitPreview(pv);

    let t = null;
    const flush = async () => {
      clearTimeout(t);
      t = null;
      try {
        const fixed = await saveLines(ta.value);
        if (fixed !== ta.value && document.activeElement !== ta) ta.value = fixed; // show protected link lines as they really are
        setSaveStatus('Saved');
        renderBase();
      } catch (e) { setSaveStatus('Save failed'); toast(e.message, true); }
    };
    ta.oninput = () => {
      setSaveStatus('Editing…');
      clearTimeout(t);
      t = setTimeout(flush, 700);
    };
    ta.onblur = () => {
      if (t) return flush();
      const saved = store.getBaseResume().lines; // already saved while typing: just show the protected version
      if (saved !== ta.value) ta.value = saved;
    };
    $('#b-reset').onclick = async () => {
      if (!confirm('Discard your edits and restore the text from the uploaded DOCX?')) return;
      const original = (await parseTemplate(fromB64(tpl))).lines;
      ta.value = await saveLines(original);
      setSaveStatus('Restored');
      renderBase();
    };
  } else {
    $('#b-save').onclick = () => {
      const text = $('#b-text').value;
      store.saveBaseResume({ ...store.getBaseResume(), mode: 'text', text, lines: '', templateId: '' });
      measureMdPages(text).then(pages => store.saveBaseResume({ ...store.getBaseResume(), pages }));
      setSaveStatus('Saved');
      toast('Base resume saved');
    };
  }

  $('#b-file').onchange = async e => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      if (f.name.toLowerCase().endsWith('.docx')) {
        const buf = await f.arrayBuffer();
        const tpl = await parseTemplate(buf);
        const b64 = toB64(buf);
        if (b64.length > 2_000_000) throw new Error('This DOCX is large (big images?). Remove images or compress them and try again.');
        const templateId = await store.saveTemplate(b64);
        const pages = await measureDocxPages(new Blob([buf]), tpl.page, tpl.fonts);
        store.saveBaseResume({ mode: 'docx', fileName: f.name, templateId, text: tpl.text, lines: tpl.lines, page: tpl.page, fonts: tpl.fonts, pages });
        toast(pages > PAGE_LIMIT ? `Imported. Note: your base resume is about ${pages.toFixed(1)} pages; tailored versions will be cut to 2.` : 'Imported — tailored resumes will keep this styling');
      } else {
        const text = await extractResumeText(f);
        const pages = await measureMdPages(text);
        store.saveBaseResume({ mode: 'text', fileName: f.name, text, lines: '', templateId: '', page: null, fonts: [], pages });
        toast('Imported as plain text (upload a DOCX to keep your own styling)');
      }
      viewResume();
    } catch (err) { toast(err.message, true); }
  };
}

function viewSettings() {
  const s = store.getSettings();
  const vault = store.vaultStatus();
  const legacy = store.legacyLocal().keys; // plain-text keys saved in this browser before accounts
  const useLegacy = vault === 'none' && Object.keys(legacy).length > 0;
  const keyed = state.providers.filter(p => p.needsKey);
  const mask = k => (k ? `••••${k.slice(-4)}` : '');
  const keyLink = (url, text) => (url ? `<a class="key-link" href="${esc(url)}" target="_blank" rel="noopener">${text} ↗</a>` : '');
  const keyRows = keyed.map(p => `<div class="key-row">
      <span>${esc(p.label)}${keyLink(p.keyUrl, 'Get a key')}</span>
      <input type="password" id="k-${p.id}" placeholder="${s.keys[p.id] ? `Saved (${mask(s.keys[p.id])}) — type to replace` : 'Paste API key'}" autocomplete="off">
      ${s.keys[p.id] ? `<label class="chk"><input type="checkbox" id="c-${p.id}"> remove</label>` : '<span></span>'}
    </div>`).join('');
  const remember = id => `<label class="chk"><input type="checkbox" id="${id}" checked> Remember on this device</label>`;

  main.innerHTML = `<div class="narrow">
    <h1>Settings</h1>

    <h3>API keys</h3>
    <p class="muted">Your keys are encrypted <b>in this browser</b> with your passphrase before they're saved to your account.
      The database only holds the encrypted version, so nobody can read your keys without the passphrase, not even the server.
      Keys are sent only to the provider you pick. If you forget the passphrase, reset it and paste your keys again.</p>
    ${vault === 'locked' ? `
      <div class="banner">
        <b>Your keys are locked.</b> Enter your passphrase to use them on this device.
        <div class="row" style="margin-top:8px">
          <input type="password" id="v-unlock" placeholder="Passphrase" autocomplete="off">
          <button id="v-unlock-go" class="primary">Unlock</button>
        </div>
        <div class="row" style="margin-top:8px;justify-content:space-between">${remember('v-remember')}
          <button id="v-reset" class="link danger">Forgot passphrase? Reset keys</button></div>
      </div>` : `
      ${useLegacy ? `<div class="banner">Found ${Object.keys(legacy).length} API key(s) saved in this browser before accounts.
        They're filled in below: set a passphrase and press <b>Save settings</b> to move them into your account, encrypted.</div>` : ''}
      ${keyRows}
      ${vault === 'none' ? `
        <div class="grid2">
          <div><label>Passphrase <span class="muted">(at least 8 characters)</span></label><input type="password" id="v-pass" autocomplete="new-password"></div>
          <div><label>Repeat passphrase</label><input type="password" id="v-pass2" autocomplete="new-password"></div>
        </div>
        <p class="muted" style="margin:6px 0 16px;font-size:12px">Different from your sign-in password. ${remember('v-remember')}</p>`
      : `<p class="muted" style="font-size:12px">Unlocked on this device. <button id="v-lock" class="link">Lock now</button></p>`}`}
    <div class="key-row"><span>Ollama URL${keyLink(state.providers.find(p => p.id === 'ollama')?.keyUrl, 'Download Ollama')}</span><input id="s-ollama" value="${esc(s.ollamaUrl)}"><span></span></div>

    <h3 style="margin-top:28px">Default model</h3>
    <p class="muted">Used until you pick something else (the last model you used is remembered too).</p>
    ${pickerHTML('s')}
    <div style="margin-top:24px"><button id="s-save" class="primary">Save settings</button></div>

    <h3 style="margin-top:40px">Account</h3>
    <p class="muted">Signed in as <b>${esc(state.user.email)}</b>. Your resume, templates and applications are saved to your account
      and only you can see them.</p>
    <div class="row">
      <input type="password" id="a-pass" placeholder="New sign-in password (at least 8 characters)" autocomplete="new-password">
      <button id="a-save">Change password</button>
    </div>

    <h3 style="margin-top:40px">Backup</h3>
    <p class="muted">Download everything as a file, or import a backup into this account. API keys are not included.</p>
    <div class="row">
      <button id="x-export">Export backup (.json)</button>
      <label class="btn" style="margin:0">Import backup<input type="file" id="x-import" accept=".json" hidden></label>
    </div>
  </div>`;
  initPicker('s');
  $('#s-prov').value = s.defaultProvider;
  $('#s-model').value = s.defaultModel;
  if (useLegacy) for (const [id, v] of Object.entries(legacy)) { const el = $(`#k-${id}`); if (el) el.value = v; }

  const afterKeysChange = () => { state.models = {}; loadMeta(); viewSettings(); };
  if (vault === 'locked') {
    const go = async () => {
      const btn = $('#v-unlock-go');
      busy(btn, true, 'Unlocking…');
      try {
        await store.unlock($('#v-unlock').value, $('#v-remember').checked);
        toast('Keys unlocked');
        afterKeysChange();
      } catch (e) { busy(btn, false); toast(e.message, true); }
    };
    $('#v-unlock-go').onclick = go;
    $('#v-unlock').onkeydown = e => { if (e.key === 'Enter') go(); };
    $('#v-reset').onclick = async () => {
      if (!confirm('Delete your saved API keys? You\'ll need to paste them again and choose a new passphrase.')) return;
      await store.resetVault();
      afterKeysChange();
    };
  }
  if (vault === 'unlocked') {
    $('#v-lock').onclick = async () => { await store.lock(); toast('Keys locked on this device'); afterKeysChange(); };
  }

  $('#s-save').onclick = async e => {
    const btn = e.currentTarget;
    const next = { ...s, keys: { ...s.keys } };
    if (vault !== 'locked') {
      keyed.forEach(p => {
        const v = $(`#k-${p.id}`).value.trim();
        if (v) next.keys[p.id] = v;
        if ($(`#c-${p.id}`)?.checked) delete next.keys[p.id];
      });
    }
    next.ollamaUrl = $('#s-ollama').value.trim();
    next.defaultProvider = $('#s-prov').value;
    next.defaultModel = $('#s-model').value.trim();
    const keysChanged = JSON.stringify(next.keys) !== JSON.stringify(s.keys);
    try {
      if (keysChanged && vault === 'none') {
        const pass = $('#v-pass').value;
        if (pass !== $('#v-pass2').value) throw new Error('The two passphrases don\'t match.');
        busy(btn, true, 'Encrypting…');
        await store.setupVault(pass, $('#v-remember').checked);
      }
      store.saveSettings(next);
      if (keysChanged) {
        await store.syncNow();
        store.clearLegacyKeys(); // the plain-text copy in this browser is no longer needed
      }
      localStorage.removeItem('rt.lastModel');
      toast('Settings saved');
      afterKeysChange();
    } catch (err) { busy(btn, false); toast(err.message, true); }
  };

  $('#a-save').onclick = async e => {
    const password = $('#a-pass').value;
    if (password.length < 8) return toast('Use at least 8 characters', true);
    const btn = e.currentTarget;
    busy(btn, true, 'Saving…');
    const { error } = await sb.auth.updateUser({ password });
    busy(btn, false);
    if (error) return toast(error.message, true);
    $('#a-pass').value = '';
    toast('Password changed');
  };

  $('#x-export').onclick = () => {
    const blob = new Blob([JSON.stringify(store.exportAll(), null, 2)], { type: 'application/json' });
    downloadBlob(blob, `resume-tailor-backup-${new Date().toISOString().slice(0, 10)}.json`);
  };
  $('#x-import').onchange = async e => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const n = await store.importAll(JSON.parse(await f.text()));
      renderList();
      toast(`Imported ${n} application${n === 1 ? '' : 's'}`);
    } catch (err) { toast(err.message, true); }
  };
}

// ---------- company watchlist & job leads ----------
let routeSeq = 0; // async views check this so a slow load can't overwrite a newer page
const ago = d => {
  if (!d) return '';
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  const days = Math.round(s / 86400);
  return days < 45 ? `${days} day${days === 1 ? '' : 's'} ago` : new Date(d).toLocaleDateString();
};
const getFilters = () => ({ ...DEFAULT_FILTERS, ...(store.getSettings().watch || {}) });
const LEAD_TABS = { new: 'New', saved: 'Saved', started: 'Started', dismissed: 'Dismissed', all: 'All' };
const jobsUi = { tab: 'new', company: '', onlyMatches: true, open: null };

function scanSummary(r) {
  const parts = [`Checked ${r.scanned} compan${r.scanned === 1 ? 'y' : 'ies'}`, `${r.newLeads} new posting${r.newLeads === 1 ? '' : 's'}`];
  if (r.errors?.length) parts.push(`problems: ${r.errors.map(e => `${e.name} (${e.error})`).join('; ')}`);
  return parts.join(' · ');
}

async function viewJobs() {
  const seq = ++routeSeq;
  main.innerHTML = '<p class="loading"><span class="spinner"></span>Loading jobs…</p>';
  let companies, leads;
  try { [companies, leads] = await Promise.all([watch.listCompanies(), watch.listLeads()]); }
  catch (e) { if (seq === routeSeq) main.innerHTML = `<div class="narrow"><h1>Jobs</h1><p class="danger">${esc(e.message)}</p></div>`; return; }
  if (seq !== routeSeq) return;

  const byId = Object.fromEntries(companies.map(c => [c.id, c]));
  const filters = getFilters();
  const matches = makeMatcher(filters);
  const filtered = hasFilters(filters);
  const inTab = l => (jobsUi.tab === 'all' ? true : l.status === jobsUi.tab)
    && (jobsUi.tab !== 'new' || !l.closed_at); // closed postings drop out of "New" but stay in your lists
  const visible = leads.filter(l => inTab(l)
    && (!jobsUi.company || l.company_id === jobsUi.company)
    && (!jobsUi.onlyMatches || !filtered || matches(l)));
  const count = st => leads.filter(l => l.status === st && (st !== 'new' || !l.closed_at)
    && (!jobsUi.onlyMatches || !filtered || matches(l))).length;

  main.innerHTML = `<div class="narrow wide">
    <div class="page-head">
      <div><h1>Jobs</h1>
        <p class="muted" style="margin:0">From the boards of ${companies.length} watched compan${companies.length === 1 ? 'y' : 'ies'}, checked daily.
          <a href="#/watchlist">Manage watchlist →</a></p></div>
      ${companies.length ? '<button id="j-scan">Check all now</button>' : ''}
    </div>
    ${companies.length ? `
      <nav class="tabs">${Object.entries(LEAD_TABS).map(([k, v]) => {
        const n = k === 'all' ? '' : count(k);
        return `<a href="#/jobs" data-tab="${k}" class="${k === jobsUi.tab ? 'active' : ''}">${v}${n ? ` <span class="count">${n}</span>` : ''}</a>`;
      }).join('')}</nav>
      <div class="toolbar">
        <select id="j-company" style="width:auto"><option value="">All companies</option>${companies.map(c =>
          `<option value="${c.id}" ${c.id === jobsUi.company ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
        ${filtered ? `<label class="chk"><input type="checkbox" id="j-only" ${jobsUi.onlyMatches ? 'checked' : ''}> Only jobs matching my filters</label>`
          : '<span class="muted" style="font-size:12px">No filters yet: showing every posting. <a href="#/watchlist">Add filters</a></span>'}
      </div>
      <div class="leads">${visible.map(l => leadRow(l, byId[l.company_id])).join('')
        || `<div class="empty-state">${jobsUi.tab === 'new' ? 'Nothing new. You\'re all caught up.' : 'Nothing here.'}</div>`}</div>`
    : `<div class="gen-panel"><h3 style="margin-top:0">Start your watchlist</h3>
        <p class="muted">Add the companies you'd love to work for. Their job boards are checked every day and new openings land here.</p>
        <a class="btn primary" href="#/watchlist">Add companies</a></div>`}
  </div>`;

  if (!companies.length) return;
  main.querySelectorAll('[data-tab]').forEach(a => (a.onclick = e => { e.preventDefault(); jobsUi.tab = a.dataset.tab; jobsUi.open = null; viewJobs(); }));
  $('#j-company').onchange = e => { jobsUi.company = e.target.value; viewJobs(); };
  if ($('#j-only')) $('#j-only').onchange = e => { jobsUi.onlyMatches = e.target.checked; viewJobs(); };
  $('#j-scan').onclick = async e => {
    busy(e.currentTarget, true, 'Checking boards…');
    try { toast(scanSummary(await watch.scan())); } catch (err) { toast(err.message, true); }
    if (location.hash === '#/jobs') viewJobs();
  };

  const leadById = Object.fromEntries(leads.map(l => [l.id, l]));
  main.querySelectorAll('.lead').forEach(el => {
    const lead = leadById[el.dataset.id];
    el.querySelector('.lead-main').onclick = () => toggleLead(el, lead, byId[lead.company_id]);
  });
  if (jobsUi.open && leadById[jobsUi.open]) {
    const el = main.querySelector(`.lead[data-id="${jobsUi.open}"]`);
    if (el) toggleLead(el, leadById[jobsUi.open], byId[leadById[jobsUi.open].company_id], true);
  }
}

function leadRow(l, c) {
  const meta = [c?.name, l.location, l.posted_at ? `posted ${ago(l.posted_at)}` : `found ${ago(l.first_seen_at)}`].filter(Boolean);
  return `<div class="lead" data-id="${l.id}">
    <button class="lead-main" aria-expanded="false">
      <span class="lead-title">${esc(l.title)}</span>
      <span class="lead-meta">${meta.map(esc).join(' · ')}</span>
      <span class="lead-badges">${l.closed_at ? '<span class="tag closed">Closed</span>' : ''}${l.status !== 'new' && jobsUi.tab === 'all' ? `<span class="tag">${esc(LEAD_TABS[l.status])}</span>` : ''}</span>
    </button>
    <div class="lead-body" hidden></div>
  </div>`;
}

async function toggleLead(el, lead, company, forceOpen = false) {
  const body = el.querySelector('.lead-body'), btn = el.querySelector('.lead-main');
  if (!body.hidden && !forceOpen) { body.hidden = true; btn.setAttribute('aria-expanded', 'false'); jobsUi.open = null; return; }
  main.querySelectorAll('.lead-body').forEach(b => { if (b !== body) b.hidden = true; });
  body.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  jobsUi.open = lead.id;
  const app = lead.application_id && store.getApp(lead.application_id);
  body.innerHTML = `<div class="row lead-actions">
      ${app ? `<a class="btn primary" href="#/app/${app.id}">Open application</a>` : '<button class="primary" data-act="tailor">Check fit →</button>'}
      ${lead.url ? `<a class="btn" href="${esc(lead.url)}" target="_blank" rel="noopener">Open posting ↗</a>` : ''}
      ${lead.status === 'saved' ? '<button data-act="new">Unsave</button>' : '<button data-act="saved">Save</button>'}
      ${lead.status === 'dismissed' ? '<button data-act="new">Restore</button>' : '<button data-act="dismissed">Not interested</button>'}
    </div>
    <div class="lead-desc muted">Loading description…</div>`;

  body.querySelectorAll('[data-act]').forEach(b => (b.onclick = async () => {
    const act = b.dataset.act;
    try {
      if (act === 'tailor') {
        if (!confirmDuplicate(findDuplicates({ jobUrl: lead.url || '', title: lead.title || '', company: company?.name || '' })))
          return;
        busy(b, true, 'Opening…');
        const description = await watch.getDescription(lead.id);
        const a = store.createApp({
          jobUrl: lead.url, title: lead.title, company: company?.name || '',
          jobText: [lead.title, [company?.name, lead.location].filter(Boolean).join(' · '), '', description].join('\n').trim(),
        });
        await watch.setStatus(lead.id, 'started', a.id);
        location.hash = `#/app/${a.id}`;
        return;
      }
      await watch.setStatus(lead.id, act);
      jobsUi.open = act === 'dismissed' ? null : lead.id;
      viewJobs();
    } catch (e) { toast(e.message, true); busy(b, false); }
  }));

  try {
    const d = await watch.getDescription(lead.id);
    const box = body.querySelector('.lead-desc');
    if (box) { box.className = 'lead-desc'; box.textContent = d || 'No description on the board. Open the posting.'; }
  } catch (e) { const box = body.querySelector('.lead-desc'); if (box) box.textContent = e.message; }
}

async function viewWatchlist() {
  const seq = ++routeSeq;
  main.innerHTML = '<p class="loading"><span class="spinner"></span>Loading watchlist…</p>';
  let companies;
  try { companies = await watch.listCompanies(); }
  catch (e) { if (seq === routeSeq) main.innerHTML = `<div class="narrow"><h1>Watchlist</h1><p class="danger">${esc(e.message)}</p></div>`; return; }
  if (seq !== routeSeq) return;
  const f = getFilters();

  main.innerHTML = `<div class="narrow wide">
    <h1>Watchlist</h1>
    <p class="muted">Companies you want to work for. Their public job boards (Greenhouse, Lever, Ashby) are checked every morning,
      and new openings show up in <a href="#/jobs">Jobs</a>.</p>

    <div class="gen-panel">
      <label style="margin-top:0">Add a company</label>
      <div class="row"><input id="w-input" placeholder="Careers page or job link (best), or the company name">
        <button id="w-find" class="primary">Find board</button></div>
      <p class="muted" style="font-size:12px;margin:6px 0 0">Tip: open any of their job postings and paste that link.
        Companies on other systems (Workday, their own site) can't be watched yet.</p>
      <div id="w-found"></div>
    </div>

    <h3 style="margin-top:28px">Companies (${companies.length})</h3>
    ${companies.length ? `<div class="companies">${companies.map(c => `
      <div class="company" data-id="${c.id}">
        <div class="company-main">
          <b>${esc(c.name)}</b>
          <span class="muted">${BOARD_LABEL[c.ats]} · <a href="${esc(boardUrl(c.ats, c.slug))}" target="_blank" rel="noopener">${esc(c.slug)} ↗</a>
            · ${c.open_jobs ?? '?'} open · ${c.last_checked_at ? `checked ${ago(c.last_checked_at)}` : 'not checked yet'}</span>
          ${c.last_error ? `<span class="danger" style="font-size:12px">${esc(c.last_error)}</span>` : ''}
        </div>
        <div class="row">
          <button data-scan="${c.id}">Check now</button>
          <button class="icon-btn" data-del="${c.id}" title="Remove" aria-label="Remove ${esc(c.name)}">✕</button>
        </div>
      </div>`).join('')}</div>` : '<div class="empty-state">No companies yet. Add one above.</div>'}

    <h3 style="margin-top:28px">Filters</h3>
    <p class="muted">Comma-separated words, matched anywhere in the job title or location. Leave empty to see everything.</p>
    <label>Title must include one of</label>
    <input id="f-inc" value="${esc(f.include)}" placeholder="e.g. unity, game, c++, engine, mobile, gameplay">
    <label>Hide titles with</label>
    <input id="f-exc" value="${esc(f.exclude)}" placeholder="e.g. intern, recruiter, sales, director">
    <label>Location must include one of</label>
    <input id="f-loc" value="${esc(f.locations)}" placeholder="e.g. remote, toronto, ontario, canada">
    <div style="margin-top:14px"><button id="f-save" class="primary">Save filters</button></div>
  </div>`;

  // ----- add company -----
  const findBtn = $('#w-find'), input = $('#w-input');
  const find = async () => {
    const text = input.value.trim();
    if (!text) return toast('Paste a link or type a name', true);
    busy(findBtn, true, 'Looking…');
    try {
      const hit = await watch.detect(text);
      const dup = companies.find(c => c.ats === hit.ats && c.slug.toLowerCase() === hit.slug.toLowerCase());
      $('#w-found').innerHTML = dup
        ? `<div class="banner">${esc(dup.name)} is already on your watchlist.</div>`
        : `<div class="banner">
            Found <b>${BOARD_LABEL[hit.ats]}</b> board <b>${esc(hit.slug)}</b> with ${hit.openJobs} open job${hit.openJobs === 1 ? '' : 's'}.
            <div class="row" style="margin-top:8px"><input id="w-name" value="${esc(hit.name)}" placeholder="Company name">
              <button id="w-add" class="primary">Add to watchlist</button></div>
          </div>`;
      if (dup) return;
      $('#w-add').onclick = async e => {
        const name = $('#w-name').value.trim() || hit.name;
        busy(e.currentTarget, true, 'Adding…');
        try {
          const c = await watch.addCompany({ name, ats: hit.ats, slug: hit.slug, careersUrl: /^https?:/i.test(text) ? text : '' });
          const r = await watch.scan(c.id);
          toast(`${name} added · ${r.newLeads} posting${r.newLeads === 1 ? '' : 's'} found`);
          viewWatchlist();
        } catch (err) { busy(e.currentTarget, false); toast(err.message, true); }
      };
    } catch (e) { $('#w-found').innerHTML = `<div class="banner">${esc(e.message)}</div>`; }
    busy(findBtn, false);
  };
  findBtn.onclick = find;
  input.onkeydown = e => { if (e.key === 'Enter') find(); };

  // ----- per company -----
  main.querySelectorAll('[data-scan]').forEach(b => (b.onclick = async () => {
    busy(b, true, 'Checking…');
    try { toast(scanSummary(await watch.scan(b.dataset.scan))); viewWatchlist(); }
    catch (e) { busy(b, false); toast(e.message, true); }
  }));
  main.querySelectorAll('[data-del]').forEach(b => (b.onclick = async () => {
    const c = companies.find(x => x.id === b.dataset.del);
    if (!confirm(`Remove ${c.name} and all its saved job leads? Applications you already made stay.`)) return;
    try { await watch.removeCompany(c.id); viewWatchlist(); } catch (e) { toast(e.message, true); }
  }));

  // ----- filters -----
  $('#f-save').onclick = () => {
    const watchFilters = { include: $('#f-inc').value.trim(), exclude: $('#f-exc').value.trim(), locations: $('#f-loc').value.trim() };
    try { store.saveSettings({ ...store.getSettings(), watch: watchFilters }); toast('Filters saved'); }
    catch (e) { toast(e.message, true); }
  };
}

// ---------- one-time import of data saved in this browser before accounts ----------
const migrateFlag = () => `rt.migrateDismissed.${state.user.id}`;
function migrationBanner() {
  if (localStorage.getItem(migrateFlag()) || !store.isAccountEmpty()) return;
  const legacy = store.legacyLocal();
  if (!legacy.hasData) return;
  main.insertAdjacentHTML('afterbegin', `<div class="banner" id="migrate">
    <b>Found data saved in this browser from before accounts</b>
    (${legacy.backup.resume?.text ? 'base resume, ' : ''}${legacy.nApps} application${legacy.nApps === 1 ? '' : 's'}).
    Import it into your account?
    <div class="row" style="margin-top:8px"><button id="mg-go" class="primary">Import into my account</button>
      <button id="mg-no">Not now</button></div>
  </div>`);
  $('#mg-no').onclick = () => { localStorage.setItem(migrateFlag(), '1'); $('#migrate').remove(); };
  $('#mg-go').onclick = async e => {
    busy(e.currentTarget, true, 'Importing…');
    try {
      const n = await store.importAll(legacy.backup);
      await store.syncNow();
      store.clearLegacyData(); // only after it's safely in the account
      localStorage.setItem(migrateFlag(), '1');
      state.settings = store.getSettings();
      toast(`Imported ${n} application${n === 1 ? '' : 's'} into your account`);
      if (Object.keys(legacy.keys).length) location.hash = '#/settings'; // finish moving the API keys there
      else route();
    } catch (err) { busy(e.currentTarget, false); toast(err.message, true); }
  };
}

// ---------- archive ----------
let archiveQuery = '';
function viewArchive() {
  const list = store.listApps().filter(a => a.archived)
    .sort((x, y) => (y.archivedAt || y.updatedAt).localeCompare(x.archivedAt || x.updatedAt));
  main.innerHTML = `
    <div class="narrow">
      <h1>Archive</h1>
      <p class="muted">Applications you archived. They're hidden from the sidebar but kept with everything in them; restore one to bring it back to the list.</p>
      ${list.length ? `<input id="a-search" type="search" placeholder="Search archived applications…" value="${esc(archiveQuery)}" aria-label="Search archived applications">` : ''}
      <div id="a-list" class="arch-list"></div>
    </div>`;
  const draw = () => {
    const q = archiveQuery.toLowerCase();
    const rows = list.filter(a => `${a.title} ${a.company}`.toLowerCase().includes(q));
    $('#a-list').innerHTML = rows.map(a => `
      <div class="arch-row">
        <a class="arch-main" href="#/app/${a.id}">
          <div class="t">${esc(a.title || 'Untitled position')}</div>
          <div class="muted">${esc(a.company || '—')} · created ${ago(a.createdAt)}${a.archivedAt ? ` · archived ${ago(a.archivedAt)}` : ''}</div>
        </a>
        <span class="tag st-tag">${a.status}</span>
        <button data-restore="${a.id}">Restore</button>
        <button class="danger" data-del="${a.id}">Delete</button>
      </div>`).join('')
      || `<p class="muted">${list.length ? 'No matches.' : 'Nothing archived yet. Use the archive icon next to an application in the sidebar, or the Archive button inside it.'}</p>`;
    $('#a-list').querySelectorAll('[data-restore]').forEach(b => (b.onclick = () => setArchived(b.dataset.restore, false)));
    $('#a-list').querySelectorAll('[data-del]').forEach(b => (b.onclick = () => {
      const a = store.getApp(b.dataset.del);
      if (!a || !confirm(`Delete "${appLabel(a)}"? This can't be undone.`)) return;
      store.deleteApp(a.id);
      route();
    }));
  };
  draw();
  if ($('#a-search')) $('#a-search').oninput = e => { archiveQuery = e.target.value; draw(); };
}

// ---------- router ----------
function route() {
  window.onresize = null;
  routeSeq++;
  if (viewCleanup) { const c = viewCleanup; viewCleanup = null; c(); }
  setNav(false);
  const [, view, id, tab] = location.hash.split('/');
  renderList();
  if (view === 'app' && id) viewApp(id, tab);
  else if (view === 'resume') viewResume();
  else if (view === 'profile') viewProfile();
  else if (view === 'interview') viewInterview();
  else if (view === 'settings') viewSettings();
  else if (view === 'jobs') viewJobs();
  else if (view === 'watchlist') viewWatchlist();
  else if (view === 'archive') viewArchive();
  else viewNew();
  migrationBanner();
}

function loadMeta() {
  state.settings = store.getSettings();
  state.providers = providerList(state.settings);
}

// ---------- sign-in & startup ----------
const authView = document.createElement('div');
authView.id = 'authView';
document.body.append(authView);

function showAuth(html) {
  document.body.classList.add('signed-out');
  authView.innerHTML = `<div class="auth-card"><div class="auth-brand">${$('#sidebar .brand-mark').outerHTML}Resume Tailor</div>${html}</div>`;
}

// Where Supabase sends people back after Google sign-in, email confirmation or a password-reset link.
const appUrl = () => `${location.origin}${location.pathname}`;
const GOOGLE_ICON = '<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';

// mode: 'signin' | 'signup' | 'reset'
function showLogin(mode = 'signin', notice = '') {
  const T = {
    signin: { intro: 'Sign in to your account.', btn: 'Sign in', busy: 'Signing in…' },
    signup: { intro: 'Create an account. Your data is private to you.', btn: 'Create account', busy: 'Creating…' },
    reset: { intro: 'Enter your email and we\'ll send you a link to set a new password.', btn: 'Send reset link', busy: 'Sending…' },
  }[mode];
  showAuth(`
    ${notice ? `<div class="banner" style="margin-top:0">${esc(notice)}</div>` : ''}
    <p class="muted" style="margin-top:0">${T.intro}</p>
    ${mode !== 'reset' ? `
      <button id="g-google" class="google">${GOOGLE_ICON} Continue with Google</button>
      <div class="or"><span>or with email</span></div>` : ''}
    <form id="loginForm">
      <label${mode !== 'reset' ? ' style="margin-top:0"' : ''}>Email</label><input id="l-email" type="email" autocomplete="username" required>
      ${mode === 'reset' ? '' : `<label>Password${mode === 'signup' ? ' <span class="muted">(at least 8 characters)</span>' : ''}</label>
        <input id="l-pass" type="password" autocomplete="${mode === 'signup' ? 'new-password' : 'current-password'}" required ${mode === 'signup' ? 'minlength="8"' : ''}>`}
      <button class="primary block" style="width:100%;margin-top:18px">${T.btn}</button>
    </form>
    <div class="auth-links">
      ${mode === 'signin' ? '<button class="link" data-mode="signup">Create an account</button><button class="link" data-mode="reset">Forgot password?</button>'
        : '<button class="link" data-mode="signin">Back to sign in</button>'}
    </div>`);
  authView.querySelectorAll('[data-mode]').forEach(b => (b.onclick = () => showLogin(b.dataset.mode)));
  $('#l-email').focus();

  if ($('#g-google')) {
    $('#g-google').onclick = async e => {
      busy(e.currentTarget, true, 'Opening Google…');
      const { error } = await sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: appUrl() } });
      if (error) { busy(e.currentTarget, false); toast(error.message, true); } // on success the page navigates to Google
    };
  }

  $('#loginForm').onsubmit = async e => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    const email = $('#l-email').value.trim();
    busy(btn, true, T.busy);
    if (mode === 'reset') {
      const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: `${appUrl()}?recovery=1` });
      if (error) { busy(btn, false); return toast(error.message, true); }
      return showLogin('signin', 'If that email has an account, a reset link is on its way. Open it in this browser.');
    }
    const password = $('#l-pass').value;
    if (mode === 'signup') {
      const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: appUrl() } });
      if (error) { busy(btn, false); return toast(error.message, true); }
      if (data.session) return start(data.user); // email confirmation is off
      return showLogin('signin', 'Check your email and click the confirmation link, then sign in here.');
    }
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    if (error) { busy(btn, false); return toast(error.message, true); }
    start(data.user);
  };
}

// After clicking a password-reset link: the user is signed in and sets a new password.
function showNewPassword(user) {
  showAuth(`<form id="pwForm">
    <p class="muted" style="margin-top:0">Choose a new password for <b>${esc(user.email)}</b>.</p>
    <label>New password <span class="muted">(at least 8 characters)</span></label>
    <input id="pw-new" type="password" autocomplete="new-password" minlength="8" required>
    <button class="primary block" style="width:100%;margin-top:18px">Save password</button>
  </form>`);
  $('#pw-new').focus();
  $('#pwForm').onsubmit = async e => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    busy(btn, true, 'Saving…');
    const { error } = await sb.auth.updateUser({ password: $('#pw-new').value });
    if (error) { busy(btn, false); return toast(error.message, true); }
    toast('Password changed');
    start(user);
  };
}

function initSyncStatus() {
  const el = $('#sync');
  let shownError = false;
  store.onSync((status, err) => {
    el.className = `sync ${status}`;
    el.textContent = { saving: 'Saving…', saved: 'All changes saved', error: 'Not saved — retrying…' }[status];
    el.title = err?.message || '';
    if (status === 'error' && !shownError) { shownError = true; toast(`Couldn't save to your account: ${err.message}`, true); }
    if (status === 'saved') shownError = false;
  });
  window.addEventListener('beforeunload', e => { if (store.hasPendingWrites()) e.preventDefault(); });
}

async function start(user) {
  document.body.classList.remove('signed-out');
  authView.innerHTML = '';
  state.user = user;
  main.innerHTML = '<p class="loading"><span class="spinner"></span>Loading your data…</p>';
  try { await store.init(user.id); }
  catch (e) {
    main.innerHTML = `<div class="narrow"><h1>Couldn't load your data</h1><p class="danger">${esc(e.message)}</p>
      <button onclick="location.reload()">Try again</button></div>`;
    return;
  }
  $('#account').innerHTML = `<b class="avatar" aria-hidden="true">${esc((user.email || '?')[0])}</b><span title="${esc(user.email)}">${esc(user.email)}</span><button id="signOut" class="link">Sign out</button>`;
  $('#signOut').onclick = async () => { await store.signOut(); location.reload(); };
  initSyncStatus();
  loadMeta();
  window.addEventListener('hashchange', route);
  if (!location.hash) location.hash = store.getBaseResume().text ? '#/new' : '#/resume';
  else route();
}

async function boot() {
  if (!configured) {
    return showAuth(`<p>This build isn't connected to a database yet.</p>
      <p class="muted">Set <code>SUPABASE_URL</code> and <code>SUPABASE_PUBLISHABLE_KEY</code> (see README → Accounts setup) and rebuild.</p>`);
  }
  sb.auth.onAuthStateChange(event => { if (event === 'SIGNED_OUT' && state.user) location.reload(); });

  // Coming back from Google / an email link: supabase-js exchanges ?code=… for a session during getSession().
  const params = new URL(location.href).searchParams;
  const { data: { session } } = await sb.auth.getSession();
  if (location.search) history.replaceState(null, '', location.pathname + location.hash); // tidy the URL
  const urlError = params.get('error_description');

  if (session && params.has('recovery')) return showNewPassword(session.user);
  if (session) return start(session.user);
  if (urlError) return showLogin('signin', urlError);
  // e.g. email confirmed in a different browser than the one used to sign up: the address is confirmed, just sign in.
  if (params.has('code')) return showLogin('signin', 'Your email is confirmed. Sign in to continue.');
  showLogin();
}
boot();
