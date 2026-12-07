// 30-Minute Guided Study Session Engine:
// Stage 1: FSRS Due Reviews (with mature Chinese->English active recall & intra-session requeue)
// Stage 2: New Words & Idiomatic Phrases in micro-batches of 5 + mini-recall + live 斩词 replacement
// Stage 3: Output Lab (Contextual Cloze + Audio Dictation + Spoken Activation)

import { STATE, RATING, createCard, retrievability, schedule, previewIntervals } from './fsrs.js';
import { getStudyDateKey, makeId, recordSessionDelta } from './storage.js';

export function buildDailyPlan(vocab, state, nowMs = Date.now()) {
  const settings = state.settings || {};
  const dailyNewTarget = Number(settings.dailyNew || 15);
  const dailyMinutes = Number(settings.dailyMinutes || 30);
  const phraseRatio = settings.phraseRatio ?? 0.2;
  const skipLv1 = Boolean(state.profile?.skipLv1);
  const todayKey = getStudyDateKey(nowMs);
  const todayStats = state.daily?.[todayKey] || { rev: 0, nw: 0, sec: 0 };

  const cards = state.cards || {};
  const byId = new Map();
  for (const item of vocab) byId.set(item.id, item);

  // 1. Collect due non-known cards sorted by lowest retrievability first
  const allDue = [];
  for (const [id, c] of Object.entries(cards)) {
    if (!c || c.k || c.s === STATE.NEW) continue;
    if ((c.d || 0) <= nowMs && byId.has(id)) {
      allDue.push({ id, card: c, ret: retrievability(c, nowMs) });
    }
  }
  allDue.sort((a, b) => a.ret - b.ret || (a.card.d || 0) - (b.card.d || 0));

  const reviewCap = Math.max(10, Math.round(dailyMinutes * 2.2));
  const plannedReviews = allDue.slice(0, reviewCap).map((x) => x.id);

  // 2. Anti-backlog scaling on new items
  const dueCount = allDue.length;
  let scaledNew = dailyNewTarget;
  let backlogNote = '';
  if (dueCount >= reviewCap) {
    scaledNew = 0;
    backlogNote = `待复习已有 ${dueCount} 个，今天先集中清完复习，避免积压（学完可手动 +5 新词）。`;
  } else if (dueCount >= 60) {
    scaledNew = Math.max(3, Math.round(dailyNewTarget * 0.25));
    backlogNote = `待复习较多（${dueCount} 个），系统已自动将今日新词调至 ${scaledNew} 个以保护节奏。`;
  } else if (dueCount >= 45) {
    scaledNew = Math.max(5, Math.round(dailyNewTarget * 0.5));
    backlogNote = `待复习 ${dueCount} 个，今日新词微调为 ${scaledNew} 个，总时长仍约 ${dailyMinutes} 分钟。`;
  } else if (dueCount >= 35) {
    scaledNew = Math.max(8, Math.round(dailyNewTarget * 0.75));
  }

  const remainingNewTarget = Math.max(0, scaledNew - (todayStats.nw || 0));

  // 3. Select unseen words & phrases in anti-interference `ord` order
  const unseenWords = [];
  const unseenPhrases = [];
  for (const item of vocab) {
    if (cards[item.id]) continue;
    if (skipLv1 && item.lv === 1) continue;
    if (item.t === 'p') unseenPhrases.push(item);
    else unseenWords.push(item);
  }
  // Fallback to Lv1 if Lv2+Lv3 are exhausted
  if (skipLv1 && unseenWords.length < remainingNewTarget) {
    for (const item of vocab) {
      if (!cards[item.id] && item.lv === 1 && item.t === 'w') unseenWords.push(item);
    }
  }
  if (skipLv1 && unseenPhrases.length < remainingNewTarget) {
    for (const item of vocab) {
      if (!cards[item.id] && item.lv === 1 && item.t === 'p') unseenPhrases.push(item);
    }
  }

  unseenWords.sort((a, b) => a.ord - b.ord);
  unseenPhrases.sort((a, b) => a.ord - b.ord);

  const targetPhrases = Math.min(unseenPhrases.length, Math.round(remainingNewTarget * phraseRatio));
  const targetWords = Math.min(unseenWords.length, remainingNewTarget - targetPhrases);

  const pickedPhrases = unseenPhrases.slice(0, targetPhrases);
  const pickedWords = unseenWords.slice(0, targetWords);

  // Interleave phrases naturally every ~4 words
  const plannedNew = [];
  let wi = 0;
  let pi = 0;
  while (wi < pickedWords.length || pi < pickedPhrases.length) {
    for (let k = 0; k < 4 && wi < pickedWords.length; k++) {
      plannedNew.push(pickedWords[wi++].id);
    }
    if (pi < pickedPhrases.length) {
      plannedNew.push(pickedPhrases[pi++].id);
    }
  }

  const estMinutes = Math.max(
    3,
    Math.min(
      dailyMinutes + 10,
      Math.round(plannedReviews.length * 0.22 + plannedNew.length * 1.0 + (plannedReviews.length + plannedNew.length > 0 ? 4 : 0))
    )
  );

  return {
    todayKey,
    totalDue: dueCount,
    plannedReviews,
    plannedNew,
    scaledNewTarget: scaledNew,
    todayDoneReviews: todayStats.rev || 0,
    todayDoneNew: todayStats.nw || 0,
    todaySeconds: todayStats.sec || 0,
    backlogNote,
    estMinutes,
    totalUnseen: unseenWords.length + unseenPhrases.length,
  };
}

