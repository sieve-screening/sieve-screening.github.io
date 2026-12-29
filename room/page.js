/** What a teammate sees in a browser: joining, screening, or watching over a review. The work itself is in session.js. */
import { escapeHtml, highlightText } from './js/highlighter.js';
import { describeCondition } from './js/query-fields.js';
import { canEncrypt } from './crypto.js';
import { readInvitation } from './post-box.js';
import { Session } from './session.js';
import { openStore } from './store.js';

const $ = (id) => document.getElementById(id);
const REASONS = ['duplicate', 'review', 'preclinical', 'wrong population', 'wrong study design', 'wrong intervention', 'wrong comparator', 'wrong outcome', 'other'];
const WORDS = { included: 'Include', maybe: 'Maybe', excluded: 'Exclude', not_retrieved: 'Not found' };
const DONE = { included: 'Included', maybe: 'Maybe', excluded: 'Excluded', not_retrieved: 'Not found', undetermined: 'Waiting', unscreened: 'New' };
const STAGE_NAMES = { title: 'Titles and abstracts', full: 'Full texts' };
const STATE_NAMES = { waiting: 'Waiting for reviewers', conflict: 'Reviewers disagree', agreed: 'Reviewers agree', resolved: 'Disagreement settled', by_hand: 'Decided by hand' };
const PICO = { population: 'Population', intervention: 'Intervention', comparator: 'Comparator', outcome: 'Outcome', study_design: 'Study design' };
const PAGE = 60;

const plural = (n, word, many = `${word}s`) => `${n.toLocaleString()} ${n === 1 ? word : many}`;
const time = (iso) => new Date(iso).toLocaleString([], new Date(iso).toDateString() === new Date().toDateString() ? { timeStyle: 'short' } : { dateStyle: 'medium', timeStyle: 'short' });
const deviceName = () => {
  const ua = navigator.userAgent;
  const found = [[/Android/, 'Android'], [/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Windows/, 'Windows'], [/Mac OS/, 'Mac'], [/Linux/, 'Linux']].find(([rx]) => rx.test(ua));
  return found ? `a browser on ${found[1]}` : 'a browser';
};

let session = null;
/** What is on the screen. room null shows the way in, or the list of rooms. */
const ui = { room: null, tab: null, stage: 'title', paper: null, joining: null, search: '', status: 'all', shown: PAGE, isLocal: false };
const drafts = new Map(); // notes that belong to no decision yet

const room = () => session.rooms.get(ui.room) ?? null;
const held = () => room()?.stages[ui.stage] ?? null;

/* ---------- Small parts ---------- */

let toastTimer = null;
function toast(message, undo = null) {
  $('toast').innerHTML = `${escapeHtml(message)}${undo ? '<button>Undo</button>' : ''}`;
  if (undo) $('toast').querySelector('button').onclick = () => { $('toast').classList.remove('is-shown'); undo(); };
  $('toast').classList.add('is-shown');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('is-shown'), undo ? 6000 : 4500);
}

function sheet(html) {
  $('sheet').innerHTML = html;
  $('sheet').showModal();
}
const closeSheet = () => $('sheet').close();

/** Runs a step and shows what went wrong. */
async function attempt(work, button = null) {
  if (button) button.disabled = true;
  try {
    await work();
    return true;
  } catch (err) {
    toast(err.message);
    return false;
  } finally {
    if (button) button.disabled = false;
  }
}

/* ---------- Joining ---------- */

function welcomeHtml() {
  const j = ui.joining;
  return `
    <div class="card">
      <h1>Join a review</h1>
      <p>${j.invitation ? 'You were invited to screen papers with a team. Type your name to ask the owner of the review to let you in.' : 'Open the link that the owner of the review sent you, or paste the whole message here.'}</p>
      <form id="joinForm">
        ${j.invitation ? '' : '<label class="field">Invitation<textarea id="joinText" rows="4" spellcheck="false" required></textarea></label>'}
        <label class="field">Your name<input id="joinName" type="text" maxlength="60" autocomplete="name" required /></label>
        <button class="btn btn-main btn-wide">Ask to join</button>
      </form>
    </div>
    <p class="muted small">Papers, decisions and your name are encrypted on this device before they are sent. Only the owner of the review can read them. This device keeps a copy of your papers, so do not use a shared or public one.</p>
    ${session.rooms.size ? '<button class="btn" data-do="rooms">Rooms you joined</button>' : ''}`;
}

