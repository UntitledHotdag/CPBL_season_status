import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/index.js";
import { checkIdToken, cleanName, cleanPickIds, normalizeEmail } from "../worker/members.js";

const ORIGIN = "https://staging.mybaseballgame.com";
const schema = readFileSync(new URL("../migrations/0004_members.sql", import.meta.url), "utf8");

// Just enough of D1 on top of node:sqlite: prepare/bind/first/all/run + atomic batch.
function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(schema);
  const statement = (sql, args = []) => ({
    bind: (...next) => statement(sql, next),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    exec: () => db.prepare(sql).run(...args),
  });
  return {
    raw: db, prepare: (sql) => statement(sql),
    async batch(list) {
      db.exec("BEGIN");
      try { list.forEach((s) => s.exec()); db.exec("COMMIT"); } catch (error) { db.exec("ROLLBACK"); throw error; }
    },
  };
}
const makeEnv = (extra = {}) => ({
  ENVIRONMENT: "development", TURNSTILE_TEST_MODE: "true", TURNSTILE_SITE_KEY: "k", TURNSTILE_SECRET_KEY: "s",
  MEMBERS_ENABLED: "true", MEMBER_SECRET: "x".repeat(40), EMAIL_TEST_MODE: "true",
  GOOGLE_CLIENT_ID: "gid", GOOGLE_CLIENT_SECRET: "gs", LINE_CHANNEL_ID: "lid", LINE_CHANNEL_SECRET: "ls",
  DB: fakeD1(), ...extra,
});
// A browser: keeps cookies, sends Origin on writes.
function browser(env, ip = "1.1.1.1") {
  const jar = new Map();
  const call = async (method, path, body, headers = {}) => {
    const response = await worker.fetch(new Request(ORIGIN + path, {
      method, redirect: "manual",
      headers: { "cf-connecting-ip": ip, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(method === "GET" ? {} : { origin: ORIGIN, "content-type": "application/json" }), ...headers },
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    }), env);
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split("; "), i = pair.indexOf("=");
      if (attrs.includes("Max-Age=0")) jar.delete(pair.slice(0, i)); else jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const text = await response.text();
    return { status: response.status, location: response.headers.get("location"), headers: response.headers, body: text ? JSON.parse(text) : null };
  };
  return { jar, call };
}
async function emailLogin(b, email, link) {
  const start = await b.call("POST", "/api/auth/email/start", { email, turnstileToken: "test-token" });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  return b.call("POST", "/api/auth/email/verify", { email, code: start.body.devCode, link });
}
const jwt = (claims) => ["{}", JSON.stringify(claims), "x"].map((s) => Buffer.from(s).toString("base64url")).join(".");
// Fake Google/LINE: hands back a token for `user`, checking what the Worker sent.
async function oauthLogin(b, provider, user, { link = false, tamper = {} } = {}) {
  const start = await b.call("GET", `/api/auth/${provider}/start${link ? "?link=1" : ""}`);
  if (!start.location.startsWith("https://acc")) return start;
  const auth = new URL(start.location).searchParams;
  assert.equal(auth.get("redirect_uri"), `${ORIGIN}/api/auth/${provider}/callback`);
  assert.match(auth.get("state"), /^[0-9a-f]{32}$/);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const sent = new URLSearchParams(init.body);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sent.get("code_verifier")));
    assert.equal(Buffer.from(digest).toString("base64url"), auth.get("code_challenge"), "PKCE verifier matches");
    assert.equal(new URL(url).hostname, provider === "google" ? "oauth2.googleapis.com" : "api.line.me");
    return Response.json({ id_token: jwt({
      iss: provider === "google" ? "https://accounts.google.com" : "https://access.line.me", aud: auth.get("client_id"),
      exp: Date.now() / 1000 + 600, nonce: auth.get("nonce"), ...user, ...tamper.claims }) });
  };
  try { return await b.call("GET", `/api/auth/${provider}/callback?code=c&state=${tamper.state || auth.get("state")}`); } finally { globalThis.fetch = realFetch; }
}
const result = (r) => new URL(r.location).searchParams.get("member");
const count = (env, table) => env.DB.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

test("members API is off unless enabled with a real secret", async () => {
  for (const extra of [{ MEMBERS_ENABLED: "false" }, { MEMBER_SECRET: "" }, { MEMBER_SECRET: "short" }]) {
    const r = await browser(makeEnv(extra)).call("GET", "/api/me");
    assert.equal(r.status, 503); assert.equal(r.body.error, "members_disabled");
  }
});

