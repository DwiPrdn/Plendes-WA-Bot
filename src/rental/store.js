import fs from "fs";
import path from "path";
import crypto from "crypto";
import { DATA_DIR, DB_DIR, OWNER_NUMBERS, WA_PHONE_NUMBER } from "../config.js";
import { resolvePreferredDmJid } from "../store.js";

const STORE_FILE = path.join(DB_DIR, "rental_store.json");
const DEFAULT_QRIS_PATH = path.join(DATA_DIR, "qris.jpg");
const ORDER_UNPAID_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

const DEFAULT_PACKAGES = {
  lite_30: {
    id: "lite_30",
    code: "1",
    tier: "lite",
    days: 30,
    price: 15000,
    label: "LITE • 30 Hari",
    desc: "Story WA HD 1:1 (4K 120fps), Stiker .s/.toimg, AFK, PM Guard, Tools Grup",
  },
  full_30: {
    id: "full_30",
    code: "2",
    tier: "full",
    days: 30,
    price: 25000,
    label: "FULL • 30 Hari",
    desc: "Semua fitur LITE + Story WA Auto-Musik (.swm), Downloader 13 Platform (.dl & .sw link), Anti-Delete (.antidel)",
  },
  full_90: {
    id: "full_90",
    code: "3",
    tier: "full",
    days: 90,
    price: 65000,
    label: "FULL • 90 Hari (Hemat 10k)",
    desc: "Paket FULL langsung aktif 3 bulan penuh (lebih hemat & gak ribet perpanjang tiap bulan)",
  },
};

function defaultState() {
  return {
    maxClients: Math.max(1, Number(process.env.RENTAL_MAX_CLIENTS || 5)),
    qrisPath: DEFAULT_QRIS_PATH,
    paymentNote:
      "Scan QRIS di atas dengan nominal *PERSIS* sampai 3 digit terakhir, lalu langsung kirim *screenshot bukti transfer* di chat ini.",
    packages: structuredClone(DEFAULT_PACKAGES),
    orders: {},
    clients: {},
  };
}

let _state = loadState();

