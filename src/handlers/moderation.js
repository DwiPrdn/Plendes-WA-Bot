import fs from "fs";
import path from "path";
import { jidNormalizedUser } from "@whiskeysockets/baileys";
import {
  SAVED_MEDIA_DIR,
  MOD_REPLY_DELAY_MIN_MS,
  MOD_REPLY_DELAY_MAX_MS,
  MOD_TRIGGER_COOLDOWN_MS,
  MOD_CHAT_COOLDOWN_MS,
  MOD_RATE_LIMIT_PER_MIN,
  cleanDigits,
  jidToNumber,
  extractContextInfo,
  extractMessageText,
} from "../config.js";
import {
  ALL_PERM_MODULES,
  DEFAULT_WELCOME_TEXT,
  isGroupModuleAllowed,
  getGroupPerm,
  setGroupPerm,
  listAllGroupPerms,
  listKnownChats,
  addBlacklist,
  removeBlacklist,
  listBlacklist,
  getChatFilters,
  setChatFilter,
  removeChatFilter,
  clearAllChatFilters,
  getChatNotes,
  setChatNote,
  removeChatNote,
  getNoteReplySetting,
  setNoteReplySetting,
  getWelcomeConfig,
  setWelcomeConfig,
  resetWelcomeConfig,
  getChatSettings,
  updateChatSettings,
  recordLidMapping,
  resolveLidToPn,
  setReplySession,
} from "../store.js";
import {
  downloadTargetMedia,
  sendMediaFile,
  sendPresence,
  safeRmDir,
  react,
} from "../mediaSender.js";
import {
  resolveSoundStickerTarget,
  downloadSoundStickerAudio,
  sendSoundSticker,
} from "../soundSticker.js";

export async function getGroupAdminStatus(sock, groupJid, senderJid) {
  try {
    const meta = await sock.groupMetadata(groupJid);
    const botNum = jidToNumber(sock.user?.id || "");
    const botLidNum = jidToNumber(sock.user?.lid || "");
    const senderPn = resolveLidToPn(senderJid);
    const senderNums = new Set([jidToNumber(senderJid), jidToNumber(senderPn)].filter(Boolean));
    const normSender = jidNormalizedUser(senderJid || "");
    const normBot = jidNormalizedUser(sock.user?.id || "");

    let isSenderAdmin = false;
    let isBotAdmin = false;

    for (const p of meta.participants || []) {
      if (p.lid && p.jid && p.jid.endsWith("@s.whatsapp.net")) recordLidMapping(p.lid, p.jid);
      if (p.id && p.id.endsWith("@lid") && p.jid && p.jid.endsWith("@s.whatsapp.net")) recordLidMapping(p.id, p.jid);

      const adminFlag = p.admin === "admin" || p.admin === "superadmin";
      if (!adminFlag) continue;

      const pNums = [jidToNumber(p.id), jidToNumber(p.jid), jidToNumber(p.lid)].filter(Boolean);
      const pNorms = [p.id, p.jid, p.lid].filter(Boolean).map((x) => jidNormalizedUser(x));

      if (pNorms.includes(normSender) || pNums.some((n) => senderNums.has(n))) {
        isSenderAdmin = true;
      }
      if (
        pNorms.includes(normBot) ||
        (botNum && pNums.includes(botNum)) ||
        (botLidNum && pNums.includes(botLidNum))
      ) {
        isBotAdmin = true;
      }
    }
    return { meta, isSenderAdmin, isBotAdmin };
  } catch {
    return { meta: null, isSenderAdmin: false, isBotAdmin: false };
  }
}

function resolveTargetJidOrNumber(msg, argsText) {
  const ctx = extractContextInfo(msg.message);
  if (ctx?.mentionedJid?.length) {
    return { jid: ctx.mentionedJid[0], num: jidToNumber(ctx.mentionedJid[0]) };
  }
  if (ctx?.participant) {
    return { jid: ctx.participant, num: jidToNumber(ctx.participant) };
  }
  const digits = cleanDigits(argsText);
  if (digits.length >= 7) {
    return { jid: `${digits}@s.whatsapp.net`, num: digits };
  }
  return null;
}

// =========================================================================
// --- OWNER COMMANDS: /perm, /permlist, /groups, /bl, /unbl, /bllist ---
// =========================================================================

let lastFetchedGroups = []; // Array<{ id, subject, size }>

async function fetchBotGroups(sock) {
  try {
    const raw = await sock.groupFetchAllParticipating();
    const list = Object.values(raw || {}).map((g) => ({
      id: g.id,
      subject: g.subject || g.id,
      size: Array.isArray(g.participants) ? g.participants.length : g.size || 0,
    }));
    list.sort((a, b) => a.subject.localeCompare(b.subject, "id", { sensitivity: "base" }));
    lastFetchedGroups = list;
    return list;
  } catch {
    return lastFetchedGroups;
  }
}

function formatPermBadge(groupJid) {
  const cur = getGroupPerm(groupJid);
  if (!cur.modules?.length) return "🔒 TERKUNCI";
  if (cur.modules.includes("all")) return "🟢 ALL";
  return `🟡 ${cur.modules.join(", ")}`;
}

async function applyGroupPermUpdate(sock, replyChatJid, msg, targetJid, targetName, actionTokens) {
  const lower = actionTokens.map((a) => a.toLowerCase());
  if (!lower.length) {
    const cur = getGroupPerm(targetJid);
    const active = cur.modules?.length ? cur.modules.join(", ") : "(tidak ada — grup terkunci)";
    await sock.sendMessage(
      replyChatJid,
      {
        text:
          `🛡️ *Izin Modul — ${targetName}*\n` +
          `ID: \`${targetJid}\`\n` +
          `Status aktif: *${active}*\n\n` +
          `*Modul tersedia:* \`${ALL_PERM_MODULES.join("`, `")}\`\n` +
          `*Aksi:* \`all\`, \`off\`, \`leave\`, atau nama modul.`,
      },
      { quoted: msg }
    );
    return;
  }

  if (lower.includes("leave") || lower.includes("keluar")) {
    try {
      await sock.groupLeave(targetJid);
      setGroupPerm(targetJid, []);
      await sock.sendMessage(
        replyChatJid,
        { text: `🚪 Bot telah keluar dari grup *${targetName}* (\`${targetJid}\`).` },
        { quoted: msg }
      );
    } catch (err) {
      await sock.sendMessage(
        replyChatJid,
        { text: `❌ Gagal keluar dari *${targetName}*: ${err.message}` },
        { quoted: msg }
      );
    }
    return;
  }

  if (lower.includes("off") || lower.includes("none") || lower.includes("reset")) {
    setGroupPerm(targetJid, []);
    await sock.sendMessage(
      replyChatJid,
      { text: `🔒 Semua fitur bot di *${targetName}* telah *DINONAKTIFKAN*.` },
      { quoted: msg }
    );
    return;
  }

  if (lower.includes("all") || lower.includes("on")) {
    setGroupPerm(targetJid, ["all"]);
    await sock.sendMessage(
      replyChatJid,
      { text: `✅ Semua modul bot (\`all\`) kini *AKTIF* di *${targetName}*!` },
      { quoted: msg }
    );
    return;
  }

  const valid = lower.filter((m) => ALL_PERM_MODULES.includes(m));
  if (!valid.length) {
    await sock.sendMessage(
      replyChatJid,
      { text: `⚠️ Modul tidak dikenal. Pilihan: \`all\`, \`off\`, \`leave\`, \`${ALL_PERM_MODULES.join("`, `")}\`` },
      { quoted: msg }
    );
    return;
  }

  setGroupPerm(targetJid, valid);
  await sock.sendMessage(
    replyChatJid,
    { text: `✅ Modul aktif di *${targetName}*: *${valid.join(", ")}*` },
    { quoted: msg }
  );
}

