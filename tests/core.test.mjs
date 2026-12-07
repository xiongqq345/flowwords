import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DAY_MS,
  STATE,
  RATING,
  createCard,
  retrievability,
  nextIntervalDays,
  schedule,
  previewIntervals,
} from '../js/fsrs.js';
import {
  getStudyDateKey,
  makeInitialState,
  recordSessionDelta,
  computeStreak,
  validateBackupJson,
  makeExportPayload,
} from '../js/storage.js';
import { mergeStates, parseSyncKey, formatSyncKey } from '../js/sync.js';
import { buildDailyPlan, createStudySession, markKnownCurrent, submitReviewRating, checkTypedAnswer, buildClozeParts } from '../js/session.js';
import { buildPlacementTest, pickVerificationItems, scorePlacementTest } from '../js/placement.js';

test('FSRS-4.5 interval math & rating monotonicity', () => {
  const t0 = Date.UTC(2026, 0, 1, 10, 0, 0);
  // I(0.9, S) === round(S)
  assert.equal(nextIntervalDays(10, 0.9), 10);
  assert.equal(nextIntervalDays(24.6, 0.9), 25);

  const c0 = createCard(t0);
  const p = previewIntervals(c0, t0, 0.9);
  assert.equal(p[RATING.AGAIN].requeue, true);
  assert.ok(p[RATING.EASY].days > p[RATING.GOOD].days);
  assert.ok(p[RATING.GOOD].days > p[RATING.HARD].days);

  // First Good -> Review after ~4 days
  const r1 = schedule(c0, RATING.GOOD, t0, 0.9);
  assert.equal(r1.card.s, STATE.REVIEW);
  assert.equal(r1.card.r, 1);
  assert.ok(r1.intervalDays >= 3);

  // Reviewing after due increases stability on Good/Easy, decreases on Again
  const t1 = t0 + r1.intervalDays * DAY_MS;
  const rGood = schedule(r1.card, RATING.GOOD, t1, 0.9);
  const rEasy = schedule(r1.card, RATING.EASY, t1, 0.9);
  const rAgain = schedule(r1.card, RATING.AGAIN, t1, 0.9);

  assert.ok(rGood.card.st > r1.card.st);
  assert.ok(rEasy.card.st > rGood.card.st);
  assert.ok(rAgain.card.st < r1.card.st);
  assert.equal(rAgain.card.l, 1);
  assert.equal(rAgain.requeueInSession, true);

  // Retrievability drops over time
  const ret0 = retrievability(r1.card, t0);
  const retLater = retrievability(r1.card, t1 + 10 * DAY_MS);
  assert.ok(ret0 > 0.99);
  assert.ok(retLater < 0.85);
});

test('04:00 AM study day boundary & streak computation', () => {
  // 02:30 AM local on Jan 5 belongs to Jan 4 study day
  const lateNight = new Date(2026, 0, 5, 2, 30, 0).getTime();
  const morning = new Date(2026, 0, 5, 9, 0, 0).getTime();
  assert.equal(getStudyDateKey(lateNight), '2026-01-04');
  assert.equal(getStudyDateKey(morning), '2026-01-05');

  const st = makeInitialState();
  recordSessionDelta(st, '2026-01-03', 's1', { rev: 5, nw: 5, sec: 300 });
  recordSessionDelta(st, '2026-01-04', 's2', { rev: 10, nw: 10, sec: 600 });
  recordSessionDelta(st, '2026-01-05', 's3', { rev: 8, nw: 5, sec: 400 });
  assert.equal(computeStreak(st.daily, '2026-01-05'), 3);
});

test('Sync Key & conflict-free CRDT/LWW merge across two offline devices', () => {
  const key = formatSyncKey('abcdef1234567890abcdef', 'ghp_TestToken123456');
  const parsed = parseSyncKey(key);
  assert.deepEqual(parsed, { gistId: 'abcdef1234567890abcdef', token: 'ghp_TestToken123456' });
  assert.equal(parseSyncKey('bad:key'), null);

  const devA = makeInitialState(1000);
  devA.cards['w:adapt'] = { ...createCard(1000), s: 2, st: 4, r: 1, u: 2000 };
  devA.cards['w:shared'] = { ...createCard(1000), s: 2, st: 6, r: 2, u: 3000 };
  recordSessionDelta(devA, '2026-05-01', 'sess_mac', { rev: 10, nw: 10, sec: 900, ok: 9, tot: 10 }, 2000);

  const devB = makeInitialState(1000);
  devB.cards['w:brief'] = { ...createCard(1000), s: 2, st: 5, r: 1, u: 2500 };
  devB.cards['w:shared'] = { ...createCard(1000), s: 2, st: 12, r: 3, u: 5000 };
  recordSessionDelta(devB, '2026-05-01', 'sess_ios', { rev: 6, nw: 5, sec: 600, ok: 5, tot: 6 }, 5000);

  const merged = mergeStates(devA, devB);
  assert.ok(merged.cards['w:adapt']);
  assert.ok(merged.cards['w:brief']);
  assert.equal(merged.cards['w:shared'].st, 12); // newer timestamp won
  // Both sessions on same day summed without overwriting or double-counting
  assert.equal(merged.daily['2026-05-01'].rev, 16);
  assert.equal(merged.daily['2026-05-01'].nw, 15);
  assert.equal(merged.daily['2026-05-01'].sec, 1500);

  // Backup export/import roundtrip
  const backupStr = JSON.stringify(makeExportPayload(merged));
  const restored = validateBackupJson(backupStr);
  assert.equal(Object.keys(restored.cards).length, 3);
});

