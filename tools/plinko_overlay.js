;(() => {
  'use strict';
  // Never tear down another version: the v1 sequence is private to its closure.
  const prev = window.__duelPlinkoOverlay;
  if (prev) {
    if (prev.status?.().version === 2) prev.reconnect?.();
    return;
  }
  if (document.getElementById('duel-plinko-tracker-host')) return;

  const SVGNS = 'http://www.w3.org/2000/svg';
  const math = plinkoMath;
  const windows = math.WINDOWS;
  const scopes = [...windows, 'session', 'lifetime'];
  const tabs = {overview:'Overview', windows:'Windows', bankroll:'Bankroll', history:'History', models:'Models', boards:'27 boards', data:'Data'};
  const models = plinkoModelPanel.create();
  const stops = plinkoStop.component();
  const cleanup = [];
  let host, root, panel, drag, stopObserving, frame, timer, armed;
  let destroyed = false, collapsed = false, expanded = false;
  let tab = 'overview', scope = '50', threshold = 0.001, currency = '', config = {};
  let revision = 0, manualRevision = 0, resetAt = {}, message = '', formCurrency = null;
  let latest = null;
  let storageProblem = '', saved;
  // Only touch our own key. Never overwrite a newer snapshot from another tab.
  const storage = {
    getItem(key) {
      try { return saved = localStorage.getItem(key); }
      catch { storageProblem = 'Storage blocked · memory only'; return null; }
    },
    setItem(key, value) {
      if (storageProblem) return;
      if (localStorage.getItem(key) !== saved) {
        storageProblem = 'Another writer · changes in memory only. Export before closing.';
        return;
      }
      localStorage.setItem(key, value);
      saved = value;
    },
    removeItem(key) {
      if (localStorage.getItem(key) !== saved) throw new Error('Storage changed');
      localStorage.removeItem(key);
      saved = null;
    }
  };
  const store = plinkoStore.create({storage, math, maxDropsMemory: 512, maxDropsPersisted: 384,
    maxSeenMemory: 16384, maxSeenPersisted: 16384, maxAnomalies: 64, persistDelayMs: 100});
  let active = store.getActiveBoard();
  const boards = store.listBoards();
  let total = boards.reduce((n,b) => n + b.totalDrops, 0);
  const tracked = new Set(boards.filter(b => b.totalDrops).map(b => b.key));
  // Reattaching cannot establish what happened while the page was detached.
  let resumeBoundary = new Set(tracked);
  const snapshots = new Map();
  let dwellOptions = {};
  const dwellCache = new WeakMap();
  const CSS = `
:host{all:initial}
*{box-sizing:border-box}
[hidden]{display:none!important}
.panel{--ink:#edf3f6;--muted:#a2b2c0;--line:#30404d;--bg:#101921;--accent:#80e1ce;--warn:#ffca7b;--loss:#ffa794;
 position:fixed;right:14px;bottom:14px;width:min(366px,calc(100vw - 20px));max-height:calc(100dvh - 28px);
 display:flex;flex-direction:column;background:var(--bg);color:var(--ink);color-scheme:dark;pointer-events:auto;
 font:13px/1.48 'Segoe UI',system-ui,sans-serif;font-variant-numeric:tabular-nums;border:1px solid #425360;border-radius:14px;
 box-shadow:0 12px 44px #03060988;overflow:hidden;isolation:isolate}
.panel.expanded{width:min(1060px,calc(100vw - 28px));height:min(830px,calc(100dvh - 28px));font-size:14px}
.head{cursor:grab;touch-action:none;user-select:none;flex:none;background:#16232e;border-bottom:1px solid var(--line);padding:11px 14px}
.dragging .head{cursor:grabbing}
.row,.summary,nav,.controls,.tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.row{justify-content:space-between}.brand{font-weight:650;font-size:15px;letter-spacing:-.02em}
.brand svg{color:var(--accent);vertical-align:middle;margin-right:7px}
.summary{margin-top:6px;font-size:12px;color:var(--muted)}.summary b{color:var(--ink)}
[data-health]{font-size:12px;color:var(--accent)}[data-health].bad,.neg,[data-level=extreme],[data-level=rare]{color:var(--loss)}
.pos,[aria-pressed=true]{color:var(--accent)}[data-level]{font-weight:700;letter-spacing:.05em;font-size:11px}
[data-level=watch]{color:var(--warn)}[data-level=normal]{color:var(--accent)}
[role=progressbar]{height:2px;background:var(--line);flex:none}[data-progress]{height:100%;background:var(--accent)}
[data-body],.scroll{overflow:auto;overscroll-behavior:contain;scrollbar-color:#516576 transparent;scrollbar-width:thin;min-width:0}
[data-body]{min-height:0;flex:1;padding:0 15px 12px}.expanded [data-body]{padding:0 22px 18px}
nav{border-bottom:1px solid var(--line);padding:0 14px;background:#14202b;gap:4px;flex:none}
button,select,input,textarea{background:#192835;color:inherit;font:inherit;border:1px solid #405362;border-radius:6px;min-height:30px;padding:4px 8px;max-width:100%;min-width:0}
button,select{cursor:pointer}button:hover,select:hover{background:#213545;border-color:#7898ad}button:focus-visible,select:focus-visible,:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
button[data-tab]{border:none;background:none;border-radius:0;border-bottom:2px solid transparent;padding:11px 12px;color:var(--muted)}button[data-tab][aria-pressed=true]{border-color:var(--accent);color:var(--accent)}
button[data-tab]:hover{background:#1e303f}.head button{font-size:12px;min-width:28px;padding:3px 7px}.accent{color:#082728;background:var(--accent);font-weight:650}.accent:hover{background:#9df2e1}
.controls,.tools{align-items:flex-end;padding-block:12px}.controls{gap:6px;border-bottom:1px solid var(--line);font-size:12px}
.controls select{padding:3px}.controls label{flex:auto}label{display:grid;gap:4px}label>span,h3,.caption,th{font:600 11px/1.4 'Segoe UI',system-ui,sans-serif;letter-spacing:.055em;text-transform:uppercase;color:var(--muted)}
[data-reset]{width:100px;padding-inline:3px}
input{width:145px}textarea{width:100%;min-height:112px;resize:vertical;font:12px/1.45 Consolas,monospace}
.note,small,details{color:var(--muted);font-size:12px;line-height:1.55}p{margin:7px 0}b{font-weight:600}
[data-warning],[data-message]{background:#382d22;color:var(--warn);font-size:12px;padding:6px 14px;overflow:auto;max-height:16vh;flex:none;overflow-wrap:anywhere}
[data-message]{background:#1a3340;color:#c7e6f1}[data-warning]:empty,[data-message]:empty{display:none}
h2,h3,figure{margin:0}h2{font-size:20px;font-weight:600;letter-spacing:-.025em;margin-top:14px}h3{margin:14px 0 7px}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:13px 18px;margin:14px 0}
.stat{min-width:0;overflow-wrap:anywhere}.stat strong{display:block;letter-spacing:-.025em;font-size:clamp(16px,2vw,23px);font-weight:600;line-height:1.3;margin-top:3px}
.stat.long strong{font-size:15px;letter-spacing:0}.compact .stats{grid-template-columns:1fr 1fr;gap:8px;margin:10px 0}.compact .stat strong{font-size:17px}.compact .stat.long strong{font-size:14px}
[data-gate]{border-block:1px solid var(--line);padding:8px 0;margin:10px 0;overflow-wrap:anywhere}
[data-gate] b{color:var(--ink)}[data-gate] .evidence{display:flex;flex-wrap:wrap;gap:1px 16px;margin:3px 0}
[data-crossing] td:last-child{white-space:normal;min-width:235px;max-width:300px;text-align:left}
[data-dwell-controls] .tools{padding:5px 0}[data-dwell-controls] input{width:124px}
[data-dwell-error]{color:var(--warn);font-size:12px}.compact [data-dwell]{margin-top:6px}
[data-dwell] .scroll:last-child{max-height:250px}[data-dwell] th{position:sticky;top:0}[data-dwell] th:first-child{z-index:1}
.plots{display:grid;grid-template-columns:1.55fr 1fr;gap:22px;margin:12px 0}figure{min-width:0}figure svg{display:block;width:100%;height:148px;touch-action:pan-y;cursor:crosshair}.compact figure svg{height:60px}
figcaption{font-size:12px;font-weight:600}output{font-weight:400;color:var(--muted);float:right}
.hist{display:flex;gap:4px;height:100px;margin:10px 0 26px;border-bottom:1px solid #526271}.bar{position:relative;flex:1;min-width:0;background:#16232f}.bar i,.bar em{position:absolute;left:0;right:0;bottom:0;background:#63bfae;border-radius:2px 2px 0 0}.bar em{background:var(--warn);height:2px}.bar span{position:absolute;top:100%;width:100%;text-align:center;font-size:11px;color:var(--muted)}.compact .hist{height:42px;margin:4px 0 20px;gap:2px}
.chips{display:flex;gap:4px;flex-wrap:wrap}.chip{flex:1 0 44px;text-align:center;background:#1b2a36;border-radius:5px;padding:3px;font-size:12px;overflow-wrap:anywhere}.chip small{display:block;font-size:10px}.chip:first-child{box-shadow:inset 0 -2px var(--accent)}
.scroll{margin:10px 0}table{border-collapse:collapse;min-width:100%;text-align:right;font-size:13px;white-space:nowrap}th,td{border-bottom:1px solid var(--line);padding:9px 10px}th{text-align:right;background:#172631}th:first-child,td:first-child{text-align:left;position:sticky;left:0;background:#172631}tr:hover td{background:#1c313d}summary{cursor:pointer;color:var(--ink)}details{padding:8px 0}.foot{border-top:1px solid var(--line);margin-top:12px;padding-top:8px}.foot p{margin:0}.danger{color:var(--loss)}.armed{border-color:var(--warn);color:var(--warn)}
@media(max-width:720px){.plots{grid-template-columns:1fr;gap:12px}button[data-tab]{padding:7px 8px}nav{gap:0;padding:0 8px}.expanded [data-body]{padding:0 12px 12px}.head{padding:8px 10px}.panel.expanded{font-size:13px}.summary{gap:6px}}
@media(max-width:490px){
 .panel.compact{max-height:min(64dvh,calc(100dvh - 28px))}
 nav{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}button[data-tab]{padding:8px 4px}
 .expanded .stats{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 12px}
 .expanded .controls,.chips{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}
 .controls label{min-width:0}.expanded .controls select{width:100%}
 th:first-child,td:first-child{white-space:normal;max-width:108px}
}
@media(max-width:365px){.head .row{gap:4px}.brand svg{display:none}.summary{gap:4px}}
@media(max-height:480px){.head{padding:5px 9px}.summary{margin-top:2px}nav{display:flex;overflow-x:auto;flex-wrap:nowrap}button[data-tab]{flex:none;padding:5px 8px;white-space:nowrap}}
`;
  function el(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const key in attrs) {
        const val = attrs[key];
        if (val == null || val === false) continue;
        if (key === 'text') node.textContent = val;
        else if (key === 'style') node.style.cssText = val;
        else if (val === true) node.setAttribute(key, '');
        else node.setAttribute(key, String(val));
      }
    }
    return addKids(node, kids);
  }

  function addKids(node, kids) {
    for (const kid of kids) {
      if (kid == null || kid === false) continue;
      if (Array.isArray(kid)) addKids(node, kid);
      else if (typeof kid === 'string' || typeof kid === 'number') node.appendChild(document.createTextNode(String(kid)));
      else node.appendChild(kid);
    }
    return node;
  }

  function svg(tag, attrs) {
    const node = document.createElementNS(SVGNS, tag);
    if (attrs) {
      for (const key in attrs) node.setAttribute(key, String(attrs[key]));
    }
    return node;
  }

  function clear(node) {
    while (node && node.firstChild) node.removeChild(node.firstChild);
  }

  function on(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    cleanup.push(() => {
      try { target.removeEventListener(type, fn, opts); } catch (_) {}
    });
  }

  function clampPos(left, top) {
    const w = panel.offsetWidth || 368;
    const h = panel.offsetHeight || 120;
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const maxL = Math.max(8, vw - w - 8);
    const maxT = Math.max(8, vh - h - 8);
    return [Math.min(Math.max(8, left), maxL), Math.min(Math.max(8, top), maxT)];
  }

  function keepInView() {
    if (!panel?.style.left) return; // Undragged panels stay anchored by CSS.
    const rect = panel.getBoundingClientRect();
    const [left, top] = clampPos(rect.left, rect.top);
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
  }


  const q = sel => root.querySelector(sel);
  const text = (sel, value) => {
    const node=q(sel);
    if (node.textContent!==String(value)) node.textContent=value;
  };
  const cap = s => s[0].toUpperCase() + s.slice(1);
  const name = key => key.replace(':', ' ');
  const label = s => Number(s) ? 'Last ' + s : cap(s);
  const level = s => s.replace('_',' ').toUpperCase();
  const decimal = (v, d=2) => v == null || !Number.isFinite(+v) ? '—' : (+v).toFixed(d);
  const amount = v => v == null ? 'Unknown' : String(v);
  const pct = v => v == null ? '—' : decimal(100*v) + '%';
  const prob = v => v == null ? '—' : v === 0 ? 'Below precision' : Number((100*v).toPrecision(4)) + '%';
  const units = v => v == null ? '—' : decimal(v) + ' u';
  const localTime = new Intl.DateTimeFormat(undefined,{dateStyle:'short',timeStyle:'long'});
  const when = ts => ts && Number.isFinite(new Date(ts).getTime()) ? localTime.format(ts) : '—';
  const note = (...kids) => el('p',{class:'note'},kids);
  const title = s => el('h3',null,s);
  const stat = (key, value, help, tone='') => el('div',{class:'stat '+(String(value).length>13?'long':'')},
    el('div',{class:'caption',title:help},key),el('strong',{class:tone},value));
  const stats = (...cells) => el('div',{class:'stats'},cells);
  const field = (title, input) => el('label',null,el('span',null,title),input);
  const button = (action, title, cls='', tooltip=title) => el('button',{type:'button',class:cls,title:tooltip,['data-'+action]:true},title);
  const options = (values, fmt) => values.map(v => el('option',{value:v},fmt(v)));
  const select = (key, list, fmt=String) => el('select',{['data-'+key]:true},options(list,fmt));
  const input = key => el('input',{['data-'+key]:true,inputmode:'decimal',autocomplete:'off',maxlength:42,placeholder:'Not set'});
  const line = (cells, attrs={}) => el('tr',attrs,cells.map(c => el('td',null,c ?? '—')));
  const table = (heads, rows) => el('div',{class:'scroll',tabindex:0},el('table',null,
    el('thead',null,el('tr',null,heads.map(h=>el('th',{scope:'col'},h)))), el('tbody',null,rows)));
  const ci = w => w.confidenceInterval.low == null ? '—' : pct(w.confidenceInterval.low)+' – '+pct(w.confidenceInterval.high);
  const pnlTone = value => value > 0 ? 'pos' : value < 0 ? 'neg' : '';
  const lookup = (w, cur=currency) => w.actualRtpByCurrency[cur];
  const classify = (local,session,lifetime,activeComparisons) =>
    math.classifyObservatory(local,session,lifetime,{activeComparisons,rareThreshold:threshold});
  function evidence(label,w,value) {
    const prefix=label+' n='+w.n+' ';
    if (!w.n || value==null) return prefix+'pending';
    return prefix+(w.exactTail?'exact ':'upper bound ≤ ')+prob(value);
  }
  function analyze(key) {
    if (!snapshots.has(key)) {
      const b = store.getBoard(key);
      const sessionId = store.getCurrentSession().id;
      const drops = b.drops.filter(d=>d.sessionId === sessionId);
      const a = math.analyzeAllWindows(b.rows,b.risk,drops,b.drops,b.archive,{
        sessionRollup:b.sessionArchive, rareThreshold:threshold, maxCurvePoints:1024
      });
      const ws={...a.windows};
      for (const n of windows) {
        ws[n]={...ws[n],classification:classify(ws[n],ws.session,ws.lifetime,a.activeComparisons)};
      }
      snapshots.set(key,{...a, windows:ws, b});
    }
    return snapshots.get(key);
  }

  // Classify every response, not every paint. Evaluate slots only; never feed
  // money to the anomaly detector. A reset invalidates only that board's epoch.
  function receive(drop, ctx) {
    const view = ctx?.board || active;
    const rows = drop.rows ?? view.rows, risk = drop.risk ?? view.risk;
    const key = math.boardKey(rows,risk);
    if ((ctx?.revision ?? revision) < (resetAt[key] || 0)) return;
    if (drop.slot > rows) { gap(ctx); return; }
    const attr = drop.rows != null && drop.risk != null ? 'verified' : drop.rows != null || drop.risk != null ? 'partial' : 'manual';
    try {
      const slots = store.tailSlots(key,249);
      slots.push(drop.slot);
      const complete = windows.filter(n=>n<=slots.length);
      const counts = complete.length && store.previewCounts(key,drop.slot);
      const session = counts && math.tailFromCounts(rows,risk,counts.session);
      const lifetime = counts && math.tailFromCounts(rows,risk,counts.lifetime);
      const classifications = complete.map(n=>{
        const w = math.analyzeWindow(rows,risk,slots.slice(-n),{targetN:n});
        const c = classify(w,session,lifetime,complete.length);
        return {windowSize:n, level:c.level, pRaw:c.pRaw, pAdjusted:c.pAdjusted,
          observedRtp:w.modeledRtp,netUnits:w.netUnits,
          assumptions:['IID 100%',evidence('Local',w,c.pRaw)+' ×'+complete.length,
            evidence('Session',session,c.sessionP),evidence('Lifetime',lifetime,c.lifetimeP),
            'max ×27 boards','rare ≤ '+prob(threshold),'single look'].join(' · ')};
      });
      const result = store.recordDrop({...drop,rows,risk,attr,classifications,logBoundary:resumeBoundary.has(key)});
      if (result.accepted) {
        if (key === '16:high') models.accept(drop.slot);
        resumeBoundary.delete(key);
        total++; tracked.add(key); snapshots.delete(key);
        if (!currency && result.drop.cur) currency = result.drop.cur;
        // A late response belongs to its dispatch context, not to a later manual selection.
        if ((ctx?.manualRevision ?? manualRevision) === manualRevision && (key !== active.key || attr !== active.source)) {
          if (key !== active.key) disarm();
          store.setActiveBoard(key,attr);
          active = store.getActiveBoard();
        }
        const primary = classifications.find(c=>c.windowSize===50);
        stops.step(key,primary?.level ?? 'insufficient_data');
        if (key === active.key) {
          latest = {key, drops:result.drop.seq, n:Math.min(50,slots.length), level:primary?.level ?? 'insufficient_data'};
        }
      }
      queue();
    } catch { gap(ctx); }
  }
  function gap(ctx) {
    const key = ctx?.board?.key || active.key;
    if ((ctx?.revision ?? revision) < (resetAt[key] || 0)) return;
    models.break();
    stops.reset();
    store.recordGap('Unreadable outcome',key); snapshots.clear(); queue();
  }
  function observe() {
    stopObserving = observePlinko(receive,(_,ctx)=>gap(ctx),isPlinkoPage,{
      extended:true, storeDedup:true, getContext:()=>({board:active,revision,manualRevision}),
      onConfig: c=>{ config = c.payoutTables || {}; queue(); }
    });
  }
  function reconnect() {
    if (destroyed || !isPlinkoPage()) return;
    if (!host.isConnected) document.documentElement.appendChild(host);
    if (stopObserving.getStats().connected === false) {
      stopObserving(); gap(); observe(); queue();
    }
  }
  function queue() {
    if (!frame && !destroyed) frame = requestAnimationFrame(()=>{ frame = 0; render(); });
  }
  function warnings() { return store.getCurrencies().flatMap(c=>store.evaluateWarnings(c)); }
  function health() {
    if (destroyed || stopObserving?.getStats().connected === false) return 'disconnected';
    return store.getHealthStatus();
  }
  function status() {
    if (destroyed) return {installed:false};
    const {b,windows:ws} = analyze(active.key);
    const alerts = warnings();
    return {installed:true,version:2,rows:b.rows,risk:b.risk,drops:b.totalDrops,threshold,
      p:ws[50].complete ? ws[50].lowerTailP : null,level:ws[50].classification.level,
      boardsTracked:tracked.size,sessionDrops:store.getCurrentSession().dropCount,lifetimeDrops:total,
      gaps:store.getHealth().gapsTotal,health:health(),expanded:expanded && !collapsed,
      bankrollWarning:alerts.some(w=>w.severity==='exceeded')?'exceeded':alerts.length?'approaching':'none',
      migratedV1:!!b.migratedFromV1};
  }
  function chart(series, dd, offset=0) {
    const heading = dd?'Drawdown · u':'Cumulative net · u';
    const output = el('output');
    const fig = el('figure',null,el('figcaption',null,heading,output));
    if (series.length < 2) { fig.append(note('Waiting for observations')); return fig; }
    const low=Math.min(0,...series), high=Math.max(0,...series), end=series.length-1;
    const x=i=>4+492*i/end, y=v=>6+100*(dd?v-low:high-v)/(high-low||1);
    const marker=dd?'data-drawdown':'data-trend';
    const previous=root.activeElement;
    const plot = svg('svg',{viewBox:'0 0 500 112',preserveAspectRatio:'none',role:'slider',tabindex:0,
      [marker]:'','aria-label':heading+' · arrow keys to inspect','aria-valuemin':0,'aria-valuemax':end});
    const color=dd?'#ffab92':'#80e1ce';
    const points=series.map((v,i)=>x(i)+','+y(v)).join(' ');
    const cursor=svg('line',{y1:0,y2:112,stroke:'#e3edf7','stroke-dasharray':'3 3'});
    plot.append(svg('line',{x1:0,x2:500,y1:y(0),y2:y(0),stroke:'#627784'}),
      svg('polygon',{points:'4,'+y(0)+' '+points+' 496,'+y(0),fill:color,opacity:.12}),
      svg('polyline',{points,fill:'none',stroke:color,'stroke-width':2,'vector-effect':'non-scaling-stroke'}),cursor);
    let at=end;
    function focus(i) {
      at=Math.max(0,Math.min(end,i));
      output.textContent='#'+(at+offset)+' · '+units(series[at]);
      cursor.setAttribute('x1',x(at)); cursor.setAttribute('x2',x(at));
      plot.setAttribute('aria-valuenow',at); plot.setAttribute('aria-valuetext',output.textContent);
    }
    function inspect(e) {
      const r=plot.getBoundingClientRect();
      if (r.width) focus(Math.round(((e.clientX-r.left)/r.width*500-4)/492*end));
    }
    plot.onpointermove=inspect;
    plot.onpointerdown=e=>{plot.focus({preventScroll:true}); inspect(e);};
    plot.onkeydown=e=>{
      const index={ArrowLeft:at-1,ArrowRight:at+1,ArrowDown:at-1,ArrowUp:at+1,Home:0,End:end}[e.key];
      if (typeof index==='number') { e.preventDefault(); focus(index); }
    };
    focus(previous?.hasAttribute(marker) ? Number(previous.getAttribute('aria-valuenow')) : end);
    fig.append(plot); return fig;
  }
  function histogram(w,p) {
    const max=Math.max(1,...w.slotCounts,...w.expectedSlotCounts);
    return el('div',{class:'hist','data-hist':true},w.slotCounts.map((n,i)=>{
      const expected=w.expectedSlotCounts[i];
      const tip='Slot '+i+' · '+n+' observed / '+decimal(expected)+' expected · '+prob(p.probabilities[i])+' theoretical';
      return el('div',{class:'bar',title:tip,'aria-label':tip,role:'img'},el('i',{style:'height:'+100*n/max+'%'}),
        el('em',{style:'bottom:'+100*expected/max+'%'}),el('span',null,i));
    }));
  }
  function recent(b,p,n) {
    return el('div',{class:'chips','data-recent':true,role:'list'},b.drops.slice(-n).reverse().map(d=>{
      const m=p.multipliers[d.slot];
      const tip=when(d.ts)+' · '+d.attr+' · reported ×'+amount(d.mult)+' · '+(d.verifiedMoney ? d.cur+' '+d.stake+' → '+d.payout : 'Unpriced');
      return el('div',{class:'chip '+pnlTone(m-1),role:'listitem',title:tip},el('small',null,'S'+d.slot),decimal(m)+'×');
    }));
  }


  const attrsFor = w => ({'data-n':w.n,'data-net':w.netUnits,'data-rtp':w.modeledRtp});
  const methodName = w => !w.n ? '—' : w.exactTail ? 'Discrete CDF' :
    w.pLowerBound>0 ? 'CDF at fair total' : w.pUpperBound<1 ? 'Conservative upper bound' : 'Unavailable';
  const tail = w => !w.n ? '—' : w.exactTail ? prob(w.lowerTailP) :
    w.pLowerBound>0 ? '≥ '+prob(w.pLowerBound) : w.pUpperBound<1 ? '≤ '+prob(w.pUpperBound) : 'Unavailable';
  const coverage = w => w.targetN ? w.n+'/'+w.targetN : String(w.n);
  const actual = w => lookup(w) ? pct(lookup(w).rtp)+' · '+lookup(w).pricedCount+'/'+w.n : 'Unverified';
  function gate(a,id=50) {
    const w=a.windows[id], c=w.classification, {session,lifetime}=a.windows;
    const pending=c.pAdjusted==null;
    const why=pending ? (session.n<id ? 'Need '+id+' session drops on this board.' : 'Waiting for complete evidence.') :
      'Adjusted '+prob(c.pAdjusted)+(c.alertWithheld?' · stronger alert withheld':'');
    return el('div',{'data-gate':id,class:'note'},
      el('b',null,id+'-drop gate · '+level(c.level)),' · '+why,
      el('div',{class:'evidence'},
        el('span',null,evidence('Local',w,c.localEffective),w.complete?' ×'+a.activeComparisons+' → '+prob(c.localAdjusted):' (target '+id+')'),
        el('span',null,evidence('Session',session,c.sessionP)),el('span',null,evidence('Lifetime',lifetime,c.lifetimeP))),
      'Overall '+prob(c.overallP)+' = larger of session and lifetime. Larger of adjusted local and overall ×27 boards. ',
      'Independent drops, 100% model; not corrected for repeated looks.');
  }
  function streakLine(b) {
    const run = store.getDrought(b.key);
    if (!run) return note(b.slotLog.length+' ordered slots logged · most recent 50,000 per board.');
    const span = run.longest ? ' (#'+run.start+'–'+run.end+')' : '';
    return el('div',{'data-drought':true,class:'note',title:'16 High slots 1, 2, 14 and 15. Other payouts do not end this run. Breaks split runs.'},
      el('b',null,'Without 26× or 131× · '),'Current '+run.current+' · Longest '+run.longest+span+
      ' · '+run.logged+' logged · '+run.hits+' hits · '+run.breaks+' breaks');
  }
  const bandName = band => band==null?'—':(band>0?'+':'')+band+' u';
  const seconds = ms => ms==null?'—':ms/1000+' s';
  function dwell(b,full=false) {
    // A board snapshot changes on each accepted result. Compact always follows the latest sample.
    const options=full?dwellOptions:null;
    let cached=dwellCache.get(b);
    if (!cached || cached.options!==options) {
      const result=plinkoDwell.analyze(b.rows,b.risk,b.slotLog,b.clockLog,{...options,interrupted:b.slotBreak});
      cached={options,result}; dwellCache.set(b,cached);
    }
    const d=cached.result, now=d.current;
    const summary=now ? bandName(now.band)+' · '+(now.partial?'at least ':'')+seconds(now.ageMs)+' through last drop' :
      'Waiting for 50 consecutive timed drops';
    const section=el('div',{'data-dwell':true,'data-selected':d.band,'data-age-ms':d.ageMs,
      'data-visits':d.visits,'data-matched':d.matched,'data-timed':d.timed});
    if (!full) {
      section.className='note';
      section.append(el('b',null,'50-drop band · '),summary);
      if (now) section.append(' · median '+seconds(d.medianMs)+' ('+d.visits+' completed)');
      return section;
    }
    section.append(title('50-drop band · latest observation'),
      note(summary,now?' · '+units(now.net)+' net · '+now.drops+' drops in band':''),
      el('div',{class:'row'},el('b',null,d.band==null?'No band selected':bandName(d.band)+' at '+seconds(d.ageMs)),
        el('small',null,d.timed+' timed samples')),
      stats(stat('Completed visits',d.visits),stat('Median time',seconds(d.medianMs)),stat('Matched visits',d.matched)),
      title('What happened after this long in the band?'),
      note('One match per completed visit lasting longer than the selected age. Start at the last drop at or before that age.'),
      table(['Next drops','Complete','Excluded','Mean net · next drops','Net > 0','Mean rolling net · end'],d.outcomes.map(o=>
        line([o.k,o.n,d.matched-o.n,units(o.meanNet),o.n?o.positive+' / '+o.n+' · '+pct(o.positive/o.n):'—',units(o.meanRolling)],
          {'data-horizon':o.k,'data-n':o.n,'data-positive':o.positive,'data-mean-net':o.meanNet,'data-mean-rolling':o.meanRolling}))),
      note('Next-drop net uses only those drops. Rolling net uses the last 50 at the horizon. Incomplete paths are excluded. Samples can overlap and do not predict future results.'),
      title('All bands · completed visits'),
      note('Each band covers its center −0.5 u (inclusive) to +0.5 u (exclusive), using the 100% model. Duration runs from entry to the first drop outside the band.'),
      note('Latest 10,000 observation times. Gaps, restarts and intervals over 120 s break continuity. Open visits and the first visit after a break are excluded. Time stops at the latest observation.'),
      d.bands.length ? table(['Band','Visits','Median time','Median drops'],d.bands.map(x=>
        line([bandName(x.band),x.visits,seconds(x.medianMs),x.medianDrops],
          {'data-band':x.band,'data-visits':x.visits,'data-median-ms':x.medianMs}))) : note('No completed visits yet.'));
    return section;
  }
  function dwellControls() {
    return el('div',{'data-dwell-controls':true},title('Inspect a 50-drop band'),
      el('div',{class:'tools'},
        field('Band center · u',el('input',{'data-dwell-band':true,placeholder:'Current',autocomplete:'off',maxlength:16})),
        field('Elapsed · seconds',el('input',{'data-dwell-age':true,placeholder:'Automatic',autocomplete:'off',inputmode:'decimal',maxlength:17})),
        button('dwell-apply','Inspect','accent'),button('dwell-follow','Follow current')),
      note('Enter a whole number such as +20 or −20, or leave blank for the current band. Blank time uses the current age for that band and 0 s for other bands.'),
      el('div',{'data-dwell-error':true,role:'status'}));
  }
  function inspectDwell(follow) {
    const band=q('[data-dwell-band]'), age=q('[data-dwell-age]');
    if (follow) band.value=age.value='';
    const center=band.value.trim().replace(/^−/,'-'), elapsed=age.value.trim();
    const ageMs=Math.round(Number(elapsed)*1000);
    if (center && (!/^[+-]?\d+$/.test(center) || !Number.isSafeInteger(Number(center)))) {
      text('[data-dwell-error]','Use a whole number for the band center.'); band.focus(); return;
    }
    if (elapsed && (!/^(?:\d+|\d*\.\d{1,3})$/.test(elapsed) || !Number.isSafeInteger(ageMs))) {
      text('[data-dwell-error]','Enter nonnegative seconds with up to three decimal places.'); age.focus(); return;
    }
    text('[data-dwell-error]','');
    dwellOptions={};
    if (center) dwellOptions.band=Number(center);
    if (elapsed) dwellOptions.ageMs=ageMs;
    render();
  }
  function compact(a,l) {
    const {b,profile:p}=a, w=a.windows[50];
    const last=b.anomalies.find(x=>x.windowSize===50);
    return [stats(stat('Model · '+coverage(w),pct(w.modeledRtp)),stat((currency || 'Money')+' RTP · pairs',actual(w)),
      stat('Last balance',l?.currentBalance == null?'Unknown':amount(l.currentBalance)+' '+currency),
      stat('Session P&L · '+(currency||'pairs'),l?.sessionPricedDrops?amount(l.sessionRealizedNet):'Unverified','All boards, reported pairs only',pnlTone(l?.sessionRealizedNet))),
      b.key==='16:high'?streakLine(b):null,
      dwell(b),
      gate(a),
      chart(w.curve,false),title('Slots · observed / gold = expected'),histogram(w,p),
      title('Latest first · model'),recent(b,p,6),
      el('div',{'data-alerts':true},last ? note('Historical crossing · ',el('b',{class:'adrop'},'Drop #'+last.dropSeq),' · '+level(last.level)+' · adjusted then '+prob(last.pAdjusted)):null),
      note('50-drop model net · '+units(w.netUnits))];
  }
  function overview(a,w) {
    const b=a.b, p=a.profile;
    const observed=config[b.rows]?.[b.risk];
    const valid=observed?.length===b.rows+1 && observed.every(m=>Number.isFinite(m)&&m>0);
    const pub=math.publishedBoard(b.rows,b.risk,valid?observed:undefined);
    const sessionId=store.getCurrentSession().id;
    const records=scope==='session'?b.drops.filter(d=>d.sessionId===sessionId):b.drops.slice(-w.n);
    const offset=Math.max(0,w.n-records.length);
    const modelTable=p.probabilities.map((v,i)=>line([i,prob(v),decimal(p.multipliers[i],8),decimal(pub.multipliers[i],8),decimal(w.expectedSlotCounts[i]),w.slotCounts[i]]));
    return [el('h2',null,name(b.key)+' · '+label(scope)),
      stats(stat('Modeled RTP',pct(w.modeledRtp),'One hypothetical unit per drop'),stat('Model net',units(w.netUnits),'Not money',pnlTone(w.netUnits)),
        stat((currency||'Actual')+' RTP · pairs',actual(w),'Reported gross returns divided by paired stakes'),
        stat('Current / max DD',decimal(w.currentDrawdownUnits)+' / '+units(w.maxDrawdownUnits),'Fall from model high-water mark'),
        stat('Lower tail',tail(w),methodName(w)),stat('Sample',coverage(w)+' · '+p.sampleAdequacy(w.n),'Heuristic, not a guarantee')),
      gate(a,w.targetN || 50),
      el('div',{class:'plots'},chart(w.curve.slice(-records.length-1),false,offset),chart(w.drawdownCurve.slice(-records.length-1),true,offset)),
      note((offset?'Archived prefix: '+offset+' drops. Plots show retained path only. ':'')+'Tap, hover or use arrow keys to inspect · u = model units.'),
      title('Slot frequency · observed bars / gold expected marks'),histogram(w,p),
      title('Recent · newest first · model multipliers'),recent({drops:records},p,12),
      title('Reported results · latest 12'),
      table(['Drop','Attribution','Slot','Model ×','Reported ×','Currency','Stake','Gross payout','Pair'],records.slice(-12).reverse().map(d=>line([
        d.seq,d.attr,d.slot,decimal(p.multipliers[d.slot],8),amount(d.mult),d.cur,amount(d.stake),amount(d.payout),d.verifiedMoney?'Reported':'Unverified']))),
      title('Model and published reference'),
      note('Normalized expectation 100% · '+(valid?'Observed config':'Cached base reference')+' RTP '+pct(pub.expectedRtp)+' · edge '+pct(pub.houseEdge)+
        ' under binomial probabilities. Stake tiers can differ even at the same nominal edge. Neither table is a receipt.'),
      table(['Slot','Probability','Model ×','Base ×','Expected hits','Observed'],modelTable)];
  }
  function matrix(a) {
    return [el('h2',null,'Windows · '+name(a.b.key)),
      note('Each rolling window needs at least that many session observations on this board. Session and lifetime are the two overall checks, not extra alerts.'),
      table(['Scope','Drops','Model RTP',(currency||'Money')+' RTP · pairs','Net u','Tail / percentile','Local adjusted','Overall','Gate ×27','Level'],scopes.map(id=>{
        const w=a.windows[id], c=w.classification;
        return line([label(id),coverage(w),pct(w.modeledRtp),actual(w),units(w.netUnits),tail(w),
          w.targetN?prob(c.localAdjusted):'—',w.targetN?prob(c.overallP):'—',w.targetN?prob(c.pAdjusted):'—',w.targetN?level(c.level):'—'],
          {'data-window':id,...attrsFor(w),'data-gated-level':w.targetN?c.level:null,'data-adjusted':w.targetN?c.pAdjusted:null});
      })),title('Model · return and dispersion'),
      table(['Scope','Expected u','Returned u','Variance','Std dev','95% interval','Streak / max','DD / max u'],scopes.map(id=>{
        const w=a.windows[id];
        return line([label(id),w.expectedReturnUnits,decimal(w.observedReturnUnits),decimal(w.sampleVariance,4),decimal(w.sampleStdDev,4),ci(w),
          w.currentLossStreak+' / '+w.maxLossStreak,decimal(w.currentDrawdownUnits)+' / '+decimal(w.maxDrawdownUnits)]);
      })),note('Variance and standard deviation describe sample multipliers. Streak counts consecutive results below 1×. Drawdown (DD) is loss from the highest cumulative model net within each scope.'),
      title('Paired stakes and gross payouts · '+(currency||'no currency')),
      table(['Scope','Priced','Staked','Gross payout','Net','Unpriced · all currencies','Method'],scopes.map(id=>{
        const w=a.windows[id], m=lookup(w);
        return line([label(id),m?.pricedCount||0,amount(m?.wagered),amount(m?.returned),amount(m?.net),w.unpricedCount,methodName(w)]);
      })),note(a.windows[scope].confidenceInterval.assumptions),method(a)];
  }
  function method(a) {
    return note('Independent drops, fixed board, binomial slots, 100% model. Lower tail = probability of this return or less, including ties. '+
      'Use an exact tail or a conservative upper bound; above-mean results cannot trigger alerts. Local tails count all complete rolling windows (×'+a.activeComparisons+' now). '+
      'The gate takes the largest of that adjusted local value, the session tail and the lifetime tail, then applies Bonferroni ×27 boards, capped at 100%. '+
      'Overlapping samples are not treated as independent. Each look stands alone, not corrected for repeated looks. '+
      'Current thresholds: Watch ≤ '+prob(threshold*10)+', Rare ≤ '+prob(threshold)+', Extreme ≤ '+prob(threshold/10)+'.');
  }
  function history(a) {
    const sessions=[store.getCurrentSession(),...store.getSessions().reverse()];
    const follow=x=>x?pct(x.rtp)+' / '+units(x.netUnits):'Pending';
    const minutes=s=>decimal(((s.endedAt||Date.now())-s.startedAt)/60000,1);
    return [el('h2',null,'History · '+name(a.b.key)),streakLine(a.b),
      a.b.key==='16:high'?note('Latest 50,000 observed slots. Only slots 1, 2, 14 and 15 count as hits. Gaps and reattachment split runs. Not a prediction.'):null,
      dwell(a.b,true),
      title('Crossings · '+name(a.b.key)),note('Historical signals only. The latest 64 transitions retain their original rules; older entries may predate the overall gate. Follow-up shows model RTP / net on subsequent observations on this board.'),
      a.b.anomalies.length ? table(['Local time','Drop','Window','Level','Raw','Adjusted then','At crossing','+10','+25','+50','Assumptions'],a.b.anomalies.map(x=>
        line([when(x.ts),x.dropSeq,x.windowSize,level(x.level),prob(x.pRaw),prob(x.pAdjusted),pct(x.observedRtp),follow(x.subsequent.after10),follow(x.subsequent.after25),follow(x.subsequent.after50),x.assumptions],{'data-crossing':x.windowSize}))) : note('No recorded crossings.'),
      method(a),el('h2',null,'Sessions · all boards'),note('Current and latest 100 completed sessions. Duration includes idle time.'),
      table(['Started','Ended','Minutes','Drops','Boards','Gaps','Crossings',(currency||'Money')+' net'],sessions.map(s=>line([
        when(s.startedAt),s.endedAt?when(s.endedAt):'Active',s.endedAt?minutes(s):el('span',{'data-minutes':true},minutes(s)),
        s.dropCount,s.boardsTouched.length,s.gaps,s.anomalyCount,amount(s.byCurrency[currency]?.net)])))];
  }
  function comparison() {
    return [el('h2',null,'Board comparison · lifetime'),
      note('One unit per drop. Volatility is theoretical; recent differences can be random. Adequacy is a heuristic. Expand a distribution for model multipliers and slot probabilities.'),
      table(['Board','Drops','Model RTP',(currency||'Money')+' RTP · pairs','Net','Max DD','Streak / max','Model σ','Adequacy','95% interval','Distribution'],math.allBoardKeys().map(key=>{
        const a=analyze(key), w=a.windows.lifetime, p=a.profile;
        const dist=el('details',null,el('summary',null,p.volatilityTier+' volatility'),
          p.multipliers.map((m,i)=>note('S'+i+' · '+decimal(m,6)+'× · '+prob(p.probabilities[i]))));
        return line([name(key),w.n,pct(w.modeledRtp),actual(w),amount(lookup(w)?.net),units(w.maxDrawdownUnits),w.currentLossStreak+' / '+w.maxLossStreak,
          decimal(p.stdDev,3),p.sampleAdequacy(w.n),ci(w),dist],{'data-compare':key,...attrsFor(w)});
      })), note(analyze(active.key).windows.lifetime.confidenceInterval.assumptions)];
  }


  function bankroll(l) {
    if (!l) return [el('h2',null,'Bankroll · unknown'), note('No supported currency has been reported. Select a currency to configure local limits.')];
    const c=l.currency, r=l.reconciliation, priced=l.sessionPricedDrops>0;
    const money=(field,key,tone='')=>stat(field,priced?amount(l[key]):'Unknown',key,tone);
    return [el('h2',null,c+' · session across all boards'),
      stats(stat('Starting balance',amount(l.startingBalance)),stat('Last balance',amount(l.currentBalance)),
        stat('Change',l.bankrollChangePct==null?'Unknown':decimal(l.bankrollChangePct)+'%'),stat('Peak',amount(l.peakBalance)),
        stat('Drawdown',amount(l.currentBankrollDrawdown)),stat('Max drawdown',amount(l.maxBankrollDrawdown))),
      note('Start: '+l.startingBalanceSource+' · last: '+l.currentBalanceSource+'. A reported snapshot is not a live balance check.'),
      stats(money('Staked','sessionWagered'),money('Gross payout','sessionReturned'),
        money('Realized net','sessionRealizedNet',pnlTone(l.sessionRealizedNet)),money('Mean stake ≈','avgStake'),money('Maximum stake','maxStake'),
        money('P&L drawdown','sessionRealizedDrawdown'),money('Max P&L DD','sessionMaxRealizedDrawdown')),
      note(l.sessionPricedDrops+' reported pairs · '+l.sessionUnpricedDrops+' unpriced '+c+' results. Limits cover reported amounts only. Missing currency is excluded.'),
      title('Reconciliation · '+r.status),note('Expected '+amount(r.expectedBalance)+' · reported '+amount(r.observedBalance)+' · difference '+amount(r.discrepancy)),
      note('Unexplained changes are not Plinko profit. External entries below are manual, never verified transactions.'),
      l.externalAdjustments.length?table(['Time','Adjustment','Delta'],l.externalAdjustments.slice(-20).reverse().map(x=>line([when(x.ts),x.kind,x.delta]))):null,
      title('Lifetime · '+l.lifetimePricedDrops+' reported pairs'),
      l.lifetimePricedDrops?note('Staked '+l.lifetimeWagered+' · gross payout '+l.lifetimeReturned+' · net '+l.lifetimeRealizedNet):note('Unverified'),
      title('Board exposure · '+c),table(['Board','Pairs','Staked','Returned','Realized net'],Object.entries(l.exposureByBoard).map(([k,x])=>line([
        name(k),x.pricedDrops,x.pricedDrops?x.wagered:'—',x.pricedDrops?x.returned:'—',x.pricedDrops?x.net:'—'])))];
  }
  function controls() {
    return [el('div',{'data-bank-form':true},title('Local warnings · selected currency'),
      note('Warnings only. Blank disables a limit. Drawdown checks the larger of reported balance and paired P&L declines. Percentage requires a known basis.'),
      el('div',{class:'tools'},field('Session loss',input('loss-limit')),field('Drawdown',input('dd-limit')),field('Drawdown %',input('pct-limit')),button('save-limits','Save limits','accent')),
      title('Local reconciliation · selected currency'),
      el('div',{class:'tools'},field('Declared start',input('start')),button('declare','Record start'),field('External amount',input('delta')),
        field('Type',select('kind',['deposit','withdrawal','bonus'],cap)),button('adjust','Record change'))),
      el('div',{'data-management':true},el('h2',null,'Local history'),
        note('Stored on this browser origin, not isolated by account. Use one tab and one account per profile. Local and imported records are not authenticated. Export before clearing site data or switching profiles.'),
        note('Up to 50,000 ordered slots per board. The latest 384 detailed results persist, with earlier totals folded into summaries; quota may reduce detail. Session boundaries preserve rolling windows. Board reset clears this board’s log and crossings, not global financial or session records.'),
        el('div',{class:'tools'},button('new-session','New session'),button('export','Export JSON'),button('import','Replace from JSON'),button('delete','Delete all','danger')),
        field('Private tracker JSON · copy or paste locally',el('textarea',{'data-json':true,spellcheck:'false',autocomplete:'off',maxlength:12000000})),
        note('Export contains amounts, timestamps and round identifiers. Never paste account data, tokens or game responses. Replace only with your own trusted export.'))];
  }
  function syncForms(l) {
    const cur=q('[data-currency]');
    const currencies=[...new Set([...store.getCurrencies(),...Object.values(plinkoStore.CURRENCY_ID_MAP)])];
    if (!currency) currency=store.getCurrencies()[0] || '';
    if (cur.dataset.list!==currencies.join()) {
      cur.replaceChildren(el('option',{value:'',disabled:true},'Unknown'),...options(currencies,String));
      cur.dataset.list=currencies.join();
    }
    cur.value=currency;
    if (formCurrency!==currency) {
      for (const [key,prop] of [['loss-limit','sessionLossLimit'],['dd-limit','drawdownLimit'],['pct-limit','drawdownPctLimit']]) {
        q('[data-'+key+']').value=l?.limits[prop] ?? '';
      }
      q('[data-start]').value=''; q('[data-delta]').value='';
      formCurrency=currency;
    }
    q('[data-bank-form]').hidden=!(expanded && tab==='bankroll' && currency);
    q('[data-dwell-controls]').hidden=!(expanded && tab==='history');
    q('[data-management]').hidden=!(expanded && tab==='data');
  }
  function healthLine() {
    const h=health();
    const el=q('[data-health]'); el.textContent=h; el.classList.toggle('bad',['disconnected','stalled','gap-detected'].includes(h));
    const s=store.getCurrentSession();
    const elapsed=(Date.now()-s.startedAt)/60000;
    text('[data-session]',s.dropCount+' drops · '+Math.floor(elapsed)+'m');
    if (!collapsed && tab==='history' && q('[data-minutes]')) text('[data-minutes]',decimal(elapsed,1));
    const metrics={drawdown:'drawdown',drawdownPct:'drawdown %',sessionLoss:'session loss'};
    const issues=warnings().map(w=>w.currency+' '+metrics[w.metric]+' '+w.severity+' · '+
      (w.metric==='drawdownPct'?Number(w.current.toPrecision(5))+'% / '+w.limit+'%':w.current+' / '+w.limit));
    if (h==='disconnected') issues.push('Disconnected · reinject to resume');
    if (storageProblem || store.getLastPersistError()) issues.push(storageProblem||'Not saved · export before closing');
    const gaps=store.getHealth().gapsTotal;
    if (gaps) issues.push(gaps+(gaps===1?' gap':' gaps')+' · observed stream only');
    text('[data-warning]', issues.join('  /  '));
  }
  function render() {
    if (destroyed) return;
    if (collapsed || !expanded || tab !== 'models') models.hide();
    // Collapsed: reuse the accepted drop's classification; keep the hidden view intact.
    const a=collapsed && latest?.key===active.key ? null : analyze(active.key);
    if (a) {
      const w=a.windows[50];
      latest={key:active.key,drops:a.b.totalDrops,n:w.n,level:w.classification.level};
    }
    panel.classList.toggle('expanded',expanded && !collapsed);
    panel.classList.toggle('compact',!expanded);
    q('[data-body]').hidden=collapsed;
    q('nav').hidden=!expanded || collapsed;
    q('[data-collapse]').setAttribute('aria-expanded',String(!collapsed));
    q('[data-collapse]').setAttribute('aria-label',collapsed?'Restore tracker':'Collapse tracker');
    text('[data-collapse]',collapsed?'+':'−'); text('[data-expand]',expanded?'Compact':'Analyze');
    text('[data-board]',name(active.key)); text('[data-drops]',latest.drops);
    stops.render(active.key);
    const signal=q('[data-level]');
    if (signal.dataset.level!==latest.level) {
      signal.dataset.level=latest.level;
      signal.textContent=level(latest.level);
    }
    q('[data-progress]').style.width=2*latest.n+'%';
    q('[role=progressbar]').setAttribute('aria-valuenow',latest.n);
    healthLine();
    if (collapsed) return;
    const b=a.b;
    q('[data-rows]').value=b.rows; q('[data-risk]').value=b.risk; q('[data-threshold]').value=threshold;
    q('[data-scope]').parentNode.hidden=!expanded || tab!=='overview';
    q('[data-currency]').parentNode.hidden=!expanded;
    q('[data-scope]').value=scope;
    const l=store.getBankroll(currency || store.getCurrencies()[0]);
    syncForms(l);
    const mixed=b.drops.some(d=>d.attr!=='verified');
    const provenance=active.source==='verified'?'Result board':active.source==='partial'?'Partial board · check selection':'Manual fallback · check selection';
    text('[data-attribution]',provenance+(mixed?' · uncertain results included':'')+(b.archive.count?' · '+b.archive.count+' archived':'')+(b.gaps?' · '+b.gaps+' gaps':''));
    text('[data-message]',message);
    for (const link of root.querySelectorAll('[data-tab]')) link.setAttribute('aria-pressed',String(tab===link.dataset.tab));
    const region=q('[data-view]');
    const kept=region.contains(root.activeElement)?root.activeElement:null;
    const compare=kept?.closest('[data-compare]')?.dataset.compare;
    const focused=compare ? '[data-compare="'+compare+'"] summary' :
      kept?.hasAttribute('data-trend')?'[data-trend]':kept?.hasAttribute('data-drawdown')?'[data-drawdown]':null;
    const opened=[...region.querySelectorAll('details[open]')].map(d=>d.closest('tr')?.dataset.compare);
    const scroll=[...region.querySelectorAll('.scroll')].map(s=>({left:s.scrollLeft,top:s.scrollTop,focused:s===kept}));
    if (expanded && tab === 'models') {
      const content = models.show();
      if (region.firstElementChild !== content) region.replaceChildren(content);
      return;
    }
    const pages={overview:()=>overview(a,a.windows[scope]),windows:()=>matrix(a),bankroll:()=>bankroll(l),history:()=>history(a),boards:comparison,
      data:()=>[note('Last observation: '+when(store.getHealth().lastDropTs)+' · '+total+' board observations · '+store.getHealth().duplicateCount+' duplicates · '+store.getHealth().outOfOrderCount+' out of order.'),
        note('Responses follow completion order. Replays without IDs or outside the retained ID horizon cannot be distinguished. Stalled means no recent observations, not proof of a network outage.')]};
    // Build before detaching so a focused chart can read its previous cursor index.
    const content=expanded?pages[tab]():compact(a,l);
    region.replaceChildren(); addKids(region,content);
    for (const d of region.querySelectorAll('details')) if (opened.includes(d.closest('tr')?.dataset.compare)) d.open=true;
    region.querySelectorAll('.scroll').forEach((s,i)=>{
      if (scroll[i]?.left) s.scrollLeft=scroll[i].left;
      if (scroll[i]?.top) s.scrollTop=scroll[i].top;
      if (scroll[i]?.focused) s.focus({preventScroll:true});
    });
    if (focused) q(focused)?.focus({preventScroll:true});
  }


  function disarm() {
    clearTimeout(timer);
    if (!armed) return;
    armed.node.textContent=armed.title;
    armed.node.classList.remove('armed'); armed=null;
  }
  function confirmAction(node) {
    if (armed?.node===node) { disarm(); return true; }
    disarm(); armed={node,title:node.textContent};
    node.textContent='Confirm '+node.textContent.toLowerCase(); node.classList.add('armed');
    timer=setTimeout(disarm,5000); return false;
  }
  function readAmount(which,optional=false) {
    const raw=q('[data-'+which+']').value.trim();
    if (optional && !raw) return null;
    if (!/^\d+(?:\.\d{1,18})?$/.test(raw) || (optional && +raw<=0)) throw new Error('Amount');
    return raw;
  }
  function click(e) {
    const btn=e.target.closest('button'); if (!btn) return;
    const d=btn.dataset;
    if (armed?.node!==btn) disarm();
    if ('close' in d) { destroy(); return; }
    if ('modelStart' in d) { models.arm(); return; }
    if ('modelStop' in d) { models.pause(); return; }
    if ('dwellApply' in d || 'dwellFollow' in d) { inspectDwell('dwellFollow' in d); return; }
    if ('expand' in d || 'collapse' in d || d.tab || 'export' in d) message='';
    try {
      if ('expand' in d) { expanded=!expanded; collapsed=false; q('[data-body]').scrollTop=0; }
      if ('collapse' in d) collapsed=!collapsed;
      if (d.tab) { tab=d.tab; q('[data-body]').scrollTop=0; }
      if ('reset' in d && confirmAction(btn)) {
        const key=active.key;
        resetAt[key]=++revision;
        stops.reset(key);
        if (key === '16:high') models.break();
        total-=store.getBoard(key).totalDrops; tracked.delete(key); store.resetBoard(key); snapshots.delete(key);
        latest=null;
        message='Board history cleared · global session and financial records retained.';
      }
      if ('newSession' in d && confirmAction(btn)) {
        store.startNewSession(); snapshots.clear(); latest=null; message='Session started · results use response time.';
        stops.reset();
      }
      if ('saveLimits' in d) {
        store.setBankrollLimits(currency,{sessionLossLimit:readAmount('loss-limit',true),drawdownLimit:readAmount('dd-limit',true),drawdownPctLimit:readAmount('pct-limit',true)});
        message=currency+' warning limits saved.';
      }
      if ('declare' in d && confirmAction(btn)) {
        store.setOperatorStartingBalance(currency,readAmount('start')); message='Manual start recorded.';
      }
      if ('adjust' in d && confirmAction(btn)) {
        const kind=q('[data-kind]').value;
        const delta=readAmount('delta');
        store.recordExternalAdjustment(currency,kind==='withdrawal'?'-'+delta:delta,kind);
        q('[data-delta]').value=''; message='External change recorded.';
      }
      if ('export' in d) { q('[data-json]').value=store.exportJson(); q('[data-json]').select(); }
      if (('import' in d || 'delete' in d) && confirmAction(btn)) {
        if ('import' in d) store.importJson(q('[data-json]').value,'replace');
        else store.deleteAll();
        models.pause();
        stops.reset();
        stopObserving.discardPending(); resetAt={}; q('[data-json]').value='';
        tracked.clear(); total=0; snapshots.clear(); latest=null;
        for (const b of store.listBoards()) if (b.totalDrops) { tracked.add(b.key); total+=b.totalDrops; }
        resumeBoundary = new Set(tracked);
        active=store.getActiveBoard(); currency=store.getCurrencies()[0]||''; formCurrency=null;
        message='import' in d?'Replaced with local records · not authenticated.':'Tracker records cleared.';
      }
      // An armed control already has its prompt. Don't move it by clearing a banner or rebuilding the view.
      if (armed) return;
      store.flush?.();
    } catch { message='delete' in d ? 'Could not clear tracker records. Check browser storage access.' : 'Change not accepted. Check the amount or tracker file.'; }
    render();
  }
  function change(e) {
    if (e.target.closest('[data-dwell-controls]')) return;
    disarm(); message='';
    const d=e.target.dataset;
    if ('rows' in d || 'risk' in d) {
      store.setActiveBoard(Number(q('[data-rows]').value),q('[data-risk]').value,'manual');
      manualRevision++;
      active=store.getActiveBoard();
    }
    if ('threshold' in d) {threshold=+e.target.value; stops.reset(); snapshots.clear(); latest=null;}
    if ('currency' in d) currency=e.target.value;
    if ('scope' in d) scope=e.target.value;
    render();
  }
  function install() {
    host=el('div',{id:'duel-plinko-tracker-host',style:'all:initial;position:fixed;inset:0 auto auto 0;width:0;height:0;z-index:2147483647;pointer-events:none'});
    root=host.attachShadow({mode:'open'});
    const icon=svg('svg',{width:20,height:20,viewBox:'0 0 20 20','aria-hidden':'true'});
    for(let row=0;row<4;row++) for(let i=0;i<=row;i++) icon.append(svg('circle',{cx:10+(i-row/2)*5,cy:3+row*4.5,r:1.6,fill:'currentColor'}));
    const head=el('div',{class:'head','data-drag':true},
      el('div',{class:'row'},el('div',{class:'brand'},icon,'Plinko'),el('span',{'data-health':true}),
        el('div',{class:'row'},button('expand','Analyze','accent'),button('collapse','−','','Collapse or restore tracker'),button('close','×','','Close tracker, retaining history'))),
      el('div',{class:'summary'},el('b',{'data-board':true}),el('span',null,el('b',{'data-drops':true}),' drops'),
        el('span',{'data-level':true,role:'status',title:'50-drop, session and lifetime gate · adjusted across 27 boards'}),'· 50'));
    const nav=el('nav',{'aria-label':'Analytics'},Object.entries(tabs).map(([key,t])=>el('button',{'data-tab':key},t)));
    const body=el('div',{'data-body':true},el('div',{class:'controls'},field('Rows',select('rows',math.ALL_ROWS)),
      field('Risk',select('risk',math.ALL_RISKS,cap)),field('Rare ≤',select('threshold',[0.01,0.001,0.0001],prob)),
      field('Scope',select('scope',scopes,label)),field('Currency',select('currency',[])),
      button('reset','Reset','','Clear this board only · click twice')),
      el('div',{class:'row note'},el('span',{'data-attribution':true}),el('span',null,'Session · ',el('span',{'data-session':true}))),
      dwellControls(),el('div',{'data-view':true}),controls(),
      el('div',{class:'foot'},note('100% model · history does not change future odds.'),note('Local reports only · explicit pairs, not independently verified settlements.')));
    panel=el('section',{class:'panel',role:'region','aria-label':'Plinko retrospective tracker'},head,
      el('div',{role:'progressbar','aria-label':'50-drop sample','aria-valuemin':0,'aria-valuemax':50},el('div',{'data-progress':true})),
      stops.bar,
      el('div',{'data-warning':true,role:'status'}),el('div',{'data-message':true,role:'status'}),nav,body);
    root.append(el('style',{text:CSS}),panel);
    q('[data-close]').setAttribute('aria-label','Close tracker and keep history');
    for (const type of ['keydown','keyup','keypress','pointerdown','mousedown','click','dblclick','wheel']) on(panel,type,e=>e.stopPropagation());
    on(panel,'click',click); on(panel,'change',change);
    on(panel,'input',disarm);
    on(panel,'keydown',e=>{
      if (e.key==='Enter' && !e.isComposing && e.target.matches('[data-dwell-band],[data-dwell-age]')) {
        e.preventDefault(); inspectDwell(false);
      }
    });
    on(panel,'keydown',e=>{if(e.key==='Escape'){disarm();expanded=false;q('[data-body]').scrollTop=0;render();q('[data-expand]').focus();}});
    on(head, 'pointerdown', e => {
      if (e.button != null && e.button !== 0) return;
      const t = e.target;
      if (t && t.closest && t.closest('button,select,input,a,textarea')) return;
      const rect = panel.getBoundingClientRect();
      panel.style.left = rect.left + 'px';
      panel.style.top = rect.top + 'px';
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      drag = { id: e.pointerId, dx: e.clientX - rect.left, dy: e.clientY - rect.top };
      if (head.setPointerCapture && e.pointerId != null) {
        try { head.setPointerCapture(e.pointerId); } catch (_) {}
      }
      panel.classList.add('dragging');
      e.preventDefault();
      e.stopPropagation();
    });
    on(window, 'pointermove', e => {
      if (!drag) return;
      if (drag.id != null && e.pointerId != null && e.pointerId !== drag.id) return;
      const pos = clampPos(e.clientX - drag.dx, e.clientY - drag.dy);
      panel.style.left = pos[0] + 'px';
      panel.style.top = pos[1] + 'px';
    });
    const endDrag = e => {
      if (!drag) return;
      if (drag.id != null && e.pointerId != null && e.pointerId !== drag.id) return;
      const id = drag.id;
      drag = null;
      panel.classList.remove('dragging');
      if (head.releasePointerCapture && id != null) {
        try { head.releasePointerCapture(id); } catch (_) {}
      }
    };
    on(window, 'pointerup', endDrag);
    on(window, 'pointercancel', endDrag);
    on(window, 'resize', keepInView);
    const size = new ResizeObserver(keepInView);
    size.observe(panel);
    cleanup.push(() => size.disconnect());

    // Same-document navigation can leave the hooks alive across games. Observe
    // committed history changes in Chromium without replacing the site's router.
    const checkRoute = () => { if (!isPlinkoPage()) destroy(); };
    on(window, 'pagehide', destroy);
    if (window.navigation) {
      on(window.navigation, 'currententrychange', checkRoute);
    } else {
      on(window, 'popstate', checkRoute);
      const timer = setInterval(checkRoute, 500);
      cleanup.push(() => clearInterval(timer));
    }
    document.documentElement.append(host);
    observe(); render();
    const poll=setInterval(healthLine,2000);
    cleanup.push(()=>clearInterval(poll));
    on(document,'visibilitychange',()=>{if(document.hidden) store.flush?.();});
  }
  function destroy() {
    if (destroyed) return;
    destroyed=true; disarm(); cancelAnimationFrame(frame);
    models.hide();
    stopObserving?.(); store.flush?.();
    for(const off of cleanup) off();
    host?.remove();
    if(window.__duelPlinkoOverlay===handle) delete window.__duelPlinkoOverlay;
  }
  const handle=Object.freeze({status,destroy,reconnect});
  try {install();window.__duelPlinkoOverlay=handle;}
  catch (error) {destroy();throw error;}
})();
