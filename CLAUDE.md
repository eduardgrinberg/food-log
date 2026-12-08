# CLAUDE.md

Food Log: a phone-installable PWA for AI-estimated calorie and nutrient logging. Read `README.md` first for the architecture and data semantics.

## Ground rules

- **This repo is public** and is served as-is by GitHub Pages from `main`. Pushing to `main` deploys.
- **No personal data in the code, ever.** Diary, settings, API keys, and the user's context live only in the browser's IndexedDB. The pre-push hook (`scripts/check-private.sh`) enforces this. Never bypass it with `--no-verify`, and never commit `.private-patterns` or app exports.
- **No build step, no dependencies.** Plain ES modules. Keep it that way unless there's a strong reason.
- **The one vendored file set is `vendor/zxing-wasm/`** (the iPhone barcode decoder). Keep it pinned: unmodified upstream files with their sha256 in its README. Its WebAssembly needs `'wasm-unsafe-eval'` in the CSP in `index.html`; do not remove it.
- **`null` means unknown, never zero.** This applies to nutrients, sums, and the AI schema. Averages count logged days only.
- **Bump `APP_VERSION` (`js/app.js`) and `CACHE` (`sw.js`) with every shell change.** Add new files to `SHELL` in `sw.js`, or the offline cache won't include them.
- **Central database rules** (`supabase/`, `js/cloud.js`):
  - Change the schema only by adding a new migration file; never edit an applied one. Every table needs row-level security, with a policy limiting it to `auth.uid()`.
  - Only the publishable key goes in `js/config.js`. The secret or service-role key must never appear in this repo.
  - A device belongs to one account at a time. Do not relax the check in `adoptSession` that requires removing another account's data first, because a shared phone would otherwise merge one person's diary into another's account.
  - API keys are never synced.
  - Storage is either This device (not linked) or Cloud (linked, with a full copy on the device). `moveToDevice` must download everything and check it arrived *before* calling `delete_my_account`; do not reorder those steps. Signing out without wiping keeps the device linked, so its copy still counts as that account's data. Only `stopSyncing` or `moveToDevice` makes it the device's own.
  - When syncing, the newest `updated_at` wins, both in `push_records` and in `apply` in `cloud.js`. Keep the two in step.
  - Tests run against `supabase start` (Docker), reading sign-in codes from Mailpit.
  - Keep `enable_confirmations = true` under `auth.email` in `supabase/config.jsonc`. With it off, anyone could create a password account under someone else's email; that person's later code sign-in would land in the attacker's account.
  - The hosted project is `foffksvaehnxukinjaoy` (EU, Ireland). Change it with `supabase db push --remote` and `supabase config push`, after `supabase config diff` and a `--dry-run`. Its SMTP settings live only in the dashboard and are not declared in `config.jsonc`; keep it that way, so `config push` leaves them alone.
  - `supabase link` records the hosted service versions in `supabase/.temp/`. If `supabase start` then fails to pull an image (for example `postgrest:v17.1`), move `supabase/.temp/rest-version` aside while starting the local stack, and put it back afterwards.
- Changing the AI reply schema (`buildSchema` in `js/ai.js`) changes what every provider must return. Update `normalizeTurn` and `mockTurn` together with it. The schema has two modes, `log` and `recipe`; both share the item shape.
- **Recipes:** recipes work by weight only, never servings. A dish weighs `totalGrams` if the user weighed it, else the sum of its ingredients' grams (`dishGrams`). Values for a recipe item always come from the saved recipe for the item's grams (`resolveRecipes` in `js/recipes.js`), never from the AI's numbers. Entries are snapshots, so editing a recipe must not rewrite entries logged from it.
- **New synced kinds** need a migration that widens `records_kind_check`, pushed to the hosted project **before** the app that writes them ships: a rejected kind fails the whole push batch, so nothing syncs. Older app versions skip kinds they don't know.

## GitHub account

The repo belongs to the personal account `eduardgrinberg`. This machine's default `gh` account is a different (work) one, and it must stay the default. This clone is set up so the work account never touches the repo:
- repo-local `user.name` / `user.email`: the account's GitHub noreply address
- a repo-local credential helper: `gh auth token --user eduardgrinberg`

Plain `git push` therefore uses the right account. For `gh` commands here, prefix them with `GH_TOKEN="$(gh auth token --user eduardgrinberg)"`.

## Testing

- `python3 -m http.server 8765`, then open `http://localhost:8765/?mock`. The mock AI returns a question, then a proposal, and reports fake token usage.
- Real-provider calls have not been exercised by automated tests. The in-app **Test connection** button is the live check.
- Barcodes: headless tests feed a canvas with a drawn EAN-13 to `getUserMedia`, stub `fetch` for Open Food Facts, and set the label photo with `DOM.setFileInputFiles`. Run once with `BarcodeDetector` deleted, to exercise the zxing (iPhone) path.
- Voice: headless tests fake `SpeechRecognition` and `speechSynthesis`, and feed a synthetic oscillator stream to the real `MediaRecorder` for the OpenAI transcription path.
