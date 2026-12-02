import pino from "pino";
import NodeCache from "node-cache";
import qrcode from "qrcode-terminal";
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers,
} from "@whiskeysockets/baileys";

import {
  AUTH_DIR,
  BOT_NAME,
  WA_PHONE_NUMBER,
  cleanDigits,
} from "./config.js";
import { waitForWorker } from "./workerClient.js";
import { handleIncomingMessage } from "./handlers/index.js";
import { handleGroupParticipantsUpdate } from "./handlers/moderation.js";
import { startAdzanScheduler } from "./handlers/utilities.js";
import { recordLidMapping } from "./store.js";

// Parse CLI flags: --pair 628xxx, --pair-only, --qr
const argv = process.argv.slice(2);
let cliPairPhone = "";
let pairOnly = false;
let forceQr = false;

for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--pair" && argv[i + 1]) {
    cliPairPhone = cleanDigits(argv[++i]);
  } else if (argv[i] === "--pair-only") {
    pairOnly = true;
  } else if (argv[i] === "--qr") {
    forceQr = true;
  }
}

const TARGET_PAIR_PHONE = cliPairPhone || WA_PHONE_NUMBER;
const logger = pino({ level: process.env.WA_LOG_LEVEL || "warn" });
const msgRetryCounterCache = new NodeCache({ stdTTL: 600, checkperiod: 120 });

// Bounded set of message IDs sent by THIS bot so we never respond to our own replies
const botSentIds = new Set();
function trackSentId(id) {
  if (!id) return;
  botSentIds.add(id);
  if (botSentIds.size > 1000) {
    const first = botSentIds.values().next().value;
    if (first) botSentIds.delete(first);
  }
}

let activeSock = null;
let shuttingDown = false;
let reconnectAttempt = 0;

