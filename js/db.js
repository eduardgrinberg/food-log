// Tiny IndexedDB wrapper. Four stores:
//   entries:  one logged meal/snack each, indexed by local date (YYYY-MM-DD)
//   kv:       settings and API keys
//   usage:    one record per billed AI response (token counts), indexed by local date
//   products: scanned packaged foods, keyed by barcode, with nutrients per 100 g / 100 ml

const DB_NAME = 'food-log';
const VERSION = 3;
let dbPromise;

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
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function run(store, mode, fn) {
  return open().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    let result;
    if (req) req.onsuccess = () => { result = req.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

export const db = {
  putEntry: e => run('entries', 'readwrite', s => s.put(e)),
  deleteEntry: id => run('entries', 'readwrite', s => s.delete(id)),
  getEntry: id => run('entries', 'readonly', s => s.get(id)),
  entriesBetween: (from, to) => run('entries', 'readonly', s => s.index('date').getAll(IDBKeyRange.bound(from, to))),
  allEntries: () => run('entries', 'readonly', s => s.getAll()),
  clearEntries: () => run('entries', 'readwrite', s => s.clear()),
  addUsage: u => run('usage', 'readwrite', s => s.put(u)),
  allUsage: () => run('usage', 'readonly', s => s.getAll()),
  clearUsage: () => run('usage', 'readwrite', s => s.clear()),
  getProduct: code => run('products', 'readonly', s => s.get(code)),
  putProduct: p => run('products', 'readwrite', s => s.put(p)),
  deleteProduct: code => run('products', 'readwrite', s => s.delete(code)),
  allProducts: () => run('products', 'readonly', s => s.getAll()),
  clearProducts: () => run('products', 'readwrite', s => s.clear()),
  get: key => run('kv', 'readonly', s => s.get(key)),
  set: (key, value) => run('kv', 'readwrite', s => s.put(value, key)),
};

// Ask the browser not to evict our data under storage pressure.
export async function requestPersistence() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) return await navigator.storage.persist();
    return navigator.storage?.persisted ? await navigator.storage.persisted() : false;
  } catch { return false; }
}
