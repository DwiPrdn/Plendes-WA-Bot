import {
  MAX_COOLDOWN_MS,
  jidToNumber,
  isOwnerJid,
  extractMessageText,
  extractContextInfo,
  extractSupportedUrls,
  parseCommand,
} from "../config.js";
import {
  isGroupModuleAllowed,
  getGroupPerm,
  markGroupNotified,
  isBlacklisted,
  shouldNotifyBlacklisted,
  touchKnownChat,
  getReplySession,
  isAiBotMessage,
  recordChatMemory,
  checkCooldown,
  recordLidMapping,
  resolveLidToPn,
} from "../store.js";

import {
  handleDownloadUrl,
  handleDownloadCommand,
  handleVidsetCommand,
  handleSpotifyCollectionReply,
} from "./downloader.js";
import { handleMusicCommand, handleMusicChoiceReply, handleYouTubeSearchPickReply } from "./music.js";
import {
  handleAiChat,
  handleAiVoice,
  handleAiDraw,
  handleSetStyle,
  handleStatusAi,
  handleResetAi,
} from "./ai.js";
import {
  handleStickerCommand,
  handleSoundStickerMixReply,
  handleToImgCommand,
  handleQuoteCommand,
} from "./stickers.js";
import {
  handleMirrorCommand,
  handleF1Command,
  handleMotoGPCommand,
  handleRacingMenuCommand,
  handleRacingReply,
  handlePraytimeCommand,
  handleStatsCommand,
  handlePingCommand,
  handleIdInfoCommand,
  handleHelpCommand,
} from "./utilities.js";
import {
  handlePermCommand,
  handlePermListCommand,
  handlePermManagerReply,
  handleAnnounceCommand,
  handleBlacklistCommand,
  handleBlacklistListCommand,
  handleFilterCommands,
  handleNoteCommands,
  handleWelcomeCommands,
  handleModDelayCommand,
  handleKickBanCommand,
  handleTagCommands,
  handlePassiveTriggers,
} from "./moderation.js";
import {
  handleSewaCommand,
  handleRentalPkgReply,
  tryHandlePaymentProof,
  handleBatalOrderCommand,
  handleMyBotCommand,
  handlePairCommand,
  handleRentalAdminCommand,
} from "./rental.js";

// Map every known command to its permission module
const CMD_MODULE = {
  dl: "downloader",
  download: "downloader",
  vidset: "downloader",
  msc: "music",
  music: "music",
  shazam: "music",
  aigm: "ai",
  ai: "ai",
  aigv: "ai",
  draw: "ai",
  setstyle: "ai",
  statusai: "ai",
  resetai: "ai",
  s: "stickers",
  sticker: "stickers",
  snatch: "stickers",
  stiker: "stickers",
  sa: "stickers",
  saudio: "stickers",
  stikeraudio: "stickers",
  stickeraudio: "stickers",
  qu: "stickers",
  q: "stickers",
  quote: "stickers",
  toimg: "stickers",
  mirror: "utilities",
  f1: "utilities",
  motogp: "utilities",
  mgp: "utilities",
  racing: "utilities",
  praytime: "utilities",
  sholat: "utilities",
  jadwalsholat: "utilities",
  stats: "utilities",
  ping: "utilities",
  help: "utilities",
  menu: "utilities",
  info: "utilities",
  id: "utilities",
  filter: "moderation",
  filters: "moderation",
  stop: "moderation",
  stopall: "moderation",
  save: "moderation",
  get: "moderation",
  notes: "moderation",
  clear: "moderation",
  notereply: "moderation",
  notesreply: "moderation",
  welcome: "moderation",
  setwelcome: "moderation",
  resetwelcome: "moderation",
  moddelay: "moderation",
  kick: "moderation",
  ban: "moderation",
  hidetag: "moderation",
  tagall: "moderation",
};

const RENTAL_ADMIN_CMDS = new Set([
  "setqris",
  "setpaynote",
  "setslot",
  "setprice",
  "orders",
  "bukti",
  "acc",
  "tolak",
  "clients",
  "addclient",
  "tier",
  "extend",
  "stopclient",
  "startclient",
  "putus",
  "logoutclient",
  "kickclient",
  "delclient",
]);
const RENTAL_CUSTOMER_CMDS = new Set([
  "ubot",
  "sewa",
  "beli",
  "order",
  "userbot",
  "mybot",
  "ceksewa",
  "pair",
  "relink",
  "batalorder",
]);
const OWNER_ALWAYS_CMDS = new Set([
  "perm", "permlist", "groups", "listgrup", "ann", "bc", "broadcast", "bl", "unbl", "bllist", "id", "info",
  ...RENTAL_ADMIN_CMDS,
]);

