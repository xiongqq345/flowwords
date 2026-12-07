// GitHub Secret Gist 2-device sync & conflict-free state merging.
// CRITICAL: Never send 'Cache-Control' header to api.github.com (breaks CORS preflight).

import { normalizeState, recomputeDayTotals } from './storage.js';

const GIST_API = 'https://api.github.com/gists';
const GIST_FILE = 'flowwords-sync.json';
const SYNC_PREFIX = 'eng1';

export function formatSyncKey(gistId, token) {
  return `${SYNC_PREFIX}:${gistId.trim()}:${token.trim()}`;
}

export function parseSyncKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const parts = s.split(':');
  if (parts.length !== 3 || parts[0] !== SYNC_PREFIX) return null;
  const [, gistId, token] = parts;
  if (!/^[a-f0-9]{16,64}$/i.test(gistId) || token.length < 10) return null;
  return { gistId, token };
}

function ghHeaders(token, withBody = false) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (withBody) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

function stripLocalOnlyFields(state) {
  const clean = normalizeState(state);
  // Active mid-session queue stays device-local; completed card states & sessions merge cleanly.
  return {
    version: clean.version,
    profile: clean.profile,
    settings: clean.settings,
    cards: clean.cards,
    daily: clean.daily,
  };
}

/**
 * Conflict-free merge across two device states:
 * - profile & settings: LWW by updatedAt
 * - cards: per-word/phrase LWW by u (updatedAt), tie-breaking by higher r (reps)
 * - daily: union of dateKeys & sessionIds (per-session LWW), recomputing day totals
 * - activeSession: kept from local state so live session is never clobbered mid-run
 */
export function mergeStates(localRaw, remoteRaw) {
  const local = normalizeState(localRaw);
  const remote = normalizeState(remoteRaw);

  const profile =
    (remote.profile?.updatedAt || 0) > (local.profile?.updatedAt || 0)
      ? { ...remote.profile }
      : { ...local.profile };

  const settings =
    (remote.settings?.updatedAt || 0) > (local.settings?.updatedAt || 0)
      ? { ...remote.settings }
      : { ...local.settings };

  const cards = {};
  const allCardIds = new Set([
    ...Object.keys(local.cards || {}),
    ...Object.keys(remote.cards || {}),
  ]);
  for (const id of allCardIds) {
    const lc = local.cards[id];
    const rc = remote.cards[id];
    if (!lc) {
      cards[id] = { ...rc };
    } else if (!rc) {
      cards[id] = { ...lc };
    } else {
      const lu = Number(lc.u || 0);
      const ru = Number(rc.u || 0);
      if (ru > lu) cards[id] = { ...rc };
      else if (lu > ru) cards[id] = { ...lc };
      else cards[id] = (rc.r || 0) > (lc.r || 0) ? { ...rc } : { ...lc };
    }
  }

  const daily = {};
  const allDays = new Set([
    ...Object.keys(local.daily || {}),
    ...Object.keys(remote.daily || {}),
  ]);
  for (const dk of allDays) {
    const ls = local.daily[dk]?.sessions || {};
    const rs = remote.daily[dk]?.sessions || {};
    const mergedSessions = {};
    const allSess = new Set([...Object.keys(ls), ...Object.keys(rs)]);
    for (const sid of allSess) {
      const a = ls[sid];
      const b = rs[sid];
      if (!a) mergedSessions[sid] = { ...b };
      else if (!b) mergedSessions[sid] = { ...a };
      else mergedSessions[sid] = (b.u || 0) >= (a.u || 0) ? { ...b } : { ...a };
    }
    daily[dk] = recomputeDayTotals({ sessions: mergedSessions });
  }

  return {
    ...local,
    profile,
    settings,
    cards,
    daily,
    activeSession: local.activeSession,
  };
}

export async function createSyncGist(token, initialState, fetchImpl = fetch) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) throw new Error('请输入 GitHub Token');
  const payload = stripLocalOnlyFields(initialState);
  const res = await fetchImpl(GIST_API, {
    method: 'POST',
    cache: 'no-store',
    headers: ghHeaders(cleanToken, true),
    body: JSON.stringify({
      description: 'FlowWords Learning Progress Sync (Private)',
      public: false,
      files: {
        [GIST_FILE]: {
          content: JSON.stringify(payload),
        },
      },
    }),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(
      res.status === 401
        ? 'Token 无效或已过期，请确认已勾选 gist 权限'
        : `创建同步库失败 (${res.status}): ${txt.slice(0, 120)}`
    );
  }
  const data = await res.json();
  return {
    gistId: data.id,
    token: cleanToken,
    syncKey: formatSyncKey(data.id, cleanToken),
  };
}

export async function pullRemoteState(cfg, fetchImpl = fetch) {
  const res = await fetchImpl(`${GIST_API}/${cfg.gistId}`, {
    method: 'GET',
    cache: 'no-store',
    headers: ghHeaders(cfg.token, false),
  });
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new Error('同步认证失败，请检查同步码或 Token');
    }
    if (res.status === 404) {
      throw new Error('未找到对应的云端同步 Gist');
    }
    throw new Error(`拉取同步失败 (${res.status})`);
  }
  const gist = await res.json();
  const file = gist.files?.[GIST_FILE] || Object.values(gist.files || {})[0];
  if (!file) return null;

  let text = file.content || '';
  if (file.truncated && file.raw_url) {
    const rawRes = await fetchImpl(file.raw_url, { cache: 'no-store' });
    if (!rawRes.ok) throw new Error(`拉取完整同步文件失败 (${rawRes.status})`);
    text = await rawRes.text();
  }
  if (!text.trim()) return null;
  return normalizeState(JSON.parse(text));
}

export async function pushRemoteState(cfg, mergedState, fetchImpl = fetch) {
  const payload = stripLocalOnlyFields(mergedState);
  const res = await fetchImpl(`${GIST_API}/${cfg.gistId}`, {
    method: 'PATCH',
    cache: 'no-store',
    headers: ghHeaders(cfg.token, true),
    body: JSON.stringify({
      files: {
        [GIST_FILE]: {
          content: JSON.stringify(payload),
        },
      },
    }),
  });
  if (!res.ok) {
    throw new Error(`上传同步失败 (${res.status})`);
  }
  return true;
}

export async function syncWithGist(cfg, localState, fetchImpl = fetch) {
  if (!cfg?.gistId || !cfg?.token) {
    throw new Error('未配置同步');
  }
  const remote = await pullRemoteState(cfg, fetchImpl);
  const merged = remote ? mergeStates(localState, remote) : normalizeState(localState);
  await pushRemoteState(cfg, merged, fetchImpl);
  return {
    merged,
    syncedAt: Date.now(),
    cardCount: Object.keys(merged.cards || {}).length,
  };
}
