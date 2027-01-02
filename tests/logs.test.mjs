import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../worker/index.js";
import * as core from "../src/log-core.js";
import { GAMES, LOG_OPTIONS } from "../worker/logs.js";
import { browser, count, makeEnv, oauthLogin, ORIGIN } from "./helpers.mjs";

const beer = { type: "food", name: "啤酒", qty: 2, price: 90 };
const game = GAMES.get("2026-A-001");   // 兄弟 2:3 桃猿, 大巨蛋
const member = async (env, sub = "U1") => { const b = browser(env); await oauthLogin(b, "line", { sub }); return b; };

test("a log is cleaned: unknown choices, blanks, duplicates and limits", () => {
  const log = core.cleanLog({ seat: { area: "moon", text: " B區\n12排 ", price: "450" }, items: [beer, { type: "food", name: "啤酒", qty: 1 }, { type: "x", name: "a", qty: 1 }, { type: "goods", name: "毛巾", qty: 0 }, { type: "goods", name: "球".repeat(30), qty: 500, price: -1 }], moments: ["foul", "foul", "nope"], note: "a\u202eb", by: "x" }, LOG_OPTIONS);
  assert.deepEqual(log.seat, { area: "", text: "B區 12排", price: 450 });
  assert.deepEqual(log.items, [{ type: "food", name: "啤酒", qty: 3, price: 90 }, { type: "goods", name: "球".repeat(16), qty: 99, price: null }]);
  assert.deepEqual(log.moments, ["foul"]); assert.equal(log.note, "a b");
  for (const junk of [null, 1, "x", [], { items: "no" }]) assert.ok(core.isBlank(core.cleanLog(junk, LOG_OPTIONS)));
});

test("receipts add up, hide amounts on request, and never pass for a real invoice", () => {
  const log = core.cleanLog({ seat: { area: "first", price: 450 }, items: [beer, { type: "goods", name: "毛巾", qty: 1 }], moments: ["homer"] }, LOG_OPTIONS);
  const r = core.gameReceipt(game, log, LOG_OPTIONS, { team: "樂天桃猿" });
  assert.equal(r.total.value, "NT$630"); assert.match(r.total.label, /有填金額/); assert.equal(r.result, "W");
  const hidden = core.receiptText(core.gameReceipt(game, log, LOG_OPTIONS, { showMoney: false }));
  assert.ok(!/450|180|630|NT\$/.test(hidden)); assert.match(hidden, /非統一發票/);
  const s = core.seasonReceipt(2026, [{ game, log }, { game, log: null }], LOG_OPTIONS, { team: "樂天桃猿", teamShort: "桃猿" });
  assert.equal(s.stats.games, 2); assert.equal(s.stats.logged, 1); assert.equal(s.total.value, "NT$630");
  assert.ok(!s.facts.some(([k]) => k === "平均看兄弟贏一場"));
  assert.equal(core.resultFor({ away: "中信兄弟", home: "味全龍" }, "味全龍"), "", "no result yet");
});

test("game ids match the page for every kind of game", () => {
  assert.equal([...GAMES.keys()].filter((id) => id.startsWith("2026-A-")).length, 360);
  for (const id of ["2026-E-001", "2026-C-001"]) assert.ok(GAMES.get(id).as !== undefined, id);
});

test("the site has three entries and no fan community", () => {
  const html = readFileSync(new URL("../docs/index.html", import.meta.url), "utf8"), nav = /<nav class="site-nav"[\s\S]*?<\/nav>/.exec(html)[0];
  assert.deepEqual([...nav.matchAll(/href="(#\w+)"/g)].map((m) => m[1]), ["#pick", "#result", "#account"]);
  assert.ok(!html.includes('id="view-community"') && !html.includes("#community"));
});

test("totals of a season under way say so", () => {
  const entries = [{ game, log: core.cleanLog({ items: [beer] }, LOG_OPTIONS) }];
  assert.match(core.receiptText(core.seasonReceipt(2027, entries, LOG_OPTIONS, { asOf: "2027-05-12" })), /累計明細.*截至 05\/12/);
  assert.ok(!/截至/.test(core.receiptText(core.seasonReceipt(2026, entries, LOG_OPTIONS))));
});

test("the page carries the same rules as the Worker", () => {
  const html = readFileSync(new URL("../docs/index.html", import.meta.url), "utf8"), src = readFileSync(new URL("../src/log-core.js", import.meta.url), "utf8");
  for (const name of src.matchAll(/^export function (\w+)\(.*$/gm)) assert.ok(html.includes(name[0].replace("export ", "")), `${name[1]}: run tools/build.py`);
});

test("logs sync per game: newer wins, older is refused and corrected, clearing spreads", async () => {
  const env = makeEnv(), b = await member(env), save = (...logs) => b.call("POST", "/api/me/logs", { logs }), id = "2026-A-001", now = Date.now();
  assert.deepEqual((await save({ id, u: now - 1000, log: { items: [beer] } })).body.saved, [{ id, u: now - 1000 }]);
  const stale = (await save({ id, u: now - 5000, log: { note: "old" } })).body;
  assert.deepEqual(stale.saved, []); assert.equal(stale.logs[0].log.items[0].name, "啤酒");
  const fast = (await save({ id, u: now + 9e9, log: { note: "clock runs ahead" } })).body.saved[0];
  assert.ok(fast.u <= Date.now(), "a fast clock is pulled back");
  await new Promise((r) => setTimeout(r, 3));
  await save({ id, u: Date.now(), log: null });
  const me = (await b.call("GET", "/api/me")).body;
  assert.equal(me.logs[0].log, null); assert.equal(count(env, "member_logs"), 1);
  for (const bad of [[], [{ id: "x", u: 1 }], [{ id, u: "1" }], [{ id, u: -1 }], Array(21).fill({ id, u: 1, log: null })]) assert.equal((await b.call("POST", "/api/me/logs", { logs: bad })).status, 400);
});

test("members never see each other's logs; undoing a merge and deleting the account remove them", async () => {
  const env = makeEnv(), a = await member(env, "A"), b = await member(env, "B"), log = { id: "2026-A-009", u: Date.now(), log: { note: "private" } };
  await a.call("POST", "/api/me/picks", { add: ["2026-A-001"] });
  await a.call("POST", "/api/me/picks/merge", { picks: ["2026-A-009"] });
  await a.call("POST", "/api/me/logs", { logs: [log] });
  assert.deepEqual((await b.call("GET", "/api/me")).body.logs, []);
  await a.call("POST", "/api/me/picks/undo-merge"); assert.equal(count(env, "member_logs"), 0);
  await a.call("POST", "/api/me/logs", { logs: [log] });
  const { id } = (await a.call("GET", "/api/me")).body.member;
  await a.call("DELETE", "/api/me", { confirm: id }); assert.equal(count(env, "member_logs"), 0);
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/api/me/logs`, { method: "POST", headers: { origin: ORIGIN }, body: "{}" }), env)).status, 401);
});
