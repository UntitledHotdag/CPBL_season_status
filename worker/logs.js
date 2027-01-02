// Game logs in the cloud: storage and the list of games. What a log may hold
// and what a receipt says lives in src/log-core.js, shared with the page.
import options from "../src/log-options.json" with { type: "json" };
import games2026 from "../src/games.json" with { type: "json" };
import games2027 from "../src/games-2027.json" with { type: "json" };
import postseason from "../src/postseason.json" with { type: "json" };
import taiwanSeries from "../src/taiwan-series.json" with { type: "json" };
import { cleanLog, isBlank } from "../src/log-core.js";

export const LOG_OPTIONS = options;
export const MAX_LOGS = 3000;
const GAME_ID = /^20\d\d-[AEC]-\d{3}$/;
const pad = (n) => String(n).padStart(3, "0");

// Same ids as the page: 2026-A-001 例行賽, E 季後挑戰賽, C 台灣大賽.
export function buildGames(seasons) {
  const all = new Map(), add = (id, g) => all.set(id, { id, ...g });
  for (const { year, games = [], playoffs = [], finals = [] } of seasons) {
    for (const g of games) add(`${year}-A-${pad(g.n)}`, { date: g.d, away: g.a, home: g.h, as: g.as, hs: g.hs, venue: g.v || "", label: `例行賽 ${pad(g.n)}` });
    for (const g of playoffs) add(`${year}-E-${pad(g.g)}`, { date: g.d, away: g.a, home: g.h, as: g.as, hs: g.hs, venue: g.v || "", label: `季後挑戰賽 G${g.g}` });
    for (const g of finals) if (g.dataReady && !g.notPlayed) add(`${year}-C-${pad(g.g)}`, { date: g.date, away: g.away, home: g.home, as: g.awayScore, hs: g.homeScore, venue: g.venue || "", label: `台灣大賽 G${g.g}` });
  }
  return all;
}
export const GAMES = buildGames([{ year: 2026, games: games2026, playoffs: postseason, finals: taiwanSeries }, { year: 2027, games: games2027 }]);

const parse = (row) => ({ id: row.game_id, u: row.updated_at, log: row.log_json ? cleanLog(JSON.parse(row.log_json), options) : null });
export async function readLogs(env, memberId) {
  const rows = await env.DB.prepare("SELECT game_id, log_json, updated_at FROM member_logs WHERE member_id = ? ORDER BY game_id").bind(memberId).all();
  return (rows.results || []).map(parse);
}
export async function readLog(env, memberId, gameId) {
  const row = await env.DB.prepare("SELECT game_id, log_json, updated_at FROM member_logs WHERE member_id = ? AND game_id = ?").bind(memberId, gameId).first();
  return row ? parse(row) : null;
}
// Older than what is stored → left alone.
export const logWrite = (env, memberId, { id, u, log }) => env.DB.prepare(
  `INSERT INTO member_logs (member_id, game_id, log_json, updated_at) VALUES (?, ?, ?, ?)
   ON CONFLICT(member_id, game_id) DO UPDATE SET log_json = excluded.log_json, updated_at = excluded.updated_at WHERE excluded.updated_at > member_logs.updated_at`,
).bind(memberId, id, isBlank(log) ? "" : JSON.stringify(log), u);

// A device sends what changed: [{id, u, log|null}], at most 20 games at a time.
export async function saveLogs(env, member, body, tools) {
  const now = Date.now(), rows = Array.isArray(body.logs) ? body.logs : null;
  if (!rows || !rows.length || rows.length > 20) return tools.apiError("invalid_logs");
  const clean = [];
  for (const r of rows) {
    if (!r || !GAME_ID.test(String(r.id)) || !Number.isSafeInteger(r.u) || r.u <= 0) return tools.apiError("invalid_logs");
    // a device whose clock runs ahead must not win forever
    clean.push({ id: r.id, sent: r.u, u: Math.min(r.u, now), log: r.log ? cleanLog(r.log, options) : null });
  }
  const total = await env.DB.prepare("SELECT COUNT(*) AS n FROM member_logs WHERE member_id = ?").bind(member.id).first();
  if (total.n + clean.length > MAX_LOGS) return tools.apiError("too_many_logs");
  const done = await env.DB.batch(clean.map((r) => logWrite(env, member.id, r)));
  const refused = clean.filter((_, i) => !Number(done[i]?.meta?.changes)), newer = [];
  for (const r of refused) { const row = await readLog(env, member.id, r.id); if (row) newer.push(row); }
  return tools.json({ ok: true, saved: clean.filter((r) => !refused.includes(r)).map((r) => ({ id: r.id, u: r.u })), logs: newer });
}