export async function handlePermCommand(sock, msg, args, isGroup, isOwner) {
  const jid = msg.key.remoteJid;
  if (!isOwner) {
    await sock.sendMessage(jid, { text: "🔒 Perintah `/perm` khusus untuk Owner bot." }, { quoted: msg });
    return;
  }

  // Case 1: Remote target specified explicitly: `/perm 120363xxx@g.us all` OR `/perm 1 all` (in DM or anywhere)
  if (args.length >= 1) {
    const first = args[0];
    if (first.endsWith("@g.us")) {
      const grp = lastFetchedGroups.find((g) => g.id === first);
      return applyGroupPermUpdate(sock, jid, msg, first, grp?.subject || first, args.slice(1));
    }
    if (!isGroup && /^\d+$/.test(first)) {
      const groups = lastFetchedGroups.length ? lastFetchedGroups : await fetchBotGroups(sock);
      const idx = parseInt(first, 10) - 1;
      if (idx >= 0 && idx < groups.length) {
        const g = groups[idx];
        return applyGroupPermUpdate(sock, jid, msg, g.id, g.subject, args.slice(1));
      }
      await sock.sendMessage(
        jid,
        { text: `⚠️ Nomor grup \`${first}\` tidak ditemukan. Ketik \`/groups\` dulu untuk melihat daftar nomor grup.` },
        { quoted: msg }
      );
      return;
    }
    if (!isGroup && first.toLowerCase() === "all" && args[1] && ["on", "off"].includes(args[1].toLowerCase())) {
      const groups = await fetchBotGroups(sock);
      const enable = args[1].toLowerCase() === "on";
      for (const g of groups) setGroupPerm(g.id, enable ? ["all"] : []);
      await sock.sendMessage(
        jid,
        { text: enable ? `✅ Semua *${groups.length} grup* kini *AKTIF (all)*!` : `🔒 Semua *${groups.length} grup* kini *TERKUNCI (off)*!` },
        { quoted: msg }
      );
      return;
    }
  }

  // Case 2: In DM with no target -> open interactive /groups list automatically!
  if (!isGroup) {
    return handlePermListCommand(sock, msg, isOwner);
  }

  // Case 3: Inside a group -> configure THIS group directly
  let grpName = "Grup Ini";
  try {
    const meta = await sock.groupMetadata(jid);
    if (meta?.subject) grpName = meta.subject;
  } catch {
    // ignore
  }
  return applyGroupPermUpdate(sock, jid, msg, jid, grpName, args);
}

export async function handlePermListCommand(sock, msg, isOwner) {
  const jid = msg.key.remoteJid;
  if (!isOwner) {
    await sock.sendMessage(jid, { text: "🔒 Khusus Owner bot." }, { quoted: msg });
    return;
  }

  const groups = await fetchBotGroups(sock);
  if (!groups.length) {
    await sock.sendMessage(jid, { text: "📋 Bot belum bergabung di grup WhatsApp mana pun." }, { quoted: msg });
    return;
  }

  const lines = [`📋 *Daftar Grup Bot (${groups.length} grup)*`, ""];
  groups.forEach((g, i) => {
    lines.push(
      `*${i + 1}.* *${g.subject}* (${g.size} member)`,
      `   Status: ${formatPermBadge(g.id)}`,
      `   ID: \`${g.id}\``
    );
  });

  lines.push(
    "",
    "🎛️ *Kelola langsung dari sini (Reply pesan ini):*",
    "• `1 all` — Aktifkan semua fitur di grup #1",
    "• `1 downloader stickers ai` — Aktifkan modul tertentu",
    "• `1 off` — Matikan / kunci grup #1",
    "• `1 leave` — Keluarkan bot dari grup #1",
    "• `all on` / `all off` — Aktifkan / kunci semua grup",
    `_Modul: \`${ALL_PERM_MODULES.join("`, `")}\`_`
  );

  const sent = await sock.sendMessage(jid, { text: lines.join("\n") }, { quoted: msg });
  if (sent?.key?.id) {
    setReplySession(sent.key.id, {
      type: "perm_manager",
      chatJid: jid,
      ownerNum: "",
      data: { groups },
    });
  }
}

export async function handlePermManagerReply(sock, msg, text, session, isOwner) {
  const jid = msg.key.remoteJid;
  if (!isOwner) return false;

  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) {
    await sock.sendMessage(
      jid,
      { text: "ℹ️ Format: `<nomor> <all|off|leave|modul...>`\nContoh: `1 all`, `2 downloader stickers`, `3 off`, atau `all on`." },
      { quoted: msg }
    );
    return true;
  }

  const groups = session.data?.groups || lastFetchedGroups;
  const first = tokens[0].toLowerCase();
  const rest = tokens.slice(1);

  if (first === "all") {
    const enable = ["on", "all"].includes(rest[0].toLowerCase());
    const disable = ["off", "none", "reset"].includes(rest[0].toLowerCase());
    if (!enable && !disable) {
      await sock.sendMessage(jid, { text: "ℹ️ Gunakan `all on` atau `all off`." }, { quoted: msg });
      return true;
    }
    for (const g of groups) setGroupPerm(g.id, enable ? ["all"] : []);
    await sock.sendMessage(
      jid,
      { text: enable ? `✅ Semua *${groups.length} grup* kini *AKTIF (all)*!` : `🔒 Semua *${groups.length} grup* kini *TERKUNCI (off)*!` },
      { quoted: msg }
    );
    return true;
  }

  if (!/^\d+$/.test(first)) {
    await sock.sendMessage(jid, { text: "⚠️ Awali dengan nomor urut grup (mis. `1 all`) atau `all on` / `all off`." }, { quoted: msg });
    return true;
  }

  const idx = parseInt(first, 10) - 1;
  if (idx < 0 || idx >= groups.length) {
    await sock.sendMessage(jid, { text: `⚠️ Nomor grup harus antara \`1\` sampai \`${groups.length}\`.` }, { quoted: msg });
    return true;
  }

  const target = groups[idx];
  await applyGroupPermUpdate(sock, jid, msg, target.id, target.subject, rest);
  return true;
}

export async function handleBlacklistCommand(sock, msg, argsText, isOwner, remove = false) {
  const jid = msg.key.remoteJid;
  if (!isOwner) {
    await sock.sendMessage(jid, { text: "🔒 Perintah blacklist khusus untuk Owner bot." }, { quoted: msg });
    return;
  }
  const target = resolveTargetJidOrNumber(msg, argsText);
  if (!target?.num) {
    await sock.sendMessage(
      jid,
      { text: `ℹ️ Reply pesan target, mention @target, atau ketik \`${remove ? "/unbl" : "/bl"} 628xxxx\`` },
      { quoted: msg }
    );
    return;
  }

  if (remove) {
    const ok = removeBlacklist(target.num);
    await sock.sendMessage(
      jid,
      { text: ok ? `✅ Nomor \`${target.num}\` dihapus dari blacklist.` : `ℹ️ Nomor \`${target.num}\` tidak ada di blacklist.` },
      { quoted: msg }
    );
  } else {
    addBlacklist(target.num, "Owner blacklist");
    await sock.sendMessage(jid, { text: `🚫 Nomor \`${target.num}\` berhasil masuk blacklist.` }, { quoted: msg });
  }
}

export async function handleBlacklistListCommand(sock, msg, isOwner) {
  const jid = msg.key.remoteJid;
  if (!isOwner) {
    await sock.sendMessage(jid, { text: "🔒 Khusus Owner bot." }, { quoted: msg });
    return;
  }
  const bl = listBlacklist();
  const nums = Object.keys(bl);
  if (!nums.length) {
    await sock.sendMessage(jid, { text: "✅ Daftar blacklist kosong." }, { quoted: msg });
    return;
  }
  await sock.sendMessage(
    jid,
    { text: `🚫 *Daftar Blacklist (${nums.length}):*\n` + nums.map((n) => `• \`${n}\``).join("\n") },
    { quoted: msg }
  );
}

