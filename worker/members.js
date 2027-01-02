// Membership API: Google / LINE / e-mail-code login, profile, cloud picks,
// export and self-service deletion. Setup and data rules: MEMBER_SETUP.md.
// The site works without an account; everything here is off unless
// MEMBERS_ENABLED is "true" and MEMBER_SECRET is set.

import { readLogs, saveLogs } from "./logs.js";
import { assistantList, assistantsEnabled, AUTHORIZE_PATH } from "./assistants.js";

export const TERMS_VERSION = "2027-01-02";
const HOUR = 3600e3, DAY = 24 * HOUR;
const SESSION_MS = 90 * DAY, SESSION_RENEW_MS = 60 * DAY;
const FLOW_MS = 10 * 60e3, CODE_MS = 10 * 60e3, CODE_ATTEMPTS = 5;
const MERGE_UNDO_MS = 7 * DAY;
const MAX_PICKS = 3000;
const TEAMS = ["中信兄弟", "樂天桃猿", "味全龍", "台鋼雄鷹", "統一7-ELEVEn獅", "富邦悍將"];
const LAYOUTS = new Set(["NONE", ...TEAMS, ...TEAMS.map((t) => `PS:${t}`), ...TEAMS.map((t) => `TS:${t}`)]);
const PROVIDERS = new Set(["google", "line", "email"]);
const enc = new TextEncoder();

// ---- small helpers --------------------------------------------------------
export const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const fromB64url = (s) => Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
export const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
export const randomHex = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
export const sha256 = (s) => crypto.subtle.digest("SHA-256", enc.encode(s));

