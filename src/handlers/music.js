import fs from "fs";
import { worker } from "../workerClient.js";
import { formatDuration } from "../config.js";
import { setReplySession, deleteReplySession } from "../store.js";
import {
  react,
  sendPresence,
  downloadTargetMedia,
  sendMediaFile,
  safeRmDir,
} from "../mediaSender.js";
import { presentSpotifyCollection } from "./downloader.js";

async function executeMusicDownload(sock, msg, query, platform, format, senderNum) {
  const jid = msg.key.remoteJid;
  await react(sock, msg, "⏳");
  await sendPresence(sock, jid, "composing");

  const res = await worker.music(query, platform, format);
  try {
    if (!res.success) {
      await react(sock, msg, "❌");
      await sock.sendMessage(
        jid,
        { text: `❌ *Musik Gagal*\n${res.error || "Lagu tidak ditemukan."}` },
        { quoted: msg }
      );
      return;
    }

    if (res.kind === "collection") {
      await react(sock, msg, "🎧");
      await presentSpotifyCollection(sock, msg, res.data, senderNum);
      return;
    }

    const d = res.data || {};
    const files = (d.files || []).filter((f) => f && fs.existsSync(f));
    if (!files.length) {
      await react(sock, msg, "❌");
      await sock.sendMessage(jid, { text: "❌ File audio tidak ditemukan." }, { quoted: msg });
      return;
    }

    const cap =
      `🎵 *${d.title || query}*\n` +
      `👤 ${d.artist || res.source || "Music"}\n` +
      `🎧 Sumber: *${res.source || platform.toUpperCase()}*` +
      (format === "flac" ? " (FLAC Lossless)" : " (320kbps MP3)") +
      (d.duration ? `  •  ⏱️ ${formatDuration(d.duration)}` : "");

    await sendMediaFile(sock, jid, files[0], {
      quoted: msg,
      caption: cap,
      forceDoc: format === "flac",
    });
    await react(sock, msg, "✅");
  } finally {
    if (res.job_dir) await worker.cleanup([res.job_dir]);
  }
}

export async function handleMusicCommand(sock, msg, argsText, senderNum) {
  const jid = msg.key.remoteJid;
  const query = argsText.trim();

  // 1. If no query, check if replying to audio/video/VN -> SHAZAM!
  if (!query) {
    const media = await downloadTargetMedia(sock, msg, { allowSelf: true, allowQuoted: true, prefix: "shz" });
    if (!media || !["audio", "video", "document"].includes(media.kind)) {
      if (media?.jobDir) safeRmDir(media.jobDir);
      await sock.sendMessage(
        jid,
        {
          text:
            "🎵 *Music & Shazam Engine*\n\n" +
            "• `/msc <judul lagu>` — Cari & pilih platform (Spotify / SoundCloud / YouTube MP3 / FLAC)\n" +
            "• `/msc <link Spotify/YouTube/SoundCloud>` — Download langsung\n" +
            "• Reply audio/video/VN lalu ketik `/msc` — Deteksi judul lagu pakai *Shazam*!",
        },
        { quoted: msg }
      );
      return;
    }

    await react(sock, msg, "🔎");
    try {
      const shz = await worker.shazam(media.filePath);
      if (!shz.success) {
        await react(sock, msg, "❌");
        await sock.sendMessage(
          jid,
          { text: `❌ ${shz.error || "Shazam tidak berhasil mengenali lagu ini."}` },
          { quoted: msg }
        );
        return;
      }
      const d = shz.data;
      await react(sock, msg, "🎵");
      const menuText =
        `✨ *Shazam Terdeteksi!*\n\n` +
        `🎵 *${d.title}*\n` +
        `👤 ${d.artist}\n\n` +
        `💡 *Reply pesan ini* untuk langsung unduh:\n` +
        `*1.* 🟢 Spotify (320k MP3)\n` +
        `*2.* 🟠 SoundCloud\n` +
        `*3.* 🔴 YouTube (Pilih 10 Lagu • MP3)\n` +
        `*4.* 💿 YouTube (Pilih 10 Lagu • FLAC Lossless)\n` +
        `*0.* ❌ Batal`;
      const sent = await sock.sendMessage(jid, { text: menuText }, { quoted: msg });
      if (sent?.key?.id) {
        setReplySession(sent.key.id, {
          type: "music_choice",
          chatJid: jid,
          ownerNum: senderNum,
          data: { query: d.query },
        });
      }
    } finally {
      safeRmDir(media.jobDir);
    }
    return;
  }

  // 2. Direct Spotify / SoundCloud / YouTube URL -> download immediately!
  const low = query.toLowerCase();
  if (
    low.includes("spotify.com") ||
    low.includes("spotify.link") ||
    low.includes("spoti.fi") ||
    low.includes("soundcloud.com") ||
    low.includes("snd.sc") ||
    low.includes("youtube.com") ||
    low.includes("youtu.be")
  ) {
    const fmt = /\bflac\b/i.test(query) ? "flac" : "mp3";
    const cleanUrl = query.replace(/\bflac\b/gi, "").trim();
    await executeMusicDownload(sock, msg, cleanUrl, "spotify", fmt, senderNum);
    return;
  }

  // 3. Text query -> interactive numbered platform picker
  const menuText =
    `🎧 *Cari Lagu:* _${query}_\n\n` +
    `💡 *Reply pesan ini* dengan nomor pilihan:\n` +
    `*1.* 🟢 Spotify (320k MP3)\n` +
    `*2.* 🟠 SoundCloud\n` +
    `*3.* 🔴 YouTube (Pilih 10 Lagu • MP3)\n` +
    `*4.* 💿 YouTube (Pilih 10 Lagu • FLAC Lossless)\n` +
    `*0.* ❌ Batal`;
  const sent = await sock.sendMessage(jid, { text: menuText }, { quoted: msg });
  if (sent?.key?.id) {
    setReplySession(sent.key.id, {
      type: "music_choice",
      chatJid: jid,
      ownerNum: senderNum,
      data: { query },
    });
  }
}

