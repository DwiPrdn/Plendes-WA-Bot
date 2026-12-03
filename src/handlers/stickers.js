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
import {
  getRecentChatMemory,
  setReplySession,
  deleteReplySession,
} from "../store.js";
import {
  react,
  sendPresence,
  downloadTargetMedia,
  fetchAvatarToFile,
  makeTempJobDir,
  safeRmDir,
  sendMediaFile,
} from "../mediaSender.js";
import {
  resolveSoundStickerTarget,
  downloadSoundStickerAudio,
  extractSoundStickerOgg,
  sendSoundSticker,
  parseSoundRangeArgs,
  formatSecMMSS,
} from "../soundSticker.js";

const SOUND_MIX_TTL_MS = 10 * 60 * 1000;

function detectMediaRole(media) {
  if (!media) return "";
  const k = media.kind;
  if (k === "image" || k === "sticker" || k === "video" || k === "audio") return k;
  const fp = String(media.filePath || "").toLowerCase();
  const mime = String(media.mime || "").toLowerCase();
  if (mime.startsWith("video/") || /\.(mp4|mov|mkv|webm|m4v|avi|gif)$/i.test(fp)) return "video";
  if (mime.startsWith("image/") || /\.(jpg|jpeg|png|webp|heic)$/i.test(fp)) return "image";
  if (mime.startsWith("audio/") || /\.(mp3|ogg|opus|m4a|wav|aac|flac)$/i.test(fp)) return "audio";
  return "";
}

function parsePackAuthor(text, fallbackPack = BOT_NAME, fallbackAuthor = BOT_AUTHOR) {
  let packName = fallbackPack;
  let author = fallbackAuthor;
  const clean = String(text || "").trim();
  if (clean.includes("|")) {
    const [p, a] = clean.split("|", 2);
    if (p.trim()) packName = p.trim().slice(0, 64);
    if (a.trim()) author = a.trim().slice(0, 64);
  } else if (clean && !/^\d+(?:\.\d+)?$/.test(clean)) {
    packName = clean.slice(0, 64);
  }
  return { packName, author };
}

function parseStickerArgs(argsText, { forceAudio = false } = {}) {
  let text = String(argsText || "").trim();
  let wantAudio = Boolean(forceAudio);

  if (!wantAudio && /^(?:audio|sound|suara)\b/i.test(text)) {
    wantAudio = true;
    text = text.replace(/^(?:audio|sound|suara)\b\s*/i, "").trim();
  }

  // Strip URL if present
  const urls = extractSupportedUrls(text);
  const url = urls[0] || "";
  if (url) {
    text = text.replace(url, "").trim();
  }

  const range = parseSoundRangeArgs(text, { defaultAudioDur: 10, maxAudioDur: 20 });
  const { packName, author } = parsePackAuthor(range.restText, BOT_NAME, BOT_AUTHOR);

  return {
    url,
    wantAudio,
    wantMix: range.wantMix,
    hasRange: range.hasRange,
    startOffset: range.startOffset,
    endOffset: range.endOffset,
    audioDur: range.audioDur,
    visualStart: range.visualStart,
    hasExplicitVisualRange: range.hasExplicitVisualRange,
    visualDur: range.visualDur,
    packName,
    author,
    hasCustomPack: Boolean(range.restText),
  };
}

