const STAFF_PATH = 'data/staff_notes.json';
// XREF_PATH is now dynamic via dataPath('lineup_data')

const MXC_TEAM_ID = 1612709931;
const AVAILABLE_SEASONS = ['2026-27', '2025-26'];
let SEASON = localStorage.getItem('capitanes_season') || '2026-27';

// Season-specific file paths
function dataPath(file) {
  return `data/${file}_${SEASON}.json`;
}

// Set this to your deployed Cloudflare Worker URL after deployment.
// e.g. 'https://nba-proxy.YOUR-NAME.workers.dev'
// Leave as empty string to disable proxy (live fetches will fail due to CORS).
const PROXY_BASE = '';

// Route a stats.nba.com URL through the proxy if configured
function proxyUrl(nbaUrl) {
  if (!PROXY_BASE) return nbaUrl; // no proxy — will likely CORS-fail from browser
  return `${PROXY_BASE}?url=${encodeURIComponent(nbaUrl)}`;
}

// When using the proxy, no custom headers needed (Worker adds them server-side)
function nbaFetch(url) {
  if (PROXY_BASE) {
    return fetch(proxyUrl(url)); // proxy handles headers
  }
  return fetch(url, { headers: {
    'User-Agent':          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    'Referer':             'https://www.nba.com/',
    'Accept':              'application/json, text/plain, */*',
    'Accept-Language':     'en-US,en;q=0.9',
    'Origin':              'https://www.nba.com',
    'x-nba-stats-origin':  'stats',
    'x-nba-stats-token':   'true',
  }});
}

let playerXref = {};   // loaded once from stored lineup_data.json
let currentFetch = null; // AbortController for in-flight request
let debounceTimer = null;

function photoForLineupName(n) { return playerXref[n]?.photoUrl || null; }
function idForLineupName(n)    { return playerXref[n]?.id || null; }

// 30th-percentile minutes threshold — computed from actual data so it
// adapts to however many combinations exist for each group size.
function getPoss(row) {
  return row.POSS ?? row.MIN_ACTUAL ?? row.MIN ?? 0;
}

// Dynamic floor: minimum possessions to show a lineup combination.
// Scales with season progress — early season a 10-poss duo is meaningful,
// late season the same combo is noise.
// groupSize: 2=duos, 3=trios, 4=quads, 5=fiveman
function dynamicFloor(rows, groupSize) {
  if (!rows.length) return 0;
  const totalPoss = rows.reduce((s, r) => s + getPoss(r), 0);
  // Minimum share of total group possessions to be considered meaningful.
  // Larger groups have fewer combinations and each one is rarer — lower threshold.
  const minShare = { 2: 0.015, 3: 0.008, 4: 0.004, 5: 0.002 }[groupSize] || 0.01;
  const absMin   = { 2: 8,     3: 5,     4: 3,     5: 2    }[groupSize] || 5;
  return Math.max(absMin, totalPoss * minShare);
}

function pct30Threshold(rows, groupSize) {
  // Legacy name kept for compatibility — now delegates to dynamicFloor
  return dynamicFloor(rows, groupSize || 2);
}

function getLabFilters() {
  return {
    location:    document.getElementById('labLocation').value,
    period:      document.getElementById('labPeriod').value,
    gameSegment: document.getElementById('labHalf').value,
    lastNGames:  document.getElementById('labLastN').value,
    outcome:     document.getElementById('labOutcome').value,
  };
}

async function fetchMXCLineups(groupQuantity, filters = {}) {
  const params = new URLSearchParams({
    LeagueID:       '20',
    Season:         SEASON,
    SeasonType:     'Regular+Season',
    MeasureType:    'Advanced',
    PerMode:        'PerMinute',
    GroupQuantity:  String(groupQuantity),
    TeamID:         String(MXC_TEAM_ID),
    PaceAdjust:     'N',
    Rank:           'N',
    Outcome:        filters.outcome     || '',
    Location:       filters.location    || '',
    Month:          '0',
    SeasonSegment:  '',
    DateFrom:       filters.dateFrom    || '',
    DateTo:         filters.dateTo      || '',
    OpponentTeamID: '0',
    VsConference:   '',
    VsDivision:     '',
    GameSegment:    filters.gameSegment || '',
    Period:         filters.period      || '0',
    ShotClockRange: '',
    LastNGames:     filters.lastNGames  || '0',
    MinutesFilter:  '0',
  });

  const url = `https://stats.nba.com/stats/leaguedashlineups?${params}`;
  const resp = await nbaFetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  const rs   = data.resultSets?.[0];
  if (!rs)   throw new Error('No resultSets in response');
  const hdrs = rs.headers;
  return rs.rowSet.map(row => Object.fromEntries(hdrs.map((h, i) => [h, row[i]])));
}

let labFetch = null;
let labDebounce = null;

async function fetchAllGroupsLive() {
  // Main page — no filters, 30th percentile threshold
  const container = document.getElementById('lineupContent');
  const statusEl  = document.getElementById('lineupFetchStatus');

  if (currentFetch) currentFetch.abort();
  currentFetch = new AbortController();
  const signal = currentFetch.signal;

  container.innerHTML = `<div style="color:var(--muted);font-size:12px;padding:8px 0;">Fetchingâ€¦</div>`;
  statusEl.textContent = 'Loadingâ€¦';

  try {
    const [duos, trios, quads, fiveman] = await Promise.all([
      fetchMXCLineups(2, { signal }),
      fetchMXCLineups(3, { signal }),
      fetchMXCLineups(4, { signal }),
      fetchMXCLineups(5, { signal }),
    ]);
    const data = { duos, trios, quads, fiveman };
    // Compute 30th-percentile threshold per group size from actual data
    data._thresholds = {
      duos:    dynamicFloor(duos,    2),
      trios:   dynamicFloor(trios,   3),
      quads:   dynamicFloor(quads,   4),
      fiveman: dynamicFloor(fiveman, 5),
    };
    statusEl.textContent = `${duos.length} duos Â· ${trios.length} trios Â· ${quads.length} quads`;
    renderLineupContent(data);
  } catch (e) {
    if (e.name === 'AbortError') return;
    statusEl.textContent = '';
    container.innerHTML = `<div style="color:var(--red);font-size:12px;">Could not fetch: ${esc(e.message)}</div>`;
  }
}

async function fetchLabData() {
  const statusEl = document.getElementById('labStatus');
  const inner    = document.getElementById('lineupLabInner');
  const minMins  = Number(document.getElementById('labMinsSlider').value);

  if (labFetch) labFetch.abort();
  labFetch = new AbortController();
  const signal = labFetch.signal;

  statusEl.textContent = 'Loadingâ€¦';
  inner.innerHTML = '';

  const filters = { ...getLabFilters(), signal };

  try {
    const [duos, trios, quads, fiveman] = await Promise.all([
      fetchMXCLineups(2, filters),
      fetchMXCLineups(3, filters),
      fetchMXCLineups(4, filters),
      fetchMXCLineups(5, filters),
    ]);
    statusEl.textContent = `${duos.length} duos Â· ${trios.length} trios Â· ${quads.length} quads`;
    renderLabContent({ duos, trios, quads, fiveman }, minMins);
  } catch (e) {
    if (e.name === 'AbortError') return;
    statusEl.textContent = '';
    inner.innerHTML = `<div style="color:var(--red);font-size:12px;">Could not fetch: ${esc(e.message)}</div>`;
  }
}

function triggerLabFetch() {
  clearTimeout(labDebounce);
  labDebounce = setTimeout(fetchLabData, 400);
}

// Data paths are season-aware — use dataPath() helper
let MEX_DATA_PATH    = () => dataPath('mex_data');
let LINEUP_DATA_PATH = () => dataPath('lineup_data');
let mexData = null;

async function loadMexData() {
  if (mexData) return mexData;
  const resp = await fetch(MEX_DATA_PATH() + '?v=' + Date.now());
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  mexData = await resp.json();
  return mexData;
}

function switchLabTab(tab) {
  ['lineups','players','wowy'].forEach(t => {
    document.getElementById(`labTab-${t}`).style.display = t === tab ? '' : 'none';
    document.querySelectorAll('.lab-tab').forEach(el => {
      el.classList.toggle('active', el.dataset.tab === tab);
    });
  });
  if (tab === 'players') renderPlayerStats();
  if (tab === 'wowy') renderWowyInit();
}

async function renderTeamProfile() {} // kept as no-op to avoid reference errors

async function renderTrajectory() {
  const container = document.getElementById('trajectoryContent');
  if (!container) return;

  try {
    if (!cachedTeamStats) {
      const r = await fetch(TEAM_STATS_PATH() + '?v=' + Date.now());
      if (r.ok) cachedTeamStats = await r.json();
    }
  } catch(e) {}

  if (!cachedTeamStats) {
    container.innerHTML = '<div style="font-size:11px;color:var(--muted);">No data — commit team_stats.json.</div>';
    return;
  }

  const MXC_ID = 1612709931;
  const pctFields = new Set(['EFG_PCT','TM_TOV_PCT','OREB_PCT','DREB_PCT','OPP_EFG_PCT','OPP_TOV_PCT','OPP_OREB_PCT']);
  const lowerBetter = new Set(['TM_TOV_PCT','DEF_RATING','OPP_EFG_PCT','OPP_TOV_PCT','OPP_OREB_PCT']);

  function getMXC(slice) {
    return (cachedTeamStats.slices?.[slice] || []).find(t => t.TEAM_ID === MXC_ID);
  }

  function getRank(slice, key, val) {
    const teams = (cachedTeamStats.slices?.[slice] || []).filter(t => t[key] != null);
    if (!teams.length || val == null) return null;
    const better = lowerBetter.has(key)
      ? teams.filter(t => t[key] <= val).length
      : teams.filter(t => t[key] >= val).length;
    return better;
  }

  function fmt(key, val) {
    if (val == null) return '—';
    const v = Number(val);
    if (pctFields.has(key)) return (v * 100).toFixed(1) + '%';
    return v.toFixed(1);
  }

  function netColor(v) {
    if (v == null) return '';
    return v >= 0 ? 'color:var(--green);font-weight:700;' : 'color:var(--red);font-weight:700;';
  }

  // Define comparison groups: each is a set of slices shown side by side
  const comparisons = [
    { label: 'Home vs Away', slices: ['home','away'], keys: ['NET_RATING','OFF_RATING','DEF_RATING','EFG_PCT','TM_TOV_PCT'] },
    { label: 'By Half', slices: ['first_half','second_half'], keys: ['NET_RATING','OFF_RATING','DEF_RATING','EFG_PCT','TM_TOV_PCT'] },
    { label: 'By Quarter', slices: ['q1','q2','q3','q4'], keys: ['NET_RATING','OFF_RATING','DEF_RATING'] },
    { label: 'Opponent Strength', slices: ['vs_elite','vs_middle','vs_weak'], keys: ['NET_RATING','OFF_RATING','DEF_RATING','EFG_PCT','TM_TOV_PCT','OPP_EFG_PCT'] },
  ];

  const sliceLabels = {
    home:'Home', away:'Away', first_half:'1st Half', second_half:'2nd Half',
    q1:'Q1', q2:'Q2', q3:'Q3', q4:'Q4',
    vs_elite:'vs Elite', vs_middle:'vs Mid', vs_weak:'vs Weak',
  };

  const keyLabels = {
    NET_RATING:'NetRtg', OFF_RATING:'OffRtg', DEF_RATING:'DefRtg',
    EFG_PCT:'eFG%', TM_TOV_PCT:'TOV%', OREB_PCT:'OREB%',
    OPP_EFG_PCT:'Opp eFG%', OPP_TOV_PCT:'Opp TOV%',
  };

  const html = comparisons.map(comp => {
    const sliceData = comp.slices.map(sl => ({ sl, row: getMXC(sl) }));
    const header = `<tr><th style="text-align:left;font-size:8px;color:var(--muted);padding:0 2px;width:38px;"></th>${
      sliceData.map(({sl}) => `<th style="font-size:8px;color:var(--muted);padding:0 2px;text-align:right;white-space:nowrap;">${sliceLabels[sl]}</th>`).join('')
    }</tr>`;
    const rows = comp.keys.map(key => {
      const cells = sliceData.map(({sl, row}) => {
        const val = row ? row[key] : null;
        const rank = getRank(sl, key, val);
        const color = key === 'NET_RATING' ? netColor(val) : '';
        const rankStr = rank != null ? `<sup style="font-size:6px;color:var(--muted);">${rank}</sup>` : '';
        return `<td style="text-align:right;font-size:9px;padding:0 2px;white-space:nowrap;${color}">${fmt(key,val)}${rankStr}</td>`;
      }).join('');
      return `<tr><td style="font-size:8px;color:var(--muted);padding:0 2px;width:38px;">${keyLabels[key]||key}</td>${cells}</tr>`;
    }).join('');
    return `<div style="margin-bottom:5px;">
      <div style="font-size:8px;font-weight:700;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;margin-bottom:0;">${comp.label}</div>
      <table style="border-collapse:collapse;">
        <thead>${header}</thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  }).join('');

  container.innerHTML = html;
}

async function renderPlayerStats() {
  const container = document.getElementById('playerStatsContent');
  try {
    const d = await loadMexData();
    const players = d.players;
    // Key columns to show — full set available but we pick the most meaningful
    const cols = ['Player','MIN','TS%','eFG%','3P%','FT%','ORB%','DRB%','AST%','TOV%','USG%','ORtg','DRtg','PIE'];
    // Fields stored 0-1 in API that need Ã—100 for display
    const pct01 = new Set(['TS%','eFG%','3P%','FT%','ORB%','DRB%','AST%','USG%','STL%','BLK%']);
    const getName = p => p['Player'] || p['PLAYER_NAME'] || '—';
    const sorted = [...players].sort((a, b) => (b['MIN'] || 0) - (a['MIN'] || 0));

    function fmtStat(col, val) {
      if (val == null) return '—';
      const v = Number(val);
      if (pct01.has(col)) return (v * 100).toFixed(1) + '%';
      if (col === 'TOV%') return v.toFixed(1) + '%';
      if (col === 'PIE') return (v * 100).toFixed(1);
      if (col === 'ORtg' || col === 'DRtg') return v.toFixed(1);
      if (col === 'MIN') return v.toFixed(1);
      return Number.isInteger(v) ? v : v.toFixed(1);
    }

    container.innerHTML = `<div style="overflow-x:auto;">
      <table style="width:100%;border-collapse:collapse;font-size:11px;">
        <thead><tr>${cols.map(c => `<th style="background:var(--surface);padding:4px 8px;border-bottom:1px solid var(--border);text-align:${c==='Player'?'left':'right'};white-space:nowrap;color:var(--muted);font-weight:600;">${c}</th>`).join('')}</tr></thead>
        <tbody>${sorted.filter(p => (p['MIN']||0) > 0).map(p => `<tr>
          ${cols.map(c => {
            const v = c === 'Player' ? getName(p) : p[c];
            const disp = c === 'Player' ? esc(v) : fmtStat(c, v);
            return `<td style="padding:3px 8px;border-bottom:1px solid var(--border);text-align:${c==='Player'?'left':'right'};">${disp}</td>`;
          }).join('')}
        </tr>`).join('')}</tbody>
      </table></div>`;
  } catch(e) {
    container.innerHTML = `<div style="color:var(--red);font-size:12px;">Could not load player stats: ${esc(e.message)}</div>`;
  }
}

// -- Multi-player WOWY --
let _wowyPlayers = [];  // array of wowy entries loaded from mex_data

let _wowyPhotoMap = {};  // abbrev/name -> photoUrl

async function renderSeasonSplits() {
  const el = document.getElementById('seasonSplitsContainer');
  if (!el) return;
  try {
    const prevSeason = (() => {
      const m = String(SEASON || '').match(/^(\d{4})-(\d{2})$/);
      if (!m) return null;
      const y1 = Number(m.at(1)) - 1;
      const y2 = String(y1 + 1).slice(-2);
      return y1 + '-' + y2;
    })();
    const [rTs, scLive, liteLive, litePrev] = await Promise.all([
      cachedTeamStats ? Promise.resolve(null) : fetch(TEAM_STATS_PATH() + '?v=' + Date.now()).catch(() => null),
      fetch('data/shot_charts_' + SEASON + '.json?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
      fetch('data/league_lite_shots_' + SEASON + '.json?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
      prevSeason ? fetch('data/league_lite_shots_' + prevSeason + '.json?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null) : Promise.resolve(null)
    ]);
    if (rTs && rTs.ok) cachedTeamStats = await rTs.json();
    const slices = cachedTeamStats?.slices || {};
    const MXC_TID = 1612709931;

    // Build live OPPONENT STRENGTH buckets (vs_elite, vs_mid, vs_weak) from active PBP (respects Low-Lev Dropped)
    const oppLiveMap = {};
    if (scLive && Array.isArray(scLive.games) && Array.isArray(scLive.poss)) {
      const prevNetByAb = {};
      (litePrev?.teams || []).forEach(t => { if (t.abbrev) prevNetByAb[String(t.abbrev).toUpperCase()] = Number(t.netRtg || 0); });
      const netByAb = {};
      (liteLive?.teams || []).forEach(t => {
        if (!t.abbrev) return;
        const ab = String(t.abbrev).toUpperCase();
        const currNet = Number(t.netRtg || 0);
        const gp = Number(t.gp || t.games || 0);
        if (ab in prevNetByAb && gp > 0 && gp < 15) {
          const w = gp / 15;
          netByAb[ab] = w * currNet + (1 - w) * prevNetByAb[ab];
        } else if (ab in prevNetByAb && gp === 0) {
          netByAb[ab] = prevNetByAb[ab];
        } else {
          netByAb[ab] = currNet;
        }
      });
      const gBucket = {};
      scLive.games.forEach(g => {
        const words = String(g.label || g.opp || '').trim().split(/[^A-Za-z]+/).filter(Boolean);
        const ab = String(g.opp || words.at(-1) || '').toUpperCase();
        const oNet = netByAb[ab] ?? 0;
        gBucket[g.id] = oNet >= 2.0 ? 'vs_elite' : (oNet <= -2.0 ? 'vs_weak' : 'vs_mid');
      });
      const acc = {
        vs_elite: { offPts:0, defPts:0, offOreb:0, defOreb:0, fgm:0, fg3m:0, fga:0, fta:0, tov:0, oppFgm:0, oppFg3m:0, oppFga:0, oppFta:0, oppTov:0 },
        vs_mid:   { offPts:0, defPts:0, offOreb:0, defOreb:0, fgm:0, fg3m:0, fga:0, fta:0, tov:0, oppFgm:0, oppFg3m:0, oppFga:0, oppFta:0, oppTov:0 },
        vs_weak:  { offPts:0, defPts:0, offOreb:0, defOreb:0, fgm:0, fg3m:0, fga:0, fta:0, tov:0, oppFgm:0, oppFg3m:0, oppFga:0, oppFta:0, oppTov:0 }
      };
      scLive.poss.forEach(px => {
        const bk = acc[gBucket[String(px.gid)]];
        if (!bk) return;
        const orb = Number(px.oreb || 0);
        if (px.side === 'off') bk.offOreb += orb;
        else bk.defOreb += orb;
      });
      (scLive.shots || []).forEach(sh => {
        const bk = acc[gBucket[String(sh.gid)]];
        if (!bk) return;
        const made = Number(sh.made) === 1 ? 1 : 0;
        const val = Number(sh.val || 2);
        const is3 = val === 3 ? 1 : 0;
        if (sh.side === 'off') { bk.fga++; bk.fgm += made; if (is3) bk.fg3m += made; if (made) bk.offPts += val; }
        else { bk.oppFga++; bk.oppFgm += made; if (is3) bk.oppFg3m += made; if (made) bk.defPts += val; }
      });
      (scLive.fts || []).forEach(ft => {
        const bk = acc[gBucket[String(ft.gid)]];
        if (!bk) return;
        const made = Number(ft.made) === 1 ? 1 : 0;
        const pts = Number(ft.pts != null ? ft.pts : made);
        if (ft.side === 'off') { bk.fta++; bk.offPts += pts; }
        else { bk.oppFta++; bk.defPts += pts; }
      });
      (scLive.turnovers || []).forEach(tv => {
        const bk = acc[gBucket[String(tv.gid)]];
        if (!bk) return;
        if (tv.side === 'off') bk.tov++;
        else bk.oppTov++;
      });
      Object.entries(acc).forEach(([k, b]) => {
        const offPoss = Math.max(1, b.fga + 0.44 * b.fta - b.offOreb + b.tov);
        const defPoss = Math.max(1, b.oppFga + 0.44 * b.oppFta - b.defOreb + b.oppTov);
        if (b.fga <= 0 && b.oppFga <= 0) return;
        const ortg = (b.offPts / offPoss) * 100;
        const drtg = (b.defPts / defPoss) * 100;
        oppLiveMap[k] = {
          OFF_RATING: ortg,
          DEF_RATING: drtg,
          NET_RATING: ortg - drtg,
          EFG_PCT: b.fga > 0 ? (b.fgm + 0.5 * b.fg3m) / b.fga : null,
          TM_TOV_PCT: (b.fga + 0.44 * b.fta + b.tov) > 0 ? b.tov / (b.fga + 0.44 * b.fta + b.tov) : null,
          OPP_EFG_PCT: b.oppFga > 0 ? (b.oppFgm + 0.5 * b.oppFg3m) / b.oppFga : null
        };
      });
    }

    const getCell = (sliceKeys, statKey, isPct, isNet, lowerBetter) => {
      const keys = Array.isArray(sliceKeys) ? sliceKeys : new Array(sliceKeys);
      const liveKey = keys.find(k => oppLiveMap[k]);
      if (liveKey && oppLiveMap[liveKey][statKey] != null) {
        const val = Number(oppLiveMap[liveKey][statKey]);
        const candKeys = liveKey === 'vs_mid'
          ? ['vs_mid', 'vs_middle', 'vs_avg', 'vs_med', 'vs_500', 'mid', 'middle']
          : [liveKey, liveKey.replace('vs_', '')];
        const foundKey = candKeys.find(ck => Array.isArray(slices[ck]) && slices[ck].length > 0);
        const lgTeams = foundKey ? slices[foundKey] : [];
        const others = lgTeams
          .filter(t => Number(t.TEAM_ID) !== MXC_TID && !/capitanes|mexico city/i.test(String(t.TEAM_NAME || '')) && String(t.TEAM_ABBREVIATION || '').toUpperCase() !== 'MXC' && t[statKey] != null && Number(t.GP || 0) > 0)
          .map(t => Number(t[statKey]));
        let rkStr = '';
        if (others.length >= 10) {
          const pool = new Array(...others, val).sort((a, b) => lowerBetter ? (a - b) : (b - a));
          const rk = pool.findIndex(v => Math.abs(v - val) < 1e-6) + 1;
          if (rk > 0) rkStr = '<sup style="font-size:6.8px;color:var(--muted);font-weight:400;">' + rk + '</sup>';
        }
        const disp = isPct ? ((val * 100).toFixed(1) + '%') : val.toFixed(1);
        const col = isNet ? (val > 0 ? 'color:var(--green);' : (val < 0 ? 'color:var(--red);' : 'color:var(--text);')) : 'color:var(--text);';
        return '<span style="font-weight:700;' + col + '">' + disp + '</span>' + rkStr;
      }
      let teams = null;
      for (const k of keys) {
        if (Array.isArray(slices[k]) && slices[k].length) { teams = slices[k]; break; }
      }
      if (!teams) return '—';
      const mxc = teams.find(t => Number(t.TEAM_ID) === MXC_TID || String(t.TEAM_ABBREVIATION || '').toUpperCase() === 'MXC');
      if (!mxc || mxc[statKey] == null || Number(mxc.GP || 0) === 0) return '—';
      const val = Number(mxc[statKey]);
      const valid = teams.filter(t => t[statKey] != null && Number(t.GP || 0) > 0).map(t => Number(t[statKey]));
      valid.sort((a, b) => lowerBetter ? (a - b) : (b - a));
      const rk = valid.length >= 10 ? (valid.findIndex(v => Math.abs(v - val) < 1e-6) + 1) : 0;
      const disp = isPct ? ((val * 100).toFixed(1) + '%') : val.toFixed(1);
      const col = isNet ? (val > 0 ? 'color:var(--green);' : (val < 0 ? 'color:var(--red);' : 'color:var(--text);')) : 'color:var(--text);';
      return '<span style="font-weight:700;' + col + '">' + disp + '</span>' + (rk > 0 ? '<sup style="font-size:6.8px;color:var(--muted);font-weight:400;">' + rk + '</sup>' : '');
    };

    const buildSection = (title, cols, rows, isLast) => {
      let html = '<div style="' + (isLast ? '' : 'margin-bottom:3px;padding-bottom:2px;border-bottom:1px solid var(--border);') + '">';
      if (title) html += '<div style="font-family:Oswald,sans-serif;font-size:8.5px;font-weight:700;color:var(--muted);letter-spacing:0.3px;margin-bottom:1px;">' + title + '</div>';
      html += '<table style="width:100%;border-collapse:collapse;table-layout:fixed;"><thead><tr><th style="width:25%;text-align:left;"></th>';
      const splitUrlFor = (c) => {
        const keys = Array.isArray(c.keys) ? c.keys : [c.keys];
        const base = 'shotcharts.html?season=' + encodeURIComponent(SEASON);
        if (keys.includes('home')) return base + '&loc=Home';
        if (keys.includes('away')) return base + '&loc=Away';
        if (keys.includes('first_half')) return base + '&per=H1';
        if (keys.includes('second_half')) return base + '&per=H2';
        if (keys.includes('q1')) return base + '&per=1';
        if (keys.includes('q2')) return base + '&per=2';
        if (keys.includes('q3')) return base + '&per=3';
        if (keys.includes('q4')) return base + '&per=4';
        if (keys.includes('last5')) return base + '&lastN=5';
        if (keys.includes('last10')) return base + '&lastN=10';
        const tierKey = keys.find(k => k === 'vs_elite' || k === 'vs_mid' || k === 'vs_weak');
        if (tierKey) return base + '&oppTier=' + tierKey;
        return null;
      };
      cols.forEach(c => {
        const divL = c.sep ? 'border-left:1px solid var(--border);padding-left:2px;' : '';
        const href = splitUrlFor(c);
        const lblHtml = href
          ? '<a href="' + href + '" title="Open ' + c.lbl + ' shot chart" style="color:inherit;text-decoration:underline;text-underline-offset:2px;cursor:pointer;">' + c.lbl + '</a>'
          : c.lbl;
        html += '<th style="text-align:right;font-family:Lora,serif;font-size:8px;font-weight:600;color:var(--muted);padding:0 1px 1px;white-space:nowrap;' + divL + '">' + lblHtml + '</th>';
      });
      html += '</tr></thead><tbody>';
      rows.forEach(r => {
        html += '<tr><td style="text-align:left;color:var(--muted);font-size:8.5px;padding:0;line-height:1.05;white-space:nowrap;">' + r.lbl + '</td>';
        cols.forEach(c => {
          const divL = c.sep ? 'border-left:1px solid var(--border);padding-left:2px;' : '';
          html += '<td style="text-align:right;font-size:9px;padding:0 1px;line-height:1.05;white-space:nowrap;' + divL + '">' + getCell(c.keys, r.key, r.pct, r.net, r.lb) + '</td>';
        });
        html += '</tr>';
      });
      return html + '</tbody></table></div>';
    };

    const r5 = [
      { lbl: 'NetRtg', key: 'NET_RATING', pct: false, net: true,  lb: false },
      { lbl: 'OffRtg', key: 'OFF_RATING', pct: false, net: false, lb: false },
      { lbl: 'DefRtg', key: 'DEF_RATING', pct: false, net: false, lb: true  },
      { lbl: 'eFG%',   key: 'EFG_PCT',    pct: true,  net: false, lb: false },
      { lbl: 'TOV%',   key: 'TM_TOV_PCT', pct: true,  net: false, lb: true  }
    ];
    el.innerHTML =
      buildSection('HOME/AWAY & HALF', [
        { lbl: 'Home', keys: ['home', 'Home'] },
        { lbl: 'Away', keys: ['away', 'road', 'Away', 'Road'] },
        { lbl: '1st H', keys: ['h1', 'half1', '1st_half', 'first_half'], sep: true },
        { lbl: '2nd H', keys: ['h2', 'half2', '2nd_half', 'second_half'] }
      ], r5, false) +
      buildSection('BY QUARTER', [
        { lbl: 'Q1', keys: ['q1', 'Q1', 'period_1'] },
        { lbl: 'Q2', keys: ['q2', 'Q2', 'period_2'] },
        { lbl: 'Q3', keys: ['q3', 'Q3', 'period_3'] },
        { lbl: 'Q4', keys: ['q4', 'Q4', 'period_4'] }
      ], r5.slice(0, 3), false) +
      buildSection('OPPONENT STRENGTH', [
        { lbl: 'vs Elite', keys: ['vs_elite', 'elite', 'top'] },
        { lbl: 'vs Mid', keys: ['vs_mid', 'mid', 'middle'] },
        { lbl: 'vs Weak', keys: ['vs_weak', 'weak', 'bottom'] }
      ], r5.concat([{ lbl: 'Opp eFG%', key: 'OPP_EFG_PCT', pct: true, net: false, lb: true }]), true);
  } catch (e) { el.textContent = 'Splits unavailable.'; }
}

document.addEventListener('DOMContentLoaded', () => {
  if (document.getElementById('seasonSplitsContainer')) renderSeasonSplits();
});
if (document.readyState !== 'loading' && document.getElementById('seasonSplitsContainer')) {
  renderSeasonSplits();
}
document.addEventListener('click', (e) => {
  if (e.target && e.target.closest('button') && document.getElementById('seasonSplitsContainer')) {
    setTimeout(renderSeasonSplits, 120);
  }
});


async function initWowySlots() {
  const d  = await loadMexData();
  // Load lineup data for playerXref photos
  if (!window._wowyLineupData) {
    window._wowyLineupData = await fetch(LINEUP_DATA_PATH() + '?v=' + Date.now())
      .then(r => r.ok ? r.json() : null).catch(() => null);
  }
  const ld = window._wowyLineupData;
  _wowyPlayers = (d.wowy || []).sort((a,b) => (a.player||'').localeCompare(b.player||''));

  // Build photo map: abbrev -> photoUrl from playerXref, then players_index
  const xref = ld?.playerXref || {};
  Object.entries(xref).forEach(([abbrev, info]) => {
    if (info?.photoUrl) _wowyPhotoMap[abbrev] = info.photoUrl;
    if (info?.name && info?.photoUrl) _wowyPhotoMap[info.name.toLowerCase()] = info.photoUrl;
  });
  // Also pull from players_index (already loaded via loadBap)
  try {
    const idx = await loadBap();
    (idx || []).forEach(p => {
      if (p.photoUrl) {
        if (p.name) { _wowyPhotoMap[p.name.toLowerCase()] = p.photoUrl; _wowyPhotoMap[p.name.toLowerCase().replace(/[.,'â€™\-]/g, ' ').split(/\s+/).filter(w => w && !/^(jr|sr|ii|iii|iv|v)$/.test(w)).join(' ')] = p.photoUrl; }
        // Build abbrev key
        const parts = (p.name||'').split(/\s+/);
        const SFXS = new Set(['jr','sr','ii','iii','iv','v']);
        if (parts.length >= 2) {
          const last = parts.filter(w => !SFXS.has(w.toLowerCase())).pop();
          if (last) _wowyPhotoMap[`${parts[0][0].toLowerCase()}. ${last.toLowerCase()}`] = p.photoUrl;
        }
      }
    });
  } catch(e) {}

  const container = document.getElementById('wowySlots');
  if (!container || !_wowyPlayers.length) return;

  container.innerHTML = Array.from({length:5}, (_, i) => `
    <div>
      <div style="font-size:9px;color:var(--muted);margin-bottom:2px;text-align:center;">Player ${i+1}</div>
      <select id="wowySlot${i}" style="width:100%;font-size:10px;padding:2px 3px;border:1px solid var(--border);">
        <option value="">—</option>
        ${_wowyPlayers.map(p => `<option value="${esc(p.abbrev||p.player)}">${esc(p.player||p.abbrev)}</option>`).join('')}
      </select>
    </div>`).join('');
}

function getSelectedWowyPlayers() {
  return Array.from({length:5}, (_,i) => {
    const sel = document.getElementById(`wowySlot${i}`);
    return sel?.value || '';
  }).filter(Boolean);
}

function clearWowy() {
  for (let i=0;i<5;i++) {
    const sel = document.getElementById(`wowySlot${i}`);
    if (sel) sel.value = '';
  }
  (document.getElementById('wowyResults') || document.getElementById('wowyContent')).innerHTML = '';
  document.getElementById('wowyDiag').innerHTML = '';
}

function toggleWowyDiag() {
  const el = document.getElementById('wowyDiag');
  el.style.display = el.style.display === 'none' ? 'block' : 'none';
}

function showWowyDiag(selected, d, pbpBuckets) {
  const el = document.getElementById('wowyDiag');
  if (!el || el.style.display === 'none') return;
  const lines = [];
  lines.push(`mex_data has ${(d.wowy||[]).length} wowy entries, ${(d.combo_wowy||[]).length} combo groups`);
  lines.push(`Selected: ${selected.join(', ')}`);
  selected.forEach(abbrev => {
    const e = _wowyPlayers.find(p=>p.abbrev===abbrev||p.player===abbrev);
    if (!e) { lines.push(`  ${abbrev}: NOT FOUND in wowy`); return; }
    const w = e.with || {};
    lines.push(`  ${e.player} (${abbrev}):`);
    lines.push(`    with:    POSS=${w.POSS} NetRtg=${w.NetRtg} OFF_EFG=${w.OFF_TS_PCT} DEF_EFG=${w.DEF_TS_PCT}`);
    lines.push(`    without: POSS=${(e.without||{}).POSS} NetRtg=${(e.without||{}).NetRtg}`);
    lines.push(`    source: ${e.rating_source||'none'}`);
  });
  if (pbpBuckets) {
    lines.push(`PBP bucket: POSS=${pbpBuckets.POSS} OFF_EFG=${pbpBuckets.OFF_TS_PCT} DEF_EFG=${pbpBuckets.DEF_TS_PCT} OFF_TOV=${pbpBuckets.OFF_TOV_PCT} DEF_TOV=${pbpBuckets.DEF_TOV_PCT}`);
  } else {
    lines.push(`PBP bucket: none (using lineup combo fallback)`);
  }
  el.textContent = lines.join('\n');
}

async function runWowy() {
  const selected = getSelectedWowyPlayers();
  if (!selected.length) {
    (document.getElementById('wowyResults') || document.getElementById('wowyContent')).innerHTML = '<div style="color:var(--muted);font-size:11px;">Select at least one player.</div>';
    return;
  }

  const d  = await loadMexData();
  const ld = window._wowyLineupData;
  const container = (document.getElementById('wowyResults') || document.getElementById('wowyContent'));
  container.innerHTML = '<div style="color:var(--muted);font-size:11px;">Computingâ€¦</div>';

  function getPlayers(c) { return (c.GROUP_NAME||'').split(' - ').map(n=>n.trim()); }

  // Use 5-man for POSS (non-overlapping, accurate sample size)
  // Use duos for ratings (most complete coverage, consistent bias in differential)
  const fivemanCombos = ld?.fiveman || [];
  const ratingCombos  = [...(ld?.duos||[]), ...(ld?.trios||[]), ...(ld?.quads||[]), ...(ld?.fiveman||[])];

  // Available fields: E_OFF_RATING, E_DEF_RATING, E_NET_RATING (smoothed for small samples)
  // EFG_PCT, TM_TOV_PCT, OREB_PCT, DREB_PCT, TS_PCT
  // No OPP_ fields — Four Factors not fetched for lineups yet
  const API_KEYS = {
    OFF: 'E_OFF_RATING', DEF: 'E_DEF_RATING', NET: 'E_NET_RATING',
    'OFF TS%': 'EFG_PCT',    'OFF TOV%': 'TM_TOV_PCT', 'OFF ORB%': 'OREB_PCT',
    'DEF TS%': 'OPP_EFG_PCT','DEF TOV%': 'OPP_TOV_PCT','DEF ORB%': 'OPP_OREB_PCT',
  };
  // PBP four factor keys in mex_data wowy entries
  const PBP_KEYS = {
    'OFF TS%': 'OFF_TS_PCT', 'OFF TOV%': 'OFF_TOV_PCT', 'OFF ORB%': 'OFF_ORB_PCT',
    'DEF TS%': 'DEF_TS_PCT', 'DEF TOV%': 'DEF_TOV_PCT', 'DEF ORB%': 'DEF_ORB_PCT',
  };
  const LB  = new Set(['DEF','OFF TOV%','DEF TS%','DEF ORB%']);
  const PCT = new Set(['OFF TS%','OFF TOV%','OFF ORB%','DEF TS%','DEF TOV%','DEF ORB%']);

  if (!window._scWowyCache) window._scWowyCache = {};
  if (!window._scWowyCache.hasOwnProperty(SEASON)) {
    const scResp = await fetch(`data/shot_charts_${SEASON}.json?v=` + Date.now()).catch(() => null);
    window._scWowyCache[SEASON] = (scResp && scResp.ok) ? await scResp.json() : null;
  }
  const scData = window._scWowyCache[SEASON];

  if (scData && Array.isArray(scData.poss) && Array.isArray(scData.shots)) {
    const normNm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[.,'â€™\-]/g, ' ').split(/\s+/).filter(w => w && !/^(jr|sr|ii|iii|iv|v)$/.test(w)).join(' ');
    const scPlayers = Array.isArray(scData.players) ? scData.players : Object.values(scData.players || {});

    const selItems = selected.map(selKey => {
      const entry = _wowyPlayers.find(p => p.abbrev === selKey || p.player === selKey);
      const fullName = entry?.player || selKey;
      const cleanFull = normNm(fullName);
      const fPts = cleanFull.split(' ');
      const match = scPlayers.find(sp => {
        const cSp = normNm(sp.name);
        if (cSp === cleanFull) return true;
        const sPts = cSp.split(' ');
        if (fPts.length >= 2 && sPts.length >= 2 && fPts.at(0).at(0) === sPts.at(0).at(0) && fPts.at(-1) === sPts.at(-1)) return true;
        return fPts.length >= 1 && sPts.length >= 1 && fPts.at(-1) === sPts.at(-1);
      });
      const cleanLast = fullName.replace(/,\s*(jr|sr|ii|iii|iv|v)\.?$/i, '').split(/\s+/).filter(w => !/^(jr|sr|ii|iii|iv|v)\.?$/i.test(w)).pop() || fullName;
      return { key: selKey, fullName, cleanLast, pid: match ? Number(match.id) : null };
    });

    if (selItems.every(x => x.pid != null)) {
      const calcState = (mask) => {
        const matchOn = (onArr) => {
          const setOn = new Set((onArr || []).map(Number));
          for (let i = 0; i < selItems.length; i++) {
            const wantOn = Boolean((mask >> i) & 1);
            if (setOn.has(selItems.at(i).pid) !== wantOn) return false;
          }
          return true;
        };

        const sideStats = (side) => {
          const pArr = scData.poss.filter(x => x.side === side && matchOn(x.on));
          const sArr = scData.shots.filter(x => x.side === side && matchOn(x.on));
          const tArr = (scData.turnovers || new Array()).filter(x => x.side === side && matchOn(x.on));
          const fArr = (scData.fts || new Array()).filter(ft => ft.side === side && matchOn(ft.on));

          const nPoss = pArr.length;
          const shotPts = sArr.reduce((acc, s) => acc + (Number(s.made) === 1 ? (Number(s.val) || 2) : 0), 0);
          const ftPts = fArr.reduce((acc, ft) => acc + (Number(ft.made) === 1 ? 1 : 0), 0);
          const totPts = shotPts + ftPts;
          const rtg = nPoss ? (totPts / nPoss) * 100 : null;

          const fga = sArr.length;
          const fta = fArr.length;
          const fg3a = sArr.reduce((acc, s) => acc + (Number(s.val) === 3 ? 1 : 0), 0);
          const fg3m = sArr.reduce((acc, s) => acc + (Number(s.made) === 1 && Number(s.val) === 3 ? 1 : 0), 0);
          const fgm = sArr.reduce((acc, s) => acc + (Number(s.made) === 1 ? 1 : 0), 0);
          const tsDen = 2 * (fga + 0.44 * fta);
          const tsPct = tsDen > 0 ? (totPts / tsDen) : null;
          const fg3Pct = fg3a > 0 ? (fg3m / fg3a) : null;
          const tovPct = nPoss ? (tArr.length / nPoss) : null;

          const missedFga = fga - fgm;
          const missedFinalFt = fArr.filter(ft => Number(ft.made) === 0 && /1 of 1|2 of 2|3 of 3/.test(String(ft.sub || ''))).length;
          const rebOpps = missedFga + missedFinalFt;
          const orebs = pArr.reduce((acc, p) => acc + (Number(p.oreb) || 0), 0);
          const orbPct = rebOpps ? (side === 'off' ? (orebs / rebOpps) : (1 - orebs / rebOpps)) : null;

          return { nPoss, rtg, tsPct, fg3Pct, tovPct, orbPct };
        };

        const offS = sideStats('off');
        const defS = sideStats('def');
        const totPoss = Math.round((offS.nPoss + defS.nPoss) / 2);
        if (!totPoss) return null;
        return {
          POSS: totPoss, OffRtg: offS.rtg, DefRtg: defS.rtg,
          NetRtg: (offS.rtg != null && defS.rtg != null) ? (offS.rtg - defS.rtg) : null,
          OFF_TS_PCT: offS.tsPct, OFF_TOV_PCT: offS.tovPct, OFF_ORB_PCT: offS.orbPct,
          DEF_TS_PCT: defS.tsPct, DEF_TOV_PCT: defS.tovPct, DEF_ORB_PCT: defS.orbPct,
          OFF_3P_PCT: offS.fg3Pct, DEF_3P_PCT: defS.fg3Pct
        };
      };
      const lgMap = {
        OffRtg: 'OFF_RATING', DefRtg: 'DEF_RATING', NetRtg: 'NET_RATING',
        OFF_TS_PCT: 'TS_PCT', OFF_TOV_PCT: 'TM_TOV_PCT', OFF_ORB_PCT: 'OREB_PCT',
        DEF_TS_PCT: 'OPP_TS_PCT', DEF_TOV_PCT: 'OPP_TOV_PCT', DEF_ORB_PCT: 'DREB_PCT'
      };
      const lgAvg = {};
      if (cachedTeamStats?.slices?.all) {
        const tms = cachedTeamStats.slices.all;
        Object.entries(lgMap).forEach(([k, ak]) => {
          const vals = tms.map(t => t[ak]).filter(v => v != null);
          if (vals.length) lgAvg[k] = vals.reduce((a, b) => a + b, 0) / vals.length;
        });
      }
      if (lgAvg.OFF_TS_PCT == null && cachedTeamStats?.slices?.all) {
        const eVals = cachedTeamStats.slices.all.map(t => t.EFG_PCT).filter(v => v != null);
        if (eVals.length) lgAvg.OFF_TS_PCT = (eVals.reduce((a, b) => a + b, 0) / eVals.length) + 0.032;
      }
      if (lgAvg.DEF_TS_PCT == null && cachedTeamStats?.slices?.all) {
        const deVals = cachedTeamStats.slices.all.map(t => t.OPP_EFG_PCT).filter(v => v != null);
        if (deVals.length) lgAvg.DEF_TS_PCT = (deVals.reduce((a, b) => a + b, 0) / deVals.length) + 0.032;
      }

      const rowsData = new Array();
      const totalMasks = 1 << selItems.length;
      for (let m = totalMasks - 1; m >= 0; m--) {
        const st = calcState(m);
        if (st) rowsData.push({ mask: m, st });
      }
      if (selItems.length > 1) {
        rowsData.sort((a, b) => b.st.POSS - a.st.POSS);
      }

      const cols = new Array(
        { k: 'OffRtg', pct: false, lb: false }, { k: 'DefRtg', pct: false, lb: true }, { k: 'NetRtg', pct: false, lb: false },
        { k: 'OFF_TS_PCT', pct: true, lb: false }, { k: 'OFF_TOV_PCT', pct: true, lb: true }, { k: 'OFF_ORB_PCT', pct: true, lb: false },
        { k: 'DEF_TS_PCT', pct: true, lb: true }, { k: 'DEF_TOV_PCT', pct: true, lb: false }, { k: 'DEF_ORB_PCT', pct: true, lb: false }
      );

      window._lastWowyRender = { season: SEASON, selItems, rowsData, lgAvg, cols, exclLow: Boolean(window._excludeLowLev), scData, mexData: d };

      const rowsHtml = new Array();
      rowsData.forEach(({ mask: m, st }) => {
        const icons = selItems.map((item, idx) => {
          const isOn = Boolean((m >> idx) & 1);
          const url = _wowyPhotoMap[item.key] || _wowyPhotoMap[item.fullName.toLowerCase()] || _wowyPhotoMap[normNm(item.fullName)];
          const imgTag = url
            ? `<img src="${esc(url)}" referrerpolicy="no-referrer" style="width:42px;height:42px;border-radius:50%;object-fit:cover;object-position:top;border:2.5px solid ${isOn ? 'var(--blue)' : '#cbd5e1'};${isOn ? '' : 'filter:grayscale(1);opacity:0.45;'}">`
            : `<div style="width:42px;height:42px;border-radius:50%;background:#e2e8f0;border:2.5px solid ${isOn ? 'var(--blue)' : '#cbd5e1'};display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;color:#475569;">${isOn ? 'ON' : 'OFF'}</div>`;
          return `<div style="text-align:center;margin-right:7px;">
            <div style="position:relative;display:inline-block;">${imgTag}${isOn ? '' : '<div style="position:absolute;inset:0;border-radius:50%;background:rgba(15,23,42,.38);display:flex;align-items:center;justify-content:center;font-size:8px;font-weight:700;color:#fff;letter-spacing:0.3px;">OFF</div>'}</div>
            <div style="font-size:9.5px;font-weight:600;color:var(--text);margin-top:2px;">${esc(item.cleanLast)}</div>
          </div>`;
        }).join('');

        const valsHtml = cols.map(col => {
          const v = st[col.k];
          const disp = v == null ? '—' : (col.pct ? (v * 100).toFixed(1) + '%' : v.toFixed(1));
          const nc = col.k === 'NetRtg' ? (v >= 0 ? 'color:var(--green);' : 'color:var(--red);') : '';
          let subHtml = '';
          if (v != null && lgAvg[col.k] != null && col.k !== 'NetRtg') {
            const diff = col.pct ? (v - lgAvg[col.k]) * 100 : (v - lgAvg[col.k]);
            const better = col.lb ? diff < 0 : diff > 0;
            subHtml = `<div style="font-size:9px;font-weight:700;color:${better ? 'var(--green)' : 'var(--red)'};margin-top:1px;">${diff >= 0 ? '+' : ''}${diff.toFixed(1)}${col.pct ? '%' : ''}</div>`;
          }
          if (col.k === 'OffRtg' && st.OFF_3P_PCT != null) {
            subHtml += `<div style="font-size:8.5px;color:var(--muted);margin-top:2px;">${(st.OFF_3P_PCT * 100).toFixed(1)}%</div>`;
          } else if (col.k === 'DefRtg' && st.DEF_3P_PCT != null) {
            subHtml += `<div style="font-size:8.5px;color:var(--muted);margin-top:2px;">${(st.DEF_3P_PCT * 100).toFixed(1)}%</div>`;
          }
          return `<td style="padding:6px 7px;text-align:right;vertical-align:middle;"><div style="font-size:12.5px;font-weight:700;${nc}">${disp}</div>${subHtml}</td>`;
        }).join('');

        const possSub = `<div style="font-size:8.5px;color:var(--muted);margin-top:15px;">3P%:</div>`;
        rowsHtml.push(`<tr data-wowy-mask="${m}" onclick="if(window.openWowyProfileModal)openWowyProfileModal(${m})" title="Click for Lineup Support profile" style="cursor:pointer;border-bottom:1px solid var(--border);background:#fff;"><td style="padding:6px 4px;display:flex;align-items:center;">${icons}<button type="button" onclick="event.stopPropagation();if(window.openWowyProfileModal)openWowyProfileModal(${m});" title="Open Lineup Support & Shot Location profile" style="margin-left:6px;padding:3px 7px;font-family:Oswald,sans-serif;font-size:9.5px;font-weight:700;letter-spacing:0.4px;background:var(--blue);color:#fff;border:none;border-radius:4px;cursor:pointer;white-space:nowrap;">Profile ↗</button></td><td style="padding:6px 7px;text-align:right;font-weight:700;font-size:12px;vertical-align:middle;"><div>${st.POSS.toLocaleString()}</div>${possSub}</td>${valsHtml}</tr>`);
      });

      // Dedicated bottom ON - OFF summary row (All-ON minus All-OFF)
      const allOnRow = rowsData.find(r => r.mask === ((1 << selItems.length) - 1));
      const allOffRow = rowsData.find(r => r.mask === 0);
      if (allOnRow && allOffRow) {
        const onSt = allOnRow.st;
        const offSt = allOffRow.st;
        const diffCells = cols.map(col => {
          const vOn = onSt[col.k];
          const vOff = offSt[col.k];
          if (vOn == null || vOff == null) return '<td style="padding:8px;text-align:right;">—</td>';
          const diff = col.pct ? (vOn - vOff) * 100 : (vOn - vOff);
          const better = col.lb ? diff < 0 : diff > 0;
          const colCss = better ? 'var(--green)' : 'var(--red)';
          return `<td style="padding:8px;text-align:right;font-size:12.5px;font-weight:700;color:${colCss};">${diff >= 0 ? '+' : ''}${diff.toFixed(1)}${col.pct ? '%' : ''}</td>`;
        }).join('');

        rowsHtml.push(`<tr style="border-top:2px solid #000;background:rgba(0,0,0,0.025);">
          <td style="padding:8px 4px;font-family:'Oswald',sans-serif;font-size:11px;font-weight:700;color:var(--muted);letter-spacing:0.4px;">ON - OFF</td>
          <td style="padding:8px;text-align:right;font-size:10px;color:var(--muted);">diff</td>
          ${diffCells}
        </tr>`);
      }

      container.innerHTML = `<div style="font-size:10px;color:var(--muted);margin-bottom:4px;">Play-by-Play WOWY Splits · Sub-row: Delta vs. G League Avg · Bottom row: ON - OFF</div>
        <div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;">
          <thead><tr style="border-bottom:2px solid #000;font-family:'Oswald',sans-serif;font-size:10.5px;color:var(--muted);">
            <th style="text-align:left;padding:4px;">LINEUP</th><th style="text-align:right;padding:4px 8px;">POSS</th>
            <th style="text-align:right;padding:4px 8px;">OFF</th><th style="text-align:right;padding:4px 8px;">DEF</th><th style="text-align:right;padding:4px 8px;">NET</th>
            <th style="text-align:right;padding:4px 8px;">OFF TS%</th><th style="text-align:right;padding:4px 8px;">OFF TOV%</th><th style="text-align:right;padding:4px 8px;">OFF ORB%</th>
            <th style="text-align:right;padding:4px 8px;">DEF TS%</th><th style="text-align:right;padding:4px 8px;">DEF TOV%</th><th style="text-align:right;padding:4px 8px;">DEF ORB%</th>
          </tr></thead>
          <tbody>${rowsHtml.join('')}</tbody>
        </table></div>`;
      return;
    }
  }

  function statsFromCombos(fivemanFiltered, ratingFiltered, pbpBucket) {
    // POSS: prefer PBP rotation (exact), fall back to 5-man lineups
    const fivePoss = fivemanFiltered.reduce((s,c)=>s+(c.POSS||0),0);
    const poss = pbpBucket?.POSS ?? fivePoss;
    const rPoss = ratingFiltered.reduce((s,c)=>s+(c.POSS||0),0);
    if (!poss && !rPoss) return null;
    const basePoss = rPoss || poss;
    const out = { POSS: poss || null };
    Object.entries(API_KEYS).forEach(([key, apiKey]) => {
      // Ratings: prefer PBP if available
      if (pbpBucket) {
        if (key==='OFF' && pbpBucket.OffRtg != null)      { out[key] = pbpBucket.OffRtg; return; }
        if (key==='DEF' && pbpBucket.DefRtg != null)      { out[key] = pbpBucket.DefRtg; return; }
        if (key==='NET' && pbpBucket.NetRtg != null)      { out[key] = pbpBucket.NetRtg; return; }
        const pbpKey = PBP_KEYS[key];
        if (pbpKey && pbpBucket[pbpKey] != null)           { out[key] = pbpBucket[pbpKey]; return; }
      }
      // Fall back to lineup combo weighted avg
      out[key] = basePoss
        ? ratingFiltered.reduce((s,c)=>s+((c[apiKey]||0)*(c.POSS||0)),0)/basePoss
        : null;
    });
    return out;
  }

  // League averages
  const leagueAvgs = {};
  if (cachedTeamStats?.slices?.all) {
    Object.entries(API_KEYS).forEach(([key, apiKey]) => {
      if (key==='POSS') return;
      const vals = cachedTeamStats.slices.all.map(t=>t[apiKey]).filter(v=>v!=null);
      if (vals.length) leagueAvgs[key] = vals.reduce((a,b)=>a+b,0)/vals.length;
    });
  }

  function fmtStat(key, val) {
    if (val==null) return '—';
    if (key==='POSS') return Math.round(val).toLocaleString();
    return PCT.has(key) ? (val*100).toFixed(1) : val.toFixed(1);
  }
  function deltaCell(key, val) {
    const avg = leagueAvgs[key];
    if (val==null||avg==null) return '<div style="font-size:8px;color:#aaa;">—</div>';
    // Both val and avg are raw API decimals (e.g. 0.13 for 13%)
    // Scale both the same way before comparing
    const scale = PCT.has(key) ? 100 : 1;
    const diff = (val * scale) - (avg * scale);
    const better = LB.has(key) ? diff<0 : diff>0;
    const sign = diff>=0 ? '+' : '';
    return `<div style="font-size:8px;color:${better?'#E6A817':'#aaa'};">${sign}${diff.toFixed(1)}${PCT.has(key)?'%':''}</div>`;
  }

  // Player photo circle — large Databallr style with OFF overlay
  function playerCircle(abbrev, isOn) {
    const entry = _wowyPlayers.find(p=>p.abbrev===abbrev||p.player===abbrev);
    const name  = entry ? (entry.player||abbrev).split(' ').pop() : abbrev;
    const url   = _wowyPhotoMap[abbrev] || _wowyPhotoMap[(abbrev||'').toLowerCase()] || null;
    const photoEl = url
      ? `<img src="${esc(url)}" style="width:52px;height:52px;border-radius:50%;object-fit:cover;object-position:top;display:block;${!isOn?'filter:grayscale(1);opacity:0.45;':''}" onerror="this.src='';this.style.display='none'">`
      : `<div style="width:52px;height:52px;border-radius:50%;background:#ddd;display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:700;color:#888;${!isOn?'opacity:0.4;':''}">${esc(name[0]||'?')}</div>`;
    const offBadge = !isOn
      ? `<div style="position:absolute;inset:0;border-radius:50%;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;font-family:'Oswald',sans-serif;font-size:11px;font-weight:700;color:#fff;letter-spacing:.05em;">OFF</div>`
      : '';
    const ring = isOn ? `border:2px solid var(--blue);` : `border:2px solid #ccc;`;
    return `<div style="text-align:center;min-width:60px;">
      <div style="position:relative;display:inline-block;border-radius:50%;${ring}">${photoEl}${offBadge}</div>
      <div style="font-size:9px;font-weight:700;margin-top:3px;color:${isOn?'var(--text)':'var(--muted)'};">${esc(name)}</div>
    </div>`;
  }

  // Generate all 2^N combinations
  const N = selected.length;
  const combos = [];
  for (let mask=(1<<N)-1; mask>=0; mask--) {
    const onSet  = selected.filter((_,i)=>  (mask>>(i))&1);
    const offSet = selected.filter((_,i)=>!((mask>>(i))&1));
    const filterFn = c => {
      const ps=getPlayers(c);
      return onSet.every(a=>ps.includes(a)) && offSet.every(a=>!ps.includes(a));
    };
    // For 1 player: use their PBP wowy bucket
    // For 2 players: use pre-computed duo combo PBP stats
    let pbpBucket = null;
    if (selected.length === 1) {
      const abbrev = selected[0];
      const wowyE  = _wowyPlayers.find(p=>p.abbrev===abbrev||p.player===abbrev);
      pbpBucket = onSet.length===1 ? wowyE?.with : wowyE?.without;
    } else if (selected.length >= 2) {
      const comboWowy = d.combo_wowy || [];
      const selNames = selected.map(a => {
        const e = _wowyPlayers.find(p=>p.abbrev===a||p.player===a);
        return e?.player || a;
      });
      const selSet = new Set(selNames);

      if (selected.length === 2) {
        // Exact duo lookup from pre-computed combo_wowy
        const comboEntry = comboWowy.find(c => {
          const ps = c.players || [];
          return ps.length === 2 && ps.every(n => selSet.has(n));
        });
        if (comboEntry) {
          const key = (comboEntry.players || []).map(n => {
            const abbrev = selected[selNames.indexOf(n)];
            return onSet.includes(abbrev) ? '1' : '0';
          }).join('');
          pbpBucket = comboEntry.combos?.[key] || null;
        }
      } else {
        // 3+ players: use individual PBP data for the player with least POSS in this bucket
        // as the best single-player approximation of the intersection
        const bucketKey = onSet.length === selected.length ? 'with' : 'without';
        const entries = selNames.map(n => _wowyPlayers.find(p=>p.player===n)).filter(Boolean);
        if (entries.length === selected.length) {
          // Use the entry with fewest POSS (tightest constraint)
          const minimal = entries.reduce((a,b) =>
            (a[bucketKey]?.POSS||0) < (b[bucketKey]?.POSS||0) ? a : b
          );
          pbpBucket = minimal[bucketKey] || null;
        }
      }
    }
    const stats = statsFromCombos(fivemanCombos.filter(filterFn), ratingCombos.filter(filterFn), pbpBucket);
    if (mask === (1<<N)-1) showWowyDiag(selected, d, pbpBucket); // show diag for all-on row
    const comboObj = {}; selected.forEach((_,i)=>{ comboObj[selected[i]]=!!((mask>>i)&1); });
    combos.push({ comboObj, stats, isAll: mask===(1<<N)-1, isNone: mask===0 });
  }

  // Stat columns config
  const COLS = [
    { key:'POSS',    label:'POSS' },
    { key:'OFF',     label:'OFF'  },
    { key:'DEF',     label:'DEF'  },
    { key:'NET',     label:'NET'  },
    null,
    { key:'OFF TS%', label:'OFF TS%' },
    { key:'OFF TOV%', label:'OFF TOV%' },
    { key:'OFF ORB%', label:'OFF ORB%' },
    null,
    { key:'DEF TS%', label:'DEF TS%' },
    { key:'DEF TOV%', label:'DEF TOV%' },
    { key:'DEF ORB%', label:'DEF ORB%' },
  ];

  const colHdrs = COLS.map(c => c
    ? `<th style="font-size:9px;color:var(--muted);padding:4px 6px;text-align:right;white-space:nowrap;border-bottom:2px solid #000;">${c.label}</th>`
    : `<th style="width:8px;border-bottom:2px solid #000;"></th>`
  ).join('');

  const rows = combos.map(({comboObj, stats, isAll, isNone}) => {
    const photos = selected.map(a=>playerCircle(a, comboObj[a])).join('');
    const bg = isAll ? 'background:#f4f8ff;' : isNone ? 'background:#fafafa;' : '';

    const cells = COLS.map(c => {
      if (!c) return `<td style="border-left:1px solid var(--border);"></td>`;
      const val = stats?.[c.key] ?? null;
      let mainStyle = '';
      if (c.key==='NET') mainStyle = val!=null ? (val>=0?'color:var(--green);font-weight:700;':'color:var(--red);font-weight:700;') : '';
      else if (c.key==='OFF'||c.key==='DEF') mainStyle = 'font-weight:700;';
      return `<td style="padding:4px 6px;text-align:right;vertical-align:top;">
        <div style="font-size:11px;${mainStyle}">${fmtStat(c.key,val)}</div>
        ${c.key!=='POSS'?deltaCell(c.key,val):''}
      </td>`;
    }).join('');

    return `<tr style="border-bottom:1px solid var(--border);${bg}">
      <td style="padding:8px 6px;">
        <div style="display:flex;gap:6px;align-items:flex-end;">${photos}</div>
      </td>
      ${cells}
    </tr>`;
  }).join('');

  container.innerHTML = `
    <div style="font-size:9px;color:var(--muted);margin-bottom:6px;">Lineup combo weighted avg Â· Î” vs. league avg</div>
    <div style="overflow-x:auto;">
      <table style="border-collapse:collapse;width:100%;">
        <thead><tr>
          <th style="border-bottom:2px solid #000;padding:4px 6px;text-align:left;font-size:9px;color:var(--muted);">LINEUP</th>
          ${colHdrs}
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

async function renderWowyInit() {
  try {
    const [d, ld] = await Promise.all([
      loadMexData(),
      fetch(LINEUP_DATA_PATH() + '?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
    ]);
    window._wowyLineupData = ld;

    const sel = document.getElementById('wowyPlayerSelect');
    if (sel.options.length === 1) {
      // Use players from mex_data (full names) with abbrev lookup from playerXref
      const xref = ld?.playerXref || {};
      // Build abbrev -> full name map from xref
      const abbrevToFull = Object.fromEntries(
        Object.entries(xref).filter(([,v]) => v).map(([abbrev, info]) => [abbrev, info.name || abbrev])
      );
      // Fall back: collect all abbrevs from duo GROUP_NAME if not in xref
      const abbrevs = new Set(Object.keys(abbrevToFull));
      (ld?.duos || []).forEach(c => {
        (c.GROUP_NAME || '').split(' - ').forEach(n => { if(n.trim()) abbrevs.add(n.trim()); });
      });
      [...abbrevs].sort((a, b) => {
        const na = abbrevToFull[a] || a;
        const nb = abbrevToFull[b] || b;
        return na.localeCompare(nb);
      }).forEach(abbrev => {
        const opt = document.createElement('option');
        opt.value = abbrev;
        opt.textContent = abbrevToFull[abbrev] || abbrev;
        sel.appendChild(opt);
      });
    }
    (document.getElementById('wowyResults') || document.getElementById('wowyContent')).innerHTML =
      '<div style="color:var(--muted);font-size:12px;">Select a player above.</div>';
  } catch(e) {
    (document.getElementById('wowyResults') || document.getElementById('wowyContent')).innerHTML =
      `<div style="color:var(--red);font-size:12px;">Could not load WOWY data: ${esc(e.message)}</div>`;
  }
}

async function renderWowy(abbrev) {
  if (!abbrev) abbrev = document.getElementById('wowyPlayerSelect')?.value || '';
  const container = (document.getElementById('wowyResults') || document.getElementById('wowyContent'));
  if (!abbrev) { container.innerHTML = '<div style="color:var(--muted);font-size:12px;">Select a player above.</div>'; return; }

  const ld = window._wowyLineupData;
  if (!ld) { container.innerHTML = '<div style="color:var(--muted);font-size:12px;">Loadingâ€¦</div>'; return; }

  const xref = ld.playerXref || {};
  const playerInfo = xref[abbrev] || {};
  const playerName = playerInfo.name || abbrev;
  const photoUrl = playerInfo.photoUrl || null;

  const d = await loadMexData();

  // Use the pre-computed wowy array from mex_data (built by fetch script)
  const wowyEntry = (d.wowy || []).find(p =>
    p.abbrev === abbrev || p.player === abbrev || p.player === playerName
  );

  const STATS = [
    { key: 'OffRtg',  label: 'OFF',      pct: false, lowerBetter: false },
    { key: 'DefRtg',  label: 'DEF',      pct: false, lowerBetter: true  },
    { key: 'NetRtg',  label: 'NET',      pct: false, lowerBetter: false },
    { key: 'eFG%',    label: 'eFG%',     pct: true,  lowerBetter: false },
    { key: 'TOV%',    label: 'TOV%',     pct: true,  lowerBetter: true  },
    { key: 'OREB%',   label: 'OREB%',    pct: true,  lowerBetter: false },
    { key: 'OppeFG%', label: 'Opp eFG%', pct: true,  lowerBetter: true  },
  ];

  // League averages from team_stats.json all slice
  const leagueAvgMap = { OffRtg:'OFF_RATING', DefRtg:'DEF_RATING', NetRtg:'NET_RATING',
                         'eFG%':'EFG_PCT', 'TOV%':'TM_TOV_PCT', 'OREB%':'OREB_PCT', 'OppeFG%':'OPP_EFG_PCT' };
  const leagueAvgs = {};
  if (cachedTeamStats?.slices?.all) {
    const teams = cachedTeamStats.slices.all;
    STATS.forEach(s => {
      const apiKey = leagueAvgMap[s.key];
      if (!apiKey) return;
      const vals = teams.map(t => t[apiKey]).filter(v => v != null);
      if (vals.length) leagueAvgs[s.key] = vals.reduce((a,b) => a+b, 0) / vals.length * (s.pct ? 100 : 1);
    });
  }

  let onRow  = wowyEntry ? { ...wowyEntry.with,    MIN: wowyEntry.with?.POSS,    _isPoss: true } : null;
  let offRow = wowyEntry ? { ...wowyEntry.without,  MIN: wowyEntry.without?.POSS, _isPoss: true } : null;
  const dataSource = wowyEntry
    ? (wowyEntry.rating_source === '5man' ? '5-man lineup data (exact)' : 'duo lineup weighted avg')
    : null;

  if (!onRow || !offRow) {
    container.innerHTML = `<div style="color:var(--muted);font-size:12px;">
      No WOWY data for ${esc(playerName)}. Re-run fetch_lineup_data.py to update mex_data.json.
    </div>`;
    return;
  }

  function fmt(key, val, pct) {
    if (val == null) return '—';
    return pct ? (val * 100).toFixed(1) + '%' : val.toFixed(1);
  }

  function delta(key, val, pct, lb) {
    const avg = leagueAvgs[key];
    if (val == null || avg == null) return '';
    // val is raw (0-1 for pct), avg is already scaled (* 100 in leagueAvgs)
    const scaledVal = pct ? val * 100 : val;
    const diff = scaledVal - avg;
    const better = lb ? diff < 0 : diff > 0;
    const sign = diff >= 0 ? '+' : '';
    const dispDiff = diff.toFixed(1) + (pct ? '%' : '');
    return `<div style="font-size:9px;color:${better?'#E6A817':'#888'};margin-top:1px;">${sign}${dispDiff}</div>`;
  }

  function photoHtml(active) {
    const img = photoUrl
      ? `<img src="${esc(photoUrl)}" referrerpolicy="no-referrer" style="width:48px;height:48px;border-radius:50%;object-fit:cover;object-position:top;${active?'':'filter:grayscale(1);opacity:0.5;'}">`
      : `<div style="width:48px;height:48px;border-radius:50%;background:#ddd;display:flex;align-items:center;justify-content:center;font-size:10px;color:#888;">${active?'ON':'OFF'}</div>`;
    return `<div style="text-align:center;margin-right:10px;">
      <div style="position:relative;display:inline-block;">
        ${img}
        ${active ? '' : '<div style="position:absolute;inset:0;border-radius:50%;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font-size:9px;font-weight:700;color:#fff;">OFF</div>'}
      </div>
      <div style="font-size:10px;color:var(--muted);margin-top:2px;">${esc(playerName.split(' ').pop())}</div>
    </div>`;
  }

  function buildRow(row, active) {
    const vol = row.MIN != null ? Number(row.MIN).toFixed(0) : '—';
    const volLabel = row._isPoss ? 'poss' : 'min';
    return `<tr style="border-bottom:1px solid var(--border);">
      <td style="padding:8px 4px 8px 0;">${photoHtml(active)}</td>
      <td style="padding:4px 8px;text-align:right;font-size:11px;">
        <div style="font-weight:700;">${vol}</div>
        <div style="font-size:9px;color:var(--muted);">${volLabel}</div>
      </td>
      ${STATS.map(s => {
        const val = row[s.key];
        const netC = s.key === 'NetRtg' ? (val >= 0 ? 'color:var(--green);' : 'color:var(--red);') : '';
        const dispVal = val == null ? '—' : (s.pct ? (val * 100).toFixed(1) + '%' : val.toFixed(1));
        return `<td style="padding:4px 8px;text-align:right;">
          <div style="font-size:12px;font-weight:600;${netC}">${dispVal}</div>
          ${delta(s.key, val, s.pct, s.lowerBetter)}
        </td>`;
      }).join('')}
    </tr>`;
  }

  function buildDiffRow() {
    return `<tr style="border-top:2px solid #000;">
      <td style="padding:6px 4px;font-size:11px;font-weight:700;color:var(--muted);">ON - OFF</td>
      <td></td>
      ${STATS.map(s => {
        const on  = onRow[s.key];
        const off = offRow[s.key];
        if (on == null || off == null) return `<td style="text-align:right;font-size:11px;">—</td>`;
        const diff = on - off;
        const better = s.lowerBetter ? diff < 0 : diff > 0;
        const sign = diff >= 0 ? '+' : '';
        const disp = s.pct ? (diff * 100).toFixed(1) + '%' : diff.toFixed(1);
        return `<td style="text-align:right;padding:4px 8px;">
          <span style="font-size:12px;font-weight:700;color:${better?'#E6A817':'#888'};">${sign}${disp}</span>
        </td>`;
      }).join('')}
    </tr>`;
  }

  const colHeaders = `<tr style="border-bottom:1px solid var(--border);">
    <th style="text-align:left;font-size:10px;color:var(--muted);padding:4px 4px 6px;">LINEUP</th>
    <th style="text-align:right;font-size:10px;color:var(--muted);padding:4px 8px 6px;">POSS</th>
    ${STATS.map(s => `<th style="text-align:right;font-size:10px;color:var(--muted);padding:4px 8px 6px;white-space:nowrap;">${s.label}</th>`).join('')}
  </tr>`;

  container.innerHTML = `
    <div style="font-size:10px;color:var(--muted);margin-bottom:8px;">
      Source: ${esc(dataSource)} Â· subscripts vs. league average
    </div>
    <div style="overflow-x:auto;">
      <table style="width:100%;border-collapse:collapse;">
        <thead>${colHeaders}</thead>
        <tbody>
          ${buildRow(onRow,  true)}
          ${buildRow(offRow, false)}
          ${buildDiffRow()}
        </tbody>
      </table>
    </div>`;
}

function buildWowyMiniTable(rows) {
  if (!rows.length) return '<div style="color:var(--muted);font-size:11px;">No combinations.</div>';
  const cols = ['lineup','POSS','NetRtg','OffRtg','DefRtg','TS%','TOV%','OREB%'];
  return `<table style="width:100%;border-collapse:collapse;font-size:11px;">
    <thead><tr>${cols.map(c=>`<th style="background:var(--surface);padding:3px 8px;border-bottom:1px solid var(--border);text-align:${c==='lineup'?'left':'right'};color:var(--muted);">${c}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(r=>`<tr>${cols.map(c=>{
      const v=r[c];
      const disp = v==null?'—':typeof v==='number'?v.toFixed(1):v;
      const color = c==='NetRtg'?(Number(v)>=0?'var(--green)':'var(--red)'):'';
      return `<td style="padding:2px 8px;border-bottom:1px solid var(--border);text-align:${c==='lineup'?'left':'right'};${color?'color:'+color+';font-weight:700;':''}">${disp}</td>`;
    }).join('')}</tr>`).join('')}</tbody>
  </table>`;
}

function renderLabContent(data, minMins) {
  window._lastLabData = data;
  const inner = document.getElementById('lineupLabInner');
  // Render full sortable tables for each group size with the given min-minutes filter
  const tiers = [
    { key: 'duos',    n: 2, label: 'Duos' },
    { key: 'trios',   n: 3, label: 'Trios' },
    { key: 'quads',   n: 4, label: 'Quads' },
    { key: 'fiveman', n: 5, label: '5-Man Units' },
  ];
  inner.innerHTML = tiers.map(t => {
    const rows = (data[t.key] || []).filter(c => getPoss(c) >= minMins).sort((a, b) => b.NET_RATING - a.NET_RATING);
    if (!rows.length) return `<div style="margin-bottom:14px;"><div style="font-weight:700;margin-bottom:4px;">${t.label}</div><div style="color:var(--muted);font-size:11px;">No combinations meet the minutes threshold.</div></div>`;
    return `<div style="margin-bottom:18px;">
      <div style="font-weight:700;font-size:14px;margin-bottom:6px;">${t.label} (${rows.length} combinations, ${minMins}+ min)</div>
      <div style="overflow-x:auto;">${buildFullTable(rows, 0)}</div>
    </div>`;
  }).join('');
}

let MIN_MINUTES = 25; // user-controlled via slider, shared across all tiers

function esc(s) {
  const d = document.createElement('div');
  d.textContent = String(s ?? '');
  return d.innerHTML;
}

function ordinal(n) {
  const s = ['th','st','nd','rd'], v = n % 100;
  return n + (s[(v-20)%10] || s[v] || s[0]);
}

function fmt(v, dp=1) {
  if (v == null) return '—';
  return (v >= 0 ? '+' : '') + Number(v).toFixed(dp);
}

// Person silhouette SVG (fallback when no photo)
function personSvg(size=22) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="#111">
    <circle cx="12" cy="7.5" r="4.5"/>
    <path d="M3.5 21c0-4.7 3.8-8.5 8.5-8.5s8.5 3.8 8.5 8.5"/>
  </svg>`;
}

// Photo or silhouette for a single player, optionally linked to their profile
function playerIcon(abbrevName, size=22, linkToProfile=false) {
  const photo = photoForLineupName(abbrevName);
  const id = idForLineupName(abbrevName);
  const imgHtml = photo
    ? `<img src="${esc(photo)}" alt="${esc(abbrevName)}"
        style="width:${size}px;height:${size}px;border-radius:50%;object-fit:cover;object-position:top;"
        onerror="this.style.display='none'">`
    : personSvg(size);
  if (linkToProfile && id) {
    return `<a href="player.html?id=${esc(id)}" title="${esc(abbrevName)}" onclick="event.stopPropagation()">${imgHtml}</a>`;
  }
  return imgHtml;
}

// Group icons using real player names from the combo, each linking to their profile
function groupIcons(names, size=22) {
  if (!names || !names.length) {
    return `<div class="lc-icons">${Array(2).fill(personSvg(size)).join('')}</div>`;
  }
  return `<div class="lc-icons">${names.map(n => playerIcon(n, size, true)).join('')}</div>`;
}

function rotationPersonSvg(size=28) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="#111">
    <circle cx="12" cy="7.5" r="4.5"/>
    <path d="M3.5 21c0-4.7 3.8-8.5 8.5-8.5s8.5 3.8 8.5 8.5"/>
  </svg>`;
}

function buildRotationPlayer(name, mins) {
  const icon = name && name !== '—'
    ? playerIcon(name, 32)
    : rotationPersonSvg(32);
  return `<div class="rot-player">
    ${icon}
    <span class="rot-player-mins">${mins}</span>
    <span class="rot-player-name">${esc(name)}</span>
  </div>`;
}

function buildLivePbpLineups(scLive, exclLow) {
  if (!scLive || !Array.isArray(scLive.poss) || !Array.isArray(scLive.players)) return null;
  const idToName = {};
  scLive.players.forEach(p => { if (p && p.id != null) idToName[Number(p.id)] = p.name || String(p.id); });

  const tiers = { duos: {}, trios: {}, quads: {}, fiveman: {} };
  const tierKeys = new Array(null, null, 'duos', 'trios', 'quads', 'fiveman');

  function combosOf(arr, k) {
    const res = new Array();
    const n = arr.length;
    if (k === 2) {
      for (let i = 0; i < n - 1; i++)
        for (let j = i + 1; j < n; j++) res.push(new Array(arr.at(i), arr.at(j)));
    } else if (k === 3) {
      for (let i = 0; i < n - 2; i++)
        for (let j = i + 1; j < n - 1; j++)
          for (let l = j + 1; l < n; l++) res.push(new Array(arr.at(i), arr.at(j), arr.at(l)));
    } else if (k === 4) {
      for (let i = 0; i < n - 3; i++)
        for (let j = i + 1; j < n - 2; j++)
          for (let l = j + 1; l < n - 1; l++)
            for (let m = l + 1; m < n; m++) res.push(new Array(arr.at(i), arr.at(j), arr.at(l), arr.at(m)));
    } else if (k === 5 && n >= 5) {
      res.push(arr.slice(0, 5));
    }
    return res;
  }

  function getBucket(tName, ids) {
    const key = ids.join('-');
    let b = tiers[tName][key];
    if (!b) {
      b = {
        GROUP_ID: key,
        GROUP_NAME: ids.map(id => idToName[id] || String(id)).join(' - '),
        offPoss: 0, defPoss: 0, offPts: 0, defPts: 0,
        fga: 0, fgm: 0, fg3a: 0, fg3m: 0, fta: 0, ast: 0, tov: 0,
        gids: new Set()
      };
      tiers[tName][key] = b;
    }
    return b;
  }

  const dropLow = !!exclLow;
  (scLive.poss || new Array()).forEach(p => {
    if (dropLow && p.lowLev) return;
    const on = (p.on || new Array()).map(Number).filter(Boolean).sort((a, b) => a - b);
    if (on.length < 2) return;
    for (let k = 2; k <= Math.min(5, on.length); k++) {
      const tName = tierKeys.at(k);
      combosOf(on, k).forEach(sub => {
        const b = getBucket(tName, sub);
        if (p.gid) b.gids.add(p.gid);
        if (p.side === 'off') { b.offPoss += 1; b.offPts += Number(p.pts || 0); }
        else if (p.side === 'def') { b.defPoss += 1; b.defPts += Number(p.pts || 0); }
      });
    }
  });

  (scLive.shots || new Array()).forEach(s => {
    if (s.side !== 'off' || (dropLow && s.lowLev)) return;
    const on = (s.on || new Array()).map(Number).filter(Boolean).sort((a, b) => a - b);
    if (on.length < 2) return;
    const is3 = Number(s.val) === 3 ? 1 : 0;
    const isMade = Number(s.made) ? 1 : 0;
    const isAst = (isMade && Number(s.astd)) ? 1 : 0;
    for (let k = 2; k <= Math.min(5, on.length); k++) {
      const tName = tierKeys.at(k);
      combosOf(on, k).forEach(sub => {
        const b = getBucket(tName, sub);
        b.fga += 1; b.fgm += isMade; b.fg3a += is3; b.fg3m += (isMade && is3 ? 1 : 0); b.ast += isAst;
      });
    }
  });

  (scLive.fts || new Array()).forEach(f => {
    if (f.side !== 'off' || (dropLow && f.lowLev)) return;
    const on = (f.on || new Array()).map(Number).filter(Boolean).sort((a, b) => a - b);
    if (on.length < 2) return;
    for (let k = 2; k <= Math.min(5, on.length); k++) {
      const tName = tierKeys.at(k);
      combosOf(on, k).forEach(sub => { getBucket(tName, sub).fta += 1; });
    }
  });

  (scLive.turnovers || new Array()).forEach(t => {
    if (t.side !== 'off' || (dropLow && t.lowLev)) return;
    const on = (t.on || new Array()).map(Number).filter(Boolean).sort((a, b) => a - b);
    if (on.length < 2) return;
    for (let k = 2; k <= Math.min(5, on.length); k++) {
      const tName = tierKeys.at(k);
      combosOf(on, k).forEach(sub => { getBucket(tName, sub).tov += 1; });
    }
  });

  const out = {};
  new Array('duos', 'trios', 'quads', 'fiveman').forEach(tName => {
    out[tName] = Object.values(tiers[tName]).map(b => {
      const poss = b.offPoss || b.defPoss || 0;
      const ortg = b.offPoss > 0 ? (b.offPts / b.offPoss) * 100 : 0;
      const drtg = b.defPoss > 0 ? (b.defPts / b.defPoss) * 100 : 0;
      const efg = b.fga > 0 ? (b.fgm + 0.5 * b.fg3m) / b.fga : 0;
      const tsDen = 2 * (b.fga + 0.44 * b.fta);
      const ts = tsDen > 0 ? b.offPts / tsDen : 0;
      return {
        GROUP_ID: b.GROUP_ID,
        GROUP_NAME: b.GROUP_NAME,
        GP: b.gids.size,
        MIN: poss,
        POSS: poss,
        OFF_RATING: ortg,
        DEF_RATING: drtg,
        NET_RATING: ortg - drtg,
        AST_TO: b.tov > 0 ? b.ast / b.tov : b.ast,
        FG3A_RATE: b.fga > 0 ? b.fg3a / b.fga : 0,
        FTA_RATE: b.fga > 0 ? b.fta / b.fga : 0,
        EFG_PCT: efg,
        TS_PCT: ts,
        TM_TOV_PCT: (b.fga + 0.44 * b.fta + b.tov) > 0 ? b.tov / (b.fga + 0.44 * b.fta + b.tov) : 0
      };
    }).filter(r => r.POSS > 0);
  });
  return out;
}

function buildLineupCard(combo, n) {
  const names = combo.GROUP_NAME.split(' - ').map(p => p.trim());
  const lastNames = names.map(p => {
    const pts = p.split(' ');
    return pts.length > 1 ? pts.slice(1).join(' ') : pts.at(0);
  });
  const poss = Math.round(getPoss(combo));
  const net = Number(combo.NET_RATING || 0);
  const netStr = (net >= 0 ? '+' : '') + net.toFixed(1) + ' net rating';
  const ortg = Math.round(Number(combo.OFF_RATING || 0));
  const drtg = Math.round(Number(combo.DEF_RATING || 0));
  const ato = Number(combo.AST_TO || 0).toFixed(2);
  const p3ar = Math.round(Number(combo.FG3A_RATE || 0) * 100) + ' 3PAr';
  const ftr = Math.round(Number(combo.FTA_RATE || 0) * 100) + ' FTr';
  const iconSize = n <= 2 ? 46 : n === 3 ? 33 : n === 4 ? 26 : 21;
  const szn = (typeof SEASON !== 'undefined' && SEASON) ? SEASON : '2026-27';
  const href = 'shotcharts.html?season=' + encodeURIComponent(szn) + '&on=' + encodeURIComponent(names.join(','));

  return new Array(
    LT + 'div class="duo-showcase-card" onclick="window.location.href=\'' + href + '\'"' + GT,
    '  ' + LT + 'div style="display:flex;justify-content:center;"' + GT + groupIcons(names, iconSize) + LT + '/div' + GT,
    '  ' + LT + 'div class="duo-showcase-names"' + GT + lastNames.map(ln => LT + 'span' + GT + esc(ln) + LT + '/span' + GT).join('') + LT + '/div' + GT,
    '  ' + LT + 'div class="duo-showcase-line"' + GT + poss + ' Possessions' + LT + '/div' + GT,
    '  ' + LT + 'div class="duo-showcase-line"' + GT + netStr + LT + '/div' + GT,
    '  ' + LT + 'div class="duo-showcase-line"' + GT + ortg + ' ortg/' + drtg + ' drtg' + LT + '/div' + GT,
    '  ' + LT + 'div class="duo-showcase-sub"' + GT + ato + ' a:to/' + p3ar + '/' + ftr + LT + '/div' + GT,
    LT + '/div' + GT
  ).join(String.fromCharCode(10));
}

async function renderLineupContent(data) {
  window._lastLineupData = data;
  const container = document.getElementById('lineupContent');
  if (!container) return;

  const szn = (typeof SEASON !== 'undefined' && SEASON) ? SEASON : '2026-27';
  const dropLow = (typeof inseasonExclLow !== 'undefined') ? !!inseasonExclLow : false;
  const cacheKey = szn + '_' + (dropLow ? 'nolow' : 'all');

  let liveSource = data;
  try {
    if (!window._pbpLineupCache) window._pbpLineupCache = {};
    if (!window._pbpLineupCache[cacheKey]) {
      const scResp = await fetch('data/shot_charts_' + szn + '.json?v=' + Date.now());
      if (scResp.ok) {
        const scJson = await scResp.json();
        const built = buildLivePbpLineups(scJson, dropLow);
        if (built && (built.duos || new Array()).length > 0) {
          window._pbpLineupCache[cacheKey] = built;
        }
      }
    }
    if (window._pbpLineupCache[cacheKey]) {
      liveSource = window._pbpLineupCache[cacheKey];
    }
  } catch (e) {}

  let activeKeys = window._activeRosterKeys || null;
  if (!activeKeys) {
    try {
      const idx = await loadBap();
      const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, '').trim();
      const keys = new Set();
      (idx || new Array()).forEach(p => {
        if (!p || !p.onRoster || !p.name) return;
        const full = norm(p.name);
        keys.add(full);
        const pts = full.split(' ');
        if (pts.length >= 2) {
          keys.add(pts.at(0).at(0) + ' ' + pts.slice(1).join(' '));
          keys.add(pts.at(0).at(0) + ' ' + pts.at(-1));
        }
      });
      if (keys.size > 0) {
        activeKeys = keys;
        window._activeRosterKeys = keys;
      }
    } catch (e) {}
  }

  const tierSel = document.getElementById('lineupTierSelect');
  const sortSel = document.getElementById('lineupSortSelect');
  const tierKey = tierSel ? tierSel.value : 'duos';
  const sortKey = sortSel ? sortSel.value : 'poss';

  const tierMap = {
    duos:    { n: 2, label: 'Duos',  id: 'tbl-duo' },
    trios:   { n: 3, label: 'Trios', id: 'tbl-trio' },
    quads:   { n: 4, label: 'Quads', id: 'tbl-quad' },
    fiveman: { n: 5, label: '5-Man', id: 'tbl-five' },
  };
  const cfg = tierMap[tierKey] || tierMap.duos;
  const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, '').trim();

  let rawArr = Array.from(liveSource[tierKey] || new Array());
  if (activeKeys && activeKeys.size > 0) {
    rawArr = rawArr.filter(c => {
      const members = (c.GROUP_NAME || '').split(' - ').map(m => normName(m));
      return members.length > 0 && members.every(m => {
if (activeKeys.has(m)) return true;
const pts = m.split(' ');
return pts.length >= 2 && activeKeys.has(pts.at(0).at(0) + ' ' + pts.slice(1).join(' '));
});
});
}
const sorters = {
poss: (a, b) => getPoss(b) - getPoss(a),
net:  (a, b) => (b.NET_RATING || 0) - (a.NET_RATING || 0),
ortg: (a, b) => (b.OFF_RATING || 0) - (a.OFF_RATING || 0),
drtg: (a, b) => (a.DEF_RATING || 0) - (b.DEF_RATING || 0),
efg:  (a, b) => (b.EFG_PCT || 0) - (a.EFG_PCT || 0),
ts:   (a, b) => (b.TS_PCT || b.EFG_PCT || 0) - (a.TS_PCT || a.EFG_PCT || 0),
};
rawArr.sort(sorters[sortKey] || sorters.poss);
const pageSize = 4;
const maxPage = Math.max(0, Math.ceil(rawArr.length / pageSize) - 1);
window._lineupPage = Math.min(maxPage, Math.max(0, window._lineupPage || 0));
const curPage = window._lineupPage;
const start = curPage * pageSize;
const pageItems = rawArr.slice(start, start + pageSize);
const cardsHtml = pageItems.map(c => buildLineupCard(c, cfg.n)).join('');
const tableHtml = buildFullTable(rawArr, 0);
const prevCls = curPage <= 0 ? 'duo-prev-arrow disabled' : 'duo-prev-arrow';
const nextCls = curPage >= maxPage ? 'duo-next-arrow disabled' : 'duo-next-arrow';
container.innerHTML = new Array(
LT + 'div class="duo-carousel-wrap"' + GT,
'  ' + LT + 'div class="' + prevCls + '" title="Previous 4" onclick="window._lineupPage=Math.max(0,(window._lineupPage||0)-1);renderLineupContent(window._lastLineupData)"' + GT + LT + '/div' + GT,
'  ' + LT + 'div class="duo-showcase-grid"' + GT + cardsHtml + LT + '/div' + GT,
'  ' + LT + 'div class="' + nextCls + '" title="Next 4" onclick="window._lineupPage=Math.min(' + maxPage + ',(window._lineupPage||0)+1);renderLineupContent(window._lastLineupData)"' + GT + LT + '/div' + GT,
LT + '/div' + GT,
    '<div class="see-all-row" onclick="toggleTable(this.nextElementSibling.id)">See All...</div>',
LT + 'div class="full-table-wrap" id="' + cfg.id + '"' + GT + tableHtml + LT + '/div' + GT
).join(String.fromCharCode(10));
}
function buildTier(tierName, bestCombos, worstCombos, n, allCombos, minMins, tierId) {
  const n_cards = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--lineup-cards-per-row')) || 5;
  const bestCards = bestCombos.slice(0, n_cards).map(c => buildLineupCard(c, n)).join('');
  const worstCards = worstCombos.slice(0, n_cards).map(c => buildLineupCard(c, n)).join('');
  const tableHtml = buildFullTable(allCombos, minMins);
  return `<div class="lineup-tier">
    <div class="lineup-tier-cols">
      <div class="lineup-half">
        <div class="lineup-half-title best">${esc('best ' + tierName)}</div>
        <div class="lineup-cards-row">${bestCards}</div>
      </div>
      <div class="lineup-half">
        <div class="lineup-half-title worst">${esc('worst ' + tierName)}</div>
        <div class="lineup-cards-row">${worstCards}</div>
<div class="see-all-row" onclick="toggleTable(this.nextElementSibling.id)">See All...</div>
      </div>
    </div>
    <div class="full-table-wrap" id="${tierId}">${tableHtml}</div>
  </div>`;
}

function buildFullTable(combos, minMins) {
  const rows = combos.filter(c => getPoss(c) >= minMins).sort((a, b) => b.NET_RATING - a.NET_RATING);
  if (!rows.length) return '<div style="color:var(--muted);padding:6px;font-size:11px;">No combinations meet the minutes threshold.</div>';
  return `<table>
    <thead><tr><th>Lineup</th><th>Poss</th><th>GP</th><th>Net</th><th>OFF</th><th>DEF</th><th>EFG%</th><th>TOV%</th></tr></thead>
    <tbody>${rows.map(c => `<tr>
      <td>${esc(c.GROUP_NAME)}</td>
      <td>${Math.round(getPoss(c))}</td>
      <td>${c.GP}</td>
      <td style="color:${c.NET_RATING >= 0 ? 'var(--green)' : 'var(--red)'};font-weight:700;">${fmt(c.NET_RATING)}</td>
      <td>${(c.OFF_RATING||0).toFixed(1)}</td>
      <td>${(c.DEF_RATING||0).toFixed(1)}</td>
      <td>${((c.EFG_PCT||0)*100).toFixed(1)}</td>
      <td>${((c.TM_TOV_PCT||0)*100).toFixed(1)}</td>
    </tr>`).join('')}</tbody>
  </table>`;
}

function toggleTable(id) {
  document.getElementById(id).classList.toggle('open');
}

function openLineupLab(combo) {
  const modal = document.getElementById('lineupLabModal');
  const inner = document.getElementById('lineupLabInner');
  const players = combo.GROUP_NAME.split(' - ');
  inner.innerHTML = `
    <div style="font-size:14px;font-weight:700;margin-bottom:10px;color:var(--text);">${esc(combo.GROUP_NAME)}</div>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:8px;margin-bottom:12px;">
      ${[
        ['Net Rating', fmt(combo.NET_RATING)],
        ['Off Rating', (combo.OFF_RATING||0).toFixed(1)],
        ['Def Rating', (combo.DEF_RATING||0).toFixed(1)],
        ['Minutes', Math.round(combo.MIN)],
        ['GP', combo.GP],
        ['W-L', `${combo.W}-${combo.L}`],
        ['EFG%', ((combo.EFG_PCT||0)*100).toFixed(1)],
        ['TOV%', ((combo.TM_TOV_PCT||0)*100).toFixed(1)],
        ['OREB%', ((combo.OREB_PCT||0)*100).toFixed(1)],
        ['DREB%', ((combo.DREB_PCT||0)*100).toFixed(1)],
        ['AST/TO', (combo.AST_TO||0).toFixed(2)],
        ['PIE', (combo.PIE||0).toFixed(3)],
      ].map(([label, val]) => `<div style="background:var(--bg);padding:8px;border:1px solid var(--border);">
        <span style="color:var(--muted);font-size:10px;display:block;">${label}</span>
        <span style="font-weight:700;font-size:16px;color:var(--text);">${val}</span>
      </div>`).join('')}
    </div>`;
  modal.style.display = 'flex';
}

async function renderLineupContent(data) {
  window._lastLineupData = data;
  const container = document.getElementById('lineupContent');
  if (!container) return;

  // Build active roster lookup from players_index.json (onRoster === true)
  let activeKeys = window._activeRosterKeys || null;
  if (!activeKeys) {
    try {
      const idx = await loadBap();
      const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, '').trim();
      const keys = new Set();
      (idx || []).forEach(p => {
        if (!p || !p.onRoster || !p.name) return;
        const full = norm(p.name);
        keys.add(full);
        const pts = full.split(' ');
        if (pts.length >= 2) {
          keys.add(pts[0][0] + ' ' + pts.slice(1).join(' '));
          keys.add(pts[0][0] + ' ' + pts[pts.length - 1]);
        }
      });
      if (keys.size > 0) {
        activeKeys = keys;
        window._activeRosterKeys = keys;
      }
    } catch (e) {}
  }

  const tierSel = document.getElementById('lineupTierSelect');
  const sortSel = document.getElementById('lineupSortSelect');
  const tierKey = tierSel ? tierSel.value : 'duos';
  const sortKey = sortSel ? sortSel.value : 'poss';

  const tierMap = {
    duos:    { n: 2, label: 'Duos',  id: 'tbl-duo' },
    trios:   { n: 3, label: 'Trios', id: 'tbl-trio' },
    quads:   { n: 4, label: 'Quads', id: 'tbl-quad' },
    fiveman: { n: 5, label: '5-Man', id: 'tbl-five' },
  };
  const cfg = tierMap[tierKey] || tierMap.duos;
  const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, '').trim();

  let rawArr = [...(data[tierKey] || [])];
  if (activeKeys && activeKeys.size > 0) {
    rawArr = rawArr.filter(c => {
      const members = (c.GROUP_NAME || '').split(' - ').map(m => normName(m));
      return members.length > 0 && members.every(m => {
        if (activeKeys.has(m)) return true;
        const pts = m.split(' ');
        return pts.length >= 2 && activeKeys.has(pts[0][0] + ' ' + pts.slice(1).join(' '));
      });
    });
  }

  const sorters = {
    poss: (a, b) => getPoss(b) - getPoss(a),
    net:  (a, b) => (b.NET_RATING || 0) - (a.NET_RATING || 0),
    ortg: (a, b) => (b.OFF_RATING || 0) - (a.OFF_RATING || 0),
    drtg: (a, b) => (a.DEF_RATING || 0) - (b.DEF_RATING || 0),
    efg:  (a, b) => (b.EFG_PCT || 0) - (a.EFG_PCT || 0),
    ts:   (a, b) => (b.TS_PCT || b.EFG_PCT || 0) - (a.TS_PCT || a.EFG_PCT || 0),
  };
  rawArr.sort(sorters[sortKey] || sorters.poss);

  const pageSize = 4;
  const maxPage = Math.max(0, Math.ceil(rawArr.length / pageSize) - 1);
  window._lineupPage = Math.min(maxPage, Math.max(0, window._lineupPage || 0));
  const curPage = window._lineupPage;
  const start = curPage * pageSize;
  const pageItems = rawArr.slice(start, start + pageSize);

  const cardsHtml = pageItems.map(c => buildLineupCard(c, cfg.n)).join('');
  const tableHtml = buildFullTable(rawArr, 0);
  const prevCls = curPage <= 0 ? 'duo-prev-arrow disabled' : 'duo-prev-arrow';
  const nextCls = curPage >= maxPage ? 'duo-next-arrow disabled' : 'duo-next-arrow';

  container.innerHTML = [
    '<div class="duo-carousel-wrap">',
    '  <div class="' + prevCls + '" title="Previous 4" onclick="window._lineupPage=Math.max(0,(window._lineupPage||0)-1);renderLineupContent(window._lastLineupData)"></div>',
    '  <div class="duo-showcase-grid">' + cardsHtml + '</div>',
    '  <div class="' + nextCls + '" title="Next 4" onclick="window._lineupPage=Math.min(' + maxPage + ',(window._lineupPage||0)+1);renderLineupContent(window._lastLineupData)"></div>',
    '</div>',
    '<div class="see-all-row" style="margin-top:6px;" data-t="'+cfg.id+'" onclick="toggleTable(this.dataset.t)">See All '+cfg.label+'...</div>',
    '<div class="full-table-wrap" id="' + cfg.id + '">' + tableHtml + '</div>'
  ].join(String.fromCharCode(10));
}



function toggleNoteForm() {
  const f = document.getElementById('noteForm');
  if (!f) return;
  const open = f.style.display === 'none' || !f.style.display;
  f.style.display = open ? 'block' : 'none';
  if (open) document.getElementById('noteText')?.focus();
}

function submitStaffNote() {
  const bodyEl = document.getElementById('noteText');
  const authEl = document.getElementById('noteAuthor');
  const plyEl  = document.getElementById('notePlayer');
  const body = (bodyEl?.value || '').trim();
  if (!body) return;
  const author = (authEl?.value || '').trim() || 'Staff';
  const playerName = (plyEl?.value || '').trim();
  const slug = playerName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  let local = new Array();
  try { local = JSON.parse(localStorage.getItem('capitanes_staff_notes') || '[]'); } catch (e) {}
  local.unshift({
    playerId: slug || '',
    playerName: playerName || '',
    playerUrl: slug ? ('player.html?id=' + slug) : '',
    author,
    body,
    createdAt: new Date().toISOString(),
    _local: true
  });
  try { localStorage.setItem('capitanes_staff_notes', JSON.stringify(local)); } catch (e) {}
  if (bodyEl) bodyEl.value = '';
  if (plyEl) plyEl.value = '';
  const f = document.getElementById('noteForm');
  if (f) f.style.display = 'none';
  loadStaffNotes();
}

async function loadStaffNotes() {
  const feed = document.getElementById('staffFeed');
  if (!feed) return;
  let base = new Array();
  let idx = new Array();
  try {
    const [resp, idxResp] = await Promise.all([
      fetch(STAFF_PATH + '?v=' + Date.now()),
      fetch('data/players_index.json?v=' + Date.now()).catch(() => null)
    ]);
    if (resp.ok) {
      const notes = await resp.json();
      base = Array.isArray(notes) ? notes : (notes.comments || new Array());
    }
    if (idxResp && idxResp.ok) {
      idx = await idxResp.json();
    }
  } catch (e) {}

  const idToName = {};
  const dl = document.getElementById('notePlayerList');
  if (dl && !dl.options.length && Array.isArray(idx)) {
    idx.slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))).forEach(p => {
      if (!p?.name) return;
      const opt = document.createElement('option');
      opt.value = p.name;
      dl.appendChild(opt);
    });
  }
  (Array.isArray(idx) ? idx : new Array()).forEach(p => {
    if (p?.id != null && p?.name) idToName[String(p.id).toLowerCase()] = p.name;
  });

  const resolvePlayer = (n) => {
    if (n.playerName) return n.playerName;
    const pid = String(n.playerId || '').trim();
    if (!pid) return '';
    if (idToName[pid.toLowerCase()]) return idToName[pid.toLowerCase()];
    return pid.split('-').map(w => w ? (w.charAt(0).toUpperCase() + w.slice(1)) : '').join(' ');
  };

  let local = new Array();
  try { local = JSON.parse(localStorage.getItem('capitanes_staff_notes') || '[]'); } catch (e) {}
  const list = new Array(...local, ...base);
  if (!list.length) {
    feed.innerHTML = '<div style="color:var(--muted);font-size:11px;padding:4px 0;">No recent notes. Click + New Note to add one.</div>';
    return;
  }
  feed.innerHTML = list.slice(0, 19).map(n => {
    const pName = resolvePlayer(n);
    const pUrl = n.playerUrl || (n.playerId ? ('player.html?id=' + encodeURIComponent(n.playerId)) : '');
    const playerTag = pName
      ? (pUrl
          ? `<a href="${esc(pUrl)}" onclick="event.stopPropagation()" style="font-family:'Oswald',sans-serif;font-weight:700;font-size:11px;color:var(--blue);text-decoration:none;margin-right:5px;">${esc(pName)}</a>`
          : `<span style="font-family:'Oswald',sans-serif;font-weight:700;font-size:11px;color:var(--blue);margin-right:5px;">${esc(pName)}</span>`)
      : '';
    const full = n.body || '';
    const flat = full.replace(/\s+/g, ' ').trim();
    const excerpt = flat.slice(0, 115) + (flat.length > 115 ? '…' : '');
    const date = n.createdAt ? new Date(n.createdAt).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric' }) : '';
    const meta = `<span class="staff-feed-meta"> — ${esc(n.author || '')}${date ? ' · ' + date : ''}</span>`;
    return `<div class="staff-feed-row" onclick="this.classList.toggle('expanded')">
      <span class="staff-feed-excerpt">${playerTag}${esc(excerpt)}${meta}</span>
      <span class="staff-feed-full" style="white-space:pre-line;">${playerTag}${esc(full)}${meta}</span>
    </div>`;
  }).join('');
}

// Rotation placeholder — 10 silhouettes with XX Minutes
async function buildRotationPlaceholders() {
  const r1 = document.getElementById('rotationRow1');
  const r2 = document.getElementById('rotationRow2');
  if (!r1 || !r2) return;

  // Load real rotation from mex_data players sorted by minutes
  // Cross-reference with players_index for photos
  try {
    const [d, idx, ld] = await Promise.all([
      loadMexData(),
      loadBap().catch(() => []),
      (window._wowyLineupData
        ? Promise.resolve(window._wowyLineupData)
        : fetch(LINEUP_DATA_PATH() + '?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null)),
    ]);

    const players = (d.players || [])
      .filter(p => (p.MIN || 0) > 0)
      .sort((a, b) => (b.MIN || 0) - (a.MIN || 0))
      .slice(0, 10);

    const normKey = (s) => String(s || '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/[.,'â€™\-]/g, ' ')
      .split(/\s+/).filter(w => w && !/^(jr|sr|ii|iii|iv|v)$/.test(w)).join(' ');

    const photoMap = {};
    const registerPhoto = (nameStr, url) => {
      if (!nameStr || !url) return;
      const low = String(nameStr).trim().toLowerCase();
      const clean = normKey(nameStr);
      if (!photoMap[low]) photoMap[low] = url;
      if (clean && !photoMap[clean]) photoMap[clean] = url;
      const pts = clean.split(' ');
      if (pts.length >= 2) {
        const firstLast = `${pts.at(0)} ${pts.at(-1)}`;
        const initLast = `${pts.at(0).at(0)}. ${pts.at(-1)}`;
        if (!photoMap[firstLast]) photoMap[firstLast] = url;
        if (!photoMap[initLast]) photoMap[initLast] = url;
      }
    };

    // 1. Primary source: Lineup Data playerXref (exact same images as Lineup Data section)
    Object.entries(ld?.playerXref || {}).forEach(([abbrev, info]) => {
      if (info?.photoUrl) {
        registerPhoto(abbrev, info.photoUrl);
        if (info.name) registerPhoto(info.name, info.photoUrl);
      }
    });

    // 2. Fallback source: players_index
    (idx || []).forEach(p => {
      if (p.name && p.photoUrl) registerPhoto(p.name, p.photoUrl);
    });
    // Also try nameLookup from mex_data
    const nameLookup = d.nameLookup || {};

    if (players.length > 0) {
      function rotCard(p) {
        const fullName = p.Player || p.PLAYER_NAME || '';
        // Try nameLookup for display name, then split
        const displayName = nameLookup[fullName] || fullName;
        const parts = displayName.split(' ');
        const shortName = parts.length > 1
          ? `${parts[0][0]}. ${parts[parts.length - 1]}`
          : (parts[0] || '');
        const mins = p.MIN != null ? Number(p.MIN).toFixed(0) + ' Min' : 'XX Min';
        const cleanDisp = normKey(displayName);
        const dPts = cleanDisp.split(' ');
        const flDisp = dPts.length >= 2 ? `${dPts.at(0)} ${dPts.at(-1)}` : cleanDisp;
        const photoUrl = photoMap[fullName.toLowerCase()]
          || photoMap[displayName.toLowerCase()]
          || photoMap[shortName.toLowerCase()]
          || photoMap[normKey(fullName)]
          || photoMap[cleanDisp]
          || photoMap[flDisp];
        const photo = photoUrl
          ? `<img src="${esc(photoUrl)}" style="width:36px;height:36px;border-radius:50%;object-fit:cover;object-position:top;display:block;margin:0 auto 1px;" onerror="this.style.display='none';this.nextElementSibling.style.display='block'"><svg width="36" height="36" viewBox="0 0 36 36" style="display:none;margin:0 auto 1px;"><circle cx="18" cy="13" r="8" fill="#999"/><ellipse cx="18" cy="32" rx="13" ry="9" fill="#999"/></svg>`
          : `<svg width="36" height="36" viewBox="0 0 36 36" style="display:block;margin:0 auto 1px;"><circle cx="18" cy="13" r="8" fill="#999"/><ellipse cx="18" cy="32" rx="13" ry="9" fill="#999"/></svg>`;
        return `<div class="rot-player">${photo}<span class="rot-player-mins">${mins}</span><span class="rot-player-name">${esc(shortName)}</span></div>`;
      }
      r1.innerHTML = players.slice(0, 4).map(rotCard).join('');
      r2.innerHTML = players.slice(5, 10).map(rotCard).join('');
      return;
    }
  } catch(e) {}

  // Fallback placeholders
  for (let i = 0; i < 5; i++) r1.innerHTML += buildRotationPlayer('—', 'XX Min');
  for (let i = 0; i < 5; i++) r2.innerHTML += buildRotationPlayer('—', 'XX Min');
}



async function initWowySlots() {
  const d  = await loadMexData();
  // Load lineup data for playerXref photos
  if (!window._wowyLineupData) {
    window._wowyLineupData = await fetch(LINEUP_DATA_PATH() + '?v=' + Date.now())
      .then(r => r.ok ? r.json() : null).catch(() => null);
  }
  const ld = window._wowyLineupData;
  _wowyPlayers = (d.wowy || []).sort((a,b) => (a.player||'').localeCompare(b.player||''));

  // Build photo map: abbrev -> photoUrl from playerXref, then players_index
  const xref = ld?.playerXref || {};
  Object.entries(xref).forEach(([abbrev, info]) => {
    if (info?.photoUrl) _wowyPhotoMap[abbrev] = info.photoUrl;
    if (info?.name && info?.photoUrl) _wowyPhotoMap[info.name.toLowerCase()] = info.photoUrl;
  });
  // Also pull from players_index (already loaded via loadBap)
  try {
    const idx = await loadBap();
    (idx || []).forEach(p => {
      if (p.photoUrl) {
        if (p.name) { _wowyPhotoMap[p.name.toLowerCase()] = p.photoUrl; _wowyPhotoMap[p.name.toLowerCase().replace(/[.,'â€™\-]/g, ' ').split(/\s+/).filter(w => w && !/^(jr|sr|ii|iii|iv|v)$/.test(w)).join(' ')] = p.photoUrl; }
        // Build abbrev key
        const parts = (p.name||'').split(/\s+/);
        const SFXS = new Set(['jr','sr','ii','iii','iv','v']);
        if (parts.length >= 2) {
          const last = parts.filter(w => !SFXS.has(w.toLowerCase())).pop();
          if (last) _wowyPhotoMap[`${parts[0][0].toLowerCase()}. ${last.toLowerCase()}`] = p.photoUrl;
        }
      }
    });
  } catch(e) {}

  const container = document.getElementById('wowySlots');
  if (!container || !_wowyPlayers.length) return;

  container.innerHTML = Array.from({length:5}, (_, i) => `
    <div>
      <div style="font-size:9px;color:var(--muted);margin-bottom:2px;text-align:center;">Player ${i+1}</div>
      <select id="wowySlot${i}" style="width:100%;font-size:10px;padding:2px 3px;border:1px solid var(--border);">
        <option value="">—</option>
        ${_wowyPlayers.map(p => `<option value="${esc(p.abbrev||p.player)}">${esc(p.player||p.abbrev)}</option>`).join('')}
      </select>
    </div>`).join('');
}

function getSelectedWowyPlayers() {
  return Array.from({length:5}, (_,i) => {
    const sel = document.getElementById(`wowySlot${i}`);
    return sel?.value || '';
  }).filter(Boolean);
}

function clearWowy() {
  for (let i=0;i<5;i++) {
    const sel = document.getElementById(`wowySlot${i}`);
    if (sel) sel.value = '';
  }
  (document.getElementById('wowyResults') || document.getElementById('wowyContent')).innerHTML = '';
  document.getElementById('wowyDiag').innerHTML = '';
}

function toggleWowyDiag() {
  const el = document.getElementById('wowyDiag');
  el.style.display = el.style.display === 'none' ? 'block' : 'none';
}

function showWowyDiag(selected, d, pbpBuckets) {
  const el = document.getElementById('wowyDiag');
  if (!el || el.style.display === 'none') return;
  const lines = [];
  lines.push(`mex_data has ${(d.wowy||[]).length} wowy entries, ${(d.combo_wowy||[]).length} combo groups`);
  lines.push(`Selected: ${selected.join(', ')}`);
  selected.forEach(abbrev => {
    const e = _wowyPlayers.find(p=>p.abbrev===abbrev||p.player===abbrev);
    if (!e) { lines.push(`  ${abbrev}: NOT FOUND in wowy`); return; }
    const w = e.with || {};
    lines.push(`  ${e.player} (${abbrev}):`);
    lines.push(`    with:    POSS=${w.POSS} NetRtg=${w.NetRtg} OFF_EFG=${w.OFF_TS_PCT} DEF_EFG=${w.DEF_TS_PCT}`);
    lines.push(`    without: POSS=${(e.without||{}).POSS} NetRtg=${(e.without||{}).NetRtg}`);
    lines.push(`    source: ${e.rating_source||'none'}`);
  });
  if (pbpBuckets) {
    lines.push(`PBP bucket: POSS=${pbpBuckets.POSS} OFF_EFG=${pbpBuckets.OFF_TS_PCT} DEF_EFG=${pbpBuckets.DEF_TS_PCT} OFF_TOV=${pbpBuckets.OFF_TOV_PCT} DEF_TOV=${pbpBuckets.DEF_TOV_PCT}`);
  } else {
    lines.push(`PBP bucket: none (using lineup combo fallback)`);
  }
  el.textContent = lines.join('\n');
}

async function runWowy() {
  const selected = getSelectedWowyPlayers();
  if (!selected.length) {
    (document.getElementById('wowyResults') || document.getElementById('wowyContent')).innerHTML = '<div style="color:var(--muted);font-size:11px;">Select at least one player.</div>';
    return;
  }

  const d  = await loadMexData();
  const ld = window._wowyLineupData;
  const container = (document.getElementById('wowyResults') || document.getElementById('wowyContent'));
  container.innerHTML = '<div style="color:var(--muted);font-size:11px;">Computingâ€¦</div>';

  function getPlayers(c) { return (c.GROUP_NAME||'').split(' - ').map(n=>n.trim()); }

  // Use 5-man for POSS (non-overlapping, accurate sample size)
  // Use duos for ratings (most complete coverage, consistent bias in differential)
  const fivemanCombos = ld?.fiveman || [];
  const ratingCombos  = [...(ld?.duos||[]), ...(ld?.trios||[]), ...(ld?.quads||[]), ...(ld?.fiveman||[])];

  // Available fields: E_OFF_RATING, E_DEF_RATING, E_NET_RATING (smoothed for small samples)
  // EFG_PCT, TM_TOV_PCT, OREB_PCT, DREB_PCT, TS_PCT
  // No OPP_ fields — Four Factors not fetched for lineups yet
  const API_KEYS = {
    OFF: 'E_OFF_RATING', DEF: 'E_DEF_RATING', NET: 'E_NET_RATING',
    'OFF TS%': 'EFG_PCT',    'OFF TOV%': 'TM_TOV_PCT', 'OFF ORB%': 'OREB_PCT',
    'DEF TS%': 'OPP_EFG_PCT','DEF TOV%': 'OPP_TOV_PCT','DEF ORB%': 'OPP_OREB_PCT',
  };
  // PBP four factor keys in mex_data wowy entries
  const PBP_KEYS = {
    'OFF TS%': 'OFF_TS_PCT', 'OFF TOV%': 'OFF_TOV_PCT', 'OFF ORB%': 'OFF_ORB_PCT',
    'DEF TS%': 'DEF_TS_PCT', 'DEF TOV%': 'DEF_TOV_PCT', 'DEF ORB%': 'DEF_ORB_PCT',
  };
  const LB  = new Set(['DEF','OFF TOV%','DEF TS%','DEF ORB%']);
  const PCT = new Set(['OFF TS%','OFF TOV%','OFF ORB%','DEF TS%','DEF TOV%','DEF ORB%']);

  if (!window._scWowyCache) window._scWowyCache = {};
  if (!window._scWowyCache.hasOwnProperty(SEASON)) {
    const scResp = await fetch(`data/shot_charts_${SEASON}.json?v=` + Date.now()).catch(() => null);
    window._scWowyCache[SEASON] = (scResp && scResp.ok) ? await scResp.json() : null;
  }
  const scData = window._scWowyCache[SEASON];

  if (scData && Array.isArray(scData.poss) && Array.isArray(scData.shots)) {
    const normNm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[.,'â€™\-]/g, ' ').split(/\s+/).filter(w => w && !/^(jr|sr|ii|iii|iv|v)$/.test(w)).join(' ');
    const scPlayers = Array.isArray(scData.players) ? scData.players : Object.values(scData.players || {});

    const selItems = selected.map(selKey => {
      const entry = _wowyPlayers.find(p => p.abbrev === selKey || p.player === selKey);
      const fullName = entry?.player || selKey;
      const cleanFull = normNm(fullName);
      const fPts = cleanFull.split(' ');
      const match = scPlayers.find(sp => {
        const cSp = normNm(sp.name);
        if (cSp === cleanFull) return true;
        const sPts = cSp.split(' ');
        return fPts.length >= 2 && sPts.length >= 2 && fPts.at(0).at(0) === sPts.at(0).at(0) && fPts.at(-1) === sPts.at(-1);
      });
      const cleanLast = fullName.replace(/,\s*(jr|sr|ii|iii|iv|v)\.?$/i, '').split(/\s+/).filter(w => !/^(jr|sr|ii|iii|iv|v)\.?$/i.test(w)).pop() || fullName;
      return { key: selKey, fullName, cleanLast, pid: match ? Number(match.id) : null };
    });

    if (selItems.every(x => x.pid != null)) {
      const calcState = (mask) => {
        const matchOn = (onArr) => {
          const setOn = new Set((onArr || []).map(Number));
          for (let i = 0; i < selItems.length; i++) {
            const wantOn = Boolean((mask >> i) & 1);
            if (setOn.has(selItems.at(i).pid) !== wantOn) return false;
          }
          return true;
        };

        const sideStats = (side) => {
          const pArr = scData.poss.filter(x => x.side === side && matchOn(x.on));
          const sArr = scData.shots.filter(x => x.side === side && matchOn(x.on));
          const tArr = (scData.turnovers || []).filter(x => x.side === side && matchOn(x.on));
          const fArr = (scData.fts || []).filter(x => x.side === side && matchOn(x.on));

          const nPoss = pArr.length;
          const shotPts = sArr.reduce((acc, s) => acc + (Number(s.made) === 1 ? (Number(s.val) || 2) : 0), 0);
          const ftPts = fArr.reduce((acc, ft) => acc + (Number(ft.made) === 1 ? 1 : 0), 0);
          const rtg = nPoss ? ((shotPts + ftPts) / nPoss) * 100 : null;

          const fga = sArr.length;
          const fgm = sArr.reduce((acc, s) => acc + (Number(s.made) === 1 ? 1 : 0), 0);
          const fg3m = sArr.reduce((acc, s) => acc + (Number(s.made) === 1 && Number(s.val) === 3 ? 1 : 0), 0);
          const efg = fga ? ((fgm + 0.5 * fg3m) / fga) : null;
          const tovPct = nPoss ? (tArr.length / nPoss) : null;

          const missedFga = fga - fgm;
          const missedFinalFt = fArr.filter(ft => Number(ft.made) === 0 && /1 of 1|2 of 2|3 of 3/.test(String(ft.sub || ''))).length;
          const rebOpps = missedFga + missedFinalFt;
          const orebs = pArr.reduce((acc, p) => acc + (Number(p.oreb) || 0), 0);
          const orbPct = rebOpps ? (side === 'off' ? (orebs / rebOpps) : (1 - orebs / rebOpps)) : null;

          return { nPoss, rtg, efg, tovPct, orbPct };
        };

        const offS = sideStats('off');
        const defS = sideStats('def');
        const totPoss = Math.round((offS.nPoss + defS.nPoss) / 2);
        if (!totPoss) return null;
        return {
          POSS: totPoss, OffRtg: offS.rtg, DefRtg: defS.rtg,
          NetRtg: (offS.rtg != null && defS.rtg != null) ? (offS.rtg - defS.rtg) : null,
          OFF_TS_PCT: offS.efg, OFF_TOV_PCT: offS.tovPct, OFF_ORB_PCT: offS.orbPct,
          DEF_TS_PCT: defS.efg, DEF_TOV_PCT: defS.tovPct, DEF_ORB_PCT: defS.orbPct,
        };
      };
      const lgMap = {
        OffRtg: 'OFF_RATING', DefRtg: 'DEF_RATING', NetRtg: 'NET_RATING',
        OFF_TS_PCT: 'EFG_PCT', OFF_TOV_PCT: 'TM_TOV_PCT', OFF_ORB_PCT: 'OREB_PCT',
        DEF_TS_PCT: 'OPP_EFG_PCT', DEF_TOV_PCT: 'OPP_TOV_PCT', DEF_ORB_PCT: 'DREB_PCT'
      };
      const lgAvg = {};
      if (cachedTeamStats?.slices?.all) {
        const tms = cachedTeamStats.slices.all;
        Object.entries(lgMap).forEach(([k, ak]) => {
          const vals = tms.map(t => t[ak]).filter(v => v != null);
          if (vals.length) lgAvg[k] = vals.reduce((a, b) => a + b, 0) / vals.length;
        });
      }

      const rowsData = new Array();
      const totalMasks = 1 << selItems.length;
      for (let m = totalMasks - 1; m >= 0; m--) {
        const st = calcState(m);
        if (st) rowsData.push({ mask: m, st });
      }

      const cols = [
        { k: 'OffRtg', pct: false, lb: false }, { k: 'DefRtg', pct: false, lb: true }, { k: 'NetRtg', pct: false, lb: false },
        { k: 'OFF_TS_PCT', pct: true, lb: false }, { k: 'OFF_TOV_PCT', pct: true, lb: true }, { k: 'OFF_ORB_PCT', pct: true, lb: false },
        { k: 'DEF_TS_PCT', pct: true, lb: true }, { k: 'DEF_TOV_PCT', pct: true, lb: false }, { k: 'DEF_ORB_PCT', pct: true, lb: false },
      ];

      const rowsHtml = new Array();
      rowsData.forEach(({ mask: m, st }) => {
        const icons = selItems.map((item, idx) => {
          const isOn = Boolean((m >> idx) & 1);
          const url = _wowyPhotoMap[item.key] || _wowyPhotoMap[item.fullName.toLowerCase()] || _wowyPhotoMap[normNm(item.fullName)];
          const imgTag = url
            ? `<img src="${esc(url)}" referrerpolicy="no-referrer" style="width:44px;height:44px;border-radius:50%;object-fit:cover;object-position:top;border:2px solid ${isOn ? 'var(--blue)' : '#ccc'};${isOn ? '' : 'filter:grayscale(1);opacity:0.45;'}">`
            : `<div style="width:44px;height:44px;border-radius:50%;background:#ddd;border:2px solid ${isOn ? 'var(--blue)' : '#ccc'};display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;color:#666;">${isOn ? 'ON' : 'OFF'}</div>`;
          return `<div style="text-align:center;margin-right:8px;">
            <div style="position:relative;display:inline-block;">${imgTag}${isOn ? '' : '<div style="position:absolute;inset:0;border-radius:50%;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font-size:8px;font-weight:700;color:#fff;">OFF</div>'}</div>
            <div style="font-size:9.5px;color:var(--muted);margin-top:2px;">${esc(item.cleanLast)}</div>
          </div>`;
        }).join('');

        const valsHtml = cols.map(col => {
          const v = st[col.k];
          const disp = v == null ? '—' : (col.pct ? (v * 100).toFixed(1) + '%' : v.toFixed(1));
          const nc = col.k === 'NetRtg' ? (v >= 0 ? 'color:var(--green);' : 'color:var(--red);') : '';
          let subHtml = '';
          if (v != null && lgAvg[col.k] != null && col.k !== 'NetRtg') {
            const diff = col.pct ? (v - lgAvg[col.k]) * 100 : (v - lgAvg[col.k]);
            const better = col.lb ? diff < 0 : diff > 0;
            subHtml = `<div style="font-size:9.5px;font-weight:600;color:${better ? 'var(--green)' : 'var(--red)'};margin-top:1px;">${diff >= 0 ? '+' : ''}${diff.toFixed(1)}${col.pct ? '%' : ''}</div>`;
          }
          return `<td style="padding:7px 8px;text-align:right;vertical-align:middle;"><div style="font-size:12.5px;font-weight:700;${nc}">${disp}</div>${subHtml}</td>`;
        }).join('');

        rowsHtml.push(`<tr style="border-bottom:1px solid var(--border);"><td style="padding:6px 4px;display:flex;align-items:center;">${icons}<button type="button" onclick="event.stopPropagation();if(window.openWowyProfileModal)openWowyProfileModal(${m});" title="Open Lineup Support & Shot Location profile" style="margin-left:6px;padding:3px 7px;font-family:Oswald,sans-serif;font-size:9.5px;font-weight:700;letter-spacing:0.4px;background:var(--blue);color:#fff;border:none;border-radius:4px;cursor:pointer;white-space:nowrap;">Profile ↗</button></td><td style="padding:7px 8px;text-align:right;font-weight:700;font-size:12px;vertical-align:middle;">${st.POSS.toLocaleString()}</td>${valsHtml}</tr>`);
      });

      // Dedicated bottom ON - OFF summary row (All-ON minus All-OFF)
      if (rowsData.length >= 2) {
        const onSt = rowsData.at(0).st;
        const offSt = rowsData.at(-1).st;
        const diffCells = cols.map(col => {
          const vOn = onSt[col.k];
          const vOff = offSt[col.k];
          if (vOn == null || vOff == null) return '<td style="padding:8px;text-align:right;">—</td>';
          const diff = col.pct ? (vOn - vOff) * 100 : (vOn - vOff);
          const better = col.lb ? diff < 0 : diff > 0;
          const colCss = better ? 'var(--green)' : 'var(--red)';
          return `<td style="padding:8px;text-align:right;font-size:12.5px;font-weight:700;color:${colCss};">${diff >= 0 ? '+' : ''}${diff.toFixed(1)}${col.pct ? '%' : ''}</td>`;
        }).join('');

        rowsHtml.push(`<tr style="border-top:2px solid #000;background:rgba(0,0,0,0.025);">
          <td style="padding:8px 4px;font-family:'Oswald',sans-serif;font-size:11px;font-weight:700;color:var(--muted);letter-spacing:0.4px;">ON - OFF</td>
          <td style="padding:8px;text-align:right;font-size:10px;color:var(--muted);">diff</td>
          ${diffCells}
        </tr>`);
      }

      container.innerHTML = `<div style="font-size:10px;color:var(--muted);margin-bottom:4px;">Play-by-Play WOWY Splits · Sub-row: Delta vs. G League Avg · Bottom row: ON - OFF</div>
        <div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;">
          <thead><tr style="border-bottom:2px solid #000;font-family:'Oswald',sans-serif;font-size:10.5px;color:var(--muted);">
            <th style="text-align:left;padding:4px;">LINEUP</th><th style="text-align:right;padding:4px 8px;">POSS</th>
            <th style="text-align:right;padding:4px 8px;">OFF</th><th style="text-align:right;padding:4px 8px;">DEF</th><th style="text-align:right;padding:4px 8px;">NET</th>
            <th style="text-align:right;padding:4px 8px;">OFF TS%</th><th style="text-align:right;padding:4px 8px;">OFF TOV%</th><th style="text-align:right;padding:4px 8px;">OFF ORB%</th>
            <th style="text-align:right;padding:4px 8px;">DEF TS%</th><th style="text-align:right;padding:4px 8px;">DEF TOV%</th><th style="text-align:right;padding:4px 8px;">DEF ORB%</th>
          </tr></thead>
          <tbody>${rowsHtml.join('')}</tbody>
        </table></div>`;
      return;
    }
  }

  function statsFromCombos(fivemanFiltered, ratingFiltered, pbpBucket) {
    // POSS: prefer PBP rotation (exact), fall back to 5-man lineups
    const fivePoss = fivemanFiltered.reduce((s,c)=>s+(c.POSS||0),0);
    const poss = pbpBucket?.POSS ?? fivePoss;
    const rPoss = ratingFiltered.reduce((s,c)=>s+(c.POSS||0),0);
    if (!poss && !rPoss) return null;
    const basePoss = rPoss || poss;
    const out = { POSS: poss || null };
    Object.entries(API_KEYS).forEach(([key, apiKey]) => {
      // Ratings: prefer PBP if available
      if (pbpBucket) {
        if (key==='OFF' && pbpBucket.OffRtg != null)      { out[key] = pbpBucket.OffRtg; return; }
        if (key==='DEF' && pbpBucket.DefRtg != null)      { out[key] = pbpBucket.DefRtg; return; }
        if (key==='NET' && pbpBucket.NetRtg != null)      { out[key] = pbpBucket.NetRtg; return; }
        const pbpKey = PBP_KEYS[key];
        if (pbpKey && pbpBucket[pbpKey] != null)           { out[key] = pbpBucket[pbpKey]; return; }
      }
      // Fall back to lineup combo weighted avg
      out[key] = basePoss
        ? ratingFiltered.reduce((s,c)=>s+((c[apiKey]||0)*(c.POSS||0)),0)/basePoss
        : null;
    });
    return out;
  }

  // League averages
  const leagueAvgs = {};
  if (cachedTeamStats?.slices?.all) {
    Object.entries(API_KEYS).forEach(([key, apiKey]) => {
      if (key==='POSS') return;
      const vals = cachedTeamStats.slices.all.map(t=>t[apiKey]).filter(v=>v!=null);
      if (vals.length) leagueAvgs[key] = vals.reduce((a,b)=>a+b,0)/vals.length;
    });
  }

  function fmtStat(key, val) {
    if (val==null) return '—';
    if (key==='POSS') return Math.round(val).toLocaleString();
    return PCT.has(key) ? (val*100).toFixed(1) : val.toFixed(1);
  }
  function deltaCell(key, val) {
    const avg = leagueAvgs[key];
    if (val==null||avg==null) return '<div style="font-size:8px;color:#aaa;">—</div>';
    // Both val and avg are raw API decimals (e.g. 0.13 for 13%)
    // Scale both the same way before comparing
    const scale = PCT.has(key) ? 100 : 1;
    const diff = (val * scale) - (avg * scale);
    const better = LB.has(key) ? diff<0 : diff>0;
    const sign = diff>=0 ? '+' : '';
    return `<div style="font-size:8px;color:${better?'#E6A817':'#aaa'};">${sign}${diff.toFixed(1)}${PCT.has(key)?'%':''}</div>`;
  }

  // Player photo circle — large Databallr style with OFF overlay
  function playerCircle(abbrev, isOn) {
    const entry = _wowyPlayers.find(p=>p.abbrev===abbrev||p.player===abbrev);
    const name  = entry ? (entry.player||abbrev).split(' ').pop() : abbrev;
    const url   = _wowyPhotoMap[abbrev] || _wowyPhotoMap[(abbrev||'').toLowerCase()] || null;
    const photoEl = url
      ? `<img src="${esc(url)}" style="width:52px;height:52px;border-radius:50%;object-fit:cover;object-position:top;display:block;${!isOn?'filter:grayscale(1);opacity:0.45;':''}" onerror="this.src='';this.style.display='none'">`
      : `<div style="width:52px;height:52px;border-radius:50%;background:#ddd;display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:700;color:#888;${!isOn?'opacity:0.4;':''}">${esc(name[0]||'?')}</div>`;
    const offBadge = !isOn
      ? `<div style="position:absolute;inset:0;border-radius:50%;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;font-family:'Oswald',sans-serif;font-size:11px;font-weight:700;color:#fff;letter-spacing:.05em;">OFF</div>`
      : '';
    const ring = isOn ? `border:2px solid var(--blue);` : `border:2px solid #ccc;`;
    return `<div style="text-align:center;min-width:60px;">
      <div style="position:relative;display:inline-block;border-radius:50%;${ring}">${photoEl}${offBadge}</div>
      <div style="font-size:9px;font-weight:700;margin-top:3px;color:${isOn?'var(--text)':'var(--muted)'};">${esc(name)}</div>
    </div>`;
  }

  // Generate all 2^N combinations
  const N = selected.length;
  const combos = [];
  for (let mask=(1<<N)-1; mask>=0; mask--) {
    const onSet  = selected.filter((_,i)=>  (mask>>(i))&1);
    const offSet = selected.filter((_,i)=>!((mask>>(i))&1));
    const filterFn = c => {
      const ps=getPlayers(c);
      return onSet.every(a=>ps.includes(a)) && offSet.every(a=>!ps.includes(a));
    };
    // For 1 player: use their PBP wowy bucket
    // For 2 players: use pre-computed duo combo PBP stats
    let pbpBucket = null;
    if (selected.length === 1) {
      const abbrev = selected[0];
      const wowyE  = _wowyPlayers.find(p=>p.abbrev===abbrev||p.player===abbrev);
      pbpBucket = onSet.length===1 ? wowyE?.with : wowyE?.without;
    } else if (selected.length >= 2) {
      const comboWowy = d.combo_wowy || [];
      const selNames = selected.map(a => {
        const e = _wowyPlayers.find(p=>p.abbrev===a||p.player===a);
        return e?.player || a;
      });
      const selSet = new Set(selNames);

      if (selected.length === 2) {
        // Exact duo lookup from pre-computed combo_wowy
        const comboEntry = comboWowy.find(c => {
          const ps = c.players || [];
          return ps.length === 2 && ps.every(n => selSet.has(n));
        });
        if (comboEntry) {
          const key = (comboEntry.players || []).map(n => {
            const abbrev = selected[selNames.indexOf(n)];
            return onSet.includes(abbrev) ? '1' : '0';
          }).join('');
          pbpBucket = comboEntry.combos?.[key] || null;
        }
      } else {
        // 3+ players: use individual PBP data for the player with least POSS in this bucket
        // as the best single-player approximation of the intersection
        const bucketKey = onSet.length === selected.length ? 'with' : 'without';
        const entries = selNames.map(n => _wowyPlayers.find(p=>p.player===n)).filter(Boolean);
        if (entries.length === selected.length) {
          // Use the entry with fewest POSS (tightest constraint)
          const minimal = entries.reduce((a,b) =>
            (a[bucketKey]?.POSS||0) < (b[bucketKey]?.POSS||0) ? a : b
          );
          pbpBucket = minimal[bucketKey] || null;
        }
      }
    }
    const stats = statsFromCombos(fivemanCombos.filter(filterFn), ratingCombos.filter(filterFn), pbpBucket);
    if (mask === (1<<N)-1) showWowyDiag(selected, d, pbpBucket); // show diag for all-on row
    const comboObj = {}; selected.forEach((_,i)=>{ comboObj[selected[i]]=!!((mask>>i)&1); });
    combos.push({ comboObj, stats, isAll: mask===(1<<N)-1, isNone: mask===0 });
  }

  // Stat columns config
  const COLS = [
    { key:'POSS',    label:'POSS' },
    { key:'OFF',     label:'OFF'  },
    { key:'DEF',     label:'DEF'  },
    { key:'NET',     label:'NET'  },
    null,
    { key:'OFF TS%', label:'OFF TS%' },
    { key:'OFF TOV%', label:'OFF TOV%' },
    { key:'OFF ORB%', label:'OFF ORB%' },
    null,
    { key:'DEF TS%', label:'DEF TS%' },
    { key:'DEF TOV%', label:'DEF TOV%' },
    { key:'DEF ORB%', label:'DEF ORB%' },
  ];

  const colHdrs = COLS.map(c => c
    ? `<th style="font-size:9px;color:var(--muted);padding:4px 6px;text-align:right;white-space:nowrap;border-bottom:2px solid #000;">${c.label}</th>`
    : `<th style="width:8px;border-bottom:2px solid #000;"></th>`
  ).join('');

  const rows = combos.map(({comboObj, stats, isAll, isNone}) => {
    const photos = selected.map(a=>playerCircle(a, comboObj[a])).join('');
    const bg = isAll ? 'background:#f4f8ff;' : isNone ? 'background:#fafafa;' : '';

    const cells = COLS.map(c => {
      if (!c) return `<td style="border-left:1px solid var(--border);"></td>`;
      const val = stats?.[c.key] ?? null;
      let mainStyle = '';
      if (c.key==='NET') mainStyle = val!=null ? (val>=0?'color:var(--green);font-weight:700;':'color:var(--red);font-weight:700;') : '';
      else if (c.key==='OFF'||c.key==='DEF') mainStyle = 'font-weight:700;';
      return `<td style="padding:4px 6px;text-align:right;vertical-align:top;">
        <div style="font-size:11px;${mainStyle}">${fmtStat(c.key,val)}</div>
        ${c.key!=='POSS'?deltaCell(c.key,val):''}
      </td>`;
    }).join('');

    return `<tr style="border-bottom:1px solid var(--border);${bg}">
      <td style="padding:8px 6px;">
        <div style="display:flex;gap:6px;align-items:flex-end;">${photos}</div>
      </td>
      ${cells}
    </tr>`;
  }).join('');

  container.innerHTML = `
    <div style="font-size:9px;color:var(--muted);margin-bottom:6px;">Lineup combo weighted avg Â· Î” vs. league avg</div>
    <div style="overflow-x:auto;">
      <table style="border-collapse:collapse;width:100%;">
        <thead><tr>
          <th style="border-bottom:2px solid #000;padding:4px 6px;text-align:left;font-size:9px;color:var(--muted);">LINEUP</th>
          ${colHdrs}
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

async function renderWowyInit() {
  try {
    const [d, ld] = await Promise.all([
      loadMexData(),
      fetch(LINEUP_DATA_PATH() + '?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
    ]);
    window._wowyLineupData = ld;

    const sel = document.getElementById('wowyPlayerSelect');
    if (sel.options.length === 1) {
      // Use players from mex_data (full names) with abbrev lookup from playerXref
      const xref = ld?.playerXref || {};
      // Build abbrev -> full name map from xref
      const abbrevToFull = Object.fromEntries(
        Object.entries(xref).filter(([,v]) => v).map(([abbrev, info]) => [abbrev, info.name || abbrev])
      );
      // Fall back: collect all abbrevs from duo GROUP_NAME if not in xref
      const abbrevs = new Set(Object.keys(abbrevToFull));
      (ld?.duos || []).forEach(c => {
        (c.GROUP_NAME || '').split(' - ').forEach(n => { if(n.trim()) abbrevs.add(n.trim()); });
      });
      [...abbrevs].sort((a, b) => {
        const na = abbrevToFull[a] || a;
        const nb = abbrevToFull[b] || b;
        return na.localeCompare(nb);
      }).forEach(abbrev => {
        const opt = document.createElement('option');
        opt.value = abbrev;
        opt.textContent = abbrevToFull[abbrev] || abbrev;
        sel.appendChild(opt);
      });
    }
    (document.getElementById('wowyResults') || document.getElementById('wowyContent')).innerHTML =
      '<div style="color:var(--muted);font-size:12px;">Select a player above.</div>';
  } catch(e) {
    (document.getElementById('wowyResults') || document.getElementById('wowyContent')).innerHTML =
      `<div style="color:var(--red);font-size:12px;">Could not load WOWY data: ${esc(e.message)}</div>`;
  }
}

async function renderWowy(abbrev) {
  if (!abbrev) abbrev = document.getElementById('wowyPlayerSelect')?.value || '';
  const container = (document.getElementById('wowyResults') || document.getElementById('wowyContent'));
  if (!abbrev) { container.innerHTML = '<div style="color:var(--muted);font-size:12px;">Select a player above.</div>'; return; }

  const ld = window._wowyLineupData;
  if (!ld) { container.innerHTML = '<div style="color:var(--muted);font-size:12px;">Loadingâ€¦</div>'; return; }

  const xref = ld.playerXref || {};
  const playerInfo = xref[abbrev] || {};
  const playerName = playerInfo.name || abbrev;
  const photoUrl = playerInfo.photoUrl || null;

  const d = await loadMexData();

  // Use the pre-computed wowy array from mex_data (built by fetch script)
  const wowyEntry = (d.wowy || []).find(p =>
    p.abbrev === abbrev || p.player === abbrev || p.player === playerName
  );

  const STATS = [
    { key: 'OffRtg',  label: 'OFF',      pct: false, lowerBetter: false },
    { key: 'DefRtg',  label: 'DEF',      pct: false, lowerBetter: true  },
    { key: 'NetRtg',  label: 'NET',      pct: false, lowerBetter: false },
    { key: 'eFG%',    label: 'eFG%',     pct: true,  lowerBetter: false },
    { key: 'TOV%',    label: 'TOV%',     pct: true,  lowerBetter: true  },
    { key: 'OREB%',   label: 'OREB%',    pct: true,  lowerBetter: false },
    { key: 'OppeFG%', label: 'Opp eFG%', pct: true,  lowerBetter: true  },
  ];

  // League averages from team_stats.json all slice
  const leagueAvgMap = { OffRtg:'OFF_RATING', DefRtg:'DEF_RATING', NetRtg:'NET_RATING',
                         'eFG%':'EFG_PCT', 'TOV%':'TM_TOV_PCT', 'OREB%':'OREB_PCT', 'OppeFG%':'OPP_EFG_PCT' };
  const leagueAvgs = {};
  if (cachedTeamStats?.slices?.all) {
    const teams = cachedTeamStats.slices.all;
    STATS.forEach(s => {
      const apiKey = leagueAvgMap[s.key];
      if (!apiKey) return;
      const vals = teams.map(t => t[apiKey]).filter(v => v != null);
      if (vals.length) leagueAvgs[s.key] = vals.reduce((a,b) => a+b, 0) / vals.length * (s.pct ? 100 : 1);
    });
  }

  let onRow  = wowyEntry ? { ...wowyEntry.with,    MIN: wowyEntry.with?.POSS,    _isPoss: true } : null;
  let offRow = wowyEntry ? { ...wowyEntry.without,  MIN: wowyEntry.without?.POSS, _isPoss: true } : null;
  const dataSource = wowyEntry
    ? (wowyEntry.rating_source === '5man' ? '5-man lineup data (exact)' : 'duo lineup weighted avg')
    : null;

  if (!onRow || !offRow) {
    container.innerHTML = `<div style="color:var(--muted);font-size:12px;">
      No WOWY data for ${esc(playerName)}. Re-run fetch_lineup_data.py to update mex_data.json.
    </div>`;
    return;
  }

  function fmt(key, val, pct) {
    if (val == null) return '—';
    return pct ? (val * 100).toFixed(1) + '%' : val.toFixed(1);
  }

  function delta(key, val, pct, lb) {
    const avg = leagueAvgs[key];
    if (val == null || avg == null) return '';
    // val is raw (0-1 for pct), avg is already scaled (* 100 in leagueAvgs)
    const scaledVal = pct ? val * 100 : val;
    const diff = scaledVal - avg;
    const better = lb ? diff < 0 : diff > 0;
    const sign = diff >= 0 ? '+' : '';
    const dispDiff = diff.toFixed(1) + (pct ? '%' : '');
    return `<div style="font-size:9px;color:${better?'#E6A817':'#888'};margin-top:1px;">${sign}${dispDiff}</div>`;
  }

  function photoHtml(active) {
    const img = photoUrl
      ? `<img src="${esc(photoUrl)}" referrerpolicy="no-referrer" style="width:48px;height:48px;border-radius:50%;object-fit:cover;object-position:top;${active?'':'filter:grayscale(1);opacity:0.5;'}">`
      : `<div style="width:48px;height:48px;border-radius:50%;background:#ddd;display:flex;align-items:center;justify-content:center;font-size:10px;color:#888;">${active?'ON':'OFF'}</div>`;
    return `<div style="text-align:center;margin-right:10px;">
      <div style="position:relative;display:inline-block;">
        ${img}
        ${active ? '' : '<div style="position:absolute;inset:0;border-radius:50%;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font-size:9px;font-weight:700;color:#fff;">OFF</div>'}
      </div>
      <div style="font-size:10px;color:var(--muted);margin-top:2px;">${esc(playerName.split(' ').pop())}</div>
    </div>`;
  }

  function buildRow(row, active) {
    const vol = row.MIN != null ? Number(row.MIN).toFixed(0) : '—';
    const volLabel = row._isPoss ? 'poss' : 'min';
    return `<tr style="border-bottom:1px solid var(--border);">
      <td style="padding:8px 4px 8px 0;">${photoHtml(active)}</td>
      <td style="padding:4px 8px;text-align:right;font-size:11px;">
        <div style="font-weight:700;">${vol}</div>
        <div style="font-size:9px;color:var(--muted);">${volLabel}</div>
      </td>
      ${STATS.map(s => {
        const val = row[s.key];
        const netC = s.key === 'NetRtg' ? (val >= 0 ? 'color:var(--green);' : 'color:var(--red);') : '';
        const dispVal = val == null ? '—' : (s.pct ? (val * 100).toFixed(1) + '%' : val.toFixed(1));
        return `<td style="padding:4px 8px;text-align:right;">
          <div style="font-size:12px;font-weight:600;${netC}">${dispVal}</div>
          ${delta(s.key, val, s.pct, s.lowerBetter)}
        </td>`;
      }).join('')}
    </tr>`;
  }

  function buildDiffRow() {
    return `<tr style="border-top:2px solid #000;">
      <td style="padding:6px 4px;font-size:11px;font-weight:700;color:var(--muted);">ON - OFF</td>
      <td></td>
      ${STATS.map(s => {
        const on  = onRow[s.key];
        const off = offRow[s.key];
        if (on == null || off == null) return `<td style="text-align:right;font-size:11px;">—</td>`;
        const diff = on - off;
        const better = s.lowerBetter ? diff < 0 : diff > 0;
        const sign = diff >= 0 ? '+' : '';
        const disp = s.pct ? (diff * 100).toFixed(1) + '%' : diff.toFixed(1);
        return `<td style="text-align:right;padding:4px 8px;">
          <span style="font-size:12px;font-weight:700;color:${better?'#E6A817':'#888'};">${sign}${disp}</span>
        </td>`;
      }).join('')}
    </tr>`;
  }

  const colHeaders = `<tr style="border-bottom:1px solid var(--border);">
    <th style="text-align:left;font-size:10px;color:var(--muted);padding:4px 4px 6px;">LINEUP</th>
    <th style="text-align:right;font-size:10px;color:var(--muted);padding:4px 8px 6px;">POSS</th>
    ${STATS.map(s => `<th style="text-align:right;font-size:10px;color:var(--muted);padding:4px 8px 6px;white-space:nowrap;">${s.label}</th>`).join('')}
  </tr>`;

  container.innerHTML = `
    <div style="font-size:10px;color:var(--muted);margin-bottom:8px;">
      Source: ${esc(dataSource)} Â· subscripts vs. league average
    </div>
    <div style="overflow-x:auto;">
      <table style="width:100%;border-collapse:collapse;">
        <thead>${colHeaders}</thead>
        <tbody>
          ${buildRow(onRow,  true)}
          ${buildRow(offRow, false)}
          ${buildDiffRow()}
        </tbody>
      </table>
    </div>`;
}

function buildWowyMiniTable(rows) {
  if (!rows.length) return '<div style="color:var(--muted);font-size:11px;">No combinations.</div>';
  const cols = ['lineup','POSS','NetRtg','OffRtg','DefRtg','TS%','TOV%','OREB%'];
  return `<table style="width:100%;border-collapse:collapse;font-size:11px;">
    <thead><tr>${cols.map(c=>`<th style="background:var(--surface);padding:3px 8px;border-bottom:1px solid var(--border);text-align:${c==='lineup'?'left':'right'};color:var(--muted);">${c}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(r=>`<tr>${cols.map(c=>{
      const v=r[c];
      const disp = v==null?'—':typeof v==='number'?v.toFixed(1):v;
      const color = c==='NetRtg'?(Number(v)>=0?'var(--green)':'var(--red)'):'';
      return `<td style="padding:2px 8px;border-bottom:1px solid var(--border);text-align:${c==='lineup'?'left':'right'};${color?'color:'+color+';font-weight:700;':''}">${disp}</td>`;
    }).join('')}</tr>`).join('')}</tbody>
  </table>`;
}

function renderLabContent(data, minMins) {
  window._lastLabData = data;
  const inner = document.getElementById('lineupLabInner');
  // Render full sortable tables for each group size with the given min-minutes filter
  const tiers = [
    { key: 'duos',    n: 2, label: 'Duos' },
    { key: 'trios',   n: 3, label: 'Trios' },
    { key: 'quads',   n: 4, label: 'Quads' },
    { key: 'fiveman', n: 5, label: '5-Man Units' },
  ];
  inner.innerHTML = tiers.map(t => {
    const rows = (data[t.key] || []).filter(c => getPoss(c) >= minMins).sort((a, b) => b.NET_RATING - a.NET_RATING);
    if (!rows.length) return `<div style="margin-bottom:14px;"><div style="font-weight:700;margin-bottom:4px;">${t.label}</div><div style="color:var(--muted);font-size:11px;">No combinations meet the minutes threshold.</div></div>`;
    return `<div style="margin-bottom:18px;">
      <div style="font-weight:700;font-size:14px;margin-bottom:6px;">${t.label} (${rows.length} combinations, ${minMins}+ min)</div>
      <div style="overflow-x:auto;">${buildFullTable(rows, 0)}</div>
    </div>`;
  }).join('');
}

MIN_MINUTES = 25; // user-controlled via slider, shared across all tiers

function esc(s) {
  const d = document.createElement('div');
  d.textContent = String(s ?? '');
  return d.innerHTML;
}

function ordinal(n) {
  const s = ['th','st','nd','rd'], v = n % 100;
  return n + (s[(v-20)%10] || s[v] || s[0]);
}

function fmt(v, dp=1) {
  if (v == null) return '—';
  return (v >= 0 ? '+' : '') + Number(v).toFixed(dp);
}

// Person silhouette SVG (fallback when no photo)
function personSvg(size=22) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="#111">
    <circle cx="12" cy="7.5" r="4.5"/>
    <path d="M3.5 21c0-4.7 3.8-8.5 8.5-8.5s8.5 3.8 8.5 8.5"/>
  </svg>`;
}

// Photo or silhouette for a single player, optionally linked to their profile
function playerIcon(abbrevName, size=22, linkToProfile=false) {
  const photo = photoForLineupName(abbrevName);
  const id = idForLineupName(abbrevName);
  const imgHtml = photo
    ? `<img src="${esc(photo)}" alt="${esc(abbrevName)}"
        style="width:${size}px;height:${size}px;border-radius:50%;object-fit:cover;object-position:top;"
        onerror="this.style.display='none'">`
    : personSvg(size);
  if (linkToProfile && id) {
    return `<a href="player.html?id=${esc(id)}" title="${esc(abbrevName)}" onclick="event.stopPropagation()">${imgHtml}</a>`;
  }
  return imgHtml;
}

// Group icons using real player names from the combo, each linking to their profile
function groupIcons(names, size=22) {
  if (!names || !names.length) {
    return `<div class="lc-icons">${Array(2).fill(personSvg(size)).join('')}</div>`;
  }
  return `<div class="lc-icons">${names.map(n => playerIcon(n, size, true)).join('')}</div>`;
}

function rotationPersonSvg(size=28) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="#111">
    <circle cx="12" cy="7.5" r="4.5"/>
    <path d="M3.5 21c0-4.7 3.8-8.5 8.5-8.5s8.5 3.8 8.5 8.5"/>
  </svg>`;
}

function buildRotationPlayer(name, mins) {
  const icon = name && name !== '—'
    ? playerIcon(name, 32)
    : rotationPersonSvg(32);
  return `<div class="rot-player">
    ${icon}
    <span class="rot-player-mins">${mins}</span>
    <span class="rot-player-name">${esc(name)}</span>
  </div>`;
}

function buildLineupCard(combo, n) {
  const names = combo.GROUP_NAME.split(' - ').map(p => p.trim());
  const lastNames = names.map(p => {
    const pts = p.split(' ');
    return pts.length > 1 ? pts.slice(1).join(' ') : pts[0];
  });
  const poss = Math.round(getPoss(combo));
  const net = Number(combo.NET_RATING || 0);
  const netStr = (net >= 0 ? '+' : '') + net.toFixed(1) + ' net rating';
  const ortg = Math.round(Number(combo.OFF_RATING || 0));
  const drtg = Math.round(Number(combo.DEF_RATING || 0));
  const ato = Number(combo.AST_TO || 0).toFixed(2);
  const p3ar = combo.FG3A_RATE != null
    ? Math.round(Number(combo.FG3A_RATE) * 100) + ' 3PAr'
    : Math.round(Number(combo.EFG_PCT || 0) * 100) + ' eFG%';
  const ftr = combo.FTA_RATE != null
    ? Math.round(Number(combo.FTA_RATE) * 100) + ' FTr'
    : Math.round(Number(combo.TS_PCT || combo.EFG_PCT || 0) * 100) + ' TS%';
  const iconSize = n <= 2 ? 46 : n === 3 ? 33 : n === 4 ? 26 : 21;
  const href = 'shotcharts.html?on=' + encodeURIComponent(names.join(','));

  return [
    '<div class="duo-showcase-card" onclick="window.location.href=\'' + href + '\'">',
    '  <div style="display:flex;justify-content:center;">' + groupIcons(names, iconSize) + '</div>',
    '  <div class="duo-showcase-names">' + lastNames.map(ln => '<span>' + esc(ln) + '</span>').join('') + '</div>',
    '  <div class="duo-showcase-line">' + poss + ' Possessions</div>',
    '  <div class="duo-showcase-line">' + netStr + '</div>',
    '  <div class="duo-showcase-line">' + ortg + ' ortg/' + drtg + ' drtg</div>',
    '  <div class="duo-showcase-sub">' + ato + ' a:to/' + p3ar + '/' + ftr + '</div>',
    '</div>'
  ].join(String.fromCharCode(10));
}

function buildTier(tierName, bestCombos, worstCombos, n, allCombos, minMins, tierId) {
  const n_cards = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--lineup-cards-per-row')) || 5;
  const bestCards = bestCombos.slice(0, n_cards).map(c => buildLineupCard(c, n)).join('');
  const worstCards = worstCombos.slice(0, n_cards).map(c => buildLineupCard(c, n)).join('');
  const tableHtml = buildFullTable(allCombos, minMins);
  return `<div class="lineup-tier">
    <div class="lineup-tier-cols">
      <div class="lineup-half">
        <div class="lineup-half-title best">${esc('best ' + tierName)}</div>
        <div class="lineup-cards-row">${bestCards}</div>
      </div>
      <div class="lineup-half">
        <div class="lineup-half-title worst">${esc('worst ' + tierName)}</div>
        <div class="lineup-cards-row">${worstCards}</div>
<div class="see-all-row" onclick="toggleTable(this.nextElementSibling.id)">See All...</div>
      </div>
    </div>
    <div class="full-table-wrap" id="${tierId}">${tableHtml}</div>
  </div>`;
}

function buildFullTable(combos, minMins) {
  const rows = combos.filter(c => getPoss(c) >= minMins).sort((a, b) => b.NET_RATING - a.NET_RATING);
  if (!rows.length) return '<div style="color:var(--muted);padding:6px;font-size:11px;">No combinations meet the minutes threshold.</div>';
  return `<table>
    <thead><tr><th>Lineup</th><th>Poss</th><th>GP</th><th>Net</th><th>OFF</th><th>DEF</th><th>EFG%</th><th>TOV%</th></tr></thead>
    <tbody>${rows.map(c => `<tr>
      <td>${esc(c.GROUP_NAME)}</td>
      <td>${Math.round(getPoss(c))}</td>
      <td>${c.GP}</td>
      <td style="color:${c.NET_RATING >= 0 ? 'var(--green)' : 'var(--red)'};font-weight:700;">${fmt(c.NET_RATING)}</td>
      <td>${(c.OFF_RATING||0).toFixed(1)}</td>
      <td>${(c.DEF_RATING||0).toFixed(1)}</td>
      <td>${((c.EFG_PCT||0)*100).toFixed(1)}</td>
      <td>${((c.TM_TOV_PCT||0)*100).toFixed(1)}</td>
    </tr>`).join('')}</tbody>
  </table>`;
}

function toggleTable(id) {
  document.getElementById(id).classList.toggle('open');
}

function openLineupLab(combo) {
  const modal = document.getElementById('lineupLabModal');
  const inner = document.getElementById('lineupLabInner');
  const players = combo.GROUP_NAME.split(' - ');
  inner.innerHTML = `
    <div style="font-size:14px;font-weight:700;margin-bottom:10px;color:var(--text);">${esc(combo.GROUP_NAME)}</div>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:8px;margin-bottom:12px;">
      ${[
        ['Net Rating', fmt(combo.NET_RATING)],
        ['Off Rating', (combo.OFF_RATING||0).toFixed(1)],
        ['Def Rating', (combo.DEF_RATING||0).toFixed(1)],
        ['Minutes', Math.round(combo.MIN)],
        ['GP', combo.GP],
        ['W-L', `${combo.W}-${combo.L}`],
        ['EFG%', ((combo.EFG_PCT||0)*100).toFixed(1)],
        ['TOV%', ((combo.TM_TOV_PCT||0)*100).toFixed(1)],
        ['OREB%', ((combo.OREB_PCT||0)*100).toFixed(1)],
        ['DREB%', ((combo.DREB_PCT||0)*100).toFixed(1)],
        ['AST/TO', (combo.AST_TO||0).toFixed(2)],
        ['PIE', (combo.PIE||0).toFixed(3)],
      ].map(([label, val]) => `<div style="background:var(--bg);padding:8px;border:1px solid var(--border);">
        <span style="color:var(--muted);font-size:10px;display:block;">${label}</span>
        <span style="font-weight:700;font-size:16px;color:var(--text);">${val}</span>
      </div>`).join('')}
    </div>`;
  modal.style.display = 'flex';
}

async function renderLineupContent(data) {
  window._lastLineupData = data;
  const container = document.getElementById('lineupContent');
  if (!container) return;

  // Build active roster lookup from players_index.json (onRoster === true)
  let activeKeys = window._activeRosterKeys || null;
  if (!activeKeys) {
    try {
      const idx = await loadBap();
      const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, '').trim();
      const keys = new Set();
      (idx || []).forEach(p => {
        if (!p || !p.onRoster || !p.name) return;
        const full = norm(p.name);
        keys.add(full);
        const pts = full.split(' ');
        if (pts.length >= 2) {
          keys.add(pts[0][0] + ' ' + pts.slice(1).join(' '));
          keys.add(pts[0][0] + ' ' + pts[pts.length - 1]);
        }
      });
      if (keys.size > 0) {
        activeKeys = keys;
        window._activeRosterKeys = keys;
      }
    } catch (e) {}
  }

  const tierSel = document.getElementById('lineupTierSelect');
  const sortSel = document.getElementById('lineupSortSelect');
  const tierKey = tierSel ? tierSel.value : 'duos';
  const sortKey = sortSel ? sortSel.value : 'poss';

  const tierMap = {
    duos:    { n: 2, label: 'Duos',  id: 'tbl-duo' },
    trios:   { n: 3, label: 'Trios', id: 'tbl-trio' },
    quads:   { n: 4, label: 'Quads', id: 'tbl-quad' },
    fiveman: { n: 5, label: '5-Man', id: 'tbl-five' },
  };
  const cfg = tierMap[tierKey] || tierMap.duos;
  const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, '').trim();

  let rawArr = [...(data[tierKey] || [])];
  if (activeKeys && activeKeys.size > 0) {
    rawArr = rawArr.filter(c => {
      const members = (c.GROUP_NAME || '').split(' - ').map(m => normName(m));
      return members.length > 0 && members.every(m => {
        if (activeKeys.has(m)) return true;
        const pts = m.split(' ');
        return pts.length >= 2 && activeKeys.has(pts[0][0] + ' ' + pts.slice(1).join(' '));
      });
    });
  }

  const sorters = {
    poss: (a, b) => getPoss(b) - getPoss(a),
    net:  (a, b) => (b.NET_RATING || 0) - (a.NET_RATING || 0),
    ortg: (a, b) => (b.OFF_RATING || 0) - (a.OFF_RATING || 0),
    drtg: (a, b) => (a.DEF_RATING || 0) - (b.DEF_RATING || 0),
    efg:  (a, b) => (b.EFG_PCT || 0) - (a.EFG_PCT || 0),
    ts:   (a, b) => (b.TS_PCT || b.EFG_PCT || 0) - (a.TS_PCT || a.EFG_PCT || 0),
  };
  rawArr.sort(sorters[sortKey] || sorters.poss);

  const pageSize = 4;
  const maxPage = Math.max(0, Math.ceil(rawArr.length / pageSize) - 1);
  window._lineupPage = Math.min(maxPage, Math.max(0, window._lineupPage || 0));
  const curPage = window._lineupPage;
  const start = curPage * pageSize;
  const pageItems = rawArr.slice(start, start + pageSize);

  const cardsHtml = pageItems.map(c => buildLineupCard(c, cfg.n)).join('');
  const tableHtml = buildFullTable(rawArr, 0);
  const prevCls = curPage <= 0 ? 'duo-prev-arrow disabled' : 'duo-prev-arrow';
  const nextCls = curPage >= maxPage ? 'duo-next-arrow disabled' : 'duo-next-arrow';

  container.innerHTML = [
    '<div class="duo-carousel-wrap">',
    '  <div class="' + prevCls + '" title="Previous 4" onclick="window._lineupPage=Math.max(0,(window._lineupPage||0)-1);renderLineupContent(window._lastLineupData)"></div>',
    '  <div class="duo-showcase-grid">' + cardsHtml + '</div>',
    '  <div class="' + nextCls + '" title="Next 4" onclick="window._lineupPage=Math.min(' + maxPage + ',(window._lineupPage||0)+1);renderLineupContent(window._lastLineupData)"></div>',
    '</div>',
    '<div class="see-all-row" style="margin-top:6px;" data-t="'+cfg.id+'" onclick="toggleTable(this.dataset.t)">See All '+cfg.label+'...</div>',
    '<div class="full-table-wrap" id="' + cfg.id + '">' + tableHtml + '</div>'
  ].join(String.fromCharCode(10));
}



function toggleNoteForm() {
  const f = document.getElementById('noteForm');
  if (!f) return;
  const open = f.style.display === 'none' || !f.style.display;
  f.style.display = open ? 'block' : 'none';
  if (open) document.getElementById('noteText')?.focus();
}

function submitStaffNote() {
  const bodyEl = document.getElementById('noteText');
  const authEl = document.getElementById('noteAuthor');
  const plyEl  = document.getElementById('notePlayer');
  const body = (bodyEl?.value || '').trim();
  if (!body) return;
  const author = (authEl?.value || '').trim() || 'Staff';
  const playerName = (plyEl?.value || '').trim();
  const slug = playerName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  let local = new Array();
  try { local = JSON.parse(localStorage.getItem('capitanes_staff_notes') || '[]'); } catch (e) {}
  local.unshift({
    playerId: slug || '',
    playerName: playerName || '',
    playerUrl: slug ? ('player.html?id=' + slug) : '',
    author,
    body,
    createdAt: new Date().toISOString(),
    _local: true
  });
  try { localStorage.setItem('capitanes_staff_notes', JSON.stringify(local)); } catch (e) {}
  if (bodyEl) bodyEl.value = '';
  if (plyEl) plyEl.value = '';
  const f = document.getElementById('noteForm');
  if (f) f.style.display = 'none';
  loadStaffNotes();
}

async function loadStaffNotes() {
  const feed = document.getElementById('staffFeed');
  if (!feed) return;
  let base = new Array();
  let idx = new Array();
  try {
    const [resp, idxResp] = await Promise.all([
      fetch(STAFF_PATH + '?v=' + Date.now()),
      fetch('data/players_index.json?v=' + Date.now()).catch(() => null)
    ]);
    if (resp.ok) {
      const notes = await resp.json();
      base = Array.isArray(notes) ? notes : (notes.comments || new Array());
    }
    if (idxResp && idxResp.ok) {
      idx = await idxResp.json();
    }
  } catch (e) {}

  const idToName = {};
  const dl = document.getElementById('notePlayerList');
  if (dl && !dl.options.length && Array.isArray(idx)) {
    idx.slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))).forEach(p => {
      if (!p?.name) return;
      const opt = document.createElement('option');
      opt.value = p.name;
      dl.appendChild(opt);
    });
  }
  (Array.isArray(idx) ? idx : new Array()).forEach(p => {
    if (p?.id != null && p?.name) idToName[String(p.id).toLowerCase()] = p.name;
  });

  const resolvePlayer = (n) => {
    if (n.playerName) return n.playerName;
    const pid = String(n.playerId || '').trim();
    if (!pid) return '';
    if (idToName[pid.toLowerCase()]) return idToName[pid.toLowerCase()];
    return pid.split('-').map(w => w ? (w.charAt(0).toUpperCase() + w.slice(1)) : '').join(' ');
  };

  let local = new Array();
  try { local = JSON.parse(localStorage.getItem('capitanes_staff_notes') || '[]'); } catch (e) {}
  const list = new Array(...local, ...base);
  if (!list.length) {
    feed.innerHTML = '<div style="color:var(--muted);font-size:11px;padding:4px 0;">No recent notes. Click + New Note to add one.</div>';
    return;
  }
  feed.innerHTML = list.slice(0, 19).map(n => {
    const pName = resolvePlayer(n);
    const pUrl = n.playerUrl || (n.playerId ? ('player.html?id=' + encodeURIComponent(n.playerId)) : '');
    const playerTag = pName
      ? (pUrl
          ? `<a href="${esc(pUrl)}" onclick="event.stopPropagation()" style="font-family:'Oswald',sans-serif;font-weight:700;font-size:11px;color:var(--blue);text-decoration:none;margin-right:5px;">${esc(pName)}</a>`
          : `<span style="font-family:'Oswald',sans-serif;font-weight:700;font-size:11px;color:var(--blue);margin-right:5px;">${esc(pName)}</span>`)
      : '';
    const full = n.body || '';
    const flat = full.replace(/\s+/g, ' ').trim();
    const excerpt = flat.slice(0, 115) + (flat.length > 115 ? '…' : '');
    const date = n.createdAt ? new Date(n.createdAt).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric' }) : '';
    const meta = `<span class="staff-feed-meta"> — ${esc(n.author || '')}${date ? ' · ' + date : ''}</span>`;
    return `<div class="staff-feed-row" onclick="this.classList.toggle('expanded')">
      <span class="staff-feed-excerpt">${playerTag}${esc(excerpt)}${meta}</span>
      <span class="staff-feed-full" style="white-space:pre-line;">${playerTag}${esc(full)}${meta}</span>
    </div>`;
  }).join('');
}

// Rotation placeholder — 10 silhouettes with XX Minutes
async function buildRotationPlaceholders() {
  const r1 = document.getElementById('rotationRow1');
  const r2 = document.getElementById('rotationRow2');
  if (!r1 || !r2) return;

  // Load real rotation from mex_data players sorted by minutes
  // Cross-reference with players_index for photos
  try {
    const [d, idx, ld] = await Promise.all([
      loadMexData(),
      loadBap().catch(() => []),
      (window._wowyLineupData
        ? Promise.resolve(window._wowyLineupData)
        : fetch(LINEUP_DATA_PATH() + '?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null)),
    ]);

    const players = (d.players || [])
      .filter(p => (p.MIN || 0) > 0)
      .sort((a, b) => (b.MIN || 0) - (a.MIN || 0))
      .slice(0, 10);

    const normKey = (s) => String(s || '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/[.,'â€™\-]/g, ' ')
      .split(/\s+/).filter(w => w && !/^(jr|sr|ii|iii|iv|v)$/.test(w)).join(' ');

    const photoMap = {};
    const registerPhoto = (nameStr, url) => {
      if (!nameStr || !url) return;
      const low = String(nameStr).trim().toLowerCase();
      const clean = normKey(nameStr);
      if (!photoMap[low]) photoMap[low] = url;
      if (clean && !photoMap[clean]) photoMap[clean] = url;
      const pts = clean.split(' ');
      if (pts.length >= 2) {
        const firstLast = `${pts.at(0)} ${pts.at(-1)}`;
        const initLast = `${pts.at(0).at(0)}. ${pts.at(-1)}`;
        if (!photoMap[firstLast]) photoMap[firstLast] = url;
        if (!photoMap[initLast]) photoMap[initLast] = url;
      }
    };

    // 1. Primary source: Lineup Data playerXref (exact same images as Lineup Data section)
    Object.entries(ld?.playerXref || {}).forEach(([abbrev, info]) => {
      if (info?.photoUrl) {
        registerPhoto(abbrev, info.photoUrl);
        if (info.name) registerPhoto(info.name, info.photoUrl);
      }
    });

    // 2. Fallback source: players_index
    (idx || []).forEach(p => {
      if (p.name && p.photoUrl) registerPhoto(p.name, p.photoUrl);
    });
    // Also try nameLookup from mex_data
    const nameLookup = d.nameLookup || {};

    if (players.length > 0) {
      function rotCard(p) {
        const fullName = p.Player || p.PLAYER_NAME || '';
        // Try nameLookup for display name, then split
        const displayName = nameLookup[fullName] || fullName;
        const parts = displayName.split(' ');
        const shortName = parts.length > 1
          ? `${parts[0][0]}. ${parts[parts.length - 1]}`
          : (parts[0] || '');
        const mins = p.MIN != null ? Number(p.MIN).toFixed(0) + ' Min' : 'XX Min';
        const cleanDisp = normKey(displayName);
        const dPts = cleanDisp.split(' ');
        const flDisp = dPts.length >= 2 ? `${dPts.at(0)} ${dPts.at(-1)}` : cleanDisp;
        const photoUrl = photoMap[fullName.toLowerCase()]
          || photoMap[displayName.toLowerCase()]
          || photoMap[shortName.toLowerCase()]
          || photoMap[normKey(fullName)]
          || photoMap[cleanDisp]
          || photoMap[flDisp];
        const photo = photoUrl
          ? `<img src="${esc(photoUrl)}" style="width:36px;height:36px;border-radius:50%;object-fit:cover;object-position:top;display:block;margin:0 auto 1px;" onerror="this.style.display='none';this.nextElementSibling.style.display='block'"><svg width="36" height="36" viewBox="0 0 36 36" style="display:none;margin:0 auto 1px;"><circle cx="18" cy="13" r="8" fill="#999"/><ellipse cx="18" cy="32" rx="13" ry="9" fill="#999"/></svg>`
          : `<svg width="36" height="36" viewBox="0 0 36 36" style="display:block;margin:0 auto 1px;"><circle cx="18" cy="13" r="8" fill="#999"/><ellipse cx="18" cy="32" rx="13" ry="9" fill="#999"/></svg>`;
        return `<div class="rot-player">${photo}<span class="rot-player-mins">${mins}</span><span class="rot-player-name">${esc(shortName)}</span></div>`;
      }
      r1.innerHTML = players.slice(0, 4).map(rotCard).join('');
      r2.innerHTML = players.slice(5, 10).map(rotCard).join('');
      return;
    }
  } catch(e) {}

  // Fallback placeholders
  for (let i = 0; i < 5; i++) r1.innerHTML += buildRotationPlayer('—', 'XX Min');
  for (let i = 0; i < 5; i++) r2.innerHTML += buildRotationPlayer('—', 'XX Min');
}




async function initWowySlots() {
  const d  = await loadMexData();
  // Load lineup data for playerXref photos
  if (!window._wowyLineupData) {
    window._wowyLineupData = await fetch(LINEUP_DATA_PATH() + '?v=' + Date.now())
      .then(r => r.ok ? r.json() : null).catch(() => null);
  }
  const ld = window._wowyLineupData;
  _wowyPlayers = (d.wowy || []).sort((a,b) => (a.player||'').localeCompare(b.player||''));

  // Build photo map: abbrev -> photoUrl from playerXref, then players_index
  const xref = ld?.playerXref || {};
  Object.entries(xref).forEach(([abbrev, info]) => {
    if (info?.photoUrl) _wowyPhotoMap[abbrev] = info.photoUrl;
    if (info?.name && info?.photoUrl) _wowyPhotoMap[info.name.toLowerCase()] = info.photoUrl;
  });
  // Also pull from players_index (already loaded via loadBap)
  try {
    const idx = await loadBap();
    (idx || []).forEach(p => {
      if (p.photoUrl) {
        if (p.name) { _wowyPhotoMap[p.name.toLowerCase()] = p.photoUrl; _wowyPhotoMap[p.name.toLowerCase().replace(/[.,'â€™\-]/g, ' ').split(/\s+/).filter(w => w && !/^(jr|sr|ii|iii|iv|v)$/.test(w)).join(' ')] = p.photoUrl; }
        // Build abbrev key
        const parts = (p.name||'').split(/\s+/);
        const SFXS = new Set(['jr','sr','ii','iii','iv','v']);
        if (parts.length >= 2) {
          const last = parts.filter(w => !SFXS.has(w.toLowerCase())).pop();
          if (last) _wowyPhotoMap[`${parts[0][0].toLowerCase()}. ${last.toLowerCase()}`] = p.photoUrl;
        }
      }
    });
  } catch(e) {}

  const container = document.getElementById('wowySlots');
  if (!container || !_wowyPlayers.length) return;

  container.innerHTML = Array.from({length:5}, (_, i) => `
    <div>
      <div style="font-size:9px;color:var(--muted);margin-bottom:2px;text-align:center;">Player ${i+1}</div>
      <select id="wowySlot${i}" style="width:100%;font-size:10px;padding:2px 3px;border:1px solid var(--border);">
        <option value="">—</option>
        ${_wowyPlayers.map(p => `<option value="${esc(p.abbrev||p.player)}">${esc(p.player||p.abbrev)}</option>`).join('')}
      </select>
    </div>`).join('');
}

function getSelectedWowyPlayers() {
  return Array.from({length:5}, (_,i) => {
    const sel = document.getElementById(`wowySlot${i}`);
    return sel?.value || '';
  }).filter(Boolean);
}

function clearWowy() {
  for (let i=0;i<5;i++) {
    const sel = document.getElementById(`wowySlot${i}`);
    if (sel) sel.value = '';
  }
  (document.getElementById('wowyResults') || document.getElementById('wowyContent')).innerHTML = '';
  document.getElementById('wowyDiag').innerHTML = '';
}

function toggleWowyDiag() {
  const el = document.getElementById('wowyDiag');
  el.style.display = el.style.display === 'none' ? 'block' : 'none';
}

function showWowyDiag(selected, d, pbpBuckets) {
  const el = document.getElementById('wowyDiag');
  if (!el || el.style.display === 'none') return;
  const lines = [];
  lines.push(`mex_data has ${(d.wowy||[]).length} wowy entries, ${(d.combo_wowy||[]).length} combo groups`);
  lines.push(`Selected: ${selected.join(', ')}`);
  selected.forEach(abbrev => {
    const e = _wowyPlayers.find(p=>p.abbrev===abbrev||p.player===abbrev);
    if (!e) { lines.push(`  ${abbrev}: NOT FOUND in wowy`); return; }
    const w = e.with || {};
    lines.push(`  ${e.player} (${abbrev}):`);
    lines.push(`    with:    POSS=${w.POSS} NetRtg=${w.NetRtg} OFF_EFG=${w.OFF_TS_PCT} DEF_EFG=${w.DEF_TS_PCT}`);
    lines.push(`    without: POSS=${(e.without||{}).POSS} NetRtg=${(e.without||{}).NetRtg}`);
    lines.push(`    source: ${e.rating_source||'none'}`);
  });
  if (pbpBuckets) {
    lines.push(`PBP bucket: POSS=${pbpBuckets.POSS} OFF_EFG=${pbpBuckets.OFF_TS_PCT} DEF_EFG=${pbpBuckets.DEF_TS_PCT} OFF_TOV=${pbpBuckets.OFF_TOV_PCT} DEF_TOV=${pbpBuckets.DEF_TOV_PCT}`);
  } else {
    lines.push(`PBP bucket: none (using lineup combo fallback)`);
  }
  el.textContent = lines.join('\n');
}

async function runWowy() {
  const selected = getSelectedWowyPlayers();
  if (!selected.length) {
    (document.getElementById('wowyResults') || document.getElementById('wowyContent')).innerHTML = '<div style="color:var(--muted);font-size:11px;">Select at least one player.</div>';
    return;
  }

  const d  = await loadMexData();
  const ld = window._wowyLineupData;
  const container = (document.getElementById('wowyResults') || document.getElementById('wowyContent'));
  container.innerHTML = '<div style="color:var(--muted);font-size:11px;">Computingâ€¦</div>';

  function getPlayers(c) { return (c.GROUP_NAME||'').split(' - ').map(n=>n.trim()); }

  // Use 5-man for POSS (non-overlapping, accurate sample size)
  // Use duos for ratings (most complete coverage, consistent bias in differential)
  const fivemanCombos = ld?.fiveman || [];
  const ratingCombos  = [...(ld?.duos||[]), ...(ld?.trios||[]), ...(ld?.quads||[]), ...(ld?.fiveman||[])];

  // Available fields: E_OFF_RATING, E_DEF_RATING, E_NET_RATING (smoothed for small samples)
  // EFG_PCT, TM_TOV_PCT, OREB_PCT, DREB_PCT, TS_PCT
  // No OPP_ fields — Four Factors not fetched for lineups yet
  const API_KEYS = {
    OFF: 'E_OFF_RATING', DEF: 'E_DEF_RATING', NET: 'E_NET_RATING',
    'OFF TS%': 'EFG_PCT',    'OFF TOV%': 'TM_TOV_PCT', 'OFF ORB%': 'OREB_PCT',
    'DEF TS%': 'OPP_EFG_PCT','DEF TOV%': 'OPP_TOV_PCT','DEF ORB%': 'OPP_OREB_PCT',
  };
  // PBP four factor keys in mex_data wowy entries
  const PBP_KEYS = {
    'OFF TS%': 'OFF_TS_PCT', 'OFF TOV%': 'OFF_TOV_PCT', 'OFF ORB%': 'OFF_ORB_PCT',
    'DEF TS%': 'DEF_TS_PCT', 'DEF TOV%': 'DEF_TOV_PCT', 'DEF ORB%': 'DEF_ORB_PCT',
  };
  const LB  = new Set(['DEF','OFF TOV%','DEF TS%','DEF ORB%']);
  const PCT = new Set(['OFF TS%','OFF TOV%','OFF ORB%','DEF TS%','DEF TOV%','DEF ORB%']);

  if (!window._scWowyCache) window._scWowyCache = {};
  if (!window._scWowyCache.hasOwnProperty(SEASON)) {
    const scResp = await fetch(`data/shot_charts_${SEASON}.json?v=` + Date.now()).catch(() => null);
    window._scWowyCache[SEASON] = (scResp && scResp.ok) ? await scResp.json() : null;
  }
  const scData = window._scWowyCache[SEASON];

  if (scData && Array.isArray(scData.poss) && Array.isArray(scData.shots)) {
    const normNm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[.,'â€™\-]/g, ' ').split(/\s+/).filter(w => w && !/^(jr|sr|ii|iii|iv|v)$/.test(w)).join(' ');
    const scPlayers = Array.isArray(scData.players) ? scData.players : Object.values(scData.players || {});

    const selItems = selected.map(selKey => {
      const entry = _wowyPlayers.find(p => p.abbrev === selKey || p.player === selKey);
      const fullName = entry?.player || selKey;
      const cleanFull = normNm(fullName);
      const fPts = cleanFull.split(' ');
      const match = scPlayers.find(sp => {
        const cSp = normNm(sp.name);
        if (cSp === cleanFull) return true;
        const sPts = cSp.split(' ');
        return fPts.length >= 2 && sPts.length >= 2 && fPts.at(0).at(0) === sPts.at(0).at(0) && fPts.at(-1) === sPts.at(-1);
      });
      const cleanLast = fullName.replace(/,\s*(jr|sr|ii|iii|iv|v)\.?$/i, '').split(/\s+/).filter(w => !/^(jr|sr|ii|iii|iv|v)\.?$/i.test(w)).pop() || fullName;
      return { key: selKey, fullName, cleanLast, pid: match ? Number(match.id) : null };
    });

    if (selItems.every(x => x.pid != null)) {
      const calcState = (mask) => {
        const matchOn = (onArr) => {
          const setOn = new Set((onArr || []).map(Number));
          for (let i = 0; i < selItems.length; i++) {
            const wantOn = Boolean((mask >> i) & 1);
            if (setOn.has(selItems.at(i).pid) !== wantOn) return false;
          }
          return true;
        };

        const sideStats = (side) => {
          const pArr = scData.poss.filter(x => x.side === side && matchOn(x.on));
          const sArr = scData.shots.filter(x => x.side === side && matchOn(x.on));
          const tArr = (scData.turnovers || []).filter(x => x.side === side && matchOn(x.on));
          const fArr = (scData.fts || []).filter(x => x.side === side && matchOn(x.on));

          const nPoss = pArr.length;
          const shotPts = sArr.reduce((acc, s) => acc + (Number(s.made) === 1 ? (Number(s.val) || 2) : 0), 0);
          const ftPts = fArr.reduce((acc, ft) => acc + (Number(ft.made) === 1 ? 1 : 0), 0);
          const rtg = nPoss ? ((shotPts + ftPts) / nPoss) * 100 : null;

          const fga = sArr.length;
          const fgm = sArr.reduce((acc, s) => acc + (Number(s.made) === 1 ? 1 : 0), 0);
          const fg3m = sArr.reduce((acc, s) => acc + (Number(s.made) === 1 && Number(s.val) === 3 ? 1 : 0), 0);
          const efg = fga ? ((fgm + 0.5 * fg3m) / fga) : null;
          const tovPct = nPoss ? (tArr.length / nPoss) : null;

          const missedFga = fga - fgm;
          const missedFinalFt = fArr.filter(ft => Number(ft.made) === 0 && /1 of 1|2 of 2|3 of 3/.test(String(ft.sub || ''))).length;
          const rebOpps = missedFga + missedFinalFt;
          const orebs = pArr.reduce((acc, p) => acc + (Number(p.oreb) || 0), 0);
          const orbPct = rebOpps ? (side === 'off' ? (orebs / rebOpps) : (1 - orebs / rebOpps)) : null;

          return { nPoss, rtg, efg, tovPct, orbPct };
        };

        const offS = sideStats('off');
        const defS = sideStats('def');
        const totPoss = Math.round((offS.nPoss + defS.nPoss) / 2);
        if (!totPoss) return null;
        return {
          POSS: totPoss, OffRtg: offS.rtg, DefRtg: defS.rtg,
          NetRtg: (offS.rtg != null && defS.rtg != null) ? (offS.rtg - defS.rtg) : null,
          OFF_TS_PCT: offS.efg, OFF_TOV_PCT: offS.tovPct, OFF_ORB_PCT: offS.orbPct,
          DEF_TS_PCT: defS.efg, DEF_TOV_PCT: defS.tovPct, DEF_ORB_PCT: defS.orbPct,
        };
      };
      const lgMap = {
        OffRtg: 'OFF_RATING', DefRtg: 'DEF_RATING', NetRtg: 'NET_RATING',
        OFF_TS_PCT: 'EFG_PCT', OFF_TOV_PCT: 'TM_TOV_PCT', OFF_ORB_PCT: 'OREB_PCT',
        DEF_TS_PCT: 'OPP_EFG_PCT', DEF_TOV_PCT: 'OPP_TOV_PCT', DEF_ORB_PCT: 'DREB_PCT'
      };
      const lgAvg = {};
      if (cachedTeamStats?.slices?.all) {
        const tms = cachedTeamStats.slices.all;
        Object.entries(lgMap).forEach(([k, ak]) => {
          const vals = tms.map(t => t[ak]).filter(v => v != null);
          if (vals.length) lgAvg[k] = vals.reduce((a, b) => a + b, 0) / vals.length;
        });
      }

      const rowsData = new Array();
      const totalMasks = 1 << selItems.length;
      for (let m = totalMasks - 1; m >= 0; m--) {
        const st = calcState(m);
        if (st) rowsData.push({ mask: m, st });
      }

      const cols = [
        { k: 'OffRtg', pct: false, lb: false }, { k: 'DefRtg', pct: false, lb: true }, { k: 'NetRtg', pct: false, lb: false },
        { k: 'OFF_TS_PCT', pct: true, lb: false }, { k: 'OFF_TOV_PCT', pct: true, lb: true }, { k: 'OFF_ORB_PCT', pct: true, lb: false },
        { k: 'DEF_TS_PCT', pct: true, lb: true }, { k: 'DEF_TOV_PCT', pct: true, lb: false }, { k: 'DEF_ORB_PCT', pct: true, lb: false },
      ];

      const rowsHtml = new Array();
      rowsData.forEach(({ mask: m, st }) => {
        const icons = selItems.map((item, idx) => {
          const isOn = Boolean((m >> idx) & 1);
          const url = _wowyPhotoMap[item.key] || _wowyPhotoMap[item.fullName.toLowerCase()] || _wowyPhotoMap[normNm(item.fullName)];
          const imgTag = url
            ? `<img src="${esc(url)}" referrerpolicy="no-referrer" style="width:44px;height:44px;border-radius:50%;object-fit:cover;object-position:top;border:2px solid ${isOn ? 'var(--blue)' : '#ccc'};${isOn ? '' : 'filter:grayscale(1);opacity:0.45;'}">`
            : `<div style="width:44px;height:44px;border-radius:50%;background:#ddd;border:2px solid ${isOn ? 'var(--blue)' : '#ccc'};display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;color:#666;">${isOn ? 'ON' : 'OFF'}</div>`;
          return `<div style="text-align:center;margin-right:8px;">
            <div style="position:relative;display:inline-block;">${imgTag}${isOn ? '' : '<div style="position:absolute;inset:0;border-radius:50%;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font-size:8px;font-weight:700;color:#fff;">OFF</div>'}</div>
            <div style="font-size:9.5px;color:var(--muted);margin-top:2px;">${esc(item.cleanLast)}</div>
          </div>`;
        }).join('');

        const valsHtml = cols.map(col => {
          const v = st[col.k];
          const disp = v == null ? '—' : (col.pct ? (v * 100).toFixed(1) + '%' : v.toFixed(1));
          const nc = col.k === 'NetRtg' ? (v >= 0 ? 'color:var(--green);' : 'color:var(--red);') : '';
          let subHtml = '';
          if (v != null && lgAvg[col.k] != null && col.k !== 'NetRtg') {
            const diff = col.pct ? (v - lgAvg[col.k]) * 100 : (v - lgAvg[col.k]);
            const better = col.lb ? diff < 0 : diff > 0;
            subHtml = `<div style="font-size:9.5px;font-weight:600;color:${better ? 'var(--green)' : 'var(--red)'};margin-top:1px;">${diff >= 0 ? '+' : ''}${diff.toFixed(1)}${col.pct ? '%' : ''}</div>`;
          }
          return `<td style="padding:7px 8px;text-align:right;vertical-align:middle;"><div style="font-size:12.5px;font-weight:700;${nc}">${disp}</div>${subHtml}</td>`;
        }).join('');

        rowsHtml.push(`<tr style="border-bottom:1px solid var(--border);"><td style="padding:6px 4px;display:flex;align-items:center;">${icons}<button type="button" onclick="event.stopPropagation();if(window.openWowyProfileModal)openWowyProfileModal(${m});" title="Open Lineup Support & Shot Location profile" style="margin-left:6px;padding:3px 7px;font-family:Oswald,sans-serif;font-size:9.5px;font-weight:700;letter-spacing:0.4px;background:var(--blue);color:#fff;border:none;border-radius:4px;cursor:pointer;white-space:nowrap;">Profile ↗</button></td><td style="padding:7px 8px;text-align:right;font-weight:700;font-size:12px;vertical-align:middle;">${st.POSS.toLocaleString()}</td>${valsHtml}</tr>`);
      });

      // Dedicated bottom ON - OFF summary row (All-ON minus All-OFF)
      if (rowsData.length >= 2) {
        const onSt = rowsData.at(0).st;
        const offSt = rowsData.at(-1).st;
        const diffCells = cols.map(col => {
          const vOn = onSt[col.k];
          const vOff = offSt[col.k];
          if (vOn == null || vOff == null) return '<td style="padding:8px;text-align:right;">—</td>';
          const diff = col.pct ? (vOn - vOff) * 100 : (vOn - vOff);
          const better = col.lb ? diff < 0 : diff > 0;
          const colCss = better ? 'var(--green)' : 'var(--red)';
          return `<td style="padding:8px;text-align:right;font-size:12.5px;font-weight:700;color:${colCss};">${diff >= 0 ? '+' : ''}${diff.toFixed(1)}${col.pct ? '%' : ''}</td>`;
        }).join('');

        rowsHtml.push(`<tr style="border-top:2px solid #000;background:rgba(0,0,0,0.025);">
          <td style="padding:8px 4px;font-family:'Oswald',sans-serif;font-size:11px;font-weight:700;color:var(--muted);letter-spacing:0.4px;">ON - OFF</td>
          <td style="padding:8px;text-align:right;font-size:10px;color:var(--muted);">diff</td>
          ${diffCells}
        </tr>`);
      }

      container.innerHTML = `<div style="font-size:10px;color:var(--muted);margin-bottom:4px;">Play-by-Play WOWY Splits · Sub-row: Delta vs. G League Avg · Bottom row: ON - OFF</div>
        <div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;">
          <thead><tr style="border-bottom:2px solid #000;font-family:'Oswald',sans-serif;font-size:10.5px;color:var(--muted);">
            <th style="text-align:left;padding:4px;">LINEUP</th><th style="text-align:right;padding:4px 8px;">POSS</th>
            <th style="text-align:right;padding:4px 8px;">OFF</th><th style="text-align:right;padding:4px 8px;">DEF</th><th style="text-align:right;padding:4px 8px;">NET</th>
            <th style="text-align:right;padding:4px 8px;">OFF TS%</th><th style="text-align:right;padding:4px 8px;">OFF TOV%</th><th style="text-align:right;padding:4px 8px;">OFF ORB%</th>
            <th style="text-align:right;padding:4px 8px;">DEF TS%</th><th style="text-align:right;padding:4px 8px;">DEF TOV%</th><th style="text-align:right;padding:4px 8px;">DEF ORB%</th>
          </tr></thead>
          <tbody>${rowsHtml.join('')}</tbody>
        </table></div>`;
      return;
    }
  }

  function statsFromCombos(fivemanFiltered, ratingFiltered, pbpBucket) {
    // POSS: prefer PBP rotation (exact), fall back to 5-man lineups
    const fivePoss = fivemanFiltered.reduce((s,c)=>s+(c.POSS||0),0);
    const poss = pbpBucket?.POSS ?? fivePoss;
    const rPoss = ratingFiltered.reduce((s,c)=>s+(c.POSS||0),0);
    if (!poss && !rPoss) return null;
    const basePoss = rPoss || poss;
    const out = { POSS: poss || null };
    Object.entries(API_KEYS).forEach(([key, apiKey]) => {
      // Ratings: prefer PBP if available
      if (pbpBucket) {
        if (key==='OFF' && pbpBucket.OffRtg != null)      { out[key] = pbpBucket.OffRtg; return; }
        if (key==='DEF' && pbpBucket.DefRtg != null)      { out[key] = pbpBucket.DefRtg; return; }
        if (key==='NET' && pbpBucket.NetRtg != null)      { out[key] = pbpBucket.NetRtg; return; }
        const pbpKey = PBP_KEYS[key];
        if (pbpKey && pbpBucket[pbpKey] != null)           { out[key] = pbpBucket[pbpKey]; return; }
      }
      // Fall back to lineup combo weighted avg
      out[key] = basePoss
        ? ratingFiltered.reduce((s,c)=>s+((c[apiKey]||0)*(c.POSS||0)),0)/basePoss
        : null;
    });
    return out;
  }

  // League averages
  const leagueAvgs = {};
  if (cachedTeamStats?.slices?.all) {
    Object.entries(API_KEYS).forEach(([key, apiKey]) => {
      if (key==='POSS') return;
      const vals = cachedTeamStats.slices.all.map(t=>t[apiKey]).filter(v=>v!=null);
      if (vals.length) leagueAvgs[key] = vals.reduce((a,b)=>a+b,0)/vals.length;
    });
  }

  function fmtStat(key, val) {
    if (val==null) return '—';
    if (key==='POSS') return Math.round(val).toLocaleString();
    return PCT.has(key) ? (val*100).toFixed(1) : val.toFixed(1);
  }
  function deltaCell(key, val) {
    const avg = leagueAvgs[key];
    if (val==null||avg==null) return '<div style="font-size:8px;color:#aaa;">—</div>';
    // Both val and avg are raw API decimals (e.g. 0.13 for 13%)
    // Scale both the same way before comparing
    const scale = PCT.has(key) ? 100 : 1;
    const diff = (val * scale) - (avg * scale);
    const better = LB.has(key) ? diff<0 : diff>0;
    const sign = diff>=0 ? '+' : '';
    return `<div style="font-size:8px;color:${better?'#E6A817':'#aaa'};">${sign}${diff.toFixed(1)}${PCT.has(key)?'%':''}</div>`;
  }

  // Player photo circle — large Databallr style with OFF overlay
  function playerCircle(abbrev, isOn) {
    const entry = _wowyPlayers.find(p=>p.abbrev===abbrev||p.player===abbrev);
    const name  = entry ? (entry.player||abbrev).split(' ').pop() : abbrev;
    const url   = _wowyPhotoMap[abbrev] || _wowyPhotoMap[(abbrev||'').toLowerCase()] || null;
    const photoEl = url
      ? `<img src="${esc(url)}" style="width:52px;height:52px;border-radius:50%;object-fit:cover;object-position:top;display:block;${!isOn?'filter:grayscale(1);opacity:0.45;':''}" onerror="this.src='';this.style.display='none'">`
      : `<div style="width:52px;height:52px;border-radius:50%;background:#ddd;display:flex;align-items:center;justify-content:center;font-size:14px;font-weight:700;color:#888;${!isOn?'opacity:0.4;':''}">${esc(name[0]||'?')}</div>`;
    const offBadge = !isOn
      ? `<div style="position:absolute;inset:0;border-radius:50%;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;font-family:'Oswald',sans-serif;font-size:11px;font-weight:700;color:#fff;letter-spacing:.05em;">OFF</div>`
      : '';
    const ring = isOn ? `border:2px solid var(--blue);` : `border:2px solid #ccc;`;
    return `<div style="text-align:center;min-width:60px;">
      <div style="position:relative;display:inline-block;border-radius:50%;${ring}">${photoEl}${offBadge}</div>
      <div style="font-size:9px;font-weight:700;margin-top:3px;color:${isOn?'var(--text)':'var(--muted)'};">${esc(name)}</div>
    </div>`;
  }

  // Generate all 2^N combinations
  const N = selected.length;
  const combos = [];
  for (let mask=(1<<N)-1; mask>=0; mask--) {
    const onSet  = selected.filter((_,i)=>  (mask>>(i))&1);
    const offSet = selected.filter((_,i)=>!((mask>>(i))&1));
    const filterFn = c => {
      const ps=getPlayers(c);
      return onSet.every(a=>ps.includes(a)) && offSet.every(a=>!ps.includes(a));
    };
    // For 1 player: use their PBP wowy bucket
    // For 2 players: use pre-computed duo combo PBP stats
    let pbpBucket = null;
    if (selected.length === 1) {
      const abbrev = selected[0];
      const wowyE  = _wowyPlayers.find(p=>p.abbrev===abbrev||p.player===abbrev);
      pbpBucket = onSet.length===1 ? wowyE?.with : wowyE?.without;
    } else if (selected.length >= 2) {
      const comboWowy = d.combo_wowy || [];
      const selNames = selected.map(a => {
        const e = _wowyPlayers.find(p=>p.abbrev===a||p.player===a);
        return e?.player || a;
      });
      const selSet = new Set(selNames);

      if (selected.length === 2) {
        // Exact duo lookup from pre-computed combo_wowy
        const comboEntry = comboWowy.find(c => {
          const ps = c.players || [];
          return ps.length === 2 && ps.every(n => selSet.has(n));
        });
        if (comboEntry) {
          const key = (comboEntry.players || []).map(n => {
            const abbrev = selected[selNames.indexOf(n)];
            return onSet.includes(abbrev) ? '1' : '0';
          }).join('');
          pbpBucket = comboEntry.combos?.[key] || null;
        }
      } else {
        // 3+ players: use individual PBP data for the player with least POSS in this bucket
        // as the best single-player approximation of the intersection
        const bucketKey = onSet.length === selected.length ? 'with' : 'without';
        const entries = selNames.map(n => _wowyPlayers.find(p=>p.player===n)).filter(Boolean);
        if (entries.length === selected.length) {
          // Use the entry with fewest POSS (tightest constraint)
          const minimal = entries.reduce((a,b) =>
            (a[bucketKey]?.POSS||0) < (b[bucketKey]?.POSS||0) ? a : b
          );
          pbpBucket = minimal[bucketKey] || null;
        }
      }
    }
    const stats = statsFromCombos(fivemanCombos.filter(filterFn), ratingCombos.filter(filterFn), pbpBucket);
    if (mask === (1<<N)-1) showWowyDiag(selected, d, pbpBucket); // show diag for all-on row
    const comboObj = {}; selected.forEach((_,i)=>{ comboObj[selected[i]]=!!((mask>>i)&1); });
    combos.push({ comboObj, stats, isAll: mask===(1<<N)-1, isNone: mask===0 });
  }

  // Stat columns config
  const COLS = [
    { key:'POSS',    label:'POSS' },
    { key:'OFF',     label:'OFF'  },
    { key:'DEF',     label:'DEF'  },
    { key:'NET',     label:'NET'  },
    null,
    { key:'OFF TS%', label:'OFF TS%' },
    { key:'OFF TOV%', label:'OFF TOV%' },
    { key:'OFF ORB%', label:'OFF ORB%' },
    null,
    { key:'DEF TS%', label:'DEF TS%' },
    { key:'DEF TOV%', label:'DEF TOV%' },
    { key:'DEF ORB%', label:'DEF ORB%' },
  ];

  const colHdrs = COLS.map(c => c
    ? `<th style="font-size:9px;color:var(--muted);padding:4px 6px;text-align:right;white-space:nowrap;border-bottom:2px solid #000;">${c.label}</th>`
    : `<th style="width:8px;border-bottom:2px solid #000;"></th>`
  ).join('');

  const rows = combos.map(({comboObj, stats, isAll, isNone}) => {
    const photos = selected.map(a=>playerCircle(a, comboObj[a])).join('');
    const bg = isAll ? 'background:#f4f8ff;' : isNone ? 'background:#fafafa;' : '';

    const cells = COLS.map(c => {
      if (!c) return `<td style="border-left:1px solid var(--border);"></td>`;
      const val = stats?.[c.key] ?? null;
      let mainStyle = '';
      if (c.key==='NET') mainStyle = val!=null ? (val>=0?'color:var(--green);font-weight:700;':'color:var(--red);font-weight:700;') : '';
      else if (c.key==='OFF'||c.key==='DEF') mainStyle = 'font-weight:700;';
      return `<td style="padding:4px 6px;text-align:right;vertical-align:top;">
        <div style="font-size:11px;${mainStyle}">${fmtStat(c.key,val)}</div>
        ${c.key!=='POSS'?deltaCell(c.key,val):''}
      </td>`;
    }).join('');

    return `<tr style="border-bottom:1px solid var(--border);${bg}">
      <td style="padding:8px 6px;">
        <div style="display:flex;gap:6px;align-items:flex-end;">${photos}</div>
      </td>
      ${cells}
    </tr>`;
  }).join('');

  container.innerHTML = `
    <div style="font-size:9px;color:var(--muted);margin-bottom:6px;">Lineup combo weighted avg Â· Î” vs. league avg</div>
    <div style="overflow-x:auto;">
      <table style="border-collapse:collapse;width:100%;">
        <thead><tr>
          <th style="border-bottom:2px solid #000;padding:4px 6px;text-align:left;font-size:9px;color:var(--muted);">LINEUP</th>
          ${colHdrs}
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

async function renderWowyInit() {
  try {
    const [d, ld] = await Promise.all([
      loadMexData(),
      fetch(LINEUP_DATA_PATH() + '?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
    ]);
    window._wowyLineupData = ld;

    const sel = document.getElementById('wowyPlayerSelect');
    if (sel.options.length === 1) {
      // Use players from mex_data (full names) with abbrev lookup from playerXref
      const xref = ld?.playerXref || {};
      // Build abbrev -> full name map from xref
      const abbrevToFull = Object.fromEntries(
        Object.entries(xref).filter(([,v]) => v).map(([abbrev, info]) => [abbrev, info.name || abbrev])
      );
      // Fall back: collect all abbrevs from duo GROUP_NAME if not in xref
      const abbrevs = new Set(Object.keys(abbrevToFull));
      (ld?.duos || []).forEach(c => {
        (c.GROUP_NAME || '').split(' - ').forEach(n => { if(n.trim()) abbrevs.add(n.trim()); });
      });
      [...abbrevs].sort((a, b) => {
        const na = abbrevToFull[a] || a;
        const nb = abbrevToFull[b] || b;
        return na.localeCompare(nb);
      }).forEach(abbrev => {
        const opt = document.createElement('option');
        opt.value = abbrev;
        opt.textContent = abbrevToFull[abbrev] || abbrev;
        sel.appendChild(opt);
      });
    }
    (document.getElementById('wowyResults') || document.getElementById('wowyContent')).innerHTML =
      '<div style="color:var(--muted);font-size:12px;">Select a player above.</div>';
  } catch(e) {
    (document.getElementById('wowyResults') || document.getElementById('wowyContent')).innerHTML =
      `<div style="color:var(--red);font-size:12px;">Could not load WOWY data: ${esc(e.message)}</div>`;
  }
}

async function renderWowy(abbrev) {
  if (!abbrev) abbrev = document.getElementById('wowyPlayerSelect')?.value || '';
  const container = (document.getElementById('wowyResults') || document.getElementById('wowyContent'));
  if (!abbrev) { container.innerHTML = '<div style="color:var(--muted);font-size:12px;">Select a player above.</div>'; return; }

  const ld = window._wowyLineupData;
  if (!ld) { container.innerHTML = '<div style="color:var(--muted);font-size:12px;">Loadingâ€¦</div>'; return; }

  const xref = ld.playerXref || {};
  const playerInfo = xref[abbrev] || {};
  const playerName = playerInfo.name || abbrev;
  const photoUrl = playerInfo.photoUrl || null;

  const d = await loadMexData();

  // Use the pre-computed wowy array from mex_data (built by fetch script)
  const wowyEntry = (d.wowy || []).find(p =>
    p.abbrev === abbrev || p.player === abbrev || p.player === playerName
  );

  const STATS = [
    { key: 'OffRtg',  label: 'OFF',      pct: false, lowerBetter: false },
    { key: 'DefRtg',  label: 'DEF',      pct: false, lowerBetter: true  },
    { key: 'NetRtg',  label: 'NET',      pct: false, lowerBetter: false },
    { key: 'eFG%',    label: 'eFG%',     pct: true,  lowerBetter: false },
    { key: 'TOV%',    label: 'TOV%',     pct: true,  lowerBetter: true  },
    { key: 'OREB%',   label: 'OREB%',    pct: true,  lowerBetter: false },
    { key: 'OppeFG%', label: 'Opp eFG%', pct: true,  lowerBetter: true  },
  ];

  // League averages from team_stats.json all slice
  const leagueAvgMap = { OffRtg:'OFF_RATING', DefRtg:'DEF_RATING', NetRtg:'NET_RATING',
                         'eFG%':'EFG_PCT', 'TOV%':'TM_TOV_PCT', 'OREB%':'OREB_PCT', 'OppeFG%':'OPP_EFG_PCT' };
  const leagueAvgs = {};
  if (cachedTeamStats?.slices?.all) {
    const teams = cachedTeamStats.slices.all;
    STATS.forEach(s => {
      const apiKey = leagueAvgMap[s.key];
      if (!apiKey) return;
      const vals = teams.map(t => t[apiKey]).filter(v => v != null);
      if (vals.length) leagueAvgs[s.key] = vals.reduce((a,b) => a+b, 0) / vals.length * (s.pct ? 100 : 1);
    });
  }

  let onRow  = wowyEntry ? { ...wowyEntry.with,    MIN: wowyEntry.with?.POSS,    _isPoss: true } : null;
  let offRow = wowyEntry ? { ...wowyEntry.without,  MIN: wowyEntry.without?.POSS, _isPoss: true } : null;
  const dataSource = wowyEntry
    ? (wowyEntry.rating_source === '5man' ? '5-man lineup data (exact)' : 'duo lineup weighted avg')
    : null;

  if (!onRow || !offRow) {
    container.innerHTML = `<div style="color:var(--muted);font-size:12px;">
      No WOWY data for ${esc(playerName)}. Re-run fetch_lineup_data.py to update mex_data.json.
    </div>`;
    return;
  }

  function fmt(key, val, pct) {
    if (val == null) return '—';
    return pct ? (val * 100).toFixed(1) + '%' : val.toFixed(1);
  }

  function delta(key, val, pct, lb) {
    const avg = leagueAvgs[key];
    if (val == null || avg == null) return '';
    // val is raw (0-1 for pct), avg is already scaled (* 100 in leagueAvgs)
    const scaledVal = pct ? val * 100 : val;
    const diff = scaledVal - avg;
    const better = lb ? diff < 0 : diff > 0;
    const sign = diff >= 0 ? '+' : '';
    const dispDiff = diff.toFixed(1) + (pct ? '%' : '');
    return `<div style="font-size:9px;color:${better?'#E6A817':'#888'};margin-top:1px;">${sign}${dispDiff}</div>`;
  }

  function photoHtml(active) {
    const img = photoUrl
      ? `<img src="${esc(photoUrl)}" referrerpolicy="no-referrer" style="width:48px;height:48px;border-radius:50%;object-fit:cover;object-position:top;${active?'':'filter:grayscale(1);opacity:0.5;'}">`
      : `<div style="width:48px;height:48px;border-radius:50%;background:#ddd;display:flex;align-items:center;justify-content:center;font-size:10px;color:#888;">${active?'ON':'OFF'}</div>`;
    return `<div style="text-align:center;margin-right:10px;">
      <div style="position:relative;display:inline-block;">
        ${img}
        ${active ? '' : '<div style="position:absolute;inset:0;border-radius:50%;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;font-size:9px;font-weight:700;color:#fff;">OFF</div>'}
      </div>
      <div style="font-size:10px;color:var(--muted);margin-top:2px;">${esc(playerName.split(' ').pop())}</div>
    </div>`;
  }

  function buildRow(row, active) {
    const vol = row.MIN != null ? Number(row.MIN).toFixed(0) : '—';
    const volLabel = row._isPoss ? 'poss' : 'min';
    return `<tr style="border-bottom:1px solid var(--border);">
      <td style="padding:8px 4px 8px 0;">${photoHtml(active)}</td>
      <td style="padding:4px 8px;text-align:right;font-size:11px;">
        <div style="font-weight:700;">${vol}</div>
        <div style="font-size:9px;color:var(--muted);">${volLabel}</div>
      </td>
      ${STATS.map(s => {
        const val = row[s.key];
        const netC = s.key === 'NetRtg' ? (val >= 0 ? 'color:var(--green);' : 'color:var(--red);') : '';
        const dispVal = val == null ? '—' : (s.pct ? (val * 100).toFixed(1) + '%' : val.toFixed(1));
        return `<td style="padding:4px 8px;text-align:right;">
          <div style="font-size:12px;font-weight:600;${netC}">${dispVal}</div>
          ${delta(s.key, val, s.pct, s.lowerBetter)}
        </td>`;
      }).join('')}
    </tr>`;
  }

  function buildDiffRow() {
    return `<tr style="border-top:2px solid #000;">
      <td style="padding:6px 4px;font-size:11px;font-weight:700;color:var(--muted);">ON - OFF</td>
      <td></td>
      ${STATS.map(s => {
        const on  = onRow[s.key];
        const off = offRow[s.key];
        if (on == null || off == null) return `<td style="text-align:right;font-size:11px;">—</td>`;
        const diff = on - off;
        const better = s.lowerBetter ? diff < 0 : diff > 0;
        const sign = diff >= 0 ? '+' : '';
        const disp = s.pct ? (diff * 100).toFixed(1) + '%' : diff.toFixed(1);
        return `<td style="text-align:right;padding:4px 8px;">
          <span style="font-size:12px;font-weight:700;color:${better?'#E6A817':'#888'};">${sign}${disp}</span>
        </td>`;
      }).join('')}
    </tr>`;
  }

  const colHeaders = `<tr style="border-bottom:1px solid var(--border);">
    <th style="text-align:left;font-size:10px;color:var(--muted);padding:4px 4px 6px;">LINEUP</th>
    <th style="text-align:right;font-size:10px;color:var(--muted);padding:4px 8px 6px;">POSS</th>
    ${STATS.map(s => `<th style="text-align:right;font-size:10px;color:var(--muted);padding:4px 8px 6px;white-space:nowrap;">${s.label}</th>`).join('')}
  </tr>`;

  container.innerHTML = `
    <div style="font-size:10px;color:var(--muted);margin-bottom:8px;">
      Source: ${esc(dataSource)} Â· subscripts vs. league average
    </div>
    <div style="overflow-x:auto;">
      <table style="width:100%;border-collapse:collapse;">
        <thead>${colHeaders}</thead>
        <tbody>
          ${buildRow(onRow,  true)}
          ${buildRow(offRow, false)}
          ${buildDiffRow()}
        </tbody>
      </table>
    </div>`;
}

function buildWowyMiniTable(rows) {
  if (!rows.length) return '<div style="color:var(--muted);font-size:11px;">No combinations.</div>';
  const cols = ['lineup','POSS','NetRtg','OffRtg','DefRtg','TS%','TOV%','OREB%'];
  return `<table style="width:100%;border-collapse:collapse;font-size:11px;">
    <thead><tr>${cols.map(c=>`<th style="background:var(--surface);padding:3px 8px;border-bottom:1px solid var(--border);text-align:${c==='lineup'?'left':'right'};color:var(--muted);">${c}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(r=>`<tr>${cols.map(c=>{
      const v=r[c];
      const disp = v==null?'—':typeof v==='number'?v.toFixed(1):v;
      const color = c==='NetRtg'?(Number(v)>=0?'var(--green)':'var(--red)'):'';
      return `<td style="padding:2px 8px;border-bottom:1px solid var(--border);text-align:${c==='lineup'?'left':'right'};${color?'color:'+color+';font-weight:700;':''}">${disp}</td>`;
    }).join('')}</tr>`).join('')}</tbody>
  </table>`;
}

function renderLabContent(data, minMins) {
  window._lastLabData = data;
  const inner = document.getElementById('lineupLabInner');
  // Render full sortable tables for each group size with the given min-minutes filter
  const tiers = [
    { key: 'duos',    n: 2, label: 'Duos' },
    { key: 'trios',   n: 3, label: 'Trios' },
    { key: 'quads',   n: 4, label: 'Quads' },
    { key: 'fiveman', n: 5, label: '5-Man Units' },
  ];
  inner.innerHTML = tiers.map(t => {
    const rows = (data[t.key] || []).filter(c => getPoss(c) >= minMins).sort((a, b) => b.NET_RATING - a.NET_RATING);
    if (!rows.length) return `<div style="margin-bottom:14px;"><div style="font-weight:700;margin-bottom:4px;">${t.label}</div><div style="color:var(--muted);font-size:11px;">No combinations meet the minutes threshold.</div></div>`;
    return `<div style="margin-bottom:18px;">
      <div style="font-weight:700;font-size:14px;margin-bottom:6px;">${t.label} (${rows.length} combinations, ${minMins}+ min)</div>
      <div style="overflow-x:auto;">${buildFullTable(rows, 0)}</div>
    </div>`;
  }).join('');
}

MIN_MINUTES = 25; // user-controlled via slider, shared across all tiers

function esc(s) {
  const d = document.createElement('div');
  d.textContent = String(s ?? '');
  return d.innerHTML;
}

function ordinal(n) {
  const s = ['th','st','nd','rd'], v = n % 100;
  return n + (s[(v-20)%10] || s[v] || s[0]);
}

function fmt(v, dp=1) {
  if (v == null) return '—';
  return (v >= 0 ? '+' : '') + Number(v).toFixed(dp);
}

// Person silhouette SVG (fallback when no photo)
function personSvg(size=22) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="#111">
    <circle cx="12" cy="7.5" r="4.5"/>
    <path d="M3.5 21c0-4.7 3.8-8.5 8.5-8.5s8.5 3.8 8.5 8.5"/>
  </svg>`;
}

// Photo or silhouette for a single player, optionally linked to their profile
function playerIcon(abbrevName, size=22, linkToProfile=false) {
  const photo = photoForLineupName(abbrevName);
  const id = idForLineupName(abbrevName);
  const imgHtml = photo
    ? `<img src="${esc(photo)}" alt="${esc(abbrevName)}"
        style="width:${size}px;height:${size}px;border-radius:50%;object-fit:cover;object-position:top;"
        onerror="this.style.display='none'">`
    : personSvg(size);
  if (linkToProfile && id) {
    return `<a href="player.html?id=${esc(id)}" title="${esc(abbrevName)}" onclick="event.stopPropagation()">${imgHtml}</a>`;
  }
  return imgHtml;
}

// Group icons using real player names from the combo, each linking to their profile
function groupIcons(names, size=22) {
  if (!names || !names.length) {
    return `<div class="lc-icons">${Array(2).fill(personSvg(size)).join('')}</div>`;
  }
  return `<div class="lc-icons">${names.map(n => playerIcon(n, size, true)).join('')}</div>`;
}

function rotationPersonSvg(size=28) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="#111">
    <circle cx="12" cy="7.5" r="4.5"/>
    <path d="M3.5 21c0-4.7 3.8-8.5 8.5-8.5s8.5 3.8 8.5 8.5"/>
  </svg>`;
}

function buildRotationPlayer(name, mins) {
  const icon = name && name !== '—'
    ? playerIcon(name, 32)
    : rotationPersonSvg(32);
  return `<div class="rot-player">
    ${icon}
    <span class="rot-player-mins">${mins}</span>
    <span class="rot-player-name">${esc(name)}</span>
  </div>`;
}

function buildLineupCard(combo, n) {
  const names = combo.GROUP_NAME.split(' - ').map(p => p.trim());
  const lastNames = names.map(p => {
    const pts = p.split(' ');
    return pts.length > 1 ? pts.slice(1).join(' ') : pts[0];
  });
  const poss = Math.round(getPoss(combo));
  const net = Number(combo.NET_RATING || 0);
  const netStr = (net >= 0 ? '+' : '') + net.toFixed(1) + ' net rating';
  const ortg = Math.round(Number(combo.OFF_RATING || 0));
  const drtg = Math.round(Number(combo.DEF_RATING || 0));
  const ato = Number(combo.AST_TO || 0).toFixed(2);
  const p3ar = combo.FG3A_RATE != null
    ? Math.round(Number(combo.FG3A_RATE) * 100) + ' 3PAr'
    : Math.round(Number(combo.EFG_PCT || 0) * 100) + ' eFG%';
  const ftr = combo.FTA_RATE != null
    ? Math.round(Number(combo.FTA_RATE) * 100) + ' FTr'
    : Math.round(Number(combo.TS_PCT || combo.EFG_PCT || 0) * 100) + ' TS%';
  const iconSize = n <= 2 ? 46 : n === 3 ? 33 : n === 4 ? 26 : 21;
  const href = 'shotcharts.html?on=' + encodeURIComponent(names.join(','));

  return [
    '<div class="duo-showcase-card" onclick="window.location.href=\'' + href + '\'">',
    '  <div style="display:flex;justify-content:center;">' + groupIcons(names, iconSize) + '</div>',
    '  <div class="duo-showcase-names">' + lastNames.map(ln => '<span>' + esc(ln) + '</span>').join('') + '</div>',
    '  <div class="duo-showcase-line">' + poss + ' Possessions</div>',
    '  <div class="duo-showcase-line">' + netStr + '</div>',
    '  <div class="duo-showcase-line">' + ortg + ' ortg/' + drtg + ' drtg</div>',
    '  <div class="duo-showcase-sub">' + ato + ' a:to/' + p3ar + '/' + ftr + '</div>',
    '</div>'
  ].join(String.fromCharCode(10));
}

function buildTier(tierName, bestCombos, worstCombos, n, allCombos, minMins, tierId) {
  const n_cards = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--lineup-cards-per-row')) || 5;
  const bestCards = bestCombos.slice(0, n_cards).map(c => buildLineupCard(c, n)).join('');
  const worstCards = worstCombos.slice(0, n_cards).map(c => buildLineupCard(c, n)).join('');
  const tableHtml = buildFullTable(allCombos, minMins);
  return `<div class="lineup-tier">
    <div class="lineup-tier-cols">
      <div class="lineup-half">
        <div class="lineup-half-title best">${esc('best ' + tierName)}</div>
        <div class="lineup-cards-row">${bestCards}</div>
      </div>
      <div class="lineup-half">
        <div class="lineup-half-title worst">${esc('worst ' + tierName)}</div>
        <div class="lineup-cards-row">${worstCards}</div>
<div class="see-all-row" onclick="toggleTable(this.nextElementSibling.id)">See All...</div>
      </div>
    </div>
    <div class="full-table-wrap" id="${tierId}">${tableHtml}</div>
  </div>`;
}

function buildFullTable(combos, minMins) {
  const rows = combos.filter(c => getPoss(c) >= minMins).sort((a, b) => b.NET_RATING - a.NET_RATING);
  if (!rows.length) return '<div style="color:var(--muted);padding:6px;font-size:11px;">No combinations meet the minutes threshold.</div>';
  return `<table>
    <thead><tr><th>Lineup</th><th>Poss</th><th>GP</th><th>Net</th><th>OFF</th><th>DEF</th><th>EFG%</th><th>TOV%</th></tr></thead>
    <tbody>${rows.map(c => `<tr>
      <td>${esc(c.GROUP_NAME)}</td>
      <td>${Math.round(getPoss(c))}</td>
      <td>${c.GP}</td>
      <td style="color:${c.NET_RATING >= 0 ? 'var(--green)' : 'var(--red)'};font-weight:700;">${fmt(c.NET_RATING)}</td>
      <td>${(c.OFF_RATING||0).toFixed(1)}</td>
      <td>${(c.DEF_RATING||0).toFixed(1)}</td>
      <td>${((c.EFG_PCT||0)*100).toFixed(1)}</td>
      <td>${((c.TM_TOV_PCT||0)*100).toFixed(1)}</td>
    </tr>`).join('')}</tbody>
  </table>`;
}

function toggleTable(id) {
  document.getElementById(id).classList.toggle('open');
}

function openLineupLab(combo) {
  const modal = document.getElementById('lineupLabModal');
  const inner = document.getElementById('lineupLabInner');
  const players = combo.GROUP_NAME.split(' - ');
  inner.innerHTML = `
    <div style="font-size:14px;font-weight:700;margin-bottom:10px;color:var(--text);">${esc(combo.GROUP_NAME)}</div>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:8px;margin-bottom:12px;">
      ${[
        ['Net Rating', fmt(combo.NET_RATING)],
        ['Off Rating', (combo.OFF_RATING||0).toFixed(1)],
        ['Def Rating', (combo.DEF_RATING||0).toFixed(1)],
        ['Minutes', Math.round(combo.MIN)],
        ['GP', combo.GP],
        ['W-L', `${combo.W}-${combo.L}`],
        ['EFG%', ((combo.EFG_PCT||0)*100).toFixed(1)],
        ['TOV%', ((combo.TM_TOV_PCT||0)*100).toFixed(1)],
        ['OREB%', ((combo.OREB_PCT||0)*100).toFixed(1)],
        ['DREB%', ((combo.DREB_PCT||0)*100).toFixed(1)],
        ['AST/TO', (combo.AST_TO||0).toFixed(2)],
        ['PIE', (combo.PIE||0).toFixed(3)],
      ].map(([label, val]) => `<div style="background:var(--bg);padding:8px;border:1px solid var(--border);">
        <span style="color:var(--muted);font-size:10px;display:block;">${label}</span>
        <span style="font-weight:700;font-size:16px;color:var(--text);">${val}</span>
      </div>`).join('')}
    </div>`;
  modal.style.display = 'flex';
}

async function renderLineupContent(data) {
  window._lastLineupData = data;
  const container = document.getElementById('lineupContent');
  if (!container) return;

  // Build active roster lookup from players_index.json (onRoster === true)
  let activeKeys = window._activeRosterKeys || null;
  if (!activeKeys) {
    try {
      const idx = await loadBap();
      const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, '').trim();
      const keys = new Set();
      (idx || []).forEach(p => {
        if (!p || !p.onRoster || !p.name) return;
        const full = norm(p.name);
        keys.add(full);
        const pts = full.split(' ');
        if (pts.length >= 2) {
          keys.add(pts[0][0] + ' ' + pts.slice(1).join(' '));
          keys.add(pts[0][0] + ' ' + pts[pts.length - 1]);
        }
      });
      if (keys.size > 0) {
        activeKeys = keys;
        window._activeRosterKeys = keys;
      }
    } catch (e) {}
  }

  const tierSel = document.getElementById('lineupTierSelect');
  const sortSel = document.getElementById('lineupSortSelect');
  const tierKey = tierSel ? tierSel.value : 'duos';
  const sortKey = sortSel ? sortSel.value : 'poss';

  const tierMap = {
    duos:    { n: 2, label: 'Duos',  id: 'tbl-duo' },
    trios:   { n: 3, label: 'Trios', id: 'tbl-trio' },
    quads:   { n: 4, label: 'Quads', id: 'tbl-quad' },
    fiveman: { n: 5, label: '5-Man', id: 'tbl-five' },
  };
  const cfg = tierMap[tierKey] || tierMap.duos;
  const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, '').trim();

  let rawArr = [...(data[tierKey] || [])];
  if (activeKeys && activeKeys.size > 0) {
    rawArr = rawArr.filter(c => {
      const members = (c.GROUP_NAME || '').split(' - ').map(m => normName(m));
      return members.length > 0 && members.every(m => {
        if (activeKeys.has(m)) return true;
        const pts = m.split(' ');
        return pts.length >= 2 && activeKeys.has(pts[0][0] + ' ' + pts.slice(1).join(' '));
      });
    });
  }

  const sorters = {
    poss: (a, b) => getPoss(b) - getPoss(a),
    net:  (a, b) => (b.NET_RATING || 0) - (a.NET_RATING || 0),
    ortg: (a, b) => (b.OFF_RATING || 0) - (a.OFF_RATING || 0),
    drtg: (a, b) => (a.DEF_RATING || 0) - (b.DEF_RATING || 0),
    efg:  (a, b) => (b.EFG_PCT || 0) - (a.EFG_PCT || 0),
    ts:   (a, b) => (b.TS_PCT || b.EFG_PCT || 0) - (a.TS_PCT || a.EFG_PCT || 0),
  };
  rawArr.sort(sorters[sortKey] || sorters.poss);

  const pageSize = 4;
  const maxPage = Math.max(0, Math.ceil(rawArr.length / pageSize) - 1);
  window._lineupPage = Math.min(maxPage, Math.max(0, window._lineupPage || 0));
  const curPage = window._lineupPage;
  const start = curPage * pageSize;
  const pageItems = rawArr.slice(start, start + pageSize);

  const cardsHtml = pageItems.map(c => buildLineupCard(c, cfg.n)).join('');
  const tableHtml = buildFullTable(rawArr, 0);
  const prevCls = curPage <= 0 ? 'duo-prev-arrow disabled' : 'duo-prev-arrow';
  const nextCls = curPage >= maxPage ? 'duo-next-arrow disabled' : 'duo-next-arrow';

  container.innerHTML = [
    '<div class="duo-carousel-wrap">',
    '  <div class="' + prevCls + '" title="Previous 4" onclick="window._lineupPage=Math.max(0,(window._lineupPage||0)-1);renderLineupContent(window._lastLineupData)"></div>',
    '  <div class="duo-showcase-grid">' + cardsHtml + '</div>',
    '  <div class="' + nextCls + '" title="Next 4" onclick="window._lineupPage=Math.min(' + maxPage + ',(window._lineupPage||0)+1);renderLineupContent(window._lastLineupData)"></div>',
    '</div>',
    '<div class="see-all-row" style="margin-top:6px;" data-t="'+cfg.id+'" onclick="toggleTable(this.dataset.t)">See All '+cfg.label+'...</div>',
    '<div class="full-table-wrap" id="' + cfg.id + '">' + tableHtml + '</div>'
  ].join(String.fromCharCode(10));
}



function toggleNoteForm() {
  const f = document.getElementById('noteForm');
  if (!f) return;
  const open = f.style.display === 'none' || !f.style.display;
  f.style.display = open ? 'block' : 'none';
  if (open) document.getElementById('noteText')?.focus();
}

function submitStaffNote() {
  const bodyEl = document.getElementById('noteText');
  const authEl = document.getElementById('noteAuthor');
  const plyEl  = document.getElementById('notePlayer');
  const body = (bodyEl?.value || '').trim();
  if (!body) return;
  const author = (authEl?.value || '').trim() || 'Staff';
  const playerName = (plyEl?.value || '').trim();
  const slug = playerName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  let local = new Array();
  try { local = JSON.parse(localStorage.getItem('capitanes_staff_notes') || '[]'); } catch (e) {}
  local.unshift({
    playerId: slug || '',
    playerName: playerName || '',
    playerUrl: slug ? ('player.html?id=' + slug) : '',
    author,
    body,
    createdAt: new Date().toISOString(),
    _local: true
  });
  try { localStorage.setItem('capitanes_staff_notes', JSON.stringify(local)); } catch (e) {}
  if (bodyEl) bodyEl.value = '';
  if (plyEl) plyEl.value = '';
  const f = document.getElementById('noteForm');
  if (f) f.style.display = 'none';
  loadStaffNotes();
}

async function loadStaffNotes() {
  const feed = document.getElementById('staffFeed');
  if (!feed) return;
  let base = new Array();
  let idx = new Array();
  try {
    const [resp, idxResp] = await Promise.all([
      fetch(STAFF_PATH + '?v=' + Date.now()),
      fetch('data/players_index.json?v=' + Date.now()).catch(() => null)
    ]);
    if (resp.ok) {
      const notes = await resp.json();
      base = Array.isArray(notes) ? notes : (notes.comments || new Array());
    }
    if (idxResp && idxResp.ok) {
      idx = await idxResp.json();
    }
  } catch (e) {}

  const idToName = {};
  const dl = document.getElementById('notePlayerList');
  if (dl && !dl.options.length && Array.isArray(idx)) {
    idx.slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))).forEach(p => {
      if (!p?.name) return;
      const opt = document.createElement('option');
      opt.value = p.name;
      dl.appendChild(opt);
    });
  }
  (Array.isArray(idx) ? idx : new Array()).forEach(p => {
    if (p?.id != null && p?.name) idToName[String(p.id).toLowerCase()] = p.name;
  });

  const resolvePlayer = (n) => {
    if (n.playerName) return n.playerName;
    const pid = String(n.playerId || '').trim();
    if (!pid) return '';
    if (idToName[pid.toLowerCase()]) return idToName[pid.toLowerCase()];
    return pid.split('-').map(w => w ? (w.charAt(0).toUpperCase() + w.slice(1)) : '').join(' ');
  };

  let local = new Array();
  try { local = JSON.parse(localStorage.getItem('capitanes_staff_notes') || '[]'); } catch (e) {}
  const list = new Array(...local, ...base);
  if (!list.length) {
    feed.innerHTML = '<div style="color:var(--muted);font-size:11px;padding:4px 0;">No recent notes. Click + New Note to add one.</div>';
    return;
  }
  feed.innerHTML = list.slice(0, 19).map(n => {
    const pName = resolvePlayer(n);
    const pUrl = n.playerUrl || (n.playerId ? ('player.html?id=' + encodeURIComponent(n.playerId)) : '');
    const playerTag = pName
      ? (pUrl
          ? `<a href="${esc(pUrl)}" onclick="event.stopPropagation()" style="font-family:'Oswald',sans-serif;font-weight:700;font-size:11px;color:var(--blue);text-decoration:none;margin-right:5px;">${esc(pName)}</a>`
          : `<span style="font-family:'Oswald',sans-serif;font-weight:700;font-size:11px;color:var(--blue);margin-right:5px;">${esc(pName)}</span>`)
      : '';
    const full = n.body || '';
    const flat = full.replace(/\s+/g, ' ').trim();
    const excerpt = flat.slice(0, 115) + (flat.length > 115 ? '…' : '');
    const date = n.createdAt ? new Date(n.createdAt).toLocaleDateString('en-US', { month: 'numeric', day: 'numeric' }) : '';
    const meta = `<span class="staff-feed-meta"> — ${esc(n.author || '')}${date ? ' · ' + date : ''}</span>`;
    return `<div class="staff-feed-row" onclick="this.classList.toggle('expanded')">
      <span class="staff-feed-excerpt">${playerTag}${esc(excerpt)}${meta}</span>
      <span class="staff-feed-full" style="white-space:pre-line;">${playerTag}${esc(full)}${meta}</span>
    </div>`;
  }).join('');
}

// Rotation placeholder — 10 silhouettes with XX Minutes
async function buildRotationPlaceholders() {
  const r1 = document.getElementById('rotationRow1');
  const r2 = document.getElementById('rotationRow2');
  if (!r1 || !r2) return;

  try {
    const [d, idx, ld, sc] = await Promise.all([
      loadMexData(),
      loadBap().catch(() => new Array()),
      (window._wowyLineupData
        ? Promise.resolve(window._wowyLineupData)
        : fetch(LINEUP_DATA_PATH() + '?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null)),
      fetch('data/shot_charts_' + SEASON + '.json?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null)
    ]);

    const normKey = (s) => String(s || '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/[.,'?\-]/g, ' ')
      .split(/\s+/).filter(w => w && !/^(jr|sr|ii|iii|iv|v)$/.test(w)).join(' ');

    const photoMap = {};
    const registerPhoto = (nameStr, url) => {
      if (!nameStr || !url) return;
      const low = String(nameStr).trim().toLowerCase();
      const clean = normKey(nameStr);
      if (!photoMap[low]) photoMap[low] = url;
      if (clean && !photoMap[clean]) photoMap[clean] = url;
      const pts = clean.split(' ');
      if (pts.length >= 2) {
        const firstLast = `${pts.at(0)} ${pts.at(-1)}`;
        const initLast = `${pts.at(0).at(0)}. ${pts.at(-1)}`;
        if (!photoMap[firstLast]) photoMap[firstLast] = url;
        if (!photoMap[initLast]) photoMap[initLast] = url;
      }
    };

    Object.entries(ld?.playerXref || {}).forEach(([abbrev, info]) => {
      if (info?.photoUrl) {
        registerPhoto(abbrev, info.photoUrl);
        if (info.name) registerPhoto(info.name, info.photoUrl);
      }
    });
    (idx || new Array()).forEach(p => { if (p.name && p.photoUrl) registerPhoto(p.name, p.photoUrl); });
    const nameLookup = d.nameLookup || {};

    const games = (sc && Array.isArray(sc.games)) ? sc.games : new Array();
    const allPoss = (sc && Array.isArray(sc.poss)) ? sc.poss : new Array();
    const scPlayers = (sc && Array.isArray(sc.players)) ? sc.players : new Array();

    let rotList = new Array();
    let shiftSummary = '';

    if (games.length >= 2 && allPoss.length > 0 && scPlayers.length > 0) {
      const recentWindow = Math.min(5, Math.max(1, Math.floor(games.length / 2)));
      const recentGids = new Set(games.slice(0, recentWindow).map(g => String(g.id || g.gid)));
      const priorGids = new Set(games.slice(recentWindow).map(g => String(g.id || g.gid)));

      let recTot = 0, priTot = 0;
      const recCnt = {}, priCnt = {};
      allPoss.forEach(px => {
        const gid = String(px.gid || '');
        const onArr = px.on || new Array();
        if (recentGids.has(gid)) {
          recTot++;
          onArr.forEach(pid => { const k = Number(pid); recCnt[k] = (recCnt[k] || 0) + 1; });
        } else if (priorGids.has(gid)) {
          priTot++;
          onArr.forEach(pid => { const k = Number(pid); priCnt[k] = (priCnt[k] || 0) + 1; });
        }
      });

      const priorRanked = scPlayers
        .map(sp => ({ id: Number(sp.id), pct: priTot > 0 ? ((priCnt[Number(sp.id)] || 0) / priTot) * 100 : 0 }))
        .filter(x => x.pct > 0)
        .sort((a, b) => b.pct - a.pct);
      const priorTop10 = new Set(priorRanked.slice(0, 10).map(x => x.id));

      const merged = scPlayers.map(sp => {
        const pid = Number(sp.id);
        const recPct = recTot > 0 ? ((recCnt[pid] || 0) / recTot) * 100 : 0;
        const priPct = priTot > 0 ? ((priCnt[pid] || 0) / priTot) * 100 : 0;
        const delta = priTot > 0 ? (recPct - priPct) : 0;
        return {
          pid,
          fullName: sp.name || '',
          recPct,
          priPct,
          delta,
          isNew: priTot > 0 && recPct > 0 && !priorTop10.has(pid)
        };
      });

      rotList = merged.filter(x => x.recPct > 0).sort((a, b) => b.recPct - a.recPct).slice(0, 10);

      if (priTot > 0) {
        const risers = merged.filter(x => x.delta >= 4).sort((a, b) => b.delta - a.delta).slice(0, 3);
        const fallers = merged.filter(x => x.delta <= -4).sort((a, b) => a.delta - b.delta).slice(0, 3);
        const fmtShort = nm => { const pts = (nameLookup[nm] || nm).split(' '); return pts.length > 1 ? pts.at(0).at(0) + '. ' + pts.at(-1) : nm; };
        const upTxt = risers.length ? ('<span style="color:var(--blue);font-weight:700;">&#9650;</span> ' + risers.map(r => `${esc(fmtShort(r.fullName))} (+${r.delta.toFixed(0)}%)`).join(', ')) : '';
        const dnTxt = fallers.length ? ('<span style="color:var(--red);font-weight:700;">&#9660;</span> ' + fallers.map(f => `${esc(fmtShort(f.fullName))} (${f.delta.toFixed(0)}%)`).join(', ')) : '';
        if (upTxt || dnTxt) {
          shiftSummary = `<div style="margin-top:5px;padding-top:4px;border-top:1px solid var(--border);font-size:9.5px;line-height:1.3;text-align:center;color:var(--text);"><b>L${recentWindow} vs. Prior Shift:</b> ${new Array(upTxt, dnTxt).filter(Boolean).join(' &nbsp;|&nbsp; ')}</div>`;
        }
      }
    }

    if (rotList.length > 0) {
      function rotCard(item) {
        const displayName = nameLookup[item.fullName] || item.fullName;
        const parts = displayName.split(' ');
        const shortName = parts.length > 1 ? `${parts.at(0).at(0)}. ${parts.at(-1)}` : (parts.at(0) || '');
        const cleanDisp = normKey(displayName);
        const dPts = cleanDisp.split(' ');
        const flDisp = dPts.length >= 2 ? `${dPts.at(0)} ${dPts.at(-1)}` : cleanDisp;
        const photoUrl = photoMap[item.fullName.toLowerCase()]
          || photoMap[displayName.toLowerCase()]
          || photoMap[shortName.toLowerCase()]
          || photoMap[normKey(item.fullName)]
          || photoMap[cleanDisp]
          || photoMap[flDisp];
        const photo = photoUrl
          ? `<img src="${esc(photoUrl)}" style="width:36px;height:36px;border-radius:50%;object-fit:cover;object-position:top;display:block;margin:0 auto 1px;" onerror="this.style.display='none';this.nextElementSibling.style.display='block'"><svg width="36" height="36" viewBox="0 0 36 36" style="display:none;margin:0 auto 1px;"><circle cx="18" cy="13" r="8" fill="#999"/><ellipse cx="18" cy="32" rx="13" ry="9" fill="#999"/></svg>`
          : `<svg width="36" height="36" viewBox="0 0 36 36" style="display:block;margin:0 auto 1px;"><circle cx="18" cy="13" r="8" fill="#999"/><ellipse cx="18" cy="32" rx="13" ry="9" fill="#999"/></svg>`;
        const dRounded = Math.round(item.delta);
        const dCol = item.isNew ? 'var(--blue)' : (dRounded > 0 ? 'var(--blue)' : (dRounded < 0 ? 'var(--red)' : 'var(--muted)'));
        const dLabel = item.isNew ? 'NEW' : (dRounded === 0 ? '0%' : ((dRounded > 0 ? '+' : '') + dRounded + '%'));
        return `<div class="rot-player" title="Last ${Math.min(5, Math.max(1, Math.floor(games.length / 2)))}G: ${item.recPct.toFixed(1)}% poss | Prior: ${item.priPct.toFixed(1)}% poss">${photo}<span class="rot-player-mins">${item.recPct.toFixed(0)}% <span style="color:${dCol};font-weight:700;">(${dLabel})</span></span><span class="rot-player-name">${esc(shortName)}</span></div>`;
      }
      r1.innerHTML = rotList.slice(0, 5).map(rotCard).join('');
      r2.innerHTML = rotList.slice(5, 10).map(rotCard).join('');
      let noteEl = document.getElementById('rotationShiftNote');
      if (!noteEl && r2.parentElement) {
        noteEl = document.createElement('div');
        noteEl.id = 'rotationShiftNote';
        r2.parentElement.appendChild(noteEl);
      }
      if (noteEl) noteEl.innerHTML = shiftSummary;
      return;
    }
  } catch (e) {}

  for (let i = 0; i < 5; i++) r1.innerHTML += buildRotationPlayer('?', 'XX Min');
  for (let i = 0; i < 5; i++) r2.innerHTML += buildRotationPlayer('?', 'XX Min');
}

let TEAM_STATS_PATH = () => dataPath('team_stats');
const FOCUS_ABBREV = 'MXC';
let cachedTeamStats = null; // the full slices file, loaded once

function renderTeamRanks(data) {
  const mxc = (data.teams || []).find(t => t.TEAM_ID === 1612709931 || t.TEAM_ABBREVIATION === FOCUS_ABBREV);
  if (!mxc) return;
  const total = data.teams.length;

  function set(rankId, valId, rankKey, valKey, fmt) {
    const r = document.getElementById(rankId);
    const v = document.getElementById(valId);
    if (r) r.textContent = mxc[rankKey] != null ? ordinal(mxc[rankKey]) : '—';
    if (v && mxc[valKey] != null) v.textContent = ` (${fmt ? fmt(mxc[valKey]) : mxc[valKey]})`;
  }
  const pct = v => (v * 100).toFixed(1) + '%';
  const dec = v => Number(v).toFixed(1);
  set('r-ortg', 'v-ortg', 'OFF_RATING_RANK', 'OFF_RATING', dec);
  set('r-netrtg', 'v-netrtg', 'NET_RATING_RANK', 'NET_RATING', dec);
  set('r-drtg', 'v-drtg', 'DEF_RATING_RANK', 'DEF_RATING', dec);
  set('r-efg', 'v-efg', 'EFG_PCT_RANK', 'EFG_PCT', pct);
  set('r-tov', 'v-tov', 'TM_TOV_PCT_RANK', 'TM_TOV_PCT', pct);
  set('r-defg', 'v-defg', 'OPP_EFG_PCT_RANK', 'OPP_EFG_PCT', pct);
  set('r-dtov', 'v-dtov', 'OPP_TOV_PCT_RANK', 'OPP_TOV_PCT', pct);
  set('r-oreb', 'v-oreb', 'OREB_PCT_RANK', 'OREB_PCT', pct);
  set('r-dreb', 'v-dreb', 'DREB_PCT_RANK', 'DREB_PCT', pct);

  // Color ranks: good=blue, bad=red (bottom half), neutral=black
  ['r-ortg','r-netrtg','r-efg','r-oreb','r-dtov'].forEach(id => {
    const el = document.getElementById(id);
    const rank = parseInt(el?.textContent);
    if (el && rank) el.style.color = rank <= total/2 ? 'var(--blue)' : 'var(--red)';
  });
  ['r-drtg','r-tov','r-defg'].forEach(id => {
    const el = document.getElementById(id);
    const rank = parseInt(el?.textContent);
    if (el && rank) el.style.color = rank <= total/2 ? 'var(--blue)' : 'var(--red)';
  });
  document.getElementById('r-dreb').style.color = '';
}

async function loadRanksByDate() {
  const dateFrom = document.getElementById('rankDateFrom').value;
  const dateTo   = document.getElementById('rankDateTo').value;
  if (!dateFrom || !dateTo) return;

  // Reset dropdown to avoid confusion about which filter is active
  document.getElementById('rankSliceSelect').value = '';

  const url = (
    `https://stats.nba.com/stats/leaguedashteamstats`
    + `?LeagueID=20&Season=${SEASON}&SeasonType=Regular+Season`
    + `&PerMode=PerGame&PaceAdjust=N&PlusMinus=N&Rank=N`
    + `&MeasureType=Advanced`
    + `&Outcome=&Location=&Month=0&SeasonSegment=`
    + `&DateFrom=${dateFrom}&DateTo=${dateTo}&OpponentTeamID=0`
    + `&VsConference=&VsDivision=&GameSegment=&Period=0`
    + `&ShotClockRange=&LastNGames=0`
  );

  try {
    const resp = await nbaFetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    const rs = data.resultSets?.[0];
    if (!rs) throw new Error('No data');
    const hdrs = rs.headers;
    const teams = rs.rowSet.map(row => Object.fromEntries(hdrs.map((h, i) => [h, row[i]])));
    renderTeamRanks({ teams });
  } catch(e) {
    // CORS fallback: use cached data with a note
    const note = document.getElementById('r-netrtg');
    if (note) note.textContent = '—';
  }
}

async function loadRanks(slice) {
  slice = slice || 'all';
  try {
    if (!cachedTeamStats) {
      const resp = await fetch(TEAM_STATS_PATH() + '?v=' + Date.now());
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      cachedTeamStats = await resp.json();
    }
    const teams = cachedTeamStats.slices?.[slice];
    if (!teams) return; // slice not in file yet — silently leave dashes
    renderTeamRanks({ teams });
  } catch(e) {
    // silently leave ranks as dashes if file doesn't exist yet
  }
}

// Init season toggle
const seasonLabel = document.getElementById('seasonLabel');
if (seasonLabel) seasonLabel.textContent = SEASON;
const psTabEl = document.getElementById('pstab-inseason');
if (psTabEl) psTabEl.textContent = SEASON;
document.querySelectorAll('.season-btn').forEach(btn => {
  btn.classList.toggle('active', btn.dataset.season === SEASON);
});

buildRotationPlaceholders();
loadStaffNotes();
renderTrajectory();

// Load playerXref from players_index.json
fetch('data/players_index.json?v=' + Date.now())
  .then(r => r.ok ? r.json() : [])
  .then(idx => {
    (idx || []).forEach(p => {
      const parts = (p.name || '').split(/\s+/);
      if (parts.length >= 2) {
        const key = `${parts[0][0]}. ${parts[parts.length - 1]}`;
        playerXref[key] = { id: p.id, name: p.name, photoUrl: p.photoUrl };
      }
    });
  }).catch(() => {});

// Main page reads from lineup_data.json (all 4 group sizes from fetch script)
// Falls back to mex_data.json duos if lineup_data.json not yet committed
fetch(LINEUP_DATA_PATH() + '?v=' + Date.now())
  .then(r => {
    if (!r.ok) throw new Error('lineup_data.json not found — run fetch_lineup_data.py and commit the output');
    return r.json();
  })
  .then(d => {
    const data = {
      duos:    d.duos    || [],
      trios:   d.trios   || [],
      quads:   d.quads   || [],
      fiveman: d.fiveman || [],
    };
    // Merge playerXref from lineup_data.json if present
    if (d.playerXref) playerXref = { ...playerXref, ...Object.fromEntries(
      Object.entries(d.playerXref).filter(([,v]) => v).map(([k,v]) => [k, v])
    )};
    data._thresholds = {
      duos:    dynamicFloor(data.duos,    2),
      trios:   dynamicFloor(data.trios,   3),
      quads:   dynamicFloor(data.quads,   4),
      fiveman: dynamicFloor(data.fiveman, 5),
    };
    window._lastLineupData = data;
    populateLineupPlayerFilters(data);
    document.getElementById('lineupFetchStatus').textContent =
      `${data.duos.length} duos Â· ${data.trios.length} trios Â· ${data.quads.length} quads`;
    renderLineupContent(data);
  })
  .catch(e => {
    // Fallback: use mex_data.json duos while lineup_data.json isn't committed yet
    loadMexData().then(d => {
      renderTeamProfile(d);
      const normalize = c => ({
        GROUP_NAME: c.lineup, NET_RATING: c.NetRtg, OFF_RATING: c.OffRtg,
        DEF_RATING: c.DefRtg, MIN: c.MIN, GP: null,
        EFG_PCT: c['eFG%'] != null ? c['eFG%'] / 100 : null,
        TM_TOV_PCT: c['TOV%'] != null ? c['TOV%'] / 100 : null,
      });
      const duos = d.lineups.map(normalize);
      const data = { duos, trios: [], quads: [], fiveman: [],
        _thresholds: { duos: dynamicFloor(duos, 2), trios: 0, quads: 0, fiveman: 0 } };
      document.getElementById('lineupFetchStatus').textContent =
        `${duos.length} duos Â· trios/quads/5-man: commit lineup_data.json`;
      renderLineupContent(data);
    }).catch(() => {
      document.getElementById('lineupContent').innerHTML =
        `<div style="color:var(--red);font-size:12px;">Could not load lineup data: ${esc(e.message)}</div>`;
    });
  });

// Wire all filter controls — slider is client-side only, rest trigger a refetch
const minMinsSlider = document.getElementById('minMinsSlider');
if (minMinsSlider) {
  minMinsSlider.addEventListener('input', function() {
    const lbl = document.getElementById('minMinsLabel');
    if (lbl) lbl.textContent = this.value;
    if (window._lastLineupData) renderLineupContent(window._lastLineupData, Number(this.value));
  });
}

// Lab filter controls — trigger a new fetch when any filter changes
document.querySelectorAll('.lab-filter').forEach(el => el.addEventListener('change', triggerLabFetch));
const labMinsSlider = document.getElementById('labMinsSlider');
if (labMinsSlider) {
  labMinsSlider.addEventListener('input', function() {
    const lbl = document.getElementById('labMinsLabel');
    if (lbl) lbl.textContent = this.value;
    if (window._lastLabData) renderLabContent(window._lastLabData, Number(this.value));
  });
}

function switchSeason(season) {
  if (season === SEASON) return;
  SEASON = season;
  localStorage.setItem('capitanes_season', season);
  // Clear all caches
  mexData = null;
  cachedTeamStats = null;
  window._wowyLineupData = null;
  window._labEverOpened = false;
  // Update active button state
  document.querySelectorAll('.season-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.season === season);
  });
  // Update season label and inseason tab
  const lbl = document.getElementById('seasonLabel');
  if (lbl) lbl.textContent = season;
  const psTabInseason = document.getElementById('pstab-inseason');
  if (psTabInseason) psTabInseason.textContent = season;
  // Re-render all sections
  loadStaffNotes();
  loadRanks('all');
  renderTrajectory();
  document.getElementById('lineupFetchStatus').textContent = 'Loadingâ€¦';
  document.getElementById('lineupContent').innerHTML = '';
  // Re-fetch lineup data for new season
  fetch(LINEUP_DATA_PATH() + '?v=' + Date.now())
    .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then(d => {
      const data = { duos: d.duos||[], trios: d.trios||[], quads: d.quads||[], fiveman: d.fiveman||[] };
      if (d.playerXref) playerXref = { ...playerXref, ...Object.fromEntries(
        Object.entries(d.playerXref).filter(([,v]) => v).map(([k,v]) => [k,v])
      )};
      data._thresholds = {
        duos: dynamicFloor(data.duos, 2), trios: dynamicFloor(data.trios, 3),
        quads: dynamicFloor(data.quads, 4), fiveman: dynamicFloor(data.fiveman, 5),
      };
      document.getElementById('lineupFetchStatus').textContent =
        `${data.duos.length} duos Â· ${data.trios.length} trios Â· ${data.quads.length} quads`;
      renderLineupContent(data);
    })
    .catch(e => {
      document.getElementById('lineupContent').innerHTML =
        `<div style="color:var(--red);font-size:12px;">No ${SEASON} lineup data yet — run fetch_lineup_data.py ${SEASON}</div>`;
      document.getElementById('lineupFetchStatus').textContent = '';
    });
}

function populateLineupPlayerFilters(data) {
  const players = new Set();
  (data.duos || []).forEach(c => {
    (c.GROUP_NAME || '').split(' - ').forEach(n => { if(n.trim()) players.add(n.trim()); });
  });
  ['lineupWithFilter','lineupWithoutFilter'].forEach(id => {
    const sel = document.getElementById(id);
    if (!sel) return;
    const cur = sel.value;
    while (sel.options.length > 1) sel.remove(1);
    [...players].sort().forEach(p => {
      const opt = document.createElement('option');
      opt.value = p; opt.textContent = p;
      sel.appendChild(opt);
    });
    if (cur) sel.value = cur;
  });
}

function applyLineupFilters() {
  if (!window._lastLineupData) return;
  const withPlayer    = document.getElementById('lineupWithFilter')?.value    || '';
  const withoutPlayer = document.getElementById('lineupWithoutFilter')?.value || '';
  const floorMode     = document.getElementById('lineupFloorMode')?.value     || 'dynamic';

  function matchesFilters(combo) {
    const players = (combo.GROUP_NAME || '').split(' - ').map(n => n.trim());
    if (withPlayer    && !players.includes(withPlayer))    return false;
    if (withoutPlayer &&  players.includes(withoutPlayer)) return false;
    return true;
  }

  const base = window._lastLineupData;
  const filtered = {
    duos:    (base.duos    || []).filter(matchesFilters),
    trios:   (base.trios   || []).filter(matchesFilters),
    quads:   (base.quads   || []).filter(matchesFilters),
    fiveman: (base.fiveman || []).filter(matchesFilters),
  };

  // Compute thresholds for filtered data
  function getFloor(rows, groupSize) {
    if (floorMode === 'dynamic') return dynamicFloor(rows, groupSize);
    return Number(floorMode);
  }

  filtered._thresholds = {
    duos:    getFloor(filtered.duos,    2),
    trios:   getFloor(filtered.trios,   3),
    quads:   getFloor(filtered.quads,   4),
    fiveman: getFloor(filtered.fiveman, 5),
  };

  renderLineupContent(filtered);
}

// â”€â”€ Best Available Players â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
let _bapData = null;
const _bapActiveCats = new Set(['twoway', 'latino', 'gleague', 'notes', 'hidesigned', 'lnbp', 'hightier', 'midtier', 'lowtier']);

async function loadBap() {
  if (_bapData) return _bapData;
  const r = await fetch('data/players_index.json?v=' + Date.now());
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  _bapData = await r.json();
  return _bapData;
}

function toggleBapCat(cat, btn) {
  if (_bapActiveCats.has(cat)) {
    _bapActiveCats.delete(cat);
    btn.classList.add('off');
  } else {
    _bapActiveCats.add(cat);
    btn.classList.remove('off');
  }
  renderBap();
}

function bapNameHtml(p) {
  const name = esc(p.name || '');
  if (p.onRoster) return `<span style="background:var(--yellow);color:var(--blue);padding:0 2px;">${name}</span>`;
  if (p.trainingCampInvite) return `<span style="background:var(--blue);color:var(--yellow);padding:0 2px;">${name}</span>`;
  return name;
}

function bapRankRow(rank, p) {
  const twBadge = p._isTwoWay
    ? ` <span style="font-size:8.5px;font-weight:700;color:#1631FF;background:#EEF4FB;padding:0 3px;border:1px solid #B8D0F0;">2W/E10</span>`
    : (p._leagueTag ? ` <span style="font-size:8.5px;font-weight:700;color:#0f172a;background:#f1f5f9;padding:0 3px;border:1px solid #cbd5e1;">${esc(p._leagueTag)}</span>` : '');
  const noteBadge = p._hasNote
    ? ` <span style="font-size:8.5px;font-weight:700;color:#854D0E;background:#FEF9C3;padding:0 3px;border:1px solid #FDE047;">NOTE</span>`
    : '';
  const metaParts = new Array(p._currentTeam || '', p._ht || '').filter(Boolean);
  const teamTag = metaParts.length
    ? ` <span style="font-size:9px;color:var(--muted);">(${esc(metaParts.join(' ? '))})</span>`
    : '';
  return `<a href="player.html?id=${esc(p.id)}" title="${esc(p.availabilityNote || '')}" style="font-size:11px;line-height:1.4;display:block;color:inherit;text-decoration:none;">
    <span style="margin-right:3px;color:var(--muted);">${rank}.</span>${bapNameHtml(p)}${twBadge}${noteBadge}${teamTag}
  </a>`;
}

function bapRenderBoard(title, list, href) {
  const rows = list.length
    ? list.map((p, i) => bapRankRow(i + 1, p)).join('')
    : `<div style="font-size:11px;color:var(--muted);">None yet.</div>`;
  return `<div>
    <div style="font-size:11px;font-weight:700;border-bottom:1px solid var(--border);padding-bottom:2px;margin-bottom:3px;">
      ${esc(title)}<a href="${esc(href)}" style="font-size:9px;font-weight:600;text-decoration:underline;margin-left:4px;color:inherit;">(Show All)</a>
    </div>
    <div style="max-height:var(--board-row-height);overflow-y:auto;">${rows}</div>
  </div>`;
}

async function renderBap() {
  const container = document.getElementById('bapBoards');
  if (!container) return;
  try {
    const all = await loadBap();

    // Load exact G League roster file (name -> team abbrev lookup)
    const rosterResp = await fetch(`data/gleague_roster_${SEASON}.json?v=` + Date.now());
    const rosterData = rosterResp.ok ? await rosterResp.json() : null;
    const nameToTeam = rosterData?.nameToTeam || {}; // lowercase name -> team abbrev

    // Load league lineup data for possession counts
    const llResp = await fetch(dataPath('lineup_league') + '?v=' + Date.now());
    const llData = llResp.ok ? await llResp.json() : null;

    // Compute total poss per player from league duos using exact name lookup
    // Build full-name -> poss map via playerXref in lineup_data
    const ldResp = await fetch(dataPath('lineup_data') + '?v=' + Date.now());
    const ldData = ldResp.ok ? await ldResp.json() : {};
    const xref = ldData.playerXref || {};

    // Map full name (lowercase) -> total poss across all duos
    const namePoss = {};
    if (llData) {
      (llData.duos || []).forEach(c => {
        const poss = c.POSS || 0;
        (c.GROUP_NAME || '').split(' - ').forEach(abbrev => {
          abbrev = abbrev.trim();
          const fullName = xref[abbrev]?.name || abbrev;
          namePoss[fullName.toLowerCase()] = (namePoss[fullName.toLowerCase()] || 0) + poss;
        });
      });
    }

    // 40th percentile poss threshold
    const allPoss = Object.values(namePoss).sort((a, b) => a - b);
    const p40 = allPoss[Math.floor(allPoss.length * 0.4)] || 0;

    // Tag each player in players_index with their current team if in roster
    const idToTeam = {};
    const idToPoss = {};
    all.forEach(p => {
      if (!p.name) return;
      const key = p.name.toLowerCase();
      if (nameToTeam[key]) {
        idToTeam[p.id] = nameToTeam[key];
        idToPoss[p.id] = namePoss[key] || 0;
      }
    });

    if (!window._bapStaffNoteIds) {
      const snResp = await fetch('data/staff_notes.json?v=' + Date.now()).catch(() => null);
      const snArr = (snResp && snResp.ok) ? await snResp.json() : [];
      window._bapStaffNoteIds = new Set(snArr.map(n => String(n.playerId || '')).filter(Boolean));
    }
    const staffNoteIds = window._bapStaffNoteIds;

    // Load full players.json once to enrich missing league/club designations from proStints & biography
    if (!window._bapFullMap) {
      const pfResp = await fetch('data/players.json?v=' + Date.now()).catch(() => null);
      const pfRaw = (pfResp && pfResp.ok) ? await pfResp.json().catch(() => null) : null;
      const m = {};
      (Array.isArray(pfRaw) ? pfRaw : Object.values(pfRaw || {})).forEach(fp => {
        if (!fp) return;
        const stintsTxt = (fp.proStints || []).map(st => `${st.team || ''} ${st.league || ''} ${st.country || ''}`).join(' ');
        const rec = { extra: `${fp.team || ''} ${fp.conf || ''} ${fp.availabilityLabel || ''} ${stintsTxt}`, ht: fp.heightDisplay || '', pts: fp.stats?.pts ?? null, dre: fp.advanced?.dre ?? null };
        if (fp.id) m[String(fp.id)] = rec;
        if (fp.name) m[fp.name.toLowerCase()] = rec;
      });
      window._bapFullMap = m;
    }
    const fullMap = window._bapFullMap || {};

    // Club-to-League dictionary to mend players whose note names a club without its league acronym
    const inferLeagueFromClub = txt => {
      const t = txt.toLowerCase();
      if (/real madrid|barcelona|baskonia|valencia|unicaja|joventut|manresa|tenerife|gran canaria|murcia|bilbao|breogan|zaragoza|andorra|girona|lleida|coruna/.test(t)) return 'ACB';
      if (/monaco|asvel|paris basketball|bourg|boulogne|strasbourg|dijon|limoges|nanterre|cholet|le mans|gravelines|nancy|saint-quentin|chalon/.test(t)) return 'Betclic Elite';
      if (/fenerbahce|efes|besiktas|galatasaray|pinar karsiyaka|turk telekom|tofas|bursaspor|bahcesehir|darussafaka|manisa|petkim/.test(t)) return 'BSL';
      if (/virtus bologna|olimpia milano|brescia|reggio emilia|trento|venezia|sassari|tortona|treviso|varese|napoli|cremona|scafati|pistoia|trieste/.test(t)) return 'LBA';
      if (/alba berlin|bayern munich|ulm|bonn|ludwigsburg|oldenburg|chemnitz|braunschweig|wurzburg|heidelberg|bamberg|rostock|vechta|hamburg/.test(t)) return 'BBL';
      if (/partizan|crvena zvezda|red star|buducnost|cedevita|mega|igokea|zadar|split|cibona|mornar|fmp|studentski/.test(t)) return 'ABA';
      if (/zalgiris|rytas|lietkabelis|wolves|neptunas|juventus|siauliai/.test(t)) return 'LKL';
      if (/cska|zenit|unics|lokomotiv kuban|parma|uralmash|avtodor|enisey/.test(t)) return 'VTB';
      if (/melbourne|sydney kings|perth wildcats|new zealand breakers|tasmania|adelaide|brisbane|cairns|illawarra|south east melbourne/.test(t)) return 'NBL';
      if (/franca|flamengo|minas|bauru|pinheiros|paulistano|corinthians|sao paulo|unifacisa|vasco|botafogo|brasilia/.test(t)) return 'NBB';
      if (/fuerza regia|astros|diablos rojos|soles|halcones|dorados|abejas|panteras|plateros|libertadores|mineros|correcaminos|freseros|santos del potosi/.test(t)) return 'LNBP';
      if (/ostrow|oostende|antwerp|leiden|den bosch|charleroi|mechelen|leuven|limburg/.test(t)) return 'BNXT';
      if (/santeros|vaqueros|capitanes de arecibo|piratas|gigantes|mets|atleticos|cangrejeros|leones|indios|osos|criollos/.test(t)) return 'BSN';
      return '';
    };

    const enrichedMeta = (p) => {
      const f = fullMap[String(p.id || '')] || fullMap[String(p.name || '').toLowerCase()] || {};
      const raw = `${p.availabilityNote || ''} ${p.availabilityDetail || ''} ${p.contract || ''} ${p.league || ''} ${p.conf || ''} ${p.team || ''} ${f.extra || ''}`;
      const inferred = inferLeagueFromClub(raw);
      return { raw: `${raw} ${inferred}`, inferred, f };
    };
    const noteStr = (p) => enrichedMeta(p).raw;
    const isTwoWayOrE10 = (p) => /two[-\s]?way|2[-\s]?way|exhibit[-\s]?10|\be10\b/i.test(noteStr(p));
    const isLnbp = (p) => /\blnbp\b/i.test(noteStr(p));
    const isHighTier = (p) => /\b(nba|acb|jeep elite|betclic|euroleague|eurocup|vtb|cba)\b/i.test(noteStr(p)) && !isTwoWayOrE10(p);
    const isMidTier = (p) => /\b(bbl|bsl|lkl|lega basket|lba|aba|bcl|kbl|bleague|b\.league|nbl|heba|greek basket)\b/i.test(noteStr(p));
    const isLowTier = (p) => /\b(nbb|bnxt|pro b|leb|primera feb|bal|cibacopa|spb|bsn)\b/i.test(noteStr(p));
    const isAnyLeagueTier = (p) => isHighTier(p) || isMidTier(p) || isLowTier(p);
    const isLowMinGl = (p) => Boolean(idToTeam[p.id] && (idToPoss[p.id] || 0) <= p40 && !isTwoWayOrE10(p));
    const hasStaffNotes = (p) => staffNoteIds.has(String(p.id || ''));
    const isSigned = (p) => p.availabilitySimple === 'no' || Boolean(p.onRoster) || Boolean(idToTeam[p.id]) || isTwoWayOrE10(p) || isLnbp(p) || isAnyLeagueTier(p);

    const bapQ = (document.getElementById('bapSearch')?.value || '').trim().toLowerCase();

    let pool = all.filter(p => {
      if (p.overallRank == null) return false;
      if (!_bapActiveCats.has('latino') && p.latino === true) return false;

      if (bapQ) {
        const hay = `${p.name || ''} ${p.team || ''} ${idToTeam[p.id] || ''} ${noteStr(p)} ${p.position || ''}`.toLowerCase();
        if (!hay.includes(bapQ)) return false;
      }

      // When 'Hide Signed Players' is active, strictly show ONLY unsigned players across all levels
      if (_bapActiveCats.has('hidesigned')) {
        return !isSigned(p);
      }

      // When 'Hide Signed Players' is off, show unsigned players plus any active signed categories
      if (!isSigned(p)) return true;
      if (_bapActiveCats.has('twoway') && isTwoWayOrE10(p)) return true;
      if (_bapActiveCats.has('gleague') && isLowMinGl(p)) return true;
      if (_bapActiveCats.has('notes') && hasStaffNotes(p)) return true;
      if (_bapActiveCats.has('lnbp') && isLnbp(p)) return true;
      if (_bapActiveCats.has('hightier') && isHighTier(p)) return true;
      if (_bapActiveCats.has('midtier') && isMidTier(p)) return true;
      if (_bapActiveCats.has('lowtier') && isLowTier(p)) return true;
      return false;
    });

    // Attach current team tag to each player
    pool = pool.map(p => {
      const em = enrichedMeta(p);
      const lgMatch = em.raw.match(/\b(ACB|Betclic Elite|EuroLeague|EuroCup|VTB|CBA|BBL|BSL|LKL|LBA|ABA|BCL|KBL|B\.League|NBL|NBB|BNXT|Primera FEB|LEB|BAL|CIBACOPA|SPB|BSN|LNBP)\b/i);
      const lgTag = lgMatch ? lgMatch.at(1).toUpperCase() : (em.inferred || '');
      const tierTag = isTwoWayOrE10(p) ? '2W/E10' : (isLnbp(p) ? 'LNBP' : (isHighTier(p) ? (lgTag || 'HIGH') : (isMidTier(p) ? (lgTag || 'MID') : (isLowTier(p) ? (lgTag || 'LOW') : lgTag))));
      return { ...p, _currentTeam: idToTeam[p.id] || null, _isTwoWay: isTwoWayOrE10(p), _hasNote: hasStaffNotes(p), _leagueTag: tierTag, _ht: em.f?.ht || p.heightDisplay || '' };
    });

    const latino = pool.filter(p => p.latino === true).sort((a, b) => a.overallRank - b.overallRank);
    const byPos  = pos => pool.filter(p => p.position === pos && p.positionalRank != null)
                              .sort((a, b) => a.positionalRank - b.positionalRank);

    container.innerHTML = [
      bapRenderBoard('Guard Ranks:',  byPos('Guard'), 'rankings.html?pos=guard'),
      bapRenderBoard('Wing Ranks:',   byPos('Wing'),  'rankings.html?pos=wing'),
      bapRenderBoard('Big Ranks:',    byPos('Big'),   'rankings.html?pos=big'),
    ].join('');
  } catch(e) {
    container.innerHTML = `<div style="color:var(--muted);font-size:11px;">Could not load: ${esc(e.message)}</div>`;
  }
}

// â”€â”€ In-Season Player Stats tabs â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
let _psTab  = 'inseason';
let _psView = 'overall';

function switchPsTab(tab) {
  _psTab = tab;
  document.querySelectorAll('.pstab').forEach(b =>
    b.style.color = b.dataset.tab === tab ? 'var(--blue)' : 'var(--muted)'
  );
  renderPsTab();
}

function switchPsView(view) {
  _psView = view;
  if (typeof PS_PRESETS !== 'undefined' && PS_PRESETS[view]) {
    _psSelectedCols = PS_PRESETS[view].slice();
    try { localStorage.setItem('capitanes_ps_cols', JSON.stringify(_psSelectedCols)); } catch (e) {}
  }
  document.querySelectorAll('.psview').forEach(b =>
    b.style.color = b.dataset.view === view ? 'var(--blue)' : 'var(--muted)'
  );
  renderPsTab();
}

const PS_METRIC_DEFS = [
  { id: 'gp',       lbl: 'GP',      grp: 'Volume',   fn: r => r.gp || '—', num: r => r.gp },
  { id: 'mpg',      lbl: 'MPG',     grp: 'Volume',   fn: r => r.mpg != null ? r.mpg.toFixed(1) : '—', num: r => r.mpg },
  { id: 'min',      lbl: 'MIN',     grp: 'Volume',   fn: r => r.min != null ? r.min.toFixed(0) : '—', num: r => r.min },
  { id: 'poss',     lbl: 'POSS',    grp: 'Volume',   fn: r => r.poss != null ? Math.round(r.poss) : '—', num: r => r.poss },
  { id: 'pts75',    lbl: 'PTS/75',  grp: 'Per-75',   fn: r => r.pts75 != null ? r.pts75.toFixed(1) : '—', num: r => r.pts75 },
  { id: 'reb75',    lbl: 'REB/75',  grp: 'Per-75',   fn: r => r.reb75 != null ? r.reb75.toFixed(1) : '—', num: r => r.reb75 },
  { id: 'ast75',    lbl: 'AST/75',  grp: 'Per-75',   fn: r => r.ast75 != null ? r.ast75.toFixed(1) : '—', num: r => r.ast75 },
  { id: 'tov75',    lbl: 'TOV/75',  grp: 'Per-75',   fn: r => r.tov75 != null ? r.tov75.toFixed(1) : '—', num: r => r.tov75 },
  { id: 'stl75',    lbl: 'STL/75',  grp: 'Per-75',   fn: r => r.stl75 != null ? r.stl75.toFixed(1) : '—', num: r => r.stl75 },
  { id: 'blk75',    lbl: 'BLK/75',  grp: 'Per-75',   fn: r => r.blk75 != null ? r.blk75.toFixed(1) : '—', num: r => r.blk75 },
  { id: 'tsPct',    lbl: 'TS%',     grp: 'Shooting', fn: r => r.tsPct != null ? r.tsPct.toFixed(1) + '%' : '—', num: r => r.tsPct },
  { id: 'efg',      lbl: 'eFG%',    grp: 'Shooting', fn: r => r.efg != null ? r.efg.toFixed(1) + '%' : '—', num: r => r.efg },
  { id: 'fg2Pct',   lbl: '2P%',     grp: 'Shooting', fn: r => r.fg2Pct != null ? r.fg2Pct.toFixed(1) + '%' : '—', num: r => r.fg2Pct },
  { id: 'fg3Pct',   lbl: '3P%',     grp: 'Shooting', fn: r => r.fg3Pct != null ? r.fg3Pct.toFixed(1) + '%' : '—', num: r => r.fg3Pct },
  { id: 'threePar', lbl: '3PAr',    grp: 'Shooting', fn: r => r.threePar != null ? r.threePar.toFixed(1) + '%' : '—', num: r => r.threePar },
  { id: 'ftr',      lbl: 'FTr',     grp: 'Shooting', fn: r => r.ftr != null ? r.ftr.toFixed(1) + '%' : '—', num: r => r.ftr },
  { id: 'tovPct',   lbl: 'TOV%',    grp: 'Shooting', fn: r => r.tovPct != null ? r.tovPct.toFixed(1) + '%' : '—', num: r => r.tovPct },
  { id: 'usg',      lbl: 'USG%',    grp: 'Impact',   fn: r => r.usg != null ? r.usg.toFixed(1) + '%' : '—', num: r => r.usg },
  { id: 'ortg',     lbl: 'ORtg',    grp: 'Impact',   fn: r => r.ortg != null ? r.ortg.toFixed(1) : '—', num: r => r.ortg },
  { id: 'drtg',     lbl: 'DRtg',    grp: 'Impact',   fn: r => r.drtg != null ? r.drtg.toFixed(1) : '—', num: r => r.drtg },
  { id: 'netRtg',   lbl: 'NET',     grp: 'Impact',   fn: r => r.netRtg != null ? ((r.netRtg >= 0 ? '+' : '') + r.netRtg.toFixed(1)) : '—', num: r => r.netRtg, signed: true },
  { id: 'onOff',    lbl: 'ON/OFF',  grp: 'Impact',   fn: r => r.onOff != null ? ((r.onOff >= 0 ? '+' : '') + r.onOff.toFixed(1)) : '—', num: r => r.onOff, signed: true },
  { id: 'dre',      lbl: 'DRE',     grp: 'Impact',   fn: r => r.dre != null ? ((r.dre >= 0 ? '+' : '') + r.dre.toFixed(1)) : '—', num: r => r.dre, signed: true },
  { id: 'age',      lbl: 'AGE',     grp: 'Bio',      fn: r => r.age != null ? Number(r.age).toFixed(1) : '—', num: r => r.age },
  { id: 'height',   lbl: 'HT',      grp: 'Bio',      fn: r => r.height || '—', num: r => r.heightIn },
  { id: 'weight',   lbl: 'WT',      grp: 'Bio',      fn: r => r.weight != null ? Math.round(r.weight) : '—', num: r => r.weight }
];

const PS_PRESETS = {
  overall: ['gp', 'mpg', 'pts75', 'tsPct', 'usg', 'netRtg', 'onOff', 'dre'],
  offense: ['mpg', 'pts75', 'tsPct', 'efg', 'fg2Pct', 'fg3Pct', 'threePar', 'ftr', 'ast75', 'tovPct', 'ortg'],
  defense: ['mpg', 'reb75', 'stl75', 'blk75', 'drtg', 'onOff', 'height', 'weight']
};

let _psSelectedCols = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem('capitanes_ps_cols') || 'null');
    if (Array.isArray(saved) && saved.length) return saved;
  } catch (e) {}
  return PS_PRESETS.overall.slice();
})();
let _psPickerOpen = false;
let _psQueryOpen = false;
let _psScope = 'MXC';
let _psConditions = new Array({ metric: 'tsPct', op: '>=', val: '' });
let _psActiveConditions = new Array();
let _psSortCol = 'mpg';
let _psSortDir = -1;

function togglePsPicker() { _psPickerOpen = !_psPickerOpen; if (_psPickerOpen) _psQueryOpen = false; renderPsTab(); }
function togglePsQuery()  { _psQueryOpen = !_psQueryOpen;   if (_psQueryOpen) _psPickerOpen = false; renderPsTab(); }
function setPsScope(sc)   { _psScope = sc; renderPsTab(); }
function addPsCondition() { _psConditions.push({ metric: 'mpg', op: '>=', val: '' }); renderPsTab(); }
function removePsCondition(i) {
  _psConditions.splice(i, 1);
  if (!_psConditions.length) _psConditions.push({ metric: 'tsPct', op: '>=', val: '' });
  renderPsTab();
}
function updatePsCondition(i, key, value) { if (_psConditions[i]) _psConditions[i][key] = value; }
function runPsQuery() {
  _psActiveConditions = _psConditions
    .filter(c => c.val !== '' && !Number.isNaN(Number(c.val)))
    .map(c => ({ metric: c.metric, op: c.op, val: Number(c.val) }));
  _psActiveConditions.forEach(c => { if (!_psSelectedCols.includes(c.metric)) _psSelectedCols.push(c.metric); });
  renderPsTab();
}
function clearPsQuery() {
  _psConditions = new Array({ metric: 'tsPct', op: '>=', val: '' });
  _psActiveConditions = new Array();
  renderPsTab();
}
function togglePsCol(id) {
  const idx = _psSelectedCols.indexOf(id);
  if (idx >= 0) { if (_psSelectedCols.length > 1) _psSelectedCols.splice(idx, 1); }
  else { _psSelectedCols.push(id); }
  try { localStorage.setItem('capitanes_ps_cols', JSON.stringify(_psSelectedCols)); } catch (e) {}
  renderPsTab();
}
function sortPsBy(colId) {
  if (_psSortCol === colId) _psSortDir *= -1;
  else { _psSortCol = colId; _psSortDir = colId === 'nm' ? 1 : -1; }
  renderPsTab();
}

async function renderPsTab() {
  const container = document.getElementById('psContent');
  if (!container) return;
  try {
    const lite = await fetch('data/league_lite_shots_' + SEASON + '.json?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null);
    const allTeams = lite?.teams || new Array();
    const targetTeams = _psScope === 'ALL'
      ? allTeams
      : allTeams.filter(t => String(t.id) === '1612709931' || String(t.abbrev || '').toUpperCase() === 'MXC');

    const rawPlayers = new Array();
    targetTeams.forEach(tm => {
      const ab = String(tm.abbrev || '').toUpperCase();
      (tm.rosterStats || new Array()).forEach(rp => rawPlayers.push({ ...rp, _tm: ab }));
    });

    let rows = rawPlayers.map(rp => {
      const gp = Number(rp.gp ?? 0), min = Number(rp.min ?? 0);
      const mpg = rp.mpg != null ? Number(rp.mpg) : (gp > 0 ? min / gp : 0);
      const poss = Number(rp.poss ?? 0), pts = Number(rp.pts ?? 0);
      const fga = Number(rp.fga ?? 0), fgm = Number(rp.fgm ?? 0), fg3m = Number(rp.fg3m ?? 0), fta = Number(rp.fta ?? 0);
      const reb = Number(rp.reb ?? 0), ast = Number(rp.ast ?? 0), stl = Number(rp.stl ?? 0), blk = Number(rp.blk ?? 0), tov = Number(rp.tov ?? 0);
      const efg = fga > 0 ? ((fgm + 0.5 * fg3m) / fga) * 100 : null;
      const tovPct = (fga + 0.44 * fta + tov) > 0 ? (tov / (fga + 0.44 * fta + tov)) * 100 : null;
      const dre = poss > 0 ? (100 / poss) * (0.792 * pts - 0.719 * fga - 0.299 * fta + 0.145 * reb + 0.369 * ast + 1.662 * stl + 0.696 * blk - 0.844 * tov) : null;
      return {
        nm: rp.name || '', tm: rp._tm || rp.team || '', gp, min, mpg, poss, efg, tovPct, dre,
        pts75: rp.pts75 != null ? Number(rp.pts75) : null, reb75: rp.reb75 != null ? Number(rp.reb75) : null,
        ast75: rp.ast75 != null ? Number(rp.ast75) : null, tov75: rp.tov75 != null ? Number(rp.tov75) : null,
        stl75: rp.stl75 != null ? Number(rp.stl75) : null, blk75: rp.blk75 != null ? Number(rp.blk75) : null,
        tsPct: rp.tsPct != null ? Number(rp.tsPct) : null, fg2Pct: rp.fg2Pct != null ? Number(rp.fg2Pct) : null,
        fg3Pct: rp.fg3Pct != null ? Number(rp.fg3Pct) : null, threePar: rp.threePar != null ? Number(rp.threePar) : null,
        ftr: rp.ftr != null ? Number(rp.ftr) : null, usg: rp.usg != null ? Number(rp.usg) : null,
        ortg: rp.ortg != null ? Number(rp.ortg) : null, drtg: rp.drtg != null ? Number(rp.drtg) : null,
        netRtg: rp.netRtg != null ? Number(rp.netRtg) : null, onOff: rp.onOff != null ? Number(rp.onOff) : null,
        age: rp.age != null ? Number(rp.age) : null, height: rp.height || null,
        heightIn: rp.heightIn != null ? Number(rp.heightIn) : null, weight: rp.weight != null ? Number(rp.weight) : null
      };
    });

    if (_psActiveConditions.length) {
      rows = rows.filter(r => _psActiveConditions.every(c => {
        const def = PS_METRIC_DEFS.find(m => m.id === c.metric);
        const v = def ? def.num(r) : null;
        if (v == null || Number.isNaN(v)) return false;
        if (c.op === '>=') return v >= c.val;
        if (c.op === '<=') return v <= c.val;
        if (c.op === '>')  return v > c.val;
        if (c.op === '<')  return v < c.val;
        return Math.abs(v - c.val) < 1e-6;
      }));
    }

    const activeDefs = _psSelectedCols.map(id => PS_METRIC_DEFS.find(m => m.id === id)).filter(Boolean);
    const sortDef = PS_METRIC_DEFS.find(m => m.id === _psSortCol);
    rows.sort((a, b) => {
      if (_psSortCol === 'nm') return a.nm.localeCompare(b.nm) * _psSortDir;
      const va = sortDef ? sortDef.num(a) : a.mpg, vb = sortDef ? sortDef.num(b) : b.mpg;
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      return (va - vb) * _psSortDir;
    });

    const qBadge = _psActiveConditions.length ? ` (${_psActiveConditions.length})` : '';
    const toolbarHtml = `<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;margin-bottom:4px;gap:5px;">
      <div style="display:flex;align-items:center;gap:4px;">
        <button onclick="setPsScope('MXC')" style="font-family:'Oswald',sans-serif;font-size:9.5px;font-weight:700;padding:1px 7px;background:${_psScope === 'MXC' ? 'var(--blue)' : '#fff'};color:${_psScope === 'MXC' ? '#fff' : 'var(--dim)'};border:1px solid #000;cursor:pointer;">MXC Only</button>
        <button onclick="setPsScope('ALL')" style="font-family:'Oswald',sans-serif;font-size:9.5px;font-weight:700;padding:1px 7px;background:${_psScope === 'ALL' ? 'var(--blue)' : '#fff'};color:${_psScope === 'ALL' ? '#fff' : 'var(--dim)'};border:1px solid #000;cursor:pointer;">All G League (${rows.length})</button>
      </div>
      <div style="display:flex;align-items:center;gap:4px;">
        <button onclick="togglePsQuery()" style="font-family:'Oswald',sans-serif;font-size:9.5px;font-weight:700;padding:1px 8px;background:${_psQueryOpen || _psActiveConditions.length ? 'var(--blue)' : '#fff'};color:${_psQueryOpen || _psActiveConditions.length ? '#fff' : 'var(--blue)'};border:1.5px solid #000;cursor:pointer;">+ Query Players${qBadge}</button>
        <button onclick="togglePsPicker()" style="font-family:'Oswald',sans-serif;font-size:9.5px;font-weight:700;padding:1px 8px;background:${_psPickerOpen ? 'var(--blue)' : '#fff'};color:${_psPickerOpen ? '#fff' : 'var(--blue)'};border:1.5px solid #000;cursor:pointer;">${_psPickerOpen ? 'Done Metrics' : '+ Select Metrics'}</button>
      </div>
    </div>`;

    let queryHtml = '';
    if (_psQueryOpen) {
      const condRows = _psConditions.map((c, idxC) => {
        const opts = PS_METRIC_DEFS.map(m => `<option value="${m.id}" ${c.metric === m.id ? 'selected' : ''}>${m.lbl}</option>`).join('');
        const ops = ['>=', '<=', '>', '<', '='].map(op => `<option value="${op}" ${c.op === op ? 'selected' : ''}>${op}</option>`).join('');
        return `<div style="display:flex;align-items:center;gap:4px;margin-bottom:3px;">
          <select onchange="updatePsCondition(${idxC},'metric',this.value)" style="font-family:'Lora',serif;font-size:10px;padding:2px 4px;border:1px solid var(--border);background:#fff;">${opts}</select>
          <select onchange="updatePsCondition(${idxC},'op',this.value)" style="font-family:'Lora',serif;font-size:10px;padding:2px 4px;border:1px solid var(--border);background:#fff;">${ops}</select>
          <input type="number" step="any" value="${esc(String(c.val))}" placeholder="Value" oninput="updatePsCondition(${idxC},'val',this.value)" onkeydown="if(event.key==='Enter')runPsQuery()" style="width:68px;font-family:'Lora',serif;font-size:10px;padding:2px 5px;border:1px solid var(--border);background:#fff;">
          <button onclick="removePsCondition(${idxC})" style="font-family:'Oswald',sans-serif;font-size:10px;padding:1px 6px;background:#fff;color:var(--red);border:1px solid var(--border);cursor:pointer;">×</button>
        </div>`;
      }).join('');
      queryHtml = `<div style="background:var(--surface);border:1px solid var(--border);padding:6px 7px;margin-bottom:5px;">
        ${condRows}
        <div style="display:flex;align-items:center;gap:5px;margin-top:4px;">
          <button onclick="addPsCondition()" style="font-family:'Oswald',sans-serif;font-size:9.5px;font-weight:700;padding:2px 8px;background:#fff;color:var(--text);border:1px solid #000;cursor:pointer;">+ Add Condition (AND)</button>
          <button onclick="runPsQuery()" style="font-family:'Oswald',sans-serif;font-size:9.5px;font-weight:700;padding:2px 10px;background:var(--blue);color:#fff;border:none;cursor:pointer;">Search</button>
          <button onclick="clearPsQuery()" style="font-family:'Oswald',sans-serif;font-size:9.5px;font-weight:700;padding:2px 8px;background:#fff;color:var(--muted);border:1px solid var(--border);cursor:pointer;">Clear</button>
        </div>
      </div>`;
    }

    let pickerHtml = '';
    if (_psPickerOpen) {
      const groups = ['Volume', 'Per-75', 'Shooting', 'Impact', 'Bio'];
      pickerHtml = `<div style="background:var(--surface);border:1px solid var(--border);padding:5px 6px;margin-bottom:5px;display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:6px;font-size:9.5px;">` +
        groups.map(g => {
          const items = PS_METRIC_DEFS.filter(m => m.grp === g).map(m => `<label style="display:flex;align-items:center;gap:3px;cursor:pointer;font-family:'Lora',serif;color:var(--text);"><input type="checkbox" ${_psSelectedCols.includes(m.id) ? 'checked' : ''} onchange="togglePsCol('${m.id}')" style="margin:0;">${m.lbl}</label>`).join('');
          return `<div><div style="font-family:'Oswald',sans-serif;font-weight:700;color:var(--blue);font-size:9.5px;margin-bottom:2px;">${g.toUpperCase()}</div>${items}</div>`;
        }).join('') + `</div>`;
    }

    if (!rows.length) { container.innerHTML = toolbarHtml + queryHtml + pickerHtml + '<div style="color:var(--muted);font-size:11px;padding:6px 0;">No players match your query conditions.</div>'; return; }

    const showRows = _psScope === 'ALL' ? rows.slice(0, 60) : rows;
    const thPlayer = `<th onclick="sortPsBy('nm')" style="text-align:left;padding:3px 4px;border-bottom:1.5px solid var(--border);font-family:'Oswald',sans-serif;font-size:10px;color:${_psSortCol === 'nm' ? 'var(--blue)' : 'var(--muted)'};cursor:pointer;white-space:nowrap;">Player${_psSortCol === 'nm' ? (_psSortDir > 0 ? ' ▲' : ' ▼') : ''}</th>`;
    const thRest = activeDefs.map(m => `<th onclick="sortPsBy('${m.id}')" style="text-align:right;padding:3px 4px;border-bottom:1.5px solid var(--border);font-family:'Oswald',sans-serif;font-size:10px;color:${_psSortCol === m.id ? 'var(--blue)' : 'var(--muted)'};cursor:pointer;white-space:nowrap;">${m.lbl}${_psSortCol === m.id ? (_psSortDir > 0 ? ' ▲' : ' ▼') : ''}</th>`).join('');
    const tbHtml = showRows.map(r => {
      const tmTag = _psScope === 'ALL' && r.tm ? ` <span style="font-size:9px;color:var(--muted);font-weight:400;">(${esc(r.tm)})</span>` : '';
      const tds = activeDefs.map(m => {
        const val = m.fn(r);
        const colStyle = m.signed && typeof val === 'string' && (val.startsWith('+') || val.startsWith('-')) ? (val.startsWith('+') ? 'color:var(--green);font-weight:700;' : 'color:var(--red);font-weight:700;') : 'color:var(--dim);';
        return `<td style="text-align:right;padding:3px 4px;border-bottom:1px solid var(--border);font-family:'Lora',serif;font-size:10.5px;white-space:nowrap;${colStyle}">${val}</td>`;
      }).join('');
      return `<tr><td style="text-align:left;padding:3px 4px;border-bottom:1px solid var(--border);font-family:'Lora',serif;font-size:10.5px;font-weight:700;color:var(--text);white-space:nowrap;">${esc(r.nm)}${tmTag}</td>${tds}</tr>`;
    }).join('');

    container.innerHTML = toolbarHtml + queryHtml + pickerHtml + `<div style="overflow-x:auto;max-height:360px;overflow-y:auto;"><table style="width:100%;border-collapse:collapse;"><thead><tr>${thPlayer}${thRest}</tr></thead><tbody>${tbHtml}</tbody></table></div>`;
  } catch (e) {
    container.innerHTML = '<div style="color:var(--muted);font-size:11px;">Player stats unavailable.</div>';
  }
}



// Deferred startup calls that depend on functions declared later in the script
renderBap();
renderPsTab();
initWowySlots();
  renderLastGameRecap();
  renderInlineShotCharts();
renderLastGameRecap();
renderInlineShotCharts();

const EDITOR_DEFAULTS = {
  'staff-notes-width':   { val: 42,    unit: '%',  prop: '--staff-notes-width' },
  'rotation-width':      { val: 23.9,  unit: '%',  prop: '--rotation-width' },
  'season-splits-width': { val: 12.2,  unit: '%',  prop: '--season-splits-width' },
  'player-stats-width':  { val: 27.8,  unit: '%',  prop: '--player-stats-width' },
  'big-label-size':      { val: 40,    unit: 'px', prop: '--big-label-size' },
  'feed-max-height':     { val: 200,   unit: 'px', prop: '--feed-max-height' },
  'board-row-height':    { val: 160,   unit: 'px', prop: '--board-row-height' },
  'base-font':           { val: 14,    unit: 'px', prop: '--base-font' },
  'lineup-cards-per-row':{ val: 5,     unit: '',   prop: '--lineup-cards-per-row' },
};
const COLOR_VARS = {
  'blue':  '--blue',
  'green': '--green',
  'red':   '--red',
};

function loadEditorFromStorage() {
  try {
    const saved = JSON.parse(localStorage.getItem('capitanesEditor') || '{}');
    Object.entries(EDITOR_DEFAULTS).forEach(([key, def]) => {
      const el = document.getElementById('ctrl-' + key);
      if (el && saved[key] != null) el.value = saved[key];
    });
    Object.keys(COLOR_VARS).forEach(key => {
      const el = document.getElementById('ctrl-' + key);
      if (el && saved['color-' + key]) el.value = saved['color-' + key];
    });
  } catch(e) {}
  applyEditor(false);
}

function applyEditor(save = true) {
  const root = document.documentElement;
  const values = {};

  Object.entries(EDITOR_DEFAULTS).forEach(([key, def]) => {
    const el = document.getElementById('ctrl-' + key);
    if (!el) return;
    const v = parseFloat(el.value);
    root.style.setProperty(def.prop, v + def.unit);
    document.getElementById('lbl-' + key).textContent = v + def.unit;
    values[key] = v;
  });

  // Apply big-label font size directly
  document.querySelectorAll('.big-label').forEach(el => {
    el.style.fontSize = values['big-label-size'] + 'px';
  });

  // Apply base font to body
  document.body.style.fontSize = values['base-font'] + 'px';

  // Apply board scroll height
  document.querySelectorAll('#bapBoards [style*="max-height"]').forEach(el => {
    el.style.maxHeight = values['board-row-height'] + 'px';
  });

  // Re-render lineup data if card count changed
  if (save && window._lastLineupData) {
    const prev = applyEditor._prevCardCount;
    if (prev !== undefined && prev !== values['lineup-cards-per-row']) {
      renderLineupContent(window._lastLineupData);
    }
    applyEditor._prevCardCount = values['lineup-cards-per-row'];
  }

  // Staff Notes section width
  const sn = document.getElementById('staffNotesSection');
  if (sn) {
    const w = values['staff-notes-width'] + '%';
    sn.style.width = w; sn.style.minWidth = w; sn.style.maxWidth = w;
  }

  Object.entries(COLOR_VARS).forEach(([key, prop]) => {
    const el = document.getElementById('ctrl-' + key);
    if (!el) return;
    root.style.setProperty(prop, el.value);
    values['color-' + key] = el.value;
  });

  if (save) {
    try { localStorage.setItem('capitanesEditor', JSON.stringify(values)); } catch(e) {}
  }
}

function resetEditor() {
  Object.entries(EDITOR_DEFAULTS).forEach(([key, def]) => {
    const el = document.getElementById('ctrl-' + key);
    if (el) el.value = def.val;
  });
  document.getElementById('ctrl-blue').value  = '#1631FF';
  document.getElementById('ctrl-green').value = '#18AF4A';
  document.getElementById('ctrl-red').value   = '#D81F2A';
  try { localStorage.removeItem('capitanesEditor'); } catch(e) {}
  applyEditor(false);
}

function toggleEditor() {
  const p = document.getElementById('editorPanel');
  p.style.display = p.style.display === 'none' ? 'block' : 'none';
}

function exportEditorCSS() {
  const lines = Object.entries(EDITOR_DEFAULTS).map(([key, def]) => {
    const el = document.getElementById('ctrl-' + key);
    return `  ${def.prop}: ${el.value}${def.unit};`;
  });
  Object.entries(COLOR_VARS).forEach(([key, prop]) => {
    const el = document.getElementById('ctrl-' + key);
    lines.push(`  ${prop}: ${el.value};`);
  });
  const css = `:root {\n${lines.join('\n')}\n}`;
  navigator.clipboard.writeText(css).catch(() => {});
  const out = document.getElementById('exportOutput');
  out.style.display = 'block';
  out.textContent = css;
}

// Load saved values on startup
loadEditorFromStorage();

// â”€â”€ Last Game Recap & Inline Shot Charts (Row 1) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// ── Last Game Recap & Future Game Preview (with ◄ / ► Arrows) ────────────────
let _inlineScSpan = 'full';

const GL_LOGO_ID = {
  MXC: 1612709931, AUS: 1612709913, BIR: 1612709930, CCG: 1612709928, CLC: 1612709921,
  CPS: 1612709929, DEL: 1612709923, GRG: 1612709917, GBO: 1612709922, IWA: 1612709911,
  LIN: 1612709924, MNE: 1612709915, MCC: 1612709932, MOT: 1612709933, NOB: 1612709934,
  OKL: 1612709914, OSC: 1612709925, RGV: 1612709908, RAP: 1612709926, RCR: 1612709935,
  SLC: 1612709903, SCW: 1612709902, SBL: 1612709905, SXF: 1612709904, STK: 1612709910,
  TEX: 1612709918, VAL: 1612709936, WES: 1612709919, WCB: 1612709927, WIS: 1612709920,
  LONG: 1612709924, CAP: 1612709928, MEM: 1612709926
};

function glLogoUrl(ab) {
  const code = String(ab || '').toUpperCase();
  const tid = GL_LOGO_ID[code];
    return tid ? 'https://cdn.nba.com/logos/gleague/' + tid + '/global/L/logo.svg' : '';
}

function setInlineScSpan(span, btn) {
  _inlineScSpan = span;
  document.querySelectorAll('.isc-span').forEach(b => {
    const act = b.dataset.span === span;
    b.style.background = act ? 'var(--blue)' : '#fff';
    b.style.color = act ? '#fff' : 'var(--text)';
  });
  renderInlineShotCharts();
}

async function renderLastGameRecap() {
  const el = document.getElementById('lastGameRecapContent');
  if (!el) return;
  try {
    const [sc, idx, ld, sched, lite] = await Promise.all([
      fetch('data/shot_charts_' + SEASON + '.json?raw=1&v=' + Date.now()).then(r => r.ok ? r.json() : null),
      fetch('data/players_index.json?v=' + Date.now()).then(r => r.ok ? r.json() : new Array()).catch(() => new Array()),
      ((window._wowyLineupData && window._wowyLineupSeason === SEASON) ? Promise.resolve(window._wowyLineupData) : fetch(LINEUP_DATA_PATH() + '?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null)),
      fetch('data/schedule_' + SEASON + '.json?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
      fetch('data/league_lite_shots_' + SEASON + '.json?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null)
    ]);

    if (!cachedTeamStats) {
      const rTs = await fetch(TEAM_STATS_PATH() + '?v=' + Date.now()).catch(() => null);
      if (rTs && rTs.ok) cachedTeamStats = await rTs.json();
    }

    const todayIso = new Date().toLocaleDateString('en-CA');
    const liveSb = null;
    const liveById = {};
    (liveSb?.scoreboard?.games || []).forEach(lg => {
      if (lg?.gameId) liveById[String(lg.gameId)] = lg;
    });

    const playedList = (sc && Array.isArray(sc.games) ? sc.games : new Array()).map((gm, i) => ({ ...gm, _played: true, _pIdx: i }));
    const playedIds = new Set(playedList.map(gm => String(gm.id || gm.gid)));
    const rawSched = Array.isArray(sched) ? sched : (sched?.games || sched?.upcoming || new Array());

    const extraCompleted = [];
    const futureList = [];
    rawSched.forEach(ug => {
      const idStr = String(ug.id || ug.gid || '');
      if (playedIds.has(idStr)) return;
      const lv = liveById[idStr];
      const st = Number(lv?.gameStatus || 0);
      const gDate = String(ug.date || (String(ug.label || '').match(/^(\d{4}-\d{2}-\d{2})/) || []).at(1) || '');
      const isLiveOrFinal = st === 2 || st === 3 || Boolean(ug.wl) || (gDate && gDate < todayIso);
      if (isLiveOrFinal) {
        extraCompleted.push({ ...ug, _played: true, _liveGame: lv || null, _liveStatus: st });
      } else {
        futureList.push({ ...ug, _played: false, _liveGame: lv || null, _liveStatus: st });
      }
    });

    const mergedPlayed = new Array(...extraCompleted, ...playedList);
    const allGames = new Array(...futureList, ...mergedPlayed);

    if (!allGames.length) {
      el.innerHTML = '';
      el.textContent = 'No game data available yet.';
      return;
    }

    const nextGameIdx = futureList.length ? (futureList.length - 1) : -1;
    const nextGame = nextGameIdx >= 0 ? futureList.at(nextGameIdx) : null;
    const isNextGameToday = Boolean(nextGame && String(nextGame.date || '').startsWith(todayIso));

    if (window._recapSeason !== SEASON) {
      window._recapSeason = SEASON;
      if (isNextGameToday) {
        window._recapIdx = nextGameIdx;
      } else {
        window._recapIdx = futureList.length < allGames.length ? futureList.length : 0;
      }
    }

    const hasLiveOrToday = isNextGameToday || extraCompleted.some(x => x._liveStatus === 2);
    if (hasLiveOrToday && !window._recapPollTimer) {
      window._recapPollTimer = setInterval(() => {
        if (typeof renderLastGameRecap === 'function') renderLastGameRecap();
      }, 60000);
    }
    const curIdx = Math.max(0, Math.min(allGames.length - 1, Number(window._recapIdx ?? 0)));
    window._recapIdx = curIdx;
    const g = allGames.at(curIdx);

    const normN = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[.,'’\-]/g, ' ').split(/\s+/).filter(w => w && !/^(jr|sr|ii|iii|iv|v)$/.test(w)).join(' ');
    const pPhoto = {};
    const regP = (k, u) => {
      if (!k || !u) return;
      pPhoto[String(k).toLowerCase()] = u;
      pPhoto[normN(k)] = u;
      const pts = normN(k).split(' ');
      if (pts.length >= 2) pPhoto[pts.at(0).at(0) + '_' + pts.at(-1)] = u;
    };
    Object.entries(ld?.playerXref || {}).forEach(([ab, info]) => { if (info?.photoUrl) { regP(ab, info.photoUrl); regP(info.name, info.photoUrl); } });
    (Array.isArray(idx) ? idx : Object.values(idx || {})).forEach(p => { if (p?.name && p?.photoUrl) regP(p.name, p.photoUrl); });
    (lite?.teams || new Array()).forEach(tm => {
      (tm.rosterStats || new Array()).forEach(rp => {
        if (rp?.id && rp?.name && !pPhoto[normN(rp.name)]) {
            regP(rp.name, 'https://ak-static.cms.nba.com/wp-content/uploads/headshots/dleague/' + rp.id + '.png');
        }
      });
    });

    const getPhoto = (nm) => {
      const c = normN(nm), pts = c.split(' ');
      return pPhoto[String(nm || '').toLowerCase()] || pPhoto[c] || (pts.length >= 2 ? pPhoto[pts.at(0).at(0) + '_' + pts.at(-1)] : null);
    };

    const h = (tag, css, ...kids) => {
      const node = document.createElement(tag);
      if (css) node.style.cssText = css;
      kids.flat().forEach(k => {
        if (k == null || k === false) return;
        node.appendChild((typeof k === 'string' || typeof k === 'number') ? document.createTextNode(String(k)) : k);
      });
      return node;
    };

    const avatarNode = (fullNm, size = 24) => {
      const u = getPhoto(fullNm);
      const last = String(fullNm || '').replace(/,\s*(jr|sr|ii|iii|iv|v)\.?$/i, '').split(' ').pop();
      const wrap = h('div', 'text-align:center;min-width:0;');
      if (u) {
        const img = h('img', 'width:' + size + 'px;height:' + size + 'px;border-radius:50%;object-fit:cover;object-position:top;border:1.5px solid var(--border);display:block;margin:0 auto;');
        img.src = u;
        img.referrerPolicy = 'no-referrer';
        img.onerror = function() { this.style.display = 'none'; };
        wrap.appendChild(img);
      } else {
        wrap.appendChild(h('div', 'width:' + size + 'px;height:' + size + 'px;border-radius:50%;background:#ddd;display:flex;align-items:center;justify-content:center;font-size:8px;font-weight:700;margin:0 auto;', last.slice(0, 2)));
      }
      wrap.appendChild(h('div', 'font-size:8px;color:var(--muted);line-height:1.1;margin-top:1px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', last));
      return wrap;
    };

    const dreLinkNode = () => {
      const a = h('a', 'color:var(--blue);text-decoration:underline;', 'DRE');
      a.href = 'https://fansided.com';
      a.target = '_blank';
      a.rel = 'noopener';
      a.title = 'Daily RAPM Estimate (Kevin Ferrigan, Nylon Calculus) — empirical box-score regression estimating per-100-possession RAPM impact';
      return a;
    };

    const logoNode = (ab) => {
      const u = glLogoUrl(ab);
      if (!u) return h('div', 'font-family:Oswald,sans-serif;font-weight:700;font-size:13px;color:var(--muted);', ab);
      const img = h('img', 'width:38px;height:38px;object-fit:contain;display:block;margin:0 auto;');
      img.src = u;
      img.title = ab;
      img.onerror = function() { this.replaceWith(h('div', 'font-family:Oswald,sans-serif;font-weight:700;font-size:13px;color:var(--muted);', ab)); };
      return img;
    };

    const buildDuoCard = (title, dObj, isGood) => {
      if (!dObj) return h('div', '');
      const col = isGood ? 'var(--green)' : 'var(--red)';
      return h('div', 'background:#f8fafc;border:1px solid var(--border);padding:3px 5px;min-width:0;',
        h('div', 'display:flex;justify-content:space-between;align-items:baseline;font-size:8.5px;margin-bottom:2px;gap:2px;',
          h('span', 'font-weight:700;color:#000;white-space:nowrap;', title + ' ', h('span', 'color:var(--muted);font-weight:400;', '(' + dObj.poss + 'p)')),
          h('span', 'font-weight:700;color:' + col + ';white-space:nowrap;', (dObj.net >= 0 ? '+' : '') + dObj.net.toFixed(1))
        ),
        h('div', 'display:grid;grid-template-columns:repeat(2,1fr);gap:2px;', ...dObj.avatars)
      );
    };

    const buildDreCard = (labelPrefix, obj, isGood) => {
      if (!obj) return null;
      const col = isGood ? 'var(--green)' : 'var(--red)';
      return h('div', 'display:flex;align-items:center;gap:5px;background:#f8fafc;padding:3px 4px;border:1px solid var(--border);min-width:0;',
        avatarNode(obj.name, 26),
        h('div', 'font-size:9px;line-height:1.2;min-width:0;',
          h('div', 'font-weight:700;', labelPrefix + ' ', dreLinkNode()),
          h('div', 'color:' + col + ';font-weight:700;font-size:10.5px;', (obj.dre >= 0 ? '+' : '') + obj.dre.toFixed(1)),
          h('div', 'color:var(--muted);', obj.poss + ' poss')
        )
      );
    };

    const renderOutliersBox = (titleTxt, items) => {
      if (!items || !items.length) return null;
      const wrap = h('div', 'margin-top:5px;padding-top:4px;border-top:1px solid var(--border);');
      wrap.appendChild(h('div', 'font-family:Oswald,sans-serif;font-size:10px;font-weight:700;color:var(--blue);letter-spacing:0.3px;margin-bottom:3px;text-align:center;', titleTxt));
      items.slice(0, 2).forEach(it => {
        const bg = it.tone === 'pos' ? '#f0fdf4' : (it.tone === 'neg' ? '#fef2f2' : '#eff6ff');
        const bdr = it.tone === 'pos' ? '#86efac' : (it.tone === 'neg' ? '#fca5a5' : '#93c5fd');
        const tagCol = it.tone === 'pos' ? 'var(--green)' : (it.tone === 'neg' ? 'var(--red)' : 'var(--blue)');
        wrap.appendChild(h('div', 'background:' + bg + ';border:1px solid ' + bdr + ';padding:3px 5px;margin-bottom:3px;font-family:Lora,serif;font-size:9px;line-height:1.25;color:var(--text);',
          h('span', 'font-family:Oswald,sans-serif;font-weight:700;font-size:8.5px;color:' + tagCol + ';margin-right:4px;', '[' + it.tag + ']'),
          it.text
        ));
      });
      return wrap;
    };

    const cellBg = (pct) => pct >= 75 ? 'background:#b7ebbf;' : (pct >= 55 ? 'background:#dcfce7;' : (pct >= 45 ? 'background:#ffffff;' : (pct >= 25 ? 'background:#fee2e2;' : 'background:#f5a3a3;')));
    const snapTd = (valStr, pct) => h('td', 'padding:11px 3px 4px;border:1px solid #d4d4d4;position:relative;text-align:center;' + cellBg(pct),
      h('div', 'position:absolute;top:1px;right:2px;font-size:7.5px;line-height:1;color:#444;font-weight:600;', pct + '%'),
      h('div', 'font-size:11px;font-weight:700;color:#000;line-height:1.1;', valStr)
    );

    const navBar = h('div', 'display:flex;align-items:center;justify-content:space-between;gap:3px;margin-bottom:5px;padding-bottom:4px;border-bottom:1px solid var(--border);');
    const prevBtn = h('button', 'font-family:Oswald,sans-serif;font-size:10px;font-weight:700;padding:1px 6px;border:1px solid var(--border);background:' + (curIdx < allGames.length - 1 ? '#fff' : 'var(--surface)') + ';color:' + (curIdx < allGames.length - 1 ? 'var(--blue)' : 'var(--muted)') + ';cursor:' + (curIdx < allGames.length - 1 ? 'pointer' : 'default') + ';', '\u25C0');
    prevBtn.title = 'Older Game';
    if (curIdx < allGames.length - 1) prevBtn.onclick = () => { window._recapIdx = curIdx + 1; renderLastGameRecap(); };

    const nextBtn = h('button', 'font-family:Oswald,sans-serif;font-size:10px;font-weight:700;padding:1px 6px;border:1px solid var(--border);background:' + (curIdx > 0 ? '#fff' : 'var(--surface)') + ';color:' + (curIdx > 0 ? 'var(--blue)' : 'var(--muted)') + ';cursor:' + (curIdx > 0 ? 'pointer' : 'default') + ';', '\u25B6');
    nextBtn.title = 'Newer / Upcoming Game';
    if (curIdx > 0) nextBtn.onclick = () => { window._recapIdx = curIdx - 1; renderLastGameRecap(); };

    const gSel = h('select', 'flex:1;min-width:0;font-family:Lora,serif;font-size:9.5px;padding:1px 3px;border:1px solid var(--border);background:#fff;color:var(--text);');
    allGames.forEach((gm, idxOpt) => {
      const opt = document.createElement('option');
      opt.value = String(idxOpt);
      opt.textContent = (gm.label || ((gm.date || '') + ' vs ' + (gm.opp || 'OPP'))) + (gm._played ? '' : ' [PREVIEW]');
      if (idxOpt === curIdx) opt.selected = true;
      gSel.appendChild(opt);
    });
    gSel.onchange = () => { window._recapIdx = Number(gSel.value); renderLastGameRecap(); };
    navBar.appendChild(prevBtn);
    navBar.appendChild(gSel);
    navBar.appendChild(nextBtn);

    const thCss = 'padding:3px 4px;border:1px solid #d4d4d4;';
    el.innerHTML = '';
    el.appendChild(navBar);

    const tms = cachedTeamStats?.slices?.all || new Array();
    const lgMean = (key, fallback) => {
      const arr = tms.map(t => t[key]).filter(v => v != null);
      return arr.length ? (arr.reduce((a, b) => a + b, 0) / arr.length) : fallback;
    };
    const rankPct = (val, arr, lb) => {
      if (!arr.length || val == null) return 50;
      const sorted = arr.slice().sort((a, b) => lb ? (b - a) : (a - b));
      const idxR = sorted.findIndex(v => lb ? (v <= val) : (v >= val));
      const pos = idxR === -1 ? sorted.length - 1 : idxR;
      return Math.max(1, Math.min(99, Math.round((pos / Math.max(1, sorted.length - 1)) * 100)));
    };

    if (!g._played) {
      const oppU = String(g.opp || 'OPP').toUpperCase();
      const dtU = String(g.date || '');
      const locU = String(g.loc || (String(g.label || '').includes('@') ? 'Away' : 'Home'));
      const allLite = lite?.teams || new Array();
      const oppLite = allLite.find(t => String(t.abbrev || '').toUpperCase() === oppU);
      const oppTs = tms.find(t => String(t.TEAM_ABBREVIATION || '').toUpperCase() === oppU);

      if (dtU || g.time) {
        el.appendChild(h('div', 'font-size:9px;color:var(--muted);text-align:center;margin-bottom:2px;', [dtU, g.time, locU].filter(Boolean).join(' · ')));
      }
      el.appendChild(h('div', 'display:flex;align-items:center;justify-content:space-around;padding:2px 0 6px;border-bottom:1px solid var(--border);margin-bottom:5px;',
        logoNode('MXC'),
        h('div', 'font-family:Oswald,sans-serif;font-weight:700;font-size:18px;color:var(--blue);', locU === 'Away' ? '@' : 'VS'),
        logoNode(oppU)
      ));

      // 1. Opposing Team's 8 Factors
      const oEfg = oppTs?.EFG_PCT != null ? Number(oppTs.EFG_PCT) : ((oppLite?.offStats?.tsPct || 56) / 105);
      const oTov = oppTs?.TM_TOV_PCT != null ? Number(oppTs.TM_TOV_PCT) : ((oppLite?.offStats?.tovPct || 15.5) / 100);
      const oOrb = oppTs?.OREB_PCT != null ? Number(oppTs.OREB_PCT) : 0.285;
      const oFtr = oppLite?.offStats?.ftr != null ? (Number(oppLite.offStats.ftr) / 100) : 0.265;

      const dEfg = oppTs?.OPP_EFG_PCT != null ? Number(oppTs.OPP_EFG_PCT) : ((oppLite?.defStats?.tsPct || 56) / 105);
      const dTov = oppTs?.OPP_TOV_PCT != null ? Number(oppTs.OPP_TOV_PCT) : ((oppLite?.defStats?.tovPct || 15.5) / 100);
      const dOrb = oppTs?.DREB_PCT != null ? (1 - Number(oppTs.DREB_PCT)) : 0.285;
      const dFtr = oppLite?.defStats?.ftr != null ? (Number(oppLite.defStats.ftr) / 100) : 0.265;

      const offCells = new Array(
        snapTd((oEfg * 100).toFixed(1) + '%', rankPct(oEfg, tms.map(t => t.EFG_PCT).filter(v => v != null), false)),
        snapTd((oTov * 100).toFixed(1) + '%', rankPct(oTov, tms.map(t => t.TM_TOV_PCT).filter(v => v != null), true)),
        snapTd((oOrb * 100).toFixed(1) + '%', rankPct(oOrb, tms.map(t => t.OREB_PCT).filter(v => v != null), false)),
        snapTd((oFtr * 100).toFixed(1) + '%', rankPct(oFtr * 100, allLite.map(t => t.offStats?.ftr).filter(v => v != null), false))
      );
      const defCells = new Array(
        snapTd((dEfg * 100).toFixed(1) + '%', rankPct(dEfg, tms.map(t => t.OPP_EFG_PCT).filter(v => v != null), true)),
        snapTd((dTov * 100).toFixed(1) + '%', rankPct(dTov, tms.map(t => t.OPP_TOV_PCT).filter(v => v != null), false)),
        snapTd((dOrb * 100).toFixed(1) + '%', rankPct(dOrb, tms.map(t => t.DREB_PCT != null ? (1 - t.DREB_PCT) : null).filter(v => v != null), true)),
        snapTd((dFtr * 100).toFixed(1) + '%', rankPct(dFtr * 100, allLite.map(t => t.defStats?.ftr).filter(v => v != null), true))
      );

      el.appendChild(h('div', 'font-family:Oswald,sans-serif;font-size:11px;font-weight:700;text-align:center;color:#000;margin-bottom:3px;', oppU + ' Eight Factors Snapshot'));
      el.appendChild(h('table', 'width:100%;border-collapse:collapse;margin-bottom:4px;',
        h('thead', '', h('tr', 'background:#f1f5f9;font-family:Oswald,sans-serif;font-size:9.5px;color:#000;',
          h('th', thCss, ''), h('th', thCss, 'EFG%'), h('th', thCss, 'TOV%'), h('th', thCss, 'OR%'), h('th', thCss, 'FTR%')
        )),
        h('tbody', '',
          h('tr', '', h('td', 'padding:4px 5px;border:1px solid #d4d4d4;font-weight:700;font-size:10px;text-align:center;', oppU + ' Off'), ...offCells),
          h('tr', '', h('td', 'padding:4px 5px;border:1px solid #d4d4d4;font-weight:700;font-size:10px;text-align:center;', oppU + ' Def'), ...defCells)
        )
      ));

      // 2. Opposing Team's Best & Worst Duos
      const oppDuos = (oppLite?.lineups?.duos || new Array())
        .filter(d => Number(d.poss || 0) >= 25)
        .map(d => ({
          poss: Number(d.poss || 0),
          net: Number(d.netRtg || 0),
          avatars: String(d.players || '').split(' - ').map(nm => avatarNode(nm.trim(), 24))
        }))
        .sort((a, b) => b.net - a.net);

      if (oppDuos.length) {
        el.appendChild(h('div', 'margin-top:4px;padding-top:4px;border-top:1px solid var(--border);display:grid;grid-template-columns:1fr 1fr;gap:4px;',
          buildDuoCard('Best Duo', oppDuos.at(0), true),
          buildDuoCard('Worst Duo', oppDuos.length > 1 ? oppDuos.at(-1) : null, false)
        ));
      }

      // 3. Opposing Team's High & Low DRE Players
      const oppDres = (oppLite?.rosterStats || new Array())
        .filter(p => Number(p.poss || 0) >= 35)
        .map(p => {
          const poss = Number(p.poss || 1);
          const dre = (100 / poss) * (0.792 * Number(p.pts || 0) - 0.719 * Number(p.fga || 0) - 0.299 * Number(p.fta || 0) + 0.145 * Number(p.reb || 0) + 0.369 * Number(p.ast || 0) + 1.662 * Number(p.stl || 0) + 0.696 * Number(p.blk || 0) - 0.844 * Number(p.tov || 0));
          return { name: p.name, dre, poss: Math.round(poss) };
        })
        .sort((a, b) => b.dre - a.dre);

      if (oppDres.length) {
        el.appendChild(h('div', 'margin-top:5px;padding-top:4px;border-top:1px solid var(--border);display:grid;grid-template-columns:1fr 1fr;gap:4px;',
          buildDreCard('High', oppDres.at(0), true),
          oppDres.length > 1 ? buildDreCard('Low', oppDres.at(-1), false) : null
        ));
      }

      // 4. Top 2 Most Drastic League-Wide Outlier Insights for Opponent
      if (oppLite && allLite.length > 3) {
        const zInfo = (arr, val) => {
          const clean = arr.filter(v => v != null && !Number.isNaN(v));
          if (clean.length < 3 || val == null) return null;
          const mean = clean.reduce((a, b) => a + b, 0) / clean.length;
          const sd = Math.sqrt(clean.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / clean.length) || 1;
          const sorted = clean.slice().sort((a, b) => b - a);
          const rk = sorted.findIndex(v => Math.abs(v - val) < 1e-6) + 1;
          return { z: (val - mean) / sd, mean, rk, n: clean.length };
        };
        const zoneShare = (zObj, keys) => {
          if (!zObj) return null;
          const tot = Object.values(zObj).reduce((a, pair) => a + (Array.isArray(pair) ? Number(pair.at(1) || 0) : 0), 0);
          if (!tot) return null;
          const sub = keys.reduce((a, k) => a + (Array.isArray(zObj[k]) ? Number(zObj[k].at(1) || 0) : 0), 0);
          return (sub / tot) * 100;
        };
        const rimKeys = new Array('Restricted Area');
        const midKeys = new Array('Left Baseline Mid', 'Left Elbow / Wing Mid', 'Center Mid-Range', 'Right Elbow / Wing Mid', 'Right Baseline Mid');

        const cands = new Array(
          { lbl: 'Offensive TS%', val: oppLite.offStats?.tsPct, pool: allLite.map(t => t.offStats?.tsPct), goodHigh: true, fmt: v => v.toFixed(1) + '%' },
          { lbl: 'Defensive TS% Allowed', val: oppLite.defStats?.tsPct, pool: allLite.map(t => t.defStats?.tsPct), goodHigh: false, fmt: v => v.toFixed(1) + '%' },
{ lbl: '3PT Attempt Rate', val: oppLite.offStats?.threePar, pool: allLite.map(t => t.offStats?.threePar), style: true, fmt: v => v.toFixed(1) + '%' },
{ lbl: 'Opp 3PT Attempt Rate', val: oppLite.defStats?.threePar, pool: allLite.map(t => t.defStats?.threePar), style: true, fmt: v => v.toFixed(1) + '%' },
{ lbl: 'Offensive Turnover Rate', val: oppLite.offStats?.tovPct, pool: allLite.map(t => t.offStats?.tovPct), goodHigh: false, fmt: v => v.toFixed(1) + '%' },
{ lbl: 'Forced Turnover Rate', val: oppLite.defStats?.tovPct, pool: allLite.map(t => t.defStats?.tovPct), goodHigh: true, fmt: v => v.toFixed(1) + '%' },
{ lbl: 'Free Throw Rate', val: oppLite.offStats?.ftr, pool: allLite.map(t => t.offStats?.ftr), goodHigh: true, fmt: v => v.toFixed(1) + '%' },
{ lbl: 'Rim Frequency', val: zoneShare(oppLite.zones, rimKeys), pool: allLite.map(t => zoneShare(t.zones, rimKeys)), style: true, fmt: v => v.toFixed(1) + '%' },
{ lbl: 'Mid-Range Frequency', val: zoneShare(oppLite.zones, midKeys), pool: allLite.map(t => zoneShare(t.zones, midKeys)), style: true, fmt: v => v.toFixed(1) + '%' }
).map(c => {
const zi = zInfo(c.pool, c.val);
if (!zi) return null;
const tone = c.style ? 'style' : ((c.goodHigh ? zi.z >= 0 : zi.z <= 0) ? 'pos' : 'neg');
const tag = c.style ? 'STYLISTIC' : (tone === 'pos' ? 'STRENGTH' : 'WEAKNESS');
return {
absZ: Math.abs(zi.z),
tone,
tag,
text: oppU + ' ranks #' + zi.rk + '/' + zi.n + ' in ' + c.lbl + ' at ' + c.fmt(c.val) + ' (lg avg ' + c.fmt(zi.mean) + ').'
};
}).filter(Boolean).sort((a, b) => b.absZ - a.absZ);
const outBox = renderOutliersBox(oppU + ' League-Wide Outliers', cands);
if (outBox) el.appendChild(outBox);
}
return;
}
// Completed Game Recap
const gid = g.id || g.gid;
const lblStr = String(g.label || '');
const lblMatch = lblStr.match(/MXC\s+(?:vs.?|@)\s+([A-Z]{2,4})/i);
const dateMatch = lblStr.match(/^(\d{4}-\d{2}-\d{2})/);
const oppAb = (g.opp || (lblMatch ? lblMatch.at(1) : 'OPP')).toUpperCase();
const gameDate = g.date || (dateMatch ? dateMatch.at(1) : '');
    const gPoss = (sc && Array.isArray(sc.poss) ? sc.poss : new Array()).filter(p => p.gid === gid);
    const gShots = (sc && Array.isArray(sc.shots) ? sc.shots : new Array()).filter(s => s.gid === gid);
    const gFts = (sc && Array.isArray(sc.fts) ? sc.fts : new Array()).filter(f => f.gid === gid);
    const gTovs = (sc && Array.isArray(sc.turnovers) ? sc.turnovers : new Array()).filter(t => t.gid === gid);

    if (!gPoss.length && !gShots.length) {
      let mPts = (g.mxcScore != null ? g.mxcScore : '?'), oPts = (g.oppScore != null ? g.oppScore : '?'), stTxt = (g.time || 'FINAL'), statLine = '', leaderLine = '', mxcIsHome = String(g.loc || '').toLowerCase() === 'home';
      try {
        const [sbResp, bxResp] = await Promise.all([
          typeof nbaFetch === 'function' && gameDate
        ? (window.NBA_PROXY_URL ? nbaFetch('https://' + '://nba.com' + encodeURIComponent(gameDate)).catch(() => null) : Promise.resolve(null))
            : Promise.resolve(null),
          typeof nbaFetch === 'function' && gid
        ? (window.NBA_PROXY_URL ? nbaFetch('https://' + '://nba.com' + encodeURIComponent(gid) + '&LeagueID=20').catch(() => null) : Promise.resolve(null))
            : Promise.resolve(null)
        ]);
        const sbData = sbResp && sbResp.ok ? await sbResp.json().catch(() => null) : null;
        const bxData = bxResp && bxResp.ok ? await bxResp.json().catch(() => null) : null;
        const sbGame = (sbData?.scoreboard?.games || []).find(x => String(x.gameId) === String(gid)) || g._liveGame || null;
        const bg = bxData?.boxScoreTraditional || sbGame || null;
        if (bg) {
          const hTm = bg.homeTeam || {}, aTm = bg.awayTeam || {};
          if (String(hTm.teamTricode || '').toUpperCase() === 'MXC') mxcIsHome = true;
          else if (String(aTm.teamTricode || '').toUpperCase() === 'MXC') mxcIsHome = false;
          const mTm = mxcIsHome ? hTm : aTm, oTm = mxcIsHome ? aTm : hTm;
          if (mTm.score != null) mPts = mTm.score;
          if (oTm.score != null) oPts = oTm.score;
          if (sbGame?.gameStatusText) stTxt = sbGame.gameStatusText;
          else if (Number(sbGame?.gameStatus) === 2) stTxt = 'LIVE';
          const mSt = mTm.statistics || {}, oSt = oTm.statistics || {};
          if (mSt.fieldGoalsPercentage != null) {
            statLine = 'FG%: ' + (Number(mSt.fieldGoalsPercentage) * 100).toFixed(1) + '% vs ' + (Number(oSt.fieldGoalsPercentage || 0) * 100).toFixed(1) + '% ? 3P%: ' + (Number(mSt.threePointersPercentage || 0) * 100).toFixed(1) + '% ? REB: ' + (mSt.reboundsTotal ?? '?') + ' vs ' + (oSt.reboundsTotal ?? '?') + ' ? TOV: ' + (mSt.turnoversTotal ?? '?') + ' vs ' + (oSt.turnoversTotal ?? '?');
          }
          const topScorer = (mTm.players || []).slice().sort((a, b) => Number(b.statistics?.points || 0) - Number(a.statistics?.points || 0)).at(0);
          if (topScorer) {
            const pNm = topScorer.nameI || ((topScorer.firstName || '') + ' ' + (topScorer.familyName || '')).trim();
            leaderLine = 'MXC Leader: ' + pNm + ' (' + (topScorer.statistics?.points ?? 0) + ' PTS, ' + (topScorer.statistics?.reboundsTotal ?? 0) + ' REB, ' + (topScorer.statistics?.assists ?? 0) + ' AST)';
          }
        }
      } catch (err) {}

      el.appendChild(h('div', 'padding:8px 10px;border:1px solid var(--border);border-radius:6px;background:#fff;',
        h('div', 'display:flex;justify-content:space-between;align-items:center;margin-bottom:5px;',
          h('span', 'font-family:Oswald,sans-serif;font-size:11.5px;font-weight:700;color:var(--blue);', gameDate + ' ? MXC ' + (mxcIsHome ? 'vs.' : '@') + ' ' + oppAb),
          h('span', 'font-family:Oswald,sans-serif;font-size:10.5px;font-weight:700;padding:1px 6px;border-radius:4px;background:' + (stTxt === 'LIVE' ? '#fee2e2;color:#b91c1c;' : '#e0f2fe;color:#0369a1;'), stTxt)
        ),
        h('div', 'font-family:Oswald,sans-serif;font-size:19px;font-weight:700;color:var(--ink);margin-bottom:5px;',
          'MXC ' + mPts + ' ? ' + oppAb + ' ' + oPts
        ),
        statLine ? h('div', 'font-size:10.5px;color:var(--muted);margin-bottom:4px;', statLine) : null,
        h('div', 'font-size:10.5px;' + (leaderLine ? 'font-weight:600;color:var(--ink);' : 'color:var(--muted);'),
          leaderLine || 'Run update_2027.bat to sync full play-by-play shot chart.'
        )
      ));
      return;
    }
    const periods = Array.from(new Set(gPoss.map(p => Number(p.p || 1)))).sort((a, b) => a - b);
let mxcTot = 0, oppTot = 0;
const qCols = periods.map(pNum => {
const mPts = gShots.filter(s => Number(s.p) === pNum && s.side === 'off' && Number(s.made) === 1).reduce((a, s) => a + (Number(s.val) || 2), 0)
+ gFts.filter(f => Number(f.p) === pNum && f.side === 'off' && Number(f.made) === 1).length;
const oPts = gShots.filter(s => Number(s.p) === pNum && s.side === 'def' && Number(s.made) === 1).reduce((a, s) => a + (Number(s.val) || 2), 0)
+ gFts.filter(f => Number(f.p) === pNum && f.side === 'def' && Number(f.made) === 1).length;
mxcTot += mPts; oppTot += oPts;
return { lbl: pNum <= 4 ? ('Q' + pNum) : ('OT' + (pNum - 4)), mPts, oPts };
});
const calc4F = (side) => {
const pA = gPoss.filter(p => p.side === side);
const sA = gShots.filter(s => s.side === side);
const fA = gFts.filter(f => f.side === side);
const tA = gTovs.filter(t => t.side === side);
const fgm = sA.filter(s => Number(s.made) === 1).length;
const fg3m = sA.filter(s => Number(s.made) === 1 && Number(s.val) === 3).length;
const efg = sA.length ? (fgm + 0.5 * fg3m) / sA.length : 0;
const tov = pA.length ? tA.length / pA.length : 0;
const rebOpps = (sA.length - fgm) + fA.filter(f => Number(f.made) === 0 && /1 of 1|2 of 2|3 of 3/.test(String(f.sub || ''))).length;
const orb = rebOpps ? pA.reduce((a, p) => a + (Number(p.oreb) || 0), 0) / rebOpps : 0;
const ftr = sA.length ? fA.length / sA.length : 0;
return { efg, tov, orb, ftr, sA, fA, tA, pA, fg3m };
};
const tm4 = calc4F('off');
const op4 = calc4F('def');
const normCdfPct = (z) => {
const t = 1 / (1 + 0.2316419 * Math.abs(z));
const d = 0.3989423 * Math.exp(-z * z / 2);
const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
const cdf = z > 0 ? (1 - p) : p;
return Math.max(1, Math.min(99, Math.round(cdf * 100)));
};
const singleGamePct = (val, mean, sd, lb) => normCdfPct(lb ? -((val - mean) / sd) : ((val - mean) / sd));
const mEfg = lgMean('EFG_PCT', 0.535), mTov = lgMean('TM_TOV_PCT', 0.155), mOrb = lgMean('OREB_PCT', 0.285), mFtr = 0.265;
const tmCells = new Array(
snapTd((tm4.efg * 100).toFixed(1) + '%', singleGamePct(tm4.efg, mEfg, 0.055, false)),
snapTd((tm4.tov * 100).toFixed(1) + '%', singleGamePct(tm4.tov, mTov, 0.038, true)),
snapTd((tm4.orb * 100).toFixed(1) + '%', singleGamePct(tm4.orb, mOrb, 0.065, false)),
snapTd((tm4.ftr * 100).toFixed(1) + '%', singleGamePct(tm4.ftr, mFtr, 0.085, false))
);
const opCells = new Array(
snapTd((op4.efg * 100).toFixed(1) + '%', singleGamePct(op4.efg, mEfg, 0.055, true)),
snapTd((op4.tov * 100).toFixed(1) + '%', singleGamePct(op4.tov, mTov, 0.038, false)),
snapTd((op4.orb * 100).toFixed(1) + '%', singleGamePct(op4.orb, mOrb, 0.065, true)),
snapTd((op4.ftr * 100).toFixed(1) + '%', singleGamePct(op4.ftr, mFtr, 0.085, true))
);
const duoMap = {};
gPoss.forEach(p => {
const on = (p.on || new Array()).map(Number).sort((a, b) => a - b);
if (on.length < 2) return;
for (let i = 0; i < on.length; i++) {
for (let j = i + 1; j < on.length; j++) {
const dk = on.at(i) + '-' + on.at(j);
if (!duoMap[dk]) duoMap[dk] = { ids: new Array(on.at(i), on.at(j)), off: 0, def: 0 };
if (p.side === 'off') duoMap[dk].off++; else duoMap[dk].def++;
}
}
});
const pList = Array.isArray(sc.players) ? sc.players : Object.values(sc.players || {});
const idFull = {}; pList.forEach(p => { idFull[Number(p.id)] = p.name || String(p.id); });
const allDuos = Object.values(duoMap).map(d => ({ ...d, totPoss: Math.round((d.off + d.def) / 2) }));
const minDuoPoss = new Array(45, 38, 32, 26).find(t => allDuos.filter(d => d.totPoss >= t).length >= 2) || 24;
const duoScores = allDuos
.filter(d => d.totPoss >= minDuoPoss)
.map(d => {
const hasAll = (arr) => d.ids.every(id => (arr || new Array()).map(Number).includes(id));
const ptsFor = gShots.filter(s => s.side === 'off' && Number(s.made) === 1 && hasAll(s.on)).reduce((a, s) => a + (Number(s.val) || 2), 0)
+ gFts.filter(f => f.side === 'off' && Number(f.made) === 1 && hasAll(f.on)).length;
const ptsAg = gShots.filter(s => s.side === 'def' && Number(s.made) === 1 && hasAll(s.on)).reduce((a, s) => a + (Number(s.val) || 2), 0)
+ gFts.filter(f => f.side === 'def' && Number(f.made) === 1 && hasAll(f.on)).length;
const net = (ptsFor / Math.max(1, d.off) * 100) - (ptsAg / Math.max(1, d.def) * 100);
return { poss: d.totPoss, net, avatars: d.ids.map(id => avatarNode(idFull[id] || id, 24)) };
}).sort((a, b) => b.net - a.net);
const pDres = pList.map(pe => {
const pid = Number(pe.id);
const pOff = gPoss.filter(p => p.side === 'off' && (p.on || new Array()).map(Number).includes(pid)).length;
const pDef = gPoss.filter(p => p.side === 'def' && (p.on || new Array()).map(Number).includes(pid)).length;
const poss = Math.round((pOff + pDef) / 2);
if (poss < 30) return null;
const sh = gShots.filter(s => s.side === 'off' && Number(s.pid) === pid);
const ft = gFts.filter(f => f.side === 'off' && Number(f.pid) === pid);
const tv = gTovs.filter(t => t.side === 'off' && Number(t.pid) === pid).length;
const st = gTovs.filter(t => t.side === 'def' && Number(t.spid) === pid).length;
const pts = sh.filter(s => Number(s.made) === 1).reduce((a, s) => a + (Number(s.val) || 2), 0) + ft.filter(f => Number(f.made) === 1).length;
const dre = (100 / poss) * (0.792 * pts - 0.719 * sh.length - 0.299 * ft.length + 1.662 * st - 0.844 * tv);
return { name: pe.name, dre, poss };
}).filter(Boolean).sort((a, b) => b.dre - a.dre);
if (gameDate) el.appendChild(h('div', 'font-size:9px;color:var(--muted);text-align:center;margin-bottom:2px;', gameDate));
el.appendChild(h('div', 'display:flex;align-items:center;justify-content:space-around;padding:2px 0 6px;border-bottom:1px solid var(--border);margin-bottom:5px;',
logoNode('MXC'),
h('div', 'font-family:Oswald,sans-serif;font-weight:700;font-size:22px;color:#000;', mxcTot + ' – ' + oppTot),
logoNode(oppAb)
));
el.appendChild(h('table', 'width:100%;border-collapse:collapse;font-size:9.5px;text-align:right;margin-bottom:6px;',
h('thead', '', h('tr', 'border-bottom:1px solid var(--border);color:var(--muted);',
h('th', 'text-align:left;', 'QTR'), ...qCols.map(q => h('th', '', q.lbl)), h('th', '', 'TOT')
)),
h('tbody', '',
h('tr', '', h('td', 'text-align:left;font-weight:700;color:var(--blue);', 'MXC'), ...qCols.map(q => h('td', '', q.mPts)), h('td', 'font-weight:700;', mxcTot)),
h('tr', 'border-bottom:1px solid var(--border);', h('td', 'text-align:left;font-weight:700;', oppAb), ...qCols.map(q => h('td', '', q.oPts)), h('td', 'font-weight:700;', oppTot))
)
));
el.appendChild(h('div', 'font-family:Oswald,sans-serif;font-size:11px;font-weight:700;text-align:center;color:#000;margin-bottom:3px;', 'Four Factors Team Snapshot'));
el.appendChild(h('table', 'width:100%;border-collapse:collapse;margin-bottom:4px;',
h('thead', '', h('tr', 'background:#f1f5f9;font-family:Oswald,sans-serif;font-size:9.5px;color:#000;',
h('th', thCss, ''), h('th', thCss, 'EFG%'), h('th', thCss, 'TOV%'), h('th', thCss, 'OR%'), h('th', thCss, 'FTR%')
)),
h('tbody', '',
h('tr', '', h('td', 'padding:4px 5px;border:1px solid #d4d4d4;font-weight:700;font-size:10px;text-align:center;', 'Team'), ...tmCells),
h('tr', '', h('td', 'padding:4px 5px;border:1px solid #d4d4d4;font-weight:700;font-size:10px;text-align:center;', 'Opponent'), ...opCells)
)
));
el.appendChild(h('div', 'margin-top:4px;padding-top:4px;border-top:1px solid var(--border);display:grid;grid-template-columns:1fr 1fr;gap:4px;',
buildDuoCard('Best Duo', duoScores.at(0), true),
buildDuoCard('Worst Duo', duoScores.length > 1 ? duoScores.at(-1) : null, false)
));
if (pDres.length) {
el.appendChild(h('div', 'margin-top:5px;padding-top:4px;border-top:1px solid var(--border);display:grid;grid-template-columns:1fr 1fr;gap:4px;',
buildDreCard('High', pDres.at(0), true),
pDres.length > 1 ? buildDreCard('Low', pDres.at(-1), false) : null
));
}
// Top 2 Single-Game Outliers vs. Season Normal
const allShotsSzn = sc.shots || new Array();
const mxcOffSzn = allShotsSzn.filter(s => s.side === 'off');
const oppOffSzn = allShotsSzn.filter(s => s.side === 'def');
const szn3Rate = (arr) => arr.length ? arr.filter(s => Number(s.val) === 3).length / arr.length : 0.38;
const sznRimRate = (arr) => arr.length ? arr.filter(s => Math.hypot(Number(s.x || 250) - 250, Number(s.y || 80) - 52) <= 48).length / arr.length : 0.36;
const szn3Pct = (arr) => {
const t = arr.filter(s => Number(s.val) === 3);
return t.length ? t.filter(s => Number(s.made) === 1).length / t.length : 0.35;
};
const g3AttMxc = tm4.sA.filter(s => Number(s.val) === 3).length;
const g3PctMxc = g3AttMxc ? tm4.fg3m / g3AttMxc : 0;
const g3RateMxc = tm4.sA.length ? g3AttMxc / tm4.sA.length : 0;
const gRimRateMxc = tm4.sA.length ? tm4.sA.filter(s => Math.hypot(Number(s.x || 250) - 250, Number(s.y || 80) - 52) <= 48).length / tm4.sA.length : 0;
const g3AttOpp = op4.sA.filter(s => Number(s.val) === 3).length;
const g3PctOpp = g3AttOpp ? op4.fg3m / g3AttOpp : 0;
const nMxcEfg = szn3Pct(mxcOffSzn) ? mEfg : 0.535;
const nMxc3Pct = szn3Pct(mxcOffSzn);
const nMxc3Rate = szn3Rate(mxcOffSzn);
const nMxcRim = sznRimRate(mxcOffSzn);
const nOpp3Pct = szn3Pct(oppOffSzn);
const gameOutliers = new Array(
{ z: (tm4.efg - nMxcEfg) / 0.055, tone: tm4.efg >= nMxcEfg ? 'pos' : 'neg', tag: tm4.efg >= nMxcEfg ? 'SURGE' : 'COLD', text: 'MXC posted a ' + (tm4.efg * 100).toFixed(1) + '% eFG vs. ' + (nMxcEfg * 100).toFixed(1) + '% season normal.' },
{ z: (g3PctMxc - nMxc3Pct) / 0.085, tone: g3PctMxc >= nMxc3Pct ? 'pos' : 'neg', tag: g3PctMxc >= nMxc3Pct ? 'HOT 3PT' : 'COLD 3PT', text: 'MXC shot ' + (g3PctMxc * 100).toFixed(1) + '% from 3 (' + tm4.fg3m + '/' + g3AttMxc + ') vs. ' + (nMxc3Pct * 100).toFixed(1) + '% normal.' },
{ z: (g3PctOpp - nOpp3Pct) / 0.085, tone: g3PctOpp <= nOpp3Pct ? 'pos' : 'neg', tag: 'OPP 3PT', text: oppAb + ' shot ' + (g3PctOpp * 100).toFixed(1) + '% from 3 (' + op4.fg3m + '/' + g3AttOpp + ') vs. ' + (nOpp3Pct * 100).toFixed(1) + '% allowed normal.' },
{ z: (tm4.tov - mTov) / 0.038, tone: tm4.tov <= mTov ? 'pos' : 'neg', tag: 'BALL SECURITY', text: 'MXC turnover rate was ' + (tm4.tov * 100).toFixed(1) + '% (' + tm4.tA.length + ' TOV) vs. ' + (mTov * 100).toFixed(1) + '% normal.' },
{ z: (op4.tov - mTov) / 0.038, tone: op4.tov >= mTov ? 'pos' : 'neg', tag: 'DISRUPTION', text: 'Forced ' + oppAb + ' into a ' + (op4.tov * 100).toFixed(1) + '% TOV rate (' + op4.tA.length + ' TOV) vs. ' + (mTov * 100).toFixed(1) + '% normal.' },
{ z: (tm4.orb - mOrb) / 0.065, tone: tm4.orb >= mOrb ? 'pos' : 'neg', tag: 'GLASS', text: 'MXC grabbed ' + (tm4.orb * 100).toFixed(1) + '% of offensive boards vs. ' + (mOrb * 100).toFixed(1) + '% normal.' },
{ z: (g3RateMxc - nMxc3Rate) / 0.075, tone: 'style', tag: 'STYLISTIC', text: (g3RateMxc * 100).toFixed(1) + '% of MXC shots came from 3PT vs. ' + (nMxc3Rate * 100).toFixed(1) + '% normal.' },
{ z: (gRimRateMxc - nMxcRim) / 0.075, tone: 'style', tag: 'STYLISTIC', text: (gRimRateMxc * 100).toFixed(1) + '% of MXC shots came at the rim vs. ' + (nMxcRim * 100).toFixed(1) + '% normal.' }
).map(o => ({ ...o, absZ: Math.abs(o.z) })).sort((a, b) => b.absZ - a.absZ);
const gOutBox = renderOutliersBox('Game Outliers vs. Season Normal', gameOutliers);
if (gOutBox) el.appendChild(gOutBox);
} catch (e) {
el.textContent = 'Recap unavailable.';
}
}


async function renderInlineShotCharts() {
  const grid = document.getElementById('inlineShotChartsGrid');
  const sel = document.getElementById('inlineScPlayer');
  if (!grid) return;
  try {
    const sc = await fetch('data/shot_charts_' + SEASON + '.json?v=' + Date.now()).then(r => r.ok ? r.json() : null);
    if (!sc || !Array.isArray(sc.games) || !sc.games.length) {
      grid.innerHTML = '<div style="color:var(--muted);font-size:11px;">No shot chart data available yet.</div>';
      return;
    }

    const pList = Array.isArray(sc.players) ? sc.players : Object.values(sc.players || {});
    if (sel && sel.options.length <= 1) {
      const mxcIds = new Set((sc.shots || new Array()).filter(s => s.side === 'off').map(s => String(s.pid)));
      pList
        .filter(p => !mxcIds.size || mxcIds.has(String(p.id)))
        .slice()
        .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')))
        .forEach(p => {
          const opt = document.createElement('option');
          opt.value = String(p.id);
          opt.textContent = p.name || String(p.id);
          sel.appendChild(opt);
        });
    }

    const games = sc.games;
    const gSlice = _inlineScSpan === 'last1' ? games.slice(0, 1) : (_inlineScSpan === 'last3' ? games.slice(0, 3) : games);
    const gidSet = new Set(gSlice.map(g => String(g.id || g.gid || '').trim()));
    const pidFilter = sel ? sel.value : 'ALL';

    const shots = (sc.shots || new Array()).filter(s =>
      (_inlineScSpan === 'season' || gidSet.has(String(s.gid || '').trim())) && (pidFilter === 'ALL' || s.side !== 'off' || String(s.pid) === pidFilter)
    );
    const fts = (sc.fts || new Array()).filter(f =>
      (_inlineScSpan === 'season' || gidSet.has(String(f.gid || '').trim())) && (pidFilter === 'ALL' || f.side !== 'off' || String(f.pid) === pidFilter)
    );
    const tovs = (sc.turnovers || new Array()).filter(t =>
      (_inlineScSpan === 'season' || gidSet.has(String(t.gid || '').trim())) && (pidFilter === 'ALL' || t.side !== 'off' || String(t.pid) === pidFilter)
    );
    const poss = (sc.poss || new Array()).filter(p => _inlineScSpan === 'season' || gidSet.has(String(p.gid || '').trim()));

    const ZONE_POLYS = new Array(
      { k: 'c3_l',   d: 'M 0 0 L 30 0 L 30 140 L 0 140 Z', lx: 15, ly: 76, avg: 0.375 },
      { k: 'c3_r',   d: 'M 470 0 L 500 0 L 500 140 L 470 140 Z', lx: 485, ly: 76, avg: 0.375 },
      { k: 'w3_l',   d: 'M 0 140 L 30 140 A 237.5 237.5 0 0 0 185 280 L 90 385 L 0 385 Z', lx: 82, ly: 292, avg: 0.355 },
      { k: 'ab3_c',  d: 'M 185 280 A 237.5 237.5 0 0 0 315 280 L 410 385 L 90 385 Z', lx: 250, ly: 334, avg: 0.355 },
      { k: 'w3_r',   d: 'M 470 140 L 500 140 L 500 385 L 410 385 L 315 280 A 237.5 237.5 0 0 0 470 140 Z', lx: 418, ly: 292, avg: 0.355 },
      { k: 'mid_l',  d: 'M 30 0 L 170 0 L 170 140 L 30 140 Z', lx: 100, ly: 76, avg: 0.395 },
      { k: 'mid_r',  d: 'M 330 0 L 470 0 L 470 140 L 330 140 Z', lx: 400, ly: 76, avg: 0.395 },
      { k: 'mid_bl', d: 'M 30 140 L 170 140 L 170 190 L 198 228 L 185 280 A 237.5 237.5 0 0 1 30 140 Z', lx: 118, ly: 205, avg: 0.395 },
      { k: 'mid_bc', d: 'M 198 228 L 302 228 L 315 280 A 237.5 237.5 0 0 1 185 280 Z', lx: 250, ly: 256, avg: 0.405 },
      { k: 'mid_br', d: 'M 330 140 L 470 140 A 237.5 237.5 0 0 1 315 280 L 302 228 L 330 190 Z', lx: 382, ly: 205, avg: 0.395 },
      { k: 'paint',  d: 'M 170 0 L 330 0 L 330 190 L 302 228 L 198 228 L 170 190 Z', lx: 250, ly: 158, avg: 0.425 },
      { k: 'rim',    d: 'M 205 0 L 295 0 L 295 52 A 45 45 0 0 1 205 52 Z', lx: 250, ly: 52, avg: 0.635 }
    );

    const isCenteredCoords = (sc.shots || new Array()).some(sh => Number(sh.x) < 0);
    const mapZoneKey = (s) => {
      let x = Number(s.x ?? (isCenteredCoords ? 0 : 250));
      let y = Number(s.y ?? 80);
      if (isCenteredCoords) {
        x = x + 250;
        y = y + 52;
      }
      const dx = x - 250, dy = y - 52, dist = Math.hypot(dx, dy);
      const is3 = Number(s.val) === 3 || dist >= 225 || x <= 42 || x >= 458;
      if (!is3) {
        if (dist <= 48) return 'rim';
        if (x >= 170 && x <= 330 && y <= 215) return 'paint';
        if (y <= 140) return x < 250 ? 'mid_l' : 'mid_r';
        if (x < 198) return 'mid_bl';
        if (x > 302) return 'mid_br';
        return 'mid_bc';
      }
      if (y <= 140) return x < 250 ? 'c3_l' : 'c3_r';
      if (x < 185) return 'w3_l';
      if (x > 315) return 'w3_r';
      return 'ab3_c';
    };

    const buildCourtCard = (side, title) => {
      const sSide = shots.filter(s => s.side === side);
      const fSide = fts.filter(f => f.side === side);
      const tSide = tovs.filter(t => t.side === side);
      const pSide = poss.filter(p => p.side === side);

      const totA = sSide.length;
      const s2 = sSide.filter(s => Number(s.val) !== 3);
      const s3 = sSide.filter(s => Number(s.val) === 3);
      const m2 = s2.filter(s => Number(s.made) === 1).length, a2 = s2.length;
      const m3 = s3.filter(s => Number(s.made) === 1).length, a3 = s3.length;

      const ts2Pct = a2 ? ((m2 / a2) * 100).toFixed(1) : '0.0';
      const ts3Pct = a3 ? (((1.5 * m3) / a3) * 100).toFixed(1) : '0.0';
      const ftrPct = totA ? ((fSide.length / totA) * 100).toFixed(1) : '0.0';
      const par3Pct = totA ? ((a3 / totA) * 100).toFixed(1) : '0.0';
      const possDen = pSide.length || (totA + 0.44 * fSide.length + tSide.length);
      const tovPct = possDen ? ((tSide.length / possDen) * 100).toFixed(1) : '0.0';

      const byZ = {};
      ZONE_POLYS.forEach(z => { byZ[z.k] = { m: 0, a: 0 }; });
      sSide.forEach(s => {
        const zk = mapZoneKey(s);
        if (!byZ[zk]) byZ[zk] = { m: 0, a: 0 };
        byZ[zk].a++;
        if (Number(s.made) === 1) byZ[zk].m++;
      });

      const ns = ['http:/', 'www.w3.org', '2000', 'svg'].join('/');
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', '0 0 500 385');
      svg.style.cssText = 'width:100%;height:auto;border:1px solid #94a3b8;background:#f4f4f4;display:block;';

      const addEl = (tag, attrs) => {
        const node = document.createElementNS(ns, tag);
        Object.entries(attrs).forEach(([k, v]) => node.setAttribute(k, String(v)));
        svg.appendChild(node);
        return node;
      };

      const zoneStyle = (st, avg) => {
        if (!st.a) return { fill: '#f1f5f9', dark: false };
        const diff = (st.m / st.a) - avg;
        const rel = side === 'def' ? -diff : diff;
        if (rel >= 0.06) return { fill: '#22a559', dark: true };
        if (rel >= 0.02) return { fill: '#86efac', dark: false };
        if (rel > -0.025) return { fill: '#fef08a', dark: false };
        if (rel > -0.065) return { fill: '#fca5a5', dark: false };
        return { fill: '#dc3545', dark: true };
      };

      ZONE_POLYS.forEach(z => {
        const st = byZ[z.k] || { m: 0, a: 0 };
        const sty = zoneStyle(st, z.avg);
        addEl('path', { d: z.d, fill: sty.fill, stroke: '#ffffff', 'stroke-width': 1.5 });
      });

      addEl('rect', { x: 0, y: 0, width: 500, height: 385, fill: 'none', stroke: '#334155', 'stroke-width': 2 });
      addEl('rect', { x: 170, y: 0, width: 160, height: 190, fill: 'none', stroke: '#ffffff', 'stroke-width': 1.6 });
      addEl('circle', { cx: 250, cy: 190, r: 60, fill: 'none', stroke: '#334155', 'stroke-width': 1.4 });
      addEl('path', { d: 'M 210 52 A 40 40 0 0 0 290 52', fill: 'none', stroke: '#ffffff', 'stroke-width': 1.4 });
      addEl('path', { d: 'M 30 0 L 30 140 A 237.5 237.5 0 0 0 470 140 L 470 0', fill: 'none', stroke: '#ffffff', 'stroke-width': 2.5 });
      addEl('path', { d: 'M 30 0 L 30 140 A 237.5 237.5 0 0 0 470 140 L 470 0', fill: 'none', stroke: '#1e293b', 'stroke-width': 1.2 });
      addEl('line', { x1: 220, y1: 40, x2: 280, y2: 40, stroke: '#ffffff', 'stroke-width': 3 });
      addEl('circle', { cx: 250, cy: 52, r: 8, fill: 'none', stroke: '#ffffff', 'stroke-width': 2 });

      ZONE_POLYS.forEach(z => {
        const st = byZ[z.k] || { m: 0, a: 0 };
        const sty = zoneStyle(st, z.avg);
        const pct = st.a ? Math.round((st.m / st.a) * 100) : 0;
        const freq = totA ? Math.round((st.a / totA) * 100) : 0;
        const isCorner = z.k === 'c3_l' || z.k === 'c3_r';
        const txtCol = sty.dark ? '#ffffff' : '#0A0A0A';
        const strokeCol = sty.dark ? '#111827' : '#ffffff';

        const t1 = addEl('text', {
          x: z.lx, y: z.ly - 2, 'text-anchor': 'middle',
          'font-family': 'Oswald,sans-serif', 'font-size': isCorner ? '11' : '15', 'font-weight': '700',
          fill: txtCol, stroke: strokeCol, 'stroke-width': '2.4px', 'paint-order': 'stroke', 'stroke-linejoin': 'round'
        });
        t1.textContent = st.a ? (pct + '%') : '0%';

        const t2 = addEl('text', {
          x: z.lx, y: z.ly + 11, 'text-anchor': 'middle',
          'font-family': 'Oswald,sans-serif', 'font-size': isCorner ? '8' : '9.8', 'font-weight': '600',
          fill: txtCol, stroke: strokeCol, 'stroke-width': '2px', 'paint-order': 'stroke', 'stroke-linejoin': 'round'
        });
        t2.textContent = st.m + '/' + st.a + ' (' + freq + '%)';
      });

      const card = document.createElement('div');
      card.style.cssText = 'border:1px solid var(--border);background:#fff;padding:6px 8px 6px;';

      const hdr = document.createElement('div');
      hdr.style.cssText = 'font-family:Oswald,sans-serif;font-size:14px;font-weight:700;color:var(--blue);line-height:1.1;text-transform:uppercase;margin-bottom:2px;';
      hdr.textContent = title;
      card.appendChild(hdr);

      const sub = document.createElement('div');
      sub.style.cssText = 'font-family:Lora,serif;font-size:10px;color:var(--dim);margin-bottom:5px;line-height:1.3;';
      sub.innerHTML = '2PM-2PA: <b style="color:var(--blue);">' + m2 + '-' + a2 + '</b> &middot; '
                    + '2PT TS%: <b style="color:var(--blue);">' + ts2Pct + '%</b> &middot; '
                    + '3PM-3PA: <b style="color:var(--blue);">' + m3 + '-' + a3 + '</b> &middot; '
                    + '3PT TS%: <b style="color:var(--blue);">' + ts3Pct + '%</b> &middot; '
                    + 'FTr: <b style="color:var(--blue);">' + ftrPct + '%</b> &middot; '
                    + '3PAr: <b style="color:var(--blue);">' + par3Pct + '%</b> &middot; '
                    + 'TOV%: <b style="color:var(--blue);">' + tovPct + '%</b>';
      card.appendChild(sub);

      card.appendChild(svg);
      return card;
    };

    grid.innerHTML = '';
    const offTitle = pidFilter === 'ALL' ? 'MXC OFFENSE' : ((sel.options[sel.selectedIndex]?.textContent || 'PLAYER').toUpperCase() + ' OFFENSE');
    grid.appendChild(buildCourtCard('off', offTitle));
    grid.appendChild(buildCourtCard('def', 'MXC DEFENSE'));
  } catch (e) {
    grid.innerHTML = '<div style="color:var(--red);font-size:11px;">Shot charts unavailable.</div>';
  }
}




async function initWowySlots() {
  const wrap = document.getElementById('wowySlots');
  if (!wrap) return;
  try {
    const [sc, ld] = await Promise.all([
      fetch('data/shot_charts_' + SEASON + '.json?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
      ((window._wowyLineupData && window._wowyLineupSeason === SEASON) ? Promise.resolve(window._wowyLineupData) : fetch(LINEUP_DATA_PATH() + '?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null))
    ]);
    if (sc) { window._wowyShotData = sc; window._wowyShotSeason = SEASON; }
    if (ld) { window._wowyLineupData = ld; window._wowyLineupSeason = SEASON; }

    const normKey = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[.,'’\-]/g, ' ').split(/\s+/).filter(w => w && !/^(jr|sr|ii|iii|iv|v)$/.test(w)).join(' ');
    const initLast = (s) => { const p = normKey(s).split(' '); return p.length >= 2 ? (p + '_' + p[p.length - 1]) : normKey(s); };

    const rosterMap = new Map();
    const scPlayers = Array.isArray(sc?.players) ? sc.players : Object.values(sc?.players || {});
    scPlayers.forEach(p => {
      if (!p || !p.name) return;
      const k = normKey(p.name);
      if (!rosterMap.has(k)) rosterMap.set(k, { key: k, name: p.name, scIds: new Set() });
      rosterMap.get(k).scIds.add(Number(p.id));
    });
    Object.entries(ld?.playerXref || {}).forEach(([ab, info]) => {
      const full = info?.name || ab;
      const k = normKey(full), il = initLast(full);
      let entry = rosterMap.get(k);
      if (!entry) { for (const v of rosterMap.values()) { if (initLast(v.name) === il) { entry = v; break; } } }
      if (!entry) { entry = { key: k, name: full, scIds: new Set() }; rosterMap.set(k, entry); }
      if (info?.id != null) entry.scIds.add(Number(info.id));
    });

    window._wowyRosterList = Array.from(rosterMap.values()).sort((a, b) => a.name.localeCompare(b.name));
    wrap.innerHTML = '';
    for (let i = 1; i <= 5; i++) {
      const col = document.createElement('div');
      col.style.cssText = 'min-width:0;';
      const lbl = document.createElement('div');
      lbl.style.cssText = 'font-family:Lora,serif;font-size:9.5px;color:var(--muted);text-align:center;margin-bottom:2px;';
      lbl.textContent = 'Player ' + i;
      const sel = document.createElement('select');
      sel.id = 'wowySlot' + i;
      sel.style.cssText = 'width:100%;font-family:Lora,serif;font-size:10px;padding:2px 2px;border:1px solid var(--border);background:#fff;';
      const blank = document.createElement('option'); blank.value = ''; sel.appendChild(blank);
      window._wowyRosterList.forEach(p => { const o = document.createElement('option'); o.value = p.key; o.textContent = p.name; sel.appendChild(o); });
      sel.addEventListener('change', () => { if (typeof runWowy === 'function') runWowy(); });
      col.appendChild(lbl); col.appendChild(sel); wrap.appendChild(col);
    }
  } catch (e) {}
}

function clearWowySlots() {
  for (let i = 1; i <= 5; i++) { const s = document.getElementById('wowySlot' + i); if (s) s.value = ''; }
  const res = document.getElementById('wowyResults');
  if (res) res.innerHTML = '<div style="padding:10px;border:1px dashed var(--border);color:var(--muted);text-align:center;font-family:Lora,serif;font-size:11px;">Select at least one player above to generate visual on/off splits.</div>';
}

async function runWowy() {
  const res = document.getElementById('wowyResults');
  if (!res) return;
  const selectedKeys = new Array();
  for (let i = 1; i <= 5; i++) {
    const v = document.getElementById('wowySlot' + i)?.value;
    if (v && !selectedKeys.includes(v)) selectedKeys.push(v);
  }
  if (!selectedKeys.length) { clearWowySlots(); return; }

  let sc = window._wowyShotData;
  let idx = window._wowyPlayersIdx;
  let ld = window._wowyLineupData;
  if (!sc) {
    sc = await fetch('data/shot_charts_' + SEASON + '.json?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null);
    if (sc) { window._wowyShotData = sc; window._wowyShotSeason = SEASON; }
  }
  if (!idx) {
    idx = await fetch('data/players_index.json?v=' + Date.now()).then(r => r.ok ? r.json() : new Array()).catch(() => new Array());
    window._wowyPlayersIdx = idx;
  }
  if (!ld) {
    ld = await fetch(LINEUP_DATA_PATH() + '?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null);
    if (ld) { window._wowyLineupData = ld; window._wowyLineupSeason = SEASON; }
  }
  if (!sc || !Array.isArray(sc.poss)) {
    res.innerHTML = '<span style="color:var(--muted);">Play-by-play lineup data unavailable.</span>';
    return;
  }

  const normN = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[.,'’\-]/g, ' ').split(/\s+/).filter(w => w && !/^(jr|sr|ii|iii|iv|v)$/.test(w)).join(' ');
  const photoMap = {};
  const addPhoto = (nm, u) => {
    if (!nm || !u) return;
    photoMap[normN(nm)] = u;
    const pts = normN(nm).split(' ');
    if (pts.length >= 2) photoMap[pts.at(0) + '_' + pts.at(-1)] = u;
  };
  Object.entries(ld?.playerXref || {}).forEach(([ab, info]) => { if (info?.photoUrl) { addPhoto(ab, info.photoUrl); addPhoto(info.name, info.photoUrl); } });
  (Array.isArray(idx) ? idx : Object.values(idx || {})).forEach(p => { if (p?.name && p?.photoUrl) addPhoto(p.name, p.photoUrl); });
  const getPhoto = (nm) => {
    const c = normN(nm), pts = c.split(' ');
    return photoMap[c] || (pts.length >= 2 ? photoMap[pts.at(0) + '_' + pts.at(-1)] : null);
  };

  const roster = window._wowyRosterList || new Array();
  const selectedObjs = selectedKeys.map(k => {
    const found = roster.find(r => r.key === k) || { key: k, name: k, scIds: new Set() };
    const last = String(found.name || '').replace(/,\s*(jr|sr|ii|iii|iv|v)\.?$/i, '').split(' ').pop();
    return { ...found, last, photo: getPhoto(found.name), ids: Array.from(found.scIds) };
  });

  const tms = cachedTeamStats?.slices?.all || new Array();
  const lgAvg = (k, fb) => {
    const vals = tms.map(t => t[k]).filter(v => v != null).map(Number);
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : fb;
  };
  const lgOff = lgAvg('OFF_RATING', 110.5);
  const lgDef = lgAvg('DEF_RATING', 110.5);
  const lgNet = lgOff - lgDef;
  const lgTs  = lgAvg('TS_PCT', 0.568) * 100;
  const lgTov = lgAvg('TM_TOV_PCT', 0.155) * 100;
  const lgOrb = lgAvg('OREB_PCT', 0.285) * 100;
  const lgDrb = lgAvg('DREB_PCT', 0.715) * 100;

  const calcCombo = (mask) => {
    const matches = (onArr) => {
      const floorIds = (onArr || new Array()).map(Number);
      for (let i = 0; i < selectedObjs.length; i++) {
        const wantOn = ((mask >> i) & 1) === 1;
        const isOn = selectedObjs.at(i).ids.some(id => floorIds.includes(id));
        if (isOn !== wantOn) return false;
      }
      return true;
    };

    const pOff = sc.poss.filter(p => p.side === 'off' && matches(p.on));
    const pDef = sc.poss.filter(p => p.side === 'def' && matches(p.on));
    const sOff = (sc.shots || new Array()).filter(s => s.side === 'off' && matches(s.on));
    const sDef = (sc.shots || new Array()).filter(s => s.side === 'def' && matches(s.on));
    const fOff = (sc.fts || new Array()).filter(f => f.side === 'off' && matches(f.on));
    const fDef = (sc.fts || new Array()).filter(f => f.side === 'def' && matches(f.on));
    const tOff = (sc.turnovers || new Array()).filter(t => t.side === 'off' && matches(t.on));
    const tDef = (sc.turnovers || new Array()).filter(t => t.side === 'def' && matches(t.on));

    const ptsFor = sOff.filter(s => Number(s.made) === 1).reduce((a, s) => a + (Number(s.val) || 2), 0) + fOff.filter(f => Number(f.made) === 1).length;
    const ptsAg  = sDef.filter(s => Number(s.made) === 1).reduce((a, s) => a + (Number(s.val) || 2), 0) + fDef.filter(f => Number(f.made) === 1).length;

    const offPoss = pOff.length, defPoss = pDef.length;
    const offRtg = offPoss ? (ptsFor / offPoss) * 100 : 0;
    const defRtg = defPoss ? (ptsAg / defPoss) * 100 : 0;
    const netRtg = offRtg - defRtg;

    const offTsa = sOff.length + 0.44 * fOff.length;
    const defTsa = sDef.length + 0.44 * fDef.length;
    const offTs  = offTsa ? (ptsFor / (2 * offTsa)) * 100 : 0;
    const defTs  = defTsa ? (ptsAg  / (2 * defTsa)) * 100 : 0;

    const offTov = offPoss ? (tOff.length / offPoss) * 100 : 0;
    const defTov = defPoss ? (tDef.length / defPoss) * 100 : 0;

    const offFgm = sOff.filter(s => Number(s.made) === 1).length;
    const defFgm = sDef.filter(s => Number(s.made) === 1).length;
    const offRebOpps = (sOff.length - offFgm) + fOff.filter(f => Number(f.made) === 0 && /1 of 1|2 of 2|3 of 3/.test(String(f.sub || ''))).length;
    const defRebOpps = (sDef.length - defFgm) + fDef.filter(f => Number(f.made) === 0 && /1 of 1|2 of 2|3 of 3/.test(String(f.sub || ''))).length;

    const offOreb = pOff.reduce((a, p) => a + (Number(p.oreb) || 0), 0);
    const defOreb = pDef.reduce((a, p) => a + (Number(p.oreb) || 0), 0);
    const offOrb = offRebOpps ? (offOreb / offRebOpps) * 100 : 0;
    const defOrb = defRebOpps ? ((defRebOpps - defOreb) / defRebOpps) * 100 : 0;

    const off3a = sOff.filter(s => Number(s.val) === 3).length;
    const off3m = sOff.filter(s => Number(s.val) === 3 && Number(s.made) === 1).length;
    const def3a = sDef.filter(s => Number(s.val) === 3).length;
    const def3m = sDef.filter(s => Number(s.val) === 3 && Number(s.made) === 1).length;
    const off3p = off3a ? (off3m / off3a) * 100 : null;
    const def3p = def3a ? (def3m / def3a) * 100 : null;

    return { poss: Math.round((offPoss + defPoss) / 2), offRtg, defRtg, netRtg, offTs, offTov, offOrb, defTs, defTov, defOrb, off3p, def3p };
  };

  const n = selectedObjs.length;
  const totalCombos = 1 << n;
  const rows = new Array();
  for (let idxM = 0; idxM < totalCombos; idxM++) {
    let mask = 0;
    for (let i = 0; i < n; i++) {
      const bit = ((idxM >> i) & 1) === 0 ? 1 : 0;
      mask |= (bit << i);
    }
    rows.push({ mask, st: calcCombo(mask) });
  }
  if (n > 1) rows.sort((a, b) => b.st.poss - a.st.poss);

  window._lastWowyRender = {
    season: SEASON,
    exclLow: Boolean(window._excludeLowLev),
    selItems: selectedObjs.map(p => ({ cleanLast: p.last })),
    rowsData: rows.map(r => ({
      mask: r.mask,
      st: {
        POSS: r.st.poss, OffRtg: r.st.offRtg, DefRtg: r.st.defRtg, NetRtg: r.st.netRtg,
        OFF_TS_PCT: r.st.offTs / 100, OFF_TOV_PCT: r.st.offTov / 100, OFF_ORB_PCT: r.st.offOrb / 100,
        DEF_TS_PCT: r.st.defTs / 100, DEF_TOV_PCT: r.st.defTov / 100, DEF_ORB_PCT: r.st.defOrb / 100,
        OFF_3P_PCT: r.st.off3p != null ? r.st.off3p / 100 : null,
        DEF_3P_PCT: r.st.def3p != null ? r.st.def3p / 100 : null
      }
    })),
    lgAvg: {
      OffRtg: lgOff, DefRtg: lgDef, NetRtg: lgNet,
      OFF_TS_PCT: lgTs / 100, OFF_TOV_PCT: lgTov / 100, OFF_ORB_PCT: lgOrb / 100,
      DEF_TS_PCT: lgTs / 100, DEF_TOV_PCT: lgTov / 100, DEF_ORB_PCT: lgDrb / 100
    },
    cols: new Array(
      { k: 'OffRtg', pct: false, lb: false }, { k: 'DefRtg', pct: false, lb: true }, { k: 'NetRtg', pct: false, lb: false },
      { k: 'OFF_TS_PCT', pct: true, lb: false }, { k: 'OFF_TOV_PCT', pct: true, lb: true }, { k: 'OFF_ORB_PCT', pct: true, lb: false },
      { k: 'DEF_TS_PCT', pct: true, lb: true }, { k: 'DEF_TOV_PCT', pct: true, lb: false }, { k: 'DEF_ORB_PCT', pct: true, lb: false }
    )
  };

  const statCell = (val, avg, isPct, inv, colorMain, extraSub) => {
    const d = val - avg;
    const good = inv ? (d <= 0) : (d >= 0);
    const dCol = good ? 'var(--green)' : 'var(--red)';
    const mainCol = colorMain ? (val >= 0 ? 'var(--green)' : 'var(--red)') : 'var(--text)';
    return `<td style="padding:5px 3px;text-align:right;vertical-align:middle;">
      <div style="font-family:Lora,serif;font-weight:700;font-size:11px;color:${mainCol};line-height:1.1;">${val.toFixed(1)}${isPct ? '%' : ''}</div>
      <div style="font-family:Lora,serif;font-size:8.5px;color:${dCol};line-height:1.1;margin-top:1px;">${d >= 0 ? '+' : ''}${d.toFixed(1)}${isPct ? '%' : ''}</div>
      ${extraSub || ''}
    </td>`;
  };

  window._activeWowyCtx = {
    season: SEASON,
    selectedObjs,
    lgAvg: { OFF_RATING: lgOff, DEF_RATING: lgDef, OFF_TS_PCT: lgTs / 100, OFF_TOV_PCT: lgTov / 100, OFF_ORB_PCT: lgOrb / 100, DEF_TS_PCT: lgTs / 100, DEF_TOV_PCT: lgTov / 100, DEF_ORB_PCT: lgDrb / 100 }
  };
  window.openActiveWowyProfile = async function(mask) {
    const c = window._activeWowyCtx;
    if (!c || typeof window.openWowyProfileModal !== 'function') return;
    const [scData, mexData] = await Promise.all([
      fetch('data/shot_charts_' + c.season + '.json?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null),
      fetch('data/mex_data_' + c.season + '.json?v=' + Date.now()).then(r => r.ok ? r.json() : null).catch(() => null)
    ]);
    const selItems = c.selectedObjs.map(p => ({
      pid: Number(p.id || p.pid || 0),
      fullName: p.name || p.fullName || p.last || '',
      cleanLast: p.last || '', photo: p.photo || '',
      key: String(p.name || p.last || '').toLowerCase()
    }));
    c.selectedObjs.forEach(p => {
      if (p.photo && window._wowyPhotoMap) {
        window._wowyPhotoMap[String(p.name || '').toLowerCase()] = p.photo;
        window._wowyPhotoMap[String(p.last || '').toLowerCase()] = p.photo;
      }
    });
    window.openWowyProfileModal(mask, { season: c.season, selItems, lgAvg: c.lgAvg, scData, mexData });
  };
  const bodyHtml = rows.map(r => {
    const avatars = selectedObjs.map((p, i) => {
      const isOn = ((r.mask >> i) & 1) === 1;
      const baseImg = p.photo
        ? `<img src="${p.photo}" referrerpolicy="no-referrer" style="width:34px;height:34px;border-radius:50%;object-fit:cover;object-position:top;border:2px solid ${isOn ? 'var(--blue)' : '#94a3b8'};display:block;${isOn ? '' : 'filter:grayscale(1);opacity:0.42;'}">`
        : `<div style="width:34px;height:34px;border-radius:50%;background:var(--surface);border:2px solid ${isOn ? 'var(--blue)' : '#94a3b8'};display:flex;align-items:center;justify-content:center;font-family:Oswald,sans-serif;font-size:10px;font-weight:700;${isOn ? '' : 'opacity:0.45;'}">${p.last.slice(0,2)}</div>`;
      const circle = isOn
        ? `<div style="position:relative;width:34px;height:34px;margin:0 auto;">${baseImg}</div>`
        : `<div style="position:relative;width:34px;height:34px;margin:0 auto;">${baseImg}<div style="position:absolute;inset:0;border-radius:50%;background:rgba(15,23,42,0.45);color:#fff;display:flex;align-items:center;justify-content:center;font-family:Oswald,sans-serif;font-size:8.5px;font-weight:700;letter-spacing:0.3px;">OFF</div></div>`;
      return `<div style="text-align:center;width:42px;">${circle}<div style="font-family:Lora,serif;font-size:9px;color:var(--dim);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${p.last}</div></div>`;
    }).join('');

    const s = r.st;
    const off3Sub = s.off3p != null ? `<div style="font-family:Lora,serif;font-size:8px;color:var(--muted);margin-top:2px;">${s.off3p.toFixed(1)}%</div>` : '';
    const def3Sub = s.def3p != null ? `<div style="font-family:Lora,serif;font-size:8px;color:var(--muted);margin-top:2px;">${s.def3p.toFixed(1)}%</div>` : '';
    return `<tr style="border-bottom:1px solid var(--border);">
      <td style="padding:5px 4px 5px 0;text-align:left;vertical-align:middle;"><div style="display:flex;align-items:center;gap:5px;">${avatars}<button type="button" onclick="event.stopPropagation();window.openActiveWowyProfile && window.openActiveWowyProfile(${r.mask});" title="Open Lineup Support & Shot Location profile" style="padding:3px 6px;font-family:Oswald,sans-serif;font-size:9px;font-weight:700;letter-spacing:0.3px;background:var(--blue);color:#fff;border:none;border-radius:4px;cursor:pointer;white-space:nowrap;">Profile ↗</button></div></td>
      <td style="padding:5px 4px;text-align:right;vertical-align:middle;font-family:Lora,serif;font-weight:700;font-size:11px;color:var(--text);">
        <div>${s.poss.toLocaleString()}</div>
        <div style="font-size:8px;font-weight:600;color:var(--muted);margin-top:12px;">3P%:</div>
      </td>
      ${statCell(s.offRtg, lgOff, false, false, false, off3Sub)}
      ${statCell(s.defRtg, lgDef, false, true,  false, def3Sub)}
      ${statCell(s.netRtg, lgNet, false, false, true,  '')}
      ${statCell(s.offTs,  lgTs,  true,  false, false, '')}
      ${statCell(s.offTov, lgTov, true,  true,  false, '')}
      ${statCell(s.offOrb, lgOrb, true,  false, false, '')}
      ${statCell(s.defTs,  lgTs,  true,  true,  false, '')}
      ${statCell(s.defTov, lgTov, true,  false, false, '')}
      ${statCell(s.defOrb, lgDrb, true,  false, false, '')}
    </tr>`;
  }).join('');

  const allOn = rows.find(r => r.mask === (totalCombos - 1))?.st;
  const allOff = rows.find(r => r.mask === 0)?.st;
  let diffRowHtml = '';
  if (allOn && allOff && allOn.poss > 0 && allOff.poss > 0) {
    const diffCell = (v1, v2, isPct, inv) => {
      const d = v1 - v2;
      const good = inv ? (d <= 0) : (d >= 0);
      const col = good ? 'var(--green)' : 'var(--red)';
      return `<td style="padding:6px 3px;text-align:right;font-family:Lora,serif;font-weight:700;font-size:11px;color:${col};">${d >= 0 ? '+' : ''}${d.toFixed(1)}${isPct ? '%' : ''}</td>`;
    };
    diffRowHtml = `<tr style="border-top:2px solid var(--text);background:var(--surface);">
      <td style="padding:6px 4px;font-family:'Oswald',sans-serif;font-weight:700;font-size:11px;color:var(--blue);letter-spacing:0.4px;">ON - OFF</td>
      <td style="padding:6px 4px;text-align:right;font-family:Lora,serif;font-size:9.5px;color:var(--muted);">diff</td>
      ${diffCell(allOn.offRtg, allOff.offRtg, false, false)}
      ${diffCell(allOn.defRtg, allOff.defRtg, false, true)}
      ${diffCell(allOn.netRtg, allOff.netRtg, false, false)}
      ${diffCell(allOn.offTs,  allOff.offTs,  true,  false)}
      ${diffCell(allOn.offTov, allOff.offTov, true,  true)}
      ${diffCell(allOn.offOrb, allOff.offOrb, true,  false)}
      ${diffCell(allOn.defTs,  allOff.defTs,  true,  true)}
      ${diffCell(allOn.defTov, allOff.defTov, true,  false)}
      ${diffCell(allOn.defOrb, allOff.defOrb, true,  false)}
    </tr>`;
  }

  res.innerHTML =
    `<div style="font-family:Lora,serif;font-size:9.5px;color:var(--muted);margin-bottom:4px;">Play-by-play splits &middot; Sub-row: &Delta; vs. G League avg &middot; Bottom: ON - OFF</div>
     <div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;">
       <thead><tr style="border-bottom:2px solid var(--text);font-family:'Oswald',sans-serif;font-size:9.5px;color:var(--muted);">
         <th style="text-align:left;padding:3px 4px 3px 0;">LINEUP</th>
         <th style="text-align:right;padding:3px 4px;">POSS</th>
         <th style="text-align:right;padding:3px 3px;">OFF</th>
         <th style="text-align:right;padding:3px 3px;">DEF</th>
         <th style="text-align:right;padding:3px 3px;">NET</th>
         <th style="text-align:right;padding:3px 3px;">OFF TS%</th>
         <th style="text-align:right;padding:3px 3px;">OFF TOV%</th>
         <th style="text-align:right;padding:3px 3px;">OFF ORB%</th>
         <th style="text-align:right;padding:3px 3px;">DEF TS%</th>
         <th style="text-align:right;padding:3px 3px;">DEF TOV%</th>
         <th style="text-align:right;padding:3px 3px;">DEF ORB%</th>
       </tr></thead>
       <tbody>${bodyHtml}${diffRowHtml}</tbody>
     </table></div>`;
}


async function exportWowyPng(mode) {
  const state = window._lastWowyRender;
  const copyBtn = document.getElementById('wowyCopyPngBtn');
  const saveBtn = document.getElementById('wowySavePngBtn');
  if (!state || !state.rowsData || !state.rowsData.length) return;

  const { season, selItems, rowsData, lgAvg, cols, exclLow } = state;
  const headers = new Array('LINEUP', 'POSS', 'OFF', 'DEF', 'NET', 'OFF TS%', 'OFF TOV%', 'OFF ORB%', 'DEF TS%', 'DEF TOV%', 'DEF ORB%');
  const avatarW = Math.max(95, selItems.length * 54 + 12);
  const colWidths = new Array(avatarW, 56, 58, 58, 56, 66, 68, 68, 66, 68, 68);
  const W = colWidths.reduce((a, b) => a + b, 0) + 24;
  const hdrH = 62;
  const rowH = 68;
  const pngOnRow = rowsData.find(r => r.mask === ((1 << selItems.length) - 1));
  const pngOffRow = rowsData.find(r => r.mask === 0);
  const hasDiff = Boolean(pngOnRow && pngOffRow);
  const H = hdrH + rowsData.length * rowH + (hasDiff ? 40 : 12);

  const dpr = 2;
  const canvas = document.createElement('canvas');
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = '#cbd5e1';
  ctx.lineWidth = 1;
  ctx.strokeRect(0.5, 0.5, W - 1, H - 1);

  ctx.fillStyle = '#f8fafc';
  ctx.fillRect(1, 1, W - 2, 30);
  ctx.fillStyle = '#1d428a';
  ctx.font = 'bold 13px Oswald, sans-serif';
  ctx.fillText(`CAPITANES (${season}) - WOWY LINEUP IMPACT`, 12, 20);
  ctx.fillStyle = '#64748b';
  ctx.font = '10px Lora, serif';
  const subTag = (exclLow ? 'Competitive Possessions (Low-Lev Dropped)' : 'All Possessions') + ' - Deltas vs. G League Avg';
  ctx.fillText(subTag, W - ctx.measureText(subTag).width - 12, 20);

  ctx.fillStyle = '#f1f5f9';
  ctx.fillRect(1, 31, W - 2, 30);
  ctx.strokeStyle = '#cbd5e1';
  ctx.beginPath(); ctx.moveTo(0, 61); ctx.lineTo(W, 61); ctx.stroke();

  let xCursor = 12;
  ctx.fillStyle = '#475569';
  ctx.font = 'bold 10px Oswald, sans-serif';
  headers.forEach((h, i) => {
    const cw = colWidths.at(i);
    if (i === 0) ctx.fillText(h, xCursor + 4, 50);
    else ctx.fillText(h, xCursor + cw - ctx.measureText(h).width - 6, 50);
    xCursor += cw;
  });

  rowsData.forEach(({ mask: m, st }, rIdx) => {
    const y0 = hdrH + rIdx * rowH;
    ctx.fillStyle = rIdx % 2 === 0 ? '#ffffff' : '#fafbfc';
    ctx.fillRect(1, y0, W - 2, rowH);
    ctx.strokeStyle = '#e2e8f0';
    ctx.beginPath(); ctx.moveTo(0, y0 + rowH); ctx.lineTo(W, y0 + rowH); ctx.stroke();

    selItems.forEach((item, idx) => {
      const isOn = Boolean((m >> idx) & 1);
      const cx = 12 + idx * 54 + 24;
      const cy = y0 + 25;
      ctx.beginPath();
      ctx.arc(cx, cy, 17, 0, Math.PI * 2);
      ctx.fillStyle = isOn ? '#dbeafe' : '#e2e8f0';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = isOn ? '#1d428a' : '#94a3b8';
      ctx.stroke();

      ctx.fillStyle = isOn ? '#1d428a' : '#475569';
      ctx.font = 'bold 9.5px Oswald, sans-serif';
      const stLbl = isOn ? 'ON' : 'OFF';
      ctx.fillText(stLbl, cx - ctx.measureText(stLbl).width / 2, cy + 3.5);

      ctx.fillStyle = '#0f172a';
      ctx.font = 'bold 9px Lora, serif';
      const nm = item.cleanLast.slice(0, 9);
      ctx.fillText(nm, cx - ctx.measureText(nm).width / 2, y0 + 55);
    });

    let cxCol = 12 + colWidths.at(0);
    const possW = colWidths.at(1);
    ctx.fillStyle = '#0f172a';
    ctx.font = 'bold 12px Oswald, sans-serif';
    const pStr = st.POSS.toLocaleString();
    ctx.fillText(pStr, cxCol + possW - ctx.measureText(pStr).width - 6, y0 + 25);
    ctx.fillStyle = '#64748b';
    ctx.font = '9px Oswald, sans-serif';
    ctx.fillText('3P%:', cxCol + possW - ctx.measureText('3P%:').width - 6, y0 + 54);
    cxCol += possW;

    cols.forEach((col, cIdx) => {
      const cw = colWidths.at(cIdx + 2);
      const v = st[col.k];
      const disp = v == null ? '-' : (col.pct ? (v * 100).toFixed(1) + '%' : v.toFixed(1));
      ctx.fillStyle = col.k === 'NetRtg' ? (v >= 0 ? '#15803d' : '#b91c1c') : '#0f172a';
      ctx.font = 'bold 12px Oswald, sans-serif';
      ctx.fillText(disp, cxCol + cw - ctx.measureText(disp).width - 6, y0 + 25);

      if (v != null && lgAvg[col.k] != null && col.k !== 'NetRtg') {
        const diff = col.pct ? (v - lgAvg[col.k]) * 100 : (v - lgAvg[col.k]);
        const better = col.lb ? diff < 0 : diff > 0;
        const dStr = `${diff >= 0 ? '+' : ''}${diff.toFixed(1)}${col.pct ? '%' : ''}`;
        ctx.fillStyle = better ? '#15803d' : '#b91c1c';
        ctx.font = 'bold 9px Oswald, sans-serif';
        ctx.fillText(dStr, cxCol + cw - ctx.measureText(dStr).width - 6, y0 + 39);
      }

      if (col.k === 'OffRtg' && st.OFF_3P_PCT != null) {
        const p3 = (st.OFF_3P_PCT * 100).toFixed(1) + '%';
        ctx.fillStyle = '#64748b'; ctx.font = '9px Oswald, sans-serif';
        ctx.fillText(p3, cxCol + cw - ctx.measureText(p3).width - 6, y0 + 54);
      } else if (col.k === 'DefRtg' && st.DEF_3P_PCT != null) {
        const p3 = (st.DEF_3P_PCT * 100).toFixed(1) + '%';
        ctx.fillStyle = '#64748b'; ctx.font = '9px Oswald, sans-serif';
        ctx.fillText(p3, cxCol + cw - ctx.measureText(p3).width - 6, y0 + 54);
      }
      cxCol += cw;
    });
  });

  if (hasDiff) {
    const onSt = pngOnRow.st;
    const offSt = pngOffRow.st;
    const yDiff = hdrH + rowsData.length * rowH;
    ctx.fillStyle = '#f1f5f9';
    ctx.fillRect(1, yDiff, W - 2, 38);
    ctx.fillStyle = '#1d428a';
    ctx.font = 'bold 11px Oswald, sans-serif';
    ctx.fillText('ON - OFF', 16, yDiff + 23);

    let cxCol = 12 + colWidths.at(0) + colWidths.at(1);
    cols.forEach((col, cIdx) => {
      const cw = colWidths.at(cIdx + 2);
      const vOn = onSt[col.k], vOff = offSt[col.k];
      if (vOn != null && vOff != null) {
        const diff = col.pct ? (vOn - vOff) * 100 : (vOn - vOff);
        const better = col.lb ? diff < 0 : diff > 0;
        const dStr = `${diff >= 0 ? '+' : ''}${diff.toFixed(1)}${col.pct ? '%' : ''}`;
        ctx.fillStyle = better ? '#15803d' : '#b91c1c';
        ctx.font = 'bold 11.5px Oswald, sans-serif';
        ctx.fillText(dStr, cxCol + cw - ctx.measureText(dStr).width - 6, yDiff + 23);
      }
      cxCol += cw;
    });
  }

  canvas.toBlob(async (blob) => {
    if (!blob) return;
    if (mode === 'copy' && navigator.clipboard && window.ClipboardItem) {
      try {
        await navigator.clipboard.write(new Array(new ClipboardItem({ 'image/png': blob })));
        if (copyBtn) { const orig = copyBtn.textContent; copyBtn.textContent = 'Copied!'; setTimeout(() => copyBtn.textContent = orig, 1500); }
        return;
      } catch (e) {}
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `capitanes_wowy_${season}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    if (saveBtn) { const orig = saveBtn.textContent; saveBtn.textContent = 'Saved!'; setTimeout(() => saveBtn.textContent = orig, 1500); }
  }, 'image/png');
}
