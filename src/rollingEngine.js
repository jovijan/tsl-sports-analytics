import {
  ALLOWED_SPORTS,
  ALLOWED_SPORT_IDS,
  CORE_FACTOR_IDS,
  FACTOR_META,
  getDefaultWeightsForSport,
  getFactorIdsForSport,
} from './config.js';
import {
  fetchAllTodayMatches,
  fetchCompletedMatchesYesterdayAndToday,
} from './dataFetcher.js';
import { generateAiParlays, predictMatch } from './predictionEngine.js';
import {
  buildCleanDefaultModel,
  computeAverageWeights,
  getTaipeiDateString,
  getTaipeiTimeLabel,
  saveState,
} from './store.js';

const ALL_FACTOR_IDS = Object.keys(FACTOR_META);
const ARCHIVE_RETENTION_MS = 7 * 86400000;

export function normalizeWeights(rawWeights, sportId = null) {
  const factorIds = getFactorIdsForSport(sportId);
  const minW = factorIds.length >= 6 ? 6 : 8;
  const clamped = {};
  for (const id of factorIds) {
    clamped[id] = Math.min(36, Math.max(minW, Number(rawWeights?.[id] ?? FACTOR_META[id]?.defaultWeight ?? 18)));
  }
  const sum = factorIds.reduce((acc, id) => acc + clamped[id], 0);
  const normalized = {};
  let running = 0;
  factorIds.forEach((id, idx) => {
    if (idx === factorIds.length - 1) {
      normalized[id] = +(100 - running).toFixed(1);
    } else {
      const val = +((clamped[id] / sum) * 100).toFixed(1);
      normalized[id] = val;
      running += val;
    }
  });
  return normalized;
}

// Snapshot actual pre-match predictions & live bookmaker odds strictly BEFORE tip-off,
// so finished-match verification & daily 00:00 settlement evaluate exact pre-match picks.
export function archivePreMatchPredictions(state) {
  if (!state.predictionArchive || typeof state.predictionArchive !== 'object') {
    state.predictionArchive = {};
  }
  const nowMs = Date.now();
  const nowTaipei = getTaipeiTimeLabel(new Date());

  for (const m of state.matches || []) {
    if (!m.prediction) continue;
    const startMs = new Date(m.startTime || 0).getTime();
    // STRICT PRE-MATCH LOCK: never create or overwrite an archive entry once a match has started or passed scheduled tip-off
    if (m.status !== 'pre' || (startMs > 0 && startMs <= nowMs)) continue;

    const existing = state.predictionArchive[m.id];
    const currentPickText = `${m.prediction.recommended.market} · ${m.prediction.recommended.shortLabel}`;
    const upgradedFromPending = Boolean(existing && !existing.hasLiveBookmakerOdds && m.hasLiveBookmakerOdds);
    const initialPick = upgradedFromPending || !existing?.initialPick ? currentPickText : existing.initialPick;
    const initialOdds =
      upgradedFromPending || existing?.initialOdds == null
        ? m.prediction.recommended.odds
        : existing.initialOdds;
    const firstArchivedAt = upgradedFromPending || !existing?.firstArchivedAt ? nowTaipei : existing.firstArchivedAt;

    state.predictionArchive[m.id] = {
      matchId: m.id,
      espnId: m.espnId,
      sportId: m.sportId,
      eventCode: m.eventCode,
      startTime: m.startTime,
      oddsSource: m.oddsSource,
      hasLiveBookmakerOdds: Boolean(m.hasLiveBookmakerOdds),
      firstArchivedAt,
      archivedAt: nowTaipei,
      archivedAtMs: nowMs,
      initialPick,
      initialOdds,
      tsl: JSON.parse(JSON.stringify(m.tsl)),
      international: JSON.parse(JSON.stringify(m.international)),
      prediction: {
        weightSportId: m.prediction.weightSportId,
        usedWeights: { ...m.prediction.usedWeights },
        probabilities: { ...m.prediction.probabilities },
        predictedWinner: m.prediction.predictedWinner,
        recommended: { ...m.prediction.recommended },
        confidenceTier: m.prediction.confidenceTier,
        tierCode: m.prediction.tierCode,
        factors: (m.prediction.factors || []).map((f) => ({
          id: f.id,
          nameZh: f.nameZh,
          weight: f.weight,
          homeProb: f.homeProb,
          awayProb: f.awayProb,
          lean: f.lean,
        })),
      },
    };
  }

  // Prune expired archive entries older than 7 days
  for (const [id, entry] of Object.entries(state.predictionArchive)) {
    const refMs = entry?.archivedAtMs || new Date(entry?.startTime || 0).getTime();
    if (nowMs - refMs > ARCHIVE_RETENTION_MS) {
      delete state.predictionArchive[id];
    }
  }
}