async function join(form) {
  const button = form.querySelector('button');
  await attempt(async () => {
    const id = await session.join({ invitation: ui.joining.invitation || $('joinText').value, name: $('joinName').value, device: deviceName() });
    // Asks the browser not to clean up by itself. Decisions are also sent, so a refusal is no problem.
    navigator.storage?.persist?.().catch(() => {});
    ui.joining = null;
    openRoom(id);
  }, button);
}

function roomsHtml() {
  const what = (r) => (r.status === 'ended' ? 'You are no longer in this room' : r.status === 'waiting' ? 'Waiting for the owner to let you in' : { reviewer: 'You are a reviewer', supervisor: 'You are a supervisor', observer: 'You are an observer' }[r.role] ?? 'You are in. Papers arrive when the owner assigns them');
  return `
    <h1>Your rooms</h1>
    <div class="card">${session.list().map((r) => `
      <button class="row" data-do="open" data-id="${r.id}"><strong>${escapeHtml(r.review || 'A review')}</strong><span class="muted small">${what(r)}, as ${escapeHtml(r.name)}</span></button>`).join('')}</div>
    <button class="btn" data-do="another">Join another room</button>
    ${ui.isLocal ? '<p class="actions"><a href="/">Back to Sieve</a></p>' : ''}`;
}

/* ---------- The top of the page ---------- */

function syncHtml(r) {
  if (r.status === 'ended') return '<div class="sync">You are no longer in this room</div>';
  if (r.problem) return `<div class="sync is-problem" role="status">${escapeHtml(r.problem)} <button data-do="sync">Try now</button></div>`;
  if (r.status === 'waiting') return '<div class="sync">Waiting for the owner</div>';
  if (!r.is_open) return '<div class="sync">The owner closed the room for now. You can go on</div>';
  if (r.role === 'observer') return `<div class="sync">You are an observer${r.watch?.state ? `. News from ${time(r.watch.state.created_at)}` : ''}</div>`;
  if (r.waiting?.last) return '<div class="sync">Saved here, and sent in a moment <button data-do="sync">Send now</button></div>';
  return `<div class="sync">${r.sent_at ? `Everything is sent. ${time(r.sent_at)}` : 'Your decisions are sent by themselves'}</div>`;
}

const topHtml = (r) => `
  <div class="top-row">
    <div><div class="top-name">${escapeHtml(r.review || 'Sieve room')}</div>${syncHtml(r)}</div>
    <button class="icon-btn" data-do="menu" aria-label="Menu" title="Menu">☰</button>
  </div>`;

/** The tabs of this role: [key, name]. */
function tabsOf(r) {
  if (r.role === 'reviewer') {
    const { papers, decisions } = held();
    const left = papers.filter((p) => !decisions.has(p.uid)).length;
    return [['read', `To read ${left.toLocaleString()}`], ['done', `Decided ${(papers.length - left).toLocaleString()}`], ['criteria', 'Criteria']];
  }
  if (r.watch?.state) return [['overview', 'Overview'], ['conflicts', `Disagreements ${conflictsOf(r).length.toLocaleString()}`], ['papers', 'Papers'], ['criteria', 'Criteria']];
  return [];
}

/* ---------- A reviewer ---------- */

const undecided = () => held().papers.filter((p) => !held().decisions.has(p.uid));
const paperNow = () => held().papers.find((p) => p.uid === ui.paper);

function linksHtml(p) {
  const doi = String(p.doi || '').replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').trim();
  const isWeb = /^https?:\/\//i.test(p.url || '');
  const pmid = /^(?:PMID:?\s*)?(\d{4,9})$/i.exec(String(p.external_id || '').trim())?.[1];
  const link = (href, name) => `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${name}</a>`;
  const links = [doi && link(`https://doi.org/${encodeURI(doi)}`, 'Open the paper (DOI)'), pmid && link(`https://pubmed.ncbi.nlm.nih.gov/${pmid}/`, 'PubMed'), isWeb && !doi && link(p.url, 'Web page')].filter(Boolean);
  return links.length ? `<p class="links small">${links.join('')}</p>` : '';
}

