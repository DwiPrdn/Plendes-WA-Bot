#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Plendes-WA-Bot — Universal Installer & Installation Validator
# Installs Node.js, Python venv/packages, FFmpeg/Aria2/WebP tools,
# initializes folders & validates the full runtime stack.
# ==============================================================================

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ASSUME_YES=0
NO_SYSTEM=0
NO_VENV=0
CHECK_ONLY=0
CHECK_FAILS=0

usage() {
  cat <<EOF
Usage: ./install.sh [OPTIONS]

Installer & validator for Plendes-WA-Bot (Node.js Baileys + Python Worker).

Options:
  -y, --yes        Unattended mode
  --no-system      Skip apt/dnf/pacman & NVM Node install
  --no-venv        Use system Python / radp-worker instead of ./.venv
  --check          Read-only validation check (exit 0 only if installation is healthy)
  -h, --help       Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -y|--yes) ASSUME_YES=1; shift ;;
    --no-system) NO_SYSTEM=1; shift ;;
    --no-venv) NO_VENV=1; shift ;;
    --check) CHECK_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "❌ Unknown option: $1"; usage; exit 1 ;;
  esac
done

info() { echo "ℹ️  $*"; }
ok()   { echo "✅ $*"; }
warn() { echo "⚠️  $*"; }
fail() { echo "❌ $*"; CHECK_FAILS=$((CHECK_FAILS + 1)); }

run_priv() {
  if [[ "$EUID" -eq 0 ]]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    fail "Akses root/sudo dibutuhkan untuk: $*"
    return 1
  fi
}

find_node() {
  local cand=""
  if command -v node >/dev/null 2>&1; then
    cand="$(command -v node)"
  else
    cand="$(ls -d "$HOME/.nvm/versions/node/"*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
  fi
  echo "$cand"
}

find_python() {
  if [[ -x "$ROOT_DIR/.venv/bin/python" ]]; then
    echo "$ROOT_DIR/.venv/bin/python"
  elif [[ -x "$ROOT_DIR/venv/bin/python" ]]; then
    echo "$ROOT_DIR/venv/bin/python"
  elif command -v radp-worker >/dev/null 2>&1; then
    command -v radp-worker
  elif command -v python3 >/dev/null 2>&1; then
    command -v python3
  else
    echo ""
  fi
}

node_major() {
  "$1" -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo "0"
}