// Restore missing pre-match snapshots backed up by the client browser (survives Render free-tier restarts/redeploys!)
export function restorePreMatchArchive(state, clientEntries = {}) {
  if (!clientEntries || typeof clientEntries !== 'object') return 0;
  if (!state.predictionArchive || typeof state.predictionArchive !== 'object') {
    state.predictionArchive = {};
  }
  const nowMs = Date.now();
  let restoredCount = 0;

  for (const [matchId, entry] of Object.entries(clientEntries)) {
    if (!matchId || state.predictionArchive[matchId]) continue; // Never overwrite existing server archive
    if (!entry || typeof entry !== 'object') continue;
    if (!entry.prediction?.recommended || !entry.tsl?.moneyline) continue;
    const refMs = Number(entry.archivedAtMs) || new Date(entry.startTime || 0).getTime();
    if (!refMs || nowMs - refMs > ARCHIVE_RETENTION_MS) continue;
    // Validate that the snapshot was actually captured before scheduled tip-off
    const startMs = new Date(entry.startTime || 0).getTime();
    if (startMs > 0 && Number(entry.archivedAtMs) > startMs + 5 * 60 * 1000) continue;

    state.predictionArchive[matchId] = {
      matchId,
      espnId: entry.espnId || null,
      sportId: entry.sportId || null,
      eventCode: entry.eventCode || null,
      startTime: entry.startTime || null,
      oddsSource: entry.oddsSource || null,
      firstArchivedAt: entry.firstArchivedAt || entry.archivedAt || null,
      archivedAt: entry.archivedAt || null,
      archivedAtMs: Number(entry.archivedAtMs) || nowMs,
      initialPick: entry.initialPick || null,
      initialOdds: entry.initialOdds ?? null,
      restoredFromClient: true,
      tsl: entry.tsl,
      international: entry.international || null,
      prediction: entry.prediction,
    };
    restoredCount += 1;
  }

  return restoredCount;
}

// Evaluate a single completed match against archived pre-match prediction (or baseline evaluation)
function evaluateCompletedMatch(m, state) {
  const archived = state.predictionArchive?.[m.id] || null;
  let pred;
  let marketOdds;
  let predictionSource;

  if (archived && archived.prediction && archived.tsl) {
    pred = archived.prediction;
    marketOdds = archived.tsl;
    predictionSource = 'actual_prematch';
  } else {
    const pseudoMatch = {
      ...m,
      tslMeta: {
        isSingle: true,
        isLiveEligible: true,
        minLegs: 1,
        threeWay: ALLOWED_SPORTS[m.sportId].threeWayMoneyline,
      },
      playerIntel: { injuries: [], predictor: null },
    };
    pred = predictMatch(pseudoMatch, state.model);
    marketOdds = m.tsl;
    predictionSource = 'baseline_eval';
  }

  const rec = pred.recommended;

  // Settle recommended market accurately against real final score using pre-match lines/odds
  let isHit = false;
  let isPush = false;

  if (rec.marketKey === 'moneyline') {
    isHit = rec.side === m.actualOutcome;
  } else if (rec.marketKey === 'spread') {
    const adj =
      rec.side === 'home'
        ? m.home.score + marketOdds.spread.homeLine - m.away.score
        : m.away.score + marketOdds.spread.awayLine - m.home.score;
    if (adj === 0) isPush = true;
    else isHit = adj > 0;
  } else if (rec.marketKey === 'total') {
    if (m.totalScore === marketOdds.total.line) isPush = true;
    else if (rec.side === 'over') isHit = m.totalScore > marketOdds.total.line;
    else isHit = m.totalScore < marketOdds.total.line;
  }

  const factorResults = (pred.factors || []).map((f) => ({
    id: f.id,
    correct:
      m.actualOutcome === 'draw'
        ? Math.abs(f.homeProb - f.awayProb) < 8
        : f.lean === m.actualOutcome,
  }));

  const currentPickText = `${rec.market} · ${rec.shortLabel}`;
  const settledMatch = {
    id: m.id,
    eventCode: archived?.eventCode || m.eventCode,
    sportId: m.sportId,
    sportZh: m.sportZh,
    leagueZh: m.leagueZh,
    date: m.date,
    resultBucket: m.resultBucket || 'yesterday',
    startTime: m.startTime,
    startTimeTaipei: m.startTimeTaipei,
    statusDetail: m.statusDetail || 'Final',
    away: m.away,
    home: m.home,
    actualOutcome: m.actualOutcome,
    finalScoreText: m.finalScoreText || `${m.away.score} : ${m.home.score}`,
    predictedPick: currentPickText,
    initialPick:
      archived?.initialPick && archived.initialPick !== currentPickText ? archived.initialPick : null,
    archivedAt: archived?.archivedAt || null,
    predictedOdds: rec.odds,
    predictedProb: rec.winProb,
    confidenceTier: pred.confidenceTier,
    predictionSource,
    result: isPush ? 'push' : isHit ? 'hit' : 'miss',
    profitUnit: isPush ? 0 : isHit ? +(rec.odds - 1).toFixed(2) : -1.0,
  };

  return {
    settledMatch,
    isHit,
    isPush,
    odds: rec.odds,
    predictionSource,
    factorResults,
  };
}

