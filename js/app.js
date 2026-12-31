import { db, requestPersistence, setOnChange } from './db.js';
import {
  cloudEnabled, initCloud, currentUser, syncState, sendCode, verifyCode, adoptSession, signOut, stopSyncing, moveToDevice,
  syncNow, sharedProduct, contributeProduct,
} from './cloud.js';
import {
  CATALOG, normalizeSettings, allNutrients, trackedNutrients, sumNutrient, sumAll, scaleItem,
  fmt, goalStatus, slugify, MACRO_IDS,
} from './nutrients.js';
import { runTurn, mockTurn, readLabel, mockReadLabel, PROVIDERS } from './ai.js';
import { dishGrams, ingredientGrams, nutrientsFor, expandRecipe, recipeLines, resolveRecipes, recipeRef, lastGrams } from './recipes.js';
import { lookupOpenFoodFacts, hasNutrition, itemFromProduct, reattachScanned, validBarcode } from './products.js';
import { startScanner, cameraSupported, photoForAI, photoThumb } from './scan.js';
import { priceFor, costOf, fmtUSD, fmtTokens } from './pricing.js';
import {
  voiceSupport, createRecognizer, resolveLang, speak, cancelSpeech, unlockSpeech, langForText, voicesFor, voiceCommand,
} from './voice.js';
import {
  isoDate, addDays, prettyDate, parseDate, localTimestamp, timeZone, entryItems, dailyTotals,
  rangeSummary, topFoods, mealSplit, historyLines, dayLogLines, toCSV, daysBetween,
} from './stats.js';

const APP_VERSION = '1.17.0';
const MOCK = new URLSearchParams(location.search).has('mock');

// ---------------------------------------------------------------- state

const state = {
  view: 'diary',
  date: isoDate(),
  settings: null,
  keys: {},
  chat: null,
  summary: { preset: '7', from: addDays(isoDate(), -6), to: isoDate(), metric: 'calories' },
  expanded: new Set(),
  settingsTab: null,
  recipeQuery: '',
  focusId: null,      // id of an input to focus after the next render
  // Voice: `on` = hands-free conversation mode; phase drives the UI.
  voice: { on: false, phase: 'idle', interim: '', hint: '', rec: null, stream: null, session: 0 },
};

// Two conversations can be open at once: a meal on the Log screen and a recipe in the recipe
// editor. state.chat is the one on screen: the recipe on the recipe editor, otherwise the meal.
const chats = { log: null, recipe: null };
const isChatView = v => v === 'add' || v === 'recipe';
Object.defineProperty(state, 'chat', {
  get: () => chats[state.view === 'recipe' ? 'recipe' : 'log'],
  set: c => { chats[state.view === 'recipe' ? 'recipe' : 'log'] = c; },
});

function newChat(overrides = {}) {
  return {
    mode: 'log',        // 'log': a meal to log; 'recipe': a recipe to save
    turns: [],          // [{role, content, raw?, provider?, turn?}]
    pending: false,
    error: null,
    proposal: null,     // {items:[{base, factor}], meal, time, assumptions, dirty}
    answers: {},        // question index -> selected option (multi-question rounds)
    date: state.date,
    time: nowHHMM(),
    editingId: null,
    editingEntry: null,
    draft: '',
    photo: null,        // meal photo waiting to be sent: {base64, mediaType, url, thumb}
    thumb: null,        // thumbnail kept with the entry: the first photo sent in this chat
    title: '',          // the entry's name: the AI's suggestion, or what the user typed
    titleEdited: false, // the user typed a name; AI suggestions no longer replace it
    showAll: false,
    usage: { requests: 0, input: 0, output: 0, cost: 0, unpriced: 0, models: [] },
    ...overrides,
  };
}

