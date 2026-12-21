const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const storage = require("./storage");

const COOKIE_NAME = "zgs_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const ATTEMPT_LIMIT = 8;
const localAttempts = new Map();

function sharedPassword() {
  const value = process.env.APP_PASSWORD;
  return typeof value === "string" ? value : "";
}

function passwordConfigured() {
  return sharedPassword().length > 0;
}

function databaseConfigured() {
  return (process.env.DATABASE_URL || "").trim() !== "";
}

function authBypassed() {
  return process.env.DEV_BYPASS_AUTH === "1" && !databaseConfigured() && !passwordConfigured();
}

function sha256(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest();
}

function passwordsMatch(input, expected) {
  if (!expected) return false;
  return crypto.timingSafeEqual(sha256(input), sha256(expected));
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function gateHtml(errorText) {
  let html = fs.readFileSync(path.join(__dirname, "content", "gate.html"), "utf8");
  const configured = passwordConfigured() || authBypassed();
  const message = !passwordConfigured() && !authBypassed()
    ? "站点尚未配置访问密码，暂不可进入。"
    : errorText;
  html = html.replace("{{ERROR_CLASS}}", message ? " show" : "");
  html = html.replace("{{ERROR_TEXT}}", escapeHtml(message || "密码不正确，请重试"));
  html = html.replace("{{SUBMIT_DISABLED}}", configured ? "" : "disabled");
  if (!configured) html = html.replace(" required>", " disabled>");
  return html;
}

async function getSessionSecret() {
  const existing = await storage.getKv("session_secret");
  if (existing) return existing;
  const created = crypto.randomBytes(32).toString("hex");
  return storage.setKvIfAbsent("session_secret", created);
}

function sign(payload, secret) {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

function readCookie(req, name) {
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return "";
}

function shouldSecureCookie(req) {
  if (process.env.NODE_ENV === "production") return true;
  const proto = String(req.headers["x-forwarded-proto"] || "");
  return proto.split(",")[0].trim() === "https";
}

async function issueSessionCookie(req) {
  const secret = await getSessionSecret();
  const payload = Buffer.from(JSON.stringify({ v: 1, exp: Date.now() + SESSION_TTL_MS })).toString("base64url");
  const token = `${payload}.${sign(payload, secret)}`;
  const parts = [
    `${COOKIE_NAME}=${token}`,
    "HttpOnly",
    "Path=/",
    "SameSite=Lax",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (shouldSecureCookie(req)) parts.push("Secure");
  return parts.join("; ");
}

async function isAuthenticated(req) {
  if (authBypassed()) return true;
  const token = readCookie(req, COOKIE_NAME);
  if (!token || !token.includes(".")) return false;
  const secret = await getSessionSecret();
  const dot = token.lastIndexOf(".");
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = sign(payload, secret);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return Boolean(data && data.v === 1 && Number(data.exp) > Date.now());
  } catch {
    return false;
  }
}

function clientIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "");
  const first = forwarded.split(",")[0].trim();
  return first || req.headers["x-real-ip"] || req.socket.remoteAddress || "local";
}

function pruneLocalAttempts(ipHash, since) {
  const list = (localAttempts.get(ipHash) || []).filter((ts) => ts >= since);
  localAttempts.set(ipHash, list);
  return list.length;
}

async function tooManyAttempts(req) {
  const secret = await getSessionSecret();
  const ipHash = crypto.createHmac("sha256", secret).update(clientIp(req)).digest("hex");
  const since = Date.now() - ATTEMPT_WINDOW_MS;
  if (storage.usingPostgres()) {
    const sinceIso = new Date(since).toISOString();
    await storage.clearOldUnlockAttempts(sinceIso);
    const n = await storage.countUnlockAttempts(ipHash, sinceIso);
    return { ipHash, blocked: n >= ATTEMPT_LIMIT };
  }
  return { ipHash, blocked: pruneLocalAttempts(ipHash, since) >= ATTEMPT_LIMIT };
}

async function recordFailedAttempt(ipHash) {
  if (storage.usingPostgres()) {
    await storage.recordUnlockAttempt(ipHash);
    return;
  }
  const list = localAttempts.get(ipHash) || [];
  list.push(Date.now());
  localAttempts.set(ipHash, list);
}

function checkSharedPassword(input) {
  if (!passwordConfigured()) return false;
  return passwordsMatch(String(input || ""), sharedPassword());
}

function csrfOk(req) {
  const site = req.headers["sec-fetch-site"];
  if (site === "same-origin" || site === "none") return true;
  if (site) return false;
  const origin = req.headers.origin;
  return Boolean(origin && origin !== "null");
}

function readRawBody(req, maxLen) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > maxLen) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

async function parseUnlockBody(req) {
  const type = String(req.headers["content-type"] || "");
  const raw = await readRawBody(req, 8 * 1024);
  if (type.includes("application/json")) {
    if (!raw) return {};
    return JSON.parse(raw);
  }
  const params = new URLSearchParams(raw);
  return { password: params.get("password") || "" };
}

module.exports = {
  COOKIE_NAME,
  authBypassed,
  passwordConfigured,
  gateHtml,
  isAuthenticated,
  issueSessionCookie,
  tooManyAttempts,
  recordFailedAttempt,
  checkSharedPassword,
  csrfOk,
  parseUnlockBody,
};
