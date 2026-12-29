/**
 * The rooms that this browser joined, without anything about how they look.
 * A reviewer has papers and decisions, a supervisor or observer has a picture
 * of the whole review. Every decision is saved on this device first, and sent
 * a little later. The messages are the same as those of the app, so the
 * owner's Sieve does not have to know who uses a browser.
 */
import { doorOf, helloKeyOf, lockKey, meetOwner, newSecret, open, seal, toBase64, unzip, zip } from './crypto.js';
import { call, download, readInvitation, upload } from './post-box.js';

export const STAGES = ['title', 'full'];
/** look: how often to ask for news. send: decisions go out this long after the last one, but never later than max. */
const TIMES = { look: 20_000, trouble: 60_000, send: 30_000, max: 300_000 };
const PACKAGE_VERSION = 2;
const REVIEW_VERSION = 1;

const clean = (value, max = 60) => String(value ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const known = { title: ['included', 'maybe', 'excluded'], full: ['included', 'maybe', 'excluded', 'not_retrieved'] };
const fingerprint = async (value) => toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)))));

export class Session {
  /** onChange is called after anything changed that the page shows. */
  constructor({ store, times = {}, onChange = () => {} }) {
    Object.assign(this, { store, times: { ...TIMES, ...times }, onChange });
    this.rooms = new Map();
    this.timer = null;
    this.work = Promise.resolve();
    this.isRunning = false;
  }

  async load() {
    for (const record of await this.store.all('room:')) {
      const room = { ...record, stages: {}, watch: null, waiting: null };
      for (const stage of STAGES) {
        const about = await this.store.get(`about:${room.id}:${stage}`);
        if (!about) continue;
        const papers = (await this.store.get(`papers:${room.id}:${stage}`)) ?? [];
        const decisions = new Map((await this.store.all(`decision:${room.id}:${stage}:`)).map((d) => [d.paper, d]));
        room.stages[stage] = { about, papers, decisions };
      }
      const [papers, state] = await Promise.all(['papers', 'state'].map((part) => this.store.get(`review:${room.id}:${part}`)));
      if (papers || state) room.watch = { papers: papers ?? null, state: state ?? null, answers: await this.store.all(`answer:${room.id}:`) };
      // Decisions that were made just before the page was closed.
      if (room.status === 'in') room.waiting = { first: 0, last: 0 };
      this.rooms.set(room.id, room);
    }
  }

  list() {
    return [...this.rooms.values()];
  }

  saveRoom(room) {
    const { stages, watch, waiting, problem, ...record } = room;
    return this.store.put(`room:${room.id}`, record);
  }

  /* ---------- Joining and leaving ---------- */

  /** Asks the owner to be let in. Returns the ID of the room on this device. */
  async join({ invitation, name, device }) {
    const { room, owner_key: ownerKey, secret, ...place } = readInvitation(invitation);
    const own = clean(name);
    if (!own) throw new Error('Type your name');
    const before = this.list().find((r) => r.room === room && r.status !== 'ended');
    if (before) return before.id;
    const token = newSecret();
    const met = await meetOwner(ownerKey, secret);
    const hello = await seal(await helloKeyOf(secret), JSON.stringify({ name: own, device: clean(device), key: met.public, can: ['review'] }), `hello ${room}`);
    await call(place, 'sieve_join', { p_room: room, p_door: await doorOf(secret), p_token: token, p_hello: toBase64(hello) });
    return this.add({ id: crypto.randomUUID(), room, ...place, token, shared: met.shared, name: own, status: 'waiting' });
  }

  /** Goes on as a member that the app on this computer joined as. */
  async adopt({ id, room, url, key, token, shared, name }) {
    if (this.rooms.has(id)) return id;
    return this.add({ id, room, url, key, token, shared: await lockKey(Uint8Array.from(shared)), name, status: 'waiting', from_app: true });
  }

  async add(member) {
    const room = { is_open: true, role: null, review: '', got: {}, sent: {}, sent_at: null, ...member, stages: {}, watch: null, waiting: null };
    await this.saveRoom(room);
    this.rooms.set(room.id, room);
    await this.refresh();
    return room.id;
  }

  /** Sends what is left, ends the membership and deletes everything about the room from this device. */
  async leave(id, { force = false } = {}) {
    const room = this.rooms.get(id);
    if (!room) return;
    if (room.status !== 'ended' && !force) {
      await this.refresh({ sendAll: true });
      if (room.problem) throw new Error(room.problem);
      await call(room, 'sieve_leave', { p_token: room.token });
    }
    this.rooms.delete(id);
    for (const kind of ['room', 'about', 'papers', 'decision', 'review', 'answer']) await this.store.delete(`${kind}:${id}`);
    this.onChange();
  }

