// Accounts and sync with the central database (Supabase), over plain fetch.
//
// - Sign-in: a 6-digit code emailed by Supabase Auth, typed into the app. (A link would open
//   in Safari on iPhone, whose storage is separate from the installed app.)
// - Sync: push local pending changes, then pull everything changed on the server since the
//   last pull. Per object, the newest `updated_at` wins, on the server (push_records) and here.
// - A device belongs to one account at a time. Before a different account signs in, the
//   previous account's data must be removed from the device.
// - Storage is either on this device only (not linked) or in the cloud (linked to an
//   account, with a full copy kept on the device for offline use). Switching to the cloud
//   uploads everything on the device; switching back (moveToDevice) downloads everything,
//   checks it arrived, then deletes the account and its data from the server.
// - Shared products: label reads that users contributed, readable without an account.
//
// API keys are never sent here.

import { CLOUD } from './config.js';
import { db, KINDS, setTracking } from './db.js';

const PULL_OVERLAP = 50;   // re-read a few sequence numbers back; applying twice is harmless
const PAGE = 1000;
const PUSH_BATCH = 200;

function config() {
  // Local development can point at a local stack: localStorage.foodLogCloud = '{"url":..,"key":..}'
  if (['127.0.0.1', 'localhost'].includes(location.hostname)) {
    try { const o = JSON.parse(localStorage.getItem('foodLogCloud') || 'null'); if (o?.url) return o; } catch { /* ignore */ }
  }
  return CLOUD;
}

export function cloudEnabled() { return !!config().url; }

class CloudError extends Error {
  constructor(msg, status) { super(msg); this.status = status; }
}

