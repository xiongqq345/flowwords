import { STATE, RATING, createCard, retrievability, formatIntervalLabel } from './fsrs.js';
import {
  getStudyDateKey,
  addDaysToDateKey,
  computeStreak,
  loadState,
  saveState,
  restoreSyncConfig,
  saveSyncConfig,
  requestPersistentStorage,
  makeExportPayload,
  validateBackupJson,
} from './storage.js';
import {
  parseSyncKey,
  formatSyncKey,
  createSyncGist,
  syncWithGist,
  pullRemoteState,
  mergeStates,
} from './sync.js';
import {
  unlockAudio,
  speakWord,
  speakSentence,
  stopAllAudio,
  startCommutePlayer,
  stopCommutePlayer,
} from './audio.js';
import {
  buildPlacementTest,
  pickVerificationItems,
  scorePlacementTest,
} from './placement.js';
import {
  buildDailyPlan,
  createStudySession,
  getCurrentReviewId,
  getCurrentBatchIds,
  getCurrentNewItemId,
  getCurrentOutputTask,
  submitReviewRating,
  markKnownCurrent,
  advanceNewLearnNext,
  submitNewQuizAnswer,
  checkTypedAnswer,
  submitOutputResult,
  skipStageToNext,
  pickExtraNewIds,
  buildClozeParts,
  buildLetterHint,
  getPreviewLabels,
  enterOutputOrDone,
} from './session.js';
import { renderQrSvg } from './qr.js';

const rootEl = document.getElementById('app');
const toastRoot = document.getElementById('toast-root');

