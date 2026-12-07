import pathlib, re, shutil

# 1. Update inseason.html: remove duplicate &#9662; arrows + add .duo-prev-arrow CSS + bump version tags
p_html = pathlib.Path("inseason.html")
html = p_html.read_text(encoding="utf-8")

for old_opt, new_opt in [
    ("&#9662; Duos", "Duos"),
    ("&#9662; Trios", "Trios"),
    ("&#9662; Quads", "Quads"),
    ("&#9662; 5-Man", "5-Man"),
    ("&#9662; Possessions", "Possessions"),
    ("&#9662; Net Rating", "Net Rating"),
    ("&#9662; Off Rating", "Off Rating"),
    ("&#9662; Def Rating", "Def Rating"),
    ("&#9662; eFG%", "eFG%"),
    ("&#9662; TS%", "TS%"),
]:
    html = html.replace(old_opt, new_opt)

old_carousel_css = """  .duo-carousel-wrap {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 16px;
    align-items: center;
    gap: 2px;
  }"""

new_carousel_css = """  .duo-carousel-wrap {
    display: grid;
    grid-template-columns: 16px minmax(0, 1fr) 16px;
    align-items: center;
    gap: 2px;
  }
  .duo-prev-arrow {
    width: 0;
    height: 0;
    border-top: 18px solid transparent;
    border-bottom: 18px solid transparent;
    border-right: 14px solid #000;
    cursor: pointer;
    justify-self: start;
  }
  .duo-prev-arrow:hover {
    border-right-color: var(--blue);
  }
  .duo-prev-arrow.disabled {
    opacity: 0.18;
    pointer-events: none;
  }"""

html = html.replace(old_carousel_css, new_carousel_css)
html = re.sub(r'js/app\.js\?v=\d+', 'js/app.js?v=2172', html)
p_html.write_text(html, encoding="utf-8")

# 2. Update shotcharts.html cache-bust and add ?on= support in js/shot-charts.js
p_sc_html = pathlib.Path("shotcharts.html")
if p_sc_html.exists():
    sc_html = p_sc_html.read_text(encoding="utf-8")
    sc_html = re.sub(r'js/shot-charts\.js\?v=\d+', 'js/shot-charts.js?v=2152', sc_html)
    p_sc_html.write_text(sc_html, encoding="utf-8")

p_sc = pathlib.Path("js/shot-charts.js")
sc_js = p_sc.read_text(encoding="utf-8")

on_url_hook = """if (_reqLastN) {
        const lnSel = document.getElementById('scLastN');
        if (lnSel) lnSel.value = _reqLastN;
      }
      const _reqOn = _urlParams.get('on');
      if (_reqOn && _shotData && Array.isArray(_shotData.players)) {
        const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, '').trim();
        const wanted = _reqOn.split(',').map(norm).filter(Boolean);
        _onSet.clear();
        _offSet.clear();
        wanted.forEach(w => {
          const wParts = w.split(' ');
          const wInit = wParts[0]?.[0] || '';
          const wLast = wParts.slice(1).join(' ') || wParts[0] || '';
          const hit = _shotData.players.find(p => {
            const pn = norm(p.name);
            const pid = norm(p.id);
            if (pn === w || pid === w) return true;
            const pParts = pn.split(' ');
            const pInit = pParts[0]?.[0] || '';
            const pLast = pParts.slice(1).join(' ') || pParts[0] || '';
            return wInit && wLast && pInit === wInit && pLast === wLast;
          });
          if (hit && _onSet.size < 5) _onSet.add(hit.id);
        });
      }"""

if "_urlParams.get('on')" not in sc_js:
    sc_js = sc_js.replace(
        """if (_reqLastN) {
        const lnSel = document.getElementById('scLastN');
        if (lnSel) lnSel.value = _reqLastN;
      }""",
        on_url_hook,
        1
    )
    p_sc.write_text(sc_js, encoding="utf-8")

# 3. Update buildLineupCard & renderLineupContent in js/app.js (active roster filter + prev/next arrows + shotcharts.html link)
p_js = pathlib.Path("js/app.js")
js = p_js.read_text(encoding="utf-8")

new_card_fn = """function buildLineupCard(combo, n) {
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
    '<div class="duo-showcase-card" onclick="window.location.href=\\'' + href + '\\'">',
    '  <div style="display:flex;justify-content:center;">' + groupIcons(names, iconSize) + '</div>',
    '  <div class="duo-showcase-names">' + lastNames.map(ln => '<span>' + esc(ln) + '</span>').join('') + '</div>',
    '  <div class="duo-showcase-line">' + poss + ' Possessions</div>',
    '  <div class="duo-showcase-line">' + netStr + '</div>',
    '  <div class="duo-showcase-line">' + ortg + ' ortg/' + drtg + ' drtg</div>',
    '  <div class="duo-showcase-sub">' + ato + ' a:to/' + p3ar + '/' + ftr + '</div>',
    '</div>'
  ].join(String.fromCharCode(10));
}"""

new_render_fn = """async function renderLineupContent(data) {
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
    '<div class="see-all-row" style="margin-top:6px;" onclick="toggleTable(\\'' + cfg.id + '\\')">See All ' + cfg.label + '...</div>',
    '<div class="full-table-wrap" id="' + cfg.id + '">' + tableHtml + '</div>'
  ].join(String.fromCharCode(10));
}"""

js = re.sub(r'function buildLineupCard\(combo, n\)\s*\{.*?\n\}', new_card_fn, js, flags=re.S)
js = re.sub(r'(?:async\s+)?function renderLineupContent\(data\)\s*\{.*?\n\}', new_render_fn, js, flags=re.S)
p_js.write_text(js, encoding="utf-8")
if pathlib.Path("app.js").exists():
    shutil.copyfile("js/app.js", "app.js")

print("Updated Lineup Data: clean dropdowns, prev/next arrows, active roster filter, and shotcharts.html click-through!")
