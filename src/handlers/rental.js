import fs from "fs";
import path from "path";
import { DATA_DIR, unwrapMessage, extractContextInfo } from "../config.js";
import { downloadMediaWithRetry } from "../mediaSender.js";
import { setReplySession, deleteReplySession } from "../store.js";
import {
  getRentalConfig,
  normalizePhone,
  formatRupiah,
  formatDateWIB,
  daysRemaining,
  getPrimaryOwnerJid,
  setMaxClients,
  setQrisPath,
  setPaymentNote,
  setPackagePrice,
  getPackageBySelection,
  countOccupiedSlots,
  hasAvailableSlotFor,
  getClient,
  listClients,
  upsertClient,
  removeClientRecord,
  getOrder,
  listPendingOrders,
  getActiveUnpaidOrderByPhone,
  getWaitingAccOrderByPhone,
  createOrder,
  updateOrder,
} from "../rental/store.js";
import {
  scaffoldClientInstance,
  updateClientTier,
  hasClientVault,
  startClientService,
  stopClientService,
  restartClientService,
  getClientRuntimeInfo,
  runInteractivePairing,
  destroyClientInstance,
  logoutClientSession,
} from "../rental/provisioner.js";

const PAIR_COOLDOWN = new Map(); // phone -> nextAllowedTs
const PROOF_RESEND_COOLDOWN = new Map(); // phone -> nextAllowedTs
const PAIR_COOLDOWN_MS = 60 * 1000;
const PROOF_RESEND_COOLDOWN_MS = 30 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const PROOFS_DIR = path.join(DATA_DIR, "proofs");
fs.mkdirSync(PROOFS_DIR, { recursive: true, mode: 0o700 });

function hasImageOrDocMedia(rawMsg) {
  const m = unwrapMessage(rawMsg);
  if (m.imageMessage) return true;
  if (m.documentMessage) {
    const mime = String(m.documentMessage.mimetype || "").toLowerCase();
    return mime.startsWith("image/") || mime === "application/pdf";
  }
  return false;
}

function buildQuickStartGuide(tier, expiresAt) {
  const isFull = tier === "full";
  const lines = [
    `🎉 *Userbot WA kamu SUDAH AKTIF 24/7!*`,
    ``,
    `• *Paket:* \`${tier.toUpperCase()}\``,
    `• *Aktif sampai:* ${formatDateWIB(expiresAt)}`,
    ``,
    `📌 *Cara pakainya gampang banget (ketik langsung di Chat Sendiri atau chat mana saja):*`,
    `• \`.help\` — Lihat daftar semua perintah`,
    `• \`.sw\` — Upload Story WA bening anti buriq!`,
    `  _💡 Biar paling jernih: kirim foto/video sebagai *Dokumen* ke Chat Sendiri, kasih caption \`.sw\`_`,
    `• \`.s\` — Reply foto/video/GIF biar langsung jadi stiker WA`,
    `• \`.afk [alasan]\` — Auto balas chat pas lagi sibuk`,
  ];
  if (isFull) {
    lines.push(
      `• \`.swm <judul lagu> 0:45\` — Upload Story WA + langsung kasih musik!`,
      `• \`.dl <link>\` & \`.sw <link>\` — Download / bikin Story dari link TikTok, IG, YT, X tanpa watermark!`,
      `• \`.antidel on\` — Pesan yang dihapus orang otomatis dikirim ke Chat Sendiri`
    );
  }
  lines.push(
    ``,
    `_💡 Cek sisa masa aktif: chat bot ini dengan \`/mybot\`._`,
    `_🔄 Kalau suatu saat terputus dari HP: ketik \`/pair\` untuk tautkan ulang gratis._`
  );
  return lines.join("\n");
}

function buildCatalogText(customerPhone) {
  const cfg = getRentalConfig();
  const occupied = countOccupiedSlots();
  const remaining = Math.max(0, cfg.maxClients - occupied);
  const existing = getClient(customerPhone);
  const pkgs = Object.values(cfg.packages);

  const lines = [
    `⚡ *SEWA USERBOT WA HD (PRIVATE — NOMOR KAMU SENDIRI)*`,
    `📊 *Slot Tersedia:* *${remaining}/${cfg.maxClients}*${existing ? `  •  _(Akun aktif kamu: ${existing.tier.toUpperCase()})_` : ""}`,
    ``,
    `✨ *Keunggulan Utama:*`,
    `• Upload Story WA *HD 1:1* (bahkan 4K 60/120fps no kompresi!)`,
    `• Stiker foto/video/GIF/stiker gerak instan + custom pack`,
    `• Auto-Musik Story, Download 13 Sosmed No-Watermark & Anti-Delete *(Paket FULL)*`,
    `• *100% Aman Privasi:* Login pakai kode *Perangkat Tertaut* resmi WA (8 digit), tanpa password/OTP, sesi terenkripsi AES-256-GCM, bisa *Log Out* kapan saja dari HP kamu!`,
    ``,
    `📦 *PILIHAN PAKET:*`,
  ];

  for (const p of pkgs) {
    lines.push(
      `*${p.code}. ${p.label}* — *${formatRupiah(p.price)}*`,
      `   _${p.desc}_`
    );
  }

  lines.push(
    ``,
    `👉 *Cara Order:*`,
    `Balas pesan ini dengan angka *1*, *2*, atau *3* (atau ketik \`/ubot 2\`), ketik \`batal\` untuk membatalkan.`
  );
  return lines.join("\n");
}