function nowHHMM() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// ---------------------------------------------------------------- DOM helpers

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'open') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, kids);
  return el;
}
function append(el, kids) {
  for (const c of kids.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const SVGNS = 'http://www.w3.org/2000/svg';
function s(tag, attrs, ...kids) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v !== null && v !== undefined) el.setAttribute(k, v);
  for (const c of kids.flat()) if (c) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

// action: optional {label, fn}, shown as a button (e.g. Undo); such toasts stay up longer.
function toast(msg, kind = '', action = null) {
  document.querySelectorAll('.toast').forEach(el => el.remove()); // newest message wins; never stack
  let gone = false;
  const dismiss = () => { if (gone) return; gone = true; t.classList.remove('show'); setTimeout(() => t.remove(), 300); };
  const t = h('div', { class: `toast ${kind} ${action ? 'has-action' : ''}`, role: 'status' }, h('span', null, msg),
    action ? h('button', { class: 'toast-action', onclick: () => { dismiss(); action.fn(); } }, action.label) : null);
  document.body.append(t);
  setTimeout(() => t.classList.add('show'), 10);
  setTimeout(dismiss, action ? 6000 : 2600);
}

const STATUS_TEXT = { good: '✓ on goal', warn: '≈ close', over: '▲ over', under: '▼ under' };

function progressBar(value, goal, goalType) {
  const st = goalStatus(value, goal, goalType);
  const pct = goal && value !== null ? Math.min(value / goal, 1) * 100 : 0;
  return h('div', { class: `bar ${st || ''}`, role: 'presentation' },
    h('div', { class: 'bar-fill', style: { width: `${pct}%` } }),
    goalType === 'target' ? h('div', { class: 'bar-tick', style: { left: '100%' } }) : null);
}

function goalLabel(n) {
  if (!n.goal || n.goalType === 'none') return '';
  const sym = { max: '≤', min: '≥', target: '≈' }[n.goalType] || '';
  return `${sym} ${fmt(n.goal, n.unit)} ${n.unit}`;
}

function partialMark(sum) {
  // Some items had no value for this nutrient: show the total as a lower bound.
  return sum.value !== null && sum.known < sum.total
    ? h('span', { class: 'partial', title: `${sum.total - sum.known} of ${sum.total} items had no value` }, '+')
    : null;
}

// ---------------------------------------------------------------- persistence

async function saveSettings() { await db.putSettings(state.settings); }
async function saveKeys() { await db.set('keys', state.keys); }

function usageCost(u) { return costOf(u, priceFor(u.model, state.settings.priceOverrides)); }

// Store one billed response. Cost is derived from tokens at display time, so fixing a
// price in Settings re-prices history too.
async function recordUsage(u, purpose) {
  const rec = {
    id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    at: localTimestamp(), date: isoDate(), purpose,
    provider: u.provider, model: u.model,
    input: u.input, output: u.output, cacheRead: u.cacheRead || 0, cacheWrite: u.cacheWrite || 0,
    ...(u.seconds !== undefined ? { seconds: u.seconds } : {}),
  };
  try { await db.addUsage(rec); } catch { /* never let accounting break logging */ }
  return rec;
}

// ---------------------------------------------------------------- routing

const VIEWS = { diary: renderDiary, add: renderAdd, recipes: renderRecipes, recipe: renderAdd, summary: renderSummary, settings: renderSettings };

function go(view) {
  if (view !== state.view && state.voice.on) stopVoice();
  const hash = view === 'settings' && state.settingsTab ? `#settings/${state.settingsTab}` : `#${view}`;
  if (location.hash !== hash) history.pushState(null, '', hash);
  state.view = view;
  render();
}
// Hash routes: #diary, #add, #recipes, #recipe, #summary, #settings[/goals|ai|cost|data]
function applyHash() {
  const [v, sub] = location.hash.slice(1).split('/');
  state.view = VIEWS[v] ? v : 'diary';
  if (v === 'settings' && sub) state.settingsTab = sub;
}
window.addEventListener('popstate', () => { const was = state.view; closeScanner(); closeSheet(); applyHash(); if (state.view !== was && state.voice.on) stopVoice(); render(); });

let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  const tab = state.view === 'recipe' ? 'recipes' : state.view;
  document.querySelectorAll('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.view === tab));
  const node = await VIEWS[state.view]();
  if (seq !== renderSeq) return; // a newer render started meanwhile
  const main = document.getElementById('main');
  main.replaceChildren(node);
  if (isChatView(state.view)) scrollChatToEnd();
  if (state.focusId) {
    const el = document.getElementById(state.focusId);
    state.focusId = null;
    if (el) { el.focus(); el.select?.(); }
  }
}

function topbar(title, ...right) {
  return h('header', { class: 'topbar' }, h('h1', null, title), h('div', { class: 'topbar-actions' }, right));
}

// ---------------------------------------------------------------- Diary

async function renderDiary() {
  const entries = (await db.entriesBetween(state.date, state.date))
    .sort((a, b) => (a.loggedAt || '').localeCompare(b.loggedAt || ''));
  const tracked = trackedNutrients(state.settings);
  const items = entryItems(entries);
  const totals = sumAll(items, tracked.map(n => n.id));

  const dateInput = h('input', {
    type: 'date', class: 'date-input', value: state.date, 'aria-label': 'Choose date',
    onchange: e => { if (e.target.value) { state.date = e.target.value; render(); } },
  });

  const nav = h('div', { class: 'datenav' },
    h('button', { class: 'icon-btn', 'aria-label': 'Previous day', onclick: () => { state.date = addDays(state.date, -1); render(); } }, '‹'),
    h('label', { class: 'date-label' }, h('span', null, prettyDate(state.date)), dateInput),
    h('button', { class: 'icon-btn', 'aria-label': 'Next day', onclick: () => { state.date = addDays(state.date, 1); render(); } }, '›'));

  const cal = tracked.find(n => n.id === 'calories');
  const macros = tracked.filter(n => MACRO_IDS.includes(n.id));
  const others = tracked.filter(n => n.id !== 'calories' && !MACRO_IDS.includes(n.id));

  let hero = null;
  if (cal) {
    const v = totals.calories;
    const remaining = cal.goal && v.value !== null ? cal.goal - v.value : null;
    const st = goalStatus(v.value, cal.goal, cal.goalType);
    hero = h('section', { class: 'card hero' },
      h('div', { class: 'hero-row' },
        h('button', { class: 'tappable', 'aria-label': 'Calories by food', onclick: () => showBreakdown(cal, entries) },
          h('div', { class: 'hero-num' }, fmt(v.value ?? 0, 'kcal'), partialMark(v)),
          h('div', { class: 'muted' }, `kcal eaten${cal.goal ? ` of ${fmt(cal.goal, 'kcal')}` : ''}`)),
        remaining !== null ? h('div', { class: 'hero-side' },
          h('div', { class: 'hero-num small' }, fmt(Math.abs(remaining), 'kcal')),
          h('div', { class: 'muted' }, remaining >= 0 ? 'kcal left' : 'kcal over')) : null),
      progressBar(v.value, cal.goal, cal.goalType),
      st ? h('div', { class: `status-text ${st}` }, STATUS_TEXT[st]) : null,
      macros.length ? h('div', { class: 'macro-grid' }, macros.map(n => {
        const t = totals[n.id];
        return h('button', { class: 'macro tappable', 'aria-label': `${n.label} by food`, onclick: () => showBreakdown(n, entries) },
          h('div', { class: 'macro-label' }, n.label),
          h('div', { class: 'macro-val' }, fmt(t.value ?? 0, n.unit), partialMark(t), h('span', { class: 'muted' }, n.goal ? ` / ${fmt(n.goal, n.unit)}${n.unit}` : n.unit)),
          progressBar(t.value, n.goal, n.goalType));
      })) : null);
  }

  const otherCard = others.length ? h('section', { class: 'card' },
    h('h2', null, 'Nutrients'),
    h('div', { class: 'nutrient-list' }, others.map(n => {
      const t = totals[n.id];
      const st = goalStatus(t.value, n.goal, n.goalType);
      return h('button', { class: 'nutrient-row tappable', 'aria-label': `${n.label} by food`, onclick: () => showBreakdown(n, entries) },
        h('div', { class: 'nr-head' },
          h('span', null, n.label),
          h('span', { class: 'nr-val' }, `${fmt(t.value, n.unit)} ${n.unit}`, partialMark(t),
            h('span', { class: 'muted' }, n.goal && n.goalType !== 'none' ? `  ${goalLabel(n)}` : ''),
            st ? h('span', { class: `status-dot ${st}`, title: STATUS_TEXT[st], 'aria-label': STATUS_TEXT[st] }, STATUS_TEXT[st].split(' ')[0]) : null)),
        n.goal && n.goalType !== 'none' ? progressBar(t.value, n.goal, n.goalType) : null);
    }))) : null;

  // Entries grouped by meal, in the configured meal order.
  const meals = state.settings.meals;
  const groups = new Map();
  for (const e of entries) {
    const k = e.meal && meals.includes(e.meal) ? e.meal : (e.meal || 'Other');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  const groupOrder = [...meals.filter(m => groups.has(m)), ...[...groups.keys()].filter(k => !meals.includes(k))];

  const list = entries.length
    ? groupOrder.map(meal => {
      const es = groups.get(meal);
      const kcal = sumNutrient(entryItems(es), 'calories').value;
      return h('section', { class: 'meal-group' },
        h('div', { class: 'meal-head' }, h('h2', null, meal), h('span', { class: 'muted' }, kcal !== null ? `${fmt(kcal, 'kcal')} kcal` : '')),
        es.map(e => entryCard(e, tracked)));
    })
    : h('div', { class: 'empty' },
      h('p', null, 'Nothing logged for this day.'),
      h('button', { class: 'btn primary', onclick: () => startAdd() }, 'Log food'));

  return h('div', { class: 'view diary' },
    topbar('Diary'),
    nav, hero, otherCard, list,
    h('button', { class: 'fab', 'aria-label': 'Log food', onclick: () => startAdd() }, '+'));
}

// Which foods made up a day's total of one nutrient. Items with the same name are combined;
// items with no value for the nutrient are listed separately, never counted as zero.
function showBreakdown(n, entries) {
  const groups = new Map();
  const unknown = [];
  for (const e of entries) {
    for (const it of e.items || []) {
      const v = it.nutrients?.[n.id];
      if (typeof v !== 'number') { unknown.push(it.name); continue; }
      const k = it.name.trim().toLowerCase();
      const g = groups.get(k) || { name: it.name, value: 0, times: 0, grams: 0, meals: new Set() };
      g.value += v; g.times++; g.grams += it.grams || 0;
      if (e.meal) g.meals.add(e.meal);
      groups.set(k, g);
    }
  }
  const rows = [...groups.values()].sort((a, b) => b.value - a.value);
  const total = rows.reduce((t, g) => t + g.value, 0);
  const max = rows[0]?.value || 0;
  const goal = n.goal && n.goalType !== 'none' ? ` · ${goalLabel(n)}` : '';
  const body = rows.length
    ? h('div', { class: 'breakdown' }, rows.map(g => h('div', { class: 'bd-row' },
      h('div', { class: 'bd-main' },
        h('div', { class: 'bd-name' }, g.name),
        h('div', { class: 'muted small' }, [g.times > 1 ? `${g.times}×` : null, [...g.meals].join(', ') || null, g.grams ? `${Math.round(g.grams)} g` : null].filter(Boolean).join(' · ')),
        h('div', { class: 'bd-bar' }, h('div', { style: { width: `${max ? (g.value / max) * 100 : 0}%` } }))),
      h('div', { class: 'bd-val' }, `${fmt(g.value, n.unit)} ${n.unit}`, h('div', { class: 'muted small' }, total ? `${Math.round((g.value / total) * 100)}%` : '')))))
    : h('p', { class: 'muted' }, `No food logged this day has a value for ${n.label.toLowerCase()}.`);
  const missing = unknown.length
    ? h('p', { class: 'muted small' }, `No value for ${unknown.length === 1 ? '1 item' : `${unknown.length} items`}, so the total may be higher: ${[...new Set(unknown)].join(', ')}.`)
    : null;
  infoSheet(`${n.label} by food`, [
    h('p', { class: 'bd-total' }, h('b', null, `${fmt(total, n.unit)} ${n.unit}`), h('span', { class: 'muted' }, ` · ${prettyDate(state.date)}${goal}`)),
    body, missing]);
}

function entryCard(e, tracked) {
  const kcal = sumNutrient(e.items, 'calories');
  const open = state.expanded.has(e.id);
  const time = e.time || (e.loggedAt || '').slice(11, 16);
  const shown = tracked.slice(0, 8);
  return h('article', { class: 'entry' },
    h('button', {
      class: 'entry-head', 'aria-expanded': String(open),
      onclick: () => { open ? state.expanded.delete(e.id) : state.expanded.add(e.id); render(); },
    },
      e.photo ? h('img', { class: 'entry-thumb', src: e.photo, alt: '' }) : null,
      h('div', { class: 'entry-main' },
        h('div', { class: 'entry-title' }, e.title || e.items.map(i => i.name).join(', ')),
        h('div', { class: 'muted small' }, `${time} · ${e.items.length} item${e.items.length === 1 ? '' : 's'}`)),
      h('div', { class: 'entry-kcal' }, kcal.value !== null ? fmt(kcal.value, 'kcal') : '–', h('span', { class: 'muted small' }, ' kcal'))),
    open ? h('div', { class: 'entry-body' },
      e.text ? h('p', { class: 'entry-text' }, `“${e.text}”`) : null,
      h('div', { class: 'table-wrap' }, h('table', { class: 'ntable' },
        h('thead', null, h('tr', null, h('th', { class: 'sticky' }, 'Item'), shown.map(n => h('th', null, n.label, h('div', { class: 'unit' }, n.unit))))),
        h('tbody', null, e.items.map(it => h('tr', null,
          h('td', { class: 'sticky' }, h('div', null, it.name), h('div', { class: 'muted small' }, amountText(it))),
          shown.map(n => h('td', null, fmt(it.nutrients?.[n.id], n.unit)))))))),
      e.assumptions?.length ? h('ul', { class: 'assumptions' }, e.assumptions.map(a => h('li', null, a))) : null,
      e.ai?.requests ? h('p', { class: 'muted small' }, `AI cost ${chatCostText(e.ai)} · ${e.ai.requests} request${e.ai.requests === 1 ? '' : 's'} · ${e.ai.models.join(', ')}`) : null,
      h('div', { class: 'entry-actions' },
        h('button', { class: 'btn small', onclick: () => editEntry(e) }, 'Edit'),
        h('button', { class: 'btn small', onclick: () => relog(e) }, e.date === isoDate() ? 'Log again' : 'Log again today'),
        h('button', { class: 'btn small danger', onclick: () => deleteEntry(e) }, 'Delete'))) : null);
}

async function deleteEntry(e) {
  if (!confirm(`Delete “${e.title || e.items.map(i => i.name).join(', ')}”?`)) return;
  await db.deleteEntry(e.id);
  toast('Deleted');
  render();
}

function relog(e) {
  state.chat = newChat({ date: isoDate(), time: nowHHMM() });
  state.chat.proposal = proposalFrom(e.items, e.meal, e.assumptions);
  state.chat.sourceText = e.text;
  state.chat.title = e.title;
  state.chat.thumb = e.photo || null;
  go('add');
}

function editEntry(e) {
  state.chat = newChat({ date: e.date, time: e.time || (e.loggedAt || '').slice(11, 16) || nowHHMM(), editingId: e.id, editingEntry: e });
  state.chat.proposal = proposalFrom(e.items, e.meal, e.assumptions);
  state.chat.sourceText = e.text;
  state.chat.title = e.title;
  state.chat.thumb = e.photo || null;
  go('add');
}

function startAdd() {
  if (!state.chat || state.chat.editingId || (!state.chat.turns.length && !state.chat.proposal)) state.chat = newChat();
  state.chat.date = state.chat.turns.length ? state.chat.date : state.date;
  go('add');
}

// ---------------------------------------------------------------- Add (AI chat)

function proposalFrom(items, meal, assumptions) {
  return {
    items: items.map(it => ({ base: structuredClone(it), factor: 1 })),
    meal: meal || null,
    assumptions: assumptions || [],
    dirty: false,
  };
}

// Every item is a quantity of one unit and is edited one unit at a time. AI items are by weight (g, or
// ml for drinks: ai.js converts any count to grams); recipe portions are grams; scanned products and
// entries logged before units existed are read from their amount ("150 g", "2 large eggs"). Older
// entries may still carry a count unit ("2" × "large egg") and keep it when edited. Standard
// units are normalized: kg and litres become g and ml. An item with no readable quantity keeps a
// portion multiplier. [canonical unit, how many of it one of the matched unit is, the matched unit].
const UNITS = [
  ['g', 1, /^(?:g|gr|grams?|г|гр|грамм?|גרם|ג['׳]?)$/i],
  ['g', 1000, /^(?:kg|kilos?|kilograms?|кг|קילו|ק["״]ג)$/i],
  ['ml', 1, /^(?:ml|millilit(?:er|re)s?|мл|מ["״]?ל)$/i],
  ['ml', 10, /^cl$/i],
  ['ml', 100, /^dl$/i],
  ['ml', 1000, /^(?:l|lit(?:er|re)s?|л|литр(?:а|ов)?|ליטר(?:ים)?)$/i],
  ['fl oz', 1, /^(?:fl\.?\s*oz|fluid\s+ounces?)$/i],
  ['oz', 1, /^(?:oz|ounces?)$/i],
  ['lb', 1, /^(?:lbs?|pounds?)$/i],
  ['cup', 1, /^(?:cups?|כוס(?:ות)?|стакан(?:а|ов)?)$/i],
  ['tbsp', 1, /^(?:tbsp|tbs|tablespoons?|כף|כפות|ст\.?\s*л\.?)$/i],
  ['tsp', 1, /^(?:tsp|teaspoons?|כפית|כפיות|ч\.?\s*л\.?)$/i],
];

// A standard unit as { qty, unit, plural }, or a free unit ("large egg") as given.
function unitMeasure(qty, unit, plural) {
  const u = UNITS.find(([, , re]) => re.test(unit.replace(/\.$/, '').trim()));
  return u ? { qty: qty * u[1], unit: u[0], plural: u[0] === 'cup' ? 'cups' : u[0] }
    : { qty, unit, plural: plural || unit };
}

// { qty, unit, plural } for the item, else null (it is edited by a multiplier).
function measure(it) {
  if (it.source === 'recipe' && it.grams > 0) return { qty: it.grams, unit: 'g', plural: 'g' };
  if (it.quantity > 0 && it.unit) return unitMeasure(it.quantity, it.unit, it.unitPlural);
  const m = String(it.amount || '').trim().match(/^(\d+\/\d+|\d+(?:[.,]\d+)?)\s*(\S.*)$/);
  if (!m) return null;
  const [a, b] = m[1].split('/');
  const n = b ? Number(a) / Number(b) : Number(m[1].replace(',', '.'));
  if (!(n > 0)) return null;
  const um = unitMeasure(n, m[2]);
  // A free unit read from an old amount must be plain words: not "piece (~150 g)" or "g ×1.5".
  if (!UNITS.some(([u]) => u === um.unit) && /[\d×(~]/.test(m[2])) return null;
  return um;
}

// An item's amount with its weight, unless the amount already is the weight ("300 g").
function amountText(it) {
  const isWeight = /^[\d.,]+\s*(?:g|ml)$/.test(String(it.amount || '').trim());
  return [it.amount, it.grams && !isWeight ? `${Math.round(it.grams)} g` : null].filter(Boolean).join(' · ');
}
const roundQty = (q, unit) => { const k = unit === 'g' || unit === 'ml' ? 10 : 100; return Math.round(q * k) / k; };
const unitWord = (q, m) => (roundQty(q, m.unit) === 1 ? m.unit : m.plural);
const measureText = (q, m) => `${roundQty(q, m.unit)} ${unitWord(q, m)}`;

function finalItems(p) {
  return p.items.map(({ base, factor }) => {
    const it = factor === 1 ? structuredClone(base) : scaleItem(base, factor);
    const m = measure(base);
    if (m) {
      const q = m.qty * factor;
      Object.assign(it, { quantity: roundQty(q, m.unit), unit: m.unit, unitPlural: m.plural });
      // Keep the AI's own words ("2 large eggs") until the quantity changes.
      if (factor !== 1 || base.source === 'recipe' || !it.amount) it.amount = measureText(q, m);
    } else if (factor !== 1) it.amount = `${it.amount} ×${factor}`;
    return it;
  });
}

async function renderAdd() {
  if (!state.chat) state.chat = newChat(state.view === 'recipe' ? { mode: 'recipe' } : {});
  const c = state.chat;
  const isRecipe = c.mode === 'recipe';
  const fresh = !c.turns.length && !c.proposal;
  const recent = fresh && !isRecipe ? await recentEntries() : [];
  const recipes = fresh && !isRecipe ? await quickRecipes() : [];

  const vs = state.voice;
  const head = topbar(isRecipe ? (c.editingId ? 'Edit recipe' : 'New recipe') : c.editingId ? 'Edit entry' : 'Log food',
    h('button', { class: `btn small ${vs.on ? 'primary' : ''} voice-toggle`, 'aria-pressed': String(vs.on), onclick: toggleVoice }, micIcon(), vs.on ? ' Voice on' : ' Voice'),
    c.editingId
      ? h('button', {
        class: 'btn small', onclick: () => {
          if ((c.turns.length || c.proposal?.dirty) && !confirm(`Discard your changes to this ${isRecipe ? 'recipe' : 'entry'}?`)) return;
          if (vs.on) stopVoice();
          state.chat = newChat({ mode: c.mode }); go(isRecipe ? 'recipes' : 'diary');
        },
      }, 'Cancel')
      : (c.turns.length || c.proposal || c.draft || c.photo) ? h('button', { class: 'btn small clear-chat', 'aria-label': 'Clear chat', onclick: clearChat }, trashIcon(), ' Clear') : null);

  const when = isRecipe ? null : h('div', { class: 'when' },
    h('label', null, 'Date ', h('input', { type: 'date', value: c.date, onchange: e => { c.date = e.target.value || c.date; } })),
    h('label', null, 'Time ', h('input', { type: 'time', value: c.time, onchange: e => { c.time = e.target.value || c.time; } })));

  const thread = h('div', { class: 'thread', id: 'thread' });

  if (fresh && isRecipe) {
    thread.append(h('div', { class: 'hint' },
      h('p', null, 'Describe the recipe in your own words: the ingredients with amounts, and how you cook it. If you weigh the finished dish, say so; otherwise its weight is the sum of the ingredients.'),
      h('p', { class: 'muted small' }, 'e.g. “Lentil soup: 2 cups red lentils, 1 onion and 2 carrots fried in 3 tbsp olive oil, a can of tomatoes, 1.5 l water. The finished soup weighs 2.1 kg.”'),
      h('p', { class: 'muted small' }, 'You can also paste a recipe from a website, tap ', cameraIcon(), ' to photograph a recipe, or ', barcodeIcon(), ' to scan a packaged ingredient.'),
      MOCK ? h('p', { class: 'warn-text small' }, 'Mock mode: answers are canned, no AI is called.') : null));
  } else if (fresh) {
    thread.append(h('div', { class: 'hint' },
      h('p', null, 'Describe what you ate or drank, in your own words. Amounts help, but rough is fine.'),
      h('p', { class: 'muted small' }, 'e.g. “2 eggs fried in a tsp of olive oil, a slice of sourdough with 20 g butter, black coffee”'),
      h('p', { class: 'muted small' }, 'Tap ', cameraIcon(), ' to photograph your meal, or ', barcodeIcon(), ' to scan a packaged food’s barcode.'),
      MOCK ? h('p', { class: 'warn-text small' }, 'Mock mode: answers are canned, no AI is called.') : null));
    if (recent.length) {
      thread.append(h('div', { class: 'recent' },
        h('h3', null, 'Log again'),
        recent.map(e => h('button', { class: 'recent-item', onclick: () => { c.proposal = proposalFrom(e.items, e.meal, e.assumptions); c.sourceText = e.text; c.title = e.title; c.thumb = e.photo || null; render(); } },
          h('span', null, e.title || e.items.map(i => i.name).join(', ')),
          h('span', { class: 'muted small' }, `${fmt(sumNutrient(e.items, 'calories').value, 'kcal')} kcal`)))));
    }
    if (recipes.length) {
      thread.append(h('div', { class: 'recent' },
        h('h3', null, 'Your recipes'),
        recipes.map(r => h('button', { class: 'recent-item', onclick: () => logRecipe(r) },
          h('span', null, r.name),
          h('span', { class: 'muted small' }, `${fmt(nutrientsFor(r, ['calories']).calories, 'kcal')} kcal / 100 g`)))));
    }
  }

  const lastAssistantIdx = c.turns.map(t => t.role).lastIndexOf('assistant');
  c.turns.forEach((t, i) => {
    if (t.role === 'user') {
      thread.append(h('div', { class: `bubble user ${t.image ? 'has-photo' : ''}` },
        t.image ? h('img', { class: 'meal-photo', src: t.image.url, alt: 'Meal photo' }) : null,
        t.display ?? t.content));
      return;
    }
    const turn = t.turn;
    const isLast = i === lastAssistantIdx;
    const b = h('div', { class: 'bubble ai' }, turn.message || (turn.kind === 'proposal' ? (isRecipe ? 'Here is the recipe:' : 'Here is my estimate:') : ''));
    if (turn.kind === 'question') {
      b.append(h('div', { class: 'questions' }, turn.questions.map((q, qi) => h('div', { class: 'question' },
        h('div', { class: 'q-text' }, q.question),
        h('div', { class: 'chips' }, q.options.map(opt => h('button', {
          class: `chip ${isLast && c.answers[qi] === opt ? 'selected' : ''}`,
          disabled: !isLast || c.pending,
          onclick: () => answerOption(turn, qi, opt),
        }, opt)))))));
      if (isLast && turn.questions.length > 1) {
        const n = Object.keys(c.answers).length;
        b.append(h('button', { class: 'btn small primary', disabled: !n || c.pending, onclick: () => sendAnswers(turn) }, `Send ${n} answer${n === 1 ? '' : 's'}`));
      }
    } else if (!isLast) {
      const kcal = sumNutrient(turn.items, 'calories').value;
      b.append(h('div', { class: 'muted small' }, `Proposed ${turn.items.length} ${isRecipe ? 'ingredients' : 'items'}, ${fmt(kcal, 'kcal')} kcal${isRecipe ? ' in all' : ''} (superseded)`));
    }
    if (t.cost !== undefined) b.append(h('div', { class: 'cost-note' }, t.cost === null ? 'cost: price not set' : `≈ ${fmtUSD(t.cost)}`));
    thread.append(b);
  });

  if (c.pending) thread.append(h('div', { class: 'bubble ai pending' }, h('span', { class: 'dots' }, h('i'), h('i'), h('i')), ' estimating…'));
  if (c.error) thread.append(h('div', { class: 'error-box' }, c.error, h('div', null, h('button', { class: 'btn small', onclick: () => go('settings') }, 'Settings'))));

  if (c.proposal) thread.append(proposalCard(c));

  const ta = h('textarea', {
    id: 'composer', rows: 1, placeholder: c.photo ? 'Add a note…' : c.proposal ? 'Add or correct…' : isRecipe ? 'Ingredients and amounts…' : 'What did you eat?',
    value: c.draft, disabled: c.pending,
    oninput: e => { c.draft = e.target.value; autoGrow(e.target); },
    onkeydown: e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); } },
  });
  const dictating = !vs.on && vs.phase === 'listening';
  // No capture attribute: the phone offers both the camera and the photo library.
  const photoInput = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: e => { const f = e.target.files[0]; e.target.value = ''; if (f) attachPhoto(f); } });
  const attachment = c.photo ? h('div', { class: 'attach-row' },
    h('img', { class: 'attach-thumb', src: c.photo.url, alt: 'Meal photo to send' }),
    h('span', { class: 'muted small' }, isRecipe ? 'Photo attached. Say what it is, or send it as is.' : 'Photo attached. Add a note or send it as is.'),
    h('button', { class: 'link small', disabled: c.pending, onclick: () => { c.photo = null; render(); } }, 'Remove')) : null;
  const composer = h('div', { class: `composer ${c.photo ? 'with-photo' : ''}` }, attachment, ta,
    h('button', { class: 'mic photo-btn', 'aria-label': isRecipe ? 'Add a photo' : 'Photograph your meal', disabled: c.pending, onclick: () => photoInput.click() }, cameraIcon()), photoInput,
    h('button', { class: 'mic scan-btn', 'aria-label': 'Scan a barcode', disabled: c.pending, onclick: openScanner }, barcodeIcon()),
    !vs.on ? h('button', {
      class: `mic ${dictating ? 'live' : ''}`, 'aria-label': dictating ? 'Stop dictation' : 'Dictate', disabled: c.pending,
      onclick: () => listen({ dictation: true }),
    }, micIcon()) : null,
    h('button', { class: 'send', 'aria-label': 'Send', disabled: c.pending, onclick: () => send() }, '↑'));
  const strip = dictating ? h('div', { class: 'dictation-strip' },
    h('span', { class: 'rec-dot' }), h('span', { id: 'voice-interim' }, vs.interim || 'Listening…'),
    h('button', { class: 'link small', onclick: () => vs.rec?.stop() }, 'done')) : null;

  setTimeout(() => autoGrow(ta), 0);
  return h('div', { class: `view add ${vs.on ? 'voice-on' : ''} ${c.photo ? 'with-photo' : ''}` }, head, when, thread, vs.on ? voicePanel(c) : strip, composer);
}

function cameraIcon() {
  return s('svg', { viewBox: '0 0 24 24', class: 'mic-icon', 'aria-hidden': 'true' },
    s('path', { d: 'M4 8h3l2-3h6l2 3h3v11H4z' }), s('circle', { cx: 12, cy: 13, r: 3.5 }));
}

// Shrink a meal photo for the AI. 1280 px on the long edge is plenty to recognise food and
// judge portions, at about two thirds of the tokens of a full-size image.
async function attachPhoto(file) {
  const c = state.chat;
  try {
    const [img, thumb] = await Promise.all([photoForAI(file, 1280), photoThumb(file)]);
    if (state.chat !== c) return;
    c.photo = { base64: img.base64, mediaType: img.mediaType, url: `data:${img.mediaType};base64,${img.base64}`, thumb };
    render();
    setTimeout(() => document.getElementById('composer')?.focus(), 30);
  } catch {
    toast('Could not open that photo. Try another one.', 'error');
  }
}

function trashIcon() {
  return s('svg', { viewBox: '0 0 24 24', class: 'mic-icon', 'aria-hidden': 'true' },
    s('path', { d: 'M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 11v6 M14 11v6' }));
}

// Clear the conversation immediately; Undo restores it for a few seconds.
function clearChat() {
  const prev = state.chat;
  const slot = prev.mode === 'recipe' ? 'recipe' : 'log';
  if (state.voice.on) stopVoice();
  state.chat = newChat({ date: prev.date, mode: prev.mode });
  render();
  toast('Chat cleared', '', {
    label: 'Undo',
    fn: () => {
      const cur = chats[slot];
      if (cur && (cur.turns.length || cur.proposal || cur.draft || cur.photo)) return; // a new chat was started meanwhile
      chats[slot] = prev;
      if (isChatView(state.view)) render(); else go(prev.mode === 'recipe' ? 'recipe' : 'add');
    },
  });
}

function autoGrow(ta) { ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`; }
function scrollChatToEnd() { requestAnimationFrame(() => window.scrollTo({ top: document.body.scrollHeight })); }

// Recipes for one-tap logging: the most recently logged first, then the newest.
async function quickRecipes() {
  const used = new Map();
  for (const e of await db.entriesBetween(addDays(isoDate(), -60), isoDate())) {
    for (const it of e.items || []) {
      const id = it.recipeId || it.fromRecipe?.id;
      if (id && (e.loggedAt || '') > (used.get(id) || '')) used.set(id, e.loggedAt || '');
    }
  }
  return (await db.allRecipes())
    .sort((a, b) => (used.get(b.id) || '').localeCompare(used.get(a.id) || '') || (b.updatedAt || '').localeCompare(a.updatedAt || ''))
    .slice(0, 6);
}

async function recentEntries() {
  const from = addDays(isoDate(), -45);
  const es = (await db.entriesBetween(from, isoDate())).sort((a, b) => (b.loggedAt || '').localeCompare(a.loggedAt || ''));
  const seen = new Set(), out = [];
  for (const e of es) {
    const key = (e.title || e.items.map(i => i.name).join(', ')).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key); out.push(e);
    if (out.length >= 8) break;
  }
  return out;
}

function answerOption(turn, qi, opt) {
  const c = state.chat;
  if (turn.questions.length <= 1) { send(opt); return; }
  c.answers[qi] = c.answers[qi] === opt ? undefined : opt;
  if (c.answers[qi] === undefined) delete c.answers[qi];
  render();
}

function sendAnswers(turn) {
  const c = state.chat;
  const lines = turn.questions.map((q, i) => c.answers[i] ? `${q.question} → ${c.answers[i]}` : null).filter(Boolean);
  const extra = c.draft.trim();
  c.draft = '';
  send([...lines, extra].filter(Boolean).join('\n'));
}

async function send(textArg) {
  const c = state.chat;
  const text = (textArg ?? c.draft).trim();
  const photo = textArg === undefined ? c.photo : null;
  if ((!text && !photo) || c.pending) return;
  if (textArg === undefined) { c.draft = ''; c.photo = null; }
  const recipeMode = c.mode === 'recipe';
  const said = text || (recipeMode ? 'This is a photo of the recipe.' : 'This is a photo of what I ate.');

  // The model only sees text, so tell it about context it can't otherwise see:
  // an entry being edited, or manual edits made to its last proposal.
  let content = said;
  const wasDirty = !!c.proposal?.dirty;
  if (c.proposal && (c.proposal.dirty || !c.turns.length)) {
    const items = finalItems(c.proposal);
    const current = items.map(it => ({
      name: it.name, amount: it.amount,
      ...(it.quantity ? { quantity: it.quantity, unit: it.unit, unit_plural: it.unitPlural } : {}),
      grams: it.grams, nutrients: compactNutrients(it.nutrients),
      ...(it.source ? { source: it.source } : {}),
      ...(it.recipeId ? { recipe: recipeRef({ id: it.recipeId }) } : {}),
      ...(it.fromRecipe ? { from_recipe: it.fromRecipe.name } : {}),
    }));
    const scanned = items.some(it => it.source || it.fromRecipe);
    const what = recipeMode ? 'recipe' : 'entry';
    const why = !c.turns.length
      ? (recipeMode ? 'Here is my saved recipe' : scanned ? 'Here is the entry so far' : 'Here is an entry I logged before')
      : (scanned ? `This is the current version of the ${what} (I edited it or added scanned products)` : 'I edited your last proposal by hand; this is the current version');
    const p = c.proposal;
    const sum = recipeMode ? ingredientGrams(items) : null;
    const shape = !recipeMode ? ''
      : p.totalGrams ? `Finished dish weighed: ${Math.round(p.totalGrams)} g\n`
      : `Finished dish not weighed${sum ? `; the ingredients add up to ${Math.round(sum)} g` : ''}\n`;
    content = `${why}:\n${shape}${JSON.stringify(current)}\n\n${said}`;
    c.proposal.dirty = false;
  }
  c.turns.push({ role: 'user', content, display: text, ...(photo ? { image: photo } : {}) });
  const hadThumb = c.thumb;
  if (photo && !c.thumb) c.thumb = photo.thumb;
  c.pending = true; c.error = null; c.answers = {};
  render();

  try {
    const history = state.settings.sendHistory
      ? historyLines(await db.entriesBetween(addDays(isoDate(), -60), isoDate()))
      : [];
    const dayLog = state.settings.sendHistory && !recipeMode
      ? dayLogLines(await db.entriesBetween(c.date, c.date), c.editingId)
      : [];
    const logDate = state.settings.sendHistory && !recipeMode ? c.date : null;
    // Saved recipes always go along: the user wrote them for the AI to use. A recipe being
    // edited is left out, so it cannot become its own ingredient.
    const savedRecipes = await db.allRecipes();
    const recipes = recipeLines(savedRecipes, recipeMode ? c.editingId : null);
    const now = `${new Date().toLocaleString('en-GB', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })} (${timeZone() || 'local time'})${recipeMode ? '' : `; this entry will be logged on ${c.date} at ${c.time}`}`;
    const conversation = c.turns.map(t => ({ role: t.role, content: t.content, image: t.image, raw: t.raw, provider: t.provider }));
    let turnCost = 0, turnUnpriced = false;
    const onUsage = async u => {
      const cost = await addChatUsage(c, u, 'log');
      if (cost === null) turnUnpriced = true; else turnCost += cost;
    };
    const mode = c.mode;
    const res = MOCK
      ? await new Promise(r => setTimeout(() => r(mockTurn({ settings: state.settings, conversation, onUsage, mode, recipes: savedRecipes.filter(r => r.id !== c.editingId) })), 700))
      : await runTurn({ settings: state.settings, keys: state.keys, conversation, history, dayLog, logDate, now, recipes, mode, onUsage });
    c.turns.push({ role: 'assistant', content: res.text, raw: res.raw, provider: res.provider, model: res.model, turn: res.turn, cost: turnUnpriced ? null : turnCost });
    if (res.turn.kind === 'proposal') {
      const prev = c.proposal;
      const prevItems = prev ? finalItems(prev) : [];
      const usable = savedRecipes.filter(r => r.id !== c.editingId);
      const items = resolveRecipes(reattachScanned(res.turn.items, prevItems), usable, prevItems, { split: !recipeMode });
      c.proposal = proposalFrom(items, res.turn.meal || prev?.meal, res.turn.assumptions);
      if (recipeMode) c.proposal.totalGrams = res.turn.totalGrams ?? prev?.totalGrams ?? null;
      if (res.turn.title && !c.titleEdited) c.title = res.turn.title;
      c.source = { provider: res.provider, model: res.model };
    }
  } catch (err) {
    // Roll back the user turn so it can be retried, and put the text back in the box.
    c.turns.pop();
    if (c.proposal) c.proposal.dirty = wasDirty;
    if (textArg === undefined) { c.draft = text; c.photo = photo; }
    c.thumb = hadThumb;
    c.error = humanError(err);
  } finally {
    c.pending = false;
    if (isChatView(state.view)) render();
  }
  if (state.voice.on && state.chat === c && isChatView(state.view)) {
    const last = c.turns[c.turns.length - 1];
    if (c.error) say('Sorry, that did not work. ' + (c.error.length < 120 ? c.error : 'Check the message on screen.'));
    else if (last?.role === 'assistant') sayThenListen(speechFor(last.turn));
  }
}

// ---------------------------------------------------------------- Voice

// ---------------------------------------------------------------- barcode scanning
//
// A bottom sheet outside #main, so app re-renders do not tear down the camera.
// Flow: camera (or typed number) -> saved product -> Open Food Facts -> label photo read
// by the AI -> amount -> item added to the current proposal.

const scan = { el: null, stop: null, session: 0 };

function barcodeIcon() {
  return s('svg', { viewBox: '0 0 24 24', class: 'mic-icon', 'aria-hidden': 'true' },
    s('path', { d: 'M3 7V4h3 M18 4h3v3 M21 17v3h-3 M6 20H3v-3 M7 8v8 M10 8v8 M13 8v8 M17 8v8' }));
}

function showScan(...content) {
  if (!scan.el) {
    scan.el = h('div', { class: 'scan-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Scan a barcode', onclick: e => { if (e.target === scan.el) closeScanner(); } });
    document.body.append(scan.el);
    document.addEventListener('keydown', scanKeys);
  }
  scan.el.replaceChildren(h('div', { class: 'scan-panel' }, content));
}

function scanKeys(e) { if (e.key === 'Escape') closeScanner(); }

function closeScanner() {
  scan.session++;
  scan.stop?.(); scan.stop = null;
  if (scan.el) { scan.el.remove(); scan.el = null; document.removeEventListener('keydown', scanKeys); }
}

function scanHead(title) {
  return h('div', { class: 'scan-head' }, h('h2', null, title), h('button', { class: 'btn small', onclick: closeScanner }, 'Cancel'));
}

function scanBusy(text) {
  return [scanHead('Scan a barcode'), h('div', { class: 'scan-busy muted' }, h('span', { class: 'dots' }, h('i'), h('i'), h('i')), ` ${text}`)];
}

async function openScanner() {
  if (state.voice.on) stopVoice();
  scan.stop?.(); scan.stop = null;
  const my = ++scan.session;
  const video = h('video', { class: 'scan-video', playsinline: true, muted: true, autoplay: true });
  const status = h('p', { class: 'muted small center' }, 'Starting the camera…');
  showScan(scanHead('Scan a barcode'), h('div', { class: 'scan-view' }, video, h('div', { class: 'scan-guide' })), status, manualEntry());
  if (!cameraSupported()) { status.textContent = 'This browser cannot open the camera. Type the barcode number instead.'; return; }
  try {
    const sc = await startScanner(video, code => { if (my === scan.session) lookupCode(code); });
    if (my !== scan.session) { sc.stop(); return; }
    scan.stop = sc.stop;
    status.textContent = 'Point the camera at the barcode.';
  } catch (err) {
    if (my !== scan.session) return;
    status.textContent = err.name === 'NotAllowedError'
      ? 'Camera access was denied. Allow it for this app in your browser settings, or type the number.'
      : `The camera is not available (${err.message}). Type the number instead.`;
  }
}

function manualEntry() {
  const inp = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: 'or type the barcode number', 'aria-label': 'Barcode number' });
  const submit = () => {
    const code = inp.value.replace(/\D/g, '');
    if (!validBarcode(code)) { toast('That is not a valid barcode number', 'error'); return; }
    lookupCode(code);
  };
  inp.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
  return h('div', { class: 'scan-manual' }, inp, h('button', { class: 'btn small', onclick: submit }, 'Look up'));
}

async function lookupCode(code) {
  scan.stop?.(); scan.stop = null;
  const my = ++scan.session;
  navigator.vibrate?.(40);
  showScan(scanBusy(`Looking up ${code}…`));
  const saved = await db.getProduct(code);
  if (my !== scan.session) return;
  if (saved) { showProduct(saved); return; }
  // GS1 prefix 2: a store's own code (weighed deli items, in-store packs). The same number
  // means different things in different stores, so a database match would be a coincidence.
  if (/^2/.test(code) && code.length >= 12) { showNotFound(code, null, null, true); return; }
  try {
    const shared = await sharedProduct(code);
    if (my !== scan.session) return;
    if (shared && hasNutrition(shared.per100)) { showProduct(shared); return; }
  } catch { /* the shared table is a bonus; fall through to Open Food Facts */ }
  let found = null, error = null;
  try { found = await lookupOpenFoodFacts(code); } catch (err) { error = err.message; }
  if (my !== scan.session) return;
  if (found && hasNutrition(found.per100)) showProduct(found);
  else showNotFound(code, found, error);
}

function showNotFound(code, partial, error, storeCode = false) {
  const name = partial?.name || '';
  const why = storeCode
    ? 'This is a store’s own barcode (weighed or in-store packed food), so no product database can identify it.'
    : error
    ? `Could not reach Open Food Facts (${error}).`
    : partial ? 'Open Food Facts knows this product but has no nutrition values for it.' : `Barcode ${code} is not in Open Food Facts.`;
  showScan(scanHead(name || 'Not found'),
    h('p', null, why),
    h('p', { class: 'muted small' }, 'Take a photo of the nutrition table on the pack and the AI will read the values from it.'),
    h('div', { class: 'btn-col' },
      labelButton(code, partial, 'btn primary', 'Photograph the nutrition label'),
      h('button', { class: 'btn', onclick: () => describeInstead(name || `the product with barcode ${code}`) }, 'Describe it to the AI instead'),
      h('button', { class: 'btn ghost', onclick: openScanner }, 'Scan again')));
}

function describeInstead(name) {
  closeScanner();
  const c = state.chat || (state.chat = newChat());
  c.draft = `${c.draft ? `${c.draft.trim()} ` : ''}${name}: `;
  if (!isChatView(state.view)) go('add'); else render();
  setTimeout(() => { const ta = document.getElementById('composer'); if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } }, 50);
}

// A button that opens the camera app (or photo picker) for a label photo. The file input
// must be clicked inside the tap handler, or iOS ignores it.
function labelButton(code, base, cls, text) {
  const input = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true, onchange: e => { const f = e.target.files[0]; if (f) readLabelPhoto(code, base, f); } });
  return h('span', { class: 'label-btn' }, h('button', { class: cls, onclick: () => input.click() }, text), input);
}

async function readLabelPhoto(code, base, file) {
  if (!MOCK && !state.keys[state.settings.provider]) { toast('Add an AI key in Settings to read labels', 'error'); return; }
  const my = ++scan.session;
  showScan(scanBusy('Reading the label…'));
  const c = state.chat || (state.chat = newChat());
  try {
    const image = await photoForAI(file);
    const onUsage = u => addChatUsage(c, u, 'label');
    const label = MOCK
      ? await mockReadLabel({ settings: state.settings, onUsage })
      : await readLabel({ settings: state.settings, keys: state.keys, image, hint: base?.name || '', onUsage });
    if (my !== scan.session) return;
    if (!label.found || !hasNutrition(label.per100)) {
      showScan(scanHead('Could not read the label'),
        h('p', null, label.notes || 'No nutrition table was found in the photo.'),
        h('div', { class: 'btn-col' }, labelButton(code, base, 'btn primary', 'Try another photo'), h('button', { class: 'btn ghost', onclick: closeScanner }, 'Close')));
      return;
    }
    showProduct({
      code,
      name: label.name || base?.name || '',
      brand: label.brand || base?.brand || null,
      unit: label.unit,
      packageSize: label.packageSize ?? base?.packageSize ?? null,
      servingSize: label.servingSize ?? base?.servingSize ?? null,
      servingLabel: null,
      per100: label.per100,
      source: 'label',
      notes: label.notes,
      readBy: label.model,
    });
  } catch (err) {
    if (my !== scan.session) return;
    showScan(scanHead('Could not read the label'), h('div', { class: 'error-box' }, humanError(err)),
      h('div', { class: 'btn-col' }, labelButton(code, base, 'btn primary', 'Try again'), h('button', { class: 'btn ghost', onclick: closeScanner }, 'Close')));
  }
}

function showProduct(product) {
  const all = allNutrients(state.settings);
  const u = product.unit;
  const shown = all.filter(n => typeof product.per100[n.id] === 'number').sort((a, b) => (b.tracked - a.tracked));
  const nameInput = h('input', { type: 'text', value: product.name, placeholder: 'Product name', 'aria-label': 'Product name' });
  const startAmount = product.lastAmount || product.servingSize || 100;
  const amountInput = h('input', { type: 'number', inputmode: 'decimal', step: 'any', min: '0', value: String(Math.round(startAmount * 10) / 10), 'aria-label': `Amount in ${u}` });
  const preview = h('div', { class: 'muted small' });
  const update = () => {
    const a = Number(amountInput.value);
    const f = a > 0 ? a / 100 : 0;
    preview.textContent = a > 0
      ? ['calories', 'protein', 'carbs', 'fat'].map(id => { const n = all.find(x => x.id === id); const v = product.per100[id]; return n && typeof v === 'number' ? `${fmt(v * f, n.unit)} ${n.unit === 'kcal' ? 'kcal' : `${n.unit} ${n.label.toLowerCase()}`}` : null; }).filter(Boolean).join(' · ')
      : 'Enter an amount';
  };
  amountInput.addEventListener('input', update);
  update();
  const chip = (label, value) => h('button', { class: 'chip', onclick: () => { amountInput.value = String(Math.round(value * 10) / 10); update(); } }, label);
  const chips = [
    product.servingSize ? chip(`1 serving · ${Math.round(product.servingSize)} ${u}`, product.servingSize) : null,
    chip(`100 ${u}`, 100),
    product.packageSize ? chip(`whole pack · ${Math.round(product.packageSize)} ${u}`, product.packageSize) : null,
    product.packageSize ? chip(`half pack`, product.packageSize / 2) : null,
  ];
  const srcText = product.updatedAt ? `Saved product${product.source === 'label' ? ' (from a label photo)' : ' (from Open Food Facts)'}`
    : product.shared ? 'Read from a label photo by another Food Log user. Check the numbers against the pack.'
    : product.source === 'label' ? 'Read from your label photo. Check the numbers against the pack.'
      : 'From Open Food Facts, a crowd-sourced database. Check the numbers against the pack.';

  const add = async () => {
    const amount = Number(amountInput.value);
    if (!(amount > 0)) { toast(state.view === 'recipe' ? 'Enter the amount used' : 'Enter the amount you ate', 'error'); amountInput.focus(); return; }
    const now = new Date().toISOString();
    const rec = { ...product, name: nameInput.value.trim() || product.name, lastAmount: amount, createdAt: product.createdAt || now, updatedAt: now };
    try { await db.putProduct(rec); } catch { /* saving is a convenience; still log the item */ }
    if (rec.source === 'label' && !rec.shared && state.settings.shareLabels !== false) {
      contributeProduct(rec).catch(() => { /* sharing is best effort */ });
    }
    closeScanner();
    addScannedItem(itemFromProduct(rec, amount));
  };

  showScan(scanHead('Scanned product'),
    h('label', { class: 'field' }, h('span', { class: 'small muted' }, `Name · barcode ${product.code}`), nameInput),
    product.brand ? h('div', { class: 'small' }, product.brand) : null,
    h('div', null,
      h('div', { class: 'small muted' }, `Per 100 ${u}`),
      h('div', { class: 'per100' }, shown.map(n => h('div', null, h('b', null, fmt(product.per100[n.id], n.unit)), h('span', { class: 'muted small' }, ` ${n.unit} ${n.label.toLowerCase()}`))))),
    h('p', { class: 'muted small' }, srcText, product.notes ? ` ${product.notes}` : ''),
    h('div', null,
      h('div', { class: 'amount-row' }, h('label', { class: 'small' }, state.view === 'recipe' ? 'Amount used ' : 'Amount eaten '), amountInput, h('span', null, u)),
      h('div', { class: 'chips' }, chips),
      preview),
    h('div', { class: 'btn-col' },
      h('button', { class: 'btn primary', onclick: add }, state.view === 'recipe' ? 'Add to recipe' : 'Add to entry'),
      product.source === 'label' ? null : labelButton(product.code, product, 'btn ghost', 'Values look wrong? Read the label photo instead')));
  setTimeout(() => amountInput.focus({ preventScroll: true }), 50);
}

function addScannedItem(item) {
  const c = state.chat || (state.chat = newChat());
  if (c.proposal) c.proposal.items.push({ base: item, factor: 1 });
  else c.proposal = proposalFrom([item], null, []);
  c.proposal.dirty = true;
  if (!isChatView(state.view)) go('add'); else render();
  toast(`Added ${item.name}`);
}

function micIcon() {
  return s('svg', { viewBox: '0 0 24 24', class: 'mic-icon', 'aria-hidden': 'true' },
    s('rect', { x: 9, y: 3, width: 6, height: 11, rx: 3 }),
    s('path', { d: 'M5.5 11a6.5 6.5 0 0 0 13 0 M12 17.5V21 M8.5 21h7' }));
}

// What to say for an AI turn: the model's own spoken version, or one built from the data.
function speechFor(turn) {
  if (turn.speech) return turn.speech;
  if (turn.kind === 'question') {
    return [turn.message, ...turn.questions.map(q => `${q.question} ${q.options.length ? `For example: ${q.options.slice(0, 3).join(', ')}.` : ''}`)].join(' ');
  }
  const kcal = sumNutrient(turn.items, 'calories').value;
  const items = turn.items.map(it => `${it.name}, ${fmt(it.nutrients.calories, 'kcal')} calories`).join('; ');
  return `${items}. Total ${fmt(kcal, 'kcal')} calories. Should I log it?`;
}

async function getMicStream() {
  const vs = state.voice;
  if (!vs.stream || vs.stream.getTracks().every(t => t.readyState === 'ended')) {
    vs.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  }
  return vs.stream;
}

function releaseMic() {
  state.voice.stream?.getTracks().forEach(t => t.stop());
  state.voice.stream = null;
}

function setVoicePhase(phase) {
  state.voice.phase = phase;
  if (phase !== 'listening') state.voice.interim = '';
  if (isChatView(state.view)) render();
}

function makeRecognizer() {
  const v = state.settings.voice;
  return createRecognizer({
    // The device engine needs a language; OpenAI gets one only if the user picked one.
    engine: v.engine, lang: v.engine === 'openai' ? v.lang : resolveLang(v.lang), key: state.keys.openai, model: v.openaiModel,
    getStream: getMicStream, getPrompt: transcriptionHint,
    onInterim: t => {
      state.voice.interim = t;
      const el = document.getElementById('voice-interim');
      if (el) el.textContent = t;
    },
    onLevel: l => document.getElementById('voice-level')?.style.setProperty('--level', String(l)),
    onUsage: async u => {
      await recordUsage(u, 'voice');
      const cu = state.chat?.usage;
      const cost = usageCost(u);
      if (cu) {
        cu.requests++;
        if (cost === null) cu.unpriced++; else cu.cost += cost;
        if (!cu.models.includes(u.model)) cu.models.push(u.model);
      }
    },
  });
}

// Hint for OpenAI transcription: the words this user tends to say. Food and brand names from
// the last 60 days, most frequent first (names only, no amounts or nutrients), about 150 words.
async function transcriptionHint() {
  const count = new Map();
  const add = name => {
    const n = String(name || '').replace(/\s+/g, ' ').trim();
    if (n.length < 2 || n.length > 40) return;
    const k = n.toLowerCase();
    const cur = count.get(k);
    count.set(k, { name: cur?.name || n, n: (cur?.n || 0) + 1 });
  };
  for (const e of await db.entriesBetween(addDays(isoDate(), -60), isoDate())) {
    for (const it of e.items || []) add(it.name);
  }
  for (const p of await db.allProducts()) add([p.brand, p.name].filter(Boolean).join(' '));
  for (const r of await db.allRecipes()) { add(r.name); for (const it of r.items || []) add(it.name); }
  const words = [...count.values()].sort((a, b) => b.n - a.n).map(x => x.name);
  let list = '';
  for (const w of words) { if ((list + w).length > 700) break; list += (list ? ', ' : '') + w; }
  return 'Food diary dictation: what someone ate and drank, with amounts. They may switch between languages within one sentence (for example Hebrew, Russian and English); write each word in the language and script it was spoken in.'
    + (list ? ` Foods and brands they often mention: ${list}.` : '');
}

// Listen once. In dictation mode the text goes into the box; in voice mode it drives the chat.
// Tapping again while listening means "I'm done talking".
async function listen({ dictation = false, auto = false } = {}) {
  const vs = state.voice;
  if (vs.phase === 'listening') { vs.rec?.stop(); return; }
  if (vs.phase === 'speaking') cancelSpeech();
  const session = vs.session;
  let rec;
  try { rec = makeRecognizer(); } catch (e) { voiceFail(e, auto); return; }
  vs.rec = rec; vs.hint = '';
  setVoicePhase('listening');
  let text;
  try {
    text = await rec.start();
  } catch (e) {
    vs.rec = null;
    if (session === vs.session) voiceFail(e, auto);
    return;
  }
  vs.rec = null;
  if (session !== vs.session) return; // voice mode was switched off meanwhile
  setVoicePhase('idle');
  if (!text) {
    if (vs.on) { vs.hint = 'I didn’t catch that. Tap the mic to try again.'; render(); }
    return;
  }
  await handleSpoken(text, dictation);
}

function voiceFail(err, auto) {
  const vs = state.voice;
  vs.phase = 'idle';
  // iOS may refuse to start listening without a tap; that's expected in hands-free mode.
  if (auto && /not-allowed|service-not-allowed/.test(err.code || '')) vs.hint = 'Tap the mic to answer.';
  else vs.hint = err.message || String(err);
  if (!vs.on) toast(vs.hint, 'error');
  if (isChatView(state.view)) render();
}

async function handleSpoken(text, dictation) {
  const c = state.chat;
  if (dictation && !state.voice.on) {
    c.draft = c.draft ? `${c.draft} ${text}` : text;
    if (state.settings.voice.autoSend) send(); else render();
    return;
  }
  const cmd = voiceCommand(text);
  if (cmd === 'cancel') {
    state.chat = newChat({ mode: c.mode });
    render();
    sayThenListen(c.mode === 'recipe' ? 'OK, starting over. Tell me the recipe.' : 'OK, starting over. What did you eat?');
    return;
  }
  if (cmd === 'accept' && c.proposal && c.proposal.items.length) {
    const kcal = sumNutrient(finalItems(c.proposal), 'calories').value;
    const v = state.settings.voice;
    const recipe = c.mode === 'recipe';
    await acceptProposal();   // navigates away, which ends voice mode
    if (state.chat === c) return; // not saved (a recipe without a name or a weight)
    if (v.speak) speak(recipe ? 'Saved.' : `Logged, ${fmt(kcal, 'kcal')} calories.`, { lang: resolveLang(v.lang).startsWith('en') ? resolveLang(v.lang) : 'en-US', voiceURI: v.voiceURI, rate: v.rate });
    return;
  }
  send(text);
}

async function say(text) {
  const v = state.settings.voice;
  const vs = state.voice;
  if (!vs.on || !v.speak || !text) return;
  setVoicePhase('speaking');
  await speak(text, { lang: langForText(text, resolveLang(v.lang)), voiceURI: v.voiceURI, rate: v.rate });
  if (vs.phase === 'speaking') setVoicePhase('idle');
}

async function sayThenListen(text) {
  const vs = state.voice;
  const session = vs.session;
  await say(text);
  if (vs.on && session === vs.session && isChatView(state.view) && state.settings.voice.handsFree && vs.phase === 'idle' && !state.chat.pending) {
    listen({ auto: true });
  }
}

function toggleVoice() {
  const vs = state.voice;
  if (vs.on) { stopVoice(); render(); return; }
  const sup = voiceSupport();
  const engine = state.settings.voice.engine;
  if (engine === 'device' && !sup.device && !(sup.openai && state.keys.openai)) {
    toast('This browser has no built-in speech recognition. Choose OpenAI transcription in Settings → AI → Voice.', 'error');
    return;
  }
  vs.on = true; vs.session++; vs.hint = '';
  unlockSpeech(); // must happen inside the tap on iOS
  const c = state.chat;
  const last = [...c.turns].reverse().find(t => t.role === 'assistant');
  const opener = c.proposal
    ? (last?.turn.kind === 'proposal' ? speechFor(last.turn) : 'Should I log this, or change something?')
    : last ? speechFor(last.turn) : c.mode === 'recipe' ? 'Tell me the recipe: the ingredients and the amounts, and the weight of the finished dish if you weighed it.' : 'What did you eat?';
  render();
  // Start listening from inside this tap too (iOS needs the gesture), unless we speak first.
  if (!state.settings.voice.speak) listen();
  else sayThenListen(opener);
}

function stopVoice() {
  const vs = state.voice;
  vs.on = false; vs.session++;
  cancelSpeech();
  vs.rec?.abort(); vs.rec = null;
  vs.phase = 'idle'; vs.interim = ''; vs.hint = '';
  releaseMic();
}

function voicePanel(c) {
  const vs = state.voice;
  const phase = c.pending ? 'thinking' : vs.phase;
  const label = {
    idle: 'Tap to talk',
    listening: 'Listening… tap when done',
    speaking: 'Speaking… tap to interrupt',
    thinking: 'Thinking…',
  }[phase];
  return h('div', { class: `voice-panel ${phase}` },
    h('button', {
      class: 'voice-mic', id: 'voice-level', 'aria-label': label, disabled: phase === 'thinking',
      onclick: () => {
        if (phase === 'speaking') { cancelSpeech(); listen(); } else listen();
      },
    }, micIcon()),
    h('div', { class: 'voice-text' },
      h('div', { class: 'voice-label' }, label),
      h('div', { id: 'voice-interim', class: 'voice-interim' }, phase === 'listening' ? (vs.interim || '…') : vs.hint),
      c.proposal && phase !== 'listening' ? h('div', { class: 'muted small' }, `Say “${c.mode === 'recipe' ? 'save it' : 'log it'}” to save, “cancel” to start over, or say what to change.`) : null));
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && state.voice.on) { stopVoice(); if (isChatView(state.view)) render(); }
});

// Record a billed response and add it to the chat's running total. Returns its cost (null if unpriced).
async function addChatUsage(c, u, purpose) {
  await recordUsage(u, purpose);
  const cost = usageCost(u);
  const cu = c.usage;
  cu.requests++; cu.input += u.input + (u.cacheRead || 0) + (u.cacheWrite || 0); cu.output += u.output;
  if (cost === null) cu.unpriced++; else cu.cost += cost;
  if (!cu.models.includes(u.model)) cu.models.push(u.model);
  return cost;
}

function compactNutrients(n) {
  return Object.fromEntries(Object.entries(n || {}).filter(([, v]) => v !== null).map(([k, v]) => [k, Math.round(v * 100) / 100]));
}

function humanError(err) {
  const m = String(err?.message || err);
  if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return 'Network error: could not reach the AI provider. Check your connection (and, for OpenAI-compatible endpoints, that the URL allows browser requests).';
  if (/^401|invalid x-api-key|Incorrect API key/i.test(m)) return 'The API key was rejected. Check it in Settings.';
  return m;
}

function proposalCard(c) {
  const p = c.proposal;
  const isRecipe = c.mode === 'recipe';
  const all = allNutrients(state.settings);
  const tracked = all.filter(n => n.tracked);
  const cols = c.showAll ? all : tracked;
  const totalCells = {};
  const per100Cells = {};
  const rowCells = [];   // rowCells[i][id] = input
  let weightInput = null, weightNote = null;

  const refreshTotals = () => {
    const items = finalItems(p);
    // Recipe: the dish weighs what the user entered, else what its ingredients add up to.
    const sumG = isRecipe ? ingredientGrams(items) : null;
    const dish = isRecipe ? p.totalGrams || sumG : null;
    for (const n of cols) {
      const sum = sumNutrient(items, n.id);
      const plus = sum.value !== null && sum.known < sum.total ? '+' : '';
      totalCells[n.id].textContent = fmt(sum.value, n.unit) + plus;
      if (isRecipe) per100Cells[n.id].textContent = dish ? fmt(sum.value === null ? null : (sum.value * 100) / dish, n.unit) + plus : '–';
    }
    if (weightInput) {
      weightInput.placeholder = sumG ? String(Math.round(sumG)) : 'g';
      weightNote.textContent = p.totalGrams
        ? (sumG ? `The ingredients add up to ${Math.round(sumG)} g.` : '')
        : sumG ? `Not weighed: the sum of the ingredients, ${Math.round(sumG)} g, is used. Weigh the cooked dish to make logging by weight exact.`
        : 'Enter the weight of the finished dish.';
    }
  };

  const numInput = (value, oninput, label) => h('input', {
    type: 'number', inputmode: 'decimal', step: 'any', class: 'cell-input', 'aria-label': label,
    value: value === null || value === undefined ? '' : String(Math.round(value * 100) / 100),
    oninput,
  });

  const rows = p.items.map((row, i) => {
    rowCells[i] = {};
    const cells = cols.map(n => {
      const v = row.base.nutrients[n.id];
      const inp = numInput(v === null || v === undefined ? null : v * row.factor, e => {
        const raw = e.target.value.trim();
        row.base.nutrients[n.id] = raw === '' ? null : Number(raw) / row.factor;
        p.dirty = true; refreshTotals();
      }, `${row.base.name} ${n.label}`);
      rowCells[i][n.id] = inp;
      return h('td', null, inp);
    });
    // An item with a quantity is set in its own unit (recipe portions in grams); others by a multiplier.
    const meas = measure(row.base);
    const weighed = !!meas;
    const unitLabel = weighed ? h('span', null, ` ${unitWord(meas.qty * row.factor, meas)}`) : null;
    const approxGrams = () => (weighed && meas.unit !== 'g' && meas.unit !== 'ml' && row.base.grams > 0
      ? `≈ ${Math.round(row.base.grams * row.factor)} ${row.base.source && /ml$/.test(row.base.amount) ? 'ml' : 'g'}` : '');
    const approx = h('span', null, approxGrams());
    const gramsInput = weighed ? h('input', {
      type: 'number', inputmode: 'decimal', step: 'any', min: '0', class: 'cell-input factor', id: `grams-${i}`,
      value: String(roundQty(meas.qty * row.factor, meas.unit)), 'aria-label': `${row.base.name} ${meas.unit}`,
      oninput: e => {
        const q = Number(e.target.value);
        if (!(q > 0)) return;
        row.factor = q / meas.qty; p.dirty = true;
        for (const n of cols) {
          const v = row.base.nutrients[n.id];
          rowCells[i][n.id].value = v === null || v === undefined ? '' : String(Math.round(v * row.factor * 100) / 100);
        }
        unitLabel.textContent = ` ${unitWord(q, meas)}`;
        approx.textContent = approxGrams();
        refreshTotals();
      },
    }) : null;
    const factorInput = h('input', {
      type: 'number', inputmode: 'decimal', step: '0.25', min: '0', class: 'cell-input factor', value: String(row.factor), 'aria-label': 'Portion multiplier',
      oninput: e => {
        const f = Number(e.target.value);
        if (!(f > 0)) return;
        row.factor = f; p.dirty = true;
        for (const n of cols) {
          const v = row.base.nutrients[n.id];
          rowCells[i][n.id].value = v === null || v === undefined ? '' : String(Math.round(v * f * 100) / 100);
        }
        grams.textContent = row.base.grams ? `${Math.round(row.base.grams * f)} ${gUnit}` : '';
        refreshTotals();
      },
    });
    const gUnit = row.base.source && /ml$/.test(row.base.amount) ? 'ml' : 'g';
    const grams = h('span', null, row.base.grams ? `${Math.round(row.base.grams * row.factor)} ${gUnit}` : '');
    const scanned = row.base.source && row.base.source !== 'recipe';
    const tag = { label: 'label', openfoodfacts: 'Open Food Facts', recipe: 'recipe' }[row.base.source];
    return h('tr', null,
      h('td', { class: 'sticky' },
        h('textarea', { class: 'name-input', rows: 2, value: row.base.name, 'aria-label': 'Item name', oninput: e => { row.base.name = e.target.value.replace(/\n/g, ' '); p.dirty = true; } }),
        h('div', { class: 'muted small item-meta' },
          weighed ? (approx.textContent ? h('div', null, approx) : null) : h('div', null, scanned ? null : [row.base.amount, grams.textContent ? ' · ' : ''], grams),
          row.base.fromRecipe ? h('div', null, h('span', { class: 'src-tag' }, `from ${row.base.fromRecipe.name}`)) : null,
          tag ? h('div', null, h('span', { class: 'src-tag' }, tag))
            : row.base.confidence && row.base.confidence !== 'high' ? h('div', { class: `conf ${row.base.confidence}` }, `${row.base.confidence} confidence`) : null),
        h('div', { class: 'item-tools' },
          weighed ? h('label', { class: 'small muted' }, gramsInput, unitLabel) : h('label', { class: 'small muted' }, '× ', factorInput),
          h('button', { class: 'link danger small', onclick: () => { p.items.splice(i, 1); p.dirty = true; render(); } }, 'remove'))),
      cells);
  });

  const totalsRow = h('tr', { class: 'totals' }, h('td', { class: 'sticky' }, isRecipe ? 'Whole dish' : 'Total'),
    cols.map(n => { const td = h('td', null); totalCells[n.id] = td; return td; }));
  const per100Row = isRecipe ? h('tr', { class: 'totals per-100' }, h('td', { class: 'sticky' }, 'Per 100 g'),
    cols.map(n => { const td = h('td', null); per100Cells[n.id] = td; return td; })) : null;

  // Recipe: the weight of the finished dish. Empty means the sum of the ingredients.
  if (isRecipe) {
    weightInput = h('input', {
      type: 'number', inputmode: 'decimal', step: 'any', min: '0', value: p.totalGrams ? String(Math.round(p.totalGrams)) : '', 'aria-label': 'Weight of the finished dish in grams', id: 'recipe-weight',
      oninput: e => { const v = Number(e.target.value); p.totalGrams = v > 0 ? v : null; p.dirty = true; refreshTotals(); },
    });
    weightNote = h('span', { class: 'muted small' });
  }
  const recipeFields = isRecipe ? h('div', { class: 'recipe-fields' },
    h('label', null, h('span', { class: 'muted small' }, 'Finished dish weighs'), h('span', { class: 'weight-row' }, weightInput, ' g')),
    weightNote) : null;
  refreshTotals();

  const mealSelect = h('select', { onchange: e => { p.meal = e.target.value || null; } },
    h('option', { value: '' }, '— meal —'),
    [...new Set([...state.settings.meals, ...(p.meal ? [p.meal] : [])])].map(m => h('option', { value: m, selected: m === p.meal }, m)));

  return h('section', { class: 'card proposal' },
    h('div', { class: 'proposal-head' },
      h('h2', null, isRecipe ? 'Recipe' : c.editingId ? 'Entry' : 'Proposed entry'),
      h('label', { class: 'small' }, h('input', { type: 'checkbox', checked: c.showAll, onchange: e => { c.showAll = e.target.checked; render(); } }), ' all nutrients')),
    h('div', { class: 'entry-name' },
      c.thumb ? h('img', { class: 'entry-thumb', src: c.thumb, alt: 'Meal photo' }) : null,
      h('label', null, h('span', { class: 'muted small' }, isRecipe ? 'Recipe name' : 'Name'),
        h('input', {
          type: 'text', value: c.title || '', placeholder: isRecipe ? 'e.g. Lentil soup' : titleFrom('', finalItems(p)), 'aria-label': isRecipe ? 'Recipe name' : 'Entry name', maxlength: 80, id: 'entry-title',
          oninput: e => { c.title = e.target.value; c.titleEdited = true; },
        }))),
    h('div', { class: 'table-wrap' }, h('table', { class: 'ntable editable' },
      h('thead', null, h('tr', null, h('th', { class: 'sticky' }, isRecipe ? 'Ingredient' : 'Item'), cols.map(n => h('th', null, n.label, h('div', { class: 'unit' }, n.unit))))),
      h('tbody', null, rows, totalsRow, per100Row))),
    recipeFields,
    p.assumptions?.length ? h('details', { class: 'assumptions-box' },
      h('summary', null, `Assumptions (${p.assumptions.length})`),
      h('ul', null, p.assumptions.map(a => h('li', null, a)))) : null,
    isRecipe ? h('p', { class: 'muted small' }, 'Amounts and values are for the whole dish. Tap any number to correct it. Saving does not log anything; log it by weight from Recipes, or name it when you log food: “300 g of my lentil soup”.')
    : h('p', { class: 'muted small' }, `${sourceNote(p.items)} Tap any number to correct it; “+” on a total means some items had no value for that nutrient.`),
    c.usage.requests ? h('p', { class: 'muted small' }, `AI cost of this ${isRecipe ? 'recipe' : 'entry'} so far: ${chatCostText(c.usage)} (${c.usage.requests} request${c.usage.requests === 1 ? '' : 's'})`) : null,
    h('div', { class: 'proposal-actions' },
      isRecipe ? null : h('label', null, 'Meal ', mealSelect),
      h('button', { class: 'btn primary', disabled: !p.items.length || c.pending, onclick: () => acceptProposal() },
        isRecipe ? (c.editingId ? 'Save changes' : 'Save recipe') : c.editingId ? 'Save changes' : 'Accept & log')));
}

// Where a proposal's values come from: AI estimates, product labels, saved recipes.
function sourceNote(rows) {
  const srcs = new Set(rows.map(r => r.base.source).filter(Boolean));
  if (!srcs.size) return 'Values are AI estimates.';
  const labels = srcs.has('label') || srcs.has('openfoodfacts');
  const from = labels && srcs.has('recipe') ? 'product labels and your recipes' : labels ? 'product labels' : 'your recipes';
  return rows.every(r => r.base.source) ? `Values come from ${from}.` : `Tagged items come from ${from}; the rest are AI estimates.`;
}

async function acceptProposal() {
  if (state.chat.mode === 'recipe') return saveRecipe();
  const c = state.chat, p = c.proposal;
  const items = finalItems(p);
  const firstUser = c.turns.find(t => t.role === 'user');
  // A photo sent without words is recorded as "(photo)". Only a small thumbnail is kept.
  const userText = c.turns.filter(t => t.role === 'user').map(t => t.display || (t.image ? '(photo)' : t.content));
  const [hh, mm] = (c.time || '12:00').split(':').map(Number);
  const when = parseDate(c.date); when.setHours(hh, mm, 0, 0);
  const prev = c.editingEntry;
  const entry = {
    id: c.editingId || (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`),
    date: c.date,
    time: c.time,
    loggedAt: localTimestamp(when),
    timeZone: timeZone(),
    meal: p.meal,
    title: c.title?.trim() || (firstUser ? titleFrom(firstUser.display ?? firstUser.content, items) : titleFrom('', items)),
    text: prev?.text || c.sourceText || userText.join(' / ') || '',
    conversation: userText.length ? [...(prev?.conversation || []), ...userText] : (prev?.conversation || []),
    items,
    assumptions: p.assumptions || [],
    source: c.source || prev?.source || null,
    ai: mergeAI(prev?.ai, c.usage),
    ...(c.thumb ? { photo: c.thumb } : {}),
    createdAt: prev?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await db.putEntry(entry);
  state.date = c.date;
  state.chat = newChat();
  toast(c.editingId ? 'Saved' : `Logged ${fmt(sumNutrient(items, 'calories').value, 'kcal')} kcal`);
  go('diary');
}

// ---------------------------------------------------------------- Recipes

const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

async function saveRecipe() {
  const c = state.chat, p = c.proposal;
  const name = c.title?.trim();
  if (!name) { toast('Give the recipe a name', 'error'); document.getElementById('entry-title')?.focus(); return; }
  if (!(p.totalGrams > 0) && !ingredientGrams(finalItems(p))) { toast('How much does the finished dish weigh?', 'error'); document.getElementById('recipe-weight')?.focus(); return; }
  const prev = c.editingEntry;
  const userText = c.turns.filter(t => t.role === 'user').map(t => t.display || (t.image ? '(photo)' : t.content));
  const now = new Date().toISOString();
  const recipe = {
    id: c.editingId || newId(),
    name,
    totalGrams: p.totalGrams || null, // null: the sum of the ingredients
    items: finalItems(p),
    assumptions: p.assumptions || [],
    text: prev?.text || userText.join(' / ') || '',
    conversation: userText.length ? [...(prev?.conversation || []), ...userText] : (prev?.conversation || []),
    source: c.source || prev?.source || null,
    ai: mergeAI(prev?.ai, c.usage),
    ...(c.thumb ? { photo: c.thumb } : {}),
    createdAt: prev?.createdAt || now,
    updatedAt: now,
  };
  await db.putRecipe(recipe);
  chats.recipe = null;
  state.expanded.add(recipe.id);
  go('recipes');
  toast(c.editingId ? 'Recipe saved' : `Saved “${name}”`, '', { label: 'Log it', fn: () => logRecipe(recipe) });
}

function newRecipe() {
  if (!chats.recipe || chats.recipe.editingId) chats.recipe = newChat({ mode: 'recipe' });
  go('recipe');
}

function editRecipe(r) {
  const cur = chats.recipe;
  if (cur && cur.editingId !== r.id && (cur.turns.length || cur.proposal) && !confirm('Discard the recipe you were working on?')) return;
  const c = newChat({ mode: 'recipe', editingId: r.id, editingEntry: r });
  c.proposal = proposalFrom(r.items, null, r.assumptions);
  c.proposal.totalGrams = r.totalGrams || null;
  c.title = r.name;
  c.titleEdited = true; // the name is how the user refers to the recipe; the AI must not rename it
  c.thumb = r.photo || null;
  chats.recipe = c;
  go('recipe');
}

async function deleteRecipe(r) {
  if (!confirm(`Delete the recipe “${r.name}”? Entries already logged from it keep their values.`)) return;
  await db.deleteRecipe(r.id);
  render();
  toast('Recipe deleted', '', { label: 'Undo', fn: async () => { await db.putRecipe(r); render(); } });
}

// The weight to log of a recipe by default: what was logged of it last, else a 300 g plate
// (or the whole dish, if smaller).
async function defaultGrams(r) {
  const last = lastGrams(await db.entriesBetween(addDays(isoDate(), -60), isoDate())).get(r.id);
  return last || Math.round(Math.min(300, dishGrams(r) || 300));
}

// Put `grams` of a recipe into the meal on the Log screen, split into its ingredients for that
// portion: a new meal, or the one being put together there. Without a weight, it adds the
// default weight's ingredients.
async function logRecipe(r, grams) {
  const items = expandRecipe(r, grams > 0 ? grams : await defaultGrams(r), await db.allRecipes());
  if (!items.length) { toast(`“${r.name}” has no weight to split by`, 'error'); return; }
  let c = chats.log;
  if (!c || (c.editingId && !c.turns.length && !c.proposal)) c = chats.log = newChat({ date: isoDate() });
  if (c.proposal) {
    for (const item of items) c.proposal.items.push({ base: item, factor: 1 });
    c.proposal.dirty = true;
    toast(`Added ${r.name}`);
  } else {
    c.proposal = proposalFrom(items, null, []);
    if (!c.turns.length) { c.title = r.name; c.thumb = r.photo || null; }
  }
  go('add');
}

async function renderRecipes() {
  const all = (await db.allRecipes()).sort((a, b) => a.name.localeCompare(b.name));
  const tracked = trackedNutrients(state.settings);
  const draft = chats.recipe && !chats.recipe.editingId && (chats.recipe.turns.length || chats.recipe.proposal) ? chats.recipe : null;
  const last = lastGrams(await db.entriesBetween(addDays(isoDate(), -60), isoDate()));
  const cards = all.map(r => recipeCard(r, tracked, last.get(r.id)));
  // Filter in place, so typing does not re-render the page and lose focus.
  const search = all.length > 5 ? h('input', {
    type: 'search', class: 'recipe-search', placeholder: 'Find a recipe', 'aria-label': 'Find a recipe', value: state.recipeQuery,
    oninput: e => {
      state.recipeQuery = e.target.value;
      const q = e.target.value.trim().toLowerCase();
      all.forEach((r, i) => { cards[i].hidden = !!q && !r.name.toLowerCase().includes(q); });
    },
  }) : null;
  if (search && state.recipeQuery) search.dispatchEvent(new Event('input'));
  return h('div', { class: 'view recipes' },
    topbar('Recipes', h('button', { class: 'btn small primary', onclick: newRecipe }, '+ New recipe')),
    draft ? h('div', { class: 'card draft-note' },
      h('span', null, `Not saved yet: ${draft.title || 'a new recipe'}`),
      h('button', { class: 'btn small', onclick: () => go('recipe') }, 'Continue')) : null,
    all.length
      ? [search, h('div', { class: 'recipe-list' }, cards)]
      : h('div', { class: 'empty' },
        h('p', null, 'Save the dishes you make often.'),
        h('p', { class: 'muted small' }, 'Describe a recipe once, in your own words, and the AI works out its nutrients. Then log it by weight, or just name it when you log food: “300 g of my lentil soup”.'),
        h('button', { class: 'btn primary', onclick: newRecipe }, 'New recipe')));
}

function recipeCard(r, tracked, lastG) {
  const open = state.expanded.has(r.id);
  const dish = dishGrams(r);
  const per100 = nutrientsFor(r, tracked.map(n => n.id));
  const gramsInput = open ? h('input', {
    type: 'number', inputmode: 'decimal', step: 'any', min: '0', class: 'log-grams', 'aria-label': `Grams of ${r.name} to log`,
    value: String(Math.round(lastG || Math.min(300, dish || 300))),
  }) : null;
  const logIt = () => {
    const g = Number(gramsInput.value);
    if (!(g > 0)) { toast('Enter the weight you ate', 'error'); gramsInput.focus(); return; }
    logRecipe(r, g);
  };
  return h('article', { class: 'entry recipe' },
    h('button', {
      class: 'entry-head', 'aria-expanded': String(open),
      onclick: () => { open ? state.expanded.delete(r.id) : state.expanded.add(r.id); render(); },
    },
      r.photo ? h('img', { class: 'entry-thumb', src: r.photo, alt: '' }) : null,
      h('div', { class: 'entry-main' },
        h('div', { class: 'entry-title' }, r.name),
        h('div', { class: 'muted small' }, dish ? `Whole dish ${Math.round(dish).toLocaleString()} g${r.totalGrams > 0 ? '' : ' (sum of ingredients)'}` : 'No weight')),
      h('div', { class: 'entry-kcal' }, fmt(per100.calories, 'kcal'), h('span', { class: 'muted small' }, ' kcal / 100 g'))),
    open ? h('div', { class: 'entry-body' },
      h('div', { class: 'small muted' }, 'Per 100 g'),
      h('div', { class: 'per100' }, tracked.filter(n => per100[n.id] !== null).map(n =>
        h('div', null, h('b', null, fmt(per100[n.id], n.unit)), h('span', { class: 'muted small' }, ` ${n.unit} ${n.label.toLowerCase()}`)))),
      h('div', { class: 'small muted' }, `Ingredients for the whole dish`),
      h('ul', { class: 'ingredients' }, r.items.map(it => h('li', null,
        h('span', null, it.name, h('span', { class: 'muted small' }, ` · ${amountText(it)}`)),
        h('span', { class: 'muted small' }, `${fmt(it.nutrients?.calories, 'kcal')} kcal`)))),
      r.assumptions?.length ? h('ul', { class: 'assumptions' }, r.assumptions.map(a => h('li', null, a))) : null,
      r.ai?.requests ? h('p', { class: 'muted small' }, `AI cost ${chatCostText(r.ai)} · ${r.ai.models.join(', ')}`) : null,
      h('div', { class: 'entry-actions' },
        h('label', { class: 'log-amount' }, gramsInput, ' g'),
        h('button', { class: 'btn small primary', onclick: logIt }, 'Log'),
        h('button', { class: 'btn small', onclick: () => editRecipe(r) }, 'Edit'),
        h('button', { class: 'btn small danger', onclick: () => deleteRecipe(r) }, 'Delete'))) : null);
}

function chatCostText(u) {
  if (u.unpriced && !u.cost) return 'price not set';
  return `≈ ${fmtUSD(u.cost)}${u.unpriced ? ' + unpriced' : ''}`;
}

function mergeAI(prev, u) {
  if (!u?.requests) return prev || null;
  const p = prev || { requests: 0, input: 0, output: 0, cost: 0, unpriced: 0, models: [] };
  return {
    requests: p.requests + u.requests, input: p.input + u.input, output: p.output + u.output,
    cost: Math.round((p.cost + u.cost) * 1e6) / 1e6, unpriced: (p.unpriced || 0) + u.unpriced,
    models: [...new Set([...(p.models || []), ...u.models])],
  };
}

function titleFrom(text, items) {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t && t.length <= 60) return t;
  return items.map(i => i.name).join(', ').slice(0, 80);
}

// ---------------------------------------------------------------- Summary

function presetRange(preset) {
  const today = isoDate();
  switch (preset) {
    case '7': return [addDays(today, -6), today];
    case '30': return [addDays(today, -29), today];
    case '90': return [addDays(today, -89), today];
    case 'month': return [`${today.slice(0, 7)}-01`, today];
    case 'lastmonth': {
      const d = parseDate(`${today.slice(0, 7)}-01`); d.setDate(0);
      const end = isoDate(d);
      return [`${end.slice(0, 7)}-01`, end];
    }
    default: return [state.summary.from, state.summary.to];
  }
}

async function renderSummary() {
  const sm = state.summary;
  const all = allNutrients(state.settings);
  const tracked = all.filter(n => n.tracked);
  if (!tracked.find(n => n.id === sm.metric)) sm.metric = tracked[0]?.id || 'calories';
  const entries = await db.entriesBetween(sm.from, sm.to);
  const days = dailyTotals(entries, sm.from, sm.to, all.map(n => n.id));
  const logged = days.filter(d => d.logged);
  const rows = rangeSummary(days, tracked, goalStatus);

  const presets = [['7', '7 days'], ['30', '30 days'], ['90', '90 days'], ['month', 'This month'], ['lastmonth', 'Last month'], ['custom', 'Custom']];
  const presetBar = h('div', { class: 'chips scroll' }, presets.map(([k, label]) => h('button', {
    class: `chip ${sm.preset === k ? 'selected' : ''}`,
    onclick: () => { sm.preset = k; if (k !== 'custom') [sm.from, sm.to] = presetRange(k); render(); },
  }, label)));

  const custom = sm.preset === 'custom' ? h('div', { class: 'when' },
    h('label', null, 'From ', h('input', { type: 'date', value: sm.from, max: sm.to, onchange: e => { if (e.target.value) { sm.from = e.target.value; render(); } } })),
    h('label', null, 'To ', h('input', { type: 'date', value: sm.to, min: sm.from, onchange: e => { if (e.target.value) { sm.to = e.target.value; render(); } } }))) : null;

  const metric = tracked.find(n => n.id === sm.metric);
  const metricRow = rows.find(r => r.id === sm.metric);
  const metricSelect = h('select', { class: 'metric-select', 'aria-label': 'Chart nutrient', onchange: e => { sm.metric = e.target.value; render(); } },
    tracked.map(n => h('option', { value: n.id, selected: n.id === sm.metric }, `${n.label} (${n.unit})`)));

  const overview = h('section', { class: 'card' },
    h('div', { class: 'stat-row' },
      h('div', { class: 'stat' }, h('div', { class: 'stat-num' }, `${logged.length}`, h('span', { class: 'muted' }, ` / ${days.length}`)), h('div', { class: 'muted small' }, 'days logged')),
      metricRow ? h('div', { class: 'stat' }, h('div', { class: 'stat-num' }, fmt(metricRow.avg, metric.unit), h('span', { class: 'muted small' }, ` ${metric.unit}`)), h('div', { class: 'muted small' }, `avg ${metric.label.toLowerCase()} / logged day`)) : null,
      metricRow && metricRow.judged ? h('div', { class: 'stat' }, h('div', { class: 'stat-num' }, `${metricRow.onGoal}`, h('span', { class: 'muted' }, ` / ${metricRow.judged}`)), h('div', { class: 'muted small' }, 'days on goal')) : null),
    h('div', { class: 'chart-head' }, metricSelect),
    metric ? barChart(days, metric) : null,
    h('p', { class: 'muted small' }, 'Averages count logged days only: a day with nothing logged means “not logged”, not “ate nothing”.'));

  const table = h('section', { class: 'card' },
    h('h2', null, 'Daily averages'),
    h('div', { class: 'table-wrap' }, h('table', { class: 'stable' },
      h('thead', null, h('tr', null, h('th', null, 'Nutrient'), h('th', null, 'Avg / day'), h('th', null, 'Goal'), h('th', null, 'On goal'))),
      h('tbody', null, rows.map(r => {
        const st = goalStatus(r.avg, r.goal, r.goalType);
        return h('tr', { class: r.id === sm.metric ? 'current' : '', onclick: () => { sm.metric = r.id; render(); } },
          h('td', null, r.label),
          h('td', null, `${fmt(r.avg, r.unit)} ${r.unit}`, r.daysWithValue < logged.length && r.avg !== null ? h('span', { class: 'muted small' }, ` (${r.daysWithValue}d)`) : null,
            st ? h('span', { class: `status-dot ${st}`, title: STATUS_TEXT[st] }, ` ${STATUS_TEXT[st].split(' ')[0]}`) : null),
          h('td', { class: 'muted' }, goalLabel(r)),
          h('td', null, r.judged ? `${r.onGoal}/${r.judged}` : '–'));
      })))));

  const split = mealSplit(entries, state.settings.meals);
  const splitCard = split.length ? h('section', { class: 'card' },
    h('h2', null, 'Calories by meal'),
    split.map(m => h('div', { class: 'split-row' },
      h('div', { class: 'nr-head' }, h('span', null, m.meal), h('span', { class: 'muted' }, `${Math.round(m.share * 100)}% · ${fmt(logged.length ? m.value / logged.length : null, 'kcal')} kcal/day`)),
      h('div', { class: 'bar' }, h('div', { class: 'bar-fill', style: { width: `${m.share * 100}%` } }))))) : null;

  const foods = topFoods(entries, sm.metric);
  const foodsCard = foods.length && metric ? h('section', { class: 'card' },
    h('h2', null, `Top sources of ${metric.label.toLowerCase()}`),
    h('ol', { class: 'food-list' }, foods.map(f => h('li', null,
      h('span', { class: 'food-name' }, f.name, h('span', { class: 'muted small' }, `  ×${f.count}`)),
      h('span', { class: 'food-val' }, `${fmt(f.value, metric.unit)} ${metric.unit}`))))) : null;

  return h('div', { class: 'view summary' },
    topbar('Trends'),
    presetBar, custom,
    h('div', { class: 'muted small range-label' }, `${prettyDate(sm.from)} – ${prettyDate(sm.to)}`),
    overview, table, splitCard, foodsCard);
}

function barChart(days, n) {
  const W = Math.max(280, Math.min(document.getElementById('main').clientWidth - 32, 720));
  const H = 180, padL = 40, padR = 8, padT = 10, padB = 24;
  const vals = days.map(d => d.totals[n.id].value);
  const maxV = Math.max(n.goal || 0, ...vals.filter(v => v !== null), 1);
  const nice = niceMax(maxV * 1.05);
  const y = v => padT + (H - padT - padB) * (1 - v / nice);
  const slot = (W - padL - padR) / days.length;
  const gap = slot > 6 ? 2 : slot > 3 ? 1 : 0;
  const bw = Math.max(slot - gap, 1);
  const rx = Math.min(4, bw / 2);

  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'chart', role: 'img', 'aria-label': `${n.label} per day` });
  for (let i = 0; i <= 4; i++) {
    const v = (nice / 4) * i;
    svg.append(s('line', { x1: padL, x2: W - padR, y1: y(v), y2: y(v), class: 'grid' }));
    svg.append(s('text', { x: padL - 6, y: y(v) + 4, class: 'axis', 'text-anchor': 'end' }, fmt(v, n.unit)));
  }
  days.forEach((d, i) => {
    const v = d.totals[n.id].value;
    const x = padL + i * slot + gap / 2;
    if (v === null || v <= 0) {
      if (!d.logged) svg.append(s('rect', { x, y: H - padB - 2, width: bw, height: 2, class: 'nolog' }));
      return;
    }
    const top = y(v), base = H - padB, hgt = Math.max(base - top, 1);
    // Rounded top, square base: a path with only the top corners rounded.
    const r = Math.min(rx, hgt);
    svg.append(s('path', {
      class: 'barmark',
      d: `M${x},${base} L${x},${top + r} Q${x},${top} ${x + r},${top} L${x + bw - r},${top} Q${x + bw},${top} ${x + bw},${top + r} L${x + bw},${base} Z`,
    }));
  });
  if (n.goal && n.goalType !== 'none') {
    svg.append(s('line', { x1: padL, x2: W - padR, y1: y(n.goal), y2: y(n.goal), class: 'goal-line' }));
    svg.append(s('text', { x: W - padR, y: y(n.goal) - 4, class: 'axis goal-label', 'text-anchor': 'end' }, `goal ${fmt(n.goal, n.unit)}`));
  }
  // x labels: first, middle, last
  const idxs = [...new Set([0, Math.floor((days.length - 1) / 2), days.length - 1])];
  for (const i of idxs) {
    const d = parseDate(days[i].date);
    svg.append(s('text', { x: padL + i * slot + slot / 2, y: H - 6, class: 'axis', 'text-anchor': i === 0 ? 'start' : i === days.length - 1 ? 'end' : 'middle' },
      d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })));
  }

  const hover = s('rect', { class: 'hover-band', y: padT, height: H - padT - padB, width: slot, x: -100 });
  svg.insertBefore(hover, svg.firstChild);
  const tip = h('div', { class: 'tooltip', hidden: true });
  const wrap = h('div', { class: 'chart-wrap' }, svg, tip);
  const onMove = ev => {
    const rect = svg.getBoundingClientRect();
    const px = (ev.clientX - rect.left) * (W / rect.width);
    const i = Math.floor((px - padL) / slot);
    if (i < 0 || i >= days.length) { tip.hidden = true; hover.setAttribute('x', -100); return; }
    const d = days[i], t = d.totals[n.id];
    hover.setAttribute('x', padL + i * slot);
    tip.hidden = false;
    tip.replaceChildren(
      h('div', { class: 'tip-date' }, parseDate(d.date).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })),
      h('div', null, d.logged ? `${fmt(t.value, n.unit)} ${n.unit}${t.value !== null && t.known < t.total ? ' (partial)' : ''}` : 'not logged'),
      n.goal && d.logged ? h('div', { class: 'muted' }, goalLabel(n)) : null);
    const left = ((padL + i * slot + slot / 2) / W) * rect.width;
    tip.style.left = `${Math.min(Math.max(left, 60), rect.width - 60)}px`;
  };
  svg.addEventListener('pointermove', onMove);
  svg.addEventListener('pointerdown', onMove);
  svg.addEventListener('pointerleave', () => { tip.hidden = true; hover.setAttribute('x', -100); });
  return wrap;
}