function recordHtml(p, words) {
  const marks = { includeWords: words?.include, excludeWords: words?.exclude };
  const authors = p.authors?.length ? `${p.authors.slice(0, 4).join('; ')}${p.authors.length > 4 ? ' and others' : ''}` : '';
  const pages = p.full_text?.kind === 'text' ? p.full_text.pages : null;
  return `
    <h1 class="paper-title">${highlightText(p.title || '(Untitled)', marks)}</h1>
    <p class="muted small">${escapeHtml([authors, p.year, p.journal].filter(Boolean).join(' · '))}</p>
    ${linksHtml(p)}
    <div class="abstract">${highlightText(p.abstract, marks)}</div>
    ${Array.isArray(pages) ? `<details><summary>Full text from PubMed Central</summary><div class="page-text">${pages.map((t) => escapeHtml(t)).join('\n\n')}</div></details>` : ''}`;
}

function readHtml(r) {
  const p = paperNow();
  const { papers, decisions, about } = held();
  if (!p) {
    return papers.length
      ? `<div class="card center"><h2>You are done. Thank you!</h2><p>You decided about all ${plural(papers.length, 'paper')}. New ones appear here by themselves.</p>${r.waiting?.last || r.problem ? '<p>Keep this page open until everything is sent.</p>' : ''}</div>`
      : '<div class="card center"><h2>No papers yet</h2><p>They appear here when the owner of the review assigns them to you.</p></div>';
  }
  const d = decisions.get(p.uid);
  const left = undecided();
  const at = left.indexOf(p);
  return `
    <p class="muted small">${d ? `You decided: <span class="badge is-${d.status}">${DONE[d.status]}${d.reason ? `: ${escapeHtml(d.reason)}` : ''}</span>` : `${(at + 1).toLocaleString()} of ${left.length.toLocaleString()} left${ui.stage === 'full' ? '. Read the full text before you decide' : ''}`}</p>
    <article class="card">${recordHtml(p, about.project.highlights)}</article>
    <label class="field">Note (optional)<textarea data-note rows="2" maxlength="5000"></textarea></label>
    ${d ? '<button class="btn" data-do="take-back">Take the decision back</button>' : ''}`;
}

function doneHtml() {
  const { papers, decisions } = held();
  const list = papers.filter((p) => decisions.has(p.uid)).reverse();
  if (!list.length) return '<div class="card center"><p>Papers that you decided about appear here. You can change your mind at any time.</p></div>';
  return `<div class="card">${list.slice(0, ui.shown).map((p) => {
    const d = decisions.get(p.uid);
    return `<button class="row" data-do="paper" data-id="${escapeHtml(p.uid)}"><strong>${escapeHtml(p.title)}</strong><span class="badge is-${d.status}">${DONE[d.status]}${d.reason ? `: ${escapeHtml(d.reason)}` : ''}</span></button>`;
  }).join('')}</div>${moreHtml(list.length)}`;
}

const moreHtml = (total) => (total > ui.shown ? `<button class="btn btn-wide" data-do="more">Show more (${(total - ui.shown).toLocaleString()})</button>` : '');

function barHtml(r) {
  const p = r.role === 'reviewer' ? ui.tab === 'read' && paperNow() : r.role === 'supervisor' && ui.paper && canSettle(r, ui.paper);
  if (!p) return '';
  const now = r.role === 'reviewer' ? held().decisions.get(ui.paper)?.status : session.openAnswers(r).get(`${ui.stage}:${ui.paper}`)?.status;
  const statuses = ['excluded', ...(ui.stage === 'full' ? ['not_retrieved'] : []), 'maybe', 'included'];
  const nav = (step, sign, name) => (r.role === 'reviewer' ? `<button class="nav" data-do="step" data-id="${step}" aria-label="${name}" title="${name}">${sign}</button>` : '');
  return `<div class="decide">${nav(-1, '‹', 'Earlier paper')}${statuses.map((s) => `<button class="is-${s}" data-do="decide" data-id="${s}" aria-pressed="${s === now}">${WORDS[s]}</button>`).join('')}${nav(1, '›', 'Next paper')}</div>`;
}

/* ---------- A supervisor or observer ---------- */

/** What the owner's Sieve last said about a paper, with answers from this device that it has not seen yet. */
function standingOf(r, uid, stage) {
  const now = r.watch.state.decisions[uid]?.[stage];
  const own = session.openAnswers(r).get(`${stage}:${uid}`);
  return own ? { ...now, status: own.status, reason: own.reason, state: 'resolved', by: 'you', is_open: true } : now;
}

