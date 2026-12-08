// Saved recipes. A recipe holds its ingredients for the whole dish (items, in the same shape
// as a logged entry's items) and the weight of the finished dish. Logging a recipe adds one
// item by weight: the dish totals times grams eaten / dish weight. Entries keep the values
// they were logged with, so editing a recipe later does not change the diary.

import { sumNutrient } from './nutrients.js';

const round = (v, d = 1) => Math.round(v * 10 ** d) / 10 ** d;

// Short handle the AI uses to point at a recipe (the first 8 characters of its id).
export const recipeRef = r => String(r.id).slice(0, 8);

export function findRecipe(recipes, ref) {
  const k = String(ref || '').trim().toLowerCase();
  return k ? recipes.find(r => String(r.id).toLowerCase().startsWith(k)) || null : null;
}

// Sum of the ingredients' weights, or null when none has one.
export function ingredientGrams(items) {
  const s = (items || []).reduce((a, it) => a + (it.grams > 0 ? it.grams : 0), 0);
  return s > 0 ? s : null;
}

// Weight of the finished dish: the weighed total if the user gave one, else the sum of the
// ingredients.
export function dishGrams(recipe) {
  return recipe.totalGrams > 0 ? recipe.totalGrams : ingredientGrams(recipe.items);
}

// Nutrients of `grams` of the dish. A nutrient no ingredient has a value for stays null
// (unknown); one that only some ingredients have is the sum of those, a lower bound, as in
// day totals. All null when the dish has no weight.
export function nutrientsFor(recipe, ids, grams = 100) {
  const dish = dishGrams(recipe);
  const out = {};
  for (const id of ids) {
    const s = sumNutrient(recipe.items || [], id);
    out[id] = s.value === null || !dish ? null : (s.value * grams) / dish;
  }
  return out;
}

// Every nutrient id that appears in a recipe's ingredients.
export function recipeIds(recipe) {
  return [...new Set((recipe.items || []).flatMap(it => Object.keys(it.nutrients || {})))];
}

// The item logged for `grams` of a recipe.
export function recipeItem(recipe, grams) {
  const conf = (recipe.items || []).map(it => it.confidence);
  return {
    name: recipe.name,
    amount: `${Math.round(grams)} g`,
    grams,
    confidence: conf.includes('low') ? 'low' : conf.includes('medium') ? 'medium' : 'high',
    nutrients: nutrientsFor(recipe, recipeIds(recipe), grams),
    source: 'recipe',
    recipeId: recipe.id,
  };
}

// Lines describing the saved recipes for the AI, one per recipe.
export function recipeLines(recipes, excludeId = null) {
  const r1 = v => (typeof v === 'number' ? round(v) : '?');
  return recipes
    .filter(r => r.id !== excludeId && dishGrams(r))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 80)
    .map(r => {
      const n = nutrientsFor(r, ['calories', 'protein', 'carbs', 'fat']);
      return `${recipeRef(r)} | ${r.name} | whole dish ${Math.round(dishGrams(r))} g | per 100 g ${r1(n.calories)} kcal, ${r1(n.protein)} P, ${r1(n.carbs)} C, ${r1(n.fat)} F`;
    });
}

// Replace AI items that point at a saved recipe with the recipe's exact values for the weight.
// prevItems: the proposal before this turn, so a recipe item the AI kept under the same name
// stays a recipe item even if the AI left out the reference.
export function resolveRecipes(items, recipes, prevItems = []) {
  const prevByName = new Map(prevItems.filter(it => it.source === 'recipe' && it.recipeId).map(it => [it.name.trim().toLowerCase(), it]));
  return items.map(it => {
    const { recipe: ref, ...rest } = it;
    const prev = prevByName.get(rest.name.trim().toLowerCase());
    const recipe = findRecipe(recipes, ref) || (prev ? recipes.find(r => r.id === prev.recipeId) : null);
    const dish = recipe && dishGrams(recipe);
    if (!dish) return rest;
    // The weight the AI gave; else the weight its calorie estimate implies; else the earlier one.
    const kcal100 = nutrientsFor(recipe, ['calories']).calories;
    const grams = rest.grams > 0 ? rest.grams
      : rest.nutrients?.calories > 0 && kcal100 > 0 ? (rest.nutrients.calories / kcal100) * 100
      : prev?.grams || Math.min(300, dish);
    return recipeItem(recipe, grams);
  });
}

// The weight most recently logged of each recipe, from entries (newest first wins).
export function lastGrams(entries) {
  const out = new Map();
  const sorted = [...entries].sort((a, b) => String(b.loggedAt || b.date).localeCompare(String(a.loggedAt || a.date)));
  for (const e of sorted) for (const it of e.items || []) {
    if (it.source === 'recipe' && it.recipeId && it.grams > 0 && !out.has(it.recipeId)) out.set(it.recipeId, it.grams);
  }
  return out;
}
