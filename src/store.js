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
const STATE_FILE = process.env.STATE_FILE_PATH
  ? path.resolve(process.env.STATE_FILE_PATH)
  : path.join(DATA_DIR, 'state.json');

const CLOUD_TIMEOUT_MS = 8000;
const UPSTASH_KEY = process.env.UPSTASH_REDIS_KEY || 'tsl_sports_analytics:state:v3';
const GIST_FILENAME = process.env.GITHUB_GIST_FILE || 'tsl-sports-analytics-state.json';

const cloudMeta = {
  lastSyncedAt: null,
  lastHydratedAt: null,
  lastError: null,
};

let pendingCloudPayload = null;
let cloudUploadPromise = null;
let cloudDebounceTimer = null;

function detectCloudProvider() {
  if (process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN) {
    return 'upstash_redis';
  }
  if (process.env.GITHUB_GIST_TOKEN && process.env.GITHUB_GIST_ID) {
    return 'github_gist';
  }
  return 'local_only';
}

export function getCloudStorageStatus() {
  const provider = detectCloudProvider();
  const labels = {
    upstash_redis: 'Upstash Redis（免費雲端永久存檔）',
    github_gist: 'GitHub 私有 Gist（免費雲端永久存檔）',
    local_only: '僅本機暫存（Render 重啟將重置，可設定環境變數啟用雲端永久存檔）',
  };
  return {
    provider,
    providerLabel: labels[provider],
    enabled: provider !== 'local_only',
    lastHydratedAt: cloudMeta.lastHydratedAt,
    lastSyncedAt: cloudMeta.lastSyncedAt,
    lastError: cloudMeta.lastError,
  };
}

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
    const dir = path.dirname(STATE_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (!fs.existsSync(STATE_FILE)) {
      const initial = createInitialState();
      saveLocalFileOnly(initial);
      return initial;
    }
    const raw = fs.readFileSync(STATE_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.model || (!parsed.model.weights && !parsed.model.weightsBySport)) {
      const initial = createInitialState();
      saveLocalFileOnly(initial);
      return initial;
    }
    return ensurePerSportModelState(parsed);
  } catch (err) {
    console.error('[Store] Failed to load state, recreating:', err.message);
    const initial = createInitialState();
    saveLocalFileOnly(initial);
    return initial;
  }
}

function buildCloudPayload(state) {
  return {
    version: state.version || 3,
    savedAt: new Date().toISOString(),
    savedAtTaipei: getTaipeiTimeLabel(new Date()),
    model: state.model,
    predictionArchive: state.predictionArchive || {},
    tslOverrides: state.tslOverrides || {},
    oddsAlerts: (state.oddsAlerts || []).slice(0, 20),
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = CLOUD_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readCloudSnapshot() {
  const provider = detectCloudProvider();
  if (provider === 'upstash_redis') {
    const baseUrl = process.env.UPSTASH_REDIS_REST_URL.replace(/\/+$/, '');
    const res = await fetchWithTimeout(`${baseUrl}/get/${encodeURIComponent(UPSTASH_KEY)}`, {
      headers: { Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}` },
    });
    if (!res.ok) throw new Error(`Upstash GET HTTP ${res.status}`);
    const body = await res.json();
    if (!body || body.result == null) return null;
    return typeof body.result === 'string' ? JSON.parse(body.result) : body.result;
  }

  if (provider === 'github_gist') {
    const gistId = process.env.GITHUB_GIST_ID.trim();
    const res = await fetchWithTimeout(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
      headers: {
        Authorization: `Bearer ${process.env.GITHUB_GIST_TOKEN.trim()}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'TSL-Sports-Analytics/1.0',
      },
    });
    if (!res.ok) throw new Error(`GitHub Gist GET HTTP ${res.status}`);
    const gist = await res.json();
    const fileObj = gist?.files?.[GIST_FILENAME] || Object.values(gist?.files || {})[0];
    if (!fileObj) return null;
    let content = fileObj.content;
    if (fileObj.truncated && fileObj.raw_url) {
      const rawRes = await fetchWithTimeout(fileObj.raw_url);
      if (rawRes.ok) content = await rawRes.text();
    }
    if (!content || !content.trim()) return null;
    return JSON.parse(content);
  }

  return null;
}

async function writeCloudSnapshot(payload) {
  const provider = detectCloudProvider();
  if (provider === 'local_only') return false;
  const serialized = JSON.stringify(payload);

  if (provider === 'upstash_redis') {
    const baseUrl = process.env.UPSTASH_REDIS_REST_URL.replace(/\/+$/, '');
    const res = await fetchWithTimeout(baseUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(['SET', UPSTASH_KEY, serialized]),
    });
    if (!res.ok) throw new Error(`Upstash SET HTTP ${res.status}`);
    cloudMeta.lastSyncedAt = getTaipeiTimeLabel(new Date());
    cloudMeta.lastError = null;
    return true;
  }

  if (provider === 'github_gist') {
    const gistId = process.env.GITHUB_GIST_ID.trim();
    const res = await fetchWithTimeout(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${process.env.GITHUB_GIST_TOKEN.trim()}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'TSL-Sports-Analytics/1.0',
      },
      body: JSON.stringify({
        files: {
          [GIST_FILENAME]: { content: serialized },
        },
      }),
    });
    if (!res.ok) throw new Error(`GitHub Gist PATCH HTTP ${res.status}`);
    cloudMeta.lastSyncedAt = getTaipeiTimeLabel(new Date());
    cloudMeta.lastError = null;
    return true;
  }

  return false;
}