install_system_deps() {
  [[ "$NO_SYSTEM" -eq 1 ]] && { warn "Skipping system package install (--no-system)."; return 0; }
  local missing=()
  command -v ffmpeg >/dev/null 2>&1 || missing+=(ffmpeg)
  command -v aria2c >/dev/null 2>&1 || missing+=(aria2)
  command -v webpmux >/dev/null 2>&1 || missing+=(webp)
  command -v python3 >/dev/null 2>&1 || missing+=(python3 python3-venv python3-pip)
  command -v curl >/dev/null 2>&1 || missing+=(curl)
  command -v git >/dev/null 2>&1 || missing+=(git)

  if command -v apt-get >/dev/null 2>&1; then
    python3 -m venv --help >/dev/null 2>&1 || missing+=(python3-venv)
    [[ ${#missing[@]} -gt 0 ]] && {
      info "Installing OS packages: ${missing[*]}"
      run_priv apt-get update -qq
      run_priv env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}"
    }
  elif [[ ${#missing[@]} -gt 0 ]]; then
    if command -v dnf >/dev/null 2>&1; then
      run_priv dnf install -y "${missing[@]}"
    elif command -v pacman >/dev/null 2>&1; then
      run_priv pacman -Sy --noconfirm "${missing[@]}"
    else
      warn "Package manager tidak dikenali; pastikan terinstall: ${missing[*]}"
    fi
  fi

  local nbin major=0
  nbin="$(find_node)"
  [[ -n "$nbin" ]] && major="$(node_major "$nbin")"
  if [[ "$major" -lt 20 ]]; then
    info "Installing Node.js 24 LTS via NVM..."
    export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
    if [[ ! -s "$NVM_DIR/nvm.sh" ]]; then
      curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
    fi
    # shellcheck disable=SC1091
    source "$NVM_DIR/nvm.sh"
    nvm install 24
    nvm alias default 24
  fi
}

validate_installation() {
  echo "=== Validasi Instalasi Plendes-WA-Bot ($ROOT_DIR) ==="
  local nbin major=0
  nbin="$(find_node)"
  if [[ -n "$nbin" && -x "$nbin" ]]; then
    major="$(node_major "$nbin")"
    if [[ "$major" -ge 20 ]]; then
      ok "Node.js: $($nbin -v) ($nbin)"
    else
      fail "Node.js terlalu lama ($($nbin -v)); butuh v20+"
    fi
  else
    fail "Node.js tidak ditemukan (butuh v20+)."
  fi

  local pybin
  pybin="$(find_python)"
  if [[ -n "$pybin" && -x "$pybin" ]]; then
    ok "Python engine: $("$pybin" --version 2>&1) ($pybin)"
  else
    fail "Python 3 / .venv tidak ditemukan."
  fi

  for bin in ffmpeg ffprobe aria2c webpmux cwebp gif2webp; do
    if command -v "$bin" >/dev/null 2>&1; then
      ok "Binary '$bin' tersedia ($(command -v "$bin"))"
    else
      fail "Binary '$bin' belum terinstall (paket: ffmpeg / aria2 / webp)."
    fi
  done

  if [[ -d "$ROOT_DIR/node_modules/@whiskeysockets/baileys" ]]; then
    ok "Node dependencies terinstall (Baileys tersedia)"
  else
    fail "node_modules/@whiskeysockets/baileys belum ada — jalankan npm install."
  fi

  if [[ -n "$nbin" && -x "$nbin" && -d "$ROOT_DIR/node_modules" ]]; then
    if (cd "$ROOT_DIR" && "$nbin" --input-type=module -e 'import "@whiskeysockets/baileys"; import "dotenv"; import "node-cache"; import "pino"; import "qrcode-terminal";' 2>/dev/null); then
      ok "Import ESM Node.js valid"
    else
      fail "Gagal import package Node.js di $ROOT_DIR/node_modules"
    fi

    local js_err=0
    while IFS= read -r -d '' jf; do
      if ! "$nbin" --check "$jf" >/dev/null 2>&1; then
        fail "Syntax error JS pada ${jf#"$ROOT_DIR"/}"
        js_err=1
      fi
    done < <(find "$ROOT_DIR/src" -name '*.js' -print0)
    [[ "$js_err" -eq 0 ]] && ok "Syntax check src/**/*.js bersih"
  fi

  if [[ -n "$pybin" && -x "$pybin" ]]; then
    if "$pybin" -c 'import aiohttp, bs4, cryptography, edge_tts, orjson, PIL, psutil, dotenv, shazamio, telethon, uvloop, yt_dlp, yt_dlp_ejs' 2>/dev/null; then
      ok "Seluruh modul Python di requirements.txt terimport valid"
    else
      fail "Ada modul Python yang belum terinstall (cek requirements.txt)"
    fi

    local py_err=0
    while IFS= read -r -d '' pf; do
      if ! "$pybin" -m py_compile "$pf" >/dev/null 2>&1; then
        fail "Syntax error Python pada ${pf#"$ROOT_DIR"/}"
        py_err=1
      fi
    done < <(find "$ROOT_DIR/py_worker" -name '*.py' -print0)
    [[ "$py_err" -eq 0 ]] && ok "Syntax check py_worker/**/*.py bersih"
  fi

  if [[ -f "$ROOT_DIR/.env" ]]; then
    ok "File .env ditemukan"
  else
    warn "File .env belum ada (salin dari .env.example lalu isi WA_PHONE_NUMBER, OWNER_NUMBERS, WORKER_SECRET, GEMINI_KEYS)"
  fi

  if [[ -f "$ROOT_DIR/auth_info/creds.json" ]]; then
    ok "WhatsApp creds (auth_info/creds.json) sudah ter-pair"
  else
    info "auth_info/creds.json belum ada — pair dulu: ./pair.sh 628BOT 628OWNER (atau ./pair.sh --qr)"
  fi

  if [[ "$CHECK_FAILS" -gt 0 ]]; then
    echo "❌ Validasi Plendes-WA-Bot gagal ($CHECK_FAILS error)."
    return 1
  fi
  echo "🎉 Validasi Plendes-WA-Bot LULUS!"
  return 0
}

if [[ "$CHECK_ONLY" -eq 1 ]]; then
  validate_installation
  exit $?
fi

cd "$ROOT_DIR"
install_system_deps

NBIN="$(find_node)"
[[ -n "$NBIN" && -x "$NBIN" ]] || { echo "❌ Node.js tidak tersedia setelah setup."; exit 1; }
NPM_BIN="$(dirname "$NBIN")/npm"
[[ -x "$NPM_BIN" ]] || NPM_BIN="$(command -v npm)"

echo "📦 Menjalankan npm install..."
PATH="$(dirname "$NBIN"):$PATH" "$NPM_BIN" install --no-audit --no-fund

if [[ "$NO_VENV" -eq 0 ]]; then
  PY_SYS="$(command -v radp-worker 2>/dev/null || command -v python3)"
  if [[ ! -x "$ROOT_DIR/.venv/bin/python" ]]; then
    if command -v radp-worker >/dev/null 2>&1 && radp-worker -c 'import aiohttp, bs4, cryptography, edge_tts, orjson, PIL, psutil, dotenv, shazamio, telethon, uvloop, yt_dlp, yt_dlp_ejs' 2>/dev/null; then
      ok "Shared Python (radp-worker) sudah lengkap dengan seluruh dependency."
    else
      info "Membuat Python virtualenv di .venv..."
      "$PY_SYS" -m venv "$ROOT_DIR/.venv"
      "$ROOT_DIR/.venv/bin/pip" install --upgrade pip
      "$ROOT_DIR/.venv/bin/pip" install -r "$ROOT_DIR/requirements.txt"
    fi
  else
    info "Memperbarui Python dependencies di .venv..."
    "$ROOT_DIR/.venv/bin/pip" install -r "$ROOT_DIR/requirements.txt"
  fi
fi

if [[ ! -f "$ROOT_DIR/.env" && -f "$ROOT_DIR/.env.example" ]]; then
  cp "$ROOT_DIR/.env.example" "$ROOT_DIR/.env"
  chmod 600 "$ROOT_DIR/.env"
  ok "Membuat .env baru dari .env.example (mode 0600)"
fi

mkdir -p -m 700 "$ROOT_DIR/auth_info"
mkdir -p "$ROOT_DIR/data/db" "$ROOT_DIR/data/proofs" "$ROOT_DIR/data/saved_media" "$ROOT_DIR/logs"
chmod +x "$ROOT_DIR/start.sh" "$ROOT_DIR/pair.sh" "$ROOT_DIR/setup-service.sh" "$ROOT_DIR/install.sh" 2>/dev/null || true

validate_installation
echo ""
echo "Langkah berikutnya:"
echo "  1. Edit .env (WA_PHONE_NUMBER, OWNER_NUMBERS, WORKER_SECRET, GEMINI_KEYS)"
echo "  2. Pair WhatsApp: ./pair.sh 628BOT 628OWNER  (atau ./pair.sh --qr)"
echo "  3. Pasang service: ./setup-service.sh"
