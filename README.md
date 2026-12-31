# Food Log

A phone-installable web app (PWA) for calorie, macro and nutrient tracking. You describe what you ate in free text; an AI model (Claude, ChatGPT, or any OpenAI-compatible endpoint) asks clarifying questions if needed, then proposes a table of items and nutrients that you edit and accept.

No build step, no dependencies, no server code: plain HTML/CSS/ES modules.

## Architecture and where data lives

| What | Where |
|---|---|
| App code | static files in this folder, served over HTTPS |
| Diary entries, recipes, settings, scanned products | IndexedDB **on the phone** (`food-log` database) |
| API keys | IndexedDB on the phone; never exported, sent only to the chosen provider |
| AI calls | browser → `api.anthropic.com` / `api.openai.com` / your compatible URL, directly |
| Barcode lookups | browser → `world.openfoodfacts.org`, the barcode number only |
| Cloud copy (if Storage is Cloud) | the central database (Supabase Postgres): diary, recipes, saved products, usage records, settings. Each account can read only its own rows |
| Shared products | the central database: nutrition values read from label photos, readable by everyone |

What leaves the phone on each AI request: your typed text, the "About you" context from Settings, and (if enabled) everything logged on the entry's day plus names and macros of foods logged in the last 60 days. Your saved recipes always go along, as one line each: name, weight of the whole dish and macros per 100 g. Meal and label photos go to the same AI provider. Only a small thumbnail of a meal photo is kept with its entry. A barcode lookup sends only the number to Open Food Facts. If you sign in, your diary, recipes, saved products, usage records and settings are also kept in the central database. API keys never leave the device. Nothing else goes anywhere.

The browser can evict storage for sites that aren't installed. **Install the app to the home screen** (the app asks for persistent storage) **and export a backup now and then** (Settings → Export backup). Keep backups outside this repo: they contain your diary, and the `.gitignore` excludes them.

## Features

- **Diary breakdown**: tap the calories, a macro, or a nutrient row to see which foods that day's total came from, largest first, with each food's share. A food logged more than once is combined; foods with no value for that nutrient are listed separately.
- **Log**: free-text chat. Each proposal comes with a short meal name from the AI ("Chicken salad with rice"), editable in the **Name** field and used as the diary heading. The model either asks up to 3 questions with tap-to-answer options, or proposes items. Every number in the proposal is editable. Every item is recorded by weight, in grams (ml for drinks), and edited by weight: when you name a count or a household measure ("a cucumber", "2 eggs", "2 tbsp oil", "a glass of milk"), the AI estimates what it weighs and says the weight it used in the assumptions. If the AI still returns a count, the app replaces it with the item's grams. Recipe portions and scanned products are grams too; older entries keep the unit they were logged in, and one whose amount has no readable quantity keeps a portion multiplier. You can keep chatting ("the rice was 300 g") to get a revised proposal. Nothing is saved until you press **Accept & log**.
- **Recipes** (its own tab): describe a recipe in your own words, the same way you log a meal: ingredients and amounts, and how it's cooked. You can paste one from a website or photograph a recipe. The AI asks about anything that would change the total by more than about 15%, then proposes every ingredient, with its weight and values **for the whole dish**. There are no servings: everything works by weight. The dish weighs the sum of its ingredients, unless you enter what the finished dish weighs (worth doing when cooking loses or absorbs water). The card shows the whole dish and per 100 g. Saving logs nothing.
  - To log it: enter the grams and tap **Log** on the recipe, tap it in the **Your recipes** list on an empty Log screen (it starts at the weight you logged last, else 300 g), or just name it in the chat ("300 g of my lentil soup", "a bowl of the lentil soup"). The AI points at the recipe (`recipe` in its reply) with a weight, estimating one for a bowl or a fraction of the dish, and the app fills in the recipe's exact values for that weight, so the AI never re-estimates them.
  - A logged portion is **split into the recipe's ingredients**, each scaled to the portion (ingredient × grams eaten / dish weight) and tagged *from \<recipe\>*, so you can change an ingredient's weight, remove one, or add something in the table or the chat. A saved recipe used as an ingredient is split too. With a weighed dish the rows are raw ingredient weights, so they need not add up to the portion. In later chat turns the AI keeps the ingredients' values unless you ask for a change. Inside the Recipes tab, a recipe used as an ingredient of another stays one item.
  - Editing a recipe keeps its name (the AI won't rename it) and doesn't change entries already logged from it: they keep the values they were logged with. A recipe can be an ingredient of another one.
- **Meal photos**: the camera button in the chat takes a photo or picks one from the library. Add a note if you like ("only half the rice", "fried in butter"), and the AI estimates from the photo and your words. The photo is downscaled to 1280 px and sent with every turn of that chat, about 1,600 input tokens each time on Claude. Only a 200 × 200 thumbnail (about 10 KB) is kept with the entry and shown in the diary; it syncs with the entry. The entry records "(photo)" in place of your words if you sent none.
- **Voice**: a mic button in the chat for dictation, and a hands-free **Voice** mode on the Log screen.
  - In voice mode the AI's questions and its estimate are read aloud (the model returns a short `speech` summary in your language), and the app listens for your answer.
  - Say "log it" (in the recipe editor, "save it") to save, "cancel" to start over, or anything else to correct. Commands are understood in English, Hebrew, and Russian.
  - Speech-to-text runs either on the device's built-in recognition (free; on iPhone the audio goes to Apple's speech service) or through OpenAI transcription (uses your OpenAI key; audio goes to OpenAI with the names of foods you logged in the last 60 days, so it spells them right; billed per minute and shown in Cost). OpenAI detects the language by itself unless you pick one, so one sentence can mix Hebrew, Russian and English. To get replies on screen only, untick "Read the AI's replies aloud". Text-to-speech uses the phone's built-in voices.
