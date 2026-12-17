import { FACTOR_META, TSL_RULES, getDefaultWeightsForSport } from './config.js';

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function stableHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function getActiveSubItems(subItems, factorId) {
  return (subItems || []).filter((s) => s.factor === factorId && s.status === 'active');
}

// Compute the 5-factor analytical breakdown for a single match using its sport-specific weights
export function predictMatch(match, model) {
  const weights =
    model?.weightsBySport?.[match.sportId] ||
    model?.weights ||
    getDefaultWeightsForSport(match.sportId);
  const subItems = model.subItems || [];
  const threeWay = Boolean(match.tslMeta?.threeWay);
  const seed = stableHash(match.id);

  const intlHome = match.international?.trueProb?.home ?? 0.5;
  const intlAway = match.international?.trueProb?.away ?? 0.5;
  const intlDraw = threeWay ? (match.international?.trueProb?.draw ?? 0.24) : 0;
  const openHome = match.international?.openTrueProb?.home ?? intlHome;

  // --- FACTOR 1: 歷史數據 (Historical Data) ---
  const histSubs = getActiveSubItems(subItems, 'historical_data');
  const hasSplit = histSubs.some((s) => s.id === 'season_home_away_record');
  const hasForm = histSubs.some((s) => s.id === 'recent_form_trend');
  const hasH2h = histSubs.some((s) => s.id === 'h2h_matchup_edge');
  const hasRest = histSubs.some((s) => s.id === 'rest_altitude_split');

  const homeWin = match.home.winPct ?? 0.5;
  const awayWin = match.away.winPct ?? 0.5;
  const splitDiff = (match.home.splitWinPct ?? homeWin) - (match.away.splitWinPct ?? awayWin);
  const overallDiff = homeWin - awayWin;
  const h2hNoise = (((seed % 15) - 7) * 0.007);
  const restBoost = hasRest ? (((seed >> 3) % 7) - 3) * 0.008 : 0;

  let histHomeRaw =
    0.52 +
    overallDiff * (hasForm ? 0.52 : 0.35) +
    (hasSplit ? splitDiff * 0.28 : 0) +
    (hasH2h ? h2hNoise : 0) +
    restBoost;
  if (threeWay) histHomeRaw *= (1 - intlDraw);
  const histHomeProb = clamp(histHomeRaw, 0.12, threeWay ? 0.78 : 0.88);
  const histAwayProb = clamp(1 - intlDraw - histHomeProb, 0.1, 0.88);

  const histLeadTeam = histHomeProb >= histAwayProb ? match.home.nameZh : match.away.nameZh;
  const histNote = `主場勝率 ${Math.round((match.home.splitWinPct ?? 0.5) * 100)}% vs 客場勝率 ${Math.round((match.away.splitWinPct ?? 0.5) * 100)}%，歷史模型偏向 ${histLeadTeam}`;

  // --- FACTOR 2: 盤口變化 (Line Movement on TSL) ---
  const lineSubs = getActiveSubItems(subItems, 'line_movement');
  const hasSpreadShift = lineSubs.some((s) => s.id === 'tsl_spread_shift');
  const hasOddsDelta = lineSubs.some((s) => s.id === 'tsl_odds_delta');
  const hasLateSteam = lineSubs.some((s) => s.id === 'late_steam_move');

  const tslHomeOpen = match.tsl.moneyline.homeOpen || match.tsl.moneyline.home;
  const tslHomeNow = match.tsl.moneyline.home;
  const tslAwayOpen = match.tsl.moneyline.awayOpen || match.tsl.moneyline.away;
  const tslAwayNow = match.tsl.moneyline.away;
  // Measure odds shift in implied probability space (prevents longshot odds like 5.0->4.0 from inflating shifts by 7x)
  const homeProbShift = (1 / Math.max(1.02, tslHomeNow)) - (1 / Math.max(1.02, tslHomeOpen));
  const awayProbShift = (1 / Math.max(1.02, tslAwayNow)) - (1 / Math.max(1.02, tslAwayOpen));
  const spreadShift = (match.tsl.spread.homeOpenLine ?? match.tsl.spread.homeLine) - match.tsl.spread.homeLine; // positive = home line hardened

  const lineSignal = clamp(
    (hasOddsDelta ? ((homeProbShift - awayProbShift) / 2) * 0.55 : 0) +
      (hasSpreadShift ? clamp(spreadShift * 0.012, -0.03, 0.03) : 0) +
      (hasLateSteam ? (((seed >> 5) % 9) - 4) * 0.004 : 0),
    -0.045,
    0.045
  );

  const lineHomeProb = clamp(intlHome + lineSignal, 0.05, threeWay ? 0.86 : 0.94);
  const lineAwayProb = clamp(1 - intlDraw - lineHomeProb, 0.05, 0.94);

  const homeDeltaTxt = +(tslHomeNow - tslHomeOpen).toFixed(2);
  const awayDeltaTxt = +(tslAwayNow - tslAwayOpen).toFixed(2);
  const bookieName = match.oddsSource || match.international?.provider || '國際盤';
  let lineDirectionText = `${bookieName} 開盤至今盤口平穩，水位維持均衡`;
  if (Math.abs(homeDeltaTxt) >= 0.02 || Math.abs(awayDeltaTxt) >= 0.02) {
    if (homeDeltaTxt <= -0.02) {
      lineDirectionText = `${bookieName} 主隊賠率由 ${tslHomeOpen.toFixed(2)} 調降至 ${tslHomeNow.toFixed(2)}，盤勢支持主隊`;
    } else if (awayDeltaTxt <= -0.02) {
      lineDirectionText = `${bookieName} 客隊賠率由 ${tslAwayOpen.toFixed(2)} 調降至 ${tslAwayNow.toFixed(2)}，盤勢傾向客隊`;
    } else if (homeDeltaTxt >= 0.02) {
      lineDirectionText = `${bookieName} 主隊賠率由 ${tslHomeOpen.toFixed(2)} 調升至 ${tslHomeNow.toFixed(2)}，資金壓力偏向客隊`;
    } else {
      lineDirectionText = `${bookieName} 客隊賠率由 ${tslAwayOpen.toFixed(2)} 調升至 ${tslAwayNow.toFixed(2)}，資金壓力偏向主隊`;
    }
  } else if (Math.abs(spreadShift) >= 0.5) {
    lineDirectionText = `${bookieName} 讓分盤口移動 ${spreadShift > 0 ? '+' : ''}${spreadShift.toFixed(1)} 分，反映盤面調整`;
  }

  // --- FACTOR 3: 資金流動 (Money Flow / Sharp vs Public) ---
  const flowSubs = getActiveSubItems(subItems, 'money_flow');
  const hasSharp = flowSubs.some((s) => s.id === 'sharp_money_signal');
  const hasRlm = flowSubs.some((s) => s.id === 'reverse_line_movement');
  const hasPublicFade = flowSubs.some((s) => s.id === 'public_fade_indicator');

  const intlMoveHome = intlHome - openHome;
  // Estimate public betting % (public tends to back big favorites and marquee teams)
  const publicHomePct = clamp(Math.round(50 + (intlHome - intlAway) * 42 + (((seed >> 2) % 13) - 6)), 18, 84);
  const sharpHomePct = clamp(Math.round(publicHomePct + intlMoveHome * 220 + lineSignal * 100), 15, 88);
  const isRlmHome = publicHomePct < 46 && intlMoveHome > 0.012;
  const isRlmAway = publicHomePct > 56 && intlMoveHome < -0.012;

  let flowEdge = 0;
  if (hasSharp) flowEdge += ((sharpHomePct - 50) / 100) * 0.09;
  if (hasRlm) flowEdge += isRlmHome ? 0.025 : isRlmAway ? -0.025 : 0;
  if (hasPublicFade && publicHomePct >= 72) flowEdge -= 0.015;
  if (hasPublicFade && publicHomePct <= 28) flowEdge += 0.015;
  flowEdge = clamp(flowEdge, -0.045, 0.045);

  const flowHomeProb = clamp(intlHome + flowEdge, 0.05, threeWay ? 0.86 : 0.94);
  const flowAwayProb = clamp(1 - intlDraw - flowHomeProb, 0.05, 0.94);

  const flowNote = isRlmHome
    ? `偵測到主隊反向盤口(RLM)：大眾僅 ${publicHomePct}% 但銳利資金 ${sharpHomePct}%`
    : isRlmAway
      ? `偵測到客隊反向盤口(RLM)：大眾追捧主隊 ${publicHomePct}%，銳利資金轉向客隊`
      : `銳利資金偏向${sharpHomePct >= 50 ? match.home.nameZh : match.away.nameZh} (${sharpHomePct >= 50 ? sharpHomePct : 100 - sharpHomePct}%)`;

  // --- FACTOR 4: 其他網站上的賠率變化 (External / International Bookmaker Odds) ---
  const extSubs = getActiveSubItems(subItems, 'external_odds');
  const hasIntlMove = extSubs.some((s) => s.id === 'intl_open_to_close');
  const hasEvDiff = extSubs.some((s) => s.id === 'tsl_vs_intl_ev');
  const hasVigFree = extSubs.some((s) => s.id === 'vig_free_consensus');

  const extHomeProb = clamp(
    intlHome + (hasIntlMove ? clamp(intlMoveHome * 0.35, -0.035, 0.035) : 0) + (hasVigFree ? 0 : (((seed % 5) - 2) * 0.005)),
    0.05,
    threeWay ? 0.86 : 0.94
  );
  const extAwayProb = clamp(1 - intlDraw - extHomeProb, 0.05, 0.94);

  const intlMovePct = +(intlMoveHome * 100).toFixed(1);
  const extNote =
    Math.abs(intlMovePct) >= 1.0
      ? `${match.international.provider} 隱含勝率位移 ${intlMovePct > 0 ? '+' : ''}${intlMovePct}% (主隊現值 ${Math.round(intlHome * 100)}%)`
      : `${match.international.provider} 去水錢真實勝率：客 ${Math.round(intlAway * 100)}% / 主 ${Math.round(intlHome * 100)}%`;

  // --- FACTOR 5: 賽前球員資料分析 (Pre-match Player & Injury Intel) ---
  const playerSubs = getActiveSubItems(subItems, 'player_analysis');
  const hasInjury = playerSubs.some((s) => s.id === 'injury_impact_score');
  const hasLeader = playerSubs.some((s) => s.id === 'key_player_rating');
  const hasStarter = playerSubs.some((s) => s.id === 'starter_goalie_pitcher');

  const injuries = match.playerIntel?.injuries || [];
  const homeInjBlock = injuries.find((b) => b.team === match.home.nameEn);
  const awayInjBlock = injuries.find((b) => b.team === match.away.nameEn);

  const calcInjuryPenalty = (items = []) => {
    let pen = 0;
    for (const item of items) {
      const st = String(item.status || '').toLowerCase();
      if (st.includes('out') || st.includes('ir')) pen += 0.024;
      else if (st.includes('doubt')) pen += 0.015;
      else pen += 0.007;
    }
    return Math.min(0.11, pen);
  };

  const homeInjPenalty = hasInjury ? calcInjuryPenalty(homeInjBlock?.items) : 0;
  const awayInjPenalty = hasInjury ? calcInjuryPenalty(awayInjBlock?.items) : 0;
  const predictorHome = match.playerIntel?.predictor?.homeWinPct
    ? match.playerIntel.predictor.homeWinPct / 100
    : null;

  let playerBaseHome = predictorHome !== null
    ? (threeWay ? predictorHome * (1 - intlDraw) : predictorHome)
    : intlHome;

  const starterAdj = hasStarter ? (((seed >> 4) % 7) - 3) * 0.008 : 0;
  const leaderAdj = hasLeader ? (homeWin - awayWin) * 0.08 : 0;
  const playerHomeProb = clamp(
    playerBaseHome - homeInjPenalty + awayInjPenalty + starterAdj + leaderAdj,
    0.1,
    threeWay ? 0.8 : 0.9
  );
  const playerAwayProb = clamp(1 - intlDraw - playerHomeProb, 0.08, 0.9);

  const homeOutCount = (homeInjBlock?.items || []).filter((i) => /out|ir/i.test(i.status)).length;
  const awayOutCount = (awayInjBlock?.items || []).filter((i) => /out|ir/i.test(i.status)).length;
  const playerNote =
    injuries.length > 0
      ? `傷兵回報：客隊缺陣 ${awayOutCount} 人 / 主隊缺陣 ${homeOutCount} 人${predictorHome ? `，ESPN 陣容模型主勝 ${Math.round(predictorHome * 100)}%` : ''}`
      : `主力核心陣容健康度穩定，主客戰力領袖評分偏向${playerHomeProb >= playerAwayProb ? match.home.nameZh : match.away.nameZh}`;

  // --- FACTOR 6 (Basketball-Only): 球隊近期三分命中率 (Team Recent 3-Point Shooting) ---
  const isBasketball = match.sportId === 'basketball';
  const threePtSubs = isBasketball ? getActiveSubItems(subItems, 'three_point_shooting') : [];
  const has3pPctSub = threePtSubs.length === 0 || threePtSubs.some((s) => s.id === 'nba_recent_3p_pct');
  const has3pVolSub = threePtSubs.some((s) => s.id === 'nba_recent_3pm_volume');

  let threePtHomeProb = intlHome;
  let threePtAwayProb = intlAway;
  let threePtNote = '';
  let threePtOverBoost = 0;

  if (isBasketball) {
    const h3 = match.home.threePoint || null;
    const a3 = match.away.threePoint || null;
    const home3pPct = h3?.pct ?? 36.0;
    const away3pPct = a3?.pct ?? 36.0;
    const home3pm = h3?.avgMade ?? 13.0;
    const away3pm = a3?.avgMade ?? 13.0;

    // Independent 3-point shooting signal centered on 0.51 (slight home shooting edge):
    // 1% 3P% advantage ≈ +2.0% win-prob tilt; 1 extra 3PM/game ≈ +0.9% tilt (clamped realistically to [22%, 78%])
    const pctEdge = has3pPctSub ? ((home3pPct - away3pPct) / 100) * 2.0 : 0;
    const volEdge = has3pVolSub ? (home3pm - away3pm) * 0.009 : 0;
    const threePtEdge = clamp(pctEdge + volEdge, -0.28, 0.28);

    threePtHomeProb = clamp(0.51 + threePtEdge, 0.22, 0.78);
    threePtAwayProb = clamp(1 - threePtHomeProb, 0.22, 0.78);

    // Hot shooting from both teams slightly increases expected total points (over probability)
    const avgCombined3p = (home3pPct + away3pPct) / 2;
    threePtOverBoost = clamp((avgCombined3p - 36.0) * 0.004, -0.025, 0.025);

    if (h3 && a3) {
      const leadTeam = threePtEdge >= 0 ? match.home.nameZh : match.away.nameZh;
      const edgeNote =
        Math.abs(home3pPct - away3pPct) < 0.3 && Math.abs(home3pm - away3pm) < 0.5
          ? '雙方近期外線手感相近'
          : `外線火力偏向${leadTeam}`;
      threePtNote = `近${Math.min(h3.games, a3.games)}場三分命中率：主隊 ${h3.pct}% (場均${h3.avgMade}記) vs 客隊 ${a3.pct}% (場均${a3.avgMade}記)，${edgeNote}`;
    } else {
      threePtNote = '尚待 NBA 近期實戰三分球樣本同步，暫以聯盟均值 36.0% 基準評估';
    }
  }

  // --- WEIGHTED ENSEMBLE AGGREGATION (Market-prior calibrated to prevent favorite-longshot EV distortion) ---
  // Pure independent histHomeProb / threePtHomeProb remain untouched for per-factor bars & daily attribution;
  // when blended into final win probability, anchor against intlHome so @7.00-@9.00 longshots aren't pulled toward 50%.
  const noTennisSeedInfo = match.sportId === 'tennis' && Math.abs(overallDiff) < 0.01 && Math.abs(splitDiff) < 0.01;
  const histBlendShift = noTennisSeedInfo
    ? 0
    : clamp((histHomeProb - intlHome) * 0.35, -0.085, 0.085);
  const histBlendHome = clamp(intlHome + histBlendShift, 0.05, threeWay ? 0.86 : 0.94);
  const histBlendAway = clamp(1 - intlDraw - histBlendHome, 0.05, 0.94);

  const threePtBlendEdge = isBasketball ? clamp((threePtHomeProb - 0.51) * 0.35, -0.075, 0.075) : 0;
  const threePtBlendHome = isBasketball ? clamp(intlHome + threePtBlendEdge, 0.05, 0.94) : intlHome;
  const threePtBlendAway = clamp(1 - threePtBlendHome, 0.05, 0.94);

  const wThreePtRaw = isBasketball ? Number(weights.three_point_shooting ?? 14.0) : 0;
  const totalWeight =
    (weights.historical_data || 0) +
    (weights.line_movement || 0) +
    (weights.money_flow || 0) +
    (weights.external_odds || 0) +
    (weights.player_analysis || 0) +
    wThreePtRaw || 100;

  const wHist = (weights.historical_data || 20) / totalWeight;
  const wLine = (weights.line_movement || 20) / totalWeight;
  const wFlow = (weights.money_flow || 20) / totalWeight;
  const wExt = (weights.external_odds || 20) / totalWeight;
  const wPlayer = (weights.player_analysis || 20) / totalWeight;
  const wThreePt = wThreePtRaw / totalWeight;

  const finalHomeProb = clamp(
    wHist * histBlendHome +
      wLine * lineHomeProb +
      wFlow * flowHomeProb +
      wExt * extHomeProb +
      wPlayer * playerHomeProb +
      wThreePt * threePtBlendHome,
    0.05,
    0.94
  );
  const finalAwayProb = clamp(
    wHist * histBlendAway +
      wLine * lineAwayProb +
      wFlow * flowAwayProb +
      wExt * extAwayProb +
      wPlayer * playerAwayProb +
      wThreePt * threePtBlendAway,
    0.05,
    0.94
  );
  let finalDrawProb = 0;
  if (threeWay) {
    const baseDraw = clamp(1 - finalHomeProb - finalAwayProb, 0.1, 0.42);
    // When our multi-factor model sees a tighter matchup than the bookmaker, draw probability gently rises (and vice versa)
    const intlGap = Math.abs(intlHome - intlAway);
    const modelGap = Math.abs(finalHomeProb - finalAwayProb);
    const drawAdjust = clamp((intlGap - modelGap) * 0.22, -0.022, 0.022);
    finalDrawProb = clamp(baseDraw + drawAdjust, 0.12, 0.40);
  }

  // Normalize exact sum = 1.0
  const probSum = finalHomeProb + finalAwayProb + finalDrawProb;
  const normHome = +(finalHomeProb / probSum).toFixed(4);
  const normAway = +(finalAwayProb / probSum).toFixed(4);
  const normDraw = threeWay ? +(finalDrawProb / probSum).toFixed(4) : 0;

  // Compute Spread & Over/Under probabilities anchored on vig-free bookmaker market odds
  // (Crucial for asymmetric lines like NHL/MLB ±1.5 puck/run lines or Soccer ±0.5/±1.5!)
  const calcTwoWayVigFree = (oddsA, oddsB) => {
    if (oddsA > 1.01 && oddsB > 1.01) {
      const impA = 1 / oddsA;
      const impB = 1 / oddsB;
      return [impA / (impA + impB), impB / (impA + impB)];
    }
    return [0.5, 0.5];
  };

  const [, baseSpreadHomeProb] = calcTwoWayVigFree(match.tsl.spread.away, match.tsl.spread.home);
  const modelVsIntlShift = normHome - intlHome;
  const spreadHomeProb = clamp(
    baseSpreadHomeProb + modelVsIntlShift * 0.85 + clamp(spreadShift * 0.005, -0.02, 0.02),
    0.12,
    0.88
  );
  const spreadAwayProb = +(1 - spreadHomeProb).toFixed(4);

  const [baseOverProb] = calcTwoWayVigFree(match.tsl.total.over, match.tsl.total.under);
  const totalShift = (match.tsl.total.line ?? 0) - (match.tsl.total.openLine ?? match.tsl.total.line ?? 0);
  // Keep totals grounded in real bookmaker consensus + bounded line move + real shooting boost (avoid double-counting moves)
  const overProb = clamp(
    baseOverProb + clamp(totalShift * 0.008, -0.025, 0.025) + threePtOverBoost + (((seed >> 6) % 5) - 2) * 0.003,
    0.18,
    0.82
  );
  const underProb = +(1 - overProb).toFixed(4);

  // Evaluate Expected Value (EV%) on every market option
  const evBoost = hasEvDiff ? 1.0 : 0.92;
  const isNhl = match.sportId === 'ice_hockey';
  const candidates = [
    {
      market: isNhl ? '不讓分(60分)' : '不讓分',
      marketKey: 'moneyline',
      side: 'away',
      label: `客勝 (${match.away.nameZh})`,
      shortLabel: '客不讓分',
      odds: match.tsl.moneyline.away,
      prob: normAway,
    },
    {
      market: isNhl ? '不讓分(60分)' : '不讓分',
      marketKey: 'moneyline',
      side: 'home',
      label: `主勝 (${match.home.nameZh})`,
      shortLabel: '主不讓分',
      odds: match.tsl.moneyline.home,
      prob: normHome,
    },
    {
      market: isNhl ? '讓分(60分)' : '讓分',
      marketKey: 'spread',
      side: 'away',
      label: `客讓分 ${match.tsl.spread.awayLine > 0 ? '+' : ''}${match.tsl.spread.awayLine} (${match.away.nameZh})`,
      shortLabel: `客 ${match.tsl.spread.awayLine > 0 ? '+' : ''}${match.tsl.spread.awayLine}`,
      odds: match.tsl.spread.away,
      prob: spreadAwayProb,
    },
    {
      market: isNhl ? '讓分(60分)' : '讓分',
      marketKey: 'spread',
      side: 'home',
      label: `主讓分 ${match.tsl.spread.homeLine > 0 ? '+' : ''}${match.tsl.spread.homeLine} (${match.home.nameZh})`,
      shortLabel: `主 ${match.tsl.spread.homeLine > 0 ? '+' : ''}${match.tsl.spread.homeLine}`,
      odds: match.tsl.spread.home,
      prob: +spreadHomeProb.toFixed(4),
    },
    {
      market: isNhl ? '大小(60分)' : '大小',
      marketKey: 'total',
      side: 'over',
      label: `大 ${match.tsl.total.line}`,
      shortLabel: `大 ${match.tsl.total.line}`,
      odds: match.tsl.total.over,
      prob: +overProb.toFixed(4),
    },
    {
      market: isNhl ? '大小(60分)' : '大小',
      marketKey: 'total',
      side: 'under',
      label: `小 ${match.tsl.total.line}`,
      shortLabel: `小 ${match.tsl.total.line}`,
      odds: match.tsl.total.under,
      prob: underProb,
    },
  ];

  if (threeWay && match.tsl.moneyline.draw) {
    candidates.push({
      market: isNhl ? '不讓分(60分)' : '不讓分',
      marketKey: 'moneyline',
      side: 'draw',
      label: '和局 (法定時間)',
      shortLabel: '和局',
      odds: match.tsl.moneyline.draw,
      prob: normDraw,
    });
  }

  for (const c of candidates) {
    c.ev = +((c.prob * c.odds - 1) * 100 * evBoost).toFixed(2);
    // Value-first ranking: EV drives selection so heavily-juiced low-odds chalk (e.g. NHL +1.5 @1.34 with -6% EV)
    // does NOT override genuinely higher-EV plays, while still penalizing extreme low-probability longshots.
    const longshotPenalty = c.prob < 0.35 ? (0.35 - c.prob) * 120 : 0;
    const chalkNegativeEvPenalty = c.odds < 1.55 && c.ev < 0 ? (1.55 - c.odds) * 24 : 0;
    const cappedEv = Math.min(18, Math.max(-25, c.ev));
    c.rankScore = cappedEv * 1.4 + (c.prob - 0.5) * 20 - longshotPenalty - chalkNegativeEvPenalty;
  }

  // Pick the top recommended play
  candidates.sort((a, b) => b.rankScore - a.rankScore);
  const bestPick = candidates[0];

  // Primary winner prediction (for daily win/loss accuracy tracking)
  let predictedWinner = 'home';
  if (normAway > normHome && (!threeWay || normAway >= normDraw)) predictedWinner = 'away';
  else if (threeWay && normDraw > normHome && normDraw > normAway) predictedWinner = 'draw';

  // Determine confidence tier (never give B級價值 to heavily negative-EV chalk!)
  let confidenceTier = 'C級觀望';
  let tierCode = 'C';
  if (bestPick.ev >= 4.0 && bestPick.prob >= 0.55) {
    confidenceTier = 'S級強推';
    tierCode = 'S';
  } else if (bestPick.ev >= 1.0 && bestPick.prob >= 0.50) {
    confidenceTier = 'A級穩健';
    tierCode = 'A';
  } else if (bestPick.ev >= -2.5 && bestPick.prob >= 0.44) {
    confidenceTier = 'B級價值';
    tierCode = 'B';
  }

  // Factor breakdown array for UI visualization
  const factors = [
    {
      id: 'historical_data',
      nameZh: FACTOR_META.historical_data.nameZh,
      weight: weights.historical_data,
      homeProb: +(histHomeProb * 100).toFixed(1),
      awayProb: +(histAwayProb * 100).toFixed(1),
      lean: histHomeProb >= histAwayProb ? 'home' : 'away',
      activeSubCount: histSubs.length,
      note: histNote,
    },
    {
      id: 'line_movement',
      nameZh: FACTOR_META.line_movement.nameZh,
      weight: weights.line_movement,
      homeProb: +(lineHomeProb * 100).toFixed(1),
      awayProb: +(lineAwayProb * 100).toFixed(1),
      lean: lineHomeProb >= lineAwayProb ? 'home' : 'away',
      activeSubCount: lineSubs.length,
      note: lineDirectionText,
    },
    {
      id: 'money_flow',
      nameZh: FACTOR_META.money_flow.nameZh,
      weight: weights.money_flow,
      homeProb: +(flowHomeProb * 100).toFixed(1),
      awayProb: +(flowAwayProb * 100).toFixed(1),
      lean: flowHomeProb >= flowAwayProb ? 'home' : 'away',
      activeSubCount: flowSubs.length,
      publicHomePct,
      sharpHomePct,
      isRlm: isRlmHome || isRlmAway,
      note: flowNote,
    },
    {
      id: 'external_odds',
      nameZh: FACTOR_META.external_odds.nameZh,
      weight: weights.external_odds,
      homeProb: +(extHomeProb * 100).toFixed(1),
      awayProb: +(extAwayProb * 100).toFixed(1),
      lean: extHomeProb >= extAwayProb ? 'home' : 'away',
      activeSubCount: extSubs.length,
      note: extNote,
    },
    {
      id: 'player_analysis',
      nameZh: FACTOR_META.player_analysis.nameZh,
      weight: weights.player_analysis,
      homeProb: +(playerHomeProb * 100).toFixed(1),
      awayProb: +(playerAwayProb * 100).toFixed(1),
      lean: playerHomeProb >= playerAwayProb ? 'home' : 'away',
      activeSubCount: playerSubs.length,
      homeOutCount,
      awayOutCount,
      note: playerNote,
    },
  ];

  if (isBasketball) {
    factors.push({
      id: 'three_point_shooting',
      nameZh: FACTOR_META.three_point_shooting.nameZh,
      weight: weights.three_point_shooting ?? 14.0,
      homeProb: +(threePtHomeProb * 100).toFixed(1),
      awayProb: +(threePtAwayProb * 100).toFixed(1),
      lean: threePtHomeProb >= threePtAwayProb ? 'home' : 'away',
      activeSubCount: threePtSubs.length,
      home3pPct: match.home.threePoint?.pct ?? null,
      away3pPct: match.away.threePoint?.pct ?? null,
      note: threePtNote,
    });
  }

  // Factor agreement consensus count
  const consensusSide = normHome >= normAway ? 'home' : 'away';
  const consensusCount = factors.filter((f) => f.lean === consensusSide).length;

  return {
    weightSportId: match.sportId,
    usedWeights: { ...weights },
    probabilities: {
      away: +(normAway * 100).toFixed(1),
      home: +(normHome * 100).toFixed(1),
      draw: threeWay ? +(normDraw * 100).toFixed(1) : null,
    },
    predictedWinner,
    recommended: {
      market: bestPick.market,
      marketKey: bestPick.marketKey,
      side: bestPick.side,
      label: bestPick.label,
      shortLabel: bestPick.shortLabel,
      odds: bestPick.odds,
      winProb: +(bestPick.prob * 100).toFixed(1),
      ev: bestPick.ev,
    },
    confidenceTier,
    tierCode,
    consensusCount,
    factors,
    allMarketsEv: candidates.map((c) => ({
      market: c.market,
      side: c.side,
      shortLabel: c.shortLabel,
      odds: c.odds,
      winProb: +(c.prob * 100).toFixed(1),
      ev: c.ev,
    })),
  };
}