export async function hmac(env, purpose, value) {
  const key = await crypto.subtle.importKey("raw", enc.encode(env.MEMBER_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${purpose}\n${value}`)));
}
export function sameText(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function readCookie(request, name) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}
// Browsers always send Origin on these writes; a request without it is refused.
export function trustedOrigin(request) {
  const origin = request.headers.get("origin");
  try { return Boolean(origin) && new URL(origin).origin === new URL(request.url).origin; } catch { return false; }
}
const isHttps = (request) => new URL(request.url).protocol === "https:";
const sessionCookieName = (request) => (isHttps(request) ? "__Host-mbg_session" : "mbg_session");
export function cookie(request, name, value, maxAge, path = "/") {
  return `${name}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${isHttps(request) ? "; Secure" : ""}`;
}
const isDev = (env) => env.ENVIRONMENT === "development";

export const membersEnabled = (env) => env.MEMBERS_ENABLED === "true" && String(env.MEMBER_SECRET || "").length >= 32;
export function providers(env) {
  return {
    google: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    line: Boolean(env.LINE_CHANNEL_ID && env.LINE_CHANNEL_SECRET),
    email: Boolean(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY && ((env.EMAIL && env.EMAIL_FROM) || (isDev(env) && env.EMAIL_TEST_MODE === "true"))),
  };
}

export const normalizeEmail = (value) => {
  const email = String(value || "").trim().toLowerCase();
  return email.length <= 254 && /^[^\s@<>"',;:()\\]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(email) ? email : null;
};
export function cleanPickIds(value) {
  if (!Array.isArray(value) || value.length > MAX_PICKS) return null;
  const ids = [...new Set(value.map(String))];
  return ids.every((id) => /^20\d\d-[AEC]-\d{3}$/.test(id)) ? ids : null;
}
export function cleanName(value) {
  const name = String(value ?? "").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  return [...name].length <= 20 ? name : null;
}

// ---- sessions -------------------------------------------------------------
export async function currentMember(request, env) {
  const token = readCookie(request, sessionCookieName(request));
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const tokenHash = hex(await sha256(token)), now = Date.now();
  const row = await env.DB.prepare(
    `SELECT m.*, s.expires_at AS session_expires FROM member_sessions s
     JOIN members m ON m.id = s.member_id WHERE s.token_hash = ? AND s.expires_at > ?`,
  ).bind(tokenHash, now).first();
  if (!row) return null;
  let renew = null;
  if (row.session_expires - now < SESSION_RENEW_MS) {
    await env.DB.prepare("UPDATE member_sessions SET expires_at = ? WHERE token_hash = ?").bind(now + SESSION_MS, tokenHash).run();
    renew = cookie(request, sessionCookieName(request), token, SESSION_MS / 1000);
  }
  return { ...row, tokenHash, renew };
}
async function startSession(request, env, memberId) {
  const token = randomHex(32), now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO member_sessions (token_hash, member_id, created_at, expires_at) VALUES (?, ?, ?, ?)").bind(hex(await sha256(token)), memberId, now, now + SESSION_MS),
    env.DB.prepare("UPDATE members SET last_login_at = ? WHERE id = ?").bind(now, memberId),
    // housekeeping rides on logins, so no scheduled job is needed
    env.DB.prepare("DELETE FROM member_sessions WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM member_login_codes WHERE expires_at < ?").bind(now),
    // Both logs are in time order, so checking only the oldest few rows keeps
    // the cost of a login flat however many members there are.
    env.DB.prepare("DELETE FROM member_mail_log WHERE rowid IN (SELECT rowid FROM member_mail_log ORDER BY rowid LIMIT 20) AND sent_at < ?").bind(now - 2 * DAY),
    env.DB.prepare("DELETE FROM member_merges WHERE id IN (SELECT id FROM member_merges ORDER BY id LIMIT 20) AND created_at < ?").bind(now - MERGE_UNDO_MS),
  ]);
  return cookie(request, sessionCookieName(request), token, SESSION_MS / 1000);
}

// ---- identities -----------------------------------------------------------
function newMemberId() {
  const alphabet = "23456789ABCDEFGHJKMNPQRSTVWXYZ";   // no 0/O/1/I/L/U
  let id = "";
  while (id.length < 8) for (const b of crypto.getRandomValues(new Uint8Array(12))) if (b < 240 && id.length < 8) id += alphabet[b % 30];
  return `M-${id}`;
}
const findIdentity = (env, provider, subject) =>
  env.DB.prepare("SELECT member_id, email FROM member_identities WHERE provider = ? AND subject = ?").bind(provider, subject).first();

// Signs in the member who owns this login method, or creates one.
async function memberForLogin(env, provider, subject, email) {
  const found = await findIdentity(env, provider, subject);
  if (found) {
    if (email && email !== found.email) await env.DB.prepare("UPDATE member_identities SET email = ? WHERE provider = ? AND subject = ?").bind(email, provider, subject).run();
    return { id: found.member_id, created: false };
  }
  const id = newMemberId(), now = Date.now();
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO members (id, terms_version, terms_accepted_at, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)").bind(id, TERMS_VERSION, now, now, now),
      env.DB.prepare("INSERT INTO member_identities (provider, subject, member_id, email, created_at) VALUES (?, ?, ?, ?, ?)").bind(provider, subject, id, email || null, now),
    ]);
    return { id, created: true };
  } catch (error) {
    // two first logins at once: the other request created the member
    const again = await findIdentity(env, provider, subject);
    if (again) return { id: again.member_id, created: false };
    throw error;
  }
}
// Adds a second login method to the signed-in member. Returns an error code or null.
async function linkIdentity(env, memberId, provider, subject, email) {
  const found = await findIdentity(env, provider, subject);
  if (found) return found.member_id === memberId ? null : "login_used_by_other_member";
  const own = await env.DB.prepare("SELECT 1 AS x FROM member_identities WHERE member_id = ? AND provider = ?").bind(memberId, provider).first();
  if (own) return "provider_already_linked";
  try {
    await env.DB.prepare("INSERT INTO member_identities (provider, subject, member_id, email, created_at) VALUES (?, ?, ?, ?, ?)").bind(provider, subject, memberId, email || null, Date.now()).run();
    return null;
  } catch { return "login_used_by_other_member"; }
}

// ---- Google / LINE (OpenID Connect, authorization code + PKCE) ------------
function oidc(provider, env) {
  // OAUTH_TEST_BASE points both providers at a local fake server in tests.
  const test = isDev(env) && env.OAUTH_TEST_BASE ? env.OAUTH_TEST_BASE : "";
  if (provider === "google") return {
    authorize: test ? `${test}/google/authorize` : "https://accounts.google.com/o/oauth2/v2/auth",
    token: test ? `${test}/google/token` : "https://oauth2.googleapis.com/token",
    issuers: ["https://accounts.google.com", "accounts.google.com"],
    id: env.GOOGLE_CLIENT_ID, secret: env.GOOGLE_CLIENT_SECRET,
    scope: "openid email", extra: { prompt: "select_account" },
  };
  return {
    authorize: test ? `${test}/line/authorize` : "https://access.line.me/oauth2/v2.1/authorize",
    token: test ? `${test}/line/token` : "https://api.line.me/oauth2/v2.1/token",
    issuers: ["https://access.line.me"],
    id: env.LINE_CHANNEL_ID, secret: env.LINE_CHANNEL_SECRET,
    // e-mail needs LINE's approval first; asking without it fails the login
    scope: env.LINE_EMAIL_SCOPE === "true" ? "openid email" : "openid",
    extra: env.LINE_BOT_PROMPT ? { bot_prompt: env.LINE_BOT_PROMPT } : {},
  };
}
const redirect = (location, cookies = []) => {
  const headers = new Headers({ location, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  cookies.forEach((c) => headers.append("set-cookie", c));
  return new Response(null, { status: 302, headers });
};
const FLOW_COOKIE = "mbg_flow";
const backToSite = (request, result, cookies = []) =>
  redirect(`${new URL(request.url).origin}/?member=${encodeURIComponent(result)}#account`, [cookie(request, FLOW_COOKIE, "", 0, "/api/auth"), ...cookies]);

async function oauthStart(request, env, provider) {
  if (!providers(env)[provider]) return backToSite(request, "provider_unavailable");
  const url = new URL(request.url), conf = oidc(provider, env);
  let linkTo = "";
  if (url.searchParams.get("link") === "1") {
    const member = await currentMember(request, env);
    if (!member) return backToSite(request, "login_required");
    linkTo = member.id;
  }
  // Logging in on the way to an assistant's consent page: come back to that page.
  const next = url.searchParams.get("next") || "", then = next.startsWith(`${AUTHORIZE_PATH}?`) && next.length <= 1800 && !linkTo ? next : "";
  const flow = { t: then, p: provider, s: randomHex(16), n: randomHex(16), v: randomHex(32), l: linkTo, e: Date.now() + FLOW_MS };
  const body = b64url(enc.encode(JSON.stringify(flow)));
  const value = `${body}.${await hmac(env, "flow", body)}`;
  const target = new URL(conf.authorize);
  const params = {
    response_type: "code", client_id: conf.id, redirect_uri: `${url.origin}/api/auth/${provider}/callback`,
    scope: conf.scope, state: flow.s, nonce: flow.n,
    code_challenge: b64url(await sha256(flow.v)), code_challenge_method: "S256", ...conf.extra,
  };
  // LINE wants spaces as %20, which URLSearchParams would write as "+"
  target.search = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  return redirect(target.toString(), [cookie(request, FLOW_COOKIE, value, FLOW_MS / 1000, "/api/auth")]);
}

export function checkIdToken(idToken, conf, nonce, now = Date.now()) {
  // The token comes straight from the provider's token endpoint over TLS, so
  // OpenID Connect Core 3.1.3.7 lets TLS stand in for the signature check.
  let claims;
  try { claims = JSON.parse(new TextDecoder().decode(fromB64url(String(idToken).split(".")[1]))); } catch { return null; }
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!conf.issuers.includes(claims.iss) || !audience.includes(conf.id)) return null;
  if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= now || claims.nonce !== nonce) return null;
  return typeof claims.sub === "string" && claims.sub && claims.sub.length <= 255 ? claims : null;
}

async function oauthCallback(request, env, provider) {
  const url = new URL(request.url), conf = oidc(provider, env);
  const [body, signature] = readCookie(request, FLOW_COOKIE).split(".");
  if (!body || !sameText(signature, await hmac(env, "flow", body))) return backToSite(request, "login_expired");
  let flow;
  try { flow = JSON.parse(new TextDecoder().decode(fromB64url(body))); } catch { return backToSite(request, "login_expired"); }
  if (flow.p !== provider || flow.e < Date.now() || !sameText(flow.s, url.searchParams.get("state"))) return backToSite(request, "login_expired");
  if (url.searchParams.get("error")) return backToSite(request, "login_cancelled");

  const response = await fetch(conf.token, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code: url.searchParams.get("code") || "",
      redirect_uri: `${url.origin}/api/auth/${provider}/callback`,
      client_id: conf.id, client_secret: conf.secret, code_verifier: flow.v,
    }),
    signal: AbortSignal.timeout(10000),
  }).catch(() => null);
  const claims = response?.ok ? checkIdToken((await response.json().catch(() => ({}))).id_token, conf, flow.n) : null;
  if (!claims) {
    console.error("Login exchange failed", provider, response?.status);
    return backToSite(request, "login_failed");
  }
  // Google says whether the address is verified; LINE only returns verified ones.
  const email = provider === "line" || claims.email_verified === true ? normalizeEmail(claims.email) : null;

  if (flow.l) {
    const member = await currentMember(request, env);
    if (!member || member.id !== flow.l) return backToSite(request, "login_required");
    return backToSite(request, (await linkIdentity(env, member.id, provider, claims.sub, email)) || "linked");
  }
  const member = await memberForLogin(env, provider, claims.sub, email), session = await startSession(request, env, member.id);
  if (flow.t) return redirect(url.origin + flow.t, [cookie(request, FLOW_COOKIE, "", 0, "/api/auth"), session]);
  return backToSite(request, member.created ? "welcome" : "ok", [session]);
}

