// Shared rules of the game log ("看球明細"): what a log may hold, totals, and
// the content of a receipt. Used by the page (tools/build.py inlines it as
// LOG_CORE) and by the Worker (worker/logs.js, worker/agents.js), so a receipt
// printed by an AI assistant always says the same as the one on the site.
// Pure functions only: no DOM, no storage, no clock.
//
// A log: {seat:{area, text, price}, items:[{type:"food"|"goods", name, qty, price}],
//         moments:[id], note, by}. `price` is per unit in NT$, null = not filled in.

export const LOG_LIMITS = { items: 40, name: 16, seat: 24, note: 60, qty: 99, price: 99999 };

const tidy = (value, max) => [...String(value ?? "").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim()].slice(0, max).join("").trim();
const whole = (value, max) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : null;
};

export const emptyLog = () => ({ seat: { area: "", text: "", price: null }, items: [], moments: [], note: "", by: "" });

// Anything in → a valid log. Unknown areas and moments are dropped.
export function cleanLog(input, options) {
  const L = LOG_LIMITS, raw = input && typeof input === "object" ? input : {}, seat = raw.seat && typeof raw.seat === "object" ? raw.seat : {};
  const log = emptyLog(), seen = new Map();
  log.seat.area = options.areas.some((a) => a.id === seat.area) ? seat.area : "";
  log.seat.text = tidy(seat.text, L.seat);
  log.seat.price = whole(seat.price, L.price);
  for (const item of Array.isArray(raw.items) ? raw.items : []) {
    const type = item?.type === "goods" ? "goods" : item?.type === "food" ? "food" : null;
    const name = tidy(item?.name, L.name), qty = whole(item?.qty, L.qty);
    if (!type || !name || !qty) continue;
    const key = `${type}:${name}`, price = whole(item.price, L.price);
    if (seen.has(key)) { const had = seen.get(key); had.qty = Math.min(L.qty, had.qty + qty); had.price ??= price; continue; }
    if (log.items.length >= L.items) break;
    const row = { type, name, qty, price };
    seen.set(key, row); log.items.push(row);
  }
  log.moments = [...new Set(Array.isArray(raw.moments) ? raw.moments : [])].filter((id) => options.moments.some((m) => m.id === id));
  log.note = tidy(raw.note, L.note);
  log.by = tidy(raw.by, 30);
  return log;
}
export const isBlank = (log) => !log || !(log.seat.area || log.seat.text || log.seat.price !== null || log.items.length || log.moments.length || log.note);

export function logTotals(log) {
  const t = { ticket: log.seat.price ?? 0, food: 0, goods: 0, foodQty: 0, goodsQty: 0, priced: log.seat.price !== null, missing: false };
  for (const i of log.items) {
    t[`${i.type}Qty`] += i.qty;
    if (i.price === null) t.missing = true;
    else { t[i.type] += i.price * i.qty; t.priced = true; }
  }
  t.sum = t.ticket + t.food + t.goods;
  return t;
}

const labelOf = (list, id) => list.find((x) => x.id === id)?.label || "";
export const money = (n) => `NT$${Math.round(n).toLocaleString("en-US")}`;
// "W" / "L" / "T" for `team`, "" when it did not play or the result is not in yet.
export function resultFor(game, team) {
  if (!team || game.as === undefined || game.hs === undefined || (game.away !== team && game.home !== team)) return "";
  if (game.as === game.hs) return "T";
  return (game.as > game.hs ? game.away : game.home) === team ? "W" : "L";
}

// The closing line: one remark, most specific first.
export function remark(log, result) {
  const has = (id) => log.moments.includes(id), t = logTotals(log);
  if (has("foul")) return "全場最會接球的，坐在看台上";
  if (has("first")) return "第一次進場，歡迎入坑";
  if (has("rain")) return "風雨無阻，真球迷認證";
  if (has("screen")) return "今天你也是場上焦點";
  if (has("walkoff")) return "沒提早走，是今天最好的決定";
  if (t.goodsQty >= 3 || t.goods >= 1500) return "周邊攤位感謝您的大力支持";
  if (t.foodQty >= 5) return "今天主要是來吃的";
  if (has("voice")) return "喉嚨已用盡，下一場再補貨";
  if (has("late")) return "遲到概不退費，下次早點來";
  if (result === "W") return "勝利的滋味，已內含";
  if (result === "L") return "輸球概不退換，歡迎再度光臨";
  if (result === "T") return "和局不找零，下次再分勝負";
  return "感謝光臨，下一場見";
}

// One game → the rows of its receipt. `game`: {id, date, away, home, as, hs, venue, label}.
export function gameReceipt(game, log, options, { team = "", name = "", showMoney = true } = {}) {
  const t = logTotals(log), cash = showMoney && t.priced, result = resultFor(game, team);
  const amount = (price, qty) => (!cash ? "" : price === null ? "—" : Math.round(price * qty).toLocaleString("en-US"));
  const rows = [], area = labelOf(options.areas, log.seat.area);
  if (area || log.seat.text || log.seat.price !== null) rows.push({ name: `門票${area ? ` ${area}` : ""}`, sub: log.seat.text, qty: 1, amount: amount(log.seat.price, 1) });
  for (const type of ["food", "goods"]) for (const i of log.items) if (i.type === type) rows.push({ name: i.name, qty: i.qty, amount: amount(i.price, i.qty) });
  const pieces = t.foodQty + t.goodsQty;
  return {
    kind: "game", title: "看球收據", no: game.id, game, result, name, cash, rows,
    gifts: log.moments.map((id) => ({ name: labelOf(options.moments, id), qty: 1, amount: "無價" })),
    total: cash ? { label: t.missing ? "合計（有填金額的）" : "合計", value: money(t.sum) } : pieces ? { label: "吃喝與周邊", value: `${pieces} 份` } : null,
    note: log.note, remark: remark(log, result),
  };
}

