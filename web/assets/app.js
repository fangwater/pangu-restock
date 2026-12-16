(() => {
  'use strict';
  const $ = s => document.querySelector(s);
  const content = $('#content');
  const fmt = new Intl.NumberFormat('zh-CN');
  const number = value => value == null ? '—' : fmt.format(value);
  const sum = (items, key) => items.reduce((n, item) => n + item[key], 0);
  const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  const empty = (text = '无记录') => el('div', text, 'empty');
  const table = (title, columns, rows, numeric = []) => {
    const panel = el('section');
    panel.append(el('h2', title));
    if (!rows.length) { panel.append(empty()); return panel; }
    const scroll = el('div', null, 'scroll');
    const t = el('table');
    const h = t.createTHead().insertRow();
    columns.forEach((col, i) => h.append(el('th', col, numeric.includes(i) ? 'num' : '')));
    const body = t.createTBody();
    for (const values of rows) {
      const tr = body.insertRow();
      values.forEach((v, i) => {
        const td = tr.insertCell();
        if (numeric.includes(i)) td.className = 'num';
        if (v instanceof Node) td.append(v);
        else td.textContent = v == null || v === '' ? '—' : v;
      });
    }
    scroll.append(t);
    panel.append(scroll);
    return panel;
  };

  function inventory(d) {
    const group = new Map(d.config.warehouses.map(w => [w.code, w.group]));
    const stock = new Map(d.skus.map(item => [item.sku, {item, rows: [], batches: []}]));
    for (const r of d.stock) stock.get(r.sku).rows.push({...r, group: group.get(r.warehouseCode)});
    for (const order of d.inboundOrders) {
      if (order.status !== 1 || !['已到港未收货', '在途', '已定船待装柜'].includes(order.transitState)) continue;
      for (const line of order.lines) stock.get(line.sku).batches.push({order, qty: line.qty});
    }
    return stock;
  }
  function totals(entry, group) {
    const rows = entry.rows.filter(r => !group || r.group === group);
    const batches = entry.batches.filter(b => !group || b.order.group === group);
    const locked = rows.length ? sum(rows, 'locked') : null;
    const available = rows.length ? Math.max(0, sum(rows, 'available') - locked) : null;
    const transit = sum(batches, 'qty');
    return {available, locked, transit, position: available == null ? null : available + transit};
  }
  function figures(rows) {
    const metrics = el('div', null, 'metrics');
    for (const [key, name] of [['available','可售'],['transit','在途'],['position','头寸']]) {
      const box = el('div', name, 'metric');
      const complete = rows.length && rows.every(row => row[key] != null);
      box.append(el('strong', complete ? number(sum(rows,key)) : '—'));
      metrics.append(box);
    }
    return metrics;
  }
  const amounts = row => [row.available, row.locked, row.transit, row.position].map(number);
  const columns = ['可售','锁定','在途','头寸'];
  function overview(d, stock) {
    const form = el('form');
    const results = el('div');
    results.id = 'results';
    function filter(name, options) {
      const label = el('label', name);
      const field = el('select');
      field.add(new Option('全部',''));
      for (const [v, text] of options) field.add(new Option(text, v));
      label.append(field);
      form.append(label);
      return field;
    }
    const categories = new Map(d.config.categories.map(x => [x.id,x.name]));
    const category = filter('类目',categories);
    const group = filter('仓组',d.config.groups.map(x => [x.key,x.key]));
    const packs = [...new Set(d.skus.map(x => x.pack))].sort((a,b) => a-b);
    const pack = filter('装数',packs.map(n => [n,n]));
    const colors = [...new Set(d.skus.map(x => x.color).filter(Boolean))];
    const color = filter('颜色',colors.map(c => [c,c]));
    const label = el('label', 'SKU');
    const query = el('input');
    query.type = 'search';
    label.append(query);
    const reset = el('button', '重置');
    reset.type = 'reset';
    const submit = el('button', '查询');
    submit.type = 'submit';
    form.append(label,submit,reset);
    function show() {
      const values = [], rows = [];
      for (const entry of stock.values()) {
        const s = entry.item;
        if ((category.value && s.categoryId !== category.value) || (pack.value && String(s.pack) !== pack.value)
          || (color.value && s.color !== color.value) || ![s.sku,s.name].join(' ').toLowerCase().includes(query.value.trim().toLowerCase())) continue;
        const row = totals(entry,group.value);
        const link = el('a',s.sku);
        link.href = '#/sku?sku=' + encodeURIComponent(s.sku);
        values.push(row);
        rows.push([link,categories.get(s.categoryId),s.pack,s.color,group.value || '全仓',...amounts(row)]);
      }
      results.replaceChildren(figures(values),table('库存明细',['SKU','类目','装数','颜色','仓组',...columns],rows,[2,5,6,7,8]));
      if (values.some(v => v.available == null)) results.append(el('p','部分 SKU 缺少库存记录，可售与头寸合计缺失。','note'));
    }
    form.onsubmit = e => { e.preventDefault(); show(); };
    form.onreset = () => setTimeout(show, 0);
    content.append(form,results);
    show();
  }
  function detail(d, stock, sku) {
    const entry = stock.get(sku);
    const back = el('a','← 全仓可售总览');
    back.href = '#/overview';
    content.append(back);
    if (!entry) { content.append(empty()); return; }
    const groups = d.config.groups.map(g => [g.key,...amounts(totals(entry,g.key))]);
    const batches = entry.batches.map(({order:o,qty}) => [o.inboundNo,number(qty),o.portEta,o.expectedDate,o.pod,o.transitState,o.confidence,o.vessel]);
    content.append(figures([totals(entry)]),table('分仓库存',['仓组',...columns],groups,[1,2,3,4]),
      table('待到货批次',['入库单号','数量','到港日','预计到仓','目的港','状态','置信度','船名航次'],batches,[1]));
  }
  function audit(d) {
    content.append(table('数据来源',['名称','接口','范围','抓取时间','状态'],d.meta.sources.map(x =>
      [x.name,x.api,x.scope,x.fetchedAt,({ok:'正常',partial:'部分缺失',missing:'缺失'})[x.status]])),
      table('数据质量',['项目','级别','说明','处理方式'],(d.quality || []).map(x =>
        [x.item,({high:'高',medium:'中',low:'低'})[x.level],x.detail,x.handling])));
  }
  function config(d) {
    const groups = d.config.groups.map(g => {
      const t = g.leadTime;
      const days = [t.prep,t.sea,t.port2pick,t.pick2shelf];
      return [g.key,...days,days.reduce((a,b) => a+b)];
    });
    content.append(table('提前期（天）',['仓组','备货等船','开船到港','到港到提柜','提柜到上架','合计'],groups,[1,2,3,4,5]),
      table('参数',['参数名','当前值','默认值'],Object.entries(d.config.params).map(([k,v]) =>
        [k,typeof v === 'object' ? JSON.stringify(v) : v,d.meta.defaults?.[k]])));
  }
  const titles = {overview:'全仓可售总览',audit:'数据源与核对',config:'映射与参数'};
  let state, stock;
  function render() {
    const [route,query] = location.hash.slice(2).split('?');
    const page = ['sku','audit','config'].includes(route) ? route : 'overview';
    const sku = new URLSearchParams(query).get('sku');
    const d = state.dataset;
    $('h1').textContent = page === 'sku' ? (sku || 'SKU 详情') : titles[page];
    for (const a of document.querySelectorAll('nav a')) {
      if (a.hash === '#/' + (page === 'sku' ? 'overview' : page)) a.setAttribute('aria-current','page');
      else a.removeAttribute('aria-current');
    }
    content.replaceChildren();
    if (!d) { content.append(empty('暂无数据')); return; }
    $('#version').textContent = [state.date+' · v'+state.version,'SKU '+number(d.skus.length),'完整周截至 '+d.meta.cutoffDate,state.sha256.slice(0,8)].join('　');
    if (d.meta.unconnectedSubjects?.length) content.append(el('p','未接入主体　'+d.meta.unconnectedSubjects.map(x=>x.name).join('、'),'note'));
    if (page === 'overview') overview(d,stock);
    if (page === 'sku') detail(d,stock,sku);
    if (page === 'audit') audit(d);
    if (page === 'config') config(d);
  }
  $('#refresh').onclick = () => location.reload();
  fetch('./api/state',{cache:'no-store'}).then(async response => {
    if (!response.ok) throw new Error('HTTP '+response.status);
    state = await response.json();
    if (state.dataset) stock = inventory(state.dataset);
    render();
    window.addEventListener('hashchange', () => { render(); window.scrollTo(0,0); });
  }).catch(err => {
    content.replaceChildren(el('div','数据读取失败　'+(err.message.startsWith('HTTP ') ? err.message : ''),'empty error'));
  });
})();