async function buildAndSendSoundStickerPair(
  sock,
  jid,
  msg,
  {
    visualPath,
    visualStart = 0,
    visualDur = 6,
    audioPath = "",
    audioBufDirect = null,
    audioStart = 0,
    audioDur = 10,
    audioSecondsHint = 0,
    packName = BOT_NAME,
    author = BOT_AUTHOR,
    emoji = "🎵",
  }
) {
  let stickerRes = null;
  let audioJobDir = "";
  try {
    stickerRes = await worker.stickerMake({
      filePath: visualPath,
      mode: "sticker",
      packName,
      author,
      startOffset: visualStart,
      maxDuration: Math.max(1, Math.min(6, Number(visualDur) || 6)),
    });
    if (!stickerRes.success || !stickerRes.file_path || !fs.existsSync(stickerRes.file_path)) {
      await react(sock, msg, "❌");
      await sock.sendMessage(
        jid,
        { text: `❌ ${stickerRes.error || "Gagal membuat stiker visual."}` },
        { quoted: msg }
      );
      return false;
    }

    let finalAudioBuf = audioBufDirect;
    let finalSec = audioSecondsHint || 3;

    if (!finalAudioBuf && audioPath) {
      audioJobDir = makeTempJobDir("stk_snd");
      const outOgg = path.join(audioJobDir, "sound.ogg");
      const oggRes = await extractSoundStickerOgg(audioPath, outOgg, {
        startOffset: audioStart,
        maxSec: audioDur,
      });
      if (!oggRes?.oggBuf?.length) {
        await react(sock, msg, "❌");
        await sock.sendMessage(
          jid,
          { text: "❌ Media sumber suara tidak memiliki trek audio yang bisa diambil." },
          { quoted: msg }
        );
        return false;
      }
      finalAudioBuf = oggRes.oggBuf;
      finalSec = oggRes.seconds;
    }

    await sendSoundSticker(sock, jid, stickerRes.file_path, finalAudioBuf, {
      quoted: msg,
      emoji,
      seconds: finalSec,
    });
    await react(sock, msg, "✅");
    return true;
  } finally {
    if (audioJobDir) safeRmDir(audioJobDir);
    if (stickerRes?.job_dir) await worker.cleanup([stickerRes.job_dir]);
  }
}

function cleanupMixSessionData(data) {
  if (!data) return;
  if (data.timer) clearTimeout(data.timer);
  if (data.visualJobDir) safeRmDir(data.visualJobDir);
  if (data.audioJobDir) safeRmDir(data.audioJobDir);
}

