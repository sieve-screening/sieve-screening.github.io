/** What this browser remembers, in IndexedDB. Each value has a key such as "decision:ROOM:title:PAPER". */
const NAME = 'sieve-rooms';
const TABLE = 'values';

const done = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

export async function openStore() {
  const opening = indexedDB.open(NAME, 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore(TABLE);
  const db = await done(opening);
  const range = (start) => IDBKeyRange.bound(start, `${start}\uffff`);
  /** Resolves when the change is really saved. */
  const write = (work) => new Promise((resolve, reject) => {
    const change = db.transaction(TABLE, 'readwrite');
    work(change.objectStore(TABLE));
    change.oncomplete = () => resolve();
    change.onabort = () => reject(change.error ?? new Error('This browser could not save. Is the device full?'));
  });
  return {
    get: (key) => done(db.transaction(TABLE).objectStore(TABLE).get(key)),
    all: (start) => done(db.transaction(TABLE).objectStore(TABLE).getAll(range(start))),
    put: (key, value) => write((table) => table.put(value, key)),
    delete: (start) => write((table) => table.delete(range(start)))
  };
}

/** The same without a browser, for the tests. */
export function memoryStore() {
  const values = new Map();
  const keys = (start) => [...values.keys()].filter((k) => k.startsWith(start)).sort();
  return {
    get: async (key) => structuredClone(values.get(key)),
    all: async (start) => keys(start).map((k) => structuredClone(values.get(k))),
    put: async (key, value) => { values.set(key, structuredClone(value)); },
    delete: async (start) => { for (const k of keys(start)) values.delete(k); }
  };
}
