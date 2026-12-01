// Resume Tailor — static app (hash routing, Supabase accounts + storage, direct AI calls from the browser)
import { safeMd } from './safe.js';
import { store } from './store.js';
import { sb, configured } from './supabase.js';
import { listModels, complete, providerList } from './providers.js';
import * as prompts from './prompts.js';
import { extractResumeText, downloadDocx, printPdf, downloadBlob, fileBase } from './files.js';
import { parseTemplate, buildDocx, toB64, fromB64, linesToPlain, protectLinks } from './docxTemplate.js';
import { renderDocx, measureDocxPages, measureMdPages, printDocx } from './preview.js';
import * as prof from './profile.js';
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

const profileText = () => prof.profileToText(store.getProfile());
const resumeAsText = a => (a.mode === 'docx' ? linesToPlain(a.lines) : a.resumeMd);

// ---------- AI actions ----------
async function tailor(id, { provider, model, instructions = '' }, onStep = () => {}) {
  const a = store.getApp(id);
  const base = store.getBaseResume();
  if (!base.text.trim()) throw new Error('Add your base resume first (sidebar → Base resume).');
  if (!a.jobText.trim()) throw new Error('This application has no job description.');
  const docx = base.mode === 'docx' && store.getTemplate(base.templateId);

  const raw = await complete({
    provider, model, settings: store.getSettings(),
    system: docx ? prompts.TAILOR_DOCX_SYSTEM : prompts.TAILOR_SYSTEM,
    user: prompts.tailorUser({ baseResume: docx ? base.lines : base.text, profile: profileText(), jobText: a.jobText, instructions, basePages: base.pages }),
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
    company: fresh.company || fields.company, title: fresh.title || fields.title,
  });
  return enforceLength(id, { provider, model }, onStep);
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
      system: a.mode === 'docx' ? prompts.TAILOR_DOCX_SYSTEM : prompts.TAILOR_SYSTEM,
      user: prompts.shortenUser({ resume: a.mode === 'docx' ? a.lines : a.resumeMd, jobText: a.jobText, pages: pages.toFixed(1) }),
    });
    const out = a.mode === 'docx' ? prompts.parseTailorLines(raw) : prompts.parseTailor(raw);
    const text = a.mode === 'docx' ? protectLinks(out.lines, a.lines) : out.resumeMd;
    if (!text) throw new Error('The model returned an unusable response while shortening.');
    store.patchApp(id, {
      ...(a.mode === 'docx' ? { lines: text } : { resumeMd: text }),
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
    system: prompts.COVER_SYSTEM,
    user: prompts.coverUser({ resume, profile: profileText(), jobText: a.jobText, company: a.company, title: a.title, instructions }),
  });
  return store.patchApp(id, { coverMd: prompts.parseCover(raw), coverModel: `${provider}/${model}` });
}

