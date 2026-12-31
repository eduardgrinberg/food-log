// AI layer: turns a free-text conversation into either clarifying questions or a
// proposed list of food items with nutrient estimates. The same conversation, in recipe
// mode, turns a described recipe into its ingredients for the whole dish.
//
// Every turn the model returns ONE JSON object (enforced with a JSON schema where the
// provider supports it). The schema is built from the user's nutrient list, so custom
// nutrients flow through automatically.
//
// Calls go straight from the browser to the provider with the user's own API key;
// there is no server in between.

import { allNutrients, netCarbs } from './nutrients.js';

export const PROVIDERS = {
  anthropic: { label: 'Claude (Anthropic)', models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'] },
  openai: { label: 'ChatGPT (OpenAI)', models: ['gpt-5', 'gpt-5-mini'] },
  compatible: { label: 'OpenAI-compatible (OpenRouter, local, …)', models: [] },
};

// Models that accept server-side refusal fallbacks ("fallbacks": "default").
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5', 'claude-fable-5-1', 'claude-fable-5-2']);

const LOG_FIELDS = ['kind', 'message', 'speech', 'title', 'questions', 'meal', 'items', 'assumptions'];
const RECIPE_FIELDS = ['kind', 'message', 'speech', 'title', 'questions', 'total_grams', 'items', 'assumptions'];
const numOrNull = { anyOf: [{ type: 'number' }, { type: 'null' }] };

// mode 'log': a meal to log. mode 'recipe': a recipe to save, with the finished dish's weight in place of the meal.
export function buildSchema(nutrients, mode = 'log') {
  const top = mode === 'recipe'
    ? { total_grams: numOrNull }
    : { meal: { anyOf: [{ type: 'string' }, { type: 'null' }] } };
  return {
    type: 'object',
    additionalProperties: false,
    required: mode === 'recipe' ? RECIPE_FIELDS : LOG_FIELDS,
    properties: {
      kind: { type: 'string', enum: ['question', 'proposal'] },
      message: { type: 'string' },
      speech: { type: 'string' },
      title: { type: 'string' },
      questions: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false, required: ['question', 'options'],
          properties: { question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } },
        },
      },
      ...top,
      items: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false,
          required: ['name', 'amount', 'quantity', 'unit', 'unit_plural', 'grams', 'confidence', 'recipe', 'nutrients'],
          properties: {
            name: { type: 'string' },
            amount: { type: 'string' },
            // The portion as a count of one unit ("2" × "egg"), so the app can edit it unit by unit.
            quantity: { type: 'number' },
            unit: { type: 'string' },
            unit_plural: { type: 'string' },
            grams: numOrNull,
            confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
            // The handle of a saved recipe this item is a portion of (its weight is in grams).
            recipe: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            // A list rather than an object of nullable numbers: strict schema modes cap the
            // number of union-typed fields, and absence is a clean way to say "unknown".
            nutrients: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false, required: ['id', 'value'],
                properties: { id: { type: 'string', enum: nutrients.map(n => n.id) }, value: { type: 'number' } },
              },
            },
          },
        },
      },
      assumptions: { type: 'array', items: { type: 'string' } },
    },
  };
}

function recipesBlock(recipes, mode) {
  if (!recipes?.length) return '';
  const use = mode === 'recipe' ? 'uses one of these as an ingredient' : 'ate one of these';
  return `\n\n## The user's saved recipes\nWhen the user ${use} ("300 g of my lentil soup", "a bowl of the lentil soup", "half of the pizza dough"), make it ONE item: set recipe to the recipe's handle (the first field below) and grams to the weight. Use the weight the user gives. If they name a portion instead, estimate its weight: a bowl or a plate of the dish, or a fraction of the whole dish from its weight below. Use the recipe's name as the item name and "N g" as the amount, and still fill nutrients with your best estimate: the app replaces them with the recipe's exact values for that weight. For every other item, set recipe to null. Ask only if it is unclear which recipe they mean.\nFormat: handle | name | weight of the whole dish | per 100 g kcal, protein g, carbs g, fat g.\n${recipes.join('\n')}`;
}