const ctx = {
  vocab: [],
  vocabById: new Map(),
  placementData: null,
  state: null,
  syncCfg: null,
  syncStatus: 'idle', // 'idle' | 'syncing' | 'ok' | 'error'
  syncMsg: '',
  lastSyncedAt: 0,
  syncDebounceTimer: null,
  tab: 'today', // 'today' | 'lexicon' | 'stats' | 'settings'
  route: 'main', // 'main' | 'onboarding' | 'placement' | 'study'
  // Onboarding / Sync modal state
  showSyncRestore: false,
  showSyncKeyPlain: false,
  // Placement UI state
  placement: null,
  // Session transient UI state
  quizPendingChoice: null, // { selected, isCorrect, options }
  quizOptionsCache: {},
  outputOptionsCache: {},
  outputSelectedChoice: null,
  outputWasCorrect: null,
  outputTouchOverride: null,
  // Lexicon UI state
  lexQuery: '',
  lexFilter: 'all',
  lexLimit: 80,
  detailItemId: null,
  // Commute modal state
  commute: null,
  iosTipDismissed: localStorage.getItem('flowwords_ios_tip_dismissed') === '1',
};

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toast(msg) {
  if (!toastRoot) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  toastRoot.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function isIOS() {
  return /iPhone|iPad|iPod/i.test(navigator.userAgent || '');
}

function isStandalone() {
  return Boolean(window.navigator.standalone || window.matchMedia?.('(display-mode: standalone)').matches);
}

function applyTheme() {
  const theme = ctx.state?.settings?.theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', theme);
}

async function persistState(triggerSync = true) {
  await saveState(ctx.state);
  if (triggerSync && ctx.syncCfg) {
    scheduleAutoSync();
  }
}

function scheduleAutoSync() {
  if (!ctx.syncCfg) return;
  clearTimeout(ctx.syncDebounceTimer);
  ctx.syncDebounceTimer = setTimeout(() => {
    runSync(true);
  }, 2800);
}

async function runSync(silent = false) {
  if (!ctx.syncCfg || ctx.syncStatus === 'syncing') return;
  if (navigator.onLine === false) {
    ctx.syncStatus = 'idle';
    ctx.syncMsg = '离线模式';
    render();
    return;
  }
  ctx.syncStatus = 'syncing';
  ctx.syncMsg = '同步中…';
  if (!silent) render();
  try {
    const res = await syncWithGist(ctx.syncCfg, ctx.state);
    ctx.state = res.merged;
    await saveState(ctx.state);
    ctx.syncStatus = 'ok';
    ctx.lastSyncedAt = res.syncedAt;
    ctx.syncMsg = '已同步';
    applyTheme();
    if (!silent) toast('两端进度已合并同步');
  } catch (err) {
    ctx.syncStatus = 'error';
    ctx.syncMsg = err.message || '同步失败';
    if (!silent) toast(ctx.syncMsg);
  }
  render();
}

function formatHighlightedExample(ex, exAns) {
  if (!ex) return '';
  if (!exAns) return esc(ex);
  const idx = ex.toLowerCase().indexOf(exAns.toLowerCase());
  if (idx === -1) return esc(ex);
  return (
    esc(ex.slice(0, idx)) +
    '<mark>' +
    esc(ex.slice(idx, idx + exAns.length)) +
    '</mark>' +
    esc(ex.slice(idx + exAns.length))
  );
}

function pickDistractorsForItem(target, field = 'cn', count = 3) {
  const pool = [];
  const targetVal = field === 'cn' ? target.cn : target.clean;
  let step = 7;
  const start = (target.ord * 13 + 5) % ctx.vocab.length;
  for (let i = 0; i < ctx.vocab.length && pool.length < count; i++) {
    const cand = ctx.vocab[(start + i * step) % ctx.vocab.length];
    if (!cand || cand.id === target.id) continue;
    if (cand.t !== target.t) continue;
    const val = field === 'cn' ? cand.cn : cand.clean;
    if (!val || val === targetVal || pool.includes(val)) continue;
    pool.push(val);
  }
  // Fallback if same type wasn't enough
  for (let i = 0; i < ctx.vocab.length && pool.length < count; i++) {
    const cand = ctx.vocab[(start + i * 11) % ctx.vocab.length];
    const val = field === 'cn' ? cand.cn : cand.clean;
    if (cand && cand.id !== target.id && val && val !== targetVal && !pool.includes(val)) {
      pool.push(val);
    }
  }
  return pool;
}

function deterministicShuffle(arr, seedStr) {
  const out = [...arr];
  let h = 2166136261;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  for (let i = out.length - 1; i > 0; i--) {
    h = (Math.imul(h, 1664525) + 1013904223) >>> 0;
    const j = h % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function getQuizOptions(item) {
  if (ctx.quizOptionsCache[item.id]) return ctx.quizOptionsCache[item.id];
  const dist = pickDistractorsForItem(item, 'cn', 3);
  const opts = deterministicShuffle([item.cn, ...dist], item.id + '_q');
  ctx.quizOptionsCache[item.id] = opts;
  return opts;
}

function getOutputOptions(item) {
  if (ctx.outputOptionsCache[item.id]) return ctx.outputOptionsCache[item.id];
  const dist = pickDistractorsForItem(item, 'clean', 3);
  const opts = deterministicShuffle([item.clean, ...dist], item.id + '_o');
  ctx.outputOptionsCache[item.id] = opts;
  return opts;
}

// =========================================================================
// Rendering: Onboarding & Placement
// =========================================================================

function renderOnboarding() {
  return `
  <div class="main-content" style="padding-bottom:32px;">
    <div style="display:flex;align-items:center;gap:10px;margin:8px 0 18px;">
      <div class="brand-dot" style="width:36px;height:36px;font-size:1rem;">Fw</div>
      <div>
        <div style="font-weight:800;font-size:1.15rem;">FlowWords</div>
        <div class="subtle" style="font-size:0.8rem;">日常流畅沟通 & 雅思 7–8 分词块系统</div>
      </div>
    </div>

    <div class="card">
      <h1 style="margin:0 0 8px;font-size:1.45rem;line-height:1.3;">每天 30 分钟，把词汇变成能开口的表达</h1>
      <p class="subtle" style="margin:0 0 16px;">不需要自己找词库或算复习日期，全部已内置好：</p>
      <div style="display:grid;gap:10px;margin-bottom:18px;">
        <div class="card-muted" style="padding:12px 14px;border-radius:12px;">
          <strong>1. 精选 ${ctx.vocab.length.toLocaleString()} 条高频词与短语</strong>
          <div class="subtle">覆盖四级进阶到雅思 7–8 核心实用词，内置 ~590 条地道动词短语和口语固定搭配，自动避开生僻学术词。</div>
        </div>
        <div class="card-muted" style="padding:12px 14px;border-radius:12px;">
          <strong>2. FSRS 智能抗遗忘引擎</strong>
          <div class="subtle">比传统艾宾浩斯表少 20%–30% 无效复习；熟词可一键「斩词」，待复习多时自动控新词防积压。</div>
        </div>
        <div class="card-muted" style="padding:12px 14px;border-radius:12px;">
          <strong>3. Mac + iOS 云端实时同步</strong>
          <div class="subtle">用你自己的 GitHub 私有 Gist 同步进度，可添加到 iPhone 主屏幕离线使用。</div>
        </div>
      </div>

      <button class="btn btn-primary btn-block" id="btn-start-placement">
        先测 3 分钟词汇量（自动评估起点）
      </button>
      <button class="btn btn-secondary btn-block" id="btn-skip-placement" style="margin-top:10px;">
        跳过测试，直接从四级高频起步
      </button>

      <div style="margin-top:14px;padding-top:14px;border-top:1px solid var(--border);text-align:center;">
        <button class="btn btn-ghost btn-sm" id="btn-toggle-restore">
          已有同步码？一键恢复另一端进度 ▾
        </button>
        ${
          ctx.showSyncRestore
            ? `<div style="margin-top:10px;text-align:left;">
                <input id="inp-onboard-sync" class="input-field" placeholder="粘贴同步码 eng1:gistId:token" autocapitalize="off" autocomplete="off" spellcheck="false" />
                <button class="btn btn-primary btn-block" id="btn-onboard-sync-go" style="margin-top:8px;">连接并恢复学习进度</button>
               </div>`
            : ''
        }
      </div>
    </div>
  </div>`;
}

function startPlacement() {
  const checklist = buildPlacementTest(ctx.placementData, Date.now() % 100000);
  ctx.placement = {
    phase: 'check', // 'check' | 'verify' | 'result'
    checklist,
    index: 0,
    yesIds: new Set(),
    verifyItems: [],
    verifyIndex: 0,
    verifyResults: [],
    result: null,
  };
  ctx.route = 'placement';
  render();
}

function renderPlacement() {
  const pl = ctx.placement;
  if (!pl) return '';

  if (pl.phase === 'check') {
    const item = pl.checklist[pl.index];
    const pct = Math.round(((pl.index + 1) / pl.checklist.length) * 100);
    return `
    <div class="study-shell">
      <div class="study-header">
        <button class="btn btn-ghost btn-sm" id="btn-pl-exit">← 返回</button>
        <div class="checklist-progress">词汇量摸底 · ${pl.index + 1} / ${pl.checklist.length}</div>
        <div style="width:48px;"></div>
      </div>
      <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
      <div class="card study-card" style="justify-content:center;text-align:center;padding:32px 20px;">
        <div>
          <p class="subtle" style="margin:0 0 12px;">你是否认识这个词并大概知道它的意思？（含少量干扰假词，请如实选择）</p>
          <div style="font-size:2.3rem;font-weight:800;letter-spacing:-0.02em;margin:18px 0 32px;">${esc(item.w)}</div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
            <button class="btn btn-secondary" id="btn-pl-no" style="min-height:56px;">不认识</button>
            <button class="btn btn-primary" id="btn-pl-yes" style="min-height:56px;">认识</button>
          </div>
          <div class="kbd-hint">快捷键：1 不认识 · 2 认识</div>
        </div>
      </div>
    </div>`;
  }

  if (pl.phase === 'verify') {
    const v = pl.verifyItems[pl.verifyIndex];
    const pct = Math.round(((pl.verifyIndex + 1) / pl.verifyItems.length) * 100);
    return `
    <div class="study-shell">
      <div class="study-header">
        <button class="btn btn-ghost btn-sm" id="btn-pl-exit">← 返回</button>
        <div class="checklist-progress">快速核验 · ${pl.verifyIndex + 1} / ${pl.verifyItems.length}</div>
        <div style="width:48px;"></div>
      </div>
      <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
      <div class="card study-card">
        <div>
          <p class="subtle" style="margin:0 0 8px;">顺手确认几个你标为「认识」的词，选出最接近的中文释义：</p>
          <div style="font-size:2rem;font-weight:800;margin:12px 0 18px;">${esc(v.w)}</div>
          <div class="choice-list">
            ${v.options
              .map(
                (opt, i) =>
                  `<button class="choice-btn" data-pl-opt="${i}">${esc(opt)}</button>`
              )
              .join('')}
          </div>
        </div>
      </div>
    </div>`;
  }

  const r = pl.result;
  return `
  <div class="main-content" style="padding-bottom:32px;">
    <div class="card">
      <span class="badge badge-accent">摸底评估完成</span>
      <h1 style="margin:10px 0 4px;font-size:2rem;">约 ${r.estimatedVocab.toLocaleString()} 词</h1>
      <div style="font-weight:700;color:var(--accent);margin-bottom:8px;">${esc(r.levelLabel)}</div>
      <p style="margin:0 0 14px;">${esc(r.ieltsHint)}</p>
      <div class="card-muted" style="padding:12px 14px;border-radius:12px;margin-bottom:14px;font-size:0.86rem;">
        <div>抽样核验准确率：<strong>${Math.round(r.verifyAcc * 100)}%</strong>（${r.verifyCorrect}/${r.verifyTotal || 0}） · 假词误选率：<strong>${Math.round(r.falseAlarmRate * 100)}%</strong></div>
      </div>

      <label style="display:flex;align-items:flex-start;gap:10px;padding:12px;border:1px solid var(--border);border-radius:12px;margin-bottom:16px;cursor:pointer;">
        <input type="checkbox" id="chk-pl-skip-lv1" ${r.recommendSkipLv1 ? 'checked' : ''} style="width:20px;height:20px;margin-top:2px;" />
        <div>
          <strong>跳过 Lv1 基础高频词（直接学 Lv2–Lv3 + 短语）</strong>
          <div class="subtle">${r.recommendSkipLv1 ? '你的测试表现高于四级基础，建议勾选以节省时间。' : '当前建议先不勾选，从 Lv1 巩固日常高频最稳妥（随时可在设置修改）。'}</div>
        </div>
      </label>

      <button class="btn btn-primary btn-block" id="btn-pl-save">保存评估并进入今日学习</button>
    </div>
  </div>`;
}

// =========================================================================
// Rendering: Main Tabs
// =========================================================================

function renderTopBar() {
  const streak = computeStreak(ctx.state.daily, getStudyDateKey());
  let syncClass = '';
  let syncText = '未开启同步';
  if (ctx.syncCfg) {
    if (ctx.syncStatus === 'ok') {
      syncClass = 'pill-ok';
      syncText = '● 已同步';
    } else if (ctx.syncStatus === 'syncing') {
      syncText = '↻ 同步中';
    } else if (ctx.syncStatus === 'error') {
      syncClass = 'pill-warn';
      syncText = '! 同步重试';
    } else {
      syncText = '● 云同步就绪';
    }
  }
  return `
  <header class="top-bar">
    <div class="top-bar-inner">
      <div class="brand">
        <div class="brand-dot">Fw</div>
        <span>FlowWords</span>
      </div>
      <div class="top-pills">
        <span class="pill">🔥 ${streak} 天</span>
        <button class="pill pill-btn ${syncClass}" id="btn-top-sync">${syncText}</button>
      </div>
    </div>
  </header>`;
}

function renderBottomNav() {
  const tabs = [
    { id: 'today', ico: '☀', label: '今日' },
    { id: 'lexicon', ico: '📖', label: '词库' },
    { id: 'stats', ico: '📊', label: '统计' },
    { id: 'settings', ico: '⚙', label: '同步与设置' },
  ];
  return `
  <nav class="bottom-nav">
    <div class="bottom-nav-inner">
      ${tabs
        .map(
          (t) => `<button class="nav-item ${ctx.tab === t.id ? 'active' : ''}" data-tab="${t.id}">
            <span class="nav-ico">${t.ico}</span>
            <span>${t.label}</span>
          </button>`
        )
        .join('')}
    </div>
  </nav>`;
}

function renderTodayTab() {
  const now = Date.now();
  const plan = buildDailyPlan(ctx.vocab, ctx.state, now);
  const targetMin = ctx.state.settings.dailyMinutes || 30;
  const doneMin = Math.round((plan.todaySeconds || 0) / 60);
  const pct = Math.min(1, doneMin / Math.max(1, targetMin));
  const r = 42;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - pct);

  const active = ctx.state.activeSession;
  const hasResume = Boolean(active && active.stage !== 'done');
  const hasWork = plan.plannedReviews.length + plan.plannedNew.length > 0;
  const totalStudied = Object.keys(ctx.state.cards || {}).length;

  let iosTipHtml = '';
  if (isIOS() && !isStandalone() && !ctx.iosTipDismissed) {
    iosTipHtml = `
    <div class="banner banner-teal">
      <div>
        <strong>添加到 iPhone 主屏幕像 App 一样使用</strong>
        <div style="margin-top:3px;font-size:0.83rem;">点 Safari 底部「分享」→「添加到主屏幕」。提示：iOS 主屏幕 App 与浏览器本地存储隔离，添加后在主屏幕里点开一次粘贴同步码即可。</div>
      </div>
      <button class="btn btn-ghost btn-sm" id="btn-dismiss-ios-tip" aria-label="关闭提示">✕</button>
    </div>`;
  }

  let backlogHtml = '';
  if (plan.backlogNote) {
    backlogHtml = `<div class="banner banner-amber"><div><strong>防积压自动调节：</strong>${esc(plan.backlogNote)}</div></div>`;
  }

  let ctaBlock = '';
  if (hasResume) {
    const stageName = active.stage === 'review' ? '第1步·复习' : active.stage === 'new' ? '第2步·新词' : '第3步·输出巩固';
    ctaBlock = `
      <button class="btn btn-primary btn-block" id="btn-resume-session">继续刚才的学习（${stageName}）</button>
      <div class="action-row">
        <button class="btn btn-secondary" id="btn-restart-session">重新规划今日任务</button>
        ${totalStudied > 0 ? `<button class="btn btn-secondary" id="btn-open-commute">🎧 随身听模式</button>` : ''}
      </div>`;
  } else if (hasWork) {
    ctaBlock = `
      <button class="btn btn-primary btn-block" id="btn-start-session">
        开始今日学习 · 约 ${plan.estMinutes} 分钟（复习 ${plan.plannedReviews.length} · 新词 ${plan.plannedNew.length}）
      </button>
      ${
        totalStudied > 0
          ? `<div class="action-row"><button class="btn btn-secondary" id="btn-open-commute">🎧 随身听磨耳朵</button></div>`
          : ''
      }`;
  } else {
    ctaBlock = `
      <div class="banner banner-teal" style="margin-top:12px;">
        <div><strong>今日计划已全部完成！</strong>你已经完成了今天的复习与新学配额。</div>
      </div>
      <div class="action-row">
        <button class="btn btn-primary" id="btn-extra-new">再加 5 个新词</button>
        <button class="btn btn-secondary" id="btn-review-hard">错词 / 收藏巩固</button>
        ${totalStudied > 0 ? `<button class="btn btn-secondary" id="btn-open-commute">🎧 随身听模式</button>` : ''}
      </div>`;
  }

  return `
  ${iosTipHtml}
  ${backlogHtml}
  <div class="card">
    <div class="hero-grid">
      <div class="ring-wrap">
        <svg width="104" height="104" viewBox="0 0 104 104">
          <circle cx="52" cy="52" r="${r}" fill="none" stroke="var(--bg-subtle)" stroke-width="9" />
          <circle cx="52" cy="52" r="${r}" fill="none" stroke="var(--accent)" stroke-width="9"
            stroke-linecap="round" stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}"
            transform="rotate(-90 52 52)" />
        </svg>
        <div class="ring-center">
          <div class="ring-val">${doneMin}<span style="font-size:0.78rem;font-weight:600;">m</span></div>
          <div class="ring-lbl">目标 ${targetMin}m</div>
        </div>
      </div>
      <div style="flex:1;min-width:0;">
        <div class="badge badge-accent">${plan.todayKey}</div>
        <h2 style="margin:6px 0 4px;font-size:1.25rem;">${hasWork ? '今日学习已安排好' : '今日打卡已完成'}</h2>
        <div class="subtle">
          ${
            hasWork
              ? `包含 ${plan.plannedReviews.length} 个到期复习 + ${plan.plannedNew.length} 个新词/短语 + 听写填空输出。`
              : `今天已复习 ${plan.todayDoneReviews} 个、新学 ${plan.todayDoneNew} 个。`
          }
        </div>
      </div>
    </div>

    <div class="hero-stats">
      <div class="mini-stat">
        <div class="mini-stat-val">${plan.totalDue}</div>
        <div class="mini-stat-lbl">当前待复习</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-val">${plan.todayDoneNew} / ${plan.scaledNewTarget}</div>
        <div class="mini-stat-lbl">今日新词</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-val">${plan.todayDoneReviews}</div>
        <div class="mini-stat-lbl">今日已复习</div>
      </div>
    </div>

    <div style="margin-top:16px;">${ctaBlock}</div>
  </div>

  <div class="card card-muted">
    <div class="section-title" style="font-size:0.95rem;">每天 30 分钟闭环节奏</div>
    <div style="display:grid;gap:8px;font-size:0.87rem;color:var(--ink-secondary);">
      <div><strong>① FSRS 智能复习（约 10 分钟）：</strong>优先抢救快遗忘的词；熟词切为「看中文想英文」主动提取。</div>
      <div><strong>② 新词与短语分组学（约 15 分钟）：</strong>每 5 个一组即时小测，含美/英音朗读、常见搭配与避坑提示。</div>
      <div><strong>③ 听说输出巩固（约 5 分钟）：</strong>语境填空 + 听音默写 + 开口造句，支持点选与拼写一键切换。</div>
    </div>
  </div>`;
}

function getFilteredLexicon() {
  const q = ctx.lexQuery.trim().toLowerCase();
  const f = ctx.lexFilter;
  const now = Date.now();
  const cards = ctx.state.cards || {};

  return ctx.vocab.filter((item) => {
    const c = cards[item.id];
    if (f === 'learning' && (!c || c.k || (c.st || 0) >= 14)) return false;
    if (f === 'mastered' && (!c || (!c.k && (c.st || 0) < 14))) return false;
    if (f === 'starred' && (!c || !c.sr)) return false;
    if (f === 'hard' && (!c || ((c.l || 0) < 1 && (c.df || 5) < 6.5))) return false;
    if (f === 'unseen' && c) return false;
    if (f === 'phrase' && item.t !== 'p') return false;
    if (f === 'lv1' && item.lv !== 1) return false;
    if (f === 'lv2' && item.lv !== 2) return false;
    if (f === 'lv3' && item.lv !== 3) return false;

    if (!q) return true;
    return (
      item.w.toLowerCase().includes(q) ||
      item.clean.toLowerCase().includes(q) ||
      item.cn.toLowerCase().includes(q) ||
      item.col.some((x) => x.toLowerCase().includes(q))
    );
  });
}

function renderLexiconTab() {
  const filters = [
    ['all', '全部'],
    ['learning', '学习中'],
    ['mastered', '已掌握'],
    ['starred', '收藏 ⭐'],
    ['hard', '易错'],
    ['unseen', '未学'],
    ['phrase', '短语搭配'],
    ['lv1', 'Lv1 基础'],
    ['lv2', 'Lv2 核心'],
    ['lv3', 'Lv3 进阶'],
  ];
  const list = getFilteredLexicon();
  const visible = list.slice(0, ctx.lexLimit);
  const cards = ctx.state.cards || {};

  return `
  <div class="card" style="padding:14px 16px;">
    <input id="inp-lex-search" class="input-field" value="${esc(ctx.lexQuery)}" placeholder="搜索英文单词、短语或中文释义…" autocapitalize="off" autocomplete="off" spellcheck="false" />
    <div class="filter-row">
      ${filters
        .map(
          ([id, label]) =>
            `<button class="chip ${ctx.lexFilter === id ? 'active' : ''}" data-lex-filter="${id}">${label}</button>`
        )
        .join('')}
    </div>
    <div class="subtle" style="margin-top:6px;">共匹配 ${list.length.toLocaleString()} 条（总词库 ${ctx.vocab.length.toLocaleString()} 条）</div>
  </div>

  <div class="card" style="padding:0;overflow:hidden;margin-top:12px;">
    ${
      visible.length
        ? visible
            .map((item) => {
              const c = cards[item.id];
              let status = '<span class="badge">未学</span>';
              if (c?.k) status = '<span class="badge" style="background:var(--ok-soft);color:var(--ok);">已斩</span>';
              else if (c && (c.st || 0) >= 14) status = '<span class="badge badge-accent">稳固</span>';
              else if (c) status = `<span class="badge">记忆 ${Math.round(c.st || 1)}天</span>`;

              return `<button class="lex-item" data-lex-id="${esc(item.id)}">
                <div style="min-width:0;">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <strong style="font-size:1.02rem;">${esc(item.w)}</strong>
                    <span class="badge">${esc(item.pos)}</span>
                    ${item.t === 'p' ? '<span class="badge badge-accent">短语</span>' : ''}
                    ${c?.sr ? '<span>⭐</span>' : ''}
                  </div>
                  <div class="subtle" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px;">${esc(item.cn)}</div>
                </div>
                <div style="flex-shrink:0;">${status}</div>
              </button>`;
            })
            .join('')
        : '<div style="padding:28px;text-align:center;" class="subtle">没有符合条件的词条</div>'
    }
    ${
      list.length > ctx.lexLimit
        ? `<div style="padding:12px;"><button class="btn btn-secondary btn-block" id="btn-lex-more">加载更多（还有 ${list.length - ctx.lexLimit} 条）</button></div>`
        : ''
    }
  </div>`;
}

function renderStatsTab() {
  const now = Date.now();
  const todayKey = getStudyDateKey(now);
  const cards = ctx.state.cards || {};
  const entries = Object.entries(cards);
  const knownCount = entries.filter(([, c]) => c.k).length;
  const solidCount = entries.filter(([, c]) => !c.k && (c.st || 0) >= 14).length;
  const activeCount = entries.filter(([, c]) => !c.k && (c.s || 0) > 0).length;
  const streak = computeStreak(ctx.state.daily, todayKey);
  const totalSec = Object.values(ctx.state.daily || {}).reduce((acc, d) => acc + (d.sec || 0), 0);
  const totalMin = Math.round(totalSec / 60);

  const baseVocab = ctx.state.profile?.estimatedVocab || 3000;
  const gained = activeCount + knownCount;
  const currentEst = Math.min(9500, baseVocab + solidCount + Math.round(activeCount * 0.4));
  const targetPct = Math.min(100, Math.round(((knownCount + solidCount + activeCount * 0.5) / ctx.vocab.length) * 100));

  // 90-day heatmap
  const heatCells = [];
  for (let i = 89; i >= 0; i--) {
    const dk = addDaysToDateKey(todayKey, -i);
    const d = ctx.state.daily?.[dk];
    const count = (d?.rev || 0) + (d?.nw || 0);
    let cls = 'heat-cell';
    if (count >= 25) cls += ' heat-3';
    else if (count >= 10) cls += ' heat-2';
    else if (count >= 1) cls += ' heat-1';
    heatCells.push(`<div class="${cls}" title="${dk}: ${count} 词"></div>`);
  }

  // 14-day due forecast
  const forecast = Array.from({ length: 14 }, (_, i) => ({
    day: i === 0 ? '今' : `+${i}`,
    count: 0,
  }));
  for (const [, c] of entries) {
    if (!c || c.k || !c.d) continue;
    const diffDays = Math.max(0, Math.floor((c.d - now) / 86_400_000));
    if (diffDays < 14) forecast[diffDays].count += 1;
  }
  const maxFc = Math.max(1, ...forecast.map((x) => x.count));

  const phraseDone = entries.filter(([id]) => id.startsWith('p:')).length;
  const totalPhrases = ctx.vocab.filter((x) => x.t === 'p').length;

  return `
  <div class="card">
    <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px;">
      <strong>日常流畅沟通 / 雅思 7–8 进度</strong>
      <span class="badge badge-accent">${targetPct}%</span>
    </div>
    <div class="progress-track" style="height:10px;margin-bottom:10px;">
      <div class="progress-fill" style="width:${targetPct}%"></div>
    </div>
    <div class="subtle">估算当前实用词汇量约 <strong>${currentEst.toLocaleString()}</strong>（含新增掌握 ${gained} 个 · 短语 ${phraseDone}/${totalPhrases}）</div>
  </div>

  <div class="card">
    <div class="stats-grid">
      <div class="stat-tile">
        <div class="stat-tile-val">🔥 ${streak}</div>
        <div class="stat-tile-lbl">连续打卡天数</div>
      </div>
      <div class="stat-tile">
        <div class="stat-tile-val">${entries.length}</div>
        <div class="stat-tile-lbl">累计接触词/短语</div>
      </div>
      <div class="stat-tile">
        <div class="stat-tile-val">${solidCount + knownCount}</div>
        <div class="stat-tile-lbl">已稳固掌握 (≥14天/斩词)</div>
      </div>
      <div class="stat-tile">
        <div class="stat-tile-val">${totalMin} 分钟</div>
        <div class="stat-tile-lbl">累计专注学习</div>
      </div>
    </div>
  </div>

  <div class="card">
    <div class="section-title">近 90 天学习热力图</div>
    <div class="heatmap">${heatCells.join('')}</div>
  </div>

  <div class="card">
    <div class="section-title">未来 14 天复习量预测</div>
    <div class="subtle">基于当前每张卡片的 FSRS 记忆稳定度计算</div>
    <div class="forecast-bars">
      ${forecast
        .map((f) => {
          const h = f.count ? Math.max(8, Math.round((f.count / maxFc) * 68)) : 3;
          return `<div class="forecast-col" title="${f.day}天: ${f.count} 个">
            <div style="font-size:0.65rem;color:var(--ink-muted);">${f.count || ''}</div>
            <div class="forecast-bar" style="height:${h}px;opacity:${f.count ? 1 : 0.25}"></div>
            <div class="forecast-lbl">${f.day}</div>
          </div>`;
        })
        .join('')}
    </div>
  </div>`;
}

function renderSettingsTab() {
  const s = ctx.state.settings;
  const appUrl = window.location.href.split('#')[0];
  const syncKey = ctx.syncCfg ? formatSyncKey(ctx.syncCfg.gistId, ctx.syncCfg.token) : '';
  const maskedKey = syncKey ? `${syncKey.slice(0, 14)}••••••••${syncKey.slice(-6)}` : '';
  const tokenLink = 'https://github.com/settings/tokens/new?scopes=gist&description=FlowWords-Sync';

  return `
  <div class="card">
    <div class="section-title">电脑 & iOS 两端云同步（GitHub 私有 Gist）</div>
    ${
      ctx.syncCfg
        ? `
      <div class="banner banner-teal">
        <div>
          <strong>已连接云端同步</strong>
          <div style="font-size:0.82rem;margin-top:2px;">
            Gist ID: <code>${esc(ctx.syncCfg.gistId.slice(0, 10))}…</code>
            ${ctx.lastSyncedAt ? ` · 上次同步 ${new Date(ctx.lastSyncedAt).toLocaleTimeString()}` : ''}
          </div>
        </div>
        <button class="btn btn-primary btn-sm" id="btn-sync-now">立即同步</button>
      </div>
      <div style="margin-bottom:12px;">
        <div class="subtle" style="margin-bottom:6px;">另一台设备（如 iPhone）打开网页后，粘贴下面这串同步码即可双向同步：</div>
        <div style="display:flex;gap:8px;align-items:center;">
          <input class="input-field" readonly value="${esc(ctx.showSyncKeyPlain ? syncKey : maskedKey)}" id="inp-current-synckey" />
          <button class="btn btn-secondary btn-sm" id="btn-toggle-key-plain">${ctx.showSyncKeyPlain ? '隐藏' : '显示'}</button>
          <button class="btn btn-primary btn-sm" id="btn-copy-synckey">复制</button>
        </div>
      </div>
      <button class="btn btn-ghost btn-sm" id="btn-disconnect-sync" style="color:var(--danger);">断开本机同步配置</button>
      `
        : `
      <div style="display:grid;gap:14px;">
        <div class="card-muted" style="padding:12px 14px;border-radius:12px;">
          <strong>情况 A：我是第一台设备（首次开通同步）</strong>
          <ol style="margin:8px 0 10px;padding-left:18px;font-size:0.86rem;color:var(--ink-secondary);">
            <li>点此链接去 GitHub 生成 Token（已自动预选仅 <code>gist</code> 权限）：<br/>
              <a href="${tokenLink}" target="_blank" rel="noopener">打开 GitHub 生成 Token →</a>
            </li>
            <li>滚动到底部点 Generate token，复制以 <code>ghp_</code> 或 <code>github_pat_</code> 开头的 Token 贴到下面：</li>
          </ol>
          <div style="display:flex;gap:8px;">
            <input id="inp-gh-token" class="input-field" type="password" placeholder="粘贴 GitHub Token (仅需 gist 权限)" autocapitalize="off" autocomplete="off" />
            <button class="btn btn-primary" id="btn-create-gist" style="flex-shrink:0;">创建同步库</button>
          </div>
        </div>

        <div class="card-muted" style="padding:12px 14px;border-radius:12px;">
          <strong>情况 B：另一台已生成同步码（iPhone 直接接入）</strong>
          <div style="display:flex;gap:8px;margin-top:8px;">
            <input id="inp-paste-synckey" class="input-field" placeholder="粘贴同步码 eng1:gistId:token" autocapitalize="off" autocomplete="off" spellcheck="false" />
            <button class="btn btn-secondary" id="btn-connect-synckey" style="flex-shrink:0;">连接合并</button>
          </div>
        </div>
      </div>
      `
    }

    <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--border);display:flex;align-items:center;gap:14px;flex-wrap:wrap;">
      <div class="qr-box">${renderQrSvg(appUrl, 132)}</div>
      <div style="flex:1;min-width:180px;">
        <strong>iPhone 扫码打开本应用</strong>
        <div class="subtle" style="margin-top:4px;">用 iPhone 相机扫码在 Safari 打开后，点击底部「分享 → 添加到主屏幕」，即可离线全屏使用。</div>
        <div style="font-size:0.75rem;color:var(--ink-muted);margin-top:6px;word-break:break-all;">${esc(appUrl)}</div>
      </div>
    </div>
  </div>

  <div class="card">
    <div class="section-title">学习计划与偏好设置</div>

    <div class="setting-row">
      <div>
        <strong>每日新学词/短语数</strong>
        <div class="subtle">默认 15 个（约 7–8 个月学完全库）</div>
      </div>
      <div class="seg-group">
        ${[10, 15, 20, 25]
          .map(
            (n) =>
              `<button class="seg-btn ${s.dailyNew === n ? 'active' : ''}" data-set-key="dailyNew" data-set-val="${n}">${n}</button>`
          )
          .join('')}
      </div>
    </div>

    <div class="setting-row">
      <div>
        <strong>每日投入时长目标</strong>
        <div class="subtle">自动限制每日复习上限，防积压</div>
      </div>
      <div class="seg-group">
        ${[20, 30, 45]
          .map(
            (n) =>
              `<button class="seg-btn ${s.dailyMinutes === n ? 'active' : ''}" data-set-key="dailyMinutes" data-set-val="${n}">${n}分</button>`
          )
          .join('')}
      </div>
    </div>

    <div class="setting-row">
      <div>
        <strong>发音口音</strong>
        <div class="subtle">单词与例句朗读默认口音</div>
      </div>
      <div class="seg-group">
        <button class="seg-btn ${s.accent === 'US' ? 'active' : ''}" data-set-key="accent" data-set-val="US">美音 US</button>
        <button class="seg-btn ${s.accent === 'UK' ? 'active' : ''}" data-set-key="accent" data-set-val="UK">英音 UK</button>
      </div>
    </div>

    <div class="setting-row">
      <div>
        <strong>自动播放发音</strong>
        <div class="subtle">切到新词或复习正面时自动朗读</div>
      </div>
      <div class="seg-group">
        <button class="seg-btn ${s.autoAudio ? 'active' : ''}" data-set-key="autoAudio" data-set-val="true">开启</button>
        <button class="seg-btn ${!s.autoAudio ? 'active' : ''}" data-set-key="autoAudio" data-set-val="false">关闭</button>
      </div>
    </div>

    <div class="setting-row">
      <div>
        <strong>输出环节默认模式</strong>
        <div class="subtle">通勤单手时可随时切为点选</div>
      </div>
      <div class="seg-group">
        <button class="seg-btn ${s.enableSpelling ? 'active' : ''}" data-set-key="enableSpelling" data-set-val="true">拼写</button>
        <button class="seg-btn ${!s.enableSpelling ? 'active' : ''}" data-set-key="enableSpelling" data-set-val="false">点选</button>
      </div>
    </div>

    <div class="setting-row">
      <div>
        <strong>熟词中译英主动回忆</strong>
        <div class="subtle">稳定度 ≥ 5 天的词反向看中文想英文</div>
      </div>
      <div class="seg-group">
        <button class="seg-btn ${s.matureActiveRecall ? 'active' : ''}" data-set-key="matureActiveRecall" data-set-val="true">开启</button>
        <button class="seg-btn ${!s.matureActiveRecall ? 'active' : ''}" data-set-key="matureActiveRecall" data-set-val="false">关闭</button>
      </div>
    </div>

    <div class="setting-row">
      <div>
        <strong>跳过 Lv1 基础词</strong>
        <div class="subtle">只学四六级进阶与雅思 7–8 核心表达</div>
      </div>
      <div class="seg-group">
        <button class="seg-btn ${ctx.state.profile.skipLv1 ? 'active' : ''}" id="btn-skip-lv1-on">开启</button>
        <button class="seg-btn ${!ctx.state.profile.skipLv1 ? 'active' : ''}" id="btn-skip-lv1-off">关闭</button>
      </div>
    </div>

    <div class="setting-row">
      <div>
        <strong>界面主题</strong>
        <div class="subtle">纸感护眼 / 深色夜间模式</div>
      </div>
      <div class="seg-group">
        <button class="seg-btn ${s.theme !== 'dark' ? 'active' : ''}" data-set-key="theme" data-set-val="light">浅色</button>
        <button class="seg-btn ${s.theme === 'dark' ? 'active' : ''}" data-set-key="theme" data-set-val="dark">深色</button>
      </div>
    </div>
  </div>

  <div class="card">
    <div class="section-title">词汇测试与数据备份</div>
    <div class="action-row" style="margin-top:4px;">
      <button class="btn btn-secondary" id="btn-retake-placement">重做词汇量测试</button>
      <button class="btn btn-secondary" id="btn-export-json">导出 JSON 备份</button>
      <label class="btn btn-secondary" style="cursor:pointer;">
        导入 JSON 备份
        <input type="file" id="inp-import-json" accept=".json,application/json" style="display:none;" />
      </label>
    </div>
    <div style="margin-top:12px;">
      <button class="btn btn-ghost btn-sm" id="btn-reset-all" style="color:var(--danger);">清空本地学习数据</button>
    </div>
  </div>`;
}

// =========================================================================
// Rendering: Active Study Session
// =========================================================================

function renderKnowledgeDetails(item, { hideExampleHighlight = false } = {}) {
  return `
  <div class="meaning-block">
    <p class="meaning-cn">${esc(item.cn)}</p>
    <div class="example-box">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
        <p class="example-en">${hideExampleHighlight ? esc(item.ex) : formatHighlightedExample(item.ex, item.ex_ans)}</p>
        <button class="btn btn-secondary btn-sm" data-play-sentence="${esc(item.ex)}" style="flex-shrink:0;">🔊 例句</button>
      </div>
      <p class="example-cn">${esc(item.ex_cn)}</p>
    </div>
    <div class="col-list">
      ${item.col.map((c) => `<span class="col-chip">${esc(c)}</span>`).join('')}
    </div>
    <div class="tip-box"><strong>💡 用法贴士：</strong>${esc(item.tip)}</div>
  </div>`;
}

function renderStudySession() {
  const sess = ctx.state.activeSession;
  if (!sess) {
    ctx.route = 'main';
    return renderMain();
  }

  const totalUnits =
    sess.reviewQueue.length + sess.newQueue.length * 2 + Math.max(sess.outputTasks.length, sess.newQueue.length ? 4 : 0);
  const doneUnits =
    sess.reviewIndex +
    sess.batchStart * 2 +
    (sess.stage === 'new' ? (sess.batchPhase === 'quiz' ? getCurrentBatchIds(sess).length + sess.batchCursor : sess.batchCursor) : sess.stage === 'output' || sess.stage === 'done' ? sess.newQueue.length * 2 : 0) +
    (sess.stage === 'output' ? sess.outputIndex : sess.stage === 'done' ? sess.outputTasks.length : 0);
  const pct = sess.stage === 'done' ? 100 : Math.min(98, Math.round((doneUnits / Math.max(1, totalUnits)) * 100));

  const stages = [
    ['review', '1. 复习'],
    ['new', '2. 新词'],
    ['output', '3. 输出'],
  ];
  const stageIdx = stages.findIndex((x) => x[0] === sess.stage);

  let currentItemId = null;
  if (sess.stage === 'review') currentItemId = getCurrentReviewId(sess);
  else if (sess.stage === 'new') currentItemId = getCurrentNewItemId(sess);
  else if (sess.stage === 'output') currentItemId = getCurrentOutputTask(sess)?.id;

  const currentItem = currentItemId ? ctx.vocabById.get(currentItemId) : null;
  const currentCard = currentItemId ? ctx.state.cards[currentItemId] : null;

  let bodyHtml = '';

  if (sess.stage === 'review' && currentItem) {
    const isMatureRecall =
      Boolean(ctx.state.settings.matureActiveRecall) &&
      currentCard &&
      (currentCard.r || 0) >= 3 &&
      (currentCard.st || 0) >= 5;
    const cloze = buildClozeParts(currentItem.ex, currentItem.ex_ans);
    const previews = getPreviewLabels(currentCard, ctx.state.settings, Date.now());

    bodyHtml = `
    <div class="card study-card">
      <div>
        ${
          isMatureRecall && !sess.revealed
            ? `
          <div class="badge badge-accent" style="margin-bottom:10px;">主动提取 · 看中文回忆英文</div>
          <p class="meaning-cn" style="font-size:1.45rem;margin-bottom:8px;">${esc(currentItem.cn)}</p>
          <div class="word-meta"><span class="badge">${esc(currentItem.pos)}</span></div>
          <div class="example-box" style="margin-top:14px;">
            <p class="example-cn" style="margin:0;font-size:1rem;color:var(--ink);">${esc(currentItem.ex_cn)}</p>
          </div>
          `
            : `
          <div class="word-head">
            <div>
              <h1 class="word-title">${esc(currentItem.w)}</h1>
              <div class="word-meta">
                <span class="badge">${esc(currentItem.pos)}</span>
                ${currentItem.t === 'p' ? '<span class="badge badge-accent">短语搭配</span>' : ''}
                ${currentItem.ipa ? `<span class="ipa">${esc(currentItem.ipa)}</span>` : ''}
              </div>
            </div>
            <div style="display:flex;gap:6px;">
              <button class="btn btn-secondary btn-sm" id="btn-study-star" title="收藏">${currentCard?.sr ? '⭐' : '☆'}</button>
              <button class="btn btn-secondary btn-sm" id="btn-study-known" title="太熟了直接斩掉">⚡ 斩词</button>
            </div>
          </div>
          <div class="audio-controls">
            <button class="btn btn-secondary btn-sm" data-play-word="${esc(currentItem.clean)}">🔊 发音</button>
            <button class="btn btn-secondary btn-sm" data-play-slow="${esc(currentItem.clean)}">🐢 0.75x</button>
          </div>
          ${
            !sess.revealed
              ? `<div class="example-box" style="margin-top:16px;">
                  <p class="example-en">${esc(cloze.before)}<span class="cloze-blank">______</span>${esc(cloze.after)}</p>
                  <div class="subtle" style="margin-top:4px;font-size:0.8rem;">先结合语境回想中文含义</div>
                </div>`
              : ''
          }
          `
        }
        ${sess.revealed ? renderKnowledgeDetails(currentItem) : ''}
      </div>

      <div style="margin-top:18px;">
        ${
          !sess.revealed
            ? `<button class="btn btn-primary btn-block" id="btn-reveal-review">显示答案与解析</button>
               <div class="kbd-hint">快捷键：空格 显示答案 · R 朗读 · K 斩词</div>`
            : `<div class="rating-bar">
                <button class="rate-btn rate-1" data-rate="1"><strong>忘了</strong><span>${esc(previews[1].label)}</span></button>
                <button class="rate-btn rate-2" data-rate="2"><strong>模糊</strong><span>${esc(previews[2].label)}</span></button>
                <button class="rate-btn rate-3" data-rate="3"><strong>记得</strong><span>${esc(previews[3].label)}</span></button>
                <button class="rate-btn rate-4" data-rate="4"><strong>秒懂</strong><span>${esc(previews[4].label)}</span></button>
              </div>
              <div class="kbd-hint">快捷键：1 忘了 · 2 模糊 · 3 记得 · 4 秒懂 · E 听例句</div>`
        }
      </div>
    </div>`;
  } else if (sess.stage === 'new' && currentItem) {
    const batch = getCurrentBatchIds(sess);
    if (sess.batchPhase === 'learn') {
      bodyHtml = `
      <div class="card study-card">
        <div>
          <div class="subtle" style="margin-bottom:8px;">新词学习 · 本组 ${sess.batchCursor + 1} / ${batch.length}</div>
          <div class="word-head">
            <div>
              <h1 class="word-title">${esc(currentItem.w)}</h1>
              <div class="word-meta">
                <span class="badge">${esc(currentItem.pos)}</span>
                ${currentItem.t === 'p' ? '<span class="badge badge-accent">短语搭配</span>' : ''}
                <span class="badge">Lv${currentItem.lv}</span>
                ${currentItem.ipa ? `<span class="ipa">${esc(currentItem.ipa)}</span>` : ''}
              </div>
            </div>
            <div style="display:flex;gap:6px;">
              <button class="btn btn-secondary btn-sm" id="btn-study-star">${currentCard?.sr ? '⭐' : '☆'}</button>
              <button class="btn btn-secondary btn-sm" id="btn-study-known" title="已非常熟，换一个新词">⚡ 斩词</button>
            </div>
          </div>
          <div class="audio-controls">
            <button class="btn btn-secondary btn-sm" data-play-word="${esc(currentItem.clean)}">🔊 单词发音</button>
            <button class="btn btn-secondary btn-sm" data-play-slow="${esc(currentItem.clean)}">🐢 0.75x</button>
          </div>
          ${renderKnowledgeDetails(currentItem)}
        </div>
        <div style="margin-top:18px;">
          <button class="btn btn-primary btn-block" id="btn-new-next">记住了，下一个</button>
          <div class="kbd-hint">快捷键：空格 下一个 · R 朗读 · E 例句 · K 太熟斩词替换</div>
        </div>
      </div>`;
    } else {
      const options = getQuizOptions(currentItem);
      const pending = ctx.quizPendingChoice;
      bodyHtml = `
      <div class="card study-card">
        <div>
          <div class="badge badge-accent" style="margin-bottom:10px;">5词即时小测 · ${sess.batchCursor + 1} / ${batch.length}</div>
          <div class="word-head">
            <div>
              <h1 class="word-title">${esc(currentItem.w)}</h1>
              <div class="word-meta">
                <span class="badge">${esc(currentItem.pos)}</span>
                ${currentItem.ipa ? `<span class="ipa">${esc(currentItem.ipa)}</span>` : ''}
              </div>
            </div>
            <button class="btn btn-secondary btn-sm" data-play-word="${esc(currentItem.clean)}">🔊</button>
          </div>
          <div class="choice-list">
            ${options
              .map((opt, idx) => {
                let cls = 'choice-btn';
                if (pending) {
                  if (opt === currentItem.cn) cls += ' correct';
                  else if (opt === pending.selected) cls += ' wrong';
                }
                return `<button class="${cls}" data-quiz-opt="${idx}" ${pending ? 'disabled' : ''}>${esc(opt)}</button>`;
              })
              .join('')}
          </div>
          ${
            pending
              ? `<div class="example-box" style="margin-top:14px;">
                  <p class="example-en">${formatHighlightedExample(currentItem.ex, currentItem.ex_ans)}</p>
                  <p class="example-cn">${esc(currentItem.ex_cn)}</p>
                </div>`
              : ''
          }
        </div>
        <div style="margin-top:16px;">
          ${
            pending
              ? `<button class="btn btn-primary btn-block" id="btn-quiz-continue">继续下一题</button>`
              : '<div class="kbd-hint">点击正确释义，或按 1–4 选择</div>'
          }
        </div>
      </div>`;
    }
  } else if (sess.stage === 'output' && currentItem) {
    const task = getCurrentOutputTask(sess);
    const useTouch =
      ctx.outputTouchOverride !== null ? ctx.outputTouchOverride : !ctx.state.settings.enableSpelling;

    if (task.kind === 'cloze') {
      const cloze = buildClozeParts(currentItem.ex, currentItem.ex_ans);
      const hintText = sess.outputHintLevel > 0 ? buildLetterHint(currentItem.ex_ans, sess.outputHintLevel) : '';
      const options = getOutputOptions(currentItem);
      bodyHtml = `
      <div class="card study-card">
        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
            <span class="badge badge-accent">语境填空 · ${sess.outputIndex + 1} / ${sess.outputTasks.length}</span>
            <button class="btn btn-ghost btn-sm" id="btn-toggle-output-mode">${useTouch ? '切换拼写输入' : '切换单手点选'}</button>
          </div>
          <div class="example-box">
            <p class="example-en" style="font-size:1.12rem;">
              ${
                sess.outputAnswered
                  ? formatHighlightedExample(currentItem.ex, currentItem.ex_ans)
                  : `${esc(cloze.before)}<span class="cloze-blank">${hintText ? esc(hintText) : '______'}</span>${esc(cloze.after)}`
              }
            </p>
            <p class="example-cn" style="font-size:0.96rem;color:var(--ink);margin-top:8px;">${esc(currentItem.ex_cn)}</p>
            <div class="subtle" style="margin-top:6px;">提示词义：${esc(currentItem.pos)} ${esc(currentItem.cn)}</div>
          </div>

          ${
            !sess.outputAnswered
              ? useTouch
                ? `<div class="choice-list">
                    ${options
                      .map((opt, idx) => `<button class="choice-btn" data-out-opt="${idx}">${esc(opt)}</button>`)
                      .join('')}
                   </div>`
                : `<div style="margin-top:12px;">
                    <input id="inp-output-spell" class="input-field" placeholder="输入空缺的单词或短语…" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" />
                    <div class="action-row" style="margin-top:10px;">
                      <button class="btn btn-secondary" id="btn-output-hint">💡 提示字母</button>
                      <button class="btn btn-secondary" id="btn-output-giveup">看答案</button>
                      <button class="btn btn-primary" id="btn-output-submit">提交检查</button>
                    </div>
                   </div>`
              : `<div class="banner ${ctx.outputWasCorrect ? 'banner-teal' : 'banner-amber'}" style="margin-top:12px;">
                  <div>
                    <strong>${ctx.outputWasCorrect ? '回答正确！' : `参考答案：${esc(currentItem.ex_ans)}（原词：${esc(currentItem.w)}）`}</strong>
                    <div style="margin-top:4px;font-size:0.86rem;">${esc(currentItem.tip)}</div>
                  </div>
                  <button class="btn btn-secondary btn-sm" data-play-sentence="${esc(currentItem.ex)}">🔊 例句</button>
                </div>`
          }
        </div>
        ${
          sess.outputAnswered
            ? `<div style="margin-top:16px;"><button class="btn btn-primary btn-block" id="btn-output-next">下一题</button></div>`
            : ''
        }
      </div>`;
    } else if (task.kind === 'dictation') {
      const options = getOutputOptions(currentItem);
      const hintText = sess.outputHintLevel > 0 ? buildLetterHint(currentItem.clean, sess.outputHintLevel) : '';
      bodyHtml = `
      <div class="card study-card">
        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
            <span class="badge badge-accent">听音默写 · ${sess.outputIndex + 1} / ${sess.outputTasks.length}</span>
            <button class="btn btn-ghost btn-sm" id="btn-toggle-output-mode">${useTouch ? '切换拼写输入' : '切换单手点选'}</button>
          </div>
          <div style="text-align:center;padding:18px 8px;">
            <div class="subtle" style="margin-bottom:12px;">听发音，写出或选出你听到的单词/短语</div>
            <div style="display:flex;justify-content:center;gap:10px;">
              <button class="btn btn-primary" data-play-word="${esc(currentItem.clean)}">🔊 播放发音</button>
              <button class="btn btn-secondary" data-play-slow="${esc(currentItem.clean)}">🐢 0.75x 慢速</button>
            </div>
            ${hintText ? `<div style="margin-top:12px;font-weight:700;letter-spacing:0.06em;color:var(--accent);">${esc(hintText)}</div>` : ''}
          </div>
          ${
            !sess.outputAnswered
              ? useTouch
                ? `<div class="choice-list">
                    ${options
                      .map((opt, idx) => `<button class="choice-btn" data-out-opt="${idx}">${esc(opt)}</button>`)
                      .join('')}
                   </div>`
                : `<div>
                    <input id="inp-output-spell" class="input-field" placeholder="听写英文单词或短语…" autocapitalize="off" autocomplete="off" autocorrect="off" spellcheck="false" />
                    <div class="action-row" style="margin-top:10px;">
                      <button class="btn btn-secondary" id="btn-output-hint">💡 提示字母</button>
                      <button class="btn btn-secondary" id="btn-output-giveup">看答案</button>
                      <button class="btn btn-primary" id="btn-output-submit">提交检查</button>
                    </div>
                   </div>`
              : `<div class="banner ${ctx.outputWasCorrect ? 'banner-teal' : 'banner-amber'}" style="margin-top:10px;">
                  <div>
                    <strong>${ctx.outputWasCorrect ? '听写正确：' : '参考答案：'}${esc(currentItem.w)}</strong>
                    <div style="margin-top:2px;">${esc(currentItem.cn)}</div>
                  </div>
                  <button class="btn btn-secondary btn-sm" data-play-sentence="${esc(currentItem.ex)}">🔊 例句</button>
                </div>
                <div class="example-box">
                  <p class="example-en">${formatHighlightedExample(currentItem.ex, currentItem.ex_ans)}</p>
                  <p class="example-cn">${esc(currentItem.ex_cn)}</p>
                </div>`
          }
        </div>
        ${
          sess.outputAnswered
            ? `<div style="margin-top:16px;"><button class="btn btn-primary btn-block" id="btn-output-next">下一题</button></div>`
            : ''
        }
      </div>`;
    } else {
      bodyHtml = `
      <div class="card study-card">
        <div>
          <span class="badge badge-accent" style="margin-bottom:10px;">开口造句激活 · ${sess.outputIndex + 1} / ${sess.outputTasks.length}</span>
          <h1 class="word-title">${esc(currentItem.w)}</h1>
          <div class="word-meta" style="margin-bottom:12px;">
            <span class="badge">${esc(currentItem.pos)}</span>
            <span class="ipa">${esc(currentItem.ipa)}</span>
            <span>${esc(currentItem.cn)}</span>
          </div>
          <div class="tip-box" style="margin-bottom:12px;">
            <strong>开口任务：</strong>结合常见搭配 <strong>${esc(currentItem.col[0] || currentItem.clean)}</strong>，想一个你工作或日常生活的场景，大声用英文造一句话说出来！
          </div>
          <div class="example-box">
            <div class="subtle" style="margin-bottom:4px;">参考示范：</div>
            <p class="example-en">${formatHighlightedExample(currentItem.ex, currentItem.ex_ans)}</p>
            <p class="example-cn">${esc(currentItem.ex_cn)}</p>
          </div>
          <textarea id="inp-speak-note" class="input-field" rows="2" placeholder="可选：顺手写下你造的句子…" style="min-height:72px;resize:vertical;"></textarea>
        </div>
        <div style="margin-top:16px;">
          <button class="btn btn-primary btn-block" id="btn-speak-done">已开口说 · 完成</button>
        </div>
      </div>`;
    }
  } else if (sess.stage === 'done') {
    const acc = sess.stats.tot ? Math.round((sess.stats.ok / sess.stats.tot) * 100) : 100;
    const mins = Math.max(1, Math.round((sess.stats.sec || 60) / 60));
    const streak = computeStreak(ctx.state.daily, getStudyDateKey());
    bodyHtml = `
    <div class="card" style="text-align:center;padding:28px 20px;">
      <div style="font-size:2.4rem;margin-bottom:6px;">✓</div>
      <h1 style="margin:0 0 6px;font-size:1.55rem;">本轮学习已完成！</h1>
      <p class="subtle" style="margin:0 0 18px;">继续保持节奏，语言输入 + 输出每天进步一点点。</p>
      <div class="stats-grid" style="text-align:left;margin-bottom:18px;">
        <div class="stat-tile"><div class="stat-tile-val">${sess.stats.rev}</div><div class="stat-tile-lbl">完成复习</div></div>
        <div class="stat-tile"><div class="stat-tile-val">${sess.stats.nw}</div><div class="stat-tile-lbl">新学词/短语</div></div>
        <div class="stat-tile"><div class="stat-tile-val">${acc}%</div><div class="stat-tile-lbl">巩固正确率</div></div>
        <div class="stat-tile"><div class="stat-tile-val">🔥 ${streak} 天</div><div class="stat-tile-lbl">用时约 ${mins} 分钟</div></div>
      </div>
      <button class="btn btn-primary btn-block" id="btn-finish-home">返回今日首页</button>
      <div class="action-row">
        <button class="btn btn-secondary" id="btn-finish-commute">🎧 随身听再过一遍</button>
        <button class="btn btn-secondary" id="btn-finish-extra">再学 5 个新词</button>
      </div>
    </div>`;
  }

  return `
  <div class="study-shell">
    <div class="study-header">
      <button class="btn btn-ghost btn-sm" id="btn-study-exit">← 暂存退出</button>
      <div class="stage-pills">
        ${stages
          .map(([id, label], i) => {
            const cls = id === sess.stage ? 'active' : i < stageIdx || sess.stage === 'done' ? 'done' : '';
            return `<span class="stage-pill ${cls}">${label}</span>`;
          })
          .join('')}
      </div>
      ${
        sess.stage !== 'done' && sess.stage !== 'output'
          ? `<button class="btn btn-ghost btn-sm" id="btn-skip-stage" title="跳到下一阶段">跳过本段</button>`
          : '<div style="width:52px;"></div>'
      }
    </div>
    <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
    ${bodyHtml}
  </div>`;
}

// =========================================================================
// Modals: Lexicon Detail & Hands-free Commute Player
// =========================================================================

function renderModals() {
  let html = '';

  if (ctx.detailItemId) {
    const item = ctx.vocabById.get(ctx.detailItemId);
    const c = ctx.state.cards[ctx.detailItemId];
    if (item) {
      const ret = c && c.s > 0 && !c.k ? `${Math.round(retrievability(c, Date.now()) * 100)}%` : '—';
      const dueStr = c?.k ? '已斩词（不安排复习）' : c?.d ? new Date(c.d).toLocaleDateString() : '尚未开始学习';
      html += `
      <div class="modal-backdrop" id="modal-detail-backdrop">
        <div class="modal-panel">
          <div class="word-head">
            <div>
              <h2 class="word-title" style="font-size:1.65rem;">${esc(item.w)}</h2>
              <div class="word-meta">
                <span class="badge">${esc(item.pos)}</span>
                <span class="badge">Lv${item.lv}</span>
                ${item.ipa ? `<span class="ipa">${esc(item.ipa)}</span>` : ''}
              </div>
            </div>
            <button class="btn btn-ghost btn-sm" id="btn-close-detail">✕</button>
          </div>
          <div class="audio-controls">
            <button class="btn btn-secondary btn-sm" data-play-word="${esc(item.clean)}">🔊 发音</button>
            <button class="btn btn-secondary btn-sm" data-play-slow="${esc(item.clean)}">🐢 0.75x</button>
            <button class="btn btn-secondary btn-sm" id="btn-detail-star">${c?.sr ? '⭐ 已收藏' : '☆ 收藏'}</button>
            <button class="btn btn-secondary btn-sm" id="btn-detail-known">${c?.k ? '恢复学习' : '⚡ 斩词'}</button>
          </div>
          ${renderKnowledgeDetails(item)}
          <div class="card-muted" style="margin-top:12px;padding:10px 12px;border-radius:10px;font-size:0.82rem;color:var(--ink-secondary);">
            <div>FSRS 记忆状态：复习 ${c?.r || 0} 次 · 稳定度 ${c?.st ? c.st.toFixed(1) + ' 天' : '—'} · 当前保持率 ${ret}</div>
            <div>下次复习：${esc(dueStr)}</div>
          </div>
        </div>
      </div>`;
    }
  }

  if (ctx.commute) {
    const cm = ctx.commute;
    const item = cm.item;
    html += `
    <div class="modal-backdrop">
      <div class="modal-panel">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
          <span class="badge badge-accent">🎧 随身听模式 · ${cm.index + 1} / ${cm.total}</span>
          <button class="btn btn-ghost btn-sm" id="btn-commute-close">关闭</button>
        </div>
        ${
          item
            ? `
          <h2 class="word-title" style="font-size:1.75rem;">${esc(item.w)}</h2>
          <div class="word-meta" style="margin-bottom:10px;">
            <span class="badge">${esc(item.pos)}</span>
            ${item.ipa ? `<span class="ipa">${esc(item.ipa)}</span>` : ''}
          </div>
          <p class="meaning-cn">${esc(item.cn)}</p>
          <div class="example-box">
            <p class="example-en">${formatHighlightedExample(item.ex, item.ex_ans)}</p>
            <p class="example-cn">${esc(item.ex_cn)}</p>
          </div>`
            : ''
        }
        <div class="action-row" style="margin-top:14px;">
          <button class="btn btn-secondary" id="btn-commute-prev">⏮ 上一个</button>
          <button class="btn btn-primary" id="btn-commute-toggle">${cm.paused ? '▶ 继续播放' : '⏸ 暂停'}</button>
          <button class="btn btn-secondary" id="btn-commute-next">⏭ 下一个</button>
        </div>
      </div>
    </div>`;
  }

  return html;
}

function renderMain() {
  let body = '';
  if (ctx.tab === 'today') body = renderTodayTab();
  else if (ctx.tab === 'lexicon') body = renderLexiconTab();
  else if (ctx.tab === 'stats') body = renderStatsTab();
  else body = renderSettingsTab();

  return `${renderTopBar()}<main class="main-content">${body}</main>${renderBottomNav()}${renderModals()}`;
}

// =========================================================================
// Main Render & Event Wiring
// =========================================================================

function render() {
  if (!ctx.state) return;
  applyTheme();

  if (ctx.route === 'onboarding') {
    rootEl.innerHTML = renderOnboarding();
  } else if (ctx.route === 'placement') {
    rootEl.innerHTML = renderPlacement();
  } else if (ctx.route === 'study') {
    rootEl.innerHTML = renderStudySession();
  } else {
    rootEl.innerHTML = renderMain();
  }

  bindEvents();
}

function startSessionWith(opts = {}) {
  unlockAudio();
  const sess = createStudySession(ctx.vocab, ctx.state, Date.now(), opts);
  if (!sess) {
    toast('当前没有可学习的词条');
    return;
  }
  ctx.state.activeSession = sess;
  ctx.quizPendingChoice = null;
  ctx.outputSelectedChoice = null;
  ctx.outputWasCorrect = null;
  ctx.outputTouchOverride = null;
  ctx.route = 'study';
  persistState(false);
  render();
  maybeAutoPlayCurrent();
}

function maybeAutoPlayCurrent() {
  if (!ctx.state?.settings?.autoAudio) return;
  const sess = ctx.state.activeSession;
  if (!sess) return;
  const accent = ctx.state.settings.accent || 'US';

  if (sess.stage === 'review' && !sess.revealed) {
    const id = getCurrentReviewId(sess);
    const item = id && ctx.vocabById.get(id);
    const card = id && ctx.state.cards[id];
    const isMature = ctx.state.settings.matureActiveRecall && card && card.r >= 3 && card.st >= 5;
    if (item && !isMature) speakWord(item.clean, { accent });
  } else if (sess.stage === 'new' && sess.batchPhase === 'learn') {
    const id = getCurrentNewItemId(sess);
    const item = id && ctx.vocabById.get(id);
    if (item) speakWord(item.clean, { accent });
  } else if (sess.stage === 'output' && !sess.outputAnswered) {
    const task = getCurrentOutputTask(sess);
    const item = task && ctx.vocabById.get(task.id);
    if (item && task.kind === 'dictation') speakWord(item.clean, { accent });
  }
}

function openCommuteMode() {
  unlockAudio();
  const cards = ctx.state.cards || {};
  const todayKey = getStudyDateKey();
  const todayStart = Date.now() - 24 * 3600_000;
  // Prefer recently reviewed/learned today, else active non-known cards
  let ids = Object.entries(cards)
    .filter(([, c]) => c && !c.k && (c.lr || 0) >= todayStart)
    .sort((a, b) => (b[1].lr || 0) - (a[1].lr || 0))
    .map(([id]) => id);
  if (ids.length < 3) {
    ids = Object.entries(cards)
      .filter(([, c]) => c && !c.k && c.s > 0)
      .sort((a, b) => (b[1].lr || 0) - (a[1].lr || 0))
      .slice(0, 30)
      .map(([id]) => id);
  }
  const items = ids.map((id) => ctx.vocabById.get(id)).filter(Boolean);
  if (!items.length) {
    toast('先学习几个词就可以开启随身听磨耳朵啦');
    return;
  }
  ctx.commute = { index: 0, total: items.length, item: items[0], playing: true, paused: false };
  ctx.commuteCtrl = startCommutePlayer(items, {
    accent: ctx.state.settings.accent || 'US',
    onUpdate(info) {
      if (info.stopped) {
        ctx.commute = null;
        ctx.commuteCtrl = null;
      } else {
        ctx.commute = info;
      }
      render();
    },
  });
  render();
}

function bindEvents() {
  const accent = ctx.state?.settings?.accent || 'US';

  // Global audio delegation buttons
  rootEl.querySelectorAll('[data-play-word]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      unlockAudio();
      speakWord(btn.getAttribute('data-play-word'), { accent, rate: 1.0 });
    });
  });
  rootEl.querySelectorAll('[data-play-slow]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      unlockAudio();
      speakWord(btn.getAttribute('data-play-slow'), { accent, rate: 0.75 });
    });
  });
  rootEl.querySelectorAll('[data-play-sentence]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      unlockAudio();
      speakSentence(btn.getAttribute('data-play-sentence'), { accent });
    });
  });

  // Onboarding
  document.getElementById('btn-start-placement')?.addEventListener('click', () => {
    unlockAudio();
    startPlacement();
  });
  document.getElementById('btn-skip-placement')?.addEventListener('click', () => {
    unlockAudio();
    ctx.state.profile.onboarded = true;
    ctx.state.profile.estimatedVocab = 3200;
    ctx.state.profile.updatedAt = Date.now();
    persistState();
    ctx.route = 'main';
    ctx.tab = 'today';
    render();
  });
  document.getElementById('btn-toggle-restore')?.addEventListener('click', () => {
    ctx.showSyncRestore = !ctx.showSyncRestore;
    render();
  });
  document.getElementById('btn-onboard-sync-go')?.addEventListener('click', async () => {
    const raw = document.getElementById('inp-onboard-sync')?.value;
    const parsed = parseSyncKey(raw);
    if (!parsed) {
      toast('同步码格式应为 eng1:gistId:token');
      return;
    }
    try {
      toast('正在连接并拉取云端进度…');
      const remote = await pullRemoteState(parsed);
      ctx.syncCfg = parsed;
      await saveSyncConfig(parsed);
      if (remote) {
        ctx.state = mergeStates(ctx.state, remote);
      }
      ctx.state.profile.onboarded = true;
      ctx.state.profile.updatedAt = Date.now();
      await saveState(ctx.state);
      ctx.syncStatus = 'ok';
      ctx.lastSyncedAt = Date.now();
      ctx.route = 'main';
      ctx.tab = 'today';
      toast('云端进度已恢复！');
      render();
    } catch (e) {
      toast(e.message || '恢复失败');
    }
  });

  // Placement
  document.getElementById('btn-pl-exit')?.addEventListener('click', () => {
    ctx.route = ctx.state.profile.onboarded ? 'main' : 'onboarding';
    render();
  });
  const handlePlCheck = (known) => {
    const pl = ctx.placement;
    const item = pl.checklist[pl.index];
    if (known) pl.yesIds.add(item.id);
    if (pl.index + 1 < pl.checklist.length) {
      pl.index += 1;
    } else {
      const verifyItems = pickVerificationItems(pl.checklist, pl.yesIds, 6);
      if (verifyItems.length > 0) {
        pl.verifyItems = verifyItems;
        pl.verifyIndex = 0;
        pl.phase = 'verify';
      } else {
        pl.result = scorePlacementTest(pl.checklist, pl.yesIds, []);
        pl.phase = 'result';
      }
    }
    render();
  };
  document.getElementById('btn-pl-no')?.addEventListener('click', () => handlePlCheck(false));
  document.getElementById('btn-pl-yes')?.addEventListener('click', () => handlePlCheck(true));
  rootEl.querySelectorAll('[data-pl-opt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pl = ctx.placement;
      const v = pl.verifyItems[pl.verifyIndex];
      const picked = v.options[Number(btn.getAttribute('data-pl-opt'))];
      pl.verifyResults.push({ w: v.w, correct: picked === v.answer });
      if (pl.verifyIndex + 1 < pl.verifyItems.length) {
        pl.verifyIndex += 1;
      } else {
        pl.result = scorePlacementTest(pl.checklist, pl.yesIds, pl.verifyResults);
        pl.phase = 'result';
      }
      render();
    });
  });
  document.getElementById('btn-pl-save')?.addEventListener('click', () => {
    const skip = Boolean(document.getElementById('chk-pl-skip-lv1')?.checked);
    const r = ctx.placement.result;
    ctx.state.profile = {
      onboarded: true,
      estimatedVocab: r.estimatedVocab,
      falseAlarmRate: r.falseAlarmRate,
      skipLv1: skip,
      testedAt: Date.now(),
      updatedAt: Date.now(),
    };
    persistState();
    ctx.route = 'main';
    ctx.tab = 'today';
    toast('评估已保存');
    render();
  });

  // Topbar & Bottom Nav
  document.getElementById('btn-top-sync')?.addEventListener('click', () => {
    if (ctx.syncCfg) runSync(false);
    else {
      ctx.tab = 'settings';
      render();
    }
  });
  rootEl.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ctx.tab = btn.getAttribute('data-tab');
      render();
    });
  });

  // Today tab
  document.getElementById('btn-dismiss-ios-tip')?.addEventListener('click', () => {
    ctx.iosTipDismissed = true;
    localStorage.setItem('flowwords_ios_tip_dismissed', '1');
    render();
  });
  document.getElementById('btn-resume-session')?.addEventListener('click', () => {
    unlockAudio();
    ctx.route = 'study';
    render();
    maybeAutoPlayCurrent();
  });
  document.getElementById('btn-restart-session')?.addEventListener('click', () => startSessionWith());
  document.getElementById('btn-start-session')?.addEventListener('click', () => startSessionWith());
  document.getElementById('btn-extra-new')?.addEventListener('click', () => {
    const extraIds = pickExtraNewIds(ctx.vocab, ctx.state, 5);
    startSessionWith({ mode: 'new', customIds: extraIds });
  });
  document.getElementById('btn-review-hard')?.addEventListener('click', () => {
    const hardIds = Object.entries(ctx.state.cards || {})
      .filter(([, c]) => c && !c.k && (c.sr || (c.l || 0) >= 1 || (c.df || 5) >= 6.5))
      .slice(0, 15)
      .map(([id]) => id);
    if (!hardIds.length) {
      toast('暂无错词或收藏词');
      return;
    }
    startSessionWith({ mode: 'cram', customIds: hardIds });
  });
  document.getElementById('btn-open-commute')?.addEventListener('click', openCommuteMode);

  // Study Session events
  const sess = ctx.state.activeSession;
  document.getElementById('btn-study-exit')?.addEventListener('click', () => {
    stopAllAudio();
    persistState(true);
    ctx.route = 'main';
    ctx.tab = 'today';
    render();
  });
  document.getElementById('btn-skip-stage')?.addEventListener('click', () => {
    stopAllAudio();
    skipStageToNext(sess, ctx.state, ctx.vocabById);
    ctx.quizPendingChoice = null;
    persistState(false);
    render();
    maybeAutoPlayCurrent();
  });
  document.getElementById('btn-study-star')?.addEventListener('click', () => {
    const id = sess.stage === 'review' ? getCurrentReviewId(sess) : getCurrentNewItemId(sess);
    if (!id) return;
    const prev = ctx.state.cards[id] || createCard(Date.now());
    ctx.state.cards[id] = { ...prev, sr: prev.sr ? 0 : 1, u: Date.now() };
    persistState();
    toast(ctx.state.cards[id].sr ? '已加入收藏 ⭐' : '已取消收藏');
    render();
  });
  document.getElementById('btn-study-known')?.addEventListener('click', () => {
    const res = markKnownCurrent(sess, ctx.state, ctx.vocab, ctx.vocabById, Date.now());
    persistState();
    toast(res?.replacement ? '已斩词！已自动补入 1 个新词' : '已标记为非常熟 · 以后不再复习');
    render();
    maybeAutoPlayCurrent();
  });

  document.getElementById('btn-reveal-review')?.addEventListener('click', () => {
    sess.revealed = true;
    persistState(false);
    const id = getCurrentReviewId(sess);
    const item = id && ctx.vocabById.get(id);
    const card = id && ctx.state.cards[id];
    const isMature = ctx.state.settings.matureActiveRecall && card && card.r >= 3 && card.st >= 5;
    render();
    if (item && isMature && ctx.state.settings.autoAudio) {
      speakWord(item.clean, { accent });
    }
  });

  rootEl.querySelectorAll('[data-rate]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rating = Number(btn.getAttribute('data-rate'));
      submitReviewRating(sess, ctx.state, ctx.vocabById, rating, Date.now());
      persistState();
      render();
      maybeAutoPlayCurrent();
    });
  });

  document.getElementById('btn-new-next')?.addEventListener('click', () => {
    advanceNewLearnNext(sess, ctx.state, ctx.vocabById, Date.now());
    ctx.quizPendingChoice = null;
    persistState(false);
    render();
    maybeAutoPlayCurrent();
  });

  rootEl.querySelectorAll('[data-quiz-opt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = getCurrentNewItemId(sess);
      const item = id && ctx.vocabById.get(id);
      if (!item || ctx.quizPendingChoice) return;
      const options = getQuizOptions(item);
      const selected = options[Number(btn.getAttribute('data-quiz-opt'))];
      const isCorrect = selected === item.cn;
      ctx.quizPendingChoice = { selected, isCorrect, options };
      render();
    });
  });

  document.getElementById('btn-quiz-continue')?.addEventListener('click', () => {
    if (!ctx.quizPendingChoice) return;
    const { isCorrect } = ctx.quizPendingChoice;
    ctx.quizPendingChoice = null;
    submitNewQuizAnswer(sess, ctx.state, ctx.vocabById, isCorrect, null, Date.now());
    persistState();
    render();
    maybeAutoPlayCurrent();
  });

  // Stage 3 Output
  document.getElementById('btn-toggle-output-mode')?.addEventListener('click', () => {
    const cur = ctx.outputTouchOverride !== null ? ctx.outputTouchOverride : !ctx.state.settings.enableSpelling;
    ctx.outputTouchOverride = !cur;
    render();
  });
  document.getElementById('btn-output-hint')?.addEventListener('click', () => {
    sess.outputHintLevel = (sess.outputHintLevel || 0) + 1;
    render();
  });
  const submitSpell = (forceGiveUp = false) => {
    const task = getCurrentOutputTask(sess);
    const item = task && ctx.vocabById.get(task.id);
    if (!item) return;
    const val = document.getElementById('inp-output-spell')?.value || '';
    const targetAns = task.kind === 'cloze' ? item.ex_ans : item.clean;
    const ok = forceGiveUp ? false : checkTypedAnswer(val, item, targetAns);
    ctx.outputWasCorrect = ok;
    sess.outputAnswered = true;
    persistState(false);
    render();
    if (ctx.state.settings.autoAudio) {
      speakSentence(item.ex, { accent });
    }
  };
  document.getElementById('btn-output-submit')?.addEventListener('click', () => submitSpell(false));
  document.getElementById('btn-output-giveup')?.addEventListener('click', () => submitSpell(true));
  document.getElementById('inp-output-spell')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitSpell(false);
    }
  });
  rootEl.querySelectorAll('[data-out-opt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const task = getCurrentOutputTask(sess);
      const item = task && ctx.vocabById.get(task.id);
      if (!item || sess.outputAnswered) return;
      const options = getOutputOptions(item);
      const selected = options[Number(btn.getAttribute('data-out-opt'))];
      ctx.outputWasCorrect = selected === item.clean;
      sess.outputAnswered = true;
      persistState(false);
      render();
      if (ctx.state.settings.autoAudio) {
        speakSentence(item.ex, { accent });
      }
    });
  });
  document.getElementById('btn-output-next')?.addEventListener('click', () => {
    submitOutputResult(sess, ctx.state, Boolean(ctx.outputWasCorrect), Date.now());
    ctx.outputWasCorrect = null;
    persistState();
    render();
    maybeAutoPlayCurrent();
  });
  document.getElementById('btn-speak-done')?.addEventListener('click', () => {
    submitOutputResult(sess, ctx.state, true, Date.now());
    persistState();
    render();
    maybeAutoPlayCurrent();
  });

  // Done screen
  document.getElementById('btn-finish-home')?.addEventListener('click', () => {
    ctx.state.activeSession = null;
    persistState();
    ctx.route = 'main';
    ctx.tab = 'today';
    render();
  });
  document.getElementById('btn-finish-commute')?.addEventListener('click', () => {
    ctx.state.activeSession = null;
    persistState();
    ctx.route = 'main';
    ctx.tab = 'today';
    render();
    openCommuteMode();
  });
  document.getElementById('btn-finish-extra')?.addEventListener('click', () => {
    const extraIds = pickExtraNewIds(ctx.vocab, ctx.state, 5);
    startSessionWith({ mode: 'new', customIds: extraIds });
  });

  // Lexicon
  const lexInput = document.getElementById('inp-lex-search');
  if (lexInput) {
    let tmr;
    lexInput.addEventListener('input', () => {
      clearTimeout(tmr);
      const val = lexInput.value;
      tmr = setTimeout(() => {
        ctx.lexQuery = val;
        ctx.lexLimit = 80;
        render();
        const el = document.getElementById('inp-lex-search');
        if (el) {
          el.focus();
          el.setSelectionRange(val.length, val.length);
        }
      }, 90);
    });
  }
  rootEl.querySelectorAll('[data-lex-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ctx.lexFilter = btn.getAttribute('data-lex-filter');
      ctx.lexLimit = 80;
      render();
    });
  });
  rootEl.querySelectorAll('[data-lex-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      ctx.detailItemId = btn.getAttribute('data-lex-id');
      render();
    });
  });
  document.getElementById('btn-lex-more')?.addEventListener('click', () => {
    ctx.lexLimit += 80;
    render();
  });
  document.getElementById('btn-close-detail')?.addEventListener('click', () => {
    ctx.detailItemId = null;
    render();
  });
  document.getElementById('modal-detail-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-detail-backdrop') {
      ctx.detailItemId = null;
      render();
    }
  });
  document.getElementById('btn-detail-star')?.addEventListener('click', () => {
    const id = ctx.detailItemId;
    if (!id) return;
    const prev = ctx.state.cards[id] || createCard(Date.now());
    ctx.state.cards[id] = { ...prev, sr: prev.sr ? 0 : 1, u: Date.now() };
    persistState();
    render();
  });
  document.getElementById('btn-detail-known')?.addEventListener('click', () => {
    const id = ctx.detailItemId;
    if (!id) return;
    const prev = ctx.state.cards[id] || createCard(Date.now());
    ctx.state.cards[id] = { ...prev, k: prev.k ? 0 : 1, u: Date.now() };
    persistState();
    render();
  });

  // Commute modal
  document.getElementById('btn-commute-close')?.addEventListener('click', () => {
    stopCommutePlayer();
    ctx.commute = null;
    render();
  });
  document.getElementById('btn-commute-toggle')?.addEventListener('click', () => {
    ctx.commuteCtrl?.togglePause();
  });
  document.getElementById('btn-commute-next')?.addEventListener('click', () => {
    ctx.commuteCtrl?.next();
  });
  document.getElementById('btn-commute-prev')?.addEventListener('click', () => {
    ctx.commuteCtrl?.prev();
  });

  // Settings & Sync
  document.getElementById('btn-sync-now')?.addEventListener('click', () => runSync(false));
  document.getElementById('btn-toggle-key-plain')?.addEventListener('click', () => {
    ctx.showSyncKeyPlain = !ctx.showSyncKeyPlain;
    render();
  });
  document.getElementById('btn-copy-synckey')?.addEventListener('click', async () => {
    if (!ctx.syncCfg) return;
    const key = formatSyncKey(ctx.syncCfg.gistId, ctx.syncCfg.token);
    try {
      await navigator.clipboard.writeText(key);
      toast('同步码已复制');
    } catch {
      ctx.showSyncKeyPlain = true;
      render();
      toast('请手动长按复制同步码');
    }
  });
  document.getElementById('btn-disconnect-sync')?.addEventListener('click', async () => {
    if (!confirm('断开同步只会清除本机记住的同步码，不会删除本地学习进度或云端 Gist。确认断开？')) return;
    ctx.syncCfg = null;
    await saveSyncConfig(null);
    ctx.syncStatus = 'idle';
    ctx.syncMsg = '';
    toast('已断开同步');
    render();
  });
  document.getElementById('btn-create-gist')?.addEventListener('click', async () => {
    const token = document.getElementById('inp-gh-token')?.value;
    try {
      toast('正在创建私有同步 Gist…');
      const created = await createSyncGist(token, ctx.state);
      ctx.syncCfg = { gistId: created.gistId, token: created.token };
      await saveSyncConfig(ctx.syncCfg);
      ctx.syncStatus = 'ok';
      ctx.lastSyncedAt = Date.now();
      toast('云端同步库已创建并上传！');
      render();
    } catch (e) {
      toast(e.message || '创建失败');
    }
  });
  document.getElementById('btn-connect-synckey')?.addEventListener('click', async () => {
    const parsed = parseSyncKey(document.getElementById('inp-paste-synckey')?.value);
    if (!parsed) {
      toast('同步码格式不正确，应为 eng1:gistId:token');
      return;
    }
    ctx.syncCfg = parsed;
    await saveSyncConfig(parsed);
    await runSync(false);
  });

  rootEl.querySelectorAll('[data-set-key]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.getAttribute('data-set-key');
      let v = btn.getAttribute('data-set-val');
      if (v === 'true') v = true;
      else if (v === 'false') v = false;
      else if (/^\d+$/.test(v)) v = Number(v);
      ctx.state.settings[k] = v;
      ctx.state.settings.updatedAt = Date.now();
      persistState();
      render();
    });
  });

  document.getElementById('btn-skip-lv1-on')?.addEventListener('click', () => {
    ctx.state.profile.skipLv1 = true;
    ctx.state.profile.updatedAt = Date.now();
    persistState();
    render();
  });
  document.getElementById('btn-skip-lv1-off')?.addEventListener('click', () => {
    ctx.state.profile.skipLv1 = false;
    ctx.state.profile.updatedAt = Date.now();
    persistState();
    render();
  });

  document.getElementById('btn-retake-placement')?.addEventListener('click', startPlacement);
  document.getElementById('btn-export-json')?.addEventListener('click', () => {
    const payload = makeExportPayload(ctx.state);
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `flowwords-backup-${getStudyDateKey()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
    toast('已导出备份文件');
  });
  document.getElementById('inp-import-json')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const imported = validateBackupJson(text);
      ctx.state = mergeStates(ctx.state, imported);
      ctx.state.profile.onboarded = true;
      await persistState();
      toast('备份已成功合并导入');
      render();
    } catch (err) {
      toast(err.message || '导入失败');
    }
  });
  document.getElementById('btn-reset-all')?.addEventListener('click', async () => {
    if (!confirm('确定要清空本机所有学习记录吗？此操作不可撤销（建议先导出备份）。')) return;
    localStorage.removeItem('flowwords_state_v1');
    window.location.reload();
  });
}

// Desktop keyboard shortcuts
document.addEventListener('keydown', (e) => {
  if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
  if (ctx.route === 'placement' && ctx.placement?.phase === 'check') {
    if (e.key === '1') document.getElementById('btn-pl-no')?.click();
    if (e.key === '2') document.getElementById('btn-pl-yes')?.click();
    return;
  }
  if (ctx.route !== 'study') return;
  const sess = ctx.state?.activeSession;
  if (!sess) return;
  const accent = ctx.state.settings.accent || 'US';

  if (e.key === ' ' || e.key === 'Enter') {
    e.preventDefault();
    if (sess.stage === 'review' && !sess.revealed) document.getElementById('btn-reveal-review')?.click();
    else if (sess.stage === 'new' && sess.batchPhase === 'learn') document.getElementById('btn-new-next')?.click();
    else if (sess.stage === 'new' && sess.batchPhase === 'quiz' && ctx.quizPendingChoice) document.getElementById('btn-quiz-continue')?.click();
    else if (sess.stage === 'output' && sess.outputAnswered) document.getElementById('btn-output-next')?.click();
  } else if (['1', '2', '3', '4'].includes(e.key)) {
    if (sess.stage === 'review' && sess.revealed) {
      rootEl.querySelector(`[data-rate="${e.key}"]`)?.click();
    } else if (sess.stage === 'new' && sess.batchPhase === 'quiz' && !ctx.quizPendingChoice) {
      rootEl.querySelector(`[data-quiz-opt="${Number(e.key) - 1}"]`)?.click();
    }
  } else if (e.key.toLowerCase() === 'r') {
    const btn = rootEl.querySelector('[data-play-word]');
    if (btn) speakWord(btn.getAttribute('data-play-word'), { accent });
  } else if (e.key.toLowerCase() === 'e') {
    const btn = rootEl.querySelector('[data-play-sentence]');
    if (btn) speakSentence(btn.getAttribute('data-play-sentence'), { accent });
  } else if (e.key.toLowerCase() === 'k') {
    document.getElementById('btn-study-known')?.click();
  } else if (e.key.toLowerCase() === 's') {
    document.getElementById('btn-study-star')?.click();
  }
});

// Auto sync triggers on visibility / online
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && ctx.syncCfg) {
    runSync(true);
  }
});
window.addEventListener('online', () => {
  if (ctx.syncCfg) runSync(true);
});

async function bootstrap() {
  requestPersistentStorage();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  const [vocabRes, plRes, state, syncCfg] = await Promise.all([
    fetch('./data/vocab.json').then((r) => r.json()),
    fetch('./data/placement.json').then((r) => r.json()),
    loadState(),
    restoreSyncConfig(),
  ]);

  ctx.vocab = vocabRes;
  ctx.vocabById = new Map(vocabRes.map((x) => [x.id, x]));
  ctx.placementData = plRes;
  ctx.state = state;
  ctx.syncCfg = syncCfg;

  // Support one-shot URL hash #sync=eng1:... then strip immediately from URL bar
  if (window.location.hash.startsWith('#sync=')) {
    const parsed = parseSyncKey(decodeURIComponent(window.location.hash.slice(6)));
    history.replaceState(null, '', window.location.pathname + window.location.search);
    if (parsed) {
      ctx.syncCfg = parsed;
      await saveSyncConfig(parsed);
    }
  }

  if (ctx.syncCfg && navigator.onLine !== false) {
    try {
      const remote = await pullRemoteState(ctx.syncCfg);
      if (remote) {
        ctx.state = mergeStates(ctx.state, remote);
        await saveState(ctx.state);
      }
      ctx.syncStatus = 'ok';
      ctx.lastSyncedAt = Date.now();
    } catch (e) {
      ctx.syncStatus = 'error';
      ctx.syncMsg = e.message || '同步失败';
    }
  }

  ctx.route = ctx.state.profile.onboarded ? 'main' : 'onboarding';
  render();
}

bootstrap().catch((err) => {
  rootEl.innerHTML = `<div class="main-content"><div class="card"><h2>加载失败</h2><p class="subtle">${esc(err.message)}</p></div></div>`;
});