// ---- e-mail code ----------------------------------------------------------
async function emailStart(request, env, tools) {
  if (!providers(env).email) return tools.apiError("provider_unavailable", 503);
  const body = await tools.readJson(request);
  const email = normalizeEmail(body.email);
  if (!email) return tools.apiError("invalid_email");
  if (!(await tools.verifyTurnstile(body.turnstileToken, env, "member_email"))) return tools.apiError("turnstile_failed", 403);

  const now = Date.now(), emailHash = await hmac(env, "email", email);
  const address = `e:${emailHash}`, ip = `i:${await hmac(env, "ip", request.headers.get("cf-connecting-ip") || "local")}`;
  const sent = await env.DB.prepare(
    `SELECT SUM(bucket = ?1 AND sent_at > ?3) AS minute, SUM(bucket = ?1 AND sent_at > ?4) AS address,
            SUM(bucket = ?2 AND sent_at > ?4) AS ip, SUM(bucket = 'all') AS day
     FROM member_mail_log WHERE bucket IN (?1, ?2, 'all') AND sent_at > ?5`,
  ).bind(address, ip, now - 55e3, now - HOUR, now - DAY).first();
  if (sent?.minute > 0) return tools.apiError("code_just_sent", 429);
  if (sent?.address >= 5 || sent?.ip >= 15) return tools.apiError("too_many_codes", 429);
  // A ceiling on the whole site, so abuse cannot run up the mail bill.
  if (sent?.day >= (Number(env.EMAIL_DAILY_LIMIT) || 200)) return tools.apiError("mail_quota_reached", 503);

  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1e6).padStart(6, "0");
  const log = "INSERT INTO member_mail_log (bucket, sent_at) VALUES (?, ?)";
  await env.DB.batch([
    env.DB.prepare(log).bind(address, now), env.DB.prepare(log).bind(ip, now), env.DB.prepare(log).bind("all", now),
    env.DB.prepare(
      `INSERT INTO member_login_codes (email_hash, code_hash, attempts, expires_at) VALUES (?, ?, 0, ?)
       ON CONFLICT(email_hash) DO UPDATE SET code_hash = excluded.code_hash, attempts = 0, expires_at = excluded.expires_at`,
    ).bind(emailHash, await hmac(env, "code", `${email}\n${code}`), now + CODE_MS),
  ]);
  if (isDev(env) && env.EMAIL_TEST_MODE === "true") return tools.json({ ok: true, devCode: code });
  try {
    await env.EMAIL.send({
      to: email,
      from: { email: env.EMAIL_FROM, name: "mybaseballgame.com" },
      subject: `${code} 是你的登入驗證碼`,
      text: `你的 mybaseballgame.com 登入驗證碼是：${code}\n\n10 分鐘內有效，只能使用一次。請不要把驗證碼告訴任何人。\n如果不是你本人操作，忽略這封信就好，不會有任何影響。\n\nmybaseballgame.com 是球迷自製的非官方網站。`,
      html: `<div style="font-family:sans-serif;color:#12121A;line-height:1.7"><p>你的 mybaseballgame.com 登入驗證碼是：</p><p style="font-size:32px;font-weight:700;letter-spacing:6px;margin:8px 0">${code}</p><p>10 分鐘內有效，只能使用一次。請不要把驗證碼告訴任何人。<br>如果不是你本人操作，忽略這封信就好，不會有任何影響。</p><p style="color:#6b6872;font-size:13px">mybaseballgame.com 是球迷自製的非官方網站。</p></div>`,
    });
  } catch (error) {
    console.error("Login mail failed", error?.code || error?.name);
    await env.DB.prepare("DELETE FROM member_login_codes WHERE email_hash = ?").bind(emailHash).run();
    return tools.apiError("mail_failed", 502);
  }
  return tools.json({ ok: true });
}