test('Daily plan anti-backlog, 4:1 blending, live 斩词 replacement & cloze checks', () => {
  const vocab = [];
  for (let i = 0; i < 40; i++) {
    vocab.push({
      id: `w:word${i}`,
      w: `word${i}`,
      clean: `word${i}`,
      ascii: `word${i}`,
      t: 'w',
      lv: i < 20 ? 1 : 2,
      ord: i,
      pos: 'n.',
      ipa: '/w/',
      cn: `词${i}`,
      col: ['a b', 'c d'],
      ex: `I used word${i} today.`,
      ex_ans: `word${i}`,
      ex_cn: '我用了这个词。',
      tip: '提示',
    });
  }
  for (let i = 0; i < 15; i++) {
    vocab.push({
      id: `p:phrase ${i}`,
      w: `phrase ${i} sth`,
      clean: `phrase ${i}`,
      ascii: `phrase ${i}`,
      t: 'p',
      lv: 1,
      ord: i,
      pos: 'phr.',
      ipa: '',
      cn: `短语${i}`,
      col: ['x y', 'z w'],
      ex: `We need to phrase ${i} right now.`,
      ex_ans: `phrase ${i}`,
      ex_cn: '我们现在需要。',
      tip: '短语提示',
    });
  }

  const now = Date.UTC(2026, 6, 1, 12, 0, 0);
  const st = makeInitialState(now);
  const plan = buildDailyPlan(vocab, st, now);
  assert.equal(plan.plannedNew.length, 15);
  const phraseCount = plan.plannedNew.filter((id) => id.startsWith('p:')).length;
  assert.equal(phraseCount, 3); // 20% of 15

  // Simulate 50 overdue cards -> anti-backlog cuts dailyNew in half
  const stBacklog = makeInitialState(now);
  for (let i = 0; i < 50; i++) {
    stBacklog.cards[`w:word${i % 40}`] = { ...createCard(now - 5 * DAY_MS), s: 2, d: now - 1000, st: 2, lr: now - 3 * DAY_MS };
  }
  // Use 50 unique due cards
  const bigVocab = [...vocab];
  for (let i = 40; i < 80; i++) {
    bigVocab.push({ ...vocab[0], id: `w:word${i}`, w: `word${i}`, clean: `word${i}`, ord: i });
    stBacklog.cards[`w:word${i}`] = { ...createCard(now - 5 * DAY_MS), s: 2, d: now - 1000, st: 2, lr: now - 3 * DAY_MS };
  }
  const bPlan = buildDailyPlan(bigVocab, stBacklog, now);
  assert.ok(bPlan.scaledNewTarget < 15);
  assert.ok(bPlan.backlogNote.length > 0);

  // Live 斩词 replacement in Stage 2
  const vocabById = new Map(vocab.map((x) => [x.id, x]));
  const sess = createStudySession(vocab, st, now);
  assert.equal(sess.stage, 'new');
  const firstId = sess.newQueue[0];
  const rep = markKnownCurrent(sess, st, vocab, vocabById, now);
  assert.equal(st.cards[firstId].k, 1);
  assert.ok(rep.replacement);
  assert.equal(sess.newQueue.length, 15);
  assert.notEqual(sess.newQueue[0], firstId);

  // Cloze & accented typing check
  const accented = { w: 'cliché', clean: 'cliché', ascii: 'cliche' };
  assert.equal(checkTypedAnswer('cliche', accented, 'cliché'), true);
  assert.equal(checkTypedAnswer('CLICHÉ', accented, 'cliché'), true);
  const parts = buildClozeParts('That is an old cliché here.', 'cliché');
  assert.equal(parts.matched, 'cliché');

  // Review requeue on Again
  const stRev = makeInitialState(now);
  stRev.cards['w:word0'] = { ...createCard(now - 3 * DAY_MS), s: 2, d: now - 1000, st: 3, r: 1, lr: now - 3 * DAY_MS };
  const revSess = createStudySession(vocab, stRev, now);
  assert.equal(revSess.stage, 'review');
  submitReviewRating(revSess, stRev, vocabById, RATING.AGAIN, now);
  assert.equal(revSess.stage, 'review'); // requeued in session!
  assert.ok(revSess.reviewQueue.slice(1).includes('w:word0'));
});

test('Placement test scoring handles false alarms & verification accuracy', () => {
  const mockData = {
    bands: ['1-2k', '2-3k', '3-4k', '4-5k', '5-6k', '6-8k', '8-10k', '10-12k'].map((band, bi) => ({
      band,
      words: Array.from({ length: 10 }, (_, j) => ({
        w: `b${bi}_${j}`,
        cn: `意思${bi}_${j}`,
        d: ['错1', '错2', '错3'],
      })),
    })),
    pseudo: ['plintle', 'mensible', 'crattish', 'dromsel', 'skelvish', 'thrandle', 'lorpent', 'snarvel'],
  };

  const checklist = buildPlacementTest(mockData, 100);
  assert.equal(checklist.length, 48);

  const yesReal = new Set(checklist.filter((x) => !x.isPseudo && x.bandIndex <= 3).map((x) => x.id));
  const verify = pickVerificationItems(checklist, yesReal, 6);
  assert.equal(verify.length, 6);

  const cleanScore = scorePlacementTest(
    checklist,
    yesReal,
    verify.map((v) => ({ w: v.w, correct: true }))
  );
  const inflatedWithPseudo = new Set([...yesReal, ...checklist.filter((x) => x.isPseudo).map((x) => x.id)]);
  const penalizedScore = scorePlacementTest(
    checklist,
    inflatedWithPseudo,
    verify.map((v) => ({ w: v.w, correct: false }))
  );
  assert.ok(cleanScore.estimatedVocab > penalizedScore.estimatedVocab);
});