async function drainCloudUpload() {
  if (cloudUploadPromise) return cloudUploadPromise;
  cloudUploadPromise = (async () => {
    while (pendingCloudPayload) {
      const next = pendingCloudPayload;
      pendingCloudPayload = null;
      try {
        await writeCloudSnapshot(next);
      } catch (err) {
        cloudMeta.lastError = err.message;
        console.error('[CloudStore] Sync error:', err.message);
      }
    }
  })();
  try {
    await cloudUploadPromise;
  } finally {
    cloudUploadPromise = null;
  }
}

function queueCloudSave(state) {
  if (detectCloudProvider() === 'local_only') return;
  pendingCloudPayload = buildCloudPayload(state);
  if (cloudDebounceTimer) clearTimeout(cloudDebounceTimer);
  cloudDebounceTimer = setTimeout(() => {
    cloudDebounceTimer = null;
    drainCloudUpload();
  }, 400);
}

export async function flushCloudSave() {
  if (cloudDebounceTimer) {
    clearTimeout(cloudDebounceTimer);
    cloudDebounceTimer = null;
  }
  if (pendingCloudPayload || cloudUploadPromise) {
    await drainCloudUpload();
  }
}

export async function hydrateStateFromCloud(state) {
  const provider = detectCloudProvider();
  if (provider === 'local_only') return false;
  try {
    const snapshot = await readCloudSnapshot();
    if (!snapshot || !snapshot.model) {
      console.log(`[CloudStore] Connected to ${provider}, no existing cloud snapshot yet — will initialize on next save.`);
      queueCloudSave(state);
      return false;
    }

    // Merge durable state cleanly (preferring cloud snapshot on fresh Render boot)
    if ((snapshot.version || 1) >= 3) {
      state.version = snapshot.version;
      state.model = snapshot.model;
    }
    if (snapshot.predictionArchive && typeof snapshot.predictionArchive === 'object') {
      state.predictionArchive = {
        ...snapshot.predictionArchive,
        ...(state.predictionArchive || {}),
      };
    }
    if (snapshot.tslOverrides && typeof snapshot.tslOverrides === 'object') {
      state.tslOverrides = {
        ...snapshot.tslOverrides,
        ...(state.tslOverrides || {}),
      };
    }
    if (Array.isArray(snapshot.oddsAlerts) && snapshot.oddsAlerts.length > 0 && (state.oddsAlerts || []).length === 0) {
      state.oddsAlerts = snapshot.oddsAlerts;
    }

    ensurePerSportModelState(state);
    saveLocalFileOnly(state);
    cloudMeta.lastHydratedAt = getTaipeiTimeLabel(new Date());
    cloudMeta.lastError = null;
    console.log(
      `[CloudStore] Hydrated from ${provider}: Epoch #${state.model.epoch}, ${Object.keys(state.predictionArchive || {}).length} archived pre-match predictions.`
    );
    return true;
  } catch (err) {
    cloudMeta.lastError = err.message;
    console.error(`[CloudStore] Failed to hydrate from ${provider}:`, err.message);
    return false;
  }
}

function saveLocalFileOnly(state) {
  const dir = path.dirname(STATE_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpFile = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2), 'utf-8');
  fs.renameSync(tmpFile, STATE_FILE);
}

export function saveState(state) {
  saveLocalFileOnly(state);
  queueCloudSave(state);
}

export function getFactorMeta() {
  return FACTOR_META;
}