export function pickReplacementUnseen(vocab, state, excludeIds, preferType = 'w') {
  const skipLv1 = Boolean(state.profile?.skipLv1);
  const cards = state.cards || {};
  const candidates = vocab.filter(
    (x) => !cards[x.id] && !excludeIds.has(x.id) && !(skipLv1 && x.lv === 1)
  );
  candidates.sort((a, b) => {
    const pa = a.t === preferType ? 0 : 1;
    const pb = b.t === preferType ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return a.ord - b.ord;
  });
  if (candidates.length) return candidates[0];
  const fallback = vocab.filter((x) => !cards[x.id] && !excludeIds.has(x.id));
  fallback.sort((a, b) => a.ord - b.ord);
  return fallback[0] || null;
}

export function pickExtraNewIds(vocab, state, count = 5) {
  const skipLv1 = Boolean(state.profile?.skipLv1);
  const cards = state.cards || {};
  const phraseRatio = state.settings?.phraseRatio ?? 0.2;
  const words = vocab.filter((x) => !cards[x.id] && x.t === 'w' && !(skipLv1 && x.lv === 1)).sort((a, b) => a.ord - b.ord);
  const phrases = vocab.filter((x) => !cards[x.id] && x.t === 'p' && !(skipLv1 && x.lv === 1)).sort((a, b) => a.ord - b.ord);

  const nP = Math.min(phrases.length, Math.max(1, Math.round(count * phraseRatio)));
  const nW = Math.min(words.length, count - nP);
  const out = [...words.slice(0, nW).map((x) => x.id), ...phrases.slice(0, nP).map((x) => x.id)];
  if (out.length < count) {
    const seen = new Set(out);
    for (const x of vocab) {
      if (out.length >= count) break;
      if (!cards[x.id] && !seen.has(x.id)) {
        seen.add(x.id);
        out.push(x.id);
      }
    }
  }
  return out;
}

function buildOutputTasks(reviewIds, newIds, hardIds, byId, settings) {
  const poolIds = [];
  const seen = new Set();
  for (const id of [...hardIds, ...newIds, ...reviewIds]) {
    if (!seen.has(id) && byId.has(id)) {
      seen.add(id);
      poolIds.push(id);
    }
  }
  if (!poolIds.length) return [];

  const targetTotal = Math.min(8, Math.max(2, poolIds.length));
  const selected = poolIds.slice(0, targetTotal);
  const tasks = [];

  const clozeCount = Math.ceil(selected.length * 0.55);
  for (let i = 0; i < selected.length; i++) {
    const id = selected[i];
    const mode = i < clozeCount ? 'cloze' : 'dictation';
    tasks.push({
      kind: mode,
      id,
      touchMode: !settings.enableSpelling,
    });
  }

  // Spoken activation: 2 expressive items (prefer phrases or lv2/3 words)
  const spokenPool = [...poolIds].sort((a, b) => {
    const ia = byId.get(a);
    const ib = byId.get(b);
    return (ib?.t === 'p' ? 1 : 0) - (ia?.t === 'p' ? 1 : 0);
  });
  for (const id of spokenPool.slice(0, Math.min(2, spokenPool.length))) {
    tasks.push({ kind: 'speak', id });
  }
  return tasks;
}

/**
 * Create a new resumable study session object.
 */
