# Food Log

A phone-installable web app (PWA) for calorie, macro and nutrient tracking. You describe what you ate in free text; an AI model (Claude, ChatGPT, or any OpenAI-compatible endpoint) asks clarifying questions if needed, then proposes a table of items and nutrients that you edit and accept.

No build step, no dependencies, no server code: plain HTML/CSS/ES modules.

## Architecture and where data lives

| What | Where |
|---|---|
| App code | static files in this folder, served over HTTPS |
| Diary entries, settings | IndexedDB **on the phone** (`food-log` database) |
| API keys | IndexedDB on the phone; never exported, sent only to the chosen provider |
| AI calls | browser → `api.anthropic.com` / `api.openai.com` / your compatible URL, directly |

What leaves the phone on each AI request: your typed text, the "About you" context from Settings, and (if enabled) names and macros of foods logged in the last 60 days. Nothing else goes anywhere.

The browser can evict storage for sites that aren't installed. **Install the app to the home screen** (the app asks for persistent storage) **and export a backup now and then** (Settings → Export backup). Keep backups outside this repo: they contain your diary, and the `.gitignore` excludes them.

## Features

- **Log**: free-text chat. The model either asks up to 3 questions with tap-to-answer options, or proposes items. Every number in the proposal is editable, each item has a portion multiplier, and you can keep chatting ("the rice was 300 g") to get a revised proposal. Nothing is saved until you press **Accept & log**.
- **Voice**: a mic button in the chat for dictation, and a hands-free **Voice** mode on the Log screen.
  - In voice mode the AI's questions and its estimate are read aloud (the model returns a short `speech` summary in your language), and the app listens for your answer.
  - Say "log it" to save, "cancel" to start over, or anything else to correct. Commands are understood in English, Hebrew, and Russian.
  - Speech-to-text runs either on the device's built-in recognition (free; on iPhone the audio goes to Apple's speech service) or through OpenAI transcription (uses your OpenAI key; audio goes to OpenAI; billed per minute and shown in Cost). Text-to-speech uses the phone's built-in voices.
- **Diary**: daily totals against goals, entries grouped by meal, with edit, log again and delete. The date picker allows back-logging.
- **Trends**: 7/30/90 days, this or last month, or a custom range. Shows a daily bar chart for any tracked nutrient with the goal line, average per logged day, days on goal, calories by meal, and top food sources.
- **AI cost counter** (Settings): estimated spend today, this month (with a projection at the current pace), last month, and all time. Shows the average cost per logged meal and a per-model token breakdown. The cost of each reply also appears in the chat, and each saved entry records what it cost. Costs are the token counts the provider reports multiplied by the prices in `js/pricing.js`; Claude prices are list prices, OpenAI prices are unverified. You can override any model's price in Settings, which re-prices past usage too.
- **Settings**, split into four tabs: **Goals** (tracked nutrients, goals, meal names), **AI** (provider, model, price, effort, API key, context for the AI), **Cost** (the cost counter), and **Data** (export, import, delete). Each tab has its own link, e.g. `#settings/cost`. Settings include provider, model, effort, and API key. Choose which of ~30 nutrients to track, with goals as *at most*, *at least*, or *about* (±10%). Add custom nutrients (the AI is asked to estimate them too). Set meal names and personal context for the AI. Export (JSON backup, daily CSV, item CSV), import, and delete.

## Data semantics (read before analysing exports)

- Nutrient values are **per item as eaten**, in the unit listed in the backup's `nutrients[]`.
- **`null` means unknown** (the model did not estimate it), never zero. Day totals carry `known/total` item counts; the UI marks partial totals with `+`.
- Averages in Trends count **logged days only**. A day with no entries means "not logged".
- Each entry stores `date` (local calendar day), `loggedAt` (ISO-8601 with UTC offset), and `timeZone` (IANA).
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

## Testing

`?mock` replaces the AI with canned answers, so the whole UI can be exercised without a key or cost. There's no test suite yet; changes so far were verified by driving headless Chrome over the DevTools protocol.

## Files

- `js/ai.js`: prompt, JSON schema (built from the nutrient list), and provider calls. Anthropic requests use structured outputs (`output_config.format`) plus server-side refusal fallbacks on models that support them. OpenAI requests use `response_format: json_schema` (strict).
- `js/voice.js`: speech recognition (device or OpenAI, with silence detection), speech output, and the accept/cancel voice-command matcher.
- `js/pricing.js`: per-model prices (USD per 1M tokens) and cost math. Update it when providers change prices.
- `js/nutrients.js`: nutrient catalog, default goals, and sum/scale/goal-status helpers.
- `js/stats.js`: dates, daily totals, range summaries, and CSV.
- `js/db.js`: IndexedDB wrapper. The `usage` store holds one record per billed AI response, with token counts only and no prompt text.
- `js/app.js`: UI (Diary, Log, Trends, Settings).
