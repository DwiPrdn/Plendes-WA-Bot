import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(ROOT_DIR, ".env") });

export const DATA_DIR = path.join(ROOT_DIR, "data");
export const DB_DIR = path.join(DATA_DIR, "db");
export const DOWNLOADS_DIR = path.join(DATA_DIR, "downloads");
export const SAVED_MEDIA_DIR = path.join(DATA_DIR, "saved_media");
export const AUTH_DIR = path.join(ROOT_DIR, "auth_info");

for (const dir of [DATA_DIR, DB_DIR, DOWNLOADS_DIR, SAVED_MEDIA_DIR, AUTH_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

export function cleanDigits(raw) {
  return String(raw || "").replace(/\D+/g, "");
}

export function jidToNumber(jid) {
  if (!jid) return "";
  const left = String(jid).split("@")[0];
  return cleanDigits(left.split(":")[0]);
}

export const WA_PHONE_NUMBER = cleanDigits(process.env.WA_PHONE_NUMBER || "");
export const OWNER_NUMBERS = new Set(
  String(process.env.OWNER_NUMBERS || "")
    .split(",")
    .map((s) => cleanDigits(s))
    .filter(Boolean)
);
if (WA_PHONE_NUMBER) {
  // The bot's own paired WhatsApp number is also treated as an owner when messaging from itself
  OWNER_NUMBERS.add(WA_PHONE_NUMBER);
}

export const BOT_NAME = (process.env.BOT_NAME || "Plendes WA").trim();
export const BOT_AUTHOR = (process.env.BOT_AUTHOR || "@Plendes_bot").trim();
export const CMD_PREFIXES = (process.env.CMD_PREFIXES || "/!.").trim() || "/!.";

export const WORKER_HOST = (process.env.WORKER_HOST || "127.0.0.1").trim();
export const WORKER_PORT = Number(process.env.WORKER_PORT || 18765);
export const WORKER_URL = `http://${WORKER_HOST}:${WORKER_PORT}`;
export const WORKER_SECRET = (process.env.WORKER_SECRET || "").trim();

export const WA_VIDEO_DOC_THRESHOLD_BYTES = 60 * 1024 * 1024; // >60MB -> send as document for reliable WA delivery
export const MAX_COOLDOWN_MS = 1500;

// Anti-spam pacing & cooldowns for WhatsApp passive moderation (filters, #notes, welcome)
export const MOD_REPLY_DELAY_MIN_MS = Math.max(400, Number(process.env.MOD_REPLY_DELAY_MIN_MS || 1200));
export const MOD_REPLY_DELAY_MAX_MS = Math.max(MOD_REPLY_DELAY_MIN_MS, Number(process.env.MOD_REPLY_DELAY_MAX_MS || 2600));
export const MOD_TRIGGER_COOLDOWN_MS = Math.max(1000, Number(process.env.MOD_TRIGGER_COOLDOWN_MS || 8000));
export const MOD_CHAT_COOLDOWN_MS = Math.max(1000, Number(process.env.MOD_CHAT_COOLDOWN_MS || 3500));
export const MOD_RATE_LIMIT_PER_MIN = Math.max(2, Number(process.env.MOD_RATE_LIMIT_PER_MIN || 10));

export function isOwnerJid(jid, msgKey = null, resolvedPn = "") {
  if (msgKey?.fromMe) return true;
  const candidates = [
    jid,
    msgKey?.participantPn,
    msgKey?.senderPn,
    msgKey?.participantAlt,
    msgKey?.remoteJidAlt,
    resolvedPn,
  ];
  for (const c of candidates) {
    const num = jidToNumber(c);
    if (num && OWNER_NUMBERS.has(num)) return true;
  }
  return false;
}

export function formatBytes(bytes) {
  const b = Number(bytes || 0);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec || 0)));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  return `${m}:${String(r).padStart(2, "0")}`;
}

/**
 * Parse flexible range selections like:
 * "all", "semua", "1-5", "1, 2, 7", "1 and 2 and 7", "1-3 dan 5, 8"
 * Returns sorted unique 0-based indices within [0, maxLen - 1].
 */
