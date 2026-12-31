// Packaged products: barcode lookup in Open Food Facts, and turning a product's
// per-100 g (or per-100 ml) values into a logged item.
//
// A product record, as stored in the `products` store:
//   { code, name, brand, unit: 'g'|'ml', packageSize, servingSize, servingLabel,
//     per100: {nutrientId: number|null}, source: 'openfoodfacts'|'label',
//     notes, lastAmount, createdAt, updatedAt }
// per100 follows the app-wide rule: null = not on the label / unknown, never zero.

const OFF_FIELDS = [
  'code', 'product_name', 'product_name_he', 'product_name_en', 'brands', 'quantity',
  'product_quantity', 'product_quantity_unit', 'serving_size', 'serving_quantity', 'nutriments',
].join(',');

// Open Food Facts `<key>_100g` values are normalized: grams for every nutrient, kcal for
// energy-kcal, and % vol for alcohol. Factor converts to this app's unit for that nutrient.
const OFF_MAP = [
  ['calories', 'energy-kcal', 1],
  ['protein', 'proteins', 1],
  ['carbs', 'carbohydrates', 1],
  ['fat', 'fat', 1],
  ['fiber', 'fiber', 1],
  ['sugar', 'sugars', 1],
  ['added_sugar', 'added-sugars', 1],
  ['sat_fat', 'saturated-fat', 1],
  ['mono_fat', 'monounsaturated-fat', 1],
  ['poly_fat', 'polyunsaturated-fat', 1],
  ['trans_fat', 'trans-fat', 1],
  ['omega3', 'omega-3-fat', 1],
  ['cholesterol', 'cholesterol', 1e3],
  ['sodium', 'sodium', 1e3],
  ['potassium', 'potassium', 1e3],
  ['calcium', 'calcium', 1e3],
  ['iron', 'iron', 1e3],
  ['magnesium', 'magnesium', 1e3],
  ['zinc', 'zinc', 1e3],
  ['phosphorus', 'phosphorus', 1e3],
  ['vit_a', 'vitamin-a', 1e6],
  ['vit_c', 'vitamin-c', 1e3],
  ['vit_d', 'vitamin-d', 1e6],
  ['vit_e', 'vitamin-e', 1e3],
  ['vit_k', 'vitamin-k', 1e6],
  ['b12', 'vitamin-b12', 1e6],
  ['folate', 'vitamin-b9', 1e6],
  ['caffeine', 'caffeine', 1e3],
];

const num = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : null);

// Only the label-declared `nutriments` are used; Open Food Facts also ships
// `nutriments_estimated` (guessed from the ingredient list), which is deliberately ignored.
export function offPer100(nutriments, unit) {
  const n = nutriments || {};
  const servingQty = num(n.serving_quantity);
  const get = key => {
    const v = num(n[`${key}_100g`]);
    if (v !== null) return v;
    const s = num(n[`${key}_serving`]);
    return s !== null && servingQty ? (s / servingQty) * 100 : null;
  };
  const per100 = {};
  for (const [id, key, factor] of OFF_MAP) {
    const v = get(key);
    per100[id] = v === null ? null : v * factor;
  }
  if (per100.calories === null) {
    const kj = get('energy-kj') ?? get('energy');
    if (kj !== null) per100.calories = kj / 4.184;
  }
  if (per100.sodium === null) {
    const salt = get('salt');
    if (salt !== null) per100.sodium = (salt / 2.5) * 1e3;
  }
  // Alcohol is % vol; grams of ethanol per 100 ml = % vol x 0.789. Only meaningful for drinks.
  const abv = get('alcohol');
  per100.alcohol = abv !== null && unit === 'ml' ? abv * 0.789 : null;
  return per100;
}

export function hasNutrition(per100) {
  return per100 && ['calories', 'protein', 'carbs', 'fat'].some(id => typeof per100[id] === 'number');
}

function cleanBrand(brands) {
  return (brands || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 2).join(', ') || null;
}

// Returns a product record, or null when Open Food Facts does not know the barcode.
// Only the barcode number is sent.
export async function lookupOpenFoodFacts(code, { timeoutMs = 10000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json?fields=${OFF_FIELDS}`, { signal: ctrl.signal });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Open Food Facts answered ${res.status}`);
    const data = await res.json();
    if (data.status !== 1 || !data.product) return null;
    const p = data.product;
    const unit = /^(ml|cl|l)$/i.test(p.product_quantity_unit || '') ? 'ml' : 'g';
    return {
      code,
      name: (p.product_name || p.product_name_he || p.product_name_en || '').trim(),
      brand: cleanBrand(p.brands),
      unit,
      packageSize: num(p.product_quantity),
      servingSize: num(p.serving_quantity),
      servingLabel: p.serving_size || null,
      per100: offPer100({ ...p.nutriments, serving_quantity: p.serving_quantity }, unit),
      source: 'openfoodfacts',
      notes: '',
    };
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('Open Food Facts did not answer in time');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// A logged item for `amount` grams (or ml) of the product.
export function itemFromProduct(product, amount) {
  const f = amount / 100;
  const nutrients = {};
  for (const [id, v] of Object.entries(product.per100 || {})) nutrients[id] = typeof v === 'number' ? v * f : null;
  const name = [product.brand && !product.name.toLowerCase().includes(product.brand.split(',')[0].toLowerCase()) ? product.brand.split(',')[0] : null, product.name]
    .filter(Boolean).join(' ') || `Product ${product.code}`;
  return {
    name,
    amount: `${round1(amount)} ${product.unit}`,
    grams: amount,
    confidence: 'high',
    nutrients,
    source: product.source === 'label' ? 'label' : 'openfoodfacts',
    barcode: product.code,
  };
}

const round1 = v => Math.round(v * 10) / 10;

// After the AI revises a proposal, put back the exact values of scanned items and of a saved
// recipe's ingredients that it kept (matched by name), rescaled if it changed the amount.
export function reattachScanned(newItems, prevItems) {
  const scanned = new Map(prevItems.filter(it => (it.source && it.barcode) || it.fromRecipe).map(it => [it.name.trim().toLowerCase(), it]));
  return newItems.map(it => {
    const prev = scanned.get(it.name.trim().toLowerCase());
    if (!prev) return it;
    const grams = typeof it.grams === 'number' && it.grams > 0 ? it.grams : prev.grams;
    const f = prev.grams ? grams / prev.grams : 1;
    const nutrients = {};
    for (const [id, v] of Object.entries(prev.nutrients)) nutrients[id] = typeof v === 'number' ? v * f : null;
    for (const [id, v] of Object.entries(it.nutrients)) if (!(id in nutrients)) nutrients[id] = v;
    // Net carbs come only from the label: the AI's carbs − fiber would subtract fiber twice
    // from a label whose carbohydrate figure already excludes it (EU style).
    if (!('net_carbs' in prev.nutrients)) nutrients.net_carbs = null;
    const unit = /ml\b/.test(prev.amount) ? 'ml' : 'g';
    const resized = f === 1 ? {} : { amount: `${round1(grams)} ${unit}`, quantity: round1(grams), unit, unitPlural: unit };
    return { ...prev, grams, ...resized, nutrients };
  });
}

// EAN-13 / EAN-8 / UPC-A check digit. Camera reads are only accepted when it is valid.
export function validBarcode(code) {
  if (!/^\d{8}$|^\d{12,14}$/.test(code)) return false;
  const digits = code.split('').map(Number);
  const check = digits.pop();
  const sum = digits.reverse().reduce((s, d, i) => s + d * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}