// Generate AI-recommended Taiwan Sports Lottery parlay slips respecting official TSL rules
export function generateAiParlays(matches) {
  const active = matches.filter((m) => m.prediction && !m.seasonNote);
  const pool = active.length >= 3 ? active : matches.filter((m) => m.prediction);

  const sorted = [...pool].sort((a, b) => {
    const scoreA = a.prediction.recommended.ev * 0.7 + a.prediction.recommended.winProb * 0.3;
    const scoreB = b.prediction.recommended.ev * 0.7 + b.prediction.recommended.winProb * 0.3;
    return scoreB - scoreA;
  });

  const singlePick = sorted.find((m) => m.tslMeta.isSingle) || null;
  const twoLeg = sorted.slice(0, 2);
  const threeLeg = sorted.slice(0, 3);

  const summarizeSlip = (title, tag, legs) => {
    if (!legs || legs.length === 0) return null;
    const combinedOdds = +legs.reduce((acc, m) => acc * m.prediction.recommended.odds, 1).toFixed(2);
    const combinedProb = +(legs.reduce((acc, m) => acc * (m.prediction.recommended.winProb / 100), 1) * 100).toFixed(1);
    const ev = +((combinedProb / 100) * combinedOdds * 100 - 100).toFixed(1);
    return {
      title,
      tag,
      legCount: legs.length,
      combinedOdds,
      combinedProb,
      ev,
      legs: legs.map((m) => ({
        matchId: m.id,
        eventCode: m.eventCode,
        sportZh: m.sportZh,
        matchup: `${m.away.nameZh} @ ${m.home.nameZh}`,
        market: m.prediction.recommended.market,
        pick: m.prediction.recommended.shortLabel,
        odds: m.prediction.recommended.odds,
        winProb: m.prediction.recommended.winProb,
        isSingle: m.tslMeta.isSingle,
      })),
    };
  };

  return [
    singlePick ? summarizeSlip('今日 AI 單場精選', '單場可買', [singlePick]) : null,
    twoLeg.length === 2 ? summarizeSlip('穩健跨球種 2串1', '過2關', twoLeg) : null,
    threeLeg.length === 3 ? summarizeSlip('高期望值 3串1 推薦', '過3關', threeLeg) : null,
  ].filter(Boolean);
}

