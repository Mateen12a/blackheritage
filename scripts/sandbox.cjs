// Sandbox: the whole app on a throwaway database, so changes can be tried and
// tested without touching the live site, the live database, real money or
// real inboxes.
//
//   npm run sandbox          app at http://localhost:5101 (API on 3101); Ctrl+C wipes it
//   npm run sandbox:test     start, run the full e2e suite against it, shut down
//   add --keep               keep the sandbox database between runs (.sandbox/db)
//   add --api-only           backend only (no web app), for scripted checks
//
// What is isolated, and how:
//  - Database: an in-memory MongoDB (mongodb-memory-server), named *_verify.
//    The backend seeds it with the demo data on start. MONGODB_URI from .env
//    is never used.
//  - Payments: Paystack TEST keys only. The live secret key is never handed
//    to the sandbox, and the *_verify database name also forces test mode in
//    server/paystack.ts. No test keys in .env: the simulated gateway runs.
//  - Email: RESEND_API_KEY is blanked, so nothing is sent to anyone.
//  - Media: Cloudflare R2 is blanked; uploads land in the local uploads/ dir.
//  - Google sign-in and Monnify are blanked.
// Real environment variables beat .env (server/env.ts), so blanking them here
// is enough; .env itself is never edited.

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const http = require("http");

const root = path.resolve(__dirname, "..");
const args = new Set(process.argv.slice(2));
const RUN_TESTS = args.has("--test");
const KEEP = args.has("--keep");
const API_ONLY = args.has("--api-only");
const API_PORT = Number(process.env.SANDBOX_API_PORT || 3101);
const WEB_PORT = Number(process.env.SANDBOX_WEB_PORT || 5101);
const DB_NAME = "blackheritage_sandbox_verify";

// Only the two Paystack TEST keys are read from .env. Nothing else leaves it.
function readDotenvKey(key) {
  for (const name of [".env.local", ".env"]) {
    const full = path.join(root, name);
    if (!fs.existsSync(full)) continue;
    for (const line of fs.readFileSync(full, "utf8").split(/\r?\n/)) {
      const t = line.trim();
      if (!t.startsWith(key + "=")) continue;
      let v = t.slice(key.length + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      return v;
    }
  }
  return "";
}

const testSecret = readDotenvKey("PAYSTACK_TEST_SECRET_KEY");
const testPublic = readDotenvKey("PAYSTACK_TEST_PUBLIC_KEY");
if (testSecret && !testSecret.startsWith("sk_test_")) {
  console.error("[sandbox] PAYSTACK_TEST_SECRET_KEY is not a test key (sk_test_...). Refusing to start.");
  process.exit(1);
}

const log = (msg) => console.log(`[sandbox] ${msg}`);
const children = [];
let mongod = null;
let stopping = false;

async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (!c.killed) c.kill();
  if (mongod) {
    try {
      await mongod.stop({ doCleanup: !KEEP, force: false });
    } catch {}
  }
  log(KEEP ? "Stopped. Database kept in .sandbox/db." : "Stopped. Sandbox database wiped.");
  process.exit(code);
}
process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

function waitForHealth(timeoutMs = 120000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get({ host: "127.0.0.1", port: API_PORT, path: "/api/health", timeout: 3000 }, (res) => {
        res.resume();
        if (res.statusCode === 200) return resolve();
        retry();
      });
      req.on("error", retry);
      req.on("timeout", () => { req.destroy(); retry(); });
    };
    const retry = () => {
      if (Date.now() - started > timeoutMs) return reject(new Error("backend did not come up in time"));
      setTimeout(tick, 1000);
    };
    tick();
  });
}

function pipe(child, tag) {
  child.stdout.on("data", (d) => process.stdout.write(`[${tag}] ${d}`));
  child.stderr.on("data", (d) => process.stderr.write(`[${tag}] ${d}`));
}