async function searchAndPresentYouTubeList(sock, msg, query, format, senderNum) {
  const jid = msg.key.remoteJid;
  await react(sock, msg, "🔎");
  await sendPresence(sock, jid, "composing");

  const res = await worker.ytSearch(query, 10);
  if (!res.success || !(res.data?.results || []).length) {
    await react(sock, msg, "❌");
    await sock.sendMessage(
      jid,
      { text: `❌ *Pencarian YouTube Gagal*\n${res.error || `Lagu _${query}_ tidak ditemukan.`}` },
      { quoted: msg }
    );
    return;
  }

  const results = res.data.results.slice(0, 10);
  const fmtLabel = format === "flac" ? "FLAC Lossless" : "MP3 (320kbps)";
  const lines = [
    `🔴 *Hasil Pencarian YouTube:* _${query}_`,
    `🎧 Format: *${fmtLabel}*`,
    "",
  ];
  results.forEach((item, i) => {
    const title = String(item.title || "Untitled").replace(/\*/g, "").slice(0, 80);
    const uploader = String(item.uploader || "YouTube").replace(/\*/g, "").slice(0, 45);
    const dur = item.duration || "??:??";
    lines.push(`*${i + 1}.* ${title}`);
    lines.push(`   👤 ${uploader}  •  ⏱️ ${dur}`);
  });
  lines.push(
    "",
    `💡 *Reply pesan ini* dengan angka *1–${results.length}* untuk mengunduh`,
    `_(Opsional: tambah \`mp3\` / \`flac\` mis. \`2 flac\`, atau \`0\` untuk batal)_`
  );

  await react(sock, msg, "🎵");
  const sent = await sock.sendMessage(jid, { text: lines.join("\n") }, { quoted: msg });
  if (sent?.key?.id) {
    setReplySession(sent.key.id, {
      type: "yt_search_pick",
      chatJid: jid,
      ownerNum: senderNum,
      data: { query, format, results },
    });
  }
}

export async function handleMusicChoiceReply(sock, msg, text, session, quotedId, senderNum) {
  const jid = msg.key.remoteJid;
  const choice = text.trim().toLowerCase();

  if (["0", "cancel", "batal"].includes(choice)) {
    deleteReplySession(quotedId);
    await sock.sendMessage(jid, { text: "❌ Pencarian musik dibatalkan." }, { quoted: msg });
    return true;
  }

  const map = {
    "1": { platform: "spotify", format: "mp3" },
    spotify: { platform: "spotify", format: "mp3" },
    "2": { platform: "soundcloud", format: "mp3" },
    soundcloud: { platform: "soundcloud", format: "mp3" },
    sc: { platform: "soundcloud", format: "mp3" },
    "3": { platform: "youtube", format: "mp3" },
    youtube: { platform: "youtube", format: "mp3" },
    yt: { platform: "youtube", format: "mp3" },
    "4": { platform: "youtube", format: "flac" },
    flac: { platform: "youtube", format: "flac" },
  };

  const picked = map[choice];
  if (!picked) {
    await sock.sendMessage(
      jid,
      { text: "⚠️ Balas dengan angka `1`, `2`, `3`, `4`, atau `0` untuk batal." },
      { quoted: msg }
    );
    return true;
  }

  deleteReplySession(quotedId);
  if (picked.platform === "youtube") {
    await searchAndPresentYouTubeList(sock, msg, session.data.query, picked.format, senderNum);
    return true;
  }

  await executeMusicDownload(sock, msg, session.data.query, picked.platform, picked.format, senderNum);
  return true;
}

export async function handleYouTubeSearchPickReply(sock, msg, text, session, quotedId, senderNum) {
  const jid = msg.key.remoteJid;
  const raw = text.trim().toLowerCase();

  if (["0", "cancel", "batal", "stop"].includes(raw)) {
    deleteReplySession(quotedId);
    await sock.sendMessage(jid, { text: "❌ Pencarian YouTube dibatalkan." }, { quoted: msg });
    return true;
  }

  const results = session.data?.results || [];
  let chosenFormat = session.data?.format || "mp3";
  if (/\bflac\b/i.test(raw)) chosenFormat = "flac";
  else if (/\bmp3\b/i.test(raw)) chosenFormat = "mp3";

  const numMatch = raw.match(/\b(\d{1,2})\b/);
  const idx = numMatch ? parseInt(numMatch[1], 10) : NaN;
  if (!Number.isInteger(idx) || idx < 1 || idx > results.length) {
    await sock.sendMessage(
      jid,
      {
        text: `⚠️ Balas dengan angka *1–${results.length}* (mis. \`1\` atau \`2 flac\`), atau \`0\` untuk batal.`,
      },
      { quoted: msg }
    );
    return true;
  }

  const picked = results[idx - 1];
  const targetUrl = picked.url || `https://www.youtube.com/watch?v=${picked.id}`;
  await executeMusicDownload(sock, msg, targetUrl, "youtube", chosenFormat, senderNum);
  return true;
}
