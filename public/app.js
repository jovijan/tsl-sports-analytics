const SPORT_ORDER = ['basketball', 'soccer', 'baseball', 'tennis', 'ice_hockey'];
const FACTOR_ORDER = ['historical_data', 'line_movement', 'money_flow', 'external_odds', 'player_analysis'];
const ALL_FACTOR_ORDER = [...FACTOR_ORDER, 'three_point_shooting'];

function getFactorOrderForSport(sportId) {
  return sportId === 'basketball' ? ALL_FACTOR_ORDER : FACTOR_ORDER;
}

const appState = {
  data: null,
  activeTab: 'coupons',
  selectedSport: 'all',
  selectedModelSport: 'basketball',
  selectedYesterdayScope: 'combined',
  selectedYesterdayFactorSport: 'all',
  singleOnly: false,
  posEvOnly: false,
  expandedMatches: new Set(),
  slipLegs: [],
  slipCombos: [],
  slipUnitStake: 100,
  slipCalc: null,
  draftWeightsBySport: {},
  remainingSec: 0,
};

function getSportWeightsFromModel(model, sportId) {
  return model?.weightsBySport?.[sportId] || model?.weights || {
    historical_data: 20,
    line_movement: 20,
    money_flow: 20,
    external_odds: 20,
    player_analysis: 20,
  };
}

function syncDraftWeightsFromModel(model, force = false) {
  for (const sId of SPORT_ORDER) {
    if (force || !appState.draftWeightsBySport[sId]) {
      appState.draftWeightsBySport[sId] = { ...getSportWeightsFromModel(model, sId) };
    }
  }
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove('show'), 2800);
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

const LOCAL_ARCHIVE_KEY = 'tsl_prematch_archive_v1';
const LOCAL_ARCHIVE_RETENTION_MS = 7 * 86400000;
let archiveRestoreAttemptedKey = '';

function readLocalPreMatchArchive() {
  try {
    const raw = window.localStorage.getItem(LOCAL_ARCHIVE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeLocalPreMatchArchive(archive) {
  try {
    window.localStorage.setItem(LOCAL_ARCHIVE_KEY, JSON.stringify(archive));
  } catch {
    // Ignore storage quota errors
  }
}

async function syncLocalPreMatchArchive(data) {
  const archive = readLocalPreMatchArchive();
  const nowMs = Date.now();
  const nowTaipei = data.scheduler?.taipeiNow || new Date().toLocaleString('zh-TW', { hour12: false });
  let localChanged = false;

  // 1. Back up every pre-match prediction locally (strictly locked before tip-off)
  for (const m of data.matches || []) {
    if (!m.prediction || m.status !== 'pre') continue;
    const startMs = new Date(m.startTime || 0).getTime();
    if (startMs > 0 && startMs <= nowMs) continue;

    const existing = archive[m.id];
    const currentPickText = `${m.prediction.recommended.market} · ${m.prediction.recommended.shortLabel}`;
    const upgradedFromPending = Boolean(existing && !existing.hasLiveBookmakerOdds && m.hasLiveBookmakerOdds);
    archive[m.id] = {
      matchId: m.id,
      espnId: m.espnId,
      sportId: m.sportId,
      eventCode: m.eventCode,
      startTime: m.startTime,
      oddsSource: m.oddsSource,
      hasLiveBookmakerOdds: Boolean(m.hasLiveBookmakerOdds),
      firstArchivedAt: upgradedFromPending || !existing?.firstArchivedAt ? nowTaipei : existing.firstArchivedAt,
      archivedAt: nowTaipei,
      archivedAtMs: nowMs,
      initialPick: upgradedFromPending || !existing?.initialPick ? currentPickText : existing.initialPick,
      initialOdds:
        upgradedFromPending || existing?.initialOdds == null
          ? m.prediction.recommended.odds
          : existing.initialOdds,
      tsl: m.tsl,
      international: m.international,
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
    localChanged = true;
  }

  // Prune entries older than 7 days
  for (const [id, entry] of Object.entries(archive)) {
    const refMs = Number(entry?.archivedAtMs) || new Date(entry?.startTime || 0).getTime();
    if (!refMs || nowMs - refMs > LOCAL_ARCHIVE_RETENTION_MS) {
      delete archive[id];
      localChanged = true;
    }
  }
  if (localChanged) writeLocalPreMatchArchive(archive);

  // 2. If server lost ephemeral archive (e.g. Render restart/redeploy), restore missing pre-match snapshots
  const serverIdSet = new Set(data.archivedPredictionIds || []);
  const missingEntries = {};
  const missingIds = [];
  for (const [id, entry] of Object.entries(archive)) {
    if (!serverIdSet.has(id)) {
      missingEntries[id] = entry;
      missingIds.push(id);
    }
  }
  if (missingIds.length === 0) return false;

  const restoreKey = missingIds.sort().join(',');
  if (restoreKey === archiveRestoreAttemptedKey) return false;
  archiveRestoreAttemptedKey = restoreKey;

  try {
    const res = await apiFetch('/api/archive/restore', {
      method: 'POST',
      body: JSON.stringify({ entries: missingEntries }),
    });
    return (res?.restoredCount || 0) > 0;
  } catch {
    return false;
  }
}

// --- Fetch & Render All ---
async function loadOverview(allowArchiveRestore = true) {
  try {
    const data = await apiFetch('/api/overview');
    appState.data = data;
    appState.remainingSec = data.scheduler?.remainingSeconds ?? 0;
    syncDraftWeightsFromModel(data.model, false);
    // Sync slip odds if matches refreshed
    syncSlipWithFreshMatches();
    renderAll();
    recalcSlip();
    if (allowArchiveRestore) {
      const restored = await syncLocalPreMatchArchive(data);
      if (restored) {
        await loadOverview(false);
      }
    }
  } catch (err) {
    console.error('Failed to load overview:', err);
    showToast(`讀取資料失敗：${err.message}`);
  }
}

function syncSlipWithFreshMatches() {
  if (!appState.data || appState.slipLegs.length === 0) return;
  const byId = new Map(appState.data.matches.map((m) => [m.id, m]));
  appState.slipLegs = appState.slipLegs
    .map((leg) => {
      const m = byId.get(leg.matchId);
      if (!m) return leg;
      const freshOdds = getOddsForSelection(m, leg.marketKey, leg.side);
      return {
        ...leg,
        odds: freshOdds ?? leg.odds,
        isSingle: m.tslMeta.isSingle,
      };
    });
}

function getOddsForSelection(match, marketKey, side) {
  if (marketKey === 'moneyline') return match.tsl.moneyline[side];
  if (marketKey === 'spread') return match.tsl.spread[side];
  if (marketKey === 'total') return match.tsl.total[side];
  return null;
}

function renderAll() {
  if (!appState.data) return;
  renderSportPills();
  renderKpiStrip();
  renderSourceStrip();
  renderAiParlays();
  renderMatchList();
  renderParlaySlip();
  renderYesterdayTab();
  renderModelTab();
  renderOddsTab();
}

// --- Sport Pills (Strict 5 Sports Only) ---
function renderSportPills() {
  const container = document.getElementById('sport-pills');
  const matches = appState.data.matches || [];
  const counts = { all: matches.length };
  for (const s of SPORT_ORDER) {
    counts[s] = matches.filter((m) => m.sportId === s).length;
  }

  const pills = [
    { id: 'all', label: '全部五大球種', count: counts.all },
    ...SPORT_ORDER.map((id) => ({
      id,
      label: appState.data.allowedSports[id].nameZh,
      count: counts[id],
    })),
  ];

  container.innerHTML = pills
    .map(
      (p) => `
      <button class="sport-pill ${appState.selectedSport === p.id ? 'active' : ''}" data-sport="${p.id}">
        <span>${esc(p.label)}</span>
        <span class="pill-count">${p.count}</span>
      </button>
    `
    )
    .join('');

  container.querySelectorAll('.sport-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.selectedSport = btn.dataset.sport;
      if (btn.dataset.sport !== 'all') {
        appState.selectedModelSport = btn.dataset.sport;
        appState.selectedYesterdayFactorSport = btn.dataset.sport;
      }
      renderSportPills();
      renderKpiStrip();
      renderMatchList();
      renderYesterdayTab();
      renderModelTab();
      renderOddsTab();
    });
  });
}

// --- Executive KPI Strip ---
function renderKpiStrip() {
  const { matches, yesterday, model, todayDate, allowedSports } = appState.data;
  const highValueCount = matches.filter((m) => ['S', 'A'].includes(m.prediction?.tierCode)).length;
  const posEvCount = matches.filter((m) => (m.prediction?.recommended?.ev ?? -99) > 0).length;

  const isSingleSportSelected = appState.selectedSport !== 'all' && allowedSports[appState.selectedSport];
  const activeWeights = isSingleSportSelected
    ? getSportWeightsFromModel(model, appState.selectedSport)
    : model.weights;
  const kpiFactorIds = getFactorOrderForSport(isSingleSportSelected ? appState.selectedSport : null);
  const topFactorId = kpiFactorIds.reduce((best, id) =>
    (activeWeights[id] ?? 0) > (activeWeights[best] ?? 0) ? id : best
  );
  const topFactor = appState.data.factorMeta[topFactorId];
  const sportEpochInfo = isSingleSportSelected ? model.sportEpochs?.[appState.selectedSport] : null;
  const combSum = yesterday?.combined?.summary || yesterday?.summary;
  const yCount = yesterday?.summary?.totalMatches ?? 0;
  const tFinCount = yesterday?.todayFinished?.summary?.totalMatches ?? 0;

  document.getElementById('kpi-strip').innerHTML = `
    <div class="kpi-item">
      <div class="kpi-label"><span>今日分析賽事 (${esc(todayDate)})</span><span class="mono">5 大球種</span></div>
      <div class="kpi-value tabular">${matches.length} 場</div>
      <div class="kpi-sub">單場可買 ${matches.filter((m) => m.tslMeta.isSingle).length} 場 · 須串關 ${matches.filter((m) => !m.tslMeta.isSingle).length} 場</div>
    </div>
    <div class="kpi-item">
      <div class="kpi-label"><span>昨日與今日已結束準確率</span><span class="mono">昨 ${yCount} · 今 ${tFinCount}</span></div>
      <div class="kpi-value tabular" style="color:var(--brand-emerald)">${combSum ? `${combSum.accuracy}%` : '--'}</div>
      <div class="kpi-sub">${combSum ? `命中 ${combSum.hits}/${combSum.settledCount} 場 · 模擬 ROI ${combSum.roi >= 0 ? '+' : ''}${combSum.roi}%` : '等待首次結算'}</div>
    </div>
    <div class="kpi-item">
      <div class="kpi-label"><span>今日強推 / 正期望值</span><span class="mono">+EV 篩選</span></div>
      <div class="kpi-value tabular">${highValueCount} 場</div>
      <div class="kpi-sub">正 EV 價差機會共 ${posEvCount} 場 (對比國際盤)</div>
    </div>
    <div class="kpi-item">
      <div class="kpi-label"><span>${isSingleSportSelected ? `${esc(allowedSports[appState.selectedSport].nameZh)}最高權重因子` : '五大球種獨立權重'}</span><span class="mono">Epoch #${sportEpochInfo?.epoch ?? model.epoch}</span></div>
      <div class="kpi-value" style="font-size:1.3rem">${esc(topFactor.nameZh)} <span class="mono" style="margin-left:6px">${activeWeights[topFactorId]}%</span></div>
      <div class="kpi-sub">${isSingleSportSelected ? `${esc(allowedSports[appState.selectedSport].nameZh)}專屬權重 · 每日 00:00 獨立調整` : `5 球種分別計算與每日個別調參 · 啟用 ${model.subItems.filter((s) => s.status === 'active').length} 項指標`}</div>
    </div>
  `;
}

// --- Data Source Status Strip ---
function renderSourceStrip() {
  const st = appState.data.syncStatus;
  const isWarn = (st.espnFeedsActive || 0) === 0;
  document.getElementById('source-strip').innerHTML = `
    <div class="source-strip-left">
      <span class="status-dot ${isWarn ? 'warn' : ''}"></span>
      <strong>國際盤口即時狀態：</strong>
      <span>${st.espnFeedsActive} 聯賽通道在線</span>
      <span>·</span>
      <span style="color:var(--ink-secondary)">${esc(st.tslDirectMessage)}</span>
    </div>
    <div class="mono" style="font-size:0.76rem;color:var(--ink-muted)">
      上次更新：${esc(st.lastSyncTaipei || '初始化中')} (每 12 小時自動同步：00:00 / 12:00)
    </div>
  `;
}

// --- AI Parlay Recommendations ---
function renderAiParlays() {
  const parlays = appState.data.aiParlays || [];
  const container = document.getElementById('ai-parlay-grid');
  if (parlays.length === 0) {
    container.innerHTML = `<div class="card-panel" style="grid-column:1/-1;color:var(--ink-muted)">目前尚無足夠賽事可組成推薦串關。</div>`;
    return;
  }

  container.innerHTML = parlays
    .map(
      (p, idx) => `
      <article class="parlay-rec-card">
        <div>
          <div class="parlay-rec-head">
            <span class="parlay-rec-title">${esc(p.title)}</span>
            <span class="badge ${p.legCount === 1 ? 'badge-single' : 'badge-tier-A'}">${esc(p.tag)}</span>
          </div>
          <div class="parlay-rec-legs" style="margin-top:10px">
            ${p.legs
              .map(
                (l) => `
                <div class="parlay-rec-leg">
                  <div>
                    <span class="mono" style="font-weight:700;margin-right:4px">${esc(l.eventCode)}</span>
                    <span>${esc(l.matchup)}</span>
                  </div>
                  <div class="mono" style="font-weight:700;color:var(--brand-emerald);white-space:nowrap">
                    ${esc(l.market)} ${esc(l.pick)} @${l.odds.toFixed(2)}
                  </div>
                </div>
              `
              )
              .join('')}
          </div>
        </div>
        <div class="parlay-rec-foot">
          <div class="mono">
            連乘 <strong>${p.combinedOdds}x</strong> · 過關率 ${p.combinedProb}%
          </div>
          <button class="btn btn-sm btn-primary" data-load-parlay="${idx}">帶入模擬單</button>
        </div>
      </article>
    `
    )
    .join('');

  container.querySelectorAll('[data-load-parlay]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = parlays[Number(btn.dataset.loadParlay)];
      if (!p) return;
      appState.slipLegs = p.legs.map((l) => {
        const m = appState.data.matches.find((x) => x.id === l.matchId);
        return {
          matchId: l.matchId,
          eventCode: l.eventCode,
          matchup: l.matchup,
          market: l.market,
          marketKey: m?.prediction?.recommended?.marketKey || 'moneyline',
          side: m?.prediction?.recommended?.side || 'home',
          pickLabel: l.pick,
          odds: l.odds,
          winProb: l.winProb,
          isSingle: l.isSingle,
        };
      });
      appState.slipCombos = [appState.slipLegs.length];
      renderMatchList();
      recalcSlip();
      showToast(`已將「${p.title}」帶入右側台彩串關模擬單`);
    });
  });
}

