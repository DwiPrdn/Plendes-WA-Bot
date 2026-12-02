import fs from "fs";
import path from "path";
import { worker } from "../workerClient.js";
import {
  formatBytes,
  formatDuration,
  parseRangeSelection,
  extractSupportedUrls,
} from "../config.js";
import {
  getChatSettings,
  updateChatSettings,
  setReplySession,
  deleteReplySession,
} from "../store.js";
import { react, sendPresence, sendMediaFile } from "../mediaSender.js";

const YT_RES_RE = /\b(4k|2160p?|1440p?|1080p?|720p?|480p?|360p?|240p?|144p?)\b/i;

function parseRequestedResolution(text) {
  const m = String(text || "").match(YT_RES_RE);
  if (!m) return "1080";
  const raw = m[1].toLowerCase().replace("p", "");
  if (raw === "4k") return "2160";
  return raw;
}

const PLATFORM_LABELS = {
  tiktok: "TikTok",
  instagram: "Instagram",
  youtube: "YouTube",
  twitter: "X / Twitter",
  threads: "Threads",
  reddit: "Reddit",
  pinterest: "Pinterest",
  bluesky: "Bluesky",
  facebook: "Facebook",
  capcut: "CapCut",
  soundcloud: "SoundCloud",
  spotify: "Spotify",
  pixiv: "Pixiv",
};

function buildSpotifyPageText(coll, page = 0, perPage = 15) {
  const tracks = coll.tracks || [];
  const total = tracks.length;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const curPage = Math.max(0, Math.min(page, totalPages - 1));
  const start = curPage * perPage;
  const slice = tracks.slice(start, start + perPage);

  const kindLabel = coll.kind === "album" ? "Album" : "Playlist";
  const lines = [
    `🎧 *Spotify ${kindLabel}*`,
    `📀 *${coll.name || "Spotify Collection"}*`,
    `👤 ${coll.owner || "Spotify"}  •  ${total} lagu`,
    `📄 Halaman *${curPage + 1}/${totalPages}*`,
    "",
  ];
  slice.forEach((tr, i) => {
    const idx = start + i + 1;
    const dur = tr.duration_ms ? ` (${formatDuration(tr.duration_ms / 1000)})` : "";
    lines.push(`*${idx}.* ${tr.artist || "Unknown"} — ${tr.title || "Track"}${dur}`);
  });
  lines.push(
    "",
    "💡 *Reply pesan ini* dengan pilihan lagu:",
    "• Contoh: `1` (langsung MP3 320k)",
    "• Contoh: `1-5` atau `1, 3, 7` atau `1 and 4` (ZIP 320k)",
    "• Ketik `all` untuk unduh semua",
    totalPages > 1 ? "• Ketik `next` / `prev` untuk ganti halaman, atau `cancel`" : "• Ketik `cancel` untuk batal"
  );
  return { text: lines.join("\n"), curPage, totalPages };
}

export async function presentSpotifyCollection(sock, msg, coll, senderNum) {
  const jid = msg.key.remoteJid;
  const { text, curPage } = buildSpotifyPageText(coll, 0);
  const sent = await sock.sendMessage(jid, { text }, { quoted: msg });
  if (sent?.key?.id) {
    setReplySession(sent.key.id, {
      type: "spotify_collection",
      chatJid: jid,
      ownerNum: senderNum,
      data: { collection: coll, page: curPage },
    });
  }
}