export function parseRangeSelection(rawText, maxLen) {
  const clean = String(rawText || "").trim().toLowerCase();
  if (!clean || maxLen <= 0) return [];
  if (["all", "semua", "*"].includes(clean)) {
    return Array.from({ length: maxLen }, (_, i) => i);
  }
  const normalized = clean
    .replace(/\b(and|dan|sama|plus)\b/gi, ",")
    .replace(/[&+;\s]+/g, ",")
    .replace(/,+/g, ",")
    .replace(/^,|,$/g, "");

  const picked = new Set();
  for (const part of normalized.split(",")) {
    if (!part) continue;
    const rangeMatch = part.match(/^(\d+)\s*[-~:]\s*(\d+)$/);
    if (rangeMatch) {
      let a = parseInt(rangeMatch[1], 10);
      let b = parseInt(rangeMatch[2], 10);
      if (a > b) [a, b] = [b, a];
      for (let i = Math.max(1, a); i <= Math.min(maxLen, b); i++) {
        picked.add(i - 1);
      }
      continue;
    }
    const singleMatch = part.match(/^(\d+)$/);
    if (singleMatch) {
      const n = parseInt(singleMatch[1], 10);
      if (n >= 1 && n <= maxLen) picked.add(n - 1);
    }
  }
  return Array.from(picked).sort((a, b) => a - b);
}

/**
 * Unwrap ephemeral / viewOnce / documentWithCaption wrappers in Baileys messages.
 */
export function unwrapMessage(rawMsg) {
  let m = rawMsg;
  for (let i = 0; i < 4 && m; i++) {
    if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
    else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
    else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
    else if (m.viewOnceMessageV2Extension?.message) m = m.viewOnceMessageV2Extension.message;
    else if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
    else break;
  }
  return m || {};
}

export function extractMessageText(rawMsg) {
  const m = unwrapMessage(rawMsg);
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.buttonsResponseMessage?.selectedDisplayText ||
    m.listResponseMessage?.title ||
    ""
  ).trim();
}

export function extractContextInfo(rawMsg) {
  const m = unwrapMessage(rawMsg);
  return (
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    m.audioMessage?.contextInfo ||
    m.stickerMessage?.contextInfo ||
    m.documentMessage?.contextInfo ||
    null
  );
}

export const SUPPORTED_URL_RE =
  /https?:\/\/(?:[\w-]+\.)?(?:tiktok\.com|vm\.tiktok\.com|vt\.tiktok\.com|instagram\.com|instagr\.am|ig\.me|ddinstagram\.com|youtube\.com|youtu\.be|x\.com|twitter\.com|threads\.net|threads\.com|reddit\.com|redd\.it|pinterest\.com|pin\.it|bsky\.app|facebook\.com|fb\.watch|capcut\.com|capcutshare\.com|soundcloud\.com|snd\.sc|spotify\.com|spotify\.link|spoti\.fi|pixiv\.net|pximg\.net)\/[^\s<>()]+/gi;

export const GENERIC_URL_RE = /https?:\/\/[^\s<>()]+/gi;

export function extractSupportedUrls(text) {
  if (!text) return [];
  const matches = text.match(SUPPORTED_URL_RE) || [];
  return [...new Set(matches.map((u) => u.replace(/[.,!?;:'")\]}]+$/, "")))];
}

export function extractFirstUrl(text) {
  if (!text) return "";
  const m = String(text).match(GENERIC_URL_RE);
  return m ? m[0].replace(/[.,!?;:'")\]}]+$/, "") : "";
}

export function parseCommand(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  const firstChar = trimmed[0];
  if (!CMD_PREFIXES.includes(firstChar)) return null;
  const body = trimmed.slice(1).trim();
  if (!body) return null;
  const match = body.match(/^([a-zA-Z0-9_]+)(?:@[^\s]+)?(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  return {
    prefix: firstChar,
    cmd: match[1].toLowerCase(),
    argsText: (match[2] || "").trim(),
    args: (match[2] || "").trim() ? (match[2] || "").trim().split(/\s+/) : [],
  };
}