async function sendOrderInvoice(sock, jid, quotedMsg, order) {
  const cfg = getRentalConfig();
  const actionLabel = order.isRenewal ? "PERPANJANG / UPGRADE" : "SEWA BARU";
  const caption =
    `🧾 *INVOICE ORDER #${order.id}* (${actionLabel})\n\n` +
    `• *Paket:* ${order.pkgLabel}\n` +
    `• *Nomor Target:* \`+${order.customerPhone}\`\n` +
    `• *Harga Paket:* ${formatRupiah(order.basePrice)}\n` +
    `• *Kode Unik:* \`+${order.uniqueCode}\`\n` +
    `• *TOTAL TRANSFER:* *${formatRupiah(order.totalPrice)}*\n\n` +
    `💳 ${cfg.paymentNote}\n\n` +
    `_⏳ Berlaku 2 jam. Setelah transfer, langsung kirim screenshot bukti bayar ke chat ini (atau ketik \`/batalorder\` untuk batal)._`;

  let sent;
  if (cfg.qrisPath && fs.existsSync(cfg.qrisPath)) {
    sent = await sock.sendMessage(
      jid,
      { image: fs.readFileSync(cfg.qrisPath), caption },
      quotedMsg ? { quoted: quotedMsg } : undefined
    );
  } else {
    sent = await sock.sendMessage(
      jid,
      {
        text:
          caption +
          `\n\n⚠️ _QRIS belum dipasang oleh admin — silakan hubungi admin untuk info rekening/QRIS lalu kirim bukti bayar di sini._`,
      },
      quotedMsg ? { quoted: quotedMsg } : undefined
    );
  }

  if (sent?.key?.id) {
    setReplySession(
      sent.key.id,
      {
        type: "rental_proof_upload",
        chatJid: jid,
        ownerNum: order.customerPhone,
        orderId: order.id,
      },
      2 * 60 * 60 * 1000
    );
  }
  return sent;
}

/**
 * Trigger async deployment + real-time 8-digit pairing code delivery to customer!
 */
async function triggerClientPairingFlow(sock, { phone, customerJid, tier, expiresAt, notifyOwner = true, fresh = true }) {
  const ownerJid = getPrimaryOwnerJid();
  const targetJid = customerJid || `${phone}@s.whatsapp.net`;

  upsertClient(phone, {
    jid: targetJid,
    tier,
    status: "pairing",
    expiresAt,
  });

  // Run pairing in background so main bot never blocks
  runInteractivePairing(phone, {
    fresh,
    timeoutMs: 180000,
    onCode: async (code) => {
      await sock.sendMessage(targetJid, {
        text:
          `🔐 *KODE PAIRING USERBOT WA KAMU:*\n\n` +
          `👉  *${code}*  👈\n\n` +
          `*Langkah menautkan di HP kamu (berlaku ~2 menit):*\n` +
          `1. Buka *WhatsApp* di HP kamu\n` +
          `2. Ketuk *Titik Tiga (⋮)* → *Perangkat Tertaut* → *Tautkan Perangkat*\n` +
          `3. Pilih *"Tautkan dengan nomor telepon saja"*\n` +
          `4. Masukkan kode *${code}* di atas\n\n` +
          `_⏳ Begitu berhasil di HP, Userbot akan otomatis nyala 24/7!_`,
      });
      // Send clean copy-only code so customer can 1-tap copy on phone
      await sock.sendMessage(targetJid, { text: code });
    },
  })
    .then(async () => {
      upsertClient(phone, {
        status: "active",
        pausedAt: 0,
      });
      await sock.sendMessage(targetJid, { text: buildQuickStartGuide(tier, expiresAt) });
      if (notifyOwner && ownerJid && ownerJid !== targetJid) {
        await sock.sendMessage(ownerJid, {
          text:
            `🟢 *Client Berhasil Pairing & ONLINE 24/7!*\n` +
            `• *Nomor:* \`+${phone}\`\n` +
            `• *Paket:* \`${tier.toUpperCase()}\`\n` +
            `• *Expired:* ${formatDateWIB(expiresAt)}`,
        });
      }
    })
    .catch(async (err) => {
      console.warn(`[Rental] Pairing failed for +${phone}:`, err.message);
      await sock.sendMessage(targetJid, {
        text:
          `⚠️ *Pairing belum selesai:* ${err.message}\n\n` +
          `_Tenang, masa aktifmu tetap aman! Saat sudah siap di depan HP, cukup ketik \`/pair\` untuk mendapatkan kode baru._`,
      });
      if (notifyOwner && ownerJid && ownerJid !== targetJid) {
        await sock.sendMessage(ownerJid, {
          text: `⚠️ Pairing client \`+${phone}\` belum selesai: _${err.message}_ (client bisa ulang lewat \`/pair\`).`,
        });
      }
    });
}

// =========================================================================
// --- CUSTOMER COMMANDS (/ubot, /mybot, /pair, /batalorder) ---
// =========================================================================

export async function handleSewaCommand(sock, msg, argsText, senderNum, senderName, isGroup) {
  const jid = msg.key.remoteJid;
  if (isGroup) {
    return sock.sendMessage(
      jid,
      { text: "💬 Untuk order / perpanjang sewa Userbot WA, silakan chat langsung bot ini di *Private Chat (DM)* ya!" },
      { quoted: msg }
    );
  }

  const phone = normalizePhone(senderNum || jid);
  if (!phone) {
    return sock.sendMessage(jid, { text: "⚠️ Gagal membaca nomor WhatsApp kamu. Coba lagi ya." }, { quoted: msg });
  }

  const waiting = getWaitingAccOrderByPhone(phone);
  if (waiting) {
    return sock.sendMessage(
      jid,
      {
        text:
          `⏳ Kamu masih punya Order *#${waiting.id}* (${waiting.pkgLabel} — ${formatRupiah(waiting.totalPrice)}) yang sedang dicek admin.\n` +
          `Mohon tunggu konfirmasi admin sebentar ya!`,
      },
      { quoted: msg }
    );
  }

  if (!hasAvailableSlotFor(phone)) {
    const cfg = getRentalConfig();
    return sock.sendMessage(
      jid,
      {
        text:
          `⚠️ *Slot Userbot sedang penuh (${countOccupiedSlots()}/${cfg.maxClients})!*\n` +
          `Supaya server tetap ngebut & stabil, jumlah slot dibatasi. Hubungi admin untuk masuk daftar antrian ya!`,
      },
      { quoted: msg }
    );
  }

  // Direct shortcut e.g. `/ubot 2` or `/ubot full`
  if (argsText) {
    const pkg = getPackageBySelection(argsText);
    if (pkg) {
      const order = createOrder({
        customerJid: jid,
        customerPhone: phone,
        customerName: senderName,
        pkgId: pkg.id,
      });
      return sendOrderInvoice(sock, jid, msg, order);
    }
  }

  const sent = await sock.sendMessage(jid, { text: buildCatalogText(phone) }, { quoted: msg });
  if (sent?.key?.id) {
    setReplySession(
      sent.key.id,
      { type: "rental_pkg_pick", chatJid: jid, ownerNum: phone },
      15 * 60 * 1000
    );
  }
}

