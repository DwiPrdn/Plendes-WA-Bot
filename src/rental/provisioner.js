import fs from "fs";
import os from "os";
import path from "path";
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import { WORKER_HOST, WORKER_PORT, WORKER_SECRET } from "../config.js";
import { normalizePhone, getPrimaryOwnerPhone } from "./store.js";

const execFileAsync = promisify(execFile);

export const TEMPLATE_DIR = "/home/whyuxxx/wa-ubot";
export const CLIENTS_ROOT = "/home/whyuxxx/wa-clients";
const USER_UNIT_DIR = path.join(os.homedir(), ".config/systemd/user");
const NODE_BIN = process.execPath;
const NODE_DIR = path.dirname(NODE_BIN);

// Track active pairing processes per phone so duplicate /pair requests cleanly replace older ones
const ACTIVE_PAIRINGS = new Map(); // phone -> { child, startedAt }

function getUserSystemdEnv() {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  return {
    ...process.env,
    XDG_RUNTIME_DIR: runtimeDir,
    DBUS_SESSION_BUS_ADDRESS:
      process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=${runtimeDir}/bus`,
    PATH: `${NODE_DIR}:/usr/local/bin:/usr/bin:/bin`,
  };
}

export function clientServiceName(phone) {
  const norm = normalizePhone(phone);
  if (!norm || !/^\d{8,15}$/.test(norm)) {
    throw new Error(`Nomor client tidak valid: ${phone}`);
  }
  return `wa-client-${norm}`;
}

export function clientDirPath(phone) {
  const norm = normalizePhone(phone);
  if (!norm || !/^\d{8,15}$/.test(norm)) {
    throw new Error(`Nomor client tidak valid: ${phone}`);
  }
  return path.join(CLIENTS_ROOT, `c_${norm}`);
}

export function hasClientVault(phone) {
  try {
    const vf = path.join(clientDirPath(phone), "vault", "wa_session.enc");
    const st = fs.lstatSync(vf);
    return st.isFile() && !st.isSymbolicLink() && st.size > 48;
  } catch {
    return false;
  }
}

export async function runSystemctlUser(args, { allowFail = false } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync("systemctl", ["--user", ...args], {
      env: getUserSystemdEnv(),
      timeout: 20000,
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    if (allowFail) {
      return {
        ok: false,
        stdout: String(err.stdout || "").trim(),
        stderr: String(err.stderr || err.message || "").trim(),
      };
    }
    throw new Error(`systemctl --user ${args.join(" ")} gagal: ${err.stderr || err.message}`);
  }
}

function buildClientEnvContent({ phone, tier, adminContact }) {
  // HARD SAFETY: rented clients may ONLY ever be "lite" or "full" — NEVER "owner"!
  const safeTier = tier === "full" ? "full" : "lite";
  return [
    `WA_PHONE_NUMBER=${phone}`,
    `BOT_NAME=WA Userbot`,
    `UBOT_TIER=${safeTier}`,
    `UBOT_ADMIN_CONTACT=${adminContact || ""}`,
    `WA_LOG_LEVEL=warn`,
    `WORKER_HOST=${WORKER_HOST}`,
    `WORKER_PORT=${WORKER_PORT}`,
    `WORKER_SECRET=${WORKER_SECRET}`,
    `WA_BRIDGE_SECRET=`,
    `IG_BRIDGE_SECRET=`,
    `GEMINI_KEYS=`,
    `GROQ_KEY=`,
    "",
  ].join("\n");
}

function buildUserServiceUnit({ serviceName, dir }) {
  return `[Unit]
Description=WA Userbot Client (${serviceName})
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=120
StartLimitBurst=4

[Service]
Type=simple
WorkingDirectory=${dir}
Environment="PATH=${NODE_DIR}:/usr/local/bin:/usr/bin:/bin"
ExecStart=${NODE_BIN} --max-old-space-size=180 ${dir}/src/index.js
Restart=on-failure
RestartSec=5
Nice=5
CPUQuota=140%
MemoryHigh=260M
MemoryMax=420M
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=default.target
`;
}

/**
 * Create or refresh an isolated client directory + .env + systemd --user unit.
 * Preserves existing vault/ and data/ when refreshing an existing client!
 */
export async function scaffoldClientInstance(phone, { tier = "lite", adminContact = "" } = {}) {
  const norm = normalizePhone(phone);
  if (!norm) throw new Error("Nomor WA client tidak valid.");
  if (!fs.existsSync(path.join(TEMPLATE_DIR, "src", "index.js"))) {
    throw new Error(`Template WA-Ubot tidak ditemukan di ${TEMPLATE_DIR}`);
  }

  const dir = clientDirPath(norm);
  const serviceName = clientServiceName(norm);
  const safeTier = tier === "full" ? "full" : "lite";

  fs.mkdirSync(CLIENTS_ROOT, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const sub of ["src", "vault", "data", "tmp", "logs"]) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true, mode: 0o700 });
  }

  // Copy core sealed source files ONLY if vault doesn't exist yet (so we never break existing vault CodeHash!)
  const vaultPresent = hasClientVault(norm);
  const srcFiles = ["vault.js", "storyHd.js", "stickerPack.js", "soundSticker.js", "userbot.js", "index.js"];
  for (const f of srcFiles) {
    const dst = path.join(dir, "src", f);
    if (!vaultPresent || !fs.existsSync(dst)) {
      fs.copyFileSync(path.join(TEMPLATE_DIR, "src", f), dst);
      fs.chmodSync(dst, 0o644);
    }
  }
  for (const f of ["package.json", "start.sh", "pair.sh"]) {
    const srcP = path.join(TEMPLATE_DIR, f);
    const dstP = path.join(dir, f);
    if (fs.existsSync(srcP)) {
      fs.copyFileSync(srcP, dstP);
      if (f.endsWith(".sh")) fs.chmodSync(dstP, 0o700);
    }
  }

  // Symlink shared node_modules (saves ~80MB disk per client!)
  const nmDst = path.join(dir, "node_modules");
  const nmSrc = path.join(TEMPLATE_DIR, "node_modules");
  try {
    const lst = fs.lstatSync(nmDst);
    if (!lst.isSymbolicLink()) {
      fs.rmSync(nmDst, { recursive: true, force: true });
      fs.symlinkSync(nmSrc, nmDst);
    }
  } catch {
    fs.symlinkSync(nmSrc, nmDst);
  }

  // Write isolated .env (does NOT affect vault CodeIntegrityHash -> zero re-pairing!)
  const envPath = path.join(dir, ".env");
  const contact = adminContact || (getPrimaryOwnerPhone() ? `+${getPrimaryOwnerPhone()}` : "");
  fs.writeFileSync(envPath, buildClientEnvContent({ phone: norm, tier: safeTier, adminContact: contact }), {
    encoding: "utf8",
    mode: 0o600,
  });

  // Install systemd --user unit (ZERO sudo required!)
  fs.mkdirSync(USER_UNIT_DIR, { recursive: true, mode: 0o700 });
  const unitPath = path.join(USER_UNIT_DIR, `${serviceName}.service`);
  fs.writeFileSync(unitPath, buildUserServiceUnit({ serviceName, dir }), {
    encoding: "utf8",
    mode: 0o644,
  });
  await runSystemctlUser(["daemon-reload"]);

  return { phone: norm, dir, serviceName, tier: safeTier, unitPath };
}

export async function updateClientTier(phone, newTier) {
  const norm = normalizePhone(phone);
  const safeTier = newTier === "full" ? "full" : "lite";
  const dir = clientDirPath(norm);
  const envPath = path.join(dir, ".env");
  if (!fs.existsSync(envPath)) {
    throw new Error(`Direktori client +${norm} tidak ditemukan.`);
  }
  let lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  let found = false;
  lines = lines.map((l) => {
    if (l.startsWith("UBOT_TIER=")) {
      found = true;
      return `UBOT_TIER=${safeTier}`;
    }
    return l;
  });
  if (!found) lines.push(`UBOT_TIER=${safeTier}`);
  fs.writeFileSync(envPath, lines.join("\n").replace(/\n+$/, "\n"), { mode: 0o600 });

  const info = await getClientRuntimeInfo(norm);
  if (info.active) {
    await restartClientService(norm);
  }
  return { phone: norm, tier: safeTier, restarted: info.active };
}

export async function startClientService(phone) {
  const svc = `${clientServiceName(phone)}.service`;
  await runSystemctlUser(["enable", "--now", svc]);
  return svc;
}

export async function stopClientService(phone) {
  const svc = `${clientServiceName(phone)}.service`;
  await runSystemctlUser(["stop", svc], { allowFail: true });
  return svc;
}

export async function restartClientService(phone) {
  const svc = `${clientServiceName(phone)}.service`;
  await runSystemctlUser(["restart", svc]);
  return svc;
}

export async function getClientRuntimeInfo(phone) {
  const svc = `${clientServiceName(phone)}.service`;
  const res = await runSystemctlUser(
    ["show", "-p", "ActiveState", "-p", "SubState", "-p", "MemoryCurrent", svc],
    { allowFail: true }
  );
  const map = {};
  for (const line of res.stdout.split("\n")) {
    const idx = line.indexOf("=");
    if (idx > 0) map[line.slice(0, idx)] = line.slice(idx + 1).trim();
  }
  const active = map.ActiveState === "active";
  const memRaw = Number(map.MemoryCurrent);
  const memMb = Number.isFinite(memRaw) && memRaw > 0 && memRaw < 1e14 ? Math.round((memRaw / (1024 * 1024)) * 10) / 10 : 0;
  return {
    serviceName: clientServiceName(phone),
    active,
    state: map.ActiveState || "inactive",
    subState: map.SubState || "dead",
    memMb,
    hasVault: hasClientVault(phone),
  };
}

export function cancelActivePairing(phone) {
  const norm = normalizePhone(phone);
  const prev = ACTIVE_PAIRINGS.get(norm);
  if (prev?.child && !prev.child.killed) {
    try {
      prev.child.kill("SIGTERM");
    } catch {
      // ignore
    }
  }
  ACTIVE_PAIRINGS.delete(norm);
}

/**
 * Spawn an isolated client pairing process, stream out the 8-digit Pairing Code via onCode(code),
 * wait for customer confirmation on their phone (up to timeoutMs), then enable & start 24/7 user service!
 */
export async function runInteractivePairing(
  phone,
  { fresh = false, timeoutMs = 180000, onCode = async () => {} } = {}
) {
  const norm = normalizePhone(phone);
  const dir = clientDirPath(norm);
  const svc = clientServiceName(norm);

  if (!fs.existsSync(path.join(dir, "src", "index.js"))) {
    throw new Error(`Client +${norm} belum di-scaffold.`);
  }

  cancelActivePairing(norm);
  await stopClientService(norm);

  const args = [path.join(dir, "src", "index.js"), "--pair", norm, "--pair-only"];
  if (fresh) args.push("--fresh");

  return new Promise((resolve, reject) => {
    const child = spawn(NODE_BIN, args, {
      cwd: dir,
      env: getUserSystemdEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    ACTIVE_PAIRINGS.set(norm, { child, startedAt: Date.now() });

    let codeSent = false;
    let capturedCode = "";
    let connected = false;
    let settled = false;
    let stderrTail = "";

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ACTIVE_PAIRINGS.get(norm)?.child === child) {
        ACTIVE_PAIRINGS.delete(norm);
      }
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      finish(
        new Error(
          "Waktu pairing habis (3 menit) karena belum dikonfirmasi di HP. Ketik `/pair` kapan saja untuk minta kode baru."
        )
      );
    }, timeoutMs);

    const handleChunk = (buf) => {
      const txt = buf.toString("utf8");
      if (!codeSent) {
        const m = txt.match(/KODE PAIRING WA USERBOT \(8 DIGIT\):\s*([A-Z0-9-]{8,9})/);
        if (m) {
          codeSent = true;
          capturedCode = m[1].trim();
          Promise.resolve(onCode(capturedCode)).catch((e) =>
            console.error("[Provisioner] onCode callback error:", e.message)
          );
        }
      }
      if (txt.includes("Terhubung ke WhatsApp sebagai:")) {
        connected = true;
      }
    };

    child.stdout.on("data", handleChunk);
    child.stderr.on("data", (buf) => {
      const s = buf.toString("utf8");
      stderrTail = (stderrTail + s).slice(-500);
      handleChunk(buf);
    });

    child.on("error", (err) => {
      finish(new Error(`Gagal menjalankan proses pairing: ${err.message}`));
    });

    child.on("close", async (exitCode) => {
      if (settled) return;
      if (exitCode === 0 && (connected || hasClientVault(norm))) {
        try {
          await startClientService(norm);
          finish(null, { ok: true, phone: norm, code: capturedCode, serviceName: svc });
        } catch (err) {
          finish(new Error(`Pairing sukses tapi gagal menyalakan service: ${err.message}`));
        }
      } else {
        const reason =
          stderrTail.trim().split("\n").slice(-1)[0] ||
          (codeSent
            ? "Pairing dibatalkan atau gagal di HP. Ketik `/pair` untuk coba lagi."
            : "Gagal mendapatkan kode pairing dari WhatsApp. Coba `/pair` lagi dalam beberapa detik.");
        finish(new Error(reason));
      }
    });
  });
}

export async function destroyClientInstance(phone) {
  const norm = normalizePhone(phone);
  cancelActivePairing(norm);
  const svc = `${clientServiceName(norm)}.service`;
  await runSystemctlUser(["disable", "--now", svc], { allowFail: true });

  const unitPath = path.join(USER_UNIT_DIR, svc);
  if (fs.existsSync(unitPath)) {
    fs.unlinkSync(unitPath);
  }
  await runSystemctlUser(["daemon-reload"], { allowFail: true });

  const dir = clientDirPath(norm);
  // Strict safety prefix guard before rmSync!
  if (dir.startsWith(CLIENTS_ROOT + path.sep + "c_") && fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { phone: norm, serviceName: clientServiceName(norm) };
}

/**
 * Officially logs out the client's WhatsApp Linked Device via Baileys `sock.logout()`
 * so the companion device disappears immediately from the customer's phone,
 * then wipes the encrypted vault cleanly. Works without modifying any sealed src/ file.
 */
export async function logoutClientSession(phone, { timeoutMs = 25000 } = {}) {
  const norm = normalizePhone(phone);
  const dir = clientDirPath(norm);

  cancelActivePairing(norm);
  await stopClientService(norm);

  if (!hasClientVault(norm)) {
    return { ok: true, remoteLoggedOut: false, reason: "no_vault" };
  }

  const logoutScript = `
import "dotenv/config";
import pino from "pino";
import {
  makeWASocket,
  DisconnectReason,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers,
} from "@whiskeysockets/baileys";
import { useEncryptedVaultAuthState, wipeVault } from "./src/vault.js";

const logger = pino({ level: "silent" });
let version = [2, 3000, 1056616254];
try {
  const v = await fetchLatestWaWebVersion({});
  if (Array.isArray(v?.version) && v.version.length === 3) version = v.version;
} catch {
  try {
    const v2 = await fetchLatestBaileysVersion();
    if (Array.isArray(v2?.version) && v2.version.length === 3) version = v2.version;
  } catch {}
}

const { state, saveCreds } = await useEncryptedVaultAuthState();
if (!state.creds?.registered) {
  wipeVault();
  console.log("LOGOUT_STATUS:not_registered");
  process.exit(0);
}

const sock = makeWASocket({
  version,
  logger,
  auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
  browser: Browsers.ubuntu("Chrome"),
  printQRInTerminal: false,
  markOnlineOnConnect: false,
  syncFullHistory: false,
});
sock.ev.on("creds.update", saveCreds);

let done = false;
const finish = (status, code = 0) => {
  if (done) return;
  done = true;
  try { wipeVault(); } catch {}
  try { sock.end(undefined); } catch {}
  console.log("LOGOUT_STATUS:" + status);
  process.exit(code);
};

setTimeout(() => finish("timeout", 0), ${Math.max(8000, timeoutMs - 3000)});

sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {
  if (connection === "open") {
    try {
      await sock.logout("Owner disconnected rental session");
      await new Promise((r) => setTimeout(r, 800));
      finish("remote_logged_out", 0);
    } catch (e) {
      finish("logout_err:" + (e?.message || e), 0);
    }
  } else if (connection === "close") {
    const sc = lastDisconnect?.error?.output?.statusCode;
    if (sc === DisconnectReason.loggedOut) {
      finish("already_logged_out", 0);
    }
  }
});
`;

  return new Promise((resolve) => {
    const child = spawn(NODE_BIN, ["--input-type=module", "-e", logoutScript], {
      cwd: dir,
      env: getUserSystemdEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let out = "";
    const killTimer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
    }, timeoutMs);

    child.stdout.on("data", (b) => { out += b.toString("utf8"); });
    child.stderr.on("data", (b) => { out += b.toString("utf8"); });

    child.on("close", () => {
      clearTimeout(killTimer);
      // Ensure vault file is wiped even if child timed out before finish()
      try {
        const vf = path.join(dir, "vault", "wa_session.enc");
        if (fs.existsSync(vf)) fs.unlinkSync(vf);
      } catch {}
      const m = out.match(/LOGOUT_STATUS:([^\r\n]+)/);
      const status = m ? m[1].trim() : "local_wiped";
      resolve({
        ok: true,
        remoteLoggedOut: status === "remote_logged_out" || status === "already_logged_out",
        status,
      });
    });
  });
}
