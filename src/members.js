// ================================================================
// MEMBERSHIP — optional account; picks, name and team follow the member.
// Photos never leave the device. API: worker/members.js, setup: MEMBER_SETUP.md
//
// Sync model: `cpbl-member` remembers what the cloud last confirmed (ack).
// Local minus ack = what to send, so edits made offline are never lost, and
// another device's changes merge in as adds/removes of single games.
// Game logs (src/logbook.js) sync per game: the newer change wins, and
// state.logs remembers which version of each the cloud has.
// ================================================================
const MEMBERS_LIVE = /*__MEMBERS_LIVE__*/;        // tools/build.py: on for the public site
const MEMBER_OPERATOR = "/*__MEMBER_OPERATOR__*/"; // legal name of whoever runs the site
const MEMBERS_ON = MEMBERS_LIVE || ["staging.mybaseballgame.com", "localhost", "127.0.0.1"].includes(location.hostname);
const K_MEMBER = "cpbl-member";
const MEMBERS = (() => {
  const viewEl = document.getElementById("view-account"), privacyEl = document.getElementById("view-privacy");
  const METHOD = {google:"Google", line:"LINE", email:"Email"};
  const ERR = {
    login_expired:"登入逾時了，請再試一次。", login_cancelled:"你取消了登入。", login_failed:"登入沒有完成，請再試一次，或換一種方式登入。",
    provider_unavailable:"這種登入方式目前無法使用，請換一種方式。", login_required:"請先登入。",
    login_used_by_other_member:"這個帳號已經是另一位會員的登入方式，不能重複綁定。要改綁的話，請先登入那個帳號解除綁定或刪除帳號。",
    provider_already_linked:"你已經綁定過這種登入方式。", invalid_email:"Email 格式不正確，請檢查有沒有打錯。",
    turnstile_failed:"機器人驗證沒有通過，請重新整理頁面再試。", code_just_sent:"驗證碼剛寄出，請等 1 分鐘再重寄。",
    too_many_codes:"索取驗證碼的次數太多，請 1 小時後再試，或改用其他方式登入。", mail_quota_reached:"今天的寄信量已滿，請改用其他方式登入，或明天再試。",
    mail_failed:"驗證碼寄不出去，請確認 Email，或改用其他方式登入。", code_wrong:"驗證碼不正確，請再看一次信件。", code_expired:"驗證碼已失效，請重新索取。",
    last_login_method:"這是你唯一的登入方式，不能解除。請先加綁另一種。", email_needed:"要先綁定 Google 或 Email，才有信箱可以收到消息。",
    too_many_picks:"勾選場次超過上限，沒有同步。", members_disabled:"會員功能目前沒有開放。", server_error:"網站這邊出了問題，登入沒有完成。請稍後再試；你裝置上的紀錄不受影響。", offline:"連不上網路，請稍後再試。", copy_failed:"瀏覽器不允許自動複製，請長按網址自己複製。",
  };
  const explain = code => ERR[code] || "出了一點問題，請稍後再試。";
  const UA = navigator.userAgent, inLine = /\bLine\//i.test(UA), inApp = inLine || /FBAN|FBAV|Instagram|Barcelona|Threads|; wv\)/i.test(UA);

  let me = null, config = null, message = null, codeFor = "", status = "ok", busy = false, askDelete = false;
  let sending = false, sendTimer = 0, lastPull = 0, captcha = null, captchaToken = "";

  const load = () => { try{ const v = JSON.parse(store.get(K_MEMBER)); return v && v.id ? v : null; }catch(e){ return null; } };
  const save = v => v ? store.set(K_MEMBER, JSON.stringify(v)) : store.del(K_MEMBER);
  const localIds = () => readAllPicks().map(p => pickId(p.year, p.key));
  const minus = (a, b) => { const s = new Set(b); return a.filter(x => !s.has(x)); };
  const union = (a, b) => [...new Set([...a, ...b])];
  const visible = () => !viewEl.hidden;

  async function api(method, path, body, keepalive = false){
    let r;
    try{ r = await fetch(path, {method, keepalive, headers: body ? {"content-type":"application/json"} : {}, body: body ? JSON.stringify(body) : undefined}); }
    catch(e){ throw {code:"offline"}; }
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.ok) throw {code: data.error || "server_error", status: r.status};
    return data;
  }

  // ---- local <-> cloud ---------------------------------------------------
  function writeLocal(ids){
    if (!minus(ids, localIds()).length && !minus(localIds(), ids).length) return;
    const list = ids.map(parsePickId).filter(Boolean).sort((a, b) => a.year - b.year || a.key.localeCompare(b.key, undefined, {numeric:true}));
    store.set(K_PICKS_ALL, JSON.stringify(list.map(p => pickId(p.year, p.key))));
    store.set(K_PICKS, JSON.stringify(list.filter(p => p.year === 2026).map(p => p.key)));
    loadPicks();
    if (!document.getElementById("view-pick").hidden) renderPick();
    else if (!document.getElementById("view-result").hidden) picks.size ? renderResult() : go("pick");
    else if (!document.getElementById("view-intro").hidden) renderIntro();
  }
  const localProfile = () => ({name: (store.get(K_NAME) || "").trim().slice(0, 20), team: store.get(K_TEAM) || "NONE"});
  function writeProfile(p){
    if (p.name !== undefined && p.name !== localProfile().name){ store.set(K_NAME, p.name); nameEl.value = p.name; }
    if (p.team !== undefined && p.team !== localProfile().team){
      store.set(K_TEAM, p.team);
      if (!document.getElementById("view-result").hidden && picks.size) renderResult();
    }
  }
  function setStatus(s){ if (status !== s){ status = s; if (visible()) paint(); } }

  function signedOut(code){
    save(null); me = null; status = "ok"; clearTimeout(sendTimer);
    if (code) message = {tone:"bad", text:code};
    paintNudge(); if (visible()) paint();
  }

  // Brings the cloud copy in on top of unsent local edits.
  function takeCloud(state, cloud, profile, logs){
    const now = localIds(), mine = localProfile();
    const add = minus(now, state.ack), remove = minus(state.ack, now);
    writeLocal(minus(union(cloud, add), remove));
    state.ack = cloud;
    if (profile) for (const k of ["name", "team"]){
      const remote = k === "name" ? profile.displayName : profile.team;
      if (remote === null) state[k] = null;                     // never set in the cloud: ours goes up
      else { if (mine[k] === state[k] || state[k] === undefined) writeProfile({[k]: remote}); state[k] = remote; }
    }
    if (logs){ state.logs = state.logs || {}; LOGBOOK.sync.take(logs, state.logs); }
    save(state);
    return Boolean(minus(localIds(), state.ack).length || minus(state.ack, localIds()).length) || profileDirty(state) || logsPending(state).length > 0;
  }
  const logsPending = state => LOGBOOK.on ? LOGBOOK.sync.pending(state.logs || {}) : [];
  async function pushLogs(keepalive){
    for (let n = 0; n < 60; n++){
      const state = load(); if (!state || !state.on) return;
      const rows = logsPending(state).slice(0, 20); if (!rows.length) return;
      const r = await api("POST", "/api/me/logs", {logs:rows}, keepalive), s = load();
      if (!s || s.id !== state.id || !s.on) return;
      s.logs = s.logs || {};
      // an entry the cloud refused (too old) comes back in r.logs as the newer one
      rows.forEach(x => { const saved = r.saved.find(y => y.id === x.id); if (saved) LOGBOOK.sync.settle(x.id, x.u, saved.u); s.logs[x.id] = Math.max(s.logs[x.id] || 0, saved ? saved.u : x.u); });
      LOGBOOK.sync.take(r.logs, s.logs); save(s);
      if (me) me.logs = [...(me.logs || []).filter(x => !rows.some(y => y.id === x.id)), ...rows.filter(x => x.log)];
    }
  }
  const profileDirty = state => { const p = localProfile(); return p.name !== (state.name ?? "") || p.team !== (state.team ?? "NONE"); };

  async function push(keepalive = false){
    const state = load();
    if (!state || !state.on || sending) return;
    const sent = localIds(), add = minus(sent, state.ack), remove = minus(state.ack, sent), dirty = profileDirty(state), logs = logsPending(state).length;
    if (!add.length && !remove.length && !dirty && !logs) return setStatus("ok");
    sending = true; setStatus("saving");
    try{
      if (dirty){
        const p = localProfile();
        await api("PATCH", "/api/me", {displayName:p.name, team:p.team}, keepalive);
        const s = load(); if (s && s.id === state.id){ s.name = p.name; s.team = p.team; save(s); }
        if (me){ me.member.displayName = p.name; me.member.team = p.team; }
      }
      if (add.length || remove.length){
        const r = await api("POST", "/api/me/picks", {add, remove}, keepalive);
        const s = load();
        if (s && s.id === state.id && s.on){
          s.ack = sent;                    // what we had when sending; later edits stay pending
          takeCloud(s, r.picks);
          if (me) me.picks = r.picks;
        }
      }
      if (logs) await pushLogs(keepalive);
      sending = false; status = ""; setStatus("ok");
      const s = load();
      if (s && s.on && (logsPending(s).length || minus(localIds(), s.ack).length || minus(s.ack, localIds()).length || profileDirty(s))) touch();
    }catch(e){
      sending = false;
      if (e.status === 401) signedOut("登入已過期，請重新登入。這台裝置上的紀錄都還在。");
      else setStatus(e.code === "too_many_picks" ? "full" : "waiting");
    }
  }
  // Called after every local change; one request per burst of taps.
  function touch(wait = 1200){
    if (!MEMBERS_ON) return;
    const s = load();
    if (!s) return paintNudge();
    if (!s.on) return;
    clearTimeout(sendTimer); sendTimer = setTimeout(() => push(), wait);
    if (status !== "waiting") status = "saving";
  }

  async function refresh(){
    if (!MEMBERS_ON) return;
    lastPull = Date.now();
    let data;
    try{ data = await api("GET", "/api/me"); }
    catch(e){
      if (e.status === 401) return signedOut(load() ? "登入已過期，請重新登入。這台裝置上的紀錄都還在。" : "");
      status = "waiting"; if (visible()) paint(); return;
    }
    me = data;
    let state = load();
    if (!state || state.id !== data.member.id){
      state = {id:data.member.id, on:false, ack:[]};
      // Nothing on this device that the account lacks → just start syncing.
      if (!minus(localIds(), data.picks).length && !LOGBOOK.sync.onlyHere(data.logs)) turnOn(state, data);
      save(state);
    }
    else if (state.on && takeCloud(state, data.picks, data.member, data.logs)) touch();
    status = load()?.on && status === "waiting" ? "ok" : status;
    paintNudge(); if (visible()) paint();
  }
  function turnOn(state, data){
    state.on = true; state.ack = localIds().filter(id => data.picks.includes(id));
    if (takeCloud(state, data.picks, data.member, data.logs)) touch();
  }
  async function merge(){
    const mine = localIds(), before = me.picks;
    const data = await api("POST", "/api/me/picks/merge", {picks:mine});
    me = data;
    const state = {id:data.member.id, on:true, ack:mine, fromCloud:minus(before, mine)};
    if (takeCloud(state, data.picks, data.member, data.logs)) await push();
    track("member_merge", {local:mine.length, cloud:before.length});
    message = {text: before.length ? `合併完成，現在帳號裡有 ${data.picks.length} 場。` : `已存進帳號，共 ${data.picks.length} 場。之後的勾選會自動同步。`};
  }
  async function undoMerge(){
    const state = load(), data = await api("POST", "/api/me/picks/undo-merge", {});
    me = data;
    if (state && state.fromCloud){
      // the device that merged goes back to its own records and stops syncing
      writeLocal(minus(localIds(), state.fromCloud));
      save({id:state.id, on:false, ack:[]});
      message = {text:"已復原。帳號和這台裝置都回到合併前的紀錄，這台先暫停同步。"};
    } else { if (state && state.on) takeCloud(state, data.picks, data.member, data.logs); message = {text:"已復原帳號裡的紀錄。"}; }
  }

  // ---- screens -----------------------------------------------------------
  const seasonCounts = ids => SEASON_YEARS.map(y => [y, ids.filter(id => id.startsWith(y + "-")).length]).filter(x => x[1]);
  const banner = () => message ? `<div class="mb-msg" role="status"${message.tone ? ` data-tone="${message.tone}"` : ""}>${esc(message.text)}</div>` : "";

  function loginHtml(){
    const p = config ? config.providers : null;
    const google = inApp
      ? `<div class="mb-msg" style="margin:0">Google 不允許在 App 內建的瀏覽器登入。${inLine ? `<a href="/?openExternalBrowser=1#account">用手機瀏覽器開啟</a>` : "請從右上角選單選「在瀏覽器開啟」"}，就能用 Google 登入。</div>`
      : `<a class="mb-btn" href="/api/auth/google/start" data-login="google">使用 Google 登入</a>`;
    return `<h1>登入，把紀錄留下來</h1>
      <p class="lede">登入後，進場紀錄會存進你的帳號，換手機或清除瀏覽器資料都不會不見。不登入也能照常使用全部功能。</p>
      <div class="mb-login">
        ${!p ? `<p class="mb-small" role="status">載入登入方式…</p>` : `
          ${p.line ? `<a class="mb-btn line" href="/api/auth/line/start" data-login="line">使用 LINE 登入</a>` : ""}
          ${p.google ? google : ""}
          ${p.email ? `${p.line || p.google ? `<div class="mb-or">或</div>` : ""}${emailHtml("登入")}` : ""}
          ${!p.google && !p.line && !p.email ? `<div class="mb-msg" style="margin:0">目前沒有可用的登入方式，請稍後再來。</div>` : ""}`}
        <p class="mb-small">登入即表示你同意<a href="#privacy">會員條款與隱私權說明</a>。我們只保存登入識別碼、你授權提供的 Email、勾選紀錄、看球明細、名字與支持球隊；照片不會上傳。</p>
      </div>`;
  }
  function emailHtml(verb){
    return codeFor
      ? `<form class="mb-form" id="mb-code"><div><label for="mb-code-in">寄到 ${esc(codeFor)} 的 6 位數驗證碼</label>
          <input class="code" id="mb-code-in" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required></div>
          <div class="mb-err" id="mb-err" role="alert"></div>
          <button class="mb-btn main" type="submit">${verb}</button>
          <p class="mb-small">10 分鐘內有效。沒收到的話，看一下垃圾信匣，或<button type="button" data-act="email-back" style="text-decoration:underline;text-underline-offset:3px">重新輸入 Email</button>。</p></form>`
      : `<form class="mb-form" id="mb-email"><div><label for="mb-email-in">Email</label>
          <input id="mb-email-in" type="email" autocomplete="email" placeholder="you@example.com" maxlength="254" required></div>
          <div id="mb-captcha"></div><div class="mb-err" id="mb-err" role="alert"></div>
          <button class="mb-btn main" type="submit">寄驗證碼給我</button></form>`;
  }
  const SYNC = {ok:"已同步", saving:"同步中…", waiting:"還沒同步，連上網路後會自動補上", full:"勾選場次超過上限，最新的變更沒有同步"};

  function accountHtml(){
    const m = me.member, state = load(), mine = localIds(), linked = new Set(m.identities.map(i => i.provider)), hasMail = m.identities.some(i => i.email);
    const addable = Object.keys(METHOD).filter(k => !linked.has(k) && config && config.providers[k]);
    const total = union(mine, me.picks).length;
    const ask = !(state && state.on) ? `<section class="mb-card ask" aria-label="合併紀錄">
        <h2>${me.picks.length ? "要把這台裝置的紀錄合併進帳號嗎？" : "把這台裝置的紀錄存進帳號？"}</h2>
        <div class="mb-sum"><span><b>${mine.length}</b>場在這台</span>${me.picks.length ? `<span><b>${me.picks.length}</b>場在帳號</span><span><b>${total}</b>場合併後</span>` : ""}</div>
        <p class="mb-small" style="margin-bottom:14px">${me.picks.length ? "重複的場次只算一次，兩邊的紀錄都不會被刪除，7 天內可以復原。看球明細會一起合併，同一場兩邊都有記時，留比較新的。" : "存進去之後，之後的勾選和看球明細會自動同步。"}還沒${me.picks.length ? "合併" : "存"}之前，這台的勾選不會同步。</p>
        <div class="mb-acts"><button class="mb-btn main small" data-act="merge">${me.picks.length ? `合併成 ${total} 場` : `存進帳號`}</button></div>
      </section>` : "";
    const counts = seasonCounts(state && state.on ? mine : me.picks);
    return `<h1>${m.displayName ? `${esc(m.displayName)}，你好` : "我的帳號"}</h1>
      <p class="mb-small" style="margin-top:6px">會員編號 ${esc(m.id)}</p>
      ${ask}
      <section class="mb-card"><h2>${state && state.on ? "進場紀錄" : "帳號裡的紀錄"}</h2>
        <div class="mb-sum">${counts.length ? counts.map(([y, n]) => `<span><b>${n}</b>場 ${y}</span>`).join("") : `<span>${state && state.on ? "還沒有勾選任何比賽" : "目前是空的"}</span>`}</div>
        ${state && state.on ? `<p class="mb-small" role="status">${SYNC[status] || SYNC.ok}</p>` : ""}
        ${LOGBOOK.on && (me.logs || []).length ? `<p class="mb-small" style="margin-top:4px">看球明細 ${me.logs.length} 場 · <a href="#log">去看明細</a></p>` : ""}
        ${me.merge && state && state.on ? `<div class="mb-row" style="margin-top:12px;border-top:1px solid var(--rule)"><div>合併時加入了 ${me.merge.added} 場<small>${md(me.merge.undoUntil.slice(0, 10))} 前可以復原</small></div><button class="mb-btn small" data-act="undo">復原合併</button></div>` : ""}
      </section>
      <section class="mb-card"><h2>個人資料</h2>
        <div class="mb-two"><div><label for="mb-name">名字</label><input id="mb-name" type="text" maxlength="20" value="${esc(localProfile().name)}" placeholder="顯示在回顧圖上" autocomplete="nickname"></div>
        <div><label for="mb-team">支持球隊</label><select id="mb-team"><option value="NONE">不指定</option>${TEAM_ORDER.map(t => `<option value="${esc(t)}"${localProfile().team.replace(/^[PT]S:/, "") === t ? " selected" : ""}>${esc(TEAMS[t].short)}</option>`).join("")}</select></div></div>
      </section>
      <section class="mb-card"><h2>登入方式</h2>
        ${m.identities.map(i => `<div class="mb-row"><div>${METHOD[i.provider]}<small>${esc(i.email || "已綁定")}</small></div>${m.identities.length > 1 ? `<button class="mb-btn small" data-act="unlink" data-provider="${i.provider}">解除</button>` : ""}</div>`).join("")}
        ${m.identities.length < 2 && addable.length ? `<p class="mb-small" style="margin:10px 0 14px">建議再綁一種，萬一哪天登不進其中一個，還進得來。</p>` : ""}
        <div class="mb-acts">${addable.filter(k => k !== "email" && !(k === "google" && inApp)).map(k => `<a class="mb-btn small" href="/api/auth/${k}/start?link=1">加綁 ${METHOD[k]}</a>`).join("")}</div>
        ${addable.includes("email") ? `<div style="margin-top:16px">${emailHtml("加綁 Email")}</div>` : ""}
      </section>
      ${config && config.assistants ? assistantHtml() : ""}
      <section class="mb-card"><h2>接收消息</h2>
        <label class="mb-check"><input type="checkbox" id="mb-news"${m.news ? " checked" : ""}${hasMail ? "" : " disabled"}><span>用 Email 通知我開季、季末回顧圖等消息，一年不超過 6 封。<span class="mb-small" style="display:block">${hasMail ? "隨時可以在這裡關掉。" : "要先綁定有提供 Email 的登入方式。"}</span></span></label>
      </section>
      <section class="mb-card"><h2>我的資料</h2>
        <div class="mb-acts"><a class="mb-btn small" href="/api/me/export" download>下載我的資料</a><button class="mb-btn small" data-act="logout">登出</button><button class="mb-btn small" data-act="logout-clear">登出並清除這台的紀錄</button><button class="mb-btn small" data-act="logout-all">登出所有裝置</button></div>
        <div style="margin-top:18px;padding-top:16px;border-top:1px solid var(--rule)">${askDelete
          ? `<p style="margin-bottom:12px"><b>確定要刪除帳號嗎？</b>帳號、登入方式和雲端的 ${me.picks.length} 場紀錄會立刻刪除，無法復原。這台裝置上的紀錄會留著。</p><div class="mb-acts"><button class="mb-btn small danger" data-act="delete-yes">確定刪除帳號</button><button class="mb-btn small" data-act="delete-no">先不要</button></div>`
          : `<button class="mb-small" data-act="delete" style="min-height:44px;text-decoration:underline;text-underline-offset:3px">刪除帳號</button>`}</div>
      </section>
      <p class="mb-small" style="margin-top:22px"><a href="#privacy">會員條款與隱私權說明</a></p>`;
  }
  // The member's own ChatGPT / Claude, connected through worker/agents.js.
  function assistantHtml(){
    const day = iso => esc(taipeiDate(Date.parse(iso)).replace(/-/g, "/")), list = me.assistants || [], url = `${location.origin}/mcp`;
    return `<section class="mb-card" id="assistants"><h2>AI 助理</h2>
      <p class="mb-small">連接後，可以直接跟 ChatGPT 或 Claude 說「我今天在洲際坐一壘側，喝了兩杯啤酒」，它會幫你勾選比賽、記看球明細。它看得到也改得到你的進場紀錄和明細，但看不到 Email，也不能刪除帳號。</p>
      ${list.map(a => `<div class="mb-row"><div>${esc(a.name)}<small>${day(a.createdAt)} 連接${a.lastUsedAt ? `，最後使用 ${day(a.lastUsedAt)}` : ""}</small></div><button class="mb-btn small" data-act="disconnect" data-id="${esc(a.id)}">中斷連接</button></div>`).join("")}
      <div class="mb-copy"><label for="mb-mcp">在 ChatGPT 或 Claude 新增自訂連接器時，貼上這個網址</label><div><input id="mb-mcp" type="text" readonly value="${esc(url)}"><button class="mb-btn small" data-act="copy-mcp">複製</button></div></div>
    </section>`;
  }
  function paint(){
    if (!visible()) return;
    // keep a half-typed name or e-mail when a background sync repaints
    const focus = document.activeElement && viewEl.contains(document.activeElement) ? document.activeElement : null;
    if (focus && /^(INPUT|SELECT)$/.test(focus.tagName) && focus.type !== "checkbox"){
      const line = viewEl.querySelector("p[role=status]"); if (line && me) line.textContent = SYNC[status] || SYNC.ok;
      return;
    }
    dropCaptcha();
    viewEl.innerHTML = `<div class="mb">${banner()}${me ? accountHtml() : load() ? `<p class="mb-small" role="status">${status === "waiting" ? "連不上網路，這台裝置的紀錄都還在，連線後再打開這頁。" : "載入帳號…"}</p>` : loginHtml()}</div>`;
    mountCaptcha();
  }
  function open(){
    paint();
    if (!config) api("GET", "/api/auth/config").then(c => { config = c; paint(); }, e => { message = {tone:"bad", text:explain(e.code)}; config = {providers:{}}; paint(); });
    if (load() && Date.now() - lastPull > 5000) refresh();
  }
  function leave(){ message = null; askDelete = false; codeFor = ""; dropCaptcha(); }

  // Turnstile guards the only step that costs money: sending mail.
  function dropCaptcha(){ if (captcha !== null && window.turnstile) try{ turnstile.remove(captcha); }catch(e){} captcha = null; captchaToken = ""; }
  function mountCaptcha(){
    const box = document.getElementById("mb-captcha");
    if (!box || !config || !config.turnstileSiteKey || captcha !== null) return;
    if (!window.turnstile){
      if (!document.getElementById("mb-ts")) document.head.append(Object.assign(document.createElement("script"), {id:"mb-ts", src:"https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit", async:true, onload:mountCaptcha}));
      return;
    }
    captcha = turnstile.render(box, {sitekey:config.turnstileSiteKey, action:"member_email", appearance:"interaction-only", language:"zh-tw",
      callback:t => captchaToken = t, "expired-callback":() => captchaToken = "", "error-callback":() => { captchaToken = ""; }});
  }
  async function waitCaptcha(){ for (let i = 0; i < 80 && !captchaToken; i++) await new Promise(r => setTimeout(r, 100)); return captchaToken || (MEMBER_TEST && "test-token"); }
  const MEMBER_TEST = ["localhost", "127.0.0.1"].includes(location.hostname);

  async function run(fn, button){
    if (busy) return;
    busy = true; if (button) button.disabled = true; message = null;
    try{ await fn(); }catch(e){
      if (e.status === 401 && me) signedOut("登入已過期，請重新登入。這台裝置上的紀錄都還在。");
      else message = {tone:"bad", text:explain(e.code)};
    }
    busy = false; if (button) button.disabled = false;
    if (document.activeElement && viewEl.contains(document.activeElement)) document.activeElement.blur();
    paint(); if (message) window.scrollTo({top:0, behavior:"smooth"});
  }
  async function logout(everywhere, clear){
    await push();
    await api("POST", "/api/auth/logout", {everywhere});
    save(null); me = null; status = "ok";
    if (clear){ writeLocal([]); LOGBOOK.sync.clear(); writeProfile({name:"", team:"NONE"}); }
    message = {text: clear ? "已登出，這台裝置的勾選、看球明細、名字與支持球隊也清除了；照片請到戰績頁移除。" : "已登出。這台裝置的紀錄還留著。"};
    paintNudge();
  }
  const ACT = {
    merge, undo:undoMerge,
    logout:() => logout(false, false), "logout-clear":() => logout(false, true), "logout-all":() => logout(true, false),
    async unlink(b){ await api("DELETE", `/api/me/identities/${b.dataset.provider}`, {}); await refresh(); message = {text:`已解除 ${METHOD[b.dataset.provider]}。`}; },
    async delete(){ askDelete = true; }, async "delete-no"(){ askDelete = false; },
    async "delete-yes"(){
      await api("DELETE", "/api/me", {confirm:me.member.id});
      save(null); me = null; askDelete = false; track("member_delete"); message = {text:"帳號已刪除。這台裝置的紀錄還留著，網站照常可以用。"}; paintNudge();
    },
    async disconnect(b){ await api("DELETE", `/api/me/assistants/${b.dataset.id}`, {}); me.assistants = me.assistants.filter(a => a.id !== b.dataset.id); message = {text:"已中斷連接，它不能再讀寫你的紀錄。"}; },
    async "copy-mcp"(){
      const input = document.getElementById("mb-mcp");
      try{ await navigator.clipboard.writeText(input.value); message = {text:"已複製連接器網址。"}; }catch(e){ input.focus(); input.select(); throw {code:"copy_failed"}; }
    },
    async "email-back"(){ codeFor = ""; },
  };
  viewEl.addEventListener("click", e => {
    const login = e.target.closest("[data-login]"); if (login) track("member_login_start", {method:login.dataset.login});
    const b = e.target.closest("[data-act]"); if (b) run(() => ACT[b.dataset.act](b), b);
  });
  viewEl.addEventListener("submit", async e => {
    e.preventDefault();
    const err = document.getElementById("mb-err"), button = e.target.querySelector("[type=submit]");
    if (button.disabled) return;
    err.textContent = ""; button.disabled = true;
    try{
      if (e.target.id === "mb-email"){
        const email = document.getElementById("mb-email-in").value.trim(), token = await waitCaptcha();
        if (!token) throw {code:"turnstile_failed"};
        track("member_login_start", {method:"email"});
        const r = await api("POST", "/api/auth/email/start", {email, turnstileToken:token});
        codeFor = email; document.activeElement.blur(); paint();
        const input = document.getElementById("mb-code-in"); if (r.devCode) input.value = r.devCode; input.focus();
      } else {
        const r = await api("POST", "/api/auth/email/verify", {email:codeFor, code:document.getElementById("mb-code-in").value, link:Boolean(me)});
        codeFor = ""; document.activeElement.blur(); finish(r.result); await refresh(); paint();
      }
    }catch(x){
      err.textContent = explain(x.code); button.disabled = false;
      if (e.target.id === "mb-email" && window.turnstile && captcha !== null){ captchaToken = ""; turnstile.reset(captcha); }
    }
  });
  viewEl.addEventListener("change", e => {
    if (e.target.id === "mb-team"){ store.set(K_TEAM, e.target.value); e.target.blur(); touch(); }
    if (e.target.id === "mb-news"){ const on = e.target.checked; run(async () => { await api("PATCH", "/api/me", {news:on}); me.member.news = on; message = {text: on ? "好，有消息會寄信給你。" : "已關閉，不會再寄消息給你。"}; }); }
  });
  viewEl.addEventListener("input", e => { if (e.target.id === "mb-name"){ store.set(K_NAME, e.target.value); nameEl.value = e.target.value; touch(); } });

  function finish(result){
    const good = {welcome:"歡迎加入！", ok:"登入成功。", linked:"綁定完成，之後兩種方式都能登入。"}[result];
    message = good ? {text:good} : {tone:"bad", text:explain(result)};
    if (good) track("member_login", {result});
  }

  // ---- reminder on the result page ---------------------------------------
  function paintNudge(){
    const el = document.getElementById("member-nudge");
    el.hidden = !MEMBERS_ON || Boolean(load()) || localIds().length < 3;
    if (!el.hidden) el.innerHTML = `<span>這 ${localIds().length} 場目前只存在這台裝置。登入後會存進帳號，換手機也不會不見。</span><a class="btn-ghost" href="#account">登入保存</a>`;
  }

  // ---- terms and privacy --------------------------------------------------
  function renderPrivacy(){
    const who = MEMBER_OPERATOR || "（營運者名稱待填）";
    privacyEl.innerHTML = `<div class="mb mb-legal">
      ${MEMBER_OPERATOR ? "" : `<div class="mb-msg" data-tone="bad" role="note">這是測試用草稿，營運者名稱還沒填，也還沒經過律師審閱。</div>`}
      <h1>會員條款與隱私權說明</h1>
      <p class="lede">會員是選填的。沒有登入時，你的勾選紀錄、看球明細、名字、支持球隊和照片都只存在你的裝置。</p>
      <h2>誰在營運</h2><p>mybaseballgame.com 由 ${esc(who)} 營運，是球迷自製的非官方網站，與中華職棒大聯盟及各球團沒有隸屬、授權或贊助關係。聯絡信箱：support@mybaseballgame.com。</p>
      <h2>登入後，我們保存什麼</h2>
      <table><thead><tr><th scope="col">資料</th><th scope="col">用途</th></tr></thead><tbody>
        <tr><td>Google 或 LINE 提供的使用者識別碼</td><td>認得是同一個人登入</td></tr>
        <tr><td>Email（你用 Email 登入，或 Google、LINE 經你同意提供）</td><td>登入、必要的帳號通知；你另外同意時，才寄網站消息</td></tr>
        <tr><td>勾選的場次、名字、支持球隊</td><td>在不同裝置顯示你的紀錄與回顧圖</td></tr>
        <tr><td>看球明細：你自己填的座位、吃喝、周邊、金額、趣事和一句話（都可以不填）</td><td>在不同裝置顯示你的明細與收據</td></tr>
        <tr><td>你連接的 AI 助理名稱、連接與最後使用時間（有連接才有）</td><td>讓助理依你的要求讀寫紀錄，也讓你隨時中斷</td></tr>
        <tr><td>加入時間、最後登入時間、同意條款的版本</td><td>管理帳號</td></tr>
        <tr><td>索取驗證碼時的 Email 與 IP，經過加密雜湊，無法還原，約 2 天後清除</td><td>防止有人大量寄信</td></tr>
      </tbody></table>
      <h2>我們不收什麼</h2><p>不收密碼、生日、電話、地址。照片只在你的裝置上處理，不會上傳，我們看不到。</p>
      <h2>保存多久、在哪裡</h2><p>保存到你刪除帳號為止。資料放在 Cloudflare 的雲端資料庫，可能位於台灣以外的地區。刪除帳號後，資料會立刻從資料庫移除；系統的災難復原備份最長會再保留 30 天，之後自動清除。</p>
      <h2>誰會看到</h2><p>只有營運者，以及提供服務所需的廠商：Cloudflare（主機、資料庫、寄信、機器人驗證），以及你選用的 Google 或 LINE 登入。你連接 AI 助理（例如 ChatGPT、Claude）後，你的進場紀錄、看球明細、名字與支持球隊會依你的要求傳給它，並依該公司的隱私權政策處理。我們不會出售你的資料，也不會提供給廣告商。網站另外用 Google Analytics 統計瀏覽與點擊，不會送出你的會員編號、Email、名字，或明細裡的文字和金額。</p>
      <h2>你可以做什麼</h2><ul>
        <li>在<a href="#account">帳號頁</a>查看、修改、下載你的資料。</li>
        <li>隨時關閉網站消息，或刪除整個帳號。</li>
        <li>也可以寫信要求查詢、更正、停止使用或刪除你的資料。</li></ul>
      <p style="margin-top:8px">這些資料都可以選擇不提供。不提供就不能使用會員同步，其他功能不受影響。</p>
      <h2>使用規則</h2><ul>
        <li>會員功能免費。請使用你自己的帳號，不要干擾網站或大量註冊。</li>
        <li>戰績與統計僅供娛樂參考，賽果以 CPBL 官方公布為準。</li>
        <li>網站由個人維護，可能中斷或調整。重要紀錄建議定期下載備份。</li>
        <li>未滿 18 歲請先取得家長或監護人同意。</li></ul>
      <h2>條款更新</h2><p>有重大變更時，會在網站公告並在你下次登入時提醒。版本：${/*__TERMS_VERSION__*/}</p>
    </div>`;
  }

  // ---- start ---------------------------------------------------------------
  function init(){
    if (!MEMBERS_ON) return;
    document.querySelectorAll("[data-members-only]").forEach(el => el.hidden = false);
    document.querySelectorAll("[data-members-copy]").forEach(el => el.innerHTML = el.dataset.membersCopy);
    const url = new URL(location.href), result = url.searchParams.get("member");
    if (result || url.searchParams.has("openExternalBrowser")){
      if (result) finish(result);
      url.searchParams.delete("member"); url.searchParams.delete("openExternalBrowser");
      history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
    if (["welcome", "ok", "linked"].includes(result) || load()) refresh();
    paintNudge();
    addEventListener("online", () => push());
    document.addEventListener("visibilitychange", () => {
      if (document.hidden){ clearTimeout(sendTimer); push(true); }
      else if (load() && Date.now() - lastPull > 60e3) refresh();
    });
  }
  return {on:MEMBERS_ON, signedIn:() => Boolean(load()?.on), init, open, leave, touch, paintNudge, renderPrivacy};
})();
