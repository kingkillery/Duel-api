// Shared, separately armed 16 High study. The legacy DOM logger owns the file
// on v1. Only explicit Start/Resume enables the accepted-event writer on v2.
const plinkoModelPanel = (() => {
  'use strict';
  const KEY = 'duel_plinko_streak_v1';
  const LIMIT = 30000;
  function snapshot() {
    const raw = localStorage.getItem(KEY);
    const data = raw === null ? {v:1,slots:[],last:null} : JSON.parse(raw);
    const study = data.study;
    if (data.v !== 1 || !Array.isArray(data.slots) || data.slots.length > 100000 ||
        data.slots.some(x=>!Number.isInteger(x) || x < -1 || x > 16) ||
        (data.last !== null && (!Number.isSafeInteger(data.last) || data.last < 1)) ||
        (study !== undefined && (study?.v !== 1 || typeof study.log !== 'string' ||
          study.log.length > LIMIT || /[^A-Qa-q]/.test(study.log)))) throw new Error('Invalid study');
    const allowed = ['v','slots','last','clockLog','lastTs','study'];
    const count = data.slots.reduce((n,slot)=>n+Number(slot!==-1),0);
    if (count>50000 || Object.keys(data).some(k=>!allowed.includes(k)) ||
        (study && Object.keys(study).some(k=>k!=='v' && k!=='log')) ||
        (data.lastTs != null && (!Number.isSafeInteger(data.lastTs) || data.lastTs<0)))
      throw new Error('Invalid study metadata');
    if (data.clockLog !== undefined) {
      plinkoDwell.validate(data.clockLog,count);
      if (data.clockLog && !data.clockLog.startsWith(plinkoDwell.stamp(null)))
        throw new Error('Invalid study clock');
    }
    return {raw,data,log:study?.log ?? ''};
  }
  function node(tag,attribute,text,style) {
    const e = document.createElement(tag);
    e.setAttribute('data-model-'+attribute,'');
    if (text) e.textContent = text;
    if (style) e.style.cssText = style;
    if (tag === 'button') e.type='button';
    return e;
  }
  function create() {
    let active = false, boundary = true, initial, lastLog = null, error = '', visible = false;
    let timer, panel, chart, status, start, stop;
    function fail() {
      active = false;
      error = 'Study paused · storage unavailable, corrupted or changed by another tab. Saved results were not replaced.';
    }
    function save(log) {
      if (localStorage.getItem(KEY) !== initial.raw) throw new Error('Another writer');
      initial.data.study = {v:1,log};
      const next = JSON.stringify(initial.data);
      localStorage.setItem(KEY,next);
      initial.raw = next;
      initial.log = log;
      if (log.length >= LIMIT) active = false;
    }
    function refresh() {
      if (!visible) return;
      try {
        if (active && localStorage.getItem(KEY) !== initial.raw) fail();
        const log = active ? initial.log : snapshot().log;
        if (log !== lastLog) {
          const view = plinkoModelView.render(plinkoModels.evaluate(log));
          const previous = [...chart.querySelectorAll('.mv-scroll')];
          const focused = previous.findIndex(e=>e.matches(':focus'));
          const offsets = previous.map(e=>e.scrollLeft);
          chart.replaceChildren(view);
          view.querySelectorAll('.mv-scroll').forEach((e,i)=>{
            if (offsets[i]) e.scrollLeft = offsets[i];
            if (i === focused) e.focus({preventScroll:true});
          });
          lastLog = log;
        }
        start.disabled = active || log.length >= LIMIT;
        stop.disabled = !active;
      } catch {
        fail(); start.disabled = false; stop.disabled = true;
        chart.replaceChildren(); lastLog = null;
      }
      status.textContent = error || (lastLog?.length === LIMIT ? 'Complete · sample frozen' :
        active ? 'Recording new 16 High outcomes' : 'Paused · start or resume to record new 16 High outcomes');
    }
    function arm() {
      if (active) return;
      try {
        if (window.__duelPlinkoStreak?.status?.().running) throw new Error('Legacy writer active');
        initial = snapshot();
        if (initial.log.length === LIMIT) return;
        if (!initial.data.study) save('');
        active = true; boundary = true; error = '';
      } catch { fail(); }
      refresh();
    }
    function pause() { active = false; boundary = true; refresh(); }
    function accept(slot) {
      if (!active) return;
      try {
        save(initial.log + String.fromCharCode((boundary?97:65)+slot));
        boundary = false;
      } catch { fail(); }
    }
    function show() {
      if (!panel) {
        panel = node('div','panel');
        const row = node('div','tools',null,'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:10px 0');
        start = node('button','start','Start / resume study');
        stop = node('button','stop','Pause study');
        status = node('span','status');
        row.append(start,stop,status);
        chart = node('div','chart');
        panel.append(node('strong','title','16 High · model comparison'),row,
          node('div','notice','Only 16 High results count. This study is separate from board resets, imports and tracker deletion. Resume after reload.','font-size:12px;color:#b4c5db;margin-bottom:10px'),chart);
      }
      if (!visible) { visible = true; refresh(); timer = setInterval(refresh,1500); }
      return panel;
    }
    function hide() {
      if (visible) { visible = false; clearInterval(timer); }
    }
    return {accept,arm,pause,show,hide,break:()=>{boundary=true;}};
  }

  // Augment the existing tracker in place; never replace its private history,
  // game hooks, controls, observer or handle. Only our own button/dialog change.
  function mountLegacy() {
    const host = document.getElementById('duel-plinko-tracker-host');
    const root = host?.shadowRoot;
    const logger = window.__duelPlinkoStreak;
    const overlay = window.__duelPlinkoOverlay;
    const state = overlay?.status?.();
    const header = root?.querySelector('section > header > div:first-child > div:last-child');
    if (!header || !logger?.__duelStreakOwn || !logger.status().running ||
        state?.rows !== 16 || state.risk !== 'high' || (state.version ?? 1) !== 1 ||
        !snapshot().data.study) return {mounted:false};
    if (header.querySelector('[data-model-open]')) return {mounted:true};
    const buttonStyle = 'width:auto;min-width:52px;height:25px;display:inline-flex;align-items:center;justify-content:center;border:1px solid #4b887f;border-radius:6px;padding:3px 7px;background:#173b40;color:#97f2de;font:600 12px system-ui;cursor:pointer';
    const open = node('button','open','Models',buttonStyle);
    open.setAttribute('aria-expanded','false');
    const dialog = node('div','dialog',null,'position:fixed;top:4vh;left:50%;transform:translateX(-50%);width:min(860px,96vw);max-height:92vh;box-sizing:border-box;overflow:auto;overscroll-behavior:contain;padding:0 14px 12px;border-radius:14px;border:1px solid #35536c;background:#0c1928;color:#ecf5ff;box-shadow:0 16px 64px #0009;z-index:2147483647;pointer-events:auto;font:14px system-ui');
    dialog.setAttribute('role','dialog');
    dialog.setAttribute('aria-label','16 High model comparison');
    const top = node('div','bar',null,'display:flex;position:sticky;top:0;background:#0c1928;align-items:center;justify-content:space-between;padding:12px 0;gap:8px;z-index:2');
    const close = node('button','close','Close',buttonStyle);
    const title = node('strong','title','16 High · model comparison');
    const status = node('div','status',null,'color:#ffcf87;margin:4px 0');
    const chart = node('div','chart');
    top.append(title,close);
    dialog.append(top,status,chart);
    let last = null, timer;
    function refresh() {
      if (!host.isConnected || !isPlinkoPage() || window.__duelPlinkoOverlay !== overlay) {
        hide(false); open.remove(); return;
      }
      try {
        const current = window.__duelPlinkoStreak?.status?.();
        const data = snapshot().data;
        if (!data.study) { chart.replaceChildren(); last=null; status.textContent='No saved study'; return; }
        const log = data.study.log;
        status.textContent = log.length===LIMIT ? 'Complete · sample frozen' :
          current?.running && !current.paused && current.saved ? '' : 'Collection interrupted · showing saved results only';
        if (log !== last) {
          const view = plinkoModelView.render(plinkoModels.evaluate(log));
          const offsets = [...chart.querySelectorAll('.mv-scroll')].map(e=>e.scrollLeft);
          const focused = [...chart.querySelectorAll('.mv-scroll')].findIndex(e=>e.matches(':focus'));
          chart.replaceChildren(view);
          view.querySelectorAll('.mv-scroll').forEach((e,i)=>{
            if (offsets[i]) e.scrollLeft=offsets[i];
            if (i===focused) e.focus({preventScroll:true});
          });
          last = log;
        }
      } catch { status.textContent='Study unavailable · check local storage'; }
    }
    function hide(focus=true) {
      clearInterval(timer); dialog.remove(); open.setAttribute('aria-expanded','false');
      if (focus) open.focus({preventScroll:true});
    }
    open.addEventListener('pointerdown',e=>e.stopPropagation());
    open.addEventListener('click',e=>{
      e.stopPropagation();
      if (dialog.isConnected) { hide(); return; }
      root.append(dialog); open.setAttribute('aria-expanded','true');
      timer = setInterval(refresh,1500); refresh(); close.focus({preventScroll:true});
    });
    close.addEventListener('click',()=>hide());
    dialog.addEventListener('keydown',e=>{ if (e.key==='Escape') { e.stopPropagation(); hide(); } });
    header.prepend(open);
    return {mounted:true};
  }
  return Object.freeze({create,mountLegacy});
})();