// --- Match List (Daily Coupons) ---
function getFilteredMatches() {
  let list = appState.data.matches || [];
  if (appState.selectedSport !== 'all') {
    list = list.filter((m) => m.sportId === appState.selectedSport);
  }
  if (appState.singleOnly) {
    list = list.filter((m) => m.tslMeta.isSingle);
  }
  if (appState.posEvOnly) {
    list = list.filter((m) => (m.prediction?.recommended?.ev ?? -99) > 0);
  }
  return list;
}

function formatOddsDelta(now, open) {
  if (!open || !now) return '';
  const diff = +(now - open).toFixed(2);
  if (Math.abs(diff) < 0.02) return '';
  if (diff < 0) return `<span class="odds-delta delta-down" title="較開盤 ${open.toFixed(2)} 調降">▼</span>`;
  return `<span class="odds-delta delta-up" title="較開盤 ${open.toFixed(2)} 調升">▲</span>`;
}

function isSlipSelected(matchId, marketKey, side) {
  return appState.slipLegs.some(
    (l) => l.matchId === matchId && l.marketKey === marketKey && l.side === side
  );
}

function renderMatchList() {
  const list = getFilteredMatches();
  const container = document.getElementById('match-list');
  document.getElementById('match-count-label').textContent = `（顯示 ${list.length} 場）`;

  if (list.length === 0) {
    const sportHasAny =
      appState.selectedSport === 'all' ||
      (appState.data.matches || []).some((m) => m.sportId === appState.selectedSport);
    let emptyMsg = '目前篩選條件下無符合賽事，請放寬單場或正期望值 (+EV) 篩選。';
    if (!sportHasAny && appState.selectedSport === 'baseball') {
      emptyMsg =
        '今日（48小時內）無棒球正式開盤賽事：MLB 美國職棒、NPB 日本職棒與 CPBL 中華職棒目前皆處於冬季休賽期，系統已嚴格排除 2027 年春訓預告場次，待有正式賽事開盤時將自動同步。';
    } else if (!sportHasAny && appState.selectedSport === 'tennis') {
      emptyMsg =
        '未來 48 小時內無 ATP / WTA 正式單打賽事（已自動過濾 TBD 未定對戰與取消場次），開賽前將自動同步最新盤口。';
    } else if (!sportHasAny) {
      emptyMsg = `未來 48 小時內暫無「${appState.data.allowedSports[appState.selectedSport]?.nameZh || ''}」正式開盤賽事。`;
    }
    container.innerHTML = `<div class="card-panel" style="text-align:center;color:var(--ink-secondary);line-height:1.7">${esc(emptyMsg)}</div>`;
    return;
  }

  container.innerHTML = list
    .map((m) => {
      const pred = m.prediction;
      const rec = pred.recommended;
      const isExpanded = appState.expandedMatches.has(m.id);

      const btnClass = (mk, sd) => {
        const sel = isSlipSelected(m.id, mk, sd) ? 'selected' : '';
        const ai = rec.marketKey === mk && rec.side === sd ? 'ai-pick' : '';
        return `odds-btn ${sel} ${ai}`;
      };

      const awayLineStr = m.tsl.spread.awayLine > 0 ? `+${m.tsl.spread.awayLine}` : `${m.tsl.spread.awayLine}`;
      const homeLineStr = m.tsl.spread.homeLine > 0 ? `+${m.tsl.spread.homeLine}` : `${m.tsl.spread.homeLine}`;

      return `
        <article class="match-card" data-match-id="${esc(m.id)}">
          <div class="match-top">
            <div class="match-meta-left">
              <span class="event-code">${esc(m.eventCode)}</span>
              <span class="sport-tag">${esc(m.sportZh)}</span>
              <span class="league-name">${esc(m.leagueZh)}</span>
              <span class="match-time mono">${esc(m.startTimeTaipei)} (台北)</span>
              ${m.status === 'in' ? `<span class="badge badge-live">LIVE ${esc(m.statusDetail)}</span>` : ''}
            </div>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
              ${
                m.tsl.isManualOverride
                  ? '<span class="badge badge-manual">已手動校準</span>'
                  : m.hasLiveBookmakerOdds
                    ? `<span class="badge ${/bet\s*365|unibet/i.test(m.oddsSource) ? 'badge-single' : 'badge-tier-B'}">${esc(m.oddsSource)}</span>`
                    : '<span class="badge badge-parlay">待開盤基準</span>'
              }
              ${m.tslMeta.isSingle ? '<span class="badge badge-single">單場</span>' : '<span class="badge badge-parlay">須串關(≥2)</span>'}
              ${m.tslMeta.isLiveEligible ? '<span class="badge badge-live">場中</span>' : ''}
              ${m.seasonNote ? `<span class="badge badge-parlay" title="${esc(m.seasonNote)}">預告排程</span>` : ''}
            </div>
          </div>

          <div class="match-body">
            <div class="teams-block">
              <div class="team-row">
                <div>
                  <span class="team-role">客</span>
                  <span class="team-name-zh">${esc(m.away.nameZh)}</span>
                  <span class="team-name-en">${esc(m.away.nameEn)}</span>
                  ${m.away.score !== null ? `<span class="live-score">${esc(m.away.score)}</span>` : ''}
                </div>
                <span class="team-record mono">${esc(m.away.record)}</span>
              </div>
              <div class="team-row">
                <div>
                  <span class="team-role">主</span>
                  <span class="team-name-zh">${esc(m.home.nameZh)}</span>
                  <span class="team-name-en">${esc(m.home.nameEn)}</span>
                  ${m.home.score !== null ? `<span class="live-score">${esc(m.home.score)}</span>` : ''}
                </div>
                <span class="team-record mono">${esc(m.home.record)}</span>
              </div>
              <div class="prob-bar-mini">
                <div class="prob-bar-track">
                  <div class="prob-seg-away" style="width:${pred.probabilities.away}%"></div>
                  ${pred.probabilities.draw ? `<div class="prob-seg-draw" style="width:${pred.probabilities.draw}%"></div>` : ''}
                  <div class="prob-seg-home" style="width:${pred.probabilities.home}%"></div>
                </div>
                <div class="prob-labels mono">
                  <span>客勝 ${pred.probabilities.away}%</span>
                  ${pred.probabilities.draw ? `<span>和 ${pred.probabilities.draw}%</span>` : ''}
                  <span>主勝 ${pred.probabilities.home}%</span>
                </div>
              </div>
            </div>

            <div class="markets-grid">
              <div class="market-col">
                <div class="market-col-label">不讓分${m.tslMeta.threeWay ? ' (法定時間)' : ''}</div>
                <div class="odds-btn-group">
                  <button class="${btnClass('moneyline', 'away')}" data-pick='${esc(JSON.stringify({ matchId: m.id, market: '不讓分', marketKey: 'moneyline', side: 'away', pickLabel: `客勝(${m.away.nameZh})`, odds: m.tsl.moneyline.away, winProb: pred.probabilities.away }))}'>
                    <span class="odds-side">客勝</span>
                    <span class="odds-val-wrap">${formatOddsDelta(m.tsl.moneyline.away, m.tsl.moneyline.awayOpen)}<span class="odds-val">${m.tsl.moneyline.away.toFixed(2)}</span></span>
                  </button>
                  ${
                    m.tslMeta.threeWay && m.tsl.moneyline.draw
                      ? `<button class="${btnClass('moneyline', 'draw')}" data-pick='${esc(JSON.stringify({ matchId: m.id, market: '不讓分', marketKey: 'moneyline', side: 'draw', pickLabel: '和局', odds: m.tsl.moneyline.draw, winProb: pred.probabilities.draw }))}'>
                          <span class="odds-side">和局</span>
                          <span class="odds-val-wrap"><span class="odds-val">${m.tsl.moneyline.draw.toFixed(2)}</span></span>
                        </button>`
                      : ''
                  }
                  <button class="${btnClass('moneyline', 'home')}" data-pick='${esc(JSON.stringify({ matchId: m.id, market: '不讓分', marketKey: 'moneyline', side: 'home', pickLabel: `主勝(${m.home.nameZh})`, odds: m.tsl.moneyline.home, winProb: pred.probabilities.home }))}'>
                    <span class="odds-side">主勝</span>
                    <span class="odds-val-wrap">${formatOddsDelta(m.tsl.moneyline.home, m.tsl.moneyline.homeOpen)}<span class="odds-val">${m.tsl.moneyline.home.toFixed(2)}</span></span>
                  </button>
                </div>
              </div>

              <div class="market-col">
                <div class="market-col-label">讓分盤</div>
                <div class="odds-btn-group">
                  <button class="${btnClass('spread', 'away')}" data-pick='${esc(JSON.stringify({ matchId: m.id, market: '讓分', marketKey: 'spread', side: 'away', pickLabel: `客 ${awayLineStr}`, odds: m.tsl.spread.away, winProb: pred.allMarketsEv.find((x) => x.market === '讓分' && x.side === 'away')?.winProb || 50 }))}'>
                    <span class="odds-side">客 <span class="mono">${awayLineStr}</span></span>
                    <span class="odds-val">${m.tsl.spread.away.toFixed(2)}</span>
                  </button>
                  <button class="${btnClass('spread', 'home')}" data-pick='${esc(JSON.stringify({ matchId: m.id, market: '讓分', marketKey: 'spread', side: 'home', pickLabel: `主 ${homeLineStr}`, odds: m.tsl.spread.home, winProb: pred.allMarketsEv.find((x) => x.market === '讓分' && x.side === 'home')?.winProb || 50 }))}'>
                    <span class="odds-side">主 <span class="mono">${homeLineStr}</span></span>
                    <span class="odds-val">${m.tsl.spread.home.toFixed(2)}</span>
                  </button>
                </div>
              </div>

              <div class="market-col">
                <div class="market-col-label">大小分 (${m.tsl.total.line})</div>
                <div class="odds-btn-group">
                  <button class="${btnClass('total', 'over')}" data-pick='${esc(JSON.stringify({ matchId: m.id, market: '大小', marketKey: 'total', side: 'over', pickLabel: `大 ${m.tsl.total.line}`, odds: m.tsl.total.over, winProb: pred.allMarketsEv.find((x) => x.market === '大小' && x.side === 'over')?.winProb || 50 }))}'>
                    <span class="odds-side">大 <span class="mono">${m.tsl.total.line}</span></span>
                    <span class="odds-val">${m.tsl.total.over.toFixed(2)}</span>
                  </button>
                  <button class="${btnClass('total', 'under')}" data-pick='${esc(JSON.stringify({ matchId: m.id, market: '大小', marketKey: 'total', side: 'under', pickLabel: `小 ${m.tsl.total.line}`, odds: m.tsl.total.under, winProb: pred.allMarketsEv.find((x) => x.market === '大小' && x.side === 'under')?.winProb || 50 }))}'>
                    <span class="odds-side">小 <span class="mono">${m.tsl.total.line}</span></span>
                    <span class="odds-val">${m.tsl.total.under.toFixed(2)}</span>
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div class="match-ai-bar">
            <div class="ai-rec-summary">
              <span class="badge badge-tier-${esc(pred.tierCode)}">${esc(pred.confidenceTier)}</span>
              <span>AI 推薦：<strong>${esc(rec.market)} · ${esc(rec.label)}</strong></span>
              <span class="mono">@${rec.odds.toFixed(2)}</span>
              <span class="mono">勝率 ${rec.winProb}%</span>
              <span class="mono ${rec.ev >= 0 ? 'ev-pos' : 'ev-neg'}">EV ${rec.ev >= 0 ? '+' : ''}${rec.ev}%</span>
              <span style="color:var(--ink-muted);font-size:0.78rem">(${pred.consensusCount}/${pred.factors.length} 因子同向)</span>
            </div>
            <div class="match-ai-actions">
              <button class="btn btn-sm" data-open-override="${esc(m.id)}">校準賠率</button>
              <button class="btn btn-sm" data-toggle-detail="${esc(m.id)}">${isExpanded ? '收合分析 ▲' : `${pred.factors.length}項因子與傷兵 ▼`}</button>
            </div>
          </div>

          <div class="match-details ${isExpanded ? 'open' : ''}">
            ${renderMatchDetailInner(m)}
          </div>
        </article>
      `;
    })
    .join('');

  // Bind click events
  container.querySelectorAll('[data-pick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pick = JSON.parse(btn.dataset.pick);
      toggleSlipLeg(pick);
    });
  });

  container.querySelectorAll('[data-toggle-detail]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.toggleDetail;
      if (appState.expandedMatches.has(id)) appState.expandedMatches.delete(id);
      else appState.expandedMatches.add(id);
      renderMatchList();
    });
  });

  container.querySelectorAll('[data-open-override]').forEach((btn) => {
    btn.addEventListener('click', () => openOverrideModal(btn.dataset.openOverride));
  });
}

