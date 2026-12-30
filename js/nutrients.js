// Nutrient catalog, default settings, and nutrient arithmetic.
//
// Every nutrient value in the app is either a number or null.
// null means "unknown / not estimated" and is never treated as 0:
// sums over items report how many items actually carried a value.

export const CATALOG = [
  { id: 'calories',    label: 'Calories',        unit: 'kcal', group: 'Energy' },
  { id: 'protein',     label: 'Protein',         unit: 'g',    group: 'Macros' },
  { id: 'carbs',       label: 'Carbs',           unit: 'g',    group: 'Macros', hint: 'total carbohydrate, including fiber' },
  { id: 'fat',         label: 'Fat',             unit: 'g',    group: 'Macros', hint: 'total fat' },
  { id: 'fiber',       label: 'Fiber',           unit: 'g',    group: 'Carbs & fats' },
  { id: 'net_carbs',   label: 'Net carbs',       unit: 'g',    group: 'Carbs & fats', hint: 'absorbed carbohydrate: total carbs minus fiber, minus sugar alcohols and allulose (erythritol and allulose in full, maltitol and other sugar alcohols about half)' },
  { id: 'sugar',       label: 'Sugars',          unit: 'g',    group: 'Carbs & fats', hint: 'total sugars' },
  { id: 'added_sugar', label: 'Added sugar',     unit: 'g',    group: 'Carbs & fats' },
  { id: 'sat_fat',     label: 'Saturated fat',   unit: 'g',    group: 'Carbs & fats' },
  { id: 'mono_fat',    label: 'Monounsat. fat',  unit: 'g',    group: 'Carbs & fats' },
  { id: 'poly_fat',    label: 'Polyunsat. fat',  unit: 'g',    group: 'Carbs & fats' },
  { id: 'trans_fat',   label: 'Trans fat',       unit: 'g',    group: 'Carbs & fats' },
  { id: 'omega3',      label: 'Omega-3',         unit: 'g',    group: 'Carbs & fats', hint: 'total omega-3 (ALA + EPA + DHA)' },
  { id: 'cholesterol', label: 'Cholesterol',     unit: 'mg',   group: 'Carbs & fats' },
  { id: 'sodium',      label: 'Sodium',          unit: 'mg',   group: 'Minerals' },
  { id: 'potassium',   label: 'Potassium',       unit: 'mg',   group: 'Minerals' },
  { id: 'calcium',     label: 'Calcium',         unit: 'mg',   group: 'Minerals' },
  { id: 'iron',        label: 'Iron',            unit: 'mg',   group: 'Minerals' },
  { id: 'magnesium',   label: 'Magnesium',       unit: 'mg',   group: 'Minerals' },
  { id: 'zinc',        label: 'Zinc',            unit: 'mg',   group: 'Minerals' },
  { id: 'phosphorus',  label: 'Phosphorus',      unit: 'mg',   group: 'Minerals' },
  { id: 'vit_a',       label: 'Vitamin A',       unit: 'µg',   group: 'Vitamins', hint: 'µg RAE' },
  { id: 'vit_c',       label: 'Vitamin C',       unit: 'mg',   group: 'Vitamins' },
  { id: 'vit_d',       label: 'Vitamin D',       unit: 'µg',   group: 'Vitamins', hint: 'µg (1 µg = 40 IU)' },
  { id: 'vit_e',       label: 'Vitamin E',       unit: 'mg',   group: 'Vitamins', hint: 'mg alpha-tocopherol' },
  { id: 'vit_k',       label: 'Vitamin K',       unit: 'µg',   group: 'Vitamins' },
  { id: 'b12',         label: 'Vitamin B12',     unit: 'µg',   group: 'Vitamins' },
  { id: 'folate',      label: 'Folate',          unit: 'µg',   group: 'Vitamins', hint: 'µg DFE' },
  { id: 'caffeine',    label: 'Caffeine',        unit: 'mg',   group: 'Other' },
  { id: 'alcohol',     label: 'Alcohol',         unit: 'g',    group: 'Other', hint: 'grams of ethanol' },
  { id: 'water',       label: 'Water',           unit: 'ml',   group: 'Other', hint: 'total water content of food and drinks' },
];