export async function handleSpotifyCollectionReply(sock, msg, text, session, quotedId) {
  const jid = msg.key.remoteJid;
  const clean = text.trim().toLowerCase();
  const coll = session.data.collection;
  const tracks = coll.tracks || [];
  const totalPages = Math.max(1, Math.ceil(tracks.length / 15));

  if (["cancel", "batal", "stop", "0"].includes(clean)) {
    deleteReplySession(quotedId);
    await sock.sendMessage(jid, { text: "❌ Unduhan Spotify dibatalkan." }, { quoted: msg });
    return true;
  }

  if (["next", "lanjut", "n"].includes(clean) && totalPages > 1) {
    const nextPage = (session.data.page + 1) % totalPages;
    const { text: pageText } = buildSpotifyPageText(coll, nextPage);
    deleteReplySession(quotedId);
    const sent = await sock.sendMessage(jid, { text: pageText }, { quoted: msg });
    if (sent?.key?.id) {
      setReplySession(sent.key.id, {
        ...session,
        data: { collection: coll, page: nextPage },
      });
    }
    return true;
  }

  if (["prev", "balik", "p"].includes(clean) && totalPages > 1) {
    const prevPage = (session.data.page - 1 + totalPages) % totalPages;
    const { text: pageText } = buildSpotifyPageText(coll, prevPage);
    deleteReplySession(quotedId);
    const sent = await sock.sendMessage(jid, { text: pageText }, { quoted: msg });
    if (sent?.key?.id) {
      setReplySession(sent.key.id, {
        ...session,
        data: { collection: coll, page: prevPage },
      });
    }
    return true;
  }

  const indices = parseRangeSelection(text, tracks.length);
  if (!indices.length) {
    await sock.sendMessage(
      jid,
      { text: "⚠️ Format pilihan nggak valid. Contoh: `1`, `1-5`, `1, 3, 7`, atau `all`." },
      { quoted: msg }
    );
    return true;
  }

  deleteReplySession(quotedId);
  await react(sock, msg, "⏳");
  const statusMsg = await sock.sendMessage(
    jid,
    {
      text:
        indices.length === 1
          ? `🎵 Mengunduh *${tracks[indices[0]].artist} — ${tracks[indices[0]].title}* (320k MP3)...`
          : `📦 Mengunduh *${indices.length} lagu* dari *${coll.name}* (320k MP3 ZIP)...`,
    },
    { quoted: msg }
  );

  const res = await worker.spotifyCollectionDownload(coll, indices);
  try {
    if (!res.success) {
      await react(sock, msg, "❌");
      await sock.sendMessage(jid, { text: `❌ ${res.error || "Gagal mengunduh lagu."}` }, { quoted: msg });
      return true;
    }

    const d = res.data || {};
    const files = d.files || [];
    if (!files.length || !fs.existsSync(files[0])) {
      await react(sock, msg, "❌");
      await sock.sendMessage(jid, { text: "❌ File hasil unduhan tidak ditemukan." }, { quoted: msg });
      return true;
    }

    if (res.mode === "single") {
      const cap = `🎵 *${d.title}*\n👤 ${d.artist}\n⏱️ ${formatDuration(d.duration)}  •  320kbps MP3 (${d.elapsed}s)`;
      await sendMediaFile(sock, jid, files[0], { quoted: msg, caption: cap });
    } else {
      const cap =
        `📦 *${d.name}*\n` +
        `👤 ${d.owner}\n` +
        `✅ Berhasil: *${d.ok_count}/${d.total}* lagu` +
        (d.fail_count ? ` (⚠️ gagal: ${d.fail_count})` : "") +
        `\n💾 Ukuran: ${formatBytes(d.size_bytes)}  •  ⏱️ ${d.elapsed}s`;
      await sendMediaFile(sock, jid, files[0], {
        quoted: msg,
        caption: cap,
        forceDoc: true,
        fileName: path.basename(files[0]),
      });
    }
    await react(sock, msg, "✅");
  } finally {
    if (res.job_dir) await worker.cleanup([res.job_dir]);
  }
  return true;
}

function formatHtmlForWhatsApp(raw) {
  if (!raw) return "";
  let s = String(raw);
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/?(?:b|strong)\b[^>]*>/gi, "*");
  s = s.replace(/<\/?(?:i|em)\b[^>]*>/gi, "_");
  s = s.replace(/<\/?code\b[^>]*>/gi, "`");
  s = s.replace(/<\/?(?:s|del|strike)\b[^>]*>/gi, "~");
  s = s.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner) =>
    inner
      .trim()
      .split("\n")
      .map((ln) => (ln.trim() ? `> ${ln.trim()}` : ""))
      .join("\n")
  );
  s = s.replace(/<[^>]+>/g, "");
  s = s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&nbsp;/g, " ");
  return s.replace(/\n{3,}/g, "\n\n").trim();
}

