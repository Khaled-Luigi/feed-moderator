// Service worker: cache + throttle + Gemini call. The page never waits on us.
import { createScorer, createThrottle, normalizeConfig, scorePost, hashText } from './lib/scoring.js';
import {
  normalizeClaim,
  isPublicClaim,
  verifyClaim,
  VERIFY_SCHEMA_VERSION,
  budgetState,
  recordUsage,
  ocrImageText
} from './lib/verify.js';

const CACHE_PREFIX = 'fm_score:';
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_MAX = 600;

// Source checks are the only paid-per-query part of the extension, so they are cached
// hard and run one at a time: the same claim is never searched twice. The automatic
// path is also metered: a per-hour and a per-day ceiling are checked before any request.
const VERIFY_PREFIX = 'fm_verify:';
const AUTO_USAGE_KEY = 'fm_auto_usage';
const VERIFY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const VERIFY_MAX = 120;

// A project without search quota answers every grounded request with the same 429.
// Remember that for half an hour so a feed scroll does not fire one doomed request per
// post; the settings button and a manual «جرّب تاني» still try, because that is exactly
// how someone checks after enabling billing.
const GROUNDING_BLOCK_KEY = 'fm_grounding_block';
const GROUNDING_BLOCK_MS = 30 * 60 * 1000;
const TEST_CLAIM = 'جوجل اتأسست سنة ١٩٩٨ على إيد لاري بيدج وسيرجي برين';

const mem = new Map();
let writeCount = 0;

const throttle = createThrottle({ minGapMs: 1200, maxQueue: 40 });
const checkThrottle = createThrottle({ minGapMs: 1500, maxQueue: 6 });

async function getConfig() {
  const stored = await chrome.storage.local.get('fm_config');
  return normalizeConfig(stored && stored.fm_config);
}

async function cacheGet(key) {
  if (mem.has(key)) return mem.get(key);
  const name = CACHE_PREFIX + key;
  const stored = await chrome.storage.local.get(name);
  const entry = stored && stored[name];
  if (!entry) return null;
  if (!entry.at || Date.now() - entry.at > CACHE_TTL_MS) {
    await chrome.storage.local.remove(name);
    return null;
  }
  mem.set(key, entry.score);
  return entry.score;
}

async function cacheSet(key, score) {
  mem.set(key, score);
  await chrome.storage.local.set({ [CACHE_PREFIX + key]: { at: Date.now(), score } });
  writeCount++;
  if (writeCount % 25 === 0) await prune();
}

async function prune() {
  const all = await chrome.storage.local.get(null);
  const entries = Object.keys(all || {})
    .filter((k) => k.startsWith(CACHE_PREFIX))
    .map((k) => ({ k, at: (all[k] && all[k].at) || 0 }));
  if (entries.length <= CACHE_MAX) return;
  entries.sort((a, b) => a.at - b.at);
  const drop = entries.slice(0, entries.length - CACHE_MAX).map((e) => e.k);
  if (drop.length) await chrome.storage.local.remove(drop);
}

const score = createScorer({
  cacheGet,
  cacheSet,
  throttle,
  fetch: typeof fetch === 'function' ? fetch.bind(globalThis) : null
});

async function verifyCacheGet(key) {
  const name = VERIFY_PREFIX + key;
  const stored = await chrome.storage.local.get(name);
  const entry = stored && stored[name];
  if (!entry) return null;
  if (!entry.at || Date.now() - entry.at > VERIFY_TTL_MS) {
    await chrome.storage.local.remove(name);
    return null;
  }
  return entry.result || null;
}

async function verifyCacheSet(key, result) {
  await chrome.storage.local.set({ [VERIFY_PREFIX + key]: { at: Date.now(), result } });
  const all = await chrome.storage.local.get(null);
  const entries = Object.keys(all || {})
    .filter((k) => k.startsWith(VERIFY_PREFIX))
    .map((k) => ({ k, at: (all[k] && all[k].at) || 0 }));
  if (entries.length <= VERIFY_MAX) return;
  entries.sort((a, b) => a.at - b.at);
  const drop = entries.slice(0, entries.length - VERIFY_MAX).map((e) => e.k);
  if (drop.length) await chrome.storage.local.remove(drop);
}

async function readAutoUsage() {
  const stored = await chrome.storage.local.get(AUTO_USAGE_KEY);
  return (stored && stored[AUTO_USAGE_KEY]) || null;
}

async function autoBudget(cfg) {
  const usage = await readAutoUsage();
  return budgetState(usage, Date.now(), { perHour: cfg.autoMaxPerHour, perDay: cfg.autoMaxPerDay });
}

async function noteAutoUse() {
  const usage = await readAutoUsage();
  await chrome.storage.local.set({ [AUTO_USAGE_KEY]: recordUsage(usage, Date.now()) });
}

async function readGroundingBlock(cfg) {
  const stored = await chrome.storage.local.get(GROUNDING_BLOCK_KEY);
  const b = stored && stored[GROUNDING_BLOCK_KEY];
  if (!b || !b.at || Date.now() - b.at > GROUNDING_BLOCK_MS) return null;
  if (String(b.model || '') !== String(cfg.model || '')) return null;
  return b;
}

async function noteGroundingBlock(cfg, error) {
  await chrome.storage.local.set({ [GROUNDING_BLOCK_KEY]: { at: Date.now(), error: error, model: cfg.model } });
}

async function clearGroundingBlock() {
  await chrome.storage.local.remove(GROUNDING_BLOCK_KEY);
}

