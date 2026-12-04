// Model prices in USD per 1M tokens, used to turn the token counts each provider reports
// into an estimated cost. The provider's own billing page is the authority; this is a
// running estimate.
//
// Claude prices: Anthropic's list prices as cached on 2026-11-03.
// OpenAI prices: from memory, NOT verified; the user can override any price in Settings.

export const PRICES = {
  'claude-fable-5-2':  { in: 8,    out: 40,   cacheRead: 0.20, verified: true },
  'claude-fable-5-1':  { in: 10,   out: 50,   verified: true },
  'claude-opus-5-5':   { in: 4,    out: 20,   cacheRead: 0.20, verified: true },
  'claude-opus-5':     { in: 5,    out: 25,   verified: true },
  'claude-opus-4-8':   { in: 5,    out: 25,   verified: true },
  'claude-sonnet-5-5': { in: 2,    out: 10,   cacheRead: 0.10, verified: true },
  'claude-sonnet-5':   { in: 2,    out: 10,   verified: true },
  'claude-sonnet-4-6': { in: 3,    out: 15,   verified: true },
  'claude-haiku-5-5':  { in: 0.10, out: 0.50, verified: true },
  'claude-haiku-4-5':  { in: 1,    out: 5,    verified: true },
  'gpt-5':             { in: 1.25, out: 10,   verified: false },
  'gpt-5-mini':        { in: 0.25, out: 2,    verified: false },
  // Speech-to-text, priced per minute of audio (unverified).
  'gpt-4o-mini-transcribe': { perMinute: 0.003, verified: false },
  'gpt-4o-transcribe':      { perMinute: 0.006, verified: false },
  'whisper-1':              { perMinute: 0.006, verified: false },
};

// Resolve a model id to a price. Handles dated ids ("gpt-5-2025-08-07") and router
// prefixes ("anthropic/claude-sonnet-5-5") by longest-prefix match.
export function priceFor(model, overrides = {}) {
  if (!model) return null;
  if (overrides[model]) return { ...overrides[model], source: 'yours' };
  const bare = model.includes('/') ? model.split('/').pop() : model;
  if (overrides[bare]) return { ...overrides[bare], source: 'yours' };
  const key = Object.keys(PRICES).filter(k => bare === k || bare.startsWith(`${k}-`)).sort((a, b) => b.length - a.length)[0];
  if (!key) return null;
  const p = PRICES[key];
  return { ...p, source: p.verified ? 'list' : 'unverified' };
}

// usage: {input, output, cacheRead, cacheWrite} token counts (input excludes cached tokens).
// Returns USD, or null when the model has no known price.
export function costOf(usage, price) {
  if (price && usage.seconds !== undefined && price.perMinute >= 0) return (usage.seconds / 60) * price.perMinute;
  if (!price || !(price.in >= 0) || !(price.out >= 0)) return null;
  const cacheRead = price.cacheRead ?? price.in * 0.1;
  const cacheWrite = price.cacheWrite ?? price.in * 1.25;
  return ((usage.input || 0) * price.in
    + (usage.output || 0) * price.out
    + (usage.cacheRead || 0) * cacheRead
    + (usage.cacheWrite || 0) * cacheWrite) / 1e6;
}

export function fmtUSD(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '–';
  if (v === 0) return '$0';
  if (v < 0.001) return '<$0.001';
  if (v < 0.1) return `$${v.toFixed(3)}`;
  if (v < 100) return `$${v.toFixed(2)}`;
  return `$${Math.round(v)}`;
}

export function fmtTokens(n) {
  if (!n) return '0';
  if (n < 1000) return String(n);
  if (n < 1e6) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(2)}M`;
}