function renderMatchDetailInner(m) {
  const pred = m.prediction;
  const injuries = m.playerIntel?.injuries || [];
  const moneyFactor = pred.factors.find((f) => f.id === 'money_flow');

  const injHtml =
    injuries.length > 0
      ? injuries
          .map(
            (block) => `
            <div style="margin-bottom:8px">
              <div style="font-size:0.76rem;font-weight:700;color:var(--ink-secondary);margin-bottom:4px">${esc(block.teamZh)} (${block.items.length} 人)</div>
              <div class="injury-list">
                ${
                  block.items.length === 0
                    ? '<div style="font-size:0.75rem;color:var(--ink-muted)">目前無回報傷兵</div>'
                    : block.items
                        .map(
                          (i) => `
                          <div class="injury-item">
                            <span>${esc(i.player)} <span style="color:var(--ink-muted)">${esc(i.position)}</span></span>
                            <span class="${/out|ir/i.test(i.status) ? 'injury-status-out' : 'injury-status-dtd'}">${esc(i.status)}${i.detail ? ` (${esc(i.detail)})` : ''}</span>
                          </div>
                        `
                        )
                        .join('')
                }
              </div>
            </div>
          `
          )
          .join('')
      : `<div style="font-size:0.78rem;color:var(--ink-muted);padding:8px;background:var(--bg-canvas);border-radius:6px">目前無新增傷兵異動；主要核心陣容依即時數據評估正常出賽。</div>`;

  const leaders = [
    ...(m.away.leaders || []).map((l) => ({ team: m.away.nameZh, ...l })),
    ...(m.home.leaders || []).map((l) => ({ team: m.home.nameZh, ...l })),
  ].slice(0, 4);

  return `
    <div class="details-grid">
      <div>
        <h4 class="detail-subtitle">${pred.factors.length} 項預測權重因子拆解（${esc(m.sportZh)}專屬權重 · 每日 00:00 獨立調整）</h4>
        <div class="factor-rows">
          ${pred.factors
            .map(
              (f) => `
              <div class="factor-row">
                <div class="factor-row-head">
                  <span>${esc(f.nameZh)} <span class="mono" style="color:var(--ink-muted);font-weight:500">(權重 ${f.weight}% · ${f.activeSubCount}項指標)</span></span>
                  <span class="mono">客 ${f.awayProb}% / 主 ${f.homeProb}%</span>
                </div>
                <div class="prob-bar-track">
                  <div class="prob-seg-away" style="width:${f.awayProb}%"></div>
                  <div class="prob-seg-home" style="width:${f.homeProb}%"></div>
                </div>
                <div class="factor-note">${esc(f.note)}</div>
              </div>
            `
            )
            .join('')}
        </div>
      </div>

      <div class="intel-box">
        <div>
          <h4 class="detail-subtitle">資金流向與盤口時間軸</h4>
          <div style="padding:10px;background:var(--bg-canvas);border-radius:6px;font-size:0.78rem;margin-bottom:10px">
            <div style="display:flex;justify-content:space-between;margin-bottom:4px">
              <span>大眾投注偏向主隊：<strong>${moneyFactor?.publicHomePct ?? 50}%</strong></span>
              <span>銳利資金偏向主隊：<strong>${moneyFactor?.sharpHomePct ?? 50}%</strong></span>
            </div>
            <div style="color:var(--ink-secondary)">國際盤參考來源：${esc(m.international.provider)} (去水勝率 客 ${Math.round(m.international.trueProb.away * 100)}% / 主 ${Math.round(m.international.trueProb.home * 100)}%)</div>
          </div>
          <div class="odds-timeline-mini">
            ${(m.oddsHistory || [])
              .map(
                (snap) => `
                <span class="odds-snap-chip">${esc(snap.time)} 客${snap.tslMlAway.toFixed(2)} / 主${snap.tslMlHome.toFixed(2)}</span>
              `
              )
              .join('')}
          </div>
        </div>

        <div>
          <h4 class="detail-subtitle">賽前球員傷兵與核心數據</h4>
          ${injHtml}
          ${
            leaders.length > 0
              ? `<div style="margin-top:8px;display:flex;flex-wrap:wrap;gap:6px">
                  ${leaders
                    .map(
                      (l) =>
                        `<span class="odds-snap-chip" style="font-family:var(--font-sans)">${esc(l.team)} · ${esc(l.player)} (${esc(l.category)} ${esc(l.value)})</span>`
                    )
                    .join('')}
                </div>`
              : ''
          }
        </div>
      </div>
    </div>
  `;
}

// --- Taiwan Sports Lottery Parlay Slip Logic ---
function toggleSlipLeg(pick) {
  const m = appState.data.matches.find((x) => x.id === pick.matchId);
  if (!m) return;

  const exactIdx = appState.slipLegs.findIndex(
    (l) => l.matchId === pick.matchId && l.marketKey === pick.marketKey && l.side === pick.side
  );
  if (exactIdx >= 0) {
    appState.slipLegs.splice(exactIdx, 1);
  } else {
    // TSL Rule: No same-match parlay -> replace existing pick for same match automatically
    const sameMatchIdx = appState.slipLegs.findIndex((l) => l.matchId === pick.matchId);
    const newLeg = {
      matchId: m.id,
      eventCode: m.eventCode,
      matchup: `${m.away.nameZh} @ ${m.home.nameZh}`,
      market: pick.market,
      marketKey: pick.marketKey,
      side: pick.side,
      pickLabel: pick.pickLabel,
      odds: pick.odds,
      winProb: pick.winProb,
      isSingle: m.tslMeta.isSingle,
    };
    if (sameMatchIdx >= 0) {
      appState.slipLegs[sameMatchIdx] = newLeg;
      showToast(`依台彩同場不可互串規則，已替換賽事 ${m.eventCode} 選項`);
    } else {
      if (appState.slipLegs.length >= 12) {
        showToast('台灣運彩單張最多串 12 關');
        return;
      }
      appState.slipLegs.push(newLeg);
    }
  }

  // Default combo selection to N-leg straight parlay
  appState.slipCombos = appState.slipLegs.length > 0 ? [appState.slipLegs.length] : [];
  renderMatchList();
  recalcSlip();
}

