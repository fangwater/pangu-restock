/* The page reads the same state as the operating screens. Only fixed expressions
   below go to MathJax. Snapshot labels and quantities are ordinary DOM text. */
(function () {
  "use strict";
  let math, selected;
  const num = (n, precision = 1) => Number.isFinite(n) ? n.toLocaleString("zh-CN", {maximumFractionDigits:precision}) : "—";
  const pct = n => num(n * 100, 2) + "%";
  const md = d => d.slice(5).replace("-", "/");
  const formula = String.raw;
  const expressions = {
    day: formula`D_t = B \cdot R_t \cdot M_t \cdot c_t`,
    base: formula`B=\frac{\sum_{d\in W}q_d}{\sum_{d\in W} M_d\,p_d}`,
    model: formula`R_t = \frac{g_t}{\bar y}\,(1+s_{w,t})\,(1+s_{y,t})`,
    linear: formula`g(t)=a+bt+\sum_j\delta_j\max(0,t-\tau_j)`,
    fourier: formula`s_P(t)=\sum_{n=1}^N\left(a_n\cos\frac{2\pi nt}{P}+b_n\sin\frac{2\pi nt}{P}\right)`,
    fallback: formula`T=\operatorname{clip}\left(\frac{\bar q_1}{\bar q_2},1-r,1+r\right)`,
    error: formula`\mathrm{WAPE}=\frac{\sum |y_t-\hat y_t|}{\sum y_t}`,
    prior: formula`c=\frac{K\,p+A}{K+E},\quad K=k\,\bar y`,
    weights: formula`w_g=\frac{q_g}{\sum_j q_j},\qquad D_{g,t}=D_t\,w_g`,
    inventory: formula`I_t=\max(0, I_{t-1}+a_t-D_t)`,
    order: formula`Q=u\left\lceil\frac{\max(0,S-P,G)}{u}\right\rceil`,
    lead: formula`H=\sum_g w_g L_g+C+F`
  };
  const eq = key => `<div class="alg-eq" data-eq="${key}">${expressions[key]}</div>`;
  function loadMath() {
    if (!math) math = new Promise((resolve, reject) => {
      window.MathJax = {startup:{typeset:false}, svg:{fontCache:"local"}, options:{enableMenu:false}};
      const script = document.createElement("script");
      script.src = "assets/mathjax/tex-svg.js";
      script.onload = () => resolve(window.MathJax.startup.promise);
      script.onerror = reject;
      document.head.append(script);
    });
    return math;
  }

  async function typeset(root) {
    try {
      await loadMath();
      if (!root.isConnected) return;
      root.querySelectorAll("[data-eq]").forEach(node => {
        node.replaceChildren(window.MathJax.tex2svg(expressions[node.dataset.eq], {display:false}));
      });
    } catch (_) {
      const note = document.createElement("p");
      note.className = "banner danger";
      note.textContent = "MathJax 加载失败，公式显示为 TeX 原文。";
      root.prepend(note);
    }
  }

  function row(label, value) {
    return `<div class="alg-pair"><span>${label}</span><b>${value}</b></div>`;
  }

  function card(title, body, state = "") {
    return `<section class="card"><div class="card-hd"><h2>${title}</h2>${state ? `<span class="alg-tag">${state}</span>` : ""}</div>${body}</section>`;
  }

  function more(title, body) {
    return `<details><summary>${title}</summary>${body}</details>`;
  }

  function bar(label, share, value, tone = "") {
    return `<div class="alg-bar"><span>${label}</span><div><i class="${tone}" style="width:${Math.min(100,share*100)}%"></i></div><b>${value}</b></div>`;
  }

  // The empty space between the two series is intentional: no partial day
  // is substituted for a completed day, and the two lines never interpolate.
  function demandPlot(E, avg) {
    if (!avg.ok) return '<div class="empty">无全美出库记录，预测待核</div>';
    const history = Array.from({length:14}, (_,i) => E.addDays(E.COMPLETE,i-13));
    const future = Array.from({length:21}, (_,i) => E.addDays(E.TODAY,i));
    const points = history.concat(future).map((date,i) => ({
      date, actual:i<history.length, qty:i<history.length ? avg.byDate[date] || 0 : E.demand(avg,date)
    }));
    const peak = Math.max(1, ...points.map(p=>p.qty));
    const limit = Math.ceil(peak / 4)*4;
    const x = i => (i+.5)*700/points.length, y = n => 166-152*n/limit;
    const start = history.length*700/points.length;
    const ticks = [0,1,2,3,4].map(i=>`<span style="top:${y(limit*i/4)/1.8}%">${num(limit*i/4)}</span>`).join("");
    const axis = [0,7,14,21,28,34].map(i=>`<span style="left:${x(i)/7}%">${md(points[i].date)}</span>`).join("");
    const path = points.map((p,i)=>p.actual ? "" : (i===history.length?"M":"L")+x(i)+" "+y(p.qty)).join(" ");
    return `<div class="alg-key"><span>套 / 日</span><span><i></i>已出库</span><span><i class="pred"></i>预测需求</span></div>
      <div class="alg-plot"><div class="alg-y">${ticks}</div>
      <svg viewBox="0 0 700 180" preserveAspectRatio="none" role="img" aria-label="最近 14 个完整日全美出库与未来 21 天预测">
        <rect x="${start}" width="${700-start}" height="166" fill="#f3f8fc"/>
        ${[0,1,2,3,4].map(i=>`<path d="M0 ${y(limit*i/4)} H700" stroke="#dee6ed"/>`).join("")}
        ${history.map((_,i)=>`<rect x="${x(i)-6}" y="${y(points[i].qty)}" height="${166-y(points[i].qty)}" width="12" rx="2" fill="#8baabe"/>`).join("")}
        <path d="M${start} 0V166" stroke="#7a98ad" stroke-dasharray="4 4"/>
        <path d="${path}" stroke="#087c74" fill="none" stroke-width="2.4" vector-effect="non-scaling-stroke"/>
        ${future.map((_,i)=>`<circle cx="${x(i+14)}" cy="${y(points[i+14].qty)}" r="3" fill="#087c74"/>`).join("")}
        ${points.map((p,i)=>`<rect x="${x(i)-10}" width="20" height="170" fill="transparent" ${p.actual ? "" : `data-day="${p.date}"`}><title>${p.date} · ${p.actual?"已出库":"预测"} ${num(p.qty,2)} 套</title></rect>`).join("")}
      </svg><div class="alg-x">${axis}</div></div>`;
  }

  function prophet(E, params, model, esc) {
    const test = model?.backtest;
    const cap = params.trendCapPct;
    let scores = '<p class="alg-note">暂无有效回测结果</p>';
    if (test) {
      const max = Math.max(test.prophet,test.weekday,0.01);
      scores = `<h3>14 天回测 · WAPE</h3>
        ${bar("Prophet",test.prophet/max,pct(test.prophet))}
        ${bar("四周同星期均值",test.weekday/max,pct(test.weekday),"alt")}
        <p class="alg-note">${esc(E.addDays(model.trainedThrough,-13))} 至 ${esc(model.trainedThrough)} · 误差越低越好</p>`;
    }
    return card("Prophet 与回测", `
      <p>全美同类目各仓出库按日合计。Prophet 拟合长期趋势和周内出库节奏。美国节假日项分离历史波动，未来节日幅度由运营先验与实际出库共同决定。</p>
      ${eq("model")}
      <p>g 为限制增幅和降幅后的趋势，ȳ 为拟合末段常态日均。周内因子按一周平均值 1 归一，年度因子在满 730 天后启用。</p>
      ${model ? row("拟合历史", num(model.historyDays)+" 天 · 截至 "+esc(model.trainedThrough)) : '<p class="alg-note">本类目暂无可用模型，使用完整周算法。</p>'}
      ${scores}
      ${more("趋势变化与季节周期", `
        ${eq("linear")}
        <p>Prophet 用分段直线拟合趋势。a 为起始水平，b 为初始斜率，τ 为候选变化日期，δ 为斜率变化量。变化点先验尺度为 0.02，限制短期波动对趋势的影响。</p>
        ${eq("fourier")}
        <p>周期项用正弦和余弦叠加。P 为周期天数，N 为阶数。周周期取 7 天、3 阶，年周期取 365.25 天、10 阶。周内因子不低于 0，按整周均值归一。年周期尚未启用时，年度因子取 1。</p>`)}
      ${more("拟合条件、误差和备用算法", `
        <p>至少 42 天历史、21 个有出库日，常态日均为正且达到 ${num(E.D.defaults.minDailyForTrend)} 套。观察期单独用于校正，不重复参与拟合。齐货期不足 ${Math.max(params.demandWindow,2*params.trendWindow)} 天时趋势取 1。趋势相对常态日均限幅 ±${cap}%，模型外推 28 天后趋势保持不变。</p>
        ${eq("error")}
        <p>拟合区间满 56 天时留出末 14 天，以常态出库为实际值。Prophet 的绝对误差合计除以实际量合计，再与此前四周相同星期几的均值预测比较。若 Prophet 误差较高，趋势偏离 1 的幅度减半。回测不含运营先验修正。</p>
        ${eq("fallback")}
        <p>无模型时，基线截至最近完整周六 ${E.CUTOFF}。相邻两个 ${params.trendWindow} 天窗口的日均之比为趋势 T，r 为 ${cap}%。前窗无量、基线过低或齐货期不足时 T = 1。手工基线和断货还原优先于模型。</p>`)}
    `, model ? "Prophet "+esc(E.D.model.version || "") : "完整周");
  }

  function prior(E, state, cat, model, esc, canSimulate) {
    const day = E.D.model?.local || E.TODAY;
    const event = E.periodAt(state.rules,cat,day);
    const p = event?.factor ?? 1;
    const k = E.D.model?.priorDays ?? 14;
    const matches = event?.start === model?.event?.start && event?.end === model?.event?.end && event?.categoryId === model?.event?.categoryId;
    const valid = matches && model?.expected > 0 && model.priorVolume > 0;
    const weight = valid ? model.priorVolume/(model.priorVolume+model.expected) : 1;
    const effective = E.correction(model,event);
    const reason = !model ? "无可用模型，按设置系数计算" :
      model.hold === "stock" ? "全美可售不足常态一天，暂停自动修正" :
      model.hold === "error" ? "两种回测误差均达到 100%，暂停自动修正" :
      !matches ? "试算时段已变更，当前使用输入系数" : "暂无可比出库，保留先验";
    const live = valid ? `
      <div class="alg-values">(${num(model.priorVolume,2)} × ${num(p,4)} + ${num(model.actual)}) ÷ (${num(model.priorVolume,2)} + ${num(model.expected,2)}) ≈ <b>${num(effective,4)}</b></div>
      <div class="alg-stack"><i style="width:${weight*100}%"></i></div>
      <div class="alg-split"><span>先验权重 ${pct(weight)}</span><span>出库权重 ${pct(1-weight)}</span></div>
      ${row("先验等效量 K",num(model.priorVolume,2)+" 套")}
      ${row("实际 A / 常态预计 E",num(model.actual)+" / "+num(model.expected,2)+" 套")}
      <p class="alg-note">观察 ${model.observed} 日 · 截至 ${esc(model.through)} · ${model.partial ? "含当日同时间进度" : "仅完整日"}</p>`
      : `<p class="alg-note">${reason}</p>`;
    return card("运营先验与自动修正",`
      <div class="alg-result"><span>先验 p <strong>${num(p,4)}</strong></span><span aria-hidden="true">→</span><span>有效系数 c <strong>${num(effective,4)}</strong></span></div>
      ${eq("prior")}
      <p>k = ${k}，先验相当于 ${k} 天常态销量。实际出库超过常态预计的 p 倍时，系数上调，低于时下调。有效系数限制在 0.01 至 10，原先验保留。</p>
      ${live}
      ${valid && canSimulate ? `<div class="alg-trial">
        <label>先验试算 <input type="range" data-alg-prior min="0.01" max="${Math.max(2,p)}" step="0.01" value="${p}"></label>
        <output></output><button class="btn small" data-alg-reset>还原</button>
        <span class="alg-note">仅演示权重，备货建议不变。</span></div>` : ""}
      ${more("观察期、日内进度与暂停条件",`<p>每小时同步后按最新截面重算。指定时段内，最多用最近 28 个完整日和当日可比进度。类目时段优先于全部类目时段，结束后不沿用该次修正。常态期以 1 为先验，最多用最近连续 7 个常态完整日与日内进度，修正未来一周。</p>
      <p>仅使用齐货起始日及之后的数据。过去 28 天内按仓库当地时刻前后 10 分钟配对，优先同星期几，其次按工作日和周末分组。至少 3 个样本，中位进度 ≥ 15%，中位绝对偏差 ≤ 15 个百分点，才将当日预计量按进度折算。</p>
      <p>全美类目可售不足一天，或两种回测误差均达到 100%，趋势固定为 1，保留周内节奏，暂停自动修正。</p>`)}
      `,esc(event?.name || "常态")+" · "+esc(day));
  }

  function breakdown(E,state,rec,avg) {
    const p = state.params;
    const parts = avg.manual ? "手工全仓基线" : avg.restored ? "断货还原" : avg.model ? "Prophet" : "完整周";
    const current = avg.restored ? `断货锚值取 ${avg.restored.anchorStart} 至 ${avg.restored.from} 的日均。` :
      avg.manual ? "已使用手工基线，趋势取 1。" : avg.ok ?
      `基线窗口 ${E.addDays(avg.baselineEnd,1-p.demandWindow)} 至 ${avg.baselineEnd}，共 ${p.demandWindow} 天。` : "无出库记录。";
    return card("全美 SKU 需求", `
      <div class="alg-lead">
        <div>
          ${demandPlot(E,avg)}
          <div class="alg-caption">实际出库截至 ${E.COMPLETE} · 预测自 ${E.TODAY} 起 · 仓库当地日期</div>
        </div>
        <div class="alg-substitution">
          <h3>逐日需求
            ${avg.ok ? `<select class="select" aria-label="预测日期" data-alg-day>${Array.from({length:21},(_,i)=>{
              const date=E.addDays(E.TODAY,i);
              return `<option value="${date}">${date} 周${"日一二三四五六"[E.wd(date)]}</option>`;
            }).join("")}</select>` : ""}
          </h3>
          ${eq("day")}
          <div data-alg-values aria-live="polite"></div>
          <p class="alg-note">全美预测日均 ${num(rec.daily,2)} 套，按截面日趋势和系数折算，不含周内波动。</p>
        </div>
      </div>
      ${more("全美基线与断货还原",`${eq("base")}
        <p>${current} B 为全美 SKU 基线，q 为各仓实际出库合计。窗口 W 内的总量除以各日月系数 M 与时段先验 p 的乘积之和，避免重复扣减。未设置的系数取 1。</p>
        <p>全仓可售为 0 且距最后出库已满 ${p.soldOutValidDays} 天时，改用最后出库日及之前共 ${p.anchorWindow} 天的日均，趋势取 1。未观察到的缺货损失不能从出库量直接确定。</p>`)}
    `,avg.ok ? parts : "待核");
  }

  function distribution(E,state,sku,rec,esc) {
    const rows = E.allocate(state,rec).rows;
    const category = state.rules.starts.find(x=>x.categoryId===sku.categoryId);
    const modelSource = rec.weights.source;
    const policy = E.D.targets.map((t,i)=>[t.group,state.params["split"+i]]);
    const sum = policy.reduce((n,t)=>n+t[1],0);
    const split = sum ? policy.map(([name,v])=>esc(name)+" "+pct(v/sum)).join("、") : "在发仓均分";
    const transferred = E.D.stopped.length ? `<p>停发仓 ${E.D.stopped.map(esc).join("、")} 承接量为 0。其原份额 ${pct(rec.weights.moved)} 按 ${split} 转分。</p>` : "";
    return card("分仓权重与承接量",`
      <p>全美需求先按 SKU 计算。用同一取样期内各仓实际出库 q 算初始占比，再转分停发仓份额。分仓日需求按转分后的权重计算。权重反映发货分布，无法直接代表买家所在地。</p>
      ${eq("weights")}
      <h3>承接权重 · 分配套数</h3>
      ${rows.map(r=>bar(esc(r.group),r.weight,pct(r.weight)+" · "+(rec.suggest == null ? "—" : num(r.suggest)),"green")).join("")}
      <p class="alg-note">${esc(modelSource)}${category ? " · 齐货始于 "+esc(category.start) : ""}</p>
      ${transferred}
      ${more("分仓样本与取整",`<p>窗口截至各仓均已结束的最近一日。齐货期不足 ${state.params.demandWindow} 天，或该 SKU 在窗口内无出库，采用同期间类目合计占比。类目也无量时按承接配置分配，未设承接比例则由在发仓均分。</p>
        <p>全美建议量乘各仓权重后向下取整，余量按小数部分从大到小逐套分配。分仓合计等于全美建议量。</p>`)}
      `,"全美 "+num(rec.suggest)+" 套");
  }

  function order(E,state,sku,rec,esc) {
    const p=state.params, pack=sku.pack || 1;
    const main=E.mainOf(sku.sku);
    const excluded=main && E.positionAll(state,main).position>0;
    const available=rec.target !== null;
    const computed=available ? Math.max(0,rec.target-rec.position,rec.gapBefore) : null;
    const horizon=rec.weightedDays + p.coverage + p.pad;
    const desc = excluded ? `主品 ${esc(main)} 头寸大于 0，本 SKU 不列入备货建议页。` :
      rec.suggest===null ? esc(rec.reason.at(-1) || "无有效建议") : "按包装装数 "+num(pack)+" 向上取整";
    return card("库存推演与补货量",`
      <p>初始库存为各仓可用量扣减锁定量后的合计。每日加上到仓量 a，扣减当日预测需求 D。缺口单独累计，库存最低为 0。未明确到仓日的在途货计入头寸，不提前计入可售库存。</p>
      ${eq("inventory")}
      ${row("首次断货 / 最晚发运", (rec.first || "—")+" / "+(rec.latestShip || "—"))}
      ${row("目标水位 S · "+num(horizon,2)+" 天",num(rec.target)+" 套")}
      ${row("头寸 P · 可售 + 在途",num(rec.avail)+" + "+num(rec.inTransit)+" = "+num(rec.position)+" 套")}
      ${row("首次到仓前缺口 G",num(rec.gapBefore)+" 套")}
      ${eq("order")}
      ${row("取整前 / 全美建议量 Q", num(computed)+" / "+num(rec.suggest)+" 套")}
      <p class="alg-note">${desc}</p>
      ${more("覆盖期与发运日期",`${eq("lead")}
        <p>各仓提前期 L 按承接权重加权，得到 ${num(rec.weightedDays,2)} 天。加上覆盖期 C（${p.coverage} 天）和安全垫 F（${p.pad} 天）得到目标天数 H。目标水位为 H 天逐日需求之和，末日不足一天按比例计入。</p>
        <p>目标水位扣减头寸，与首次到仓前缺口及 0 取最大值，再按装数 u 向上取整。最晚发运日为首次断货日减去四舍五入后的加权提前期和 ${p.shipBuffer} 天发运缓冲。清仓或停售不出建议。</p>`)}
    `,esc(rec.urgency));
  }

  window.renderAlgorithm = function(view,E,state,esc,canSimulate) {
    const D = E.D;
    const cats = D.categories.filter(c=>D.skus.some(s=>s.categoryId===c.id));
    const volumes = new Map();
    for (const [,,code,qty] of D.outbound) volumes.set(code,(volumes.get(code)||0)+qty);
    const ranked = D.skus.slice().sort((a,b)=>(volumes.get(b.sku)||0)-(volumes.get(a.sku)||0));
    const preferred = window.restockCategory || state.rules.starts[0]?.categoryId;
    let sku = ranked.find(s=>s.sku===selected) || ranked.find(s=>s.categoryId===preferred) || E.SKU[state.sel] || ranked[0];
    if (!sku) { view.innerHTML='<div class="card empty">无 SKU 记录</div>'; return; }
    const root = document.createElement("article");
    root.className="algorithm";
    view.replaceChildren(root);
    function options(items,key,chosen,label) {
      return items.map(x=>`<option value="${esc(x[key])}" ${x[key]===chosen?"selected":""}>${esc(label(x))}</option>`).join("");
    }
    function draw() {
      selected=sku.sku;
      const cat=sku.categoryId, model=E.model(cat);
      const avg=E.dailyAvgAll(state,selected), rec=E.recommendAll(state,selected);
      const mode = state.rules!==D.forecast || state.log.length ? " · 含页面试算" : "";
      root.innerHTML=`<div class="card alg-scope">
        <h2>算法说明</h2>
        <label>类目<select data-alg-cat class="select">${options(cats,"id",cat,c=>c.name)}</select></label>
        <label>SKU<select data-alg-sku class="select">${options(ranked.filter(s=>s.categoryId===cat),"sku",selected,s=>s.sku+(s.name?" · "+s.name:""))}</select></label>
        <span class="alg-note">截面 ${esc(E.TODAY)}${mode}</span></div>
        ${breakdown(E,state,rec,avg)}
        <div class="alg-grid">
          ${prophet(E,state.params,model,esc)}
          ${prior(E,state,cat,model,esc,canSimulate)}
          ${distribution(E,state,sku,rec,esc)}
          ${order(E,state,sku,rec,esc)}
        </div>`;
      const day=root.querySelector("[data-alg-day]");
      const values=root.querySelector("[data-alg-values]");
      if (day) {
        day.onchange=()=>{
          const date=day.value, offset=E.diffDays(E.TODAY,date);
          const month=D.seasonFactors.find(x=>x.categoryId===cat && x.month===Number(date.slice(5,7)))?.factor || 1;
          const rhythm=avg.model?.curve[offset] ?? avg.trend;
          root.querySelectorAll("[data-day]").forEach(t=>t.classList.toggle("chosen",t.dataset.day===date));
          values.innerHTML=row("全美基线 B",num(avg.base,3)+" 套 / 日")+
            row(avg.model ? "趋势与季节因子 R" : "趋势 R",num(rhythm,4))+
            row("月系数 M × 有效系数 c",num(month,4)+" × "+num(avg.factor(date)/month,4))+
            row("当日需求 D",num(E.demand(avg,date),2)+" 套");
        };
        root.querySelector(".alg-plot").onclick=e=>{
          const point=e.target.closest("[data-day]");
          if (point) { day.value=point.dataset.day; day.onchange(); }
        };
        day.onchange();
      } else values.textContent="日均待核";
      const slider=root.querySelector("[data-alg-prior]");
      if (slider) {
        const p = E.periodAt(state.rules,cat,D.model.local)?.factor ?? 1;
        const update = v=>{
          const c=(model.priorVolume*v+model.actual)/(model.priorVolume+model.expected);
          root.querySelector(".alg-trial output").textContent=num(v,3)+" → "+num(Math.min(10,Math.max(.01,c)),4);
        };
        slider.oninput=()=>update(+slider.value);
        root.querySelector("[data-alg-reset]").onclick=()=>{slider.value=p;update(p);};
        update(p);
      }
      typeset(root);
    }
    root.onchange=e=>{
      const t=e.target;
      if (!t.matches("[data-alg-cat],[data-alg-sku]")) return;
      const isCat=t.hasAttribute("data-alg-cat");
      sku=ranked.find(s=>isCat?s.categoryId===t.value:s.sku===t.value);
      draw();
      root.querySelector(isCat?"[data-alg-cat]":"[data-alg-sku]").focus({preventScroll:true});
    };
    draw();
  };
})();
