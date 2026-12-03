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
import { startRentalScheduler } from "./handlers/rental.js";
import {
  recordLidMapping,
  hasSeenMsgId,
  markSeenMsgId,
  flushSeenMsgIds,
} from "./store.js";
import { installSoundStickerProtoPatch, cacheRecentSoundSticker } from "./soundSticker.js";

installSoundStickerProtoPatch();
const PROCESS_START_SEC = Math.floor(Date.now() / 1000);

function extractMsgTimestampSec(msg) {
  const raw = msg?.messageTimestamp;
  if (raw == null) return 0;
  let n = 0;
  if (typeof raw === "number") n = raw;
  else if (typeof raw === "string") n = Number(raw);
  else if (typeof raw?.toNumber === "function") n = raw.toNumber();
  else if (typeof raw?.low === "number") n = raw.low;
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
}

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

// Bounded set of message IDs sent by THIS bot (loop guard) + full WAMessage cache
// for Baileys getMessage() Signal retry receipts (prevents "Waiting for this message..."!).
const botSentIds = new Set();
const sentMsgStore = new Map(); // msgId -> proto.IMessage
function trackSentMessage(sent) {
  const id = sent?.key?.id;
  if (!id) return;
  botSentIds.add(id);
  markSeenMsgId(id);
  if (botSentIds.size > 1000) {
    const first = botSentIds.values().next().value;
    if (first) botSentIds.delete(first);
  }
  if (sent.message) {
    sentMsgStore.set(id, sent.message);
    if (sentMsgStore.size > 600) {
      const oldest = sentMsgStore.keys().next().value;
      if (oldest) sentMsgStore.delete(oldest);
    }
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
const perChatSendTail = new Map(); // jid -> Promise (serializes sends per chat with natural pacing)
const perChatLastSendTs = new Map();

async function paceOutgoingMessage(sock, jid, content) {
  if (!jid || jid === "status@broadcast" || jid.endsWith("@newsletter")) return;
  // Never slow down in-place edits, deletes, reactions, or presence updates
  if (content && (content.edit || content.delete || content.react)) return;

  const now = Date.now();
  const lastTs = perChatLastSendTs.get(jid) || 0;
  const elapsed = now - lastTs;
  // Natural human-like jitter (350-650ms spacing) to avoid 0ms robotic burst flags from WA anti-spam
  const minGap = 350 + Math.floor(Math.random() * 300);
  const waitMs = elapsed < minGap ? minGap - elapsed : 220 + Math.floor(Math.random() * 180);

  try {
    await sock.sendPresenceUpdate("composing", jid).catch(() => {});
  } catch {
    // ignore presence errors
  }
  await new Promise((r) => setTimeout(r, waitMs));
  perChatLastSendTs.set(jid, Date.now());
  if (perChatLastSendTs.size > 500) {
    const oldest = perChatLastSendTs.keys().next().value;
    if (oldest) perChatLastSendTs.delete(oldest);
  }
}

async function connectWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  // Serialize creds.json writes so rapid Signal/LID updates never corrupt auth state
  let credsSaveQueue = Promise.resolve();
  const saveCredsSafe = () => {
    credsSaveQueue = credsSaveQueue
      .then(() => saveCreds())
      .catch((err) => console.warn("[Auth] saveCreds warning:", err?.message || err));
    return credsSaveQueue;
  };

  if (!cachedWaVersion) {
    cachedWaVersion = await resolveWaVersion();
    console.log(`🌐 Menggunakan WA Web v${cachedWaVersion.join(".")} (Baileys v7 LID-native)`);
  }

  const sock = makeWASocket({
    version: cachedWaVersion,
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    browser: Browsers.macOS("Chrome"),
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    keepAliveIntervalMs: 30_000,
    connectTimeoutMs: 60_000,
    defaultQueryTimeoutMs: 90_000,
    retryRequestDelayMs: 500,
    msgRetryCounterCache,
    generateHighQualityLinkPreview: false,
    getMessage: async (key) => {
      if (!key?.id) return undefined;
      return sentMsgStore.get(key.id) || undefined;
    },
  });

  // Wrap sendMessage & relayMessage with human-like pacing + outgoing ID/payload tracking for Signal retries
  const origSendMessage = sock.sendMessage.bind(sock);
  sock.sendMessage = async (jid, content, options) => {
    const isEditOrControl = Boolean(content && (content.edit || content.delete || content.react));
    if (isEditOrControl || !jid) {
      const sent = await origSendMessage(jid, content, options);
      trackSentMessage(sent);
      return sent;
    }
    const prev = perChatSendTail.get(jid) || Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(async () => {
        await paceOutgoingMessage(sock, jid, content);
        const sent = await origSendMessage(jid, content, options);
        trackSentMessage(sent);
        return sent;
      });
    perChatSendTail.set(jid, run);
    run.finally(() => {
      if (perChatSendTail.get(jid) === run) perChatSendTail.delete(jid);
    });
    return run;
  };
  const origRelayMessage = sock.relayMessage.bind(sock);
  sock.relayMessage = async (jid, message, opts = {}) => {
    if (opts?.messageId) {
      trackSentMessage({ key: { remoteJid: jid, id: opts.messageId, fromMe: true }, message });
    }
    const msgId = await origRelayMessage(jid, message, opts);
    if (msgId) trackSentMessage({ key: { remoteJid: jid, id: msgId, fromMe: true }, message });
    return msgId;
  };

  activeSock = sock;
  sock.ev.on("creds.update", saveCredsSafe);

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
      const nowSec = Math.floor(Date.now() / 1000);
      for (const msg of messages || []) {
        cacheRecentSoundSticker(msg);
      }
      if (type !== "notify") return;
      for (const msg of messages || []) {
        const msgId = msg?.key?.id;
        if (!msgId) continue;

        // 1. Persistent dedup across restarts & phone account-switch replays
        if (hasSeenMsgId(msgId)) continue;

        // 2. Reject pre-startup backlog & stale delayed/retried messages (>90s old)
        const tsSec = extractMsgTimestampSec(msg);
        if (tsSec > 0 && (tsSec < PROCESS_START_SEC - 10 || nowSec - tsSec > 90)) {
          markSeenMsgId(msgId);
          continue;
        }

        markSeenMsgId(msgId);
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
    startRentalScheduler(() => activeSock);
  }
  await connectWhatsApp();
}

function gracefulExit(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n🛑 Menerima ${sig}, mematikan ${BOT_NAME} dengan bersih...`);
  try {
    flushSeenMsgIds();
  } catch {
    // ignore
  }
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
