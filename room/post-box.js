/** Talks to the owner's Supabase project from a browser. The app does the same in server/online-client.mjs. */
import { fromBase64, toBase64 } from './crypto.js';

export const PART_BYTES = 1024 * 1024;
export const MAX_RESULT_PARTS = 20;
const WAIT_MS = 60_000;

const MESSAGES = {
  sieve_not_in: 'You are not in this room at the moment',
  sieve_no_door: 'This invitation no longer works. Ask the owner of the review for a new one',
  sieve_too_many: 'Too many people are waiting. Ask the owner of the review to look at the list'
};

export class PostBoxError extends Error {
  /** later: it may go away by itself. */
  constructor(message, { later = false, code = '' } = {}) {
    super(message);
    Object.assign(this, { later, code });
  }
}

/** The address, key, room and secrets in an invitation, or in a whole message or link around it. */
export function readInvitation(input) {
  // Mail programs may break it into lines, and mark each one with ">".
  const found = /sieve-room:([\w\s>-]+):end/.exec(String(input ?? ''))?.[1];
  let list;
  try {
    list = JSON.parse(new TextDecoder().decode(fromBase64(found.replace(/[\s>]+/g, ''))));
  } catch {
    throw new PostBoxError('This is not a complete invitation. Copy the whole message from the owner of the review');
  }
  if (!Array.isArray(list) || list[0] !== 1) throw new PostBoxError('This invitation is from a newer version of Sieve. Load this page again, or ask the owner');
  const [, address, key, room, ownerKey, secret] = list;
  const url = (() => {
    try {
      return new URL(address);
    } catch {
      return null;
    }
  })();
  const isHere = ['127.0.0.1', 'localhost'].includes(url?.hostname);
  const isSafe = url && (url.protocol === 'https:' || (isHere && url.protocol === 'http:')) && !url.username && !url.password;
  if (!isSafe || !/^[\w.-]{10,1000}$/.test(key) || !/^[0-9a-f-]{36}$/i.test(room) || typeof ownerKey !== 'string' || typeof secret !== 'string' || secret.length < 40) {
    throw new PostBoxError('This invitation is damaged. Copy it again');
  }
  return { url: url.origin, key, room, owner_key: ownerKey, secret };
}

/** Calls one function. place: { url, key }. */
export async function call({ url, key }, name, args = {}) {
  let response;
  let body;
  try {
    response = await fetch(`${url}/rest/v1/rpc/${name}`, {
      method: 'POST',
      // Only keys of the older kind also go in the second header.
      headers: { 'Content-Type': 'application/json', apikey: key, ...(key.startsWith('sb_') ? {} : { Authorization: `Bearer ${key}` }) },
      body: JSON.stringify(args),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(WAIT_MS)
    });
    body = await response.text();
  } catch {
    throw new PostBoxError('The room cannot be reached. Your decisions are saved on this device and are sent later', { later: true });
  }
  let content = null;
  try {
    content = body ? JSON.parse(body) : null;
  } catch {
    content = undefined;
  }
  if (response.ok && content !== undefined) return content;
  if (MESSAGES[content?.message]) throw new PostBoxError(MESSAGES[content.message], { code: content.message });
  if (response.status === 540) throw new PostBoxError('The room is paused. Ask the owner of the review to resume it in Supabase. Nothing is lost', { later: true });
  throw new PostBoxError(`The room answered with an error (${response.status}). Sieve tries again by itself`, { later: true });
}

/** Sends something in parts. Returns the ID of the upload. */
export async function upload(place, name, args, content) {
  const parts = Math.max(1, Math.ceil(content.length / PART_BYTES));
  if (parts > MAX_RESULT_PARTS) throw new PostBoxError('Your decisions are too large to send');
  const id = crypto.randomUUID();
  for (let part = 1; part <= parts; part++) {
    await call(place, name, { ...args, p_upload: id, p_part: part, p_parts: parts, p_body: toBase64(content.subarray((part - 1) * PART_BYTES, part * PART_BYTES)) });
  }
  return id;
}

/** Gets all parts of an upload. Null if a newer one took its place meanwhile. */
export async function download(place, name, args, { upload: id, parts }) {
  const chunks = [];
  for (let part = 1; part <= Math.min(Number(parts) || 0, 1000); part++) {
    const body = await call(place, name, { ...args, p_upload: id, p_part: part });
    if (typeof body !== 'string') return null;
    chunks.push(fromBase64(body));
  }
  const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  return all;
}
