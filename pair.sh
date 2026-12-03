#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node 2>/dev/null || ls -d "$HOME/.nvm/versions/node/"*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)}"
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
  echo "❌ Node.js tidak ditemukan! Install Node.js v20+ atau set NODE_BIN."
  exit 1
fi
ENV_FILE="$ROOT_DIR/.env"

cd "$ROOT_DIR"

FRESH=0
USE_QR=0
POSITIONAL=()
for arg in "$@"; do
  if [[ "$arg" == "--fresh" ]]; then
    FRESH=1
  elif [[ "$arg" == "--qr" ]]; then
    USE_QR=1
  else
    POSITIONAL+=("$arg")
  fi
done

RAW_BOT_PHONE="${POSITIONAL[0]:-}"
RAW_OWNER_PHONE="${POSITIONAL[1]:-}"

normalize_id_phone() {
  local digits
  digits="$(echo "$1" | tr -cd '0-9')"
  if [[ "$digits" == 0* ]]; then
    digits="62${digits:1}"
  fi
  echo "$digits"
}

if [[ -z "$RAW_BOT_PHONE" ]]; then
  echo "========================================================"
  echo "  📱 Plendes WA — Setup Pairing Code (8 Digit)"
  echo "========================================================"
  read -r -p "Masukkan nomor WA BOT (contoh 62812xxxx / 0812xxxx): " RAW_BOT_PHONE
fi

BOT_PHONE="$(normalize_id_phone "$RAW_BOT_PHONE")"
if [[ ${#BOT_PHONE} -lt 9 ]]; then
  echo "❌ Nomor WhatsApp tidak valid: '$RAW_BOT_PHONE'"
  exit 1
fi

if [[ -z "$RAW_OWNER_PHONE" ]]; then
  echo ""
  read -r -p "Masukkan nomor WA OWNER kamu (opsional, Enter jika sama/lewati): " RAW_OWNER_PHONE || true
fi
OWNER_PHONE="$(normalize_id_phone "$RAW_OWNER_PHONE")"

# Update .env safely without disturbing API keys
upsert_env() {
  local key="$1"
  local val="$2"
  if grep -qE "^${key}=" "$ENV_FILE" 2>/dev/null; then
    sed -i "s|^${key}=.*|${key}=${val}|" "$ENV_FILE"
  else
    echo "${key}=${val}" >> "$ENV_FILE"
  fi
}

touch "$ENV_FILE"
chmod 600 "$ENV_FILE"
upsert_env "WA_PHONE_NUMBER" "$BOT_PHONE"
if [[ -n "$OWNER_PHONE" ]]; then
  upsert_env "OWNER_NUMBERS" "$OWNER_PHONE"
fi

echo "✅ Disimpan ke .env -> WA_PHONE_NUMBER=${BOT_PHONE}${OWNER_PHONE:+, OWNER_NUMBERS=${OWNER_PHONE}}"

if [[ -f "$ROOT_DIR/auth_info/creds.json" ]]; then
  if [[ "$FRESH" -eq 1 ]] || ! grep -q '"registered":true' "$ROOT_DIR/auth_info/creds.json" 2>/dev/null; then
    echo "🧹 Membersihkan sesi lama/belum selesai di auth_info/..."
    rm -rf "$ROOT_DIR/auth_info"/*
  else
    echo "ℹ️  Sesi aktif auth_info/creds.json sudah terhubung."
    read -r -p "Hapus sesi lama & pair ulang? [y/N]: " ans
    if [[ "${ans,,}" == "y" || "${ans,,}" == "yes" ]]; then
      rm -rf "$ROOT_DIR/auth_info"/*
    else
      echo "Batal. Jika ingin jalankan bot: sudo systemctl enable --now plendes-wa.service"
      exit 0
    fi
  fi
fi

mkdir -p "$ROOT_DIR/auth_info"
chmod 700 "$ROOT_DIR/auth_info"

echo ""
if [[ "$USE_QR" -eq 1 ]]; then
  echo "⏳ Menghubungkan ke server WhatsApp untuk menampilkan QR Code..."
  exec "$NODE_BIN" "$ROOT_DIR/src/index.js" --qr --pair-only
else
  echo "⏳ Menghubungkan ke server WhatsApp untuk meminta Kode Pairing 8 digit..."
  exec "$NODE_BIN" "$ROOT_DIR/src/index.js" --pair "$BOT_PHONE" --pair-only
fi
