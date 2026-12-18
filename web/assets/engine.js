/* Pangu 备货系统 · 全美需求、分仓承接与逐日库存推演 */
(function () {
  var D = window.PANGU_DATA;
  var TODAY = D.meta.today;
  var GROUPS = D.groups.map(function (g) { return g.key; });

  function pad2(n) { return n < 10 ? "0" + n : "" + n; }
  function parseISO(s) { var p = s.split("-"); return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])); }
  function toISO(d) { return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate()); }
  function addDays(iso, n) { var d = parseISO(iso); d.setUTCDate(d.getUTCDate() + n); return toISO(d); }
  function diffDays(a, b) { return Math.round((parseISO(b) - parseISO(a)) / 86400000); }
  function wd(iso) { return parseISO(iso).getUTCDay(); }
  function r1(n) { return Math.round(n * 10) / 10; }
  function r2(n) { return Math.round(n * 100) / 100; }
  function ceilTo(n, step) { if (!step || step <= 0) return Math.ceil(n); return Math.ceil(n / step) * step; }


  /* ---------- 完整周基准（趋势因子） ----------
   * 美国仓按本地日切周；今天往往只跑了半天（后半夜才出库），
   * 所以一切统计都截止到「最近一个已完整结束的周六」。
   */
  function lastSaturday(today) {
    var d = addDays(today, -1);            // 今天不完整，从昨天回溯
    for (var i = 0; i < 8; i++) {
      if (wd(d) === 6) return d;           // 6 = 周六
      d = addDays(d, -1);
    }
    return addDays(today, -1);
  }
  var LOCAL_DAY = D.meta.localToday || TODAY;
  var COMPLETE = addDays(LOCAL_DAY, -1);
  var CUTOFF = lastSaturday(LOCAL_DAY);
  var WEEK1 = { start: addDays(CUTOFF, -6), end: CUTOFF };
  var WEEK2 = { start: addDays(CUTOFF, -13), end: addDays(CUTOFF, -7) };

  /* ---------- 索引 ---------- */
  var SKU = {};
  D.skus.forEach(function (s) { SKU[s.sku] = s; });

  var OUT = {};           // sku|group -> {sum30, byDate, lastSale, total}
  D.outbound.forEach(function (r) {
    var k = r[2] + "|" + r[1];
    var o = OUT[k] || (OUT[k] = { byDate: {}, total: 0, lastSale: null, last30: 0 });
    o.byDate[r[0]] = (o.byDate[r[0]] || 0) + r[3];
    o.total += r[3];
    if (!o.lastSale || r[0] > o.lastSale) o.lastSale = r[0];
  });

  var LT = {};
  D.leadTime.forEach(function (l) { LT[l.group] = Object.assign({}, l, { total: l.prep + l.sea + l.port2pick + l.pick2shelf }); });

  /* 入库单批次：按 sku × group 拆行，带五档与到仓日 */
  var BATCH = {};         // sku|group -> [batch]
  var BATCHES = [];
  D.inbound.forEach(function (o) {
    if (o.status === 5) return;
    var shelved = o.status === 4;
    var lt = LT[o.group];
    var arrive = o.expected || (o.vesselEta ? addDays(o.vesselEta, lt.port2pick + lt.pick2shelf) : "");
    var status, conf;
    if (shelved) { status = "已上架"; conf = "高"; }
    else if (o.vesselEta && o.vesselEta <= TODAY) { status = "已到港未收货"; conf = "中"; }
    else if (o.vesselEtd && o.vesselEtd > TODAY) { status = "已定船待装柜"; conf = "中"; }
    else if (o.vesselEtd && o.vesselEtd <= TODAY) { status = "在途"; conf = "中"; }
    else if (o.vessel) { status = "已定船待装柜"; conf = "低"; }
    else { status = "已定船待装柜"; conf = "低"; }
    var b = {
      no: o.no, wh: o.wh, group: o.group, status: status, conf: conf, shelved: shelved,
      expected: o.expected, arrive: arrive, portEta: o.portEta || o.vesselEta,
      vessel: o.vessel, container: o.container, remark: o.remark, pod: o.pod || "",
      etaSource: o.vesselEta ? o.vesselSrc : (o.expected ? "入库单预计到仓" : "无"),
      purchaseQty: o.purchaseQty, totalQty: o.qty
    };
    BATCHES.push(b);
    o.lines.forEach(function (l) {
      var remaining = o.status === 2 ? l.qty - l.received : l.qty;
      if (remaining <= 0) return;
      var k = l.sku + "|" + o.group;
      var arr = BATCH[k] || (BATCH[k] = []);
      arr.push(Object.assign({}, b, { qty: remaining, sku: l.sku }));
    });
  });
  Object.keys(BATCH).forEach(function (k) {
    BATCH[k].sort(function (a, b) { return (a.arrive || "9999") < (b.arrive || "9999") ? -1 : 1; });
  });

  // Inventory history is incomplete. Only explicit category dates limit share samples.
  function since(state, category) {
    var row = (state.rules || D.forecast).starts.find(function (v) { return v.categoryId === category; });
    return row ? row.start : "";
  }

  function dailyAvg(state, sku, group) {
    var all = dailyAvgAll(state, sku);
    if (!all.ok) return all;
    var share = weights(state, sku).weights[group];
    return Object.assign({}, all, { base: all.base * share, normal: all.normal * share,
      forecast: all.forecast * share, share: share });
  }

  var fitted = new Map((D.model?.categories || []).map(function (m) { return [m.categoryId,m]; }));

  function periodAt(rules,category,date) {
    var common = null;
    for (var p of rules.periods) {
      if (date < p.start || date > p.end) continue;
      if (p.categoryId === category) return p;
      if (!p.categoryId) common = p;
    }
    return common;
  }

  function correction(model,period) {
    if (!model || !model.expected) return period ? period.factor : 1;
    var event = model.event;
    if (!period) return event ? 1 : model.effective;
    if (!event || event.categoryId !== period.categoryId || event.start !== period.start || event.end !== period.end) return period.factor;
    if (period.factor === event.factor) return model.effective;
    // Preview a new prior on the identical observation window.
    var k = model.priorVolume;
    return Math.min(10,Math.max(0.01,(k * period.factor + model.actual)/(k + model.expected)));
  }

  function calendar(state, category, model) {
    var monthly = (D.seasonFactors || []).filter(function (x) { return x.categoryId === category; });
    var rules = state.rules || D.forecast;
    if (!monthly.length && !rules.periods.length && !model?.expected) return function () { return 1; };
    var current = model && periodAt(rules,category,D.model.local);
    return function (date) {
      var month = Number(date.slice(5,7));
      var m = monthly.find(function (v) { return v.month === month; });
      var p = periodAt(rules,category,date);
      var multiplier = p ? p.factor : 1;
      // Only the active interval uses its posterior. Without an event,
      // recent evidence adjusts the near-term (one week) neutral prior.
      if (model && date >= TODAY && p === current && (p || date < future(7))) {
        multiplier = correction(model,p);
      }
      return (m ? m.factor : 1) * multiplier;
    };
  }

  var dates = [];
  function future(i) { return dates[i] || (dates[i] = addDays(TODAY,i)); }
  var dayOffsets = new Map();
  function demand(da, date) {
    if (!da.normal) return 0;
    if (!da.model) return da.normal * da.factor(date);
    if (!dayOffsets.has(date)) dayOffsets.set(date,diffDays(TODAY,date));
    var i = dayOffsets.get(date), curve = da.model.curve;
    if (i >= curve.length) i -= 7 * Math.ceil((i - curve.length + 1) / 7);
    return da.base * (curve[i] ?? da.trend) * da.factor(date);
  }

  // Weighted lead times can include a fraction of the last day.
  function cumulative(da, days) {
    var total = 0;
    for (var i = 0; i < days; i++) total += demand(da, future(i)) * Math.min(1, days - i);
    return total;
  }

  /* ---------- 头寸（四、5/6） ---------- */
  function position(state, skuCode, group) {
    var s = SKU[skuCode];
    var st = (s && s.stock && s.stock[group]) || null;
    var avail = st ? Math.max(0, (st.avail || 0) - (st.lock || 0)) : 0;
    var trans = st ? (st.trans || 0) : 0;
    var counted = 0, planned = 0, nearest = null, byStatus = {}, list = BATCH[skuCode + "|" + group] || [];
    list.forEach(function (b) {
      if (b.shelved) return;
      if (b.status === "待定船") { planned += b.qty; return; }
      counted += b.qty;
      byStatus[b.status] = (byStatus[b.status] || 0) + b.qty;
      if (b.arrive && (!nearest || b.arrive < nearest)) nearest = b.arrive;
    });
    return {
      sku: skuCode, group: group, avail: avail, lock: st ? st.lock : null, trans: trans,
      inTransit: counted, planned: planned, position: avail + counted, nearest: nearest,
      byStatus: byStatus, batches: list.filter(function (b) { return !b.shelved; }),
      hasStockRecord: !!st
    };
  }

  function timeline(state, sku, group, days) {
    return project(dailyAvg(state, sku, group), position(state, sku, group), days || state.params.projectionDays);
  }

  function recommend(state, sku, group) {
    var tl = timeline(state, sku, group), pos = tl.pos, f = tl.avg.forecast;
    var all = recommendAll(state, sku), row = allocate(state, all).rows.find(function (v) { return v.group === group; });
    var lt = LT[group].total;
    var ship = tl.first && addDays(tl.first, -(lt + state.params.shipBuffer));
    return {
      sku:sku, group:group, daily:f, leadTime:lt, avail:pos.avail, inTransit:pos.inTransit,
      position:pos.position, nearest:pos.nearest, first:tl.first, windows:tl.windows, beyond:tl.beyond,
      coverDays:f > 0 ? r1(pos.avail/f) : null, coverAll:f > 0 ? r1(pos.position/f) : null,
      latestShip:ship, arriveBy:ship && addDays(ship,lt),
      target:all.target === null ? null : r1(all.target * row.weight),
      suggest:all.suggest === null ? null : row.suggest, weights:all.weights, box:all.box,
      urgency:!f ? "无需求" : urgency(tl.first,ship),
      reason:[all.weights.source, "分仓日均 = 全美预测日均 × " + r2(100 * row.weight) + "%"],
      included:pos.hasStockRecord || !!pos.batches.length || !!pos.trans || row.weight > 0
    };
  }

  function urgency(first,ship) {
    if (!first) return "窗口内不断";
    return first <= TODAY ? "已进入断货窗口" : ship < TODAY ? "发运日已过" : diffDays(TODAY,first) <= 30 ? "30 天内断货" : "正常";
  }

  /* ---------- 拼柜（5.6） ---------- */
  function consolidation(state, recs) {
    var p = state.params, out = {};
    recs.forEach(function (r) {
      if (!r.suggest || r.suggest <= 0) return;
      var g = r.group;
      var o = out[g] || (out[g] = { group: g, items: [], boxes: 0, volume: 0, missing: 0 });
      var vol = null, boxes = null;
      if (r.box && r.box.innerVolumeM3) { boxes = r.suggest; vol = r.suggest * r.box.innerVolumeM3; o.boxes += boxes; o.volume += vol; }
      else { o.missing++; }
      o.items.push({ sku: r.sku, suggest: r.suggest, boxes: boxes, volume: vol, first: r.first, urgency: r.urgency });
    });
    Object.keys(out).forEach(function (g) {
      var o = out[g];
      o.loadRate = o.missing ? null : o.volume / p.containerVolume;
      o.containers = o.missing ? null : Math.max(1, Math.ceil(o.volume / p.containerVolume));
      o.items.sort(function (a, b) {
        var af = a.first || "9999", bf = b.first || "9999";
        if (af !== bf) return af < bf ? -1 : 1;
        return b.suggest - a.suggest;
      });
    });
    return out;
  }

  /* ---------- 四方交叉验证（二、交叉验证规则） ---------- */
  function crossCheck(state) {
    var p = state.params;
    // 1) 库存接口在途 vs 入库单待收货（仓 × SKU）
    var pairs = {}, tol = p.tolerancePct / 100;
    Object.keys(SKU).forEach(function (code) {
      GROUPS.forEach(function (g) {
        var pos = position(state, code, g);
        if (!pos.hasStockRecord && !pos.inTransit && !pos.trans) return;
        var diff = pos.trans - pos.inTransit;
        var base = Math.max(pos.trans, pos.inTransit);
        var rate = base ? Math.abs(diff) / base : 0;
        pairs[code + "|" + g] = {
          sku: code, group: g, trans: pos.trans, inbound: pos.inTransit, diff: diff, rate: rate,
          level: base === 0 ? "一致" : rate <= tol ? "容差内" : "超容差",
          shelved: BATCH[code + "|" + g] ? 0 : 0
        };
      });
    });
    // 2) 柜级：采购发运 vs 入库单
    var byC = {};
    D.inbound.forEach(function (o) {
      if (!o.container) return;
      var k = o.container;
      var x = byC[k] || (byC[k] = { container: k, inbound: 0, purchase: o.purchaseQty || 0, orders: [], group: o.group,
        vessel: o.vessel, expected: o.expected, portEta: o.portEta, vesselEta: o.vesselEta, vesselEtd: o.vesselEtd, src: o.vesselSrc });
      x.inbound += o.qty;
      x.orders.push(o.no);
      if (!x.purchase && o.purchaseQty) x.purchase = o.purchaseQty;
    });
    var rows = Object.keys(byC).map(function (k) {
      var x = byC[k];
      var rate = x.purchase ? Math.abs(x.inbound - x.purchase) / x.purchase : null;
      x.diff = x.purchase ? x.inbound - x.purchase : null;
      x.rate = rate;
      if (rate === null) x.level = "仅入库单";
      else if (rate <= tol) x.level = "容差内";
      else if (x.inbound > x.purchase) x.level = "采购证据不足";
      else x.level = "入库少于采购";
      x.vesselGap = (x.vesselEta && x.expected) ? diffDays(x.vesselEta, x.expected) : null;
      x.conflict = x.vesselGap !== null && Math.abs(x.vesselGap) >= 3;
      return x;
    }).sort(function (a, b) { return (b.rate || 0) - (a.rate || 0); });

    // 3) 采购已下单但无入库单（待定船）
    var cInbound = {};
    D.inbound.forEach(function (o) { if (o.container) cInbound[o.container] = 1; });
    var orphan = {};
    D.purchases.forEach(function (x) {
      if (!x.container || cInbound[x.container]) return;
      orphan[x.container] = orphan[x.container] || { container: x.container, qty: 0, cats: {} };
      orphan[x.container].qty += x.qty;
      var c = x.category + (x.pack ? " " + x.pack + "个装" : "");
      orphan[x.container].cats[c] = (orphan[x.container].cats[c] || 0) + x.qty;
    });
    return { pairs: pairs, containers: rows, orphans: Object.keys(orphan).map(function (k) { return orphan[k]; }) };
  }

  /* ---------- 汇总 ---------- */
  function totals(state) {
    var t = { avail: 0, lock: 0, trans: 0, inTransit: 0, position: 0, skus: 0, pending: 0, included: 0 };
    Object.keys(SKU).forEach(function (code) {
      var any = false;
      GROUPS.forEach(function (g) {
        var pos = position(state, code, g);
        t.avail += pos.avail; t.lock += pos.lock || 0; t.trans += pos.trans; t.inTransit += pos.inTransit;
        if (pos.hasStockRecord || pos.inTransit || pos.trans) any = true;
      });
      if (any) t.skus++;
    });
    t.position = t.avail + t.inTransit;
    return t;
  }


  /* ---------- 全仓（全美）口径：决策单元 = SKU ---------- */
  var active = GROUPS.filter(function (g) { return !D.stopped.includes(g); });
  var histories = new Map(), categories = new Map();
  function record(index, key, group, date, qty) {
    if (!index.has(key)) index.set(key, []);
    index.get(key).push({group:group,date:date,qty:qty});
  }
  D.outbound.forEach(function (r) {
    if (r[0] > COMPLETE) return;
    record(histories, r[2], r[1], r[0], r[3]);
    record(categories, SKU[r[2]].categoryId, r[1], r[0], r[3]);
  });

  function weights(state, sku) {
    var cat = SKU[sku].categoryId, start = since(state,cat), win = state.params.demandWindow;
    var from = addDays(COMPLETE,1-win);
    var pooled = start > from;
    if (pooled) from = start;
    var w = Object.create(null), total = 0;
    GROUPS.forEach(function (g) { w[g] = 0; });
    function count(rows) {
      (rows || []).forEach(function (r) {
        if (r.date >= from) { w[r.group] += r.qty; total += r.qty; }
      });
    }
    if (!pooled) count(histories.get(sku));
    if (!total) { pooled = true; count(categories.get(cat)); }
    var moved = 0;
    GROUPS.forEach(function (g) {
      w[g] = total ? w[g]/total : 0;
      if (!active.includes(g)) { moved += w[g]; w[g] = 0; }
    });
    var dest = D.targets.map(function (t,i) {
      return {group:t.group, ratio:Math.max(0,state.params["split"+i])};
    }).filter(function (t) { return active.includes(t.group) && t.ratio > 0; });
    if (!dest.length) dest = active.map(function (g) { return {group:g,ratio:1}; });
    var sum = dest.reduce(function (n,t) { return n+t.ratio; },0);
    dest.forEach(function (t) { w[t.group] += (total ? moved : 1)*t.ratio/sum; });
    var source = total ? (pooled ? "类目" : "SKU") + "出库占比 " + from + " 至 " + COMPLETE : "无有效出库，按配置承接或在发仓均分";
    return {weights:w, moved:moved, pooled:pooled, start:from, end:COMPLETE, source:source};
  }

  function dailyAvgAll(state, sku) {
    var p = state.params, win = p.demandWindow, cat = SKU[sku].categoryId;
    var byDate = {}, total = 0, lastSale = null;
    GROUPS.forEach(function (g) {
      var o = OUT[sku + "|" + g];
      if (!o) return;
      Object.keys(o.byDate).forEach(function (d) { byDate[d] = (byDate[d] || 0) + o.byDate[d]; });
      total += o.total;
      if (!lastSale || o.lastSale > lastSale) lastSale = o.lastSale;
    });
    var manual = state.manual["ALL|" + sku];
    var fixed = manual !== undefined && manual !== null && manual !== "";
    if (!lastSale && !fixed) return {ok:false,forecast:null,base:null,trend:1,samples:0,reason:"全仓无出库"};
    var model = fixed ? null : fitted.get(cat);
    var factor = calendar(state, cat,model);
    // Hold current event data out of the SKU baseline as well as the fit.
    var baselineEnd = model ? model.trainedThrough : CUTOFF;
    // Normalize historical exposure so a seasonal dip is not applied twice.
    function average(end, days) {
      var quantity = 0, exposure = 0;
      for (var i=0; i<days; i++) {
        var d = addDays(end,-i);
        quantity += byDate[d] || 0;
        exposure += factor(d);
      }
      return quantity / exposure;
    }
    var base = fixed ? +manual : average(baselineEnd, win);
    var n = p.trendWindow, last = average(CUTOFF,n), prev = average(addDays(CUTOFF,-n),n);
    var start = since(state,cat);
    var short = !!start && start > addDays(CUTOFF,1-Math.max(win,2*n));
    var trend = 1, restored = null;
    if (model) {
      trend = model.trend;
    } else if (!fixed && !short && base >= p.minDailyForTrend && prev > 0) {
      var cap = p.trendCapPct / 100;
      trend = Math.min(1+cap,Math.max(1-cap,last/prev));
    }
    if (!fixed && positionAll(state,sku).avail <= 0 && lastSale && diffDays(lastSale,LOCAL_DAY) >= p.soldOutValidDays) {
      var anchor = average(lastSale,p.anchorWindow);
      restored = {from:lastSale,days:diffDays(lastSale,LOCAL_DAY),anchor:anchor,
        anchorStart:addDays(lastSale,1-p.anchorWindow),prev30:base};
      base = anchor;
      trend = 1;
      model = null;
      factor = calendar(state,cat,null);
    }
    return {ok:true, model:model, baselineEnd:baselineEnd, base:base, trend:trend, normal:base*trend, season:factor(TODAY), factor:factor,
      forecast:base*trend*factor(TODAY), samples:total, lastSale:lastSale, byDate:byDate,
      last7:last,prev7:prev, manual:fixed, short:short, restored:restored, cutoff:CUTOFF};
  }

  function positionAll(state, sku) {
    var avail = 0, lock = 0, trans = 0, inTransit = 0, nearest = null, batches = [], any = false;
    GROUPS.forEach(function (g) {
      var p = position(state, sku, g);
      avail += p.avail; lock += p.lock || 0; trans += p.trans; inTransit += p.inTransit;
      if (p.nearest && (!nearest || p.nearest < nearest)) nearest = p.nearest;
      batches = batches.concat(p.batches);
      if (p.hasStockRecord || p.inTransit || p.trans) any = true;
    });
    batches.sort(function (a, b) { return (a.arrive || "9999") < (b.arrive || "9999") ? -1 : 1; });
    return { sku: sku, group: "全仓", avail: avail, lock: lock, trans: trans, inTransit: inTransit,
      position: avail + inTransit, nearest: nearest, batches: batches, hasStockRecord: any, byStatus: {} };
  }

  function timelineAll(state, sku, days) {
    return project(dailyAvgAll(state,sku), positionAll(state,sku), days || state.params.projectionDays);
  }

  function project(da,pos,horizon) {
    var total = Math.max(horizon,730), arrivals = {}, firstArrival = null;
    pos.batches.forEach(function (b) {
      if (!b.arrive) return;
      var off = diffDays(TODAY, b.arrive);
      if (off >= 0 && (!firstArrival || b.arrive < firstArrival)) firstArrival = b.arrive;
      if (off >= 0 && off <= total) arrivals[off] = (arrivals[off] || 0) + b.qty;
    });
    // Start with available stock. Inbound is counted once, on its arrival date.
    var series = [], qty = pos.avail, windows = [], cur = null, first = null, gap = 0, before = 0;
    for (var i=0; i<=total; i++) {
      var date = future(i), arr = arrivals[i] || 0, used = demand(da,date);
      qty += arr - used;
      if (qty < 0) {
        if (i <= horizon) gap -= qty;
        if (firstArrival && date < firstArrival) before -= qty;
        qty = 0;
      }
      if (i <= horizon) series.push({date:date,qty:qty,arrivals:arr,demand:used});
      if (used > 0 && qty < 1e-8) {
        if (!first) first = date;
        if (i <= horizon) {
          if (!cur) cur = {start:date,end:date,days:1};
          else { cur.end=date; cur.days++; }
        }
      } else if (cur) { windows.push(cur); cur=null; }
      if (i >= horizon && first && (!firstArrival || date >= firstArrival)) break;
    }
    if (cur) windows.push(cur);
    return {daily:da.forecast || 0, hasDemand:da.forecast > 0, series:series, windows:windows, first:first,
      stockOutDays:windows.reduce(function (a,w) { return a+w.days; },0),gap:gap,gapBefore:before,pos:pos,avg:da,
      exhaust:first,beyond:first && diffDays(TODAY,first)>horizon};
  }

  function recommendAll(state, sku) {
    var p = state.params, s = SKU[sku], tl = timelineAll(state, sku);
    var pos = tl.pos, f = tl.avg.forecast, w = weights(state, sku);
    var lw = 0;
    GROUPS.forEach(function (g) { lw += (w.weights[g] || 0) * LT[g].total; });
    var ov = state.overrides[sku] || {};
    var r = { sku: sku, group: "全仓", daily: f, avail: pos.avail, lock: pos.lock, inTransit: pos.inTransit,
      position: pos.position, nearest: pos.nearest, first: tl.first, beyond: tl.beyond, windows: tl.windows,
      coverDays: null, coverAll: null, leadTime: Math.round(lw), weightedDays: lw, weights: w, target: null, ss: null,
      suggest: null, latestShip: null, arriveBy: null, urgency: "待核", reason: [], box: s ? s.box : null,
      lifecycle: ov.lifecycle || "待核", included: true, restored: tl.avg.restored || null };
    if (!active.length) { r.reason.push("无在发仓组"); return r; }
    if (f === null) { r.reason.push("全仓无出库记录，日均待核"); return r; }
    if (f <= 0) { r.urgency = "无需求"; r.reason.push("基线期间全仓无出库"); return r; }
    r.coverDays = r1(pos.avail / f);            // 可售天数（不含在途）
    r.coverAll = r1(pos.position / f);          // 含在途覆盖
    var days = lw + p.coverage + p.pad;
    var target = cumulative(tl.avg,days);
    r.target = r1(target);
    r.ss = r1(target-cumulative(tl.avg,days-p.pad));
    var raw = Math.max(0,r.target-pos.position);
    r.gapBefore = r1(tl.gapBefore);
    if (r.gapBefore > 0) r.reason.push("首次到仓前缺口约 " + Math.ceil(r.gapBefore));
    if (tl.avg.model) r.reason.push("Prophet 全美类目趋势 × 周内出库节奏 · 拟合至 " + tl.avg.model.trainedThrough);
    if (tl.avg.short) r.reason.push("齐货期样本不足，趋势系数 1");
    if (tl.avg.season !== 1) r.reason.push("当日季节与节日系数 " + r2(tl.avg.season));
    r.suggest = ceilTo(Math.max(raw, r.gapBefore), (s && s.pack) || 1);
    if (tl.first) {
      r.latestShip = addDays(tl.first, -(Math.round(lw) + p.shipBuffer));
      r.arriveBy = addDays(r.latestShip, Math.round(lw));
      r.urgency = urgency(tl.first,r.latestShip);
      if (tl.beyond) r.reason.push("预计售完日 " + tl.first);
    } else r.urgency = "窗口内不断";
    if (tl.avg.restored) {
      r.reason.push("断货还原：全仓可售为 0，已用断货前 " + p.anchorWindow + " 天（" + tl.avg.restored.anchorStart + " ~ " + tl.avg.restored.from + "）日均 " + r1(tl.avg.restored.anchor) + " 替代基线日均  " + r1(tl.avg.restored.prev30) + "。");
    }
    r.reason.push("加权提前期 " + Math.round(lw) + " 天（" + w.source + "）");
    if (r.lifecycle === "清仓" || r.lifecycle === "停售") { r.urgency = "不适用"; r.suggest = null; r.reason.push("生命周期「" + r.lifecycle + "」不出建议"); }
    return r;
  }

  /* 主/副 SKU：同系列、同装数、同颜色，挂钩数少的为副品（可由主品同仓发货） */
  function mainOf(sku) {
    var s = SKU[sku];
    if (!s) return null;
    var best = null, bestHook = -1;
    Object.keys(SKU).forEach(function (k) {
      var x = SKU[k];
      if (x === s) return;
      if (x.categoryId !== s.categoryId || x.fam !== s.fam || x.pack !== s.pack || x.color !== s.color) return;
      var h = parseInt((x.hook || "").replace(/[^0-9]/g, "")) || 0;
      if (h > bestHook) { bestHook = h; best = k; }
    });
    var mine = parseInt((s.hook || "").replace(/[^0-9]/g, "")) || 0;
    if (best && bestHook > mine) return best;
    return null;
  }

  /* 分仓分配建议：把全仓建议量按承接权重落到仓 */
  function allocate(state, recAll) {
    var out = { total: recAll.suggest || 0, rows: [] };
    if (!recAll.weights) return out;
    GROUPS.forEach(function (g) {
      var w = recAll.weights.weights[g] || 0;
      var pos = position(state, recAll.sku, g);
      out.rows.push({ group: g, weight: w, suggest: Math.floor(out.total * w), avail: pos.avail, inTransit: pos.inTransit, leadTime: LT[g].total, position: pos.position });
    });
    var left = out.total - out.rows.reduce(function (n,r) { return n+r.suggest; },0);
    function remainder(r) { return out.total*r.weight-r.suggest; }
    out.rows.filter(function (r) { return r.weight > 0; })
      .sort(function (a,b) { return remainder(b)-remainder(a); })
      .slice(0,left).forEach(function (r) { r.suggest++; });
    return out;
  }

  window.PanguEngine = {
    clearModel:function () { fitted.clear(); }, model:function (cat) { return fitted.get(cat); }, correction:correction, periodAt:periodAt,
    D: D, COMPLETE: COMPLETE, demand:demand, TODAY: TODAY, GROUPS: GROUPS, SKU: SKU, LT: LT, BATCHES: BATCHES,
    addDays: addDays, diffDays: diffDays, toISO: toISO, parseISO: parseISO, wd: wd, r1: r1, r2: r2, ceilTo: ceilTo,
    dailyAvg: dailyAvg, position: position, timeline: timeline, recommend: recommend,
    consolidation: consolidation, crossCheck: crossCheck, totals: totals,
    weights: weights, dailyAvgAll: dailyAvgAll, positionAll: positionAll, timelineAll: timelineAll, recommendAll: recommendAll, allocate: allocate, mainOf: mainOf, CUTOFF: CUTOFF, WEEK1: WEEK1, WEEK2: WEEK2, lastSaturday: lastSaturday,
    defaults: function () { var p = {}; for (var k in D.defaults) p[k] = D.defaults[k]; return p; }
  };
})();