function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

// ---------------------------------------------------------------- Settings

async function renderSettings() {
  const st = state.settings;
  const provider = st.provider;
  const field = (label, control, hint) => h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control, hint ? h('span', { class: 'muted small' }, hint) : null);

  const aiCard = () => h('section', { class: 'card' },
    h('h2', null, 'Provider & model'),
    field('Provider', h('select', { onchange: async e => { st.provider = e.target.value; await saveSettings(); render(); } },
      Object.entries(PROVIDERS).map(([k, p]) => h('option', { value: k, selected: k === provider }, p.label)))),
    field('Model', h('input', {
      list: 'model-list', value: st.models[provider] || '', placeholder: 'model id', autocapitalize: 'off', spellcheck: 'false',
      onchange: async e => { st.models[provider] = e.target.value.trim(); await saveSettings(); },
    }), provider === 'anthropic' ? 'Opus is the most accurate; Sonnet and Haiku are faster and cheaper.' : null),
    h('datalist', { id: 'model-list' }, PROVIDERS[provider].models.map(m => h('option', { value: m }))),
    priceEditor(st.models[provider]),
    provider === 'compatible' ? field('Base URL', h('input', {
      value: st.compatibleBaseUrl, autocapitalize: 'off', spellcheck: 'false', inputmode: 'url',
      onchange: async e => { st.compatibleBaseUrl = e.target.value.trim(); await saveSettings(); },
    }), 'Must accept browser (CORS) requests, e.g. https://openrouter.ai/api/v1') : null,
    provider === 'anthropic' ? field('Effort', h('select', { onchange: async e => { st.effort = e.target.value; await saveSettings(); } },
      ['low', 'medium', 'high'].map(v => h('option', { value: v, selected: v === st.effort }, v))), 'Higher is slower and more careful.') : null,
    field('API key', h('input', {
      type: 'password', value: state.keys[provider] || '', placeholder: provider === 'anthropic' ? 'sk-ant-…' : 'sk-…', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false',
      onchange: async e => { state.keys[provider] = e.target.value.trim(); await saveKeys(); toast('Key saved on this device'); },
    }), 'Stored only on this device and sent only to the provider. Use a dedicated key with a spending limit.'),
    h('div', { class: 'row' }, h('button', { class: 'btn small', onclick: testConnection }, 'Test connection'), h('span', { id: 'test-result', class: 'small muted' })));

  const aboutCard = () => h('section', { class: 'card' },
    h('h2', null, 'Context for the AI'),
    field('About you and your usual foods', h('textarea', {
      rows: 4, value: st.userContext,
      placeholder: 'e.g. Which country you shop in and your usual brands. "Cottage" means 5% cottage cheese. "My shake" is 30 g whey + 250 ml soy milk. I cook with olive oil.',
      onchange: async e => { st.userContext = e.target.value; await saveSettings(); },
    }), 'Sent with every request. Helps the AI resolve brands and your shorthand.'),
    h('label', { class: 'check' }, h('input', {
      type: 'checkbox', checked: st.sendHistory, onchange: async e => { st.sendHistory = e.target.checked; await saveSettings(); },
    }), ' Send my food log: everything logged on the entry\'s day (so "same as lunch" works) and my usual foods from the last 60 days (so repeat foods get consistent values)'));

  // Nutrients: tracked (ordered, with goals) then the rest grouped.
  const all = allNutrients(st);
  const tracked = all.filter(n => n.tracked);
  const untracked = all.filter(n => !n.tracked);
  const move = async (id, dir) => {
    const ids = tracked.map(n => n.id);
    const i = ids.indexOf(id), j = i + dir;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    st.order = [...ids, ...st.order.filter(x => !ids.includes(x))];
    await saveSettings(); render();
  };
  const setN = async (id, patch, rerender = false) => { st.nutrients[id] = { ...st.nutrients[id], ...patch }; await saveSettings(); if (rerender) render(); };

  const nutrientsCard = () => h('section', { class: 'card' },
    h('h2', null, 'Nutrients & goals'),
    h('p', { class: 'muted small' }, 'Tracked nutrients appear in the diary, in proposals and in trends. The AI estimates every nutrient regardless, so turning one on later still shows past data.'),
    h('div', { class: 'goal-list' }, tracked.map((n, i) => h('div', { class: 'goal-row' },
      h('div', { class: 'goal-name' },
        h('input', { type: 'checkbox', checked: true, 'aria-label': `Track ${n.label}`, onchange: () => setN(n.id, { tracked: false }, true) }),
        h('span', null, n.label, h('span', { class: 'muted small' }, ` ${n.unit}`))),
      h('div', { class: 'goal-controls' },
        h('select', { 'aria-label': `${n.label} goal type`, onchange: e => setN(n.id, { goalType: e.target.value }, true) },
          [['none', 'no goal'], ['max', 'at most'], ['min', 'at least'], ['target', 'about']].map(([v, l]) => h('option', { value: v, selected: v === n.goalType }, l))),
        n.goalType !== 'none' ? h('input', {
          type: 'number', inputmode: 'decimal', step: 'any', class: 'goal-input', value: n.goal ?? '', 'aria-label': `${n.label} goal`,
          onchange: e => setN(n.id, { goal: e.target.value === '' ? null : Number(e.target.value) }),
        }) : null,
        h('button', { class: 'icon-btn small', 'aria-label': 'Move up', disabled: i === 0, onclick: () => move(n.id, -1) }, '↑'),
        h('button', { class: 'icon-btn small', 'aria-label': 'Move down', disabled: i === tracked.length - 1, onclick: () => move(n.id, 1) }, '↓'))))),
    h('details', { class: 'more' },
      h('summary', null, `Add nutrients (${untracked.length} available)`),
      h('div', { class: 'chips wrap' }, untracked.map(n => h('button', { class: 'chip', onclick: () => setN(n.id, { tracked: true }, true) }, `+ ${n.label}`))),
      customNutrientForm()));

  const mealsCard = () => h('section', { class: 'card' },
    h('h2', null, 'Meals'),
    field('Meal names (comma-separated, in order)', h('input', {
      value: st.meals.join(', '),
      onchange: async e => {
        const meals = e.target.value.split(',').map(x => x.trim()).filter(Boolean);
        if (meals.length) { st.meals = meals; await saveSettings(); toast('Meals saved'); }
      },
    })));

  const dataCard = async () => {
  const persisted = navigator.storage?.persisted ? await navigator.storage.persisted() : null;
  const count = (await db.allEntries()).length;
  const fileInput = h('input', { type: 'file', accept: 'application/json,.json', hidden: true, onchange: e => importJSON(e.target.files[0]) });
  return h('section', { class: 'card' },
    h('h2', null, 'Your data'),
    h('p', { class: 'muted small' }, `${count} ${count === 1 ? 'entry' : 'entries'} stored on this device. ${persisted ? 'Storage is persistent.' : 'Storage may be cleared by the browser if space runs low; install the app to the home screen and export backups.'}`),
    h('div', { class: 'btn-row' },
      h('button', { class: 'btn small', onclick: exportJSON }, 'Export backup (JSON)'),
      h('button', { class: 'btn small', onclick: exportDailyCSV }, 'Daily totals (CSV)'),
      h('button', { class: 'btn small', onclick: exportItemsCSV }, 'All items (CSV)'),
      h('button', { class: 'btn small', onclick: () => fileInput.click() }, 'Import backup'),
      fileInput),
    h('div', { class: 'btn-row' }, h('button', { class: 'btn small danger', onclick: deleteAll }, 'Delete all entries')));
  };

  const tab = SETTINGS_TABS.some(t => t.id === state.settingsTab) ? state.settingsTab : defaultSettingsTab();
  state.settingsTab = tab;
  const content = {
    goals: () => [nutrientsCard(), mealsCard()],
    ai: () => [aiCard(), voiceCard(), aboutCard()],
    cost: async () => [await usageCard()],
    data: async () => [cloudEnabled() ? await storageCard() : null, await dataCard(), await productsCard(), h('p', { class: 'muted small center' }, `Food Log ${APP_VERSION}${MOCK ? ' · mock mode' : ''}`)],
  }[tab];

  const noKey = !state.keys[provider] && !MOCK;
  const tabs = h('div', { class: 'segmented', role: 'tablist', 'aria-label': 'Settings sections' },
    SETTINGS_TABS.map(t => h('button', {
      role: 'tab', 'aria-selected': String(t.id === tab), class: t.id === tab ? 'active' : '',
      onclick: () => {
        if (t.id === state.settingsTab) return;
        state.settingsTab = t.id;
        history.replaceState(null, '', `#settings/${t.id}`);
        render().then(() => window.scrollTo({ top: 0 }));
      },
    }, t.label, t.id === 'ai' && noKey ? h('span', { class: 'badge', 'aria-label': 'needs setup' }, '!') : null)));

  return h('div', { class: 'view settings' },
    topbar('Settings'),
    h('div', { class: 'segmented-wrap' }, tabs),
    await content());
}

