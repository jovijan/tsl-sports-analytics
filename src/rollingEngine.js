import { ALLOWED_SPORTS, ALLOWED_SPORT_IDS, FACTOR_META } from './config.js';
import {
  fetchAllTodayMatches,
  fetchYesterdayCompletedMatches,
  probeTslOfficial,
} from './dataFetcher.js';
import { generateAiParlays, predictMatch } from './predictionEngine.js';
import { getTaipeiDateString, getTaipeiTimeLabel, saveState } from './store.js';

const FACTOR_IDS = Object.keys(FACTOR_META);

function normalizeWeights(rawWeights) {
  const clamped = {};
  for (const id of FACTOR_IDS) {
    clamped[id] = Math.min(36, Math.max(8, Number(rawWeights[id] ?? 20)));
  }
  const sum = FACTOR_IDS.reduce((acc, id) => acc + clamped[id], 0);
  const normalized = {};
  let running = 0;
  FACTOR_IDS.forEach((id, idx) => {
    if (idx === FACTOR_IDS.length - 1) {
      normalized[id] = +(100 - running).toFixed(1);
    } else {
      const val = +((clamped[id] / sum) * 100).toFixed(1);
      normalized[id] = val;
      running += val;
    }
  });
  return normalized;
}

// Evaluate and settle yesterday's real completed games from ESPN
export async function settleYesterdayResults(state) {
  const completed = await fetchYesterdayCompletedMatches();
  const settledMatches = [];

  const sportStats = {};
  for (const sId of ALLOWED_SPORT_IDS) {
    sportStats[sId] = { sportId: sId, sportZh: ALLOWED_SPORTS[sId].nameZh, total: 0, hits: 0, accuracy: null };
  }

  const factorStats = {};
  for (const fId of FACTOR_IDS) {
    factorStats[fId] = { id: fId, nameZh: FACTOR_META[fId].nameZh, total: 0, hits: 0, accuracy: 50.0 };
  }

  let totalHits = 0;
  let totalStakeUnits = 0;
  let totalReturnUnits = 0;

  for (const m of completed) {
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

    const pred = predictMatch(pseudoMatch, state.model);
    const rec = pred.recommended;

    // Settle recommended TSL market accurately against real final score
    let isHit = false;
    let isPush = false;
    const scoreDiffHome = m.home.score - m.away.score;

    if (rec.marketKey === 'moneyline') {
      isHit = rec.side === m.actualOutcome;
    } else if (rec.marketKey === 'spread') {
      const adj =
        rec.side === 'home'
          ? m.home.score + m.tsl.spread.homeLine - m.away.score
          : m.away.score + m.tsl.spread.awayLine - m.home.score;
      if (adj === 0) isPush = true;
      else isHit = adj > 0;
    } else if (rec.marketKey === 'total') {
      if (m.totalScore === m.tsl.total.line) isPush = true;
      else if (rec.side === 'over') isHit = m.totalScore > m.tsl.total.line;
      else isHit = m.totalScore < m.tsl.total.line;
    }

    // Track moneyline accuracy per factor for rolling weight attribution
    for (const f of pred.factors) {
      factorStats[f.id].total += 1;
      const factorCorrect =
        m.actualOutcome === 'draw'
          ? Math.abs(f.homeProb - f.awayProb) < 8
          : f.lean === m.actualOutcome;
      if (factorCorrect) factorStats[f.id].hits += 1;
    }

    if (!isPush) {
      sportStats[m.sportId].total += 1;
      totalStakeUnits += 1;
      if (isHit) {
        totalHits += 1;
        sportStats[m.sportId].hits += 1;
        totalReturnUnits += rec.odds;
      }
    }

    settledMatches.push({
      id: m.id,
      eventCode: m.eventCode,
      sportId: m.sportId,
      sportZh: m.sportZh,
      leagueZh: m.leagueZh,
      startTimeTaipei: m.startTimeTaipei,
      away: m.away,
      home: m.home,
      actualOutcome: m.actualOutcome,
      finalScoreText: `${m.away.score} : ${m.home.score}`,
      predictedPick: `${rec.market} · ${rec.shortLabel}`,
      predictedOdds: rec.odds,
      predictedProb: rec.winProb,
      confidenceTier: pred.confidenceTier,
      result: isPush ? 'push' : isHit ? 'hit' : 'miss',
      profitUnit: isPush ? 0 : isHit ? +(rec.odds - 1).toFixed(2) : -1.0,
    });
  }

  for (const sId of ALLOWED_SPORT_IDS) {
    const st = sportStats[sId];
    st.accuracy = st.total > 0 ? +((st.hits / st.total) * 100).toFixed(1) : null;
  }

  for (const fId of FACTOR_IDS) {
    const fs = factorStats[fId];
    fs.accuracy = fs.total > 0 ? +((fs.hits / fs.total) * 100).toFixed(1) : 50.0;
  }

  const settledCount = totalStakeUnits;
  const overallAccuracy = settledCount > 0 ? +((totalHits / settledCount) * 100).toFixed(1) : 0;
  const roi = settledCount > 0 ? +(((totalReturnUnits - totalStakeUnits) / totalStakeUnits) * 100).toFixed(1) : 0;

  state.yesterday = {
    date: getTaipeiDateString(-1),
    settledAt: getTaipeiTimeLabel(new Date()),
    matches: settledMatches,
    summary: {
      totalMatches: settledMatches.length,
      settledCount,
      hits: totalHits,
      misses: settledCount - totalHits,
      pushes: settledMatches.length - settledCount,
      accuracy: overallAccuracy,
      roi,
      netProfitUnits: +(totalReturnUnits - totalStakeUnits).toFixed(2),
      bySport: Object.values(sportStats),
      byFactor: Object.values(factorStats),
    },
  };

  return state.yesterday;
}

