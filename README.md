# Plendes WA — Standalone All-in-One WhatsApp Bot

Bot WhatsApp mandiri berbasis **Baileys Multi-Device (Node.js)** + **Python Fast Media / AI / Sticker Engine**, **100% terpisah** dari bot Telegram:
- Folder, database (`data/db/`), cookies (`data/cookies/`), sesi login (`auth_info/`), `.env`, dan service systemd (`plendes-wa.service`) sepenuhnya terisolasi.

---

## 1. Pairing Nomor WhatsApp (8-Digit Pairing Code)

Jalankan sekali saja di terminal server untuk menautkan nomor WA tumbal/kedua kamu:

```bash
cd /path/to/plendes-wa
./pair.sh 628xxxxxxxxxx 628yyyyyyyyyy
```
- Argumen ke-1 (`628xxxxxxxxxx`): **nomor WhatsApp yang dijadikan BOT** (bisa pakai format `08...` juga, otomatis dikonversi ke `628...`).
- Argumen ke-2 (`628yyyyyyyyyy`, opsional): **nomor WhatsApp UTAMA kamu sebagai OWNER** (bisa juga tambah beberapa owner di `.env` dipisah koma).
- Terminal akan memunculkan kode 8 digit (`XXXX-XXXX`). Di HP nomor bot:
  1. Buka **WhatsApp → Titik Tiga (⋮) → Perangkat Tertaut**
  2. Ketuk **Tautkan Perangkat**
  3. Ketuk **Tautkan dengan nomor telepon saja**
  4. Masukkan kode 8 digit yang tampil di terminal.

Jika ingin pakai QR Code sebagai alternatif:
```bash
node src/index.js --qr --pair-only
```

---

## 2. Jalankan 24/7 di Background (`systemd`)

Setelah pairing selesai dan muncul pesan `✅ Selesai!`, aktifkan service background-nya:

```bash
sudo systemctl enable --now plendes-wa.service
sudo systemctl status plendes-wa.service
```

Lihat log realtime:
```bash
journalctl -u plendes-wa.service -f
```

Restart / Stop:
```bash
sudo systemctl restart plendes-wa.service
sudo systemctl stop plendes-wa.service
```

---

## 3. Daftar Fitur Utama

Prefix yang didukung: `/`, `!`, atau `.`

- **Auto-Downloader (13 Platform)**: Kirim link langsung atau `/dl <link> [720p|1080p|1440p|4k]` (TikTok, Instagram, YouTube/Shorts, Spotify 320k MP3 & Playlist ZIP, X/Twitter, Threads, Reddit, Pinterest, Bluesky, Facebook, CapCut, SoundCloud, Pixiv). Atur format video dengan `/vidset video|doc`.
- **Musik & Shazam**: `/msc <judul|link>` atau reply audio/video/VN lalu `/msc` untuk deteksi lagu via Shazam.
- **AI Gemini & FLUX**: `/aigm <tanya>` (support foto & stiker + reply langsung balasan AI untuk lanjut chat), `/aigv <tanya>` (Voice Note PTT), `/draw <prompt>` (1024×1024), `/setstyle`, `/statusai`, `/resetai`.
- **Stiker WhatsApp Native**: `/s` / `/snatch` (foto/video/GIF/link + optional `Pack|Author` + detik awal), `/qu [jumlah|teks]` (Quotly 2× HD bubble), `/toimg` (stiker → PNG).
- **Utilities**: `/mirror` (Gofile), `/racing`, `/f1`, `/motogp` (broadcast PNG card), `/praytime <kota|off>` (Auto-Adzan), `/stats` (Bento Telemetry PNG), `/ping`, `/help`, `/info`.
- **Grup & Moderasi**:
  - Di dalam grup, bot **terkunci otomatis** (tidak akan spam di grup sembarangan) sampai Owner ketik `/perm all` atau `/perm downloader stickers ai`.
  - `/perm`, `/permlist`, `/bl`, `/unbl`, `/bllist`, `/filter`, `/filters`, `/stop`, `/stopall`, `/save`, `/get`, `/notes`, `/clear` (`#note`), `/welcome`, `/setwelcome`, `/resetwelcome`, `/kick`, `/ban`, `/hidetag`, `/tagall`.