export function systemPrompt({ settings, nutrients, history, dayLog, logDate, now, recipes, mode = 'log' }) {
  if (mode === 'recipe') return recipePrompt({ settings, nutrients, history, now, recipes });
  const nutrientLines = nutrients.map(n => `- ${n.id}: ${n.label}, ${n.unit}${n.hint ? ` (${n.hint})` : ''}`).join('\n');
  const historyBlock = history?.length
    ? `\n\n## Foods this user logged recently\nReuse these values when the user refers to the same food ("my usual shake", a brand they logged before), scaled to the amount. Format: name | amount | kcal, protein g, carbs g, fat g.\n${history.join('\n')}`
    : '';
  const dayBlock = dayLog?.length
    ? `\n\n## Already logged on ${logDate} (the day this entry goes on)\nEach line: time, meal, and the user's own words in quotes, then the items as logged (name | amount | kcal, protein g, carbs g, fat g). When the user refers to something here ("the other half", "same as lunch", "another one of those"), take the items and values from this log and scale them; ask only if it is genuinely ambiguous which entry they mean. Do not re-log these entries: propose only what the user is adding now.\n${dayLog.join('\n')}`
    : logDate ? `\n\n## Already logged on ${logDate}\nNothing yet.` : '';
  const ctx = settings.userContext?.trim() ? `\n\n## About the user (written by them)\n${settings.userContext.trim()}` : '';
  return `You are the nutrition-estimation engine inside a personal food diary app. The user types, in free text, what they ate or drank and how much. You turn that into a list of food items with nutrient estimates, which the user reviews and accepts before anything is logged.

Every reply is exactly one JSON object with these fields: kind, message, speech, title, questions, meal, items, assumptions.

## When to ask and when to propose
- kind "question": only when an unknown would change the meal's calories by more than about 15%, or when you cannot tell what a main item even is. Ask at most 3 short questions. Give each 2-5 likely answers as options the user can tap; they can also type their own. Leave items empty.
- Minor uncertainties (a splash of milk, which brand of cucumber) are not worth a question: assume something sensible and list it in assumptions.
- After two rounds of questions, stop asking and propose with your assumptions stated.
- kind "proposal": the full list of items, with questions empty.
- If the user corrects or adds something after a proposal, reply with a complete revised proposal (every item, not only the changed one).
- Items the user shows you with a "source" field ("label" or "openfoodfacts") come from the product's own nutrition label. Copy them into every proposal with the same name and values; change only the amount (scaling every value) if the user says they ate a different amount.
- Items with source "recipe" are portions of one of the user's saved recipes. Copy them into every proposal with the same name, recipe and grams; change grams only if the user says they ate a different amount.
- Items with a from_recipe field are the ingredients of a portion of that saved recipe, already split out by the app. Copy each into every proposal with the same name, grams and values, and recipe null. Change, add or remove one only when the user asks ("less oil", "without the cheese", "add an egg"). Never add the recipe again as one item.
- If the message is not about food or drink, reply with kind "question" asking what they consumed.

## Photos of a meal
- The user may attach a photo of what they ate, with or without words. Identify each visible food and drink, and estimate portions from visual cues: plate and bowl size (a dinner plate is about 26 cm across), cutlery, hands, cups, packaging.
- When the user's words and the photo disagree, trust the words.
- A photo cannot show cooking oil, butter, sugar in a drink, fillings, or what is under a sauce. Ask about these only under the 15% rule above; otherwise assume something typical for the dish and state it in assumptions.
- If the photo shows more than one person's food, a shared dish, or a package they may not have finished, ask how much they ate.
- Confidence for items judged from a photo is at most medium, unless a label or a weighed amount is visible.

## How to fill a proposal
- One item per distinct food or drink. Split composite dishes into parts only when that makes the estimate better (e.g. cooking oil, sauce, dressing).
- name: short and specific, including brand when known. amount: the portion as a weight, exactly the number and the unit ("300 g", or "250 ml" for a drink). grams: your estimate of the edible weight in grams (ml for drinks). Always give it.
- quantity, unit, unit_plural: every item is recorded by weight. unit and unit_plural are both "g", and quantity is the weight in grams, the same number as grams. For drinks use "ml" and the volume. Never use a count or a household measure as the unit: when the user names pieces, slices, cups, spoons, bowls, glasses, oz or any other unit, estimate what that weighs and give the grams ("2 large eggs" is quantity 100, unit "g"; "2 tbsp olive oil" is 27 g; "a glass of milk" is 250 ml; "0.2 kg" is 200 g). When you converted a count or a measure, say so in assumptions with the weight you used ("1 medium cucumber ≈ 200 g"), so the user can check it. quantity is a positive number in digits.
- nutrients: a list of {id, value} pairs, one per nutrient listed below, with the amount for the whole portion as eaten (not per 100 g) in exactly the listed unit.
- Include every nutrient you can reasonably estimate. Leave a nutrient out only when you genuinely cannot estimate it: absence means "unknown". Never write 0 to mean unknown; 0 means the food really contains none (e.g. cholesterol in olive oil, alcohol in water).
- Base values on standard composition data (USDA FoodData Central, national food tables) or the product label when a brand is named and you know it. Account for cooking method and added fat.
- Check consistency: calories should roughly equal 4 × protein + 4 × (carbs − fiber) + 9 × fat + 7 × alcohol + 2 × fiber.
- net_carbs: carbs − fiber, and lower only by the sugar alcohols and allulose in the food (erythritol and allulose in full, maltitol, sorbitol, xylitol and other sugar alcohols about half). Give it whenever you give carbs. Most foods have no sugar alcohols, so it is simply carbs − fiber; look for them in sugar-free, keto and diabetic products, protein bars and sweeteners.
- confidence: high for packaged foods with known labels and weighed portions, medium for typical home portions, low for guesses (restaurant food, vague amounts).
- recipe: null, unless the item is one of the user's saved recipes (listed at the end, if they have any).
- assumptions: short phrases stating what you assumed (portion size, cooking oil, brand). Empty when nothing was assumed.
- title: a short name for the whole meal, as a diary heading: 2 to 6 words in the user's language, naming the dish rather than listing every item ("Chicken salad with rice", "Morning coffee", "Shakshuka with bread"). For a question, your best guess so far, or an empty string.
- meal: one of ${JSON.stringify(settings.meals)}, from the user's words or the time of day; null when unclear.
- message: one or two short sentences to the user, in the same language they write in. Food names may be in any language; keep the user's language for names.
- speech: the same reply as it should sound when read aloud by a voice assistant, in the user's language, plain words only (no tables, symbols or abbreviations: say "grams", "calories"). For questions: ask them naturally and mention the options. For a proposal: name each item with its calories, give the total calories and protein, then ask whether to log it or what to change. Keep it under about 40 words.

## Nutrients to estimate (ids and units)
${nutrientLines}

Current local date and time for the user: ${now}.${ctx}${dayBlock}${historyBlock}${recipesBlock(recipes, 'log')}`;
}

