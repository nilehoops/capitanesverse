// Capitanesverse Player Comparison & Empirical G League DRE Module
let comparePlayerIds = [];
let cmpPosFilter = 'All';
let cmpSearchTerm = '';
let cmpPlayersData = null;
let cmpTraitData = null;
let cmpInseasonData = null;

async function ensureCompareData() {
  if (!cmpPlayersData) {
    if (typeof cachedPlayers !== 'undefined' && Array.isArray(cachedPlayers) && cachedPlayers.length && cachedPlayers[0].stats) {
      cmpPlayersData = cachedPlayers;
    } else {
      const [idxResp, detResp] = await Promise.all([
        fetch('data/players_index.json'),
        fetch('data/players_detail.json')
      ]);
      const idxList = idxResp.ok ? await idxResp.json() : [];
      const detList = detResp.ok ? await detResp.json() : [];
      const detMap = new Map(detList.map(d => [d.id, d]));
      cmpPlayersData = idxList.map(p => Object.assign({}, p, detMap.get(p.id) || {}));
    }
  }
  if (!cmpTraitData) {
    try {
      const r = await fetch('data/team_trait_profiles.json');
      if (r.ok) cmpTraitData = await r.json();
    } catch (_) {}
  }
  if (!cmpInseasonData) {
    const out = [];
    for (const fn of ['data/mex_data_2025-26.json', 'data/mex_data_2026-27.json']) {
      try {
        const r = await fetch(fn);
        if (r.ok) {
          const j = await r.json();
          if (Array.isArray(j.players)) out.push(...j.players);
        }
      } catch (_) {}
    }
    cmpInseasonData = out;
  }
  return { players: cmpPlayersData || [], pools: cmpTraitData?.percentilePools || {}, inseason: cmpInseasonData || [] };
}

// Official Daily RAPM Estimate (DRE) per 100 possessions for G League players
function computeGLeagueDre100(gpRow) {
  const mins = Number(gpRow.MIN) || 0;
  const poss = Number(gpRow.POSS) || (mins * 1.95);
  if (mins < 80 || poss <= 0) return null;
  const pts = Number(gpRow.PTS) || 0;
  const trb = Number(gpRow.REB) || 0;
  const stl = Number(gpRow.STL) || 0;
  const blk = Number(gpRow.BLK) || 0;
  const ast = Number(gpRow.AST) || 0;
  const fga = Number(gpRow.FGA) || 0;
  const fta = Number(gpRow.FTA) || 0;
  const tov = Number(gpRow.TOV) || 0;
  const rawDre = pts + 0.2 * trb + 1.7 * stl + 0.535 * blk + 0.5 * ast - 0.9 * fga - 0.35 * fta - 1.4 * tov - 0.136 * mins;
  return (rawDre / poss) * 100;
}

function getGLeagueTraitValue(gpRow, key) {
  const poss = Number(gpRow.POSS) || ((Number(gpRow.MIN) || 0) * 1.95);
  if (key === 'twoPct') return gpRow['2PT%'] != null ? Number(gpRow['2PT%']) / 100 : null;
  if (key === 'threePct') return gpRow['3P%'] != null ? Number(gpRow['3P%']) / 100 : (gpRow.FG3_PCT != null ? Number(gpRow.FG3_PCT) : null);
  if (key === 'ftPct') return gpRow['FT%'] != null ? Number(gpRow['FT%']) / 100 : (gpRow.FT_PCT != null ? Number(gpRow.FT_PCT) : null);
  if (key === 'threePer100') return poss > 0 && gpRow.FG3A != null ? (Number(gpRow.FG3A) / poss) * 100 : null;
  if (key === 'threePRate') return gpRow['3PAr'] != null ? Number(gpRow['3PAr']) : null;
  if (key === 'ftr') return gpRow.FTR != null ? Number(gpRow.FTR) : null;
  if (key === 'orb') return gpRow['ORB%'] != null ? Number(gpRow['ORB%']) : null;
  if (key === 'drb') return gpRow['DRB%'] != null ? Number(gpRow['DRB%']) : null;
  if (key === 'astToRatio') return gpRow['AST/TO'] != null ? Number(gpRow['AST/TO']) : (gpRow.AST_TO != null ? Number(gpRow.AST_TO) : null);
  if (key === 'ast') return gpRow['AST%'] != null ? Number(gpRow['AST%']) : null;
  if (key === 'blk') return gpRow['BLK%'] != null ? Number(gpRow['BLK%']) : null;
  if (key === 'stl') return gpRow['STL%'] != null ? Number(gpRow['STL%']) : null;
  if (key === 'age') return gpRow.AGE != null ? Number(gpRow.AGE) : null;
  return null;
}

function pearsonCorrelation(xs, ys) {
  const n = xs.length;
  if (n < 15) return 0;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, dx2 = 0, dy2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    num += dx * dy; dx2 += dx * dx; dy2 += dy * dy;
  }
  const den = Math.sqrt(dx2 * dy2);
  return den > 0 ? num / den : 0;
}

