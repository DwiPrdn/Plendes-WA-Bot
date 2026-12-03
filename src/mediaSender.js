import fs from "fs";
import path from "path";
import { downloadMediaMessage } from "@whiskeysockets/baileys";
import {
  DOWNLOADS_DIR,
  WA_VIDEO_DOC_THRESHOLD_BYTES,
  unwrapMessage,
  extractContextInfo,
} from "./config.js";

const MIME_TO_EXT = {
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/x-matroska": ".mkv",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/ogg": ".ogg",
  "audio/ogg; codecs=opus": ".ogg",
  "audio/flac": ".flac",
  "application/zip": ".zip",
  "application/pdf": ".pdf",
};

const EXT_TO_MIME = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg; codecs=opus",
  ".flac": "audio/flac",
  ".zip": "application/zip",
  ".wastickers": "application/octet-stream",
  ".pdf": "application/pdf",
};

export function makeTempJobDir(prefix = "wa") {
  const dir = path.join(DOWNLOADS_DIR, `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e5)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function safeRmDir(dirPath) {
  if (!dirPath) return;
  try {
    const abs = path.resolve(dirPath);
    if (abs.startsWith(path.resolve(DOWNLOADS_DIR) + path.sep)) {
      fs.rmSync(abs, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup errors
  }
}

export async function react(sock, msg, emoji) {
  if (!msg?.key) return;
  try {
    await sock.sendMessage(msg.key.remoteJid, {
      react: { text: emoji, key: msg.key },
    });
  } catch {
    // ignore reaction errors
  }
}

export async function sendPresence(sock, jid, type = "composing") {
  try {
    await sock.sendPresenceUpdate(type, jid);
  } catch {
    // ignore
  }
}

export function getMediaDescriptor(rawMsg) {
  const m = unwrapMessage(rawMsg);
  if (m.imageMessage) return { kind: "image", node: m.imageMessage, mime: m.imageMessage.mimetype || "image/jpeg" };
  if (m.videoMessage) return { kind: "video", node: m.videoMessage, mime: m.videoMessage.mimetype || "video/mp4" };
  if (m.stickerMessage) return { kind: "sticker", node: m.stickerMessage, mime: m.stickerMessage.mimetype || "image/webp" };
  if (m.audioMessage) return { kind: "audio", node: m.audioMessage, mime: m.audioMessage.mimetype || "audio/ogg" };
  if (m.documentMessage) {
    return {
      kind: "document",
      node: m.documentMessage,
      mime: m.documentMessage.mimetype || "application/octet-stream",
      fileName: m.documentMessage.fileName || "",
    };
  }
  return null;
}

export async function downloadMediaWithRetry(sock, targetWAMsg, { attempts = 3 } = {}) {
  let msgObj = targetWAMsg;
  let lastErr = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      const buf = await downloadMediaMessage(
        msgObj,
        "buffer",
        {},
        {
          logger: sock.logger,
          reuploadRequest: sock.updateMediaMessage,
        }
      );
      if (buf && buf.length) return buf;
      lastErr = new Error("Empty media buffer");
    } catch (err) {
      lastErr = err;
      const status = err?.response?.status || err?.output?.statusCode || 0;
      const msgStr = String(err?.message || "");
      const retryable =
        [404, 408, 410, 429, 500, 502, 503, 504].includes(status) ||
        /\b(500|502|503|504|timeout|ETIMEDOUT|ECONNRESET|EAI_AGAIN|socket)\b/i.test(msgStr);
      if (!retryable || i >= attempts) break;
      await new Promise((r) => setTimeout(r, i * 1600));
      // Refresh media URL from WhatsApp servers on final retry
      if (i === attempts - 1 && typeof sock.updateMediaMessage === "function") {
        try {
          msgObj = await sock.updateMediaMessage(msgObj);
        } catch {
          // keep previous msgObj
        }
      }
    }
  }
  throw lastErr || new Error("Gagal mengunduh media WhatsApp");
}

/**
 * Download media either from the current message itself or from the message it replies to.
 * Returns { filePath, jobDir, kind, mime, isQuoted } or null if no media found.
 */
export async function downloadTargetMedia(sock, msg, { allowSelf = true, allowQuoted = true, prefix = "in" } = {}) {
  let targetWAMsg = null;
  let desc = null;
  let isQuoted = false;

  if (allowSelf) {
    desc = getMediaDescriptor(msg.message);
    if (desc) targetWAMsg = msg;
  }

  if (!targetWAMsg && allowQuoted) {
    const ctx = extractContextInfo(msg.message);
    if (ctx?.quotedMessage) {
      desc = getMediaDescriptor(ctx.quotedMessage);
      if (desc) {
        isQuoted = true;
        targetWAMsg = {
          key: {
            remoteJid: msg.key.remoteJid,
            id: ctx.stanzaId,
            participant: ctx.participant,
            fromMe: false,
          },
          message: unwrapMessage(ctx.quotedMessage),
        };
      }
    }
  }

  if (!targetWAMsg || !desc) return null;

  const buffer = await downloadMediaWithRetry(sock, targetWAMsg, { attempts: 3 });
  if (!buffer || !buffer.length) return null;

  const jobDir = makeTempJobDir(prefix);
  const baseMime = String(desc.mime || "").split(";")[0].trim().toLowerCase();
  let ext = MIME_TO_EXT[baseMime] || MIME_TO_EXT[desc.mime] || "";
  if (!ext && desc.fileName) ext = path.extname(desc.fileName) || "";
  if (!ext) {
    if (desc.kind === "image") ext = ".jpg";
    else if (desc.kind === "video") ext = ".mp4";
    else if (desc.kind === "sticker") ext = ".webp";
    else if (desc.kind === "audio") ext = ".ogg";
    else ext = ".bin";
  }

  const safeName = desc.fileName
    ? desc.fileName.replace(/[^\w.\-() ]+/g, "_").slice(0, 80)
    : `media${ext}`;
  const filePath = path.join(jobDir, safeName.endsWith(ext) ? safeName : `${safeName}${ext}`);
  fs.writeFileSync(filePath, buffer);

  return {
    filePath,
    jobDir,
    kind: desc.kind,
    mime: desc.mime,
    fileName: desc.fileName || path.basename(filePath),
    ptt: Boolean(desc.node?.ptt),
    gifPlayback: Boolean(desc.node?.gifPlayback),
    isAnimated: Boolean(desc.node?.isAnimated),
    isQuoted,
  };
}

export async function fetchAvatarToFile(sock, jid, destDir, name = "avatar.jpg") {
  if (!jid) return "";
  try {
    const url = await sock.profilePictureUrl(jid, "image");
    if (!url) return "";
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return "";
    const arrBuf = await res.arrayBuffer();
    if (!arrBuf || arrBuf.byteLength < 200) return "";
    const outPath = path.join(destDir, name);
    fs.writeFileSync(outPath, Buffer.from(arrBuf));
    return outPath;
  } catch {
    return "";
  }
}

/**
 * Send any local file cleanly to WhatsApp, streaming large files from disk to keep RAM low.
 */
export async function sendMediaFile(
  sock,
  jid,
  filePath,
  {
    quoted = undefined,
    caption = "",
    forceDoc = false,
    asSticker = false,
    ptt = false,
    gifPlayback = false,
    fileName = "",
    mimetype = "",
    mentions = undefined,
  } = {}
) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`File tidak ditemukan: ${filePath}`);
  }
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const baseName = fileName || path.basename(filePath);
  const mime = mimetype || EXT_TO_MIME[ext] || "application/octet-stream";
  const opts = quoted ? { quoted } : {};
  const mentionObj = Array.isArray(mentions) && mentions.length ? { mentions } : {};

  if (asSticker || (ext === ".webp" && !forceDoc && stat.size <= 600 * 1024)) {
    const sent = await sock.sendMessage(jid, { sticker: fs.readFileSync(filePath) }, opts);
    if (caption) {
      await sock.sendMessage(jid, { text: caption, ...mentionObj }, { quoted: sent || quoted });
    }
    return sent;
  }

  if (ptt || (ext === ".ogg" && !forceDoc)) {
    const sent = await sock.sendMessage(
      jid,
      {
        audio: { url: filePath },
        mimetype: "audio/ogg; codecs=opus",
        ptt: Boolean(ptt || ext === ".ogg"),
      },
      opts
    );
    if (caption) {
      await sock.sendMessage(jid, { text: caption, ...mentionObj }, { quoted: sent || quoted });
    }
    return sent;
  }

  if (!forceDoc && (ext === ".mp3" || ext === ".m4a" || ext === ".opus" || mime.startsWith("audio/"))) {
    const sent = await sock.sendMessage(
      jid,
      {
        audio: { url: filePath },
        mimetype: mime.startsWith("audio/") ? mime : (ext === ".mp3" ? "audio/mpeg" : "audio/mp4"),
        ptt: Boolean(ptt),
        fileName: baseName,
      },
      opts
    );
    if (caption) {
      await sock.sendMessage(jid, { text: caption, ...mentionObj }, { quoted: sent || quoted });
    }
    return sent;
  }

  if (!forceDoc && (ext === ".jpg" || ext === ".jpeg" || ext === ".png")) {
    return sock.sendMessage(
      jid,
      {
        image: { url: filePath },
        caption: caption || undefined,
        ...mentionObj,
      },
      opts
    );
  }

  if (!forceDoc && (ext === ".mp4" || ext === ".mov" || ext === ".mkv" || ext === ".webm")) {
    if (stat.size <= WA_VIDEO_DOC_THRESHOLD_BYTES && ext === ".mp4") {
      return sock.sendMessage(
        jid,
        {
          video: { url: filePath },
          mimetype: "video/mp4",
          gifPlayback: Boolean(gifPlayback),
          caption: caption || undefined,
          ...mentionObj,
        },
        opts
      );
    }
    return sock.sendMessage(
      jid,
      {
        document: { url: filePath },
        mimetype: mime,
        fileName: baseName,
        caption: caption || undefined,
        ...mentionObj,
      },
      opts
    );
  }

  return sock.sendMessage(
    jid,
    {
      document: { url: filePath },
      mimetype: mime,
      fileName: baseName,
      caption: caption || undefined,
      ...mentionObj,
    },
    opts
  );
}
