/* Demand rules are edited as a draft. Applying a simulation never writes to the server. */
window.forecastPanel = function (E, state, canSimulate, esc, fmt, pct, render, toast) {
  "use strict";
  const D = E.D;
  let draft = structuredClone(D.forecast);
  let category = draft.starts[0]?.categoryId || draft.periods[0]?.categoryId || "";
  if (window.restockCategory === "" || D.categories.some(c => c.id === window.restockCategory)) category = window.restockCategory;
  let saving = false;
  let calendar;
  const canPublish = window.canPublishForecast;
  const initial = () => draft.starts.find(x => x.categoryId === category);
  // Keep rules removable if a later snapshot drops a category.
  const orphaned = [...new Set([...draft.starts,...draft.periods].map(x=>x.categoryId))]
    .filter(id=>id && !D.categories.some(c=>c.id===id)).map(id=>({id,name:id+"（已移除）"}));
  const options = () => [{id:"",name:"全部类目"}, ...D.categories,...orphaned].map(c =>
    `<option value="${esc(c.id)}" ${category === c.id ? "selected" : ""}>${esc(c.name)}</option>`
  ).join("");
  const change = value => value === 1 ? "0%" : (value > 1 ? "+" : "") + pct(value - 1);

  function invalid() {
    const dates = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= "1000-01-01" && E.toISO(E.parseISO(d)) === d;
    for (const [i, p] of draft.periods.entries()) {
      if (!p.name.trim()) return "缺少调整名称";
      if (!dates(p.start) || !dates(p.end) || p.end < p.start) return "调整日期区间无效";
      if (!(p.factor >= 0.01 && p.factor <= 10)) return "系数应为 0.01–10";
      if (draft.periods.slice(0, i).some(x => x.categoryId === p.categoryId && x.start <= p.end && x.end >= p.start))
        return "同一范围的调整时段不能重叠";
    }
    return "";
  }

  function modelStatus() {
    if (!D.model) return "Prophet 结果暂不可用 · 当前按完整周估算";
    const count = D.model.categories.length;
    if (!category) return "Prophet · " + count + " 个类目已拟合 · 其余类目按完整周估算";
    const model = E.model(category);
    if (!model) return "Prophet 无有效拟合 · 当前按完整周估算";
    const period = E.periodAt(draft,category,D.model.local);
    const prior = period?.factor ?? 1;
    const effective = E.correction(model,period);
    const comparable = period?.categoryId === model.event?.categoryId &&
      period?.start === model.event?.start && period?.end === model.event?.end;
    const label = period ? esc(period.name) : "常态";
    const evidence = model.hold === "stock" ? "类目可售不足常态 1 天 · 暂停自动修正" :
      model.hold === "error" ? "两种回测误差均达 100% · 暂停自动修正" : comparable && model.expected > 0
      ? "实际 " + fmt(model.actual) + " / 常态预计 " + fmt(model.expected) + " 套 · " + model.observed +
        " 日" + (model.partial ? "（含当日同时间进度）" : "（完整日）") + " · 截至 " + esc(model.through)
      : comparable ? "暂无可比样本" : "时段已更改 · 保存后重新拟合";
    const score = model.backtest;
    const test = score ? " · 14 天回测 WAPE " + pct(score.prophet) + " · 近四周同星期均值 " + pct(score.weekday) : "";
    return `<b>Prophet · ${label}　先验 ${prior.toFixed(3)} → 有效系数 ${effective.toFixed(3)}</b>
      <div class="note">先验权重 ${D.model.priorDays} 天 · ${evidence}</div>
      <div class="note">全美类目拟合 ${model.historyDays} 天 · 截至 ${esc(model.trainedThrough)}${test}</div>`;
  }

  function preview(box) {
    const status = box.closest(".forecast").querySelector(".forecast-dirty");
    status.textContent = JSON.stringify(draft) === JSON.stringify(state.rules) ? "" : "预览中 · 尚未应用";
    const error = invalid();
    if (error) { box.textContent = error; return; }
    const codes = D.skus.filter(s => !category || s.categoryId === category).map(s => s.sku);
    const days = state.params.projectionDays;
    const dates = Array.from({length:days}, (_,i) => E.addDays(E.TODAY,i));
    function estimate(rules) {
      const trial = {...state,rules};
      const values = dates.map(() => 0);
      let suggested = 0;
      for (const code of codes) {
        const avg = E.dailyAvgAll(trial,code);
        if (!avg.ok) continue;
        dates.forEach((date,i) => { values[i] += E.demand(avg,date); });
        const main = E.mainOf(code);
        if (!main || E.positionAll(trial,main).position <= 0) suggested += E.recommendAll(trial,code).suggest || 0;
      }
      return {values, total: values.reduce((a,b) => a+b,0), suggested};
    }
    const before = estimate({...draft,periods:[]}), after = estimate(draft);
    const max = Math.max(1,...before.values,...after.values);
    const x = i => 10 + 980*i/days;
    const y = v => 87 - 76*v/max;
    const path = list => list.map((v,i) => (i ? "L" : "M") + x(i) + " " + y(v) + " H" + x(i+1)).join(" ");
    const grid = [1,0.5,0].map(k => `<path d="M10 ${y(k*max)} H990" stroke="#dae0e6"/>`).join("");
    const bands = dates.map((d,i) => before.values[i] === after.values[i] ? "" :
      `<rect x="${x(i)}" width="${980/days}" height="87" fill="var(--accent-soft)"/>`).join("");
    const ticks = days === 1 ? [dates[0]] : [dates[0], ...dates.filter((d,i) => d.endsWith("-01") && i > days*.14 && i < days*.86), dates[days-1]];
    const axis = ticks.map((d,i)=>`<span style="left:${100*dates.indexOf(d)/days}%">${i && i<ticks.length-1 ? d.slice(5) : d}</span>`).join("");
    const share = codes.length && category ? E.weights({...state,rules:draft},codes[0]) : null;
    const weights = share && share.pooled && initial() && initial().start > E.addDays(E.COMPLETE,1-state.params.demandWindow)
      ? esc(share.source) + " · " + E.GROUPS.filter(g => !D.stopped.includes(g)).map(g => esc(g)+" "+pct(share.weights[g])).join("　") : "";
    box.innerHTML = `<div class="forecast-model">${modelStatus()}</div><div class="forecast-summary"><b>${days} 天需求　${fmt(before.total)} → ${fmt(after.total)} 套</b>
      <b>建议备货　${fmt(before.suggested)} → ${fmt(after.suggested)} 套</b>
      <span class="muted">虚线为无时段调整，实线为调整后</span></div>
      <div class="forecast-plot"><div class="forecast-scale"><span>${E.r1(max)}</span><span>${E.r1(max/2)}</span><span>0</span></div>
      <svg viewBox="0 0 1000 94" preserveAspectRatio="none" aria-label="全美逐日需求对比">
        ${bands}${grid}
        <path d="${path(before.values)}" fill="none" stroke="#85929e" stroke-width="2" stroke-dasharray="5 4"/>
        <path d="${path(after.values)}" fill="none" stroke="var(--accent)" stroke-width="2"/>
        ${dates.map((d,i) => `<rect x="${x(i)}" width="${980/days}" height="94" fill="transparent"><title>${d}　${E.r1(before.values[i])} → ${E.r1(after.values[i])} 套</title></rect>`).join("")}
      </svg><div class="forecast-axis">${axis}</div></div>
      ${weights ? `<p class="note">${weights}</p>` : ""}`;
  }

  function periodRow(p,i) {
    const global = p.categoryId === "" && category !== "";
    if (p.categoryId !== category && !global) return "";
    return `<fieldset class="forecast-row" data-index="${i}" ${global ? "disabled" : ""}>
      ${global ? "<span>全部类目</span>" : ""}
      <label>时段<input class="select" data-field="name" maxlength="60" value="${esc(p.name)}"></label>
      <label>开始<input class="select" data-field="start" type="date" value="${esc(p.start)}"></label>
      <label>结束<input class="select" data-field="end" type="date" value="${esc(p.end)}"></label>
      <label>先验系数<input class="num" type="number" min=".01" max="10" step=".01" data-field="factor" value="${p.factor}"></label>
      <input aria-label="系数滑块" type="range" min=".01" max="${Math.max(2,p.factor)}" step=".01" value="${p.factor}">
      <output>${change(p.factor)}</output>
      ${canSimulate && !global ? '<button class="btn small" data-command="remove">删除</button>' : ""}
    </fieldset>`;
  }

  function mount(anchor) {
    const root = document.createElement("section");
    root.className = "card forecast";
    anchor.after(root);
    function draw() {
      const monthly = D.seasonFactors.filter(m => m.categoryId === category);
      const rows = draft.periods.map(periodRow).join("");
      root.innerHTML = `<div class="card-hd"><h2>季节与节假日系数</h2>
        <span class="muted">${canPublish ? "管理员 · 保存后全员生效" : canSimulate ? "试算仅在当前页面生效" : "只读"}</span><span class="forecast-dirty"></span></div>
        <div class="forecast-row"><label>类目<select class="select" data-scope>${options()}</select></label>
        ${category ? `<label>齐货起始日<input type="date" class="select" data-since value="${esc(initial()?.start)}" max="${E.TODAY}" ${canSimulate && !saving ? "" : "disabled"}></label>` : ""}
        ${canSimulate ? `<select aria-label="美国节假日" class="select" data-holiday><option value="">自定义时段</option></select>
          <button class="btn small" data-command="add">新增时段</button>` : ""}</div>
        <fieldset class="forecast-periods" ${canSimulate && !saving ? "" : "disabled"}>${rows || '<span class="muted">无时段调整 · 先验 1.00</span>'}</fieldset>
        <p class="note">逐日需求 = 全美基线 × 趋势 × 周内因子 × 月系数 × 有效系数。类目时段优先于全部类目，结束次日恢复。${monthly.map(m => m.month+" 月 × "+m.factor).join("　")}</p>
        <p class="note">分仓按截至 ${E.COMPLETE} 的 ${state.params.demandWindow} 天出库占比。齐货期不足时使用齐货后的类目占比，截至 ${E.CUTOFF} 齐货不足 ${Math.max(state.params.demandWindow,2*state.params.trendWindow)} 天，趋势取 1。</p>
        <div class="forecast-preview"></div>
        ${canSimulate ? `<div class="forecast-row"><button class="btn small" data-command="trial">应用试算</button>
          <button class="btn small" data-command="reset">恢复已保存设置</button>
          ${canPublish ? '<button class="btn primary small" data-command="save">保存预测设置</button>' : ""}</div>` : ""}`;
      const picker = root.querySelector("[data-holiday]");
      if (picker) {
        if (!calendar) calendar = fetch("assets/us-holidays.json").then(r=>r.json()).catch(()=>null);
        calendar.then(map => {
          if (!map) { picker.options[0].textContent = "日历加载失败 · 自定义时段"; return; }
          for (const [day,label] of Object.entries(map)) {
            if (day >= E.TODAY) picker.add(new Option(day+" "+label,day));
          }
        });
      }
      if (saving) root.querySelectorAll("button,select").forEach(t=>t.disabled=true);
      preview(root.querySelector(".forecast-preview"));
    }
    root.addEventListener("change", e => {
      const t = e.target;
      if (t.hasAttribute("data-scope")) { category=window.restockCategory=t.value; draw(); }
      if (canSimulate && t.hasAttribute("data-since")) {
        if (!t.checkValidity()) { toast("齐货起始日不能晚于截面日期",true); draw(); return; }
        draft.starts = draft.starts.filter(x => x.categoryId !== category);
        if (t.value) draft.starts.push({categoryId:category,start:t.value});
        draw();
      }
    });
    let frame;
    root.addEventListener("input", e => {
      const t = e.target, row = t.closest("[data-index]");
      if (!row || !canSimulate || saving) return;
      const p = draft.periods[row.dataset.index];
      if (t.type === "range" || t.dataset.field === "factor") {
        p.factor = Number(t.value);
        const slider = row.querySelector("[type=range]");
        if (t === slider) row.querySelector("[data-field=factor]").value=t.value;
        else { slider.max=Math.max(2,p.factor); slider.value=t.value; }
        row.querySelector("output").textContent=change(p.factor);
      } else p[t.dataset.field] = t.value;
      cancelAnimationFrame(frame);
      frame=requestAnimationFrame(()=>preview(root.querySelector(".forecast-preview")));
    });
    root.addEventListener("click", async e => {
      const command = e.target.dataset.command;
      if (!command || !canSimulate || saving) return;
      if (command === "add") {
        const select = root.querySelector("[data-holiday]");
        const day = select.value || E.TODAY;
        draft.periods.push({categoryId:category,start:day,end:day,name:select.value ? select.selectedOptions[0].text.slice(11) : "自定义时段",factor:1});
        draw();
      } else if (command === "remove") {
        draft.periods.splice(Number(e.target.closest("[data-index]").dataset.index),1);
        draw();
      } else if (command === "reset") {
        draft=structuredClone(D.forecast);
        state.rules=D.forecast;
        render();
      } else if (invalid()) toast(invalid(),true);
      else if (command === "trial") {
        state.rules=structuredClone(draft);
        render();
        toast("已应用试算");
      } else if (command === "save" && canPublish) {
        saving=true;
        draw();
        try {
          const res=await fetch("api/forecast", {method:"POST",headers:{"Content-Type":"application/json","X-Restock-Request":"1"},body:JSON.stringify(draft)});
          const data=await res.json();
          if (!res.ok || !Number.isInteger(data.version)) throw new Error(data.error || "HTTP "+res.status);
          draft.version=data.version;
          D.forecast=state.rules=structuredClone(draft);
          D.model=null;
          E.clearModel();
          toast("预测设置已保存");
        } catch (err) { toast("保存失败："+err.message,true); }
        finally { saving=false; if (D === window.PANGU_DATA) render(); }
      }
    });
    draw();
  }
  return {mount, busy:()=>saving || state.rules !== D.forecast || JSON.stringify(draft)!==JSON.stringify(state.rules)};
};
