import fs from "fs";
import path from "path";
import { DB_DIR, SAVED_MEDIA_DIR } from "./config.js";

class JsonTable {
  constructor(filename, defaultValue = {}) {
    this.filePath = path.join(DB_DIR, filename);
    this.defaultValue = defaultValue;
    this.data = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, "utf8");
        if (raw.trim()) return JSON.parse(raw);
      }
    } catch (err) {
      console.error(`[Store] Failed reading ${this.filePath}:`, err.message);
    }
    return structuredClone(this.defaultValue);
  }

  save() {
    try {
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), "utf8");
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      console.error(`[Store] Failed saving ${this.filePath}:`, err.message);
    }
  }
}

export const ALL_PERM_MODULES = [
  "downloader",
  "music",
  "ai",
  "stickers",
  "utilities",
  "moderation",
];

// Persistent JSON tables (100% isolated inside ./data/db/)
const groupPermsTbl = new JsonTable("group_perms.json", {});
const blacklistTbl = new JsonTable("blacklist.json", { blocked: {}, notified: {} });
const filtersTbl = new JsonTable("filters.json", {});
const notesTbl = new JsonTable("notes.json", {});
const welcomeTbl = new JsonTable("welcome.json", {});
const stylesTbl = new JsonTable("styles.json", {});
const historyTbl = new JsonTable("history.json", {});
const prayersTbl = new JsonTable("prayers.json", {});
const settingsTbl = new JsonTable("settings.json", {});
const knownChatsTbl = new JsonTable("known_chats.json", {});
const lidMapTbl = new JsonTable("lid_map.json", {});

// --- Persistent Seen/Processed Message IDs (prevents ghost replays on restart & account-switch!) ---
const SEEN_MSG_FILE = path.join(DB_DIR, "seen_msg_ids.json");
const SEEN_MSG_MAX = 3000;
const seenMsgSet = new Set();
try {
  if (fs.existsSync(SEEN_MSG_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(SEEN_MSG_FILE, "utf8"));
    if (Array.isArray(parsed)) {
      for (const id of parsed.slice(-SEEN_MSG_MAX)) {
        if (typeof id === "string" && id) seenMsgSet.add(id);
      }
    }
  }
} catch {
  // ignore corrupted cache
}

let seenSaveTimer = null;
let seenDirty = false;

