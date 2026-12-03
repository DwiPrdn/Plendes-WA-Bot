# Plendes-WA-Bot

[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Baileys](https://img.shields.io/badge/WhatsApp-Baileys%20MD-25D366?logo=whatsapp&logoColor=white)](https://github.com/WhiskeySockets/Baileys)
[![Python](https://img.shields.io/badge/Engine-Python%203.12%2B-blue?logo=python&logoColor=white)](https://www.python.org/)
[![AI](https://img.shields.io/badge/AI-Gemini%20%26%20FLUX-4285F4?logo=google&logoColor=white)](https://aistudio.google.com/)
[![OS](https://img.shields.io/badge/OS-Linux%20%7C%20systemd-success?logo=linux&logoColor=white)](https://github.com/)

A standalone, all-in-one WhatsApp Multi-Device bot powered by **Node.js (Baileys)** paired with a high-performance **Python Media, AI, Sticker & Telemetry Worker** over authenticated localhost HTTP (`127.0.0.1:18765`). Completely self-contained with isolated JSON storage, session directory, cookies, and systemd service.

---

## Core Highlights

- **13-Platform Native Media Downloader**: Auto-detects links or `/dl <url> [720p|1080p|1440p|4k]` across TikTok, Instagram, YouTube/Shorts, Spotify (320k MP3 & Playlist ZIP), X/Twitter, Threads, Reddit, Pinterest, Bluesky, Facebook, CapCut, SoundCloud, and Pixiv — accelerated by a persistent `aria2c` daemon. Switch output delivery between video & document via `/vidset video|doc`.
- **Music & Shazam Identification**: Search/download tracks with `/msc <query|url>` or reply to any audio/video/voice note with `/msc` for instant Shazam recognition.
- **Gemini AI, Voice PTT & FLUX Image Generation**: Conversational `/aigm <prompt>` (vision-aware for images/stickers + threaded reply memory), `/aigv <prompt>` (Edge-TTS voice note PTT), `/draw <prompt>` (1024×1024 FLUX), `/setstyle`, `/statusai`, and `/resetai`.
- **Crisp Native WhatsApp Stickers**: `/s` / `/snatch` (photo, video, GIF, or social link with optional `Pack|Author` and start timestamp) powered by a sharpness-first WebP binary-search optimizer (`compression_level=6`, lossless static fallback, animated WebP up to 500 KB), plus 2× supersampled Quotly bubbles (`/qu`) and `/toimg`.
- **Utilities & Broadcast Cards**: Gofile cloud mirroring (`/mirror`), live F1 & MotoGP telemetry PNG cards (`/racing`, `/f1`, `/motogp`), automated prayer alerts (`/praytime <city|off>`), and system Bento telemetry PNG (`/stats`).
- **Granular Group Firewall & Remote DM Control**:
  - Groups are **locked by default** so the bot never spams unapproved chats until the owner grants modules (`/perm all` or `/perm downloader stickers ai`).
  - Remote DM group manager (`/groups`, `/permlist`) to list all joined groups, toggle permissions, or leave groups right from owner DM.
  - Owner-only rate-limited announcement broadcaster (`/ann` / `/bc`) supporting text/media, scope flags (`-g`, `-d`, `--allgroups`), and jittered pacing.
  - Full Rose/Telegram-parity moderation suite with anti-spam pacing: `/filter` (stickers/photos/videos/GIFs/voice notes/docs, `"phrases"`, `(multi, triggers)`, Unicode word boundaries, `exact:`/`prefix:`/`contains:`), `/filters`, `/stop`, `/stopall`, `/save`/`/get`/`#note`/`/notes`/`/clear`/`/notereply` (full media), `/welcome [on|off|noformat]`/`/setwelcome`/`/resetwelcome` (media + batched join pacing), `/moddelay`, `/bl`, `/unbl`, `/kick`, `/ban`, `/hidetag`, `/tagall`.

---

## Quick Start

### 1. Automated Setup & Validation (Recommended)
```bash
git clone https://github.com/DwiPrdn/Plendes-WA-Bot.git ~/plendes-wa
cd ~/plendes-wa
chmod +x install.sh
./install.sh          # installs FFmpeg, Aria2, WebP, Node v24 (NVM), npm & Python venv dependencies
# Read-only health check / installation validator:
./install.sh --check
```

Manual install (if preferred):
```bash
cp .env.example .env && chmod 600 .env
# Edit .env and fill in WA_PHONE_NUMBER, OWNER_NUMBERS, GEMINI_KEYS, GROQ_KEY, WORKER_SECRET, etc.
npm install
python3 -m venv .venv && ./.venv/bin/pip install -r requirements.txt
```

### 2. Pair Your WhatsApp Number (8-Digit Code or QR)
Run once in your terminal to link your WhatsApp bot number:
```bash
./pair.sh 628BOT_NUMBER 628OWNER_NUMBER
# Or pair via QR Code:
./pair.sh --qr
```
- **Arg 1**: WhatsApp number used for the **bot** (international format without `+`).
- **Arg 2 (optional)**: Your personal **owner** WhatsApp number.
- On the bot phone: **WhatsApp → Menu (⋮) → Linked Devices → Link a Device → Link with phone number instead** → enter the 8-digit code shown in your terminal.

### 3. Run 24/7 with `systemd`
Use the multi-instance safe service installer (auto-detects existing `plendes-wa.service` name & `WORKER_PORT` conflicts on shared VPS):
```bash
./setup-service.sh              # interactive (auto-suggests unique service name & free worker port)
# Or without sudo (user-level systemd):
./setup-service.sh --user
# Or explicit custom name:
./setup-service.sh --name plendes-wa-2 -y
```
*(If using the WA Userbot Rental feature `/sewa`, also enable systemd user linger: `sudo loginctl enable-linger "$USER"`.)*

Validate & view live logs:
```bash
./install.sh --check
sudo journalctl -u plendes-wa.service -f
```

---

## Supported Command Prefixes
`/`, `!`, or `.` — run `/help` inside WhatsApp for the full interactive command reference.
