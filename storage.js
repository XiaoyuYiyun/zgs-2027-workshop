const fs = require("fs");
const path = require("path");

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const SECRET_FILE = path.join(DATA_DIR, ".session_secret");
const SEED_FILE = path.join(__dirname, "data", "initial-state.json");

const fileLock = { chain: Promise.resolve() };
let pgPool = null;
let schemaReady = null;

function formatNow() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function databaseUrl() {
  return (process.env.DATABASE_URL || "").trim();
}

function usingPostgres() {
  return databaseUrl() !== "";
}

function withFileLock(fn) {
  const run = fileLock.chain.then(fn, fn);
  fileLock.chain = run.catch(() => undefined);
  return run;
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadSeed() {
  return JSON.parse(fs.readFileSync(SEED_FILE, "utf8"));
}

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function writeJsonFile(file, data) {
  ensureDataDir();
  const tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

function getPool() {
  if (!pgPool) {
    const { Pool } = require("pg");
    pgPool = new Pool({ connectionString: databaseUrl(), max: 5 });
  }
  return pgPool;
}

async function ensurePostgresSchema() {
  if (!schemaReady) {
    schemaReady = getPool().query(`
      create table if not exists workshop_state (
        id integer primary key,
        payload jsonb not null,
        updated_at timestamptz not null default now()
      );
      create table if not exists app_kv (
        key text primary key,
        value text not null
      );
      create table if not exists unlock_attempts (
        id bigserial primary key,
        ip_hash text not null,
        attempted_at timestamptz not null default now()
      );
      create index if not exists unlock_attempts_ip_time
        on unlock_attempts (ip_hash, attempted_at);
    `).catch((error) => {
      schemaReady = null;
      throw error;
    });
  }
  await schemaReady;
}

function normalizePayload(payload) {
  return typeof payload === "string" ? JSON.parse(payload) : payload;
}

async function ensurePostgresState() {
  await ensurePostgresSchema();
  const existing = await getPool().query("select id from workshop_state where id = 1");
  if (existing.rows.length) return;
  const seed = loadSeed();
  await getPool().query(
    "insert into workshop_state (id, payload) values (1, $1::jsonb) on conflict (id) do nothing",
    [JSON.stringify(seed)],
  );
}

function ensureFileState() {
  ensureDataDir();
  if (!fs.existsSync(STATE_FILE)) {
    writeJsonFile(STATE_FILE, loadSeed());
  }
}

async function readState() {
  if (usingPostgres()) {
    await ensurePostgresState();
    const rows = await getPool().query("select payload from workshop_state where id = 1");
    return normalizePayload(rows.rows[0].payload);
  }
  return withFileLock(() => {
    ensureFileState();
    return readJsonFile(STATE_FILE);
  });
}

async function mutateState(mutator) {
  if (usingPostgres()) {
    await ensurePostgresState();
    const client = await getPool().connect();
    try {
      await client.query("begin");
      const rows = await client.query("select payload from workshop_state where id = 1 for update");
      const state = normalizePayload(rows.rows[0].payload);
      const result = await mutator(state);
      if (result && result.error) {
        await client.query("rollback");
        return result;
      }
      state.updatedAt = formatNow();
      await client.query(
        "update workshop_state set payload = $1::jsonb, updated_at = now() where id = 1",
        [JSON.stringify(state)],
      );
      await client.query("commit");
      return { ok: true, state };
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  return withFileLock(async () => {
    ensureFileState();
    const state = readJsonFile(STATE_FILE);
    const result = await mutator(state);
    if (result && result.error) return result;
    state.updatedAt = formatNow();
    writeJsonFile(STATE_FILE, state);
    return { ok: true, state };
  });
}

async function getKv(key) {
  if (usingPostgres()) {
    await ensurePostgresSchema();
    const rows = await getPool().query("select value from app_kv where key = $1", [key]);
    return rows.rows[0] ? rows.rows[0].value : "";
  }
  return withFileLock(() => {
    ensureDataDir();
    if (key === "session_secret" && fs.existsSync(SECRET_FILE)) {
      return fs.readFileSync(SECRET_FILE, "utf8").trim();
    }
    return "";
  });
}

async function setKvIfAbsent(key, value) {
  if (usingPostgres()) {
    await ensurePostgresSchema();
    await getPool().query(
      "insert into app_kv (key, value) values ($1, $2) on conflict (key) do nothing",
      [key, value],
    );
    return getKv(key);
  }
  return withFileLock(() => {
    ensureDataDir();
    if (key === "session_secret") {
      if (!fs.existsSync(SECRET_FILE)) fs.writeFileSync(SECRET_FILE, value, "utf8");
      return fs.readFileSync(SECRET_FILE, "utf8").trim();
    }
    return value;
  });
}

async function clearOldUnlockAttempts(sinceIso) {
  if (!usingPostgres()) return;
  await ensurePostgresSchema();
  await getPool().query("delete from unlock_attempts where attempted_at < $1", [sinceIso]);
}

async function countUnlockAttempts(ipHash, sinceIso) {
  if (!usingPostgres()) return 0;
  await ensurePostgresSchema();
  const rows = await getPool().query(
    "select count(*)::int as n from unlock_attempts where ip_hash = $1 and attempted_at >= $2",
    [ipHash, sinceIso],
  );
  return rows.rows[0] ? rows.rows[0].n : 0;
}

async function recordUnlockAttempt(ipHash) {
  if (!usingPostgres()) return;
  await ensurePostgresSchema();
  await getPool().query("insert into unlock_attempts (ip_hash) values ($1)", [ipHash]);
}

async function ensureReady() {
  if (usingPostgres()) {
    await ensurePostgresState();
    return;
  }
  await withFileLock(() => {
    ensureFileState();
  });
}

module.exports = {
  DATA_DIR,
  STATE_FILE,
  usingPostgres,
  ensureReady,
  readState,
  mutateState,
  getKv,
  setKvIfAbsent,
  clearOldUnlockAttempts,
  countUnlockAttempts,
  recordUnlockAttempt,
};
