import fs from "fs";
import path from "path";
import { worker } from "../workerClient.js";
import {
  BOT_NAME,
  BOT_AUTHOR,
  extractContextInfo,
  extractMessageText,
  extractSupportedUrls,
  jidToNumber,
} from "../config.js";
import { getRecentChatMemory } from "../store.js";
import {
  react,
  sendPresence,
  downloadTargetMedia,
  fetchAvatarToFile,
  makeTempJobDir,
  safeRmDir,
  sendMediaFile,
} from "../mediaSender.js";

function parseStickerArgs(argsText) {
  let text = String(argsText || "").trim();
  let startOffset = 0;
  let packName = BOT_NAME;
  let author = BOT_AUTHOR;

  // Strip URL if present
  const urls = extractSupportedUrls(text);
  const url = urls[0] || "";
  if (url) {
    text = text.replace(url, "").trim();
  }

  // Extract optional leading start offset (e.g. "3" or "2.5" or "2.5s")
  const numMatch = text.match(/^(\d+(?:\.\d+)?)s?(?:\s+(.*))?$/i);
  if (numMatch && !text.includes("|")) {
    startOffset = parseFloat(numMatch[1]) || 0;
    text = (numMatch[2] || "").trim();
  }

  // Extract optional "pack | author"
  if (text.includes("|")) {
    const [p, a] = text.split("|", 2);
    if (p.trim()) packName = p.trim().slice(0, 64);
    if (a.trim()) author = a.trim().slice(0, 64);
  } else if (text && !/^\d+(\.\d+)?$/.test(text)) {
    packName = text.slice(0, 64);
  }

  return { url, startOffset, packName, author };
}

export async function handleStickerCommand(sock, msg, argsText) {
  const jid = msg.key.remoteJid;
  const { url, startOffset, packName, author } = parseStickerArgs(argsText);

  let srcPath = "";
  let localJobDir = "";
  let workerDownloadDir = "";
  let stickerRes = null;

  try {
    // Case 1: Attached or replied media
    const media = await downloadTargetMedia(sock, msg, {
      allowSelf: true,
      allowQuoted: true,
      prefix: "stk_in",
    });

    if (media) {
      srcPath = media.filePath;
      localJobDir = media.jobDir;
    } else if (url) {
      // Case 2: Social media URL -> download first, then convert first media to WA sticker!
      await react(sock, msg, "⏳");
      const dl = await worker.download(url, "720");
      if (!dl.success || !dl.data?.files?.length) {
        await react(sock, msg, "❌");
        await sock.sendMessage(
          jid,
          { text: `❌ Gagal mengunduh media dari link: ${dl.error || "tidak ditemukan"}` },
          { quoted: msg }
        );
        return;
      }
      workerDownloadDir = dl.job_dir || "";
      srcPath = dl.data.files[0];
    } else {
      await sock.sendMessage(
        jid,
        {
          text:
            "🎨 *WhatsApp Sticker Maker*\n\n" +
            "• Kirim/reply *foto, video, GIF, atau stiker* lalu ketik `/s`\n" +
            "• Custom pack & author: `/s Nama Pack | Nama Author`\n" +
            "• Potong detik awal video: `/s 3` (mulai detik ke-3, maks 6 detik)\n" +
            "• Dari link sosmed: `/s <link TikTok/IG/Twitter/dll>`\n" +
            "• Ubah stiker jadi gambar PNG: reply stiker lalu `/toimg`\n" +
            "• Bikin stiker quote bubble: reply pesan lalu `/qu`",
        },
        { quoted: msg }
      );
      return;
    }

    await react(sock, msg, "⏳");
    await sendPresence(sock, jid, "composing");

    stickerRes = await worker.stickerMake({
      filePath: srcPath,
      mode: "sticker",
      packName,
      author,
      startOffset,
    });

    if (!stickerRes.success || !stickerRes.file_path || !fs.existsSync(stickerRes.file_path)) {
      await react(sock, msg, "❌");
      await sock.sendMessage(
        jid,
        { text: `❌ ${stickerRes.error || "Gagal membuat stiker WhatsApp."}` },
        { quoted: msg }
      );
      return;
    }

    await sendMediaFile(sock, jid, stickerRes.file_path, { quoted: msg, asSticker: true });
    await react(sock, msg, "✅");
  } finally {
    if (localJobDir) safeRmDir(localJobDir);
    const toClean = [workerDownloadDir, stickerRes?.job_dir].filter(Boolean);
    if (toClean.length) await worker.cleanup(toClean);
  }
}