export async function handleRentalPkgReply(sock, msg, text, session, quotedId, senderNum, senderName) {
  const jid = msg.key.remoteJid;
  const low = String(text || "").trim().toLowerCase();
  if (["batal", "cancel", "0", "stop"].includes(low)) {
    deleteReplySession(quotedId);
    return sock.sendMessage(jid, { text: "❌ Order dibatalkan." }, { quoted: msg });
  }

  const pkg = getPackageBySelection(low);
  if (!pkg) {
    return sock.sendMessage(
      jid,
      { text: "⚠️ Balas dengan angka *1*, *2*, atau *3* untuk memilih paket, atau ketik `batal`." },
      { quoted: msg }
    );
  }

  const phone = normalizePhone(senderNum || jid);
  if (!hasAvailableSlotFor(phone)) {
    deleteReplySession(quotedId);
    return sock.sendMessage(jid, { text: "⚠️ Maaf, slot barusan penuh! Hubungi admin untuk antrian ya." }, { quoted: msg });
  }

  deleteReplySession(quotedId);
  const order = createOrder({
    customerJid: jid,
    customerPhone: phone,
    customerName: senderName,
    pkgId: pkg.id,
  });
  return sendOrderInvoice(sock, jid, msg, order);
}

/**
 * Automatically captures payment screenshot in DM when user has an active `pending_proof` order
 * (works BOTH when replying to the invoice AND when sending the screenshot directly in DM!).
 */
export async function tryHandlePaymentProof(sock, msg, senderNum, senderName, isGroup) {
  if (isGroup || msg.key.fromMe) return false;
  if (!hasImageOrDocMedia(msg.message)) return false;

  const phone = normalizePhone(senderNum || msg.key.remoteJid);
  if (!phone) return false;

  let order = getActiveUnpaidOrderByPhone(phone);
  let isResend = false;
  if (!order) {
    const waiting = getWaitingAccOrderByPhone(phone);
    if (!waiting) return false;
    const now = Date.now();
    if (now < (PROOF_RESEND_COOLDOWN.get(phone) || 0)) return true;
    PROOF_RESEND_COOLDOWN.set(phone, now + PROOF_RESEND_COOLDOWN_MS);
    order = waiting;
    isResend = true;
  }

  const jid = msg.key.remoteJid;
  let buf = null;
  try {
    buf = await downloadMediaWithRetry(sock, msg, { attempts: 3 });
  } catch (err) {
    console.warn(`[Rental] Proof download failed after 3 retries (${err.message}), falling back to direct forward.`);
    buf = null;
  }

  // Persist proof locally so Owner can view/resend anytime via `/bukti ORD-xxxx`
  let savedProofPath = order.proofPath || "";
  if (buf && buf.length) {
    const unwrappedTmp = unwrapMessage(msg.message);
    const ext = unwrappedTmp.imageMessage ? ".jpg" : path.extname(unwrappedTmp.documentMessage?.fileName || "") || ".bin";
    savedProofPath = path.join(PROOFS_DIR, `${order.id}${ext}`);
    try {
      fs.writeFileSync(savedProofPath, buf, { mode: 0o600 });
    } catch {
      savedProofPath = "";
    }
  }

  updateOrder(order.id, {
    status: "waiting_acc",
    proofAt: Date.now(),
    proofPath: savedProofPath,
    customerName: senderName || order.customerName,
    customerJid: jid,
  });

  await sock.sendMessage(
    jid,
    {
      text:
        `✅ *${isResend ? "Bukti Pembayaran Dikirim Ulang!" : "Bukti Pembayaran Diterima!"}*\n\n` +
        `• *Order ID:* \`#${order.id}\`\n` +
        `• *Paket:* ${order.pkgLabel}\n` +
        `• *Nominal:* *${formatRupiah(order.totalPrice)}*\n\n` +
        `⏳ _Sedang diverifikasi admin. Begitu disetujui, Userbot kamu akan otomatis di-deploy dan kode pairing dikirim langsung ke chat ini!_`,
    },
    { quoted: msg }
  );

  const ownerJid = getPrimaryOwnerJid();
  if (ownerJid) {
    const typeLabel = order.isRenewal ? "PERPANJANG / UPGRADE" : "SEWA BARU";
    const resendTag = isResend ? " [KIRIM ULANG]" : "";
    const ownerCap =
      `💳 *BUKTI BAYAR MASUK — #${order.id}* (${typeLabel})${resendTag}\n\n` +
      `• *Pembeli:* ${senderName || order.customerName} (\`+${order.customerPhone}\`)\n` +
      `• *Paket:* ${order.pkgLabel} (\`${order.tier.toUpperCase()}\`)\n` +
      `• *Nominal Wajib Masuk:* *${formatRupiah(order.totalPrice)}*\n\n` +
      `✅ *Setujui & Auto-Deploy:*\n\`/acc ${order.id}\`\n` +
      `❌ *Tolak:*\n\`/tolak ${order.id} nominal tidak cocok\``;

    const unwrapped = unwrapMessage(msg.message);
    if (buf) {
      if (unwrapped.imageMessage) {
        await sock.sendMessage(ownerJid, { image: buf, caption: ownerCap });
      } else {
        await sock.sendMessage(ownerJid, {
          document: buf,
          mimetype: unwrapped.documentMessage?.mimetype || "application/octet-stream",
          fileName: unwrapped.documentMessage?.fileName || `bukti_${order.id}.bin`,
          caption: ownerCap,
        });
      }
    } else {
      // CDN 504 fallback: forward original WA media message directly + send invoice details!
      await sock.sendMessage(ownerJid, { forward: msg }).catch(() => {});
      await sock.sendMessage(ownerJid, { text: ownerCap });
    }
  }
  return true;
}

