import pathlib, re, shutil

# 1. Update ONLY .lineup-block in inseason.html + add clean scoped CSS + bump js/app.js?v=2170
p_html = pathlib.Path("inseason.html")
html = p_html.read_text(encoding="utf-8")

new_lineup_block = """<div class="lineup-block" style="padding:6px 8px;">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:8px;">
          <div style="font-family:'Lora',serif;font-weight:700;font-size:30px;color:#000;line-height:1;letter-spacing:-0.4px;">Lineup Data</div>
          <select id="lineupTierSelect" onchange="window._lineupPage=0;if(window._lastLineupData)renderLineupContent(window._lastLineupData)" style="font-family:'Lora',serif;font-weight:700;font-size:21px;color:#000;background:#fff;border:1.5px solid #000;cursor:pointer;padding:1px 4px;line-height:1.1;">
            <option value="duos">&#9662; Duos</option>
            <option value="trios">&#9662; Trios</option>
            <option value="quads">&#9662; Quads</option>
            <option value="fiveman">&#9662; 5-Man</option>
          </select>
          <span style="font-family:'Lora',serif;font-size:21px;color:#000;margin-left:2px;">Sort by:</span>
          <select id="lineupSortSelect" onchange="window._lineupPage=0;if(window._lastLineupData)renderLineupContent(window._lastLineupData)" style="font-family:'Lora',serif;font-size:19px;color:#000;background:#fff;border:1.5px solid #000;padding:1px 4px;cursor:pointer;line-height:1.1;">
            <option value="poss">&#9662; Possessions</option>
            <option value="net">&#9662; Net Rating</option>
            <option value="ortg">&#9662; Off Rating</option>
            <option value="drtg">&#9662; Def Rating</option>
            <option value="efg">&#9662; eFG%</option>
            <option value="ts">&#9662; TS%</option>
          </select>
          <div style="display:none;">
            <select id="lineupWithFilter" onchange="applyLineupFilters()"><option value="">anyone</option></select>
            <select id="lineupWithoutFilter" onchange="applyLineupFilters()"><option value="">anyone</option></select>
          </div>
          <span id="lineupFetchStatus" style="display:none;"></span>
          <input id="minMinsSlider" type="hidden" value="0">
        </div>
        <div id="lineupContent" style="font-size:11px;"></div>
      </div>"""

html, n_sub = re.subn(
    r'<div class="lineup-block"[^>]*>.*?<div id="lineupContent"[^>]*></div>\s*</div>',
    new_lineup_block,
    html,
    count=1,
    flags=re.S
)
assert n_sub == 1, f"Expected 1 lineup-block match, got {n_sub}"

lineup_css = """<style id="lineup-carousel-css">
  .duo-carousel-wrap {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 16px;
    align-items: center;
    gap: 2px;
  }
  .duo-showcase-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 6px;
    align-items: start;
  }
  .duo-showcase-card {
    text-align: center;
    font-family: 'Lora', serif;
    color: #000;
    cursor: pointer;
    padding: 2px 1px;
  }
  .duo-showcase-card:hover {
    background: #f8fafc;
  }
  .duo-showcase-names {
    display: flex;
    justify-content: space-around;
    gap: 3px;
    font-size: 10.5px;
    font-weight: 500;
    margin: 3px 0 3px;
    white-space: nowrap;
    overflow: hidden;
  }
  .duo-showcase-line {
    font-size: 11.5px;
    line-height: 1.26;
    color: #000;
    white-space: nowrap;
  }
  .duo-showcase-sub {
    font-size: 9.5px;
    line-height: 1.24;
    color: #111;
    margin-top: 1px;
    white-space: nowrap;
  }
  .duo-next-arrow {
    width: 0;
    height: 0;
    border-top: 18px solid transparent;
    border-bottom: 18px solid transparent;
    border-left: 14px solid #000;
    cursor: pointer;
    justify-self: end;
  }
  .duo-next-arrow:hover {
    border-left-color: var(--blue);
  }
</style>
</head>"""

html = re.sub(r'<style id="lineup-carousel-css">.*?</style>\s*', '', html, flags=re.S)
html = html.replace("</head>", lineup_css, 1)
html = re.sub(r'js/app\.js\?v=\d+', 'js/app.js?v=2170', html)
p_html.write_text(html, encoding="utf-8")

# 2. Update ONLY buildLineupCard & renderLineupContent in js/app.js (preserving buildTier & everything else)
p_js = pathlib.Path("js/app.js")
js = p_js.read_text(encoding="utf-8")

new_funcs = """function buildLineupCard(combo, n) {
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

  return [
    '<div class="duo-showcase-card" onclick="openLineupLab(' + esc(JSON.stringify(combo)) + ')">',
    '  <div style="display:flex;justify-content:center;">' + groupIcons(names, iconSize) + '</div>',
    '  <div class="duo-showcase-names">' + lastNames.map(ln => '<span>' + esc(ln) + '</span>').join('') + '</div>',
    '  <div class="duo-showcase-line">' + poss + ' Possessions</div>',
    '  <div class="duo-showcase-line">' + netStr + '</div>',
    '  <div class="duo-showcase-line">' + ortg + ' ortg/' + drtg + ' drtg</div>',
    '  <div class="duo-showcase-sub">' + ato + ' a:to/' + p3ar + '/' + ftr + '</div>',
    '</div>'
  ].join('\\n');
}"""

new_render = """function renderLineupContent(data) {
  window._lastLineupData = data;
  const container = document.getElementById('lineupContent');
  if (!container) return;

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
  const rawArr = [...(data[tierKey] || [])];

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
  const start = window._lineupPage * pageSize;
  const pageItems = rawArr.slice(start, start + pageSize);

  const cardsHtml = pageItems.map(c => buildLineupCard(c, cfg.n)).join('');
  const tableHtml = buildFullTable(rawArr, 0);

  container.innerHTML = [
    '<div class="duo-carousel-wrap">',
    '  <div class="duo-showcase-grid">' + cardsHtml + '</div>',
    '  <div class="duo-next-arrow" title="Next 4" onclick="window._lineupPage=((window._lineupPage||0)+1)>' + maxPage + '?0:(window._lineupPage||0)+1;renderLineupContent(window._lastLineupData)"></div>',
    '</div>',
    '<div class="see-all-row" style="margin-top:6px;" onclick="toggleTable(\\'' + cfg.id + '\\')">See All ' + cfg.label + '...</div>',
    '<div class="full-table-wrap" id="' + cfg.id + '">' + tableHtml + '</div>'
  ].join('\\n');
}"""

js, n1 = re.subn(r'function buildLineupCard\(combo, n\)\s*\{.*?\n\}', new_funcs, js, flags=re.S)
js, n2 = re.subn(r'function renderLineupContent\(data\)\s*\{.*?\n\}', new_render, js, flags=re.S)
assert n1 >= 1 and n2 >= 1, f"Matched buildLineupCard={n1}, renderLineupContent={n2}"

p_js.write_text(js, encoding="utf-8")
if pathlib.Path("app.js").exists():
    shutil.copyfile("js/app.js", "app.js")
print(f"Step 1 (Lineup Data section) complete! Updated {n1} buildLineupCard and {n2} renderLineupContent.")