function computeEmpiricalDreCorrelations(inseasonPlayers) {
  const keys = ['twoPct', 'threePct', 'ftPct', 'threePer100', 'threePRate', 'ftr', 'orb', 'drb', 'astToRatio', 'ast', 'blk', 'stl', 'age'];
  const qualified = inseasonPlayers.map(r => ({ row: r, dre100: computeGLeagueDre100(r) })).filter(x => x.dre100 != null && isFinite(x.dre100));
  const corrs = {};
  for (const k of keys) {
    const xs = [], ys = [];
    for (const item of qualified) {
      const v = getGLeagueTraitValue(item.row, k);
      if (v != null && isFinite(v)) { xs.push(v); ys.push(item.dre100); }
    }
    corrs[k] = { r: pearsonCorrelation(xs, ys), n: xs.length };
  }
  return { corrs, sampleN: qualified.length };
}

const CMP_LOWER_IS_BETTER = new Set(['tov', 'drtg', 'tov40']);

function cmpFormatHeight(inches) {
  if (!inches) return '?';
  return `${Math.floor(inches / 12)}'${Math.round(inches % 12)}"`;
}

function cmpGetProAggregate(player) {
  const stints = player.proStints || [];
  if (!stints.length) return null;
  let mins = 0, ptsW = 0, orbW = 0, drbW = 0, astW = 0, tovW = 0, stlW = 0, blkW = 0;
  let twoPM = 0, twoPA = 0, threePM = 0, threePA = 0, ftm = 0, fta = 0;
  let astToW = 0, astToM = 0, par3W = 0, par3M = 0, ftrW = 0, ftrM = 0;
  const leagues = new Set();

  for (const s of stints) {
    const m = s.mins || 0;
    if (m <= 0) continue;
    if (s.league) leagues.add(s.league);
    mins += m;
    if (s.pts40 != null) ptsW += s.pts40 * m;
    if (s.orb40 != null) orbW += s.orb40 * m;
    if (s.drb40 != null) drbW += s.drb40 * m;
    if (s.ast40 != null) astW += s.ast40 * m;
    if (s.tov40 != null) tovW += s.tov40 * m;
    if (s.stl40 != null) stlW += s.stl40 * m;
    if (s.blk40 != null) blkW += s.blk40 * m;
    if (s.asttov != null) { astToW += s.asttov * m; astToM += m; }
    if (s['3par'] != null) { par3W += s['3par'] * 100 * m; par3M += m; }
    if (s.fta_rate != null) { ftrW += s.fta_rate * 100 * m; ftrM += m; }

    const { pts40, '3par': par3, '2p_pct': p2pct, '3p_pct': p3pct, fta_rate: ftaRate, ft_pct: ftPct } = s;
    if ([pts40, par3, p2pct, p3pct, ftaRate, ftPct].every(v => v != null)) {
      const denom = 2 * (1 - par3) * p2pct + 3 * par3 * p3pct + ftaRate * ftPct;
      if (denom > 0) {
        const estFga = (pts40 / denom) * (m / 40);
        const est3PA = par3 * estFga, est2PA = (1 - par3) * estFga, estFta = ftaRate * estFga;
        twoPM += est2PA * p2pct; twoPA += est2PA;
        threePM += est3PA * p3pct; threePA += est3PA;
        ftm += estFta * ftPct; fta += estFta;
      }
    }
  }
  if (!mins) return null;
  const fga = twoPA + threePA;
  const possEst = mins * 1.85;
  return {
    mins: Math.round(mins),
    leagues: [...leagues],
    pts40: ptsW / mins,
    orb: orbW / mins,
    drb: drbW / mins,
    ast: astW / mins,
    tov: tovW / mins,
    stl: stlW / mins,
    blk: blkW / mins,
    astToRatio: astToM ? astToW / astToM : null,
    twoPct: twoPA ? twoPM / twoPA : null,
    threePct: threePA ? threePM / threePA : null,
    ftPct: fta ? ftm / fta : null,
    threePer100: possEst ? (threePA / possEst) * 100 : null,
    threePRate: par3M ? par3W / par3M : (fga ? (threePA / fga) * 100 : null),
    ftr: ftrM ? ftrW / ftrM : (fga ? (fta / fga) * 100 : null),
    ts: (fga || fta) ? ((2 * twoPM + 3 * threePM + ftm) / (2 * (fga + 0.44 * fta))) * 100 : null,
  };
}