test("only configured login methods are offered", async () => {
  const r = await browser(makeEnv({ LINE_CHANNEL_ID: "", TURNSTILE_SECRET_KEY: "" })).call("GET", "/api/auth/config");
  assert.deepEqual(r.body.providers, { google: true, line: false, email: false });
  assert.ok(!JSON.stringify(r.body).includes("gs"));
});

test("input rules: e-mail, name, pick ids", () => {
  assert.equal(normalizeEmail(" Fan@Example.COM "), "fan@example.com");
  for (const bad of ["", "a@b", "a b@c.tw", "a@b.tw,c@d.tw", "<a@b.tw>", `${"a".repeat(250)}@b.tw`]) assert.equal(normalizeEmail(bad), null);
  assert.equal(cleanName("  小明\u202e "), "小明"); assert.equal(cleanName("字".repeat(21)), null);
  assert.deepEqual(cleanPickIds(["2026-A-001", "2026-A-001", "2027-C-006"]), ["2026-A-001", "2027-C-006"]);
  for (const bad of ["x", ["2026-A-1"], ["2026-B-001"], ["2026-A-001'--"], Array(3001).fill("2026-A-001")]) assert.equal(cleanPickIds(bad), null);
});

test("e-mail code signs in, session cookie is locked down, token is stored hashed", async () => {
  const env = makeEnv(), b = browser(env), r = await emailLogin(b, "fan@example.com");
  assert.equal(r.body.result, "welcome");
  const cookie = r.headers.getSetCookie()[0];
  for (const part of ["__Host-mbg_session=", "HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) assert.ok(cookie.includes(part), part);
  assert.equal(env.DB.raw.prepare("SELECT token_hash FROM member_sessions").get().token_hash === b.jar.get("__Host-mbg_session"), false);
  const me = await b.call("GET", "/api/me");
  assert.match(me.body.member.id, /^M-[2-9A-HJKMNP-TV-Z]{8}$/);
  assert.equal(me.body.member.news, false, "news is opt-in");
  assert.equal(JSON.stringify(env.DB.raw.prepare("SELECT * FROM member_mail_log").all()).includes("fan@"), false);
  assert.equal((await emailLogin(browser(env, "2.2.2.2"), "FAN@example.com").catch(() => null)), null, "resend is throttled for a minute");
});

test("a code works once and dies after five wrong guesses", async () => {
  const env = makeEnv(), b = browser(env);
  const { devCode } = (await b.call("POST", "/api/auth/email/start", { email: "a@b.tw", turnstileToken: "test-token" })).body;
  const wrong = devCode === "000000" ? "111111" : "000000";
  for (let i = 1; i <= 5; i++) assert.equal((await b.call("POST", "/api/auth/email/verify", { email: "a@b.tw", code: wrong })).body.error, i < 5 ? "code_wrong" : "code_expired");
  assert.equal((await b.call("POST", "/api/auth/email/verify", { email: "a@b.tw", code: devCode })).body.error, "code_expired");
  const c = browser(env), ok = await c.call("POST", "/api/auth/email/start", { email: "c@d.tw", turnstileToken: "test-token" });
  assert.equal((await c.call("POST", "/api/auth/email/verify", { email: "c@d.tw", code: ok.body.devCode })).status, 200);
  assert.equal((await c.call("POST", "/api/auth/email/verify", { email: "c@d.tw", code: ok.body.devCode })).body.error, "code_expired");
});

test("mail sending is capped per address, per IP and for the whole site", async () => {
  const env = makeEnv({ EMAIL_DAILY_LIMIT: "20" });
  const send = (email, ip) => browser(env, ip).call("POST", "/api/auth/email/start", { email, turnstileToken: "test-token" });
  assert.equal((await browser(env).call("POST", "/api/auth/email/start", { email: "a@b.tw", turnstileToken: "bad" })).body.error, "turnstile_failed");
  for (let i = 0; i < 15; i++) assert.equal((await send(`a${i}@b.tw`, "9.9.9.9")).status, 200);
  assert.equal((await send("z@b.tw", "9.9.9.9")).body.error, "too_many_codes");
  for (let i = 0; i < 5; i++) assert.equal((await send(`b${i}@b.tw`, `8.8.8.${i}`)).status, 200);
  assert.equal((await send("y@b.tw", "7.7.7.7")).body.error, "mail_quota_reached");
});

test("mail goes out through the Cloudflare binding; a failure is reported and the code dropped", async () => {
  const sent = [], env = makeEnv({ ENVIRONMENT: "staging", EMAIL_FROM: "hello@mybaseballgame.com", EMAIL: { send: async (m) => { sent.push(m); if (m.to.startsWith("bad")) throw Object.assign(new Error("x"), { code: "E_RECIPIENT_PLAN_RESTRICTED" }); } } });
  const realFetch = globalThis.fetch, realError = console.error;
  globalThis.fetch = async () => Response.json({ success: true, action: "member_email" }); console.error = () => {};
  try {
    const r = await browser(env).call("POST", "/api/auth/email/start", { email: "a@b.tw", turnstileToken: "t" });
    assert.deepEqual(r.body, { ok: true }, "the code never appears in the response outside development");
    assert.match(sent[0].subject, /^\d{6} /);
    assert.equal((await browser(env).call("POST", "/api/auth/email/start", { email: "bad@b.tw", turnstileToken: "t" })).body.error, "mail_failed");
    assert.equal(count(env, "member_login_codes"), 1);
  } finally { globalThis.fetch = realFetch; console.error = realError; }
});

test("Google and LINE sign in; unverified Google addresses are not kept", async () => {
  const env = makeEnv(), b = browser(env);
  assert.equal(result(await oauthLogin(b, "google", { sub: "g1", email: "G@x.tw", email_verified: true })), "welcome");
  assert.equal(b.jar.has("mbg_flow"), false);
  assert.deepEqual((await b.call("GET", "/api/me")).body.member.identities, [{ provider: "google", email: "g@x.tw" }]);
  assert.equal(result(await oauthLogin(browser(env), "google", { sub: "g1", email: "g@x.tw", email_verified: true })), "ok");
  const c = browser(env);
  assert.equal(result(await oauthLogin(c, "line", { sub: "U1" })), "welcome");
  assert.equal((await c.call("PATCH", "/api/me", { news: true })).body.error, "email_needed");
  const d = browser(env); await oauthLogin(d, "google", { sub: "g2", email: "v@x.tw", email_verified: false });
  assert.equal((await d.call("GET", "/api/me")).body.member.identities[0].email, null);
});

test("forged or replayed login callbacks are refused", async () => {
  const env = makeEnv(), realError = console.error; console.error = () => {};
  try {
    const user = { sub: "g1" };
    assert.equal(result(await oauthLogin(browser(env), "google", user, { tamper: { state: "0".repeat(32) } })), "login_expired");
    for (const claims of [{ nonce: "other" }, { aud: "someone-else" }, { iss: "https://evil.example" }, { exp: 1 }, { sub: "" }])
      assert.equal(result(await oauthLogin(browser(env), "google", user, { tamper: { claims } })), "login_failed");
    const b = browser(env);
    assert.equal(result(await b.call("GET", "/api/auth/google/callback?code=c&state=s")), "login_expired", "no flow cookie");
    b.jar.set("mbg_flow", `${Buffer.from(JSON.stringify({ p: "google", s: "s", e: 9e15 })).toString("base64url")}.${"0".repeat(64)}`);
    assert.equal(result(await b.call("GET", "/api/auth/google/callback?code=c&state=s")), "login_expired", "unsigned flow cookie");
    assert.equal(count(env, "members"), 0);
    assert.equal(checkIdToken("garbage", { issuers: [], id: "" }, ""), null);
  } finally { console.error = realError; }
});

test("a server fault during login returns to the site with a message", async () => {
  const env = makeEnv(), realError = console.error; console.error = () => {};
  env.DB.raw.exec("DROP TABLE member_identities");
  try {
    const r = await oauthLogin(browser(env), "line", { sub: "U1" });
    assert.equal(r.status, 302); assert.equal(result(r), "server_error");
  } finally { console.error = realError; }
});

test("same e-mail does not merge accounts; linking is explicit and exclusive", async () => {
  const env = makeEnv(), a = browser(env, "1.0.0.1"), b = browser(env, "1.0.0.2");
  await emailLogin(a, "same@x.tw");
  await oauthLogin(b, "google", { sub: "g1", email: "same@x.tw", email_verified: true });
  assert.equal(count(env, "members"), 2);
  assert.equal(result(await oauthLogin(a, "google", { sub: "g1" }, { link: true })), "login_used_by_other_member");
  assert.equal(result(await oauthLogin(a, "line", { sub: "U1" }, { link: true })), "linked");
  assert.equal(result(await oauthLogin(a, "line", { sub: "U2" }, { link: true })), "provider_already_linked");
  assert.equal(result(await oauthLogin(browser(env), "line", { sub: "U9" }, { link: true })), "login_required");
  assert.equal(result(await oauthLogin(browser(env), "line", { sub: "U1" })), "ok", "either key opens the same account");
  assert.equal((await a.call("DELETE", "/api/me/identities/email")).status, 200);
  assert.equal((await a.call("DELETE", "/api/me/identities/line")).body.error, "last_login_method");
});

test("picks sync as add/remove; a merge is a union and can be undone", async () => {
  const env = makeEnv(), b = browser(env); await emailLogin(b, "p@x.tw");
  assert.deepEqual((await b.call("POST", "/api/me/picks", { add: ["2026-A-001", "2026-A-002"] })).body.picks, ["2026-A-001", "2026-A-002"]);
  assert.deepEqual((await b.call("POST", "/api/me/picks", { add: ["2027-A-001"], remove: ["2026-A-002"] })).body.picks, ["2026-A-001", "2027-A-001"]);
  assert.equal((await b.call("POST", "/api/me/picks", { add: ["'; DROP TABLE members"] })).body.error, "invalid_picks");
  const merged = (await b.call("POST", "/api/me/picks/merge", { picks: ["2026-A-001", "2026-A-009", "2026-T-001".replace("T", "C")] })).body;
  assert.deepEqual(merged.picks, ["2026-A-001", "2026-A-009", "2026-C-001", "2027-A-001"]); assert.equal(merged.merge.added, 2);
  await b.call("POST", "/api/me/picks", { add: ["2027-A-005"] });
  const undone = (await b.call("POST", "/api/me/picks/undo-merge")).body;
  assert.deepEqual(undone.picks, ["2026-A-001", "2027-A-001", "2027-A-005"], "later picks survive the undo"); assert.equal(undone.merge, null);
  assert.equal((await b.call("POST", "/api/me/picks/undo-merge")).status, 404);
});

test("members see and change only their own data", async () => {
  const env = makeEnv(), a = browser(env, "1.0.0.1"), b = browser(env, "1.0.0.2");
  await emailLogin(a, "a@x.tw"); await emailLogin(b, "b@x.tw");
  await a.call("POST", "/api/me/picks", { add: ["2026-A-001"] });
  assert.deepEqual((await b.call("POST", "/api/me/picks", { remove: ["2026-A-001"] })).body.picks, []);
  assert.deepEqual((await a.call("GET", "/api/me")).body.picks, ["2026-A-001"]);
  assert.equal((await browser(env).call("GET", "/api/me")).status, 401);
  assert.equal((await browser(env).call("GET", "/api/me/export")).status, 401);
});

test("cross-site writes are refused", async () => {
  const env = makeEnv(), b = browser(env); await emailLogin(b, "a@x.tw");
  for (const origin of ["https://evil.example", "null", "http://staging.mybaseballgame.com", ""])
    assert.equal((await b.call("PATCH", "/api/me", { displayName: "x" }, { origin })).status, 403, origin);
  assert.equal((await b.call("POST", "/api/auth/logout", {}, { origin: "https://evil.example" })).status, 403);
});

test("profile, export, logout and full deletion", async () => {
  const env = makeEnv(), b = browser(env, "1.0.0.1"), other = browser(env, "1.0.0.2");
  await emailLogin(b, "a@x.tw"); await oauthLogin(b, "line", { sub: "U1" }, { link: true }); await oauthLogin(other, "line", { sub: "U1" });
  assert.equal((await b.call("PATCH", "/api/me", { displayName: "小明", team: "味全龍", news: true })).status, 200);
  assert.equal((await b.call("PATCH", "/api/me", { team: "洋基" })).body.error, "invalid_team");
  await b.call("POST", "/api/me/picks/merge", { picks: ["2026-A-001"] });
  const file = await b.call("GET", "/api/me/export");
  assert.match(file.headers.get("content-disposition"), /attachment/);
  assert.deepEqual([file.body.member.displayName, file.body.member.team, file.body.picks], ["小明", "味全龍", ["2026-A-001"]]);
  assert.equal((await b.call("POST", "/api/auth/logout", { everywhere: true })).status, 200);
  assert.equal((await other.call("GET", "/api/me")).status, 401, "signed out everywhere");
  await oauthLogin(b, "line", { sub: "U1" });
  assert.equal((await b.call("DELETE", "/api/me", {})).body.error, "confirm_needed");
  assert.equal((await b.call("DELETE", "/api/me", { confirm: file.body.member.id })).status, 200);
  for (const t of ["members", "member_identities", "member_sessions", "member_picks", "member_merges"]) assert.equal(count(env, t), 0, t);
  assert.equal((await b.call("GET", "/api/me")).status, 401);
});

test("expired sessions stop working and old ones renew", async () => {
  const env = makeEnv(), b = browser(env); await emailLogin(b, "a@x.tw");
  env.DB.raw.exec(`UPDATE member_sessions SET expires_at = ${Date.now() + 10 * 864e5}`);
  assert.ok((await b.call("GET", "/api/me")).headers.getSetCookie()[0].includes("Max-Age=7776000"));
  env.DB.raw.exec("UPDATE member_sessions SET expires_at = 1");
  assert.equal((await b.call("GET", "/api/me")).status, 401);
});