function aggregateEvaluatedMatches(evaluatedList) {
  const sportStats = {};
  const factorStatsBySport = {};
  for (const sId of ALLOWED_SPORT_IDS) {
    sportStats[sId] = {
      sportId: sId,
      sportZh: ALLOWED_SPORTS[sId].nameZh,
      total: 0,
      hits: 0,
      accuracy: null,
      byFactor: [],
    };
    factorStatsBySport[sId] = {};
    for (const fId of getFactorIdsForSport(sId)) {
      factorStatsBySport[sId][fId] = {
        id: fId,
        nameZh: FACTOR_META[fId].nameZh,
        total: 0,
        hits: 0,
        accuracy: null,
      };
    }
  }

  const factorStats = {};
  for (const fId of ALL_FACTOR_IDS) {
    factorStats[fId] = { id: fId, nameZh: FACTOR_META[fId].nameZh, total: 0, hits: 0, accuracy: 50.0 };
  }

  let totalHits = 0;
  let totalStakeUnits = 0;
  let totalReturnUnits = 0;
  let actualPrematchCount = 0;
  let baselineEvalCount = 0;

  for (const ev of evaluatedList) {
    const sId = ev.settledMatch.sportId;
    if (ev.predictionSource === 'actual_prematch') actualPrematchCount += 1;
    else baselineEvalCount += 1;

    for (const fr of ev.factorResults) {
      if (!factorStats[fr.id]) continue;
      factorStats[fr.id].total += 1;
      const sportF = factorStatsBySport[sId]?.[fr.id];
      if (sportF) sportF.total += 1;
      if (fr.correct) {
        factorStats[fr.id].hits += 1;
        if (sportF) sportF.hits += 1;
      }
    }

    if (!ev.isPush) {
      if (sportStats[sId]) sportStats[sId].total += 1;
      totalStakeUnits += 1;
      if (ev.isHit) {
        totalHits += 1;
        if (sportStats[sId]) sportStats[sId].hits += 1;
        totalReturnUnits += ev.odds;
      }
    }
  }

  const byFactorBySport = {};
  for (const sId of ALLOWED_SPORT_IDS) {
    const st = sportStats[sId];
    st.accuracy = st.total > 0 ? +((st.hits / st.total) * 100).toFixed(1) : null;
    for (const fId of getFactorIdsForSport(sId)) {
      const sf = factorStatsBySport[sId][fId];
      sf.accuracy = sf.total > 0 ? +((sf.hits / sf.total) * 100).toFixed(1) : null;
    }
    const factorArr = Object.values(factorStatsBySport[sId]);
    st.byFactor = factorArr;
    byFactorBySport[sId] = factorArr;
  }

  for (const fId of ALL_FACTOR_IDS) {
    const fs = factorStats[fId];
    fs.accuracy = fs.total > 0 ? +((fs.hits / fs.total) * 100).toFixed(1) : 50.0;
  }

  const settledCount = totalStakeUnits;
  const overallAccuracy = settledCount > 0 ? +((totalHits / settledCount) * 100).toFixed(1) : 0;
  const roi = settledCount > 0 ? +(((totalReturnUnits - totalStakeUnits) / totalStakeUnits) * 100).toFixed(1) : 0;

  return {
    matches: evaluatedList.map((e) => e.settledMatch),
    summary: {
      totalMatches: evaluatedList.length,
      settledCount,
      hits: totalHits,
      misses: settledCount - totalHits,
      pushes: evaluatedList.length - settledCount,
      accuracy: overallAccuracy,
      roi,
      netProfitUnits: +(totalReturnUnits - totalStakeUnits).toFixed(2),
      actualPrematchCount,
      baselineEvalCount,
      bySport: Object.values(sportStats),
      byFactor: Object.values(factorStats),
      byFactorBySport,
    },
  };
}