export function createStudySession(vocab, state, nowMs = Date.now(), opts = {}) {
  const byId = new Map(vocab.map((x) => [x.id, x]));
  const settings = state.settings || {};

  let reviewIds = [];
  let newIds = [];

  if (opts.customIds && opts.customIds.length) {
    if (opts.mode === 'new') newIds = [...opts.customIds];
    else reviewIds = [...opts.customIds];
  } else {
    const plan = buildDailyPlan(vocab, state, nowMs);
    reviewIds = [...plan.plannedReviews];
    newIds = [...plan.plannedNew];
  }

  if (!reviewIds.length && !newIds.length) {
    return null;
  }

  const session = {
    sessionId: makeId('sess'),
    dateKey: getStudyDateKey(nowMs),
    startedAt: nowMs,
    lastTickAt: nowMs,
    mode: opts.mode || 'daily',
    stage: reviewIds.length ? 'review' : 'new',
    // Stage 1 state
    reviewQueue: [...reviewIds],
    reviewIndex: 0,
    reviewDoneIds: [],
    reviewInitialScored: {}, // track first rating per card in this session so requeue doesn't double-penalize
    hardOrAgainIds: [],
    revealed: false,
    // Stage 2 state
    newQueue: [...newIds],
    batchStart: 0,
    batchPhase: 'learn', // 'learn' | 'quiz'
    batchCursor: 0,
    newLearnedIds: [],
    quizRevealed: false,
    // Stage 3 state
    outputTasks: [],
    outputIndex: 0,
    outputAnswered: false,
    outputHintLevel: 0,
    // Summary counters
    stats: { rev: 0, nw: 0, ok: 0, tot: 0, knownSkipped: 0, sec: 0 },
  };

  if (!reviewIds.length && !newIds.length) return null;
  if (!reviewIds.length && newIds.length) {
    session.stage = 'new';
  }
  if (!newIds.length && reviewIds.length) {
    // Stage 3 will still be built once Stage 1 completes
  }
  session._settingsSnapshot = { enableSpelling: Boolean(settings.enableSpelling) };
  void byId;
  return session;
}

export function getCurrentReviewId(session) {
  if (!session || session.stage !== 'review') return null;
  return session.reviewQueue[session.reviewIndex] || null;
}

export function getCurrentBatchIds(session) {
  if (!session) return [];
  return session.newQueue.slice(session.batchStart, session.batchStart + 5);
}

export function getCurrentNewItemId(session) {
  const batch = getCurrentBatchIds(session);
  return batch[session.batchCursor] || null;
}

export function getCurrentOutputTask(session) {
  if (!session || session.stage !== 'output') return null;
  return session.outputTasks[session.outputIndex] || null;
}

export function advanceElapsedSeconds(session, nowMs = Date.now()) {
  if (!session) return 0;
  const diff = Math.max(0, Math.round((nowMs - (session.lastTickAt || nowMs)) / 1000));
  // Cap idle gaps (e.g., user put phone down for 2 hours) at 90s per step
  const capped = Math.min(diff, 90);
  session.lastTickAt = nowMs;
  session.stats.sec += capped;
  return capped;
}

export function submitReviewRating(session, state, vocabById, rating, nowMs = Date.now()) {
  const id = getCurrentReviewId(session);
  if (!id) return null;
  const elapsed = advanceElapsedSeconds(session, nowMs);

  const settings = state.settings || {};
  const reqRet = settings.requestRetention || 0.9;
  const maxInt = settings.maxInterval || 365;
  const prevCard = state.cards[id] || createCard(nowMs);
  const alreadyScoredThisSess = Boolean(session.reviewInitialScored[id]);

  let result;
  if (!alreadyScoredThisSess) {
    result = schedule(prevCard, rating, nowMs, reqRet, maxInt);
    state.cards[id] = result.card;
    session.reviewInitialScored[id] = rating;
    session.stats.rev += 1;
    session.stats.tot += 1;
    if (rating >= RATING.HARD) session.stats.ok += 1;
    if (rating <= RATING.HARD && !session.hardOrAgainIds.includes(id)) {
      session.hardOrAgainIds.push(id);
    }
    recordSessionDelta(
      state,
      session.dateKey,
      session.sessionId,
      { rev: 1, ok: rating >= RATING.HARD ? 1 : 0, tot: 1, sec: elapsed },
      nowMs
    );
  } else {
    // Requeued pass after Again: only update `u` and keep tomorrow's due cleanly if rated >= 2
    if (rating >= RATING.HARD) {
      state.cards[id] = { ...prevCard, u: nowMs };
    }
    result = { card: state.cards[id], requeueInSession: rating === RATING.AGAIN };
    recordSessionDelta(state, session.dateKey, session.sessionId, { sec: elapsed }, nowMs);
  }

  if (rating === RATING.AGAIN) {
    // Re-insert 4-5 items ahead (or at end if queue is short)
    const insertAt = Math.min(session.reviewQueue.length, session.reviewIndex + 5);
    session.reviewQueue.splice(insertAt, 0, id);
  } else if (!session.reviewDoneIds.includes(id)) {
    session.reviewDoneIds.push(id);
  }

  session.reviewIndex += 1;
  session.revealed = false;

  if (session.reviewIndex >= session.reviewQueue.length) {
    transitionFromReview(session, state, vocabById);
  }

  return result;
}