// goalType: 'max' = stay under, 'min' = reach at least, 'target' = land near (±10%).
// Defaults are generic placeholders; the user sets real goals in Settings.
const DEFAULT_GOALS = {
  calories: { tracked: true, goal: 2200, goalType: 'target' },
  protein:  { tracked: true, goal: 140,  goalType: 'min' },
  carbs:    { tracked: true, goal: 220,  goalType: 'target' },
  fat:      { tracked: true, goal: 75,   goalType: 'target' },
  fiber:    { tracked: true, goal: 30,   goalType: 'min' },
  sugar:    { tracked: true, goal: 50,   goalType: 'max' },
  sat_fat:  { tracked: true, goal: 20,   goalType: 'max' },
  sodium:   { tracked: true, goal: 2300, goalType: 'max' },
  net_carbs:   { goal: 50, goalType: 'max' },
  added_sugar: { goal: 25, goalType: 'max' },
  trans_fat:   { goal: 2, goalType: 'max' },
  omega3:      { goal: 1.6, goalType: 'min' },
  cholesterol: { goal: 300, goalType: 'max' },
  potassium:   { goal: 3400, goalType: 'min' },
  calcium:     { goal: 1000, goalType: 'min' },
  iron:        { goal: 8, goalType: 'min' },
  magnesium:   { goal: 420, goalType: 'min' },
  zinc:        { goal: 11, goalType: 'min' },
  phosphorus:  { goal: 700, goalType: 'min' },
  vit_a:       { goal: 900, goalType: 'min' },
  vit_c:       { goal: 90, goalType: 'min' },
  vit_d:       { goal: 15, goalType: 'min' },
  vit_e:       { goal: 15, goalType: 'min' },
  vit_k:       { goal: 120, goalType: 'min' },
  b12:         { goal: 2.4, goalType: 'min' },
  folate:      { goal: 400, goalType: 'min' },
  caffeine:    { goal: 400, goalType: 'max' },
  alcohol:     { goal: 14, goalType: 'max' },
  water:       { goal: 3000, goalType: 'min' },
};

export const MACRO_IDS = ['protein', 'carbs', 'fat'];

export function defaultSettings() {
  const nutrients = {};
  for (const n of CATALOG) {
    const d = DEFAULT_GOALS[n.id] || {};
    nutrients[n.id] = { tracked: !!d.tracked, goal: d.goal ?? null, goalType: d.goalType || 'none' };
  }
  return {
    version: 1,
    provider: 'anthropic',           // anthropic | openai | compatible
    models: { anthropic: 'claude-opus-5-5', openai: 'gpt-5', compatible: '' },
    effort: 'medium',                // Anthropic effort: low | medium | high
    compatibleBaseUrl: 'https://openrouter.ai/api/v1',
    meals: ['Breakfast', 'Lunch', 'Dinner', 'Snack'],
    userContext: '',
    sendHistory: true,
    shareLabels: true,     // offer label-photo reads to other users (shared products)
    priceOverrides: {},              // model id -> {in, out} USD per 1M tokens
    voice: {
      engine: 'device',              // device | openai
      openaiModel: 'gpt-4o-transcribe',
      lang: '',                      // BCP-47; '' = the phone's language
      speak: true,                   // read AI replies aloud in voice mode
      handsFree: true,               // start listening again after the AI speaks
      autoSend: true,                // dictation: send as soon as you stop talking
      voiceURI: '',
      rate: 1,
    },
    nutrients,                       // per-id tracking + goals
    custom: [],                      // [{id, label, unit, hint}]
    order: CATALOG.map(n => n.id),   // display order of tracked nutrients
  };
}

