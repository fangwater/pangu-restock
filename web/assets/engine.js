/* Pangu 备货系统 — 算法引擎
 * 口径：Pangu备货系统设计方案_v0.2.docx
 * 数据：assets/data.js（由 scripts/build_dataset.py 从 OMS / 海运 DS / 采购模块生成）
 */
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
  var CUTOFF = lastSaturday(TODAY);
  var WEEK1 = { start: addDays(CUTOFF, -6), end: CUTOFF };
  var WEEK2 = { start: addDays(CUTOFF, -13), end: addDays(CUTOFF, -7) };

  /* ---------- 索引 ---------- */
  var SKU = {}, BY_GROUP = {};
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
    var lt = LT[o.group] || LT["美东"];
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

  /* ---------- 需求速率（5.1） ---------- */
  function dailyAvg(state, skuCode, group) {
    var p = state.params;
    var win = p.demandWindow;
    var o = OUT[skuCode + "|" + group];
    var from = addDays(CUTOFF, -(win - 1));
    var manual = state.manual[skuCode + "|" + group];
    if (manual !== undefined && manual !== null && manual !== "") {
      return { ok: true, base: +manual, trend: 1, season: 1, forecast: +manual, manual: true, samples: o ? o.total : 0 };
    }
    if (!o) return { ok: false, base: null, trend: 1, season: 1, forecast: null, samples: 0, reason: "近 90 天无出库记录" };

    function sumRange(a, b) {
      var span = diffDays(a, b), s = 0;
      Object.keys(o.byDate).forEach(function (d) { var k = diffDays(a, d); if (k >= 0 && k <= span) s += o.byDate[d]; });
      return s;
    }
    var sum30 = sumRange(from, CUTOFF);
    var base = sum30 / win;
    var last7 = sumRange(WEEK1.start, WEEK1.end) / 7;
    var prev7 = sumRange(WEEK2.start, WEEK2.end) / 7;
    var trend = 1;
    if (base >= p.minDailyForTrend && prev7 > 0) {
      var cap = p.trendCapPct / 100;
      trend = Math.min(1 + cap, Math.max(1 - cap, last7 / prev7));
    }
    return {
      ok: true, base: base, sum30: sum30, trend: trend, season: 1, forecast: base * trend,
      last7: last7, prev7: prev7, samples: o.total, lastSale: o.lastSale,
      zeroRun: zeroRun(o, state, skuCode, group), cutoff: CUTOFF, week1: WEEK1, week2: WEEK2
    };
  }

  /* 断货推定：尾部连续 0 出库 ≥ 有效日数，且当前可售为 0 */
  function zeroRun(o, state, skuCode, group) {
    var p = state.params;
    var pos = position(state, skuCode, group);
    if (pos.avail > 0) return null;
    var n = 0, d = TODAY;
    while (n < 60) {
      if (o && o.byDate[d]) break;
      n++; d = addDays(d, -1);
    }
    if (n < p.soldOutValidDays) return null;
    var start = addDays(TODAY, -(n - 1));
    // 锚值：断货前 7 天有效日均
    var a = addDays(start, -7), sum = 0, cnt = 0;
    for (var i = 0; i < 7; i++) { var dd = addDays(a, i); if (o && o.byDate[dd]) { sum += o.byDate[dd]; cnt++; } }
    var anchor = cnt ? sum / cnt : null;
    return { days: n, start: start, end: TODAY, anchor: anchor, restored: anchor ? anchor * n : null };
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

  /* ---------- 时间轴（5.2） ---------- */
  function timeline(state, skuCode, group, days) {
    var p = state.params;
    var horizon = days || p.projectionDays;
    var da = dailyAvg(state, skuCode, group);
    var pos = position(state, skuCode, group);
    var daily = da.forecast || 0;
    var arrivals = {};
    pos.batches.forEach(function (b) {
      if (!b.arrive) return;
      var off = diffDays(TODAY, b.arrive);
      if (off >= 0 && off <= horizon) arrivals[off] = (arrivals[off] || 0) + b.qty;
    });
    var series = [], qty = pos.position, windows = [], cur = null, first = null, gap = 0;
    for (var i = 0; i <= horizon; i++) {
      var date = addDays(TODAY, i);
      var arr = arrivals[i] || 0;
      qty += arr;
      if (daily > 0) qty -= daily;
      if (qty < 0) { gap += -qty; qty = 0; }
      series.push({ date: date, qty: qty, arrivals: arr });
      var out = daily > 0 && qty <= 0 && i > 0;
      if (out) {
        if (first === null) first = date;
        if (!cur) cur = { start: date, end: date, days: 1 };
        else { cur.end = date; cur.days++; }
      } else if (cur) { windows.push(cur); cur = null; }
    }
    if (cur) windows.push(cur);
    return { daily: daily, hasDemand: daily > 0, series: series, windows: windows, first: first,
      stockOutDays: windows.reduce(function (a, w) { return a + w.days; }, 0), gap: gap, pos: pos, avg: da };
  }

  /* ---------- 建议（5.3 / 5.5 / 5.6） ---------- */
  function recommend(state, skuCode, group) {
    var p = state.params, lt = LT[group], s = SKU[skuCode];
    var tl = timeline(state, skuCode, group);
    var pos = tl.pos, f = tl.hasDemand ? tl.daily : null;
    var ov = state.overrides[skuCode] || {};
    var r = {
      sku: skuCode, spec: s ? s.name : skuCode, cn: s ? [s.cat, s.pack + "个装", s.color, s.hook].filter(Boolean).join(" · ") : "",
      group: group, leadTime: lt.total, daily: f, avail: pos.avail, inTransit: pos.inTransit,
      trans: pos.trans, position: pos.position, nearest: pos.nearest,
      first: tl.first, windows: tl.windows, coverDays: null, target: null, ss: null, rop: null,
      suggestRaw: null, suggest: null, latestShip: null, arriveBy: null, urgency: "待核", reason: [],
      box: s ? s.box : null, lifecycle: ov.lifecycle || "待核", included: true
    };
    if (!pos.hasStockRecord && !pos.batches.length && !pos.trans) {
      r.included = false; r.urgency = "无记录"; r.reason.push("该仓组无库存记录、无在途批次，按不补零原则排除"); return r;
    }
    if (!f) { r.reason.push("无出库记录，日均待核"); return r; }
    if (f <= 0) { r.reason.push("近 30 天无出库，不出建议"); r.urgency = "无需求"; return r; }
    r.coverDays = r1(pos.avail / f);
    r.coverAll = r1(pos.position / f);
    r.ss = r1(f * p.pad);
    r.target = r1(f * (lt.total + p.coverage + p.pad));
    r.rop = r1(f * lt.total + r.ss);
    r.suggestRaw = Math.max(0, r.target - pos.position);
    r.gapBefore = 0;
    if (tl.first && pos.nearest) {
      tl.windows.forEach(function (w) {
        var a = w.start > TODAY ? w.start : TODAY;
        var b = w.end < pos.nearest ? w.end : pos.nearest;
        if (a <= b) r.gapBefore += (diffDays(a, b) + 1) * f;
      });
      if (r.gapBefore > 0) r.reason.push("首次断货 " + tl.first + " 早于最近到仓 " + pos.nearest + "，到仓前缺口约 " + Math.ceil(r.gapBefore));
    }
    var unit = s && s.pack ? s.pack : 1;   // 按销售包装（套）取整
    r.suggest = ceilTo(Math.max(r.suggestRaw, r.gapBefore), unit);
    if (tl.first) {
      r.latestShip = addDays(tl.first, -(lt.total + p.shipBuffer));
      r.arriveBy = addDays(r.latestShip, lt.total);
      var dOut = diffDays(TODAY, tl.first), dShip = diffDays(TODAY, r.latestShip);
      r.urgency = dOut <= 0 ? "已进入断货窗口" : dShip < 0 ? "发运日已过" : dOut <= 30 ? "30 天内断货" : "正常";
    } else {
      r.urgency = "窗口内不断";
    }
    if (r.lifecycle === "清仓" || r.lifecycle === "停售") {
      r.reason.push("生命周期「" + r.lifecycle + "」不出建议"); r.urgency = "不适用"; r.suggest = null;
    }
    return r;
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
  function weights(state, skuCode) {
    var p = state.params, w = {}, total = 0;
    GROUPS.forEach(function (g) { var d = dailyAvg(state, skuCode, g); var v = d.ok && d.forecast > 0 ? d.forecast : 0; w[g] = v; total += v; });
    if (total <= 0) { var base = {}; GROUPS.forEach(function (g) { base[g] = 0; }); base["美东"] = 0.6; base["休斯顿"] = 0.4; return { weights: base, source: "无分仓出库，按默认 6:4 分配" }; }
    GROUPS.forEach(function (g) { w[g] = w[g] / total; });
    var moved = 0;
    if (p.atlantaOff && w["亚特兰大"] > 0) {
      moved = w["亚特兰大"]; w["亚特兰大"] = 0;
      w["美东"] += moved * p.splitEast;
      w["休斯顿"] += moved * p.splitHouston;
    }
    return { weights: w, moved: moved, source: moved > 0 ? "亚特兰大停发，其 " + Math.round(moved * 100) + "% 按 " + Math.round(p.splitEast * 100) + ":" + Math.round(p.splitHouston * 100) + " 转美东/休斯顿" : "按近 30 天分仓出库占比" };
  }

  function dailyAvgAll(state, sku) {
    var p = state.params, win = p.demandWindow;
    var byDate = {}, total = 0, lastSale = null, any = false;
    GROUPS.forEach(function (g) {
      var o = OUT[sku + "|" + g];
      if (!o) return;
      any = true;
      Object.keys(o.byDate).forEach(function (d) { byDate[d] = (byDate[d] || 0) + o.byDate[d]; });
      total += o.total;
      if (!lastSale || o.lastSale > lastSale) lastSale = o.lastSale;
    });
    var manual = state.manual["ALL|" + sku];
    if (manual !== undefined && manual !== null && manual !== "") {
      return { ok: true, base: +manual, trend: 1, forecast: +manual, manual: true, samples: total, byDate: byDate };
    }
    if (!any) return { ok: false, forecast: null, base: null, trend: 1, samples: 0, reason: "近 90 天全仓无出库" };
    function sumRange(a, b) { var span = diffDays(a, b), s = 0; for (var i = 0; i <= span; i++) { s += byDate[addDays(a, i)] || 0; } return s; }
    var base = sumRange(addDays(CUTOFF, -(win - 1)), CUTOFF) / win;
    var last7 = sumRange(WEEK1.start, WEEK1.end) / 7;
    var prev7 = sumRange(WEEK2.start, WEEK2.end) / 7;
    var trend = 1;
    if (base >= p.minDailyForTrend && prev7 > 0) {
      var cap = p.trendCapPct / 100;
      trend = Math.min(1 + cap, Math.max(1 - cap, last7 / prev7));
    }
    // 断货还原：全仓可售为 0 且最后出库已过去 ≥3 天 → 用断货前 7 天日均作锚值
    var restored = null, posNow = positionAll(state, sku);
    if (posNow.avail <= 0 && lastSale && diffDays(lastSale, TODAY) >= p.soldOutValidDays) {
      var anchorStart = addDays(lastSale, -(p.anchorWindow - 1));
      var anchor = sumRange(anchorStart, lastSale) / p.anchorWindow;
      restored = { from: lastSale, days: diffDays(lastSale, TODAY), anchor: anchor,
        anchorStart: anchorStart, prev30: base };
      base = anchor;
      trend = 1;
    }
    return { ok: true, base: base, trend: trend, forecast: base * trend, last7: last7, prev7: prev7,
      samples: total, lastSale: lastSale, byDate: byDate, restored: restored,
      cutoff: CUTOFF, week1: WEEK1, week2: WEEK2 };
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
    var p = state.params, horizon = days || p.projectionDays, total = Math.max(horizon, 730);
    var da = dailyAvgAll(state, sku), pos = positionAll(state, sku);
    var daily = da.forecast || 0, arrivals = {};
    pos.batches.forEach(function (b) {
      if (!b.arrive) return;
      var off = diffDays(TODAY, b.arrive);
      if (off >= 0 && off <= total) arrivals[off] = (arrivals[off] || 0) + b.qty;
    });
    var series = [], qty = pos.position, windows = [], cur = null, first = null, gap = 0;
    for (var i = 0; i <= total; i++) {
      var date = addDays(TODAY, i), arr = arrivals[i] || 0;
      qty += arr;
      if (daily > 0) qty -= daily;
      if (qty < 0) { gap += -qty; qty = 0; }
      if (i <= horizon) series.push({ date: date, qty: qty, arrivals: arr });
      var out = daily > 0 && qty <= 0 && i > 0;
      if (out) {
        if (!first) first = date;
        if (i <= horizon) { if (!cur) cur = { start: date, end: date, days: 1 }; else { cur.end = date; cur.days++; } }
      } else if (cur) { windows.push(cur); cur = null; }
    }
    if (cur) windows.push(cur);
    return { daily: daily, hasDemand: daily > 0, series: series, windows: windows, first: first,
      stockOutDays: windows.reduce(function (a, w) { return a + w.days; }, 0), gap: gap, pos: pos, avg: da,
      exhaust: first, beyond: first && diffDays(TODAY, first) > horizon };
  }

  function recommendAll(state, sku) {
    var p = state.params, s = SKU[sku], tl = timelineAll(state, sku);
    var pos = tl.pos, f = tl.hasDemand ? tl.daily : null, w = weights(state, sku);
    var lw = 0;
    GROUPS.forEach(function (g) { lw += (w.weights[g] || 0) * LT[g].total; });
    var ov = state.overrides[sku] || {};
    var r = { sku: sku, group: "全仓", daily: f, avail: pos.avail, lock: pos.lock, inTransit: pos.inTransit,
      position: pos.position, nearest: pos.nearest, first: tl.first, beyond: tl.beyond, windows: tl.windows,
      coverDays: null, coverAll: null, leadTime: Math.round(lw), weights: w, target: null, ss: null,
      suggest: null, latestShip: null, arriveBy: null, urgency: "待核", reason: [], box: s ? s.box : null,
      lifecycle: ov.lifecycle || "待核", included: true, restored: tl.avg.restored || null };
    if (!f) { r.reason.push("全仓无出库记录，日均待核"); return r; }
    if (f <= 0) { r.urgency = "无需求"; r.reason.push("近 30 天全仓无出库"); return r; }
    r.coverDays = r1(pos.avail / f);            // 可售天数（不含在途）
    r.coverAll = r1(pos.position / f);          // 含在途覆盖
    r.ss = r1(f * p.pad);
    r.target = r1(f * (lw + p.coverage + p.pad));
    var raw = Math.max(0, r.target - pos.position);
    r.gapBefore = 0;
    if (tl.first && pos.nearest) {
      tl.windows.forEach(function (wd) {
        var a = wd.start > TODAY ? wd.start : TODAY, b = wd.end < pos.nearest ? wd.end : pos.nearest;
        if (a <= b) r.gapBefore += (diffDays(a, b) + 1) * f;
      });
      if (r.gapBefore > 0) r.reason.push("首次断货 " + tl.first + " 早于最近到仓 " + pos.nearest + "，到仓前缺口约 " + Math.ceil(r.gapBefore));
    }
    r.suggest = ceilTo(Math.max(raw, r.gapBefore), (s && s.pack) || 1);
    if (tl.first) {
      r.latestShip = addDays(tl.first, -(Math.round(lw) + p.shipBuffer));
      r.arriveBy = addDays(r.latestShip, Math.round(lw));
      var dOut = diffDays(TODAY, tl.first), dShip = diffDays(TODAY, r.latestShip);
      r.urgency = dOut <= 0 ? "已进入断货窗口" : dShip < 0 ? "发运日已过" : dOut <= 30 ? "30 天内断货" : "正常";
      if (tl.beyond) r.reason.push("推演窗口内不断货，但按当前日均预计 " + tl.first + " 售完（约 " + dOut + " 天后）。");
    } else r.urgency = "窗口内不断";
    if (tl.avg.restored) {
      r.reason.push("断货还原：全仓可售为 0，已用断货前 " + p.anchorWindow + " 天（" + tl.avg.restored.anchorStart + " ~ " + tl.avg.restored.from + "）日均 " + r1(tl.avg.restored.anchor) + " 替代近 30 天的 " + r1(tl.avg.restored.prev30) + "。");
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
      if (x.fam !== s.fam || x.pack !== s.pack || x.color !== s.color) return;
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
      out.rows.push({ group: g, weight: w, suggest: recAll.suggest ? Math.round(recAll.suggest * w) : 0, avail: pos.avail, inTransit: pos.inTransit, leadTime: LT[g].total, position: pos.position });
    });
    return out;
  }

  window.PanguEngine = {
    D: D, TODAY: TODAY, GROUPS: GROUPS, SKU: SKU, LT: LT, BATCHES: BATCHES,
    addDays: addDays, diffDays: diffDays, toISO: toISO, parseISO: parseISO, wd: wd, r1: r1, r2: r2, ceilTo: ceilTo,
    dailyAvg: dailyAvg, position: position, timeline: timeline, recommend: recommend,
    consolidation: consolidation, crossCheck: crossCheck, totals: totals,
    weights: weights, dailyAvgAll: dailyAvgAll, positionAll: positionAll, timelineAll: timelineAll, recommendAll: recommendAll, allocate: allocate, mainOf: mainOf, CUTOFF: CUTOFF, WEEK1: WEEK1, WEEK2: WEEK2, lastSaturday: lastSaturday,
    defaults: function () { var p = {}; for (var k in D.defaults) p[k] = D.defaults[k]; return p; }
  };
})();