function loadState() {
  try {
    if (fs.existsSync(STORE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
      const base = defaultState();
      return {
        ...base,
        ...raw,
        packages: { ...base.packages, ...(raw.packages || {}) },
        orders: raw.orders || {},
        clients: raw.clients || {},
      };
    }
  } catch (err) {
    console.error("[RentalStore] Failed loading store:", err.message);
  }
  return defaultState();
}

export function saveRentalState() {
  const tmp = `${STORE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(_state, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, STORE_FILE);
}

export function reloadRentalState() {
  _state = loadState();
  return _state;
}

export function getRentalConfig() {
  return _state;
}

export function normalizePhone(raw) {
  let d = String(raw || "").split("@")[0].split(":")[0].replace(/\D+/g, "");
  if (d.startsWith("0")) d = "62" + d.slice(1);
  if (d.length < 8 || d.length > 15) return "";
  return d;
}

export function formatRupiah(num) {
  const n = Math.max(0, Math.round(Number(num) || 0));
  return "Rp " + n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

export function formatDateWIB(tsMs) {
  if (!tsMs) return "-";
  return (
    new Intl.DateTimeFormat("id-ID", {
      timeZone: "Asia/Jakarta",
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(tsMs)) + " WIB"
  );
}

export function daysRemaining(expiresAt) {
  if (!expiresAt) return 0;
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / (24 * 60 * 60 * 1000)));
}

export function getPrimaryOwnerPhone() {
  for (const num of OWNER_NUMBERS) {
    if (num && num !== WA_PHONE_NUMBER) return num;
  }
  return WA_PHONE_NUMBER || Array.from(OWNER_NUMBERS)[0] || "";
}

export function getPrimaryOwnerJid() {
  const num = getPrimaryOwnerPhone();
  return num ? resolvePreferredDmJid(num) : "";
}

export function setMaxClients(n) {
  _state.maxClients = Math.max(1, Math.min(50, Math.floor(Number(n) || 5)));
  saveRentalState();
  return _state.maxClients;
}

export function setQrisPath(p) {
  _state.qrisPath = p;
  saveRentalState();
}

export function setPaymentNote(note) {
  _state.paymentNote = String(note || "").trim();
  saveRentalState();
}

export function setPackagePrice(pkgKey, price) {
  const keyMap = {
    lite30: "lite_30",
    lite_30: "lite_30",
    lite: "lite_30",
    full30: "full_30",
    full_30: "full_30",
    full: "full_30",
    full90: "full_90",
    full_90: "full_90",
  };
  const realKey = keyMap[String(pkgKey || "").toLowerCase()];
  if (!realKey || !_state.packages[realKey]) return null;
  const p = Math.max(1000, Math.floor(Number(price) || 0));
  _state.packages[realKey].price = p;
  saveRentalState();
  return _state.packages[realKey];
}

export function getPackageBySelection(input) {
  const clean = String(input || "").trim().toLowerCase();
  for (const pkg of Object.values(_state.packages)) {
    if (clean === pkg.code || clean === pkg.id) return pkg;
  }
  if (clean === "lite") return _state.packages.lite_30;
  if (clean === "full") return _state.packages.full_30;
  return null;
}

export function pruneExpiredUnpaidOrders() {
  const now = Date.now();
  let changed = false;
  for (const ord of Object.values(_state.orders)) {
    if (ord.status === "pending_proof" && now - (ord.createdAt || 0) > ORDER_UNPAID_TTL_MS) {
      ord.status = "expired";
      changed = true;
    }
  }
  if (changed) saveRentalState();
}

export function countOccupiedSlots() {
  const now = Date.now();
  let count = 0;
  for (const c of Object.values(_state.clients)) {
    if (["active", "pairing"].includes(c.status) && (!c.expiresAt || c.expiresAt > now)) {
      count += 1;
    }
  }
  return count;
}

export function hasAvailableSlotFor(phone) {
  const norm = normalizePhone(phone);
  const existing = norm ? _state.clients[norm] : null;
  // Existing active/pairing clients renewing or upgrading do NOT consume an extra slot
  if (existing && ["active", "pairing"].includes(existing.status)) return true;
  return countOccupiedSlots() < _state.maxClients;
}

export function getClient(phone) {
  const norm = normalizePhone(phone);
  return norm ? _state.clients[norm] || null : null;
}

export function listClients() {
  return Object.values(_state.clients).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export function upsertClient(phone, patch) {
  const norm = normalizePhone(phone);
  if (!norm) throw new Error("Nomor WA tidak valid.");
  const cur = _state.clients[norm] || {
    phone: norm,
    jid: `${norm}@s.whatsapp.net`,
    name: "",
    tier: "lite",
    status: "pairing",
    serviceName: `wa-client-${norm}`,
    dir: `/home/whyuxxx/wa-clients/c_${norm}`,
    createdAt: Date.now(),
    expiresAt: 0,
    reminded3d: false,
    reminded1d: false,
    pausedAt: 0,
  };
  _state.clients[norm] = { ...cur, ...patch, phone: norm };
  saveRentalState();
  return _state.clients[norm];
}

export function removeClientRecord(phone) {
  const norm = normalizePhone(phone);
  if (!norm || !_state.clients[norm]) return false;
  delete _state.clients[norm];
  saveRentalState();
  return true;
}

export function getOrder(orderId) {
  const id = String(orderId || "").trim().toUpperCase();
  return _state.orders[id] || null;
}

export function listPendingOrders() {
  pruneExpiredUnpaidOrders();
  return Object.values(_state.orders)
    .filter((o) => o.status === "pending_proof" || o.status === "waiting_acc")
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

export function getActiveUnpaidOrderByPhone(phone) {
  pruneExpiredUnpaidOrders();
  const norm = normalizePhone(phone);
  if (!norm) return null;
  return (
    Object.values(_state.orders)
      .filter((o) => o.customerPhone === norm && o.status === "pending_proof")
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0] || null
  );
}

export function getWaitingAccOrderByPhone(phone) {
  const norm = normalizePhone(phone);
  if (!norm) return null;
  return (
    Object.values(_state.orders)
      .filter((o) => o.customerPhone === norm && o.status === "waiting_acc")
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0] || null
  );
}

export function createOrder({ customerJid, customerPhone, customerName, pkgId }) {
  pruneExpiredUnpaidOrders();
  const norm = normalizePhone(customerPhone);
  if (!norm) throw new Error("Nomor WA tidak valid.");
  const pkg = _state.packages[pkgId];
  if (!pkg) throw new Error("Paket tidak ditemukan.");

  // Auto-cancel previous unpaid pending_proof order from the same user
  for (const ord of Object.values(_state.orders)) {
    if (ord.customerPhone === norm && ord.status === "pending_proof") {
      ord.status = "cancelled";
    }
  }

  // Pick a unique 3-digit suffix (101..899) not colliding with active pending/waiting orders
  const usedTotals = new Set(
    Object.values(_state.orders)
      .filter((o) => o.status === "pending_proof" || o.status === "waiting_acc")
      .map((o) => o.totalPrice)
  );
  let uniqueCode = 101 + (crypto.randomBytes(2).readUInt16BE(0) % 799);
  for (let i = 0; i < 40; i++) {
    if (!usedTotals.has(pkg.price + uniqueCode)) break;
    uniqueCode = 101 + ((uniqueCode + 17) % 799);
  }

  let orderId = "";
  for (let i = 0; i < 20; i++) {
    const cand = `ORD-${String(1000 + (crypto.randomBytes(2).readUInt16BE(0) % 9000))}`;
    if (!_state.orders[cand]) {
      orderId = cand;
      break;
    }
  }
  if (!orderId) orderId = `ORD-${Date.now().toString().slice(-5)}`;

  const existingClient = _state.clients[norm];
  const order = {
    id: orderId,
    customerJid: customerJid || `${norm}@s.whatsapp.net`,
    customerPhone: norm,
    customerName: String(customerName || `+${norm}`).slice(0, 60),
    pkgId: pkg.id,
    pkgLabel: pkg.label,
    tier: pkg.tier,
    days: pkg.days,
    basePrice: pkg.price,
    uniqueCode,
    totalPrice: pkg.price + uniqueCode,
    isRenewal: Boolean(existingClient),
    status: "pending_proof",
    createdAt: Date.now(),
    proofAt: 0,
    decidedAt: 0,
    rejectReason: "",
  };
  _state.orders[orderId] = order;
  saveRentalState();
  return order;
}

export function updateOrder(orderId, patch) {
  const id = String(orderId || "").trim().toUpperCase();
  if (!_state.orders[id]) return null;
  _state.orders[id] = { ..._state.orders[id], ...patch };
  saveRentalState();
  return _state.orders[id];
}