function localCombinations(arr, k) {
  if (k === 0) return [[]];
  if (arr.length < k) return [];
  const res = [];
  const run = (start, cur) => {
    if (cur.length === k) {
      res.push([...cur]);
      return;
    }
    for (let i = start; i < arr.length; i++) {
      cur.push(arr[i]);
      run(i + 1, cur);
      cur.pop();
    }
  };
  run(0, []);
  return res;
}

function calculateTslParlayLocal(legs, comboSizes, unitStake) {
  const errors = [];
  if (legs.length > 12) errors.push('台灣運彩最多僅能串 12 關。');
  const hasNonSingle = legs.some((l) => !l.isSingle);
  const validSizes = (comboSizes.length > 0 ? comboSizes : [legs.length]).filter(
    (k) => k >= 1 && k <= legs.length
  );
  if (validSizes.includes(1) && hasNonSingle) {
    errors.push('所選賽事包含「須串關」場次，不可選擇過1關(單場)，最少須過2關。');
  }
  const stake = Math.max(10, Math.floor(Number(unitStake || 100) / 10) * 10);
  let totalCombos = 0;
  let maxPotentialPayout = 0;
  let expectedReturn = 0;
  for (const k of validSizes) {
    const combos = localCombinations(legs, k);
    totalCombos += combos.length;
    for (const c of combos) {
      const multOdds = c.reduce((a, b) => a * Number(b.odds || 1), 1);
      const multProb = c.reduce((a, b) => a * (Number(b.winProb || 50) / 100), 1);
      maxPotentialPayout += Math.round(stake * multOdds);
      expectedReturn += stake * multOdds * multProb;
    }
  }
  const totalCost = totalCombos * stake;
  if (legs.length > 0 && totalCost < 100) {
    errors.push('台灣運彩每筆投注總金額最低須滿 NT$100 元。');
  }
  if (totalCost > 100000) {
    errors.push('單筆投注最高限額為 NT$100,000 元。');
  }
  const capped = Math.min(20000000, Math.round(maxPotentialPayout));
  const evPct = totalCost > 0 ? +(((expectedReturn - totalCost) / totalCost) * 100).toFixed(2) : 0;
  return {
    valid: errors.length === 0 && legs.length > 0,
    errors,
    legCount: legs.length,
    totalCombos,
    unitStake: stake,
    totalCost,
    maxPotentialPayout: capped,
    expectedReturn: Math.round(expectedReturn),
    evPct,
  };
}

async function recalcSlip() {
  if (appState.slipLegs.length === 0) {
    appState.slipCalc = null;
    renderParlaySlip();
    return;
  }
  // Instant local TSL rule computation
  appState.slipCalc = calculateTslParlayLocal(
    appState.slipLegs,
    appState.slipCombos,
    appState.slipUnitStake
  );
  renderParlaySlip();
  try {
    const serverCalc = await apiFetch('/api/parlay/calculate', {
      method: 'POST',
      body: JSON.stringify({
        legs: appState.slipLegs,
        comboSizes: appState.slipCombos,
        unitStake: appState.slipUnitStake,
      }),
    });
    appState.slipCalc = serverCalc;
    renderParlaySlip();
  } catch {
    // Keep instant local TSL calculation if network/proxy blocks POST
  }
}

function renderParlaySlip() {
  const fabCount = document.getElementById('mobile-fab-count');
  if (fabCount) fabCount.textContent = String(appState.slipLegs.length);
  const body = document.getElementById('slip-body');
  if (appState.slipLegs.length === 0) {
    body.innerHTML = `
      <div class="slip-empty">
        點選左側賽事表任一賠率按鈕，即可依照台灣運彩官方規則計算單場、過關組合(C(n,k))、派彩金額與 AI 預期報酬。
      </div>
      <div class="tsl-rules-note">
        <strong>台灣運彩官方規則檢核：</strong><br/>
        • 每組合 NT$10 倍數，單筆最低 NT$100，最高 NT$100,000<br/>
        • 單場賽事可過1關；非單場賽事須至少串2關，最多12關<br/>
        • 同場賽事不可互串；獎金四捨五入至元，上限 NT$2,000 萬
      </div>
    `;
    return;
  }

  const n = appState.slipLegs.length;
  const hasNonSingle = appState.slipLegs.some((l) => !l.isSingle);
  const calc = appState.slipCalc;

  const comboButtons = [];
  for (let k = 1; k <= Math.min(n, 6); k++) {
    const disabled = k === 1 && hasNonSingle;
    const active = appState.slipCombos.includes(k);
    comboButtons.push(`
      <button class="combo-chip ${active ? 'active' : ''}" data-combo-k="${k}" ${disabled ? 'disabled title="含須串關場次不可過1關"' : ''}>
        ${k === 1 ? '單場(過1關)' : `過${k}關`}
      </button>
    `);
  }
  if (n > 6) {
    const active = appState.slipCombos.includes(n);
    comboButtons.push(`<button class="combo-chip ${active ? 'active' : ''}" data-combo-k="${n}">過${n}關</button>`);
  }

  body.innerHTML = `
    <div class="slip-legs">
      ${appState.slipLegs
        .map(
          (l, idx) => `
          <div class="slip-leg">
            <div class="slip-leg-info">
              <div><span class="mono" style="font-weight:700">${esc(l.eventCode)}</span> ${esc(l.matchup)} ${l.isSingle ? '<span class="badge badge-single">單場</span>' : '<span class="badge badge-parlay">須串</span>'}</div>
              <div style="margin-top:3px;color:var(--brand-emerald);font-weight:700">${esc(l.market)} · ${esc(l.pickLabel)} <span class="mono">@${Number(l.odds).toFixed(2)}</span></div>
            </div>
            <button class="slip-leg-remove" data-remove-leg="${idx}" aria-label="移除">✕</button>
          </div>
        `
        )
        .join('')}
    </div>

    <div>
      <div style="font-size:0.76rem;font-weight:700;color:var(--ink-secondary);margin-bottom:6px">選擇過關組合 (可複選，例：3關+2關)</div>
      <div class="combo-picker">${comboButtons.join('')}</div>
    </div>

    <div class="stake-row">
      <label for="slip-stake-input" style="font-size:0.8rem;font-weight:700;white-space:nowrap">每組合投注 (NT$)</label>
      <input id="slip-stake-input" type="number" min="10" step="10" max="100000" value="${appState.slipUnitStake}" class="input-field" style="width:130px;text-align:right" />
    </div>

    ${
      calc && calc.errors && calc.errors.length > 0
        ? `<div class="slip-errors">${calc.errors.map((e) => `• ${esc(e)}`).join('<br/>')}</div>`
        : ''
    }

    ${
      calc
        ? `
        <div class="slip-summary">
          <div class="slip-sum-row"><span>總組合數</span><strong class="mono">${calc.totalCombos} 組</strong></div>
          <div class="slip-sum-row"><span>投注總金額</span><strong class="mono">NT$ ${calc.totalCost.toLocaleString()}</strong></div>
          <div class="slip-sum-row"><span>AI 預估期望回收</span><span class="mono">NT$ ${calc.expectedReturn.toLocaleString()} (${calc.evPct >= 0 ? '+' : ''}${calc.evPct}%)</span></div>
          <div class="slip-sum-row" style="margin-top:4px;padding-top:6px;border-top:1px solid var(--border-hairline)">
            <strong>全過最高獎金</strong>
            <span class="slip-payout-big mono">NT$ ${calc.maxPotentialPayout.toLocaleString()}</span>
          </div>
        </div>
      `
        : ''
    }

    <div class="tsl-rules-note">
      獎金四捨五入至元；此處為策略分析與官方規則試算工具，實際下注請至台灣運彩官網或合法經銷商。
    </div>
  `;

  body.querySelectorAll('[data-remove-leg]').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.slipLegs.splice(Number(btn.dataset.removeLeg), 1);
      appState.slipCombos = appState.slipLegs.length > 0 ? [appState.slipLegs.length] : [];
      renderMatchList();
      recalcSlip();
    });
  });

  body.querySelectorAll('[data-combo-k]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = Number(btn.dataset.comboK);
      const idx = appState.slipCombos.indexOf(k);
      if (idx >= 0 && appState.slipCombos.length > 1) {
        appState.slipCombos.splice(idx, 1);
      } else if (idx < 0) {
        appState.slipCombos.push(k);
      }
      recalcSlip();
    });
  });

  const stakeInput = document.getElementById('slip-stake-input');
  if (stakeInput) {
    stakeInput.addEventListener('change', () => {
      const val = Math.max(10, Math.floor(Number(stakeInput.value || 100) / 10) * 10);
      appState.slipUnitStake = val;
      recalcSlip();
    });
  }
}