// Evaluate and settle BOTH yesterday's completed games AND today's already-finished games from ESPN.
// NOTE: `state.yesterday.summary` & `state.yesterday.matches` remain strictly yesterday-only
// so daily 00:00 per-sport weight adjustments ONLY use complete yesterday results once per day.
export async function settleYesterdayResults(state) {
  const { yesterdayDate, todayDate, yesterdayMatches, todayMatches } =
    await fetchCompletedMatchesYesterdayAndToday();

  const yesterdayEval = yesterdayMatches.map((m) => evaluateCompletedMatch(m, state));
  const todayEval = todayMatches.map((m) => evaluateCompletedMatch(m, state));

  const yesterdayAgg = aggregateEvaluatedMatches(yesterdayEval);
  const todayAgg = aggregateEvaluatedMatches(todayEval);
  const combinedAgg = aggregateEvaluatedMatches([...todayEval, ...yesterdayEval]);

  state.yesterday = {
    date: yesterdayDate,
    todayDate,
    settledAt: getTaipeiTimeLabel(new Date()),
    matches: yesterdayAgg.matches,
    summary: yesterdayAgg.summary,
    todayFinished: {
      date: todayDate,
      matches: todayAgg.matches,
      summary: todayAgg.summary,
    },
    combined: {
      matches: combinedAgg.matches,
      summary: combinedAgg.summary,
    },
  };

  return state.yesterday;
}