function transitionFromReview(session, state, vocabById) {
  if (session.newQueue.length > 0) {
    session.stage = 'new';
    session.batchStart = 0;
    session.batchPhase = 'learn';
    session.batchCursor = 0;
  } else {
    enterOutputOrDone(session, state, vocabById);
  }
}

export function enterOutputOrDone(session, state, vocabById) {
  const tasks = buildOutputTasks(
    session.reviewDoneIds,
    session.newLearnedIds,
    session.hardOrAgainIds,
    vocabById,
    state.settings || {}
  );
  if (tasks.length) {
    session.outputTasks = tasks;
    session.outputIndex = 0;
    session.outputAnswered = false;
    session.outputHintLevel = 0;
    session.stage = 'output';
  } else {
    session.stage = 'done';
  }
}

export function skipStageToNext(session, state, vocabById) {
  if (!session) return;
  if (session.stage === 'review') {
    transitionFromReview(session, state, vocabById);
  } else if (session.stage === 'new') {
    enterOutputOrDone(session, state, vocabById);
  } else if (session.stage === 'output') {
    session.stage = 'done';
  }
}

export function markKnownCurrent(session, state, vocab, vocabById, nowMs = Date.now()) {
  const elapsed = advanceElapsedSeconds(session, nowMs);
  let targetId = null;

  if (session.stage === 'review') {
    targetId = getCurrentReviewId(session);
    if (!targetId) return null;
    const prev = state.cards[targetId] || createCard(nowMs);
    state.cards[targetId] = { ...prev, k: 1, u: nowMs };
    session.reviewIndex += 1;
    session.revealed = false;
    session.stats.knownSkipped += 1;
    recordSessionDelta(state, session.dateKey, session.sessionId, { sec: elapsed }, nowMs);
    if (session.reviewIndex >= session.reviewQueue.length) {
      transitionFromReview(session, state, vocabById);
    }
    return { targetId, replacement: null };
  }

  if (session.stage === 'new') {
    targetId = getCurrentNewItemId(session);
    if (!targetId) return null;
    const prev = state.cards[targetId] || createCard(nowMs);
    state.cards[targetId] = { ...prev, k: 1, u: nowMs };
    session.stats.knownSkipped += 1;
    recordSessionDelta(state, session.dateKey, session.sessionId, { sec: elapsed }, nowMs);

    const exclude = new Set([...session.newQueue, ...session.newLearnedIds]);
    const preferType = vocabById.get(targetId)?.t || 'w';
    const replacement = pickReplacementUnseen(vocab, state, exclude, preferType);
    const absIdx = session.batchStart + session.batchCursor;
    if (replacement) {
      session.newQueue.splice(absIdx, 1, replacement.id);
    } else {
      session.newQueue.splice(absIdx, 1);
      const batch = getCurrentBatchIds(session);
      if (session.batchCursor >= batch.length) {
        advanceNewAfterBatchItem(session, state, vocabById);
      }
    }
    return { targetId, replacement };
  }
  return null;
}

function advanceNewAfterBatchItem(session, state, vocabById) {
  const batch = getCurrentBatchIds(session);
  if (session.batchPhase === 'learn') {
    if (session.batchCursor + 1 < batch.length) {
      session.batchCursor += 1;
    } else if (batch.length > 0) {
      session.batchPhase = 'quiz';
      session.batchCursor = 0;
      session.quizRevealed = false;
    } else {
      enterOutputOrDone(session, state, vocabById);
    }
  } else {
    if (session.batchCursor + 1 < batch.length) {
      session.batchCursor += 1;
      session.quizRevealed = false;
    } else {
      // Finished this micro-batch of 5
      session.batchStart += batch.length;
      if (session.batchStart < session.newQueue.length) {
        session.batchPhase = 'learn';
        session.batchCursor = 0;
      } else {
        enterOutputOrDone(session, state, vocabById);
      }
    }
  }
}

export function advanceNewLearnNext(session, state, vocabById, nowMs = Date.now()) {
  const elapsed = advanceElapsedSeconds(session, nowMs);
  recordSessionDelta(state, session.dateKey, session.sessionId, { sec: elapsed }, nowMs);
  advanceNewAfterBatchItem(session, state, vocabById);
}