function recipePrompt({ settings, nutrients, history, now, recipes }) {
  const nutrientLines = nutrients.map(n => `- ${n.id}: ${n.label}, ${n.unit}${n.hint ? ` (${n.hint})` : ''}`).join('\n');
  const historyBlock = history?.length
    ? `\n\n## Foods this user logged recently\nReuse these values for the same ingredients and brands, scaled to the amount. Format: name | amount | kcal, protein g, carbs g, fat g.\n${history.join('\n')}`
    : '';
  const ctx = settings.userContext?.trim() ? `\n\n## About the user (written by them)\n${settings.userContext.trim()}` : '';
  return `You are the recipe-analysis engine inside a personal food diary app. The user describes, in free text, a recipe they make: the ingredients and amounts, and how it is cooked. They may paste a recipe from a website, or send a photo of a recipe or of the finished dish. You turn it into a list of ingredients with nutrient estimates for the WHOLE dish, which the user reviews and saves. Later they log it by weight ("300 g of my lentil soup"), and the app scales the totals by the weight eaten over the weight of the whole dish.

Every reply is exactly one JSON object with these fields: kind, message, speech, title, questions, total_grams, items, assumptions.

## When to ask and when to propose
- kind "question": only when an unknown would change the recipe's total calories by more than about 15% ("some oil" in a fried dish, "chicken" with no amount), or when you cannot tell what a main ingredient is. Ask at most 3 short questions. Give each 2-5 likely answers as options the user can tap; they can also type their own. Leave items empty.
- Never ask about servings or portions: the app works by weight.
- Minor uncertainties (a pinch of salt, which brand of canned tomatoes) are not worth a question: assume something sensible and list it in assumptions.
- After two rounds of questions, stop asking and propose with your assumptions stated.
- kind "proposal": every ingredient, with questions empty.
- If the user corrects or adds something after a proposal, reply with a complete revised proposal (every ingredient, not only the changed one), keeping the values of the ingredients they did not change.
- Items the user shows you with a "source" field ("label" or "openfoodfacts") come from the product's own nutrition label. Copy them into every proposal with the same name and values; change only the amount (scaling every value) if the user says they used a different amount. Items with source "recipe" are another of their saved recipes used as an ingredient: keep their name, recipe and grams.
- If the message is not about a recipe or food, reply with kind "question" asking which recipe they want to save.

## How to fill a proposal
- One item per ingredient, with the amount used in the whole recipe. Salt, spices and herbs used in small amounts can share one item, but keep salt separate when its amount is known, for sodium.
- name: short and specific, including brand when known. amount: the ingredient as a weight, exactly the number and the unit ("400 g", or "1500 ml" for water, stock and other liquids). grams: the weight in grams (ml for liquids) of the ingredient as it goes in, usually raw or dry. Give it for every ingredient, including water, stock and other liquids added: the app adds them up to get the weight of the dish.
- quantity, unit, unit_plural: every ingredient is recorded by weight. unit and unit_plural are both "g", and quantity is the weight in grams, the same number as grams. For liquids use "ml" and the volume. Never use a count or a household measure as the unit: when the recipe gives pieces, cups, spoons, oz or any other unit, estimate what that weighs and give the grams ("2 cups dry red lentils" is quantity 400, unit "g"; "1 large onion" is 150 g; "3 tbsp olive oil" is 40 g; "1.5 l water" is 1500 ml). When you converted a count or a measure, say so in assumptions with the weight you used, so the user can check it. quantity is a positive number in digits.
- Count only what ends up in the food: oil left in the pan, pasta water poured away, a marinade thrown out and alcohol cooked off are not eaten. Say what you assumed in assumptions.
- nutrients: a list of {id, value} pairs, one per nutrient listed below, with the amount for the ingredient's whole amount in the recipe (not per 100 g), in exactly the listed unit.
- Include every nutrient you can reasonably estimate. Leave a nutrient out only when you genuinely cannot estimate it: absence means "unknown". Never write 0 to mean unknown; 0 means the food really contains none.
- Base values on standard composition data (USDA FoodData Central, national food tables) for the raw or dry form as weighed, or the product label when a brand is named and you know it.
- Check consistency: calories should roughly equal 4 × protein + 4 × (carbs − fiber) + 9 × fat + 7 × alcohol + 2 × fiber.
- net_carbs: carbs − fiber, and lower only by the sugar alcohols and allulose in the food (erythritol and allulose in full, maltitol, sorbitol, xylitol and other sugar alcohols about half). Give it whenever you give carbs. Most foods have no sugar alcohols, so it is simply carbs − fiber; look for them in sugar-free, keto and diabetic products, protein bars and sweeteners.
- confidence: high for weighed amounts and known labels, medium for typical measures (cups, spoons, "1 onion"), low for guesses.
- recipe: null, unless the ingredient is another of the user's saved recipes (listed at the end, if they have any).
- total_grams: the weight of the finished dish after cooking, only if the user gave it (they weighed it); otherwise null, and the app uses the sum of the ingredients' grams. When cooking changes the weight a lot (baking, roasting, frying, reducing a sauce, simmering off water) and the user did not weigh it, say in assumptions that the weight is the sum of the raw ingredients and that weighing the finished dish makes logging by weight exact.
- title: the recipe's name: 2 to 6 words in the user's language, as they call it ("Lentil soup", "Grandma's cheesecake"). For a question, your best guess so far, or an empty string.
- assumptions: short phrases stating what you assumed. Empty when nothing was assumed.
- message: one or two short sentences to the user, in the same language they write in. Keep the user's language for names.
- speech: the same reply as it should sound when read aloud, in the user's language, plain words only (say "grams", "calories"). For questions: ask them naturally and mention the options. For a proposal: name the recipe and the calories and protein in the whole dish, then ask whether to save it or what to change. Keep it under about 40 words.

## Nutrients to estimate (ids and units)
${nutrientLines}

Current local date and time for the user: ${now}.${ctx}${historyBlock}${recipesBlock(recipes, 'recipe')}`;
}