export async function handleDownloadUrl(sock, msg, url, rawText, senderNum, { silentFail = false } = {}) {
  const jid = msg.key.remoteJid;
  const resolution = parseRequestedResolution(rawText);
  const settings = getChatSettings(jid);
  const forceDoc = settings.vidset === "doc";

  await react(sock, msg, "⏳");
  await sendPresence(sock, jid, "composing");

  const res = await worker.download(url, resolution);
  try {
    if (!res.success) {
      await react(sock, msg, "❌");
      if (!silentFail) {
        await sock.sendMessage(
          jid,
          { text: `❌ *Gagal Download*\n${res.error || "Tautan tidak bisa diunduh saat ini."}` },
          { quoted: msg }
        );
      }
      return;
    }

    if (res.platform === "spotify" && res.kind === "collection") {
      await react(sock, msg, "🎧");
      await presentSpotifyCollection(sock, msg, res.data, senderNum);
      return;
    }

    const d = res.data || {};
    const files = (d.files || []).filter((f) => f && fs.existsSync(f));
    if (!files.length) {
      await react(sock, msg, "❌");
      if (!silentFail) {
        await sock.sendMessage(jid, { text: "❌ Media tidak ditemukan pada tautan tersebut." }, { quoted: msg });
      }
      return;
    }

    const platLabel = PLATFORM_LABELS[res.platform] || res.platform || "Media";
    const metaLines = [`📥 *${platLabel}*`];
    const cleanTitle = d.title ? formatHtmlForWhatsApp(d.title).slice(0, 120) : "";
    const cleanUser = d.username && d.username !== res.platform ? formatHtmlForWhatsApp(d.username) : "";
    if (cleanTitle) metaLines.push(`🎬 *${cleanTitle}*`);
    if (cleanUser) metaLines.push(`👤 ${cleanUser}`);
    if (d.artist && d.artist !== d.username) metaLines.push(`👤 ${formatHtmlForWhatsApp(d.artist)}`);
    if (d.resolution) metaLines.push(`🎞️ ${d.resolution}`);
    if (d.duration) metaLines.push(`⏱️ ${formatDuration(d.duration)}`);
    if (d.caption && d.caption !== d.title) {
      let cleanCap = formatHtmlForWhatsApp(d.caption);
      // Avoid repeating title/author header lines already emitted above (e.g. Pixiv scraper)
      if (cleanTitle || cleanUser) {
        const capLines = cleanCap.split("\n");
        while (capLines.length) {
          const head = capLines[0].trim();
          const headPlain = head.replace(/^[*_~`✨👤🎬\s]+|[*_~`\s]+$/g, "");
          if (!head || (cleanTitle && headPlain === cleanTitle) || (cleanUser && headPlain === cleanUser)) {
            capLines.shift();
          } else {
            break;
          }
        }
        cleanCap = capLines.join("\n").trim();
      }
      if (cleanCap) {
        const shortCap = cleanCap.slice(0, 400);
        metaLines.push("", shortCap + (cleanCap.length > 400 ? "..." : ""));
      }
    }
    const caption = metaLines.join("\n");

    const maxFiles = Math.min(files.length, 15);
    for (let i = 0; i < maxFiles; i++) {
      const fp = files[i];
      const itemCaption = i === 0 ? caption : files.length > 1 ? `(${i + 1}/${maxFiles})` : "";
      await sendMediaFile(sock, jid, fp, {
        quoted: i === 0 ? msg : undefined,
        caption: itemCaption,
        forceDoc,
      });
      if (i + 1 < maxFiles) {
        await new Promise((r) => setTimeout(r, 450));
      }
    }

    if (files.length > maxFiles) {
      await sock.sendMessage(
        jid,
        { text: `ℹ️ Total ${files.length} media, dikirim ${maxFiles} pertama agar anti-spam.` },
        { quoted: msg }
      );
    }

    await react(sock, msg, "✅");
  } finally {
    if (res.job_dir) await worker.cleanup([res.job_dir]);
  }
}

export async function handleDownloadCommand(sock, msg, argsText, senderNum) {
  const jid = msg.key.remoteJid;
  const urls = extractSupportedUrls(argsText);
  if (!urls.length) {
    await sock.sendMessage(
      jid,
      {
        text:
          "📥 *Auto-Downloader (13 Platform)*\n\n" +
          "Cukup kirim link langsung di chat, atau ketik `/dl <link> [resolusi]`!\n\n" +
          "*Platform didukung:*\n" +
          "TikTok • Instagram • YouTube/Shorts • Spotify • X/Twitter • Threads • Reddit • Pinterest • Bluesky • Facebook • CapCut • SoundCloud • Pixiv\n\n" +
          "*Tips YouTube:* tambah `720p`, `1080p`, `1440p`, atau `4k` di samping link.\n" +
          "*Format Video:* pakai `/vidset video` atau `/vidset doc`.",
      },
      { quoted: msg }
    );
    return;
  }
  await handleDownloadUrl(sock, msg, urls[0], argsText, senderNum);
}

export async function handleVidsetCommand(sock, msg, argsText) {
  const jid = msg.key.remoteJid;
  const mode = argsText.trim().toLowerCase();
  if (!["video", "doc", "document"].includes(mode)) {
    const cur = getChatSettings(jid).vidset || "video";
    await sock.sendMessage(
      jid,
      {
        text:
          `⚙️ *Pengaturan Format Video*\n` +
          `Mode saat ini: *${cur.toUpperCase()}*\n\n` +
          `• \`/vidset video\` — Kirim sebagai video biasa (otomatis dokumen jika >60 MB)\n` +
          `• \`/vidset doc\` — Selalu kirim sebagai dokumen HD tanpa kompresi WA`,
      },
      { quoted: msg }
    );
    return;
  }
  const normalized = mode === "video" ? "video" : "doc";
  updateChatSettings(jid, { vidset: normalized });
  await sock.sendMessage(
    jid,
    {
      text:
        normalized === "doc"
          ? "✅ Mode video diubah ke *DOKUMEN* (anti kompresi WA)."
          : "✅ Mode video diubah ke *VIDEO* (stream normal WA, otomatis dokumen jika >60 MB).",
    },
    { quoted: msg }
  );
}