function cmpGetStatValue(player, scope, key) {
  const s = player.stats || {};
  const adv = player.advanced || {};
  const pro = cmpGetProAggregate(player);

  if (key === 'age') return player.biography?.age ?? null;
  if (key === 'height') return player.heightIn ?? null;
  if (key === 'weight') return parseFloat(String(player.biography?.weight || '').match(/^\d+/)?.[0]) || null;
  if (key === 'bmi') {
    const h = player.heightIn, w = parseFloat(String(player.biography?.weight || '').match(/^\d+/)?.[0]);
    return (h && w) ? (703 * w) / (h * h) : null;
  }
  if (key === 'leagueStrength') {
    if (typeof getLeagueStrength === 'function') {
      const ls = getLeagueStrength(player);
      if (ls != null) return ls;
    }
    const found = (player.proStints || []).find(st => st.leagueStrengthPctile != null);
    return found ? found.leagueStrengthPctile : null;
  }

  if (scope === 'college') {
    if (key === 'dunkRate') return adv.dunkRate != null ? adv.dunkRate * 100 : (s.dunks != null && s.fga ? (s.dunks / s.fga) * 100 : null);
    return s[key] ?? null;
  }
  if (scope === 'pro') return pro ? (pro[key] ?? null) : null;

  if (typeof COMBINED_CAREER_KEYS !== 'undefined' && COMBINED_CAREER_KEYS.has(key) && typeof getCombinedCareerRate === 'function') {
    const comb = getCombinedCareerRate(player, key);
    if (comb != null) return comb;
  }
  if (key === 'threePer100') {
    const ncaaPoss = (s.threePer100 && s.threePA) ? (s.threePA / s.threePer100) * 100 : 0;
    const proPoss = pro ? pro.mins * 1.85 : 0;
    const tot3PA = (s.threePA || 0) + (pro && pro.threePer100 ? (pro.threePer100 * proPoss / 100) : 0);
    if ((ncaaPoss + proPoss) > 0 && tot3PA > 0) return (tot3PA / (ncaaPoss + proPoss)) * 100;
    return s.threePer100 ?? pro?.threePer100 ?? null;
  }
  if (key === 'dunkRate') return adv.dunkRate != null ? adv.dunkRate * 100 : (s.dunks != null && s.fga ? (s.dunks / s.fga) * 100 : null);
  if (key === 'rimPct' || key === 'nonRim2Pct') return s[key] ?? null;

  const ncaaVal = s[key] ?? null;
  const proVal = pro ? (pro[key] ?? null) : null;
  if (ncaaVal != null && proVal != null) {
    const ncaaMin = (s.gp || 25) * ((s.minPct || 50) * 0.4);
    const proMin = pro.mins || 0;
    return (ncaaVal * ncaaMin + proVal * proMin) / Math.max(1, ncaaMin + proMin);
  }
  return ncaaVal ?? proVal;
}

function cmpComputePercentile(player, scope, key, val, pools, allPlayers, posRelative) {
if (val == null) return null;
if (key === 'leagueStrength') return Math.round(val * 100);
const traitKeyMap = {
twoPct: 'twoPct', rimPct: 'rimPct', nonRim2Pct: 'nonRim2Pct', threePct: 'threePct',
ftPct: 'ftPct', threePRate: 'threePRate', ftr: 'ftr', orb: 'orb', drb: 'drb',
ast: 'ast', tov: 'tov', astToRatio: 'astToRatio', blk: 'blk', stl: 'stl', ts: 'ts', efg: 'efg', usg: 'usg'
};
const poolStatKey = traitKeyMap[key];
if (poolStatKey && pools) {
const peerArr = posRelative
? (pools[player.position]?.[poolStatKey] || [])
: [...(pools.Guard?.[poolStatKey] || []), ...(pools.Wing?.[poolStatKey] || []), ...(pools.Big?.[poolStatKey] || [])];
if (peerArr.length >= 5) {
const better = CMP_LOWER_IS_BETTER.has(poolStatKey)
? peerArr.filter(v => v >= val).length
: peerArr.filter(v => v <= val).length;
return Math.round((better / peerArr.length) * 100);
}
}
const peers = allPlayers
.filter(p => !posRelative || p.position === player.position)
.map(p => cmpGetStatValue(p, scope, key))
.filter(v => v != null);
if (peers.length < 5) return null;
const lowerBetter = CMP_LOWER_IS_BETTER.has(key) || key === 'age';
const better = lowerBetter ? peers.filter(v => v >= val).length : peers.filter(v => v <= val).length;
return Math.round((better / peers.length) * 100);
}
function cmpPctColor(pct) {
if (pct == null) return '#222222';
if (pct >= 80) return '#2E7D32';
if (pct >= 65) return '#558B2F';
if (pct >= 50) return '#827717';
if (pct >= 35) return '#EF6C00';
return '#C62828';
}
function cmpPctLightBg(pct) {
if (pct == null) return '#E5E7EB';
if (pct >= 80) return '#B7E1CD';
if (pct >= 65) return '#D4EDBC';
if (pct >= 50) return '#EFE6B8';
if (pct >= 35) return '#F9CB9C';
return '#F4CCCC';
}
function cmpFormatVal(key, val) {
if (val == null || isNaN(val)) return '?';
if (key === 'height') return cmpFormatHeight(val);
if (key === 'age') return ${Math.round(val)} yrs;
if (key === 'weight') return ${Math.round(val)} lbs;
if (key === 'bmi') return val.toFixed(1);
if (key === 'leagueStrength') return ${Math.round(val * 100)}th;
if (['twoPct', 'rimPct', 'nonRim2Pct', 'threePct', 'ftPct'].includes(key)) return ${(val * 100).toFixed(1)}%;
if (['threePRate', 'ftr', 'orb', 'drb', 'ast', 'blk', 'stl', 'dunkRate', 'ts', 'efg', 'usg'].includes(key)) return ${val.toFixed(1)}%;
if (key === 'astToRatio') return val.toFixed(2);
return val.toFixed(1);
}
const CMP_SECTIONS = [
{
title: 'Age, Anthros & Competitive Pedigree',
rows: [
{ key: 'age', label: 'Age', higherBest: false },
{ key: 'height', label: 'Height', higherBest: true },
{ key: 'weight', label: 'Weight', higherBest: true },
{ key: 'bmi', label: 'BMI', higherBest: true },
{ key: 'leagueStrength', label: 'Comp. Pedigree (Lg Strength)', higherBest: true },
]
},
{
title: 'Scoring & Shooting Efficiency',
rows: [
{ key: 'twoPct', label: '2PT%', higherBest: true },
{ key: 'rimPct', label: 'Rim 2PT%', higherBest: true },
{ key: 'nonRim2Pct', label: 'Non-Rim 2PT%', higherBest: true },
{ key: 'threePct', label: '3PT%', higherBest: true },
{ key: 'ftPct', label: 'FT%', higherBest: true },
{ key: 'threePer100', label: '3PA / 100', higherBest: true },
{ key: 'threePRate', label: '3PAr', higherBest: true },
{ key: 'ftr', label: 'FTr', higherBest: true },
{ key: 'orb', label: 'OREB%', higherBest: true },
{ key: 'dunkRate', label: 'Dunk Rate', higherBest: true },
{ key: 'ts', label: 'TS%', higherBest: true },
]
},
{
title: 'Playmaking',
rows: [
{ key: 'astToRatio', label: 'AST:TO', higherBest: true },
{ key: 'ast', label: 'AST%', higherBest: true },
]
},
{
title: 'Defense & Rebounding',
rows: [
{ key: 'blk', label: 'BLK%', higherBest: true },
{ key: 'stl', label: 'STL%', higherBest: true },
{ key: 'drb', label: 'DREB%', higherBest: true },
]
}
];