const VOICE_LANGS = [['en-US', 'English (US)'], ['en-GB', 'English (UK)'], ['he-IL', 'Hebrew'], ['ru-RU', 'Russian'], ['uk-UA', 'Ukrainian'], ['ar-SA', 'Arabic'], ['de-DE', 'German'], ['fr-FR', 'French'], ['es-ES', 'Spanish']];
const VOICE_SAMPLES = { he: 'שתי ביצים וטוסט, בערך שלוש מאות וחמישים קלוריות.', ru: 'Два яйца и тост, около трёхсот пятидесяти калорий.', uk: 'Два яйця і тост, близько трьохсот п’ятдесяти калорій.' };

function voiceCard() {
  const v = state.settings.voice;
  const sup = voiceSupport();
  const lang = resolveLang(v.lang);
  const set = async (patch, rerender = true) => { state.settings.voice = { ...state.settings.voice, ...patch }; await saveSettings(); if (rerender) render(); };
  const field = (label, control, hint) => h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control, hint ? h('span', { class: 'muted small' }, hint) : null);
  const voices = voicesFor(lang);
  return h('section', { class: 'card' },
    h('h2', null, 'Voice'),
    field('Speech recognition', h('select', { onchange: e => set({ engine: e.target.value }) },
      h('option', { value: 'device', selected: v.engine === 'device' }, `This device (free)${sup.device ? '' : ': not available here'}`),
      h('option', { value: 'openai', selected: v.engine === 'openai' }, 'OpenAI transcription (uses your OpenAI key)')),
    v.engine === 'device'
      ? 'Your phone’s speech service turns audio into text (Apple on iPhone, Google in Chrome). If it doesn’t work in the installed app, switch to OpenAI.'
      : `Audio is sent to OpenAI, with the names of foods you logged recently so it spells them right. Handles mixed languages. Shown in Cost.${state.keys.openai ? '' : ' Add an OpenAI key above (choose ChatGPT as provider, paste the key, then switch back if you like).'}`),
    v.engine === 'openai' ? field('Transcription model', h('select', { onchange: e => set({ openaiModel: e.target.value }, false) },
      [['gpt-4o-transcribe', 'gpt-4o-transcribe: best (about $0.006 a minute)'], ['gpt-4o-mini-transcribe', 'gpt-4o-mini-transcribe: cheaper (about $0.003 a minute)'], ['whisper-1', 'whisper-1: older']]
        .concat([v.openaiModel].filter(m => !['gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'whisper-1'].includes(m)).map(m => [m, m]))
        .map(([val, label]) => h('option', { value: val, selected: v.openaiModel === val }, label)))) : null,
    field('Language you speak', h('select', { onchange: e => set({ lang: e.target.value, voiceURI: '' }) },
      h('option', { value: '', selected: !v.lang }, v.engine === 'openai' ? 'Detect automatically (mixing languages is fine)' : `Phone language (${navigator.language || 'en-US'})`),
      VOICE_LANGS.map(([code, name]) => h('option', { value: code, selected: v.lang === code }, name)))),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: v.speak, onchange: e => set({ speak: e.target.checked }) }), ' Read the AI’s replies aloud in voice mode'),
    v.speak ? h('div', { class: 'row voice-row' },
      h('select', { 'aria-label': 'Voice', onchange: e => set({ voiceURI: e.target.value }, false) },
        h('option', { value: '' }, voices.length ? 'Default voice' : 'Default voice (none listed)'),
        voices.map(x => h('option', { value: x.voiceURI, selected: x.voiceURI === v.voiceURI }, `${x.name}${x.localService ? '' : ' (online)'}`))),
      h('select', { 'aria-label': 'Speed', onchange: e => set({ rate: Number(e.target.value) }, false) },
        [0.8, 0.9, 1, 1.1, 1.25, 1.5].map(r => h('option', { value: r, selected: r === v.rate }, `${r}×`))),
      h('button', {
        class: 'btn small', onclick: () => {
          unlockSpeech();
          const cur = state.settings.voice;
          speak(VOICE_SAMPLES[lang.split('-')[0]] || 'Two eggs and toast, about 350 calories.', { lang, voiceURI: cur.voiceURI, rate: cur.rate });
        },
      }, 'Test')) : null,
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: v.handsFree, onchange: e => set({ handsFree: e.target.checked }, false) }), ' Hands-free: start listening again after the AI speaks'),
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: v.autoSend, onchange: e => set({ autoSend: e.target.checked }, false) }), ' Dictation button: send as soon as I stop talking (off = put the text in the box to edit)'),
    h('p', { class: 'muted small' }, 'Voice mode: tap “Voice” on the Log screen. Say what you ate, answer the AI’s questions, then say “log it” to save or “cancel” to start over.'));
}

