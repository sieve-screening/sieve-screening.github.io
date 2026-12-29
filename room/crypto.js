/**
 * The same encryption as server/online-crypto.mjs, with what browsers offer
 * (WebCrypto). Nothing here is made by hand: X25519, HKDF-SHA-256 and
 * AES-256-GCM come from the browser. It also runs in Node.js, for the tests.
 */
const text = new TextEncoder();
const NOTHING = new Uint8Array();
/** What stands before the 32 bytes of a public key in the format that Sieve sends (SPKI). */
const PUBLIC_START = Uint8Array.from([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00]);

/* ---------- Bytes and text ---------- */

export function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(input) {
  const binary = atob(String(input).replaceAll('-', '+').replaceAll('_', '/').replace(/[\s=]+/g, ''));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export const toBase64Url = (bytes) => toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

export function join(...parts) {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  return all;
}

const through = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

export const zip = (content) => through(text.encode(JSON.stringify(content)), new CompressionStream('gzip'));
export const unzip = async (bytes) => JSON.parse(new TextDecoder().decode(await through(bytes, new DecompressionStream('gzip'))));

/* ---------- Keys ---------- */

/** Whether this browser can do everything that a room needs. */
export async function canEncrypt() {
  try {
    await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);
    return typeof CompressionStream === 'function';
  } catch {
    return false;
  }
}

export const newSecret = () => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

async function derive(secret, purpose, salt = NOTHING) {
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const info = text.encode(`sieve online room v1: ${purpose}`);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, 256));
}

/** A key that this browser can use, but that no script can read again. */
export const lockKey = (bytes) => crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);

export const doorOf = async (secret) => toBase64Url(await derive(fromBase64(secret), 'door'));
export const helloKeyOf = async (secret) => lockKey(await derive(fromBase64(secret), 'hello'));

/** Makes a key pair, and works out the key that this member shares with the owner. */
export async function meetOwner(ownerPublic, invitationSecret) {
  const theirs = fromBase64(ownerPublic);
  if (theirs.length !== 44 || PUBLIC_START.some((b, i) => theirs[i] !== b)) throw new Error('This invitation is damaged. Copy it again');
  const own = await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);
  const owner = await crypto.subtle.importKey('raw', theirs.subarray(12), { name: 'X25519' }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: owner }, own.privateKey, 256));
  return {
    public: toBase64Url(join(PUBLIC_START, new Uint8Array(await crypto.subtle.exportKey('raw', own.publicKey)))),
    shared: await lockKey(await derive(secret, 'member', fromBase64(invitationSecret)))
  };
}

/* ---------- Sealing ---------- */

/** about says what this is, so that one thing cannot be passed off as another. */
export async function seal(key, content, about) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: text.encode(about) }, key, typeof content === 'string' ? text.encode(content) : content);
  return join(iv, new Uint8Array(sealed));
}

export async function open(key, sealed, about) {
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: text.encode(about) }, key, sealed.subarray(12)));
}