export async function handleToImgCommand(sock, msg) {
  const jid = msg.key.remoteJid;
  const media = await downloadTargetMedia(sock, msg, {
    allowSelf: true,
    allowQuoted: true,
    prefix: "toimg",
  });

  if (!media || media.kind !== "sticker") {
    if (media?.jobDir) safeRmDir(media.jobDir);
    await sock.sendMessage(
      jid,
      { text: "🖼️ Reply stiker WhatsApp dengan `/toimg` untuk mengubahnya jadi gambar PNG!" },
      { quoted: msg }
    );
    return;
  }

  await react(sock, msg, "⏳");
  let res = null;
  try {
    res = await worker.stickerMake({ filePath: media.filePath, mode: "toimg" });
    if (!res.success || !res.file_path || !fs.existsSync(res.file_path)) {
      await react(sock, msg, "❌");
      await sock.sendMessage(
        jid,
        { text: `❌ ${res.error || "Gagal mengonversi stiker ke gambar."}` },
        { quoted: msg }
      );
      return;
    }
    await sendMediaFile(sock, jid, res.file_path, { quoted: msg });
    await react(sock, msg, "✅");
  } finally {
    safeRmDir(media.jobDir);
    if (res?.job_dir) await worker.cleanup([res.job_dir]);
  }
}

function hashDigitsToInt(str) {
  let h = 0;
  for (const ch of String(str || "1")) {
    h = (h * 31 + ch.charCodeAt(0)) % 1000000007;
  }
  return Math.abs(h) || 1;
}

function formatNowHHMM() {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jakarta",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date());
}