export function flushSeenMsgIds() {
  if (seenSaveTimer) {
    clearTimeout(seenSaveTimer);
    seenSaveTimer = null;
  }
  if (!seenDirty) return;
  seenDirty = false;
  try {
    const tmp = `${SEEN_MSG_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Array.from(seenMsgSet).slice(-SEEN_MSG_MAX)), "utf8");
    fs.renameSync(tmp, SEEN_MSG_FILE);
  } catch {
    // ignore disk errors
  }
}

export function hasSeenMsgId(id) {
  return Boolean(id && seenMsgSet.has(id));
}

export function markSeenMsgId(id) {
  if (!id || seenMsgSet.has(id)) return;
  seenMsgSet.add(id);
  while (seenMsgSet.size > SEEN_MSG_MAX) {
    const oldest = seenMsgSet.values().next().value;
    if (oldest) seenMsgSet.delete(oldest);
    else break;
  }
  seenDirty = true;
  if (!seenSaveTimer) {
    seenSaveTimer = setTimeout(() => {
      seenSaveTimer = null;
      flushSeenMsgIds();
    }, 1500);
    seenSaveTimer.unref();
  }
}

// --- LID <-> Phone Number Mapping (WhatsApp 2025/2026 Multi-Device) ---
export function recordLidMapping(lidJid, pnJid) {
  if (!lidJid || !pnJid) return;
  const lidKey = String(lidJid).split(":")[0].split("@")[0].replace(/\D+/g, "");
  const pnDigits = String(pnJid).split(":")[0].split("@")[0].replace(/\D+/g, "");
  if (!lidKey || !pnDigits || lidKey === pnDigits) return;
  if (String(pnJid).endsWith("@lid")) return;
  if (lidMapTbl.data[lidKey] !== pnDigits) {
    lidMapTbl.data[lidKey] = pnDigits;
    lidMapTbl.save();
  }
}

export function resolveLidToPn(jid) {
  if (!jid) return "";
  const s = String(jid);
  if (s.endsWith("@s.whatsapp.net")) return s;
  const key = s.split(":")[0].split("@")[0].replace(/\D+/g, "");
  const pn = lidMapTbl.data[key];
  return pn ? `${pn}@s.whatsapp.net` : "";
}

/**
 * Resolve the most recently active DM JID (@s.whatsapp.net vs @lid) for a phone number,
 * preventing Baileys 6.7.x from creating split PN/LID Signal sessions!
 */
export function resolvePreferredDmJid(phoneDigits) {
  const clean = String(phoneDigits || "").replace(/\D+/g, "");
  if (!clean) return "";
  const pnJid = `${clean}@s.whatsapp.net`;
  let bestJid = pnJid;
  let bestTs = knownChatsTbl.data[pnJid]?.lastSeen || 0;

  for (const [lidKey, mappedPn] of Object.entries(lidMapTbl.data || {})) {
    if (mappedPn === clean) {
      const lidJid = `${lidKey}@lid`;
      const lidTs = knownChatsTbl.data[lidJid]?.lastSeen || 0;
      if (lidTs > bestTs) {
        bestTs = lidTs;
        bestJid = lidJid;
      }
    }
  }
  return bestJid;
}

// --- Group Permissions ---
// By default in groups: ALL modules disabled until Owner runs `/perm all` or `/perm <module>`,
// AND bot notifies group ONLY ONCE (`notified: true`) until owner changes permissions!
export function getGroupPerm(groupJid) {
  return groupPermsTbl.data[groupJid] || { modules: [], notified: false };
}

export function isGroupModuleAllowed(groupJid, mod) {
  const entry = groupPermsTbl.data[groupJid];
  if (!entry || !Array.isArray(entry.modules)) return false;
  return entry.modules.includes("all") || entry.modules.includes(mod);
}

export function setGroupPerm(groupJid, modulesList) {
  const clean = [...new Set(modulesList.filter((m) => m === "all" || ALL_PERM_MODULES.includes(m)))];
  groupPermsTbl.data[groupJid] = { modules: clean, notified: false };
  groupPermsTbl.save();
  return groupPermsTbl.data[groupJid];
}

export function markGroupNotified(groupJid) {
  const cur = groupPermsTbl.data[groupJid] || { modules: [], notified: false };
  cur.notified = true;
  groupPermsTbl.data[groupJid] = cur;
  groupPermsTbl.save();
}

export function listAllGroupPerms() {
  return groupPermsTbl.data;
}

// --- Blacklist ---
export function isBlacklisted(num) {
  if (!num) return false;
  return Boolean(blacklistTbl.data.blocked?.[num]);
}

export function addBlacklist(num, reason = "") {
  blacklistTbl.data.blocked[num] = { reason, at: Date.now() };
  delete blacklistTbl.data.notified[num];
  blacklistTbl.save();
}

export function removeBlacklist(num) {
  const existed = Boolean(blacklistTbl.data.blocked?.[num]);
  delete blacklistTbl.data.blocked[num];
  delete blacklistTbl.data.notified[num];
  blacklistTbl.save();
  return existed;
}

export function shouldNotifyBlacklisted(num) {
  if (!num || !blacklistTbl.data.blocked?.[num]) return false;
  if (blacklistTbl.data.notified?.[num]) return false;
  blacklistTbl.data.notified[num] = Date.now();
  blacklistTbl.save();
  return true;
}

export function listBlacklist() {
  return blacklistTbl.data.blocked || {};
}

// --- Saved Moderation Media Helpers ---
function extractMediaPaths(entry) {
  if (!entry || typeof entry !== "object") return [];
  const paths = [];
  const main = String(entry.media?.filePath || entry.filePath || "");
  if (main) paths.push(main);
  const snd = String(entry.media?.soundAudioPath || "");
  if (snd) paths.push(snd);
  return paths;
}

function isMediaPathStillReferenced(filePath, chatJid) {
  if (!filePath) return false;
  const checkMap = (m) => {
    if (!m || typeof m !== "object") return false;
    for (const [k, v] of Object.entries(m)) {
      if (k === "__settings__") continue;
      if (extractMediaPaths(v).includes(filePath)) return true;
    }
    return false;
  };
  if (checkMap(filtersTbl.data[chatJid])) return true;
  if (checkMap(notesTbl.data[chatJid])) return true;
  if (extractMediaPaths(welcomeTbl.data[chatJid]).includes(filePath)) return true;
  return false;
}

export function deleteUnusedModMedia(filePath, chatJid) {
  if (!filePath) return;
  try {
    const abs = path.resolve(filePath);
    const root = path.resolve(SAVED_MEDIA_DIR) + path.sep;
    if (!abs.startsWith(root)) return;
    if (isMediaPathStillReferenced(filePath, chatJid)) return;
    if (fs.existsSync(abs)) fs.unlinkSync(abs);
  } catch {
    // ignore cleanup errors
  }
}

// --- Filters ---
export function getChatFilters(chatJid) {
  return filtersTbl.data[chatJid] || {};
}
export function setChatFilter(chatJid, keyword, entry) {
  if (!filtersTbl.data[chatJid]) filtersTbl.data[chatJid] = {};
  const k = keyword.toLowerCase();
  const prevPaths = extractMediaPaths(filtersTbl.data[chatJid][k]);
  filtersTbl.data[chatJid][k] = entry;
  filtersTbl.save();
  const nextSet = new Set(extractMediaPaths(entry));
  for (const p of prevPaths) {
    if (!nextSet.has(p)) deleteUnusedModMedia(p, chatJid);
  }
}
export function removeChatFilter(chatJid, keyword) {
  const map = filtersTbl.data[chatJid];
  const k = keyword.toLowerCase();
  if (!map || !(k in map)) return false;
  const prevPaths = extractMediaPaths(map[k]);
  delete map[k];
  filtersTbl.save();
  for (const p of prevPaths) deleteUnusedModMedia(p, chatJid);
  return true;
}
export function clearAllChatFilters(chatJid) {
  const map = filtersTbl.data[chatJid] || {};
  const oldPaths = Object.values(map).flatMap(extractMediaPaths);
  delete filtersTbl.data[chatJid];
  filtersTbl.save();
  for (const p of new Set(oldPaths)) deleteUnusedModMedia(p, chatJid);
}

// --- Notes ---
export function getChatNotes(chatJid) {
  return notesTbl.data[chatJid] || {};
}
export function setChatNote(chatJid, name, entry) {
  if (!notesTbl.data[chatJid]) notesTbl.data[chatJid] = {};
  const k = name.toLowerCase();
  const prevPaths = extractMediaPaths(notesTbl.data[chatJid][k]);
  notesTbl.data[chatJid][k] = entry;
  notesTbl.save();
  const nextSet = new Set(extractMediaPaths(entry));
  for (const p of prevPaths) {
    if (!nextSet.has(p)) deleteUnusedModMedia(p, chatJid);
  }
}
export function removeChatNote(chatJid, name) {
  const map = notesTbl.data[chatJid];
  const k = name.toLowerCase();
  if (!map || !(k in map) || k.startsWith("__")) return false;
  const prevPaths = extractMediaPaths(map[k]);
  delete map[k];
  notesTbl.save();
  for (const p of prevPaths) deleteUnusedModMedia(p, chatJid);
  return true;
}
export function getNoteReplySetting(chatJid) {
  const settings = notesTbl.data[chatJid]?.__settings__;
  if (!settings || typeof settings.reply !== "boolean") return true;
  return settings.reply;
}
export function setNoteReplySetting(chatJid, enabled) {
  if (!notesTbl.data[chatJid]) notesTbl.data[chatJid] = {};
  if (!notesTbl.data[chatJid].__settings__ || typeof notesTbl.data[chatJid].__settings__ !== "object") {
    notesTbl.data[chatJid].__settings__ = {};
  }
  notesTbl.data[chatJid].__settings__.reply = Boolean(enabled);
  notesTbl.save();
}

// --- Welcome ---
export const DEFAULT_WELCOME_TEXT = "Hai {first}, selamat datang di *{chatname}*! 👋";

export function getWelcomeConfig(groupJid) {
  const raw = welcomeTbl.data[groupJid];
  if (!raw) {
    return {
      enabled: false,
      type: "text",
      message: DEFAULT_WELCOME_TEXT,
      media: null,
    };
  }
  return {
    enabled: Boolean(raw.enabled),
    type: raw.type || (raw.media ? "media" : "text"),
    message: raw.message !== undefined ? raw.message : DEFAULT_WELCOME_TEXT,
    media: raw.media || null,
  };
}
export function setWelcomeConfig(groupJid, patch) {
  const prev = getWelcomeConfig(groupJid);
  const prevPaths = extractMediaPaths(prev);
  const next = { ...prev, ...patch };
  welcomeTbl.data[groupJid] = next;
  welcomeTbl.save();
  const nextSet = new Set(extractMediaPaths(next));
  for (const p of prevPaths) {
    if (!nextSet.has(p)) deleteUnusedModMedia(p, groupJid);
  }
  return next;
}
export function resetWelcomeConfig(groupJid) {
  const prev = welcomeTbl.data[groupJid];
  const prevPaths = extractMediaPaths(prev);
  const keepEnabled = prev ? Boolean(prev.enabled) : false;
  welcomeTbl.data[groupJid] = {
    enabled: keepEnabled,
    type: "text",
    message: DEFAULT_WELCOME_TEXT,
    media: null,
  };
  welcomeTbl.save();
  for (const p of prevPaths) deleteUnusedModMedia(p, groupJid);
}

// --- AI Style & History ---
export function getAiStyle(chatJid) {
  return stylesTbl.data[chatJid] || "";
}
export function setAiStyle(chatJid, styleText) {
  if (!styleText) delete stylesTbl.data[chatJid];
  else stylesTbl.data[chatJid] = styleText;
  stylesTbl.save();
}

export function getAiHistory(chatJid) {
  return historyTbl.data[chatJid] || [];
}
export function appendAiHistory(chatJid, userText, modelText) {
  const arr = historyTbl.data[chatJid] || [];
  arr.push({ role: "user", text: String(userText || "").slice(0, 2000) });
  arr.push({ role: "model", text: String(modelText || "").slice(0, 3000) });
  historyTbl.data[chatJid] = arr.slice(-16);
  historyTbl.save();
}
export function resetAiHistory(chatJid) {
  delete historyTbl.data[chatJid];
  historyTbl.save();
}

// --- Praytime & Auto-Adzan ---
export function getAllPrayers() {
  return prayersTbl.data;
}
export function getPrayerConfig(chatJid) {
  return prayersTbl.data[chatJid] || null;
}
export function setPrayerConfig(chatJid, cfg) {
  if (!cfg) delete prayersTbl.data[chatJid];
  else prayersTbl.data[chatJid] = cfg;
  prayersTbl.save();
}
export function savePrayers() {
  prayersTbl.save();
}

// --- User/Chat Settings (/vidset) ---
export function getChatSettings(chatJid) {
  return settingsTbl.data[chatJid] || { vidset: "video" };
}
export function updateChatSettings(chatJid, patch) {
  settingsTbl.data[chatJid] = { ...getChatSettings(chatJid), ...patch };
  settingsTbl.save();
  return settingsTbl.data[chatJid];
}

// --- Known Chats ---
export function touchKnownChat(chatJid, title = "") {
  if (!chatJid || chatJid === "status@broadcast") return;
  const prev = knownChatsTbl.data[chatJid];
  if (!prev || (title && prev.title !== title)) {
    knownChatsTbl.data[chatJid] = {
      title: title || prev?.title || chatJid,
      lastSeen: Date.now(),
    };
    knownChatsTbl.save();
  }
}
export function countKnownChats() {
  return Object.keys(knownChatsTbl.data).length;
}
export function listKnownChats() {
  return Object.keys(knownChatsTbl.data);
}

// =========================================================================
// --- In-Memory Interactive Reply Sessions, AI Thread IDs & Chat Memory ---
// =========================================================================

const SESSION_TTL_MS = 30 * 60 * 1000;
const sessionsByMsgId = new Map(); // botMessageId -> { type, chatJid, ownerNum, data, createdAt }
const aiMsgIdMap = new Map(); // botMessageId -> { chatJid, createdAt }
const chatMemoryMap = new Map(); // chatJid -> Array<{ id, senderJid, senderName, text, ts }>
const cooldownMap = new Map(); // userKey -> lastTs

export function setReplySession(botMsgId, sessionObj) {
  if (!botMsgId) return;
  sessionsByMsgId.set(botMsgId, { ...sessionObj, createdAt: Date.now() });
}

export function getReplySession(botMsgId) {
  if (!botMsgId) return null;
  const s = sessionsByMsgId.get(botMsgId);
  if (!s) return null;
  if (Date.now() - s.createdAt > SESSION_TTL_MS) {
    sessionsByMsgId.delete(botMsgId);
    return null;
  }
  return s;
}

export function deleteReplySession(botMsgId) {
  if (botMsgId) sessionsByMsgId.delete(botMsgId);
}

export function registerAiBotMessage(botMsgId, chatJid, userKey = "") {
  if (!botMsgId) return;
  aiMsgIdMap.set(botMsgId, { chatJid, userKey, createdAt: Date.now() });
  if (aiMsgIdMap.size > 1500) {
    const oldestKey = aiMsgIdMap.keys().next().value;
    if (oldestKey) aiMsgIdMap.delete(oldestKey);
  }
}

export function getAiBotMessageInfo(botMsgId) {
  if (!botMsgId) return null;
  const entry = aiMsgIdMap.get(botMsgId);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > 12 * 3600 * 1000) {
    aiMsgIdMap.delete(botMsgId);
    return null;
  }
  return entry;
}

export function isAiBotMessage(botMsgId) {
  return Boolean(getAiBotMessageInfo(botMsgId));
}

export function recordChatMemory(chatJid, entry) {
  if (!chatJid) return;
  let arr = chatMemoryMap.get(chatJid);
  if (!arr) {
    arr = [];
    chatMemoryMap.set(chatJid, arr);
  }
  arr.push(entry);
  if (arr.length > 40) arr.splice(0, arr.length - 40);
}

export function getRecentChatMemory(chatJid, limit = 15) {
  const arr = chatMemoryMap.get(chatJid) || [];
  return arr.slice(-limit);
}

export function formatChatContext(chatJid, limit = 15) {
  const items = getRecentChatMemory(chatJid, limit);
  if (!items.length) return "";
  return items
    .map((m) => `[${m.senderName}]: ${String(m.text || "").slice(0, 220)}`)
    .join("\n");
}

export function checkCooldown(key, ms = 1500) {
  const now = Date.now();
  const prev = cooldownMap.get(key) || 0;
  if (now - prev < ms) return false;
  cooldownMap.set(key, now);
  return true;
}

// Periodic memory sweep
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of sessionsByMsgId.entries()) {
    if (now - v.createdAt > SESSION_TTL_MS) sessionsByMsgId.delete(k);
  }
}, 5 * 60 * 1000).unref();