// ---------- sidebar ----------
function renderList() {
  const q = $('#search').value.toLowerCase();
  const cur = location.hash.split('/')[2];
  const items = store.listApps().filter(a => `${a.title} ${a.company}`.toLowerCase().includes(q));
  $('#appList').innerHTML = items.map(a => `
    <a href="#/app/${a.id}" class="item ${a.id === cur ? 'active' : ''}">
      <div class="t">${esc(a.title || 'Untitled position')}</div>
      <div class="s"><span class="co">${esc(a.company || '—')}</span>
        <span class="status st-${a.status}">${a.status}</span></div>
    </a>`).join('') || `<div class="empty">${q ? 'No matches' : 'No applications yet'}</div>`;
  document.querySelectorAll('[data-nav]').forEach(el =>
    el.classList.toggle('active', location.hash === `#/${el.dataset.nav}` || location.hash.startsWith(`#/${el.dataset.nav}/`)));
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
function viewNew() {
  const base = store.getBaseResume();
  main.innerHTML = `<div class="narrow">
    <h1>New application</h1>
    <p class="muted">Paste the job description, pick a model, and tailor.</p>
    ${base.text ? '' : '<div class="banner">You haven\'t added a base resume yet. <a href="#/resume">Add it first →</a></div>'}
    <label>Job description</label>
    <textarea id="n-text" rows="14" placeholder="Paste the full job description here."></textarea>
    <label>Job post link <span class="muted">(optional, for your reference)</span></label>
    <input id="n-url" type="url" placeholder="https://…">
    <div class="grid2">
      <div><label>Position <span class="muted">(optional — AI fills it in)</span></label><input id="n-title"></div>
      <div><label>Company <span class="muted">(optional)</span></label><input id="n-company"></div>
    </div>
    <label>Extra instructions <span class="muted">(optional)</span></label>
    <input id="n-instr" placeholder="e.g. emphasize multiplayer/networking work, keep it to one page">
    <label>Model</label>
    ${pickerHTML('n')}
    <div class="row" style="margin-top:20px; gap:16px">
      <button id="n-go" class="primary">Tailor resume</button>
      <label class="chk"><input type="checkbox" id="n-cover"> Also write a cover letter</label>
    </div>
  </div>`;
  const getModel = initPicker('n');

  $('#n-go').onclick = async e => {
    const btn = e.currentTarget;
    let m;
    try { m = getModel(); } catch (err) { return toast(err.message, true); }
    const jobText = $('#n-text').value.trim();
    if (!jobText) return toast('Add the job description first', true);

    busy(btn, true, 'Tailoring… (usually 20–90 s)');
    const a = store.createApp({
      jobUrl: $('#n-url').value.trim(), jobText,
      title: $('#n-title').value.trim(), company: $('#n-company').value.trim(),
    });
    try {
      await tailor(a.id, { ...m, instructions: $('#n-instr').value.trim() }, stepper(btn));
      if ($('#n-cover').checked) {
        stepper(btn)('Writing cover letter…');
        await writeCover(a.id, m);
      }
    } catch (err) {
      toast(err.message, true); // the draft is kept so nothing pasted is lost
    }
    location.hash = `#/app/${a.id}`;
  };
}

function viewApp(id, tab = 'resume') {
  const a = store.getApp(id);
  if (!a) { location.hash = '#/new'; return; }
  const nMsg = (a.messages || []).length;
  const TABS = { resume: 'Resume', cover: 'Cover letter', messages: `Messages${nMsg ? ` (${nMsg})` : ''}`, job: 'Job posting' };
  main.innerHTML = `
    <header class="app-head">
      <div class="fields">
        <input id="f-title" class="h-title" value="${esc(a.title)}" placeholder="Position title">
        <input id="f-company" class="h-company" value="${esc(a.company)}" placeholder="Company">
      </div>
      <div class="head-actions">
        <select id="f-status">${STATUSES.map(s => `<option ${s === a.status ? 'selected' : ''}>${s}</option>`).join('')}</select>
        <button id="delBtn" class="danger">Delete</button>
      </div>
    </header>
    <nav class="tabs">${Object.entries(TABS).map(([k, v]) =>
      `<a href="#/app/${id}/${k}" class="${k === tab ? 'active' : ''}">${v}</a>`).join('')}</nav>
    <section id="tabBody"></section>`;

  const patch = fields => store.patchApp(id, fields);
  const patchAndList = fields => { patch(fields); renderList(); };
  $('#f-title').onchange = e => patchAndList({ title: e.target.value });
  $('#f-company').onchange = e => patchAndList({ company: e.target.value });
  $('#f-status').onchange = e => patchAndList({ status: e.target.value });
  $('#delBtn').onclick = () => {
    if (!confirm(`Delete "${a.title || 'this application'}"? This can't be undone.`)) return;
    store.deleteApp(id);
    location.hash = '#/new';
  };

  if (tab === 'job') return renderJobTab(a, patch);
  if (tab === 'messages') return renderMessagesTab(a, patch);
  if (tab === 'cover') return renderCoverTab(a, patch);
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

async function runAction(btn, getModel, label, fn) {
  let m;
  try { m = getModel(); } catch (err) { return toast(err.message, true); }
  busy(btn, true, label);
  try { await fn(m); route(); } catch (err) { toast(err.message, true); busy(btn, false); }
}

function renderResumeTab(a, patch) {
  const hasResume = a.mode === 'docx' ? !!a.lines : !!a.resumeMd;
  const go = (btn, getModel, instructions) =>
    runAction(btn, getModel, 'Tailoring…', m => tailor(a.id, { ...m, instructions }, stepper(btn)));

  if (!hasResume) {
    return genPanel('Tailor the resume', 'Uses your base resume and this job posting.', 'e.g. keep it to one page', 'Tailor resume', go);
  }

  const isDocx = a.mode === 'docx';
  $('#tabBody').innerHTML = `
    <div class="toolbar">
      ${pickerHTML('g')}
      <input id="g-instr" class="instr" placeholder="Instructions for re-tailoring (optional)">
      <button id="g-go">Re-tailor</button>
      <span class="spacer"></span>
      <span id="pagesSlot">${pagesBadge(a.pages)}</span>
      <button id="g-fit" ${a.pages > PAGE_LIMIT ? '' : 'hidden'}>Fit to 2 pages</button>
      <span id="saveStatus"></span>
      <button id="dl-docx">Download .docx</button>
      <button id="dl-pdf" class="primary">Save as PDF</button>
    </div>
    ${a.changes ? `<details class="changes"><summary>What was changed</summary>${safeMd(a.changes)}</details>` : ''}
    <p class="muted" style="margin:0 0 10px;font-size:12px">${a.resumeModel ? `Generated with ${esc(a.resumeModel)} · ` : ''}${isDocx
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
  };
  render();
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
  $('#dl-pdf').onclick = async () => {
    const w = isDocx ? window.open('', '_blank') : null;
    try {
      const cur = store.getApp(a.id);
      if (isDocx) await printDocx(await resumeBlob(cur), fileBase(cur, 'resume'), cur.page, cur.fonts, w);
      else printPdf(cur, 'resume');
    } catch (e) { w?.close(); toast(e.message, true); }
  };
  $('#g-go').onclick = e => {
    if (!confirm('This replaces the current version, including your manual edits. Continue?')) return;
    go(e.currentTarget, getModel, $('#g-instr').value.trim());
  };
  $('#g-fit').onclick = e => {
    const btn = e.currentTarget;
    runAction(btn, getModel, 'Shortening…', m => enforceLength(a.id, m, stepper(btn)));
  };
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
      <span class="spacer"></span>
      <span id="saveStatus"></span>
      <button id="dl-docx">Download .docx</button>
      <button id="dl-pdf" class="primary">Save as PDF</button>
    </div>
    ${a.coverModel ? `<p class="muted" style="margin:0 0 10px;font-size:12px">Generated with ${esc(a.coverModel)} · edits save automatically.</p>` : ''}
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
  $('#dl-pdf').onclick = () => { try { printPdf(store.getApp(a.id), 'cover'); } catch (e) { toast(e.message, true); } };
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
    system: prompts.REPLY_SYSTEM,
    user: prompts.replyUser({
      resume: resumeAsText(a) || store.getBaseResume().text, profile: profileText(),
      jobText: a.jobText, company: a.company, title: a.title, notes: a.notes, thread, instructions,
    }),
  });
  const out = prompts.parseReply(raw);
  return store.patchApp(id, { replyDraft: out.reply, replyNotes: out.notes, replyModel: `${provider}/${model}` });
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
    busy(btn, true, 'Drafting…');
    try { await draftReply(a.id, { ...m, instructions: $('#m-instr').value.trim() }); route(); }
    catch (err) { toast(err.message, true); busy(btn, false); }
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

function renderJobTab(a, patch) {
  $('#tabBody').innerHTML = `<div class="narrow">
    <label style="margin-top:0">Job post link</label>
    <div class="row"><input id="j-url" type="url" value="${esc(a.jobUrl)}" placeholder="https://…">
      ${a.jobUrl ? `<a class="btn" href="${esc(a.jobUrl)}" target="_blank" rel="noopener">Open ↗</a>` : ''}</div>
    <label>Job description <span class="muted">(used for re-tailoring)</span></label>
    <textarea id="j-text" rows="22">${esc(a.jobText)}</textarea>
    <label>Notes</label>
    <textarea id="j-notes" rows="5" placeholder="Recruiter name, salary range, interview dates…">${esc(a.notes)}</textarea>
    <p class="muted" id="saveStatus"></p>
  </div>`;
  for (const [key, sel] of [['jobUrl', '#j-url'], ['jobText', '#j-text'], ['notes', '#j-notes']]) {
    const el = $(sel);
    let t;
    el.oninput = () => {
      setSaveStatus('Editing…');
      clearTimeout(t);
      t = setTimeout(() => { patch({ [key]: el.value }); setSaveStatus('Saved'); }, 400);
    };
  }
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

// ---------- career profile: everything you've done; the tailorer picks from it ----------
const openEntries = new Set(); // which entry cards are expanded (kept while the page is open)

function viewProfile(tab = 'experience') {
  const TABS = { experience: 'Experience', projects: 'Projects', skills: 'Skills', education: 'Education', notes: 'Notes' };
  if (!TABS[tab]) tab = 'experience';
  const p = store.getProfile();
  const count = k => (k === 'notes' ? '' : p[k].length ? ` (${p[k].length})` : '');
  const empty = prof.isProfileEmpty(p);

  main.innerHTML = `<div class="narrow wide">
    <h1>Career profile</h1>
    <p class="muted">Everything you've done, not just what fits on two pages. When tailoring, the AI picks the roles, projects,
      achievements and skills that fit each job from here, and fills them into your base resume's design.
      Edits save automatically.</p>
    <details class="changes" id="p-import" ${empty ? 'open' : ''}>
      <summary>Fill from base resume (AI)</summary>
      <p class="muted" style="margin:8px 0">Reads your base resume and adds its roles, projects, education and skills here as a starting point.
        ${empty ? '' : 'Entries you already have stay; new ones are added (check for duplicates).'}</p>
      <div class="row" style="flex-wrap:wrap">${pickerHTML('pi')}<button id="pi-go" class="primary">Fill from base resume</button></div>
    </details>
    <nav class="tabs">${Object.entries(TABS).map(([k, v]) =>
      `<a href="#/profile/${k}" class="${k === tab ? 'active' : ''}">${v}${count(k)}</a>`).join('')}</nav>
    <section id="pBody"></section>
  </div>`;

  const save = () => {
    store.saveProfile(p);
    main.querySelectorAll('nav.tabs a').forEach(a => { const k = a.getAttribute('href').split('/')[2]; a.textContent = TABS[k] + count(k); });
  };
  const getModel = initPicker('pi');
  $('#pi-go').onclick = e => {
    const base = store.getBaseResume();
    if (!base.text.trim()) return toast('Add your base resume first (sidebar → Base resume).', true);
    runAction(e.currentTarget, getModel, 'Reading your resume…', async m => {
      const raw = await complete({
        ...m, settings: store.getSettings(),
        system: prompts.PROFILE_IMPORT_SYSTEM, user: prompts.profileImportUser(base.text),
      });
      const found = prof.fromExtracted(prompts.parseProfileImport(raw));
      store.saveProfile(prof.mergeProfile(store.getProfile(), found));
      toast(`Added ${found.experience.length} roles, ${found.projects.length} projects, ${found.education.length} education entries and ${found.skills.length} skills`);
    });
  };

  const body = $('#pBody');
  if (tab === 'skills') return renderSkills(p, save, body);
  if (tab === 'notes') {
    body.innerHTML = `<p class="muted" style="margin-top:0">Anything else worth knowing that isn't a resume line: stories you'd tell in an interview,
      why you left a job, what kind of work you want, things you're proud of, constraints (relocation, remote, notice period).
      The AI uses it as context for tailoring, cover letters and recruiter replies, and never copies it as-is.</p>
      <textarea id="p-notes" class="big">${esc(p.notes)}</textarea>`;
    $('#p-notes').oninput = e => { p.notes = e.target.value; save(); };
    return;
  }
  renderEntries(tab, p, save, body);
}

function renderEntries(kind, p, save, body) {
  const cfg = prof.KINDS[kind];
  const list = p[kind];
  const F = cfg.fields;
  const input = (e, f, attrs = '') => (F[f] ? `<div><label>${F[f]}</label><input data-f="${f}" value="${esc(e[f])}" ${attrs}></div>` : '');
  const card = (e, i) => `<details class="entry" data-id="${e.id}" ${openEntries.has(e.id) ? 'open' : ''}>
    <summary><span class="entry-title">${esc(prof.entryLabel(e))}</span><span class="muted entry-dates">${esc(prof.dates(e))}</span></summary>
    <div class="entry-body">
      <div class="grid2">${input(e, 'title')}${input(e, 'org')}</div>
      <div class="grid3">${input(e, 'location')}${input(e, 'start', 'placeholder="e.g. Mar 2021"')}${input(e, 'end', 'placeholder="e.g. Present"')}</div>
      ${input(e, 'link', 'type="url" placeholder="https://…"')}
      ${F.tech ? `<label>${F.tech} <span class="muted">(comma-separated)</span></label>
        <input data-f="tech" value="${esc(e.tech)}" placeholder="e.g. Unity, C#, Firebase, Photon">` : ''}
      <label>${F.bullets} <span class="muted">(one per line, resume-ready; add all of them, the AI picks)</span></label>
      <textarea data-f="bullets" rows="${Math.max(4, e.bullets.split('\n').length + 1)}" placeholder="Built … which led to …">${esc(e.bullets)}</textarea>
      <label>${F.details} <span class="muted">(optional: context that isn't resume text: team size, why, constraints, decisions)</span></label>
      <textarea data-f="details" rows="3">${esc(e.details)}</textarea>
      <div class="row entry-actions">
        <button data-act="up" ${i === 0 ? 'disabled' : ''} title="Move up">↑</button>
        <button data-act="down" ${i === list.length - 1 ? 'disabled' : ''} title="Move down">↓</button>
        <span style="flex:1"></span>
        <button data-act="del" class="danger">Delete ${cfg.one}</button>
      </div>
    </div>
  </details>`;

  body.innerHTML = `<div class="row" style="margin-bottom:12px">
      <button id="p-add" class="primary">+ Add ${cfg.one}</button>
      <span class="spacer" style="flex:1"></span>
      ${list.length > 1 ? '<button id="p-expand">Expand all</button><button id="p-collapse">Collapse all</button>' : ''}
    </div>
    <div class="entries">${list.map(card).join('') || `<p class="muted">Nothing here yet.</p>`}</div>`;

  const rerender = () => renderEntries(kind, p, save, body);
  const find = el => {
    const box = el.closest('.entry');
    return box && { box, i: list.findIndex(x => x.id === box.dataset.id) };
  };
  $('#p-add').onclick = () => {
    const e = prof.emptyEntry();
    list.unshift(e);
    openEntries.add(e.id);
    save();
    rerender();
    body.querySelector('.entry input')?.focus();
  };
  const all = open => () => { list.forEach(e => (open ? openEntries.add(e.id) : openEntries.delete(e.id))); rerender(); };
  if ($('#p-expand')) { $('#p-expand').onclick = all(true); $('#p-collapse').onclick = all(false); }

  body.querySelectorAll('.entry').forEach(d => (d.ontoggle = () => (d.open ? openEntries.add(d.dataset.id) : openEntries.delete(d.dataset.id))));
  body.oninput = ev => {
    const f = ev.target.dataset.f, hit = find(ev.target);
    if (!f || !hit) return;
    const e = list[hit.i];
    e[f] = ev.target.value;
    hit.box.querySelector('.entry-title').textContent = prof.entryLabel(e);
    hit.box.querySelector('.entry-dates').textContent = prof.dates(e);
    save();
  };
  body.onclick = ev => {
    const act = ev.target.dataset?.act, hit = act && find(ev.target);
    if (!hit) return;
    const { i } = hit;
    if (act === 'del') {
      if (!confirm(`Delete "${prof.entryLabel(list[i])}"?`)) return;
      const [gone] = list.splice(i, 1);
      p.skills.forEach(s => (s.used = s.used.filter(id => id !== gone.id)));
    } else {
      const j = act === 'up' ? i - 1 : i + 1;
      [list[i], list[j]] = [list[j], list[i]];
    }
    save();
    rerender();
  };
}

function renderSkills(p, save, body) {
  const work = [...p.experience.map(e => ({ e, k: 'Experience' })), ...p.projects.map(e => ({ e, k: 'Projects' }))];
  const byId = new Map(work.map(w => [w.e.id, w.e]));
  const cats = [...new Set(p.skills.map(s => s.category.trim()).filter(Boolean))].sort();
  const missing = prof.missingSkills(p);
  const usedLabel = s => s.used.map(id => byId.get(id)).filter(Boolean).map(e => e.title || 'Untitled').join(', ') || 'not linked yet';
  const row = s => `<div class="skill" data-id="${s.id}">
    <div class="skill-fields">
      <input data-f="name" value="${esc(s.name)}" placeholder="Skill">
      <input data-f="category" value="${esc(s.category)}" list="p-cats" placeholder="Category">
      <select data-f="level" title="Level">${prof.LEVELS.map(l => `<option value="${l}" ${l === s.level ? 'selected' : ''}>${l || 'Level…'}</option>`).join('')}</select>
      <input data-f="years" value="${esc(s.years)}" placeholder="Years" inputmode="decimal">
      <button class="icon-btn" data-act="del" title="Delete skill" aria-label="Delete skill">✕</button>
    </div>
    <details class="used">
      <summary>Used in: <span class="used-label ${s.used.length ? '' : 'muted'}">${esc(usedLabel(s))}</span></summary>
      <div class="used-list">${work.length ? work.map(({ e, k }) => `<label class="chk"><input type="checkbox" data-use="${e.id}" ${s.used.includes(e.id) ? 'checked' : ''}>
        ${esc(prof.entryLabel(e))} <span class="muted">· ${k}</span></label>`).join('') : '<span class="muted">Add experience or projects first.</span>'}</div>
    </details>
  </div>`;

  body.innerHTML = `<p class="muted" style="margin-top:0">Link each skill to the work that proves it. The AI only claims skills that are backed up,
    and leads with the ones used in recent, relevant work.</p>
    <div class="row" style="margin-bottom:12px; flex-wrap:wrap">
      <button id="s-add" class="primary">+ Add skill</button>
      ${missing.length ? `<button id="s-fill" title="${esc(missing.map(s => s.name).join(', '))}">Add ${missing.length} from Technologies fields</button>` : ''}
      <span style="flex:1"></span>
      <input id="s-filter" placeholder="Filter skills…" style="max-width:220px">
      ${p.skills.length > 1 ? '<button id="s-sort">Sort by category</button>' : ''}
    </div>
    <datalist id="p-cats">${cats.map(c => `<option value="${esc(c)}">`).join('')}</datalist>
    <div class="skills">${p.skills.map(row).join('') || '<p class="muted">No skills yet.</p>'}</div>`;

  const rerender = () => renderSkills(p, save, body);
  const find = el => p.skills.find(s => s.id === el.closest('.skill')?.dataset.id);
  $('#s-add').onclick = () => { p.skills.unshift(prof.emptySkill()); save(); rerender(); body.querySelector('.skill input')?.focus(); };
  if ($('#s-fill')) $('#s-fill').onclick = () => { p.skills.push(...missing); save(); rerender(); toast(`Added ${missing.length} skills, linked to where they're used`); };
  if ($('#s-sort')) $('#s-sort').onclick = () => {
    p.skills.sort((a, b) => (a.category || '￿').localeCompare(b.category || '￿') || a.name.localeCompare(b.name));
    save();
    rerender();
  };
  $('#s-filter').oninput = e => {
    const q = e.target.value.toLowerCase();
    body.querySelectorAll('.skill').forEach(el => {
      const s = find(el);
      el.hidden = !!q && !`${s.name} ${s.category}`.toLowerCase().includes(q);
    });
  };
  const onEdit = ev => {
    const s = find(ev.target);
    if (!s) return;
    if (ev.target.dataset.f) s[ev.target.dataset.f] = ev.target.value;
    else if (ev.target.dataset.use) {
      const id = ev.target.dataset.use;
      s.used = ev.target.checked ? [...s.used, id] : s.used.filter(x => x !== id);
      const lbl = ev.target.closest('.skill').querySelector('.used-label');
      lbl.textContent = usedLabel(s);
      lbl.classList.toggle('muted', !s.used.length);
    } else return;
    save();
  };
  body.querySelector('.skills').oninput = onEdit;
  body.querySelector('.skills').onclick = ev => {
    if (ev.target.dataset?.act !== 'del') return;
    const s = find(ev.target);
    if (s.name && !confirm(`Delete "${s.name}"?`)) return;
    p.skills.splice(p.skills.indexOf(s), 1);
    save();
    rerender();
  };
}

function viewSettings() {
  const s = store.getSettings();
  const vault = store.vaultStatus();
  const legacy = store.legacyLocal().keys; // plain-text keys saved in this browser before accounts
  const useLegacy = vault === 'none' && Object.keys(legacy).length > 0;
  const keyed = state.providers.filter(p => p.needsKey);
  const mask = k => (k ? `••••${k.slice(-4)}` : '');
  const keyRows = keyed.map(p => `<div class="key-row">
      <span>${esc(p.label)}</span>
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
    <div class="key-row"><span>Ollama URL</span><input id="s-ollama" value="${esc(s.ollamaUrl)}"><span></span></div>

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
  main.innerHTML = '<p class="muted">Loading jobs…</p>';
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
        return `<a href="#/jobs" data-tab="${k}" class="${k === jobsUi.tab ? 'active' : ''}">${v}${n ? ` (${n})` : ''}</a>`;
      }).join('')}</nav>
      <div class="toolbar">
        <select id="j-company" style="width:auto"><option value="">All companies</option>${companies.map(c =>
          `<option value="${c.id}" ${c.id === jobsUi.company ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
        ${filtered ? `<label class="chk"><input type="checkbox" id="j-only" ${jobsUi.onlyMatches ? 'checked' : ''}> Only jobs matching my filters</label>`
          : '<span class="muted" style="font-size:12px">No filters yet: showing every posting. <a href="#/watchlist">Add filters</a></span>'}
      </div>
      <div class="leads">${visible.map(l => leadRow(l, byId[l.company_id])).join('')
        || `<p class="muted">${jobsUi.tab === 'new' ? 'Nothing new. You\'re all caught up.' : 'Nothing here.'}</p>`}</div>`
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
      ${app ? `<a class="btn primary" href="#/app/${app.id}">Open application</a>` : '<button class="primary" data-act="tailor">Tailor resume →</button>'}
      ${lead.url ? `<a class="btn" href="${esc(lead.url)}" target="_blank" rel="noopener">Open posting ↗</a>` : ''}
      ${lead.status === 'saved' ? '<button data-act="new">Unsave</button>' : '<button data-act="saved">Save</button>'}
      ${lead.status === 'dismissed' ? '<button data-act="new">Restore</button>' : '<button data-act="dismissed">Not interested</button>'}
    </div>
    <div class="lead-desc muted">Loading description…</div>`;

  body.querySelectorAll('[data-act]').forEach(b => (b.onclick = async () => {
    const act = b.dataset.act;
    try {
      if (act === 'tailor') {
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
  main.innerHTML = '<p class="muted">Loading watchlist…</p>';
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
      </div>`).join('')}</div>` : '<p class="muted">No companies yet.</p>'}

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

// ---------- router ----------
function route() {
  window.onresize = null;
  routeSeq++;
  setNav(false);
  const [, view, id, tab] = location.hash.split('/');
  renderList();
  if (view === 'app' && id) viewApp(id, tab);
  else if (view === 'resume') viewResume();
  else if (view === 'profile') viewProfile(id);
  else if (view === 'settings') viewSettings();
  else if (view === 'jobs') viewJobs();
  else if (view === 'watchlist') viewWatchlist();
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
  authView.innerHTML = `<div class="auth-card"><div class="auth-brand">Resume Tailor</div>${html}</div>`;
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
  main.innerHTML = '<p class="muted">Loading your data…</p>';
  try { await store.init(user.id); }
  catch (e) {
    main.innerHTML = `<div class="narrow"><h1>Couldn't load your data</h1><p class="danger">${esc(e.message)}</p>
      <button onclick="location.reload()">Try again</button></div>`;
    return;
  }
  $('#account').innerHTML = `<span title="${esc(user.email)}">${esc(user.email)}</span><button id="signOut" class="link">Sign out</button>`;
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