function buildEmpiricalDreSummary(selectedPlayers, pools, allPlayers, inseasonPlayers) {
  const { corrs, sampleN } = computeEmpiricalDreCorrelations(inseasonPlayers);
  const labelMap = {
    twoPct: '2PT%', threePct: '3PT%', ftPct: 'FT%', threePer100: '3PA/100',
    threePRate: '3PAr', ftr: 'FTr', orb: 'OREB%', drb: 'DREB%',
    astToRatio: 'AST:TO', ast: 'AST%', blk: 'BLK%', stl: 'STL%', age: 'Age'
  };

  const validKeys = Object.keys(labelMap).filter(k => {
    const r = corrs[k]?.r ?? 0;
    return k === 'age' ? r < -0.03 : r > 0.03;
  });

  const profiles = selectedPlayers.map(pl => {
    const traits = [];
    for (const k of validKeys) {
      const val = cmpGetStatValue(pl, 'career', k);
      const pct = cmpComputePercentile(pl, 'career', k, val, pools, allPlayers, true);
      const rVal = corrs[k]?.r ?? 0;
      const weight = Math.abs(rVal);
      if (pct != null && weight > 0) traits.push({ key: k, label: labelMap[k], pct, r: rVal, weight });
    }
    return { player: pl, traits };
  });

  const headerNote = sampleN >= 15
    ? `Grounded in empirical Pearson correlations (r) with G League DRE/100 across N=${sampleN} G League player-seasons (MIN >= 80).`
    : `Grounded in G League DRE/100 empirical trait correlations and historical positional pools.`;

  const itemsHtml = profiles.map(prof => {
    const others = profiles.filter(o => o.player.id !== prof.player.id);
    const ranked = prof.traits
      .map(t => {
        const peerAvg = others.length
          ? others.reduce((acc, o) => acc + (o.traits.find(x => x.key === t.key)?.pct ?? 50), 0) / others.length
          : 50;
        const edge = t.pct - peerAvg;
        return { ...t, edge, signal: (t.pct / 100) * t.weight + (edge / 100) * (t.weight * 0.5) };
      })
      .sort((a, b) => b.signal - a.signal);

    const topDrivers = ranked.slice(0, 3);
    const dragTrait = [...ranked].sort((a, b) => (a.pct - b.pct))[0];
    const driverText = topDrivers.length
      ? topDrivers.map(t => `<strong>${t.label}</strong> (${t.pct}th %ile, ${t.edge >= 0 ? '+' + Math.round(t.edge) : Math.round(t.edge)} vs. group; G League DRE r = ${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)})`).join('; ')
      : 'Insufficient career sample for DRE-correlated traits';
    const dragText = dragTrait && dragTrait.pct < 45
      ? ` Primary DRE risk factor: <strong>${dragTrait.label}</strong> (${dragTrait.pct}th %ile, DRE r = ${dragTrait.r >= 0 ? '+' : ''}${dragTrait.r.toFixed(2)}).`
      : '';

    return `<div style="margin-bottom:8px;line-height:1.45;">
      <span style="font-weight:700;color:#8CE0A3;">${prof.player.name}:</span>
      <span style="color:#D8D8D8;">Strongest DRE-linked traits relative to group ? ${driverText}.${dragText}</span>
    </div>`;
  }).join('');

  return { headerNote, itemsHtml };
}

