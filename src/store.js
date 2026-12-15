import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_SPORTS,
  ALLOWED_SPORT_IDS,
  CORE_FACTOR_IDS,
  FACTOR_META,
  INITIAL_SUB_ITEMS,
  TIMEZONE,
  getDefaultWeightsForSport,
  getFactorIdsForSport,
} from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

export function getTaipeiDateString(offsetDays = 0) {
  const now = new Date();
  const target = new Date(now.getTime() + offsetDays * 86400000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(target);
  const y = parts.find((p) => p.type === 'year').value;
  const m = parts.find((p) => p.type === 'month').value;
  const d = parts.find((p) => p.type === 'day').value;
  return `${y}-${m}-${d}`;
}

export function getTaipeiTimeLabel(date = new Date()) {
  return new Intl.DateTimeFormat('zh-TW', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

// Compute cross-sport average across the 5 shared core factors (normalized to 100%)
export function computeAverageWeights(weightsBySport) {
  const validSportIds = ALLOWED_SPORT_IDS.filter((sId) => weightsBySport?.[sId]);
  if (validSportIds.length === 0) {
    return getDefaultWeightsForSport('soccer');
  }
  const raw = {};
  for (const fId of CORE_FACTOR_IDS) {
    raw[fId] =
      validSportIds.reduce((sum, sId) => sum + Number(weightsBySport[sId][fId] ?? 20), 0) /
      validSportIds.length;
  }
  const total = CORE_FACTOR_IDS.reduce((acc, fId) => acc + raw[fId], 0) || 100;
  const avg = {};
  let running = 0;
  CORE_FACTOR_IDS.forEach((fId, idx) => {
    if (idx === CORE_FACTOR_IDS.length - 1) {
      avg[fId] = +(100 - running).toFixed(1);
    } else {
      const rounded = +((raw[fId] / total) * 100).toFixed(1);
      avg[fId] = rounded;
      running += rounded;
    }
  });
  return avg;
}

export function buildCleanDefaultModel() {
  const weightsBySport = {};
  const sportEpochs = {};
  const bySportBaseline = {};

  for (const sId of ALLOWED_SPORT_IDS) {
    weightsBySport[sId] = getDefaultWeightsForSport(sId);
    sportEpochs[sId] = {
      epoch: 0,
      lastAdjustedDate: null,
      lastSettledResultDate: null,
      lastSettledMatches: 0,
      totalSettledMatches: 0,
    };
    bySportBaseline[sId] = {
      sportId: sId,
      sportZh: ALLOWED_SPORTS[sId].nameZh,
      accuracy: null,
      adjusted: false,
    };
  }

  const avgWeights = computeAverageWeights(weightsBySport);
  const baselineWeightsBySport = {};
  for (const sId of ALLOWED_SPORT_IDS) {
    baselineWeightsBySport[sId] = { ...weightsBySport[sId] };
  }

  return {
    epoch: 0,
    lastDailyRunDate: null,
    lastDailyRunAt: null,
    settledResultDates: [],
    weights: avgWeights,
    weightsBySport,
    sportEpochs,
    subItems: INITIAL_SUB_ITEMS.map((item) => ({ ...item })),
    dailyHistory: [
      {
        date: '預設基準',
        isBaseline: true,
        totalMatches: 0,
        hits: 0,
        accuracy: null,
        roi: null,
        weightsAfter: { ...avgWeights },
        weightsBySportAfter: baselineWeightsBySport,
        bySport: bySportBaseline,
      },
    ],
    adjustmentLog: [],
  };
}

export function createInitialState() {
  return {
    version: 3,
    todayDate: getTaipeiDateString(0),
    yesterdayDate: getTaipeiDateString(-1),
    model: buildCleanDefaultModel(),
    predictionArchive: {},
    matches: [],
    yesterday: {
      date: getTaipeiDateString(-1),
      settledAt: null,
      matches: [],
      summary: null,
    },
    oddsAlerts: [],
    tslOverrides: {},
    syncStatus: {
      lastSyncAt: null,
      lastSyncTaipei: null,
      tslDirectStatus: 'pending',
      tslDirectMessage: '尚未同步',
      espnFeedsActive: 0,
      excludedSportsCount: 0,
      excludedSportsExamples: [],
      syncCount: 0,
    },
  };
}

// Ensure v3 clean per-sport model schema; automatically resets legacy/polluted pre-v3 models to clean defaults
// and seamlessly adds newly introduced sport-specific factors (e.g. basketball three_point_shooting).
export function ensurePerSportModelState(state) {
  if (!state || !state.model) return state;
  let migrated = false;

  if ((state.version || 1) < 3) {
    console.log('[Store] Upgrading state to v3: resetting model weights to clean per-sport defaults (removing legacy seed/duplicate drift).');
    state.model = buildCleanDefaultModel();
    state.version = 3;
    migrated = true;
  }

  if (!state.predictionArchive || typeof state.predictionArchive !== 'object') {
    state.predictionArchive = {};
    migrated = true;
  }

  if (!Array.isArray(state.model.settledResultDates)) {
    state.model.settledResultDates = [];
    migrated = true;
  }

  if (!state.model.weightsBySport || typeof state.model.weightsBySport !== 'object') {
    state.model.weightsBySport = {};
    migrated = true;
  }

  for (const sId of ALLOWED_SPORT_IDS) {
    const sportFactorIds = getFactorIdsForSport(sId);
    const existing = state.model.weightsBySport[sId];
    const hasCoreFactors =
      existing && CORE_FACTOR_IDS.every((fId) => typeof existing[fId] === 'number' && !Number.isNaN(existing[fId]));
    const hasAllSportFactors =
      existing && sportFactorIds.every((fId) => typeof existing[fId] === 'number' && !Number.isNaN(existing[fId]));

    if (!hasCoreFactors) {
      state.model.weightsBySport[sId] = getDefaultWeightsForSport(sId);
      migrated = true;
    } else if (!hasAllSportFactors) {
      // Seamlessly add newly introduced sport-specific factor(s) while preserving learned ratios
      const defaults = getDefaultWeightsForSport(sId);
      const sportEp = state.model.sportEpochs?.[sId]?.epoch || 0;
      if (sportEp === 0) {
        state.model.weightsBySport[sId] = defaults;
      } else {
        const missingIds = sportFactorIds.filter(
          (fId) => typeof existing[fId] !== 'number' || Number.isNaN(existing[fId])
        );
        const addedWeightSum = missingIds.reduce((acc, fId) => acc + Number(defaults[fId] ?? 14), 0);
        const keepIds = sportFactorIds.filter((fId) => !missingIds.includes(fId));
        const keepSum = keepIds.reduce((acc, fId) => acc + Number(existing[fId] ?? 20), 0) || 100;
        const targetKeepSum = Math.max(40, 100 - addedWeightSum);
        const nextW = {};
        let running = 0;
        sportFactorIds.forEach((fId, idx) => {
          if (idx === sportFactorIds.length - 1) {
            nextW[fId] = +(100 - running).toFixed(1);
          } else if (missingIds.includes(fId)) {
            const val = +Number(defaults[fId] ?? 14).toFixed(1);
            nextW[fId] = val;
            running += val;
          } else {
            const val = +((Number(existing[fId]) / keepSum) * targetKeepSum).toFixed(1);
            nextW[fId] = val;
            running += val;
          }
        });
        state.model.weightsBySport[sId] = nextW;
      }
      migrated = true;
    }
  }

  // Ensure any newly introduced default sub-items (e.g. NBA 3P%) exist in subItems
  if (!Array.isArray(state.model.subItems)) {
    state.model.subItems = INITIAL_SUB_ITEMS.map((item) => ({ ...item }));
    migrated = true;
  } else {
    const existingSubIds = new Set(state.model.subItems.map((s) => s.id));
    for (const defItem of INITIAL_SUB_ITEMS) {
      if (!existingSubIds.has(defItem.id)) {
        state.model.subItems.push({ ...defItem });
        migrated = true;
      }
    }
  }

  if (!state.model.sportEpochs || typeof state.model.sportEpochs !== 'object') {
    state.model.sportEpochs = {};
    migrated = true;
  }
  for (const sId of ALLOWED_SPORT_IDS) {
    if (!state.model.sportEpochs[sId]) {
      state.model.sportEpochs[sId] = {
        epoch: 0,
        lastAdjustedDate: null,
        lastSettledResultDate: null,
        lastSettledMatches: 0,
        totalSettledMatches: 0,
      };
      migrated = true;
    } else if (state.model.sportEpochs[sId].lastSettledResultDate === undefined) {
      state.model.sportEpochs[sId].lastSettledResultDate = null;
      state.model.sportEpochs[sId].totalSettledMatches = state.model.sportEpochs[sId].totalSettledMatches || 0;
      migrated = true;
    }
  }

  state.model.weights = computeAverageWeights(state.model.weightsBySport);

  if (migrated) {
    saveState(state);
  }
  return state;
}

export function loadState() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(STATE_FILE)) {
      const initial = createInitialState();
      saveState(initial);
      return initial;
    }
    const raw = fs.readFileSync(STATE_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.model || (!parsed.model.weights && !parsed.model.weightsBySport)) {
      const initial = createInitialState();
      saveState(initial);
      return initial;
    }
    return ensurePerSportModelState(parsed);
  } catch (err) {
    console.error('[Store] Failed to load state, recreating:', err.message);
    const initial = createInitialState();
    saveState(initial);
    return initial;
  }
}

export function saveState(state) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmpFile = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf-8');
  fs.renameSync(tmpFile, STATE_FILE);
}

export function getFactorMeta() {
  return FACTOR_META;
}