export async function handleAnnounceCommand(sock, msg, argsText, isOwner) {
  const jid = msg.key.remoteJid;
  if (!isOwner) {
    await sock.sendMessage(jid, { text: "⛔ Akses ditolak! Perintah `/ann` khusus untuk Owner bot." }, { quoted: msg });
    return;
  }

  let scope = "default"; // default: permitted groups + known DM users
  let customDelaySec = 0;
  let body = String(argsText || "").trim();
  while (true) {
    const scopeMatch = body.match(/^(--allgroups|--groups|-g|--dm|-d)\b(?:\s+([\s\S]*))?$/i);
    if (scopeMatch) {
      const fl = scopeMatch[1].toLowerCase();
      if (fl === "--allgroups") scope = "allgroups";
      else if (fl === "--groups" || fl === "-g") scope = "groups";
      else if (fl === "--dm" || fl === "-d") scope = "dm";
      body = (scopeMatch[2] || "").trim();
      continue;
    }
    const delayMatch = body.match(/^--delay=(\d+(?:\.\d+)?)\b(?:\s+([\s\S]*))?$/i);
    if (delayMatch) {
      customDelaySec = Math.max(1, Math.min(60, parseFloat(delayMatch[1]) || 3));
      body = (delayMatch[2] || "").trim();
      continue;
    }
    break;
  }

  const media = await downloadTargetMedia(sock, msg, { allowSelf: true, allowQuoted: true, prefix: "ann" });
  let annSoundBuf = null;
  let annSoundMeta = null;
  if (media?.kind === "sticker") {
    annSoundMeta = resolveSoundStickerTarget(msg, { allowSelf: true, allowQuoted: true });
    if (annSoundMeta) {
      annSoundBuf = await downloadSoundStickerAudio(sock, annSoundMeta).catch(() => null);
    }
  }
  const ctx = extractContextInfo(msg.message);
  if (!body && !media && ctx?.quotedMessage) {
    body = extractMessageText(ctx.quotedMessage).trim();
  }

  if (!body && !media) {
    await sock.sendMessage(
      jid,
      {
        text:
          "📢 *Broadcast Pengumuman (`/ann`)*\n\n" +
          "• `/ann <isi pesan>` — Broadcast ke semua grup berizin + chat DM bot\n" +
          "• Kirim/reply *foto/video/dokumen* + `/ann [isi pesan]` — Broadcast media!\n\n" +
          "*Filter target opsional:*\n" +
          "• `/ann -g <pesan>` — Khusus grup berizin saja\n" +
          "• `/ann -d <pesan>` — Khusus chat DM saja\n" +
          "• `/ann --allgroups <pesan>` — Semua grup yang dimasuki bot",
      },
      { quoted: msg }
    );
    return;
  }

  try {
    const targets = new Set();
    const botNum = jidToNumber(sock.user?.id || "");
    const botLidNum = jidToNumber(sock.user?.lid || "");

    const perms = listAllGroupPerms();
    const permittedGroups = Object.entries(perms)
      .filter(([, v]) => Array.isArray(v?.modules) && v.modules.length > 0)
      .map(([gJid]) => gJid);

    if (scope === "allgroups") {
      const allGrps = await fetchBotGroups(sock);
      for (const g of allGrps) targets.add(g.id);
    } else if (scope === "groups") {
      for (const gJid of permittedGroups) targets.add(gJid);
    } else if (scope === "dm") {
      for (const c of listKnownChats()) {
        if (!c.endsWith("@g.us")) targets.add(c);
      }
    } else {
      for (const gJid of permittedGroups) targets.add(gJid);
      for (const c of listKnownChats()) {
        if (!c.endsWith("@g.us")) targets.add(c);
      }
    }

    // Never broadcast to bot's own self-chat or status@broadcast
    for (const t of Array.from(targets)) {
      const n = jidToNumber(t);
      if (t === "status@broadcast" || (botNum && n === botNum) || (botLidNum && n === botLidNum)) {
        targets.delete(t);
      }
    }

    const targetList = Array.from(targets);
    if (!targetList.length) {
      await sock.sendMessage(
        jid,
        { text: "⚠️ Belum ada target chat/grup untuk broadcast. (Aktifkan grup via `/groups` atau pakai `/ann --allgroups <pesan>`)" },
        { quoted: msg }
      );
      return;
    }

    await react(sock, msg, "📢");
    const delayDesc = customDelaySec > 0 ? `${customDelaySec}s` : "2.5–4.5s acak";
    const statusMsg = await sock.sendMessage(
      jid,
      { text: `⏳ Broadcast berurutan ke *${targetList.length}* target (${scope}) • jeda *${delayDesc}*...` },
      { quoted: msg }
    );

    const annText = body ? `📢 *PENGUMUMAN*\n\n${body}` : "📢 *PENGUMUMAN*";
    let ok = 0;
    let fail = 0;

    for (let i = 0; i < targetList.length; i++) {
      const dest = targetList[i];
      try {
        if (media) {
          if (media.kind === "sticker" && annSoundBuf && annSoundBuf.length) {
            const sentStk = await sendSoundSticker(sock, dest, media.filePath, annSoundBuf, {
              emoji: annSoundMeta?.emoji || "🎵",
              seconds: annSoundMeta?.seconds || 3,
            });
            if (body) {
              await sock.sendMessage(dest, { text: annText }, sentStk ? { quoted: sentStk } : {});
            }
          } else {
            await sendMediaFile(sock, dest, media.filePath, {
              caption: annText,
              forceDoc: media.kind === "document",
            });
          }
        } else {
          await sock.sendMessage(dest, { text: annText });
        }
        ok++;
      } catch {
        fail++;
      }
      // Sequential anti-ban pacing: random 2.5s-4.5s jitter (+ 10s batch rest every 15 chats)
      if (i + 1 < targetList.length) {
        const baseMs = customDelaySec > 0 ? customDelaySec * 1000 : 2500 + Math.floor(Math.random() * 2000);
        const batchPauseMs = (i + 1) % 15 === 0 ? 10000 : 0;
        await new Promise((r) => setTimeout(r, baseMs + batchPauseMs));
      }
    }

    await react(sock, msg, "✅");
    await sock.sendMessage(
      jid,
      {
        text: `✅ *Broadcast Selesai!*\n• Berhasil: *${ok}*\n• Gagal: *${fail}*\n• Total Target: *${targetList.length}*`,
        edit: statusMsg.key,
      }
    );
  } finally {
    if (media?.jobDir) safeRmDir(media.jobDir);
  }
}

// =========================================================================
// --- GROUP MODERATION: FILTERS, NOTES, WELCOME, KICK/BAN, TAGALL/HIDETAG ---
//     (Full Telegram / Rose parity + WhatsApp Anti-Spam Jeda & Cooldown)
// =========================================================================

async function requireAdminOrOwner(sock, msg, senderJid, isGroup, isOwner) {
  if (isOwner) return { ok: true, meta: isGroup ? (await getGroupAdminStatus(sock, msg.key.remoteJid, senderJid)).meta : null, isBotAdmin: true };
  if (!isGroup) return { ok: true, meta: null, isBotAdmin: false };
  const st = await getGroupAdminStatus(sock, msg.key.remoteJid, senderJid);
  if (!st.isSenderAdmin) {
    await sock.sendMessage(msg.key.remoteJid, { text: "🔒 Perintah ini hanya untuk Admin grup atau Owner." }, { quoted: msg });
    return { ok: false, ...st };
  }
  return { ok: true, ...st };
}

// --- WhatsApp Anti-Spam Pacing & Cooldown Engine ---
const modChatQueue = new Map(); // chatJid -> Promise chain
const modLastSentAt = new Map(); // chatJid -> timestamp of last sent mod reply
const modTriggerCooldown = new Map(); // `${chatJid}:${kind}:${key}` -> timestamp
const modChatPassiveCooldown = new Map(); // chatJid -> timestamp
const modChatRateWindow = new Map(); // chatJid -> Array<timestamp> (sliding 60s)
const pendingWelcomeBatches = new Map(); // groupJid -> { participants: Set<string>, timer }

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