function getCompareConfig() {
  const scopes = [];
  if (document.getElementById('cmpScopeCareer')?.checked) scopes.push({ id: 'career', label: 'Combined Career' });
  if (document.getElementById('cmpScopeCollege')?.checked) scopes.push({ id: 'college', label: 'College (NCAA)' });
  if (document.getElementById('cmpScopePro')?.checked) scopes.push({ id: 'pro', label: 'Pro Career' });
  if (!scopes.length) scopes.push({ id: 'career', label: 'Combined Career' });
  return { scopes, posRelative: !!document.getElementById('cmpPosRelative')?.checked };
}

function renderCompareChips() {
  const container = document.getElementById('compareSelectedChips');
  if (!container || !cmpPlayersData) return;
  container.innerHTML = comparePlayerIds.map(id => {
    const pl = cmpPlayersData.find(x => x.id === id);
    if (!pl) return '';
    return `<span style="display:inline-flex;align-items:center;gap:6px;background:#161616;border:1px solid #2E6F40;padding:4px 10px;border-radius:16px;font-size:12px;">
      <strong>${pl.name}</strong> <span style="color:#8A8A8A;">(${pl.position || '?'})</span>
      <button data-remove-cmp="${pl.id}" style="background:none;border:none;color:#D81F2A;font-weight:700;cursor:pointer;padding:0 2px;">?</button>
    </span>`;
  }).join('');
  container.querySelectorAll('[data-remove-cmp]').forEach(btn => {
    btn.addEventListener('click', () => {
      comparePlayerIds = comparePlayerIds.filter(x => x !== btn.dataset.removeCmp);
      renderCompareChips(); renderComparePlayerList(); renderCompareReport();
    });
  });
}

function renderComparePlayerList() {
  const listEl = document.getElementById('cmpPlayerList');
  if (!listEl || !cmpPlayersData) return;
  const term = cmpSearchTerm.trim().toLowerCase();
  const filtered = cmpPlayersData
    .filter(pl => cmpPosFilter === 'All' || pl.position === cmpPosFilter)
    .filter(pl => !term || (pl.name || '').toLowerCase().includes(term) || (pl.team || '').toLowerCase().includes(term))
    .sort((a, b) => (a.overallRank ?? 9999) - (b.overallRank ?? 9999))
    .slice(0, 150);

  const atCap = comparePlayerIds.length >= 5;
  listEl.innerHTML = filtered.map(pl => {
    const selected = comparePlayerIds.includes(pl.id);
    const disabled = !selected && atCap;
    return `<div class="mock-list-row" style="grid-template-columns:34px 1fr 48px 34px;opacity:${disabled ? 0.45 : 1};background:${selected ? '#132619' : 'transparent'};">
      <span>${pl.overallRank ?? '?'}</span>
      <span style="font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${pl.name}</span>
      <span style="color:#9A9A9A;font-size:11px;">${pl.position || ''}</span>
      <button class="mock-add-btn ${selected ? 'added' : ''}" data-toggle-cmp="${pl.id}" ${disabled ? 'disabled' : ''}>${selected ? '\u2212' : '+'}</button>
    </div>`;
  }).join('') || '<div style="padding:10px;color:#6A6A6A;">No matches.</div>';

  listEl.querySelectorAll('[data-toggle-cmp]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.toggleCmp;
      if (comparePlayerIds.includes(id)) comparePlayerIds = comparePlayerIds.filter(x => x !== id);
      else if (comparePlayerIds.length < 5) comparePlayerIds.push(id);
      renderCompareChips(); renderComparePlayerList(); renderCompareReport();
    });
  });
}