export function submitNewQuizAnswer(session, state, vocabById, isCorrect, ratingOverride = null, nowMs = Date.now()) {
  const id = getCurrentNewItemId(session);
  if (!id) return null;
  const elapsed = advanceElapsedSeconds(session, nowMs);
  const settings = state.settings || {};
  const reqRet = settings.requestRetention || 0.9;
  const maxInt = settings.maxInterval || 365;

  const rating = ratingOverride || (isCorrect ? RATING.GOOD : RATING.AGAIN);
  const res = schedule(createCard(nowMs), rating, nowMs, reqRet, maxInt);
  // Ensure new card starts scheduled for tomorrow if missed in mini-quiz, or FSRS interval if correct
  state.cards[id] = res.card;

  if (!session.newLearnedIds.includes(id)) {
    session.newLearnedIds.push(id);
  }
  if (!isCorrect && !session.hardOrAgainIds.includes(id)) {
    session.hardOrAgainIds.push(id);
  }

  session.stats.nw += 1;
  session.stats.tot += 1;
  if (isCorrect) session.stats.ok += 1;

  recordSessionDelta(
    state,
    session.dateKey,
    session.sessionId,
    { nw: 1, ok: isCorrect ? 1 : 0, tot: 1, sec: elapsed },
    nowMs
  );

  advanceNewAfterBatchItem(session, state, vocabById);
  return res;
}

export function checkTypedAnswer(input, item, targetAns) {
  const norm = (s) =>
    String(s || '')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[’']/g, "'")
      .replace(/[^a-z0-9'\s-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const userVal = norm(input);
  if (!userVal) return false;

  const accepted = new Set();
  if (targetAns) accepted.add(norm(targetAns));
  if (item?.clean) accepted.add(norm(item.clean));
  if (item?.ascii) accepted.add(norm(item.ascii));
  if (item?.w) accepted.add(norm(item.w));
  return accepted.has(userVal);
}

export function submitOutputResult(session, state, isCorrect, nowMs = Date.now()) {
  const task = getCurrentOutputTask(session);
  if (!task) return;
  const elapsed = advanceElapsedSeconds(session, nowMs);
  session.stats.tot += 1;
  if (isCorrect) session.stats.ok += 1;

  // Boost card stability slightly if answered cleanly in Output Lab, or mark hard if missed
  const c = state.cards[task.id];
  if (c && task.kind !== 'speak') {
    if (!isCorrect) {
      state.cards[task.id] = {
        ...c,
        d: Math.min(c.d || nowMs + 86400_000, nowMs + 86400_000),
        u: nowMs,
      };
    } else {
      state.cards[task.id] = { ...c, u: nowMs };
    }
  }

  recordSessionDelta(
    state,
    session.dateKey,
    session.sessionId,
    { ok: isCorrect ? 1 : 0, tot: 1, sec: elapsed },
    nowMs
  );

  session.outputIndex += 1;
  session.outputAnswered = false;
  session.outputHintLevel = 0;

  if (session.outputIndex >= session.outputTasks.length) {
    session.stage = 'done';
  }
}

export function buildClozeParts(ex, exAns) {
  if (!ex || !exAns) return { before: ex || '', blank: '______', after: '' };
  const idx = ex.toLowerCase().indexOf(exAns.toLowerCase());
  if (idx === -1) return { before: ex, blank: '______', after: '' };
  return {
    before: ex.slice(0, idx),
    matched: ex.slice(idx, idx + exAns.length),
    after: ex.slice(idx + exAns.length),
  };
}

export function buildLetterHint(answer, level = 1) {
  const s = String(answer || '').trim();
  if (!s) return '';
  return s
    .split(/\s+/)
    .map((word) => {
      if (word.length <= 2) return word[0] + '_'.repeat(Math.max(0, word.length - 1));
      const revealCount = level >= 2 ? Math.min(word.length - 1, 2) : 1;
      const tail = word.length >= 5 && level >= 2 ? word[word.length - 1] : '';
      const midLen = word.length - revealCount - tail.length;
      return word.slice(0, revealCount) + ' ' + '_ '.repeat(Math.max(1, midLen)).trim() + (tail ? ' ' + tail : '');
    })
    .join('   ');
}

export function getPreviewLabels(card, settings, nowMs = Date.now()) {
  return previewIntervals(
    card || createCard(nowMs),
    nowMs,
    settings?.requestRetention || 0.9,
    settings?.maxInterval || 365
  );
}
