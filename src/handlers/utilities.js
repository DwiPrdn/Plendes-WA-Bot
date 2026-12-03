import fs from "fs";
import { worker } from "../workerClient.js";
import {
  BOT_NAME,
  BOT_AUTHOR,
  formatBytes,
  extractFirstUrl,
  jidToNumber,
} from "../config.js";
import {
  countKnownChats,
  getAllPrayers,
  getPrayerConfig,
  setPrayerConfig,
  savePrayers,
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

// =========================================================================
// --- MIRROR (GOFILE) ---
// =========================================================================

export async function handleMirrorCommand(sock, msg, argsText) {
  const jid = msg.key.remoteJid;
  const url = extractFirstUrl(argsText);
  let media = null;

  if (!url) {
    media = await downloadTargetMedia(sock, msg, { allowSelf: true, allowQuoted: true, prefix: "mir" });
    if (!media) {
      await sock.sendMessage(
        jid,
        {
          text:
            "☁️ *Gofile Cloud Mirror*\n\n" +
            "• `/mirror <link direct / GDrive / Mediafire / Pixeldrain / dll>`\n" +
            "• Atau reply file/video/dokumen lalu ketik `/mirror` untuk upload ke Gofile.io!",
        },
        { quoted: msg }
      );
      return;
    }
  }

  await react(sock, msg, "☁️");
  await sock.sendMessage(
    jid,
    { text: url ? "⏳ Sedang mengunduh tautan & mengunggah ke Gofile.io..." : "⏳ Sedang mengunggah file ke Gofile.io..." },
    { quoted: msg }
  );

  try {
    const res = await worker.mirror({
      url: url || "",
      filePath: media?.filePath || "",
    });
    if (!res.success) {
      await react(sock, msg, "❌");
      await sock.sendMessage(
        jid,
        { text: `❌ *Mirror Gagal*\n${res.error || "Gagal upload ke Gofile."}` },
        { quoted: msg }
      );
      return;
    }
    const d = res.data;
    await react(sock, msg, "✅");
    await sock.sendMessage(
      jid,
      {
        text:
          `✅ *Gofile Mirror Selesai!*\n\n` +
          `📄 *File:* ${d.filename}\n` +
          `💾 *Ukuran:* ${formatBytes(d.size_bytes)}\n` +
          `🔗 *Link:* ${d.download_page}`,
      },
      { quoted: msg }
    );
  } finally {
    if (media?.jobDir) safeRmDir(media.jobDir);
  }
}

// =========================================================================
// --- RACING (F1 & MOTOGP BROADCAST CARDS) ---
// =========================================================================

const RACING_MAP = {
  "1": "f1_drivers",
  "2": "f1_constructors",
  "3": "f1_race",
  "4": "f1_qualifying",
  "5": "f1_sprint",
  "6": "f1_practice",
  "7": "motogp_riders",
  "8": "motogp_race",
  "9": "motogp_sprint",
  "10": "motogp_qualifying",
  "11": "motogp_practice",
};

async function sendRacingCard(sock, msg, key) {
  const jid = msg.key.remoteJid;
  await react(sock, msg, "🏎️");
  await sendPresence(sock, jid, "composing");

  const res = await worker.racing(key);
  try {
    if (!res.success || !res.file_path || !fs.existsSync(res.file_path)) {
      await react(sock, msg, "❌");
      await sock.sendMessage(
        jid,
        { text: `❌ ${res.error || "Data balapan tidak tersedia saat ini."}` },
        { quoted: msg }
      );
      return;
    }
    const cap = `🏁 *${res.title}*` + (res.subtitle ? `\n_${res.subtitle}_` : "");
    await sendMediaFile(sock, jid, res.file_path, { quoted: msg, caption: cap });
    await react(sock, msg, "✅");
  } finally {
    if (res.job_dir) await worker.cleanup([res.job_dir]);
  }
}

export async function handleF1Command(sock, msg, argsText) {
  const sub = argsText.trim().toLowerCase();
  let key = "f1_drivers";
  if (["constructors", "constructor", "team", "teams", "tim"].includes(sub)) key = "f1_constructors";
  else if (["race", "last", "hasil", "gp"].includes(sub)) key = "f1_race";
  else if (["quali", "qualifying", "q", "kualifikasi"].includes(sub)) key = "f1_qualifying";
  else if (["sprint", "spr"].includes(sub)) key = "f1_sprint";
  else if (["fp", "practice", "latihan"].includes(sub)) key = "f1_practice";
  await sendRacingCard(sock, msg, key);
}

export async function handleMotoGPCommand(sock, msg, argsText) {
  const sub = argsText.trim().toLowerCase();
  let key = "motogp_riders";
  if (["race", "last", "hasil", "gp"].includes(sub)) key = "motogp_race";
  else if (["sprint", "spr"].includes(sub)) key = "motogp_sprint";
  else if (["quali", "qualifying", "q", "kualifikasi"].includes(sub)) key = "motogp_qualifying";
  else if (["fp", "practice", "latihan"].includes(sub)) key = "motogp_practice";
  await sendRacingCard(sock, msg, key);
}

export async function handleRacingMenuCommand(sock, msg, senderNum) {
  const jid = msg.key.remoteJid;
  const menuText =
    "🏁 *Racing Center (F1 & MotoGP)*\n\n" +
    "*Formula 1:*\n" +
    "*1.* 🏆 Klasemen Pembalap (WDC)\n" +
    "*2.* 🛠️ Klasemen Konstruktor (WCC)\n" +
    "*3.* 🏁 Hasil Race Terakhir\n" +
    "*4.* ⏱️ Hasil Qualifying\n" +
    "*5.* ⚡ Hasil Sprint\n" +
    "*6.* 🔧 Free Practice\n\n" +
    "*MotoGP:*\n" +
    "*7.* 🏆 Klasemen Rider MotoGP\n" +
    "*8.* 🏁 Hasil Race Terakhir\n" +
    "*9.* ⚡ Hasil Sprint\n" +
    "*10.* ⏱️ Hasil Qualifying\n" +
    "*11.* 🔧 Free Practice\n\n" +
    "💡 *Reply pesan ini* dengan angka `1`–`11` (atau `0` untuk batal).\n" +
    "_Shortcut cepat: `/f1 [race|quali|sprint|constructors]` atau `/motogp [race|sprint|quali]`_";

  const sent = await sock.sendMessage(jid, { text: menuText }, { quoted: msg });
  if (sent?.key?.id) {
    setReplySession(sent.key.id, {
      type: "racing_menu",
      chatJid: jid,
      ownerNum: senderNum,
      data: {},
    });
  }
}

export async function handleRacingReply(sock, msg, text, session, quotedId) {
  const jid = msg.key.remoteJid;
  const clean = text.trim().toLowerCase();
  if (["0", "cancel", "batal"].includes(clean)) {
    deleteReplySession(quotedId);
    await sock.sendMessage(jid, { text: "❌ Menu balapan ditutup." }, { quoted: msg });
    return true;
  }
  const key = RACING_MAP[clean];
  if (!key) {
    await sock.sendMessage(jid, { text: "⚠️ Pilih angka `1` sampai `11` (atau `0` batal)." }, { quoted: msg });
    return true;
  }
  deleteReplySession(quotedId);
  await sendRacingCard(sock, msg, key);
  return true;
}

// =========================================================================
// --- PRAYTIME & AUTO-ADZAN SCHEDULER ---
// =========================================================================

const PRAYER_NAMES_ID = {
  Fajr: "Subuh",
  Dhuhr: "Dzuhur",
  Asr: "Ashar",
  Maghrib: "Maghrib",
  Isha: "Isya",
};

function getDateTimeInTz(timeZone) {
  const now = new Date();
  const tz = timeZone || "Asia/Jakarta";
  try {
    const dateFmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
    const timeFmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(now);
    return { date: dateFmt, hhmm: timeFmt };
  } catch {
    return { date: now.toISOString().slice(0, 10), hhmm: now.toISOString().slice(11, 16) };
  }
}

export async function handlePraytimeCommand(sock, msg, argsText) {
  const jid = msg.key.remoteJid;
  const arg = argsText.trim();

  if (["off", "stop", "mati", "hapus"].includes(arg.toLowerCase())) {
    setPrayerConfig(jid, null);
    await sock.sendMessage(jid, { text: "🔕 Auto-Adzan untuk chat ini sudah dimatikan." }, { quoted: msg });
    return;
  }

  const existing = getPrayerConfig(jid);
  const city = arg || existing?.city || "";
  if (!city) {
    await sock.sendMessage(
      jid,
      {
        text:
          "🕌 *Jadwal Sholat & Auto-Adzan*\n\n" +
          "• `/praytime <nama kota>` — Cek jadwal sekaligus aktifkan pengingat Auto-Adzan di chat ini\n" +
          "  Contoh: `/praytime Jakarta` atau `/praytime Surabaya`\n" +
          "• `/praytime off` — Matikan Auto-Adzan di chat ini",
      },
      { quoted: msg }
    );
    return;
  }

  await react(sock, msg, "🕌");
  const res = await worker.praytime(city);
  if (!res.success || !res.data?.timings) {
    await react(sock, msg, "❌");
    await sock.sendMessage(
      jid,
      { text: `❌ Gagal mengambil jadwal sholat untuk *${city}*: ${res.error || "kota tidak ditemukan"}` },
      { quoted: msg }
    );
    return;
  }

  const d = res.data;
  const { date } = getDateTimeInTz(d.timezone);
  const keepAlerted = existing?.last_date === date ? existing.alerted || {} : {};

  setPrayerConfig(jid, {
    city: d.city,
    timezone: d.timezone,
    timings: d.timings,
    last_date: date,
    alerted: keepAlerted,
  });

  const t = d.timings;
  const out =
    `🕌 *Jadwal Sholat — ${d.city}*\n` +
    `🌐 Zona Waktu: \`${d.timezone}\`\n\n` +
    `🌅 *Subuh:* ${t.Fajr}\n` +
    `☀️ *Dzuhur:* ${t.Dhuhr}\n` +
    `🌤️ *Ashar:* ${t.Asr}\n` +
    `🌇 *Maghrib:* ${t.Maghrib}\n` +
    `🌙 *Isya:* ${t.Isha}\n\n` +
    `🔔 _Auto-Adzan aktif untuk chat ini. Ketik \`/praytime off\` untuk mematikan._`;

  await sock.sendMessage(jid, { text: out }, { quoted: msg });
  await react(sock, msg, "✅");
}

let adzanInterval = null;

export function startAdzanScheduler(getSock) {
  if (adzanInterval) clearInterval(adzanInterval);
  adzanInterval = setInterval(async () => {
    const sock = getSock();
    if (!sock) return;
    const all = getAllPrayers();
    let dirty = false;

    for (const [chatJid, cfg] of Object.entries(all)) {
      if (!cfg?.city || !cfg?.timings) continue;
      const { date, hhmm } = getDateTimeInTz(cfg.timezone);

      // Refresh daily timings at date rollover
      if (cfg.last_date !== date) {
        try {
          const fresh = await worker.praytime(cfg.city);
          if (fresh.success && fresh.data?.timings) {
            cfg.timings = fresh.data.timings;
            cfg.timezone = fresh.data.timezone || cfg.timezone;
          }
        } catch {
          // keep previous timings if offline
        }
        cfg.last_date = date;
        cfg.alerted = {};
        dirty = true;
      }

      if (!cfg.alerted) cfg.alerted = {};

      for (const [key, label] of Object.entries(PRAYER_NAMES_ID)) {
        const target = cfg.timings[key];
        if (target === hhmm && !cfg.alerted[key]) {
          cfg.alerted[key] = true;
          dirty = true;
          try {
            await sock.sendMessage(chatJid, {
              text:
                `🕌 *Waktunya Sholat ${label}!*\n` +
                `📍 Wilayah: *${cfg.city}* (${hhmm})\n\n` +
                `_Hayya 'alash shalah... Jangan lupa tunaikan ibadah tepat waktu ya!_ ✨`,
            });
          } catch (err) {
            console.error(`[Adzan] Failed sending to ${chatJid}:`, err.message);
          }
        }
      }
    }

    if (dirty) savePrayers();
  }, 30 * 1000);
  adzanInterval.unref();
}

// =========================================================================
// --- STATS, PING, INFO, ID, HELP/MENU ---
// =========================================================================

export async function handleStatsCommand(sock, msg) {
  const jid = msg.key.remoteJid;
  await react(sock, msg, "📊");
  await sendPresence(sock, jid, "composing");

  const t0 = performance.now();
  await worker.health();
  const pingMs = Math.round((performance.now() - t0) * 10) / 10;

  const tempDir = makeTempJobDir("stats_av");
  let res = null;
  try {
    const botJid = sock.user?.id || "";
    const avatarPath = await fetchAvatarToFile(sock, botJid, tempDir, "bot_av.jpg");
    res = await worker.stats({
      pingMs,
      botName: BOT_NAME,
      knownChats: countKnownChats(),
      owner: BOT_AUTHOR,
      avatarPath,
    });

    if (!res.success || !res.file_path || !fs.existsSync(res.file_path)) {
      await react(sock, msg, "❌");
      await sock.sendMessage(jid, { text: `❌ ${res.error || "Gagal render dashboard stats."}` }, { quoted: msg });
      return;
    }
    await sendMediaFile(sock, jid, res.file_path, {
      quoted: msg,
      caption: `📊 *${BOT_NAME} — System Telemetry*\n⚡ Worker Ping: \`${pingMs} ms\`  •  💬 Active Chats: *${countKnownChats()}*`,
    });
    await react(sock, msg, "✅");
  } finally {
    safeRmDir(tempDir);
    if (res?.job_dir) await worker.cleanup([res.job_dir]);
  }
}

export async function handlePingCommand(sock, msg) {
  const jid = msg.key.remoteJid;
  const t0 = performance.now();
  const h = await worker.health();
  const ms = (performance.now() - t0).toFixed(1);
  const up = h?.uptime_sec ? `${Math.floor(h.uptime_sec / 60)}m ${Math.floor(h.uptime_sec % 60)}s` : "-";
  await sock.sendMessage(
    jid,
    {
      text:
        `🏓 *Pong!*\n` +
        `• Worker Latency: \`${ms} ms\`\n` +
        `• aria2c Engine: ${h?.aria2_alive ? "🟢 Online" : "🟡 Standby"}\n` +
        `• Engine Uptime: \`${up}\``,
    },
    { quoted: msg }
  );
}

export async function handleIdInfoCommand(sock, msg, senderJid, senderName, isGroup, isOwner) {
  const jid = msg.key.remoteJid;
  const senderNum = jidToNumber(senderJid);
  const lines = [
    `ℹ️ *Informasi Chat & User*`,
    `• Nama: *${senderName || "-"}*`,
    `• Nomor: \`${senderNum || "-"}\``,
    `• Sender JID: \`${senderJid}\``,
    `• Chat JID: \`${jid}\``,
    `• Tipe: ${isGroup ? "Grup WhatsApp" : "Private Chat (DM)"}`,
    `• Role Bot: ${isOwner ? "👑 Owner" : "👤 User"}`,
  ];
  await sock.sendMessage(jid, { text: lines.join("\n") }, { quoted: msg });
}

export async function handleHelpCommand(sock, msg) {
  const jid = msg.key.remoteJid;
  const text =
    `⚡ *${BOT_NAME} — All-in-One WhatsApp Bot*\n` +
    `_Prefix didukung: \`/\`, \`!\`, atau \`.\`_\n\n` +
    `📥 *AUTO-DOWNLOADER (13 Platform)*\n` +
    `Kirim link langsung (atau \`/dl <link>\`): TikTok, IG, YouTube/Shorts (144p–4K), Spotify (320k MP3 & Playlist ZIP), X/Twitter, Threads, Reddit, Pinterest, Bluesky, Facebook, CapCut, SoundCloud, Pixiv.\n` +
    `• \`/vidset video|doc\` — Atur pengiriman video biasa / dokumen HD\n\n` +
    `🎵 *MUSIK & SHAZAM*\n` +
    `• \`/msc <judul|link>\` — Cari & unduh (Spotify / SoundCloud / YT MP3 & FLAC)\n` +
    `• Reply audio/video/VN + \`/msc\` — Deteksi lagu pakai *Shazam*\n\n` +
    `🤖 *AI GEMINI & FLUX*\n` +
    `• \`/aigm <tanya>\` — Chat AI (paham foto & stiker, reply balasan AI untuk lanjut!)\n` +
    `• \`/aigv <tanya>\` — Jawaban AI berupa Voice Note (PTT)\n` +
    `• \`/draw <prompt>\` — Generate gambar HD 1024×1024\n` +
    `• \`/setstyle <gaya|reset>\` • \`/statusai\` • \`/resetai\`\n\n` +
    `🎨 *STIKER WHATSAPP & BERSUARA*\n` +
    `• \`/s\` / \`/snatch\` — Foto/Video/GIF/Stiker/Link → Stiker WA *(kang stiker bersuara otomatis jaga audionya! 🔊)*\n` +
    `• \`/sa [0:05-0:12] [Pack|Author]\` (atau \`/s audio\`) — *Video → Stiker Bersuara* 🔊 (bisa pilih detik ke detik & gabung *Video/Foto/Stiker + Audio/VN terpisah*!)\n` +
    `• \`/qu [jumlah|teks]\` — Quotly 2× HD bubble → Stiker WA\n` +
    `• \`/toimg\` — Stiker WA → Gambar PNG\n\n` +
    `🧰 *UTILITIES*\n` +
    `• \`/mirror <link|reply file>\` — Mirror ke Gofile.io\n` +
    `• \`/racing\` • \`/f1 [sub]\` • \`/motogp [sub]\` — Broadcast Card F1 & MotoGP\n` +
    `• \`/praytime <kota|off>\` — Jadwal Sholat & Auto-Adzan\n` +
    `• \`/stats\` • \`/ping\` • \`/info\`\n\n` +
    `🛡️ *GRUP & MODERASI*\n` +
    `• \`/filter\` \`/filters\` \`/stop\` \`/stopall\` (dukung stiker/stiker bersuara 🔊/foto/video/GIF/VN/dokumen, frasa \`"..."\`, multi \`(a, b)\`, \`exact:\`/\`prefix:\`/\`contains:\`)\n` +
    `• \`/save\` \`/get\` \`/notes\` \`/clear\` \`/notereply\` (dukung media + stiker bersuara 🔊, panggil pakai \`#nama\`)\n` +
    `• \`/welcome [on|off|noformat]\` \`/setwelcome\` \`/resetwelcome\` (dukung media + stiker bersuara 🔊 & placeholder)\n` +
    `• \`/moddelay [detik]\` — Atur jeda anti-spam filter & #note\n` +
    `• \`/kick\` \`/ban\` \`/hidetag\` \`/tagall\`\n` +
    `• Owner: \`/ann\` \`/groups\` \`/perm\` \`/permlist\` \`/bl\` \`/unbl\` \`/bllist\`\n\n` +
    `👑 *USERBOT WA HD (PRIVATE 24/7)*\n` +
    `• \`/ubot\` — Berlangganan Userbot WA HD 1:1 (4K) untuk nomor pribadimu!\n` +
    `• \`/mybot\` — Cek status & sisa masa aktif Userbot kamu\n` +
    `• \`/pair\` — Minta kode pairing 8 digit baru jika terputus`;

  await sock.sendMessage(jid, { text }, { quoted: msg });
}