async function emailVerify(request, env, tools) {
  const body = await tools.readJson(request);
  const email = normalizeEmail(body.email), code = String(body.code || "").replace(/\s/g, "");
  if (!email || !/^\d{6}$/.test(code)) return tools.apiError("code_wrong");
  const emailHash = await hmac(env, "email", email);
  // Counting the attempt and reading the code is one statement, so parallel guesses cannot skip the limit.
  const row = await env.DB.prepare(
    "UPDATE member_login_codes SET attempts = attempts + 1 WHERE email_hash = ? AND expires_at > ? AND attempts < ? RETURNING code_hash, attempts",
  ).bind(emailHash, Date.now(), CODE_ATTEMPTS).first();
  if (!row) return tools.apiError("code_expired");
  if (!sameText(row.code_hash, await hmac(env, "code", `${email}\n${code}`))) return tools.apiError(row.attempts >= CODE_ATTEMPTS ? "code_expired" : "code_wrong");
  const used = await env.DB.prepare("DELETE FROM member_login_codes WHERE email_hash = ? AND code_hash = ?").bind(emailHash, row.code_hash).run();
  if (!Number(used.meta?.changes)) return tools.apiError("code_expired");

  if (body.link === true) {
    const member = await currentMember(request, env);
    if (!member) return tools.apiError("login_required", 401);
    const error = await linkIdentity(env, member.id, "email", email, email);
    return error ? tools.apiError(error, 409) : tools.json({ ok: true, result: "linked" });
  }
  const member = await memberForLogin(env, "email", email, email);
  return tools.json({ ok: true, result: member.created ? "welcome" : "ok" }, 200, { "set-cookie": await startSession(request, env, member.id) });
}