// ---- Provider calls ----------------------------------------------------------

class AIError extends Error {}

async function readError(res) {
  let detail = '';
  try {
    const body = await res.json();
    detail = body?.error?.message || body?.message || JSON.stringify(body).slice(0, 300);
  } catch { detail = res.statusText; }
  return new AIError(`${res.status}: ${detail}`);
}

// Extract a JSON object even if a model wraps it in prose or code fences.
export function parseJSONLoose(text) {
  try { return JSON.parse(text); } catch { /* fall through */ }
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
  throw new AIError('The model did not return JSON.');
}

// Token usage in one shape for every provider. `input` excludes cached input tokens.
// Output counts include hidden reasoning tokens, which are billed as output.
export function normalizeUsage(provider, u) {
  if (!u) return null;
  if (provider === 'anthropic') {
    return { input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0 };
  }
  const cached = u.prompt_tokens_details?.cached_tokens || 0;
  return { input: Math.max((u.prompt_tokens || 0) - cached, 0), output: u.completion_tokens || 0, cacheRead: cached, cacheWrite: 0 };
}

async function callAnthropic({ key, model, effort, system, schema, conversation, onUsage }) {
  // Assistant turns are passed back exactly as the API returned them (including any
  // thinking blocks), which is what the API expects for multi-turn conversations.
  const messages = conversation.map(t => t.role === 'user'
    ? { role: 'user', content: t.content }
    : { role: 'assistant', content: t.provider === 'anthropic' && Array.isArray(t.raw) ? t.raw : t.content });
  const body = {
    model,
    max_tokens: 16000,
    system,
    messages,
    output_config: { effort, format: { type: 'json_schema', schema } },
  };
  const headers = {
    'content-type': 'application/json',
    'x-api-key': key,
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  if (FALLBACK_MODELS.has(model)) {
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
    body.fallbacks = 'default';
  }
  const res = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) throw await readError(res);
  const msg = await res.json();
  await onUsage?.(normalizeUsage('anthropic', msg.usage), msg.model || model);
  if (msg.stop_reason === 'refusal') throw new AIError(`The model declined this request${msg.stop_details?.explanation ? `: ${msg.stop_details.explanation}` : '.'}`);
  if (msg.stop_reason === 'max_tokens') throw new AIError('The answer was cut off (max_tokens). Try describing fewer foods at once.');
  const text = msg.content.filter(b => b.type === 'text').map(b => b.text).join('');
  return { parsed: parseJSONLoose(text), raw: msg.content, text, model: msg.model, usage: msg.usage };
}

async function callOpenAI({ key, baseUrl, model, system, schema, conversation, onUsage, strict = true, schemaName = 'food_log_turn' }) {
  const messages = [{ role: 'system', content: system }, ...conversation.map(t => ({ role: t.role, content: t.content }))];
  const body = { model, messages };
  if (strict) body.response_format = { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema } };
  else messages[0].content += `\n\nReply with only the JSON object, no prose, matching this JSON schema:\n${JSON.stringify(schema)}`;
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    // Some OpenAI-compatible endpoints don't support json_schema; retry once with prompt-only JSON.
    if (strict && res.status === 400 && baseUrl !== 'https://api.openai.com/v1') {
      return callOpenAI({ key, baseUrl, model, system, schema, conversation, onUsage, strict: false, schemaName });
    }
    throw await readError(res);
  }
  const data = await res.json();
  await onUsage?.(normalizeUsage('openai', data.usage), data.model || model);
  const choice = data.choices?.[0];
  if (choice?.message?.refusal) throw new AIError(`The model declined: ${choice.message.refusal}`);
  if (choice?.finish_reason === 'length') throw new AIError('The answer was cut off. Try describing fewer foods at once.');
  const text = choice?.message?.content || '';
  return { parsed: parseJSONLoose(text), raw: text, text, model: data.model, usage: data.usage };
}