const conflictsOf = (r) => (r.watch.papers?.papers ?? []).flatMap((p) => ['title', 'full'].filter((stage) => standingOf(r, p.uid, stage)?.state === 'conflict').map((stage) => ({ p, stage })));
const canSettle = (r, uid) => ['conflict', 'resolved'].includes(standingOf(r, uid, ui.stage)?.state);

const statusBadge = (s) => (s?.status ? `<span class="badge is-${s.status}">${DONE[s.status] ?? escapeHtml(s.status)}${s.reason ? `: ${escapeHtml(s.reason)}` : ''}</span>` : '<span class="badge">Not read yet</span>');

function overviewHtml(r) {
  const { counts, team } = r.watch.state;
  const stages = Object.entries(team);
  return `
    <div class="card"><h2>${plural(counts.total, 'paper')}</h2>
      <div class="numbers">${[['included', 'Included'], ['maybe', 'Maybe'], ['excluded', 'Excluded'], ['undetermined', 'Waiting'], ['unscreened', 'New']].filter(([k]) => counts[k]).map(([k, name]) => `<span class="badge is-${k}">${name} ${counts[k].toLocaleString()}</span>`).join('')}</div>
      <p class="muted small">As of ${time(r.watch.state.created_at)}. The numbers change when the owner's Sieve is open.</p></div>
    ${stages.map(([stage, t]) => `
      <div class="card"><h2>${STAGE_NAMES[stage]}</h2>
        ${t.people.map((x) => `<div class="person"><strong>${escapeHtml(x.name)}</strong> <span class="muted small">${x.done.toLocaleString()} of ${x.assigned.toLocaleString()} decided${x.results_at ? `, last ${time(x.results_at)}` : ''}</span><progress max="${x.assigned || 1}" value="${x.done}" aria-label="${escapeHtml(x.name)}"></progress></div>`).join('')}
        <table><tbody>${Object.entries(STATE_NAMES).filter(([k]) => t.states[k]).map(([k, name]) => `<tr><td>${name}</td><td>${t.states[k].toLocaleString()}</td></tr>`).join('')}</tbody></table>
        ${t.agreement.length ? `<h3>Agreement</h3><table class="numeric"><thead><tr><th>Reviewers</th><th>Papers</th><th>Agreed</th><th>Kappa</th></tr></thead><tbody>${t.agreement.map((a) => `<tr><td>${escapeHtml(a.a)} and ${escapeHtml(a.b)}</td><td>${a.papers}</td><td>${a.percent}%</td><td>${a.kappa ?? '—'}</td></tr>`).join('')}</tbody></table>` : ''}
      </div>`).join('') || '<div class="card"><p>No papers were assigned yet.</p></div>'}`;
}

const rowHtml = (r, p, stage, extra = '') => `<button class="row" data-do="look" data-id="${escapeHtml(p.uid)}" data-stage="${stage}"><strong>${escapeHtml(p.title)}</strong>${statusBadge(standingOf(r, p.uid, stage))}${extra}</button>`;

