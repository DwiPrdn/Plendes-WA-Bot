import { WORKER_URL, WORKER_SECRET } from "./config.js";

async function workerFetch(endpoint, payload = null, timeoutMs = 180000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {};
    if (WORKER_SECRET) headers["X-Worker-Secret"] = WORKER_SECRET;
    const init = {
      method: payload !== null ? "POST" : "GET",
      headers,
      signal: controller.signal,
    };
    if (payload !== null) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(payload);
    }
    const res = await fetch(`${WORKER_URL}${endpoint}`, init);
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return { success: false, error: `Worker HTTP ${res.status}: ${text.slice(0, 150)}` };
    }
    if (!res.ok && json.success === undefined) {
      return { success: false, error: json.error || `Worker HTTP ${res.status}` };
    }
    return json;
  } catch (err) {
    if (err.name === "AbortError") {
      return { success: false, error: "Proses worker melewati batas waktu (timeout)." };
    }
    return { success: false, error: `Koneksi worker gagal: ${err.message}` };
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForWorker(maxWaitMs = 25000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    const h = await workerFetch("/health", null, 2500);
    if (h?.ok) return h;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Python worker at ${WORKER_URL} did not respond within ${maxWaitMs}ms`);
}

export const worker = {
  health: () => workerFetch("/health", null, 4000),
  cleanup: (paths) => {
    const clean = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
    if (!clean.length) return Promise.resolve({ ok: true, removed: 0 });
    return workerFetch("/cleanup", { paths: clean }, 15000);
  },
  download: (url, resolution = "1080") =>
    workerFetch("/download", { url, resolution }, 300000),
  spotifyCollectionDownload: (collection, indices) =>
    workerFetch("/spotify/collection_dl", { collection, indices }, 420000),
  music: (query, platform = "spotify", format = "mp3") =>
    workerFetch("/music", { query, platform, format }, 240000),
  ytSearch: (query, limit = 10) =>
    workerFetch("/music/yt_search", { query, limit }, 30000),
  shazam: (filePath) =>
    workerFetch("/shazam", { file_path: filePath }, 60000),
  aiChat: ({ history, style, chatContext, mediaPath, mimeType }) =>
    workerFetch(
      "/ai/chat",
      {
        history,
        style,
        chat_context: chatContext || "",
        media_path: mediaPath || "",
        mime_type: mimeType || "image/jpeg",
      },
      90000
    ),
  aiVoice: ({ history, style, mediaPath, mimeType }) =>
    workerFetch(
      "/ai/voice",
      {
        history,
        style,
        media_path: mediaPath || "",
        mime_type: mimeType || "image/jpeg",
      },
      120000
    ),
  aiDraw: (prompt) =>
    workerFetch("/ai/draw", { prompt }, 120000),
  stickerMake: ({ filePath, mode = "sticker", packName, author, emoji = "✨", startOffset = 0, maxDuration = 6 }) =>
    workerFetch(
      "/sticker/make",
      {
        file_path: filePath,
        mode,
        pack_name: packName,
        author,
        emoji,
        start_offset: startOffset,
        max_duration: maxDuration,
      },
      120000
    ),
  stickerQuote: ({ messages, packName, author }) =>
    workerFetch("/sticker/quote", { messages, pack_name: packName, author }, 60000),
  mirror: ({ url = "", filePath = "" }) =>
    workerFetch("/mirror", { url, file_path: filePath }, 480000),
  racing: (key) =>
    workerFetch("/racing", { key }, 60000),
  praytime: (city) =>
    workerFetch("/praytime", { city }, 20000),
  stats: ({ pingMs, botName, knownChats, owner, avatarPath }) =>
    workerFetch(
      "/stats",
      {
        ping_ms: pingMs,
        bot_name: botName,
        known_chats: knownChats,
        owner,
        avatar_path: avatarPath || "",
      },
      30000
    ),
};
