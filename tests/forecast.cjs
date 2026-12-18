// Offline, deterministic checks with a synthetic warehouse network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const context = {window:{}};
function load(file) { vm.runInNewContext(fs.readFileSync('web/assets/'+file+'.js','utf8'), context); }
load('boot');
const snapshot = JSON.parse(fs.readFileSync('examples/snapshot.example.json','utf8'));
snapshot.config.warehouses[0].timezone='America/Los_Angeles';
const D = context.window.PanguBoot.fromState(snapshot);
assert.equal(D.meta.localToday,'2026-12-15');
const groups = ['a','b','c','d'];
const sku = 'test-item', cat = 'test-category';
const order = {no:'test-order',status:1,group:'b',qty:20,expected:'2026-12-19',lines:[{sku,qty:20}]};
const day = d => '2026-12-'+String(d).padStart(2,'0');
const period = {categoryId:cat,start:day(17),end:day(18),name:'event',factor:0.5};
const stock = {a:{avail:12}};
const data = context.window.PANGU_DATA = {
  meta:{today:day(16),localToday:day(15)},groups:groups.map(key=>({key})),
  leadTime:groups.map(group=>({group,prep:1,sea:0,port2pick:0,pick2shelf:0})),
  stopped:['d'], targets:[{group:'a'},{group:'b'}],
  skus:[{sku,categoryId:cat,stock,pack:1},{sku:'other',categoryId:cat,stock:{}}],
  inbound:[order],outbound:[],seasonFactors:[]
};
for(let i=1;i<=14;i++) {
  // Before common availability all orders went to b. Afterward a has no
  // direct sales for this SKU, but ships its sibling and takes redirected sales.
  const mix = i<9 ? [0,10,0,0] : [0,4,4,2];
  groups.forEach((g,j)=>{ if (mix[j]) data.outbound.push([day(i),g,sku,mix[j]]); });
  if(i>=9) data.outbound.push([day(i),'a','other',10]);
}
data.outbound.push([day(15),'c',sku,999]);
load('engine');
const E=context.window.PanguEngine;
const state={params:{...D.defaults, demandWindow:12, trendWindow:3, split0:0.6, split1:0.4, coverage:3, pad:0},
  manual:{},overrides:{},rules:{starts:[{categoryId:cat,start:day(9)}],periods:[period]}};
const close = (x,y) => assert(Math.abs(x-y)<1e-8, x+' vs '+y);
assert.equal(E.COMPLETE,day(14));
const w=E.weights(state,sku);
assert(w.pooled);
[0.56,0.24,0.20,0].forEach((share,i)=>close(w.weights[groups[i]],share));
const all = E.dailyAvgAll(state,sku);
assert(all.short);
assert.equal(all.trend,1);
assert.equal(all.forecast,10);
const project=E.timelineAll(state,sku,5);
assert.deepEqual(Array.from(project.series,x=>x.demand),[10,5,5,10,10,10]);
assert.deepEqual(Array.from(project.series,x=>x.qty),[2,0,0,10,0,0]);
assert.equal(project.first,day(17));
assert.equal(project.gapBefore,8);
assert.equal(E.recommendAll(state,sku).target,30);
assert.equal(E.recommendAll(state,sku).suggest,8);
close(groups.reduce((n,g)=>n+E.dailyAvg(state,sku,g).forecast,0),10);
assert.equal(groups.reduce((n,g)=>n+E.recommend(state,sku,g).suggest,0),8);
for(let suggest=0;suggest<=150;suggest++) {
  const rows=E.allocate(state,{sku,suggest,weights:w}).rows;
  assert.equal(rows.reduce((n,r)=>n+r.suggest,0),suggest);
  assert.equal(rows.at(-1).suggest,0);
}
state.rules.periods.push({...period,categoryId:'',factor:1.25,start:day(16)});
const avg=E.dailyAvgAll(state,sku);
assert.equal(avg.forecast,12.5);
assert.equal(E.demand(avg,day(17)),5);
assert.equal(E.demand(avg,day(19)),10);
state.rules.periods=[];
state.rules.starts=[];
const ordinary=E.weights(state,sku);
assert(!ordinary.pooled);
close(ordinary.weights.a,0.06);
state.rules.periods.push({...period,start:day(1),end:day(12),factor:2});
assert.equal(E.dailyAvgAll(state,sku).forecast,5);
data.seasonFactors.push({categoryId:cat,month:12,factor:1.2});
close(E.dailyAvgAll(state,sku).forecast,5);
state.manual['ALL|'+sku]=20;
close(E.dailyAvgAll(state,sku).forecast,24);
close(E.demand(E.dailyAvgAll(state,sku),'2027-01-01'),20);
console.log('Forecast: availability, US baseline, calendar, rollover, stock, allocation passed');

// The category curve already includes trend. It must not be multiplied twice.
data.seasonFactors=[];
state.manual={};
const activeEvent = {...period,start:day(13),end:day(18),factor:.8};
state.rules.periods=[activeEvent];
data.model={local:day(15),categories:[{categoryId:cat,trainedThrough:day(12),trend:1.2,
  curve:[1.4,1.1,1,1.3],event:activeEvent,actual:20,expected:20,priorVolume:140,effective:.825}]};
load('engine');
const P=context.window.PanguEngine;
const fit=P.dailyAvgAll(state,sku);
close(fit.forecast,10*1.2*.825);
close(P.demand(fit,day(16)),10*1.4*.825);
close(P.demand(fit,day(19)),13);
close(P.recommendAll(state,sku).target,41.9);
close(groups.reduce((n,g)=>n+P.demand(P.dailyAvg(state,sku,g),day(16)),0),10*1.4*.825);
close(P.correction(fit.model,{...activeEvent,factor:.9}),.9125);
close(P.correction(fit.model,{...activeEvent,start:day(14)}),.8);
console.log('Prophet curve, posterior, preview, recovery and warehouse conservation passed');