// ---- member data ----------------------------------------------------------
export async function pickIds(env, memberId) {
  const rows = await env.DB.prepare("SELECT game_id FROM member_picks WHERE member_id = ? ORDER BY game_id").bind(memberId).all();
  return (rows.results || []).map((r) => r.game_id);
}
async function memberView(env, member) {
  const [identities, picks, merge, logs, assistants] = await Promise.all([
    env.DB.prepare("SELECT provider, email FROM member_identities WHERE member_id = ? ORDER BY created_at").bind(member.id).all(),
    pickIds(env, member.id),
    env.DB.prepare("SELECT added_json, created_at FROM member_merges WHERE member_id = ? AND created_at > ? ORDER BY id DESC LIMIT 1").bind(member.id, Date.now() - MERGE_UNDO_MS).first(),
    readLogs(env, member.id),
    assistantList(env, member.id),
  ]);
  return {
    member: {
      id: member.id, displayName: member.display_name, team: member.team, news: member.news_opt_in === 1,
      createdAt: new Date(member.created_at).toISOString(), identities: identities.results || [],
    },
    picks, logs, assistants,
    merge: merge ? { added: JSON.parse(merge.added_json).length, undoUntil: new Date(merge.created_at + MERGE_UNDO_MS).toISOString() } : null,
  };
}
export const addPicks = (env, memberId, ids) => env.DB.prepare(
  "INSERT OR IGNORE INTO member_picks (member_id, game_id, created_at) SELECT ?1, value, ?2 FROM json_each(?3)",
).bind(memberId, Date.now(), JSON.stringify(ids));
export const removePicks = (env, memberId, ids) => env.DB.prepare(
  "DELETE FROM member_picks WHERE member_id = ?1 AND game_id IN (SELECT value FROM json_each(?2))",
).bind(memberId, JSON.stringify(ids));