  /* ---------- A reviewer decides ---------- */

  /** decision: { status, reason, notes }. A status of null takes the decision back. */
  async decide(id, stage, paper, { status, reason = '', notes }) {
    const room = this.rooms.get(id);
    const { about, decisions } = room.stages[stage];
    const before = decisions.get(paper);
    if (status === null) {
      if (!before) return;
      decisions.delete(paper);
      await this.store.delete(`decision:${id}:${stage}:${paper}`);
    } else {
      if (!known[stage].includes(status)) throw new Error('Choose a decision');
      const why = status === 'excluded' ? clean(reason) || 'other' : null;
      const same = before?.status === status && (before.reason ?? null) === why;
      const decision = {
        ...(same ? before : { uid: crypto.randomUUID(), paper, status, ...(why ? { reason: why } : {}), labels: before?.labels ?? [], decided_at: new Date().toISOString(), criteria_version: about.criteria.version, saw_ai: before?.saw_ai === true }),
        notes: String(notes ?? before?.notes ?? '').slice(0, 5000)
      };
      if (!about.made.includes(decision.uid)) {
        about.made.push(decision.uid);
        await this.store.put(`about:${id}:${stage}`, about);
      }
      await this.store.put(`decision:${id}:${stage}:${paper}`, decision);
      decisions.set(paper, decision);
    }
    this.wait(room);
  }

  /* ---------- A supervisor settles a disagreement ---------- */

  async settle(id, stage, paper, { status, reason = '', notes = '' }) {
    const room = this.rooms.get(id);
    if (room.role !== 'supervisor' || !known[stage].includes(status)) throw new Error('Choose a decision');
    const answer = {
      uid: crypto.randomUUID(), paper, stage, status, ...(status === 'excluded' ? { reason: clean(reason) || 'other' } : {}), notes: String(notes).slice(0, 5000),
      decided_at: new Date().toISOString(),
      based_on: room.watch.state.created_at
    };
    await this.store.put(`answer:${id}:${answer.uid}`, answer);
    room.watch.answers.push(answer);
    this.wait(room);
  }

  /** The answers that the owner's Sieve has not seen yet, by stage and paper. */
  openAnswers(room) {
    const seen = new Set(room.watch?.state?.taken ?? []);
    return new Map((room.watch?.answers ?? []).filter((a) => !seen.has(a.uid)).sort((a, b) => (a.decided_at < b.decided_at ? -1 : 1)).map((a) => [`${a.stage}:${a.paper}`, a]));
  }

  wait(room) {
    const now = Date.now();
    room.waiting = { first: room.waiting?.first ?? now, last: now };
    this.onChange();
    this.again();
  }

  /* ---------- News in both directions ---------- */

  start() {
    this.isRunning = true;
    return this.refresh();
  }

  /** While the page is not visible, nothing is asked. */
  pause() {
    this.isRunning = false;
    clearTimeout(this.timer);
  }

  again() {
    clearTimeout(this.timer);
    const rooms = this.list().filter((r) => r.status !== 'ended');
    if (!this.isRunning || !rooms.length) return;
    this.timer = setTimeout(() => this.refresh(), rooms.some((r) => r.problem) ? this.times.trouble : this.times.look);
  }

  /** One round of news, after the one that is running. */
  refresh({ sendAll = false } = {}) {
    this.work = this.work.then(() => this.round(sendAll));
    return this.work.finally(() => this.again());
  }

  async round(sendAll) {
    for (const room of this.list()) {
      if (room.status === 'ended') continue;
      try {
        await this.look(room, sendAll);
        room.problem = '';
      } catch (err) {
        room.problem = err.message;
      }
    }
    this.onChange();
  }

  async look(room, sendAll) {
    const { status, is_open: isOpen, boxes = {} } = await call(room, 'sieve_look', { p_token: room.token });
    const now = status === 'none' ? 'ended' : status;
    if (room.status !== now || room.is_open !== isOpen) {
      Object.assign(room, { status: now, is_open: isOpen !== false });
      await this.saveRoom(room);
    }
    if (now !== 'in' || !isOpen) return;
    for (const stage of STAGES) {
      const kind = `papers-${stage}`;
      const box = boxes[kind];
      if (!box || room.got[stage] === box.upload) continue;
      const sealed = await download(room, 'sieve_read_papers', { p_token: room.token, p_kind: kind }, box);
      if (!sealed) continue;
      await this.take(room, await this.unseal(room, sealed, `${kind} ${room.room}`));
      room.got[stage] = box.upload;
      await this.saveRoom(room);
    }
    const { waiting } = room;
    const { send, max } = this.times;
    if (!waiting || !(sendAll || Date.now() - waiting.last >= send || Date.now() - waiting.first >= max)) return;
    room.waiting = null;
    try {
      await this.send(room);
    } catch (err) {
      room.waiting ??= waiting;
      throw err;
    }
  }