// Voices load asynchronously in some browsers; refresh the Settings list when they arrive.
if ('speechSynthesis' in window) {
  speechSynthesis.addEventListener?.('voiceschanged', () => { if (state.view === 'settings' && state.settingsTab === 'ai') render(); });
}

const SETTINGS_TABS = [
  { id: 'goals', label: 'Goals' },
  { id: 'ai', label: 'AI' },
  { id: 'cost', label: 'Cost' },
  { id: 'data', label: 'Data' },
];

// First visit: AI if no key is set yet (nothing works without one), otherwise Goals.
function defaultSettingsTab() {
  return state.keys[state.settings.provider] || MOCK ? 'goals' : 'ai';
}

function customNutrientForm() {
  const label = h('input', { placeholder: 'Name, e.g. Leucine', 'aria-label': 'Custom nutrient name' });
  const unit = h('input', { placeholder: 'Unit, e.g. g', 'aria-label': 'Unit', class: 'unit-input' });
  const hint = h('input', { placeholder: 'Note for the AI (optional)', 'aria-label': 'Note for the AI' });
  return h('div', { class: 'custom-form' },
    h('div', { class: 'field-label' }, 'Custom nutrient'),
    h('div', { class: 'row' }, label, unit),
    hint,
    h('button', {
      class: 'btn small', onclick: async () => {
        const l = label.value.trim(), u = unit.value.trim();
        if (!l || !u) { toast('Name and unit are required', 'error'); return; }
        let id = slugify(l);
        if (id === 'c_' || state.settings.nutrients[id] || CATALOG.some(n => n.id === id)) id = `${id}_${Date.now().toString(36)}`;
        state.settings.custom.push({ id, label: l, unit: u, hint: hint.value.trim() || undefined });
        state.settings.nutrients[id] = { tracked: true, goal: null, goalType: 'none' };
        state.settings.order.push(id);
        await saveSettings(); toast(`Added ${l}`); render();
      },
    }, 'Add custom nutrient'));
}