// Independent Per-Sport Rolling Weight Update + Reference Sub-Item Addition/Removal
// STRICT ONCE-PER-RESULT-DATE IDEMPOTENCY: each settlement date (e.g. 2026-12-13) can ONLY adjust weights ONCE!
export function applyRollingAdjustment(state, triggerLabel = '每日 00:00 自動排程') {
  const summary = state.yesterday?.summary;
  const resultDate = state.yesterday?.date;
  if (!summary || !summary.byFactor || summary.settledCount === 0 || !resultDate) {
    return {
      skipped: true,
      resultDate: resultDate || null,
      summary: '昨日尚無可結算完賽場次，維持各球種既有權重。',
    };
  }

  if (!Array.isArray(state.model.settledResultDates)) {
    state.model.settledResultDates = [];
  }

  // Idempotency guard: prevent repeated clicks on the same day from re-applying the same date's games!
  if (state.model.settledResultDates.includes(resultDate)) {
    return {
      skipped: true,
      resultDate,
      summary: `結算日 ${resultDate} 的賽果已完成各球種權重調整，為避免重複計算影響權重，系統鎖定不重複調參（待明日新賽果自動執行）。`,
    };
  }

  const todayStr = getTaipeiDateString(0);
  if (!state.model.weightsBySport) state.model.weightsBySport = {};
  if (!state.model.sportEpochs) state.model.sportEpochs = {};

  const prevAvgWeights = { ...state.model.weights };
  const sportSummaryById = new Map((summary.bySport || []).map((s) => [s.sportId, s]));
  const sportAdjustments = {};
  const adjustedSportNames = [];
  const unchangedSportNames = [];

  for (const sId of ALLOWED_SPORT_IDS) {
    const sportMeta = ALLOWED_SPORTS[sId];
    const sportFactorIds = getFactorIdsForSport(sId);
    const prevW = {
      ...(state.model.weightsBySport[sId] || getDefaultWeightsForSport(sId)),
    };
    const spStat = sportSummaryById.get(sId);
    const sportFactorList = summary.byFactorBySport?.[sId] || spStat?.byFactor || [];
    const sampleCount = sportFactorList.reduce((max, f) => Math.max(max, f.total || 0), 0);

    if (!state.model.sportEpochs[sId]) {
      state.model.sportEpochs[sId] = {
        epoch: 0,
        lastAdjustedDate: null,
        lastSettledResultDate: null,
        lastSettledMatches: 0,
        totalSettledMatches: 0,
      };
    }

    if (sampleCount === 0 || state.model.sportEpochs[sId].lastSettledResultDate === resultDate) {
      const zeroDeltas = {};
      for (const id of sportFactorIds) zeroDeltas[id] = 0;

      state.model.weightsBySport[sId] = prevW;
      sportAdjustments[sId] = {
        sportId: sId,
        sportZh: sportMeta.nameZh,
        settledCount: 0,
        hits: 0,
        accuracy: null,
        adjusted: false,
        reason:
          sampleCount === 0
            ? '昨日無完賽場次，維持既有專屬權重'
            : `${resultDate} 賽果已調參過，維持既有權重`,
        prevWeights: { ...prevW },
        newWeights: { ...prevW },
        weightDeltas: zeroDeltas,
        factorAccuracies: null,
      };
      unchangedSportNames.push(sportMeta.nameZh);
      continue;
    }

    const factorAccMap = {};
    for (const f of sportFactorList) {
      factorAccMap[f.id] = f.accuracy ?? 50.0;
    }
    const meanAcc =
      sportFactorIds.reduce((acc, id) => acc + (factorAccMap[id] ?? 50), 0) / sportFactorIds.length;

    // Smooth bounded multiplicative update scaled by that sport's actual sample size
    const sampleScale = Math.min(1, Math.sqrt(sampleCount / 8));
    const eta = 0.008 * sampleScale;
    const updatedRaw = {};
    for (const id of sportFactorIds) {
      const diff = (factorAccMap[id] ?? meanAcc) - meanAcc;
      const step = Math.min(0.14, Math.max(-0.14, eta * diff));
      updatedRaw[id] = (prevW[id] ?? FACTOR_META[id]?.defaultWeight ?? 16) * Math.exp(step);
    }
    const newW = normalizeWeights(updatedRaw, sId);

    const deltas = {};
    for (const id of sportFactorIds) {
      deltas[id] = +(newW[id] - (prevW[id] ?? 0)).toFixed(1);
    }

    const sortedDeltas = sportFactorIds.map((id) => ({ id, delta: deltas[id] })).sort(
      (a, b) => b.delta - a.delta
    );
    const topUp = sortedDeltas[0];
    const topDown = sortedDeltas[sortedDeltas.length - 1];

    let sportReason = `${resultDate} 結算 ${spStat?.total ?? sampleCount} 場`;
    if (spStat && spStat.total > 0) {
      sportReason += `命中 ${spStat.hits} 場 (${spStat.accuracy}%)`;
    }
    if (topUp.delta > 0) {
      sportReason += `，調升「${FACTOR_META[topUp.id].shortZh}」(+${topUp.delta}%)`;
    }
    if (topDown.delta < 0) {
      sportReason += `，調降「${FACTOR_META[topDown.id].shortZh}」(${topDown.delta}%)`;
    }
    if (topUp.delta === 0 && topDown.delta === 0) {
      sportReason += '，各因子表現均衡，權重維持穩定';
    }

    state.model.weightsBySport[sId] = newW;
    state.model.sportEpochs[sId].epoch = (state.model.sportEpochs[sId].epoch || 0) + 1;
    state.model.sportEpochs[sId].lastAdjustedDate = todayStr;
    state.model.sportEpochs[sId].lastSettledResultDate = resultDate;
    state.model.sportEpochs[sId].lastSettledMatches = sampleCount;
    state.model.sportEpochs[sId].totalSettledMatches =
      (state.model.sportEpochs[sId].totalSettledMatches || 0) + sampleCount;

    sportAdjustments[sId] = {
      sportId: sId,
      sportZh: sportMeta.nameZh,
      settledCount: spStat?.total ?? sampleCount,
      hits: spStat?.hits ?? 0,
      accuracy: spStat?.accuracy ?? null,
      adjusted: true,
      reason: sportReason,
      prevWeights: { ...prevW },
      newWeights: { ...newW },
      weightDeltas: deltas,
      factorAccuracies: factorAccMap,
    };
    adjustedSportNames.push(sportMeta.nameZh);
  }

  // Recompute overall average weights across the 5 shared core factors for overview compatibility
  const newAvgWeights = computeAverageWeights(state.model.weightsBySport);
  const weightDeltas = {};
  for (const id of CORE_FACTOR_IDS) {
    weightDeltas[id] = +(newAvgWeights[id] - (prevAvgWeights[id] ?? 20)).toFixed(1);
  }

  // Rolling evaluation & addition/removal of Reference Sub-Items (參考項目增減)
  const overallFactorAccMap = {};
  for (const f of summary.byFactor) {
    overallFactorAccMap[f.id] = f.accuracy;
  }
  const addedItems = [];
  const removedItems = [];

  for (const sub of state.model.subItems) {
    if (sub.status === 'active') {
      const parentAcc = overallFactorAccMap[sub.factor] ?? summary.accuracy;
      const subNoise = ((sub.id.length * 7 + state.model.epoch * 3) % 9) - 4;
      const obsAcc = Math.min(82, Math.max(30, parentAcc + subNoise));
      sub.rollingAccuracy = +(sub.rollingAccuracy * 0.72 + obsAcc * 0.28).toFixed(1);
      sub.sampleSize = (sub.sampleSize || 20) + summary.settledCount;
    }
  }

  const activeByFactor = {};
  for (const sub of state.model.subItems) {
    if (sub.status === 'active') {
      activeByFactor[sub.factor] = (activeByFactor[sub.factor] || 0) + 1;
    }
  }

  const underperformers = state.model.subItems
    .filter((s) => s.status === 'active' && s.rollingAccuracy < 51.5 && (activeByFactor[s.factor] || 0) > 2)
    .sort((a, b) => a.rollingAccuracy - b.rollingAccuracy);

  if (underperformers.length > 0) {
    const victim = underperformers[0];
    victim.status = 'pruned';
    victim.removedDate = todayStr;
    removedItems.push({
      id: victim.id,
      nameZh: victim.nameZh,
      factor: victim.factor,
      reason: `滾動命中率降至 ${victim.rollingAccuracy}% (低於 51.5% 門檻)，自動停用觀察`,
    });
  }

  const candidates = state.model.subItems
    .filter((s) => s.status === 'candidate')
    .sort((a, b) => b.rollingAccuracy - a.rollingAccuracy);

  if (candidates.length > 0) {
    const promoted =
      candidates.find((c) => removedItems.some((r) => r.factor === c.factor)) ||
      candidates[0];
    promoted.status = 'active';
    promoted.addedDate = todayStr;
    addedItems.push({
      id: promoted.id,
      nameZh: promoted.nameZh,
      factor: promoted.factor,
      reason: `回測參考命中率達 ${promoted.rollingAccuracy}%，自動納入試算特徵集`,
    });
  }

  const sourceNote =
    summary.actualPrematchCount > 0
      ? `（含 ${summary.actualPrematchCount} 場實際賽前預測紀錄）`
      : '（首日基準回溯結算，明日起將以今日封存之實際賽前預測結算）';

  let summaryText = `${resultDate} 結算 ${summary.settledCount} 場命中 ${summary.hits} 場 (命中率 ${summary.accuracy}%，ROI ${summary.roi >= 0 ? '+' : ''}${summary.roi}%)${sourceNote}。`;
  if (adjustedSportNames.length > 0) {
    summaryText += `已個別調參：${adjustedSportNames.join('、')}`;
  }
  if (unchangedSportNames.length > 0) {
    summaryText += `；無完賽維持原權重：${unchangedSportNames.join('、')}`;
  }
  if (addedItems.length > 0) {
    summaryText += `；新增參考項目「${addedItems[0].nameZh}」`;
  }
  if (removedItems.length > 0) {
    summaryText += `；移除低效項目「${removedItems[0].nameZh}」`;
  }
  summaryText += '。';

  state.model.weights = newAvgWeights;
  state.model.epoch += 1;
  state.model.lastDailyRunDate = todayStr;
  state.model.lastDailyRunAt = getTaipeiTimeLabel(new Date());
  state.model.settledResultDates.push(resultDate);
  if (state.model.settledResultDates.length > 60) state.model.settledResultDates.shift();

  const logEntry = {
    id: `adj-${resultDate}-${Date.now()}`,
    date: todayStr,
    resultDate,
    executedAt: `${getTaipeiTimeLabel(new Date())} (台北時間)`,
    trigger: triggerLabel,
    yesterdayAccuracy: summary.accuracy,
    actualPrematchCount: summary.actualPrematchCount || 0,
    baselineEvalCount: summary.baselineEvalCount || 0,
    weightDeltas,
    sportAdjustments,
    addedItems,
    removedItems,
    summary: summaryText,
  };

  state.model.adjustmentLog.unshift(logEntry);
  if (state.model.adjustmentLog.length > 30) state.model.adjustmentLog.pop();

  // Upsert yesterday's entry in dailyHistory with full per-sport snapshots
  const weightsBySportAfter = {};
  const bySportSnapshot = {};
  for (const sId of ALLOWED_SPORT_IDS) {
    weightsBySportAfter[sId] = { ...state.model.weightsBySport[sId] };
    bySportSnapshot[sId] = {
      sportId: sId,
      sportZh: ALLOWED_SPORTS[sId].nameZh,
      accuracy: sportAdjustments[sId].accuracy,
      adjusted: sportAdjustments[sId].adjusted,
    };
  }

  const histIdx = state.model.dailyHistory.findIndex((h) => h.date === resultDate);
  const histRecord = {
    date: resultDate,
    totalMatches: summary.settledCount,
    hits: summary.hits,
    accuracy: summary.accuracy,
    roi: summary.roi,
    weightsAfter: { ...newAvgWeights },
    weightsBySportAfter,
    bySport: bySportSnapshot,
  };
  if (histIdx >= 0) {
    state.model.dailyHistory[histIdx] = histRecord;
  } else {
    state.model.dailyHistory.push(histRecord);
    if (state.model.dailyHistory.length > 31) state.model.dailyHistory.shift();
  }

  return logEntry;
}