// --- TAB 2: Yesterday & Today Finished Results & Accuracy ---
function renderYesterdayTab() {
  const y = appState.data.yesterday;
  if (!y || !y.summary) return;
  const { allowedSports, model, factorMeta, todayDate } = appState.data;

  const yDate = y.date || appState.data.yesterdayDate || '--';
  const tDate = y.todayDate || todayDate || '--';

  const yesterdayView = {
    matches: y.matches || [],
    summary: y.summary,
  };
  const todayView = y.todayFinished || {
    date: tDate,
    matches: [],
    summary: {
      totalMatches: 0,
      settledCount: 0,
      hits: 0,
      misses: 0,
      pushes: 0,
      accuracy: 0,
      roi: 0,
      netProfitUnits: 0,
      actualPrematchCount: 0,
      baselineEvalCount: 0,
      bySport: SPORT_ORDER.map((sId) => ({
        sportId: sId,
        sportZh: allowedSports[sId].nameZh,
        total: 0,
        hits: 0,
        accuracy: null,
        byFactor: [],
      })),
      byFactor: FACTOR_ORDER.map((fId) => ({
        id: fId,
        nameZh: factorMeta[fId].nameZh,
        total: 0,
        hits: 0,
        accuracy: 50.0,
      })),
      byFactorBySport: {},
    },
  };
  const combinedView = y.combined || yesterdayView;

  const scope = ['combined', 'today', 'yesterday'].includes(appState.selectedYesterdayScope)
    ? appState.selectedYesterdayScope
    : 'combined';
  appState.selectedYesterdayScope = scope;

  const activeView =
    scope === 'today' ? todayView : scope === 'yesterday' ? yesterdayView : combinedView;
  const s = activeView.summary;
  const activeMatches = activeView.matches || [];

  const scopeLabel =
    scope === 'today'
      ? `今日已結束 (${tDate})`
      : scope === 'yesterday'
        ? `昨日結果 (${yDate})`
        : `昨日 (${yDate}) ＋ 今日已結束 (${tDate})`;

  const scopePillsEl = document.getElementById('yesterday-scope-pills');
  if (scopePillsEl) {
    const scopeOptions = [
      { id: 'combined', label: `全部：昨日＋今日已結束 (${combinedView.summary.totalMatches} 場)` },
      { id: 'today', label: `今日已結束 ${tDate} (${todayView.summary.totalMatches} 場)` },
      { id: 'yesterday', label: `昨日結果 ${yDate} (${yesterdayView.summary.totalMatches} 場 · 調參基準)` },
    ];
    scopePillsEl.innerHTML = scopeOptions
      .map(
        (opt) => `
        <button type="button" class="sub-sport-pill ${scope === opt.id ? 'active' : ''}" data-y-scope="${opt.id}">
          ${esc(opt.label)}
        </button>
      `
      )
      .join('');
    scopePillsEl.querySelectorAll('[data-y-scope]').forEach((btn) => {
      btn.addEventListener('click', () => {
        appState.selectedYesterdayScope = btn.dataset.yScope;
        renderYesterdayTab();
      });
    });
  }

  const srcLabel =
    (s.actualPrematchCount || 0) > 0
      ? `實際賽前封存預測 ${s.actualPrematchCount} 場${s.baselineEvalCount ? ` / 基準回溯 ${s.baselineEvalCount} 場` : ''}`
      : '基準回溯結算（今日賽前預測已封存，完賽即自動改採實際賽前預測核對）';
  document.getElementById('yesterday-meta').textContent = `統計區間：${scopeLabel} · 最近更新：${y.settledAt || '--'} (台北時間) · ${srcLabel}`;

  const kpiPrefix = scope === 'today' ? '今日已完賽' : scope === 'yesterday' ? '昨日完賽' : '昨＋今已完賽';
  const kpiDateTag = scope === 'today' ? tDate : scope === 'yesterday' ? yDate : `${yDate.slice(5)} ~ ${tDate.slice(5)}`;
  const bestF = [...(s.byFactor || [])].sort((a, b) => (b.accuracy ?? 0) - (a.accuracy ?? 0))[0];

  document.getElementById('yesterday-kpis').innerHTML = `
    <div class="kpi-item">
      <div class="kpi-label"><span>${kpiPrefix}總結算</span><span class="mono">${esc(kpiDateTag)}</span></div>
      <div class="kpi-value tabular">${s.totalMatches} 場</div>
      <div class="kpi-sub">命中 ${s.hits} · 未命中 ${s.misses} · 走盤 ${s.pushes}</div>
    </div>
    <div class="kpi-item">
      <div class="kpi-label"><span>${kpiPrefix}整體準確率</span><span class="mono">HIT RATE</span></div>
      <div class="kpi-value tabular" style="color:var(--brand-emerald)">${s.settledCount > 0 ? `${s.accuracy}%` : '--'}</div>
      <div class="kpi-sub">已排除走盤場次 (${s.settledCount} 場有效)</div>
    </div>
    <div class="kpi-item">
      <div class="kpi-label"><span>均注模擬投資報酬率</span><span class="mono">ROI</span></div>
      <div class="kpi-value tabular" style="color:${s.roi >= 0 ? 'var(--brand-emerald)' : 'var(--brand-crimson)'}">${s.settledCount > 0 ? `${s.roi >= 0 ? '+' : ''}${s.roi}%` : '--'}</div>
      <div class="kpi-sub">單注淨損益 ${s.netProfitUnits >= 0 ? '+' : ''}${s.netProfitUnits} 單位</div>
    </div>
    <div class="kpi-item">
      <div class="kpi-label"><span>區間最強預測因子</span><span class="mono">ATTRIBUTION</span></div>
      ${
        bestF && bestF.total > 0
          ? `<div class="kpi-value" style="font-size:1.3rem">${esc(bestF.nameZh)}</div><div class="kpi-sub mono">單項準確率 ${bestF.accuracy}% (${bestF.hits}/${bestF.total})</div>`
          : `<div class="kpi-value" style="font-size:1.2rem;color:var(--ink-muted)">尚無完賽</div><div class="kpi-sub mono">待比賽結束自動統計</div>`
      }
    </div>
  `;

  const sportTitleEl = document.getElementById('yesterday-sport-bars-title');
  if (sportTitleEl) {
    sportTitleEl.textContent =
      scope === 'today'
        ? '五大球種今日已結束命中率'
        : scope === 'yesterday'
          ? '五大球種昨日命中率'
          : '五大球種命中率（昨日＋今日已結束）';
  }

  const emptySportText = scope === 'today' ? '今日尚無完賽' : '區間無完賽/休賽期';
  document.getElementById('yesterday-sport-bars').innerHTML = (s.bySport || [])
    .map(
      (sp) => `
      <div class="bar-row">
        <div class="bar-head">
          <span>${esc(sp.sportZh)}</span>
          <span class="mono">${sp.total > 0 ? `${sp.accuracy}% (${sp.hits}/${sp.total})` : emptySportText}</span>
        </div>
        <div class="bar-track">
          <div class="bar-fill" style="width:${sp.accuracy ?? 0}%;background:var(--brand-emerald)"></div>
        </div>
      </div>
    `
    )
    .join('');

  // Per-sport factor attribution pills
  const yFactorPillsEl = document.getElementById('yesterday-factor-sport-pills');
  if (yFactorPillsEl) {
    const sportPills = [
      { id: 'all', label: '全部匯總' },
      ...SPORT_ORDER.map((id) => ({ id, label: allowedSports[id].nameZh })),
    ];
    yFactorPillsEl.innerHTML = sportPills
      .map(
        (p) => `
        <button type="button" class="sub-sport-pill ${appState.selectedYesterdayFactorSport === p.id ? 'active' : ''}" data-y-factor-sport="${p.id}">
          ${esc(p.label)}
        </button>
      `
      )
      .join('');
    yFactorPillsEl.querySelectorAll('[data-y-factor-sport]').forEach((btn) => {
      btn.addEventListener('click', () => {
        appState.selectedYesterdayFactorSport = btn.dataset.yFactorSport;
        renderYesterdayTab();
      });
    });
  }

  const selFSport = appState.selectedYesterdayFactorSport;
  const factorList =
    selFSport !== 'all' && s.byFactorBySport?.[selFSport]
      ? s.byFactorBySport[selFSport]
      : s.byFactor;
  const factorWeights =
    selFSport !== 'all' ? getSportWeightsFromModel(model, selFSport) : model.weights;
  const hasSportFactorData = (factorList || []).some((f) => (f.total || 0) > 0);

  document.getElementById('yesterday-factor-bars').innerHTML = !hasSportFactorData
    ? `<div style="padding:14px;background:var(--bg-canvas);border-radius:6px;font-size:0.82rem;color:var(--ink-secondary)">
        ${
          selFSport !== 'all'
            ? `「${esc(allowedSports[selFSport]?.nameZh)}」於此區間尚無完賽場次，每日 00:00 若昨日無完賽將自動維持既有專屬權重。`
            : '此區間尚無已結束賽事，待比賽結束後將每 12 小時自動更新統計（或手動點「立即同步賠率」）。'
        }
      </div>`
    : factorList
        .filter((f) => selFSport !== 'all' || !factorMeta[f.id]?.sportsOnly || (f.total || 0) > 0)
        .map((f) => {
          const meta = factorMeta[f.id];
          const isBasketballOnly = Boolean(meta?.sportsOnly?.includes('basketball'));
          const wVal =
            selFSport !== 'all'
              ? factorWeights[f.id]
              : isBasketballOnly
                ? getSportWeightsFromModel(model, 'basketball')[f.id]
                : factorWeights[f.id];
          const weightLabel =
            selFSport !== 'all'
              ? `${allowedSports[selFSport].nameZh}現權重`
              : isBasketballOnly
                ? '籃球專屬權重'
                : '五球種均權重';
          const accVal = f.accuracy ?? 0;
          return `
            <div class="bar-row">
              <div class="bar-head">
                <span>${esc(f.nameZh)} <span class="mono" style="color:var(--ink-muted);font-weight:500">(${weightLabel} ${wVal ?? '--'}%)</span></span>
                <span class="mono">${f.total > 0 ? `${accVal}% (${f.hits}/${f.total})` : '-- (0/0)'}</span>
              </div>
              <div class="bar-track">
                <div class="bar-fill" style="width:${f.total > 0 ? accVal : 0}%;background:${meta?.color || 'var(--brand-slate)'}"></div>
              </div>
            </div>
          `;
        })
        .join('');

  const tableTitleEl = document.getElementById('yesterday-table-title');
  if (tableTitleEl) {
    tableTitleEl.textContent =
      scope === 'today'
        ? `今日已結束賽事明細 (${activeMatches.length} 場)`
        : scope === 'yesterday'
          ? `昨日完賽預測明細 (${activeMatches.length} 場)`
          : `昨日與今日已結束賽事明細 (${activeMatches.length} 場)`;
  }

  const tbodyEl = document.getElementById('yesterday-table-body');
  if (activeMatches.length === 0) {
    tbodyEl.innerHTML = `<tr><td colspan="9" style="text-align:center;color:var(--ink-muted);padding:20px">此區間目前尚無已結束比賽，系統每 12 小時自動同步（00:00 / 12:00），亦可手動點「立即同步賠率」。</td></tr>`;
    return;
  }

  tbodyEl.innerHTML = activeMatches
    .map((m) => {
      const isToday = m.resultBucket === 'today';
      const bucketBadge = isToday
        ? `<span class="badge badge-single">今日已結束</span>`
        : `<span class="badge badge-parlay">昨日</span>`;
      const archivedStamp = m.archivedAt ? ` (${String(m.archivedAt).slice(5, 16)})` : '';
      const initialNote = m.initialPick
        ? `<br/><span style="font-size:0.68rem;color:var(--ink-muted)">開盤初推：${esc(m.initialPick)}</span>`
        : '';
      const srcTag =
        m.predictionSource === 'actual_prematch'
          ? `<br/><span style="font-size:0.7rem;color:var(--brand-emerald)" title="開賽前已自動鎖定封存，與開賽前顯示的推薦完全一致">✓ 賽前真實封存${esc(archivedStamp)}</span>${initialNote}`
          : `<br/><span style="font-size:0.7rem;color:var(--brand-amber)" title="此場次開賽前尚未留存封存紀錄（例如 Render 免費方案重啟／重新部署清空暫存，或系統首次啟動前已完賽），故以賽後基準回溯估算，可能與開賽前盤口推薦略有差異">⚠ 無賽前存檔（賽後回溯估算）</span>`;
      return `
      <tr>
        <td>
          ${bucketBadge}
          <div class="mono" style="font-size:0.74rem;color:var(--ink-muted);margin-top:3px">${esc(m.startTimeTaipei || m.date || '')} · #${esc(m.eventCode)}</div>
        </td>
        <td><strong>${esc(m.sportZh)}</strong><br/><span style="font-size:0.74rem;color:var(--ink-muted)">${esc(m.leagueZh)}</span></td>
        <td>${esc(m.away.nameZh)} <span style="color:var(--ink-muted)">@</span> ${esc(m.home.nameZh)}</td>
        <td class="mono" style="font-weight:700">${esc(m.finalScoreText)}</td>
        <td>${esc(m.predictedPick)}${srcTag}</td>
        <td class="mono">${Number(m.predictedOdds).toFixed(2)}</td>
        <td class="mono">${m.predictedProb}%</td>
        <td><span class="badge res-${esc(m.result)}">${m.result === 'hit' ? '命中' : m.result === 'miss' ? '未命中' : '走盤'}</span></td>
        <td class="mono" style="font-weight:700;color:${m.profitUnit > 0 ? 'var(--brand-emerald)' : m.profitUnit < 0 ? 'var(--brand-crimson)' : 'var(--ink-muted)'}">${m.profitUnit > 0 ? '+' : ''}${m.profitUnit.toFixed(2)}u</td>
      </tr>
    `;
    })
    .join('');
}