function randomJitterMs(minMs, maxMs) {
  const lo = Math.max(0, Number(minMs) || 0);
  const hi = Math.max(lo, Number(maxMs) || lo);
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

function getEffectiveTriggerCooldownMs(chatJid, isGroup) {
  const cfg = getChatSettings(chatJid);
  const configured = Number(cfg?.modCooldownMs || 0);
  if (configured >= 3000) return configured;
  return isGroup ? MOD_TRIGGER_COOLDOWN_MS : 2500;
}

/**
 * Check whether a passive moderation trigger (filter or #note) is allowed right now
 * without risking WhatsApp spam/flood detection.
 */
function canFirePassiveTrigger(chatJid, kind, key, isGroup) {
  const now = Date.now();
  const trigCdMs = getEffectiveTriggerCooldownMs(chatJid, isGroup);
  const chatCdMs = isGroup ? MOD_CHAT_COOLDOWN_MS : 1200;

  // 1. Per-trigger cooldown (prevents spamming same keyword or #note)
  const trigKey = `${chatJid}:${kind}:${key}`;
  const lastTrig = modTriggerCooldown.get(trigKey) || 0;
  if (now - lastTrig < trigCdMs) return false;

  // 2. Per-chat passive gap cooldown (prevents back-to-back flood across different triggers)
  const lastChat = modChatPassiveCooldown.get(chatJid) || 0;
  if (now - lastChat < chatCdMs) return false;

  // 3. Per-group 60s sliding window cap
  if (isGroup) {
    const arr = (modChatRateWindow.get(chatJid) || []).filter((ts) => now - ts < 60000);
    if (arr.length >= MOD_RATE_LIMIT_PER_MIN) {
      modChatRateWindow.set(chatJid, arr);
      return false;
    }
    arr.push(now);
    modChatRateWindow.set(chatJid, arr);
  }

  modTriggerCooldown.set(trigKey, now);
  modChatPassiveCooldown.set(chatJid, now);
  return true;
}

/**
 * Serialize & pace outgoing moderation replies per chat with human-like typing delay
 * so WhatsApp never sees instantaneous burst replies from filters/notes/welcome.
 */
function enqueueModSend(chatJid, isGroup, presenceType, taskFn) {
  const prev = modChatQueue.get(chatJid) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const minGap = isGroup ? Math.max(2200, MOD_CHAT_COOLDOWN_MS - 800) : 900;
      const lastSent = modLastSentAt.get(chatJid) || 0;
      const elapsed = Date.now() - lastSent;
      if (elapsed < minGap) {
        await sleepMs(minGap - elapsed + randomJitterMs(150, 500));
      }

      const delayMs = isGroup
        ? randomJitterMs(MOD_REPLY_DELAY_MIN_MS, MOD_REPLY_DELAY_MAX_MS)
        : randomJitterMs(700, 1400);

      if (presenceType) {
        await sendPresenceTask(presenceType.sock, chatJid, presenceType.mode);
      }
      await sleepMs(delayMs);

      try {
        await taskFn();
      } finally {
        modLastSentAt.set(chatJid, Date.now());
        if (presenceType) {
          await sendPresenceTask(presenceType.sock, chatJid, "paused");
        }
      }
    });

  modChatQueue.set(chatJid, next);
  next.finally(() => {
    if (modChatQueue.get(chatJid) === next) modChatQueue.delete(chatJid);
  });
  return next;
}

async function sendPresenceTask(sock, jid, mode) {
  try {
    await sendPresence(sock, jid, mode);
  } catch {
    // ignore presence errors
  }
}

// --- Persistent Moderation Media Storage ---
function sanitizeDirSegment(raw) {
  return String(raw || "chat").replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 64) || "chat";
}

function getMediaKindBadge(entry) {
  if (!entry || typeof entry !== "object" || !entry.media) return "";
  const m = entry.media;
  if (m.kind === "sticker") {
    if (m.soundAudioPath) return m.isAnimated ? " _(stiker animasi bersuara 🔊)_" : " _(stiker bersuara 🔊)_";
    return m.isAnimated ? " _(stiker animasi)_" : " _(stiker)_";
  }
  if (m.kind === "image") return " _(foto)_";
  if (m.kind === "video") return m.gifPlayback ? " _(gif)_" : " _(video)_";
  if (m.kind === "audio") return m.ptt ? " _(vn)_" : " _(audio)_";
  if (m.kind === "document") return " _(dokumen)_";
  return " _(media)_";
}