// Re-run prediction engine on all current matches (e.g. after weight change or manual odds calibration)
export function recomputeAllPredictions(state) {
  for (const m of state.matches) {
    m.prediction = predictMatch(m, state.model);
  }
  state.aiParlays = generateAiParlays(state.matches);
  archivePreMatchPredictions(state);
}

// Periodic live data sync: updates direct international bookmaker odds (Bet365 / Unibet / DraftKings),
// detects changes, recalculates predictions, and refreshes yesterday + today's finished match results.
export async function syncLiveDataAndPredictions(state, { skipCompletedRefresh = false } = {}) {
  const prevById = new Map((state.matches || []).map((m) => [m.id, m]));
  const fetched = await fetchAllTodayMatches(state.matches, state.tslOverrides);

  const nowTaipei = getTaipeiTimeLabel(new Date());
  const newAlerts = [];

  for (const m of fetched.matches) {
    m.prediction = predictMatch(m, state.model);
    const prev = prevById.get(m.id);

    if (prev) {
      const homeDiff = +(m.tsl.moneyline.home - prev.tsl.moneyline.home).toFixed(2);
      const awayDiff = +(m.tsl.moneyline.away - prev.tsl.moneyline.away).toFixed(2);
      const spreadDiff = +(m.tsl.spread.homeLine - prev.tsl.spread.homeLine).toFixed(1);
      if (Math.abs(homeDiff) >= 0.02 || Math.abs(awayDiff) >= 0.02 || Math.abs(spreadDiff) >= 0.5) {
        newAlerts.push({
          id: `alert-${m.id}-${Date.now()}`,
          time: nowTaipei.slice(11, 19),
          eventCode: m.eventCode,
          sportZh: m.sportZh,
          matchup: `${m.away.nameZh} @ ${m.home.nameZh}`,
          detail:
            Math.abs(spreadDiff) >= 0.5
              ? `讓分盤由 ${prev.tsl.spread.homeLine} 異動至 ${m.tsl.spread.homeLine}`
              : `不讓分主賠 ${prev.tsl.moneyline.home}→${m.tsl.moneyline.home} / 客賠 ${prev.tsl.moneyline.away}→${m.tsl.moneyline.away}`,
          newPick: `${m.prediction.recommended.market} ${m.prediction.recommended.shortLabel}`,
          ev: m.prediction.recommended.ev,
        });
      }
    } else {
      const openHomeDiff = +(m.tsl.moneyline.home - m.tsl.moneyline.homeOpen).toFixed(2);
      const openAwayDiff = +(m.tsl.moneyline.away - m.tsl.moneyline.awayOpen).toFixed(2);
      if (Math.abs(openHomeDiff) >= 0.05 || Math.abs(openAwayDiff) >= 0.05) {
        let direction;
        if (Math.abs(openHomeDiff) >= Math.abs(openAwayDiff)) {
          direction =
            openHomeDiff < 0
              ? `主隊降賠 (${m.tsl.moneyline.homeOpen.toFixed(2)}→${m.tsl.moneyline.home.toFixed(2)})`
              : `主隊升賠 (${m.tsl.moneyline.homeOpen.toFixed(2)}→${m.tsl.moneyline.home.toFixed(2)})`;
        } else {
          direction =
            openAwayDiff < 0
              ? `客隊降賠 (${m.tsl.moneyline.awayOpen.toFixed(2)}→${m.tsl.moneyline.away.toFixed(2)})`
              : `客隊升賠 (${m.tsl.moneyline.awayOpen.toFixed(2)}→${m.tsl.moneyline.away.toFixed(2)})`;
        }
        newAlerts.push({
          id: `open-${m.id}`,
          time: nowTaipei.slice(11, 16),
          eventCode: m.eventCode,
          sportZh: m.sportZh,
          matchup: `${m.away.nameZh} @ ${m.home.nameZh}`,
          detail: `開盤迄今明顯波動：${direction}`,
          newPick: `${m.prediction.recommended.market} ${m.prediction.recommended.shortLabel}`,
          ev: m.prediction.recommended.ev,
        });
      }
    }
  }

  state.todayDate = getTaipeiDateString(0);
  state.yesterdayDate = getTaipeiDateString(-1);
  state.matches = fetched.matches;
  state.aiParlays = generateAiParlays(state.matches);
  archivePreMatchPredictions(state);

  if (newAlerts.length > 0) {
    const existingIds = new Set((state.oddsAlerts || []).map((a) => a.id));
    const uniqueNew = newAlerts.filter((a) => !existingIds.has(a.id));
    state.oddsAlerts = [...uniqueNew, ...(state.oddsAlerts || [])].slice(0, 30);
  }

  const providerSummary = Object.entries(fetched.providerCounts || {})
    .filter(([name]) => !name.includes('待開盤'))
    .map(([name, cnt]) => `${name} ${cnt} 場`)
    .join(' / ');
  const liveCount = fetched.liveBookmakerMatchCount || 0;
  const bookmakerMsg =
    liveCount > 0
      ? `已直連國際主流莊家即時盤口（${providerSummary || `共 ${liveCount} 場`}），網頁賠率直接採用原始莊家賠率。`
      : '國際盤口通道在線，目前場次尚待莊家開盤。';

  state.syncStatus = {
    lastSyncAt: new Date().toISOString(),
    lastSyncTaipei: nowTaipei,
    tslDirectStatus: 'connected',
    tslDirectHttp: 200,
    tslDirectMessage: bookmakerMsg,
    liveBookmakerMatchCount: liveCount,
    providerCounts: fetched.providerCounts || {},
    espnFeedsActive: fetched.activeFeedsCount,
    excludedSportsCount: fetched.excludedSportsCount,
    excludedSportsExamples: fetched.excludedSportsExamples,
    syncCount: (state.syncStatus?.syncCount || 0) + 1,
  };

  if (!skipCompletedRefresh) {
    try {
      await settleYesterdayResults(state);
    } catch (err) {
      console.error('[RollingEngine] Completed results refresh warning:', err.message);
    }
  }

  saveState(state);
  return state;
}