export async function handleBatalOrderCommand(sock, msg, senderNum, isGroup) {
  const jid = msg.key.remoteJid;
  if (isGroup) return;
  const phone = normalizePhone(senderNum || jid);
  const ord = getActiveUnpaidOrderByPhone(phone);
  if (!ord) {
    return sock.sendMessage(jid, { text: "ℹ️ Tidak ada order yang belum dibayar." }, { quoted: msg });
  }
  updateOrder(ord.id, { status: "cancelled" });
  return sock.sendMessage(jid, { text: `❌ Order *#${ord.id}* berhasil dibatalkan.` }, { quoted: msg });
}

export async function handleMyBotCommand(sock, msg, senderNum, isGroup) {
  const jid = msg.key.remoteJid;
  if (isGroup) {
    return sock.sendMessage(jid, { text: "💬 Cek status Userbot lewat *Private Chat (DM)* ya!" }, { quoted: msg });
  }
  const phone = normalizePhone(senderNum || jid);
  const client = getClient(phone);
  if (!client) {
    return sock.sendMessage(
      jid,
      { text: "ℹ️ Kamu belum memiliki langganan Userbot WA aktif.\nKetik `/ubot` untuk melihat paket & sisa slot!" },
      { quoted: msg }
    );
  }

  const rt = await getClientRuntimeInfo(phone);
  const remDays = daysRemaining(client.expiresAt);
  const isExpired = client.expiresAt && client.expiresAt <= Date.now();
  const statusTxt = isExpired
    ? "🔴 *EXPIRED / PAUSED*"
    : rt.active
      ? "🟢 *ONLINE 24/7*"
      : client.status === "pairing"
        ? "⏳ *MENUNGGU PAIRING* (ketik `/pair`)"
        : "🟡 *STANDBY / OFF*";

  return sock.sendMessage(
    jid,
    {
      text:
        `🤖 *STATUS USERBOT WA KAMU*\n\n` +
        `• *Nomor:* \`+${client.phone}\`\n` +
        `• *Paket:* \`${client.tier.toUpperCase()}\`\n` +
        `• *Status:* ${statusTxt}\n` +
        `• *Sisa Masa Aktif:* *${remDays} hari*\n` +
        `• *Berakhir:* ${formatDateWIB(client.expiresAt)}\n\n` +
        `_🔄 Tautkan ulang HP: \`/pair\`  •  ⚡ Perpanjang / Upgrade: \`/ubot\`_`,
    },
    { quoted: msg }
  );
}

export async function handlePairCommand(sock, msg, argsText, senderNum, isGroup, isOwner) {
  const jid = msg.key.remoteJid;
  if (isGroup) {
    return sock.sendMessage(jid, { text: "🔐 Demi keamanan, minta kode pairing hanya di *Private Chat (DM)* ya!" }, { quoted: msg });
  }

  const targetPhone = isOwner && argsText ? normalizePhone(argsText) : normalizePhone(senderNum || jid);
  if (!targetPhone) {
    return sock.sendMessage(jid, { text: "⚠️ Nomor WhatsApp tidak valid." }, { quoted: msg });
  }

  const client = getClient(targetPhone);
  if (!client) {
    return sock.sendMessage(
      jid,
      { text: "ℹ️ Nomor ini belum terdaftar sebagai penyewa aktif. Ketik `/ubot` untuk mulai order!" },
      { quoted: msg }
    );
  }
  if (!isOwner && client.expiresAt && client.expiresAt <= Date.now()) {
    return sock.sendMessage(
      jid,
      { text: "⚠️ Masa aktif Userbot kamu sudah habis. Ketik `/ubot` untuk perpanjang dulu ya!" },
      { quoted: msg }
    );
  }

  const now = Date.now();
  const nextOk = PAIR_COOLDOWN.get(targetPhone) || 0;
  if (!isOwner && now < nextOk) {
    const waitS = Math.ceil((nextOk - now) / 1000);
    return sock.sendMessage(jid, { text: `⏳ Tunggu *${waitS} detik* sebelum minta kode pairing baru.` }, { quoted: msg });
  }
  PAIR_COOLDOWN.set(targetPhone, now + PAIR_COOLDOWN_MS);

  await sock.sendMessage(
    jid,
    { text: `⏳ Menyiapkan kode pairing baru untuk \`+${targetPhone}\`... (tunggu ~3–5 detik)` },
    { quoted: msg }
  );

  await scaffoldClientInstance(targetPhone, { tier: client.tier });
  await triggerClientPairingFlow(sock, {
    phone: targetPhone,
    customerJid: isOwner && argsText ? client.jid : jid,
    tier: client.tier,
    expiresAt: client.expiresAt,
    notifyOwner: !isOwner,
    fresh: true,
  });
}

// =========================================================================
// --- OWNER ADMIN COMMANDS (/acc, /tolak, /orders, /clients, dll) ---
// =========================================================================