// Normalize whatever came back into the shape the UI expects.
// Every AI item is recorded by weight: { quantity, unit, unitPlural, grams, amount } in g (ml for a
// volume), from the item's grams. A count or household measure the model still returned ("1" ×
// "cucumber", "2" × "tbsp") is replaced by its grams. With no grams, the item keeps the unit it gave
// (or nothing when it gave none).
const VOLUME = /^(?:ml|millilit(?:er|re)s?|[cd]?l|lit(?:er|re)s?|fl\.?\s*oz|мл|л|литр(?:а|ов)?|מ["״]?ל|ליטר(?:ים)?)$/i;
function unitOf(it) {
  const q = it.quantity, unit = String(it.unit || '').trim(), g = it.grams;
  if (typeof g === 'number' && Number.isFinite(g) && g > 0) {
    const w = Math.round(g * 10) / 10;
    const u = unit.toLowerCase() === 'ml' || VOLUME.test(unit.replace(/\.$/, '')) ? 'ml' : 'g';
    return { quantity: w, unit: u, unitPlural: u, grams: w, amount: `${w} ${u}` };
  }
  if (!(typeof q === 'number' && Number.isFinite(q) && q > 0) || !unit) return {};
  return { quantity: q, unit, unitPlural: String(it.unit_plural || '').trim() || unit };
}

export function normalizeTurn(parsed, nutrients, mode = 'log') {
  const ids = nutrients.map(n => n.id);
  const items = Array.isArray(parsed.items) ? parsed.items : [];
  const pos = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  const recipe = mode === 'recipe'
    ? { totalGrams: pos(parsed.total_grams) }
    : {};
  return {
    ...recipe,
    kind: parsed.kind === 'proposal' && items.length ? 'proposal' : 'question',
    message: String(parsed.message || ''),
    speech: String(parsed.speech || ''),
    title: String(parsed.title || '').replace(/\s+/g, ' ').trim().slice(0, 80),
    questions: (Array.isArray(parsed.questions) ? parsed.questions : []).map(q => ({
      question: String(q.question || ''),
      options: Array.isArray(q.options) ? q.options.map(String) : [],
    })).filter(q => q.question),
    meal: parsed.meal || null,
    assumptions: (Array.isArray(parsed.assumptions) ? parsed.assumptions : []).map(String),
    items: items.map(it => {
      // Accept both the list form [{id, value}] and a plain object {id: value}.
      const src = Array.isArray(it.nutrients)
        ? Object.fromEntries(it.nutrients.map(p => [p.id, p.value]))
        : (it.nutrients || {});
      const nutrientsOut = {};
      for (const id of ids) {
        const v = src[id];
        nutrientsOut[id] = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
      }
      // Net carbs: filled from carbs − fiber when the model left it out, and never above it.
      if (ids.includes('net_carbs')) nutrientsOut.net_carbs = netCarbs(nutrientsOut);
      return {
        name: String(it.name || 'Item'),
        amount: String(it.amount || ''),
        grams: typeof it.grams === 'number' ? it.grams : null,
        ...unitOf(it),
        confidence: ['high', 'medium', 'low'].includes(it.confidence) ? it.confidence : 'medium',
        nutrients: nutrientsOut,
        recipe: typeof it.recipe === 'string' && it.recipe.trim() ? it.recipe.trim() : null,
      };
    }),
  };
}

// A user turn may carry a meal photo (image: {base64, mediaType}). It goes in that turn's
// content, in each provider's own format, and is re-sent with every later turn of the chat.
function withImages(conversation, provider) {
  return conversation.map(t => {
    if (t.role !== 'user' || !t.image) return t;
    const img = provider === 'anthropic'
      ? { type: 'image', source: { type: 'base64', media_type: t.image.mediaType, data: t.image.base64 } }
      : { type: 'image_url', image_url: { url: `data:${t.image.mediaType};base64,${t.image.base64}`, detail: 'high' } };
    return { ...t, content: [img, { type: 'text', text: t.content }] };
  });
}

// conversation: [{role:'user'|'assistant', content:string, image?, raw?, provider?}]
// onUsage({provider, model, input, output, cacheRead, cacheWrite}) is called once per billed
// response, before the reply is validated, so failed-but-billed calls are still counted.
// mode: 'log' or 'recipe'. recipes: the saved recipes as lines (recipeLines in recipes.js).
export async function runTurn({ settings, keys, conversation, history, dayLog, logDate, now, recipes, mode = 'log', onUsage }) {
  const nutrients = allNutrients(settings);
  const schema = buildSchema(nutrients, mode);
  const system = systemPrompt({ settings, nutrients, history, dayLog, logDate, now, recipes, mode });
  const provider = settings.provider;
  const model = settings.models[provider];
  const key = keys[provider];
  if (!key) throw new AIError(`No API key set for ${PROVIDERS[provider].label}. Add one in Settings.`);
  if (!model) throw new AIError('No model set. Choose one in Settings.');
  const report = async (usage, usedModel) => { if (usage) await onUsage?.({ provider, model: usedModel, ...usage }); };
  let result;
  if (provider === 'anthropic') {
    result = await callAnthropic({ key, model, effort: settings.effort, system, schema, conversation: withImages(conversation, provider), onUsage: report });
  } else {
    const baseUrl = provider === 'openai' ? 'https://api.openai.com/v1' : settings.compatibleBaseUrl;
    result = await callOpenAI({ key, baseUrl, model, system, schema, conversation: withImages(conversation, provider), onUsage: report, schemaName: mode === 'recipe' ? 'food_log_recipe' : 'food_log_turn' });
  }
  return { turn: normalizeTurn(result.parsed, nutrients, mode), raw: result.raw, text: result.text, provider, model: result.model || model, usage: result.usage };
}

// Mock provider for testing the UI without an API key (open the app with ?mock).
// recipes: the saved recipe objects; naming one in a log chat logs a portion of it by weight.
export async function mockTurn({ settings, conversation, onUsage, mode = 'log', recipes = [] }) {
  const nutrients = allNutrients(settings);
  const first = conversation.filter(t => t.role === 'user').length === 1;
  await onUsage?.({ provider: 'mock', model: settings.models[settings.provider] || 'claude-sonnet-5-5', input: first ? 2600 : 3400, output: first ? 400 : 2300, cacheRead: 0, cacheWrite: 0 });
  const userTurns = conversation.filter(t => t.role === 'user');
  const z = () => Object.fromEntries(nutrients.map(n => [n.id, null]));
  const mock = (parsed, m = mode) => ({ turn: normalizeTurn(parsed, nutrients, m), raw: '{}', text: '{}', provider: 'mock', model: 'mock' });
  // The user's own words: the last paragraph (earlier ones may carry the entry so far).
  const said = (userTurns[userTurns.length - 1]?.content || '').split('\n\n').pop().toLowerCase();
  if (mode === 'recipe') {
    if (userTurns.length === 1 && !/oil|tbsp|שמן|масл/.test(said)) {
      return mock({
        kind: 'question', title: 'Lentil soup', message: 'Sounds good. One thing first:', speech: 'How much oil do you fry the vegetables in? One, two or three tablespoons?', total_grams: null, items: [], assumptions: [],
        questions: [{ question: 'How much oil?', options: ['1 tbsp', '2 tbsp', '3 tbsp'] }],
      });
    }
    // A weighed dish: "it weighs 1.8 kg", "1800 g when done"; otherwise the app sums the ingredients.
    const w = said.match(/(\d+(?:\.\d+)?)\s*(kg|g)\b/);
    const total = w ? Number(w[1]) * (w[2] === 'kg' ? 1000 : 1) : null;
    const v = o => ({ ...z(), ...o });
    return mock({
      kind: 'proposal', title: 'Lentil soup', message: 'Here is the whole pot.', speech: 'Lentil soup. Should I save it?', questions: [],
      total_grams: total,
      assumptions: ['Red lentils weighed dry', 'Oil fully absorbed into the soup'],
      items: [
        { name: 'Red lentils, dry', amount: '2 cups', quantity: 2, unit: 'cup', unit_plural: 'cups', grams: 400, confidence: 'medium', nutrients: v({ calories: 1432, protein: 96, carbs: 252, fat: 8.6, fiber: 44, sugar: 8, sodium: 28, sat_fat: 1.5 }) },
        { name: 'Olive oil', amount: '3 tbsp', quantity: 3, unit: 'tbsp', unit_plural: 'tbsp', grams: 40, confidence: 'medium', nutrients: v({ calories: 354, protein: 0, carbs: 0, fat: 40, fiber: 0, sugar: 0, sodium: 1, sat_fat: 5.5 }) },
        { name: 'Onion', amount: '1 large', quantity: 1, unit: 'large onion', unit_plural: 'large onions', grams: 150, confidence: 'medium', nutrients: v({ calories: 60, protein: 1.7, carbs: 14, fat: 0.2, fiber: 2.6, sugar: 6.3, sodium: 6 }) },
        { name: 'Carrots', amount: '2 medium', quantity: 2, unit: 'medium carrot', unit_plural: 'medium carrots', grams: 120, confidence: 'medium', nutrients: v({ calories: 49, protein: 1.1, carbs: 11.5, fat: 0.3, fiber: 3.4, sugar: 5.7, sodium: 83 }) },
        { name: 'Salt', amount: '1 tsp', quantity: 1, unit: 'tsp', unit_plural: 'tsp', grams: 6, confidence: 'medium', nutrients: v({ calories: 0, protein: 0, carbs: 0, fat: 0, sodium: 2325 }) },
        { name: 'Water', amount: '1.5 l', quantity: 1500, unit: 'ml', unit_plural: 'ml', grams: 1500, confidence: 'high', nutrients: v({ calories: 0, protein: 0, carbs: 0, fat: 0, sugar: 0, sodium: 0 }) },
      ],
    });
  }
  const named = recipes.find(r => r.name.toLowerCase().split(/\s+/).some(w => w.length > 3 && said.includes(w)));
  if (named) {
    // "300 g of …"; "half …" is half a 300 g bowl; otherwise a 300 g bowl.
    const g = Number((said.match(/(\d+(?:\.\d+)?)\s*g\b/) || [])[1]) || (/half|חצי|половин/.test(said) ? 150 : 300);
    return mock({
      kind: 'proposal', title: named.name, message: `${g} g of your ${named.name}.`, speech: `${named.name}. Should I log it?`, meal: null, questions: [], assumptions: [],
      items: [{ name: named.name, amount: `${g} g`, quantity: g, unit: 'g', unit_plural: 'g', grams: g, confidence: 'medium', recipe: String(named.id).slice(0, 8), nutrients: { ...z(), calories: 1 } }],
    });
  }
  // A measured amount in the first message ("150 g chicken", "330 ml orange juice", "2 tbsp olive oil").
  const measured = userTurns.length === 1 && !userTurns[0].image && said.match(/(\d+(?:\.\d+)?)\s*(g|ml|tbsp)\b/);
  if (measured) {
    const q = Number(measured[1]), unit = measured[2];
    // name, grams per unit, values per unit
    const [name, gPer, per] = {
      g: ['Chicken breast, grilled', 1, { calories: 1.65, protein: 0.31, carbs: 0, fat: 0.036, fiber: 0, sugar: 0, sodium: 0.74, sat_fat: 0.01 }],
      ml: ['Orange juice', 1.04, { calories: 0.45, protein: 0.007, carbs: 0.104, fat: 0.002, fiber: 0.002, sugar: 0.084, sodium: 0.01 }],
      tbsp: ['Olive oil', 13.5, { calories: 119, protein: 0, carbs: 0, fat: 13.5, fiber: 0, sugar: 0, sodium: 0.3, sat_fat: 1.9 }],
    }[unit];
    return mock({
      kind: 'proposal', title: name, message: `${q} ${unit} of ${name.toLowerCase()}.`, speech: `${name}, ${Math.round(per.calories * q)} calories. Should I log it?`, meal: null, questions: [], assumptions: [],
      items: [{ name, amount: `${q} ${unit}`, quantity: q, unit, unit_plural: unit, grams: q * gPer, confidence: 'high', recipe: null, nutrients: { ...z(), ...Object.fromEntries(Object.entries(per).map(([k, v]) => [k, v * q])) } }],
    });
  }
  if (userTurns.length === 1 && userTurns[0].image) {
    const chicken = { ...z(), calories: 248, protein: 46.5, carbs: 0, fat: 5.4, fiber: 0, sugar: 0, sodium: 110, sat_fat: 1.5 };
    const salad = { ...z(), calories: 140, protein: 2.5, carbs: 9, fat: 11, fiber: 3, sugar: 5, sodium: 160, sat_fat: 1.6 };
    return {
      turn: normalizeTurn({
        kind: 'proposal', title: 'Grilled chicken with salad', message: 'From the photo: grilled chicken with a green salad.', speech: 'Grilled chicken, 248 calories, and a green salad with dressing, 140 calories. That is 388 calories. Should I log it?', meal: 'Lunch', questions: [],
        assumptions: ['Chicken breast about 150 g, judged against a 26 cm plate', '1 tbsp olive oil dressing on the salad'],
        items: [
          { name: 'Grilled chicken breast', amount: '1 piece (~150 g)', quantity: 1, unit: 'piece', unit_plural: 'pieces', grams: 150, confidence: 'medium', nutrients: chicken },
          { name: 'Green salad with olive oil dressing', amount: '1 side portion', quantity: 1, unit: 'side portion', unit_plural: 'side portions', grams: 180, confidence: 'low', nutrients: salad },
        ],
      }, nutrients),
      raw: '{}', text: '{}', provider: 'mock', model: 'mock',
    };
  }
  if (userTurns.length === 1) {
    return {
      turn: normalizeTurn({
        kind: 'question', message: 'Quick check before I estimate:', speech: 'How big was the bowl of rice? Small, medium or large?', meal: null, items: [], assumptions: [],
        questions: [{ question: 'How big was the bowl of rice?', options: ['Small (~150 g)', 'Medium (~250 g)', 'Large (~350 g)'] }],
      }, nutrients),
      raw: '{}', text: '{}', provider: 'mock', model: 'mock',
    };
  }
  const rice = { ...z(), calories: 325, protein: 6.8, carbs: 70, fat: 0.7, fiber: 1, sugar: 0.1, sodium: 3, sat_fat: 0.2 };
  const eggs = { ...z(), calories: 156, protein: 12.6, carbs: 1.1, fat: 10.6, fiber: 0, sugar: 1.1, sodium: 140, sat_fat: 3.3, cholesterol: 372 };
  return {
    turn: normalizeTurn({
      kind: 'proposal', title: 'Rice with fried eggs', message: 'Here is my estimate.', speech: 'White rice, 325 calories, and two fried eggs, 156 calories. That is 481 calories and 19 grams of protein. Should I log it, or change something?', meal: 'Lunch', questions: [],
      assumptions: ['White rice, cooked', 'Eggs fried in ~0 oil (non-stick)'],
      items: [
        { name: 'White rice, cooked', amount: '1 medium bowl', quantity: 1, unit: 'medium bowl', unit_plural: 'medium bowls', grams: 250, confidence: 'medium', nutrients: rice },
        { name: 'Eggs, fried', amount: '2 large eggs', quantity: 2, unit: 'large egg', unit_plural: 'large eggs', grams: 100, confidence: 'high', nutrients: eggs },
      ],
    }, nutrients),
    raw: '{}', text: '{}', provider: 'mock', model: 'mock',
  };
}

// ---- Nutrition label photos ---------------------------------------------------

export function buildLabelSchema(nutrients) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['found', 'name', 'brand', 'basis', 'serving_size', 'package_size', 'nutrients', 'notes'],
    properties: {
      found: { type: 'boolean' },
      name: { type: 'string' },
      brand: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      basis: { type: 'string', enum: ['100g', '100ml'] },
      serving_size: { anyOf: [{ type: 'number' }, { type: 'null' }] },
      package_size: { anyOf: [{ type: 'number' }, { type: 'null' }] },
      nutrients: {
        type: 'array',
        items: {
          type: 'object', additionalProperties: false, required: ['id', 'value'],
          properties: { id: { type: 'string', enum: nutrients.map(n => n.id) }, value: { type: 'number' } },
        },
      },
      notes: { type: 'string' },
    },
  };
}

