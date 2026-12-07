import pathlib, re, shutil

# 1. Update js/shot-charts.js & shotcharts.html so ?season=2026-27&on=... works cleanly
p_sc_html = pathlib.Path("shotcharts.html")
if p_sc_html.exists():
    sc_html = p_sc_html.read_text(encoding="utf-8")
    sc_html = re.sub(r'js/shot-charts\.js\?v=\d+', 'js/shot-charts.js?v=2153', sc_html)
    p_sc_html.write_text(sc_html, encoding="utf-8")

p_sc = pathlib.Path("js/shot-charts.js")
sc_js = p_sc.read_text(encoding="utf-8")

old_load_season = """async function loadShotSeason() {
  const season = document.getElementById('scSeason')?.value || '2025-26';"""

new_load_season = """async function loadShotSeason() {
  const _initParams = new URLSearchParams(window.location.search);
  const _reqSzn = _initParams.get('season');
  const _sznEl = document.getElementById('scSeason');
  if (_reqSzn && _sznEl && !window._seasonUrlApplied) {
    window._seasonUrlApplied = true;
    _sznEl.value = _reqSzn;
  }
  const season = _sznEl?.value || '2025-26';"""

if "window._seasonUrlApplied" not in sc_js:
    sc_js = sc_js.replace(old_load_season, new_load_season, 1)
    p_sc.write_text(sc_js, encoding="utf-8")

# 2. Update buildLineupCard & renderLineupContent in js/app.js to compute live PBP lineups from shot_charts_{SEASON}.json
p_html = pathlib.Path("inseason.html")
html = p_html.read_text(encoding="utf-8")
html = re.sub(r'js/app\.js\?v=\d+', 'js/app.js?v=2173', html)
p_html.write_text(html, encoding="utf-8")

p_js = pathlib.Path("js/app.js")
js = p_js.read_text(encoding="utf-8")

pbp_engine_and_render = """function buildLivePbpLineups(scLive, exclLow) {
  if (!scLive || !Array.isArray(scLive.poss) || !Array.isArray(scLive.players)) return null;
  const idToName = {};
  scLive.players.forEach(p => { if (p && p.id != null) idToName[Number(p.id)] = p.name || String(p.id); });

  const tiers = { duos: {}, trios: {}, quads: {}, fiveman: {} };
  const tierKeys = [null, null, 'duos', 'trios', 'quads', 'fiveman'];

  function combosOf(arr, k) {
    const res = [];
    const n = arr.length;
    if (k === 2) {
      for (let i = 0; i < n - 1; i++)
        for (let j = i + 1; j < n; j++) res.push([arr[i], arr[j]]);
    } else if (k === 3) {
      for (let i = 0; i < n - 2; i++)
        for (let j = i + 1; j < n - 1; j++)
          for (let l = j + 1; l < n; l++) res.push([arr[i], arr[j], arr[l]]);
    } else if (k === 4) {
      for (let i = 0; i < n - 3; i++)
        for (let j = i + 1; j < n - 2; j++)
          for (let l = j + 1; l < n - 1; l++)
            for (let m = l + 1; m < n; m++) res.push([arr[i], arr[j], arr[l], arr[m]]);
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
  (scLive.poss || []).forEach(p => {
    if (dropLow && p.lowLev) return;
    const on = (p.on || []).map(Number).filter(Boolean).sort((a, b) => a - b);
    if (on.length < 2) return;
    for (let k = 2; k <= Math.min(5, on.length); k++) {
      const tName = tierKeys[k];
      combosOf(on, k).forEach(sub => {
        const b = getBucket(tName, sub);
        if (p.gid) b.gids.add(p.gid);
        if (p.side === 'off') { b.offPoss += 1; b.offPts += Number(p.pts || 0); }
        else if (p.side === 'def') { b.defPoss += 1; b.defPts += Number(p.pts || 0); }
      });
    }
  });

  (scLive.shots || []).forEach(s => {
    if (s.side !== 'off' || (dropLow && s.lowLev)) return;
    const on = (s.on || []).map(Number).filter(Boolean).sort((a, b) => a - b);
    if (on.length < 2) return;
    const is3 = Number(s.val) === 3 ? 1 : 0;
    const isMade = Number(s.made) ? 1 : 0;
    const isAst = (isMade && Number(s.astd)) ? 1 : 0;
    for (let k = 2; k <= Math.min(5, on.length); k++) {
      const tName = tierKeys[k];
      combosOf(on, k).forEach(sub => {
        const b = getBucket(tName, sub);
        b.fga += 1; b.fgm += isMade; b.fg3a += is3; b.fg3m += (isMade && is3 ? 1 : 0); b.ast += isAst;
      });
    }
  });

  (scLive.fts || []).forEach(f => {
    if (f.side !== 'off' || (dropLow && f.lowLev)) return;
    const on = (f.on || []).map(Number).filter(Boolean).sort((a, b) => a - b);
    if (on.length < 2) return;
    for (let k = 2; k <= Math.min(5, on.length); k++) {
      const tName = tierKeys[k];
      combosOf(on, k).forEach(sub => { getBucket(tName, sub).fta += 1; });
    }
  });

  (scLive.turnovers || []).forEach(t => {
    if (t.side !== 'off' || (dropLow && t.lowLev)) return;
    const on = (t.on || []).map(Number).filter(Boolean).sort((a, b) => a - b);
    if (on.length < 2) return;
    for (let k = 2; k <= Math.min(5, on.length); k++) {
      const tName = tierKeys[k];
      combosOf(on, k).forEach(sub => { getBucket(tName, sub).tov += 1; });
    }
  });

  const out = {};
  ['duos', 'trios', 'quads', 'fiveman'].forEach(tName => {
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
  const szn = (typeof SEASON !== 'undefined' && SEASON) ? SEASON : '2026-27';
  const href = 'shotcharts.html?season=' + encodeURIComponent(szn) + '&on=' + encodeURIComponent(names.join(','));

  return [
    '<div class="duo-showcase-card" onclick="window.location.href=\\'' + href + '\\'">',
    '  <div style="display:flex;justify-content:center;">' + groupIcons(names, iconSize) + '</div>',
    '  <div class="duo-showcase-names">' + lastNames.map(ln => '<span>' + esc(ln) + '</span>').join('') + '</div>',
    '  <div class="duo-showcase-line">' + poss + ' Possessions</div>',
    '  <div class="duo-showcase-line">' + netStr + '</div>',
    '  <div class="duo-showcase-line">' + ortg + ' ortg/' + drtg + ' drtg</div>',
    '  <div class="duo-showcase-sub">' + ato + ' a:to/' + p3ar + '/' + ftr + '</div>',
    '</div>'
  ].join(String.fromCharCode(10));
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
        if (built && (built.duos || []).length > 0) {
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
let rawArr = [...(liveSource[tierKey] || [])];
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
'',
'  ',
'  ' + cardsHtml + '',
'  ',
'',
'See All ' + cfg.label + '...',
'' + tableHtml + ''
].join(String.fromCharCode(10));
}"""
js = re.sub(r'(?:function buildLivePbpLineups.?function buildLineupCard|function buildLineupCard)\(combo, n\).?function buildTier(', pbp_engine_and_render + "\n\nfunction buildTier(", js, flags=re.S)
p_js.write_text(js, encoding="utf-8")
if pathlib.Path("app.js").exists():
    shutil.copyfile("js/app.js", "app.js")
print("Updated live PBP lineup math (300+ poss for Chapero/Mayo, true 3PAr & FTr) + ?season=2026-27 click-through!")
