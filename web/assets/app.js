/* Pangu 备货系统 v1.1 — 全仓优先，分仓下钻 */
(function () {
  if (window.__panguAppAbort) { try { window.__panguAppAbort.abort(); } catch (e) { } }
  var AC = (typeof AbortController !== "undefined") ? new AbortController() : null;
  if (AC) window.__panguAppAbort = AC;
  function listen(target, type, fn) {
    if (AC) target.addEventListener(type, fn, { signal: AC.signal });
    else target.addEventListener(type, fn);
  }
  var E = window.PanguEngine, D = E.D;
  var GROUPS = E.GROUPS;
  var canSimulate = location.protocol === "file:" || window.canSimulate === true;
  var TABS = ["overview", "detail", "sales", "shop", "plan", "data", "params", "algorithm"];
  var CAT_ORDER = Array.from(new Set((D.categoryOrder || []).concat(
    D.skus.map(function (x) { return x.cat; })
  )));

  function topSku() {
    var m = {}, best = null, v = -1;
    D.outbound.forEach(function (r) { m[r[2]] = (m[r[2]] || 0) + r[3]; });
    Object.keys(m).forEach(function (k) { if (m[k] > v) { v = m[k]; best = k; } });
    return best || D.skus[0].sku;
  }

  var STATE = {
    tab: "overview", level: "all", cat: "ALL", group: "ALL", q: "", sort: "risk", sel: topSku(),
    rules: D.forecast, params: E.defaults(), manual: {}, overrides: {}, log: [], expand: {}
  };

  var forecast = window.forecastPanel(E, STATE, canSimulate, esc, fmt, pct, render, toast);
  window.restockEditing = function () {
    return forecast.busy() || STATE.log.length > 0 || !!document.activeElement?.matches("input,select,textarea");
  };
  function $(s, r) { return (r || document).querySelector(s); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function fmt(n) { if (n === null || n === undefined || isNaN(n)) return "—"; return Math.round(n).toLocaleString("en-US"); }
  function fmt1(n) { if (n === null || n === undefined || isNaN(n)) return "—"; return (Math.round(n * 10) / 10).toLocaleString("en-US"); }
  function fmtD(n) { if (n === null || n === undefined) return "—"; return Math.abs(n) < 1 ? String(Math.round(n * 100) / 100) : fmt1(n); }
  function pct(n) { if (n === null || n === undefined) return "—"; return (Math.round(n * 1000) / 10) + "%"; }
  function md(iso) { return iso ? iso.slice(5).replace("-", "/") : "—"; }
  function chip(list, cur, action) {
    return list.map(function (x) { return '<button class="chip' + (cur === x.value ? " on" : "") + '" data-action="' + action + '" data-value="' + esc(x.value) + '">' + esc(x.label) + "</button>"; }).join("");
  }
  function toast(msg, err) {
    var t = document.createElement("div"); t.className = "toast" + (err ? " err" : ""); t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(function () { t.classList.add("out"); }, 2200);
    setTimeout(function () { t.remove(); }, 2900);
  }
  function logIt(w, a, b) { STATE.log.unshift({ ts: new Date().toLocaleString("zh-CN", { hour12: false }), what: w, a: a, b: b }); }

  function statusOf(rec, pos) {
    if (rec.daily === null) return { k: 6, key: "pending", text: "待核" };
    if (rec.daily > 0 && pos.position <= 0) return { k: 0, key: "out", text: "已断货" };
    if (rec.urgency === "已进入断货窗口") return { k: 0, key: "out", text: "断货窗口" };
    if (rec.urgency === "发运日已过") return { k: 1, key: "late", text: "发运日已过" };
    if (rec.urgency === "30 天内断货") return { k: 2, key: "soon", text: "30 天内断货" };
    if (rec.urgency === "正常" || rec.urgency === "窗口内不断") return { k: 5, key: "ok", text: rec.urgency };
    if (rec.urgency === "无需求") return { k: 7, key: "pending", text: "无出库" };
    return { k: 6, key: "pending", text: "待核" };
  }

  function skuAll(s) {
    var pos = E.positionAll(STATE, s.sku), rec = E.recommendAll(STATE, s.sku);
    var st = statusOf(rec, pos);
    var main = E.mainOf(s.sku);
    if (main && st.key !== "pending") {
      var mp = E.positionAll(STATE, main);
      var low = pos.avail <= 0 || (rec.coverDays !== null && rec.coverDays < 3);
      if (mp.position > 0 && low) st = { k: 4, key: "ok", text: "副品断货·主品有货", main: main };
    }
    return { sku: s, pos: pos, rec: rec, status: st, main: main };
  }
  function skuGroup(s, g) { var pos = E.position(STATE, s.sku, g), rec = E.recommend(STATE, s.sku, g); return { sku: s, group: g, pos: pos, rec: rec, status: statusOf(rec, pos) }; }
  function packLabel(s) { return (s.pack || 1) + " 个装"; }
  function sum(arr, f) { return arr.reduce(function (a, x) { return a + (f(x) || 0); }, 0); }

  function tree() {
    var cats = {};
    D.skus.forEach(function (s) {
      var c = cats[s.cat] || (cats[s.cat] = { cat: s.cat, rows: [], packs: {} });
      var r = skuAll(s);
      c.rows.push(r);
      (c.packs[packLabel(s)] || (c.packs[packLabel(s)] = [])).push(r);
    });
    return Object.keys(cats).map(function (k) { return cats[k]; }).map(function (c) {
      c.rows.sort(function (a, b) { return a.status.k - b.status.k || b.pos.avail - a.pos.avail; });
      c.avail = sum(c.rows, function (r) { return r.pos.avail; });
      c.inTransit = sum(c.rows, function (r) { return r.pos.inTransit; });
      c.position = c.avail + c.inTransit;
      c.daily = sum(c.rows, function (r) { return r.rec.daily || 0; });
      c.known = c.rows.filter(function (r) { return r.rec.daily !== null; }).length;
      c.first = c.rows.filter(function (r) { return !r.status.main; }).map(function (r) { return r.rec.first; }).filter(Boolean).sort()[0] || null;
      c.packs = Object.keys(c.packs).sort(function (a, b) { return parseInt(a) - parseInt(b); })
        .map(function (k) { return { name: k, rows: c.packs[k] }; });
      return c;
    }).sort(function (a, b) {
      var ia = CAT_ORDER.indexOf(a.cat), ib = CAT_ORDER.indexOf(b.cat);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
  }

  /* ---------- 图表 ---------- */
  function lineChart(series, opts) {
    opts = opts || {};
    var W = 720, H = 210, pl = 46, pr = 12, pt = 14, pb = 26, n = series.length;
    if (!n) return "";
    var maxV = 0; series.forEach(function (p) { if (p.qty > maxV) maxV = p.qty; });
    if (maxV <= 0) maxV = 1;
    maxV *= 1.08;
    function X(i) { return pl + (W - pl - pr) * (i / Math.max(1, n - 1)); }
    function Y(v) { return pt + (H - pt - pb) * (1 - v / maxV); }
    var d = "", area = "";
    series.forEach(function (p, i) { d += (i ? "L" : "M") + X(i).toFixed(1) + " " + Y(p.qty).toFixed(1) + " "; });
    area = d + "L" + X(n - 1).toFixed(1) + " " + (H - pb) + " L" + pl + " " + (H - pb) + " Z";
    var grid = "", ticks = 4;
    for (var t = 0; t <= ticks; t++) {
      var v = maxV * t / ticks, y = Y(v);
      grid += '<line x1="' + pl + '" y1="' + y.toFixed(1) + '" x2="' + (W - pr) + '" y2="' + y.toFixed(1) + '" class="grid"/>' +
        '<text x="' + (pl - 6) + '" y="' + (y + 3.5).toFixed(1) + '" class="axis" text-anchor="end">' + fmt(v) + "</text>";
    }
    var arr = "";
    series.forEach(function (p, i) {
      if (!p.arrivals) return;
      arr += '<line x1="' + X(i).toFixed(1) + '" y1="' + pt + '" x2="' + X(i).toFixed(1) + '" y2="' + (H - pb) + '" class="arrival"/>' +
        '<circle cx="' + X(i).toFixed(1) + '" cy="' + Y(p.qty).toFixed(1) + '" r="3" class="arrDot"/>';
    });
    var band = "", inB = false, sx = 0;
    if (opts.windows) series.forEach(function (p, i) {
      var isOut = opts.windows.some(function (w) { return p.date >= w.start && p.date <= w.end; });
      if (isOut && !inB) { inB = true; sx = X(i); }
      if (!isOut && inB) { inB = false; band += '<rect x="' + sx.toFixed(1) + '" y="' + pt + '" width="' + (X(i) - sx).toFixed(1) + '" height="' + (H - pt - pb) + '" class="bandOut"/>'; }
    });
    if (inB) band += '<rect x="' + sx.toFixed(1) + '" y="' + pt + '" width="' + (X(n - 1) - sx).toFixed(1) + '" height="' + (H - pt - pb) + '" class="bandOut"/>';
    var months = "", last = "";
    series.forEach(function (p, i) {
      var m = p.date.slice(0, 7);
      if (m !== last) { last = m; months += '<text x="' + X(i).toFixed(1) + '" y="' + (H - 8) + '" class="axis" text-anchor="middle">' + m.slice(2).replace("-", "/") + "</text>"; }
    });
    var hit = "";
    var step = (W - pl - pr) / Math.max(1, n - 1);
    series.forEach(function (p, i) {
      hit += '<rect x="' + (X(i) - step / 2).toFixed(1) + '" y="' + pt + '" width="' + step.toFixed(1) + '" height="' + (H - pt - pb) + '" fill="transparent"><title>' +
        p.date + " " + (opts.weekday ? ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][E.wd(p.date)] : "") +
        " · " + (opts.label || "数值") + " " + fmt(p.qty) + (p.arrivals ? "，到仓 " + fmt(p.arrivals) : "") + "</title></rect>";
    });
    return '<svg viewBox="0 0 ' + W + " " + H + '" class="chart" preserveAspectRatio="none">' + grid + band +
      '<path d="' + area + '" class="area"/><path d="' + d + '" class="line"/>' + arr + months + hit + "</svg>";
  }
  function barChart(items, w) {
    var W = w || 360, H = 150, pb = 24, pt = 12, bw = (W - 20) / items.length;
    var maxV = Math.max.apply(null, items.map(function (i) { return i.v; }).concat([1]));
    var s = "";
    items.forEach(function (it, i) {
      var h = (H - pt - pb) * (it.v / maxV), x = 10 + i * bw + bw * 0.18, ww = bw * 0.64;
      s += '<rect x="' + x.toFixed(1) + '" y="' + (H - pb - h).toFixed(1) + '" width="' + ww.toFixed(1) + '" height="' + h.toFixed(1) + '" class="bar"/>' +
        '<text x="' + (10 + i * bw + bw / 2).toFixed(1) + '" y="' + (H - 8) + '" class="axis" text-anchor="middle">' + it.k + "</text>" +
        '<text x="' + (10 + i * bw + bw / 2).toFixed(1) + '" y="' + (H - pb - h - 4) + '" class="axis" text-anchor="middle">' + fmt(it.v) + "</text>";
    });
    return '<svg viewBox="0 0 ' + W + " " + H + '" class="chart sm">' + s + "</svg>";
  }

  function kpi(label, val, sub, tone) { return '<div class="card kpiCard' + (tone ? " " + tone : "") + '"><div class="kpiLab">' + label + '</div><div class="kpiVal">' + val + '</div><div class="kpiSub">' + (sub || "") + "</div></div>"; }

  function banners() {
    var s = D.summary;
    return (STATE.rules !== D.forecast ? '<div class="banner">需求系数试算 · 仅当前页面</div>' : "") + '<div class="banner info">库存与入库单 ' + esc(D.meta.builtAt) +
      '　出库日期 ' + esc(s.outboundRange[0]) + ' 至 ' + esc(s.outboundRange[1]) +
      '　海运 ' + s.vessels + ' 柜　采购发运证据 ' + s.purchaseEntries + ' 条</div>';
  }
  function renderTabBar() {
    $("#tabs").innerHTML = [["overview", "可售总览"], ["detail", "单 SKU 详情"], ["sales", "销量与预测"], ["shop", "店铺与平台"], ["plan", "备货建议"], ["data", "数据源与核对"], ["params", "映射与参数中心"], ["algorithm", "算法说明"]]
      .map(function (t) { return '<button class="tab' + (STATE.tab === t[0] ? " on" : "") + '" data-action="tab" data-value="' + t[0] + '">' + t[1] + "</button>"; }).join("");
  }

  /* ---------- 1 可售总览 ---------- */
  function vOverview() {
    var t = E.totals(STATE);
    var all = D.skus.map(skuAll);
    var totalDaily = sum(all, function (r) { return r.rec.daily || 0; });
    var dead = all.filter(function (r) { return r.status.key === "out"; }).length;
    var nearest = all.map(function (r) { return r.pos.nearest; }).filter(function (d) { return d && d >= D.meta.today; }).sort()[0];
    var kpis = '<div class="kpi">' +
      kpi("全仓可售", fmt(t.avail), D.skus.length + " 个 SKU 全美合计，已扣锁定") +
      kpi("全仓在途", fmt(t.inTransit), "入库单待到货（全网）") +
      kpi("全仓头寸", fmt(t.position), "可售 + 在途") +
      kpi("全美预测日均", fmt1(totalDaily), "所有 SKU 预测日均之和") +
      kpi("全仓可售天数", totalDaily > 0 ? fmt1(t.avail / totalDaily) : "—", "可售 ÷ 全美日均；含在途 " + (totalDaily > 0 ? fmt1(t.position / totalDaily) : "—") + " 天") +
      kpi("已断货 SKU", dead + " / " + all.length, "全仓可售 0 且有销量", dead ? "warn" : "") +
      kpi("最近到仓", nearest ? md(nearest) : "—", "在途批次最早到仓日") + "</div>";

    var ctrl = '<div class="ctrl">' +
      '<div class="ctrl-line"><span class="lab">层级</span>' + chip([{ value: "all", label: "全仓 SKU" }, { value: "group", label: "仓组 × SKU" }], STATE.level, "level") + "</div>" +
      '<div class="ctrl-line"><span class="lab">类目</span>' + chip([{ value: "ALL", label: "全部" }].concat(CAT_ORDER.map(function (c) { return { value: c, label: c }; })), STATE.cat, "cat") + "</div>" +
      (STATE.level === "group" ? '<div class="ctrl-line"><span class="lab">仓组</span>' + chip([{ value: "ALL", label: "全部" }].concat(GROUPS.map(function (g) { return { value: g, label: g }; })), STATE.group, "group") + "</div>" : "") +
      '<div class="ctrl-line grow"><input id="q" class="search" type="search" placeholder="搜索 SKU / 名称 / 颜色" value="' + esc(STATE.q) + '"></div>' +
      '<div class="ctrl-line"><span class="lab">排序</span>' + chip([{ value: "risk", label: "风险优先" }, { value: "stockout", label: "断货日" }, { value: "stock", label: "可售多" }], STATE.sort, "sort") + "</div></div>";

    $("#view").innerHTML = banners() + kpis + ctrl + (STATE.level === "all" ? tableAll(tree()) : tableGroup());
  }

  function cellStatus(s) { return '<span class="tag ' + s.key + '">' + s.text + "</span>"; }

  function tableAll(cats) {
    var rows = "", q = STATE.q.toLowerCase();
    cats.forEach(function (c) {
      if (STATE.cat !== "ALL" && c.cat !== STATE.cat) return;
      var catRows = c.rows.filter(function (r) { return !q || (r.sku.sku + r.sku.color + r.sku.name).toLowerCase().indexOf(q) >= 0; });
      if (!catRows.length) return;
      var open = STATE.expand[c.cat] === true;
      rows += '<tr class="grp lvl1" data-action="toggleCat" data-value="' + esc(c.cat) + '">' +
        "<td><span class=\"caret\">" + (open ? "▾" : "▸") + "</span> " + esc(c.cat) + '<span class="sub">' + catRows.length + " 个 SKU · 类目小计</span></td>" +
        "<td>全仓</td>" +
        '<td class="n">' + fmt(c.avail) + '</td><td class="n muted">—</td>' +
        '<td class="n">' + fmt(c.inTransit) + '</td><td class="n">' + fmt(c.position) + "</td>" +
        '<td class="n">' + (c.daily > 0 ? fmt1(c.daily) : "—") + "</td>" +
        '<td class="n">' + (c.daily > 0 ? fmt1(c.position / c.daily) : "—") + "</td>" +
        '<td class="n">' + (c.first ? md(c.first) : "—") + "</td>" +
        "<td>" + (c.known === c.rows.length ? "" : '<span class="tag pending">' + (c.rows.length - c.known) + " 待核</span>") + "</td></tr>";
      if (!open) return;
      c.packs.forEach(function (pk) {
        var pr = pk.rows.filter(function (r) { return catRows.indexOf(r) >= 0; });
        if (!pr.length) return;
        var av = sum(pr, function (r) { return r.pos.avail; }), it = sum(pr, function (r) { return r.pos.inTransit; });
        var dl = sum(pr, function (r) { return r.rec.daily || 0; });
        var fst = pr.filter(function (r) { return !r.status.main; }).map(function (r) { return r.rec.first; }).filter(Boolean).sort()[0];
        var pOpen = STATE.expand[c.cat + "/" + pk.name] === true;
        rows += '<tr class="grp lvl2" data-action="togglePack" data-value="' + esc(c.cat + "/" + pk.name) + '"><td><span class="indent"></span><span class="caret">' + (pOpen ? "▾" : "▸") + "</span> " + esc(pk.name) + '<span class="sub">' + pr.length + " 色 · " + esc(c.cat) + " 小计</span></td><td>全仓</td>" +
          '<td class="n">' + fmt(av) + '</td><td class="n muted">—</td><td class="n">' + fmt(it) + '</td><td class="n">' + fmt(av + it) + "</td>" +
          '<td class="n">' + (dl > 0 ? fmt1(dl) : "—") + '</td><td class="n">' + (dl > 0 ? fmt1((av + it) / dl) : "—") + "</td>" +
          '<td class="n">' + (fst ? md(fst) : "—") + "</td><td></td></tr>";
        if (!pOpen) return;
        pr.forEach(function (r) {
          rows += '<tr data-action="detail" data-sku="' + r.sku.sku + '" class="rowlink">' +
            "<td><b>" + esc(r.sku.sku) + '</b><span class="sub">' + esc(r.sku.name) + "</span></td>" +
            "<td>" + esc(r.sku.color || "—") + "</td>" +
            '<td class="n">' + fmt(r.pos.avail) + '</td><td class="n muted">' + (r.pos.lock ? fmt(r.pos.lock) : "—") + "</td>" +
            '<td class="n">' + (r.pos.inTransit ? fmt(r.pos.inTransit) : "—") + '</td><td class="n"><b>' + fmt(r.pos.position) + "</b></td>" +
            '<td class="n">' + (r.rec.daily === null ? '<span class="pending">待核</span>' : fmtD(r.rec.daily)) + "</td>" +
            '<td class="n">' + (r.rec.coverDays === null ? '<span class="pending">待核</span>' : fmt1(r.rec.coverDays)) + "</td>" +
            '<td class="n">' + (r.status.main ? '<span class="muted">主品可发</span>' : (r.rec.first ? '<span class="' + (r.rec.first <= E.addDays(D.meta.today, 30) ? "dangerT" : "") + '">' + md(r.rec.first) + "</span>" : "—")) + "</td>" +
            "<td>" + cellStatus(r.status) + "</td></tr>";
        });
      });
    });
    if (!rows) rows = '<tr><td colspan="10" class="empty">没有匹配记录</td></tr>';
    else {
      var tot = { avail: 0, it: 0, pos: 0, daily: 0 };
      cats.forEach(function (c) {
        if (STATE.cat !== "ALL" && c.cat !== STATE.cat) return;
        tot.avail += c.avail; tot.it += c.inTransit; tot.pos += c.position; tot.daily += c.daily;
      });
      rows += '<tr class="grp total"><td><b>合计</b><span class="sub">' + (STATE.cat === "ALL" ? "全部类目" : STATE.cat) + ' · 全仓</span></td><td>全仓</td>' +
        '<td class="n"><b>' + fmt(tot.avail) + '</b></td><td class="n muted">—</td><td class="n"><b>' + fmt(tot.it) + '</b></td>' +
        '<td class="n"><b>' + fmt(tot.pos) + '</b></td><td class="n"><b>' + (tot.daily > 0 ? fmt1(tot.daily) : "—") + '</b></td>' +
        '<td class="n"><b>' + (tot.daily > 0 ? fmt1(tot.avail / tot.daily) : "—") + '</b></td><td class="n">—</td><td></td></tr>';
    }
    return '<div class="card"><div class="card-hd"><h2>全仓可售总览</h2><span class="muted">类目 › 装数 › 颜色 三级小计；点类目行折叠</span></div>' +
      '<div class="tablewrap tall"><table class="grid"><thead><tr><th>SKU / 类目</th><th>仓组</th><th class="n">可售</th><th class="n">锁定</th><th class="n">在途</th><th class="n">头寸</th><th class="n">全美日均</th><th class="n">可售天数</th><th class="n">首次断货</th><th>状态</th></tr></thead><tbody>' + rows + "</tbody></table></div>" +
      '<p class="note">全仓头寸 = 全美可售 + 入库单待到货。覆盖天数按当日预测日均折算，断货日按逐日需求和预计到仓日推演。</p></div>';
  }

  function tableGroup() {
    var rows = [];
    D.skus.forEach(function (s) {
      GROUPS.forEach(function (g) {
        var r = skuGroup(s, g);
        if (!r.rec.included) return;
        if (STATE.group !== "ALL" && STATE.group !== g) return;
        rows.push(r);
      });
    });
    if (STATE.cat !== "ALL") rows = rows.filter(function (r) { return r.sku.cat === STATE.cat; });
    if (STATE.q) { var q = STATE.q.toLowerCase(); rows = rows.filter(function (r) { return (r.sku.sku + r.sku.color).toLowerCase().indexOf(q) >= 0; }); }
    rows.sort(function (a, b) { return a.status.k - b.status.k || b.pos.avail - a.pos.avail; });
    var body = rows.map(function (r) {
      return '<tr data-action="detail" data-sku="' + r.sku.sku + '" data-group="' + r.group + '" class="rowlink">' +
        "<td><b>" + esc(r.sku.sku) + '</b><span class="sub">' + esc(r.sku.cat) + " " + esc(r.sku.color) + "</span></td>" +
        "<td>" + r.group + "</td>" +
        '<td class="n">' + fmt(r.pos.avail) + '</td><td class="n muted">' + (r.pos.lock ? fmt(r.pos.lock) : "—") + "</td>" +
        '<td class="n">' + (r.pos.inTransit ? fmt(r.pos.inTransit) : "—") + '</td><td class="n">' + fmt(r.pos.position) + "</td>" +
        '<td class="n">' + (r.rec.daily === null ? "—" : fmtD(r.rec.daily)) + '</td><td class="n">' + (r.rec.coverDays === null ? "—" : fmt1(r.rec.coverDays)) + "</td>" +
        '<td class="n">' + (r.rec.first ? md(r.rec.first) : "—") + "</td><td>" + cellStatus(r.status) + "</td></tr>";
    }).join("") || '<tr><td colspan="10" class="empty">没有匹配记录</td></tr>';
    return '<div class="card"><div class="card-hd"><h2>分仓明细</h2><span class="muted">' + rows.length + " 行 · 口径不变，仅拆到仓</span></div>" +
      '<div class="tablewrap tall"><table class="grid"><thead><tr><th>SKU</th><th>仓组</th><th class="n">可售</th><th class="n">锁定</th><th class="n">在途</th><th class="n">头寸</th><th class="n">分仓日均</th><th class="n">可售天数</th><th class="n">首断</th><th class="n">首次断货</th><th>状态</th></tr></thead><tbody>' + body + "</tbody></table></div>" +
      '<p class="note">分仓日均 = 全美预测日均 × 承接权重。</p></div>';
  }

  /* ---------- 2 单 SKU 详情 ---------- */
  function vDetail() {
    var sku = E.SKU[STATE.sel] || D.skus[0];
    var pick = STATE.group;
    if (pick !== "ALL" && GROUPS.indexOf(pick) < 0) pick = "ALL";
    var all = pick === "ALL";
    var pos = all ? E.positionAll(STATE, sku.sku) : E.position(STATE, sku.sku, pick);
    var rec = all ? E.recommendAll(STATE, sku.sku) : E.recommend(STATE, sku.sku, pick);
    var tl = all ? E.timelineAll(STATE, sku.sku, STATE.params.projectionDays) : E.timeline(STATE, sku.sku, pick, STATE.params.projectionDays);
    var win = tl.windows;
    var alloc = all ? E.allocate(STATE, rec) : null;

    var cats = CAT_ORDER.filter(function (c) { return D.skus.some(function (x) { return x.cat === c; }); });
    var pks = [];
    D.skus.forEach(function (x) { if (x.cat === sku.cat && pks.indexOf(x.pack) < 0) pks.push(x.pack); });
    pks.sort(function (a, b) { return a - b; });
    var colors = D.skus.filter(function (x) { return x.cat === sku.cat && x.pack === sku.pack; });
    var sel = '<div class="ctrl picker">' +
      '<div class="ctrl-line wrap"><span class="lab">类目</span>' + chip(cats.map(function (c) { return { value: c, label: c }; }), sku.cat, "dcat") + "</div>" +
      '<div class="ctrl-line wrap"><span class="lab">装数</span>' + chip(pks.map(function (k) { return { value: sku.cat + "|" + k, label: k + " 个装" }; }), sku.cat + "|" + sku.pack, "dpack") + "</div>" +
      '<div class="ctrl-line wrap"><span class="lab">颜色</span>' + chip(colors.map(function (x) { return { value: x.sku, label: (x.color || "—") + (x.hook && x.hook !== "未注明" ? "·" + x.hook.replace("带", "").replace("个挂钩", "钩") : "") }; }), sku.sku, "dsku") + "</div>" +
      '<div class="ctrl-line wrap"><span class="lab">口径</span>' +
      chip([{ value: "ALL", label: "全部（全仓）" }].concat(GROUPS.map(function (g) { return { value: g, label: g }; })), pick, "detailGroup") + "</div>" +
      '<div class="ctrl-line grow"><span class="lab">已选</span><b>' + esc(sku.sku) + "</b></div></div>";

    var gRows = GROUPS.map(function (g) {
      var p = E.position(STATE, sku.sku, g), r = E.recommend(STATE, sku.sku, g);
      var w = rec.weights ? rec.weights.weights[g] : null;
      return "<tr><td><b>" + g + '</b><span class="sub">' + E.LT[g].total + " 天" + (w === null ? "" : D.stopped.includes(g) ? " · 停发" : " · 承接 " + pct(w)) + "</span></td>" +
        '<td class="n">' + fmt(p.avail) + '</td><td class="n muted">' + (p.lock ? fmt(p.lock) : "—") + "</td>" +
        '<td class="n">' + (p.inTransit ? fmt(p.inTransit) : "—") + '</td><td class="n">' + fmt(p.position) + "</td>" +
        '<td class="n">' + (r.daily === null ? '<span class="pending">待核</span>' : fmtD(r.daily)) + "</td>" +
        '<td class="n">' + (r.coverDays === null ? '<span class="pending">待核</span>' : fmt1(r.coverDays)) + "</td>" +
        '<td class="n">' + (r.first ? (r.beyond ? "预计 " : "") + md(r.first) : "—") + "</td></tr>";
    }).join("");

    var bRows = (pos.batches || []).slice(0, 40).map(function (b) {
      return "<tr><td>" + esc(b.no) + '<span class="sub">' + (b.container || "无柜号") + "</span></td>" +
        '<td class="n">' + fmt(b.qty) + "</td>" +
        '<td class="n">' + (b.portEta ? md(b.portEta) : "—") + "</td>" +
        '<td class="n">' + (b.expected ? md(b.expected) : "—") + "</td>" +
        '<td class="n">' + esc(b.pod || "—") + "</td>" +
        '<td><span class="tag ' + tagKey(b.status) + '">' + b.status + "</span></td>" +
        '<td class="n muted">' + b.conf + "</td>" +
        '<td class="muted">' + esc(b.vessel || "—") + "</td></tr>";
    }).join("") || '<tr><td colspan="8" class="empty">无待到货批次</td></tr>';

    var five = [["待定船", "无船期、无柜号、无入库单"], ["已定船待装柜", "有船名航次/ETA，未开船"], ["在途", "已开船、未到港"], ["已到港未收货", "已到港、入库单未收货"], ["已上架", "已完成上架，并入现货"]]
      .map(function (x) {
        var n = E.BATCHES.filter(function (b) { return b.status === x[0] && (all || b.group === pick); }).length;
        return "<tr><td>" + x[0] + '<span class="sub">' + x[1] + '</span></td><td class="n">' + n + "</td></tr>";
      }).join("");

    var side = '<div class="card"><div class="card-hd"><h2>补货建议</h2><span class="muted">' + (all ? "全仓" : pick) + "</span></div>" +
      '<dl class="kv">' +
      kv("预测日均", rec.daily === null ? "待核" : fmtD(rec.daily), all ? "全美基线 × 趋势 × 当日系数" : "全美预测 × 承接权重") +
      kv("可售天数", rec.coverDays === null ? "待核" : fmt1(rec.coverDays), "可售 ÷ 日均；含在途 " + (rec.coverAll === null ? "—" : fmt1(rec.coverAll) + " 天")) +
      kv("断货日", rec.first ? (rec.beyond ? "预计 " + rec.first : rec.first) : (rec.daily ? "窗口内不断" : "待核"), rec.beyond ? "超出 " + STATE.params.projectionDays + " 天推演窗口" : STATE.params.projectionDays + " 天推演") +
      kv("最晚发运日", rec.latestShip || "待核", "首断 − 提前期 − 发运缓冲") +
      kv("建议量", rec.suggest === null ? "待核" : fmt(rec.suggest) + " 套", all ? "目标水位扣减头寸，与到仓前缺口取大" : "全美建议 × 承接权重，按余数分配") +
      kv(all ? "加权提前期" : "提前期", all ? rec.leadTime + " 天" : E.LT[pick].total + " 天", all && rec.weights ? rec.weights.source : "该仓固定提前期") +
      kv("目标水位", rec.target === null ? "待核" : fmt(rec.target), all ? "提前期、覆盖期及安全垫逐日需求之和" : "全美目标 × 承接权重") + "</dl>" +
      (all && alloc ? allocTable(alloc) : "") +
      '<div class="calc"><b>计算依据</b><ul>' + (rec.reason.length ? rec.reason.map(function (x) { return "<li>" + esc(x) + "</li>"; }).join("") : "<li>按 5.3 / 5.5 公式计算。</li>") +
      (sku.box.innerVolumeM3 ? "<li>箱规：" + esc(sku.box.name) + " 内箱 " + esc(sku.box.innerCm) + " cm = " + sku.box.innerVolumeM3 + " m³。</li>" : "<li>该 SKU 未匹配内箱尺寸，拼柜不计体积。</li>") +
      "</ul></div></div>";

    $("#view").innerHTML = banners() + sel +
      '<div class="card"><div class="card-hd"><h2>' + esc(sku.sku) + '</h2><span class="muted">' + esc(sku.name) + " · " + esc(sku.cat) + " " + esc(sku.color) + " " + esc(sku.hook) + '</span></div>' +
      '<div class="kpi small">' +
      kpi(all ? "全仓可售" : pick + " 可售", fmt(pos.avail), "已扣锁定 " + fmt(pos.lock || 0)) +
      kpi(all ? "全仓在途" : pick + " 在途", fmt(pos.inTransit), "入库单待到货") +
      kpi(all ? "全仓头寸" : pick + " 头寸", fmt(pos.position), "可售 + 在途") +
      kpi("可售天数", rec.coverDays === null ? "待核" : fmt1(rec.coverDays), "可售 ÷ 日均") +
      kpi("含在途天数", rec.coverAll === null ? "待核" : fmt1(rec.coverAll), "头寸 ÷ 日均") + "</div></div>" +
      '<div class="cols"><div>' +
      '<div class="card"><div class="card-hd"><h2>库存与到仓时间轴</h2><span class="muted">' + (all ? "全仓" : pick) + " · " + STATE.params.projectionDays + " 天 · " + (tl.hasDemand ? "日均 " + fmtD(tl.daily) : "无需求") + '</span></div>' +
      lineChart(tl.series, { windows: win, label: "头寸", weekday: true }) +
      '<div class="legend"><span><i class="lg line"></i>头寸走势</span><span><i class="lg arr"></i>批次到仓</span><span><i class="lg band"></i>断货窗口</span></div>' +
      (win.length ? '<p class="note">断货窗口 ' + tl.windows.map(function (w) { return w.start + " → " + w.end + "（" + w.days + " 天）"; }).join("；") + "，累计 " + tl.stockOutDays + " 天，缺口约 " + fmt(tl.gap) + " 套。</p>" : '<p class="note">推演窗口内不断货' + (tl.hasDemand ? "" : "（无出库记录，未扣减）") + "。</p>") + "</div>" +
      '<div class="card"><div class="card-hd"><h2>分仓拆解</h2><span class="muted">全美合计 = 各仓之和</span></div>' +
      '<div class="tablewrap"><table class="grid"><thead><tr><th>仓组</th><th class="n">可售</th><th class="n">锁定</th><th class="n">在途</th><th class="n">头寸</th><th class="n">分仓日均</th><th class="n">可售天数</th><th class="n">首断</th></tr></thead><tbody>' + gRows + "</tbody></table></div></div>" +
      '<div class="card"><div class="card-hd"><h2>待到货批次</h2><span class="muted">' + (all ? "全部仓组" : pick) + " · 入库单 + 海运 DS 柜期</span></div>" +
      '<div class="tablewrap tall"><table class="grid tight"><thead><tr><th>入库单</th><th class="n">本 SKU 数量</th><th class="n">到港</th><th class="n">预计到仓</th><th>目的港</th><th>五档</th><th class="n">置信</th><th>船名航次</th></tr></thead><tbody>' + bRows + "</tbody></table></div></div>" +
      "</div><div class=\"side\">" + side +
      '<div class="card"><div class="card-hd"><h2>在途五档</h2></div>' +
      '<div class="tablewrap"><table class="grid tight"><thead><tr><th>状态</th><th class="n">批次</th></tr></thead><tbody>' + five + "</tbody></table></div>" +
      '<p class="note">只有「已定船待装柜 / 在途 / 已到港未收货」计入头寸。</p></div></div></div>';
  }
  function tagKey(s) { return { "待定船": "planned", "已定船待装柜": "booked", "在途": "transit", "已到港未收货": "arrived", "已上架": "ok" }[s] || "pending"; }
  function kv(k, v, sub) { return "<div><dt>" + k + "</dt><dd>" + v + (sub ? '<span class="sub">' + sub + "</span>" : "") + "</dd></div>"; }
  function allocTable(alloc) {
    var rows = alloc.rows.filter(function (r) { return r.weight > 0 || r.suggest > 0; }).map(function (r) {
      return "<tr><td>" + r.group + '</td><td class="n">' + pct(r.weight) + '</td><td class="n">' + fmt(r.suggest) + '</td><td class="n muted">' + r.leadTime + "</td></tr>";
    }).join("");
    return '<div class="calc"><b>建议量按承接权重落到仓</b><table class="grid tight"><thead><tr><th>仓组</th><th class="n">权重</th><th class="n">建议</th><th class="n">L</th></tr></thead><tbody>' + rows + "</tbody></table></div>";
  }

  /* ---------- 3 销量与预测 ---------- */
  function vSales() {
    var days = {}, tot = 0;
    D.outbound.forEach(function (r) { days[r[0]] = (days[r[0]] || 0) + r[3]; tot += r[3]; });
    var keys = Object.keys(days).sort(), series = [];
    if (keys.length) { var d = keys[0]; while (d <= D.meta.today) { series.push({ date: d, qty: days[d] || 0, arrivals: 0 }); d = E.addDays(d, 1); } }
    var wk = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"].map(function (k, i) {
      var v = 0, c = 0; series.forEach(function (p) { if (E.wd(p.date) === i) { v += p.qty; c++; } });
      return { k: k, v: c ? Math.round(v / c) : 0 };
    });
    var daysCount = STATE.params.demandWindow;
    var winStart = E.addDays(E.CUTOFF, 1-daysCount);
    var last30 = series.filter(function (p) { return p.date >= winStart && p.date <= E.CUTOFF; }).reduce(function (a, b) { return a + b.qty; }, 0);
    var vol = {};
    D.outbound.forEach(function (r) { vol[r[2]] = (vol[r[2]] || 0) + r[3]; });
    var ordered = D.skus.slice().sort(function (a, b) { return (vol[b.sku] || 0) - (vol[a.sku] || 0); });
    var hidden = 0;
    var rows = ordered.map(function (s) {
      var a = E.dailyAvgAll(STATE, s.sku);
      if (!a.ok) { hidden++; return ""; }
      if (a.lastSale && E.diffDays(a.lastSale, D.meta.today) > 60) { hidden++; return ""; }
      var pa = E.positionAll(STATE, s.sku);
      var per = GROUPS.map(function (g) { var d2 = E.dailyAvg(STATE, s.sku, g); return d2.ok ? d2.forecast : 0; });
      return '<tr data-action="detail" data-sku="' + s.sku + '" class="rowlink"><td><b>' + esc(s.sku) + '</b><span class="sub">' + esc(s.cat) + " " + esc(s.color) + "</span></td>" +
        '<td class="n">' + fmt(vol[s.sku] || 0) + '</td><td class="n">' + fmt1(a.base) + '</td><td class="n">' + (Math.round(a.trend * 100) / 100) + (a.short ? '<span class="sub">齐货期不足</span>' : "") + "</td>" +
        '<td class="n"><b>' + fmt1(a.forecast) + "</b></td>" +
        '<td class="n">' + (a.forecast > 0 ? fmt1(pa.avail / a.forecast) : "—") + "</td>" +
        per.map(function (v) { return '<td class="n muted">' + (v ? fmtD(v) : "—") + "</td>"; }).join("") +
        '<td><span class="tag ok">' + (a.model ? "Prophet" : a.restored ? "断货还原" : a.manual ? "手工" : "完整周") + "</span></td></tr>";
    }).join("");

    $("#view").innerHTML = banners() +
      '<div class="kpi">' + kpi("累计出库", fmt(tot) + " 套", keys[0] + " ~ " + D.meta.today) +
      kpi("近 " + daysCount + " 个完整日", fmt(last30), winStart + " ~ " + E.CUTOFF + " · 日均 " + fmt1(last30 / daysCount)) +
      kpi("有出库 SKU", ordered.filter(function (s) { return E.dailyAvgAll(STATE, s.sku).ok; }).length + " / " + D.skus.length, "全仓口径") +
      kpi("预测日均合计", fmt1(ordered.reduce(function (a, s) { var d = E.dailyAvgAll(STATE, s.sku); return a + (d.ok ? d.forecast : 0); }, 0)), "含趋势和当日系数 · 窗口实际日均 " + fmt1(last30 / daysCount)) + "</div>" +
      '<div class="cols"><div class="card"><div class="card-hd"><h2>逐日出库（全仓）</h2><span class="muted">按仓本地时区归日 · 已出库单 · 鼠标悬停看当日</span></div>' + lineChart(series, { label: "出库", weekday: true }) +
      '<p class="note">周六≈0、周日低、周一承接周末订单形成峰值；日均用「周总量 ÷ 7」，不剔除任何一天。</p></div>' +
      '<div class="side"><div class="card"><div class="card-hd"><h2>周内形态</h2></div>' + barChart(wk) + '<p class="note">校验归日时区用。</p></div></div></div>' +
      '<div class="card"><div class="card-hd"><h2>SKU 需求速率（全仓合计 → 分仓结构）</h2><span class="muted">基线 ' + STATE.params.demandWindow + " 天 · 备用趋势 " + STATE.params.trendWindow + " 天 · 封顶 ±" + STATE.params.trendCapPct + "%</span></div>" +
      '<div class="tablewrap tall"><table class="grid"><thead><tr><th>SKU</th><th class="n">累计出库</th><th class="n">基线日均</th><th class="n">趋势</th><th class="n">全美预测日均</th><th class="n">库存可用天数</th>' +
      GROUPS.map(function (g) { return '<th class="n">' + g + "</th>"; }).join("") + "<th>状态</th></tr></thead><tbody>" + rows + "</tbody></table></div>" +
      (hidden ? '<p class="note">已隐藏 ' + hidden + " 个近两个月无销售的 SKU（可能是新品或停售，样本不足不预测）。</p>" : "") +
      '<p class="note">全美基线 × 趋势 × 当日系数 = 全美预测日均。逐日推演应用 Prophet 周内因子。无有效拟合时按截至 ' + E.CUTOFF + ' 的相邻两个窗口计算趋势。分仓日均 = 全美预测日均 × 承接权重。</p></div>';
  }

  /* ---------- 4 店铺与平台 ---------- */
  function vShop() {
    var pl = {}, tot = 0;
    D.outboundPlatform.forEach(function (r) { pl[r[0]] = (pl[r[0]] || 0) + r[2]; tot += r[2]; });
    var items = Object.keys(pl).map(function (k) { return { k: k === "0" ? "未标注(0)" : "编码 " + k, v: pl[k] }; }).sort(function (a, b) { return b.v - a.v; });
    $("#view").innerHTML = banners() +
      '<div class="card"><div class="card-hd"><h2>店铺与平台对照</h2><span class="muted">只作对照，不参与需求计算</span></div>' +
      '<p>中台 MCP 的店铺销量本轮未接入；领星出库单 <code>storeName</code> 全为空，只能拿到平台编码（0 / 1 / 31 / 34 …），无法拆到店铺。</p>' +
      '<p>先给出库的平台结构作为基线：接入后按「出库 1000、店铺可见 800、完成度 80%」计算接入完成度，缺口只展示不解释为丢失。</p>' +
      '<div class="tablewrap"><table class="grid"><thead><tr><th>平台编码</th><th class="n">出库套数</th><th class="n">占比</th></tr></thead><tbody>' +
      items.map(function (x) { return "<tr><td>" + esc(x.k) + '</td><td class="n">' + fmt(x.v) + '</td><td class="n">' + pct(tot ? x.v / tot : null) + "</td></tr>"; }).join("") +
      "</tbody></table></div>" +
      '<p class="note">平台编码与平台名的映射领星未给出可读枚举，需业务确认后再落成店铺维度。</p></div>';
  }

  /* ---------- 5 备货建议 ---------- */
  function vPlan() {
    var covered = 0;
    var recs = D.skus.map(function (s) { return E.recommendAll(STATE, s.sku); }).filter(function (r) {
      if (r.daily === null || r.daily <= 0) return false;
      var main = E.mainOf(r.sku);
      if (main && E.positionAll(STATE, main).position > 0) { covered++; return false; }
      return true;
    });
    var ord = { "已进入断货窗口": 0, "发运日已过": 1, "30 天内断货": 2, "正常": 3, "窗口内不断": 4, "不适用": 9 };
    recs.sort(function (a, b) {
      var d = (ord[a.urgency] === undefined ? 9 : ord[a.urgency]) - (ord[b.urgency] === undefined ? 9 : ord[b.urgency]);
      if (d) return d;
      var af = a.first || "9999", bf = b.first || "9999";
      return af < bf ? -1 : af > bf ? 1 : 0;
    });
    var rows = recs.map(function (r) {
      var cls = r.urgency === "已进入断货窗口" ? "out" : (r.urgency === "发运日已过" || r.urgency === "30 天内断货") ? "soon" : "ok";
      var s = E.SKU[r.sku];
      return '<tr data-action="detail" data-sku="' + r.sku + '" class="rowlink"><td><b>' + esc(r.sku) + '</b><span class="sub">' + esc(s.cat) + " " + esc(s.color) + "</span></td>" +
        '<td class="n">' + fmtD(r.daily) + '</td><td class="n">' + fmt(r.position) + '</td><td class="n">' + (r.coverDays === null ? "—" : fmt1(r.coverDays)) + "</td>" +
        '<td class="n">' + (r.first ? (r.beyond ? "预计 " : "") + md(r.first) : "—") + '</td><td class="n">' + (r.latestShip ? md(r.latestShip) : "—") + "</td>" +
        '<td class="n"><b>' + (r.suggest === null ? "—" : fmt(r.suggest)) + "</b></td>" +
        "<td>" + (r.weights ? GROUPS.map(function (g) { return pct(r.weights.weights[g]); }).join(" / ") : "—") + "</td>" +
        '<td><span class="tag ' + cls + '">' + r.urgency + "</span></td></tr>";
    }).join("");

    var byGroup = {};
    recs.forEach(function (r) {
      if (!r.suggest) return;
      E.allocate(STATE,r).rows.forEach(function (row) {
        var g = row.group, q = row.suggest;
        if (q <= 0) return;
        var o = byGroup[g] || (byGroup[g] = { group: g, items: [], volume: 0, missing: 0, qty: 0 });
        var box = E.SKU[r.sku].box;
        o.items.push({ sku: r.sku, qty: q, vol: box.innerVolumeM3 ? q * box.innerVolumeM3 : null, first: r.first });
        o.qty += q;
        if (box.innerVolumeM3) o.volume += q * box.innerVolumeM3; else o.missing++;
      });
    });
    var consHtml = Object.keys(byGroup).map(function (g) {
      var o = byGroup[g];
      var containers = o.missing ? null : Math.max(1, Math.ceil(o.volume / STATE.params.containerVolume));
      o.items.sort(function (a, b) { var af = a.first || "9999", bf = b.first || "9999"; return af < bf ? -1 : af > bf ? 1 : b.qty - a.qty; });
      return '<div class="card sub"><div class="card-hd"><h3>' + g + "</h3><span class=\"muted\">" + fmt(o.qty) + " 套 · " +
        (containers ? "合计 " + E.r2(o.volume) + " m³ ≈ " + E.r2(o.volume / STATE.params.containerVolume) + " 柜 → 建议 " + containers + " × 40HQ，柜内装载率 " + pct(o.volume / (containers * STATE.params.containerVolume)) : "部分 SKU 无箱规，装载率待核") + "</span></div>" +
        '<div class="tablewrap"><table class="grid tight"><thead><tr><th>SKU</th><th class="n">建议量</th><th class="n">体积 m³</th><th class="n">首断</th></tr></thead><tbody>' +
        o.items.map(function (i) { return "<tr><td>" + esc(i.sku) + '</td><td class="n">' + fmt(i.qty) + '</td><td class="n">' + (i.vol ? E.r2(i.vol) : "待箱规") + '</td><td class="n">' + (i.first ? md(i.first) : "—") + "</td></tr>"; }).join("") +
        "</tbody></table></div></div>";
    }).join("") || '<p class="note">没有待补量。</p>';

    $("#view").innerHTML = banners() +
      '<div class="card"><div class="card-hd"><h2>断货预警与建议（全仓口径）</h2><span class="muted">' + recs.length + " 个 SKU · 按紧急度排序</span><button class=\"btn small\" data-action=\"export\">导出 CSV</button></div>" +
      '<div class="tablewrap tall"><table class="grid"><thead><tr><th>SKU</th><th class="n">全美日均</th><th class="n">头寸</th><th class="n">可售天数</th><th class="n">断货日</th><th class="n">最晚发运</th><th class="n">建议量</th><th>权重 ' + GROUPS.map(esc).join('/') + '</th><th>紧急度</th></tr></thead><tbody>' + rows + "</tbody></table></div>" +
      '<p class="note">建议量取逐日需求合计扣减头寸与首次到仓前缺口的较大值，按装数向上取整。' +
      (covered ? " 另有 " + covered + " 个副 SKU（同系列同装数同颜色、挂钩数更少）断货但主 SKU 有货，可由主品同仓发货，不出补货建议。" : "") + "</p></div>" +
      '<div class="card"><div class="card-hd"><h2>按仓承接与拼柜</h2><span class="muted">全仓建议量按权重落到目的仓，再按内箱体积校验 70 m³</span></div>' + consHtml +
      '<p class="note">分仓建议按实际出库占比分配，停发仓份额按配置转分。</p></div>';
  }

  /* ---------- 6 数据源与核对 ---------- */
  function vData() {
    var cc = E.crossCheck(STATE);
    var levels = {}, pairs = Object.keys(cc.pairs).map(function (k) { return cc.pairs[k]; });
    pairs.forEach(function (p) { levels[p.level] = (levels[p.level] || 0) + 1; });
    var src = D.meta.sources.map(function (s) {
      return "<tr><td><b>" + esc(s.name) + '</b><span class="sub">' + esc(s.api) + "</span></td><td>" + esc(s.scope) + '</td><td class="muted">' + esc(s.at) + "</td></tr>";
    }).join("");
    var ct = cc.containers.map(function (x) {
      var cls = x.level === "容差内" ? "ok" : x.level === "仅入库单" ? "pending" : "soon";
      return "<tr><td><b>" + esc(x.container) + '</b><span class="sub">' + esc(x.vessel || "无船名") + "</span></td><td>" + esc(x.group) + "</td>" +
        '<td class="n">' + fmt(x.inbound) + '</td><td class="n">' + (x.purchase ? fmt(x.purchase) : "—") + "</td>" +
        '<td class="n">' + (x.diff === null ? "—" : (x.diff > 0 ? "+" : "") + fmt(x.diff)) + "</td>" +
        '<td class="n">' + (x.vesselEta ? md(x.vesselEta) : "—") + '</td><td class="n">' + (x.expected ? md(x.expected) : "—") + "</td>" +
        '<td class="n">' + (x.vesselGap === null ? "—" : (x.vesselGap > 0 ? "+" : "") + x.vesselGap + " 天") + "</td>" +
        '<td><span class="tag ' + cls + '">' + x.level + "</span></td></tr>";
    }).join("");
    var orphans = cc.orphans.slice(0, 30).map(function (o) {
      return "<tr><td>" + esc(o.container) + '</td><td class="n">' + fmt(o.qty) + "</td><td>" + esc(Object.keys(o.cats).join("、")) + "</td></tr>";
    }).join("");
    var q = D.quality.map(function (x) {
      return "<tr><td>" + esc(x.item) + '</td><td><span class="tag ' + (x.level === "高" ? "out" : x.level === "中" ? "soon" : "ok") + '">' + x.level + "</span></td><td>" + esc(x.detail) + '</td><td class="muted">' + esc(x.handling) + "</td></tr>";
    }).join("");

    $("#view").innerHTML = banners() +
      '<div class="kpi">' + kpi("SKU", D.summary.skuCount, "库存/在途/出库并集") +
      kpi("库存接口 vs 入库单", levels["一致"] + " 一致", "另有 " + (levels["容差内"] || 0) + " 项容差内", "ok") +
      kpi("柜级差异", cc.containers.filter(function (x) { return x.level !== "容差内" && x.level !== "仅入库单"; }).length + " 柜", "采购证据不全 / 入库少于采购", "warn") +
      kpi("采购有柜无入库单", cc.orphans.length + " 柜", "已下单未建入库单或历史已到仓", "warn") +
      kpi("到港/到仓冲突", cc.containers.filter(function (x) { return x.conflict; }).length + " 柜", "海运 ETA 与入库单差 ≥3 天", "warn") + "</div>" +
      '<div class="card"><div class="card-hd"><h2>数据源与抓取</h2><span class="muted">六路来源，全部只读</span></div>' +
      '<div class="tablewrap"><table class="grid"><thead><tr><th>来源</th><th>口径与范围</th><th>时间</th></tr></thead><tbody>' + src + "</tbody></table></div></div>" +
      '<div class="card"><div class="card-hd"><h2>四方交叉验证</h2></div><ul class="gaps">' +
      "<li><b>在途核对（部分收货按未收数量计入）</b>：" + levels["一致"] + " 项完全相等，" + (levels["容差内"] || 0) + " 项在 ±" + STATE.params.tolerancePct + "% 内，合计 " + fmt(D.summary.stockTrans) + " 套。</li>" +
      "<li><b>柜级差异不直接判超发</b>：仅计入已确认销售套数的采购发运证据。</li>" +
      "<li><b>采购有柜、入库单无记录</b>：" + cc.orphans.length + " 柜（" + fmt(cc.orphans.reduce(function (a, b) { return a + b.qty; }, 0)) + " 套），可能是已下单未建入库单或历史已到仓，需人工确认。</li>" +
      "<li><b>状态冲突</b>：" + cc.containers.filter(function (x) { return x.conflict; }).length + " 个柜海运 ETA 与预计到仓相差 ≥3 天。</li></ul>" +
      '<p class="note">任何一方缺失都预警；±5% 容差内只记录不提示。</p></div>' +
      '<div class="card"><div class="card-hd"><h2>柜级核对</h2><span class="muted">' + cc.containers.length + " 柜</span></div>" +
      '<div class="tablewrap tall"><table class="grid tight"><thead><tr><th>柜号</th><th>仓组</th><th class="n">入库单件数</th><th class="n">采购套数</th><th class="n">差异</th><th class="n">海运 ETA</th><th class="n">预计到仓</th><th class="n">差值</th><th>结论</th></tr></thead><tbody>' + ct + "</tbody></table></div></div>" +
      '<div class="card"><div class="card-hd"><h2>采购有柜、入库单无记录</h2><span class="muted">缺失预警</span></div>' +
      '<div class="tablewrap tall"><table class="grid tight"><thead><tr><th>柜号</th><th class="n">采购套数</th><th>类目</th></tr></thead><tbody>' + orphans + "</tbody></table></div></div>" +
      '<div class="card"><div class="card-hd"><h2>数据质量清单</h2><span class="muted">' + D.quality.length + " 条</span></div>" +
      '<div class="tablewrap"><table class="grid"><thead><tr><th>项</th><th>级别</th><th>说明</th><th>处理</th></tr></thead><tbody>' + q + "</tbody></table></div></div>";
  }

  /* ---------- 7 映射与参数 ---------- */
  function vParams() {
    var p = STATE.params;
    var pf = [["coverage", "覆盖期（天）", "标准覆盖"], ["pad", "安全垫（天）", "计入目标水位"],
      ["demandWindow", "需求基础窗口（天）", "全仓月均"], ["trendWindow", "趋势窗口（天）", "封顶 ±" + p.trendCapPct + "%"],
      ["shipBuffer", "发运缓冲（天）", "全局"], ["containerVolume", "整柜容积（m³）", "理论校验"],
      ["tolerancePct", "数量容差（%）", "交叉验证"], ["soldOutValidDays", "断货判定有效日", "连续 0 出库"],
      ["projectionDays", "推演窗口（天）", "时间轴长度"]]
      .concat(D.targets.map(function (t,i) { return ["split"+i, "停发仓 → " + esc(t.group), "承接比例"]; }))
      .map(function (x) {
        var step = x[0].startsWith("split") ? "0.01" : "1";
        return "<tr><td>" + x[1] + '<span class="sub">' + x[2] + '</span></td><td class="n"><input class="num" data-param="' + x[0] + '" type="number" step="' + step + '" value="' + p[x[0]] + '"></td><td class="muted">' + D.defaults[x[0]] + "</td></tr>";
      }).join("");

    var ltf = D.leadTime.map(function (l, i) {
      return "<tr><td>" + l.group + "</td>" + ["prep", "sea", "port2pick", "pick2shelf"].map(function (k) {
        return '<td class="n"><input class="num" data-lt="' + i + '" data-k="' + k + '" type="number" value="' + l[k] + '" min="0"></td>';
      }).join("") + '<td class="n"><b>' + (l.prep + l.sea + l.port2pick + l.pick2shelf) + "</b></td></tr>";
    }).join("");

    var mapf = D.skus.map(function (s) {
      var o = STATE.overrides[s.sku] || {};
      var w = E.weights(STATE, s.sku);
      return "<tr><td><b>" + esc(s.sku) + '</b><span class="sub">' + esc(s.name) + "</span></td><td>" + esc(s.cat) + "</td>" +
        '<td class="n">' + (s.pack || "—") + "</td><td>" + esc(s.color || "—") + "</td><td>" + esc(s.hook) + "</td>" +
        "<td>" + (s.box.innerVolumeM3 ? esc(s.box.innerCm) + '<span class="sub">' + s.box.innerVolumeM3 + " m³</span>" : '<span class="tag soon">待核</span>') + "</td>" +
        "<td>" + GROUPS.map(function (g) { return '<span class="sub">' + g + " " + pct(w.weights[g]) + "</span>"; }).join("") + "</td>" +
        '<td><select class="sel" data-ov="lifecycle" data-sku="' + s.sku + '">' + ["待核", "在售", "清仓", "停售", "新品"].map(function (x) { return "<option" + ((o.lifecycle || "待核") === x ? " selected" : "") + ">" + x + "</option>"; }).join("") + "</select></td>" +
        '<td class="n"><input class="num sm" data-ov="manual" data-sku="' + s.sku + '" type="number" step="0.1" placeholder="自动" value="' + (STATE.manual["ALL|" + s.sku] ?? "") + '"></td></tr>';
    }).join("");

    var logs = STATE.log.length ? STATE.log.map(function (l) { return '<tr><td class="muted">' + l.ts + "</td><td>" + esc(l.what) + '</td><td class="n">' + esc(l.a) + '</td><td class="n">' + esc(l.b) + "</td></tr>"; }).join("") : '<tr><td colspan="4" class="empty">暂无人工变更</td></tr>';

    $("#view").innerHTML = banners() +
      '<div class="card"><div class="card-hd"><h2>参数中心</h2><span class="muted">' + (canSimulate ? "试算仅在当前页面生效" : "只读") + '</span><button class="btn ghost small" data-action="reset">恢复默认</button></div>' +
      '<div class="tablewrap"><table class="grid"><thead><tr><th>参数</th><th class="n">当前值</th><th>默认</th></tr></thead><tbody>' + pf + "</tbody></table></div>" +
      '<p class="note">停发仓 ' + (D.stopped.map(esc).join("、") || "无") + '。转分比例按合计归一。</p></div>' +
      '<div class="card"><div class="card-hd"><h2>提前期四段（天）</h2></div>' +
      '<div class="tablewrap"><table class="grid tight"><thead><tr><th>仓组</th><th class="n">备货等船</th><th class="n">开船到港</th><th class="n">到港到提柜</th><th class="n">提柜到上架</th><th class="n">合计</th></tr></thead><tbody>' + ltf + "</tbody></table></div></div>" +
      '<div class="card"><div class="card-hd"><h2>SKU 映射、箱规与承接权重</h2><span class="muted">解码自 OMS SKU；箱规挂采购尺寸表</span></div>' +
      '<div class="tablewrap tall"><table class="grid"><thead><tr><th>SKU</th><th>类目</th><th class="n">装数</th><th>颜色</th><th>挂钩</th><th>内箱</th><th>承接权重</th><th>生命周期</th><th class="n">手工全仓基线日均</th></tr></thead><tbody>' + mapf + "</tbody></table></div>" +
      '<p class="note">箱规缺失的 SKU 不计入体积。</p></div>' +
      '<div class="card"><div class="card-hd"><h2>变更留痕</h2><span class="muted">' + STATE.log.length + " 条</span></div>" +
      '<div class="tablewrap"><table class="grid tight"><thead><tr><th>时间</th><th>对象</th><th class="n">原值</th><th class="n">新值</th></tr></thead><tbody>' + logs + "</tbody></table></div></div>";
  }

  function exportCsv() {
    var rows = [["SKU", "名称", "全美日均", "全仓可售", "全仓在途", "全仓头寸", "覆盖天数", "首断", "最晚发运", "建议量", ...GROUPS.map(function (g) { return g+"权重"; }), "紧急度"]];
    D.skus.forEach(function (s) {
      var r = E.recommendAll(STATE, s.sku);
      if (r.daily === null) return;
      rows.push([s.sku, s.name, E.r1(r.daily), r.avail, r.inTransit, r.position, r.coverDays === null ? "" : r.coverDays,
        r.first || "", r.latestShip || "", r.suggest === null ? "" : r.suggest,
        ...GROUPS.map(function (g) { return pct(r.weights.weights[g]); }), r.urgency]);
    });
    var csv = "\ufeff" + rows.map(function (r) { return r.map(function (x) { return '"' + String(x).replace(/"/g, '""') + '"'; }).join(","); }).join("\n");
    var a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    a.download = "备货建议_全仓_" + D.meta.today + ".csv"; a.click();
    toast("已导出 " + (rows.length - 1) + " 行（全仓口径）");
  }

  function keepActiveTabVisible() {
    var active = $("#tabs .on"), tabs = $("#tabs");
    if (active && tabs.scrollWidth > tabs.clientWidth) {
      tabs.scrollLeft += active.getBoundingClientRect().left - tabs.getBoundingClientRect().left - (tabs.clientWidth-active.offsetWidth)/2;
    }
  }
  listen(window, "resize", keepActiveTabVisible);
  function setTab(v) { STATE.tab = v; try { location.hash = v; } catch (e) { } render(false); }
  function render(keepScroll) {
    var keep = keepScroll !== false;
    var keepY = keep ? (window.scrollY || 0) : 0;
    var wraps = keep ? Array.prototype.map.call(document.querySelectorAll("#view .tablewrap"), function (w) { return w.scrollTop; }) : [];
    renderTabBar();
    keepActiveTabVisible();
    if (STATE.tab === "overview") vOverview();
    else if (STATE.tab === "detail") vDetail();
    else if (STATE.tab === "sales") vSales();
    else if (STATE.tab === "shop") vShop();
    else if (STATE.tab === "plan") vPlan();
    else if (STATE.tab === "data") vData();
    else if (STATE.tab === "algorithm") window.renderAlgorithm($("#view"), E, STATE, esc, canSimulate);
    else {
      vParams();
      if (!canSimulate) {
        document.querySelectorAll("#view [data-param], #view [data-lt], #view [data-ov]").forEach(function (el) { el.disabled = true; });
        $('#view [data-action="reset"]').remove();
      }
    }
    if (STATE.tab === "params" || STATE.tab === "sales") forecast.mount($("#view .banner.info"));
    if (keep && wraps.length) {
      var now = document.querySelectorAll("#view .tablewrap");
      for (var i = 0; i < now.length && i < wraps.length; i++) now[i].scrollTop = wraps[i];
    }
    window.scrollTo(0, keepY);
  }

  listen(document, "click", function (e) {
    var el = e.target.closest("[data-action]");
    if (!el) return;
    var a = el.getAttribute("data-action"), v = el.getAttribute("data-value");
    if (a === "tab") setTab(v);
    else if (a === "level") { STATE.level = v; render(); }
    else if (a === "cat") { STATE.cat = v; render(); }
    else if (a === "group") { STATE.group = v; render(); }
    else if (a === "sort") { STATE.sort = v; render(); }
    else if (a === "detailGroup") { STATE.group = v; render(); }
    else if (a === "dcat") {
      var first = D.skus.filter(function (x) { return x.cat === v; }).sort(function (x, y) { return (x.pack || 0) - (y.pack || 0) || (x.color || "").localeCompare(y.color || ""); })[0];
      if (first) STATE.sel = first.sku;
      render();
    }
    else if (a === "dpack") {
      var p = v.split("|"), cand = D.skus.filter(function (x) { return x.cat === p[0] && String(x.pack) === p[1]; });
      if (cand.length) STATE.sel = cand[0].sku;
      render();
    }
    else if (a === "dsku") { STATE.sel = v; render(); }
    else if (a === "toggleCat") { STATE.expand[v] = STATE.expand[v] !== true; render(); }
    else if (a === "togglePack") { STATE.expand[v] = STATE.expand[v] !== true; render(); }
    else if (a === "detail") { STATE.sel = el.getAttribute("data-sku"); var g = el.getAttribute("data-group"); if (g) STATE.group = g; setTab("detail"); }
    else if (a === "export") exportCsv();
    else if (a === "reset" && canSimulate) { STATE.params = E.defaults(); toast("已恢复默认参数"); render(); }
  });
  listen(document, "input", function (e) {
    if (e.target.id === "q") {
      STATE.q = e.target.value; var v = e.target.value; render();
      var q = $("#q"); if (q) { q.focus(); q.setSelectionRange(v.length, v.length); }
    }
  });
  listen(document, "change", function (e) {
    var t = e.target;
    if (!canSimulate || t.id === "skuSel") { return; }
    if (t.dataset.param) {
      var k = t.dataset.param, old = STATE.params[k], val = Number(t.value);
      var max = {demandWindow:365,trendWindow:28,projectionDays:730,tolerancePct:100};
      if (!t.value || !Number.isFinite(val) || val < 0 || val > (max[k] || 3650) ||
          (["demandWindow","trendWindow","projectionDays","soldOutValidDays","containerVolume"].includes(k) && val < 1) ||
          (k.startsWith("split") ? val > 1 : !Number.isInteger(val))) {
        t.value = old; toast("参数超出范围",true); return;
      }
      STATE.params[k] = val; logIt("参数 " + k, old, val); render(); return;
    }
    if (t.dataset.lt !== undefined) {
      var i = +t.dataset.lt, key = t.dataset.k, o = D.leadTime[i][key];
      if (!t.value || !t.checkValidity() || +t.value > 3650) { t.value=o; return; }
      D.leadTime[i][key] = Number(t.value);
      E.LT[D.leadTime[i].group] = Object.assign({}, D.leadTime[i], { total: D.leadTime[i].prep + D.leadTime[i].sea + D.leadTime[i].port2pick + D.leadTime[i].pick2shelf });
      logIt("提前期 " + D.leadTime[i].group + "." + key, o, t.value); render(); return;
    }
    if (t.dataset.ov) {
      var sid = t.dataset.sku, f = t.dataset.ov;
      if (f === "manual") {
        var key2 = "ALL|" + sid, prev = STATE.manual[key2];
        if (t.value && (+t.value < 0 || !Number.isFinite(+t.value))) { render(); return; }
        if (t.value === "") delete STATE.manual[key2]; else STATE.manual[key2] = Number(t.value);
        logIt("手工全仓基线日均 " + sid, prev === undefined ? "自动" : prev, t.value === "" ? "自动" : t.value);
      } else {
        var ov = STATE.overrides[sid] || (STATE.overrides[sid] = {});
        var oldv = ov[f]; ov[f] = t.value; logIt("生命周期 " + sid, oldv || "待核", t.value);
      }
      render();
    }
  });

  var h0 = String(location.hash || "").replace("#", "");
  if (TABS.indexOf(h0) >= 0) STATE.tab = h0;
  listen(window, "hashchange", function () {
    var h = String(location.hash || "").replace("#", "");
    if (TABS.indexOf(h) >= 0 && h !== STATE.tab) { STATE.tab = h; render(false); }
  });
  render();
})();