const PRICE_SOURCE = { list: 'list price', unverified: 'unverified, check the provider’s pricing page', yours: 'your price' };

function priceEditor(model) {
  if (!model) return null;
  const st = state.settings;
  const p = priceFor(model, st.priceOverrides);
  const usd = v => `$${Number(v).toFixed(v < 1 ? 2 : 2).replace(/\.00$/, '')}`;
  const summary = p
    ? `Price: ${usd(p.in)} in / ${usd(p.out)} out per 1M tokens (${PRICE_SOURCE[p.source]})`
    : 'Price unknown for this model. Set it to see costs.';
  const inI = h('input', { type: 'number', inputmode: 'decimal', step: 'any', min: '0', value: p?.in ?? '', 'aria-label': 'Input price per million tokens', class: 'price-input' });
  const outI = h('input', { type: 'number', inputmode: 'decimal', step: 'any', min: '0', value: p?.out ?? '', 'aria-label': 'Output price per million tokens', class: 'price-input' });
  return h('details', { class: 'price', open: !p },
    h('summary', { class: 'small' }, summary),
    h('div', { class: 'row' },
      h('label', { class: 'small' }, 'In $ ', inI),
      h('label', { class: 'small' }, 'Out $ ', outI),
      h('button', {
        class: 'btn small', onclick: async () => {
          const i = Number(inI.value), o = Number(outI.value);
          if (inI.value === '' || outI.value === '' || !(i >= 0) || !(o >= 0)) { toast('Enter both prices', 'error'); return; }
          st.priceOverrides = { ...st.priceOverrides, [model]: { in: i, out: o } };
          await saveSettings(); toast('Price saved'); render();
        },
      }, 'Save'),
      st.priceOverrides[model] ? h('button', {
        class: 'link small', onclick: async () => {
          const { [model]: _drop, ...rest } = st.priceOverrides;
          st.priceOverrides = rest; await saveSettings(); render();
        },
      }, 'use default') : null),
    h('span', { class: 'muted small' }, 'USD per million tokens. Costs everywhere in the app, including past ones, use these prices.'));
}