export async function handleSoundStickerMixReply(sock, msg, text, session, quotedId) {
  const jid = msg.key.remoteJid;
  const d = session?.data;
  if (!d) return;

  const trimmed = String(text || "").trim();
  if (/^(batal|cancel|stop|0)$/i.test(trimmed)) {
    deleteReplySession(quotedId);
    cleanupMixSessionData(d);
    await sock.sendMessage(jid, { text: "❌ Pembuatan stiker bersuara dibatalkan." }, { quoted: msg });
    return;
  }

  const replyMedia = await downloadTargetMedia(sock, msg, {
    allowSelf: true,
    allowQuoted: false,
    prefix: "stk_mix2",
  });
  const replyRole = detectMediaRole(replyMedia);
  const replySoundMeta = replyRole === "sticker"
    ? resolveSoundStickerTarget(msg, { allowSelf: true, allowQuoted: false })
    : null;

  const step2Range = parseSoundRangeArgs(trimmed, { defaultAudioDur: d.audioDur || 10, maxAudioDur: 20 });
  const { packName, author } = step2Range.restText
    ? parsePackAuthor(step2Range.restText, d.packName || BOT_NAME, d.author || BOT_AUTHOR)
    : { packName: d.packName || BOT_NAME, author: d.author || BOT_AUTHOR };

  if (d.need === "audio") {
    if (!replyMedia || (!["audio", "video"].includes(replyRole) && !replySoundMeta)) {
      if (replyMedia?.jobDir) safeRmDir(replyMedia.jobDir);
      await sock.sendMessage(
        jid,
        {
          text:
            "🔊 Reply pesan bot tadi dengan *Audio / Voice Note / Video* (atau *Stiker Bersuara*) untuk suaranya!\n" +
            "_Opsional tambah potongan detik di caption video/dokumen, mis. `0:10-0:18`, atau ketik `batal`._",
        },
        { quoted: msg }
      );
      return;
    }

    deleteReplySession(quotedId);
    if (d.timer) clearTimeout(d.timer);
    await react(sock, msg, "⏳");
    await sendPresence(sock, jid, "composing");

    try {
      let audioBufDirect = null;
      let audioSecondsHint = 0;
      let audioPath = replyMedia.filePath;
      if (replySoundMeta) {
        audioBufDirect = await downloadSoundStickerAudio(sock, replySoundMeta);
        audioSecondsHint = replySoundMeta.seconds || 3;
        audioPath = "";
      }

      const audioStart = step2Range.hasRange || step2Range.startOffset > 0 ? step2Range.startOffset : (d.audioStart || 0);
      const audioDur = step2Range.hasRange || trimmed.includes("dur") ? step2Range.audioDur : (d.audioDur || 10);

      await buildAndSendSoundStickerPair(sock, jid, msg, {
        visualPath: d.visualPath,
        visualStart: d.visualStart || 0,
        visualDur: d.visualDur || 6,
        audioPath,
        audioBufDirect,
        audioStart,
        audioDur,
        audioSecondsHint,
        packName,
        author,
        emoji: replySoundMeta?.emoji || "🎵",
      });
    } finally {
      cleanupMixSessionData(d);
      if (replyMedia?.jobDir) safeRmDir(replyMedia.jobDir);
    }
    return;
  }

  // d.need === "visual"
  if (!replyMedia || !["image", "sticker", "video"].includes(replyRole)) {
    if (replyMedia?.jobDir) safeRmDir(replyMedia.jobDir);
    await sock.sendMessage(
      jid,
      {
        text:
          "🎨 Reply pesan bot tadi dengan *Foto / Stiker / Video / GIF* untuk visual stikernya!\n" +
          "_Opsional tambah potongan detik video di caption, mis. `0:02-0:06 Pack | Author`, atau ketik `batal`._",
      },
      { quoted: msg }
    );
    return;
  }

  deleteReplySession(quotedId);
  if (d.timer) clearTimeout(d.timer);
  await react(sock, msg, "⏳");
  await sendPresence(sock, jid, "composing");

  try {
    const vStart = step2Range.hasRange || step2Range.startOffset > 0 ? step2Range.visualStart : 0;
    const vDur = step2Range.hasRange ? step2Range.visualDur : Math.min(6, d.audioDur || 6);

    await buildAndSendSoundStickerPair(sock, jid, msg, {
      visualPath: replyMedia.filePath,
      visualStart: vStart,
      visualDur: vDur,
      audioPath: d.audioPath,
      audioStart: d.audioStart || 0,
      audioDur: d.audioDur || 10,
      packName,
      author,
      emoji: "🎵",
    });
  } finally {
    cleanupMixSessionData(d);
    if (replyMedia?.jobDir) safeRmDir(replyMedia.jobDir);
  }
}

