// Vocabulary-size placement test (LexTALE / Meara checklist style + meaning verification)

const BAND_WIDTHS = {
  '1-2k': 1000,
  '2-3k': 1000,
  '3-4k': 1000,
  '4-5k': 1000,
  '5-6k': 1000,
  '6-8k': 2000,
  '8-10k': 2000,
  '10-12k': 2000,
};

function seededShuffle(arr, seedNum = 1337) {
  const a = [...arr];
  let s = seedNum >>> 0;
  for (let i = a.length - 1; i > 0; i--) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const j = s % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * Sample 5 words from each of 8 frequency bands (40 real) + 8 pseudowords = 48 checklist items.
 */
export function buildPlacementTest(placementData, seed = 2026) {
  const checklist = [];
  const bands = placementData?.bands || [];

  for (let bi = 0; bi < bands.length; bi++) {
    const b = bands[bi];
    const picked = seededShuffle(b.words || [], seed + bi * 31).slice(0, 5);
    for (const item of picked) {
      checklist.push({
        id: `real:${item.w}`,
        w: item.w,
        cn: item.cn,
        d: item.d || [],
        band: b.band,
        bandIndex: bi,
        isPseudo: false,
      });
    }
  }

  const pseudos = seededShuffle(placementData?.pseudo || [], seed + 999).slice(0, 8);
  for (const pw of pseudos) {
    checklist.push({
      id: `pseudo:${pw}`,
      w: pw,
      cn: '',
      d: [],
      band: 'pseudo',
      bandIndex: -1,
      isPseudo: true,
    });
  }

  return seededShuffle(checklist, seed + 7);
}

/**
 * Pick up to 6 words the user marked "认识" (biasing toward higher bands)
 * for quick 4-choice Chinese meaning verification.
 */
export function pickVerificationItems(checklist, yesIdSet, count = 6, seed = 42) {
  const knownReal = checklist.filter((item) => !item.isPseudo && yesIdSet.has(item.id));
  if (!knownReal.length) return [];

  // Sort highest band first, keep a mix so we test ceiling + mid
  const sorted = [...knownReal].sort((a, b) => b.bandIndex - a.bandIndex);
  const picked = sorted.slice(0, count);

  return picked.map((item, idx) => {
    const options = seededShuffle([item.cn, ...(item.d || []).slice(0, 3)], seed + idx * 17);
    return {
      ...item,
      options,
      answer: item.cn,
    };
  });
}

/**
 * Estimate receptive vocabulary size with false-alarm & meaning-check calibration.
 */
export function scorePlacementTest(checklist, yesIdSet, verifyResults = []) {
  const bandTotals = {};
  const bandHits = {};
  let pseudoTotal = 0;
  let pseudoYes = 0;

  for (const item of checklist) {
    if (item.isPseudo) {
      pseudoTotal += 1;
      if (yesIdSet.has(item.id)) pseudoYes += 1;
    } else {
      bandTotals[item.band] = (bandTotals[item.band] || 0) + 1;
      if (yesIdSet.has(item.id)) {
        bandHits[item.band] = (bandHits[item.band] || 0) + 1;
      }
    }
  }

  let rawVocab = 1000; // baseline top-1000 everyday words
  for (const [band, width] of Object.entries(BAND_WIDTHS)) {
    const tot = bandTotals[band] || 1;
    const hit = bandHits[band] || 0;
    rawVocab += (hit / tot) * width;
  }

  const falseAlarmRate = pseudoTotal ? pseudoYes / pseudoTotal : 0;
  const verifyTotal = verifyResults.length;
  const verifyCorrect = verifyResults.filter((v) => v.correct).length;
  const verifyAcc = verifyTotal > 0 ? verifyCorrect / verifyTotal : 1;

  const penaltyFactor = (1 - 0.55 * falseAlarmRate) * (0.45 + 0.55 * verifyAcc);
  const estimatedVocab = Math.max(1200, Math.min(11500, Math.round((rawVocab * penaltyFactor) / 50) * 50));

  let levelLabel = '四级起步';
  let ieltsHint = '当前约雅思 5.0 词汇基础，建议从 Lv1 高频实用词开始稳步积累';
  let recommendSkipLv1 = false;

  if (estimatedVocab >= 6500) {
    levelLabel = '雅思 7+ 词汇基础';
    ieltsHint = '基础非常扎实，可优先主攻 Lv2–Lv3 地道词块与口语表达（可在设置开启跳过 Lv1）';
    recommendSkipLv1 = true;
  } else if (estimatedVocab >= 4800) {
    levelLabel = '六级 / 雅思 6–6.5';
    ieltsHint = '已具备四六级核心底子，建议保留全部高频或从 Lv2 起步，重点练短语和主动输出';
    recommendSkipLv1 = true;
  } else if (estimatedVocab >= 3200) {
    levelLabel = '四级水平';
    ieltsHint = '正处于四级向日常流畅沟通（雅思 7–8）跃迁的最佳起点，建议全量循序学习';
    recommendSkipLv1 = false;
  }

  return {
    estimatedVocab,
    falseAlarmRate: Number(falseAlarmRate.toFixed(2)),
    verifyCorrect,
    verifyTotal,
    verifyAcc: Number(verifyAcc.toFixed(2)),
    levelLabel,
    ieltsHint,
    recommendSkipLv1,
  };
}