// opts.auto marks a check the page started on its own. It needs the settings opt-in,
// a public-looking claim, and room in the budget; the manual path is unchanged.
async function checkClaim(claimRaw, cfg, opts) {
  const auto = !!(opts && opts.auto);
  if (cfg.claimCheck === false) return { status: 'disabled' };
  if (auto && cfg.autoCheck !== true) return { status: 'auto_off' };
  const claim = normalizeClaim(claimRaw);
  if (!claim) return { status: 'error', error: 'claim_too_short' };
  if (auto && !isPublicClaim(claim)) return { status: 'error', error: 'claim_not_public' };
  const key = await hashText(claim + '|' + cfg.model + '|v' + VERIFY_SCHEMA_VERSION);
  const hit = await verifyCacheGet(key);
  if (hit) return { status: 'cached', result: hit, claim: claim };

  if (auto) {
    const budget = await autoBudget(cfg);
    if (!budget.allowed) {
      return {
        status: 'budget',
        reason: budget.reason,
        hourCount: budget.hourCount,
        perHour: budget.perHour,
        dayCount: budget.dayCount,
        perDay: budget.perDay
      };
    }
    const block = await readGroundingBlock(cfg);
    if (block) return { status: 'error', error: block.error };
  }

  return checkThrottle.run(async () => {
    const again = await verifyCacheGet(key);
    if (again) return { status: 'cached', result: again, claim: claim };
    if (auto) {
      const budget = await autoBudget(cfg);
      if (!budget.allowed) return { status: 'budget', reason: budget.reason };
    }
    const res = await verifyClaim(claim, cfg, { fetch: typeof fetch === 'function' ? fetch.bind(globalThis) : null });
    if (res.ok) {
      await verifyCacheSet(key, res.result);
      await clearGroundingBlock();
      if (auto) await noteAutoUse();
      return { status: 'ok', result: res.result, claim: claim };
    }
    if (res.error === 'grounding_unavailable' || res.error === 'grounding_rate_limited') {
      await noteGroundingBlock(cfg, res.error);
    }
    return { status: 'error', error: res.error };
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get('fm_config');
  if (!stored || !stored.fm_config) {
    await chrome.storage.local.set({ fm_config: normalizeConfig({}) });
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'FM_SCORE') {
    getConfig()
      .then((cfg) => score(msg.post || {}, cfg))
      .catch((e) => ({ status: 'error', error: String((e && e.message) || e) }))
      .then(async (result) => {
        if (result && result.status === 'error' && result.error === 'no_key') {
          sendResponse({ status: 'no_key' });
          return;
        }
        sendResponse(result || { status: 'error', error: 'empty' });
      });
    return true;
  }

  if (msg.type === 'FM_CHECK') {
    getConfig()
      .then((cfg) => checkClaim(msg.claim, cfg, { auto: !!msg.auto }))
      .catch((e) => ({ status: 'error', error: String((e && e.message) || e) }))
      .then((result) => sendResponse(result || { status: 'error', error: 'empty' }));
    return true;
  }

  if (msg.type === 'FM_OCR') {
    getConfig()
      .then((cfg) => ocrImageText(msg.url, cfg))
      .then((r) => sendResponse(r.ok ? { status: 'ok', text: r.text } : { status: 'error', error: r.error }))
      .catch((e) => sendResponse({ status: 'error', error: String((e && e.message) || e) }));
    return true;
  }

  if (msg.type === 'FM_TEST') {
    getConfig()
      .then((cfg) =>
        scorePost(
          {
            text: 'ESP32 + Arduino weather station tutorial with full source code link https://example.com/esp32-weather',
            author: 'test',
            time: ''
          },
          cfg
        )
      )
      .then((r) => sendResponse(r.ok ? { status: 'ok', score: r.score } : { status: 'error', error: r.error }))
      .catch((e) => sendResponse({ status: 'error', error: String((e && e.message) || e) }));
    return true;
  }

  if (msg.type === 'FM_TEST_SOURCES') {
    getConfig()
      .then((cfg) => checkClaim(TEST_CLAIM, cfg, { auto: false }))
      .then((r) => {
        if (r && (r.status === 'ok' || r.status === 'cached')) {
          const x = r.result || {};
          const srcs = (x.supporting || []).concat(x.conflicting || [], x.unsettled || []).slice(0, 3);
          sendResponse({
            status: 'ok',
            verdict: x.verdict,
            score: x.support ? x.support.score : null,
            source_count: x.source_count || 0,
            sources: srcs.map((s) => ({ domain: s.domain, url: s.url, title: s.title }))
          });
          return;
        }
        sendResponse(r || { status: 'error', error: 'empty' });
      })
      .catch((e) => sendResponse({ status: 'error', error: String((e && e.message) || e) }));
    return true;
  }

  if (msg.type === 'FM_AUTO_STATS') {
    getConfig()
      .then(async (cfg) => {
        const budget = await autoBudget(cfg);
        sendResponse({
          status: 'ok',
          enabled: cfg.autoCheck === true,
          allowed: budget.allowed,
          hourCount: budget.hourCount,
          perHour: budget.perHour,
          dayCount: budget.dayCount,
          perDay: budget.perDay
        });
      })
      .catch((e) => sendResponse({ status: 'error', error: String((e && e.message) || e) }));
    return true;
  }

  if (msg.type === 'FM_STATS') {
    chrome.storage.local.get(null).then((all) => {
      const n = Object.keys(all || {}).filter((k) => k.startsWith(CACHE_PREFIX)).length;
      sendResponse({ status: 'ok', cached: n, pending: throttle.pending });
    });
    return true;
  }
});
