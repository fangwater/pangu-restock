/* Pangu 备货系统 · 数据启动器
 * 本地双击：加载 assets/data.js（window.PANGU_DATA）。
 * 线上：从同源 api/state 读取 pangu-restock 截面，转换为本地应用使用的数据结构后启动。
 * 只做数据适配与加载，不包含业务内容或类目/仓库常量。
 */
(function () {
  "use strict";

  function legacyTime(iso) {
    if (!iso) return "";
    var s = String(iso);
    if (s.length === 10) return s;
    var m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})/);
    if (!m) return s;
    if (m[2] === "00:00:00") return m[1];
    return m[1] + " " + m[2];
  }
  function localDate(iso, midnightAsDate) {
    if (!iso) return "";
    var s = String(iso);
    var m = s.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}:\d{2}))?/);
    if (!m) return s;
    if (midnightAsDate && (!m[2] || m[2] === "00:00:00")) return m[1];
    return m[1] + (m[2] ? " " + m[2] : "");
  }

  /* 把 pangu-restock 完整截面转换为本地备货系统使用的数据结构 */
  function fromState(s) {
    if (!s || !s.config || !s.skus) throw new Error("截面结构不完整");
    var cfg = s.config;
    var catName = {};
    (cfg.categories || []).forEach(function (c) { catName[c.id] = c.name; });
    var whs = {};
    (cfg.warehouses || []).forEach(function (w) { whs[w.code] = w; });
    var groups = (cfg.groups || []).slice().sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
    var groupKeys = groups.map(function (g) { return g.key; });

    var groupsLegacy = groups.map(function (g) {
      var codes = (cfg.warehouses || []).filter(function (w) { return w.group === g.key; }).map(function (w) { return w.code; });
      return {
        key: g.key,
        code: g.code || codes.join("、"),
        ports: Array.isArray(g.ports) ? g.ports.join("、") : (g.ports || ""),
        tz: g.timezone || g.tz || ""
      };
    });
    var leadTime = groups.map(function (g) {
      var t = g.leadTime || {};
      return { group: g.key, prep: +t.prep || 0, sea: +t.sea || 0, port2pick: +t.port2pick || 0, pick2shelf: +t.pick2shelf || 0 };
    });
    if (Array.isArray(s.leadTimeOrder) && s.leadTimeOrder.length) {
      var ltRank = {};
      s.leadTimeOrder.forEach(function (k, i) { ltRank[k] = i; });
      leadTime.sort(function (a, b) {
        var ra = ltRank[a.group] === undefined ? 999 : ltRank[a.group];
        var rb = ltRank[b.group] === undefined ? 999 : ltRank[b.group];
        return ra - rb;
      });
    }
    var p = cfg.params || {};
    var defaults = {};
    [
      "coverage", "pad", "demandWindow", "trendWindow", "anchorWindow", "shipBuffer",
      "containerVolume", "tolerancePct", "freeRent", "newProductDays", "trendCapPct",
      "minDailyForTrend", "soldOutValidDays", "projectionDays"
    ].forEach(function (k) { if (p[k] !== undefined) defaults[k] = p[k]; });
    var tp = cfg.transferPolicy || {};
    var stopped = tp.stoppedGroups || [];
    var targets = tp.targets || [];
    targets.forEach(function (t, i) { defaults["split" + i] = t.ratio; });

    // Only dates complete in every warehouse can enter share and trend windows.
    var fetched = ((s.meta || {}).sources || []).find(function (x) { return x.code === "oms.outbound"; });
    var at = new Date((fetched && fetched.fetchedAt) || (s.meta || {}).generatedAt);
    var localToday = s.date;
    if (isFinite(at.getTime())) {
      new Set((cfg.warehouses || []).map(function (w) { return w.timezone; })).forEach(function (zone) {
        if (!zone) return;
        try {
          var day = new Intl.DateTimeFormat("sv-SE", {timeZone:zone}).format(at);
          if (day < localToday) localToday = day;
        } catch (_) { /* Unknown source time zone: retain snapshot cutoff. */ }
      });
    }

    var boxById = {};
    (s.boxSpecs || []).forEach(function (b) { boxById[b.id] = b; });
    function boxOf(id) {
      var b = id && boxById[id];
      if (!b) return { name: "", innerCm: null, innerVolumeM3: null, innerBoxesPer70Cbm: null, basis: "无匹配箱规" };
      var cm = b.innerCm || [b.innerLengthCm, b.innerWidthCm, b.innerHeightCm].filter(function (v) { return v != null && v !== ""; }).join("*");
      return {
        name: b.name || "",
        innerCm: cm || null,
        innerVolumeM3: b.innerVolumeM3,
        innerBoxesPer70Cbm: b.container70M3InnerBoxes != null ? b.container70M3InnerBoxes : b.innerBoxesPer70Cbm,
        basis: b.source || "采购尺寸规格表·内箱"
      };
    }

    var stockBySku = {};
    (s.stock || []).forEach(function (r) {
      var w = whs[r.warehouseCode];
      if (!w) return;
      var byGroup = stockBySku[r.sku] || (stockBySku[r.sku] = {});
      var cur = byGroup[w.group];
      if (!cur) cur = byGroup[w.group] = { avail: 0, lock: 0, trans: 0 };
      cur.avail += (+r.available || 0);
      cur.lock += (+r.locked || 0);
      cur.trans += (+r.transit || 0);
    });
    var skus = (s.skus || []).map(function (x) {
      var stock = {};
      groupKeys.forEach(function (g) {
        var v = (stockBySku[x.sku] || {})[g];
        stock[g] = v ? { avail: v.avail, lock: v.lock, trans: v.trans } : null;
      });
      return {
        sku: x.sku,
        name: x.name || "",
        categoryId: x.categoryId,
        cat: catName[x.categoryId] || x.categoryId,
        pack: x.pack,
        color: x.color || "",
        hook: x.hookText || x.hook || "未注明",
        size: x.size || "",
        fam: x.fam || "",
        stock: stock,
        box: boxOf(x.boxSpecId)
      };
    });

    var inbound = (s.inboundOrders || []).map(function (o) {
      return {
        no: o.inboundNo,
        wh: o.warehouseCode,
        group: o.group,
        status: o.status,
        statusName: o.statusName || "",
        expected: o.expectedDate || "",
        received: o.receivedAt || "",
        shelf: o.shelvedAt || "",
        created: o.created || "",
        remark: o.remark || "",
        container: o.containerNo || "",
        vessel: o.vessel || "",
        portEta: (o.portEtaRaw !== undefined ? (o.portEtaRaw || "") : (o.portEta || "")),
        vesselEta: o.vesselEta || "",
        vesselEtd: o.etd || "",
        pod: o.pod || "",
        vesselSrc: o.vesselSrc || "",
        purchaseQty: o.purchaseQty == null ? null : o.purchaseQty,
        lines: (o.lines || []).map(function (l) { return { sku: l.sku, qty: l.qty, received: l.received || 0 }; }),
        qty: o.qty
      };
    });

    var outbound = (s.outboundDaily || []).map(function (r) { return [r.date, r.group, r.sku, r.qty]; });
    var platMap = {}, platOrder = [];
    (s.outboundPlatformDaily || []).forEach(function (r) {
      var k = r.platformCode + "\u0000" + r.group;
      if (!platMap[k]) { platMap[k] = { code: r.platformCode, group: r.group, qty: 0 }; platOrder.push(k); }
      platMap[k].qty += r.qty;
    });
    platOrder.sort();
    var outboundPlatform = platOrder.map(function (k) { var v = platMap[k]; return [v.code, v.group, v.qty]; });

    var vessels = (s.vessels || []).map(function (v) {
      return {
        container: v.containerNo, bl: v.blNo || "", pod: v.pod || "", etd: v.etd || "", eta: v.eta || "",
        vessel: v.vessel || "", voyage: v.voyage || "", carrier: v.carrier || null,
        status: v.status || "", src: v.source || ""
      };
    });
    var purchases = (s.purchases || []).map(function (x) {
      return {
        container: x.containerNo, contract: x.contractNo || "", category: x.category || "",
        pack: x.pack == null ? "" : x.pack, qty: x.qty, supplier: x.supplier || "",
        status: x.status || ""
      };
    });
    var lvl = { high: "高", medium: "中", low: "低" };
    var quality = (s.quality || []).map(function (q) {
      return { level: lvl[q.level] || q.level, item: q.item, detail: q.detail, handling: q.handling || "" };
    });

    var summary = s.summary;
    if (!summary) {
      var avail = 0, lock = 0, trans = 0;
      (s.stock || []).forEach(function (r) { avail += +r.available || 0; lock += +r.locked || 0; trans += +r.transit || 0; });
      var dates = outbound.map(function (r) { return r[0]; }).sort();
      summary = {
        skuCount: skus.length,
        inventoryRows: (s.stock || []).length,
        inboundOrders: inbound.length,
        inboundPending: inbound.filter(function (o) { return o.status === 1 || o.status === 2; }).length,
        inboundShelved: inbound.filter(function (o) { return o.status === 4; }).length,
        vessels: vessels.length,
        purchaseEntries: purchases.length,
        outboundOrders: null,
        outboundRows: outbound.length,
        outboundRange: dates.length ? [dates[0], dates[dates.length - 1]] : ["", ""],
        stockAvail: avail, stockLock: lock, stockTrans: trans,
        inboundQty: inbound.filter(function (o) { return o.status === 1 || o.status === 2; }).reduce(function (a, o) { return a + o.qty - (o.status === 2 ? o.lines.reduce(function(sum,l){ return sum + l.received; },0) : 0); }, 0)
      };
    }

    var meta = s.meta || {};
    var sources = (meta.sources || []).map(function (x) {
      return { name: x.name, api: x.api || "", scope: x.scope || "", at: localDate(x.fetchedAt, true) };
    });
    var legacy = {
      meta: {
        module: "Pangu 备货系统",
        version: "v1.3",
        builtAt: localDate(meta.generatedAt || ""),
        today: s.date, localToday: localToday,
        sources: sources
      },
      categoryOrder: (cfg.categories || []).slice().sort(function(a,b) {
        return (a.order || 0) - (b.order || 0);
      }).map(function(c) { return c.name; }),
      categories: cfg.categories || [],
      seasonFactors: cfg.seasonFactors || [],
      stopped: Array.from(new Set(stopped.concat(groups.filter(function(g) { return g.stopShip; }).map(function(g) { return g.key; })))),
      targets: targets,
      groups: groupsLegacy,
      leadTime: leadTime,
      defaults: defaults,
      skus: skus,
      inventory: (s.stock || []).map(function (r) {
        var w = whs[r.warehouseCode] || {};
        return {
          sku: r.sku, subject: r.subject, wh: r.warehouseCode, group: w.group || "",
          avail: r.available, lock: r.locked, trans: r.transit == null ? 0 : r.transit,
          operateTime: localDate(r.operateTime || "")
        };
      }),
      inbound: inbound,
      vessels: vessels,
      purchases: purchases,
      quality: quality,
      summary: summary,
      outbound: outbound,
      outboundPlatform: outboundPlatform
    };
    return legacy;
  }

  var MODE = (typeof location !== "undefined" && location.protocol === "file:") ? "local" : "online";
  var updating = false, canRefresh = false;

  function loadScript(src, onload, onerror) {
    var el = document.createElement("script");
    el.src = src;
    el.onload = onload;
    el.onerror = onerror || function () {};
    document.head.appendChild(el);
  }
  function startApp(done, bust) {
    var q = bust ? "?t=" + Date.now() : "";
    loadScript("assets/engine.js" + q, function () {
      loadScript("assets/app.js" + q, function () { if (typeof done === "function") done(); }, failed);
    }, failed);
    function failed() {
      updating = false;
      setBusy(false);
      setStatus("更新失败：页面脚本加载失败", "err");
    }
  }
  function formatError(err) { return err && err.message ? err.message : String(err); }
  function showError(msg) {
    var view = document.getElementById("view");
    if (view) view.innerHTML = '<div class="card"><div class="card-hd"><h2>数据读取失败</h2></div><p class="note">' +
      String(msg || "").replace(/[&<>"]/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]; }) + "</p></div>";
  }
  function setStatus(text, cls) {
    var el = document.getElementById("updateStatus");
    if (!el) return;
    el.className = "update-status" + (cls ? " " + cls : "");
    el.textContent = text || "";
  }
  function setBusy(on) {
    var b = document.getElementById("updateBtn");
    if (!b) return;
    b.disabled = !!on;
    b.textContent = on ? "更新中…" : "更新数据";
  }
  function fetchOnlineState(cacheBust, passive) {
    if (typeof fetch !== "function") return Promise.reject(new Error("浏览器不支持 fetch"));
    var url = "api/state" + (cacheBust ? "?t=" + Date.now() : "");
    return fetch(url, { cache: "no-store", credentials: "same-origin" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      window.canPublishForecast = r.headers.get("X-Restock-Forecast") === "1";
      canRefresh = r.headers.get("X-Restock-Refresh") === "1";
      window.canSimulate = r.headers.get("X-Restock-Simulate") === "1";
      return r.json();
    }).then(function (st) {
      if (!st || !st.dataset) throw new Error("暂无数据截面");
      if (passive && window.restockEditing?.()) return null;
      window.PANGU_DATA = fromState(st.dataset);
      window.PANGU_DATA.id = st.id;
      window.PANGU_DATA.model = st.model || null;
      window.PANGU_DATA.forecast = st.forecast || {version:0, starts:[], periods:[]};
      return st;
    });
  }
  function fetchLocalDataState(cacheBust) {
    return new Promise(function (resolve, reject) {
      loadScript("assets/data.js" + (cacheBust ? "?t=" + Date.now() : ""), function () {
        if (window.PANGU_DATA) resolve();
        else reject(new Error("本地 data.js 无数据"));
      }, function () { reject(new Error("未找到 assets/data.js")); });
    });
  }
  function loadInitial() {
    if (window.PANGU_DATA) { startApp(); return; }
    var p = MODE === "local" ? fetchLocalDataState(false) : fetchOnlineState(false);
    p.then(function () { startApp(); }).catch(function (e) { showError(formatError(e)); });
  }
  async function refreshSource() {
    if (!canRefresh) return;
    var end = Date.now() + 21 * 60 * 1000, job = null;
    while (Date.now() < end) {
      var res = await fetch("api/refresh", {
        method: job ? "GET" : "POST", cache: "no-store",
        headers: {"X-Restock-Request": "1"}
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      var status = await res.json();
      if (job && status.id !== job) throw new Error("更新任务已变更");
      if (status.state === "failed") throw new Error(status.error || "服务器取数失败");
      if (status.state === "done") return;
      job = status.id;
      await new Promise(function(resolve) { setTimeout(resolve, 3000); });
    }
    throw new Error("等待服务器超时");
  }
  // Re-read published data without triggering another OMS job. Keep drafts,
  // parameter trials and focused fields intact during background updates.
  async function checkVersion() {
    var data = window.PANGU_DATA;
    if (updating || !data || document.hidden || window.restockEditing?.()) return;
    try {
      var res = await fetch("api/state/version", {cache:"no-store"});
      if (!res.ok) return;
      var v = await res.json();
      if (updating || data !== window.PANGU_DATA || window.restockEditing?.()) return;
      if (data.id === v.id && data.forecast.version === v.version && !!data.model === v.ready) return;
      refresh(true);
    } catch (_) { /* Keep the displayed snapshot and retry at the next poll. */ }
  }
  function refresh(passive) {
    passive = passive === true;
    if (updating) return;
    updating = true;
    setBusy(true);
    setStatus("数据更新中…", "updating");
    var fetchFn = MODE === "local" ? fetchLocalDataState : fetchOnlineState;
    (passive ? Promise.resolve() : refreshSource()).then(function () { return fetchFn(true,passive); }).then(function (st) {
      if (passive && !st) { updating=false; setBusy(false); setStatus("有新数据",""); return; }
      var scroll = window.scrollY;
      startApp(function () {
        updating = false;
        setBusy(false);
        window.scrollTo(0, scroll);
        setStatus("更新完成", "done");
      }, true);
    }).catch(function (err) {
      updating = false;
      setBusy(false);
      setStatus("更新失败：" + formatError(err), "err");
    });
  }
  function boot() {
    var btn = document.getElementById("updateBtn");
    if (btn) btn.addEventListener("click", refresh);
    loadInitial();
    if (MODE === "online") {
      setInterval(checkVersion,30000);
      document.addEventListener("visibilitychange",checkVersion);
    }
  }

  window.PanguBoot = { fromState: fromState, refresh: refresh, checkVersion: checkVersion };
  if (typeof document !== "undefined" && document.getElementById("view")) boot();
})();