export async function handleStickerCommand(sock, msg, argsText, { forceAudio = false, senderNum = "" } = {}) {
  const jid = msg.key.remoteJid;
  const parsed = parseStickerArgs(argsText, { forceAudio });
  const {
    url,
    wantAudio,
    wantMix,
    hasRange,
    startOffset,
    endOffset,
    audioDur,
    visualStart,
    hasExplicitVisualRange,
    visualDur,
    packName,
    author,
  } = parsed;

  let selfMedia = null;
  let quotedMedia = null;
  let keepSelfDir = false;
  let keepQuotedDir = false;
  let workerDownloadDir = "";
  let stickerRes = null;
  let audioJobDir = "";

  try {
    if (wantAudio) {
      // Check BOTH self-attached media and quoted media (enables 1-step reply Audio + send Video/Foto!)
      selfMedia = await downloadTargetMedia(sock, msg, {
        allowSelf: true,
        allowQuoted: false,
        prefix: "stk_self",
      });
      quotedMedia = await downloadTargetMedia(sock, msg, {
        allowSelf: false,
        allowQuoted: true,
        prefix: "stk_quot",
      });
    } else {
      selfMedia = await downloadTargetMedia(sock, msg, {
        allowSelf: true,
        allowQuoted: true,
        prefix: "stk_in",
      });
    }

    const soundTarget = resolveSoundStickerTarget(msg, { allowSelf: true, allowQuoted: true });
    const selfRole = detectMediaRole(selfMedia);
    const quotedRole = detectMediaRole(quotedMedia);

    // =========================================================================
    // 1-STEP SEPARATE VISUAL + AUDIO COMBO (Reply Audio/Video + Send Foto/Video!)
    // =========================================================================
    if (wantAudio && selfMedia && quotedMedia) {
      let visualM = null;
      let audioM = null;
      if (["image", "sticker", "video"].includes(selfRole) && ["audio", "video"].includes(quotedRole)) {
        visualM = selfMedia;
        audioM = quotedMedia;
      } else if (selfRole === "audio" && ["image", "sticker", "video"].includes(quotedRole)) {
        visualM = quotedMedia;
        audioM = selfMedia;
      }

      if (visualM && audioM) {
        await react(sock, msg, "⏳");
        await sendPresence(sock, jid, "composing");
        const vStart = hasExplicitVisualRange ? visualStart : 0;
        const vDur = hasExplicitVisualRange ? visualDur : Math.min(6, audioDur);
        await buildAndSendSoundStickerPair(sock, jid, msg, {
          visualPath: visualM.filePath,
          visualStart: vStart,
          visualDur: vDur,
          audioPath: audioM.filePath,
          audioStart: startOffset,
          audioDur,
          packName,
          author,
        });
        return;
      }
    }

    // Pick single active media (self takes priority over quoted)
    const media = selfMedia || quotedMedia;
    const srcRole = media === selfMedia ? selfRole : quotedRole;
    let srcPath = media?.filePath || "";
    let srcKind = srcRole;

    if (!media && url) {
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
      srcKind = /\.(mp4|mov|mkv|webm|m4v)$/i.test(srcPath)
        ? "video"
        : /\.(mp3|ogg|opus|m4a|wav)$/i.test(srcPath)
          ? "audio"
          : "image";
    }

    if (!srcPath) {
      await sock.sendMessage(
        jid,
        {
          text:
            "🎨 *WhatsApp Sticker & Sound Sticker Maker*\n\n" +
            "*1. Stiker Biasa & Kang Stiker Bersuara:*\n" +
            "• Kirim/reply *foto, video, GIF, atau stiker* lalu ketik `/s [Pack | Author]` *(kang stiker bersuara otomatis jaga audionya! 🔊)*\n" +
            "• Potong video: `/s 0:05-0:10` atau `/s 3` (maks 6 dtk)\n\n" +
            "*2. Video → Stiker Bersuara (pilih detik bebas!):*\n" +
            "• `/sa` — Langsung dari video\n" +
            "• `/sa 0:05-0:12 [Pack | Author]` — Potong *dari detik 0:05 ke 0:12* (bisa juga `5-12` atau `5 ke 12`, audio maks 20 dtk, visual maks 6 dtk)\n\n" +
            "*3. Gabung Visual + Audio Terpisah (Foto/Stiker/Video + VN/Audio/Video lain!):*\n" +
            "• *Cara 1 (Instan):* Reply *Audio/VN/Video suara*, lalu kirim *Foto/Video* pakai caption `/sa [0:10-0:18] [Pack | Author]`\n" +
            "• *Cara 2 (2 Langkah):* Reply *Audio/VN* dengan `/sa [0:10-0:18]`, lalu reply pesan bot pakai *Foto/Stiker/Video*!\n" +
            "  *(Atau mulai dari Foto/Stiker pakai `/sa`, atau Video pakai `/sa mix`, lalu reply pesan bot pakai Audio/VN/Video!)*\n" +
            "• Opsional potong visual terpisah saat gabung 2 video: `v=0:02-0:06`",
        },
        { quoted: msg }
      );
      return;
    }

    // =========================================================================
    // 2-STEP SEPARATE VISUAL + AUDIO MIX SESSIONS
    // =========================================================================
    if (wantAudio && media) {
      // 2a. Started with Audio / VN -> save audio, wait for Visual reply!
      if (srcKind === "audio") {
        if (media === selfMedia) keepSelfDir = true;
        else keepQuotedDir = true;

        const rangeLabel = hasRange
          ? ` (\`${formatSecMMSS(startOffset)}–${formatSecMMSS(endOffset)}\`, ${Math.round(audioDur)} dtk)`
          : startOffset > 0
            ? ` (mulai \`${formatSecMMSS(startOffset)}\`, maks ${Math.round(audioDur)} dtk)`
            : ` (maks ${Math.round(audioDur)} dtk)`;

        const promptMsg = await sock.sendMessage(
          jid,
          {
            text:
              `🔊 *Audio tersimpan!*${rangeLabel}\n\n` +
              `Sekarang *reply pesan ini* dengan *Foto / Stiker / Video / GIF* yang mau dijadikan visual stikernya!\n` +
              `• Opsional di caption video: \`0:02-0:06\` (potong video) atau \`Nama Pack | Author\`\n` +
              `• Batalkan: reply \`batal\``,
          },
          { quoted: msg }
        );
        if (promptMsg?.key?.id) {
          const dataObj = {
            need: "visual",
            audioPath: media.filePath,
            audioJobDir: media.jobDir,
            audioStart: startOffset,
            audioDur,
            hasRange,
            packName,
            author,
            timer: null,
          };
          dataObj.timer = setTimeout(() => {
            deleteReplySession(promptMsg.key.id);
            cleanupMixSessionData(dataObj);
          }, SOUND_MIX_TTL_MS);
          dataObj.timer.unref?.();
          setReplySession(promptMsg.key.id, {
            type: "sound_sticker_mix",
            chatJid: jid,
            ownerNum: senderNum,
            data: dataObj,
          });
        } else {
          safeRmDir(media.jobDir);
        }
        return;
      }

      // 2b. Started with Photo / Static Sticker (non-sound) OR Video with `mix` flag -> save visual, wait for Audio reply!
      const startVisualMix =
        srcKind === "image" ||
        (srcKind === "sticker" && (!soundTarget || wantMix)) ||
        (srcKind === "video" && wantMix);

      if (startVisualMix) {
        if (media === selfMedia) keepSelfDir = true;
        else keepQuotedDir = true;

        const vKindLabel = srcKind === "video" ? "Video" : srcKind === "sticker" ? "Stiker" : "Foto";
        const vTrimNote =
          srcKind === "video" && (hasRange || hasExplicitVisualRange || startOffset > 0)
            ? ` (visual \`${formatSecMMSS(visualStart)}–${formatSecMMSS(visualStart + visualDur)}\`)`
            : "";

        const promptMsg = await sock.sendMessage(
          jid,
          {
            text:
              `🎨 *Visual (${vKindLabel}) tersimpan!*${vTrimNote}\n\n` +
              `Sekarang *reply pesan ini* dengan *Audio / Voice Note / Video* (atau *Stiker Bersuara*) untuk suaranya!\n` +
              `• Opsional di caption video/dokumen: \`0:10-0:18\` (pilih detik audio) atau \`Pack | Author\`\n` +
              `• Batalkan: reply \`batal\``,
          },
          { quoted: msg }
        );
        if (promptMsg?.key?.id) {
          const dataObj = {
            need: "audio",
            visualPath: media.filePath,
            visualKind: srcKind,
            visualJobDir: media.jobDir,
            visualStart: srcKind === "video" ? visualStart : 0,
            visualDur: srcKind === "video" ? visualDur : 6,
            audioStart: srcKind === "video" ? 0 : startOffset,
            audioDur,
            packName,
            author,
            timer: null,
          };
          dataObj.timer = setTimeout(() => {
            deleteReplySession(promptMsg.key.id);
            cleanupMixSessionData(dataObj);
          }, SOUND_MIX_TTL_MS);
          dataObj.timer.unref?.();
          setReplySession(promptMsg.key.id, {
            type: "sound_sticker_mix",
            chatJid: jid,
            ownerNum: senderNum,
            data: dataObj,
          });
        } else {
          safeRmDir(media.jobDir);
        }
        return;
      }
    }

    await react(sock, msg, "⏳");
    await sendPresence(sock, jid, "composing");

    stickerRes = await worker.stickerMake({
      filePath: srcPath,
      mode: "sticker",
      packName,
      author,
      startOffset: srcKind === "video" ? visualStart : startOffset,
      maxDuration: srcKind === "video" ? visualDur : 6,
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

    // Case A: Re-packing / kanging an existing WhatsApp Sound Sticker -> preserve embedded audio!
    if (srcKind === "sticker" && soundTarget) {
      const origAudioBuf = await downloadSoundStickerAudio(sock, soundTarget);
      if (origAudioBuf && origAudioBuf.length) {
        await sendSoundSticker(sock, jid, stickerRes.file_path, origAudioBuf, {
          quoted: msg,
          emoji: soundTarget.emoji || "🎵",
          seconds: soundTarget.seconds || 3,
        });
        await react(sock, msg, "✅");
        return;
      }
    }

    // Case B: Single Video -> Native WhatsApp Sound Sticker (/sa [0:05-0:12])
    const isVideoSrc = srcKind === "video" || /\.(mp4|mov|mkv|webm|m4v|avi)$/i.test(srcPath);
    if (wantAudio && isVideoSrc) {
      audioJobDir = makeTempJobDir("stk_snd");
      const outOgg = path.join(audioJobDir, "sound.ogg");
      const oggRes = await extractSoundStickerOgg(srcPath, outOgg, {
        startOffset,
        maxSec: audioDur,
      });
      if (oggRes && oggRes.oggBuf?.length) {
        await sendSoundSticker(sock, jid, stickerRes.file_path, oggRes.oggBuf, {
          quoted: msg,
          emoji: "🎵",
          seconds: oggRes.seconds,
        });
        await react(sock, msg, "✅");
        return;
      }
      // Silent video/GIF -> offer 2-step audio attach immediately!
      if (media) {
        if (media === selfMedia) keepSelfDir = true;
        else keepQuotedDir = true;
        const promptMsg = await sock.sendMessage(
          jid,
          {
            text:
              "🔇 Video/GIF ini nggak ada suaranya — tapi visualnya udah disimpan!\n" +
              "👉 *Reply pesan ini* dengan *Audio / VN / Video* lain buat pasang suaranya (atau ketik `batal`).",
          },
          { quoted: msg }
        );
        if (promptMsg?.key?.id) {
          const dataObj = {
            need: "audio",
            visualPath: media.filePath,
            visualKind: "video",
            visualJobDir: media.jobDir,
            visualStart,
            visualDur,
            audioStart: 0,
            audioDur,
            packName,
            author,
            timer: null,
          };
          dataObj.timer = setTimeout(() => {
            deleteReplySession(promptMsg.key.id);
            cleanupMixSessionData(dataObj);
          }, SOUND_MIX_TTL_MS);
          dataObj.timer.unref?.();
          setReplySession(promptMsg.key.id, {
            type: "sound_sticker_mix",
            chatJid: jid,
            ownerNum: senderNum,
            data: dataObj,
          });
          await react(sock, msg, "🔊");
          return;
        }
      }
      await sendMediaFile(sock, jid, stickerRes.file_path, { quoted: msg, asSticker: true });
      await sock.sendMessage(
        jid,
        { text: "ℹ️ Video/GIF ini tidak memiliki trek suara, jadi dikirim sebagai stiker animasi biasa." },
        { quoted: msg }
      );
      await react(sock, msg, "✅");
      return;
    }

    await sendMediaFile(sock, jid, stickerRes.file_path, { quoted: msg, asSticker: true });
    await react(sock, msg, "✅");
  } finally {
    if (selfMedia?.jobDir && !keepSelfDir) safeRmDir(selfMedia.jobDir);
    if (quotedMedia?.jobDir && !keepQuotedDir) safeRmDir(quotedMedia.jobDir);
    if (audioJobDir) safeRmDir(audioJobDir);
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