async function persistModerationMedia(sock, msg, chatJid, prefix) {
  const downloaded = await downloadTargetMedia(sock, msg, {
    allowSelf: true,
    allowQuoted: true,
    prefix: "mod_in",
  });
  if (!downloaded) return null;

  try {
    const chatDir = path.join(SAVED_MEDIA_DIR, sanitizeDirSegment(chatJid));
    fs.mkdirSync(chatDir, { recursive: true });

    const ext = path.extname(downloaded.filePath) || ".bin";
    const safePrefix = String(prefix || "mod").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 28) || "mod";
    const baseName = `${safePrefix}_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const destName = `${baseName}${ext}`;
    const destPath = path.join(chatDir, destName);

    fs.copyFileSync(downloaded.filePath, destPath);

    let soundAudioPath = "";
    let soundEmoji = "";
    let soundSeconds = 0;
    if (downloaded.kind === "sticker") {
      const soundTarget = resolveSoundStickerTarget(msg, { allowSelf: true, allowQuoted: true });
      if (soundTarget) {
        try {
          const audioBuf = await downloadSoundStickerAudio(sock, soundTarget);
          if (audioBuf && audioBuf.length) {
            soundAudioPath = path.join(chatDir, `${baseName}_sound.ogg`);
            fs.writeFileSync(soundAudioPath, audioBuf);
            soundEmoji = soundTarget.emoji || "🎵";
            soundSeconds = soundTarget.seconds || 3;
          }
        } catch (err) {
          console.warn("[Moderation] Failed downloading Sound Sticker audio:", err?.message || err);
        }
      }
    }

    return {
      filePath: destPath,
      kind: downloaded.kind,
      mime: downloaded.mime || "",
      fileName: downloaded.fileName || destName,
      ptt: Boolean(downloaded.ptt),
      gifPlayback: Boolean(downloaded.gifPlayback),
      isAnimated: Boolean(downloaded.isAnimated),
      ...(soundAudioPath ? { soundAudioPath, soundEmoji, soundSeconds } : {}),
    };
  } finally {
    if (downloaded.jobDir) safeRmDir(downloaded.jobDir);
  }
}

function normalizeModEntry(raw, textField = "reply") {
  if (typeof raw === "string") {
    return { type: "text", text: raw, media: null };
  }
  if (!raw || typeof raw !== "object") {
    return { type: "text", text: "", media: null };
  }
  const text = String(raw[textField] ?? raw.text ?? raw.reply ?? raw.message ?? "");
  const media = raw.media && raw.media.filePath ? raw.media : null;
  return {
    type: media ? "media" : "text",
    text,
    media,
  };
}

// --- Placeholder Fillings (matches Telegram moderation.py + legacy WA {user}/{group}) ---
function renderFillings(templateText, { senderJid = "", senderName = "", chatTitle = "", participants = null } = {}) {
  if (!templateText) return { text: "", mentions: [] };

  const mentions = [];
  let userMentionText = "";
  let first = "";
  let last = "";
  let fullname = "";
  let idStr = "";

  if (Array.isArray(participants) && participants.length > 0) {
    for (const p of participants) {
      if (p) mentions.push(p);
    }
    const tags = participants.map((p) => `@${jidToNumber(p) || "user"}`);
    userMentionText = tags.join(", ");
    first = userMentionText;
    fullname = userMentionText;
    idStr = jidToNumber(participants[0]) || "";
  } else {
    const resolvedPn = resolveLidToPn(senderJid) || senderJid;
    const num = jidToNumber(resolvedPn) || jidToNumber(senderJid);
    idStr = num;
    const cleanName = String(senderName || "").trim();
    if (cleanName && !cleanName.startsWith("+")) {
      const parts = cleanName.split(/\s+/);
      first = parts[0] || cleanName;
      last = parts.slice(1).join(" ");
      fullname = cleanName;
    } else {
      first = num ? `@${num}` : "User";
      fullname = first;
    }
    userMentionText = num ? `@${num}` : first;
  }

  const groupLabel = chatTitle || "grup ini";
  const usesMentionTag = /\{(mention|user|username)\}/i.test(templateText);
  if (usesMentionTag && !mentions.length && senderJid) {
    mentions.push(senderJid);
  }

  const out = String(templateText)
    .replace(/\{first\}/gi, first)
    .replace(/\{last\}/gi, last)
    .replace(/\{fullname\}/gi, fullname)
    .replace(/\{username\}/gi, userMentionText)
    .replace(/\{mention\}/gi, userMentionText)
    .replace(/\{user\}/gi, userMentionText)
    .replace(/\{chatname\}/gi, groupLabel)
    .replace(/\{group\}/gi, groupLabel)
    .replace(/\{id\}/gi, idStr);

  return { text: out, mentions };
}

async function sendStoredModEntry(sock, chatJid, entryObj, { quoted = undefined, fillingsCtx = null } = {}) {
  const rendered = fillingsCtx
    ? renderFillings(entryObj.text, fillingsCtx)
    : { text: entryObj.text || "", mentions: [] };
  const text = rendered.text;
  const mentions = rendered.mentions;

  if (entryObj.media?.filePath && fs.existsSync(entryObj.media.filePath)) {
    const m = entryObj.media;
    if (m.kind === "sticker" && m.soundAudioPath && fs.existsSync(m.soundAudioPath)) {
      const sent = await sendSoundSticker(sock, chatJid, m.filePath, m.soundAudioPath, {
        quoted,
        emoji: m.soundEmoji || "🎵",
        seconds: m.soundSeconds || 3,
        isAnimated: typeof m.isAnimated === "boolean" ? m.isAnimated : undefined,
      });
      if (text) {
        const mentionObj = Array.isArray(mentions) && mentions.length ? { mentions } : {};
        await sock.sendMessage(chatJid, { text, ...mentionObj }, { quoted: sent || quoted });
      }
      return sent;
    }
    return sendMediaFile(sock, chatJid, m.filePath, {
      quoted,
      caption: text || "",
      asSticker: m.kind === "sticker",
      ptt: Boolean(m.ptt),
      gifPlayback: Boolean(m.gifPlayback),
      forceDoc: m.kind === "document",
      fileName: m.fileName || "",
      mimetype: m.mime || "",
      mentions,
    });
  }

  if (text) {
    const payload = mentions.length ? { text, mentions } : { text };
    return sock.sendMessage(chatJid, payload, quoted ? { quoted } : {});
  }
  return null;
}

async function getGroupSubjectSafe(sock, chatJid, isGroup) {
  if (!isGroup) return "chat ini";
  try {
    const meta = await sock.groupMetadata(chatJid);
    return meta?.subject || "grup ini";
  } catch {
    return "grup ini";
  }
}

// --- Rose / Telegram-Exact Filter Trigger Parser & Unicode Word-Boundary Matcher ---
export function parseFilterTriggers(raw) {
  const s = String(raw || "").trim();
  if (!s) return { triggers: null, rest: "" };

  // Multi-trigger syntax: (a, b, "c d") reply
  if (s.startsWith("(")) {
    const close = s.indexOf(")");
    if (close === -1) return { triggers: null, rest: "" };
    const inner = s.slice(1, close);
    const rest = s.slice(close + 1).replace(/^\s*\|\s*/, "").trim();
    const triggers = [];
    const re = /\s*"([^"]+)"|([^,]+)/g;
    let m;
    while ((m = re.exec(inner)) !== null) {
      const val = (m[1] || m[2] || "").trim().toLowerCase();
      if (val) triggers.push(val);
    }
    return triggers.length ? { triggers: [...new Set(triggers)], rest } : { triggers: null, rest: "" };
  }

  // Quoted phrase syntax: "frasa panjang" reply
  if (s.startsWith('"')) {
    const m = s.match(/^"([^"]+)"\s*([\s\S]*)$/);
    if (!m) return { triggers: null, rest: "" };
    const trig = m[1].trim().toLowerCase();
    const rest = (m[2] || "").replace(/^\|\s*/, "").trim();
    return trig ? { triggers: [trig], rest } : { triggers: null, rest: "" };
  }

  // Legacy WA pipe syntax: kata kunci | balasan
  if (s.includes("|")) {
    const idx = s.indexOf("|");
    const trig = s.slice(0, idx).trim().toLowerCase();
    const rest = s.slice(idx + 1).trim();
    return trig ? { triggers: [trig], rest } : { triggers: null, rest: "" };
  }

  // Standard single-word syntax: kata balasan
  const m = s.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  if (!m) return { triggers: null, rest: "" };
  return { triggers: [m[1].toLowerCase()], rest: (m[2] || "").trim() };
}

const URL_STRIP_RE = /https?:\/\/\S+|www\.\S+/gi;
const WORD_CHAR_RE = /^[\p{L}\p{N}_]$/u;
const compiledTriggerCache = new Map();

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getCompiledTriggerRegex(trig) {
  let re = compiledTriggerCache.get(trig);
  if (re) return re;
  const chars = Array.from(trig);
  const left = chars.length && WORD_CHAR_RE.test(chars[0]) ? "(?<![\\p{L}\\p{N}_])" : "";
  const right = chars.length && WORD_CHAR_RE.test(chars[chars.length - 1]) ? "(?![\\p{L}\\p{N}_])" : "";
  re = new RegExp(`${left}${escapeRegex(trig)}${right}`, "iu");
  if (compiledTriggerCache.size > 512) {
    const oldest = compiledTriggerCache.keys().next().value;
    if (oldest) compiledTriggerCache.delete(oldest);
  }
  compiledTriggerCache.set(trig, re);
  return re;
}

export function filterMatches(trigger, messageText) {
  if (!trigger || !messageText) return false;
  const trig = String(trigger).trim().toLowerCase();
  if (!trig) return false;
  const msgLower = String(messageText).toLowerCase();

  if (trig.startsWith("exact:")) {
    const target = trig.slice("exact:".length).trim();
    return Boolean(target) && msgLower.trim() === target;
  }

  if (trig.startsWith("prefix:")) {
    const target = trig.slice("prefix:".length).trim();
    if (!target) return false;
    const chars = Array.from(target);
    const right = chars.length && WORD_CHAR_RE.test(chars[chars.length - 1]) ? "(?![\\p{L}\\p{N}_])" : "";
    return new RegExp(`^\\s*${escapeRegex(target)}${right}`, "iu").test(msgLower);
  }

  if (trig.startsWith("contains:")) {
    const target = trig.slice("contains:".length).trim();
    return Boolean(target) && msgLower.includes(target);
  }

  // Avoid false triggers from words embedded inside URLs unless trigger itself is URL-like
  let haystack = msgLower;
  if (!trig.includes("http") && !trig.includes("://") && !trig.includes(".")) {
    haystack = haystack.replace(URL_STRIP_RE, " ");
  }
  return getCompiledTriggerRegex(trig).test(haystack);
}

// =========================================================================
// --- COMMAND HANDLERS: FILTERS, NOTES, WELCOME, MODDELAY ---
// =========================================================================

export async function handleFilterCommands(sock, msg, cmd, argsText, senderJid, isGroup, isOwner) {
  const jid = msg.key.remoteJid;
  const scope = isGroup ? "grup ini" : "chat ini";

  if (cmd === "filters") {
    const map = getChatFilters(jid);
    const entries = Object.entries(map).sort((a, b) => a[0].localeCompare(b[0]));
    if (!entries.length) {
      await sock.sendMessage(jid, { text: `ℹ️ Belum ada filter aktif di ${scope}.` }, { quoted: msg });
      return;
    }
    const listing = entries.map(([k, v]) => `• \`${k}\`${getMediaKindBadge(v)}`).join("\n");
    await sock.sendMessage(
      jid,
      { text: `📋 *Filter Aktif di ${scope} (${entries.length}):*\n${listing}` },
      { quoted: msg }
    );
    return;
  }

  const perm = await requireAdminOrOwner(sock, msg, senderJid, isGroup, isOwner);
  if (!perm.ok) return;

  if (cmd === "stopall") {
    clearAllChatFilters(jid);
    await sock.sendMessage(jid, { text: `🗑️ Semua filter di ${scope} sudah dihapus.` }, { quoted: msg });
    return;
  }

  if (cmd === "stop") {
    const trimmed = argsText.trim();
    if (!trimmed) {
      await sock.sendMessage(jid, { text: '⚠️ Format: `/stop <kata>` atau `/stop "frasa"`' }, { quoted: msg });
      return;
    }
    const parsed = parseFilterTriggers(`${trimmed} x`);
    const trig = parsed.triggers?.[0] || trimmed.toLowerCase();
    const ok = removeChatFilter(jid, trig);
    await sock.sendMessage(
      jid,
      { text: ok ? `🗑️ Filter \`${trig}\` dihapus.` : `❌ Filter \`${trig}\` tidak ditemukan di ${scope}.` },
      { quoted: msg }
    );
    return;
  }

  // /filter <trigger(s)> [reply] (with optional attached or replied media: sticker/photo/video/GIF/VN/audio/doc!)
  if (!argsText.trim()) {
    await sock.sendMessage(
      jid,
      {
        text:
          "⚠️ *Panduan Penggunaan Filter*\n\n" +
          "• `/filter <kata> <balasan>` (atau `/filter kata | balasan`)\n" +
          '• `/filter "frasa panjang" balasan`\n' +
          '• `/filter (hi, halo, "selamat pagi") balasan`\n' +
          "• *Mode presisi:* `exact:kata`, `prefix:kata`, `contains:kata`\n" +
          "• *Dukung Media Penuh:* Kirim atau reply *stiker, foto, video, GIF, VN, audio, atau dokumen* lalu ketik `/filter <kata> [caption opsional]`!\n\n" +
          "_Placeholder:_ `{first}`, `{fullname}`, `{mention}`, `{chatname}`, `{id}`",
      },
      { quoted: msg }
    );
    return;
  }

  const { triggers, rest } = parseFilterTriggers(argsText);
  if (!triggers?.length) {
    await sock.sendMessage(jid, { text: "❌ Format filter tidak valid. Silakan periksa kembali." }, { quoted: msg });
    return;
  }

  const ctx = extractContextInfo(msg.message);
  let savedReply = rest.trim();
  if (!savedReply && ctx?.quotedMessage) {
    savedReply = extractMessageText(ctx.quotedMessage).trim();
  }

  const savedMedia = await persistModerationMedia(sock, msg, jid, `filter_${triggers[0]}`);
  if (!savedMedia && !savedReply) {
    await sock.sendMessage(
      jid,
      { text: "❌ Balasannya mana? Kasih teks balasan atau kirim/reply pesan/stiker/media." },
      { quoted: msg }
    );
    return;
  }

  const entry = savedMedia
    ? { type: "media", reply: savedReply || "", media: savedMedia }
    : { type: "text", reply: savedReply };

  for (const t of triggers) {
    setChatFilter(jid, t, entry);
  }

  const shown = triggers.map((t) => `\`${t}\``).join(", ");
  const badge = getMediaKindBadge(entry);
  await sock.sendMessage(
    jid,
    { text: `✅ Filter berhasil disimpan permanen untuk: ${shown}${badge}` },
    { quoted: msg }
  );
}