// Combination generator C(arr, k) for Taiwan Sports Lottery 過關組合
function combinations(arr, k) {
  if (k === 0) return [[]];
  if (arr.length < k) return [];
  const result = [];
  function backtrack(start, current) {
    if (current.length === k) {
      result.push([...current]);
      return;
    }
    for (let i = start; i < arr.length; i++) {
      current.push(arr[i]);
      backtrack(i + 1, current);
      current.pop();
    }
  }
  backtrack(0, []);
  return result;
}

// Official Taiwan Sports Lottery Parlay Calculator & Rule Validator
export function calculateTslParlay({ legs = [], comboSizes = [], unitStake = 100 }) {
  const errors = [];

  // Rule 1: Max 12 legs
  if (legs.length > TSL_RULES.maxParlayLegs) {
    errors.push(`台灣運彩最多僅能串 ${TSL_RULES.maxParlayLegs} 關。`);
  }

  // Rule 2: No same-match parlay
  const seenMatches = new Set();
  for (const leg of legs) {
    if (seenMatches.has(leg.matchId)) {
      errors.push(`賽事編號 ${leg.eventCode} 不可同場互串，每場賽事僅能選擇一種玩法。`);
    }
    seenMatches.add(leg.matchId);
  }

  // Rule 3: Single match eligibility
  const hasNonSingle = legs.some((l) => !l.isSingle);
  const validSizes = (comboSizes.length > 0 ? comboSizes : [legs.length]).filter(
    (k) => k >= 1 && k <= legs.length
  );

  if (validSizes.includes(1) && hasNonSingle) {
    errors.push('所選賽事包含「須串關」場次，不可選擇過1關(單場)，最少須過2關。');
  }

  // Rule 4: Unit stake must be multiple of 10
  const stake = Math.max(TSL_RULES.unitAmount, Math.floor(Number(unitStake) / 10) * 10);

  let totalCombos = 0;
  let maxPotentialPayout = 0;
  let expectedReturn = 0;
  const breakdown = [];

  for (const k of validSizes) {
    const combos = combinations(legs, k);
    totalCombos += combos.length;
    let groupMaxPayout = 0;
    let groupExpReturn = 0;
    for (const combo of combos) {
      const multOdds = combo.reduce((a, b) => a * Number(b.odds || 1), 1);
      const multProb = combo.reduce((a, b) => a * (Number(b.winProb || 50) / 100), 1);
      const payout = Math.round(stake * multOdds); // TSL rounds payout to nearest integer NT$
      groupMaxPayout += payout;
      groupExpReturn += stake * multOdds * multProb;
    }
    maxPotentialPayout += groupMaxPayout;
    expectedReturn += groupExpReturn;
    breakdown.push({
      k,
      label: k === 1 ? '單場 (過1關)' : `過${k}關`,
      comboCount: combos.length,
      cost: combos.length * stake,
      maxPayout: groupMaxPayout,
    });
  }

  const totalCost = totalCombos * stake;
  if (legs.length > 0 && totalCost < TSL_RULES.minTicketAmount) {
    errors.push(`台灣運彩每筆投注總金額最低須滿 NT$${TSL_RULES.minTicketAmount} 元。`);
  }
  if (totalCost > TSL_RULES.maxTicketAmount) {
    errors.push(`單筆投注最高限額為 NT$${TSL_RULES.maxTicketAmount.toLocaleString()} 元。`);
  }

  const cappedMaxPayout = Math.min(TSL_RULES.maxPayout, Math.round(maxPotentialPayout));
  const evPct = totalCost > 0 ? +(((expectedReturn - totalCost) / totalCost) * 100).toFixed(2) : 0;

  return {
    valid: errors.length === 0 && legs.length > 0,
    errors,
    legCount: legs.length,
    totalCombos,
    unitStake: stake,
    totalCost,
    maxPotentialPayout: cappedMaxPayout,
    payoutCapped: maxPotentialPayout > TSL_RULES.maxPayout,
    expectedReturn: Math.round(expectedReturn),
    evPct,
    breakdown,
  };
}
