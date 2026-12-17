import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cron from 'node-cron';
import {
  ALLOWED_SPORTS,
  FACTOR_META,
  SPORT_DEFAULT_WEIGHTS,
  TIMEZONE,
  TSL_RULES,
} from './config.js';
import { calculateTslParlay } from './predictionEngine.js';
import {
  recomputeAllPredictions,
  resetAllModelWeightsToDefault,
  restorePreMatchArchive,
  runDailyMidnightCycle,
  settleYesterdayResults,
  syncLiveDataAndPredictions,
  updateWeightsManually,
} from './rollingEngine.js';
import {
  flushCloudSave,
  getCloudStorageStatus,
  getTaipeiDateString,
  getTaipeiTimeLabel,
  hydrateStateFromCloud,
  loadState,
  saveState,
} from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const PORT = process.env.PORT || 3000;

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(PUBLIC_DIR));

let state = loadState();
let isSyncing = false;

function getNextMidnightTaipeiInfo() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === 'hour').value);
  const m = Number(parts.find((p) => p.type === 'minute').value);
  const s = Number(parts.find((p) => p.type === 'second').value);
  const secondsPassedToday = h * 3600 + m * 60 + s;
  const remainingSec = Math.max(0, 86400 - secondsPassedToday);
  const remH = String(Math.floor(remainingSec / 3600)).padStart(2, '0');
  const remM = String(Math.floor((remainingSec % 3600) / 60)).padStart(2, '0');
  const remS = String(remainingSec % 60).padStart(2, '0');
  return {
    taipeiNow: getTaipeiTimeLabel(now),
    remainingSeconds: remainingSec,
    countdownText: `${remH}:${remM}:${remS}`,
    scheduleCron: '0 0 * * * (Asia/Taipei 每日上午 00:00)',
    oddsScheduleCron: '0 0,12 * * * (Asia/Taipei 每 12 小時：00:00 / 12:00)',
    oddsRefreshIntervalHours: 12,
    oddsRefreshIntervalMinutes: 720,
  };
}

// GET /health — Cloud hosting health check & keep-alive ping endpoint
app.get('/health', (req, res) => {
  res.json({
    ok: true,
    time: getTaipeiTimeLabel(new Date()),
    matches: (state.matches || []).length,
    epoch: state.model?.epoch ?? 0,
    archivedPredictions: Object.keys(state.predictionArchive || {}).length,
    cloudStorage: getCloudStorageStatus(),
  });
});

// GET /api/overview — Full state payload for the UI
app.get('/api/overview', (req, res) => {
  const archivedIds = Object.keys(state.predictionArchive || {});
  res.json({
    todayDate: state.todayDate || getTaipeiDateString(0),
    yesterdayDate: state.yesterdayDate || getTaipeiDateString(-1),
    allowedSports: ALLOWED_SPORTS,
    factorMeta: FACTOR_META,
    sportDefaultWeights: SPORT_DEFAULT_WEIGHTS,
    tslRules: TSL_RULES,
    scheduler: getNextMidnightTaipeiInfo(),
    cloudStorage: getCloudStorageStatus(),
    syncStatus: state.syncStatus,
    isSyncing,
    archivedPredictionsCount: archivedIds.length,
    archivedPredictionIds: archivedIds,
    matches: state.matches || [],
    aiParlays: state.aiParlays || [],
    yesterday: state.yesterday,
    model: state.model,
    oddsAlerts: state.oddsAlerts || [],
  });
});