function aggUsage(recs) {
  const a = { requests: 0, input: 0, output: 0, cost: 0, unpriced: 0, seconds: 0 };
  for (const u of recs) {
    const c = usageCost(u);
    a.requests++;
    a.seconds += u.seconds || 0;
    a.input += (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
    a.output += u.output || 0;
    if (c === null) a.unpriced++; else a.cost += c;
  }
  return a;
}

function costText(a) {
  if (!a.requests) return '$0';
  if (a.unpriced === a.requests) return 'price not set';
  return `${fmtUSD(a.cost)}${a.unpriced ? '*' : ''}`;
}

async function usageCard() {
  const all = await db.allUsage();
  const today = isoDate();
  const month = today.slice(0, 7);
  const firstOfMonth = parseDate(`${month}-01`);
  const lastMonthDay = new Date(firstOfMonth); lastMonthDay.setDate(0);
  const lastMonth = isoDate(lastMonthDay).slice(0, 7);
  const daysInMonth = new Date(firstOfMonth.getFullYear(), firstOfMonth.getMonth() + 1, 0).getDate();
  const dayOfMonth = Number(today.slice(8, 10));

  const monthRecs = all.filter(u => (u.date || '').startsWith(month));
  const tToday = aggUsage(all.filter(u => u.date === today));
  const tMonth = aggUsage(monthRecs);
  const tLast = aggUsage(all.filter(u => (u.date || '').startsWith(lastMonth)));
  const tAll = aggUsage(all);
  const projected = tMonth.requests && dayOfMonth >= 3 ? (tMonth.cost / dayOfMonth) * daysInMonth : null;

  // Cost per logged meal: all logging calls this month (abandoned chats included) over AI-logged entries.
  const monthEntries = await db.entriesBetween(`${month}-01`, `${month}-31`);
  const aiMeals = monthEntries.filter(e => e.ai?.requests).length;
  const logCost = aggUsage(monthRecs.filter(u => u.purpose === 'log' || u.purpose === 'voice' || u.purpose === 'label'));
  const perMeal = aiMeals ? logCost.cost / aiMeals : null;

  const byModel = new Map();
  for (const u of monthRecs) {
    if (!byModel.has(u.model)) byModel.set(u.model, []);
    byModel.get(u.model).push(u);
  }
  const modelRows = [...byModel.entries()].map(([model, recs]) => ({ model, ...aggUsage(recs) })).sort((a, b) => b.cost - a.cost);
  const monthName = firstOfMonth.toLocaleDateString(undefined, { month: 'long' });

  return h('section', { class: 'card' },
    h('h2', null, 'AI usage & cost'),
    h('div', { class: 'stat-row' },
      h('div', { class: 'stat' }, h('div', { class: 'stat-num' }, costText(tToday)), h('div', { class: 'muted small' }, 'today')),
      h('div', { class: 'stat' }, h('div', { class: 'stat-num' }, costText(tMonth)), h('div', { class: 'muted small' }, `in ${monthName} · ${tMonth.requests} request${tMonth.requests === 1 ? '' : 's'}`)),
      projected !== null ? h('div', { class: 'stat' }, h('div', { class: 'stat-num muted' }, `~${fmtUSD(projected)}`), h('div', { class: 'muted small' }, 'month at this pace')) : null),
    h('p', { class: 'small' },
      perMeal !== null ? `≈ ${fmtUSD(perMeal)} per logged meal this month (${aiMeals} meal${aiMeals === 1 ? '' : 's'}, abandoned chats included). ` : '',
      `Last month ${costText(tLast)} · all time ${costText(tAll)}.`),
    modelRows.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'stable' },
      h('thead', null, h('tr', null, h('th', null, 'Model'), h('th', null, 'Requests'), h('th', null, 'Tokens in / out'), h('th', null, 'Cost'))),
      h('tbody', null, modelRows.map(r => h('tr', null,
        h('td', null, r.model), h('td', null, String(r.requests)),
        h('td', null, r.seconds && !r.input ? (r.seconds < 60 ? `${Math.round(r.seconds)} s audio` : `${(r.seconds / 60).toFixed(1)} min audio`) : `${fmtTokens(r.input)} / ${fmtTokens(r.output)}`), h('td', null, costText(r))))))) : null,
    h('p', { class: 'muted small' },
      'Estimated from the token counts the provider reports with each reply, times the prices above. Failed requests the provider billed are included. ',
      tAll.unpriced ? '* Some requests used a model with no price set and are not counted. ' : '',
      'Your provider’s billing page is the final word.'),
    all.length ? h('div', { class: 'btn-row' }, h('button', {
      class: 'btn small danger', onclick: async () => {
        if (!confirm(`Clear the usage history (${all.length} records)? Logged entries keep their own cost notes.`)) return;
        await db.clearUsage(); toast('Usage history cleared'); render();
      },
    }, 'Clear usage history')) : null);
}

async function testConnection() {
  const out = document.getElementById('test-result');
  out.textContent = 'Testing…';
  try {
    let cost = 0;
    const onUsage = async u => { await recordUsage(u, 'test'); cost += usageCost(u) ?? 0; };
    const res = MOCK ? await mockTurn({ settings: state.settings, conversation: [{ role: 'user', content: 'x' }, { role: 'assistant' }, { role: 'user', content: 'y' }], onUsage })
      : await runTurn({ settings: state.settings, keys: state.keys, conversation: [{ role: 'user', content: '1 medium apple (180 g)' }], history: [], now: new Date().toString(), onUsage });
    const kcal = sumNutrient(res.turn.items, 'calories').value;
    out.textContent = (res.turn.kind === 'proposal' ? `OK (${res.model}): 1 apple ≈ ${fmt(kcal, 'kcal')} kcal` : `OK (${res.model}), replied with a question`) + ` · this test cost ${fmtUSD(cost)}`;
  } catch (err) {
    out.textContent = humanError(err);
  }
}

// ---------------------------------------------------------------- Export / import

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------------------------------------------------------- account & sync

const acct = { step: 'email', email: '', busy: false, error: '', confirm: null, joining: false };

function agoText(iso) {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

let syncTimer = null;
function scheduleSync(delay = 2500) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => runSync({ quiet: true }), delay);
}

async function runSync({ quiet = false } = {}) {
  if (!cloudEnabled() || !(await currentUser())) return null;
  try {
    const r = await syncNow();
    if (r.changed.has('settings')) state.settings = normalizeSettings(await db.get('settings'));
    // Re-render views that show synced data; never the Log view, which would reset typing.
    if (r.changed.size && !isChatView(state.view)) render();
    else if (state.view === 'settings' && state.settingsTab === 'data') render();
    if (!quiet) toast(r.pulled || r.pushed ? `Synced (${r.pushed} up, ${r.pulled} down)` : 'Up to date');
    return r;
  } catch (err) {
    if (!quiet) toast(`Sync failed: ${err.message}`, 'error');
    if (state.view === 'settings' && state.settingsTab === 'data') render();
    return null;
  }
}

// ---- confirmation sheet: explains a data move before it happens, then shows its progress

let sheet = null;
function closeSheet() {
  if (!sheet || sheet.busy) return;
  sheet.el.remove(); document.removeEventListener('keydown', sheetKeys); sheet = null;
}
function sheetKeys(e) { if (e.key === 'Escape') closeSheet(); }

