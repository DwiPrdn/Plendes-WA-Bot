import fs from "fs";
import { worker } from "../workerClient.js";
import {
  getAiStyle,
  setAiStyle,
  getAiHistory,
  appendAiHistory,
  resetAiHistory,
  registerAiBotMessage,
  getAiBotMessageInfo,
} from "../store.js";
import {
  react,
  sendPresence,
  downloadTargetMedia,
  sendMediaFile,
  safeRmDir,
} from "../mediaSender.js";
import { extractContextInfo, extractMessageText } from "../config.js";

const DEFAULT_STYLE_LABEL = "Default (Santai Tongkrongan lo/gue)";

export function resolveAiUserKey(jid, senderNum = "", senderJid = "") {
  const isGroup = String(jid || "").endsWith("@g.us");
  const uid =
    String(senderNum || "").replace(/\D+/g, "") ||
    String(senderJid || jid || "user").split("@")[0].split(":")[0];
  return isGroup ? `${jid}:u:${uid}` : `dm:${uid}`;
}

export async function handleAiChat(
  sock,
  msg,
  promptText,
  { isReplyContinuation = false, senderNum = "", senderJid = "" } = {}
) {
  const jid = msg.key.remoteJid;
  const aiKey = resolveAiUserKey(jid, senderNum, senderJid);
  let prompt = String(promptText || "").trim();

  // Check if replying to an image/sticker or attaching an image/sticker
  const media = await downloadTargetMedia(sock, msg, { allowSelf: true, allowQuoted: true, prefix: "ai" });
  const hasVision = media && ["image", "sticker"].includes(media.kind);
  const isStickerVision = media?.kind === "sticker";

  // Grab quoted text context if replying to someone else's text OR another user's AI reply
  let quotedTextSnippet = "";
  const ctx = extractContextInfo(msg.message);
  const quotedAiInfo = ctx?.stanzaId ? getAiBotMessageInfo(ctx.stanzaId) : null;
  const isSameUserAiThread = Boolean(isReplyContinuation && (!quotedAiInfo?.userKey || quotedAiInfo.userKey === aiKey));
  if (ctx?.quotedMessage && !isSameUserAiThread) {
    quotedTextSnippet = extractMessageText(ctx.quotedMessage).slice(0, 600);
  }

  if (!prompt && !hasVision && !quotedTextSnippet) {
    if (media?.jobDir) safeRmDir(media.jobDir);
    await sock.sendMessage(
      jid,
      {
        text:
          "🤖 *AI Gemini Chat (Memori Per-User)*\n\n" +
          "• `/aigm <pertanyaan>` — Ngobrol santai bareng AI (riwayat terpisah per user!)\n" +
          "• Reply foto/stiker + `/aigm <tanya>` — AI bisa lihat gambar & ekspresi stiker!\n" +
          "• Reply langsung balasan AI untuk lanjut ngobrol tanpa ketik `/aigm` lagi\n" +
          "• `/aigv <pertanyaan>` — Jawaban berupa Voice Note (PTT)\n" +
          "• `/draw <prompt>` — Generate gambar HD 1024×1024 (FLUX)\n" +
          "• `/setstyle <gaya>` • `/statusai` • `/resetai`",
      },
      { quoted: msg }
    );
    return;
  }

  let effectivePrompt = prompt;
  if (!effectivePrompt && isStickerVision) {
    effectivePrompt = "(User mengirim ekspresi stiker ini ke kamu. Balas natural sesuai ekspresinya.)";
  } else if (!effectivePrompt && hasVision) {
    effectivePrompt = "Jelasin atau komentarin gambar ini dong!";
  }
  if (quotedTextSnippet) {
    effectivePrompt = `[Membalas pesan: "${quotedTextSnippet}"]\n${effectivePrompt}`;
  }

  await react(sock, msg, "💭");
  await sendPresence(sock, jid, "composing");

  // Strictly per-user isolated history (no cross-user group chat bleed!)
  const history = [...getAiHistory(aiKey), { role: "user", text: effectivePrompt }];
  const style = getAiStyle(jid);

  try {
    const res = await worker.aiChat({
      history,
      style,
      chatContext: "",
      mediaPath: hasVision ? media.filePath : "",
      mimeType: hasVision ? media.mime : "image/jpeg",
    });

    if (!res.success || !res.text) {
      await react(sock, msg, "❌");
      await sock.sendMessage(
        jid,
        { text: `❌ *AI Error:* ${res.error || "Gagal mendapatkan jawaban AI."}` },
        { quoted: msg }
      );
      return;
    }

    appendAiHistory(aiKey, effectivePrompt, res.text);
    const sent = await sock.sendMessage(jid, { text: res.text }, { quoted: msg });
    if (sent?.key?.id) {
      registerAiBotMessage(sent.key.id, jid, aiKey);
    }
    await react(sock, msg, "");
  } finally {
    if (media?.jobDir) safeRmDir(media.jobDir);
  }
}