function formatPairingCode(code) {
  const clean = String(code || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (clean.length === 8) return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  return clean;
}

async function resolveWaVersion() {
  try {
    const live = await fetchLatestWaWebVersion({});
    if (Array.isArray(live?.version) && live.version.length === 3) {
      return live.version;
    }
  } catch {
    // fallback below
  }
  try {
    const fetched = await fetchLatestBaileysVersion();
    if (Array.isArray(fetched?.version) && fetched.version.length === 3) {
      return fetched.version;
    }
  } catch {
    // fallback below
  }
  return [2, 3000, 1056616254];
}

let cachedWaVersion = null;

async function connectWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  if (!cachedWaVersion) {
    cachedWaVersion = await resolveWaVersion();
    console.log(`🌐 Menggunakan WA Web v${cachedWaVersion.join(".")}`);
  }

  const sock = makeWASocket({
    version: cachedWaVersion,
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    browser: Browsers.ubuntu("Chrome"),
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    msgRetryCounterCache,
    generateHighQualityLinkPreview: false,
  });

  // Wrap sendMessage to automatically track every outgoing bot message ID
  const origSendMessage = sock.sendMessage.bind(sock);
  sock.sendMessage = async (...args) => {
    const sent = await origSendMessage(...args);
    if (sent?.key?.id) trackSentId(sent.key.id);
    return sent;
  };

  activeSock = sock;
  sock.ev.on("creds.update", saveCreds);

  let pairingRequested = false;
  if (!state.creds.registered && !TARGET_PAIR_PHONE && !forceQr) {
    console.log("\n[Auth] WA_PHONE_NUMBER belum diisi -> fallback ke QR Code di terminal.");
    console.log("[Auth] Atau gunakan Pairing Code 8 digit: ./pair.sh 628xxxxxxxxxx\n");
  }

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    // Trigger 8-digit Pairing Code ONLY once WhatsApp handshake is established (first `qr` event)
    if (qr && !state.creds.registered && !forceQr && TARGET_PAIR_PHONE) {
      if (!pairingRequested && !shuttingDown) {
        pairingRequested = true;
        try {
          const rawCode = await sock.requestPairingCode(TARGET_PAIR_PHONE);
          const pretty = formatPairingCode(rawCode);
          console.log("\n========================================================");
          console.log(`  🔐 KODE PAIRING WHATSAPP (8 DIGIT):  ${pretty}`);
          console.log("========================================================");
          console.log(`  Nomor target : +${TARGET_PAIR_PHONE}`);
          console.log("  Langkah di HP (WhatsApp nomor bot):");
          console.log("   1. Buka WhatsApp -> Titik Tiga (⋮) -> Perangkat Tertaut");
          console.log("   2. Ketuk 'Tautkan Perangkat'");
          console.log("   3. Ketuk 'Tautkan dengan nomor telepon saja'");
          console.log(`   4. Masukkan kode: ${pretty}`);
          console.log("========================================================\n");
          console.log("⏳ Menunggu konfirmasi dari HP kamu...");
        } catch (err) {
          console.error("[Pairing] Gagal request pairing code:", err.message);
        }
      }
      return;
    }

    if (qr && (forceQr || !TARGET_PAIR_PHONE)) {
      console.log("\n📱 Scan QR Code ini di WhatsApp -> Perangkat Tertaut:\n");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      reconnectAttempt = 0;
      const me = sock.user?.id || "WhatsApp";
      console.log(`\n✅ [${BOT_NAME}] Terhubung ke WhatsApp sebagai: ${me}\n`);

      if (pairOnly) {
        console.log("🎉 Pairing selesai & sesi tersimpan aman di auth_info/!");
        console.log("⏳ Menyelesaikan sinkronisasi awal (4 detik)...");
        setTimeout(() => {
          console.log("✅ Selesai! Sekarang kamu bisa jalankan: sudo systemctl enable --now plendes-wa.service");
          shuttingDown = true;
          try { sock.end(undefined); } catch {}
          process.exit(0);
        }, 4000);
      }
    }

    if (connection === "close") {
      activeSock = null;
      if (shuttingDown) return;

      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const errMsg = lastDisconnect?.error?.message || "Connection closed";

      if (statusCode === DisconnectReason.loggedOut) {
        console.error(
          "\n❌ Sesi WhatsApp telah logout (401). Hapus folder auth_info lalu pair ulang dengan: ./pair.sh 628xxxxxxxxxx\n"
        );
        // Exit 0 so systemd (Restart=on-failure) stops cleanly instead of hammering WA servers every 5s
        shuttingDown = true;
        process.exit(0);
      }

      if (statusCode === DisconnectReason.restartRequired) {
        console.log("🔄 Pairing diterima WhatsApp! Menyambungkan ulang sesi terautentikasi...");
        setTimeout(() => {
          if (!shuttingDown) connectWhatsApp().catch((e) => console.error("[WA] Reconnect error:", e));
        }, 600);
        return;
      }

      // If WA ever rejects version with 405, refresh live WA Web version cache before reconnecting
      if (statusCode === 405) {
        cachedWaVersion = null;
      }

      reconnectAttempt += 1;
      const delayMs = Math.min(15000, 2000 * reconnectAttempt);
      console.warn(
        `[WA] Koneksi terputus (code=${statusCode || "?"}: ${errMsg}). Reconnect dalam ${delayMs / 1000}s...`
      );
      setTimeout(() => {
        if (!shuttingDown) connectWhatsApp().catch((e) => console.error("[WA] Reconnect error:", e));
      }, delayMs);
    }
  });

  if (!pairOnly) {
    const ingestContacts = (contacts = []) => {
      for (const c of contacts) {
        if (!c) continue;
        if (c.lid && c.id && c.id.endsWith("@s.whatsapp.net")) recordLidMapping(c.lid, c.id);
        if (c.id && c.id.endsWith("@lid") && c.phoneNumber) recordLidMapping(c.id, c.phoneNumber);
      }
    };
    sock.ev.on("messaging-history.set", ({ contacts = [] }) => ingestContacts(contacts));
    sock.ev.on("contacts.upsert", ingestContacts);
    sock.ev.on("contacts.update", ingestContacts);

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;
      for (const msg of messages || []) {
        // Dispatch concurrently without blocking the event loop
        handleIncomingMessage(sock, msg, botSentIds).catch((err) =>
          console.error("[Msg] Handler error:", err)
        );
      }
    });

    sock.ev.on("group-participants.update", async (update) => {
      handleGroupParticipantsUpdate(sock, update).catch((err) =>
        console.error("[GroupUpdate] Error:", err)
      );
    });
  }
}

async function main() {
  console.log(`🚀 Memulai ${BOT_NAME} (Standalone Baileys Multi-Device)...`);
  if (!pairOnly) {
    console.log("⏳ Menunggu Python Media/AI/Sticker Engine siap...");
    const health = await waitForWorker(30000);
    console.log(
      `⚡ Python Engine ONLINE (Python ${health.python}, aria2c=${health.aria2_alive ? "OK" : "warming"})`
    );
    startAdzanScheduler(() => activeSock);
  }
  await connectWhatsApp();
}

function gracefulExit(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n🛑 Menerima ${sig}, mematikan ${BOT_NAME} dengan bersih...`);
  try {
    activeSock?.end(undefined);
  } catch {
    // ignore
  }
  process.exit(0);
}

process.on("SIGINT", () => gracefulExit("SIGINT"));
process.on("SIGTERM", () => gracefulExit("SIGTERM"));

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