// run(step) does the work; step(text) shows progress. A thrown error is shown in the sheet,
// which stays open so the user can retry or cancel.
function confirmSheet({ title, body, confirmLabel, danger = false, run }) {
  closeSheet();
  const el = h('div', { class: 'sheet-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, onclick: e => { if (e.target === el) closeSheet(); } });
  sheet = { el, busy: false };
  const status = h('div', { class: 'sheet-status', role: 'status' });
  const ok = h('button', { class: `btn ${danger ? 'danger' : 'primary'}` }, confirmLabel);
  const cancel = h('button', { class: 'btn ghost' }, 'Cancel');
  cancel.onclick = closeSheet;
  ok.onclick = async () => {
    const mine = sheet;
    mine.busy = true; ok.disabled = cancel.disabled = true; status.className = 'sheet-status muted';
    const step = text => { status.replaceChildren(h('span', { class: 'dots' }, h('i'), h('i'), h('i')), ` ${text}`); };
    step('Working…');
    try {
      await run(step);
      mine.busy = false; closeSheet();
    } catch (err) {
      mine.busy = false; ok.disabled = cancel.disabled = false;
      status.className = 'sheet-status error-box'; status.textContent = err.message;
    }
  };
  el.append(h('div', { class: 'sheet-panel' }, h('h2', null, title), body.map(t => h('p', null, t)), status, h('div', { class: 'btn-col' }, ok, cancel)));
  document.body.append(el);
  document.addEventListener('keydown', sheetKeys);
  ok.focus();
}

// A read-only sheet with a Close button.
function infoSheet(title, content) {
  closeSheet();
  const el = h('div', { class: 'sheet-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title, onclick: e => { if (e.target === el) closeSheet(); } });
  sheet = { el, busy: false };
  const close = h('button', { class: 'btn small', onclick: closeSheet }, 'Close');
  el.append(h('div', { class: 'sheet-panel' }, h('div', { class: 'scan-head' }, h('h2', null, title), close), content));
  document.body.append(el);
  document.addEventListener('keydown', sheetKeys);
  close.focus();
}

async function localCounts() {
  const [e, p, u, r] = await Promise.all([db.allEntries(), db.allProducts(), db.allUsage(), db.allRecipes()]);
  return { entries: e.length, products: p.length, usage: u.length, recipes: r.length };
}
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

async function askMoveToCloud() {
  const c = await localCounts();
  const parts = [c.entries && plural(c.entries, 'entry', 'entries'), c.recipes && plural(c.recipes, 'recipe'), c.products && plural(c.products, 'saved product')].filter(Boolean);
  const what = parts.length
    ? `Your ${parts.join(', ')} and settings`
    : 'Your settings, and everything you log from now on,';
  confirmSheet({
    title: 'Move your data to the cloud?',
    body: [
      `${what} will be uploaded to a Food Log account, stored with Supabase in the EU.`,
      'This device keeps a copy, so the app still works offline. Every device you sign in on gets the same diary.',
      'Your AI keys stay on this device and are never uploaded. If the account already has data, the two are merged.',
    ],
    confirmLabel: 'Continue',
    run: async () => { acct.joining = true; acct.step = 'email'; acct.error = ''; render(); },
  });
}

async function askMoveToDevice(email) {
  const c = await localCounts();
  confirmSheet({
    title: 'Move your data to this device?',
    body: [
      `Everything in ${email}'s account will be downloaded to this device. Once it is all here, it is deleted from the server together with the account.`,
      'Other devices signed in to this account stop syncing and keep the copy they have.',
      `From then on your diary (${plural(c.entries, 'entry', 'entries')} so far) is only on this device. Export a backup now and then.`,
      'Nutrition labels you shared stay available to other users, without your name.',
    ],
    confirmLabel: 'Move to this device',
    danger: true,
    run: async step => {
      const r = await moveToDevice(step);
      state.settings = normalizeSettings(await db.get('settings'));
      acct.confirm = null;
      toast(`Moved to this device (${r.downloaded} items). The account is deleted.`);
      render();
    },
  });
}

async function askLeaveSignedOut(email) {
  const c = await localCounts();
  confirmSheet({
    title: 'Stop syncing on this device?',
    body: [
      `This device keeps its ${plural(c.entries, 'entry', 'entries')} and works on its own from now on.`,
      `You are signed out of ${email}, so the account and its data on the server stay as they are. To move them here and delete them from the server, sign in first.`,
    ],
    confirmLabel: 'Stop syncing',
    run: async () => { await stopSyncing(); toast('This device now stores your data on its own'); render(); },
  });
}

// Storage: on this device only, or in the cloud (an account, with a full copy kept here).
async function storageCard() {
  const user = await currentUser();
  const st = await syncState();
  const linked = !!st?.userId;
  const cloud = linked || acct.joining;
  const pending = linked ? (await db.pendingChanges()).length : 0;
  const busy = acct.busy;
  const errorLine = acct.error ? h('div', { class: 'error-box' }, acct.error) : null;

  const toggle = h('div', { class: 'segmented storage-toggle', role: 'radiogroup', 'aria-label': 'Where your data is stored' },
    h('button', {
      class: cloud ? '' : 'active', role: 'radio', 'aria-checked': String(!cloud), disabled: busy,
      onclick: () => {
        if (!cloud) return;
        if (!linked) { acct.joining = false; acct.error = ''; render(); }
        else if (user) askMoveToDevice(user.email);
        else askLeaveSignedOut(st.email);
      },
    }, 'This device'),
    h('button', {
      class: cloud ? 'active' : '', role: 'radio', 'aria-checked': String(cloud), disabled: busy,
      onclick: () => { if (!cloud) askMoveToCloud(); },
    }, 'Cloud'));
  const card = (...kids) => h('section', { class: 'card account' }, h('h2', null, 'Storage'), toggle, kids);

  if (!cloud) {
    return card(h('p', { class: 'muted small' }, 'Your diary, recipes, saved products and settings are stored only on this device. Export a backup now and then: a lost or reset phone loses them. Choose Cloud to keep them in an account and use them on several devices.'));
  }

  if (user) {
    const sharing = h('label', { class: 'check' }, h('input', {
      type: 'checkbox', checked: state.settings.shareLabels !== false,
      onchange: async e => { state.settings.shareLabels = e.target.checked; await saveSettings(); },
    }), ' Share nutrition labels I photograph with other users (only the product and its values, nothing about you)');
    let actions;
    if (acct.confirm === 'signout') {
      actions = h('div', { class: 'btn-col' },
        h('p', { class: 'small' }, `Sign out on this device only? ${user.email}'s account keeps its data, and other devices keep syncing.`),
        h('button', { class: 'btn', disabled: busy, onclick: () => accountAction(() => signOut({ wipe: false }), 'Signed out. The copy stays on this device.') }, 'Sign out, keep a copy on this device'),
        h('button', { class: 'btn danger', disabled: busy, onclick: () => accountAction(() => signOut({ wipe: true }), 'Signed out and removed from this device', true) }, 'Sign out and remove the data from this device'),
        h('button', { class: 'btn ghost', onclick: () => { acct.confirm = null; render(); } }, 'Cancel'));
    } else {
      actions = h('div', { class: 'btn-row' },
        h('button', { class: 'btn small primary', disabled: busy, onclick: async () => { acct.busy = true; render(); await runSync(); acct.busy = false; render(); } }, busy ? 'Syncing…' : 'Sync now'),
        h('button', { class: 'btn small', onclick: () => { acct.confirm = 'signout'; render(); } }, 'Sign out of this device'));
    }
    return card(
      h('p', null, 'Synced with ', h('b', null, user.email)),
      h('p', { class: 'muted small' }, `Last synced ${agoText(st?.lastSyncAt)}${pending ? ` · ${plural(pending, 'change')} waiting to upload` : ''}. This device keeps a full copy for offline use. Your AI keys stay on each device and are never uploaded.`),
      st?.lastError ? h('div', { class: 'error-box' }, `Last sync failed: ${st.lastError}`) : null,
      errorLine, actions, sharing);
  }

  // Cloud chosen but not signed in: finishing a move to the cloud, or a session that ended.
  const intro = linked
    ? h('p', { class: 'small' }, `Signed out of ${st.email}. Sign in again to keep syncing, or choose This device to keep using the copy here on its own.`)
    : h('p', { class: 'small' }, 'Sign in with your email to finish moving your data to the cloud. New here? The same step creates your account.');
  let form;
  if (acct.step === 'email') {
    const email = h('input', { type: 'email', autocomplete: 'email', inputmode: 'email', placeholder: 'you@example.com', value: acct.email || st?.email || '', 'aria-label': 'Email' });
    const go = async () => {
      const v = email.value.trim();
      if (!/^\S+@\S+\.\S+$/.test(v)) { acct.error = 'Enter your email address.'; render(); return; }
      acct.email = v; acct.busy = true; acct.error = ''; render();
      try { await sendCode(v); acct.step = 'code'; } catch (err) { acct.error = err.message; }
      acct.busy = false; render();
    };
    email.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
    if (!linked) setTimeout(() => { if (!email.value) email.focus(); }, 30);
    form = h('div', { class: 'signin' }, email, h('button', { class: 'btn primary', disabled: busy, onclick: go }, busy ? 'Sending…' : 'Email me a code'));
  } else {
    const code = h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '10', placeholder: '6-digit code', 'aria-label': 'Code from the email' });
    const go = async () => {
      acct.busy = true; acct.error = ''; render();
      try {
        const { session, otherAccount } = await verifyCode(acct.email, code.value);
        let wipe = false;
        if (otherAccount) {
          if (!confirm(`This device still holds the diary of ${otherAccount}. Remove it from this device and sign in as ${acct.email}?`)) { acct.busy = false; render(); return; }
          wipe = true;
        }
        await adoptSession(session, { wipe });
        acct.step = 'email'; acct.busy = false; acct.joining = false;
        const r = await runSync({ quiet: true });
        state.settings = normalizeSettings(await db.get('settings'));
        toast(r ? `Your data is in the cloud (${plural(r.pushed, 'item')} uploaded)` : 'Signed in');
      } catch (err) { acct.error = err.status === 403 || /expired|invalid/i.test(err.message) ? 'That code is wrong or has expired. Try again or request a new one.' : err.message; acct.busy = false; }
      render();
    };
    code.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
    setTimeout(() => code.focus(), 30);
    form = h('div', null,
      h('p', { class: 'small' }, `We emailed a code to ${acct.email}. It expires in 10 minutes.`),
      h('div', { class: 'signin' }, code, h('button', { class: 'btn primary', disabled: busy, onclick: go }, busy ? 'Signing in…' : 'Sign in')),
      h('button', { class: 'link small', onclick: () => { acct.step = 'email'; acct.error = ''; render(); } }, 'Use a different email or resend'));
  }
  return card(intro, errorLine, form,
    linked ? h('button', {
      class: 'link danger small', onclick: async () => {
        if (!confirm(`Remove ${st.email}'s diary from this device? It stays in the account.`)) return;
        await signOut({ wipe: true }); state.settings = normalizeSettings(await db.get('settings')); toast('Removed from this device'); render();
      },
    }, `Remove ${st.email}'s data from this device`) : null);
}

async function accountAction(fn, message, reloadSettings = false) {
  acct.busy = true; render();
  try {
    await fn();
    if (reloadSettings) state.settings = normalizeSettings(await db.get('settings'));
    acct.confirm = null; toast(message);
  } catch (err) { acct.error = err.message; }
  acct.busy = false; render();
}

async function productsCard() {
  const list = (await db.allProducts()).sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  return h('section', { class: 'card' },
    h('h2', null, 'Saved products'),
    h('p', { class: 'muted small' }, list.length
      ? `${list.length} scanned product${list.length === 1 ? '' : 's'}, with values per 100 g or ml. Scanning one again uses these values, even offline.`
      : 'Products you scan are saved here, so scanning them again is instant and works offline.'),
    list.length ? h('div', { class: 'product-list' }, list.map(pr => h('div', { class: 'product-row' },
      h('div', { class: 'product-main' },
        h('div', null, pr.name || `Product ${pr.code}`),
        h('div', { class: 'muted small' }, `${pr.code} · ${pr.source === 'label' ? 'label photo' : 'Open Food Facts'} · ${fmt(pr.per100?.calories, 'kcal')} kcal per 100 ${pr.unit}`)),
      h('button', {
        class: 'link danger small', onclick: async () => {
          if (!confirm(`Forget ${pr.name || pr.code}? Entries already logged keep their values.`)) return;
          await db.deleteProduct(pr.code); toast('Product removed'); render();
        },
      }, 'remove')))) : null);
}

async function exportJSON() {
  const entries = await db.allEntries();
  const payload = {
    format: 'food-log-backup', formatVersion: 1, app: APP_VERSION,
    exportedAt: localTimestamp(), timeZone: timeZone(),
    note: 'Nutrient values are per item as eaten; null = unknown (not estimated), never zero. Units per nutrient are listed in nutrients[].',
    nutrients: allNutrients(state.settings).map(({ id, label, unit, hint }) => ({ id, label, unit, hint })),
    settings: state.settings,          // API keys are deliberately not included
    entries: entries.sort((a, b) => (a.loggedAt || '').localeCompare(b.loggedAt || '')),
    usage: (await db.allUsage()).sort((a, b) => (a.at || '').localeCompare(b.at || '')),
    products: (await db.allProducts()).sort((a, b) => a.code.localeCompare(b.code)),
    recipes: (await db.allRecipes()).sort((a, b) => a.name.localeCompare(b.name)),
  };
  download(`${isoDate()}-food-log-backup.json`, JSON.stringify(payload, null, 1), 'application/json');
}

async function exportDailyCSV() {
  const entries = await db.allEntries();
  if (!entries.length) { toast('Nothing to export'); return; }
  const dates = entries.map(e => e.date).sort();
  const all = allNutrients(state.settings);
  const days = dailyTotals(entries, dates[0], dates[dates.length - 1], all.map(n => n.id)).filter(d => d.logged);
  const rows = [['date', 'entries', ...all.flatMap(n => [`${n.id}_${n.unit}`, `${n.id}_items_known`])]];
  for (const d of days) rows.push([d.date, d.entries, ...all.flatMap(n => [d.totals[n.id].value === null ? '' : Math.round(d.totals[n.id].value * 100) / 100, `${d.totals[n.id].known}/${d.totals[n.id].total}`])]);
  download(`${isoDate()}-food-log-daily.csv`, toCSV(rows), 'text/csv');
}

async function exportItemsCSV() {
  const entries = (await db.allEntries()).sort((a, b) => (a.loggedAt || '').localeCompare(b.loggedAt || ''));
  if (!entries.length) { toast('Nothing to export'); return; }
  const all = allNutrients(state.settings);
  const rows = [['entry_id', 'date', 'logged_at', 'time_zone', 'meal', 'entry_text', 'item', 'amount', 'quantity', 'unit', 'grams', 'confidence', 'source', 'barcode', ...all.map(n => `${n.id}_${n.unit}`)]];
  for (const e of entries) for (const it of e.items) {
    rows.push([e.id, e.date, e.loggedAt, e.timeZone, e.meal, e.text, it.name, it.amount, it.quantity ?? '', it.unit ?? '', it.grams, it.confidence, it.source || 'ai', it.barcode || '', ...all.map(n => it.nutrients?.[n.id] ?? '')]);
  }
  download(`${isoDate()}-food-log-items.csv`, toCSV(rows), 'text/csv');
}

async function importJSON(file) {
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data.format !== 'food-log-backup' || !Array.isArray(data.entries)) throw new Error('Not a Food Log backup file.');
    const existing = new Set((await db.allEntries()).map(e => e.id));
    const fresh = data.entries.filter(e => e && e.id && e.date && Array.isArray(e.items));
    const added = fresh.filter(e => !existing.has(e.id)).length;
    if (!confirm(`Import ${fresh.length} entries (${added} new, ${fresh.length - added} will overwrite entries with the same id)?${data.settings ? ' Settings in the file will replace your current settings.' : ''}`)) return;
    for (const e of fresh) await db.putEntry(e);
    for (const u of Array.isArray(data.usage) ? data.usage : []) if (u && u.id && u.date) await db.addUsage(u);
    for (const pr of Array.isArray(data.products) ? data.products : []) if (pr && pr.code && pr.per100) await db.putProduct(pr);
    for (const r of Array.isArray(data.recipes) ? data.recipes : []) if (r && r.id && r.name && Array.isArray(r.items)) await db.putRecipe(r);
    if (data.settings) { state.settings = normalizeSettings(data.settings); await saveSettings(); }
    const nr = Array.isArray(data.recipes) ? data.recipes.length : 0;
    toast(`Imported ${fresh.length} entries${nr ? ` and ${plural(nr, 'recipe')}` : ''}`);
    render();
  } catch (err) {
    toast(`Import failed: ${err.message}`, 'error');
  }
}

async function deleteAll() {
  const n = (await db.allEntries()).length;
  if (!n) { toast('Nothing to delete'); return; }
  const synced = cloudEnabled() && await currentUser();
  if (!confirm(`Delete all ${n} entries ${synced ? 'from this device, your account and every device that syncs with it' : 'from this device'}? Export a backup first if you want to keep them.`)) return;
  if (prompt('Type DELETE to confirm') !== 'DELETE') return;
  await db.clearEntries();
  toast('All entries deleted');
  render();
}

// ---------------------------------------------------------------- boot

async function init() {
  state.settings = normalizeSettings(await db.get('settings'));
  state.keys = (await db.get('keys')) || {};
  setOnChange(() => scheduleSync());
  const linked = await initCloud();
  applyHash();
  document.querySelectorAll('.tabbar button').forEach(b => b.addEventListener('click', () => {
    if (b.dataset.view === 'add') startAdd(); else go(b.dataset.view);
  }));
  // Refresh "Today" when the app comes back to the foreground on a new day.
  let lastToday = isoDate();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && isoDate() !== lastToday) {
      if (state.date === lastToday) state.date = isoDate();
      lastToday = isoDate();
      if (state.view === 'diary') render();
    }
  });
  await render();
  requestPersistence();
  if (cloudEnabled()) {
    if (linked) runSync({ quiet: true });
    // runSync is a no-op while signed out, so these can stay attached.
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') scheduleSync(300); });
    window.addEventListener('online', () => scheduleSync(300));
  }
  if ('serviceWorker' in navigator && !MOCK && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

init().catch(err => {
  document.getElementById('main').replaceChildren(h('div', { class: 'error-box' }, `Failed to start: ${err.message}`));
});

// Exposed for debugging in the console.
window.foodLog = { state, db, daysBetween, runSync };
