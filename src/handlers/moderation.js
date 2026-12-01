import { jidNormalizedUser } from "@whiskeysockets/baileys";
import {
  cleanDigits,
  jidToNumber,
  extractContextInfo,
  extractMessageText,
} from "../config.js";
import {
  ALL_PERM_MODULES,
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
  getWelcomeConfig,
  setWelcomeConfig,
  resetWelcomeConfig,
  recordLidMapping,
  resolveLidToPn,
  setReplySession,
} from "../store.js";
import {
  downloadTargetMedia,
  sendMediaFile,
  safeRmDir,
  react,
} from "../mediaSender.js";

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
          await sendMediaFile(sock, dest, media.filePath, {
            caption: annText,
            forceDoc: media.kind === "document",
          });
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

export async function handleFilterCommands(sock, msg, cmd, argsText, senderJid, isGroup, isOwner) {
  const jid = msg.key.remoteJid;

  if (cmd === "filters") {
    const map = getChatFilters(jid);
    const keys = Object.keys(map);
    if (!keys.length) {
      await sock.sendMessage(jid, { text: "📋 Belum ada filter aktif di chat ini." }, { quoted: msg });
      return;
    }
    await sock.sendMessage(
      jid,
      { text: `📋 *Daftar Filter (${keys.length}):*\n` + keys.map((k) => `• \`${k}\``).join("\n") },
      { quoted: msg }
    );
    return;
  }

  const perm = await requireAdminOrOwner(sock, msg, senderJid, isGroup, isOwner);
  if (!perm.ok) return;

  if (cmd === "stopall") {
    clearAllChatFilters(jid);
    await sock.sendMessage(jid, { text: "🧹 Semua filter di chat ini telah dihapus." }, { quoted: msg });
    return;
  }

  if (cmd === "stop") {
    const kw = argsText.trim().toLowerCase();
    if (!kw) {
      await sock.sendMessage(jid, { text: "ℹ️ Cara pakai: `/stop <kata_kunci>`" }, { quoted: msg });
      return;
    }
    const ok = removeChatFilter(jid, kw);
    await sock.sendMessage(
      jid,
      { text: ok ? `✅ Filter \`${kw}\` dihapus.` : `⚠️ Filter \`${kw}\` tidak ditemukan.` },
      { quoted: msg }
    );
    return;
  }

  // /filter <keyword> | <reply>  OR reply a message with `/filter <keyword>`
  const ctx = extractContextInfo(msg.message);
  let kw = "";
  let replyTxt = "";
  if (argsText.includes("|")) {
    const [left, ...rest] = argsText.split("|");
    kw = left.trim().toLowerCase();
    replyTxt = rest.join("|").trim();
  } else if (ctx?.quotedMessage && argsText.trim()) {
    kw = argsText.trim().toLowerCase();
    replyTxt = extractMessageText(ctx.quotedMessage);
  } else {
    const firstSpace = argsText.indexOf(" ");
    if (firstSpace !== -1) {
      kw = argsText.slice(0, firstSpace).trim().toLowerCase();
      replyTxt = argsText.slice(firstSpace + 1).trim();
    }
  }

  if (!kw || !replyTxt) {
    await sock.sendMessage(
      jid,
      { text: "ℹ️ Cara pakai:\n• `/filter halo | Halo juga bro!`\n• Atau reply pesan lalu ketik `/filter <kata_kunci>`" },
      { quoted: msg }
    );
    return;
  }

  setChatFilter(jid, kw, replyTxt);
  await sock.sendMessage(jid, { text: `✅ Filter \`${kw}\` disimpan!` }, { quoted: msg });
}