// Many games → season totals. `entries`: [{game, log}] for every attended game (log may be null).
export function seasonTotals(entries, options, team = "") {
  const s = { games: entries.length, logged: 0, ticket: 0, food: 0, goods: 0, sum: 0, priced: 0, missing: false, wins: 0, areas: new Map(), foods: new Map(), goodsList: new Map(), moments: new Map() };
  const bump = (map, key, qty, cost = 0) => { const v = map.get(key) || { name: key, qty: 0, cost: 0 }; v.qty += qty; v.cost += cost; map.set(key, v); };
  for (const { game, log } of entries) {
    if (isBlank(log)) continue;
    const t = logTotals(log);
    s.logged++; s.ticket += t.ticket; s.food += t.food; s.goods += t.goods; s.sum += t.sum; s.missing ||= t.missing;
    if (t.priced) { s.priced++; if (resultFor(game, team) === "W") s.wins++; }
    if (log.seat.area) bump(s.areas, labelOf(options.areas, log.seat.area), 1);
    for (const i of log.items) bump(i.type === "food" ? s.foods : s.goodsList, i.name, i.qty, (i.price ?? 0) * i.qty);
    for (const id of log.moments) bump(s.moments, labelOf(options.moments, id), 1);
  }
  for (const k of ["areas", "foods", "goodsList", "moments"]) s[k] = [...s[k].values()].sort((a, b) => b.qty - a.qty || b.cost - a.cost);
  return s;
}

// `asOf` ("2027-05-12") while the season is still being played: totals so far, not the year.
export function seasonReceipt(year, entries, options, { team = "", teamShort = "", name = "", showMoney = true, asOf = "" } = {}) {
  const s = seasonTotals(entries, options, team), cash = showMoney && s.priced > 0;
  const list = (title, rows, max, gift) => rows.length ? [{ title, more: Math.max(0, rows.length - max), rows: rows.slice(0, max).map((r) => ({ name: r.name, qty: r.qty, amount: gift ? "無價" : cash && r.cost ? Math.round(r.cost).toLocaleString("en-US") : "" })) }] : [];
  const facts = [];
  if (cash) {
    if (s.ticket) facts.push(["門票", money(s.ticket)]);
    if (s.food) facts.push(["吃喝", money(s.food)]);
    if (s.goods) facts.push(["周邊", money(s.goods)]);
    facts.push(["平均每場", money(s.sum / s.priced)]);
    if (s.wins) facts.push([`平均看${teamShort}贏一場`, money(s.sum / s.wins)]);
  }
  const top = s.foods[0], best = s.moments[0];
  return {
    kind: "season", title: asOf ? "累計明細" : "年度總明細", no: `${year} 球季${asOf ? `，截至 ${asOf.slice(5).replace("-", "/")}` : ""}`, year, name, cash, stats: s,
    sections: [...list("常坐的位置", s.areas, 3), ...list("吃喝", s.foods, 6), ...list("周邊", s.goodsList, 6), ...list("本季贈品", s.moments, 6, true)],
    facts, total: cash ? { label: s.missing ? "總計（有填金額的）" : "總計", value: money(s.sum) } : null,
    remark: top && top.qty >= 10 ? asOf ? `到目前為止，都靠${top.name}撐著` : `這一季，靠${top.name}撐過來的` : best && best.qty >= 3 ? `${best.name}，你遇到 ${best.qty} 次` : s.logged >= 20 ? "球場是你的第二個家" : asOf ? "感謝光臨，下一場見" : "感謝光臨，下一季見",
  };
}

// Plain-text version, for AI assistants and the accessible label of the picture.
export function receiptText(r, short = (team) => team) {
  const line = (x) => `${x.name}${x.sub ? `（${x.sub}）` : ""} ×${x.qty}${x.amount ? `　${x.amount}` : ""}`, out = [`【${r.title}】${r.no}`];
  if (r.kind === "game") {
    const g = r.game, score = g.as === undefined ? "等賽果" : `${g.as}:${g.hs}`;
    out.push(`${g.date}　${g.venue || "球場未定"}　${short(g.away)} ${score} ${short(g.home)}`, ...r.rows.map(line));
    if (r.gifts.length) out.push("本場贈品：" + r.gifts.map((x) => x.name).join("、"));
  } else {
    out.push(`進場 ${r.stats.games} 場，記了 ${r.stats.logged} 場`);
    for (const s of r.sections) out.push(`${s.title}：${s.rows.map(line).join("、")}${s.more ? `，另有 ${s.more} 項` : ""}`);
    out.push(...r.facts.map(([k, v]) => `${k}：${v}`));
  }
  if (r.total) out.push(`${r.total.label}：${r.total.value}`);
  if (r.note) out.push(`「${r.note}」`);
  out.push(r.remark, "（球迷紀念用，非統一發票）");
  return out.join("\n");
}
