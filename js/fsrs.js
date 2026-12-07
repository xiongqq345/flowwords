// FSRS-4.5 Spaced Repetition Scheduler (zero DOM dependencies)

export const DAY_MS = 86_400_000;
export const DECAY = -0.5;
export const FACTOR = 19 / 81;

// Default FSRS-4.5 17-parameter vector
export const W = [
  0.4872, 1.4003, 3.7145, 13.8206,
  5.1618, 1.2298, 0.8975, 0.031,
  1.6474, 0.1367, 1.0461, 2.1072,
  0.0793, 0.3246, 1.587, 0.2272,
  2.8755,
];

export const STATE = {
  NEW: 0,
  LEARNING: 1,
  REVIEW: 2,
  RELEARNING: 3,
};

export const RATING = {
  AGAIN: 1,
  HARD: 2,
  GOOD: 3,
  EASY: 4,
};

function clamp(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

export function createCard(nowMs = 0) {
  return {
    s: STATE.NEW,
    d: 0,
    st: 0,
    df: 5,
    r: 0,
    l: 0,
    lr: 0,
    k: 0,
    sr: 0,
    u: nowMs,
  };
}

export function forgettingCurve(elapsedDays, stability) {
  if (!stability || stability <= 0) return 0;
  return Math.pow(1 + (FACTOR * Math.max(0, elapsedDays)) / stability, DECAY);
}

export function retrievability(card, nowMs = Date.now()) {
  if (!card || card.s === STATE.NEW || !card.st || !card.lr) return 0;
  const elapsedDays = Math.max(0, (nowMs - card.lr) / DAY_MS);
  return forgettingCurve(elapsedDays, card.st);
}

export function nextIntervalDays(stability, requestRetention = 0.9, maxInterval = 365) {
  const raw = (stability / FACTOR) * (Math.pow(requestRetention, 1 / DECAY) - 1);
  return clamp(Math.round(raw), 1, maxInterval);
}

function initStability(rating) {
  return Math.max(0.1, W[rating - 1]);
}

function initDifficulty(rating) {
  return clamp(W[4] - W[5] * (rating - 3), 1, 10);
}

function nextDifficulty(d, rating) {
  const next = d - W[6] * (rating - 3);
  const reverted = W[7] * W[4] + (1 - W[7]) * next;
  return clamp(reverted, 1, 10);
}

function nextRecallStability(d, s, r, rating) {
  const hardPenalty = rating === RATING.HARD ? W[15] : 1;
  const easyBonus = rating === RATING.EASY ? W[16] : 1;
  const growth =
    Math.exp(W[8]) *
    (11 - d) *
    Math.pow(s, -W[9]) *
    (Math.exp(W[10] * (1 - r)) - 1) *
    hardPenalty *
    easyBonus +
    1;
  return Math.max(0.1, s * growth);
}

function nextForgetStability(d, s, r) {
  const post =
    W[11] *
    Math.pow(d, -W[12]) *
    (Math.pow(s + 1, W[13]) - 1) *
    Math.exp(W[14] * (1 - r));
  return clamp(post, 0.2, s);
}

/**
 * Compute updated FSRS card state for rating in {1, 2, 3, 4}.
 * Returns { card, intervalDays, requeueInSession }.
 */
export function schedule(
  prevCard,
  rating,
  nowMs = Date.now(),
  requestRetention = 0.9,
  maxInterval = 365
) {
  const prev = prevCard ? { ...prevCard } : createCard(nowMs);
  const g = clamp(Math.round(rating), 1, 4);
  let newSt;
  let newDf;
  let newState;
  let lapses = prev.l || 0;
  let intervalDays = 1;
  let requeueInSession = false;

  if (prev.s === STATE.NEW || !prev.st) {
    newSt = initStability(g);
    newDf = initDifficulty(g);
    if (g === RATING.AGAIN) {
      newState = STATE.LEARNING;
      requeueInSession = true;
      intervalDays = 1;
    } else if (g === RATING.HARD) {
      newState = STATE.LEARNING;
      intervalDays = nextIntervalDays(newSt, requestRetention, maxInterval);
    } else {
      newState = STATE.REVIEW;
      intervalDays = nextIntervalDays(newSt, requestRetention, maxInterval);
    }
  } else {
    const elapsedDays = prev.lr ? Math.max(0, (nowMs - prev.lr) / DAY_MS) : 0;
    const r = forgettingCurve(elapsedDays, prev.st);
    newDf = nextDifficulty(prev.df || 5, g);

    if (g === RATING.AGAIN) {
      newSt = nextForgetStability(prev.df || 5, prev.st, r);
      lapses += 1;
      newState = STATE.RELEARNING;
      requeueInSession = true;
      intervalDays = 1;
    } else {
      if (elapsedDays < 0.25) {
        // Same-day extra review: gentle adjustment without exploding long-term stability
        const mult = g === RATING.HARD ? 1.0 : g === RATING.GOOD ? 1.12 : 1.3;
        newSt = Math.max(prev.st, prev.st * mult);
      } else {
        newSt = nextRecallStability(prev.df || 5, prev.st, r, g);
      }
      newState = STATE.REVIEW;
      const hardDays = nextIntervalDays(
        elapsedDays < 0.25 ? prev.st : nextRecallStability(prev.df || 5, prev.st, r, RATING.HARD),
        requestRetention,
        maxInterval
      );
      const goodDays = nextIntervalDays(
        elapsedDays < 0.25 ? prev.st * 1.12 : nextRecallStability(prev.df || 5, prev.st, r, RATING.GOOD),
        requestRetention,
        maxInterval
      );
      intervalDays = nextIntervalDays(newSt, requestRetention, maxInterval);
      if (g === RATING.GOOD && intervalDays <= hardDays && hardDays < maxInterval) {
        intervalDays = Math.min(maxInterval, Math.max(intervalDays, hardDays + 1));
      } else if (g === RATING.EASY) {
        intervalDays = Math.min(maxInterval, Math.max(intervalDays, goodDays + 1));
      }
    }
  }

  const nextCard = {
    s: newState,
    d: nowMs + intervalDays * DAY_MS,
    st: Number(newSt.toFixed(4)),
    df: Number(newDf.toFixed(4)),
    r: (prev.r || 0) + 1,
    l: lapses,
    lr: nowMs,
    k: prev.k || 0,
    sr: prev.sr || 0,
    u: nowMs,
  };

  return { card: nextCard, intervalDays, requeueInSession };
}

export function formatIntervalLabel(days, requeue = false) {
  if (requeue) return '本轮重现';
  if (days < 30) return `${days}天`;
  if (days < 365) {
    const m = Math.round((days / 30) * 10) / 10;
    return `${Number.isInteger(m) ? m : m}个月`;
  }
  const y = Math.round((days / 365) * 10) / 10;
  return `${y}年`;
}

export function previewIntervals(
  card,
  nowMs = Date.now(),
  requestRetention = 0.9,
  maxInterval = 365
) {
  const out = {};
  for (const r of [RATING.AGAIN, RATING.HARD, RATING.GOOD, RATING.EASY]) {
    const res = schedule(card, r, nowMs, requestRetention, maxInterval);
    out[r] = {
      days: res.intervalDays,
      requeue: res.requeueInSession,
      label: formatIntervalLabel(res.intervalDays, res.requeueInSession),
    };
  }
  return out;
}