// --- TAB 3: Weights, Sub-items & Rolling Engine ---
function renderModelTab() {
  const { model, factorMeta, allowedSports } = appState.data;
  const activeSportId = SPORT_ORDER.includes(appState.selectedModelSport)
    ? appState.selectedModelSport
    : 'basketball';
  appState.selectedModelSport = activeSportId;
  const activeSportMeta = allowedSports[activeSportId];
  const activeSportWeights = getSportWeightsFromModel(model, activeSportId);
  const activeSportEpoch = model.sportEpochs?.[activeSportId] || { epoch: model.epoch, lastAdjustedDate: null };

  if (!appState.draftWeightsBySport[activeSportId]) {
    appState.draftWeightsBySport[activeSportId] = { ...activeSportWeights };
  }
  const draftWeights = appState.draftWeightsBySport[activeSportId];

  const settledDates = model.settledResultDates || [];
  const yDate = appState.data.yesterday?.date || appState.data.yesterdayDate;
  const alreadySettledYesterday = Boolean(yDate && settledDates.includes(yDate));
  const archivedCount = appState.data.archivedPredictionsCount || 0;

  document.getElementById('model-epoch-meta').textContent =
    `整體調參次數：Epoch #${model.epoch}（已實際結算 ${settledDates.length} 天） · 已封存今日賽前預測 ${archivedCount} 場供明日結算 · 上次調參：${model.lastDailyRunAt || '尚未執行（目前為預設基準）'}`;

  // Lock daily-cycle buttons if yesterday's date has already been applied (prevents double-counting!)
  for (const btnId of ['btn-run-daily-cycle', 'btn-run-daily-cycle-2']) {
    const btn = document.getElementById(btnId);
    if (!btn) continue;
    if (alreadySettledYesterday) {
      btn.disabled = true;
      btn.textContent = `✓ ${yDate} 賽果已調參（等待明日新賽果）`;
    } else {
      btn.disabled = false;
      btn.textContent = `依 ${yDate || '昨日'} 實際賽果執行調參（每日一次）`;
    }
  }

  // 5-Sport Independent Weights Matrix Overview (includes Basketball-specific 3P% column)
  const matrixEl = document.getElementById('sport-weights-matrix');
  if (matrixEl) {
    matrixEl.innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>運動項目</th>
            ${ALL_FACTOR_ORDER.map((fId) => {
              const fm = factorMeta[fId];
              const badge = fm?.sportsOnly ? '<div style="font-size:0.65rem;font-weight:600;opacity:0.8">籃球專屬</div>' : '';
              return `<th style="color:${fm?.color || 'var(--ink-primary)'}">${esc(fm?.nameZh || fId)}${badge}</th>`;
            }).join('')}
            <th>球種版本</th>
            <th>最近調參日</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          ${SPORT_ORDER.map((sId) => {
            const sp = allowedSports[sId];
            const w = getSportWeightsFromModel(model, sId);
            const ep = model.sportEpochs?.[sId];
            const isSel = sId === activeSportId;
            const sportFactors = getFactorOrderForSport(sId);
            const maxF = sportFactors.reduce((best, id) => ((w[id] ?? 0) > (w[best] ?? 0) ? id : best));
            return `
              <tr class="sport-matrix-row ${isSel ? 'is-selected' : ''}" data-select-model-sport="${sId}">
                <td><strong>${esc(sp.nameZh)}</strong> <span style="font-size:0.72rem;color:var(--ink-muted)">${esc(sp.leagues.slice(0, 2).join('/'))}</span></td>
                ${ALL_FACTOR_ORDER.map((fId) => {
                  if (!sportFactors.includes(fId)) {
                    return `<td class="mono" style="color:var(--ink-muted)">—</td>`;
                  }
                  const isMax = fId === maxF;
                  return `<td class="mono" style="${isMax ? `font-weight:800;color:${factorMeta[fId]?.color}` : ''}">${Number(w[fId] ?? 0).toFixed(1)}%</td>`;
                }).join('')}
                <td class="mono">Epoch #${ep?.epoch ?? 0}</td>
                <td class="mono" style="font-size:0.76rem;color:var(--ink-secondary)">${esc(ep?.lastAdjustedDate || '預設基準')}</td>
                <td><button type="button" class="btn btn-sm ${isSel ? 'btn-primary' : ''}" data-select-model-sport="${sId}">${isSel ? '編輯中' : '檢視/微調'}</button></td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    `;
    matrixEl.querySelectorAll('[data-select-model-sport]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        appState.selectedModelSport = el.dataset.selectModelSport;
        renderModelTab();
      });
    });
  }

  // Sport selector pills for slider & chart
  const modelPillsEl = document.getElementById('model-sport-pills');
  if (modelPillsEl) {
    modelPillsEl.innerHTML = SPORT_ORDER.map((sId) => {
      const sp = allowedSports[sId];
      const ep = model.sportEpochs?.[sId];
      return `
        <button type="button" class="sub-sport-pill ${sId === activeSportId ? 'active' : ''}" data-model-sport-pill="${sId}">
          <span>${esc(sp.nameZh)}</span>
          <span class="mono" style="opacity:0.85;font-size:0.7rem">#${ep?.epoch ?? 0}</span>
        </button>
      `;
    }).join('');
    modelPillsEl.querySelectorAll('[data-model-sport-pill]').forEach((btn) => {
      btn.addEventListener('click', () => {
        appState.selectedModelSport = btn.dataset.modelSportPill;
        renderModelTab();
      });
    });
  }

  const activeFactorOrder = getFactorOrderForSport(activeSportId);
  const factorCountZh = activeFactorOrder.length === 6 ? '六項' : '五大';

  // Update dynamic titles & button text for the selected sport
  const weightCardTitle = document.getElementById('model-weight-card-title');
  if (weightCardTitle) {
    weightCardTitle.textContent = `${activeSportMeta.nameZh}專屬${factorCountZh}核心權重配置 (總和 100%)`;
  }
  const weightCardSub = document.getElementById('model-weight-card-sub');
  if (weightCardSub) {
    weightCardSub.textContent = `球種獨立版本 Epoch #${activeSportEpoch.epoch} · 最近調參日：${activeSportEpoch.lastAdjustedDate || '尚未有完賽調參（維持預設）'} · 僅影響${activeSportMeta.nameZh}賽事預測`;
  }
  const evoTitle = document.getElementById('evolution-chart-title');
  if (evoTitle) {
    evoTitle.textContent = `${activeSportMeta.nameZh}權重演進與每日準確率走勢`;
  }
  const btnReset = document.getElementById('btn-reset-weights');
  if (btnReset) btnReset.textContent = `恢復${activeSportMeta.nameZh}預設`;
  const btnSave = document.getElementById('btn-save-weights');
  if (btnSave) btnSave.textContent = `套用「${activeSportMeta.nameZh}」權重並重算預測`;

  // Weight sliders for the selected sport (6 sliders for basketball, 5 for other sports)
  const slidersEl = document.getElementById('weight-sliders');
  const sliderMin = activeFactorOrder.length >= 6 ? 6 : 8;
  slidersEl.innerHTML = activeFactorOrder.map((id) => {
    const meta = factorMeta[id];
    const val = draftWeights[id] ?? activeSportWeights[id] ?? meta?.defaultWeight ?? 14;
    const exclusiveTag = meta?.sportsOnly
      ? `<span class="badge badge-tier-B" style="margin-left:5px;font-size:0.64rem">籃球專屬</span>`
      : '';
    return `
      <div class="weight-slider-row">
        <div>
          <strong style="font-size:0.86rem;color:${meta.color}">${esc(meta.nameZh)}</strong>${exclusiveTag}
          <div style="font-size:0.7rem;color:var(--ink-muted)">${esc(activeSportMeta.nameZh)}目前 ${activeSportWeights[id] ?? val}%</div>
        </div>
        <input type="range" min="${sliderMin}" max="36" step="0.5" value="${val}" data-weight-slider="${id}" />
        <span class="mono" id="slider-val-${id}" style="text-align:right;font-weight:700">${Number(val).toFixed(1)}%</span>
      </div>
    `;
  }).join('');

  slidersEl.querySelectorAll('[data-weight-slider]').forEach((input) => {
    input.addEventListener('input', () => {
      const id = input.dataset.weightSlider;
      appState.draftWeightsBySport[activeSportId][id] = parseFloat(input.value);
      document.getElementById(`slider-val-${id}`).textContent = `${appState.draftWeightsBySport[activeSportId][id].toFixed(1)}%`;
      updateWeightSumIndicator();
    });
  });
  updateWeightSumIndicator();

  // SVG Evolution Chart for the selected sport
  renderEvolutionChart(model.dailyHistory || [], factorMeta, activeSportId, activeSportMeta.nameZh);

  // Sub-items Manager
  const subGrid = document.getElementById('subitems-grid');
  subGrid.innerHTML = (model.subItems || [])
    .map((s) => {
      const fMeta = factorMeta[s.factor];
      const statusBadge =
        s.status === 'active'
          ? '<span class="badge badge-single">啟用中</span>'
          : s.status === 'candidate'
            ? '<span class="badge badge-tier-B">候選池</span>'
            : '<span class="badge badge-parlay">已停用</span>';
      return `
        <div class="subitem-card ${s.status !== 'active' ? 'is-pruned' : ''}">
          <div class="subitem-top">
            <span class="subitem-name">${esc(s.nameZh)}</span>
            ${statusBadge}
          </div>
          <div class="subitem-meta">
            <span>歸屬：<strong style="color:${fMeta?.color}">${esc(fMeta?.shortZh || s.factor)}</strong></span>
            <span class="mono">滾動命中率 <strong>${s.rollingAccuracy}%</strong> (${s.sampleSize}場)</span>
          </div>
          <div class="subitem-meta" style="margin-top:4px">
            <span style="font-size:0.72rem;color:var(--ink-muted)">${s.addedDate ? `啟用日 ${esc(s.addedDate)}` : '待 00:00 自動評估納入'}</span>
            <button class="btn btn-sm" data-toggle-sub="${esc(s.id)}">${s.status === 'active' ? '移除停用' : '啟用納入'}</button>
          </div>
        </div>
      `;
    })
    .join('');

  subGrid.querySelectorAll('[data-toggle-sub]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await apiFetch(`/api/model/subitems/${btn.dataset.toggleSub}/toggle`, { method: 'POST' });
        showToast('已更新參考項目並重新計算今日預測');
        await loadOverview();
      } catch (err) {
        showToast(`更新失敗：${err.message}`);
      }
    });
  });

  // Audit Log (with per-sport adjustment breakdown)
  const logEl = document.getElementById('audit-log-list');
  const logs = model.adjustmentLog || [];
  logEl.innerHTML = logs.length === 0
    ? '<div style="padding:14px;background:var(--bg-canvas);border-radius:6px;font-size:0.84rem;color:var(--ink-secondary)">目前五大球種皆處於<strong>乾淨預設權重基準（Epoch #0）</strong>，尚未套用任何歷史調參。每日 00:00（或手動執行一次）後將僅依據實際賽果逐日記錄於此。</div>'
    : logs
    .map((entry) => {
      const hasPerSport = entry.sportAdjustments && typeof entry.sportAdjustments === 'object';
      const perSportHtml = hasPerSport
        ? `<div class="audit-sport-grid">
            ${SPORT_ORDER.map((sId) => {
              const sa = entry.sportAdjustments[sId];
              if (!sa) return '';
              const sportFactors = getFactorOrderForSport(sId);
              return `
                <div class="audit-sport-card ${sa.adjusted ? '' : 'is-unchanged'}">
                  <div class="audit-sport-head">
                    <strong>${esc(sa.sportZh)}</strong>
                    ${
                      sa.adjusted
                        ? `<span class="badge badge-single">已獨立調參${sa.accuracy !== null && sa.accuracy !== undefined ? ` · ${sa.accuracy}%` : ''}</span>`
                        : '<span class="badge badge-parlay">無完賽維持</span>'
                    }
                  </div>
                  <div style="font-size:0.73rem;color:var(--ink-secondary)">${esc(sa.reason)}</div>
                  ${
                    sa.adjusted
                      ? `<div class="delta-chips" style="margin-top:2px">
                          ${sportFactors.map((id) => {
                            const d = sa.weightDeltas?.[id] ?? 0;
                            const color = d > 0 ? 'var(--brand-emerald)' : d < 0 ? 'var(--brand-crimson)' : 'var(--ink-muted)';
                            return `<span class="delta-chip" style="color:${color}">${esc(factorMeta[id].shortZh)} ${d > 0 ? '+' : ''}${d}%</span>`;
                          }).join('')}
                        </div>`
                      : ''
                  }
                </div>
              `;
            }).join('')}
          </div>`
        : `<div class="delta-chips">
            ${FACTOR_ORDER.map((id) => {
              const d = entry.weightDeltas?.[id] ?? 0;
              const color = d > 0 ? 'var(--brand-emerald)' : d < 0 ? 'var(--brand-crimson)' : 'var(--ink-muted)';
              return `<span class="delta-chip" style="color:${color}">${esc(factorMeta[id].shortZh)} ${d > 0 ? '+' : ''}${d}%</span>`;
            }).join('')}
          </div>`;

      return `
        <div class="audit-entry">
          <div class="audit-head">
            <div>
              <strong>${esc(entry.resultDate || entry.date)} 賽果結算</strong>
              <span class="badge badge-tier-B" style="margin-left:6px">${esc(entry.trigger)}</span>
            </div>
            <span class="mono" style="font-size:0.76rem;color:var(--ink-muted)">${esc(entry.executedAt)} · 整體命中率 ${entry.yesterdayAccuracy}%</span>
          </div>
          <div style="font-size:0.84rem">${esc(entry.summary)}</div>
          ${perSportHtml}
          ${
            (entry.addedItems?.length || 0) > 0 || (entry.removedItems?.length || 0) > 0
              ? `<div style="margin-top:8px;font-size:0.78rem;display:flex;flex-direction:column;gap:4px">
                  ${(entry.addedItems || []).map((a) => `<div style="color:var(--brand-emerald)">＋ 新增參考項目：<strong>${esc(a.nameZh)}</strong> — ${esc(a.reason)}</div>`).join('')}
                  ${(entry.removedItems || []).map((r) => `<div style="color:var(--brand-crimson)">－ 移除參考項目：<strong>${esc(r.nameZh)}</strong> — ${esc(r.reason)}</div>`).join('')}
                </div>`
              : ''
          }
        </div>
      `;
    })
    .join('');
}

