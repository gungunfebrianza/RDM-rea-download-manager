'use strict';

// Single source of truth for the Desktop App <-> Browser Extension bridge contract.
// Keeps protocol versions, error codes, action enums, throttle shape, checksum parsing,
// and unified Site Profiles aligned across main process, renderer, and extension builds.

const { ERR } = require('../main/errors');

const PROTOCOL = 2;
const MIN_EXTENSION_PROTOCOL = 2;

const ACTIONS = Object.freeze(['pause', 'resume', 'open', 'folder', 'show', 'undo', 'retry', 'remove']);
const APP_ACTIONS = Object.freeze(['focus', 'pauseAll', 'resumeAll', 'throttle']);
const CAPABILITIES = Object.freeze(['sse', 'appAction', 'profiles', 'controlRemove', 'siteRuleExt', 'directLinks', 'checksum', 'subtitles']);
const QUALITIES = Object.freeze(['', 'best', '2160', '1440', '1080', '720', '480', '360', 'audio']);
const SAFE_CLIENT_HEADERS = Object.freeze([
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'accept-language',
]);

const ALGO_LEN = { md5: 32, sha1: 40, sha256: 64, sha512: 128 };

/** Parse a checksum hint ({ algorithm, value|expected } or "sha256:<hex>" or raw hex). */
function parseExpectedChecksum(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    const s = input.trim();
    const prefixed = /^(sha512|sha256|sha1|md5)\s*[:=]\s*([0-9a-f]{32,128})$/i.exec(s);
    if (prefixed) {
      const alg = prefixed[1].toLowerCase();
      const hex = prefixed[2].toLowerCase();
      return hex.length === ALGO_LEN[alg] ? { algorithm: alg, expected: hex } : null;
    }
    const raw = /^[0-9a-f]{32,128}$/i.test(s) ? s.toLowerCase() : '';
    if (raw.length === 128) return { algorithm: 'sha512', expected: raw };
    if (raw.length === 64) return { algorithm: 'sha256', expected: raw };
    if (raw.length === 40) return { algorithm: 'sha1', expected: raw };
    if (raw.length === 32) return { algorithm: 'md5', expected: raw };
    return null;
  }
  if (typeof input === 'object') {
    const alg = String(input.algorithm || '').toLowerCase();
    const val = String(input.expected || input.value || '').trim().toLowerCase();
    if (ALGO_LEN[alg] && val.length === ALGO_LEN[alg] && /^[0-9a-f]+$/.test(val)) {
      return { algorithm: alg, expected: val };
    }
  }
  return null;
}

/** Normalize throttle state into the single contract shape shared by app & extension. */
function normalizeThrottleState(raw) {
  if (!raw || typeof raw !== 'object') {
    return { tempThrottle: null, scheduledActive: false, effectiveLimitKB: 0 };
  }
  const temp =
    raw.tempThrottle && Number(raw.tempThrottle.limitKB) > 0 && Number(raw.tempThrottle.until) > 0
      ? { limitKB: Math.floor(Number(raw.tempThrottle.limitKB)), until: Math.floor(Number(raw.tempThrottle.until)) }
      : null;
  return {
    tempThrottle: temp,
    scheduledActive: !!raw.scheduledActive,
    effectiveLimitKB: Math.max(0, Math.floor(Number(raw.effectiveLimitKB) || 0)),
  };
}

/** Normalize a unified Site Profile entry (superset of siteRule + captureSkip + extension prefs). */
function normalizeSiteProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const site = String(raw.site || raw.host || '').trim().toLowerCase();
  if (!site || !/^[a-z0-9.*-]+$/.test(site)) return null;
  const quality = QUALITIES.includes(raw.quality) ? raw.quality : '';
  const out = {
    site,
    queueId: typeof raw.queueId === 'string' ? raw.queueId.slice(0, 64) : '',
    quality,
    maxConnections: Math.max(0, Math.min(32, Math.floor(Number(raw.maxConnections) || 0))),
    maxConcurrent: Math.max(0, Math.min(16, Math.floor(Number(raw.maxConcurrent) || 0))),
    captureExts: Array.isArray(raw.captureExts)
      ? [...new Set(raw.captureExts.map((x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '')).filter(Boolean))].slice(0, 40)
      : [],
    saveDir: typeof raw.saveDir === 'string' ? raw.saveDir.slice(0, 260) : '',
    skipCapture: !!raw.skipCapture,
    hideVideoBtn: !!raw.hideVideoBtn,
    allowAuth: !!raw.allowAuth,
  };
  return out;
}

module.exports = {
  PROTOCOL,
  MIN_EXTENSION_PROTOCOL,
  ERR,
  ACTIONS,
  APP_ACTIONS,
  CAPABILITIES,
  QUALITIES,
  SAFE_CLIENT_HEADERS,
  parseExpectedChecksum,
  normalizeThrottleState,
  normalizeSiteProfile,
};