export async function handleAiVoice(sock, msg, promptText, { senderNum = "", senderJid = "" } = {}) {
  const jid = msg.key.remoteJid;
  const aiKey = resolveAiUserKey(jid, senderNum, senderJid);
  const prompt = String(promptText || "").trim();
  const media = await downloadTargetMedia(sock, msg, { allowSelf: true, allowQuoted: true, prefix: "aiv" });
  const hasVision = media && ["image", "sticker"].includes(media.kind);

  if (!prompt && !hasVision) {
    if (media?.jobDir) safeRmDir(media.jobDir);
    await sock.sendMessage(
      jid,
      { text: "🎙️ Cara pakai: `/aigv <pertanyaan>` (bot bakal bales pakai Voice Note!)" },
      { quoted: msg }
    );
    return;
  }

  await react(sock, msg, "🎙️");
  await sendPresence(sock, jid, "recording");

  const effectivePrompt = prompt || "Komentarin gambar ini dengan singkat dan santai!";
  const history = [...getAiHistory(aiKey), { role: "user", text: effectivePrompt }];
  const style = getAiStyle(jid);

  let res = null;
  try {
    res = await worker.aiVoice({
      history,
      style,
      mediaPath: hasVision ? media.filePath : "",
      mimeType: hasVision ? media.mime : "image/jpeg",
    });

    if (!res.success) {
      if (res.fallback_text) {
        appendAiHistory(aiKey, effectivePrompt, res.fallback_text);
        const sent = await sock.sendMessage(jid, { text: res.fallback_text }, { quoted: msg });
        if (sent?.key?.id) registerAiBotMessage(sent.key.id, jid, aiKey);
      } else {
        await react(sock, msg, "❌");
        await sock.sendMessage(
          jid,
          { text: `❌ ${res.error || "Gagal membuat Voice Note AI."}` },
          { quoted: msg }
        );
      }
      return;
    }

    if (res.text) appendAiHistory(aiKey, effectivePrompt, res.text);
    const sent = await sendMediaFile(sock, jid, res.file_path, { quoted: msg, ptt: true });
    if (sent?.key?.id) registerAiBotMessage(sent.key.id, jid, aiKey);
    await react(sock, msg, "");
  } finally {
    if (media?.jobDir) safeRmDir(media.jobDir);
    if (res?.job_dir) await worker.cleanup([res.job_dir]);
  }
}

export async function handleAiDraw(sock, msg, promptText) {
  const jid = msg.key.remoteJid;
  const prompt = String(promptText || "").trim();
  if (!prompt) {
    await sock.sendMessage(
      jid,
      { text: "🎨 Cara pakai: `/draw <deskripsi gambar>`\nContoh: `/draw kucing cyberpunk di jalanan Jakarta hujan neon`" },
      { quoted: msg }
    );
    return;
  }

  await react(sock, msg, "🎨");
  await sendPresence(sock, jid, "composing");

  const res = await worker.aiDraw(prompt);
  try {
    if (!res.success || !res.file_path || !fs.existsSync(res.file_path)) {
      await react(sock, msg, "❌");
      await sock.sendMessage(
        jid,
        { text: `❌ ${res.error || "Gagal membuat gambar."}` },
        { quoted: msg }
      );
      return;
    }

    await sendMediaFile(sock, jid, res.file_path, {
      quoted: msg,
      caption: `🎨 *${res.engine || "FLUX"} 1024×1024*\n_${prompt}_`,
    });
    await react(sock, msg, "✅");
  } finally {
    if (res.job_dir) await worker.cleanup([res.job_dir]);
  }
}

export async function handleSetStyle(sock, msg, argsText) {
  const jid = msg.key.remoteJid;
  const val = argsText.trim();
  if (!val) {
    const cur = getAiStyle(jid) || DEFAULT_STYLE_LABEL;
    await sock.sendMessage(
      jid,
      {
        text:
          `🎭 *AI Persona Style*\n` +
          `Style aktif: *${cur}*\n\n` +
          `Ubah dengan: \`/setstyle <gaya ngomong>\`\n` +
          `Contoh: \`/setstyle cewek tsundere anime, agak galak tapi perhatian\`\n` +
          `Reset ke default: \`/setstyle reset\``,
      },
      { quoted: msg }
    );
    return;
  }
  if (["reset", "default", "clear"].includes(val.toLowerCase())) {
    setAiStyle(jid, "");
    await sock.sendMessage(jid, { text: "✅ Persona AI di-reset ke gaya default!" }, { quoted: msg });
    return;
  }
  setAiStyle(jid, val.slice(0, 400));
  await sock.sendMessage(jid, { text: `✅ Style AI diubah jadi:\n_${val.slice(0, 400)}_` }, { quoted: msg });
}

export async function handleStatusAi(sock, msg, { senderNum = "", senderJid = "" } = {}) {
  const jid = msg.key.remoteJid;
  const aiKey = resolveAiUserKey(jid, senderNum, senderJid);
  const style = getAiStyle(jid) || DEFAULT_STYLE_LABEL;
  const histLen = getAiHistory(aiKey).length;
  await sock.sendMessage(
    jid,
    {
      text:
        `🧠 *Status AI Chat*\n` +
        `• Style: ${style}\n` +
        `• Memori Percakapan (Per-User): *${Math.floor(histLen / 2)}* giliran tersimpan\n` +
        `• Reply balasan AI kapan aja untuk lanjut ngobrol!\n` +
        `• Ketik \`/resetai\` untuk hapus memori milikmu.`,
    },
    { quoted: msg }
  );
}

export async function handleResetAi(sock, msg, { senderNum = "", senderJid = "" } = {}) {
  const jid = msg.key.remoteJid;
  const aiKey = resolveAiUserKey(jid, senderNum, senderJid);
  resetAiHistory(aiKey);
  await sock.sendMessage(jid, { text: "🧹 Memori percakapan AI milikmu sudah di-reset!" }, { quoted: msg });
}