function conflictsHtml(r) {
  const list = conflictsOf(r);
  const own = [...session.openAnswers(r).values()];
  return `
    ${own.length ? `<p class="muted small">${plural(own.length, 'decision')} of yours ${own.length === 1 ? 'waits' : 'wait'} for the owner's Sieve.</p>` : ''}
    ${list.length ? `<div class="card">${list.slice(0, ui.shown).map(({ p, stage }) => rowHtml(r, p, stage, stage === 'full' ? ' <span class="muted small">Full text</span>' : '')).join('')}</div>${moreHtml(list.length)}` : '<div class="card center"><h2>No disagreements</h2><p>Papers on which the reviewers disagree appear here.</p></div>'}`;
}

function papersHtml(r) {
  return `
    <label class="field">Search in titles and abstracts<input id="search" type="search" value="${escapeHtml(ui.search)}" /></label>
    <label class="field">Decision<select id="status">${[['all', 'All papers'], ...Object.entries(DONE).filter(([k]) => k !== 'not_retrieved')].map(([k, name]) => `<option value="${k}" ${k === ui.status ? 'selected' : ''}>${name}</option>`).join('')}</select></label>
    <div id="found">${foundHtml(r)}</div>`;
}

function foundHtml(r) {
  const q = ui.search.trim().toLowerCase();
  const list = (r.watch.papers?.papers ?? []).filter((p) => (ui.status === 'all' || standingOf(r, p.uid, 'title')?.status === ui.status) && (!q || `${p.title} ${p.abstract}`.toLowerCase().includes(q)));
  return `<p class="muted small">${plural(list.length, 'paper')}. Duplicates are left out.</p>${list.length ? `<div class="card">${list.slice(0, ui.shown).map((p) => rowHtml(r, p, 'title')).join('')}</div>` : ''}${moreHtml(list.length)}`;
}

function watchedHtml(r) {
  const p = r.watch.papers?.papers.find((x) => x.uid === ui.paper);
  if (!p) return '<div class="card"><p>This paper is no longer in the review.</p></div>';
  const stages = ['title', 'full'].filter((stage) => r.watch.state.decisions[p.uid]?.[stage]);
  const by = { rule: 'by a rule', ai: 'by an AI', person: 'by a person', team: 'by the reviewers', you: 'by you. The owner’s Sieve has not read it yet' };
  return `
    <button class="btn back" data-do="back">‹ Back to the list</button>
    <article class="card actions-after">${recordHtml(p, r.watch.state.project.highlights)}</article>
    ${stages.map((stage) => {
    const s = standingOf(r, p.uid, stage);
    return `<div class="card"><h3>${STAGE_NAMES[stage]}</h3>
        <p>${statusBadge(s)} <span class="muted small">${s.status && by[s.by] ? by[s.by] : ''}</span></p>
        ${s.notes ? `<p class="small">Note: ${escapeHtml(s.notes)}</p>` : ''}
        ${s.state ? `<p class="small"><strong>${STATE_NAMES[s.state]}.</strong> ${s.readers?.length ? `Assigned to ${escapeHtml(s.readers.join(', '))}.` : ''}${s.state === 'waiting' ? ' The answers stay hidden until all are in.' : ''}</p>` : ''}
        ${(s.votes ?? []).map((v) => `<div class="vote"><strong>${escapeHtml(v.name)}</strong> ${statusBadge(v)}${v.notes ? `<div class="small">${escapeHtml(v.notes)}</div>` : ''}</div>`).join('')}</div>`;
  }).join('')}
    ${r.role === 'supervisor' && canSettle(r, p.uid) ? '<label class="field">Why you decide this way (optional)<textarea data-note rows="2" maxlength="5000"></textarea></label>' : ''}`;
}

/* ---------- Criteria ---------- */

function criteriaHtml(criteria) {
  const row = (rules) => Object.entries(PICO).filter(([k]) => rules[`${k}_include`] || rules[`${k}_exclude`]).map(([k, name]) => `<h3>${name}</h3>${rules[`${k}_include`] ? `<p><strong>Include:</strong> ${escapeHtml(rules[`${k}_include`])}</p>` : ''}${rules[`${k}_exclude`] ? `<p><strong>Exclude:</strong> ${escapeHtml(rules[`${k}_exclude`])}</p>` : ''}`).join('');
  const own = (criteria.conditions ?? []).filter((c) => c.enabled !== false);
  const full = criteria.full_text ?? {};
  const fullRules = Object.entries(PICO).filter(([k]) => full.pico?.[k]).map(([k, name]) => `<p><strong>${name}:</strong> ${escapeHtml(full.pico[k])}</p>`).join('');
  const fullOwn = (full.conditions ?? []).filter((c) => c.enabled !== false);
  return `
    <div class="card"><p class="muted small">Version ${criteria.version}. The owner of the review can change them, and then they change here too.</p>${row(criteria.pico ?? {}) || '<p>The owner did not write criteria yet.</p>'}</div>
    ${own.length ? `<div class="card"><h2>More conditions</h2>${own.map((c) => `<p><strong>${escapeHtml(c.name)}</strong><br />${escapeHtml(describeCondition(c))}</p>`).join('')}</div>` : ''}
    ${fullRules || fullOwn.length ? `<div class="card"><h2>For full texts</h2>${fullRules}${fullOwn.map((c) => `<p><strong>${escapeHtml(c.name)}</strong>${c.question ? `<br />${escapeHtml(c.question)}` : ''}</p>`).join('')}</div>` : ''}`;
}

/* ---------- Drawing ---------- */

const last = { top: '', tabs: '', main: '', bar: '' };
/** Only draws what changed, so that nothing jumps while someone reads. Returns whether it did. */
function put(id, html) {
  if (last[id] === html) return false;
  last[id] = html;
  $(id).innerHTML = html;
  return true;
}

const draftKey = () => `${ui.room}:${ui.stage}:${ui.paper}`;

function mainHtml(r) {
  if (!r) return ui.joining ? welcomeHtml() : roomsHtml();
  if (r.status === 'waiting') return `<div class="card center"><h2>Almost there</h2><p>You asked to join as <strong>${escapeHtml(r.name)}</strong>. The owner of the review now has to let you in, in their own Sieve. This page goes on by itself, and you can also come back later.</p></div>`;
  if (r.status === 'ended' && !r.role) return '<div class="card center"><h2>You are not in this room</h2><p>The owner did not let you in, or the room was deleted. Ask for a new invitation.</p></div>';
  if (r.role === 'reviewer') return { read: readHtml, done: doneHtml, criteria: () => criteriaHtml(held().about.criteria) }[ui.tab](r);
  if (!r.watch?.state) return '<div class="card center"><h2>You are in</h2><p>Your papers arrive here when the owner of the review assigns them.</p></div>';
  if (ui.paper) return watchedHtml(r);
  return { overview: overviewHtml, conflicts: conflictsHtml, papers: papersHtml, criteria: () => criteriaHtml(r.watch.state.criteria) }[ui.tab](r);
}

function render() {
  let r = room();
  if (ui.room && !r) ui.room = r = null;
  if (r?.role === 'reviewer') {
    if (!held()) ui.stage = r.stages.title ? 'title' : 'full';
    ui.tab = ['read', 'done', 'criteria'].includes(ui.tab) ? ui.tab : 'read';
    if (!paperNow()) ui.paper = undecided()[0]?.uid ?? null;
  } else if (r?.watch?.state) ui.tab = ['overview', 'conflicts', 'papers', 'criteria'].includes(ui.tab) ? ui.tab : 'overview';

  const tabs = r ? tabsOf(r) : [];
  const typing = document.activeElement?.matches?.('[data-note]') ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  put('top', r ? topHtml(r) : '');
  put('tabs', tabs.map(([key, name]) => `<button data-do="tab" data-id="${key}" aria-current="${key === ui.tab}">${name}</button>`).join(''));
  if (put('main', mainHtml(r))) {
    const note = document.querySelector('[data-note]');
    if (note) {
      note.value = drafts.get(draftKey()) ?? held()?.decisions.get(ui.paper)?.notes ?? '';
      if (typing) {
        note.focus();
        note.setSelectionRange(...typing);
      }
    }
  }
  put('bar', r && r.status !== 'waiting' ? barHtml(r) : '');
  document.title = r?.review ? `${r.review} · Sieve` : 'Sieve room';
}

/** Another paper or tab: from the top again. */
function go(change) {
  Object.assign(ui, change);
  render();
  window.scrollTo(0, 0);
}

/* ---------- Steps ---------- */

function openRoom(id) {
  go({ room: id, tab: null, paper: null, stage: 'title', shown: PAGE });
}

/** The reasons of this review: the usual ones, those in its conditions, and those that were used here. */
function reasonsOf(r) {
  const criteria = r.role === 'reviewer' ? held().about.criteria : r.watch.state.criteria;
  const used = r.role === 'reviewer' ? [...held().decisions.values()] : (standingOf(r, ui.paper, ui.stage)?.votes ?? []);
  const more = [...[...(criteria.conditions ?? []), ...(criteria.full_text?.conditions ?? [])].filter((c) => c.reason && c.result !== 'label').map((c) => c.reason), ...used.map((d) => d.reason).filter(Boolean)];
  return [...new Set([...REASONS, ...more])];
}

function askReason() {
  sheet(`<h2>Why exclude it?</h2><p class="muted small">Choose the main reason.</p>
    <div class="reasons">${reasonsOf(room()).map((name) => `<button class="btn" data-reason="${escapeHtml(name)}">${escapeHtml(name)}</button>`).join('')}</div>
    <form id="ownReason" class="actions"><input type="text" maxlength="60" placeholder="Another reason" aria-label="Another reason" required /><button class="btn">Use this reason</button></form>
    <div class="actions"><button class="btn" data-do="close">Cancel</button></div>`);
}

async function decide(status, reason) {
  const r = room();
  const { paper, stage } = ui;
  const notes = document.querySelector('[data-note]')?.value ?? '';
  const words = `${DONE[status]}${reason ? `: ${reason}` : ''}`;
  if (r.role === 'supervisor') {
    if (!(await attempt(() => session.settle(r.id, stage, paper, { status, reason, notes })))) return;
    drafts.delete(draftKey());
    go({ paper: null });
    toast(`${words}. The owner’s Sieve gets your decision`);
    return;
  }
  const before = held().decisions.get(paper);
  const list = undecided();
  const next = before ? null : list[list.findIndex((p) => p.uid === paper) + 1] ?? list.find((p) => p.uid !== paper);
  if (!(await attempt(() => session.decide(r.id, stage, paper, { status, reason, notes })))) return;
  drafts.delete(draftKey());
  if (!before) go({ paper: next?.uid ?? null });
  toast(words, async () => {
    await session.decide(r.id, stage, paper, before ? before : { status: null });
    if (!before && notes) drafts.set(`${r.id}:${stage}:${paper}`, notes);
    if (ui.room === r.id) go({ tab: 'read', stage, paper });
  });
}

function menu() {
  const r = room();
  const stages = Object.keys(r.stages);
  sheet(`<h2>${escapeHtml(r.review || 'This room')}</h2>
    <p class="muted small">You are here as ${escapeHtml(r.name)}.</p>
    <div class="actions">
      ${stages.length > 1 ? stages.map((s) => `<button class="btn btn-wide" data-do="stage" data-id="${s}" ${s === ui.stage ? 'disabled' : ''}>${STAGE_NAMES[s]}</button>`).join('') : ''}
      <button class="btn btn-wide" data-do="sync">Look for news now</button>
      <button class="btn btn-wide" data-do="rooms">All rooms on this device</button>
      ${ui.isLocal ? '<button class="btn btn-wide" data-do="home">Back to Sieve</button>' : ''}
      <button class="btn btn-wide btn-danger" data-do="leave">Leave and delete from this device…</button>
      <button class="btn btn-wide btn-main" data-do="close">Close</button>
    </div>
    <p class="muted small actions">Your decisions are saved on this device and sent by themselves while this page is open.${ui.isLocal ? '' : ' To open it like an app, choose "Add to Home screen" in your browser.'}</p>`);
}

function askLeave() {
  const r = room();
  const isOver = r.status === 'ended';
  sheet(`<h2>Leave this room?</h2>
    <p>${isOver ? 'The papers and decisions are deleted from this device.' : 'Your last decisions are sent first. Then the papers and decisions are deleted from this device. The owner keeps the decisions you sent. To come back, you need the invitation again.'}</p>
    <div class="actions"><button class="btn" data-do="close">Stay</button><button class="btn btn-danger" data-do="leave-now">${isOver ? 'Delete' : 'Leave'}</button></div>`);
}

const steps = {
  open: openRoom,
  rooms: () => {
    closeSheet();
    go({ room: null, joining: session.rooms.size ? null : { invitation: '' } });
  },
  another: () => go({ joining: { invitation: '' } }),
  tab: (tab) => go({ tab, paper: null, shown: PAGE }),
  paper: (paper) => go({ tab: 'read', paper }),
  look: (paper, button) => go({ paper, stage: button.dataset.stage }),
  back: () => go({ paper: null }),
  home: () => location.assign('/'),
  more: () => {
    ui.shown += PAGE;
    render();
  },
  step: (by) => {
    const list = held().decisions.has(ui.paper) ? held().papers.filter((p) => held().decisions.has(p.uid)) : undecided();
    const next = list[list.findIndex((p) => p.uid === ui.paper) + Number(by)];
    if (next) go({ paper: next.uid });
    else toast(Number(by) > 0 ? 'This is the last one' : 'This is the first one');
  },
  decide: (status) => (status === 'excluded' ? askReason() : decide(status)),
  'take-back': () => attempt(async () => {
    const { paper, stage } = ui;
    await session.decide(ui.room, stage, paper, { status: null });
    go({ paper });
    toast('Taken back. The paper waits for you again');
  }),
  menu,
  stage: (stage) => {
    closeSheet();
    go({ stage, tab: 'read', paper: null });
  },
  sync: async (_, button) => {
    button.disabled = true;
    await session.refresh({ sendAll: true });
    if ($('sheet').open) closeSheet();
    if (!room()?.problem) toast('Up to date');
  },
  leave: askLeave,
  'leave-now': (_, button) => attempt(async () => {
    await session.leave(ui.room, { force: room().status === 'ended' });
    closeSheet();
    steps.rooms();
    toast('Deleted from this device');
  }, button),
  close: closeSheet
};

document.addEventListener('click', (e) => {
  const reason = e.target.closest('[data-reason]');
  if (reason) {
    closeSheet();
    return decide('excluded', reason.dataset.reason);
  }
  const button = e.target.closest('[data-do]');
  if (button && !button.disabled) steps[button.dataset.do](button.dataset.id, button);
  return null;
});
document.addEventListener('submit', (e) => {
  e.preventDefault();
  if (e.target.id === 'joinForm') join(e.target);
  if (e.target.id === 'ownReason') {
    closeSheet();
    decide('excluded', e.target.querySelector('input').value);
  }
});
document.addEventListener('input', (e) => {
  if (e.target.matches('[data-note]')) drafts.set(draftKey(), e.target.value);
  if (e.target.id === 'search' || e.target.id === 'status') {
    ui[e.target.id] = e.target.value;
    ui.shown = PAGE;
    $('found').innerHTML = foundHtml(room());
    last.main = '';
  }
});
/** A note on a paper that was already decided is saved when the person leaves the field. */
document.addEventListener('change', (e) => {
  if (!e.target.matches('[data-note]') || room()?.role !== 'reviewer') return;
  const d = held().decisions.get(ui.paper);
  if (d && d.notes !== e.target.value) attempt(() => session.decide(ui.room, ui.stage, ui.paper, { status: d.status, reason: d.reason, notes: e.target.value }));
});
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || $('sheet').open || e.target.matches('input, textarea, select')) return;
  const status = { i: 'included', m: 'maybe', e: 'excluded' }[e.key.toLowerCase()];
  const button = status ? document.querySelector(`#bar [data-id="${status}"]`) : { j: 1, k: -1 }[e.key] && document.querySelector(`#bar [data-do="step"][data-id="${{ j: 1, k: -1 }[e.key]}"]`);
  button?.click();
});
// Decisions leave when the page goes to the background, because phones may stop it there.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') session?.start();
  else if (session) session.refresh({ sendAll: true }).finally(() => document.visibilityState === 'hidden' && session.pause());
});