// POST /api/archive/restore — Restore missing pre-match snapshots backed up in client localStorage (survives Render restarts)
app.post('/api/archive/restore', async (req, res) => {
  try {
    const entries = req.body?.entries;
    if (!entries || typeof entries !== 'object') {
      return res.json({ ok: true, restoredCount: 0 });
    }
    const restoredCount = restorePreMatchArchive(state, entries);
    if (restoredCount > 0) {
      await settleYesterdayResults(state);
      saveState(state);
    }
    res.json({
      ok: true,
      restoredCount,
      archivedPredictionsCount: Object.keys(state.predictionArchive || {}).length,
    });
  } catch (err) {
    console.error('[API /api/archive/restore] Error:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sync — Force immediate live odds & prediction update
app.post('/api/sync', async (req, res) => {
  if (isSyncing) {
    return res.status(409).json({ error: '系統正在同步最新賠率，請稍候。' });
  }
  isSyncing = true;
  try {
    await syncLiveDataAndPredictions(state);
    res.json({
      ok: true,
      syncStatus: state.syncStatus,
      matchCount: state.matches.length,
    });
  } catch (err) {
    console.error('[API /api/sync] Error:', err);
    res.status(500).json({ error: err.message });
  } finally {
    isSyncing = false;
  }
});

// POST /api/daily-cycle/run — Execute the 00:00 yesterday settlement + per-sport rolling adjustment (idempotent per settlement date!)
app.post('/api/daily-cycle/run', async (req, res) => {
  if (isSyncing) {
    return res.status(409).json({ error: '系統正在更新資料中，請稍候。' });
  }
  isSyncing = true;
  try {
    const result = await runDailyMidnightCycle(state, '手動執行今日結算與各球種調參');
    res.json({
      ok: true,
      skipped: Boolean(result.skipped),
      result,
      model: state.model,
      yesterday: state.yesterday,
    });
  } catch (err) {
    console.error('[API /api/daily-cycle/run] Error:', err);
    res.status(500).json({ error: err.message });
  } finally {
    isSyncing = false;
  }
});

// POST /api/model/reset — Reset ALL sports back to clean default weights (Epoch #0)
app.post('/api/model/reset', (req, res) => {
  if (isSyncing) {
    return res.status(409).json({ error: '系統正在更新資料中，請稍候。' });
  }
  const model = resetAllModelWeightsToDefault(state);
  res.json({ ok: true, model });
});

// POST /api/model/weights — Update the 5 factor weights manually for a specific sport (or all sports) & re-predict
app.post('/api/model/weights', (req, res) => {
  const { sportId, weights } = req.body || {};
  if (!weights || typeof weights !== 'object') {
    return res.status(400).json({ error: '無效的權重格式' });
  }
  if (sportId && sportId !== 'all' && !ALLOWED_SPORTS[sportId]) {
    return res.status(400).json({ error: '不支援的運動項目代碼' });
  }
  const result = updateWeightsManually(state, weights, sportId === 'all' ? null : sportId);
  res.json({
    ok: true,
    sportId: result.sportId,
    weights: result.weights,
    weightsBySport: result.weightsBySport,
    avgWeights: result.avgWeights,
  });
});

// POST /api/model/subitems/:id/toggle — Enable (active) or Disable (pruned/candidate) a reference sub-item
app.post('/api/model/subitems/:id/toggle', (req, res) => {
  const { id } = req.params;
  const item = state.model.subItems.find((s) => s.id === id);
  if (!item) {
    return res.status(404).json({ error: '找不到指定的參考項目' });
  }
  const todayStr = getTaipeiDateString(0);
  if (item.status === 'active') {
    item.status = 'pruned';
    item.removedDate = todayStr;
  } else {
    item.status = 'active';
    item.addedDate = todayStr;
  }
  recomputeAllPredictions(state);
  saveState(state);
  res.json({ ok: true, item, subItems: state.model.subItems });
});

// POST /api/model/subitems — Add a custom reference sub-item to any of the 5 factors
app.post('/api/model/subitems', (req, res) => {
  const { nameZh, factor } = req.body || {};
  if (!nameZh || !FACTOR_META[factor]) {
    return res.status(400).json({ error: '請輸入參考項目名稱並選擇正確的五大因子之一' });
  }
  const newItem = {
    id: `custom_${Date.now()}`,
    factor,
    nameZh: String(nameZh).trim().slice(0, 32),
    status: 'active',
    weight: 1.0,
    rollingAccuracy: 56.0,
    sampleSize: 10,
    addedDate: getTaipeiDateString(0),
    isCustom: true,
  };
  state.model.subItems.push(newItem);
  recomputeAllPredictions(state);
  saveState(state);
  res.json({ ok: true, item: newItem });
});

// POST /api/tsl-override — Import/update exact live Taiwan Sports Lottery official odds for a match
app.post('/api/tsl-override', (req, res) => {
  const { matchId, override } = req.body || {};
  if (!matchId || !override) {
    return res.status(400).json({ error: '缺少賽事編號或賠率資料' });
  }
  const match = state.matches.find((m) => m.id === matchId);
  if (!match) {
    return res.status(404).json({ error: '找不到該場賽事' });
  }

  state.tslOverrides[matchId] = {
    ...(state.tslOverrides[matchId] || {}),
    ...override,
    updatedAt: getTaipeiTimeLabel(new Date()),
  };

  // Apply immediately onto live match
  const ov = state.tslOverrides[matchId];
  const prevHome = match.tsl.moneyline.home;
  const prevAway = match.tsl.moneyline.away;
  match.tsl.isManualOverride = true;
  match.oddsSource = '手動校準即時賠率';

  if (ov.mlAway) match.tsl.moneyline.away = +Number(ov.mlAway).toFixed(2);
  if (ov.mlHome) match.tsl.moneyline.home = +Number(ov.mlHome).toFixed(2);
  if (ov.mlDraw !== undefined && ov.mlDraw !== null && ov.mlDraw !== '') {
    match.tsl.moneyline.draw = +Number(ov.mlDraw).toFixed(2);
  }
  if (ov.spreadHomeLine !== undefined && ov.spreadHomeLine !== '') {
    match.tsl.spread.homeLine = +Number(ov.spreadHomeLine).toFixed(1);
    match.tsl.spread.awayLine = +(-Number(ov.spreadHomeLine)).toFixed(1);
  }
  if (ov.spreadAway) match.tsl.spread.away = +Number(ov.spreadAway).toFixed(2);
  if (ov.spreadHome) match.tsl.spread.home = +Number(ov.spreadHome).toFixed(2);
  if (ov.totalLine !== undefined && ov.totalLine !== '') {
    match.tsl.total.line = +Number(ov.totalLine).toFixed(1);
  }
  if (ov.totalOver) match.tsl.total.over = +Number(ov.totalOver).toFixed(2);
  if (ov.totalUnder) match.tsl.total.under = +Number(ov.totalUnder).toFixed(2);
  if (typeof ov.isSingle === 'boolean') {
    match.tslMeta.isSingle = ov.isSingle;
    match.tslMeta.minLegs = ov.isSingle ? 1 : 2;
  }

  // Record in odds history & alert feed
  const nowStamp = getTaipeiTimeLabel(new Date()).slice(11, 16);
  match.oddsHistory.push({
    time: `${nowStamp}(校準)`,
    tslMlAway: match.tsl.moneyline.away,
    tslMlHome: match.tsl.moneyline.home,
    tslMlDraw: match.tsl.moneyline.draw,
    spreadHome: match.tsl.spread.homeLine,
    totalLine: match.tsl.total.line,
  });

  recomputeAllPredictions(state);

  state.oddsAlerts.unshift({
    id: `manual-${matchId}-${Date.now()}`,
    time: getTaipeiTimeLabel(new Date()).slice(11, 19),
    eventCode: match.eventCode,
    sportZh: match.sportZh,
    matchup: `${match.away.nameZh} @ ${match.home.nameZh}`,
    detail: `已手動校準即時賠率：客 ${prevAway}→${match.tsl.moneyline.away} / 主 ${prevHome}→${match.tsl.moneyline.home}`,
    newPick: `${match.prediction.recommended.market} ${match.prediction.recommended.shortLabel}`,
    ev: match.prediction.recommended.ev,
  });
  if (state.oddsAlerts.length > 30) state.oddsAlerts.pop();

  saveState(state);
  res.json({ ok: true, match });
});

// POST /api/parlay/calculate — Official Taiwan Sports Lottery Parlay Calculator
app.post('/api/parlay/calculate', (req, res) => {
  const result = calculateTslParlay(req.body || {});
  res.json(result);
});

// Schedule 1: Daily 00:00 Asia/Taipei automated prediction, settlement & rolling weight adjustment
cron.schedule(
  '0 0 * * *',
  async () => {
    if (isSyncing) return;
    isSyncing = true;
    try {
      await runDailyMidnightCycle(state, '每日上午 00:00 自動排程');
    } catch (err) {
      console.error('[Cron 00:00] Daily cycle failed:', err);
    } finally {
      isSyncing = false;
    }
  },
  { timezone: TIMEZONE }
);

// Schedule 2: Periodic odds movement & prediction refresh every 12 hours (12:00 Asia/Taipei; 00:00 runs via Schedule 1)
cron.schedule(
  '0 12 * * *',
  async () => {
    if (isSyncing) return;
    isSyncing = true;
    try {
      console.log('[Cron 12h] Syncing live odds & predictions (12:00 Asia/Taipei)...');
      await syncLiveDataAndPredictions(state);
    } catch (err) {
      console.error('[Cron 12h] Sync failed:', err);
    } finally {
      isSyncing = false;
    }
  },
  { timezone: TIMEZONE }
);

// Initial startup bootstrap: hydrate durable weights & pre-match archive from cloud BEFORE live sync
async function bootstrap() {
  isSyncing = true;
  try {
    console.log('[Server] Bootstrapping cloud persistent state, live matches & completed results...');
    await hydrateStateFromCloud(state);
    await syncLiveDataAndPredictions(state);
    const yCount = state.yesterday?.matches?.length || 0;
    const tFinCount = state.yesterday?.todayFinished?.matches?.length || 0;
    console.log(
      `[Server] Ready: ${state.matches.length} live/upcoming matches across 5 allowed sports, ${yCount} yesterday + ${tFinCount} today finished matches, cloud=${getCloudStorageStatus().provider}.`
    );
  } catch (err) {
    console.error('[Server] Bootstrap error:', err);
  } finally {
    isSyncing = false;
  }
}

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[TSL Analytics] Server listening on http://localhost:${PORT}`);
  bootstrap();
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    console.log(`[Server] Received ${sig}, flushing cloud persistent state...`);
    try {
      await flushCloudSave();
    } catch {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