function buildQuotedMessageObj(msg) {
  const ctx = extractContextInfo(msg.message);
  if (ctx?.stanzaId && ctx?.quotedMessage) {
    return {
      key: {
        remoteJid: msg.key.remoteJid,
        id: ctx.stanzaId,
        participant: ctx.participant || undefined,
        fromMe: false,
      },
      message: ctx.quotedMessage,
    };
  }
  return msg;
}

async function deliverNote(sock, msg, name, { silentIfMissing = false, senderJid = "", senderName = "", isGroup = false, isPassive = false } = {}) {
  const jid = msg.key.remoteJid;
  const cleanName = String(name || "").replace(/^#/, "").trim().toLowerCase();
  if (!cleanName || cleanName.startsWith("__")) return false;

  if (!getNoteReplySetting(jid)) return false;

  const map = getChatNotes(jid);
  const rawNote = map[cleanName];
  if (!rawNote) {
    if (!silentIfMissing) {
      await sock.sendMessage(jid, { text: `❌ Note \`${cleanName}\` tidak ditemukan.` }, { quoted: msg });
    }
    return false;
  }

  // Apply WhatsApp anti-spam cooldown & pacing on #note / /get delivery!
  if (!canFirePassiveTrigger(jid, "note", cleanName, isGroup)) {
    return true;
  }

  const entry = normalizeModEntry(rawNote, "text");
  const chatTitle = await getGroupSubjectSafe(sock, jid, isGroup);
  const quotedTarget = buildQuotedMessageObj(msg);
  const presenceMode = entry.media?.ptt ? "recording" : "composing";

  await enqueueModSend(jid, isGroup, { sock, mode: presenceMode }, async () => {
    await sendStoredModEntry(sock, jid, entry, {
      quoted: quotedTarget,
      fillingsCtx: { senderJid, senderName, chatTitle },
    });
  });
  return true;
}

export async function handleNoteCommands(sock, msg, cmd, argsText, senderJid, senderName, isGroup, isOwner) {
  const jid = msg.key.remoteJid;
  const scope = isGroup ? "grup ini" : "chat ini";

  if (cmd === "notes") {
    if (!getNoteReplySetting(jid)) return;
    const map = getChatNotes(jid);
    const entries = Object.entries(map)
      .filter(([k]) => !k.startsWith("__"))
      .sort((a, b) => a[0].localeCompare(b[0]));
    if (!entries.length) {
      await sock.sendMessage(jid, { text: `ℹ️ Belum ada note di ${scope}.` }, { quoted: msg });
      return;
    }
    const listing = entries.map(([k, v]) => `• \`#${k}\`${getMediaKindBadge(v)}`).join("\n");
    await sock.sendMessage(
      jid,
      { text: `📋 *Note Tersimpan di ${scope} (${entries.length}):*\n${listing}\n\n_Ambil dengan \`#nama\` atau \`/get nama\`._` },
      { quoted: msg }
    );
    return;
  }

  if (cmd === "get") {
    const key = argsText.trim().split(/\s+/)[0] || "";
    if (!key) {
      await sock.sendMessage(jid, { text: "⚠️ Format: `/get <nama_note>` atau ketik `#nama_note`" }, { quoted: msg });
      return;
    }
    await deliverNote(sock, msg, key, { silentIfMissing: false, senderJid, senderName, isGroup, isPassive: false });
    return;
  }

  const perm = await requireAdminOrOwner(sock, msg, senderJid, isGroup, isOwner);
  if (!perm.ok) return;

  if (cmd === "notereply" || cmd === "notesreply") {
    const arg = argsText.trim().toLowerCase();
    if (!arg) {
      const cur = getNoteReplySetting(jid);
      const statusStr = cur ? "🟢 AKTIF (merespons #note, /get, /notes)" : "🔴 NONAKTIF (silent / tidak merespons note)";
      await sock.sendMessage(
        jid,
        { text: `ℹ️ *Status Note Reply:* ${statusStr}\n\nGunakan \`/notereply on\` atau \`/notereply off\`.` },
        { quoted: msg }
      );
      return;
    }
    if (!["on", "off"].includes(arg)) {
      await sock.sendMessage(jid, { text: "⚠️ Format: `/notereply on` atau `/notereply off`" }, { quoted: msg });
      return;
    }
    const enable = arg === "on";
    setNoteReplySetting(jid, enable);
    await sock.sendMessage(
      jid,
      {
        text: enable
          ? "✅ Note Reply *diaktifkan*. Bot akan kembali merespons `#note`, `/get`, dan `/notes`."
          : "✅ Note Reply *dinonaktifkan*. Bot tidak akan merespons `#note`, `/get`, maupun `/notes` di chat ini.",
      },
      { quoted: msg }
    );
    return;
  }

  if (cmd === "clear") {
    const key = argsText.trim().replace(/^#/, "").split(/\s+/)[0]?.toLowerCase() || "";
    if (!key || key.startsWith("__")) {
      await sock.sendMessage(jid, { text: "⚠️ Format: `/clear <nama_note>`" }, { quoted: msg });
      return;
    }
    const ok = removeChatNote(jid, key);
    await sock.sendMessage(
      jid,
      { text: ok ? `🗑️ Note \`#${key}\` berhasil dihapus.` : `❌ Note \`#${key}\` tidak ditemukan.` },
      { quoted: msg }
    );
    return;
  }

  // /save <name> [text] (attach or reply sticker/photo/video/GIF/VN/audio/doc!)
  const trimmed = argsText.trim();
  const m = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  const name = m ? m[1].replace(/^#/, "").toLowerCase() : "";
  let savedText = m ? (m[2] || "").trim() : "";

  if (!name) {
    await sock.sendMessage(
      jid,
      {
        text:
          "⚠️ *Panduan Simpan Note*\n\n" +
          "• `/save <nama> <isi teks>`\n" +
          "• Atau kirim/reply *stiker, foto, video, GIF, VN, audio, dokumen* + `/save <nama> [caption opsional]`",
      },
      { quoted: msg }
    );
    return;
  }
  if (name.startsWith("__")) {
    await sock.sendMessage(jid, { text: "❌ Nama note tidak boleh diawali dengan garis bawah (`__`)." }, { quoted: msg });
    return;
  }

  const ctx = extractContextInfo(msg.message);
  if (!savedText && ctx?.quotedMessage) {
    savedText = extractMessageText(ctx.quotedMessage).trim();
  }

  const savedMedia = await persistModerationMedia(sock, msg, jid, `note_${name}`);
  if (!savedMedia && !savedText) {
    await sock.sendMessage(jid, { text: "❌ Isi note-nya mana? Kasih teks atau kirim/reply pesan/stiker/media." }, { quoted: msg });
    return;
  }

  const entry = savedMedia
    ? { type: "media", text: savedText || "", media: savedMedia }
    : { type: "text", text: savedText };

  setChatNote(jid, name, entry);
  const badge = getMediaKindBadge(entry);
  await sock.sendMessage(
    jid,
    { text: `✅ Note \`#${name}\`${badge} tersimpan permanen.\nAmbil lagi pakai \`/get ${name}\` atau \`#${name}\`.` },
    { quoted: msg }
  );
}

export async function handleWelcomeCommands(sock, msg, cmd, argsText, senderJid, senderName, isGroup, isOwner) {
  const jid = msg.key.remoteJid;
  if (!isGroup) {
    await sock.sendMessage(jid, { text: "⚠️ Perintah welcome hanya bisa dipakai di grup." }, { quoted: msg });
    return;
  }

  if (cmd === "welcome") {
    const arg = argsText.trim().toLowerCase();
    const cfg = getWelcomeConfig(jid);

    if (arg === "on" || arg === "off") {
      const perm = await requireAdminOrOwner(sock, msg, senderJid, isGroup, isOwner);
      if (!perm.ok) return;
      setWelcomeConfig(jid, { enabled: arg === "on" });
      await sock.sendMessage(
        jid,
        { text: arg === "on" ? "✅ Welcome message berhasil *diaktifkan*." : "🔕 Welcome message berhasil *dinonaktifkan*." },
        { quoted: msg }
      );
      return;
    }

    if (arg === "noformat") {
      const rawText = cfg.message || DEFAULT_WELCOME_TEXT;
      await sock.sendMessage(
        jid,
        { text: `👋 *Status Welcome:* ${cfg.enabled ? "🟢 AKTIF" : "🔴 NONAKTIF"}${getMediaKindBadge(cfg)}\n\`\`\`\n${rawText}\n\`\`\`` },
        { quoted: msg }
      );
      return;
    }

    // Preview welcome message (with media if set)
    const chatTitle = await getGroupSubjectSafe(sock, jid, true);
    const entry = normalizeModEntry(cfg, "message");
    await sock.sendMessage(
      jid,
      {
        text:
          `👋 *Status Welcome:* ${cfg.enabled ? "🟢 AKTIF" : "🔴 NONAKTIF"}${getMediaKindBadge(cfg)}\n` +
          `• \`/welcome on\` | \`/welcome off\` | \`/welcome noformat\`\n` +
          `• \`/setwelcome <teks>\` (atau reply/kirim media)\n` +
          `• \`/resetwelcome\``,
      },
      { quoted: msg }
    );
    if (entry.media || entry.text) {
      await sendStoredModEntry(sock, jid, entry, {
        fillingsCtx: { senderJid, senderName, chatTitle },
      });
    }
    return;
  }

  const perm = await requireAdminOrOwner(sock, msg, senderJid, isGroup, isOwner);
  if (!perm.ok) return;

  if (cmd === "resetwelcome") {
    resetWelcomeConfig(jid);
    await sock.sendMessage(jid, { text: "✅ Welcome message dikembalikan ke default." }, { quoted: msg });
    return;
  }

  if (cmd === "setwelcome") {
    const ctx = extractContextInfo(msg.message);
    let savedText = argsText.trim();
    if (!savedText && ctx?.quotedMessage) {
      savedText = extractMessageText(ctx.quotedMessage).trim();
    }
    const savedMedia = await persistModerationMedia(sock, msg, jid, "welcome");

    if (!savedMedia && !savedText) {
      await sock.sendMessage(
        jid,
        {
          text:
            "⚠️ *Panduan Set Welcome*\n\n" +
            "• `/setwelcome <teks>`\n" +
            "• Atau kirim/reply *stiker, foto, video, GIF, VN, dokumen* + `/setwelcome [teks opsional]`\n\n" +
            "*Placeholder yang didukung:*\n" +
            "`{first}`, `{last}`, `{fullname}`, `{username}`, `{mention}`, `{user}`, `{chatname}`, `{group}`, `{id}`",
        },
        { quoted: msg }
      );
      return;
    }

    const updated = setWelcomeConfig(jid, {
      enabled: true,
      type: savedMedia ? "media" : "text",
      message: savedText || "",
      media: savedMedia || null,
    });
    await sock.sendMessage(
      jid,
      { text: `✅ Welcome message disimpan permanen & *diaktifkan*!${getMediaKindBadge(updated)}` },
      { quoted: msg }
    );
  }
}

export async function handleModDelayCommand(sock, msg, argsText, senderJid, isGroup, isOwner) {
  const jid = msg.key.remoteJid;
  const perm = await requireAdminOrOwner(sock, msg, senderJid, isGroup, isOwner);
  if (!perm.ok) return;

  const arg = argsText.trim().toLowerCase();
  if (!arg) {
    const curTrigSec = (getEffectiveTriggerCooldownMs(jid, isGroup) / 1000).toFixed(1);
    const minDelay = (MOD_REPLY_DELAY_MIN_MS / 1000).toFixed(1);
    const maxDelay = (MOD_REPLY_DELAY_MAX_MS / 1000).toFixed(1);
    const chatCd = (MOD_CHAT_COOLDOWN_MS / 1000).toFixed(1);
    await sock.sendMessage(
      jid,
      {
        text:
          "⏱️ *Pengaturan Jeda Anti-Spam Moderasi*\n\n" +
          `• Jeda ketik acak: *${minDelay}–${maxDelay} detik*\n` +
          `• Cooldown per trigger (filter/#note): *${curTrigSec} detik*\n` +
          `• Jeda minimal antar balasan pasif: *${chatCd} detik*\n` +
          `• Batas maksimal per menit (grup): *${MOD_RATE_LIMIT_PER_MIN} balasan/menit*\n\n` +
          "_Ubah cooldown trigger:_ `/moddelay <3-120>` atau `/moddelay reset`",
      },
      { quoted: msg }
    );
    return;
  }

  if (arg === "reset" || arg === "default") {
    updateChatSettings(jid, { modCooldownMs: 0 });
    await sock.sendMessage(
      jid,
      { text: `✅ Cooldown trigger di-reset ke default (*${(MOD_TRIGGER_COOLDOWN_MS / 1000).toFixed(0)} detik*).` },
      { quoted: msg }
    );
    return;
  }

  const sec = parseFloat(arg);
  if (Number.isNaN(sec) || sec < 3 || sec > 120) {
    await sock.sendMessage(jid, { text: "⚠️ Masukkan angka jeda antara *3* sampai *120* detik (contoh: `/moddelay 10`)." }, { quoted: msg });
    return;
  }

  updateChatSettings(jid, { modCooldownMs: Math.round(sec * 1000) });
  await sock.sendMessage(
    jid,
    { text: `✅ Cooldown anti-spam filter & #note di chat ini diatur ke *${sec} detik* per trigger.` },
    { quoted: msg }
  );
}

export async function handleKickBanCommand(sock, msg, argsText, senderJid, isGroup, isOwner) {
  const jid = msg.key.remoteJid;
  if (!isGroup) {
    await sock.sendMessage(jid, { text: "ℹ️ Perintah ini hanya berlaku di grup." }, { quoted: msg });
    return;
  }
  const st = await getGroupAdminStatus(sock, jid, senderJid);
  if (!isOwner && !st.isSenderAdmin) {
    await sock.sendMessage(jid, { text: "🔒 Hanya Admin grup atau Owner yang bisa mengeluarkan member." }, { quoted: msg });
    return;
  }
  if (!st.isBotAdmin) {
    await sock.sendMessage(jid, { text: "⚠️ Jadikan bot sebagai *Admin grup* dulu biar bisa kick member!" }, { quoted: msg });
    return;
  }

  const target = resolveTargetJidOrNumber(msg, argsText);
  if (!target?.jid) {
    await sock.sendMessage(jid, { text: "ℹ️ Reply pesan atau @mention target yang ingin dikeluarkan." }, { quoted: msg });
    return;
  }

  try {
    await sock.groupParticipantsUpdate(jid, [target.jid], "remove");
    await sock.sendMessage(
      jid,
      { text: `👢 @${target.num} telah dikeluarkan dari grup.`, mentions: [target.jid] },
      { quoted: msg }
    );
  } catch (err) {
    await sock.sendMessage(jid, { text: `❌ Gagal mengeluarkan member: ${err.message}` }, { quoted: msg });
  }
}

export async function handleTagCommands(sock, msg, cmd, argsText, senderJid, isGroup, isOwner) {
  const jid = msg.key.remoteJid;
  if (!isGroup) {
    await sock.sendMessage(jid, { text: "ℹ️ Perintah tag hanya berlaku di grup." }, { quoted: msg });
    return;
  }
  const st = await getGroupAdminStatus(sock, jid, senderJid);
  if (!isOwner && !st.isSenderAdmin) {
    await sock.sendMessage(jid, { text: "🔒 Hanya Admin grup atau Owner yang bisa menggunakan tagall/hidetag." }, { quoted: msg });
    return;
  }
  const participants = (st.meta?.participants || []).map((p) => p.id).filter(Boolean);
  if (!participants.length) return;

  const ctx = extractContextInfo(msg.message);
  const body = argsText.trim() || (ctx?.quotedMessage ? extractMessageText(ctx.quotedMessage) : "") || "📣 Perhatian semuanya!";

  if (cmd === "hidetag") {
    await sock.sendMessage(jid, { text: body, mentions: participants });
    return;
  }

  // /tagall
  const tagLines = [
    `📣 *${body}*`,
    "",
    ...participants.map((p) => `• @${jidToNumber(p)}`),
  ];
  await sock.sendMessage(jid, { text: tagLines.join("\n"), mentions: participants }, { quoted: msg });
}

// =========================================================================
// --- PASSIVE TRIGGERS (#note & filters) + BATCHED WELCOME EVENT ---
// =========================================================================

export async function handlePassiveTriggers(sock, msg, text, senderJid = "", senderName = "", isGroup = false) {
  const jid = msg.key.remoteJid;
  const trimmed = String(text || "").trim();
  if (!trimmed) return false;

  // 1. #note trigger (exact single-token hashtag like Telegram `^#(\S+)$`, respects /notereply)
  const hashMatch = trimmed.match(/^#(\S+)$/);
  if (hashMatch) {
    const delivered = await deliverNote(sock, msg, hashMatch[1], {
      silentIfMissing: true,
      senderJid,
      senderName,
      isGroup,
      isPassive: true,
    });
    if (delivered) return true;
  }

  // Ignore command prefixes & hashtags for keyword filters
  if (/^[/!.#]/.test(trimmed)) return false;

  // 2. Keyword filter trigger (longest/most-specific first, exact Unicode word-boundary, anti-spam paced!)
  const filters = getChatFilters(jid);
  const sortedEntries = Object.entries(filters).sort((a, b) => b[0].length - a[0].length);
  if (!sortedEntries.length) return false;

  for (const [trigger, rawEntry] of sortedEntries) {
    if (!trigger) continue;
    if (filterMatches(trigger, trimmed)) {
      if (!canFirePassiveTrigger(jid, "filter", trigger, isGroup)) {
        return true; // Matched but rate-limited/cooldown -> drop silently to prevent WA spam!
      }
      const entry = normalizeModEntry(rawEntry, "reply");
      const chatTitle = await getGroupSubjectSafe(sock, jid, isGroup);
      const presenceMode = entry.media?.ptt ? "recording" : "composing";

      await enqueueModSend(jid, isGroup, { sock, mode: presenceMode }, async () => {
        await sendStoredModEntry(sock, jid, entry, {
          quoted: msg,
          fillingsCtx: { senderJid, senderName, chatTitle },
        });
      });
      return true;
    }
  }
  return false;
}

export async function handleGroupParticipantsUpdate(sock, update) {
  try {
    if (update.action !== "add" || !update.id || !update.participants?.length) return;
    const groupJid = update.id;
    if (!isGroupModuleAllowed(groupJid, "moderation")) return;
    const cfg = getWelcomeConfig(groupJid);
    if (!cfg.enabled) return;

    // Debounce & batch rapid joins within 2.5s into ONE welcome message (anti-spam!)
    let batch = pendingWelcomeBatches.get(groupJid);
    if (!batch) {
      batch = { participants: new Set(), timer: null };
      pendingWelcomeBatches.set(groupJid, batch);
    }
    for (const p of update.participants) {
      const pJid = typeof p === "string" ? p : (p?.phoneNumber || p?.id || "");
      if (pJid) batch.participants.add(pJid);
    }
    if (batch.timer) clearTimeout(batch.timer);

    batch.timer = setTimeout(() => {
      pendingWelcomeBatches.delete(groupJid);
      const joined = Array.from(batch.participants);
      if (!joined.length) return;

      const freshCfg = getWelcomeConfig(groupJid);
      if (!freshCfg.enabled) return;

      enqueueModSend(groupJid, true, { sock, mode: freshCfg.media?.ptt ? "recording" : "composing" }, async () => {
        const chatTitle = await getGroupSubjectSafe(sock, groupJid, true);
        const entry = normalizeModEntry(freshCfg, "message");
        await sendStoredModEntry(sock, groupJid, entry, {
          fillingsCtx: { chatTitle, participants: joined },
        });
      }).catch((err) => console.error("[Welcome] Send error:", err.message));
    }, 2500);
  } catch (err) {
    console.error("[Welcome] Error:", err.message);
  }
}