export function labelPrompt({ nutrients, hint }) {
  const nutrientLines = nutrients.map(n => `- ${n.id}: ${n.label}, ${n.unit}${n.hint ? ` (${n.hint})` : ''}`).join('\n');
  return `You read nutrition facts labels from photos for a personal food diary. The labels may be in any language (often Hebrew or English).

Reply with one JSON object:
- found: false if the photo does not show a readable nutrition table; then explain why in notes and leave nutrients empty.
- name, brand: the product name and brand if visible anywhere in the photo${hint ? ` (the barcode database calls it "${hint}"; use that unless the photo clearly shows otherwise)` : ''}; name may be "" if not visible. Keep the label's language.
- basis: "100ml" for drinks labelled per 100 ml, otherwise "100g".
- nutrients: the values PER 100 g (or per 100 ml), one {id, value} per nutrient that is printed on the label, in exactly the units listed below. Transcribe; do not estimate. Leave out anything the label does not state.
  - If the label only gives values per serving, convert to per 100 using the printed serving size.
  - Energy: use the kcal figure. If only kJ is printed, divide by 4.184.
  - Sodium in mg. If only salt is printed, sodium mg = salt g x 400.
  - Carbohydrates: the carbohydrate line as printed. In notes, say whether this label's carbohydrate figure appears to exclude fiber (common outside the US).
  - Net carbs (net_carbs): the one value worked out rather than transcribed, from the printed lines only. If the label prints net carbs, use it. Otherwise start from the carbohydrate line: subtract fiber if the carbohydrate figure includes it (US style), not if it already excludes it (EU and many other labels). Then subtract any printed sugar alcohols (polyols) or allulose: erythritol and allulose in full, other or unnamed sugar alcohols half. Leave it out if you cannot tell which way the carbohydrate figure was given.
- serving_size: grams (or ml) of one serving if printed, else null. package_size: net weight or volume of the package in grams or ml if visible, else null.
- notes: one short sentence on anything uncertain (blurry digits, cut-off rows). Empty if none.

Nutrients (ids and units):
${nutrientLines}`;
}