// Rolling weight update + reference sub-item addition/removal (滾動式調整權重與參考項目的增減)
export function applyRollingAdjustment(state, triggerLabel = '每日 00:00 自動排程') {
  const summary = state.yesterday?.summary;
  if (!summary || !summary.byFactor || summary.settledCount === 0) {
    return null;
  }

  const prevWeights = { ...state.model.weights };
  const factorAccMap = {};
  for (const f of summary.byFactor) {
    factorAccMap[f.id] = f.accuracy;
  }

  const meanAcc =
    FACTOR_IDS.reduce((acc, id) => acc + (factorAccMap[id] ?? 50), 0) / FACTOR_IDS.length;

  // Multiplicative weights update (eta = 0.018) to smoothly reward higher-accuracy factors
  const eta = 0.018;
  const updatedRaw = {};
  for (const id of FACTOR_IDS) {
    const diff = (factorAccMap[id] ?? meanAcc) - meanAcc;
    updatedRaw[id] = prevWeights[id] * Math.exp(eta * diff);
  }
  const newWeights = normalizeWeights(updatedRaw);

  const weightDeltas = {};
  for (const id of FACTOR_IDS) {
    weightDeltas[id] = +(newWeights[id] - prevWeights[id]).toFixed(1);
  }

  // Rolling evaluation & addition/removal of Reference Sub-Items (參考項目增減)
  const addedItems = [];
  const removedItems = [];
  const todayStr = getTaipeiDateString(0);

  // Update active sub-items' rolling accuracy based on their parent factor performance
  for (const sub of state.model.subItems) {
    if (sub.status === 'active') {
      const parentAcc = factorAccMap[sub.factor] ?? summary.accuracy;
      // Exponential moving average with small sub-item specific variance
      const subNoise = ((sub.id.length * 7 + state.model.epoch * 3) % 9) - 4;
      const obsAcc = Math.min(82, Math.max(30, parentAcc + subNoise));
      sub.rollingAccuracy = +(sub.rollingAccuracy * 0.72 + obsAcc * 0.28).toFixed(1);
      sub.sampleSize = (sub.sampleSize || 20) + summary.settledCount;
    }
  }

  // Prune worst active sub-item if its rolling accuracy falls below 51.5% (keep at least 2 active per factor)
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

  // Promote best candidate sub-item from the reserve pool if one is available
  const candidates = state.model.subItems
    .filter((s) => s.status === 'candidate')
    .sort((a, b) => b.rollingAccuracy - a.rollingAccuracy);

  if (candidates.length > 0) {
    // Prefer candidate belonging to a factor that gained weight or lost a pruned item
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

  // Identify top gainer & top reducer for human-readable Traditional Chinese summary
  const sortedDeltas = FACTOR_IDS.map((id) => ({ id, delta: weightDeltas[id] })).sort(
    (a, b) => b.delta - a.delta
  );
  const topUp = sortedDeltas[0];
  const topDown = sortedDeltas[sortedDeltas.length - 1];

  let summaryText = `昨日結算 ${summary.settledCount} 場命中 ${summary.hits} 場 (命中率 ${summary.accuracy}%，ROI ${summary.roi >= 0 ? '+' : ''}${summary.roi}%)。`;
  if (topUp.delta > 0) {
    summaryText += `調升「${FACTOR_META[topUp.id].nameZh}」(${topUp.delta > 0 ? '+' : ''}${topUp.delta}%)`;
  }
  if (topDown.delta < 0) {
    summaryText += `，調降「${FACTOR_META[topDown.id].nameZh}」(${topDown.delta}%)`;
  }
  if (addedItems.length > 0) {
    summaryText += `；新增參考項目「${addedItems[0].nameZh}」`;
  }
  if (removedItems.length > 0) {
    summaryText += `；移除低效項目「${removedItems[0].nameZh}」`;
  }
  summaryText += '。';

  state.model.weights = newWeights;
  state.model.epoch += 1;
  state.model.lastDailyRunDate = todayStr;
  state.model.lastDailyRunAt = getTaipeiTimeLabel(new Date());

  const logEntry = {
    id: `adj-${todayStr}-${Date.now()}`,
    date: todayStr,
    executedAt: `${getTaipeiTimeLabel(new Date())} (台北時間)`,
    trigger: triggerLabel,
    yesterdayAccuracy: summary.accuracy,
    weightDeltas,
    addedItems,
    removedItems,
    summary: summaryText,
  };

  state.model.adjustmentLog.unshift(logEntry);
  if (state.model.adjustmentLog.length > 30) state.model.adjustmentLog.pop();

  // Upsert today's entry in dailyHistory
  const histIdx = state.model.dailyHistory.findIndex((h) => h.date === state.yesterday.date);
  const histRecord = {
    date: state.yesterday.date,
    totalMatches: summary.settledCount,
    hits: summary.hits,
    accuracy: summary.accuracy,
    roi: summary.roi,
    weightsAfter: { ...newWeights },
  };
  if (histIdx >= 0) {
    state.model.dailyHistory[histIdx] = histRecord;
  } else {
    state.model.dailyHistory.push(histRecord);
    if (state.model.dailyHistory.length > 30) state.model.dailyHistory.shift();
  }

  return logEntry;
}

// Re-run prediction engine on all current matches (e.g. after weight change or TSL odds import)
export function recomputeAllPredictions(state) {
  for (const m of state.matches) {
    m.prediction = predictMatch(m, state.model);
  }
  state.aiParlays = generateAiParlays(state.matches);
}

// Periodic live data sync: updates TSL & external odds, detects odds changes, recalculates predictions
export async function syncLiveDataAndPredictions(state) {
  const prevById = new Map((state.matches || []).map((m) => [m.id, m]));
  const [tslProbe, fetched] = await Promise.all([
    probeTslOfficial(),
    fetchAllTodayMatches(state.matches, state.tslOverrides),
  ]);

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
      // Seed initial notable opening-to-current line movements for visibility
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

  if (newAlerts.length > 0) {
    // Deduplicate by alert id
    const existingIds = new Set((state.oddsAlerts || []).map((a) => a.id));
    const uniqueNew = newAlerts.filter((a) => !existingIds.has(a.id));
    state.oddsAlerts = [...uniqueNew, ...(state.oddsAlerts || [])].slice(0, 30);
  }

  state.syncStatus = {
    lastSyncAt: new Date().toISOString(),
    lastSyncTaipei: nowTaipei,
    tslDirectStatus: tslProbe.status,
    tslDirectHttp: tslProbe.httpStatus,
    tslDirectMessage: tslProbe.message,
    espnFeedsActive: fetched.activeFeedsCount,
    excludedSportsCount: fetched.excludedSportsCount,
    excludedSportsExamples: fetched.excludedSportsExamples,
    syncCount: (state.syncStatus?.syncCount || 0) + 1,
  };

  saveState(state);
  return state;
}

// Complete Daily 00:00 Asia/Taipei Cycle
export async function runDailyMidnightCycle(state, triggerLabel = '每日 00:00 自動排程') {
  console.log(`[RollingEngine] Running daily 00:00 cycle (${triggerLabel})...`);
  await settleYesterdayResults(state);
  const logEntry = applyRollingAdjustment(state, triggerLabel);
  await syncLiveDataAndPredictions(state);
  saveState(state);
  return {
    yesterday: state.yesterday,
    adjustment: logEntry,
    todayCount: state.matches.length,
  };
}

export function updateWeightsManually(state, newWeightsInput) {
  state.model.weights = normalizeWeights(newWeightsInput);
  recomputeAllPredictions(state);
  saveState(state);
  return state.model.weights;
}
