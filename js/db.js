// Tiny IndexedDB wrapper. Stores:
//   entries:  one logged meal/snack each, indexed by local date (YYYY-MM-DD)
//   kv:       settings, API keys, cloud session and sync state
//   usage:    one record per billed AI response (token counts), indexed by local date
//   products: scanned packaged foods, keyed by barcode, with nutrients per 100 g / 100 ml
//   recipes:  the user's saved recipes: ingredients for the whole dish, and its finished weight
//   changes:  objects changed locally and not yet pushed to the central database
//
// While this device is linked to an account (setTracking(true)), every write to a synced
// store also records a pending change in the same transaction, so nothing is lost if the
// app closes before syncing. Writes that come *from* the server use the raw* functions,
// which do not record changes. API keys are never synced.

const DB_NAME = 'food-log';
const VERSION = 5;
let dbPromise;

// Synced kinds: which store holds them, which field is their id, and their change time.
export const KINDS = {
  entry:   { store: 'entries',  key: 'id',   stamp: o => o.updatedAt || o.createdAt },
  product: { store: 'products', key: 'code', stamp: o => o.updatedAt || o.createdAt },
  usage:   { store: 'usage',    key: 'id',   stamp: o => o.at },
  recipe:  { store: 'recipes',  key: 'id',   stamp: o => o.updatedAt || o.createdAt },
};

let tracking = false;
let onChange = null;
export function setTracking(on) { tracking = !!on; }
export function setOnChange(fn) { onChange = fn; }

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('entries')) {
          const s = db.createObjectStore('entries', { keyPath: 'id' });
          s.createIndex('date', 'date');
        }
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('usage')) {
          const u = db.createObjectStore('usage', { keyPath: 'id' });
          u.createIndex('date', 'date');
        }
        if (!db.objectStoreNames.contains('products')) db.createObjectStore('products', { keyPath: 'code' });
        if (!db.objectStoreNames.contains('changes')) db.createObjectStore('changes', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('recipes')) db.createObjectStore('recipes', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

// Runs fn(transaction) over `stores`; resolves with the result of the request fn returns.
function tx(stores, mode, fn) {
  return open().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    const req = fn(t);
    let result;
    if (req && 'onsuccess' in req) req.onsuccess = () => { result = req.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}
const run = (store, mode, fn) => tx(store, mode, t => fn(t.objectStore(store)));

function mark(t, kind, id) {
  t.objectStore('changes').put({ key: `${kind}:${id}`, kind, id: String(id), at: new Date().toISOString() });
}

// A write to a synced store, plus its pending changes when tracking.
function write(kind, fn, ids) {
  const { store } = KINDS[kind];
  const stores = tracking ? [store, 'changes'] : [store];
  return tx(stores, 'readwrite', t => {
    const req = fn(t.objectStore(store));
    if (tracking) for (const id of ids) mark(t, kind, id);
    return req;
  }).then(r => { if (tracking && ids.length) onChange?.(); return r; });
}

// Clearing a synced store records a deletion for every object in it.
async function clearAll(kind) {
  const { store } = KINDS[kind];
  const ids = tracking ? await run(store, 'readonly', s => s.getAllKeys()) : [];
  return write(kind, s => s.clear(), ids);
}

export const db = {
  putEntry: e => write('entry', s => s.put(e), [e.id]),
  deleteEntry: id => write('entry', s => s.delete(id), [id]),
  getEntry: id => run('entries', 'readonly', s => s.get(id)),
  entriesBetween: (from, to) => run('entries', 'readonly', s => s.index('date').getAll(IDBKeyRange.bound(from, to))),
  allEntries: () => run('entries', 'readonly', s => s.getAll()),
  clearEntries: () => clearAll('entry'),
  addUsage: u => write('usage', s => s.put(u), [u.id]),
  allUsage: () => run('usage', 'readonly', s => s.getAll()),
  clearUsage: () => clearAll('usage'),
  getProduct: code => run('products', 'readonly', s => s.get(code)),
  putProduct: p => write('product', s => s.put(p), [p.code]),
  deleteProduct: code => write('product', s => s.delete(code), [code]),
  allProducts: () => run('products', 'readonly', s => s.getAll()),
  getRecipe: id => run('recipes', 'readonly', s => s.get(id)),
  putRecipe: r => write('recipe', s => s.put(r), [r.id]),
  deleteRecipe: id => write('recipe', s => s.delete(id), [id]),
  allRecipes: () => run('recipes', 'readonly', s => s.getAll()),
  get: key => run('kv', 'readonly', s => s.get(key)),
  set: (key, value) => run('kv', 'readwrite', s => s.put(value, key)),

  // Settings sync as one object; the time of the last local change is kept beside it.
  putSettings: settings => tx(tracking ? ['kv', 'changes'] : ['kv'], 'readwrite', t => {
    const kv = t.objectStore('kv');
    kv.put(settings, 'settings');
    kv.put(new Date().toISOString(), 'settingsUpdatedAt');
    if (tracking) mark(t, 'settings', 'settings');
  }).then(() => { if (tracking) onChange?.(); }),

  // ---- for the sync engine (no change tracking) ----
  pendingChanges: () => run('changes', 'readonly', s => s.getAll()),
  // Drop a pushed change, unless the object changed again while the push was in flight.
  clearChange: (key, at) => tx(['changes'], 'readwrite', t => {
    const s = t.objectStore('changes');
    const req = s.get(key);
    req.onsuccess = () => { if (req.result && req.result.at === at) s.delete(key); };
  }),
  dropChange: key => run('changes', 'readwrite', s => s.delete(key)),
  rawGet: (kind, id) => run(KINDS[kind].store, 'readonly', s => s.get(id)),
  rawPut: (kind, obj) => run(KINDS[kind].store, 'readwrite', s => s.put(obj)),
  rawDelete: (kind, id) => run(KINDS[kind].store, 'readwrite', s => s.delete(id)),
  rawSetSettings: (settings, updatedAt) => tx(['kv'], 'readwrite', t => {
    t.objectStore('kv').put(settings, 'settings');
    t.objectStore('kv').put(updatedAt, 'settingsUpdatedAt');
  }),
  // Queue every local entry, product, recipe and usage record for upload (first link of a
  // device to an account). Settings are handled separately: see the first-link check in cloud.js.
  markAll: () => tx([...Object.values(KINDS).map(k => k.store), 'changes'], 'readwrite', t => {
    for (const [kind, { store }] of Object.entries(KINDS)) {
      const req = t.objectStore(store).getAllKeys();
      req.onsuccess = () => { for (const id of req.result) mark(t, kind, id); };
    }
  }),
  markSettings: () => tx(['changes'], 'readwrite', t => mark(t, 'settings', 'settings')),
  // Remove the synced data from this device (signing out with "remove data", or before a
  // different account signs in). API keys stay.
  wipeSynced: () => tx([...Object.values(KINDS).map(k => k.store), 'changes', 'kv'], 'readwrite', t => {
    for (const s of [...Object.values(KINDS).map(k => k.store), 'changes']) t.objectStore(s).clear();
    t.objectStore('kv').delete('settings');
    t.objectStore('kv').delete('settingsUpdatedAt');
  }),
};

// Ask the browser not to evict our data under storage pressure.
export async function requestPersistence() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) return await navigator.storage.persist();
    return navigator.storage?.persisted ? await navigator.storage.persisted() : false;
  } catch { return false; }
}