  async unseal(room, sealed, about) {
    let content;
    try {
      content = await unzip(await open(room.shared, sealed, about));
    } catch {
      throw new Error('Something in the room was changed on the way, and was not used');
    }
    const [newest, format] = content.format === 'sieve-review' ? [REVIEW_VERSION, 'review'] : [PACKAGE_VERSION, 'package'];
    if (!['sieve-review', 'sieve-package'].includes(content.format)) throw new Error('This page cannot read what the owner sent');
    if (content.format_version > newest) throw new Error('The owner uses a newer version of Sieve. Load this page again');
    return { ...content, kind: format };
  }

  /** Keeps what the owner sent: papers for a reviewer, or one half of the picture for a supervisor or observer. */
  async take(room, content) {
    room.review = clean(content.project?.name, 200) || 'Review';
    if (content.kind === 'review') {
      if (!['supervisor', 'observer'].includes(content.role) || !['papers', 'state'].includes(content.part)) throw new Error('This page cannot read what the owner sent');
      room.role = content.role;
      room.watch ??= { papers: null, state: null, answers: [] };
      await this.store.put(`review:${room.id}:${content.part}`, content);
      room.watch[content.part] = content;
      return;
    }
    const stage = content.stage === 'full' ? 'full' : 'title';
    room.role = 'reviewer';
    const held = room.stages[stage];
    if (held && content.created_at < held.about.created_at) return;
    const decisions = held?.decisions ?? new Map();
    const papers = content.papers.filter((p) => typeof p?.uid === 'string');
    const about = {
      created_at: content.created_at,
      project: content.project,
      reviewer: content.reviewer,
      criteria: content.criteria,
      copy: held?.about.copy ?? crypto.randomUUID(),
      made: held?.about.made ?? []
    };
    // What this person decided before, for example in the app.
    const here = new Set(papers.map((p) => p.uid));
    for (const { copy, reason, ...vote } of Array.isArray(content.earlier) ? content.earlier : []) {
      if (!here.has(vote.paper) || decisions.has(vote.paper) || about.made.includes(vote.uid) || !known[stage].includes(vote.status)) continue;
      const decision = { ...vote, ...(vote.status === 'excluded' ? { reason: clean(reason) || 'other' } : {}) };
      about.made.push(vote.uid);
      decisions.set(vote.paper, decision);
      await this.store.put(`decision:${room.id}:${stage}:${vote.paper}`, decision);
    }
    // A paper that went to someone else goes, unless this person already decided about it.
    const all = [...papers, ...(held?.papers ?? []).filter((p) => !here.has(p.uid) && decisions.has(p.uid))];
    await this.store.put(`papers:${room.id}:${stage}`, all);
    await this.store.put(`about:${room.id}:${stage}`, about);
    room.stages[stage] = { about, papers: all, decisions };
  }

  async send(room) {
    if (room.role === 'supervisor') return this.sendContent(room, 'title', await this.answersOf(room));
    for (const stage of STAGES) if (room.stages[stage]) await this.sendContent(room, stage, this.resultsOf(room, stage));
    return null;
  }

  /** The same content as a results file of the app. */
  resultsOf(room, stage) {
    const { about, papers, decisions } = room.stages[stage];
    const list = papers.map((p) => decisions.get(p.uid)).filter(Boolean);
    return {
      state: [list, about.made],
      isEmpty: !list.length,
      content: {
        format: 'sieve-results', format_version: stage === 'full' ? 2 : 1, stage,
        project: { uid: about.project.uid, name: about.project.name }, reviewer: about.reviewer,
        papers: papers.length, decisions: list, copy: about.copy, made: about.made
      }
    };
  }

  answersOf(room) {
    const { answers, state } = room.watch ?? { answers: [] };
    return { state: answers.map((a) => a.uid), isEmpty: !answers.length, content: { format: 'sieve-review-answers', format_version: 1, project: { uid: state?.project.uid }, answers } };
  }

  async sendContent(room, stage, { state, isEmpty, content }) {
    const now = await fingerprint(state);
    if (room.sent[stage] === now || (isEmpty && !room.sent[stage])) return;
    const kind = `results-${stage}`;
    const sealed = await seal(room.shared, await zip({ ...content, created_at: new Date().toISOString() }), `${kind} ${room.room}`);
    await upload(room, 'sieve_send_results', { p_token: room.token, p_kind: kind }, sealed);
    room.sent[stage] = now;
    room.sent_at = new Date().toISOString();
    await this.saveRoom(room);
  }
}