async function updateMember(env, member, body, tools) {
  const set = [], values = [];
  if ("displayName" in body) {
    const name = cleanName(body.displayName);
    if (name === null) return tools.apiError("invalid_name");
    set.push("display_name = ?"); values.push(name);
  }
  if ("team" in body) {
    if (!LAYOUTS.has(body.team)) return tools.apiError("invalid_team");
    set.push("team = ?"); values.push(body.team);
  }
  if ("news" in body) {
    if (typeof body.news !== "boolean") return tools.apiError("invalid_news");
    if (body.news) {
      const mail = await env.DB.prepare("SELECT 1 AS x FROM member_identities WHERE member_id = ? AND email IS NOT NULL").bind(member.id).first();
      if (!mail) return tools.apiError("email_needed", 409);
    }
    set.push("news_opt_in = ?", "news_changed_at = ?"); values.push(body.news ? 1 : 0, Date.now());
  }
  if (!set.length) return tools.apiError("nothing_to_update");
  await env.DB.prepare(`UPDATE members SET ${set.join(", ")} WHERE id = ?`).bind(...values, member.id).run();
  return tools.json({ ok: true });
}

async function memberApi(request, env, path, tools) {
  const member = await currentMember(request, env);
  if (!member) return tools.apiError("login_required", 401);
  const method = request.method, renewed = member.renew ? { "set-cookie": member.renew } : {};

  if (method === "GET" && path === "/api/me") return tools.json({ ok: true, ...(await memberView(env, member)) }, 200, renewed);
  if (method === "GET" && path === "/api/me/export") {
    return tools.json({ exportedAt: new Date().toISOString(), site: "mybaseballgame.com", ...(await memberView(env, member)) }, 200, {
      "content-disposition": `attachment; filename="mybaseballgame-${member.id}.json"`,
    });
  }
  if (!trustedOrigin(request)) return tools.apiError("origin_not_allowed", 403);
  const body = await tools.readJson(request);
  if (!body || typeof body !== "object") return tools.apiError("invalid_json");

  if (method === "PATCH" && path === "/api/me") return updateMember(env, member, body, tools);
  if (method === "DELETE" && path === "/api/me") {
    if (body.confirm !== member.id) return tools.apiError("confirm_needed");
    await env.DB.batch(["member_logs", "member_assistant_codes", "member_assistants", "member_picks", "member_merges", "member_sessions", "member_identities"]
      .map((table) => env.DB.prepare(`DELETE FROM ${table} WHERE member_id = ?`).bind(member.id))
      .concat(env.DB.prepare("DELETE FROM members WHERE id = ?").bind(member.id)));
    return tools.json({ ok: true }, 200, { "set-cookie": cookie(request, sessionCookieName(request), "", 0) });
  }
  if (method === "POST" && path === "/api/me/picks") {
    const add = cleanPickIds(body.add || []), remove = cleanPickIds(body.remove || []);
    if (!add || !remove) return tools.apiError("invalid_picks");
    const total = await env.DB.prepare("SELECT COUNT(*) AS n FROM member_picks WHERE member_id = ?").bind(member.id).first();
    if (total.n + add.length > MAX_PICKS) return tools.apiError("too_many_picks");
    await env.DB.batch([removePicks(env, member.id, remove), addPicks(env, member.id, add)]);
    return tools.json({ ok: true, picks: await pickIds(env, member.id) });
  }
  if (method === "POST" && path === "/api/me/logs") return saveLogs(env, member, body, tools);
  const assistant = path.match(/^\/api\/me\/assistants\/([0-9a-f]{24})$/);
  if (method === "DELETE" && assistant) {
    await env.DB.prepare("DELETE FROM member_assistants WHERE id = ? AND member_id = ?").bind(assistant[1], member.id).run();
    return tools.json({ ok: true });
  }
  // First sync of a device: union of both sides, nothing is removed.
  if (method === "POST" && path === "/api/me/picks/merge") {
    const ids = cleanPickIds(body.picks);
    if (!ids) return tools.apiError("invalid_picks");
    const cloud = new Set(await pickIds(env, member.id)), added = ids.filter((id) => !cloud.has(id));
    if (cloud.size + added.length > MAX_PICKS) return tools.apiError("too_many_picks");
    const log = env.DB.prepare("INSERT INTO member_merges (member_id, added_json, created_at) VALUES (?, ?, ?)").bind(member.id, JSON.stringify(added), Date.now());
    // Saving into an empty account is not a merge; there is nothing to undo.
    if (added.length) await env.DB.batch(cloud.size ? [addPicks(env, member.id, added), log] : [addPicks(env, member.id, added)]);
    return tools.json({ ok: true, ...(await memberView(env, member)) });
  }
  if (method === "POST" && path === "/api/me/picks/undo-merge") {
    const merge = await env.DB.prepare("SELECT id, added_json FROM member_merges WHERE member_id = ? AND created_at > ? ORDER BY id DESC LIMIT 1").bind(member.id, Date.now() - MERGE_UNDO_MS).first();
    if (!merge) return tools.apiError("nothing_to_undo", 404);
    await env.DB.batch([
      removePicks(env, member.id, JSON.parse(merge.added_json)),
      env.DB.prepare("DELETE FROM member_merges WHERE id = ?").bind(merge.id),
      // logs that came along with those games; the device that merged keeps its own copy
      env.DB.prepare("DELETE FROM member_logs WHERE member_id = ?1 AND game_id IN (SELECT value FROM json_each(?2))").bind(member.id, merge.added_json),
    ]);
    return tools.json({ ok: true, ...(await memberView(env, member)) });
  }
  const unlink = path.match(/^\/api\/me\/identities\/(\w+)$/);
  if (method === "DELETE" && unlink && PROVIDERS.has(unlink[1])) {
    // The last login method stays: without one the member could never get back in.
    const done = await env.DB.prepare(
      "DELETE FROM member_identities WHERE member_id = ?1 AND provider = ?2 AND (SELECT COUNT(*) FROM member_identities WHERE member_id = ?1) > 1",
    ).bind(member.id, unlink[1]).run();
    if (!Number(done.meta?.changes)) return tools.apiError("last_login_method", 409);
    await env.DB.prepare("UPDATE members SET news_opt_in = 0, news_changed_at = ? WHERE id = ? AND news_opt_in = 1 AND NOT EXISTS (SELECT 1 FROM member_identities WHERE member_id = members.id AND email IS NOT NULL)").bind(Date.now(), member.id).run();
    return tools.json({ ok: true });
  }
  return tools.apiError("not_found", 404);
}