(async () => {
  const { MongoMemoryServer } = require("mongodb-memory-server");
  log("Starting a throwaway MongoDB (the first run downloads it once, ~100 MB)...");
  const instance = { dbName: DB_NAME };
  if (KEEP) {
    const dbPath = path.join(root, ".sandbox", "db");
    fs.mkdirSync(dbPath, { recursive: true });
    instance.dbPath = dbPath;
    instance.storageEngine = "wiredTiger";
  }
  mongod = await MongoMemoryServer.create({ instance });
  const mongoUri = mongod.getUri(DB_NAME);
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(mongoUri)) {
    console.error("[sandbox] Database is not local. Refusing to continue.");
    return stop(1);
  }

  const sandboxEnv = {
    ...process.env,
    NODE_ENV: "development",
    DEMO_MODE: "true",
    FORCE_COLOR: "1",
    PORT: String(API_PORT),
    MONGODB_URI: mongoUri,
    PUBLIC_APP_URL: `http://localhost:${WEB_PORT}`,
    BASE_URL: `http://localhost:${WEB_PORT}`,
    // Payments: test keys or nothing. The live key is overwritten, never inherited.
    PAYSTACK_MODE: "test",
    PAYSTACK_SECRET_KEY: testSecret,
    PAYSTACK_TEST_SECRET_KEY: testSecret,
    PAYSTACK_PUBLIC_KEY: testPublic,
    PAYSTACK_TEST_PUBLIC_KEY: testPublic,
    // No real email, storage, social login or wallet.
    RESEND_API_KEY: "",
    RESEND_WEBHOOK_SECRET: "",
    R2_ACCOUNT_ID: "",
    R2_BUCKET: "",
    R2_ACCESS_KEY_ID: "",
    R2_SECRET_ACCESS_KEY: "",
    R2_PUBLIC_BASE_URL: "",
    GOOGLE_CLIENT_ID: "",
    GOOGLE_CLIENT_SECRET: "",
    MONNIFY_API_KEY: "",
    MONNIFY_SECRET_KEY: "",
    MONNIFY_WALLET_ACCOUNT: "",
  };

  log(`Database: ${DB_NAME} (in memory${KEEP ? ", kept in .sandbox/db" : ", wiped on exit"})`);
  log(`Payments: ${testSecret ? "Paystack TEST mode" : "simulated (no test keys in .env)"} · Email: off · Uploads: local disk`);

  const backend = spawn(process.execPath, ["--import", "tsx", "server/index.ts"], { cwd: root, env: sandboxEnv });
  children.push(backend);
  pipe(backend, "api");
  backend.on("exit", (code) => {
    if (!stopping) {
      log(`Backend exited (code ${code}).`);
      stop(code || 1);
    }
  });

  try {
    await waitForHealth();
  } catch (e) {
    log(e.message);
    return stop(1);
  }
  log(`Backend up on http://localhost:${API_PORT}`);

  if (RUN_TESTS) {
    log("Running the e2e suite against the sandbox...");
    const e2e = spawn(process.execPath, [path.join("scripts", "e2e.cjs")], {
      cwd: root,
      env: {
        ...process.env,
        E2E_BASE: `http://localhost:${API_PORT}`,
        E2E_SANDBOX: "1",
        // The suite only talks HTTP, but it loads .env; point anything it
        // might read at the sandbox, never at the live database or key.
        MONGODB_URI: mongoUri,
        PAYSTACK_SECRET_KEY: testSecret,
      },
      stdio: "inherit",
    });
    children.push(e2e);
    e2e.on("exit", (code) => {
      log(code === 0 ? "e2e finished: all passed." : `e2e finished with failures (exit ${code}).`);
      stop(code || 0);
    });
    return;
  }

  if (API_ONLY) {
    log(`API only. MONGODB_URI for scripts: ${mongoUri}  · Ctrl+C to stop.`);
    return;
  }

  const viteCli = path.join(root, "node_modules", "vite", "bin", "vite.js");
  const web = spawn(process.execPath, [viteCli, "--port", String(WEB_PORT), "--strictPort"], {
    cwd: root,
    env: { ...process.env, FORCE_COLOR: "1", API_PORT: String(API_PORT), VITE_PORT: String(WEB_PORT) },
  });
  children.push(web);
  pipe(web, "web");
  log(`Open http://localhost:${WEB_PORT} · demo logins come from the seed (e.g. tunde_organizer / demo1234). Ctrl+C to stop.`);
})().catch((err) => {
  console.error("[sandbox] Failed to start:", err && err.message ? err.message : err);
  stop(1);
});
