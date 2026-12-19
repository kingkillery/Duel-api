// Both dashboard generations use this view and the same fixed study evaluator.
const plinkoModelView = (() => {
  'use strict';
  const names = ['Independent','Learned mix','Recent mix','Persistence','Reversal'];
  const colors = ['#c3d3eb','#68dfcd','#fbc677','#c4a0ff','#ff94aa'];
  const dash = ['6 4','none','10 4','3 3','none'];
  const labels = ['1009×','131×','26×','9×','4×','2×','0.2×'];
  const p = Array(7).fill(0);
  plinkoMath.board(16,'high').probabilities.forEach((v,s)=>{ p[Math.min(s,16-s,6)] += v; });
  const css = `
  [data-model-view]{color:#e8eff9;font:14px/1.5 system-ui;font-variant-numeric:tabular-nums;min-width:0}
  [data-model-view] .mv-block{border:1px solid #31465d;border-radius:12px;padding:14px;background:#101f31;margin:10px 0}
  [data-model-view] .mv-row{display:flex;gap:6px 16px;align-items:center;flex-wrap:wrap}
  [data-model-view] .mv-head{font-size:16px;font-weight:650;color:#f1f5fa}
  [data-model-view] .mv-note{color:#b4c5db;font-size:13px;margin:5px 0 10px;white-space:normal}
  [data-model-view] .mv-scroll{overflow-x:auto;max-width:100%}
  [data-model-view] .mv-scroll:focus-visible{outline:2px solid #6fe4d4;outline-offset:-2px}
  [data-model-view] table{width:100%;border-collapse:collapse;font:inherit;font-size:13px;white-space:nowrap}
  [data-model-view] :is(th,td){padding:7px 5px;border-bottom:1px solid #2c4056;text-align:right;position:static;background:none;color:inherit}
  [data-model-view] th{color:#b7c9df;font-size:12px}
  [data-model-view] :is(td,th):first-child{text-align:left}
  [data-model-view] svg{display:block;width:100%;min-width:420px;height:auto;max-height:none;margin-top:8px}
  [data-model-view] .mv-label{font-size:12px;font-weight:650}
  [data-model-view] progress{width:100%;height:9px;accent-color:#68dfcd;margin-top:6px}
  [data-model-view] [data-model-verdict]{color:#68dfcd;font-weight:650}
  `;
  function el(tag, attrs, ...children) {
    const svg = ['svg','text','polyline','path','title'].includes(tag);
    const e = svg ? document.createElementNS('http://www.w3.org/2000/svg',tag) : document.createElement(tag);
    for (const [k,v] of Object.entries(attrs)) e.setAttribute(k,String(v));
    e.append(...children);
    return e;
  }
  const box = (cls,...kids) => el('div',{class:'mv-'+cls},...kids);
  const scroll = (label,node) => el('div',{class:'mv-scroll',tabindex:0,role:'region','aria-label':label},node);
  const series = i=>el('span',{class:'mv-label',style:'color:'+colors[i]},names[i]);
  const count = n=>n.toLocaleString('en-US');
  function table(label,headers,rows) {
    const row = (tag,cells)=>el('tr',{},...cells.map(v=>el(tag,{},v)));
    return scroll(label,el('table',{},el('thead',{},row('th',headers)),el('tbody',{},...rows.map(r=>row('td',r)))));
  }
  function plot(rows,example) {
    const label = example ? 'Hypothetical probability outside 0.2× by low count in previous 50' :
      'Cumulative log gain vs independent odds, by number of observed rolls';
    const svg = el('svg',{role:'img','aria-label':label,viewBox:'0 0 640 220',
      [example?'data-model-scenario':'data-model-fit']:''},el('title',{},label));
    const limit = rows.at(-1)[0] || 1;
    const values = rows.flatMap(r=>r.slice(1));
    const lo = example ? 0 : Math.min(-1,Math.floor(Math.min(...values)));
    const hi = example ? 45 : Math.max(1,Math.ceil(Math.max(...values)));
    const x = i=>76+536*i/limit, y = v=>184-166*(v-lo)/(hi-lo);
    const tick = (tx,ty,anchor,value)=>el('text',{x:tx,y:ty,'text-anchor':anchor,fill:'#b6c9e0','font-size':14},value);
    for (let i=0; i<=5; i++) {
      const v=lo+(hi-lo)*i/5;
      svg.append(el('path',{d:`M76 ${y(v)}H612`,stroke:'#31465d'}),
        tick(66,y(v)+5,'end',v.toFixed(hi-lo>100?0:1)+(example?'%':'')));
    }
    for (const k of new Set(Array.from({length:6},(_,i)=>Math.round(i*limit/5))))
      svg.append(tick(x(k),208,'middle',count(k)));
    if (rows.length===1) svg.append(tick(345,93,'middle','Waiting for new observations'));
    else for (let i=0;i<5;i++) {
      const points = rows.map(r=>x(r[0])+','+y(r[i+1])).join(' ');
      svg.append(el('polyline',{points,fill:'none',stroke:colors[i],'stroke-width':2.6,'stroke-dasharray':dash[i]},
        el('title',{},names[i]+' · '+rows.at(-1)[i+1].toFixed(3)+(example?'%':''))));
    }
    return scroll(label,svg);
  }
  function verdict(r) {
    if (r.n < 30000) return 'Collecting · '+count(30000-r.n)+' remaining';
    const [a,b]=[0,1,2,3,4].sort((i,j)=>r.gain[j]-r.gain[i]);
    const result=r.gain[a]-r.gain[b]>=Math.log(80)?'Best fit among five · '+names[a]:'Inconclusive · insufficient separation';
    return result+(r.breaks?' · interrupted sample':'');
  }
  function render(r) {
    const scenarios=Array.from({length:51},(_,k)=>{
      const shift=(k/50-p[6])/4;
      return [k,...[p[6],(200*p[6]+750+k)/1200,(200*p[6]+k)/250,p[6]+shift,p[6]-shift].map(q=>100*(1-q))];
    });
    return el('div',{'data-model-view':''},el('style',{},css),
      box('row',el('strong',{'data-model-n':r.n},count(r.n)+' / 30,000'),
        el('span',{'data-model-verdict':''},verdict(r)),count(r.breaks)+' detected breaks'),
      el('progress',{max:30000,value:r.n,'aria-label':'Observed rolls'}),
      box('block',box('head','Observed fit'),
        box('note','Log gain vs independent odds by observed roll. Above zero fits better. Points every 250 rolls and at the latest result.'),
        box('row',...names.map((_,i)=>series(i))),plot(r.trace,false),
        table('Scores',['Model','Mean log loss ↓','Log gain ↑'],names.map((_,i)=>[series(i),
          r.n?r.loss[i].toFixed(6):'—',r.n?(r.gain[i]>=0?'+':'')+r.gain[i].toFixed(3):'—'])),
        box('note','Each next payout group is scored from prior rolls only. At 30,000 the top model must beat every rival by ln(80) ≈ 4.382 nats, or the comparison is inconclusive.')),
      box('block',box('head','How the five models differ'),
        box('note','Hypothetical, not observed. Chance of the next result outside 0.2× vs number of 0.2× results in the previous 50. Assume 750 lows in the 950 rolls before those 50.'),
        box('row',...names.map((_,i)=>series(i))),plot(scenarios,true),
        box('note','Independent stays at '+(100*(1-p[6])).toFixed(2)+'%. Learned uses the whole segment; Recent uses up to 50. Both use 200 baseline rolls of smoothing. Persistence and Reversal carry forward or reverse ¼ of the last 50 low-rate deviation.')),
      box('block',box('head','Observed vs independent odds'),
        table('Frequencies',['Bucket','Baseline','Expected','Observed'],labels.map((name,j)=>[name,
          (p[j]*100).toFixed(4)+'%',(p[j]*r.n).toFixed(2),count(r.counts[j])])),
        box('note','Approximate labels for the seven slot groups, not verified payouts.')),
      box('block',box('head','After a poor local window'),
        box('note','Prior 50 raw tail only (1%, 0.1%, 0.01%), not the combined dashboard indicator. Overlapping samples are not independent.'),
        table('Local groups',['Band','Eligible','Next outside 0.2×','Rate'],r.signals.map(([n,h],i)=>[
          ['Normal','Watch','Rare','Extreme'][i],count(n),count(h),n?(100*h/n).toFixed(2)+'%':'—']))),
      box('note','First 30,000 newly observed 16 High results. Gaps reset model memory. Missing results, board attribution or display order can affect fit. No evidence of a betting edge or a guaranteed recovery.'));
  }
  return Object.freeze({render,verdict});
})();