async function renderCompareReport() {
  const preview = document.getElementById('cmpReportPreview');
  if (!preview) return;
  const { players, pools, inseason } = await ensureCompareData();
  const selected = comparePlayerIds.map(id => players.find(pl => pl.id === id)).filter(Boolean);
  if (!selected.length) {
    preview.innerHTML = '<div style="color:#8A8A8A;font-size:13px;">Select 1 to 5 players from the left list to compare stats and G League DRE trait correlations.</div>';
    return;
  }

  const { scopes, posRelative } = getCompareConfig();
  const poolLabel = posRelative ? 'Position-Relative %ile' : 'All-Players %ile';
  const dreSummary = buildEmpiricalDreSummary(selected, pools, players, inseason);

  let html = `<div style="background:#111B14;border:1px solid #244D31;border-radius:8px;padding:12px 14px;margin-bottom:16px;">
    <div style="font-weight:700;font-size:14px;color:#8CE0A3;margin-bottom:4px;">Empirical G League DRE Trait Alignment (Relative to Group)</div>
    <div style="font-size:11px;color:#93B89E;margin-bottom:8px;">${dreSummary.headerNote}</div>
    ${dreSummary.itemsHtml}
  </div>`;

  for (const scope of scopes) {
    html += `<div style="margin-bottom:20px;border:1px solid #222;border-radius:8px;overflow:hidden;">
      <div style="background:#141414;padding:8px 12px;font-weight:700;font-size:14px;border-bottom:1px solid #222;display:flex;justify-content:space-between;">
        <span>${scope.label}</span>
        <span style="color:#8A8A8A;font-size:11px;font-weight:400;">Benchmark: ${poolLabel} (Highest value highlighted)</span>
      </div>
      <div style="overflow-x:auto;">
        <table style="width:100%;border-collapse:collapse;font-size:12px;">
          <thead><tr style="background:#0D0D0D;border-bottom:1px solid #222;">
            <th style="text-align:left;padding:8px 10px;color:#9A9A9A;min-width:165px;">Metric</th>
            ${selected.map(pl => `<th style="text-align:center;padding:8px 10px;min-width:130px;">
              <div style="font-weight:700;font-size:13px;">${pl.name}</div>
              <div style="color:#8A8A8A;font-weight:400;font-size:11px;">${pl.position || '?'} ? ${pl.team || '?'}</div>
            </th>`).join('')}
          </tr></thead>
          <tbody>
            ${CMP_SECTIONS.map(sec => `
              <tr style="background:#121212;"><td colspan="${selected.length + 1}" style="padding:6px 10px;font-weight:700;color:#8CE0A3;font-size:11px;text-transform:uppercase;letter-spacing:.05em;border-top:1px solid #222;border-bottom:1px solid #222;">${sec.title}</td></tr>
              ${sec.rows.map(row => {
                const vals = selected.map(pl => cmpGetStatValue(pl, scope.id, row.key));
                const validNums = vals.filter(v => v != null && !isNaN(v));
                const bestVal = validNums.length ? (row.higherBest ? Math.max(...validNums) : Math.min(...validNums)) : null;
                return `<tr style="border-bottom:1px solid #191919;">
                  <td style="padding:6px 10px;color:#CCCCCC;font-weight:600;">${row.label}</td>
                  ${selected.map((pl, idx) => {
                    const v = vals[idx];
                    const pct = cmpComputePercentile(pl, scope.id, row.key, v, pools, players, posRelative);
                    const isBest = v != null && bestVal != null && Math.abs(v - bestVal) < 1e-6 && selected.length > 1;
                    return `<td style="padding:6px 10px;text-align:center;background:${isBest ? 'rgba(63,207,92,0.12)' : 'transparent'};">
                      <span style="font-weight:${isBest ? '700' : '600'};">${cmpFormatVal(row.key, v)}</span>
                      ${pct != null ? `<span style="display:inline-block;margin-left:6px;padding:1px 5px;border-radius:3px;font-size:10px;font-weight:700;background:${cmpPctColor(pct)};color:#FFF;">${pct}</span>` : ''}
                    </td>`;
                  }).join('')}
                </tr>`;
              }).join('')}
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>`;
  }
  preview.innerHTML = html;
}

async function exportCapitanesComparisonPdf() {
  const { players, pools, inseason } = await ensureCompareData();
  const selected = comparePlayerIds.map(id => players.find(pl => pl.id === id)).filter(Boolean);
  if (!selected.length) { alert('Select at least one player to export.'); return; }
  const { scopes, posRelative } = getCompareConfig();
  const poolLabel = posRelative ? 'Position-Relative Percentile (Guard / Wing / Big)' : 'All-Players Percentile';
  const dreSummary = buildEmpiricalDreSummary(selected, pools, players, inseason);
  const lastNamesSlug = selected.map(pl => pl.name.split(' ').slice(-1)[0].toUpperCase()).join(' / ');

  const crestSvg = `<svg width="38" height="42" viewBox="0 0 64 72" fill="none" xmlns="http://w3.org">
    <path d="M8 6H56V36C56 52 32 66 32 66C32 66 8 52 8 36V6Z" fill="#13294B" stroke="#C5A059" stroke-width="4"/>
    <path d="M14 14H50V34C50 46 32 57 32 57C32 57 14 46 14 34V14Z" fill="#1B3B6F"/>
    <text x="32" y="34" text-anchor="middle" fill="#FFFFFF" font-family="Georgia,serif" font-weight="700" font-size="11">MEX</text>
    <text x="32" y="46" text-anchor="middle" fill="#C5A059" font-family="Arial,sans-serif" font-weight="700" font-size="7">CAPITANES</text>
  </svg>`;

  const pagesHtml = scopes.map((scope, pageIdx) => {
    const pageNum = String(pageIdx + 1).padStart(2, '0');
    return `<div class="pdf-page">
      <div class="pdf-topbar">
        <div style="display:flex;align-items:center;gap:10px;">${crestSvg}<span class="pdf-org">MEXICO CITY CAPITANES</span></div>
        <span class="pdf-doc-label">PLAYER COMPARISON</span>
      </div>
      <h1 class="pdf-h1">${scope.label}: Full Profile &amp; Percentiles</h1>
      <div class="pdf-subrow">
        <span>Benchmark: ${poolLabel} ? Includes Age, Anthros &amp; Competitive Pedigree</span>
        <span><span class="swatch-best"></span> Highest value &nbsp; <span class="tile-demo">0</span> <span class="tile-demo mid">50</span> <span class="tile-demo hi">100</span> %ile</span>
      </div>
      <table class="pdf-table">
        <thead><tr>
          <th style="text-align:left;width:185px;">STATISTIC / TRAIT</th>
          ${selected.map(pl => {
            const pro = cmpGetProAggregate(pl);
            const stintsList = [...new Set((pl.proStints || []).map(s => s.league).filter(Boolean))].join(' ? ') || 'NCAA';
            const gp = pl.stats?.gp ? `${pl.stats.gp} NCAA G` : '';
            const pMin = pro?.mins ? `${pro.mins} Pro Min` : '';
            return `<th><div class="p-head">
              <div><div class="p-name">${pl.name}</div><div class="p-meta">${pl.position || '?'} ? ${stintsList}</div><div class="p-sub">${[gp, pMin].filter(Boolean).join(' ? ') || (pl.team || '')}</div></div>
            </div></th>`;
          }).join('')}
        </tr></thead>
        <tbody>
          ${CMP_SECTIONS.map(sec => `
            <tr class="sec-row"><td colspan="${selected.length + 1}">${sec.title}</td></tr>
            ${sec.rows.map(row => {
              const vals = selected.map(pl => cmpGetStatValue(pl, scope.id, row.key));
              const validNums = vals.filter(v => v != null && !isNaN(v));
              const bestVal = validNums.length ? (row.higherBest ? Math.max(...validNums) : Math.min(...validNums)) : null;
              return `<tr>
                <td class="m-label">${row.label}</td>
                ${selected.map((pl, idx) => {
                  const v = vals[idx];
                  const pct = cmpComputePercentile(pl, scope.id, row.key, v, pools, players, posRelative);
                  const isBest = v != null && bestVal != null && Math.abs(v - bestVal) < 1e-6 && selected.length > 1;
                  return `<td class="m-cell ${isBest ? 'best-cell' : ''}">
                    <span class="m-val">${cmpFormatVal(row.key, v)}</span>
                    ${pct != null ? `<span class="m-tile" style="background:${cmpPctLightBg(pct)};">${pct}</span>` : `<span class="m-tile empty">?</span>`}
                  </td>`;
                }).join('')}
              </tr>`;
            }).join('')}
          `).join('')}
        </tbody>
      </table>
      ${pageIdx === 0 ? `<div class="gl-box">
        <div class="gl-title">Empirical G League DRE Trait Alignment (Relative to Selected Group)</div>
        <div style="font-size:9.5px;color:#475569;margin-bottom:5px;">${dreSummary.headerNote}</div>
        ${dreSummary.itemsHtml.replace(/color:#8CE0A3/g, 'color:#13294B').replace(/color:#D8D8D8/g, 'color:#222222')}
      </div>` : ''}
      <div class="pdf-footer"><span>BASKETBALL OPERATIONS / PLAYER COMPARISON</span><span>${lastNamesSlug} ? ${pageNum}</span></div>
    </div>`;
  }).join('');

  const fullDoc = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Mexico City Capitanes ? Player Comparison (${lastNamesSlug})</title>
  <style>
    @page { size: letter portrait; margin: 0.45in; }
    body { font-family: 'Georgia', 'Times New Roman', serif; color: #141C24; margin: 0; background: #EAECEF; }
    .no-print-bar { background: #13294B; color: #FFF; padding: 10px 20px; display: flex; justify-content: space-between; align-items: center; font-family: Arial, sans-serif; font-size: 13px; }
    .no-print-bar button { background: #2E7D32; color: #FFF; border: none; padding: 7px 16px; border-radius: 5px; font-weight: 700; cursor: pointer; font-size: 13px; }
    .pdf-page { background: #FFFFFF; max-width: 8.5in; margin: 18px auto; padding: 28px 34px; box-shadow: 0 2px 12px rgba(0,0,0,0.12); page-break-after: always; }
    .pdf-page:last-child { page-break-after: auto; }
    .pdf-topbar { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #D6DCE5; padding-bottom: 10px; margin-bottom: 14px; }
.pdf-org { font-family: Arial, sans-serif; font-weight: 800; font-size: 12px; letter-spacing: 0.08em; color: #13294B; }
.pdf-doc-label { font-family: Arial, sans-serif; font-weight: 700; font-size: 11px; letter-spacing: 0.08em; color: #526071; }
.pdf-h1 { font-size: 23px; margin: 0 0 6px; color: #102033; }
.pdf-subrow { display: flex; justify-content: space-between; font-family: Arial, sans-serif; font-size: 10px; color: #526071; margin-bottom: 12px; }
.swatch-best { display: inline-block; width: 12px; height: 10px; background: #DFF2E4; border: 1px solid #9BD3AE; vertical-align: middle; }
.tile-demo { display: inline-block; padding: 0 4px; font-size: 9px; font-weight: 700; background: #F4CCCC; border-radius: 2px; }
.tile-demo.mid { background: #EFE6B8; } .tile-demo.hi { background: #B7E1CD; }
.pdf-table { width: 100%; border-collapse: collapse; font-size: 11px; }
.pdf-table th { border-bottom: 2px solid #13294B; padding: 6px; text-align: left; vertical-align: bottom; }
.p-name { font-size: 13px; font-weight: 700; color: #102033; }
.p-meta { font-family: Arial, sans-serif; font-size: 9.5px; font-weight: 700; color: #1E5631; }
.p-sub { font-family: Arial, sans-serif; font-size: 9px; color: #64748B; }
.sec-row td { font-size: 12.5px; font-weight: 700; color: #102033; padding: 8px 4px 4px; border-bottom: 1.5px solid #13294B; }
.m-label { font-family: Arial, sans-serif; font-size: 10px; font-weight: 700; color: #334155; padding: 3.5px 6px; border-bottom: 1px solid #EEF2F6; }
.m-cell { padding: 3.5px 6px; border-bottom: 1px solid #EEF2F6; white-space: nowrap; }
.best-cell { background: #DFF2E4; }
.m-val { font-weight: 700; font-size: 11px; display: inline-block; min-width: 44px; }
.m-tile { font-family: Arial, sans-serif; font-size: 9.5px; font-weight: 700; padding: 1px 5px; border-radius: 3px; color: #141C24; display: inline-block; min-width: 22px; text-align: center; }
.m-tile.empty { background: transparent; color: #94A3B8; }
.gl-box { margin-top: 12px; padding: 9px 12px; background: #F8FAFC; border: 1px solid #CBD5E1; border-left: 4px solid #13294B; font-family: Arial, sans-serif; font-size: 10px; }
.gl-title { font-weight: 700; color: #13294B; margin-bottom: 3px; font-size: 11px; }
.pdf-footer { display: flex; justify-content: space-between; font-family: Arial, sans-serif; font-size: 9.5px; font-weight: 700; letter-spacing: 0.06em; color: #526071; border-top: 1px solid #D6DCE5; padding-top: 8px; margin-top: 12px; }
@media print { .no-print-bar { display: none !important; } body { background: #FFFFFF; } .pdf-page { box-shadow: none; margin: 0; padding: 0; } }



Mexico City Capit?nes ? Print / Save as PDF Preview (${lastNamesSlug})
Print / Save as PDF

${pagesHtml}
`;
const blob = new Blob([fullDoc], { type: 'text/html;charset=utf-8' });
window.open(URL.createObjectURL(blob), '_blank');
}

window.initPlayerCompareModal = async function() {
  const { players } = await ensureCompareData();
  if (!comparePlayerIds.length && players.length) {
    const mockIds = (typeof mockRosterIds !== 'undefined' ? mockRosterIds : []).filter(Boolean).slice(0, 3);
    comparePlayerIds = mockIds.length ? mockIds : players.slice(0, 3).map(pl => pl.id);
  }
  renderCompareChips(); renderComparePlayerList(); renderCompareReport();
};

document.getElementById('openPlayerCompare')?.addEventListener('click', () => {
  document.getElementById('compareModalOverlay').classList.add('open');
  window.initPlayerCompareModal();
});
document.getElementById('compareModalClose')?.addEventListener('click', () => (() => { const ov = document.getElementById('compareModalOverlay'); if (ov) { ov.classList.remove('open'); ov.style.display = 'none'; } })());
document.getElementById('compareModalOverlay')?.addEventListener('click', (e) => { if (e.target.id === 'compareModalOverlay') (() => { const ov = document.getElementById('compareModalOverlay'); if (ov) { ov.classList.remove('open'); ov.style.display = 'none'; } })(); });
document.getElementById('cmpSearchInput')?.addEventListener('input', async (e) => { cmpSearchTerm = e.target.value; await ensureCompareData(); renderComparePlayerList(); });
document.querySelectorAll('#cmpPosTabs button').forEach(btn => {
  btn.addEventListener('click', async () => {
    cmpPosFilter = btn.dataset.pos;
    document.querySelectorAll('#cmpPosTabs button').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    await ensureCompareData();
    renderComparePlayerList();
  });
});
['cmpScopeCareer', 'cmpScopeCollege', 'cmpScopePro'].forEach(id => document.getElementById(id)?.addEventListener('change', renderCompareReport));
document.getElementById('cmpPosRelative')?.addEventListener('change', (e) => { document.getElementById('cmpAllPlayers').checked = !e.target.checked; renderCompareReport(); });
document.getElementById('cmpAllPlayers')?.addEventListener('change', (e) => { document.getElementById('cmpPosRelative').checked = !e.target.checked; renderCompareReport(); });
document.getElementById('cmpLoadMockBtn')?.addEventListener('click', async () => {
  const { players } = await ensureCompareData();
  const mockIds = (typeof mockRosterIds !== 'undefined' ? mockRosterIds : []).filter(Boolean).slice(0, 5);
  comparePlayerIds = mockIds.length ? mockIds : players.slice(0, 5).map(pl => pl.id);
  renderCompareChips(); renderComparePlayerList(); renderCompareReport();
});
document.getElementById('cmpClearBtn')?.addEventListener('click', () => { comparePlayerIds = []; renderCompareChips(); renderComparePlayerList(); renderCompareReport(); });
document.getElementById('cmpExportPdfBtn')?.addEventListener('click', exportCapitanesComparisonPdf);

document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { const ov = document.getElementById('compareModalOverlay'); if (ov) { ov.classList.remove('open'); ov.style.display = 'none'; } } });