// Merge stored settings over defaults so new catalog entries / fields appear after upgrades.
export function normalizeSettings(stored) {
  const d = defaultSettings();
  if (!stored) return d;
  const s = { ...d, ...stored, models: { ...d.models, ...(stored.models || {}) } };
  s.nutrients = { ...d.nutrients, ...(stored.nutrients || {}) };
  s.priceOverrides = stored.priceOverrides && typeof stored.priceOverrides === 'object' ? stored.priceOverrides : {};
  s.voice = { ...d.voice, ...(stored.voice || {}) };
  // v2: the old default transcription model was the mini one; move it to the better model.
  if (!s.voice.v) { if (s.voice.openaiModel === 'gpt-4o-mini-transcribe') s.voice.openaiModel = 'gpt-4o-transcribe'; s.voice.v = 2; }
  s.custom = Array.isArray(stored.custom) ? stored.custom : [];
  for (const c of s.custom) if (!s.nutrients[c.id]) s.nutrients[c.id] = { tracked: true, goal: null, goalType: 'none' };
  const known = new Set([...CATALOG.map(n => n.id), ...s.custom.map(c => c.id)]);
  const order = (stored.order || []).filter(id => known.has(id));
  // A nutrient new to the catalog goes after its catalog neighbour (net carbs after fiber), not last.
  CATALOG.forEach((n, i) => {
    if (order.includes(n.id)) return;
    const prev = CATALOG.slice(0, i).map(c => c.id).reverse().find(id => order.includes(id));
    order.splice(prev ? order.indexOf(prev) + 1 : 0, 0, n.id);
  });
  for (const id of known) if (!order.includes(id)) order.push(id);
  s.order = order;
  return s;
}

// All nutrients (catalog + custom), in the user's display order, with their settings merged in.
export function allNutrients(settings) {
  const byId = new Map(CATALOG.map(n => [n.id, n]));
  for (const c of settings.custom) byId.set(c.id, { ...c, group: 'Custom' });
  return settings.order
    .filter(id => byId.has(id))
    .map(id => ({ ...byId.get(id), ...settings.nutrients[id] }));
}

export function trackedNutrients(settings) {
  // Calories always come first when tracked; the rest follow the user's order.
  return allNutrients(settings).filter(n => n.tracked);
}

export function slugify(label) {
  return 'c_' + label.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30);
}

// Sum one nutrient over items. Returns {value, known, total}: value is null when no item carried it.
export function sumNutrient(items, id) {
  let value = null, known = 0;
  for (const it of items) {
    const v = it.nutrients?.[id];
    if (typeof v === 'number' && Number.isFinite(v)) { value = (value ?? 0) + v; known++; }
  }
  return { value, known, total: items.length };
}

export function sumAll(items, ids) {
  const out = {};
  for (const id of ids) out[id] = sumNutrient(items, id);
  return out;
}

// Net carbs for one item's nutrients: the estimate when there is one, never above carbs − fiber
// when those are known (net carbs only go lower, for sugar alcohols and allulose); with no
// estimate, carbs − fiber; null when that is unknown too.
export function netCarbs(n) {
  const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const carbs = num(n?.carbs), fiber = num(n?.fiber), net = num(n?.net_carbs);
  const cap = carbs !== null && fiber !== null ? Math.max(0, carbs - fiber) : carbs;
  if (net !== null) return cap !== null ? Math.min(Math.max(0, net), cap) : Math.max(0, net);
  return carbs !== null && fiber !== null ? cap : null;
}

export function scaleItem(item, factor) {
  const nutrients = {};
  for (const [k, v] of Object.entries(item.nutrients || {})) nutrients[k] = typeof v === 'number' ? v * factor : v;
  return { ...item, grams: typeof item.grams === 'number' ? item.grams * factor : item.grams, nutrients };
}

export function fmt(v, unit) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '–';
  const abs = Math.abs(v);
  let s;
  if (unit === 'kcal' || unit === 'mg' || unit === 'ml' || abs >= 100) s = Math.round(v).toString();
  else if (abs >= 10) s = (Math.round(v * 10) / 10).toString();
  else s = (Math.round(v * 100) / 100).toString();
  return s;
}

// Goal status for a value: 'good' | 'warn' | 'over' | 'under' | null
export function goalStatus(value, goal, goalType) {
  if (value === null || !goal || goalType === 'none') return null;
  const r = value / goal;
  if (goalType === 'max') return r <= 1 ? 'good' : r <= 1.1 ? 'warn' : 'over';
  if (goalType === 'min') return r >= 1 ? 'good' : r >= 0.8 ? 'warn' : 'under';
  if (goalType === 'target') return Math.abs(r - 1) <= 0.1 ? 'good' : Math.abs(r - 1) <= 0.2 ? 'warn' : (r > 1 ? 'over' : 'under');
  return null;
}