function updateWeightSumIndicator() {
  const activeSportId = appState.selectedModelSport || 'basketball';
  const draft = appState.draftWeightsBySport[activeSportId] || {};
  const factorIds = getFactorOrderForSport(activeSportId);
  const sum = factorIds.reduce((acc, id) => acc + Number(draft[id] || 0), 0);
  const el = document.getElementById('weight-sum-status');
  el.textContent = `目前拉桿總和：${sum.toFixed(1)}% (套用時自動正規化為 100%)`;
}

function renderEvolutionChart(history, factorMeta, sportId, sportZh) {
  const container = document.getElementById('evolution-chart');
  if (!history || history.length < 2) {
    container.innerHTML = `<div style="padding:18px 14px;background:var(--bg-canvas);border-radius:6px;color:var(--ink-secondary);font-size:0.82rem;line-height:1.6">
      <strong>目前為「${esc(sportZh)}」預設基準權重（Epoch #0）</strong><br/>
      系統已自動封存今日賽前實際預測，待首日實際賽果完成結算後，將自動繪製每日真實權重演進曲線（每日僅結算套用一次，避免重複調參失真）。
    </div>`;
    return;
  }

  const sportFactors = getFactorOrderForSport(sportId);
  const W = 540;
  const H = 210;
  const padL = 36;
  const padR = 16;
  const padT = 18;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const xPos = (i) => padL + (i / (history.length - 1)) * plotW;
  const yWeight = (w) => padT + plotH - ((Math.min(36, Math.max(6, w)) - 6) / 30) * plotH;

  const yTicks = [10, 16, 22, 28, 34];
  const gridLines = yTicks
    .map(
      (t) => `
      <line x1="${padL}" y1="${yWeight(t)}" x2="${W - padR}" y2="${yWeight(t)}" stroke="#e3dfd6" stroke-dasharray="3,3" />
      <text x="${padL - 6}" y="${yWeight(t) + 3}" text-anchor="end" font-size="10" fill="#6b7280" font-family="JetBrains Mono">${t}%</text>
    `
    )
    .join('');

  const paths = sportFactors.map((id) => {
    const pts = history
      .map((h, i) => {
        const wObj = h.weightsBySportAfter?.[sportId] || h.weightsAfter || {};
        return `${xPos(i).toFixed(1)},${yWeight(wObj[id] ?? factorMeta[id]?.defaultWeight ?? 16).toFixed(1)}`;
      })
      .join(' ');
    return `<polyline fill="none" stroke="${factorMeta[id].color}" stroke-width="2.2" points="${pts}" />`;
  }).join('');

  const xLabels = history
    .map((h, i) => {
      const spAcc = h.bySport?.[sportId]?.accuracy;
      const dateLabel = h.isBaseline ? '預設基準' : h.date.length >= 10 ? h.date.slice(5) : h.date;
      const accLabel = h.isBaseline ? '基準' : spAcc !== null && spAcc !== undefined ? `${spAcc}%` : '休賽';
      const accColor = h.isBaseline ? '#6b7280' : spAcc !== null && spAcc !== undefined ? '#1b6b50' : '#9ca3af';
      return `
        <text x="${xPos(i)}" y="${H - 8}" text-anchor="middle" font-size="10" fill="#6b7280" font-family="JetBrains Mono">${esc(dateLabel)}</text>
        <text x="${xPos(i)}" y="${padT - 5}" text-anchor="middle" font-size="9.5" fill="${accColor}" font-weight="700" font-family="JetBrains Mono">${accLabel}</text>
      `;
    })
    .join('');

  container.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">
      ${gridLines}
      ${paths}
      ${xLabels}
    </svg>
    <div class="chart-legend">
      ${sportFactors.map(
        (id) => `<span class="legend-item"><span class="legend-swatch" style="background:${factorMeta[id].color}"></span>${esc(factorMeta[id].nameZh)}</span>`
      ).join('')}
      <span class="legend-item" style="color:var(--brand-emerald);font-weight:700">上方數字＝${esc(sportZh)}當日準確率%</span>
    </div>
  `;
}

// --- TAB 4: Odds Movement & Bookmaker Comparison ---
function renderOddsTab() {
  const { syncStatus, scheduler, oddsAlerts, cloudStorage } = appState.data;
  const cloudStatusHtml = cloudStorage?.enabled
    ? `<span style="color:var(--brand-emerald);font-weight:700">✓ ${esc(cloudStorage.providerLabel)}</span>${cloudStorage.lastSyncedAt ? `（最近同步 ${esc(cloudStorage.lastSyncedAt)}）` : ''}${cloudStorage.lastError ? ` <span style="color:var(--brand-crimson)">錯誤：${esc(cloudStorage.lastError)}</span>` : ''}`
    : `<span style="color:var(--brand-amber);font-weight:700">⚠ ${esc(cloudStorage?.providerLabel || '僅本機暫存')}</span>`;
  document.getElementById('source-health-panel').innerHTML = `
    <div><strong>國際莊家賠率直連：</strong>${esc(syncStatus.tslDirectMessage)}</div>
    <div><strong>多莊家即時盤口通道：</strong>足球優先直連 <strong>Bet365</strong>、NHL 美國冰球（法定時間三向含和局）與網球直連 <strong>Unibet (Kambi)</strong>、NBA／其他盤口直連 <strong>DraftKings</strong>，同步整合 ESPN 傷兵名單與 Matchup Predictor</div>
    <div><strong>雲端永久存檔狀態：</strong>${cloudStatusHtml}</div>
    <div><strong>定期排程機制：</strong>每 ${scheduler.oddsRefreshIntervalHours || 12} 小時（台北時間每日 00:00 與 12:00）自動更新賠率變化與預測，亦可隨時手動點「立即同步賠率」；每日 00:00 自動結算昨日賽果並依各球種獨立滾動調參（每日僅套用一次）</div>
    <div><strong>嚴格排除之非分析球種：</strong>${(syncStatus.excludedSportsExamples || []).map(esc).join('、')} (不納入賽事表與模型運算)</div>
  `;

  const alertsEl = document.getElementById('odds-alerts-list');
  alertsEl.innerHTML =
    oddsAlerts.length === 0
      ? '<div style="color:var(--ink-muted);font-size:0.82rem">目前尚無顯著盤口跳動紀錄。</div>'
      : oddsAlerts
          .map(
            (a) => `
            <div class="audit-entry" style="padding:9px 12px">
              <div style="display:flex;justify-content:space-between;font-size:0.78rem;margin-bottom:2px">
                <strong><span class="mono">${esc(a.eventCode)}</span> ${esc(a.sportZh)} · ${esc(a.matchup)}</strong>
                <span class="mono" style="color:var(--ink-muted)">${esc(a.time)}</span>
              </div>
              <div style="font-size:0.8rem">${esc(a.detail)} → 最新推薦 <strong>${esc(a.newPick)}</strong> (<span class="mono">EV ${a.ev >= 0 ? '+' : ''}${a.ev}%</span>)</div>
            </div>
          `
          )
          .join('');

  const matches = getFilteredMatches();
  document.getElementById('odds-compare-tbody').innerHTML = matches
    .map((m) => {
      const rec = m.prediction.recommended;
      const homeDelta = +(m.tsl.moneyline.home - m.tsl.moneyline.homeOpen).toFixed(2);
      const awayDelta = +(m.tsl.moneyline.away - m.tsl.moneyline.awayOpen).toFixed(2);
      const sourceBadge = m.tsl.isManualOverride
        ? '<span class="badge badge-manual">手動校準</span>'
        : m.hasLiveBookmakerOdds
          ? `<span class="badge ${/bet\s*365|unibet/i.test(m.oddsSource) ? 'badge-single' : 'badge-tier-B'}">${esc(m.oddsSource)}</span>`
          : '<span class="badge badge-parlay">待開盤</span>';
      return `
        <tr>
          <td class="mono" style="font-weight:700">${esc(m.eventCode)}</td>
          <td>${esc(m.sportZh)}</td>
          <td>${sourceBadge}</td>
          <td>${esc(m.away.nameZh)} @ ${esc(m.home.nameZh)}</td>
          <td class="mono">${Math.round(m.international.trueProb.away * 100)}% / ${Math.round(m.international.trueProb.home * 100)}%</td>
          <td class="mono">${m.tsl.moneyline.away.toFixed(2)} ${m.tsl.moneyline.draw ? `/ ${m.tsl.moneyline.draw.toFixed(2)} ` : ''}/ ${m.tsl.moneyline.home.toFixed(2)}</td>
          <td class="mono" style="font-size:0.76rem">客 ${awayDelta >= 0 ? '+' : ''}${awayDelta} / 主 ${homeDelta >= 0 ? '+' : ''}${homeDelta}</td>
          <td>${esc(rec.market)} ${esc(rec.shortLabel)} <span class="mono ${rec.ev >= 0 ? 'ev-pos' : 'ev-neg'}">(${rec.ev >= 0 ? '+' : ''}${rec.ev}%)</span></td>
          <td><button class="btn btn-sm" data-open-override-tbl="${esc(m.id)}">校準賠率</button></td>
        </tr>
      `;
    })
    .join('');

  document.querySelectorAll('[data-open-override-tbl]').forEach((btn) => {
    btn.addEventListener('click', () => openOverrideModal(btn.dataset.openOverrideTbl));
  });
}

// --- Modal: TSL Official Odds Calibration ---
function openOverrideModal(matchId) {
  const m = appState.data.matches.find((x) => x.id === matchId);
  if (!m) return;
  document.getElementById('ov-match-id').value = m.id;
  document.getElementById('modal-match-info').textContent = `[${m.eventCode}] ${m.sportZh} · ${m.away.nameZh} (客) @ ${m.home.nameZh} (主)`;
  document.getElementById('ov-ml-away').value = m.tsl.moneyline.away.toFixed(2);
  document.getElementById('ov-ml-home').value = m.tsl.moneyline.home.toFixed(2);
  document.getElementById('ov-spread-line').value = m.tsl.spread.homeLine;
  document.getElementById('ov-spread-away').value = m.tsl.spread.away.toFixed(2);
  document.getElementById('ov-spread-home').value = m.tsl.spread.home.toFixed(2);
  document.getElementById('ov-total-line').value = m.tsl.total.line;
  document.getElementById('ov-total-over').value = m.tsl.total.over.toFixed(2);
  document.getElementById('ov-total-under').value = m.tsl.total.under.toFixed(2);
  document.getElementById('ov-is-single').value = String(m.tslMeta.isSingle);

  const drawWrap = document.getElementById('ov-draw-wrap');
  drawWrap.style.display = 'grid';
  const drawInput = document.getElementById('ov-ml-draw');
  if (m.tslMeta.threeWay) {
    drawInput.disabled = false;
    drawInput.value = m.tsl.moneyline.draw ? m.tsl.moneyline.draw.toFixed(2) : '';
  } else {
    drawInput.disabled = true;
    drawInput.value = '';
  }

  document.getElementById('tsl-modal').classList.add('open');
}

function closeOverrideModal() {
  document.getElementById('tsl-modal').classList.remove('open');
}

// --- Countdown Clock ---
function tickCountdown() {
  if (appState.remainingSec > 0) {
    appState.remainingSec -= 1;
  }
  const h = String(Math.floor(appState.remainingSec / 3600)).padStart(2, '0');
  const m = String(Math.floor((appState.remainingSec % 3600) / 60)).padStart(2, '0');
  const s = String(appState.remainingSec % 60).padStart(2, '0');
  const el = document.getElementById('midnight-countdown');
  if (el) el.textContent = `${h}:${m}:${s}`;
}

// --- Global Event Listeners ---
function switchTab(tabId) {
  appState.activeTab = tabId;
  document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabId));
  document.querySelectorAll('.mobile-nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabId));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabId}`));
  const fab = document.getElementById('mobile-slip-fab');
  if (fab) fab.style.display = tabId === 'coupons' ? '' : 'none';
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function setMobileSlipOpen(open) {
  const slip = document.getElementById('parlay-slip');
  const backdrop = document.getElementById('mobile-slip-backdrop');
  if (slip) slip.classList.toggle('drawer-open', open);
  if (backdrop) backdrop.classList.toggle('open', open);
}

