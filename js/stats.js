// Date helpers and range aggregation. All dates are the phone's local calendar date.

import { sumNutrient } from './nutrients.js';

export function isoDate(d = new Date()) {
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
export function parseDate(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
export function addDays(s, n) { const d = parseDate(s); d.setDate(d.getDate() + n); return isoDate(d); }
export function daysBetween(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}
export function prettyDate(s, today = isoDate()) {
  if (s === today) return 'Today';
  if (s === addDays(today, -1)) return 'Yesterday';
  if (s === addDays(today, 1)) return 'Tomorrow';
  return parseDate(s).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: s.slice(0, 4) === today.slice(0, 4) ? undefined : 'numeric' });
}
export function localTimestamp(date = new Date()) {
  // ISO-8601 with the local UTC offset, e.g. 2026-12-04T13:05:00+02:00
  const off = -date.getTimezoneOffset(), sign = off >= 0 ? '+' : '-', a = Math.abs(off);
  const pad = n => String(n).padStart(2, '0');
  return `${isoDate(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}
export function timeZone() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return null; } }

export function entryItems(entries) { return entries.flatMap(e => e.items || []); }

// Per-day totals for the given nutrient ids. Days without entries are present with logged:false.
export function dailyTotals(entries, from, to, ids) {
  const byDate = new Map();
  for (const e of entries) {
    if (!byDate.has(e.date)) byDate.set(e.date, []);
    byDate.get(e.date).push(e);
  }
  return daysBetween(from, to).map(date => {
    const es = byDate.get(date) || [];
    const items = entryItems(es);
    const totals = {};
    for (const id of ids) totals[id] = sumNutrient(items, id);
    return { date, logged: es.length > 0, entries: es.length, totals };
  });
}

// Range summary: averages are over LOGGED days only. A day with nothing logged means
// "did not log", not "ate nothing", so including it would drag every average down.
export function rangeSummary(days, nutrients, goalStatusFn) {
  const logged = days.filter(d => d.logged);
  return nutrients.map(n => {
    const vals = logged.map(d => d.totals[n.id].value).filter(v => v !== null);
    const total = vals.reduce((a, b) => a + b, 0);
    const avg = vals.length ? total / vals.length : null;
    let onGoal = 0, judged = 0;
    for (const d of logged) {
      const st = goalStatusFn(d.totals[n.id].value, n.goal, n.goalType);
      if (st) { judged++; if (st === 'good') onGoal++; }
    }
    return { ...n, avg, total: vals.length ? total : null, daysWithValue: vals.length, onGoal, judged };
  });
}

export function topFoods(entries, id = 'calories', limit = 10) {
  const m = new Map();
  for (const it of entryItems(entries)) {
    const key = it.name.trim().toLowerCase();
    const cur = m.get(key) || { name: it.name.trim(), count: 0, value: 0 };
    cur.count++;
    if (typeof it.nutrients?.[id] === 'number') cur.value += it.nutrients[id];
    m.set(key, cur);
  }
  return [...m.values()].sort((a, b) => b.value - a.value).slice(0, limit);
}

export function mealSplit(entries, meals, id = 'calories') {
  const m = new Map();
  for (const e of entries) {
    const key = e.meal || 'Other';
    const v = sumNutrient(e.items || [], id).value || 0;
    m.set(key, (m.get(key) || 0) + v);
  }
  const order = [...meals, ...[...m.keys()].filter(k => !meals.includes(k))];
  const total = [...m.values()].reduce((a, b) => a + b, 0);
  return order.filter(k => m.has(k)).map(k => ({ meal: k, value: m.get(k), share: total ? m.get(k) / total : 0 }));
}

// Compact list of recently logged foods, sent to the AI so repeat foods get consistent values.
export function historyLines(entries, limit = 40) {
  const m = new Map();
  for (const e of [...entries].sort((a, b) => (b.loggedAt || '').localeCompare(a.loggedAt || ''))) {
    for (const it of e.items || []) {
      const key = it.name.trim().toLowerCase();
      if (!m.has(key)) m.set(key, { it, count: 0 });
      m.get(key).count++;
    }
  }
  return [...m.values()].sort((a, b) => b.count - a.count).slice(0, limit).map(({ it }) => itemLine(it));
}

function itemLine(it) {
  const r = v => (typeof v === 'number' ? Math.round(v * 10) / 10 : '?');
  const n = it.nutrients || {};
  return `${it.name} | ${it.amount}${it.grams ? ` (${Math.round(it.grams)} g)` : ''} | ${r(n.calories)} kcal, ${r(n.protein)} P, ${r(n.carbs)} C, ${r(n.fat)} F`;
}

// Everything logged on one day, in time order, with the user's own words, so the AI can
// resolve references like "the other half of what I had at lunch". excludeId skips the
// entry being edited, which is already in the conversation.
export function dayLogLines(entries, excludeId = null) {
  return entries
    .filter(e => e.id !== excludeId)
    .sort((a, b) => (a.time || '').localeCompare(b.time || '') || (a.createdAt || '').localeCompare(b.createdAt || ''))
    .flatMap(e => {
      const said = (e.text || e.title || '').replace(/\s+/g, ' ').trim();
      return [
        `${e.time || '??:??'}${e.meal ? ` ${e.meal}` : ''}${said ? `: "${said}"` : ''}`,
        ...(e.items || []).map(it => `  - ${itemLine(it)}`),
      ];
    });
}

export function toCSV(rows) {
  const esc = v => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map(r => r.map(esc).join(',')).join('\n');
}