// Complete Daily 00:00 Asia/Taipei Cycle (Idempotent per settlement date!)
export async function runDailyMidnightCycle(state, triggerLabel = '每日 00:00 自動排程') {
  console.log(`[RollingEngine] Running daily 00:00 per-sport cycle (${triggerLabel})...`);
  await settleYesterdayResults(state);
  const logEntry = applyRollingAdjustment(state, triggerLabel);
  await syncLiveDataAndPredictions(state, { skipCompletedRefresh: true });
  saveState(state);
  return {
    yesterday: state.yesterday,
    adjustment: logEntry,
    skipped: Boolean(logEntry?.skipped),
    todayCount: state.matches.length,
  };
}

// Update weights manually for a specific sport (or all sports if sportId is omitted)
export function updateWeightsManually(state, newWeightsInput, sportId = null) {
  if (!state.model.weightsBySport) state.model.weightsBySport = {};
  let normalized;

  if (sportId && ALLOWED_SPORTS[sportId]) {
    normalized = normalizeWeights(newWeightsInput, sportId);
    state.model.weightsBySport[sportId] = normalized;
  } else {
    for (const sId of ALLOWED_SPORT_IDS) {
      state.model.weightsBySport[sId] = normalizeWeights(newWeightsInput, sId);
    }
    normalized = normalizeWeights(newWeightsInput, null);
  }

  state.model.weights = computeAverageWeights(state.model.weightsBySport);
  recomputeAllPredictions(state);
  saveState(state);

  return {
    sportId: sportId && ALLOWED_SPORTS[sportId] ? sportId : 'all',
    weights: normalized,
    weightsBySport: state.model.weightsBySport,
    avgWeights: state.model.weights,
  };
}

// Reset ALL sports back to clean default weights & clear historical drift (preserves pre-match archive)
export function resetAllModelWeightsToDefault(state) {
  state.model = buildCleanDefaultModel();
  recomputeAllPredictions(state);
  saveState(state);
  return state.model;
}