export async function handleNoteCommands(sock, msg, cmd, argsText, senderJid, isGroup, isOwner) {
  const jid = msg.key.remoteJid;

  if (cmd === "notes") {
    const map = getChatNotes(jid);
    const keys = Object.keys(map);
    if (!keys.length) {
      await sock.sendMessage(jid, { text: "📝 Belum ada catatan tersimpan di chat ini." }, { quoted: msg });
      return;
    }
    await sock.sendMessage(
      jid,
      { text: `📝 *Daftar Notes (${keys.length}):*\n` + keys.map((k) => `• \`#${k}\``).join("\n") + "\n\n_Ketik `#nama` atau `/get nama` untuk membuka._" },
      { quoted: msg }
    );
    return;
  }

  if (cmd === "get") {
    const key = argsText.trim().replace(/^#/, "").toLowerCase();
    const map = getChatNotes(jid);
    if (!key || !map[key]) {
      await sock.sendMessage(jid, { text: `⚠️ Note \`${key || "-"}\` tidak ditemukan.` }, { quoted: msg });
      return;
    }
    await sock.sendMessage(jid, { text: map[key] }, { quoted: msg });
    return;
  }

  const perm = await requireAdminOrOwner(sock, msg, senderJid, isGroup, isOwner);
  if (!perm.ok) return;

  if (cmd === "clear") {
    const key = argsText.trim().replace(/^#/, "").toLowerCase();
    const ok = key ? removeChatNote(jid, key) : false;
    await sock.sendMessage(
      jid,
      { text: ok ? `✅ Note \`#${key}\` dihapus.` : `⚠️ Note \`#${key || "-"}\` tidak ditemukan.` },
      { quoted: msg }
    );
    return;
  }

  // /save <name> <content> OR reply message with `/save <name>`
  const ctx = extractContextInfo(msg.message);
  let name = "";
  let content = "";
  if (ctx?.quotedMessage && argsText.trim() && !argsText.trim().includes(" ")) {
    name = argsText.trim().replace(/^#/, "").toLowerCase();
    content = extractMessageText(ctx.quotedMessage);
  } else {
    const sp = argsText.indexOf(" ");
    if (sp !== -1) {
      name = argsText.slice(0, sp).trim().replace(/^#/, "").toLowerCase();
      content = argsText.slice(sp + 1).trim();
    }
  }

  if (!name || !content) {
    await sock.sendMessage(
      jid,
      { text: "ℹ️ Cara pakai:\n• `/save rules Jangan spam ya!`\n• Atau reply pesan lalu ketik `/save rules`" },
      { quoted: msg }
    );
    return;
  }

  setChatNote(jid, name, content);
  await sock.sendMessage(jid, { text: `✅ Note \`#${name}\` berhasil disimpan!` }, { quoted: msg });
}

export async function handleWelcomeCommands(sock, msg, cmd, argsText, senderJid, isGroup, isOwner) {
  const jid = msg.key.remoteJid;
  if (!isGroup) {
    await sock.sendMessage(jid, { text: "ℹ️ Perintah welcome hanya untuk grup." }, { quoted: msg });
    return;
  }
  const perm = await requireAdminOrOwner(sock, msg, senderJid, isGroup, isOwner);
  if (!perm.ok) return;

  if (cmd === "resetwelcome") {
    resetWelcomeConfig(jid);
    await sock.sendMessage(jid, { text: "🔄 Pesan welcome di-reset ke default." }, { quoted: msg });
    return;
  }

  if (cmd === "setwelcome") {
    const txt = argsText.trim();
    if (!txt) {
      await sock.sendMessage(
        jid,
        { text: "ℹ️ Cara pakai: `/setwelcome Selamat datang {user} di {group}!`" },
        { quoted: msg }
      );
      return;
    }
    setWelcomeConfig(jid, { enabled: true, message: txt });
    await sock.sendMessage(jid, { text: `✅ Pesan welcome diperbarui & diaktifkan!\n\n_${txt}_` }, { quoted: msg });
    return;
  }

  // /welcome [on|off]
  const arg = argsText.trim().toLowerCase();
  const cfg = getWelcomeConfig(jid);
  if (arg === "on") {
    setWelcomeConfig(jid, { enabled: true });
    await sock.sendMessage(jid, { text: "✅ Welcome member baru *AKTIF*." }, { quoted: msg });
  } else if (arg === "off") {
    setWelcomeConfig(jid, { enabled: false });
    await sock.sendMessage(jid, { text: "🔕 Welcome member baru *NONAKTIF*." }, { quoted: msg });
  } else {
    await sock.sendMessage(
      jid,
      {
        text:
          `👋 *Status Welcome:* ${cfg.enabled ? "🟢 AKTIF" : "🔴 NONAKTIF"}\n` +
          `Pesan: _${cfg.message}_\n\n` +
          `• \`/welcome on\` / \`/welcome off\`\n` +
          `• \`/setwelcome <teks>\` (placeholder: \`{user}\`, \`{group}\`)\n` +
          `• \`/resetwelcome\``,
      },
      { quoted: msg }
    );
  }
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
// --- PASSIVE TRIGGERS (#note & filters) + WELCOME EVENT ---
// =========================================================================

export async function handlePassiveTriggers(sock, msg, text) {
  const jid = msg.key.remoteJid;
  const trimmed = text.trim();
  if (!trimmed) return false;

  // 1. #note trigger
  if (trimmed.startsWith("#") && trimmed.length > 1) {
    const noteKey = trimmed.slice(1).split(/\s+/)[0].toLowerCase();
    const notes = getChatNotes(jid);
    if (notes[noteKey]) {
      await sock.sendMessage(jid, { text: notes[noteKey] }, { quoted: msg });
      return true;
    }
  }

  // 2. Keyword filter trigger (whole-word case-insensitive match)
  const filters = getChatFilters(jid);
  const low = trimmed.toLowerCase();
  for (const [kw, replyTxt] of Object.entries(filters)) {
    if (!kw) continue;
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?:^|\\s)${escaped}(?:$|\\s|[.,!?])`, "i");
    if (low === kw || re.test(low)) {
      await sock.sendMessage(jid, { text: replyTxt }, { quoted: msg });
      return true;
    }
  }
  return false;
}

export async function handleGroupParticipantsUpdate(sock, update) {
  try {
    if (update.action !== "add" || !update.id || !update.participants?.length) return;
    const cfg = getWelcomeConfig(update.id);
    if (!cfg.enabled) return;

    let groupName = "Grup Ini";
    try {
      const meta = await sock.groupMetadata(update.id);
      if (meta?.subject) groupName = meta.subject;
    } catch {
      // ignore
    }

    const mentions = update.participants;
    const userTags = mentions.map((u) => `@${jidToNumber(u)}`).join(", ");
    const msgText = String(cfg.message || "")
      .replace(/\{user\}/gi, userTags)
      .replace(/\{group\}/gi, groupName);

    await sock.sendMessage(update.id, { text: msgText, mentions });
  } catch (err) {
    console.error("[Welcome] Error:", err.message);
  }
}