async function request(path, { method = 'GET', body, token, headers = {} } = {}) {
  const { url, key } = config();
  let res;
  try {
    res = await fetch(url.replace(/\/$/, '') + path, {
      method,
      headers: { apikey: key, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new CloudError('Could not reach the sync server. Check your connection.', 0);
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) {
    const msg = json?.msg || json?.message || json?.error_description || json?.error || `HTTP ${res.status}`;
    throw new CloudError(msg, res.status);
  }
  return json;
}

// ---------------------------------------------------------------- session

const now = () => Math.floor(Date.now() / 1000);

function toSession(r) {
  return {
    access_token: r.access_token,
    refresh_token: r.refresh_token,
    expires_at: r.expires_at || now() + (r.expires_in || 3600),
    user: { id: r.user.id, email: r.user.email },
  };
}

let refreshing = null;
async function session() {
  const s = await db.get('cloudSession');
  if (!s) return null;
  if (s.expires_at - 60 > now()) return s;
  if (!refreshing) {
    refreshing = request('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: s.refresh_token } })
      .then(async r => { const ns = toSession(r); await db.set('cloudSession', ns); return ns; })
      .catch(async err => {
        // The refresh token was rejected: the session is over (signed out elsewhere, account
        // deleted, or unused for too long). Keep the data on the device; ask to sign in again.
        if (err.status >= 400 && err.status < 500) { await db.set('cloudSession', null); throw new CloudError('Signed out. Sign in again to keep syncing.', 401); }
        throw err;
      })
      .finally(() => { refreshing = null; });
  }
  return refreshing;
}

async function authed(path, opts = {}) {
  const s = await session();
  if (!s) throw new CloudError('Not signed in.', 401);
  return request(path, { ...opts, token: s.access_token });
}

export async function currentUser() {
  return (await db.get('cloudSession'))?.user || null;
}

// Who this device's synced data belongs to, if anyone: { userId, email, cursor, lastSyncAt, lastError }.
export async function syncState() {
  return (await db.get('cloudSync')) || null;
}

export async function sendCode(email) {
  await request('/auth/v1/otp', { method: 'POST', body: { email, create_user: true } });
}

// Returns { session, otherAccount } without adopting it. otherAccount is the email of a
// different account whose data is still on this device; the caller must ask before
// calling adoptSession(session, { wipe: true }).
export async function verifyCode(email, code) {
  const r = await request('/auth/v1/verify', { method: 'POST', body: { type: 'email', email, token: code.trim() } });
  const s = toSession(r);
  const st = await syncState();
  return { session: s, otherAccount: isOtherAccount(st, s.user) ? (st.email || 'another account') : null };
}

// Data on the device belongs to someone else. The same email counts as the same person even
// with a new user id (the account was deleted, for example by moving to this device, and
// created again).
function isOtherAccount(st, user) {
  if (!st?.userId || st.userId === user.id) return false;
  return (st.email || '').toLowerCase() !== (user.email || '').toLowerCase();
}

export async function adoptSession(s, { wipe = false } = {}) {
  const st = await syncState();
  if (isOtherAccount(st, s.user)) {
    if (!wipe) throw new CloudError('This device holds another account\'s data.', 409);
    await db.wipeSynced();
  }
  const firstLink = !st?.userId || st.userId !== s.user.id;
  await db.set('cloudSession', s);
  if (firstLink) {
    // Whatever is on the device now (possibly months of entries from before sync existed)
    // is uploaded to this account.
    await db.markAll();
    // Settings: the account's win on first link (this device's may be newer only because it
    // was just set up). settingsCheck uploads this device's settings if the account has none.
    await db.set('cloudSync', { userId: s.user.id, email: s.user.email, cursor: 0, lastSyncAt: null, lastError: null, settingsCheck: true });
  }
  setTracking(true);
}

// Sign this device out. The account and its data on the server are untouched.
// Without wipe, the device stays linked to the account while signed out: its copy still
// belongs to that account, so another person signing in here must remove it first, and
// changes made meanwhile upload when the same account signs in again.
// With wipe, the account's data is removed from the device and the device is unlinked.
export async function signOut({ wipe = false } = {}) {
  const s = await db.get('cloudSession');
  if (s) { try { await request('/auth/v1/logout', { method: 'POST', token: s.access_token, body: {} }); } catch { /* best effort */ } }
  await db.set('cloudSession', null);
  if (wipe) { await unlink(); await db.wipeSynced(); }
}

// Switch a signed-out device to on-device storage: its copy becomes this device's own data.
// The account and its data on the server stay as they are.
export async function stopSyncing() {
  await signOut({ wipe: false });
  await unlink();
}

async function unlink() {
  setTracking(false);
  await db.set('cloudSession', null);
  await db.set('cloudSync', null);
  for (const c of await db.pendingChanges()) await db.dropChange(c.key);
}

// Switch from the cloud to this device: download everything in the account, check that
// every object is now on the device, then delete the account and all its data from the
// server. Other devices on the account stop syncing and keep their own copies.
// onStep(text) reports progress. Nothing is deleted if any step before the deletion fails.
let moving = false;
export async function moveToDevice(onStep = () => {}) {
  const st = await syncState();
  if (!st?.userId) throw new CloudError('This device is not using the cloud.', 400);
  if (inFlight) await inFlight.catch(() => {});
  moving = true;
  let deleting = false;
  try {
    if (!(await session())) throw new CloudError('Sign in first, so your data can be downloaded.', 401);
    onStep('Downloading your data…');
    const { rows } = await pull({ full: true });
    onStep('Checking that everything arrived…');
    const pending = new Set((await db.pendingChanges()).map(c => c.key));
    let missing = 0;
    for (const row of rows) {
      if (row.deleted) continue;
      if (row.kind === 'settings') { if (!(await db.get('settings'))) missing++; continue; }
      if (!KINDS[row.kind]) continue;
      // Absent locally is fine only if this device deleted it after the server's version.
      if (!(await db.rawGet(row.kind, row.id)) && !pending.has(`${row.kind}:${row.id}`)) missing++;
    }
    if (missing) throw new CloudError(`${missing} item${missing === 1 ? '' : 's'} did not reach this device. Nothing was deleted; try again.`, 0);
    onStep('Deleting your data from the server…');
    deleting = true;
    await authed('/rest/v1/rpc/delete_my_account', { method: 'POST', body: {} });
    await unlink();
    return { downloaded: rows.filter(r => !r.deleted).length };
  } catch (err) {
    if (deleting) err.message += ' Everything is already on this device; try again to finish removing it from the server.';
    else if (!/Nothing was deleted/.test(err.message)) err.message += ' Nothing was deleted.';
    throw err;
  } finally {
    moving = false;
  }
}

// Called at startup: resume change tracking if this device is linked to an account.
export async function initCloud() {
  if (!cloudEnabled()) return false;
  const st = await syncState();
  setTracking(!!st?.userId);
  return !!st?.userId;
}

// ---------------------------------------------------------------- sync

function stampOf(kind, obj) {
  return kind === 'settings' ? null : KINDS[kind].stamp(obj);
}

async function localVersion(kind, id) {
  if (kind === 'settings') {
    const data = await db.get('settings');
    return data ? { data, updatedAt: (await db.get('settingsUpdatedAt')) || '1970-01-01T00:00:00Z' } : null;
  }
  const data = await db.rawGet(kind, id);
  return data ? { data, updatedAt: stampOf(kind, data) || '1970-01-01T00:00:00Z' } : null;
}

async function push() {
  const changes = await db.pendingChanges();
  let pushed = 0;
  for (let i = 0; i < changes.length; i += PUSH_BATCH) {
    const batch = changes.slice(i, i + PUSH_BATCH);
    const items = [];
    for (const ch of batch) {
      const local = await localVersion(ch.kind, ch.id);
      items.push(local
        ? { kind: ch.kind, id: ch.id, data: local.data, updated_at: new Date(local.updatedAt).toISOString(), deleted: false }
        : { kind: ch.kind, id: ch.id, data: {}, updated_at: ch.at, deleted: true });
    }
    await authed('/rest/v1/rpc/push_records', { method: 'POST', body: { items } });
    for (const ch of batch) await db.clearChange(ch.key, ch.at);
    pushed += items.length;
  }
  return pushed;
}

// Apply one server row unless the device holds a newer version that is still to be pushed.
async function apply(row, pending, changed, firstLink) {
  const kind = row.kind;
  if (kind === 'settings' && firstLink && !row.deleted) {
    const mine = await db.get('settings');
    await db.rawSetSettings(mine?.voice ? { ...row.data, voice: mine.voice } : row.data, row.updated_at);
    await db.dropChange('settings:settings');
    changed.add('settings');
    return;
  }
  if (kind !== 'settings' && !KINDS[kind]) return;
  const key = `${kind}:${row.id}`;
  const remoteAt = Date.parse(row.updated_at);
  const local = await localVersion(kind, row.id);
  const localAt = local ? Date.parse(local.updatedAt) : -Infinity;
  const pend = pending.get(key);
  if (pend) {
    const localChangeAt = local ? localAt : Date.parse(pend.at);
    if (localChangeAt > remoteAt) return;   // ours is newer; the next push sends it
    await db.dropChange(key);                // the server's is newer; forget ours
  } else if (local && localAt >= remoteAt) {
    return;                                  // already have it (usually our own echo)
  }
  if (row.deleted) {
    if (!local) return;
    if (kind === 'settings') return;         // settings are never deleted
    await db.rawDelete(kind, row.id);
  } else if (kind === 'settings') {
    // Voice settings name this device's voices and engine, so each device keeps its own.
    const mine = await db.get('settings');
    await db.rawSetSettings(mine?.voice ? { ...row.data, voice: mine.voice } : row.data, row.updated_at);
  } else {
    await db.rawPut(kind, row.data);
  }
  changed.add(kind);
}

// Pull changes since the last pull, or with full every row in the account (returned as rows).
async function pull({ full = false } = {}) {
  const st = await syncState();
  const firstLink = !!st?.settingsCheck;
  let sawSettings = false;
  let cursor = st?.cursor || 0;
  const changed = new Set();
  const all = [];
  let pulled = 0;
  const pending = new Map((await db.pendingChanges()).map(c => [c.key, c]));
  let from = full ? 0 : Math.max(0, cursor - PULL_OVERLAP);
  for (;;) {
    const rows = await authed(`/rest/v1/records?select=kind,id,data,updated_at,deleted,server_seq&server_seq=gt.${from}&order=server_seq.asc&limit=${PAGE}`);
    for (const row of rows) {
      if (row.kind === 'settings') sawSettings = true;
      await apply(row, pending, changed, firstLink);
      cursor = Math.max(cursor, row.server_seq);
      if (full) all.push(row);
    }
    pulled += rows.length;
    if (rows.length < PAGE) break;
    from = rows[rows.length - 1].server_seq;
  }
  return { pulled, changed, cursor, firstLink, sawSettings, rows: all };
}

let inFlight = null;
// Push, then pull. Returns { pushed, pulled, changed:Set<kind> }. One sync at a time.
export function syncNow() {
  if (!inFlight) {
    inFlight = (async () => {
      const st = await syncState();
      if (!st?.userId) throw new CloudError('Not signed in.', 401);
      if (moving) throw new CloudError('Moving your data to this device.', 409);
      try {
        let pushed = await push();
        const { pulled, changed, cursor, firstLink, sawSettings } = await pull();
        if (firstLink && !sawSettings && await db.get('settings')) { await db.markSettings(); pushed += await push(); }
        await db.set('cloudSync', { ...(await syncState()), cursor, lastSyncAt: new Date().toISOString(), lastError: null, settingsCheck: false });
        return { pushed, pulled, changed };
      } catch (err) {
        await db.set('cloudSync', { ...(await syncState()), lastError: err.message });
        throw err;
      }
    })().finally(() => { inFlight = null; });
  }
  return inFlight;
}

// ---------------------------------------------------------------- shared products

// A product another user read from a label, or null. Works without an account.
export async function sharedProduct(code) {
  if (!cloudEnabled()) return null;
  const rows = await request(`/rest/v1/shared_products?select=code,product,source,updated_at&code=eq.${encodeURIComponent(code)}`);
  const r = rows?.[0];
  return r ? { ...r.product, code: r.code, source: 'label', shared: true } : null;
}

// Offer a label read to everyone. Only nutrition facts and names go in, nothing about the
// user or their amounts. The first contribution for a barcode wins.
export async function contributeProduct(p) {
  if (!cloudEnabled() || !(await db.get('cloudSession'))) return false;
  const product = {
    name: p.name, brand: p.brand || null, unit: p.unit, packageSize: p.packageSize ?? null,
    servingSize: p.servingSize ?? null, per100: p.per100, notes: p.notes || '',
  };
  await authed('/rest/v1/shared_products', {
    method: 'POST', body: { code: p.code, product, source: 'label' },
    headers: { prefer: 'resolution=ignore-duplicates,return=minimal' },
  });
  return true;
}