/* ---------- Start ---------- */

/** The part after # never reaches the server of this page. It is taken out of the address at once. */
function readAddress() {
  const hash = decodeURIComponent(location.hash.slice(1));
  if (hash) history.replaceState(null, '', location.pathname);
  return hash;
}

async function followAddress() {
  const hash = readAddress();
  const pass = /^continue=([0-9a-f-]{36})$/.exec(hash)?.[1];
  if (pass && ui.isLocal) {
    const answer = await fetch('/api/online/pass', { method: 'POST', body: JSON.stringify({ id: pass }) });
    const data = await answer.json();
    if (!answer.ok) throw new Error(data.error);
    return openRoom(await session.adopt(data.pass));
  }
  if (!hash) return null;
  const { room: id } = readInvitation(hash);
  const known = session.list().find((r) => r.room === id && r.status !== 'ended');
  return known ? openRoom(known.id) : go({ room: null, joining: { invitation: hash } });
}

async function start() {
  if (!(await canEncrypt())) {
    $('main').innerHTML = `<div class="card center"><h2>This browser is too old</h2><p>${window.isSecureContext ? 'It cannot encrypt your work. Update your browser, or use a current version of Chrome, Edge, Firefox or Safari.' : 'This page only works at an address that starts with https://'}</p></div>`;
    return;
  }
  session = new Session({ store: await openStore(), onChange: render });
  await session.load();
  ui.isLocal = await fetch('/api/health').then((r) => r.json()).then((d) => d.name === 'Sieve', () => false);
  const rooms = session.list();
  if (rooms.length === 1) ui.room = rooms[0].id;
  else if (!rooms.length) ui.joining = { invitation: '' };
  render();
  await attempt(followAddress);
  await session.start();
  if ('serviceWorker' in navigator && !ui.isLocal) navigator.serviceWorker.register('sw.js').catch(() => {});
}

window.addEventListener('hashchange', () => attempt(followAddress));
start().catch((err) => { $('main').innerHTML = `<div class="card center"><h2>This page could not start</h2><p>${escapeHtml(err.message)}</p></div>`; });