function formatTimeHHMM() {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jakarta",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date());
}

export async function handleIncomingMessage(sock, msg, botSentIds) {
  try {
    if (!msg?.message || !msg?.key?.remoteJid) return;
    const jid = msg.key.remoteJid;

    // Ignore WhatsApp Status broadcasts & newsletter channels
    if (jid === "status@broadcast" || jid.endsWith("@newsletter")) return;

    // Avoid infinite loops from messages sent by this bot itself
    if (msg.key.fromMe && botSentIds.has(msg.key.id)) return;

    const isGroup = jid.endsWith("@g.us");
    const senderJid = isGroup ? msg.key.participant || msg.key.remoteJid : msg.key.remoteJid;

    // Learn LID <-> Phone Number mappings from Baileys v6/v7 stanza attributes
    if (msg.key.senderLid && msg.key.senderPn) {
      recordLidMapping(msg.key.senderLid, msg.key.senderPn);
    }
    if (msg.key.participantLid && msg.key.participantPn) {
      recordLidMapping(msg.key.participantLid, msg.key.participantPn);
    }
    if (senderJid.endsWith("@lid")) {
      const altPn = msg.key.participantAlt || msg.key.remoteJidAlt || msg.key.participantPn || msg.key.senderPn;
      if (altPn && String(altPn).endsWith("@s.whatsapp.net")) {
        recordLidMapping(senderJid, altPn);
      }
    }

    let resolvedPn =
      msg.key.participantPn ||
      msg.key.senderPn ||
      msg.key.participantAlt ||
      msg.key.remoteJidAlt ||
      resolveLidToPn(senderJid) ||
      "";

    // If still an unmapped @lid inside a group, fetch groupMetadata once to learn all LID <-> PN pairs
    if (!resolvedPn && isGroup && senderJid.endsWith("@lid")) {
      try {
        const meta = await sock.groupMetadata(jid);
        for (const p of meta.participants || []) {
          if (p.lid && p.jid && p.jid.endsWith("@s.whatsapp.net")) {
            recordLidMapping(p.lid, p.jid);
          }
          if (p.id && p.id.endsWith("@lid") && p.jid && p.jid.endsWith("@s.whatsapp.net")) {
            recordLidMapping(p.id, p.jid);
          }
        }
        resolvedPn = resolveLidToPn(senderJid);
      } catch {
        // ignore metadata errors
      }
    }

    const senderNum = jidToNumber(resolvedPn || senderJid);
    const senderName = msg.pushName || (senderNum ? `+${senderNum}` : "User");
    const isOwner = isOwnerJid(senderJid, msg.key, resolvedPn);

    const text = extractMessageText(msg.message);
    const ctx = extractContextInfo(msg.message);
    const quotedId = ctx?.stanzaId || "";

    touchKnownChat(jid, isGroup ? "" : senderName);

    // Record chat memory for AI context & multi-quote (/qu N)
    if (text) {
      recordChatMemory(jid, {
        id: msg.key.id,
        senderJid,
        senderName,
        text,
        timeStr: formatTimeHHMM(),
        ts: Date.now(),
      });
    }

    const cmdObj = parseCommand(text);

    // 1. Blacklist enforcement (non-owners only)
    if (!isOwner && isBlacklisted(senderNum)) {
      if (cmdObj && shouldNotifyBlacklisted(senderNum)) {
        await sock.sendMessage(
          jid,
          { text: "🚫 Maaf, nomor kamu sedang diblokir dari penggunaan bot ini." },
          { quoted: msg }
        );
      }
      return;
    }

    // 2. Interactive Reply Sessions (Sound Sticker Mix [supports media-only replies!] + text pickers)
    if (quotedId && !cmdObj) {
      const session = getReplySession(quotedId);
      if (session && session.chatJid === jid) {
        if (!isGroup || !session.ownerNum || session.ownerNum === senderNum || isOwner) {
          if (session.type === "sound_sticker_mix") {
            await handleSoundStickerMixReply(sock, msg, text, session, quotedId);
            return;
          }
          if (text) {
            if (session.type === "spotify_collection") {
              await handleSpotifyCollectionReply(sock, msg, text, session, quotedId);
              return;
            }
            if (session.type === "music_choice") {
              await handleMusicChoiceReply(sock, msg, text, session, quotedId, senderNum);
              return;
            }
            if (session.type === "yt_search_pick") {
              await handleYouTubeSearchPickReply(sock, msg, text, session, quotedId, senderNum);
              return;
            }
            if (session.type === "racing_menu") {
              await handleRacingReply(sock, msg, text, session, quotedId);
              return;
            }
            if (session.type === "perm_manager") {
              await handlePermManagerReply(sock, msg, text, session, isOwner);
              return;
            }
            if (session.type === "rental_pkg_pick") {
              await handleRentalPkgReply(sock, msg, text, session, quotedId, senderNum, senderName);
              return;
            }
          }
        }
      }
    }

    // 2b. Auto-capture payment proof screenshot in DM for active unpaid rental orders
    if (!isGroup && !cmdObj) {
      if (await tryHandlePaymentProof(sock, msg, senderNum, senderName, isGroup)) {
        return;
      }
    }

    // 3. Explicit Bot Command Dispatch
    if (cmdObj) {
      const { cmd, argsText, args } = cmdObj;

      // Owner-always administrative commands
      if (OWNER_ALWAYS_CMDS.has(cmd)) {
        if (RENTAL_ADMIN_CMDS.has(cmd)) {
          return handleRentalAdminCommand(sock, msg, cmd, argsText, args, isOwner);
        }
        if (cmd === "perm") return handlePermCommand(sock, msg, args, isGroup, isOwner);
        if (cmd === "permlist" || cmd === "groups" || cmd === "listgrup") return handlePermListCommand(sock, msg, isOwner);
        if (cmd === "ann" || cmd === "bc" || cmd === "broadcast") return handleAnnounceCommand(sock, msg, argsText, isOwner);
        if (cmd === "bl") return handleBlacklistCommand(sock, msg, argsText, isOwner, false);
        if (cmd === "unbl") return handleBlacklistCommand(sock, msg, argsText, isOwner, true);
        if (cmd === "bllist") return handleBlacklistListCommand(sock, msg, isOwner);
        if (cmd === "id" || cmd === "info") {
          if (!isGroup || isOwner || isGroupModuleAllowed(jid, "utilities")) {
            return handleIdInfoCommand(sock, msg, senderJid, senderName, isGroup, isOwner);
          }
        }
      }

      // Customer Self-Service WA Userbot Rental commands (DM-focused)
      if (RENTAL_CUSTOMER_CMDS.has(cmd)) {
        if (!isOwner && !checkCooldown(`${jid}:${senderNum}:rental:${cmd}`, MAX_COOLDOWN_MS)) return;
        if (["ubot", "sewa", "beli", "order", "userbot"].includes(cmd)) {
          return handleSewaCommand(sock, msg, argsText, senderNum, senderName, isGroup);
        }
        if (cmd === "mybot" || cmd === "ceksewa") {
          return handleMyBotCommand(sock, msg, senderNum, isGroup);
        }
        if (cmd === "pair" || cmd === "relink") {
          return handlePairCommand(sock, msg, argsText, senderNum, isGroup, isOwner);
        }
        if (cmd === "batalorder") {
          return handleBatalOrderCommand(sock, msg, senderNum, isGroup);
        }
      }

      const requiredMod = CMD_MODULE[cmd];
      if (!requiredMod) {
        // Unknown / foreign bot command -> stay completely silent!
        return;
      }

      // Group permission enforcement (1x polite reminder per group until Owner enables)
      if (isGroup && !isGroupModuleAllowed(jid, requiredMod)) {
        const permState = getGroupPerm(jid);
        if (!permState.notified && (!permState.modules || permState.modules.length === 0)) {
          markGroupNotified(jid);
          await sock.sendMessage(
            jid,
            {
              text:
                "🔒 *Bot belum diaktifkan di grup ini.*\n" +
                "Owner dapat mengaktifkan dengan mengetik `/perm all` atau `/perm downloader stickers ai`.",
            },
            { quoted: msg }
          );
        }
        return;
      }

      // Anti-spam per-user cooldown (owners exempt)
      if (!isOwner && !checkCooldown(`${jid}:${senderNum}`, MAX_COOLDOWN_MS)) {
        return;
      }

      // Route to module handler
      switch (cmd) {
        case "dl":
        case "download":
          return handleDownloadCommand(sock, msg, argsText, senderNum);
        case "vidset":
          return handleVidsetCommand(sock, msg, argsText);

        case "msc":
        case "music":
        case "shazam":
          return handleMusicCommand(sock, msg, argsText, senderNum);

        case "aigm":
        case "ai":
          return handleAiChat(sock, msg, argsText, { senderNum, senderJid });
        case "aigv":
          return handleAiVoice(sock, msg, argsText, { senderNum, senderJid });
        case "draw":
          return handleAiDraw(sock, msg, argsText);
        case "setstyle":
          return handleSetStyle(sock, msg, argsText);
        case "statusai":
          return handleStatusAi(sock, msg, { senderNum, senderJid });
        case "resetai":
          return handleResetAi(sock, msg, { senderNum, senderJid });

        case "s":
        case "sticker":
        case "snatch":
        case "stiker":
          return handleStickerCommand(sock, msg, argsText, { senderNum });
        case "sa":
        case "saudio":
        case "stikeraudio":
        case "stickeraudio":
          return handleStickerCommand(sock, msg, argsText, { forceAudio: true, senderNum });
        case "qu":
        case "q":
        case "quote":
          return handleQuoteCommand(sock, msg, argsText, senderJid, senderName);
        case "toimg":
          return handleToImgCommand(sock, msg);

        case "mirror":
          return handleMirrorCommand(sock, msg, argsText);
        case "f1":
          return handleF1Command(sock, msg, argsText);
        case "motogp":
        case "mgp":
          return handleMotoGPCommand(sock, msg, argsText);
        case "racing":
          return handleRacingMenuCommand(sock, msg, senderNum);
        case "praytime":
        case "sholat":
        case "jadwalsholat":
          return handlePraytimeCommand(sock, msg, argsText);
        case "stats":
          return handleStatsCommand(sock, msg);
        case "ping":
          return handlePingCommand(sock, msg);
        case "help":
        case "menu":
          return handleHelpCommand(sock, msg);
        case "info":
        case "id":
          return handleIdInfoCommand(sock, msg, senderJid, senderName, isGroup, isOwner);

        case "filter":
        case "filters":
        case "stop":
        case "stopall":
          return handleFilterCommands(sock, msg, cmd, argsText, senderJid, isGroup, isOwner);

        case "save":
        case "get":
        case "notes":
        case "clear":
        case "notereply":
        case "notesreply":
          return handleNoteCommands(sock, msg, cmd, argsText, senderJid, senderName, isGroup, isOwner);

        case "welcome":
        case "setwelcome":
        case "resetwelcome":
          return handleWelcomeCommands(sock, msg, cmd, argsText, senderJid, senderName, isGroup, isOwner);

        case "moddelay":
          return handleModDelayCommand(sock, msg, argsText, senderJid, isGroup, isOwner);

        case "kick":
        case "ban":
          return handleKickBanCommand(sock, msg, argsText, senderJid, isGroup, isOwner);

        case "hidetag":
        case "tagall":
          return handleTagCommands(sock, msg, cmd, argsText, senderJid, isGroup, isOwner);

        default:
          return;
      }
    }

    // 4. Seamless Reply-to-AI Continuation (user replies directly to bot's AI message)
    if (quotedId && isAiBotMessage(quotedId)) {
      if (!isGroup || isGroupModuleAllowed(jid, "ai")) {
        if (isOwner || checkCooldown(`${jid}:${senderNum}:ai`, MAX_COOLDOWN_MS)) {
          await handleAiChat(sock, msg, text, { isReplyContinuation: true, senderNum, senderJid });
          return;
        }
      }
    }

    // 5. Universal 13-Platform Auto-Downloader
    if (text) {
      const urls = extractSupportedUrls(text);
      if (urls.length > 0) {
        const dlAllowed = !isGroup || isGroupModuleAllowed(jid, "downloader");
        if (dlAllowed) {
          // Anti-spam casual chat filter in groups (>15 words -> skip auto-dl)
          const wordCount = text.trim().split(/\s+/).length;
          if (!isGroup || wordCount <= 15) {
            if (isOwner || checkCooldown(`${jid}:${senderNum}:dl`, MAX_COOLDOWN_MS)) {
              await handleDownloadUrl(sock, msg, urls[0], text, senderNum, {
                silentFail: isGroup,
              });
              return;
            }
          }
        }
      }
    }

    // 6. Passive Triggers (#note & keyword filters — anti-spam paced)
    if (text && (!isGroup || isGroupModuleAllowed(jid, "moderation"))) {
      await handlePassiveTriggers(sock, msg, text, senderJid, senderName, isGroup);
    }
  } catch (err) {
    console.error("[Router] Unhandled message error:", err);
  }
}