// ---- router ---------------------------------------------------------------
export const isMemberPath = (path) => path === "/api/me" || path.startsWith("/api/me/") || path.startsWith("/api/auth/");

export async function handleMembers(request, env, tools) {
  const url = new URL(request.url), path = url.pathname, method = request.method;
  if (!membersEnabled(env)) return tools.apiError("members_disabled", 503);
  if (method === "GET" && path === "/api/auth/config") {
    return tools.json({ ok: true, providers: providers(env), turnstileSiteKey: env.TURNSTILE_SITE_KEY || "", termsVersion: TERMS_VERSION, assistants: assistantsEnabled(env) });
  }
  const oauth = path.match(/^\/api\/auth\/(google|line)\/(start|callback)$/);
  if (method === "GET" && oauth) {
    // These are full-page visits: a fault must land on the login page, not on raw JSON.
    try {
      return await (oauth[2] === "start" ? oauthStart : oauthCallback)(request, env, oauth[1]);
    } catch (error) {
      console.error("Login page failed", oauth[1], oauth[2], error);
      return backToSite(request, "server_error");
    }
  }

  try {
    if (path.startsWith("/api/auth/") && method === "POST") {
      if (!trustedOrigin(request)) return tools.apiError("origin_not_allowed", 403);
      if (path === "/api/auth/email/start") return await emailStart(request, env, tools);
      if (path === "/api/auth/email/verify") return await emailVerify(request, env, tools);
      if (path === "/api/auth/logout") {
        const body = await tools.readJson(request), member = await currentMember(request, env);
        if (member) await (body.everywhere === true
          ? env.DB.prepare("DELETE FROM member_sessions WHERE member_id = ?").bind(member.id)
          : env.DB.prepare("DELETE FROM member_sessions WHERE token_hash = ?").bind(member.tokenHash)).run();
        return tools.json({ ok: true }, 200, { "set-cookie": cookie(request, sessionCookieName(request), "", 0) });
      }
    }
    if (path === "/api/me" || path.startsWith("/api/me/")) return await memberApi(request, env, path, tools);
  } catch (error) {
    if (error instanceof SyntaxError || error?.message === "payload_too_large") return tools.apiError("invalid_json");
    throw error;
  }
  return tools.apiError("not_found", 404);
}
