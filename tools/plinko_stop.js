// Manual stop reminder only. No wagers, game controls, or study writes.
const plinkoStop = (() => {
  'use strict';
  const defaults = {watch:true, limit:10, rare:true};
  const storageKey = 'duel_plinko_stop_v1';
  const rank = {watch:1,rare:2,extreme:3};
  function settings(value) {
    if (!Number.isInteger(value?.limit) || value.limit < 0 || value.limit > 10000 ||
        typeof value.watch !== 'boolean' || typeof value.rare !== 'boolean')
      throw new RangeError('Use a whole number from 0 to 10,000.');
    return {watch:value.watch,limit:value.limit,rare:value.rare};
  }
  function create(options = defaults) {
    let rules = settings(options), alert = null;
    const boards = new Map();
    function reset(key) {
      if (key === undefined) boards.clear();
      else boards.delete(key);
    }
    function configure(value) { rules = settings(value); reset(); }
    function step(key, level) {
      const prev = boards.get(key);
      const count = level === 'watch' ? (prev?.count ?? 0)+1 : 0;
      boards.set(key,{count,level});
      // Trigger on crossing, not on every repaint or roll in an acknowledged run.
      const crossed = level === 'watch' && rules.watch && count === rules.limit+1;
      const urgent = (level === 'rare' || level === 'extreme') && rules.rare &&
        rank[level] > (rank[prev?.level] || 0);
      if ((crossed || urgent) && (!alert || rank[level] > rank[alert.level]))
        alert = {key,level,count};
    }
    const state = key => ({count:boards.get(key)?.count ?? 0,alert:alert && {...alert}});
    return {reset,configure,step,state,ack:()=>{alert=null;}};
  }

  function component(legacy = false) {
    let rules = defaults, key = '', notice = '';
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw !== null) rules = settings(JSON.parse(raw));
    } catch { notice = 'Using defaults · settings unavailable'; }
    const engine = create(rules);
    function el(tag, name, text) {
      const node = document.createElement(tag);
      node.setAttribute('data-stop-'+name,'');
      if (tag === 'button') node.type = 'button';
      if (text) node.textContent = text;
      return node;
    }
    const bar = el('div','bar');
    const style = el('style','style',`
      [data-stop-bar]{font:12px/1.35 system-ui;color:#c7d9e9;background:#14202b;flex:none;pointer-events:auto;min-width:0}
      [data-stop-bar] [hidden]{display:none!important}
      [data-stop-row],[data-stop-alert]{display:flex;align-items:center;justify-content:space-between;gap:5px;padding:4px 10px;flex-wrap:wrap}
      [data-stop-alert]{background:#701c32;color:#fff;font-weight:700;border:1px solid #ff8097;padding:8px 10px;font-size:14px}
      [data-stop-alert] span{flex:1;min-width:130px}
      [data-stop-bar] button{font:600 12px system-ui;background:#203748;color:#d5f7ff;cursor:pointer;border:1px solid #53718b;border-radius:5px;width:auto;min-height:24px;height:auto;padding:3px 8px}
      [data-stop-bar] button:focus-visible{outline:2px solid #7ce5d7}
      [data-stop-editor]{display:flex;flex-wrap:wrap;align-items:center;gap:7px 12px;padding:5px 10px 10px;max-height:28vh;overflow:auto}
      [data-stop-editor] label{display:flex;align-items:center;gap:4px;color:#deebfa;text-transform:none;font:13px system-ui;letter-spacing:0}
      [data-stop-editor] input[type=checkbox]{width:16px;height:16px;min-height:0;accent-color:#68dfcd;margin:0}
      [data-stop-editor] input[type=number]{width:72px;min-height:24px;padding:3px;color:#fff;background:#0e1b29;border:1px solid #65839b;border-radius:4px;font:13px system-ui}
      [data-stop-note]{width:100%;color:#c6d4e2}
    `);
    const alert = el('div','alert'), reason = el('span','reason'), ack = el('button','ack','Acknowledge');
    alert.hidden = true;
    reason.setAttribute('role','alert');
    alert.append(reason,ack);
    const row = el('div','row'), summary = el('span','count'), toggle = el('button','rules','Stop rules');
    row.append(summary,toggle);
    const editor = el('div','editor'), save = el('button','save','Save rules');
    const watch = el('input','watch'), rare = el('input','rare'), limit = el('input','limit');
    watch.type = rare.type = 'checkbox';
    limit.type = 'number'; limit.min = '0'; limit.max = '10000'; limit.step = '1';
    limit.setAttribute('aria-label','Consecutive Watch rolls to exceed');
    const first = el('label','watch-label'), second = el('label','rare-label');
    first.append(watch,'Watch longer than'); second.append(rare,'Rare or Extreme immediately');
    const note = el('div','note', (legacy ? 'Uses the legacy tracker’s displayed signal. ' : 'Uses the combined 50-drop signal. ')+
      'Manual stop only. Saving restarts counts, not the study.');
    const error = el('span','error'); error.setAttribute('role','status');
    editor.append(first,limit,'rolls',second,save,error,note);
    editor.hidden = true;
    toggle.setAttribute('aria-expanded','false');
    bar.append(style,alert,row,editor);
    const setText = (node,text)=>{ if (node.textContent !== text) node.textContent=text; };
    function render(active = key) {
      key = active;
      const s = engine.state(key), a = s.alert;
      const watchText = rules.watch ? 'Watch '+s.count+' / '+(rules.limit+1) : '';
      const rareText = rules.rare ? 'Rare+' : '';
      setText(summary,notice || [watchText,rareText].filter(Boolean).join(' · ') || 'Stop alerts off');
      if (a) {
        const why = a.level === 'watch' ? a.count+' consecutive Watch rolls' : a.level.toUpperCase();
        setText(reason,'STOP · '+a.key.replace(':',' ')+' · '+why+'. Stop manually.');
      }
      if (alert.hidden === !!a) alert.hidden = !a;
    }
    function edit(open) {
      editor.hidden = !open;
      toggle.setAttribute('aria-expanded',String(open));
      if (open) {
        watch.checked=rules.watch; rare.checked=rules.rare; limit.value=String(rules.limit);
        error.textContent='';
      }
    }
    function apply() {
      const value = {watch:watch.checked,rare:rare.checked,limit:limit.valueAsNumber};
      try { engine.configure(value); }
      catch { error.textContent='Enter a whole number from 0 to 10,000.'; limit.focus(); return; }
      rules = value; notice = '';
      try { localStorage.setItem(storageKey,JSON.stringify(rules)); }
      catch { notice='Settings in memory only'; }
      edit(false); render(); toggle.focus({preventScroll:true});
    }
    toggle.addEventListener('click',()=>edit(editor.hidden));
    save.addEventListener('click',apply);
    ack.addEventListener('click',()=>{engine.ack(); render(); toggle.focus({preventScroll:true});});
    bar.addEventListener('keydown',e=>{
      if (e.key==='Escape') { edit(false); toggle.focus({preventScroll:true}); }
      if (e.key==='Enter' && e.target===limit) { e.preventDefault(); apply(); }
    });
    for (const type of ['click','pointerdown','mousedown','input','change','keydown','keyup','keypress'])
      bar.addEventListener(type,e=>e.stopPropagation());
    render();
    return {bar,render,step:engine.step,reset:engine.reset};
  }

  function mountLegacy() {
    const host = document.getElementById('duel-plinko-tracker-host');
    const root = host?.shadowRoot;
    const header = root?.querySelector('section > header');
    const tracker = window.__duelPlinkoOverlay;
    if (!header || !tracker || typeof tracker.status !== 'function') return {mounted:false};
    if (root.querySelector('[data-stop-bar]')) return {mounted:true};
    function sample() {
      const s = tracker.status();
      if (s?.installed !== true || (s.version ?? 1)!==1 || !Number.isInteger(s.rows) ||
          s.rows<8 || s.rows>16 || !['low','medium','high'].includes(s.risk) ||
          !Number.isSafeInteger(s.drops) || s.drops<0) return null;
      return {key:s.rows+':'+s.risk,n:s.drops,threshold:s.threshold,
        level:['watch','rare','extreme','normal'].includes(s.level)?s.level:'insufficient_data'};
    }
    let prev = sample();
    if (!prev) return {mounted:false};
    const ui = component(true);
    header.after(ui.bar);
    ui.render(prev.key);
    // Ignore edits within the rule bar and models dialog. Never infer levels
    // for skipped counters, including batches rendered in one paint.
    function scan() {
      if (!host.isConnected || !ui.bar.isConnected || window.__duelPlinkoOverlay!==tracker || !isPlinkoPage()) {
        detach(); return;
      }
      let cur;
      try { cur = sample(); } catch { cur = null; }
      if (!cur || !prev || cur.key!==prev.key || cur.threshold!==prev.threshold || cur.n<prev.n) {
        ui.reset();
      } else if (cur.n>prev.n) {
        if (cur.n!==prev.n+1) ui.reset();
        ui.step(cur.key,cur.level);
      }
      prev=cur; ui.render(cur?.key ?? '');
    }
    const observer = new MutationObserver(records=>{
      if (records.some(r=>!ui.bar.contains(r.target))) scan();
    });
    function detach() {
      observer.disconnect(); clearInterval(timer); ui.bar.remove();
      window.removeEventListener('pagehide',detach);
    }
    observer.observe(root,{subtree:true,childList:true,characterData:true});
    const timer=setInterval(scan,750);
    window.addEventListener('pagehide',detach);
    return {mounted:true};
  }
  return Object.freeze({create,component,mountLegacy});
})();