export async function handleQuoteCommand(sock, msg, argsText, senderJid, senderName) {
  const jid = msg.key.remoteJid;
  const ctx = extractContextInfo(msg.message);
  const trimmed = argsText.trim();
  const countMatch = trimmed.match(/^(\d+)$/);
  const multiCount = countMatch ? Math.max(1, Math.min(5, parseInt(countMatch[1], 10))) : 0;

  const tempDir = makeTempJobDir("qu_assets");
  let res = null;
  let quotedMediaDir = "";

  try {
    const messages = [];

    if (ctx?.quotedMessage) {
      const targetJid = ctx.participant || msg.key.remoteJid;
      const targetNum = jidToNumber(targetJid);
      const recent = getRecentChatMemory(jid, 40);
      const matchedIdx = recent.findIndex((m) => m.id === ctx.stanzaId);

      if (multiCount > 1 && matchedIdx !== -1) {
        const slice = recent.slice(matchedIdx, matchedIdx + multiCount);
        const avCache = new Map();
        for (const item of slice) {
          let avPath = avCache.get(item.senderJid);
          if (avPath === undefined) {
            avPath = await fetchAvatarToFile(sock, item.senderJid, tempDir, `av_${avCache.size}.jpg`);
            avCache.set(item.senderJid, avPath);
          }
          messages.push({
            sender_name: item.senderName || jidToNumber(item.senderJid) || "User",
            user_id: hashDigitsToInt(item.senderJid),
            text: item.text || "",
            avatar_path: avPath,
            time_str: item.timeStr || formatNowHHMM(),
          });
        }
      } else {
        const qText = extractMessageText(ctx.quotedMessage);
        const memMatch = matchedIdx !== -1 ? recent[matchedIdx] : null;
        const qName = memMatch?.senderName || (targetNum ? `+${targetNum}` : "WhatsApp User");
        const avPath = await fetchAvatarToFile(sock, targetJid, tempDir, "av_0.jpg");

        // Also download image/sticker inside quoted message if present
        const qMedia = await downloadTargetMedia(sock, msg, {
          allowSelf: false,
          allowQuoted: true,
          prefix: "qu_med",
        });
        let mediaPath = "";
        if (qMedia && ["image", "sticker"].includes(qMedia.kind)) {
          mediaPath = qMedia.filePath;
          quotedMediaDir = qMedia.jobDir;
        } else if (qMedia?.jobDir) {
          safeRmDir(qMedia.jobDir);
        }

        if (!qText && !mediaPath) {
          await sock.sendMessage(
            jid,
            { text: "⚠️ Pesan yang di-reply kosong / tidak didukung untuk quote." },
            { quoted: msg }
          );
          return;
        }

        messages.push({
          sender_name: qName,
          user_id: hashDigitsToInt(targetJid),
          text: qText,
          avatar_path: avPath,
          media_path: mediaPath,
          time_str: memMatch?.timeStr || formatNowHHMM(),
        });
      }
    } else if (multiCount > 1) {
      // Grab last N messages from chat memory
      const recent = getRecentChatMemory(jid, 40).slice(-multiCount);
      if (!recent.length) {
        await sock.sendMessage(
          jid,
          { text: "⚠️ Belum ada riwayat pesan di chat ini. Reply pesan atau ketik `/qu <teks>`!" },
          { quoted: msg }
        );
        return;
      }
      const avCache = new Map();
      for (const item of recent) {
        let avPath = avCache.get(item.senderJid);
        if (avPath === undefined) {
          avPath = await fetchAvatarToFile(sock, item.senderJid, tempDir, `av_${avCache.size}.jpg`);
          avCache.set(item.senderJid, avPath);
        }
        messages.push({
          sender_name: item.senderName || "User",
          user_id: hashDigitsToInt(item.senderJid),
          text: item.text || "",
          avatar_path: avPath,
          time_str: item.timeStr || formatNowHHMM(),
        });
      }
    } else if (trimmed) {
      const avPath = await fetchAvatarToFile(sock, senderJid, tempDir, "av_self.jpg");
      messages.push({
        sender_name: senderName || "User",
        user_id: hashDigitsToInt(senderJid),
        text: trimmed,
        avatar_path: avPath,
        time_str: formatNowHHMM(),
      });
    } else {
      await sock.sendMessage(
        jid,
        {
          text:
            "💬 *Quotly Sticker Generator*\n\n" +
            "• Reply pesan lalu ketik `/qu` — Jadikan stiker quote bubble HD\n" +
            "• Reply pesan lalu ketik `/qu 3` — Gabungkan 3 pesan beruntun jadi 1 stiker\n" +
            "• Ketik `/qu <teks bebas>` — Bikin stiker quote pakai nama & foto profilmu!",
        },
        { quoted: msg }
      );
      return;
    }

    await react(sock, msg, "💬");
    await sendPresence(sock, jid, "composing");

    res = await worker.stickerQuote({
      messages,
      packName: `${BOT_NAME} Quotes`,
      author: BOT_AUTHOR,
    });

    if (!res.success || !res.file_path || !fs.existsSync(res.file_path)) {
      await react(sock, msg, "❌");
      await sock.sendMessage(
        jid,
        { text: `❌ ${res.error || "Gagal membuat stiker quote."}` },
        { quoted: msg }
      );
      return;
    }

    await sendMediaFile(sock, jid, res.file_path, { quoted: msg, asSticker: true });
    await react(sock, msg, "✅");
  } finally {
    safeRmDir(tempDir);
    if (quotedMediaDir) safeRmDir(quotedMediaDir);
    if (res?.job_dir) await worker.cleanup([res.job_dir]);
  }
}