function bindGlobalEvents() {
  // Tab switching (Desktop + Mobile bottom nav)
  document.querySelectorAll('.nav-tab, .mobile-nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      setMobileSlipOpen(false);
      switchTab(btn.dataset.tab);
    });
  });

  // Mobile slide-up Parlay Slip drawer
  const mobileFab = document.getElementById('mobile-slip-fab');
  const mobileClose = document.getElementById('btn-close-mobile-slip');
  const mobileBackdrop = document.getElementById('mobile-slip-backdrop');
  if (mobileFab) mobileFab.addEventListener('click', () => setMobileSlipOpen(true));
  if (mobileClose) mobileClose.addEventListener('click', () => setMobileSlipOpen(false));
  if (mobileBackdrop) mobileBackdrop.addEventListener('click', () => setMobileSlipOpen(false));

  // Filters
  document.getElementById('filter-single-only').addEventListener('change', (e) => {
    appState.singleOnly = e.target.checked;
    renderMatchList();
  });
  document.getElementById('filter-pos-ev').addEventListener('change', (e) => {
    appState.posEvOnly = e.target.checked;
    renderMatchList();
  });

  // Clear parlay slip
  document.getElementById('btn-clear-slip').addEventListener('click', () => {
    appState.slipLegs = [];
    appState.slipCombos = [];
    appState.slipCalc = null;
    const fabCount = document.getElementById('mobile-fab-count');
    if (fabCount) fabCount.textContent = '0';
    renderMatchList();
    renderParlaySlip();
  });

  // Immediate live sync
  document.getElementById('btn-sync-now').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.textContent = '同步中...';
    try {
      await apiFetch('/api/sync', { method: 'POST' });
      await loadOverview();
      showToast('已完成最新賠率與預測同步更新');
    } catch (err) {
      showToast(`同步失敗：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '立即同步賠率';
    }
  });

  // Run 00:00 daily settlement + per-sport rolling adjustment cycle (once per settlement date)
  const handleRunDaily = async (e) => {
    const btn = e.currentTarget;
    const orig = btn.textContent;
    btn.disabled = true;
    btn.textContent = '各球種結算與調參中...';
    try {
      const res = await apiFetch('/api/daily-cycle/run', { method: 'POST' });
      syncDraftWeightsFromModel(res.model, true);
      await loadOverview();
      if (res.skipped) {
        showToast(res.result?.adjustment?.summary || '昨日賽果已完成調參，不重複計算');
      } else {
        showToast(`完成各球種獨立調參 (Epoch #${res.model.epoch})：${res.result?.adjustment?.summary?.slice(0, 56) || '權重已更新'}`);
      }
    } catch (err) {
      btn.disabled = false;
      btn.textContent = orig;
      showToast(`執行失敗：${err.message}`);
    }
  };
  document.getElementById('btn-run-daily-cycle').addEventListener('click', handleRunDaily);
  document.getElementById('btn-run-daily-cycle-2').addEventListener('click', handleRunDaily);

  // Reset ALL 5 sports back to clean default weights (Epoch #0)
  const btnResetAll = document.getElementById('btn-reset-all-model');
  if (btnResetAll) {
    btnResetAll.addEventListener('click', async () => {
      if (!window.confirm('確定將五大球種全數恢復預設權重並重置調參紀錄（恢復後將僅依每日實際賽果各別調整一次）？')) {
        return;
      }
      btnResetAll.disabled = true;
      try {
        const res = await apiFetch('/api/model/reset', { method: 'POST' });
        syncDraftWeightsFromModel(res.model, true);
        await loadOverview();
        showToast('已將五大球種恢復預設權重基準（Epoch #0）');
      } catch (err) {
        showToast(`恢復預設失敗：${err.message}`);
      } finally {
        btnResetAll.disabled = false;
      }
    });
  }

  // Manual per-sport weights save / reset
  document.getElementById('btn-reset-weights').addEventListener('click', () => {
    const sId = appState.selectedModelSport || 'basketball';
    const preset = appState.data?.sportDefaultWeights?.[sId] || {
      historical_data: 22.0,
      line_movement: 20.0,
      money_flow: 18.0,
      external_odds: 22.0,
      player_analysis: 18.0,
    };
    appState.draftWeightsBySport[sId] = { ...preset };
    renderModelTab();
  });

  document.getElementById('btn-save-weights').addEventListener('click', async () => {
    const sId = appState.selectedModelSport || 'basketball';
    const sportZh = appState.data?.allowedSports?.[sId]?.nameZh || sId;
    try {
      const res = await apiFetch('/api/model/weights', {
        method: 'POST',
        body: JSON.stringify({
          sportId: sId,
          weights: appState.draftWeightsBySport[sId],
        }),
      });
      appState.draftWeightsBySport[sId] = { ...res.weights };
      await loadOverview();
      showToast(`已套用「${sportZh}」專屬權重並重算預測`);
    } catch (err) {
      showToast(`套用權重失敗：${err.message}`);
    }
  });

  // Add custom reference sub-item
  document.getElementById('add-subitem-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const factor = document.getElementById('new-subitem-factor').value;
    const nameInput = document.getElementById('new-subitem-name');
    const nameZh = nameInput.value.trim();
    if (!nameZh) return;
    try {
      await apiFetch('/api/model/subitems', {
        method: 'POST',
        body: JSON.stringify({ factor, nameZh }),
      });
      nameInput.value = '';
      await loadOverview();
      showToast(`已新增參考項目「${nameZh}」並納入即時運算`);
    } catch (err) {
      showToast(`新增失敗：${err.message}`);
    }
  });

  // Modal events
  document.getElementById('modal-close').addEventListener('click', closeOverrideModal);
  document.getElementById('modal-cancel').addEventListener('click', closeOverrideModal);
  document.getElementById('tsl-modal').addEventListener('click', (e) => {
    if (e.target.id === 'tsl-modal') closeOverrideModal();
  });

  document.getElementById('tsl-override-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const matchId = document.getElementById('ov-match-id').value;
    const override = {
      mlAway: document.getElementById('ov-ml-away').value,
      mlHome: document.getElementById('ov-ml-home').value,
      mlDraw: document.getElementById('ov-ml-draw').disabled ? null : document.getElementById('ov-ml-draw').value,
      spreadHomeLine: document.getElementById('ov-spread-line').value,
      spreadAway: document.getElementById('ov-spread-away').value,
      spreadHome: document.getElementById('ov-spread-home').value,
      totalLine: document.getElementById('ov-total-line').value,
      totalOver: document.getElementById('ov-total-over').value,
      totalUnder: document.getElementById('ov-total-under').value,
      isSingle: document.getElementById('ov-is-single').value === 'true',
    };
    try {
      await apiFetch('/api/tsl-override', {
        method: 'POST',
        body: JSON.stringify({ matchId, override }),
      });
      closeOverrideModal();
      await loadOverview();
      showToast('已套用校準賠率並重算 EV 與預測');
    } catch (err) {
      showToast(`校準失敗：${err.message}`);
    }
  });
}

// --- Boot ---
bindGlobalEvents();
loadOverview();
setInterval(tickCountdown, 1000);
setInterval(loadOverview, 60000);