- **Barcode scanning**: the barcode button next to the mic opens the camera, or you can type the number.
  - Lookup order: your saved products (instant, works offline), then [Open Food Facts](https://world.openfoodfacts.org). If the product is missing or has no nutrition values, photograph the nutrition table and the AI transcribes the per-100 g values from it. Barcodes starting with 2 are store-internal (weighed or in-store packs) and skip the database.
  - You enter the amount eaten (chips for one serving, 100 g, the whole pack, half a pack), and the item joins the current proposal tagged `label` or `Open Food Facts`. You can keep chatting to add more; the AI is told to keep label values unchanged, and the app restores them if it doesn't.
  - Each product is saved with its per-100 g values and your last amount. Manage them in Settings → Data → Saved products.
  - Scanning uses the browser's `BarcodeDetector` where it exists (Chrome on Android). Safari on iPhone has none, so the bundled [zxing-wasm](vendor/zxing-wasm/README.md) decoder (~1 MB, loaded on first scan) does it there.
  - Label values are carbohydrates *as printed*: many non-US labels exclude fiber from carbohydrates, while the AI estimates include it. The label reader notes which it saw.
  - **Net carbs** on a scanned product come only from the label: printed, or worked out by the label reader from the printed lines (carbohydrates, minus fiber only when the label counts it in carbohydrates, minus sugar alcohols). Open Food Facts products have no net carbs value, because their carbohydrate figure follows each country's convention.
- **Storage: This device or Cloud** (Settings → Data, once the central database is configured). A sheet explains what will move before anything happens.
  - **This device → Cloud** uploads everything on the device to an account. The device keeps a full copy and keeps working offline.
  - **Cloud → This device** downloads everything in the account and checks that it all arrived. Only then does it delete the account and its data from the server. Other devices on the account stop syncing and keep their copies. If any step fails before the deletion, nothing is deleted.
  - **Sign out of this device** leaves the account and the server untouched. The copy on the device still belongs to that account until you choose This device or remove it.
- **Accounts and sync:**
  - Sign in with your email and a 6-digit code. It's a code rather than a link because on iPhone a link opens in Safari, whose storage is separate from the installed app.
  - On first sign-in, everything already on the device is uploaded. Each device keeps a full local copy and works offline; changes queue and upload when back online.
  - Sync runs on open, when the app returns to the foreground, and a few seconds after each change. For each entry, product or setting, the most recent change wins.
  - A device belongs to one account at a time. Before someone else signs in on it, the previous account's data has to be removed from the device, and the app asks first.
  - API keys are never uploaded, and voice settings stay per device. Signing in again with the same email counts as the same person, even after the account was deleted and recreated.
  - Label photos that users read are shared as product values, without the user or the amounts, so the next person to scan the product skips the photo. This can be turned off.
- **Diary**: daily totals against goals, entries grouped by meal, with edit, log again and delete. The date picker allows back-logging.
- **Trends**: 7/30/90 days, this or last month, or a custom range. Shows a daily bar chart for any tracked nutrient with the goal line, average per logged day, days on goal, calories by meal, and top food sources.
- **AI cost counter** (Settings): estimated spend today, this month (with a projection at the current pace), last month, and all time. Shows the average cost per logged meal and a per-model token breakdown. The cost of each reply also appears in the chat, and each saved entry records what it cost. Costs are the token counts the provider reports multiplied by the prices in `js/pricing.js`; Claude prices are list prices, OpenAI prices are unverified. You can override any model's price in Settings, which re-prices past usage too.
- **Settings**, split into four tabs: **Goals** (tracked nutrients, goals, meal names), **AI** (provider, model, price, effort, API key, context for the AI), **Cost** (the cost counter), and **Data** (export, import, delete). Each tab has its own link, e.g. `#settings/cost`. Settings include provider, model, effort, and API key. Choose which of ~30 nutrients to track, with goals as *at most*, *at least*, or *about* (±10%). Add custom nutrients (the AI is asked to estimate them too). **Net carbs** (off by default, default goal *at most* 50 g, for keto or low-carb) is the absorbed carbohydrate: carbs − fiber − sugar alcohols and allulose (erythritol and allulose in full, maltitol and the others about half). The AI estimates it; the app fills it with carbs − fiber when the AI leaves it out and never lets it exceed that. Entries and recipes from before v1.16.0 have no net carbs value, so their totals show as partial (`+`). Set meal names and personal context for the AI. Export (JSON backup, daily CSV, item CSV), import, and delete.

## Data semantics (read before analysing exports)

- Nutrient values are **per item as eaten**, in the unit listed in the backup's `nutrients[]`.
- **`null` means unknown** (the model did not estimate it), never zero. Day totals carry `known/total` item counts; the UI marks partial totals with `+`.
- Averages in Trends count **logged days only**. A day with no entries means "not logged".
- Each entry stores `date` (local calendar day), `loggedAt` (ISO-8601 with UTC offset), and `timeZone` (IANA).
- Items carry `quantity`, `unit` and `unitPlural` (150, "g", "g"), with `amount` the same portion as text ("150 g"). From v1.15.0, AI items are always g or ml, with `quantity` equal to `grams`; entries from v1.14.x may carry a count unit (2, "large egg", "large eggs") or oz, lb, fl oz, cup, tbsp or tsp. Entries logged before v1.14.0 have no `quantity`; the item CSV leaves those columns empty.
- From v1.17.0, a logged recipe portion is its ingredients, each with `fromRecipe: {id, name, grams}` (the recipe and the portion logged) and values scaled from the recipe. Earlier entries, and a recipe used as an ingredient of another recipe, hold one item with `source: "recipe"`, `recipeId` and `grams`, whose values are the recipe's totals × grams / the dish's weight. The backup's `recipes[]` holds each recipe with its ingredients for the whole dish (`items`) and `totalGrams`: the weighed finished dish, or null, meaning the sum of the ingredients' grams.
- All values are **AI estimates** from free text, not measurements. Treat them like any vendor estimate: useful for trends, not precise per meal.

## Run locally

```sh
python3 -m http.server 8765
# open http://localhost:8765/        (real AI; add a key in Settings)
# open http://localhost:8765/?mock   (canned AI answers, for UI testing)
```

Service workers and installation need HTTPS (or localhost), so a phone needs the app hosted somewhere with HTTPS.

## Deploying

GitHub Pages serves the `main` branch of this repo at https://eduardgrinberg.github.io/food-log/, so **pushing to `main` is deploying**. It goes live within a minute or two.

Before pushing a change to any shell file:
1. Bump `APP_VERSION` in `js/app.js`.
2. Bump `CACHE` in `sw.js`, and add any new file to its `SHELL` list.

The service worker fetches from the network first, so installed copies pick up the new version the next time they're opened online.

The `pre-push` hook (`.githooks/`, enabled with `git config core.hooksPath .githooks`) runs `scripts/check-private.sh`. It blocks a push if any tracked file contains something shaped like an API key, or matches a pattern in the local, gitignored `.private-patterns`.

## Central database (Supabase)

Schema and rules live in `supabase/migrations/`, and auth settings live in `supabase/config.jsonc` (6-digit email codes, with the template in `supabase/templates/`). All objects sync through one table, `records`, with one row per object and row-level security limiting each user to their own rows. `push_records` keeps whichever version is newest, so a stale device can't overwrite a newer edit.

One-time setup of the hosted project:

1. Create a Supabase project in a region near your users. Leave "Grant API access to new tables automatically" off; the migrations grant exactly what each table allows.
2. Run `supabase login` and `supabase link --project-ref <ref>` in a real terminal, because both are interactive. Then run `supabase db push --remote` to apply the migrations.
3. Configure **custom SMTP** under Authentication → Emails, before the next step. Supabase's built-in sender only delivers to members of your Supabase team, and the free plan refuses custom email templates without your own sender.
4. Run `supabase config push` to send the auth settings: the site URL, the 6-digit code template, and the required email confirmation.
5. Put the project URL and its **publishable** (anon) key in `js/config.js`. Both are public by design. Never put the secret or service-role key anywhere in this repo.

Local development: `supabase start` runs the same stack in Docker, with emails caught by Mailpit at http://127.0.0.1:54324. Then point the app at it from the browser console with `localStorage.foodLogCloud = JSON.stringify({ url: 'http://127.0.0.1:54321', key: '<publishable key from supabase start>' })`. The CSP only allows `https:` connections, so tests bypass it for the local http URL.

## Testing

`?mock` replaces the AI with canned answers, so the whole UI can be exercised without a key or cost. There's no test suite yet; changes so far were verified by driving headless Chrome over the DevTools protocol.

## Files

- `js/ai.js`: prompt, JSON schema (built from the nutrient list), and provider calls. Anthropic requests use structured outputs (`output_config.format`) plus server-side refusal fallbacks on models that support them. OpenAI requests use `response_format: json_schema` (strict).
- `js/cloud.js`: sign-in by email code, session refresh, push/pull sync, and shared products, over plain `fetch` (no Supabase SDK).
- `js/config.js`: the central database's URL and publishable key. While empty, account features are hidden.
- `supabase/`: migrations (schema, row-level security, `push_records`, `delete_my_account`), auth config, and the code email template.
- `js/recipes.js`: the dish weight and values per weight, the item logged for a recipe, the recipe lines sent to the AI, and swapping the AI's recipe references for exact values.
- `js/products.js`: Open Food Facts lookup and unit conversion (its `_100g` values are grams; this app uses mg/µg per nutrient), product → item scaling, and restoring label values after an AI revision.
- `js/scan.js`: camera, native `BarcodeDetector` or zxing-wasm decoding, and photo downscaling for label reads.
- `vendor/zxing-wasm/`: the pinned decoder, with hashes and update steps.
- `js/voice.js`: speech recognition (device or OpenAI, with silence detection), speech output, and the accept/cancel voice-command matcher.
- `js/pricing.js`: per-model prices (USD per 1M tokens) and cost math. Update it when providers change prices.
- `js/nutrients.js`: nutrient catalog, default goals, and sum/scale/goal-status helpers.
- `js/stats.js`: dates, daily totals, range summaries, and CSV.
- `js/db.js`: IndexedDB wrapper. The `usage` store holds one record per billed AI response, with token counts only and no prompt text. The `products` store holds scanned products by barcode. The `changes` store queues objects changed locally while the device is linked to an account; writes from the server bypass it.
- `js/app.js`: UI (Diary, Log, Trends, Settings).