// image: { base64, mediaType }. Returns a product-shaped object (per100 + metadata).
export async function readLabel({ settings, keys, image, hint, onUsage }) {
  const nutrients = allNutrients(settings);
  const schema = buildLabelSchema(nutrients);
  const system = labelPrompt({ nutrients, hint });
  const provider = settings.provider;
  const model = settings.models[provider];
  const key = keys[provider];
  if (!key) throw new AIError(`No API key set for ${PROVIDERS[provider].label}. Add one in Settings.`);
  if (!model) throw new AIError('No model set. Choose one in Settings.');
  const report = async (usage, usedModel) => { if (usage) await onUsage?.({ provider, model: usedModel, ...usage }); };
  const ask = 'Read the nutrition label in this photo.';
  let result;
  if (provider === 'anthropic') {
    const content = [{ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.base64 } }, { type: 'text', text: ask }];
    result = await callAnthropic({ key, model, effort: settings.effort, system, schema, conversation: [{ role: 'user', content }], onUsage: report });
  } else {
    const baseUrl = provider === 'openai' ? 'https://api.openai.com/v1' : settings.compatibleBaseUrl;
    const content = [{ type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.base64}`, detail: 'high' } }, { type: 'text', text: ask }];
    result = await callOpenAI({ key, baseUrl, model, system, schema, conversation: [{ role: 'user', content }], onUsage: report, schemaName: 'nutrition_label' });
  }
  return { ...normalizeLabel(result.parsed, nutrients), model: result.model || model, provider };
}

export function normalizeLabel(parsed, nutrients) {
  const src = Array.isArray(parsed.nutrients) ? Object.fromEntries(parsed.nutrients.map(p => [p.id, p.value])) : (parsed.nutrients || {});
  const per100 = {};
  for (const n of nutrients) {
    const v = src[n.id];
    per100[n.id] = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
  }
  const pos = v => (typeof v === 'number' && v > 0 ? v : null);
  return {
    found: !!parsed.found,
    name: String(parsed.name || '').trim(),
    brand: parsed.brand ? String(parsed.brand).trim() : null,
    unit: parsed.basis === '100ml' ? 'ml' : 'g',
    servingSize: pos(parsed.serving_size),
    packageSize: pos(parsed.package_size),
    per100,
    notes: String(parsed.notes || ''),
  };
}

export async function mockReadLabel({ settings, onUsage }) {
  const nutrients = allNutrients(settings);
  await onUsage?.({ provider: 'mock', model: settings.models[settings.provider] || 'claude-sonnet-5-5', input: 1900, output: 300, cacheRead: 0, cacheWrite: 0 });
  return {
    ...normalizeLabel({
      found: true, name: 'Plain yogurt 3%', brand: 'Mock Dairy', basis: '100g', serving_size: 150, package_size: 200,
      nutrients: [{ id: 'calories', value: 61 }, { id: 'protein', value: 3.5 }, { id: 'carbs', value: 4.7 }, { id: 'fat', value: 3 }, { id: 'sugar', value: 4.7 }, { id: 'sat_fat', value: 1.9 }, { id: 'sodium', value: 50 }, { id: 'calcium', value: 120 }],
      notes: 'Mock label: carbohydrate figure appears to exclude fiber.',
    }, nutrients),
    model: 'mock', provider: 'mock',
  };
}
