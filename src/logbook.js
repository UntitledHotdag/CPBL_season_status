// ================================================================
// GAME LOG ("看球明細") — what you sat, ate, bought and saw at each game you
// attended, printed as a receipt per game and one for the season.
// Rules and receipt content: src/log-core.js (shared with the Worker).
// Choices on offer: src/log-options.json. Saved on this device; members also
// get it in the cloud (src/members.js), where their own AI assistant can write.
// ================================================================
const LOGBOOK_LIVE = /*__LOGBOOK_LIVE__*/;   // tools/build.py: on for the public site
const LOG_OPTIONS = /*__LOG_OPTIONS__*/;
const LOG_CORE = /*__LOG_CORE__*/;
const LOGBOOK = (() => {
  const on = LOGBOOK_LIVE || ["staging.mybaseballgame.com", "localhost", "127.0.0.1"].includes(location.hostname);
  const K_LOGS = "cpbl-logs-v1", K_MONEY = "cpbl-log-money";
  const {cleanLog, emptyLog, isBlank, logTotals, money, gameReceipt, seasonReceipt, receiptText, LOG_LIMITS} = LOG_CORE;
  const $ = id => document.getElementById(id), dlg = $("log-dlg"), form = $("lg-form"), toast = $("log-toast");
  const KIND = {food:{title:"吃了什麼", unit:"份", ph:"自己加，例如：大腸包小腸"}, goods:{title:"買了什麼", unit:"件", ph:"自己加，例如：主題日圍巾"}};

  // ---- storage: {gameId: {u: last change in ms, log} | {u, del:1}} --------
  const readAll = () => { try{ const v = JSON.parse(store.get(K_LOGS)); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; }catch(e){ return {}; } };
  const writeAll = all => store.set(K_LOGS, JSON.stringify(all));
  const get = id => { const v = readAll()[id]; return v && v.log ? cleanLog(v.log, LOG_OPTIONS) : null; };
  function put(id, log){
    const all = readAll(), had = all[id], u = Math.max(Date.now(), (had ? had.u : 0) + 1);
    if (isBlank(log)){ if (!had) return; all[id] = {u, del:1}; }
    else all[id] = {u, log};
    writeAll(all); MEMBERS.touch(4000);
  }
  const showMoney = () => store.get(K_MONEY) !== "0";

  // ---- games: finished ones, plus today's and earlier ones without a result
  const attended = () => [...picked(), ...unknownPicks.map(k => pendingGames().get(k)).filter(Boolean)];
  const pendingGames = () => new Map(SCHEDULED_GAMES.map(g => [gameKey(g), g]));
  const canCheckIn = g => on && !!g.n && g.d <= taipeiDate(siteNow());
  const idOf = g => pickId(season, gameKey(g));
  const info = g => ({id:idOf(g), date:g.d, away:g.a, home:g.h, as:g.as, hs:g.hs, venue:g.v || "", label:g.ps ? `${seriesName(g)} G${g.g}` : `例行賽 ${pad3(g.n)}`});
  const gameById = id => { const p = parsePickId(id); return p && p.year === season ? BY_KEY.get(p.key) || pendingGames().get(p.key) : null; };
  const short = t => TEAMS[t].short;
  const fan = () => { const t = (store.get(K_TEAM) || "").replace(/^[PT]S:/, ""); return TEAMS[t] ? t : ""; };
  const who = () => (store.get(K_NAME) || "").trim();

  // ---- list page -----------------------------------------------------------
  function brief(log){
    const area = LOG_OPTIONS.areas.find(a => a.id === log.seat.area), t = logTotals(log), parts = [];
    if (area || log.seat.text) parts.push(area ? area.label : log.seat.text);
    const names = log.items.slice(0, 3).map(i => i.qty > 1 ? `${i.name} ×${i.qty}` : i.name);
    if (names.length) parts.push(names.join("、") + (log.items.length > 3 ? ` 等 ${log.items.length} 樣` : ""));
    if (log.moments.length) parts.push(log.moments.length === 1 ? LOG_OPTIONS.moments.find(m => m.id === log.moments[0]).label : `${log.moments.length} 件趣事`);
    if (!parts.length && log.note) parts.push(log.note);
    if (t.priced && showMoney()) parts.push(money(t.sum));
    return parts.join(" · ");
  }
  function itemHtml(g){
    const id = idOf(g), log = get(id), done = !isBlank(log), final = isFinal(g), moved = !final && g.d > taipeiDate(siteNow());
    return `<li><button class="lg-item${done ? " done" : ""}" data-log="${id}">
      <span class="lg-date"><b>${md(g.d)}</b>週${dow(g.d)}</span>
      <span class="lg-main"><span class="lg-teams">${badge(g.a, final && g.as < g.hs, "xs")}${esc(short(g.a))}<b>${final ? `${g.as}:${g.hs}` : "vs"}</b>${esc(short(g.h))}${badge(g.h, final && g.hs < g.as, "xs")}<small>${esc(g.v || "")}</small></span>
      <span class="lg-brief">${done ? esc(brief(log)) : moved ? "這場改期了。沒去補賽的話，記得取消勾選" : final ? "還沒記" : "還沒記 · 賽果更新後會補上比分"}</span></span>
      <span class="lg-go">${done ? "看明細" : "記一筆"}</span></button></li>`;
  }
  function render(){
    renderSeasonSwitch();
    const host = $("log-body"), list = attended().sort((a, b) => b.d.localeCompare(a.d) || (b.n || 0) - (a.n || 0));
    const head = `<h1>看球明細</h1><p class="lg-lede">坐哪一區、吃了什麼、買了什麼、遇到什麼事，每場點幾下就好。記好就能印成一張看球收據。</p>`;
    paintTabs();
    if (!list.length){
      host.innerHTML = `${head}<div class="lg-empty"><p>${season} 年還沒有進場紀錄。先勾選你進場的比賽，再回來記明細。</p><button class="cta" data-lg="pick">去勾選比賽 →</button></div>`;
      return;
    }
    const left = list.filter(g => isBlank(get(idOf(g)))).length;
    host.innerHTML = `${head}
      <div class="lg-bridge"><p>${left ? `你進場 ${list.length} 場，還有 ${left} 場沒記明細。` : `${list.length} 場都記好了。`}</p><a class="btn-ghost" href="#result">看我的球季累計 →</a></div>
      <ul class="lg-list">${list.map(itemHtml).join("")}</ul>
      <p class="lg-foot">${MEMBERS.signedIn() ? `明細會跟著你的會員帳號同步。也可以請 AI 助理幫你記，在<a href="#account">會員頁</a>設定。` : MEMBERS.on ? `明細只存在這台裝置。<a href="#account">登入會員</a>後，換手機也不會不見。` : "明細只存在這台裝置。"}</p>`;
  }
  // The record page is one task in two steps: which games, then what happened there.
  function paintTabs(){
    if (!on) return;
    const list = attended(), done = list.filter(g => !isBlank(get(idOf(g)))).length, here = $("view-log").hidden ? "pick" : "log";
    document.querySelectorAll("[data-rec-tabs]").forEach(el => el.innerHTML = [["pick", "1. 勾選比賽", list.length ? `${list.length} 場` : ""], ["log", "2. 看球明細", list.length ? `已記 ${done} 場` : ""]]
      .map(([v, name, n]) => `<a href="#${v}"${v === here ? ` aria-current="page"` : ""}>${name}${n ? `<small>${n}</small>` : ""}</a>`).join(""));
  }
  // Game day: today's games first, one tap from "I'm here" to the log.
  function paintToday(){
    const today = taipeiDate(siteNow()), year = +today.slice(0, 4), games = on && SEASON_DATA[year] ? SEASON_DATA[year].games.filter(g => g.d === today && g.n) : [];
    const mine = new Set([...readPickIds()]);
    document.querySelectorAll("[data-today]").forEach(el => {
      el.hidden = !games.length;
      el.innerHTML = games.length ? `<section class="lg-today" aria-label="今天的比賽"><h2>今天有 ${games.length} 場比賽，你在現場嗎？</h2>${games.map(g => {
        const id = pickId(year, String(g.n)), here = mine.has(id);
        return `<div><span class="lg-teams">${badge(g.a, false, "xs")}${esc(short(g.a))}<b>${isFinal(g) ? `${g.as}:${g.hs}` : "vs"}</b>${esc(short(g.h))}${badge(g.h, false, "xs")}<small>${esc(g.v || "球場未定")}</small></span><button class="${here ? "btn-ghost" : "cta"}" data-here="${id}">${here ? "看這場明細" : "我在現場"}</button></div>`;
      }).join("")}</section>` : "";
    });
  }
  const readPickIds = () => { try{ return JSON.parse(store.get(K_PICKS_ALL)) || []; }catch(e){ return []; } };
  document.addEventListener("click", e => {
    const b = e.target.closest("[data-here]"); if (!b) return;
    const p = parsePickId(b.dataset.here);
    if (p.year !== season) setSeason(p.year);
    if (!isPicked(p.key)){
      BY_KEY.has(p.key) ? picks.add(p.key) : unknownPicks.push(p.key);
      savePicks(); track("game_pick", {game_no:p.key, season, picks_total:picks.size});
    }
    open(b.dataset.here, "today");
  });

  // ---- running totals on the season page -----------------------------------
  const asOf = () => SEASON_DONE ? "" : taipeiDate(siteNow());
  function renderSeason(){
    const host = $("lg-season"); if (!on) return;
    const list = attended(), s = LOG_CORE.seasonTotals(list.map(g => ({game:info(g), log:get(idOf(g))})), LOG_OPTIONS, fan());
    const sum = m => m.reduce((n, x) => n + x.qty, 0), stat = (n, k) => `<span><b>${n}</b>${k}</span>`, top = (m, k) => m.length ? `<li><span>${k}</span><b>${esc(m[0].name)}</b>${m[0].qty} ${k === "最常坐" ? "場" : "次"}</li>` : "";
    host.innerHTML = s.logged ? `<h3>${SEASON_DONE ? "這一季的看球明細" : "到目前為止的看球明細"}</h3>
      <div class="lg-stats">${stat(`${s.logged}<i>/${s.games}</i>`, "場已記")}${stat(sum(s.foods), "份吃喝")}${stat(sum(s.goodsList), "件周邊")}${stat(sum(s.moments), "件趣事")}${s.priced && showMoney() ? stat(money(s.sum), "花費") : ""}</div>
      <ul class="lg-tops">${top(s.areas, "最常坐")}${top(s.foods, "最常吃喝")}${top(s.moments, "最常遇到")}</ul>
      <div class="lg-season-acts"><button class="cta" data-lg="season">印出${SEASON_DONE ? "年度總明細" : "累計明細"}</button><a class="btn-ghost" href="#log">看每一場</a></div>`
      : `<h3>這幾場，你坐在哪裡、吃了什麼？</h3><p>逐場記下來，這裡就會累計，還能印成收據。</p><div class="lg-season-acts"><a class="btn-ghost" href="#log">去記明細</a></div>`;
  }

  // ---- editor --------------------------------------------------------------
  let cur = null;        // {id, g, log, changed, undo}
  let drawTimer = 0, picture = null, drawNo = 0;

  const pastNames = type => {
    const n = new Map();
    Object.values(readAll()).forEach(v => (v.log?.items || []).forEach(i => { if (i.type === type) n.set(i.name, (n.get(i.name) || 0) + 1); }));
    return [...n].sort((a, b) => b[1] - a[1]).map(x => x[0]);
  };
  const lastPrice = (type, name) => {
    let best = null, at = 0;
    Object.values(readAll()).forEach(v => (v.log?.items || []).forEach(i => { if (i.type === type && i.name === name && i.price !== null && v.u > at){ best = i.price; at = v.u; } }));
    return best;
  };
  const numberInput = (attr, value, label, ph) => `<span class="lg-price"><i>NT$</i><input type="text" inputmode="numeric" pattern="[0-9]*" maxlength="5" ${attr} value="${value ?? ""}" placeholder="${ph}" aria-label="${esc(label)}"></span>`;
  function goodsHtml(type){
    const K = KIND[type], rows = cur.log.items.filter(i => i.type === type), base = LOG_OPTIONS[type];
    const extra = pastNames(type).filter(n => !base.includes(n)).slice(0, 8), names = [...extra, ...base];
    rows.forEach(r => { if (!names.includes(r.name)) names.unshift(r.name); });
    return `<fieldset><legend>${K.title}</legend>
      <div class="lg-chips">${names.map(n => { const r = rows.find(x => x.name === n); return `<button type="button" class="lg-chip${r ? " on" : ""}" data-add="${type}" data-name="${esc(n)}" aria-label="${esc(n)}，加 1 ${K.unit}${r ? `，目前 ${r.qty} ${K.unit}` : ""}">${esc(n)}${r ? `<b>${r.qty}</b>` : ""}</button>`; }).join("")}</div>
      <div class="lg-own"><input type="text" maxlength="${LOG_LIMITS.name}" data-own="${type}" placeholder="${K.ph}" aria-label="${K.title}，自己加品項" enterkeyhint="done"><button type="button" class="btn-ghost" data-own-add="${type}">加入</button></div>
      ${rows.length ? `<div class="lg-rows">${rows.map(r => `<div class="lg-row"><span class="lg-name">${esc(r.name)}</span>
        <span class="lg-step"><button type="button" data-step="-1" data-type="${type}" data-name="${esc(r.name)}" aria-label="${esc(r.name)}減 1">−</button><b>${r.qty}</b><button type="button" data-step="1" data-type="${type}" data-name="${esc(r.name)}" aria-label="${esc(r.name)}加 1">＋</button></span>
        ${numberInput(`data-price="${type}" data-name="${esc(r.name)}"`, r.price, `${r.name}每${K.unit}金額`, `每${K.unit}`)}</div>`).join("")}</div>` : ""}</fieldset>`;
  }
  function paintForm(){
    const L = cur.log, y = form.scrollTop;
    form.innerHTML = `
      ${L.by ? `<p class="lg-by">這場最後由 ${esc(L.by)} 幫你記錄，內容不對可以直接改。</p>` : ""}
      <fieldset><legend>坐在哪裡</legend>
        <div class="lg-chips">${LOG_OPTIONS.areas.map(a => `<button type="button" class="lg-chip${L.seat.area === a.id ? " on" : ""}" data-area="${a.id}" aria-pressed="${L.seat.area === a.id}">${a.label}</button>`).join("")}</div>
        <div class="lg-two"><input type="text" maxlength="${LOG_LIMITS.seat}" data-seat value="${esc(L.seat.text)}" placeholder="區、排、號（選填）" aria-label="區、排、號">${numberInput("data-ticket", L.seat.price, "票價", "票價")}</div>
      </fieldset>
      ${goodsHtml("food")}${goodsHtml("goods")}
      <fieldset><legend>遇到什麼有趣的事</legend>
        <div class="lg-chips">${LOG_OPTIONS.moments.map(m => `<button type="button" class="lg-chip${L.moments.includes(m.id) ? " on" : ""}" data-moment="${m.id}" aria-pressed="${L.moments.includes(m.id)}">${m.label}</button>`).join("")}</div>
        <input type="text" maxlength="${LOG_LIMITS.note}" data-note value="${esc(L.note)}" placeholder="用一句話記下今天（選填）" aria-label="用一句話記下今天">
      </fieldset>
      <p class="lg-clear">${cur.undo ? `已清空這場的明細。<button type="button" data-lg="undo">復原</button>` : isBlank(L) ? "每一項都可以不填，只記一樣也能印。" : `<button type="button" data-lg="clear">清空這場的明細</button>`}</p>`;
    form.scrollTop = y;
    paintFoot();
  }
  function paintFoot(){
    const L = cur.log, t = logTotals(L), n = t.foodQty + t.goodsQty, bits = [];
    if (n) bits.push(`${n} 份`); if (L.moments.length) bits.push(`${L.moments.length} 件趣事`); if (t.priced) bits.push(money(t.sum));
    $("lg-total").innerHTML = isBlank(L) ? "點一下就會自動儲存" : `<b>${bits.join(" · ") || "已記座位"}</b><span>已自動儲存</span>`;
    $("lg-print").disabled = isBlank(L);
    clearTimeout(drawTimer); drawTimer = setTimeout(drawLive, 80);
  }
  function change(fn, repaint = true){
    fn(cur.log); cur.log.by = ""; cur.log = cleanLog(cur.log, LOG_OPTIONS);
    cur.changed = true; put(cur.id, cur.log);
    repaint ? paintForm() : paintFoot();
  }
  function addItem(type, name, by = 1){
    change(L => {
      const row = L.items.find(i => i.type === type && i.name === name);
      if (row){ row.qty = Math.min(LOG_LIMITS.qty, row.qty + by); if (row.qty < 1) L.items = L.items.filter(i => i !== row); }
      else if (by > 0) L.items.push({type, name, qty:1, price:lastPrice(type, name)});
      cur.undo = null;
    });
    const again = [...form.querySelectorAll(`[data-add="${type}"]`)].find(b => b.dataset.name === name);
    if (again && by > 0) again.focus({preventScroll:true});
  }
  function addOwn(type){
    const input = form.querySelector(`[data-own="${type}"]`), name = cleanLog({items:[{type, name:input.value, qty:1}]}, LOG_OPTIONS).items[0]?.name;
    if (name) addItem(type, name);
    form.querySelector(`[data-own="${type}"]`).focus({preventScroll:true});
  }
  function open(id, source = "list"){
    const p = parsePickId(id);
    if (!on || !p) return false;
    if (p.year !== season && !setSeason(p.year)) return false;
    const g = gameById(id);
    if (!g || !(picks.has(p.key) || unknownPicks.includes(p.key))) return false;
    cur = {id, g, log:get(id) || emptyLog(), changed:false, undo:null};
    $("lg-title").innerHTML = `${md(g.d)} ${esc(short(g.a))} ${isFinal(g) ? `${g.as}:${g.hs}` : "vs"} ${esc(short(g.h))}`;
    $("lg-sub").textContent = `${g.v || "球場未定"} · ${info(g).label}${isFinal(g) ? "" : " · 等賽果"}`;
    setMode("edit"); paintForm(); form.scrollTop = 0;
    if (!dlg.open) dlg.showModal();
    track("log_open", {source, game_no:p.key, season});
    return true;
  }
  const setMode = m => { dlg.dataset.mode = m; $("lg-title").focus?.(); };

  form.addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    const d = b.dataset;
    if (d.add) addItem(d.add, d.name);
    else if (d.step) addItem(d.type, d.name, +d.step);
    else if (d.ownAdd) addOwn(d.ownAdd);
    else if (d.area) change(L => L.seat.area = L.seat.area === d.area ? "" : d.area);
    else if (d.moment) change(L => L.moments = L.moments.includes(d.moment) ? L.moments.filter(x => x !== d.moment) : [...L.moments, d.moment]);
    else if (d.lg === "clear"){ const old = cur.log; change(() => cur.log = emptyLog(), false); cur.undo = old; paintForm(); }
    else if (d.lg === "undo"){ const old = cur.undo; cur.undo = null; change(() => cur.log = old); }
  });
  form.addEventListener("input", e => {
    const d = e.target.dataset, digits = () => { const v = e.target.value.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/\D/g, ""); if (v !== e.target.value) e.target.value = v; return v === "" ? null : +v; };
    if (e.isComposing) return;
    if ("seat" in d) change(L => L.seat.text = e.target.value, false);
    else if ("note" in d) change(L => L.note = e.target.value, false);
    else if ("ticket" in d){ const v = digits(); change(L => L.seat.price = v, false); }
    else if (d.price){ const v = digits(); change(L => { const r = L.items.find(i => i.type === d.price && i.name === d.name); if (r) r.price = v; }, false); }
  });
  form.addEventListener("compositionend", e => e.target.dispatchEvent(new Event("input", {bubbles:true})));
  form.addEventListener("keydown", e => { if (e.key === "Enter" && e.target.dataset.own && !e.isComposing && e.keyCode !== 229){ e.preventDefault(); addOwn(e.target.dataset.own); } });
  form.addEventListener("submit", e => e.preventDefault());

  // ---- the receipt, drawn on a canvas ---------------------------------------
  const PW = 820, PAD = 58, INK = "#1B1B1F", DIM = "#6F6B66";
  async function drawPaper(r){
    const flat = receiptText(r, short);
    await loadFontsFor(flat + "品項數量金額單號日期球場客人吃喝與周邊份贏球惜敗和局等賽果本場贈品看球收據年度總明細累計截至非統一發票不能對獎也不能報帳只計進場觀賽");
    const c = document.createElement("canvas"); c.width = PW; c.height = 3600;
    const x = c.getContext("2d"), R = PW - PAD; let y = 0;
    x.textBaseline = "alphabetic"; x.fillStyle = "#FBFAF6"; x.fillRect(0, 0, PW, 3600);
    const text = (s, px, size, o = {}) => { x.font = `${o.w || 500} ${size}px ${o.num ? F_NUM : F_TC}`; x.fillStyle = o.c || INK; x.textAlign = o.a || "left"; spacing(x, o.ls || 0); x.fillText(s, px, y); spacing(x, 0); return x.measureText(s).width; };
    const fit = (s, max, size, w = 500) => { x.font = `${w} ${size}px ${F_TC}`; let t = s; while (x.measureText(t).width > max && t.length > 1) t = [...t].slice(0, -1).join(""); return t === s ? s : [...t].slice(0, -1).join("") + "…"; };
    const rule = (dash = [3, 9], h = 3) => { x.save(); x.strokeStyle = INK; x.lineWidth = h; x.lineCap = dash.length ? "round" : "butt"; x.setLineDash(dash); x.beginPath(); x.moveTo(PAD, y); x.lineTo(R, y); x.stroke(); x.restore(); };
    const pair = (k, v) => { text(k, PAD, 27, {c:DIM}); text(fit(v, R - PAD - 130, 27, 700), R, 27, {a:"right", w:700}); y += 44; };
    const wrap = (s, size, lh, o = {}) => { x.font = `${o.w || 500} ${size}px ${F_TC}`; let line = ""; for (const ch of s){ if (x.measureText(line + ch).width > R - PAD){ text(line, PW / 2, size, {...o, a:"center"}); y += lh; line = ""; } line += ch; } text(line, PW / 2, size, {...o, a:"center"}); y += lh; };
    const row = (i, free) => {
      const nameW = r.cash || free ? 400 : 560;
      text(fit(i.name, nameW, 32, 700), PAD, 32, {w:700}); text(String(i.qty), r.cash || free ? 566 : R, 32, {num:1, w:700, a:"right"});
      if (i.amount) text(i.amount, R, free ? 28 : 32, {num:!free, w:700, a:"right", c:free ? DIM : INK});
      if (i.sub){ y += 38; text(fit(i.sub, 600, 26), PAD, 26, {c:DIM}); }
      y += 52;
    };
    const heads = (name, list) => { text(name, PAD, 24, {c:DIM}); text("數量", r.cash ? 566 : R, 24, {c:DIM, a:"right"}); if (list.some(i => i.amount)) text("金額", R, 24, {c:DIM, a:"right"}); y += 50; };

    y = 104; text("MY BASEBALL GAME", PW / 2, 42, {num:1, w:800, a:"center", ls:3});
    y += 62; text(r.title, PW / 2, 40, {w:700, a:"center", ls:10});
    y += 42; text("非統一發票，不能對獎也不能報帳", PW / 2, 23, {c:DIM, a:"center"});
    y += 40; rule(); y += 54;
    if (r.kind === "game"){
      const g = r.game, final = g.as !== undefined;
      pair("單號", r.no); pair("日期", `${g.date.replace(/-/g, "/")}（${dow(g.date)}）`); pair("球場", g.venue || "未定"); pair("賽事", g.label); if (r.name) pair("客人", r.name);
      y += 2; rule(); y += 34;
      const top = y, mid = PW / 2;
      drawBadge(x, g.away, PAD + 44, top + 48, 42); drawBadge(x, g.home, R - 44, top + 48, 42);
      y = top + 74; text(final ? `${g.as} : ${g.hs}` : "VS", mid, 76, {num:1, w:800, a:"center"});
      y = top + 60; const nm = t => fit(short(t), 150, 29, 700); text(nm(g.away), PAD + 102, 29, {w:700}); text(nm(g.home), R - 102, 29, {w:700, a:"right"});
      y = top + 134; rule(); y += 50;
      const stamp = final ? {W:"贏球", L:"惜敗", T:"和局"}[r.result] : "等賽果";
      if (stamp){ x.save(); x.translate(PAD + 250, top - 175); x.rotate(-.16); x.scale(1.35, 1.35); x.globalAlpha = .82; const col = r.result === "W" ? "#C0262D" : "#3A5A8C"; x.strokeStyle = x.fillStyle = col; x.lineWidth = 5; const w = stamp.length * 36 + 30; rr(x, -w / 2, -36, w, 64, 10); x.stroke(); x.font = `700 34px ${F_TC}`; x.textAlign = "center"; x.fillText(stamp, 0, 9); x.restore(); }
      if (r.rows.length){ heads("品項", r.rows); r.rows.forEach(i => row(i)); }
      if (r.gifts.length){ if (r.rows.length){ y -= 16; rule(); y += 50; } text("本場贈品", PAD, 24, {c:DIM}); y += 50; r.gifts.forEach(i => row(i, true)); }
    } else {
      pair("單號", r.no); if (r.name) pair("客人", r.name);
      pair("進場", `${r.stats.games} 場`); pair("有記明細", `${r.stats.logged} 場`);
      y += 2; rule(); y += 50;
      r.sections.forEach((s, n) => { if (n){ y -= 16; rule(); y += 50; } const gift = s.title === "本季贈品"; gift ? (text(s.title, PAD, 24, {c:DIM}), y += 50) : heads(s.title, s.rows); s.rows.forEach(i => row(i, gift)); if (s.more){ text(`另有 ${s.more} 項`, PAD, 25, {c:DIM}); y += 46; } });
      if (r.facts.length){ y -= 16; rule(); y += 50; r.facts.forEach(([k, v]) => pair(k, v)); y += 6; }
    }
    if (r.total){
      y -= 18; rule([], 4); y += 62; text(r.total.label, PAD, 31, {w:700});
      text(r.total.value, R, /\d 份/.test(r.total.value) ? 38 : 50, {num:1, w:800, a:"right"}); y += 30;
    } else y -= 30;
    y += 22; rule(); y += 58;
    if (r.note){ wrap(`「${r.note}」`, 31, 46, {w:700}); y += 8; }
    wrap(r.remark, 27, 42, {c:r.note ? DIM : INK, w:r.note ? 500 : 700});
    // decorative bars, not a scannable code
    y += 12; let seed = 7; for (const ch of r.no) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
    x.fillStyle = INK; for (let bx = PAD + 96; bx < R - 96;){ seed = (seed * 1103515245 + 12345) >>> 0; const w = 3 + (seed >>> 16) % 4 * 2, gap = 3 + (seed >>> 20) % 3 * 3; x.fillRect(bx, y, Math.min(w, R - 96 - bx), 76); bx += w + gap; }
    y += 122; text("mybaseballgame.com", PW / 2, 29, {num:1, w:700, a:"center", ls:1});
    y += 36; text("只計進場觀賽 · 球迷自製，非 CPBL 官方網站", PW / 2, 21, {c:DIM, a:"center"});
    y += 62;
    // torn edges
    const out = document.createElement("canvas"); out.width = PW; out.height = Math.ceil(y);
    const o = out.getContext("2d"), T = 20, H = out.height; o.beginPath(); o.moveTo(0, T);
    for (let i = 0; i * T < PW; i++) o.lineTo((i + .5) * T, 2), o.lineTo((i + 1) * T, T);
    o.lineTo(PW, H - T); for (let i = Math.ceil(PW / T); i > 0; i--) o.lineTo((i - .5) * T, H - 2), o.lineTo((i - 1) * T, H - T);
    o.closePath(); o.clip(); o.drawImage(c, 0, 0);
    return {canvas:out, text:flat};
  }
  async function drawPoster(r){
    const paper = await drawPaper(r), c = document.createElement("canvas"); c.width = SW; c.height = SH;
    const x = c.getContext("2d"), t = fan(), base = t ? TEAMS[t].c : "#2F4A3C", g = x.createLinearGradient(0, 0, SW * .7, SH);
    g.addColorStop(0, base); g.addColorStop(1, "#0B0B0F"); x.fillStyle = g; x.fillRect(0, 0, SW, SH);
    x.strokeStyle = "rgba(255,255,255,.055)"; x.lineWidth = 3; for (let i = -SH; i < SW; i += 46){ x.beginPath(); x.moveTo(i, SH); x.lineTo(i + SH * .47, 0); x.stroke(); }
    const k = Math.min(1.12, 1730 / paper.canvas.height), w = PW * k, h = paper.canvas.height * k;
    x.translate(SW / 2, SH / 2); x.rotate(-.012); x.shadowColor = "rgba(0,0,0,.5)"; x.shadowBlur = 60; x.shadowOffsetY = 26;
    x.imageSmoothingQuality = "high"; x.drawImage(paper.canvas, -w / 2, -h / 2, w, h);
    return {canvas:c, text:paper.text};
  }
  const receiptOf = () => gameReceipt(info(cur.g), cur.log, LOG_OPTIONS, {team:fan(), name:who(), showMoney:showMoney()});
  const wide = matchMedia("(min-width:861px)");
  async function drawLive(){
    if (!cur || !dlg.open || dlg.dataset.mode !== "edit" || !wide.matches) return;
    const no = ++drawNo, p = await drawPaper(receiptOf());
    if (no !== drawNo) return;
    p.canvas.setAttribute("role", "img"); p.canvas.setAttribute("aria-label", p.text);
    $("lg-paper").replaceChildren(p.canvas);
  }
  wide.addEventListener?.("change", drawLive);

  // ---- print: full picture, save and share ------------------------------------
  let printing = null;   // receipt factory, so the amounts switch can redraw
  async function print(make, kind){
    printing = {make, kind}; setMode("print");
    $("lg-back").hidden = kind === "season"; $("lg-money").checked = showMoney();
    if (kind === "season"){ cur = null; $("lg-title").textContent = `${season} ${SEASON_DONE ? "年度總明細" : "累計明細"}`; $("lg-sub").textContent = SEASON_DONE ? "你記下的每一場，加起來" : "到目前為止，你記下的每一場加起來"; }
    if (!dlg.open) dlg.showModal();
    track("receipt_open", {kind, season});
    await paintPicture(true);
  }
  async function paintPicture(animate){
    const box = $("lg-picture"), no = ++drawNo, r = printing.make(), ready = ok => ["lg-save", "lg-share"].forEach(id => $(id).disabled = !ok);
    // while redrawing, the old picture must not be saved: it may still show the amounts
    ready(false); box.classList.add("busy"); if (animate) box.innerHTML = `<p class="lg-busy" role="status">列印中…</p>`;
    $("lg-money-row").hidden = !r.stats ? !logTotals(cur.log).priced : !r.stats.priced;
    try{
      const p = await drawPoster(r), blob = await new Promise((ok, no2) => p.canvas.toBlob(b => b ? ok(b) : no2(new Error("encode")), "image/png"));
      if (no !== drawNo) return;
      if (picture) URL.revokeObjectURL(picture.url);
      picture = {blob, url:URL.createObjectURL(blob), name:r.kind === "season" ? `my-${season}-season-receipt.png` : `my-game-receipt-${r.no}.png`, kind:r.kind};
      ready(true); box.classList.remove("busy");
      box.innerHTML = `<img src="${picture.url}" alt="${esc(p.text)}"${animate ? ` class="lg-roll"` : ""}>`;
      const touch = matchMedia("(pointer:coarse)").matches, file = shareFile();
      $("lg-share").hidden = !(touch && file); $("lg-save").className = touch && file ? "btn-ghost" : "cta"; $("lg-msg").textContent = touch ? "也可以長按圖片，直接存到相簿。" : "";
    }catch(e){ if (no === drawNo) box.innerHTML = `<p class="lg-busy" role="alert">圖片沒有產生成功，請關掉這個視窗再試一次。</p>`; }
  }
  function shareFile(){
    try{ const f = new File([picture.blob], picture.name, {type:"image/png"}); return navigator.canShare && navigator.canShare({files:[f]}) ? f : null; }catch(e){ return null; }
  }
  $("lg-save").onclick = async () => {
    if (!picture) return;
    const dl = await dlCap;
    if (dl){ try{ await dl.save({filename:picture.name, data:picture.blob}); }catch(e){} return; }
    const a = Object.assign(document.createElement("a"), {href:picture.url, download:picture.name}); document.body.append(a); a.click(); a.remove();
    $("lg-msg").textContent = "已開始下載。手機若沒反應，請長按圖片儲存。"; track("receipt_save", {kind:picture.kind, method:"download"});
  };
  $("lg-share").onclick = async () => {
    try{ await navigator.share({files:[shareFile()]}); track("receipt_save", {kind:picture.kind, method:"native_share"}); }
    catch(e){ if (!e || e.name !== "AbortError") $("lg-msg").textContent = "這個瀏覽器不能直接分享，請長按圖片儲存。"; }
  };
  $("lg-money").onchange = e => { store.set(K_MONEY, e.target.checked ? "1" : "0"); paintPicture(false); };
  $("lg-print").onclick = () => print(receiptOf, "game");
  $("lg-back").onclick = () => { setMode("edit"); paintForm(); };
  $("lg-close").onclick = () => dlg.close();
  dlg.addEventListener("close", () => {
    if (cur && cur.changed){ const t = logTotals(cur.log); track("log_update", {food:t.foodQty, goods:t.goodsQty, moments:cur.log.moments.length, has_price:t.priced}); MEMBERS.touch(0); }
    cur = null; printing = null; $("lg-paper").replaceChildren();
    if (location.hash.startsWith("#log/")) history.replaceState(null, "", "#log");
    if (!$("view-log").hidden) render();
    else if (!$("view-pick").hidden){ renderPick(); paintTabs(); }
    else if (!$("view-result").hidden) renderSeason();
    paintToday();
  });
  $("log-body").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.dataset.log) open(b.dataset.log);
    else if (b.dataset.lg === "pick") go("pick");
  });
  $("lg-season").addEventListener("click", e => {
    if (e.target.closest("[data-lg=season]")) print(() => seasonReceipt(season, attended().map(g => ({game:info(g), log:get(idOf(g))})), LOG_OPTIONS, {team:fan(), teamShort:fan() ? short(fan()) : "", name:who(), showMoney:showMoney(), asOf:asOf()}), "season");
  });

  // ---- offer after a pick -----------------------------------------------------
  let toastTimer = 0;
  function offer(key, adding){
    clearTimeout(toastTimer); toast.hidden = true;
    if (!on) return;
    paintTabs(); paintToday();
    const id = pickId(season, key), g = gameById(id), has = !isBlank(get(id));
    if (!g || (!adding && !has)) return;
    toast.innerHTML = adding ? `<span>${md(g.d)} ${esc(short(g.a))} vs ${esc(short(g.h))}</span><button data-log="${id}">${has ? "看這場明細" : "順手記一下"}</button>` : `<span>這場的明細先收著，重新勾選就會回來</span>`;
    $("undo-toast").hidden = true; toast.hidden = false;
    toastTimer = setTimeout(() => toast.hidden = true, 6000);
  }
  toast.addEventListener("click", e => { const b = e.target.closest("[data-log]"); if (b){ toast.hidden = true; open(b.dataset.log, "pick"); } });

  // ---- cloud copy (src/members.js decides when) --------------------------------
  const sync = {
    // entries changed since the cloud last confirmed them: ack = {gameId: u}
    pending:ack => Object.entries(readAll()).filter(([id, v]) => v.u > (ack[id] || 0)).map(([id, v]) => ({id, u:v.u, log:v.log || null})),
    // cloud rows [{id, u, log|null}]; the newer side of each game wins
    take(rows, ack){
      const all = readAll(); let changed = false;
      rows.forEach(r => {
        const mine = all[r.id];
        if (!mine || mine.u < r.u){ all[r.id] = r.log ? {u:r.u, log:cleanLog(r.log, LOG_OPTIONS)} : {u:r.u, del:1}; changed = true; }
        ack[r.id] = Math.max(ack[r.id] || 0, r.u);
      });
      if (!changed) return;
      writeAll(all);
      if (cur && dlg.open && dlg.dataset.mode === "edit" && !form.contains(document.activeElement)){ cur.log = get(cur.id) || emptyLog(); paintForm(); }
      if (!$("view-log").hidden) render(); else if (!$("view-result").hidden) renderSeason(); else paintTabs();
    },
    // the server moved our timestamp (this device's clock runs fast)
    settle(id, sent, saved){ const all = readAll(); if (all[id] && all[id].u === sent && saved !== sent){ all[id].u = saved; writeAll(all); } },
    onlyHere:rows => { const cloud = new Set(rows.map(r => r.id)); return Object.entries(readAll()).filter(([id, v]) => v.log && !cloud.has(id)).length; },
    clear(){ store.del(K_LOGS); },
  };
  function init(){
    if (!on) return;
    document.querySelectorAll("[data-logbook-only]").forEach(el => el.hidden = false);
    document.querySelectorAll("[data-logbook-copy]").forEach(el => el.innerHTML = el.dataset.logbookCopy);
    $("feature").before($("how"));      // record first, photo afterwards
  }
  return {on, init, render, renderSeason, paintTabs, paintToday, open, offer, canCheckIn, sync};
})();
