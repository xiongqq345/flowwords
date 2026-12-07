// Dual persistence (localStorage + IndexedDB mirror), 04:00 AM study day boundary,
// per-session daily aggregation, and JSON backup import/export.

export const STATE_KEY = 'flowwords_state_v1';
export const SYNC_CFG_KEY = 'flowwords_sync_cfg_v1';
export const DAY_ROLLOVER_HOUR = 4;

const IDB_NAME = 'flowwords_db';
const IDB_STORE = 'kv';

export function getStudyDateKey(ms = Date.now()) {
  const shifted = new Date(ms - DAY_ROLLOVER_HOUR * 3600_000);
  const y = shifted.getFullYear();
  const m = String(shifted.getMonth() + 1).padStart(2, '0');
  const d = String(shifted.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDaysToDateKey(dateKey, deltaDays) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(y, m - 1, d + deltaDays, 12, 0, 0);
  const yy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function makeDefaultSettings(now = Date.now()) {
  return {
    dailyNew: 15,
    dailyMinutes: 30,
    phraseRatio: 0.2,
    requestRetention: 0.9,
    maxInterval: 365,
    enableSpelling: true,
    matureActiveRecall: true,
    accent: 'US',
    autoAudio: true,
    theme: 'light',
    updatedAt: now,
  };
}

export function makeInitialState(now = Date.now()) {
  return {
    version: 1,
    deviceId: makeId('dev'),
    profile: {
      onboarded: false,
      estimatedVocab: null,
      falseAlarmRate: 0,
      skipLv1: false,
      testedAt: null,
      updatedAt: 0,
    },
    settings: makeDefaultSettings(0),
    cards: {},
    daily: {},
    activeSession: null,
  };
}

export function makeId(prefix = 'id') {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function recomputeDayTotals(dayObj) {
  const sessions = dayObj?.sessions || {};
  let rev = 0;
  let nw = 0;
  let sec = 0;
  let ok = 0;
  let tot = 0;
  for (const s of Object.values(sessions)) {
    rev += Number(s.rev || 0);
    nw += Number(s.nw || 0);
    sec += Number(s.sec || 0);
    ok += Number(s.ok || 0);
    tot += Number(s.tot || 0);
  }
  return {
    sessions,
    rev,
    nw,
    sec,
    ok,
    tot,
  };
}

export function recordSessionDelta(state, dateKey, sessionId, delta, now = Date.now()) {
  if (!state.daily) state.daily = {};
  const existingDay = state.daily[dateKey] || { sessions: {}, rev: 0, nw: 0, sec: 0, ok: 0, tot: 0 };
  const sessions = { ...(existingDay.sessions || {}) };
  const cur = sessions[sessionId] || { rev: 0, nw: 0, sec: 0, ok: 0, tot: 0, u: now };
  sessions[sessionId] = {
    rev: cur.rev + (delta.rev || 0),
    nw: cur.nw + (delta.nw || 0),
    sec: cur.sec + (delta.sec || 0),
    ok: cur.ok + (delta.ok || 0),
    tot: cur.tot + (delta.tot || 0),
    u: now,
  };
  state.daily[dateKey] = recomputeDayTotals({ sessions });
  return state;
}

export function computeStreak(daily, todayKey = getStudyDateKey()) {
  if (!daily) return 0;
  const hasStudy = (k) => {
    const d = daily[k];
    return Boolean(d && ((d.rev || 0) + (d.nw || 0) > 0 || (d.sec || 0) >= 30));
  };
  let cursor = hasStudy(todayKey) ? todayKey : addDaysToDateKey(todayKey, -1);
  if (!hasStudy(cursor)) return 0;
  let streak = 0;
  while (hasStudy(cursor)) {
    streak += 1;
    cursor = addDaysToDateKey(cursor, -1);
  }
  return streak;
}

export function normalizeState(raw) {
  const base = makeInitialState(0);
  if (!raw || typeof raw !== 'object') return base;
  const out = {
    ...base,
    version: 1,
    deviceId: typeof raw.deviceId === 'string' && raw.deviceId ? raw.deviceId : base.deviceId,
    profile: { ...base.profile, ...(raw.profile || {}) },
    settings: { ...base.settings, ...(raw.settings || {}) },
    cards: raw.cards && typeof raw.cards === 'object' ? { ...raw.cards } : {},
    daily: {},
    activeSession: raw.activeSession && typeof raw.activeSession === 'object' ? raw.activeSession : null,
  };
  if (raw.daily && typeof raw.daily === 'object') {
    for (const [k, day] of Object.entries(raw.daily)) {
      if (!day || typeof day !== 'object') continue;
      if (day.sessions && typeof day.sessions === 'object') {
        out.daily[k] = recomputeDayTotals(day);
      } else {
        out.daily[k] = recomputeDayTotals({
          sessions: {
            legacy: {
              rev: Number(day.rev || 0),
              nw: Number(day.nw || 0),
              sec: Number(day.sec || 0),
              ok: Number(day.ok || 0),
              tot: Number(day.tot || 0),
              u: 0,
            },
          },
        });
      }
    }
  }
  return out;
}

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGet(key) {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbSet(key, val) {
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(val, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function requestPersistentStorage() {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      await navigator.storage.persist();
    }
  } catch {
    // ignore
  }
}

export async function loadState() {
  let raw = null;
  try {
    if (typeof localStorage !== 'undefined') {
      const s = localStorage.getItem(STATE_KEY);
      if (s) raw = JSON.parse(s);
    }
  } catch {
    raw = null;
  }
  if (!raw) {
    raw = await idbGet(STATE_KEY);
  }
  return normalizeState(raw);
}

export async function saveState(state) {
  const clean = normalizeState(state);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STATE_KEY, JSON.stringify(clean));
    }
  } catch {
    // quota fallback to IndexedDB
  }
  await idbSet(STATE_KEY, clean);
  return clean;
}

export function loadSyncConfig() {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(SYNC_CFG_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function saveSyncConfig(cfg) {
  try {
    if (typeof localStorage !== 'undefined') {
      if (cfg) localStorage.setItem(SYNC_CFG_KEY, JSON.stringify(cfg));
      else localStorage.removeItem(SYNC_CFG_KEY);
    }
  } catch {
    // ignore
  }
  await idbSet(SYNC_CFG_KEY, cfg || null);
}

export async function restoreSyncConfig() {
  const ls = loadSyncConfig();
  if (ls) return ls;
  const idb = await idbGet(SYNC_CFG_KEY);
  if (idb && typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(SYNC_CFG_KEY, JSON.stringify(idb));
    } catch {
      // ignore
    }
  }
  return idb;
}

export function makeExportPayload(state) {
  // Strip activeSession transient UI state? Keep everything except tokens (tokens aren't in state anyway).
  return {
    app: 'FlowWords',
    exportedAt: new Date().toISOString(),
    data: normalizeState(state),
  };
}

export function validateBackupJson(text) {
  const parsed = JSON.parse(text);
  const candidate = parsed?.data && parsed?.app === 'FlowWords' ? parsed.data : parsed;
  if (!candidate || typeof candidate !== 'object' || typeof candidate.cards !== 'object') {
    throw new Error('备份文件格式不正确');
  }
  return normalizeState(candidate);
}