export async function handleRentalAdminCommand(sock, msg, cmd, argsText, args, isOwner) {
  const jid = msg.key.remoteJid;
  if (!isOwner) return;

  // 1. /setqris (reply or caption on QRIS photo)
  if (cmd === "setqris") {
    let target = null;
    if (unwrapMessage(msg.message).imageMessage) {
      target = msg;
    } else {
      const ctx = extractContextInfo(msg.message);
      if (ctx?.quotedMessage && unwrapMessage(ctx.quotedMessage).imageMessage) {
        target = {
          key: { remoteJid: jid, id: ctx.stanzaId, participant: ctx.participant, fromMe: false },
          message: unwrapMessage(ctx.quotedMessage),
        };
      }
    }
    if (!target) {
      return sock.sendMessage(jid, { text: "ℹ️ Kirim atau reply *foto QRIS* lalu ketik `/setqris`." }, { quoted: msg });
    }
    const buf = await downloadMediaWithRetry(sock, target, { attempts: 3 });
    const cfg = getRentalConfig();
    fs.writeFileSync(cfg.qrisPath, buf, { mode: 0o600 });
    setQrisPath(cfg.qrisPath);
    return sock.sendMessage(jid, { text: `✅ *QRIS berhasil disimpan!* (${(buf.length / 1024).toFixed(1)} KB)\nOtomatis dikirim ke setiap invoice \`/ubot\`.` }, { quoted: msg });
  }

  // 2. /setpaynote <teks>
  if (cmd === "setpaynote") {
    if (!argsText) {
      return sock.sendMessage(jid, { text: `ℹ️ Catatan bayar saat ini:\n_${getRentalConfig().paymentNote}_\n\nUbah: \`/setpaynote <teks baru>\`` }, { quoted: msg });
    }
    setPaymentNote(argsText);
    return sock.sendMessage(jid, { text: `✅ Catatan pembayaran diperbarui:\n_${argsText}_` }, { quoted: msg });
  }

  // 3. /setslot <angka>
  if (cmd === "setslot") {
    const n = parseInt(args[0] || "", 10);
    if (!n || n < 1 || n > 50) {
      return sock.sendMessage(jid, { text: `ℹ️ Slot maksimal saat ini: *${getRentalConfig().maxClients}*.\nUbah: \`/setslot 5\`` }, { quoted: msg });
    }
    const updated = setMaxClients(n);
    return sock.sendMessage(jid, { text: `✅ Maksimal slot Userbot diubah menjadi *${updated} client* (terpakai: ${countOccupiedSlots()}/${updated}).` }, { quoted: msg });
  }

  // 4. /setprice <lite30|full30|full90> <harga>
  if (cmd === "setprice") {
    const [pkgKey, priceRaw] = args;
    const price = parseInt(String(priceRaw || "").replace(/\D+/g, ""), 10);
    if (!pkgKey || !price || price < 1000) {
      return sock.sendMessage(
        jid,
        { text: "ℹ️ Contoh: `/setprice lite30 15000`, `/setprice full30 25000`, `/setprice full90 65000`" },
        { quoted: msg }
      );
    }
    const pkg = setPackagePrice(pkgKey, price);
    if (!pkg) return sock.sendMessage(jid, { text: "⚠️ Kode paket tidak dikenal. Pakai: `lite30`, `full30`, atau `full90`." }, { quoted: msg });
    return sock.sendMessage(jid, { text: `✅ Harga *${pkg.label}* diubah menjadi *${formatRupiah(pkg.price)}*!` }, { quoted: msg });
  }

  // 5. /orders
  if (cmd === "orders") {
    const list = listPendingOrders();
    if (!list.length) {
      return sock.sendMessage(jid, { text: "ℹ️ Tidak ada order pending saat ini." }, { quoted: msg });
    }
    const lines = [`📋 *Daftar Order Pending (${list.length}):*`, ""];
    for (const o of list) {
      const badge = o.status === "waiting_acc" ? "🟡 MENUNGGU ACC" : "⚪ BELUM KIRIM BUKTI";
      lines.push(
        `• *#${o.id}* — ${badge}`,
        `  ${o.customerName} (\`+${o.customerPhone}\`) • ${o.pkgLabel} • *${formatRupiah(o.totalPrice)}*`
      );
    }
    lines.push("", "_Setujui: `/acc ORD-xxxx`  •  Lihat bukti: `/bukti ORD-xxxx`  •  Tolak: `/tolak ORD-xxxx [alasan]`_");
    return sock.sendMessage(jid, { text: lines.join("\n") }, { quoted: msg });
  }

  // 5b. /bukti <ORD-xxxx> — Resend saved payment proof image to Owner
  if (cmd === "bukti") {
    const orderId = (args[0] || "").replace(/^#/, "").toUpperCase();
    if (!orderId) return sock.sendMessage(jid, { text: "ℹ️ Contoh: `/bukti ORD-1234`" }, { quoted: msg });
    const order = getOrder(orderId);
    if (!order) return sock.sendMessage(jid, { text: `❌ Order \`#${orderId}\` tidak ditemukan.` }, { quoted: msg });
    if (!order.proofPath || !fs.existsSync(order.proofPath)) {
      return sock.sendMessage(jid, { text: `ℹ️ Belum ada file bukti tersimpan untuk \`#${orderId}\` (status: \`${order.status}\`).` }, { quoted: msg });
    }
    const cap =
      `🧾 *Bukti Bayar #${order.id}*\n` +
      `• *Pembeli:* ${order.customerName} (\`+${order.customerPhone}\`)\n` +
      `• *Paket:* ${order.pkgLabel} • *${formatRupiah(order.totalPrice)}*\n` +
      `• *Status:* \`${order.status}\`\n\n` +
      `✅ \`/acc ${order.id}\`  •  ❌ \`/tolak ${order.id} <alasan>\``;
    return sock.sendMessage(jid, { image: fs.readFileSync(order.proofPath), caption: cap }, { quoted: msg });
  }

  // 6. /acc <ORD-xxxx>
  if (cmd === "acc") {
    const orderId = (args[0] || "").replace(/^#/, "").toUpperCase();
    if (!orderId) return sock.sendMessage(jid, { text: "ℹ️ Contoh: `/acc ORD-1234`" }, { quoted: msg });
    const order = getOrder(orderId);
    if (!order) return sock.sendMessage(jid, { text: `❌ Order \`#${orderId}\` tidak ditemukan.` }, { quoted: msg });
    if (order.status === "approved") {
      return sock.sendMessage(jid, { text: `ℹ️ Order \`#${orderId}\` sudah pernah disetujui sebelumnya.` }, { quoted: msg });
    }
    if (!hasAvailableSlotFor(order.customerPhone)) {
      return sock.sendMessage(
        jid,
        { text: `⚠️ Slot penuh (${countOccupiedSlots()}/${getRentalConfig().maxClients})! Naikkan slot dulu via \`/setslot\` atau hapus client lama.` },
        { quoted: msg }
      );
    }

    const existing = getClient(order.customerPhone);
    const now = Date.now();
    const baseExp = existing && existing.expiresAt > now ? existing.expiresAt : now;
    const newExpiresAt = baseExp + order.days * DAY_MS;

    updateOrder(order.id, { status: "approved", decidedAt: now });

    await scaffoldClientInstance(order.customerPhone, { tier: order.tier });
    const alreadyPaired = hasClientVault(order.customerPhone);

    if (alreadyPaired) {
      await updateClientTier(order.customerPhone, order.tier);
      await startClientService(order.customerPhone);
      upsertClient(order.customerPhone, {
        jid: order.customerJid,
        name: order.customerName,
        tier: order.tier,
        status: "active",
        expiresAt: newExpiresAt,
        reminded3d: false,
        reminded1d: false,
        pausedAt: 0,
      });

      await sock.sendMessage(order.customerJid, {
        text:
          `✅ *Pembayaran #${order.id} Disetujui!*\n\n` +
          `• *Paket:* \`${order.tier.toUpperCase()}\` (+${order.days} hari)\n` +
          `• *Aktif sampai:* ${formatDateWIB(newExpiresAt)}\n\n` +
          `🚀 _Userbot kamu langsung aktif tanpa perlu tautkan ulang!_`,
      });
      return sock.sendMessage(
        jid,
        {
          text:
            `✅ *Order #${order.id} Di-ACC (Perpanjang/Upgrade Instan)!*\n` +
            `• Client \`+${order.customerPhone}\` (\`${order.tier.toUpperCase()}\`) aktif sampai ${formatDateWIB(newExpiresAt)} (zero re-pairing).`,
        },
        { quoted: msg }
      );
    }

    // New client -> auto-deploy + real-time pairing code delivery!
    upsertClient(order.customerPhone, {
      jid: order.customerJid,
      name: order.customerName,
      tier: order.tier,
      status: "pairing",
      expiresAt: newExpiresAt,
      reminded3d: false,
      reminded1d: false,
      pausedAt: 0,
    });

    await sock.sendMessage(
      jid,
      {
        text:
          `✅ *Order #${order.id} Di-ACC!*\n` +
          `🚀 Memulai auto-deploy \`wa-client-${order.customerPhone}\` (\`${order.tier.toUpperCase()}\`, ${order.days} hari) & mengirim kode pairing ke pembeli...`,
      },
      { quoted: msg }
    );

    await sock.sendMessage(order.customerJid, {
      text:
        `✅ *Pembayaran Order #${order.id} Disetujui!*\n` +
        `🚀 Sedang menyiapkan Userbot WA *${order.tier.toUpperCase()}* kamu & meminta kode pairing 8 digit...\n` +
        `⏳ _Tunggu ~3–5 detik, kode akan langsung dikirim ke sini!_`,
    });

    await triggerClientPairingFlow(sock, {
      phone: order.customerPhone,
      customerJid: order.customerJid,
      tier: order.tier,
      expiresAt: newExpiresAt,
      notifyOwner: true,
      fresh: true,
    });
    return;
  }

  // 7. /tolak <ORD-xxxx> [alasan]
  if (cmd === "tolak") {
    const orderId = (args[0] || "").replace(/^#/, "").toUpperCase();
    const reason = args.slice(1).join(" ").trim() || "Bukti pembayaran belum sesuai / dana belum masuk.";
    if (!orderId) return sock.sendMessage(jid, { text: "ℹ️ Contoh: `/tolak ORD-1234 nominal kurang`" }, { quoted: msg });
    const order = getOrder(orderId);
    if (!order) return sock.sendMessage(jid, { text: `❌ Order \`#${orderId}\` tidak ditemukan.` }, { quoted: msg });
    updateOrder(order.id, { status: "rejected", decidedAt: Date.now(), rejectReason: reason });

    await sock.sendMessage(order.customerJid, {
      text:
        `❌ *Order #${order.id} Ditolak*\n` +
        `• *Alasan:* _${reason}_\n\n` +
        `Silakan hubungi admin jika ada kekeliruan, atau ketik \`/ubot\` untuk membuat order baru.`,
    });
    return sock.sendMessage(jid, { text: `✅ Order *#${order.id}* ditolak & pembeli sudah diberi tahu.` }, { quoted: msg });
  }

  // 8. /clients
  if (cmd === "clients") {
    const list = listClients();
    const cfg = getRentalConfig();
    if (!list.length) {
      return sock.sendMessage(jid, { text: `📊 Belum ada client Userbot terdaftar (Slot: 0/${cfg.maxClients}).` }, { quoted: msg });
    }
    const lines = [`📊 *Daftar Client WA Userbot (${countOccupiedSlots()}/${cfg.maxClients} slot aktif):*`, ""];
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      const rt = await getClientRuntimeInfo(c.phone);
      const rem = daysRemaining(c.expiresAt);
      const ico = rt.active ? "🟢" : c.status === "pairing" ? "⏳" : "⏸️";
      lines.push(
        `*${i + 1}.* ${ico} \`+${c.phone}\` (${c.name || "-"})`,
        `    Tier: \`${c.tier.toUpperCase()}\` • State: \`${rt.state}\` • RAM: \`${rt.memMb} MB\` • Sisa: *${rem}h*`
      );
    }
    lines.push(
      "",
      "_Admin: `/addclient <no> <lite|full> [hari]` • `/tier <no> <lite|full>` • `/extend <no> <hari>` • `/putus <no>` • `/stopclient` • `/startclient` • `/delclient`_"
    );
    return sock.sendMessage(jid, { text: lines.join("\n") }, { quoted: msg });
  }

  // 9. /addclient <nomor> <lite|full> [hari=30] (for instant manual deploy / free trial!)
  if (cmd === "addclient") {
    const phone = normalizePhone(args[0]);
    const tier = (args[1] || "full").toLowerCase();
    const days = Math.max(1, Math.min(365, parseInt(args[2] || "30", 10) || 30));
    if (!phone || !["lite", "full"].includes(tier)) {
      return sock.sendMessage(
        jid,
        { text: "ℹ️ Contoh: `/addclient 6281234567890 full 30` (atau `/addclient 628xxx full 1` untuk trial 1 hari)" },
        { quoted: msg }
      );
    }
    if (!hasAvailableSlotFor(phone)) {
      return sock.sendMessage(
        jid,
        { text: `⚠️ Slot penuh (${countOccupiedSlots()}/${getRentalConfig().maxClients})! Naikkan dulu via \`/setslot\`.` },
        { quoted: msg }
      );
    }

    const expiresAt = Date.now() + days * DAY_MS;
    const customerJid = `${phone}@s.whatsapp.net`;
    await scaffoldClientInstance(phone, { tier });
    upsertClient(phone, {
      jid: customerJid,
      name: `+${phone}`,
      tier,
      status: "pairing",
      expiresAt,
      reminded3d: false,
      reminded1d: false,
      pausedAt: 0,
    });

    await sock.sendMessage(
      jid,
      { text: `🚀 Manual deploy \`+${phone}\` (\`${tier.toUpperCase()}\`, ${days} hari) dimulai! Kode pairing dikirim ke target...` },
      { quoted: msg }
    );
    await triggerClientPairingFlow(sock, {
      phone,
      customerJid,
      tier,
      expiresAt,
      notifyOwner: true,
      fresh: !hasClientVault(phone),
    });
    return;
  }

  // 10. /tier <nomor> <lite|full>
  if (cmd === "tier") {
    const phone = normalizePhone(args[0]);
    const newTier = (args[1] || "").toLowerCase();
    if (!phone || !["lite", "full"].includes(newTier)) {
      return sock.sendMessage(jid, { text: "ℹ️ Contoh: `/tier 6281234567890 full` atau `lite`" }, { quoted: msg });
    }
    const client = getClient(phone);
    if (!client) return sock.sendMessage(jid, { text: `❌ Client \`+${phone}\` tidak ditemukan.` }, { quoted: msg });
    await updateClientTier(phone, newTier);
    upsertClient(phone, { tier: newTier });
    await sock.sendMessage(client.jid, {
      text: `✨ Paket Userbot WA kamu baru saja diubah admin ke *${newTier.toUpperCase()}*! Langsung aktif tanpa perlu pairing ulang.`,
    }).catch(() => {});
    return sock.sendMessage(jid, { text: `✅ Tier \`+${phone}\` diubah ke *${newTier.toUpperCase()}* (zero re-pairing!).` }, { quoted: msg });
  }

  // 11. /extend <nomor> <hari>
  if (cmd === "extend") {
    const phone = normalizePhone(args[0]);
    const days = parseInt(args[1] || "", 10);
    if (!phone || !days || days < 1 || days > 365) {
      return sock.sendMessage(jid, { text: "ℹ️ Contoh: `/extend 6281234567890 30`" }, { quoted: msg });
    }
    const client = getClient(phone);
    if (!client) return sock.sendMessage(jid, { text: `❌ Client \`+${phone}\` tidak ditemukan.` }, { quoted: msg });
    const base = client.expiresAt > Date.now() ? client.expiresAt : Date.now();
    const nextExp = base + days * DAY_MS;
    if (hasClientVault(phone)) {
      await startClientService(phone);
    }
    upsertClient(phone, {
      expiresAt: nextExp,
      status: hasClientVault(phone) ? "active" : "pairing",
      reminded3d: false,
      reminded1d: false,
      pausedAt: 0,
    });
    await sock.sendMessage(client.jid, {
      text: `🎉 Masa aktif Userbot kamu diperpanjang *+${days} hari* oleh admin!\n• Aktif sampai: *${formatDateWIB(nextExp)}*`,
    }).catch(() => {});
    return sock.sendMessage(jid, { text: `✅ \`+${phone}\` diperpanjang +${days} hari (s/d ${formatDateWIB(nextExp)}).` }, { quoted: msg });
  }

  // 12. /stopclient & /startclient
  if (cmd === "stopclient" || cmd === "startclient") {
    const phone = normalizePhone(args[0]);
    if (!phone) return sock.sendMessage(jid, { text: `ℹ️ Contoh: \`/${cmd} 6281234567890\`` }, { quoted: msg });
    const client = getClient(phone);
    if (!client) return sock.sendMessage(jid, { text: `❌ Client \`+${phone}\` tidak ditemukan.` }, { quoted: msg });
    if (cmd === "stopclient") {
      await stopClientService(phone);
      upsertClient(phone, { status: "paused", pausedAt: Date.now() });
      return sock.sendMessage(jid, { text: `⏸️ Service \`wa-client-${phone}\` dihentikan (vault tetap aman).` }, { quoted: msg });
    }
    if (!hasClientVault(phone)) {
      return sock.sendMessage(jid, { text: `⚠️ Client \`+${phone}\` belum pernah pairing. Jalankan \`/pair ${phone}\`.` }, { quoted: msg });
    }
    await startClientService(phone);
    upsertClient(phone, { status: "active", pausedAt: 0 });
    return sock.sendMessage(jid, { text: `🟢 Service \`wa-client-${phone}\` dinyalakan kembali!` }, { quoted: msg });
  }

  // 13. /putus <nomor> [keep|alasan] — Officially logout Linked Device on client's WA & disconnect!
  if (cmd === "putus" || cmd === "logoutclient" || cmd === "kickclient") {
    const phone = normalizePhone(args[0]);
    if (!phone) {
      return sock.sendMessage(
        jid,
        {
          text:
            "ℹ️ *Putus & Logout Userbot Client:*\n" +
            "• `/putus 6281234567890 [alasan]` — Logout resmi dari *Perangkat Tertaut* HP client + hapus service & folder\n" +
            "• `/putus 6281234567890 keep` — Logout perangkat saja (data langganan tetap disimpan, client bisa `/pair` ulang)",
        },
        { quoted: msg }
      );
    }
    const client = getClient(phone);
    const secondArg = (args[1] || "").toLowerCase();
    const keepRecord = secondArg === "keep" || secondArg === "simpan";
    const reason = keepRecord
      ? args.slice(2).join(" ").trim()
      : args.slice(1).join(" ").trim();

    await sock.sendMessage(
      jid,
      { text: `⏳ Memutus koneksi & mengirim perintah *logout resmi* ke perangkat tertaut \`+${phone}\`...` },
      { quoted: msg }
    );

    const lo = await logoutClientSession(phone);

    if (keepRecord) {
      if (client) {
        upsertClient(phone, { status: "pairing", pausedAt: Date.now() });
      }
      if (client?.jid) {
        await sock.sendMessage(client.jid, {
          text:
            `🔌 *Sesi Userbot WA Diputus oleh Admin*\n` +
            (reason ? `• *Alasan:* _${reason}_\n` : "") +
            `Perangkat tertaut telah di-logout otomatis. Ketik \`/pair\` jika ingin menautkan ulang.`,
        }).catch(() => {});
      }
      return sock.sendMessage(
        jid,
        {
          text:
            `🔌 *Sesi \`+${phone}\` berhasil di-logout!* (mode \`keep\`)\n` +
            `• *Status Logout WA:* \`${lo.status || lo.reason}\` (${lo.remoteLoggedOut ? "Perangkat tertaut dihapus dari HP ✅" : "Vault lokal dibersihkan"})\n` +
            `• *Langganan:* tetap tersimpan (client bisa \`/pair\` ulang).`,
        },
        { quoted: msg }
      );
    }

    await destroyClientInstance(phone);
    removeClientRecord(phone);

    const targetJid = client?.jid || `${phone}@s.whatsapp.net`;
    await sock.sendMessage(targetJid, {
      text:
        `🔌 *Layanan Userbot WA Kamu Telah Diputus oleh Admin*\n` +
        (reason ? `• *Alasan:* _${reason}_\n` : "") +
        `Perangkat tertaut telah di-logout otomatis & seluruh data sesi di server sudah dihapus bersih. Terima kasih sudah berlangganan!`,
    }).catch(() => {});

    return sock.sendMessage(
      jid,
      {
        text:
          `🔌 *Userbot \`+${phone}\` berhasil diputus total!*\n` +
          `• *Status Logout WA:* \`${lo.status || lo.reason}\` (${lo.remoteLoggedOut ? "Perangkat tertaut langsung hilang dari HP client ✅" : "Vault lokal dibersihkan"})\n` +
          `• *Service, unit, folder & DB:* sudah dibersihkan permanen.`,
      },
      { quoted: msg }
    );
  }

  // 14. /delclient <nomor>
  if (cmd === "delclient") {
    const phone = normalizePhone(args[0]);
    if (!phone) return sock.sendMessage(jid, { text: "ℹ️ Contoh: `/delclient 6281234567890`" }, { quoted: msg });
    await logoutClientSession(phone).catch(() => {});
    await destroyClientInstance(phone);
    removeClientRecord(phone);
    return sock.sendMessage(
      jid,
      { text: `🗑️ Client \`+${phone}\` berhasil di-logout & dihapus permanen (service, unit, folder & vault dibersihkan).` },
      { quoted: msg }
    );
  }
}

// =========================================================================
// --- BACKGROUND AUTO-EXPIRY & RENEWAL REMINDER SCHEDULER ---
// =========================================================================

let rentalInterval = null;

export function startRentalScheduler(getSock) {
  if (rentalInterval) return;
  rentalInterval = setInterval(async () => {
    const sock = getSock?.();
    if (!sock) return;

    const now = Date.now();
    const ownerJid = getPrimaryOwnerJid();

    for (const c of listClients()) {
      if (!c.expiresAt) continue;

      // 1. Expired active client -> auto-pause service (keep vault for 3-day grace period!)
      if (c.status === "active" && now > c.expiresAt) {
        try {
          await stopClientService(c.phone);
          upsertClient(c.phone, { status: "paused", pausedAt: now });
          await sock.sendMessage(c.jid, {
            text:
              `⏸️ *Masa Aktif Userbot WA Berakhir*\n\n` +
              `Layanan Userbot \`${c.tier.toUpperCase()}\` kamu telah di-pause otomatis.\n` +
              `Sesi WA kamu masih disimpan aman selama *3 hari* — ketik \`/ubot\` sekarang untuk perpanjang instan tanpa perlu pairing ulang!`,
          }).catch(() => {});
          if (ownerJid && ownerJid !== c.jid) {
            await sock.sendMessage(ownerJid, {
              text: `⏸️ Client \`+${c.phone}\` (\`${c.tier.toUpperCase()}\`) otomatis di-pause karena masa aktif habis.`,
            }).catch(() => {});
          }
        } catch (err) {
          console.warn(`[RentalScheduler] Pause failed for +${c.phone}:`, err.message);
        }
        continue;
      }

      if (c.status !== "active") continue;
      const msLeft = c.expiresAt - now;

      // 2. H-1 reminder (<= 24 hours left)
      if (msLeft <= DAY_MS && !c.reminded1d) {
        upsertClient(c.phone, { reminded1d: true, reminded3d: true });
        await sock.sendMessage(c.jid, {
          text:
            `⏰ *Pengingat H-1 Masa Aktif Userbot*\n\n` +
            `Paket *${c.tier.toUpperCase()}* kamu akan berakhir pada *${formatDateWIB(c.expiresAt)}*.\n` +
            `Ketik \`/ubot\` sekarang untuk perpanjang biar Userbot tetap jalan 24/7 tanpa jeda!`,
        }).catch(() => {});
      } else if (msLeft <= 3 * DAY_MS && !c.reminded3d) {
        // 3. H-3 reminder (<= 72 hours left)
        upsertClient(c.phone, { reminded3d: true });
        await sock.sendMessage(c.jid, {
          text:
            `🔔 *Pengingat H-3 Masa Aktif Userbot*\n\n` +
            `Paket *${c.tier.toUpperCase()}* kamu tersisa ~3 hari lagi (berakhir *${formatDateWIB(c.expiresAt)}*).\n` +
            `Mau perpanjang tanpa ribet pairing ulang? Langsung ketik \`/ubot\` ya!`,
        }).catch(() => {});
      }
    }
  }, 10 * 60 * 1000);
  rentalInterval.unref();
}
