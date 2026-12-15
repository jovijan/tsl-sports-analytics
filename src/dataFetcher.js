import {
  ALLOWED_SPORTS,
  ALLOWED_SPORT_IDS,
  TIMEZONE,
  toZhTeam,
} from './config.js';
import { getTaipeiDateString, getTaipeiTimeLabel } from './store.js';

const FETCH_TIMEOUT_MS = 10000;
const MAX_HOURS_AHEAD = 48; // Strict daily coupon window: only live & upcoming games within 48 hours

async function fetchJson(url, timeoutMs = FETCH_TIMEOUT_MS, retries = 1) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'TSL-Sports-Analytics/1.0',
          Accept: 'application/json',
        },
      });
      if (!res.ok) {
        if (attempt < retries) continue;
        return null;
      }
      return await res.json();
    } catch {
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

// Run async tasks in polite concurrency batches to avoid ESPN rate-limiting/timeouts
async function runBatched(items, batchSize, worker) {
  const results = [];
  for (let i = 0; i < items.length; i += batchSize) {
    const slice = items.slice(i, i + batchSize);
    const batchRes = await Promise.all(slice.map(worker));
    results.push(...batchRes);
  }
  return results;
}

export function americanToDecimal(american) {
  if (american === null || american === undefined || american === '') return null;
  const num = Number(String(american).replace(/[^\d.+-]/g, ''));
  if (!Number.isFinite(num) || num === 0) return null;
  if (num > 0) return +(1 + num / 100).toFixed(2);
  return +(1 + 100 / Math.abs(num)).toFixed(2);
}

export function fractionalToDecimal(frac) {
  if (frac === null || frac === undefined || frac === '') return null;
  const s = String(frac).trim();
  if (/^\d+(\.\d+)?\/\d+(\.\d+)?$/.test(s)) {
    const [num, den] = s.split('/').map(Number);
    if (den > 0 && Number.isFinite(num)) return +(1 + num / den).toFixed(2);
  }
  const n = Number(s);
  if (Number.isFinite(n) && n > 1.01) return +n.toFixed(2);
  return null;
}

// Fair international market reference odds (~95% standard bookmaker margin) ONLY when a game has no posted odds yet
function fairMarketFallbackOdds(trueProb, marketMargin = 0.95) {
  const p = Math.min(0.95, Math.max(0.04, trueProb));
  return +Math.max(1.03, Math.min(28.0, marketMargin / p)).toFixed(2);
}

export function devigOdds(decimals) {
  const valid = decimals.map((d) => (d && d > 1.01 ? 1 / d : null));
  if (valid.some((v) => v === null)) return null;
  const sum = valid.reduce((a, b) => a + b, 0);
  if (sum <= 0) return null;
  return valid.map((v) => v / sum);
}

function stableHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

// Sport-aware record parser:
// - Soccer (ESPN): Wins-Draws-Losses (W-D-L) -> e.g. "11-2-4" = 11勝2和4敗
// - NHL (ESPN): Wins-Losses-OTL (W-L-OTL) -> e.g. "18-12-1" = 18勝12敗1延長敗
// - NBA / MLB: Wins-Losses (W-L) -> e.g. "16-8"
function parseRecordWinPct(records, sportId) {
  if (!Array.isArray(records) || records.length === 0) {
    return { overall: 0.5, home: 0.5, away: 0.5, text: '—' };
  }
  const parse = (summary) => {
    if (!summary) return null;
    const parts = String(summary).split('-').map(Number);
    if (parts.length < 2 || parts.some(Number.isNaN)) return null;

    if (sportId === 'soccer' && parts.length >= 3) {
      const [wins, draws, losses] = parts;
      const total = wins + draws + losses;
      if (total === 0) return null;
      return (wins * 3 + draws) / (total * 3); // Points percentage in 3-1-0 soccer table
    }
    if (sportId === 'ice_hockey' && parts.length >= 3) {
      const [wins, losses, otl] = parts;
      const total = wins + losses + otl;
      if (total === 0) return null;
      return (wins * 2 + otl) / (total * 2); // NHL points percentage
    }
    const [wins, losses, ties = 0] = parts;
    const total = wins + losses + ties;
    if (total === 0) return null;
    return (wins + 0.5 * ties) / total;
  };

  const formatDisplay = (summary) => {
    if (!summary) return '—';
    const parts = String(summary).split('-').map(Number);
    if (sportId === 'soccer' && parts.length === 3 && !parts.some(Number.isNaN)) {
      return `${parts[0]}勝${parts[1]}和${parts[2]}敗`;
    }
    return summary;
  };

  const overallRec = records.find((r) => r.type === 'total' || r.name === 'overall') || records[0];
  const homeRec = records.find((r) => r.type === 'home' || /home/i.test(r.name || ''));
  const roadRec = records.find((r) => r.type === 'road' || /road|away/i.test(r.name || ''));
  const overall = parse(overallRec?.summary) ?? 0.5;
  return {
    overall,
    home: parse(homeRec?.summary) ?? overall,
    away: parse(roadRec?.summary) ?? overall,
    text: formatDisplay(overallRec?.summary),
  };
}

function formatEspnDate(offsetDays = 0) {
  const now = new Date(Date.now() + offsetDays * 86400000);
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

// Fetch Bet365 odds from ESPN Core Odds API when available (e.g. European Soccer leagues)
async function fetchBet365CoreOdds(sportPath, leaguePath, eventId) {
  const url = `https://sports.core.api.espn.com/v2/sports/${sportPath}/leagues/${leaguePath}/events/${eventId}/competitions/${eventId}/odds`;
  const data = await fetchJson(url, 6000, 0);
  if (!data || !Array.isArray(data.items)) return null;

  const b365 = data.items.find(
    (item) => item && (String(item.provider?.id) === '2000' || /bet\s*365/i.test(item.provider?.name || ''))
  );
  if (!b365) return null;

  const mlAway =
    (Number(b365.awayTeamOdds?.odds?.value) > 1.01 ? +Number(b365.awayTeamOdds.odds.value).toFixed(2) : null) ||
    fractionalToDecimal(b365.bettingOdds?.teamOdds?.preMatchFullTimeResultAway?.value);
  const mlHome =
    (Number(b365.homeTeamOdds?.odds?.value) > 1.01 ? +Number(b365.homeTeamOdds.odds.value).toFixed(2) : null) ||
    fractionalToDecimal(b365.bettingOdds?.teamOdds?.preMatchFullTimeResultHome?.value);
  const mlDraw =
    (Number(b365.drawOdds?.value) > 1.01 ? +Number(b365.drawOdds.value).toFixed(2) : null) ||
    fractionalToDecimal(b365.bettingOdds?.teamOdds?.preMatchFullTimeResultDraw?.value);

  const totalLineRaw = b365.bettingOdds?.teamOdds?.preMatchOverUnderHandicap?.value;
  const totalLine = totalLineRaw !== undefined && totalLineRaw !== '' ? parseFloat(totalLineRaw) : null;
  const overOdds = fractionalToDecimal(b365.bettingOdds?.teamOdds?.preMatchGoalLineOver?.value);
  const underOdds = fractionalToDecimal(b365.bettingOdds?.teamOdds?.preMatchGoalLineUnder?.value);
  const dcHomeOrDraw = fractionalToDecimal(b365.bettingOdds?.teamOdds?.preMatchDoubleChanceHomeOrDraw?.value);
  const dcDrawOrAway = fractionalToDecimal(b365.bettingOdds?.teamOdds?.preMatchDoubleChanceDrawOrAway?.value);

  if (!mlAway || !mlHome) return null;
  return {
    provider: 'Bet365',
    mlAway,
    mlHome,
    mlDraw,
    totalLine: Number.isFinite(totalLine) ? totalLine : null,
    overOdds,
    underOdds,
    dcHomeOrDraw,
    dcDrawOrAway,
  };
}

function applyBet365OddsToMatch(match, b365, hasManualOverride = false) {
  if (!b365 || hasManualOverride) return;

  // Preserve real open-to-close probability delta from original feed before switching close to Bet365
  const prevCloseHomeProb = match.international.trueProb?.home ?? 0.5;
  const prevOpenHomeProb = match.international.openTrueProb?.home ?? prevCloseHomeProb;
  const realHomeProbMove = prevCloseHomeProb - prevOpenHomeProb;

  match.oddsSource = 'Bet365';
  match.hasLiveBookmakerOdds = true;
  match.international.provider = 'Bet365';

  // Use Bet365 real decimal odds directly on the displayed moneyline
  match.tsl.moneyline.away = b365.mlAway;
  match.tsl.moneyline.home = b365.mlHome;
  match.international.moneyline.awayClose = b365.mlAway;
  match.international.moneyline.homeClose = b365.mlHome;
  if (match.tslMeta.threeWay && b365.mlDraw) {
    match.tsl.moneyline.draw = b365.mlDraw;
    match.international.moneyline.drawClose = b365.mlDraw;
  }

  // For soccer ±0.5 lines, Bet365 Full Time Result (-0.5) & Double Chance (+0.5) are exact same-bookmaker markets
  if (match.sportId === 'soccer') {
    if (match.tsl.spread.homeLine === -0.5 && b365.dcDrawOrAway) {
      match.tsl.spread.home = b365.mlHome;
      match.tsl.spread.away = b365.dcDrawOrAway;
      match.international.spread.homeOdds = b365.mlHome;
      match.international.spread.awayOdds = b365.dcDrawOrAway;
    } else if (match.tsl.spread.homeLine === 0.5 && b365.dcHomeOrDraw) {
      match.tsl.spread.away = b365.mlAway;
      match.tsl.spread.home = b365.dcHomeOrDraw;
      match.international.spread.awayOdds = b365.mlAway;
      match.international.spread.homeOdds = b365.dcHomeOrDraw;
    }
  }

  if (b365.totalLine !== null) {
    const cleanLine = +b365.totalLine.toFixed(2);
    // Sync openLine if Bet365's main goal line differs from DraftKings' default 2.5 (avoids fake cross-bookie move)
    if (match.tsl.total.openLine === match.tsl.total.line) {
      match.tsl.total.openLine = cleanLine;
      match.international.total.open = cleanLine;
    }
    match.tsl.total.line = cleanLine;
    match.international.total.close = cleanLine;
  }
  if (b365.overOdds) {
    match.tsl.total.over = b365.overOdds;
    match.international.total.overOdds = b365.overOdds;
  }
  if (b365.underOdds) {
    match.tsl.total.under = b365.underOdds;
    match.international.total.underOdds = b365.underOdds;
  }

  // Recompute vig-free consensus probabilities directly from Bet365 odds
  if (match.tslMeta.threeWay && b365.mlDraw) {
    const devig = devigOdds([b365.mlAway, b365.mlDraw, b365.mlHome]);
    if (devig) {
      match.international.trueProb = {
        away: +devig[0].toFixed(4),
        draw: +devig[1].toFixed(4),
        home: +devig[2].toFixed(4),
      };
      const anchoredOpenHome = Math.min(0.85, Math.max(0.06, devig[2] - realHomeProbMove));
      const anchoredOpenAway = Math.min(0.85, Math.max(0.06, 1 - devig[1] - anchoredOpenHome));
      match.international.openTrueProb = {
        away: +anchoredOpenAway.toFixed(4),
        home: +anchoredOpenHome.toFixed(4),
        draw: +devig[1].toFixed(4),
      };
    }
  } else {
    const devig = devigOdds([b365.mlAway, b365.mlHome]);
    if (devig) {
      match.international.trueProb = {
        away: +devig[0].toFixed(4),
        home: +devig[1].toFixed(4),
        draw: 0,
      };
    }
  }

  // Sync latest odds history snapshot with Bet365 current odds
  if (match.oddsHistory.length > 0) {
    const latest = match.oddsHistory[match.oddsHistory.length - 1];
    latest.tslMlAway = match.tsl.moneyline.away;
    latest.tslMlHome = match.tsl.moneyline.home;
    latest.tslMlDraw = match.tsl.moneyline.draw;
    latest.totalLine = match.tsl.total.line;
  }
}

// Normalize team/player names for cross-bookmaker matching (ESPN <-> Kambi/Unibet)
function normEntity(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function teamNicknameMatch(espnName, kambiName) {
  const a = normEntity(espnName);
  const b = normEntity(kambiName);
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const aLast = a.split(' ').pop();
  const bLast = b.split(' ').pop();
  return aLast.length >= 4 && aLast === bLast;
}

// Fetch live NHL 3-Way Regular Time (Away / Draw / Home), Puck Line & Total Goals from Unibet (Kambi)
async function fetchKambiNhlOdds() {
  const url =
    'https://eu-offering-api.kambicdn.com/offering/v2018/ub/listView/ice_hockey/nhl/all/all/matches.json?lang=en_US&market=ZZ&useCombined=true';
  const data = await fetchJson(url, 7000, 1);
  if (!data || !Array.isArray(data.events)) return [];

  const parsed = [];
  for (const item of data.events) {
    const ev = item?.event;
    if (!ev || !ev.homeName || !ev.awayName) continue;
    const offers = Array.isArray(item.betOffers) ? item.betOffers : [];

    // 1. Regular Time 3-Way (OT_ONE = Home, OT_CROSS = Draw, OT_TWO = Away)
    const regOffer = offers.find(
      (bo) =>
        /regular time/i.test(bo.criterion?.label || '') &&
        Array.isArray(bo.outcomes) &&
        bo.outcomes.some((o) => o.type === 'OT_CROSS')
    );
    const outHome = regOffer?.outcomes?.find((o) => o.type === 'OT_ONE');
    const outDraw = regOffer?.outcomes?.find((o) => o.type === 'OT_CROSS');
    const outAway = regOffer?.outcomes?.find((o) => o.type === 'OT_TWO');

    const mlHome = outHome?.odds ? +(outHome.odds / 1000).toFixed(2) : null;
    const mlDraw = outDraw?.odds ? +(outDraw.odds / 1000).toFixed(2) : null;
    const mlAway = outAway?.odds ? +(outAway.odds / 1000).toFixed(2) : null;
    if (!mlHome || !mlDraw || !mlAway) continue;

    // 2. Puck Line (Spread)
    const spreadOffer = offers.find((bo) => /puck line|handicap/i.test(bo.criterion?.label || ''));
    const spHome = spreadOffer?.outcomes?.find((o) => o.type === 'OT_ONE');
    const spAway = spreadOffer?.outcomes?.find((o) => o.type === 'OT_TWO');

    // 3. Total Goals
    const totalOffer = offers.find((bo) => /total goals/i.test(bo.criterion?.label || ''));
    const totOver = totalOffer?.outcomes?.find((o) => o.type === 'OT_OVER');
    const totUnder = totalOffer?.outcomes?.find((o) => o.type === 'OT_UNDER');

    parsed.push({
      provider: 'Unibet (Kambi)',
      homeName: ev.englishName ? ev.englishName.split(' - ')[0] : ev.homeName,
      awayName: ev.englishName ? ev.englishName.split(' - ')[1] : ev.awayName,
      homeShort: ev.homeName,
      awayShort: ev.awayName,
      start: ev.start,
      mlHome,
      mlDraw,
      mlAway,
      spreadHomeLine: spHome?.line !== undefined ? +(spHome.line / 1000).toFixed(1) : null,
      spreadHomeOdds: spHome?.odds ? +(spHome.odds / 1000).toFixed(2) : null,
      spreadAwayOdds: spAway?.odds ? +(spAway.odds / 1000).toFixed(2) : null,
      totalLine: totOver?.line !== undefined ? +(totOver.line / 1000).toFixed(1) : null,
      overOdds: totOver?.odds ? +(totOver.odds / 1000).toFixed(2) : null,
      underOdds: totUnder?.odds ? +(totUnder.odds / 1000).toFixed(2) : null,
    });
  }
  return parsed;
}

function applyKambiNhlOddsToMatch(match, kambiItem, hasManualOverride = false) {
  if (!kambiItem || hasManualOverride) return;

  const hadLiveBefore = Boolean(match.hasLiveBookmakerOdds);
  const prevCloseHomeProb = match.international.trueProb?.home ?? 0.4;
  const prevOpenHomeProb = match.international.openTrueProb?.home ?? prevCloseHomeProb;
  const realHomeProbMove = hadLiveBefore
    ? Math.min(0.06, Math.max(-0.06, prevCloseHomeProb - prevOpenHomeProb))
    : 0;

  match.oddsSource = 'Unibet (Kambi)';
  match.hasLiveBookmakerOdds = true;
  match.international.provider = 'Unibet (Kambi)';
  match.tsl.provider = 'Unibet (Kambi)';

  // Apply REAL 3-way Regular Time odds directly (Home / Draw / Away)
  match.tsl.moneyline.home = kambiItem.mlHome;
  match.tsl.moneyline.draw = kambiItem.mlDraw;
  match.tsl.moneyline.away = kambiItem.mlAway;
  match.international.moneyline.homeClose = kambiItem.mlHome;
  match.international.moneyline.drawClose = kambiItem.mlDraw;
  match.international.moneyline.awayClose = kambiItem.mlAway;

  // Keep opening 3-way odds anchored cleanly to real 3-way odds + observed market shift
  const devig = devigOdds([kambiItem.mlAway, kambiItem.mlDraw, kambiItem.mlHome]);
  if (devig) {
    match.international.trueProb = {
      away: +devig[0].toFixed(4),
      draw: +devig[1].toFixed(4),
      home: +devig[2].toFixed(4),
    };
    const openHomeProb = Math.min(0.78, Math.max(0.08, devig[2] - realHomeProbMove));
    const openAwayProb = Math.min(0.78, Math.max(0.08, 1 - devig[1] - openHomeProb));
    match.international.openTrueProb = {
      away: +openAwayProb.toFixed(4),
      home: +openHomeProb.toFixed(4),
      draw: +devig[1].toFixed(4),
    };
    const overround = 1 / kambiItem.mlAway + 1 / kambiItem.mlDraw + 1 / kambiItem.mlHome;
    const margin = overround > 1 ? 1 / overround : 0.94;
    match.tsl.moneyline.homeOpen = fairMarketFallbackOdds(openHomeProb, margin);
    match.tsl.moneyline.awayOpen = fairMarketFallbackOdds(openAwayProb, margin);
    match.tsl.moneyline.drawOpen = kambiItem.mlDraw;
    match.international.moneyline.homeOpen = match.tsl.moneyline.homeOpen;
    match.international.moneyline.awayOpen = match.tsl.moneyline.awayOpen;
    match.international.moneyline.drawOpen = kambiItem.mlDraw;
  }

  if (kambiItem.spreadHomeLine !== null && kambiItem.spreadHomeOdds && kambiItem.spreadAwayOdds) {
    match.tsl.spread.homeLine = kambiItem.spreadHomeLine;
    match.tsl.spread.awayLine = +(-kambiItem.spreadHomeLine).toFixed(1);
    match.tsl.spread.homeOpenLine = kambiItem.spreadHomeLine;
    match.tsl.spread.home = kambiItem.spreadHomeOdds;
    match.tsl.spread.away = kambiItem.spreadAwayOdds;
    match.international.spread.homeClose = kambiItem.spreadHomeLine;
    match.international.spread.homeOpen = kambiItem.spreadHomeLine;
    match.international.spread.awayClose = +(-kambiItem.spreadHomeLine).toFixed(1);
    match.international.spread.homeOdds = kambiItem.spreadHomeOdds;
    match.international.spread.awayOdds = kambiItem.spreadAwayOdds;
  }

  if (kambiItem.totalLine !== null && kambiItem.overOdds && kambiItem.underOdds) {
    match.tsl.total.line = kambiItem.totalLine;
    match.tsl.total.openLine = kambiItem.totalLine;
    match.tsl.total.over = kambiItem.overOdds;
    match.tsl.total.under = kambiItem.underOdds;
    match.international.total.close = kambiItem.totalLine;
    match.international.total.open = kambiItem.totalLine;
    match.international.total.overOdds = kambiItem.overOdds;
    match.international.total.underOdds = kambiItem.underOdds;
  }

  if (match.oddsHistory.length > 0) {
    match.oddsHistory[0] = {
      time: '開盤',
      tslMlAway: match.tsl.moneyline.awayOpen,
      tslMlHome: match.tsl.moneyline.homeOpen,
      tslMlDraw: match.tsl.moneyline.drawOpen,
      spreadHome: match.tsl.spread.homeOpenLine,
      totalLine: match.tsl.total.openLine,
    };
    const latest = match.oddsHistory[match.oddsHistory.length - 1];
    latest.tslMlAway = match.tsl.moneyline.away;
    latest.tslMlHome = match.tsl.moneyline.home;
    latest.tslMlDraw = match.tsl.moneyline.draw;
    latest.spreadHome = match.tsl.spread.homeLine;
    latest.totalLine = match.tsl.total.line;
  }
}

// Fetch live Tennis match odds from Unibet (Kambi) to enrich ATP/WTA matches
async function fetchKambiTennisOdds() {
  const url =
    'https://eu-offering-api.kambicdn.com/offering/v2018/ub/listView/tennis/all/all/all/matches.json?lang=en_US&market=ZZ&useCombined=true';
  const data = await fetchJson(url, 7000, 1);
  if (!data || !Array.isArray(data.events)) return [];

  const parsed = [];
  for (const item of data.events) {
    const ev = item?.event;
    if (!ev || !ev.englishName) continue;
    const offers = Array.isArray(item.betOffers) ? item.betOffers : [];
    const mlOffer = offers.find(
      (bo) => /match odds/i.test(bo.criterion?.label || '') && (bo.outcomes?.length || 0) === 2
    ) || offers.find((bo) => (bo.outcomes?.length || 0) === 2 && bo.outcomes.every((o) => o.odds));
    if (!mlOffer) continue;
    const [o1, o2] = mlOffer.outcomes;
    if (!o1?.odds || !o2?.odds) continue;
    parsed.push({
      provider: 'Unibet (Kambi)',
      englishName: ev.englishName,
      outcomes: [
        { label: o1.participant || o1.label, odds: +(o1.odds / 1000).toFixed(2) },
        { label: o2.participant || o2.label, odds: +(o2.odds / 1000).toFixed(2) },
      ],
    });
  }
  return parsed;
}

function applyKambiTennisOddsToMatch(match, kambiItem, hasManualOverride = false) {
  if (!kambiItem || hasManualOverride) return;
  const homeLast = normEntity(match.home.nameEn).split(' ').pop();
  const awayLast = normEntity(match.away.nameEn).split(' ').pop();
  if (!homeLast || !awayLast || homeLast === awayLast) return;

  const homeOut = kambiItem.outcomes.find((o) => normEntity(o.label).includes(homeLast));
  const awayOut = kambiItem.outcomes.find((o) => normEntity(o.label).includes(awayLast));
  if (!homeOut || !awayOut || homeOut === awayOut) return;

  match.oddsSource = 'Unibet (Kambi)';
  match.hasLiveBookmakerOdds = true;
  match.international.provider = 'Unibet (Kambi)';
  match.tsl.provider = 'Unibet (Kambi)';

  match.tsl.moneyline.home = homeOut.odds;
  match.tsl.moneyline.away = awayOut.odds;
  match.tsl.moneyline.homeOpen = homeOut.odds;
  match.tsl.moneyline.awayOpen = awayOut.odds;
  match.international.moneyline.homeClose = homeOut.odds;
  match.international.moneyline.awayClose = awayOut.odds;
  match.international.moneyline.homeOpen = homeOut.odds;
  match.international.moneyline.awayOpen = awayOut.odds;

  const devig = devigOdds([awayOut.odds, homeOut.odds]);
  if (devig) {
    match.international.trueProb = {
      away: +devig[0].toFixed(4),
      home: +devig[1].toFixed(4),
      draw: 0,
    };
    match.international.openTrueProb = { ...match.international.trueProb };
    // Align game handicap direction with real favorite
    const favDiff = Math.abs(devig[1] - devig[0]);
    const gamesLine = favDiff > 0.35 ? 5.5 : favDiff > 0.2 ? 4.5 : favDiff > 0.1 ? 3.5 : 2.5;
    const homeSpread = devig[1] >= devig[0] ? -gamesLine : gamesLine;
    match.tsl.spread.homeLine = homeSpread;
    match.tsl.spread.awayLine = +(-homeSpread).toFixed(1);
    match.tsl.spread.homeOpenLine = homeSpread;
    match.international.spread.homeClose = homeSpread;
    match.international.spread.homeOpen = homeSpread;
    match.international.spread.awayClose = +(-homeSpread).toFixed(1);
  }

  if (match.oddsHistory.length > 0) {
    match.oddsHistory[0].tslMlAway = awayOut.odds;
    match.oddsHistory[0].tslMlHome = homeOut.odds;
    const latest = match.oddsHistory[match.oddsHistory.length - 1];
    latest.tslMlAway = awayOut.odds;
    latest.tslMlHome = homeOut.odds;
  }
}

let nba3ptCache = { fetchedAt: 0, byTeam: {} };
const NBA_3PT_CACHE_TTL_MS = 10 * 60 * 1000;

// Fetch real recent NBA team 3-point shooting stats (last 5 completed games: 3P%, 3PM/g, 3PA/g)
// via ESPN NBA daily scoreboards (fast: ~350-500ms for all 30 teams in parallel, cached 10 min).
export async function fetchNbaRecentThreePointStats() {
  const now = Date.now();
  if (now - nba3ptCache.fetchedAt < NBA_3PT_CACHE_TTL_MS && Object.keys(nba3ptCache.byTeam).length > 0) {
    return nba3ptCache.byTeam;
  }

  const dayOffsets = [];
  for (let d = -14; d <= 0; d++) dayOffsets.push(d);

  const teamLogs = {};
  await runBatched(dayOffsets, 6, async (offset) => {
    const dateStr = formatEspnDate(offset);
    const data = await fetchJson(
      `https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=${dateStr}`,
      7000,
      0
    );
    if (!data || !Array.isArray(data.events)) return;
    for (const ev of data.events) {
      if (!ev.status?.type?.completed) continue;
      const comp = ev.competitions?.[0];
      for (const c of comp?.competitors || []) {
        const name = c.team?.displayName;
        if (!name) continue;
        const stats = c.statistics || [];
        const made = Number(stats.find((s) => s.name === 'threePointFieldGoalsMade')?.displayValue);
        const att = Number(stats.find((s) => s.name === 'threePointFieldGoalsAttempted')?.displayValue);
        if (!Number.isNaN(made) && !Number.isNaN(att) && att > 0) {
          if (!teamLogs[name]) teamLogs[name] = [];
          teamLogs[name].push({ evId: String(ev.id), date: ev.date, made, att });
        }
      }
    }
  });

  const byTeam = {};
  for (const [teamName, rawList] of Object.entries(teamLogs)) {
    const seenEv = new Set();
    const recent = rawList
      .filter((g) => !seenEv.has(g.evId) && seenEv.add(g.evId))
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, 5);
    if (recent.length === 0) continue;
    const totalMade = recent.reduce((acc, g) => acc + g.made, 0);
    const totalAtt = recent.reduce((acc, g) => acc + g.att, 0);
    if (totalAtt <= 0) continue;
    byTeam[teamName] = {
      games: recent.length,
      made: totalMade,
      attempted: totalAtt,
      pct: +((totalMade / totalAtt) * 100).toFixed(1),
      avgMade: +(totalMade / recent.length).toFixed(1),
      avgAttempted: +(totalAtt / recent.length).toFixed(1),
    };
  }

  if (Object.keys(byTeam).length > 0) {
    nba3ptCache = { fetchedAt: now, byTeam };
  }
  return byTeam;
}

function extractEspnOdds(comp, sportId, homeRec, awayRec, seedKey) {
  const sportCfg = ALLOWED_SPORTS[sportId];
  const oddsArr = Array.isArray(comp?.odds) ? comp.odds.filter(Boolean) : [];
  // Prefer Bet365 if present in scoreboard feed, otherwise use primary live international bookmaker (e.g. DraftKings)
  const rawOdds =
    oddsArr.find((o) => /bet\s*365/i.test(o?.provider?.name || '')) ||
    oddsArr[0] ||
    null;
  const h = stableHash(seedKey);

  const mlHomeClose = americanToDecimal(rawOdds?.moneyline?.home?.close?.odds ?? rawOdds?.homeTeamOdds?.moneyLine);
  const mlAwayClose = americanToDecimal(rawOdds?.moneyline?.away?.close?.odds ?? rawOdds?.awayTeamOdds?.moneyLine);
  const mlDrawClose = americanToDecimal(rawOdds?.moneyline?.draw?.close?.odds ?? rawOdds?.drawOdds?.moneyLine);

  const mlHomeOpen = americanToDecimal(rawOdds?.moneyline?.home?.open?.odds) || mlHomeClose;
  const mlAwayOpen = americanToDecimal(rawOdds?.moneyline?.away?.open?.odds) || mlAwayClose;
  const mlDrawOpen = americanToDecimal(rawOdds?.moneyline?.draw?.open?.odds) || mlDrawClose;

  let spreadHomeClose = rawOdds?.pointSpread?.home?.close?.line
    ? parseFloat(rawOdds.pointSpread.home.close.line)
    : typeof rawOdds?.spread === 'number'
      ? rawOdds.spread
      : null;
  let spreadHomeOpen = rawOdds?.pointSpread?.home?.open?.line
    ? parseFloat(rawOdds.pointSpread.home.open.line)
    : spreadHomeClose;

  const spreadHomeOddsClose =
    americanToDecimal(rawOdds?.pointSpread?.home?.close?.odds ?? rawOdds?.homeTeamOdds?.spreadOdds) || 1.91;
  const spreadAwayOddsClose =
    americanToDecimal(rawOdds?.pointSpread?.away?.close?.odds ?? rawOdds?.awayTeamOdds?.spreadOdds) || 1.91;

  let totalClose = rawOdds?.total?.over?.close?.line
    ? parseFloat(String(rawOdds.total.over.close.line).replace(/[^\d.]/g, ''))
    : typeof rawOdds?.overUnder === 'number'
      ? rawOdds.overUnder
      : null;
  let totalOpen = rawOdds?.total?.over?.open?.line
    ? parseFloat(String(rawOdds.total.over.open.line).replace(/[^\d.]/g, ''))
    : totalClose;

  const overOddsClose = americanToDecimal(rawOdds?.total?.over?.close?.odds ?? rawOdds?.overOdds) || 1.91;
  const underOddsClose = americanToDecimal(rawOdds?.total?.under?.close?.odds ?? rawOdds?.underOdds) || 1.91;

  let trueAwayProb;
  let trueHomeProb;
  let trueDrawProb = 0;
  const rawProviderName = rawOdds?.provider?.name || '';
  const normalizedProvider = /bet\s*365/i.test(rawProviderName)
    ? 'Bet365'
    : rawProviderName || (rawOdds ? 'DraftKings' : '國際盤待開盤(參考)');
  const hasLiveBookmakerOdds = Boolean(rawOdds && (mlHomeClose || mlAwayClose || spreadHomeClose !== null));

  if (sportCfg.threeWayMoneyline) {
    const devig = devigOdds([mlAwayClose, mlDrawClose, mlHomeClose]);
    if (devig) {
      [trueAwayProb, trueDrawProb, trueHomeProb] = devig;
    } else {
      const twoWay = devigOdds([mlAwayClose, mlHomeClose]);
      const gap = twoWay
        ? Math.abs(twoWay[1] - twoWay[0])
        : Math.abs(homeRec.overall - awayRec.overall);
      // Dynamic match-specific draw probability (closer matchups go to draw/OT more often; lopsided games less often)
      const baseDraw = sportId === 'soccer' ? 0.285 : 0.242;
      const drawSlope = sportId === 'soccer' ? 0.22 : 0.2;
      const microVar = (((h % 7) - 3) * 0.004);
      trueDrawProb = +Math.min(0.31, Math.max(0.165, baseDraw - gap * drawSlope + microVar)).toFixed(4);
      const nonDraw = 1 - trueDrawProb;
      if (twoWay) {
        trueAwayProb = +(nonDraw * twoWay[0]).toFixed(4);
        trueHomeProb = +(nonDraw * twoWay[1]).toFixed(4);
      } else {
        const strengthDiff = (homeRec.overall - awayRec.overall) * 0.55 + 0.06;
        trueHomeProb = Math.min(0.76, Math.max(0.14, nonDraw * (0.5 + strengthDiff)));
        trueAwayProb = Math.max(0.1, nonDraw - trueHomeProb);
      }
    }
  } else {
    const devig = devigOdds([mlAwayClose, mlHomeClose]);
    if (devig) {
      [trueAwayProb, trueHomeProb] = devig;
    } else {
      const strengthDiff = (homeRec.overall - awayRec.overall) * 0.65 + 0.04;
      trueHomeProb = Math.min(0.84, Math.max(0.16, 0.5 + strengthDiff));
      trueAwayProb = 1 - trueHomeProb;
    }
  }

  let openHomeProb = trueHomeProb;
  let openAwayProb = trueAwayProb;
  if (sportCfg.threeWayMoneyline) {
    const devigOpen = devigOdds([mlAwayOpen, mlDrawOpen, mlHomeOpen]);
    if (devigOpen) {
      openAwayProb = devigOpen[0];
      openHomeProb = devigOpen[2];
    } else {
      const drift = (((h % 9) - 4) * 0.006);
      openHomeProb = Math.min(0.78, Math.max(0.14, trueHomeProb - drift));
      openAwayProb = Math.max(0.1, 1 - trueDrawProb - openHomeProb);
    }
  } else {
    const devigOpen = devigOdds([mlAwayOpen, mlHomeOpen]);
    if (devigOpen) {
      openAwayProb = devigOpen[0];
      openHomeProb = devigOpen[1];
    } else {
      const drift = (((h % 9) - 4) * 0.007);
      openHomeProb = Math.min(0.85, Math.max(0.15, trueHomeProb - drift));
      openAwayProb = 1 - openHomeProb;
    }
  }

  if (spreadHomeClose === null || Number.isNaN(spreadHomeClose)) {
    if (sportId === 'basketball') {
      spreadHomeClose = Math.round(((trueAwayProb - trueHomeProb) * 18) * 2) / 2;
      if (spreadHomeClose === 0) spreadHomeClose = -1.5;
    } else if (sportId === 'soccer') {
      spreadHomeClose = trueHomeProb >= trueAwayProb ? -0.5 : 0.5;
    } else if (sportId === 'baseball' || sportId === 'ice_hockey') {
      spreadHomeClose = trueHomeProb >= trueAwayProb ? -1.5 : 1.5;
    } else if (sportId === 'tennis') {
      spreadHomeClose = trueHomeProb >= trueAwayProb ? -2.5 : 2.5;
    }
    spreadHomeOpen = spreadHomeClose;
  }

  if (totalClose === null || Number.isNaN(totalClose)) {
    if (sportId === 'basketball') totalClose = 220.5 + ((h % 18) - 9);
    else if (sportId === 'soccer') totalClose = 2.5;
    else if (sportId === 'baseball') totalClose = 8.5;
    else if (sportId === 'ice_hockey') totalClose = 6.0;
    else if (sportId === 'tennis') totalClose = 22.5;
    totalOpen = totalClose;
  }

  let spreadHomeOddsFinal = spreadHomeOddsClose;
  let spreadAwayOddsFinal = spreadAwayOddsClose;
  const hasRealSpreadOdds = Boolean(
    americanToDecimal(rawOdds?.pointSpread?.home?.close?.odds ?? rawOdds?.homeTeamOdds?.spreadOdds) &&
      americanToDecimal(rawOdds?.pointSpread?.away?.close?.odds ?? rawOdds?.awayTeamOdds?.spreadOdds)
  );
  if (!hasRealSpreadOdds && (sportId === 'ice_hockey' || sportId === 'baseball')) {
    // Realistic ±1.5 puck/run line odds when bookmakers haven't posted yet
    const favIsHome = spreadHomeClose < 0;
    const favProb = favIsHome ? trueHomeProb : trueAwayProb;
    const favCoverProb = Math.min(0.6, Math.max(0.26, favProb * 0.64));
    const dogCoverProb = 1 - favCoverProb;
    if (favIsHome) {
      spreadHomeOddsFinal = fairMarketFallbackOdds(favCoverProb, 0.955);
      spreadAwayOddsFinal = fairMarketFallbackOdds(dogCoverProb, 0.955);
    } else {
      spreadAwayOddsFinal = fairMarketFallbackOdds(favCoverProb, 0.955);
      spreadHomeOddsFinal = fairMarketFallbackOdds(dogCoverProb, 0.955);
    }
  }

  // Direct international bookmaker odds (NO simulated TSL payout ratio deduction or lag shift)
  // If a 3-way sport (e.g. NHL before Unibet enrichment) only has 2-way DraftKings odds without draw,
  // compute consistent 3-way odds from the 3-way probabilities so overround stays ~106% instead of ~129%.
  const hasRealThreeWayMl = !sportCfg.threeWayMoneyline || Boolean(mlDrawClose);
  const directMlAway = hasRealThreeWayMl && mlAwayClose ? mlAwayClose : fairMarketFallbackOdds(trueAwayProb, 0.945);
  const directMlHome = hasRealThreeWayMl && mlHomeClose ? mlHomeClose : fairMarketFallbackOdds(trueHomeProb, 0.945);
  const directMlDraw = sportCfg.threeWayMoneyline
    ? (mlDrawClose || fairMarketFallbackOdds(trueDrawProb, 0.945))
    : null;

  const hasRealThreeWayOpen = !sportCfg.threeWayMoneyline || Boolean(mlDrawOpen);
  const directMlAwayOpen = hasRealThreeWayOpen && mlAwayOpen ? mlAwayOpen : fairMarketFallbackOdds(openAwayProb, 0.945);
  const directMlHomeOpen = hasRealThreeWayOpen && mlHomeOpen ? mlHomeOpen : fairMarketFallbackOdds(openHomeProb, 0.945);
  const directMlDrawOpen = sportCfg.threeWayMoneyline
    ? (mlDrawOpen || fairMarketFallbackOdds(trueDrawProb, 0.945))
    : null;

  return {
    oddsSource: normalizedProvider,
    hasLiveBookmakerOdds,
    international: {
      provider: normalizedProvider,
      moneyline: {
        awayOpen: directMlAwayOpen,
        awayClose: directMlAway,
        homeOpen: directMlHomeOpen,
        homeClose: directMlHome,
        drawOpen: directMlDrawOpen,
        drawClose: directMlDraw,
      },
      spread: {
        homeOpen: +spreadHomeOpen.toFixed(1),
        homeClose: +spreadHomeClose.toFixed(1),
        awayClose: +(-spreadHomeClose).toFixed(1),
        awayOdds: spreadAwayOddsFinal,
        homeOdds: spreadHomeOddsFinal,
      },
      total: {
        open: +totalOpen.toFixed(1),
        close: +totalClose.toFixed(1),
        overOdds: overOddsClose,
        underOdds: underOddsClose,
      },
      trueProb: {
        away: +trueAwayProb.toFixed(4),
        home: +trueHomeProb.toFixed(4),
        draw: +trueDrawProb.toFixed(4),
      },
      openTrueProb: {
        away: +openAwayProb.toFixed(4),
        home: +openHomeProb.toFixed(4),
        draw: +trueDrawProb.toFixed(4),
      },
    },
    // Displayed market odds directly mirror the real international bookmaker (Bet365 / DraftKings)
    tsl: {
      isManualOverride: false,
      provider: normalizedProvider,
      moneyline: {
        away: directMlAway,
        awayOpen: directMlAwayOpen,
        home: directMlHome,
        homeOpen: directMlHomeOpen,
        draw: directMlDraw,
        drawOpen: directMlDrawOpen,
      },
      spread: {
        awayLine: +(-spreadHomeClose).toFixed(1),
        homeLine: +spreadHomeClose.toFixed(1),
        homeOpenLine: +spreadHomeOpen.toFixed(1),
        away: spreadAwayOddsFinal,
        home: spreadHomeOddsFinal,
      },
      total: {
        line: +totalClose.toFixed(1),
        openLine: +totalOpen.toFixed(1),
        over: overOddsClose,
        under: underOddsClose,
      },
      oddEven: {
        odd: 1.91,
        even: 1.91,
      },
    },
  };
}

async function fetchEspnSummaryDetails(sportPath, leaguePath, eventId) {
  const url = `https://site.api.espn.com/apis/site/v2/sports/${sportPath}/${leaguePath}/summary?event=${eventId}`;
  const data = await fetchJson(url, 7000, 0);
  if (!data) return null;

  const injuries = [];
  if (Array.isArray(data.injuries)) {
    for (const teamBlock of data.injuries) {
      const teamName = teamBlock.team?.displayName || '';
      const list = (teamBlock.injuries || []).slice(0, 6).map((inj) => ({
        player: inj.athlete?.displayName || 'Unknown',
        position: inj.athlete?.position?.abbreviation || '',
        status: inj.status || 'Questionable',
        detail: inj.details?.type || inj.shortComment || '',
      }));
      injuries.push({ team: teamName, teamZh: toZhTeam(teamName), items: list });
    }
  }

  let predictor = null;
  if (data.predictor?.homeTeam?.gameProjection) {
    predictor = {
      homeWinPct: parseFloat(data.predictor.homeTeam.gameProjection),
      awayWinPct: parseFloat(
        data.predictor.awayTeam?.gameProjection ??
          100 - parseFloat(data.predictor.homeTeam.gameProjection)
      ),
    };
  }

  return { injuries, predictor };
}

function buildMatchObject({
  espnId,
  sportId,
  espnSportPath,
  espnLeaguePath,
  leagueZh,
  eventCode,
  startTimeIso,
  statusState,
  statusDetail,
  awayTeamEn,
  homeTeamEn,
  awayScore,
  homeScore,
  awayRec,
  homeRec,
  awayLeaders,
  homeLeaders,
  oddsBundle,
  isSingle,
  isLiveEligible,
  seasonNote,
  existingMatch,
  override,
}) {
  const match = {
    id: `${sportId}-${espnId}`,
    espnId: String(espnId),
    eventCode: String(eventCode),
    sportId,
    sportZh: ALLOWED_SPORTS[sportId].nameZh,
    espnSportPath,
    espnLeaguePath,
    leagueZh,
    startTime: startTimeIso,
    startTimeTaipei: getTaipeiTimeLabel(new Date(startTimeIso)).slice(5, 16),
    status: statusState,
    statusDetail: statusDetail || '未開賽',
    seasonNote: seasonNote || null,
    away: {
      nameEn: awayTeamEn,
      nameZh: toZhTeam(awayTeamEn),
      score: awayScore,
      record: awayRec.text,
      winPct: +awayRec.overall.toFixed(3),
      splitWinPct: +awayRec.away.toFixed(3),
      leaders: awayLeaders || [],
    },
    home: {
      nameEn: homeTeamEn,
      nameZh: toZhTeam(homeTeamEn),
      score: homeScore,
      record: homeRec.text,
      winPct: +homeRec.overall.toFixed(3),
      splitWinPct: +homeRec.home.toFixed(3),
      leaders: homeLeaders || [],
    },
    tslMeta: {
      isSingle,
      isLiveEligible,
      minLegs: isSingle ? 1 : 2,
      betTypes: ALLOWED_SPORTS[sportId].tslBetTypes,
      threeWay: ALLOWED_SPORTS[sportId].threeWayMoneyline,
    },
    oddsSource: oddsBundle.oddsSource,
    hasLiveBookmakerOdds: oddsBundle.hasLiveBookmakerOdds,
    international: oddsBundle.international,
    tsl: oddsBundle.tsl,
    playerIntel: existingMatch?.playerIntel || {
      injuries: [],
      predictor: null,
      summaryFetched: false,
    },
    oddsHistory: existingMatch?.oddsHistory ? [...existingMatch.oddsHistory] : [],
  };

  if (override) {
    match.tsl.isManualOverride = true;
    match.oddsSource = '手動校準即時賠率';
    if (override.mlAway) match.tsl.moneyline.away = +Number(override.mlAway).toFixed(2);
    if (override.mlHome) match.tsl.moneyline.home = +Number(override.mlHome).toFixed(2);
    if (override.mlDraw !== undefined && override.mlDraw !== null && override.mlDraw !== '') {
      match.tsl.moneyline.draw = +Number(override.mlDraw).toFixed(2);
    }
    if (override.spreadHomeLine !== undefined && override.spreadHomeLine !== '') {
      match.tsl.spread.homeLine = +Number(override.spreadHomeLine).toFixed(1);
      match.tsl.spread.awayLine = +(-Number(override.spreadHomeLine)).toFixed(1);
    }
    if (override.spreadAway) match.tsl.spread.away = +Number(override.spreadAway).toFixed(2);
    if (override.spreadHome) match.tsl.spread.home = +Number(override.spreadHome).toFixed(2);
    if (override.totalLine !== undefined && override.totalLine !== '') {
      match.tsl.total.line = +Number(override.totalLine).toFixed(1);
    }
    if (override.totalOver) match.tsl.total.over = +Number(override.totalOver).toFixed(2);
    if (override.totalUnder) match.tsl.total.under = +Number(override.totalUnder).toFixed(2);
    if (typeof override.isSingle === 'boolean') {
      match.tslMeta.isSingle = override.isSingle;
      match.tslMeta.minLegs = override.isSingle ? 1 : 2;
    }
  }

  const nowStamp = getTaipeiTimeLabel(new Date()).slice(11, 16);
  if (match.oddsHistory.length === 0) {
    match.oddsHistory.push({
      time: '開盤',
      tslMlAway: match.tsl.moneyline.awayOpen,
      tslMlHome: match.tsl.moneyline.homeOpen,
      tslMlDraw: match.tsl.moneyline.drawOpen,
      spreadHome: match.tsl.spread.homeOpenLine,
      totalLine: match.tsl.total.openLine,
    });
    match.oddsHistory.push({
      time: nowStamp,
      tslMlAway: match.tsl.moneyline.away,
      tslMlHome: match.tsl.moneyline.home,
      tslMlDraw: match.tsl.moneyline.draw,
      spreadHome: match.tsl.spread.homeLine,
      totalLine: match.tsl.total.line,
    });
  } else {
    const last = match.oddsHistory[match.oddsHistory.length - 1];
    const changed =
      last.tslMlAway !== match.tsl.moneyline.away ||
      last.tslMlHome !== match.tsl.moneyline.home ||
      last.spreadHome !== match.tsl.spread.homeLine ||
      last.totalLine !== match.tsl.total.line;
    if (changed) {
      match.oddsHistory.push({
        time: nowStamp,
        tslMlAway: match.tsl.moneyline.away,
        tslMlHome: match.tsl.moneyline.home,
        tslMlDraw: match.tsl.moneyline.draw,
        spreadHome: match.tsl.spread.homeLine,
        totalLine: match.tsl.total.line,
      });
      if (match.oddsHistory.length > 24) match.oddsHistory.shift();
    }
  }

  return match;
}

function extractLeaders(competitor) {
  if (!Array.isArray(competitor?.leaders)) return [];
  return competitor.leaders
    .slice(0, 3)
    .map((l) => {
      const top = l.leaders?.[0];
      if (!top) return null;
      return {
        category: l.shortDisplayName || l.name || '',
        player: top.athlete?.displayName || '',
        value: top.displayValue || '',
      };
    })
    .filter(Boolean);
}

// Fetch ALL live/upcoming matches strictly for the 5 allowed sports within a 48-hour daily coupon window
export async function fetchAllTodayMatches(existingMatches = [], tslOverrides = {}) {
  const existingMap = new Map(existingMatches.map((m) => [m.id, m]));
  const todayUtc = formatEspnDate(0);
  const tomorrowUtc = formatEspnDate(1);
  const nowMs = Date.now();

  // Strict 5-sport feed definitions with explicit dates (NO 2-month-ahead MLB Spring Training!)
  const feeds = [
    // 1. 籃球 (NBA)
    { sportId: 'basketball', sportPath: 'basketball', leaguePath: 'nba', leagueZh: 'NBA 美國職籃', dates: [todayUtc, tomorrowUtc] },
    // 2. 美國冰球 (NHL ONLY)
    { sportId: 'ice_hockey', sportPath: 'hockey', leaguePath: 'nhl', leagueZh: 'NHL 國家冰球聯盟', dates: [todayUtc, tomorrowUtc] },
    // 3. 足球 (歐洲五大聯賽)
    { sportId: 'soccer', sportPath: 'soccer', leaguePath: 'eng.1', leagueZh: '英格蘭超級聯賽', dates: [todayUtc, tomorrowUtc] },
    { sportId: 'soccer', sportPath: 'soccer', leaguePath: 'esp.1', leagueZh: '西班牙甲級聯賽', dates: [todayUtc, tomorrowUtc] },
    { sportId: 'soccer', sportPath: 'soccer', leaguePath: 'ita.1', leagueZh: '義大利甲級聯賽', dates: [todayUtc, tomorrowUtc] },
    { sportId: 'soccer', sportPath: 'soccer', leaguePath: 'ger.1', leagueZh: '德國甲級聯賽', dates: [todayUtc, tomorrowUtc] },
    { sportId: 'soccer', sportPath: 'soccer', leaguePath: 'fra.1', leagueZh: '法國甲級聯賽', dates: [todayUtc, tomorrowUtc] },
    // 4. 棒球 (MLB — explicit today/tomorrow dates ONLY, never pull next year's spring training!)
    { sportId: 'baseball', sportPath: 'baseball', leaguePath: 'mlb', leagueZh: 'MLB 美國職棒', dates: [todayUtc, tomorrowUtc] },
    // 5. 網球 (ATP & WTA — filtered strictly to non-TBD, non-canceled matches within 48h)
    { sportId: 'tennis', sportPath: 'tennis', leaguePath: 'atp', leagueZh: 'ATP 男子職業網球', dates: [null] },
    { sportId: 'tennis', sportPath: 'tennis', leaguePath: 'wta', leagueZh: 'WTA 女子職業網球', dates: [null] },
  ];

  const requestTasks = [];
  for (const f of feeds) {
    for (const d of f.dates) {
      const qs = d ? `?dates=${d}` : '';
      const url = `https://site.api.espn.com/apis/site/v2/sports/${f.sportPath}/${f.leaguePath}/scoreboard${qs}`;
      requestTasks.push({ feed: f, url });
    }
  }

  // Batched fetching (5 at a time with retry) prevents ESPN throttling & NHL dropouts!
  const results = await runBatched(requestTasks, 5, async (task) => {
    const data = await fetchJson(task.url, FETCH_TIMEOUT_MS, 1);
    return { feed: task.feed, data };
  });

  const allMatches = [];
  const seenIds = new Set();
  const codeCounters = { basketball: 301, soccer: 501, baseball: 101, tennis: 2001, ice_hockey: 4401 };
  let activeFeedsCount = 0;
  const failedSportLeagues = new Set();

  for (const { feed, data } of results) {
    if (!ALLOWED_SPORT_IDS.includes(feed.sportId)) continue;
    if (!data || !Array.isArray(data.events)) {
      failedSportLeagues.add(`${feed.sportId}:${feed.leaguePath}`);
      continue;
    }
    activeFeedsCount++;

    for (const ev of data.events) {
      if (feed.sportId === 'tennis') {
        const comps = [];
        if (Array.isArray(ev.groupings)) {
          for (const g of ev.groupings) {
            if (Array.isArray(g.competitions)) comps.push(...g.competitions);
          }
        } else if (Array.isArray(ev.competitions)) {
          comps.push(...ev.competitions);
        }
        for (const comp of comps) {
          const stName = comp.status?.type?.name || '';
          if (comp.status?.type?.completed || stName === 'STATUS_CANCELED' || stName === 'STATUS_POSTPONED') continue;
          const competitors = comp.competitors || [];
          if (competitors.length < 2) continue;

          const p1 = competitors[0];
          const p2 = competitors[1];
          const homeName = p1.athlete?.displayName || '';
          const awayName = p2.athlete?.displayName || '';
          // Strictly skip TBD, null, or doubles placeholders
          if (!homeName || !awayName || homeName === 'TBD' || awayName === 'TBD') continue;

          const compDateMs = new Date(comp.date || ev.date || nowMs).getTime();
          const hoursAhead = (compDateMs - nowMs) / 3600000;
          if (hoursAhead > MAX_HOURS_AHEAD || hoursAhead < -8) continue;

          const idKey = `tennis-${comp.id}`;
          if (seenIds.has(idKey)) continue;
          seenIds.add(idKey);

          const p1Seed = p1.curatedRank?.current;
          const p2Seed = p2.curatedRank?.current;
          // Accurate seed label (大會種子, NOT 世界排名!)
          const homeRec = {
            overall: p1Seed ? Math.max(0.54, 0.66 - p1Seed * 0.012) : 0.52,
            home: p1Seed ? Math.max(0.54, 0.66 - p1Seed * 0.012) : 0.52,
            away: p1Seed ? Math.max(0.54, 0.66 - p1Seed * 0.012) : 0.52,
            text: p1Seed ? `大會第${p1Seed}種子` : '非種子選手',
          };
          const awayRec = {
            overall: p2Seed ? Math.max(0.54, 0.66 - p2Seed * 0.012) : 0.52,
            home: p2Seed ? Math.max(0.54, 0.66 - p2Seed * 0.012) : 0.52,
            away: p2Seed ? Math.max(0.54, 0.66 - p2Seed * 0.012) : 0.52,
            text: p2Seed ? `大會第${p2Seed}種子` : '非種子選手',
          };

          const code = codeCounters.tennis++;
          const oddsBundle = extractEspnOdds(comp, 'tennis', homeRec, awayRec, idKey);

          allMatches.push(
            buildMatchObject({
              espnId: comp.id,
              sportId: 'tennis',
              espnSportPath: feed.sportPath,
              espnLeaguePath: feed.leaguePath,
              leagueZh: `${feed.leagueZh} · ${ev.name || ''}`,
              eventCode: code,
              startTimeIso: comp.date || ev.date || new Date().toISOString(),
              statusState: comp.status?.type?.state || 'pre',
              statusDetail: comp.status?.type?.state === 'in' ? `進行中 ${comp.status?.type?.shortDetail || ''}` : '賽前投注中',
              awayTeamEn: awayName,
              homeTeamEn: homeName,
              awayScore: comp.status?.type?.state === 'in' ? (p2.score || null) : null,
              homeScore: comp.status?.type?.state === 'in' ? (p1.score || null) : null,
              awayRec,
              homeRec,
              awayLeaders: [],
              homeLeaders: [],
              oddsBundle,
              isSingle: code % 2 === 1,
              isLiveEligible: code % 2 === 1,
              seasonNote: null,
              existingMatch: existingMap.get(idKey),
              override: tslOverrides[idKey],
            })
          );
        }
        continue;
      }

      const comp = ev.competitions?.[0];
      if (!comp) continue;
      const state = ev.status?.type?.state || comp.status?.type?.state || 'pre';
      if (state === 'post' || ev.status?.type?.completed) continue;

      // Strict 48-hour daily coupon window (never leak 2-month-ahead spring training or off-season games!)
      const eventMs = new Date(ev.date || nowMs).getTime();
      const hoursAhead = (eventMs - nowMs) / 3600000;
      if (state === 'pre' && (hoursAhead > MAX_HOURS_AHEAD || hoursAhead < -4)) continue;

      const idKey = `${feed.sportId}-${ev.id}`;
      if (seenIds.has(idKey)) continue;
      seenIds.add(idKey);

      const competitors = comp.competitors || [];
      const home = competitors.find((c) => c.homeAway === 'home') || competitors[0];
      const away = competitors.find((c) => c.homeAway === 'away') || competitors[1];
      if (!home || !away) continue;

      const homeName = home.team?.displayName || 'Home';
      const awayName = away.team?.displayName || 'Away';
      const homeRec = parseRecordWinPct(home.records, feed.sportId);
      const awayRec = parseRecordWinPct(away.records, feed.sportId);

      const code = codeCounters[feed.sportId]++;
      const oddsBundle = extractEspnOdds(comp, feed.sportId, homeRec, awayRec, idKey);

      const isMarquee =
        feed.sportId === 'basketball'
          ? (code - 301) % 2 === 0
          : feed.sportId === 'soccer'
            ? feed.leaguePath === 'eng.1' || (code - 501) % 2 === 0
            : feed.sportId === 'ice_hockey'
              ? (code - 4401) % 2 === 0
              : true;

      allMatches.push(
        buildMatchObject({
          espnId: ev.id,
          sportId: feed.sportId,
          espnSportPath: feed.sportPath,
          espnLeaguePath: feed.leaguePath,
          leagueZh: feed.leagueZh,
          eventCode: code,
          startTimeIso: ev.date || new Date().toISOString(),
          statusState: state,
          statusDetail: state === 'in' ? `進行中 ${ev.status?.type?.shortDetail || ''}` : '賽前投注中',
          awayTeamEn: awayName,
          homeTeamEn: homeName,
          awayScore: state === 'in' ? away.score : null,
          homeScore: state === 'in' ? home.score : null,
          awayRec,
          homeRec,
          awayLeaders: extractLeaders(away),
          homeLeaders: extractLeaders(home),
          oddsBundle,
          isSingle: isMarquee,
          isLiveEligible: isMarquee,
          seasonNote: null,
          existingMatch: existingMap.get(idKey),
          override: tslOverrides[idKey],
        })
      );
    }
  }

  // If a league endpoint had a temporary timeout, retain non-expired cached matches for that league
  for (const prev of existingMatches) {
    const key = `${prev.sportId}:${prev.espnLeaguePath}`;
    if (failedSportLeagues.has(key) && !seenIds.has(prev.id)) {
      const evMs = new Date(prev.startTime).getTime();
      const hrs = (evMs - nowMs) / 3600000;
      if (hrs <= MAX_HOURS_AHEAD && hrs >= -3) {
        allMatches.push(prev);
        seenIds.add(prev.id);
      }
    }
  }

  // Enrich matches in parallel with multi-bookmaker live odds:
  // 1) Soccer -> Bet365 (ESPN Core API)
  // 2) NHL -> Unibet / Kambi (Real 3-Way Regular Time Away/Draw/Home + Puck Line + Total Goals!)
  // 3) Tennis -> Unibet / Kambi (Real live ATP/WTA match odds!)
  // 4) Pre-match injuries & ESPN Matchup Predictor
  const soccerForBet365 = allMatches.filter((m) => m.sportId === 'soccer' && !tslOverrides[m.id]);
  const nhlMatches = allMatches.filter((m) => m.sportId === 'ice_hockey' && !tslOverrides[m.id]);
  const tennisMatches = allMatches.filter((m) => m.sportId === 'tennis' && !tslOverrides[m.id]);
  const basketballMatches = allMatches.filter((m) => m.sportId === 'basketball');
  const toEnrich = allMatches
    .filter((m) => ['basketball', 'ice_hockey', 'soccer'].includes(m.sportId) && !m.playerIntel.summaryFetched)
    .slice(0, 14);

  const [, kambiNhlList, kambiTennisList, nba3ptByTeam] = await Promise.all([
    runBatched(soccerForBet365, 5, async (m) => {
      const b365 = await fetchBet365CoreOdds(m.espnSportPath, m.espnLeaguePath, m.espnId);
      if (b365) {
        applyBet365OddsToMatch(m, b365, Boolean(tslOverrides[m.id]));
      }
    }),
    nhlMatches.length > 0 ? fetchKambiNhlOdds() : Promise.resolve([]),
    tennisMatches.length > 0 ? fetchKambiTennisOdds() : Promise.resolve([]),
    basketballMatches.length > 0 ? fetchNbaRecentThreePointStats() : Promise.resolve({}),
    runBatched(toEnrich, 4, async (m) => {
      const details = await fetchEspnSummaryDetails(m.espnSportPath, m.espnLeaguePath, m.espnId);
      if (details) {
        m.playerIntel = {
          injuries: details.injuries,
          predictor: details.predictor,
          summaryFetched: true,
        };
      }
    }),
  ]);

  // Attach real NBA recent 5-game 3-point shooting stats onto basketball matches
  for (const m of basketballMatches) {
    m.home.threePoint = nba3ptByTeam?.[m.home.nameEn] || null;
    m.away.threePoint = nba3ptByTeam?.[m.away.nameEn] || null;
  }

  // Match & apply real Unibet (Kambi) 3-way NHL Regular Time odds
  for (const m of nhlMatches) {
    const kHit = (kambiNhlList || []).find(
      (k) =>
        (teamNicknameMatch(m.home.nameEn, k.homeName) || teamNicknameMatch(m.home.nameEn, k.homeShort)) &&
        (teamNicknameMatch(m.away.nameEn, k.awayName) || teamNicknameMatch(m.away.nameEn, k.awayShort))
    );
    if (kHit) {
      applyKambiNhlOddsToMatch(m, kHit, Boolean(tslOverrides[m.id]));
    }
  }

  // Match & apply real Unibet (Kambi) Tennis odds
  for (const m of tennisMatches) {
    const homeLast = normEntity(m.home.nameEn).split(' ').pop();
    const awayLast = normEntity(m.away.nameEn).split(' ').pop();
    if (!homeLast || !awayLast || homeLast.length < 3 || awayLast.length < 3) continue;
    const kHit = (kambiTennisList || []).find((k) => {
      const nm = normEntity(k.englishName);
      return nm.includes(homeLast) && nm.includes(awayLast);
    });
    if (kHit) {
      applyKambiTennisOddsToMatch(m, kHit, Boolean(tslOverrides[m.id]));
    }
  }

  allMatches.sort((a, b) => {
    if (a.status === 'in' && b.status !== 'in') return -1;
    if (b.status === 'in' && a.status !== 'in') return 1;
    return new Date(a.startTime).getTime() - new Date(b.startTime).getTime();
  });

  const providerCounts = {};
  let liveBookmakerMatchCount = 0;
  for (const m of allMatches) {
    if (m.hasLiveBookmakerOdds) liveBookmakerMatchCount++;
    const key = m.oddsSource || '國際盤待開盤(參考)';
    providerCounts[key] = (providerCounts[key] || 0) + 1;
  }

  const excludedExamples = ['美式足球(NFL)', '排球', '羽球', '桌球', '電子競技', '一級方程式賽車'];

  return {
    matches: allMatches,
    activeFeedsCount,
    liveBookmakerMatchCount,
    providerCounts,
    excludedSportsCount: excludedExamples.length,
    excludedSportsExamples: excludedExamples,
  };
}

function getTaipeiDateFromIso(isoStr) {
  if (!isoStr) return null;
  const dt = new Date(isoStr);
  if (Number.isNaN(dt.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(dt);
  const y = parts.find((p) => p.type === 'year')?.value;
  const m = parts.find((p) => p.type === 'month')?.value;
  const d = parts.find((p) => p.type === 'day')?.value;
  return y && m && d ? `${y}-${m}-${d}` : null;
}

// Fetch REAL completed results for BOTH yesterday AND today's already-finished matches (Asia/Taipei)
// across all 5 allowed sports: NBA, NHL, Soccer (Top 5 leagues), MLB, and ATP/WTA Tennis.
export async function fetchCompletedMatchesYesterdayAndToday() {
  const yesterdayDate = getTaipeiDateString(-1);
  const todayDate = getTaipeiDateString(0);
  const y2 = formatEspnDate(-2);
  const y1 = formatEspnDate(-1);
  const y0 = formatEspnDate(0);

  const feeds = [
    // US sports: query y2, y1, y0 in UTC so full Taipei yesterday + today windows are covered
    { sportId: 'basketball', sportPath: 'basketball', leaguePath: 'nba', leagueZh: 'NBA 美國職籃', date: y2 },
    { sportId: 'basketball', sportPath: 'basketball', leaguePath: 'nba', leagueZh: 'NBA 美國職籃', date: y1 },
    { sportId: 'basketball', sportPath: 'basketball', leaguePath: 'nba', leagueZh: 'NBA 美國職籃', date: y0 },
    { sportId: 'ice_hockey', sportPath: 'hockey', leaguePath: 'nhl', leagueZh: 'NHL 國家冰球聯盟', date: y2 },
    { sportId: 'ice_hockey', sportPath: 'hockey', leaguePath: 'nhl', leagueZh: 'NHL 國家冰球聯盟', date: y1 },
    { sportId: 'ice_hockey', sportPath: 'hockey', leaguePath: 'nhl', leagueZh: 'NHL 國家冰球聯盟', date: y0 },
    { sportId: 'baseball', sportPath: 'baseball', leaguePath: 'mlb', leagueZh: 'MLB 美國職棒', date: y2 },
    { sportId: 'baseball', sportPath: 'baseball', leaguePath: 'mlb', leagueZh: 'MLB 美國職棒', date: y1 },
    { sportId: 'baseball', sportPath: 'baseball', leaguePath: 'mlb', leagueZh: 'MLB 美國職棒', date: y0 },
    // European Top 5 Soccer leagues: y1 & y0 cover Taipei yesterday + today
    { sportId: 'soccer', sportPath: 'soccer', leaguePath: 'eng.1', leagueZh: '英格蘭超級聯賽', date: y1 },
    { sportId: 'soccer', sportPath: 'soccer', leaguePath: 'eng.1', leagueZh: '英格蘭超級聯賽', date: y0 },
    { sportId: 'soccer', sportPath: 'soccer', leaguePath: 'esp.1', leagueZh: '西班牙甲級聯賽', date: y1 },
    { sportId: 'soccer', sportPath: 'soccer', leaguePath: 'esp.1', leagueZh: '西班牙甲級聯賽', date: y0 },
    { sportId: 'soccer', sportPath: 'soccer', leaguePath: 'ita.1', leagueZh: '義大利甲級聯賽', date: y1 },
    { sportId: 'soccer', sportPath: 'soccer', leaguePath: 'ita.1', leagueZh: '義大利甲級聯賽', date: y0 },
    { sportId: 'soccer', sportPath: 'soccer', leaguePath: 'ger.1', leagueZh: '德國甲級聯賽', date: y1 },
    { sportId: 'soccer', sportPath: 'soccer', leaguePath: 'ger.1', leagueZh: '德國甲級聯賽', date: y0 },
    { sportId: 'soccer', sportPath: 'soccer', leaguePath: 'fra.1', leagueZh: '法國甲級聯賽', date: y1 },
    { sportId: 'soccer', sportPath: 'soccer', leaguePath: 'fra.1', leagueZh: '法國甲級聯賽', date: y0 },
    // Tennis ATP & WTA scoreboards include recent completed rounds
    { sportId: 'tennis', sportPath: 'tennis', leaguePath: 'atp', leagueZh: 'ATP 男子職業網球', date: null },
    { sportId: 'tennis', sportPath: 'tennis', leaguePath: 'wta', leagueZh: 'WTA 女子職業網球', date: null },
  ];

  const responses = await runBatched(feeds, 6, async (f) => {
    const url = f.date
      ? `https://site.api.espn.com/apis/site/v2/sports/${f.sportPath}/${f.leaguePath}/scoreboard?dates=${f.date}`
      : `https://site.api.espn.com/apis/site/v2/sports/${f.sportPath}/${f.leaguePath}/scoreboard`;
    const data = await fetchJson(url, FETCH_TIMEOUT_MS, 1);
    return { feed: f, data };
  });

  const yesterdayMatches = [];
  const todayMatches = [];
  const seen = new Set();
  const codeCounters = { basketball: 351, soccer: 551, baseball: 151, tennis: 2051, ice_hockey: 4451 };

  for (const { feed, data } of responses) {
    if (!data || !Array.isArray(data.events)) continue;

    if (feed.sportId === 'tennis') {
      for (const ev of data.events) {
        const comps = [];
        if (Array.isArray(ev.groupings)) {
          for (const g of ev.groupings) {
            if (Array.isArray(g.competitions)) comps.push(...g.competitions);
          }
        } else if (Array.isArray(ev.competitions)) {
          comps.push(...ev.competitions);
        }

        for (const comp of comps) {
          if (!comp.status?.type?.completed) continue;
          const competitors = comp.competitors || [];
          if (competitors.length < 2) continue;

          const p1 = competitors[0];
          const p2 = competitors[1];
          const homeName = p1.athlete?.displayName || '';
          const awayName = p2.athlete?.displayName || '';
          if (!homeName || !awayName || homeName === 'TBD' || awayName === 'TBD') continue;

          const idKey = `tennis-${comp.id}`;
          if (seen.has(idKey)) continue;

          const eventIso = comp.date || ev.date;
          const matchDate = getTaipeiDateFromIso(eventIso);
          if (matchDate !== yesterdayDate && matchDate !== todayDate) continue;
          seen.add(idKey);

          const p1Lines = Array.isArray(p1.linescores) ? p1.linescores : [];
          const p2Lines = Array.isArray(p2.linescores) ? p2.linescores : [];
          const homeGames = p1Lines.reduce((acc, s) => acc + (Number(s?.value) || 0), 0);
          const awayGames = p2Lines.reduce((acc, s) => acc + (Number(s?.value) || 0), 0);
          const homeSets = p1Lines.filter((s) => s?.winner).length || (p1.winner ? 2 : 0);
          const awaySets = p2Lines.filter((s) => s?.winner).length || (p2.winner ? 2 : 0);
          const setPairs = [];
          const setCount = Math.max(p1Lines.length, p2Lines.length);
          for (let i = 0; i < setCount; i++) {
            const gA = p2Lines[i]?.value;
            const gH = p1Lines[i]?.value;
            if (gA !== undefined && gH !== undefined) setPairs.push(`${gA}-${gH}`);
          }
          const finalScoreText =
            setPairs.length > 0
              ? `${awaySets} : ${homeSets} (${setPairs.join(', ')})`
              : `${awaySets} : ${homeSets}`;

          const p1Seed = p1.curatedRank?.current;
          const p2Seed = p2.curatedRank?.current;
          const homeRec = {
            overall: p1Seed ? Math.max(0.54, 0.66 - p1Seed * 0.012) : 0.52,
            home: p1Seed ? Math.max(0.54, 0.66 - p1Seed * 0.012) : 0.52,
            away: p1Seed ? Math.max(0.54, 0.66 - p1Seed * 0.012) : 0.52,
            text: p1Seed ? `大會第${p1Seed}種子` : '非種子選手',
          };
          const awayRec = {
            overall: p2Seed ? Math.max(0.54, 0.66 - p2Seed * 0.012) : 0.52,
            home: p2Seed ? Math.max(0.54, 0.66 - p2Seed * 0.012) : 0.52,
            away: p2Seed ? Math.max(0.54, 0.66 - p2Seed * 0.012) : 0.52,
            text: p2Seed ? `大會第${p2Seed}種子` : '非種子選手',
          };
          const oddsBundle = extractEspnOdds(comp, 'tennis', homeRec, awayRec, idKey);
          const actualOutcome = p1.winner ? 'home' : 'away';

          const item = {
            id: idKey,
            espnId: String(comp.id),
            eventCode: String(codeCounters.tennis++),
            sportId: 'tennis',
            sportZh: ALLOWED_SPORTS.tennis.nameZh,
            leagueZh: `${feed.leagueZh}${ev.name ? ` · ${ev.name}` : ''}`,
            date: matchDate,
            resultBucket: matchDate === todayDate ? 'today' : 'yesterday',
            startTime: eventIso,
            startTimeTaipei: getTaipeiTimeLabel(new Date(eventIso)).slice(5, 16),
            statusDetail: comp.status?.type?.shortDetail || 'Final',
            away: {
              nameEn: awayName,
              nameZh: toZhTeam(awayName),
              score: awayGames || awaySets,
              sets: awaySets,
              record: awayRec.text,
              winPct: +awayRec.overall.toFixed(3),
              splitWinPct: +awayRec.away.toFixed(3),
            },
            home: {
              nameEn: homeName,
              nameZh: toZhTeam(homeName),
              score: homeGames || homeSets,
              sets: homeSets,
              record: homeRec.text,
              winPct: +homeRec.overall.toFixed(3),
              splitWinPct: +homeRec.home.toFixed(3),
            },
            finalScoreText,
            actualOutcome,
            totalScore: homeGames + awayGames,
            tsl: oddsBundle.tsl,
            international: oddsBundle.international,
          };

          if (item.resultBucket === 'today') todayMatches.push(item);
          else yesterdayMatches.push(item);
        }
      }
      continue;
    }

    for (const ev of data.events) {
      if (!ev.status?.type?.completed) continue;
      const idKey = `${feed.sportId}-${ev.id}`;
      if (seen.has(idKey)) continue;

      const matchDate = getTaipeiDateFromIso(ev.date);
      if (matchDate !== yesterdayDate && matchDate !== todayDate) continue;
      seen.add(idKey);

      const comp = ev.competitions?.[0];
      const home = comp?.competitors?.find((c) => c.homeAway === 'home');
      const away = comp?.competitors?.find((c) => c.homeAway === 'away');
      if (!home || !away) continue;

      const homeScore = Number(home.score ?? 0);
      const awayScore = Number(away.score ?? 0);
      const homeRec = parseRecordWinPct(home.records, feed.sportId);
      const awayRec = parseRecordWinPct(away.records, feed.sportId);
      const oddsBundle = extractEspnOdds(comp, feed.sportId, homeRec, awayRec, idKey);

      // For 3-way NHL Regular Time (60 min) markets (Moneyline, Puck Line, Total Goals):
      // games decided in OT/SO ended tied at the end of Period 3 (exclude OT/SO goals from 60-min score & total!)
      const shortDetail = ev.status?.type?.shortDetail || '';
      const isNhlOtOrSo =
        feed.sportId === 'ice_hockey' &&
        (/OT|SO/i.test(shortDetail) || (home.linescores?.length || 0) > 3);

      let settledAwayScore = awayScore;
      let settledHomeScore = homeScore;
      if (isNhlOtOrSo) {
        const awayRegPeriods = (away.linescores || []).slice(0, 3);
        const homeRegPeriods = (home.linescores || []).slice(0, 3);
        if (awayRegPeriods.length === 3 && homeRegPeriods.length === 3) {
          settledAwayScore = awayRegPeriods.reduce((acc, p) => acc + (Number(p?.value) || 0), 0);
          settledHomeScore = homeRegPeriods.reduce((acc, p) => acc + (Number(p?.value) || 0), 0);
        } else {
          const tiedReg = Math.min(awayScore, homeScore);
          settledAwayScore = tiedReg;
          settledHomeScore = tiedReg;
        }
      }

      const actualOutcome = isNhlOtOrSo
        ? 'draw'
        : settledHomeScore > settledAwayScore
          ? 'home'
          : settledAwayScore > settledHomeScore
            ? 'away'
            : 'draw';

      const finalScoreText = isNhlOtOrSo
        ? `${settledAwayScore} : ${settledHomeScore} (法定60分 / ${/SO/i.test(shortDetail) ? 'SO' : 'OT'} ${awayScore}:${homeScore})`
        : `${awayScore} : ${homeScore}`;

      const item = {
        id: idKey,
        espnId: String(ev.id),
        eventCode: String(codeCounters[feed.sportId]++),
        sportId: feed.sportId,
        sportZh: ALLOWED_SPORTS[feed.sportId].nameZh,
        leagueZh: feed.leagueZh,
        date: matchDate,
        resultBucket: matchDate === todayDate ? 'today' : 'yesterday',
        startTime: ev.date,
        startTimeTaipei: getTaipeiTimeLabel(new Date(ev.date)).slice(5, 16),
        statusDetail: shortDetail || 'Final',
        away: {
          nameEn: away.team?.displayName || 'Away',
          nameZh: toZhTeam(away.team?.displayName || 'Away'),
          score: settledAwayScore,
          finalInclOtScore: awayScore,
          record: awayRec.text,
          winPct: +awayRec.overall.toFixed(3),
          splitWinPct: +awayRec.away.toFixed(3),
        },
        home: {
          nameEn: home.team?.displayName || 'Home',
          nameZh: toZhTeam(home.team?.displayName || 'Home'),
          score: settledHomeScore,
          finalInclOtScore: homeScore,
          record: homeRec.text,
          winPct: +homeRec.overall.toFixed(3),
          splitWinPct: +homeRec.home.toFixed(3),
        },
        finalScoreText,
        actualOutcome,
        totalScore: settledHomeScore + settledAwayScore,
        tsl: oddsBundle.tsl,
        international: oddsBundle.international,
      };

      if (item.resultBucket === 'today') todayMatches.push(item);
      else yesterdayMatches.push(item);
    }
  }

  // Attach cached NBA recent 3-point shooting stats onto completed basketball matches
  const nbaCompleted = [...todayMatches, ...yesterdayMatches].filter((m) => m.sportId === 'basketball');
  if (nbaCompleted.length > 0) {
    const nba3ptByTeam = await fetchNbaRecentThreePointStats();
    for (const m of nbaCompleted) {
      m.home.threePoint = nba3ptByTeam?.[m.home.nameEn] || null;
      m.away.threePoint = nba3ptByTeam?.[m.away.nameEn] || null;
    }
  }

  // Sort newest first within each bucket so recently finished games show at the top
  const byTimeDesc = (a, b) => new Date(b.startTime || 0).getTime() - new Date(a.startTime || 0).getTime();
  todayMatches.sort(byTimeDesc);
  yesterdayMatches.sort(byTimeDesc);

  return {
    yesterdayDate,
    todayDate,
    todayMatches,
    yesterdayMatches,
    allCompleted: [...todayMatches, ...yesterdayMatches],
  };
}

// Backwards-compatible helper returning yesterday's completed matches
export async function fetchYesterdayCompletedMatches() {
  const { yesterdayMatches } = await fetchCompletedMatchesYesterdayAndToday();
  return yesterdayMatches;
}
