"""
High-craft Bento Telemetry Dashboard renderer for /stats.
Minimal obsidian/zinc editorial aesthetic with InterDisplay, Inter, and JetBrains Mono,
4x supersampled radial ring gauges, and rich live server + Telegram bot telemetry.
"""
import io
import os
import glob
import math
import time
import socket
import shutil
import platform
import subprocess
from datetime import datetime, timezone, timedelta

from PIL import Image, ImageDraw, ImageFont, ImageFilter
from core.fonts import find_font

# ---------------------------------------------------------------------------
# Font Loading (InterDisplay + Inter + JetBrains Mono with cross-distro fallback)
# ---------------------------------------------------------------------------
_FONT_CACHE = {}

_FONT_PATHS = {
    "display_bold": ["InterDisplay-Bold.otf", "Inter-Bold.otf", "Inter-Bold.ttf", "DejaVuSans-Bold.ttf", "LiberationSans-Bold.ttf"],
    "display_semi": ["InterDisplay-SemiBold.otf", "Inter-SemiBold.otf", "Inter-SemiBold.ttf", "DejaVuSans-Bold.ttf", "LiberationSans-Bold.ttf"],
    "sans_bold":    ["Inter-Bold.otf", "Inter-Bold.ttf", "DejaVuSans-Bold.ttf", "LiberationSans-Bold.ttf"],
    "sans_semi":    ["Inter-SemiBold.otf", "Inter-SemiBold.ttf", "DejaVuSans-Bold.ttf", "LiberationSans-Bold.ttf"],
    "sans_med":     ["Inter-Medium.otf", "Inter-Medium.ttf", "DejaVuSans.ttf", "LiberationSans-Regular.ttf"],
    "sans_reg":     ["Inter-Regular.otf", "Inter-Regular.ttf", "DejaVuSans.ttf", "LiberationSans-Regular.ttf"],
    "mono_bold":    ["JetBrainsMono-Bold.ttf", "DejaVuSansMono-Bold.ttf", "LiberationMono-Bold.ttf"],
    "mono_semi":    ["JetBrainsMono-SemiBold.ttf", "JetBrainsMono-Bold.ttf", "DejaVuSansMono-Bold.ttf", "LiberationMono-Bold.ttf"],
    "mono_med":     ["JetBrainsMono-Medium.ttf", "JetBrainsMono-Regular.ttf", "DejaVuSansMono.ttf", "LiberationMono-Regular.ttf"],
    "mono_reg":     ["JetBrainsMono-Regular.ttf", "DejaVuSansMono.ttf", "LiberationMono-Regular.ttf"],
}


def _font(role: str, size: int) -> ImageFont.FreeTypeFont:
    key = (role, size)
    if key in _FONT_CACHE:
        return _FONT_CACHE[key]
    hit = find_font(_FONT_PATHS.get(role, []))
    if hit:
        try:
            f = ImageFont.truetype(hit, size)
            _FONT_CACHE[key] = f
            return f
        except Exception:
            pass
    f = ImageFont.load_default()
    _FONT_CACHE[key] = f
    return f


# ---------------------------------------------------------------------------
# Color Palette (Obsidian & Zinc — Linear / Vercel / macOS Studio Dark)
# ---------------------------------------------------------------------------
BG_CANVAS     = (9, 9, 11)         # #09090B
CARD_BG       = (17, 17, 20)       # #111114
CARD_INSET    = (24, 24, 28)       # #18181C
CARD_BORDER   = (39, 39, 44)       # #27272C
CARD_HI       = (52, 52, 60)       # #34343C subtle top highlight
TRACK_BG      = (34, 34, 40)       # #222228

TEXT_PRIMARY  = (250, 250, 250)    # #FAFAFA
TEXT_SECOND   = (212, 212, 216)    # #D4D4D8
TEXT_MUTED    = (140, 140, 152)    # #8C8C98
TEXT_DIM      = (96, 96, 108)      # #60606C

EMERALD       = (52, 211, 153)     # #34D399
EMERALD_SOFT  = (20, 48, 39)
SKY           = (56, 189, 248)     # #38BDF8
SKY_SOFT      = (18, 42, 56)
VIOLET        = (167, 139, 250)    # #A78BFA
VIOLET_SOFT   = (38, 30, 58)
AMBER         = (251, 191, 36)     # #FBBF24
AMBER_SOFT    = (54, 41, 18)
ROSE          = (251, 113, 133)    # #FB7185
ROSE_SOFT     = (56, 23, 30)


def _status_color(pct: float, base=EMERALD):
    if pct >= 85.0:
        return ROSE
    if pct >= 65.0:
        return AMBER
    return base


def _human_bytes(num: float) -> str:
    try:
        n = float(num or 0)
    except Exception:
        return "0 B"
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if abs(n) < 1024.0 or unit == "TB":
            if unit == "B":
                return f"{int(n)} B"
            return f"{n:.1f} {unit}" if n >= 10 else f"{n:.2f} {unit}"
        n /= 1024.0
    return f"{n:.1f} TB"


def _human_count(n: int) -> str:
    n = int(n or 0)
    if n >= 1_000_000_000:
        return f"{n / 1e9:.1f}B"
    if n >= 1_000_000:
        return f"{n / 1e6:.1f}M"
    if n >= 1_000:
        return f"{n / 1e3:.1f}K"
    return str(n)


def _fmt_duration(seconds: float) -> str:
    s = max(0, int(seconds))
    d, rem = divmod(s, 86400)
    h, rem = divmod(rem, 3600)
    m, sec = divmod(rem, 60)
    if d > 0:
        return f"{d}d {h}h {m}m"
    if h > 0:
        return f"{h}h {m}m"
    if m > 0:
        return f"{m}m {sec}s"
    return f"{sec}s"


def _truncate(draw: ImageDraw.ImageDraw, text: str, font, max_w: float) -> str:
    s = str(text or "")
    if draw.textlength(s, font=font) <= max_w:
        return s
    ell = "…"
    while len(s) > 1 and draw.textlength(s + ell, font=font) > max_w:
        s = s[:-1]
    return s.rstrip() + ell


# ---------------------------------------------------------------------------
# Telemetry Collectors (clean, fast, resilient)
# ---------------------------------------------------------------------------
def _clean_cmd_out(cmd) -> str:
    try:
        out = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=4).decode("utf-8", errors="ignore")
        return "".join(c for c in out if c.isprintable() or c == "\n").strip()
    except Exception:
        return ""


def get_os_pretty_name() -> str:
    try:
        if os.path.isfile("/etc/os-release"):
            with open("/etc/os-release", "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    if line.startswith("PRETTY_NAME="):
                        return line.split("=", 1)[1].strip().strip('"')
    except Exception:
        pass
    return f"{platform.system()} {platform.release()}"


def get_cpu_model() -> str:
    try:
        with open("/proc/cpuinfo", "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                if line.lower().startswith("model name"):
                    raw = line.split(":", 1)[1].strip()
                    for junk in ("(R)", "(TM)", "CPU", "Processor"):
                        raw = raw.replace(junk, "")
                    return " ".join(raw.split())
    except Exception:
        pass
    return platform.processor() or platform.machine() or "Unknown CPU"


def get_deno_ver() -> str:
    cands = [
        shutil.which("deno"),
        os.path.expanduser("~/.deno/bin/deno"),
        "/root/.deno/bin/deno",
        "/usr/local/bin/deno",
        "/usr/bin/deno",
        *sorted(glob.glob("/home/*/.deno/bin/deno")),
    ]
    for cand in cands:
        if cand and os.path.isfile(cand) and os.access(cand, os.X_OK):
            out = _clean_cmd_out([cand, "--version"])
            if out:
                first = out.splitlines()[0].replace("deno", "").strip()
                return first.split()[0] if first else "Installed"
    return "N/A"


def get_ffmpeg_ver() -> str:
    out = _clean_cmd_out(["ffmpeg", "-version"])
    if out:
        parts = out.splitlines()[0].split()
        if len(parts) >= 3:
            ver = parts[2]
            return ver.split("-")[0]
    return "N/A"


def get_aria2_ver() -> str:
    out = _clean_cmd_out(["aria2c", "--version"])
    if out:
        parts = out.splitlines()[0].split()
        if len(parts) >= 3:
            return parts[2]
    return "N/A"


def is_aria2_daemon_online(port: int = 6800) -> bool:
    try:
        import psutil
        for p in psutil.process_iter(["name"]):
            if (p.info.get("name") or "").lower() == "aria2c":
                return True
    except Exception:
        pass
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.2):
            return True
    except OSError:
        return False


def get_dir_size_bytes(path: str) -> int:
    total = 0
    try:
        for root, _, files in os.walk(path):
            for fn in files:
                try:
                    total += os.path.getsize(os.path.join(root, fn))
                except OSError:
                    pass
    except Exception:
        pass
    return total


# ---------------------------------------------------------------------------
# Drawing Primitives (Crisp, Anti-Aliased, Zero Slop)
# ---------------------------------------------------------------------------
def _make_background(w: int, h: int) -> Image.Image:
    base = Image.new("RGBA", (w, h), BG_CANVAS + (255,))

    # Very subtle editorial ambient top lighting (calm, never neon)
    glow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    gdraw = ImageDraw.Draw(glow)
    gdraw.ellipse([-260, -340, 940, 560], fill=(56, 189, 248, 20))
    gdraw.ellipse([w - 920, -360, w + 260, 520], fill=(167, 139, 250, 16))
    gdraw.ellipse([w // 2 - 420, h - 380, w // 2 + 420, h + 320], fill=(52, 211, 153, 10))
    glow = glow.filter(ImageFilter.GaussianBlur(radius=140))
    base = Image.alpha_composite(base, glow)

    # Ultra-faint architectural dot matrix (32px pitch)
    dots = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    ddraw = ImageDraw.Draw(dots)
    for gy in range(28, h, 36):
        for gx in range(28, w, 36):
            ddraw.point((gx, gy), fill=(255, 255, 255, 11))
    base = Image.alpha_composite(base, dots)
    return base.convert("RGB")


def _draw_card(draw: ImageDraw.ImageDraw, rect, radius: int = 22, fill=CARD_BG, border=CARD_BORDER):
    x0, y0, x1, y1 = rect
    draw.rounded_rectangle([x0, y0, x1, y1], radius=radius, fill=fill, outline=border, width=1)
    # Subtle 1px top inner specular highlight for crisp depth
    draw.line([(x0 + radius, y0 + 1), (x1 - radius, y0 + 1)], fill=CARD_HI, width=1)


def _draw_inset(draw: ImageDraw.ImageDraw, rect, radius: int = 14, fill=CARD_INSET, border=(36, 36, 42)):
    x0, y0, x1, y1 = rect
    draw.rounded_rectangle([x0, y0, x1, y1], radius=radius, fill=fill, outline=border, width=1)


def _draw_pill(draw: ImageDraw.ImageDraw, x_right: int, y: int, text: str, fg, bg, border=None, dot_color=None, font=None, h: int = 30):
    font = font or _font("mono_semi", 15)
    tw = draw.textlength(text, font=font)
    dot_space = 18 if dot_color else 0
    pad_x = 14
    pw = int(math.ceil(tw + pad_x * 2 + dot_space))
    x0 = x_right - pw
    draw.rounded_rectangle([x0, y, x_right, y + h], radius=h // 2, fill=bg, outline=border or bg, width=1)
    tx = x0 + pad_x
    if dot_color:
        dy = y + h // 2
        draw.ellipse([tx, dy - 4, tx + 8, dy + 4], fill=dot_color)
        tx += dot_space
    # Vertical center text accurately
    bbox = draw.textbbox((0, 0), text, font=font)
    th = bbox[3] - bbox[1]
    ty = y + (h - th) // 2 - bbox[1]
    draw.text((tx, ty), text, font=font, fill=fg)
    return x0


def _draw_bar(draw: ImageDraw.ImageDraw, x: int, y: int, w: int, h: int, pct: float, fg, bg=TRACK_BG):
    pct = max(0.0, min(100.0, float(pct or 0)))
    r = max(2, h // 2)
    draw.rounded_rectangle([x, y, x + w, y + h], radius=r, fill=bg)
    fw = int(round(w * (pct / 100.0)))
    if fw > 0:
        fw = max(fw, min(w, r * 2))
        draw.rounded_rectangle([x, y, x + min(fw, w), y + h], radius=r, fill=fg)


def _paste_ring_gauge(canvas: Image.Image, cx: int, cy: int, diameter: int, pct: float, color, center_label: str, sub_label: str):
    """Render 4x supersampled anti-aliased radial ring gauge with rounded arc caps."""
    pct = max(0.0, min(100.0, float(pct or 0)))
    scale = 4
    S = diameter * scale
    stroke = max(12, int(diameter * 0.088)) * scale
    pad = stroke // 2 + 4 * scale

    ring = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    rdraw = ImageDraw.Draw(ring)
    box = [pad, pad, S - pad, S - pad]

    # Track ring
    rdraw.arc(box, start=0, end=360, fill=TRACK_BG + (255,), width=stroke)

    # Active progress arc starting from 12 o'clock (-90 deg)
    sweep = (pct / 100.0) * 360.0
    if sweep >= 0.8:
        start_deg = -90.0
        end_deg = start_deg + min(sweep, 359.6)
        rdraw.arc(box, start=start_deg, end=end_deg, fill=color + (255,), width=stroke)

        # Smooth circular end-caps so arc ends look vector-rendered
        rad = (S - 2 * pad) / 2.0 - stroke / 2.0
        rcx, rcy = S / 2.0, S / 2.0
        cap_r = stroke / 2.0
        for deg in (start_deg, end_deg):
            ang = math.radians(deg)
            px = rcx + rad * math.cos(ang)
            py = rcy + rad * math.sin(ang)
            rdraw.ellipse([px - cap_r, py - cap_r, px + cap_r, py + cap_r], fill=color + (255,))

    ring_small = ring.resize((diameter, diameter), Image.LANCZOS)
    canvas.paste(ring_small, (cx - diameter // 2, cy - diameter // 2), ring_small)

    # Center text (tabular JetBrains Mono + micro label)
    draw = ImageDraw.Draw(canvas)
    f_val = _font("mono_bold", 30)
    f_sub = _font("sans_semi", 13)
    vb = draw.textbbox((0, 0), center_label, font=f_val)
    vw, vh = vb[2] - vb[0], vb[3] - vb[1]
    sb = draw.textbbox((0, 0), sub_label, font=f_sub)
    sw, sh = sb[2] - sb[0], sb[3] - sb[1]

    gap = 6
    total_h = vh + gap + sh
    top_y = cy - total_h // 2
    draw.text((cx - vw // 2 - vb[0], top_y - vb[1]), center_label, font=f_val, fill=TEXT_PRIMARY)
    draw.text((cx - sw // 2 - sb[0], top_y + vh + gap - sb[1]), sub_label, font=f_sub, fill=TEXT_MUTED)


def _fit_cover(im: Image.Image, tw: int, th: int) -> Image.Image:
    sw, sh = im.size
    sr = sw / max(sh, 1)
    tr = tw / max(th, 1)
    if sr > tr:
        nh = th
        nw = int(nh * sr)
    else:
        nw = tw
        nh = int(nw / sr)
    im = im.resize((nw, nh), Image.LANCZOS)
    lx = (nw - tw) // 2
    ty = (nh - th) // 2
    return im.crop((lx, ty, lx + tw, ty + th))


def _paste_avatar(canvas: Image.Image, avatar_source, x: int, y: int, size: int, radius: int, border_col=CARD_BORDER):
    # Render 2x mask for crisp anti-aliased rounded avatar
    mask_2x = Image.new("L", (size * 2, size * 2), 0)
    ImageDraw.Draw(mask_2x).rounded_rectangle([0, 0, size * 2 - 1, size * 2 - 1], radius=radius * 2, fill=255)
    mask = mask_2x.resize((size, size), Image.LANCZOS)

    box = Image.new("RGB", (size, size), CARD_INSET)
    ok = False
    if avatar_source is not None:
        try:
            if hasattr(avatar_source, "seek"):
                avatar_source.seek(0)
            im = Image.open(avatar_source).convert("RGB")
            box = _fit_cover(im, size, size)
            ok = True
        except Exception:
            pass
    if not ok:
        bd = ImageDraw.Draw(box)
        f = _font("display_bold", max(18, size // 3))
        txt = "PB"
        bb = bd.textbbox((0, 0), txt, font=f)
        bd.text(((size - (bb[2] - bb[0])) // 2 - bb[0], (size - (bb[3] - bb[1])) // 2 - bb[1]), txt, font=f, fill=VIOLET)

    canvas.paste(box, (x, y), mask)
    draw = ImageDraw.Draw(canvas)
    draw.rounded_rectangle([x, y, x + size, y + size], radius=radius, outline=border_col, width=2)


# ---------------------------------------------------------------------------
# Main Dashboard Renderer
# ---------------------------------------------------------------------------
def render_aesthetic_dashboard(stats: dict, net_speed: dict, avatar_source=None) -> io.BytesIO:
    """
    Render the high-craft 1920x1220 Bento Telemetry Dashboard PNG into BytesIO.
    """
    W, H = 1920, 1220
    PAD_OUT = 48
    GAP = 24
    INNER = 28

    img = _make_background(W, H)
    draw = ImageDraw.Draw(img)

    # Fonts
    f_title    = _font("display_bold", 36)
    f_sub      = _font("sans_reg", 18)
    f_eyebrow  = _font("sans_semi", 14)
    f_kpi_big  = _font("mono_bold", 34)
    f_kpi_med  = _font("mono_semi", 21)
    f_val      = _font("mono_med", 17)
    f_val_sm   = _font("mono_reg", 15)
    f_lbl      = _font("sans_med", 15)
    f_lbl_sm   = _font("sans_reg", 14)
    f_bot_name = _font("display_semi", 26)
    f_pill     = _font("mono_semi", 14)

    sysi = stats.get("sys", {})
    cpu = stats.get("cpu", {})
    ram = stats.get("ram", {})
    swap = stats.get("swap", {})
    disk = stats.get("disk", {})
    bot = stats.get("bot", {})

    # =======================================================================
    # TOP HEADER BAR (y = 40 .. 124)
    # =======================================================================
    hy = 42
    _paste_avatar(img, avatar_source, PAD_OUT, hy + 4, 58, radius=29, border_col=CARD_HI)
    # Crisp online indicator on header avatar
    draw.ellipse([PAD_OUT + 42, hy + 46, PAD_OUT + 58, hy + 62], fill=BG_CANVAS)
    draw.ellipse([PAD_OUT + 45, hy + 49, PAD_OUT + 55, hy + 59], fill=EMERALD)

    title_x = PAD_OUT + 76
    bot_title = bot.get("username") or "@Plendes_bot"
    draw.text((title_x, hy + 2), bot_title, font=f_title, fill=TEXT_PRIMARY)

    sub_str = f"System Telemetry  ·  {sysi.get('os_pretty') or sysi.get('os', 'Linux')}  ·  {sysi.get('hostname', 'server')}"
    draw.text((title_x, hy + 46), _truncate(draw, sub_str, f_sub, 920), font=f_sub, fill=TEXT_MUTED)

    # Right status pills: ONLINE + UPTIME + LIVE TG PING
    up_txt = f"ONLINE  ·  UP {sysi.get('uptime', '0m')}"
    px = _draw_pill(draw, W - PAD_OUT, hy + 16, up_txt, fg=EMERALD, bg=EMERALD_SOFT, border=(36, 92, 72), dot_color=EMERALD, font=f_pill, h=34)

    ping_ms = bot.get("ping_ms")
    if ping_ms is not None:
        p_col = EMERALD if ping_ms < 80 else (AMBER if ping_ms < 180 else ROSE)
        p_bg = EMERALD_SOFT if ping_ms < 80 else (AMBER_SOFT if ping_ms < 180 else ROSE_SOFT)
        _draw_pill(draw, px - 12, hy + 16, f"TG PING  {ping_ms}ms", fg=p_col, bg=p_bg, border=CARD_BORDER, font=f_pill, h=34)

    # =======================================================================
    # ROW 1 — 3-COLUMN BENTO KPI STRIP (CPU | MEMORY | STORAGE)
    # =======================================================================
    r1_y = 136
    r1_h = 350
    col3_w = (W - PAD_OUT * 2 - GAP * 2) // 3
    c1_x = PAD_OUT
    c2_x = c1_x + col3_w + GAP
    c3_x = c2_x + col3_w + GAP

    # --- CARD 1: PROCESSOR ---
    _draw_card(draw, (c1_x, r1_y, c1_x + col3_w, r1_y + r1_h))
    draw.text((c1_x + INNER, r1_y + INNER), "PROCESSOR", font=f_eyebrow, fill=TEXT_MUTED)
    cores_n = int(cpu.get("cores") or 1)
    _draw_pill(draw, c1_x + col3_w - INNER, r1_y + INNER - 6, f"{cores_n} vCPU", fg=TEXT_SECOND, bg=CARD_INSET, border=CARD_BORDER, font=f_pill, h=28)

    cpu_pct = float(cpu.get("load") or 0.0)
    cpu_col = _status_color(cpu_pct, EMERALD)
    gauge_d = 166
    gx = c1_x + INNER + gauge_d // 2 + 4
    gy = r1_y + 158
    _paste_ring_gauge(img, gx, gy, gauge_d, cpu_pct, cpu_col, f"{cpu_pct:.1f}%", "CPU LOAD")

    rx = c1_x + INNER + gauge_d + 30
    rw = (c1_x + col3_w - INNER) - rx
    # CPU Model & Freq
    cpu_model = cpu.get("model") or "Virtual CPU"
    draw.text((rx, r1_y + 78), _truncate(draw, cpu_model, _font("sans_semi", 16), rw), font=_font("sans_semi", 16), fill=TEXT_PRIMARY)
    draw.text((rx, r1_y + 104), f"Clock  {cpu.get('freq', 'N/A')}  ·  {cpu.get('procs', 0)} procs", font=f_val_sm, fill=TEXT_MUTED)

    # Per-core live bars (up to 4 shown cleanly)
    per_core = list(cpu.get("per_core") or [cpu_pct])[:4]
    cy_bar = r1_y + 140
    for idx, c_val in enumerate(per_core):
        c_col = _status_color(c_val, EMERALD)
        draw.text((rx, cy_bar), f"C{idx}", font=f_val_sm, fill=TEXT_DIM)
        val_s = f"{c_val:4.0f}%"
        vw = draw.textlength(val_s, font=f_val_sm)
        bar_x = rx + 34
        bar_w = max(40, int(rw - 34 - vw - 10))
        _draw_bar(draw, bar_x, cy_bar + 5, bar_w, 8, c_val, c_col)
        draw.text((rx + rw - vw, cy_bar), val_s, font=f_val_sm, fill=TEXT_SECOND)
        cy_bar += 26

    # Bottom Load Average strip inside CPU card
    la = cpu.get("load_avg") or (0.0, 0.0, 0.0)
    la_y = r1_y + r1_h - INNER - 52
    _draw_inset(draw, (c1_x + INNER, la_y, c1_x + col3_w - INNER, la_y + 52), radius=12)
    draw.text((c1_x + INNER + 16, la_y + 16), "LOAD AVG (1m / 5m / 15m)", font=f_lbl_sm, fill=TEXT_MUTED)
    la_txt = f"{la[0]:.2f}   {la[1]:.2f}   {la[2]:.2f}"
    draw.text((c1_x + col3_w - INNER - 16 - draw.textlength(la_txt, font=f_val), la_y + 15), la_txt, font=f_val, fill=TEXT_PRIMARY)

    # --- CARD 2: MEMORY ---
    _draw_card(draw, (c2_x, r1_y, c2_x + col3_w, r1_y + r1_h))
    draw.text((c2_x + INNER, r1_y + INNER), "MEMORY", font=f_eyebrow, fill=TEXT_MUTED)
    _draw_pill(draw, c2_x + col3_w - INNER, r1_y + INNER - 6, _human_bytes(ram.get("total", 0)), fg=TEXT_SECOND, bg=CARD_INSET, border=CARD_BORDER, font=f_pill, h=28)

    ram_pct = float(ram.get("pct") or 0.0)
    ram_col = _status_color(ram_pct, SKY)
    gx2 = c2_x + INNER + gauge_d // 2 + 4
    _paste_ring_gauge(img, gx2, gy, gauge_d, ram_pct, ram_col, f"{ram_pct:.1f}%", "RAM USED")

    rx2 = c2_x + INNER + gauge_d + 30
    rw2 = (c2_x + col3_w - INNER) - rx2
    ram_rows = [
        ("Used", _human_bytes(ram.get("used", 0)), TEXT_PRIMARY),
        ("Available", _human_bytes(ram.get("avail", max(0, ram.get("total", 0) - ram.get("used", 0)))), EMERALD),
        ("Bot RSS", _human_bytes(bot.get("rss_bytes", 0)), VIOLET),
        ("Cached", _human_bytes(ram.get("cached", 0)), TEXT_SECOND),
    ]
    ry_m = r1_y + 84
    for lbl, val, col in ram_rows:
        draw.text((rx2, ry_m), lbl, font=f_lbl, fill=TEXT_MUTED)
        draw.text((rx2 + rw2 - draw.textlength(val, font=f_val), ry_m - 1), val, font=f_val, fill=col)
        ry_m += 36

    # Bottom Swap bar inset
    sw_y = r1_y + r1_h - INNER - 52
    _draw_inset(draw, (c2_x + INNER, sw_y, c2_x + col3_w - INNER, sw_y + 52), radius=12)
    sw_pct = float(swap.get("pct") or 0.0)
    sw_col = _status_color(sw_pct, VIOLET)
    sw_left = f"SWAP  {_human_bytes(swap.get('used', 0))} / {_human_bytes(swap.get('total', 0))}"
    draw.text((c2_x + INNER + 16, sw_y + 9), sw_left, font=f_val_sm, fill=TEXT_MUTED)
    sw_r = f"{sw_pct:.1f}%"
    draw.text((c2_x + col3_w - INNER - 16 - draw.textlength(sw_r, font=f_val_sm), sw_y + 9), sw_r, font=f_val_sm, fill=sw_col)
    _draw_bar(draw, c2_x + INNER + 16, sw_y + 34, col3_w - INNER * 2 - 32, 7, sw_pct, sw_col)

    # --- CARD 3: STORAGE ---
    _draw_card(draw, (c3_x, r1_y, c3_x + col3_w, r1_y + r1_h))
    draw.text((c3_x + INNER, r1_y + INNER), "STORAGE", font=f_eyebrow, fill=TEXT_MUTED)
    _draw_pill(draw, c3_x + col3_w - INNER, r1_y + INNER - 6, f"{disk.get('total', 0):.1f} GB", fg=TEXT_SECOND, bg=CARD_INSET, border=CARD_BORDER, font=f_pill, h=28)

    disk_pct = float(disk.get("pct") or 0.0)
    disk_col = _status_color(disk_pct, VIOLET)
    gx3 = c3_x + INNER + gauge_d // 2 + 4
    _paste_ring_gauge(img, gx3, gy, gauge_d, disk_pct, disk_col, f"{disk_pct:.1f}%", "DISK USED")

    rx3 = c3_x + INNER + gauge_d + 30
    rw3 = (c3_x + col3_w - INNER) - rx3
    disk_rows = [
        ("Used", f"{disk.get('used', 0):.1f} GB", TEXT_PRIMARY),
        ("Free", f"{disk.get('free', 0):.1f} GB", EMERALD),
        ("Bot Data", _human_bytes(disk.get("bot_data_bytes", 0)), SKY),
        ("Downloads", _human_bytes(disk.get("dl_bytes", 0)), TEXT_SECOND),
    ]
    ry_d = r1_y + 84
    for lbl, val, col in disk_rows:
        draw.text((rx3, ry_d), lbl, font=f_lbl, fill=TEXT_MUTED)
        draw.text((rx3 + rw3 - draw.textlength(val, font=f_val), ry_d - 1), val, font=f_val, fill=col)
        ry_d += 36

    # Bottom Disk I/O strip
    dio_y = r1_y + r1_h - INNER - 52
    _draw_inset(draw, (c3_x + INNER, dio_y, c3_x + col3_w - INNER, dio_y + 52), radius=12)
    draw.text((c3_x + INNER + 16, dio_y + 16), "DISK I/O (LIFETIME)", font=f_lbl_sm, fill=TEXT_MUTED)
    dio_txt = f"R {_human_bytes(disk.get('read_bytes', 0))}  ·  W {_human_bytes(disk.get('write_bytes', 0))}"
    draw.text((c3_x + col3_w - INNER - 16 - draw.textlength(dio_txt, font=f_val_sm), dio_y + 16), dio_txt, font=f_val_sm, fill=TEXT_SECOND)

    # =======================================================================
    # ROW 2 — 2-COLUMN ASYMMETRIC BENTO (NETWORK 56% | BOT INSTANCE 44%)
    # =======================================================================
    r2_y = r1_y + r1_h + GAP
    r2_h = 372
    total_w = W - PAD_OUT * 2
    left_w = int((total_w - GAP) * 0.56)
    right_w = total_w - GAP - left_w
    lx = PAD_OUT
    rx_col = lx + left_w + GAP

    # --- CARD 4: NETWORK & THROUGHPUT ---
    _draw_card(draw, (lx, r2_y, lx + left_w, r2_y + r2_h))
    draw.text((lx + INNER, r2_y + INNER), "NETWORK & THROUGHPUT", font=f_eyebrow, fill=TEXT_MUTED)
    sock_n = int(net_speed.get("conns", 0))
    _draw_pill(draw, lx + left_w - INNER, r2_y + INNER - 6, f"{sock_n} ACTIVE SOCKETS", fg=SKY, bg=SKY_SOFT, border=(28, 72, 98), font=f_pill, h=28)

    # Two big live speed tiles (RX & TX)
    tile_y = r2_y + 78
    tile_h = 152
    tile_gap = 18
    tile_w = (left_w - INNER * 2 - tile_gap) // 2

    # Download tile
    tx1 = lx + INNER
    _draw_inset(draw, (tx1, tile_y, tx1 + tile_w, tile_y + tile_h), radius=16)
    draw.rounded_rectangle([tx1 + 18, tile_y + 20, tx1 + 22, tile_y + 42], radius=2, fill=EMERALD)
    draw.text((tx1 + 32, tile_y + 21), "LIVE DOWNLOAD (RX)", font=f_eyebrow, fill=TEXT_MUTED)
    rx_spd = f"{_human_bytes(net_speed.get('rxps', 0))}/s"
    draw.text((tx1 + 20, tile_y + 56), rx_spd, font=f_kpi_big, fill=EMERALD)
    draw.text((tx1 + 20, tile_y + 112), "Total Received", font=f_lbl_sm, fill=TEXT_MUTED)
    rx_tot = _human_bytes(net_speed.get("total_rx", 0))
    draw.text((tx1 + tile_w - 20 - draw.textlength(rx_tot, font=f_val_sm), tile_y + 112), rx_tot, font=f_val_sm, fill=TEXT_SECOND)

    # Upload tile
    tx2 = tx1 + tile_w + tile_gap
    _draw_inset(draw, (tx2, tile_y, tx2 + tile_w, tile_y + tile_h), radius=16)
    draw.rounded_rectangle([tx2 + 18, tile_y + 20, tx2 + 22, tile_y + 42], radius=2, fill=SKY)
    draw.text((tx2 + 32, tile_y + 21), "LIVE UPLOAD (TX)", font=f_eyebrow, fill=TEXT_MUTED)
    tx_spd = f"{_human_bytes(net_speed.get('txps', 0))}/s"
    draw.text((tx2 + 20, tile_y + 56), tx_spd, font=f_kpi_big, fill=SKY)
    draw.text((tx2 + 20, tile_y + 112), "Total Sent", font=f_lbl_sm, fill=TEXT_MUTED)
    tx_tot = _human_bytes(net_speed.get("total_tx", 0))
    draw.text((tx2 + tile_w - 20 - draw.textlength(tx_tot, font=f_val_sm), tile_y + 112), tx_tot, font=f_val_sm, fill=TEXT_SECOND)

    # Bottom 3 mini telemetry tiles
    mini_y = tile_y + tile_h + 18
    mini_h = r2_y + r2_h - INNER - mini_y
    mini_gap = 16
    mini_w = (left_w - INNER * 2 - mini_gap * 2) // 3
    net_minis = [
        ("PACKETS IN / OUT", f"{_human_count(net_speed.get('pkts_rx', 0))} / {_human_count(net_speed.get('pkts_tx', 0))}", TEXT_PRIMARY),
        ("MEDIA CACHE", f"{int(bot.get('cache_count', 0))} links", VIOLET),
        ("ARIA2C ENGINE", "ONLINE" if bot.get("aria2_online") else "STANDBY", EMERALD if bot.get("aria2_online") else AMBER),
    ]
    for i, (m_lbl, m_val, m_col) in enumerate(net_minis):
        mx = lx + INNER + i * (mini_w + mini_gap)
        _draw_inset(draw, (mx, mini_y, mx + mini_w, mini_y + mini_h), radius=14)
        draw.text((mx + 18, mini_y + 16), m_lbl, font=_font("sans_semi", 12), fill=TEXT_MUTED)
        draw.text((mx + 18, mini_y + 44), _truncate(draw, m_val, f_kpi_med, mini_w - 36), font=f_kpi_med, fill=m_col)

    # --- CARD 5: BOT INSTANCE ---
    _draw_card(draw, (rx_col, r2_y, rx_col + right_w, r2_y + r2_h))
    draw.text((rx_col + INNER, r2_y + INNER), "BOT INSTANCE", font=f_eyebrow, fill=TEXT_MUTED)
    _draw_pill(draw, rx_col + right_w - INNER, r2_y + INNER - 6, "ACTIVE", fg=EMERALD, bg=EMERALD_SOFT, border=(36, 92, 72), dot_color=EMERALD, font=f_pill, h=28)

    # Profile header inside Bot card
    av_sz = 96
    av_x = rx_col + INNER
    av_y = r2_y + 74
    _paste_avatar(img, avatar_source, av_x, av_y, av_sz, radius=20, border_col=CARD_HI)

    bx = av_x + av_sz + 22
    bw_max = (rx_col + right_w - INNER) - bx
    draw.text((bx, av_y + 4), _truncate(draw, bot_title, f_bot_name, bw_max), font=f_bot_name, fill=TEXT_PRIMARY)
    draw.text((bx, av_y + 40), f"ID  {bot.get('id', 'N/A')}", font=f_val, fill=TEXT_MUTED)
    draw.text((bx, av_y + 68), _truncate(draw, f"Owner  {bot.get('owner', 'N/A')}", f_lbl, bw_max), font=f_lbl, fill=VIOLET)

    # 2x2 Bot Metrics Grid
    grid_y = av_y + av_sz + 22
    grid_h = r2_y + r2_h - INNER - grid_y
    cell_gap = 14
    cell_w = (right_w - INNER * 2 - cell_gap) // 2
    cell_h = (grid_h - cell_gap) // 2

    bot_cells = [
        ("BOT UPTIME", bot.get("uptime", "0m"), EMERALD),
        ("KNOWN CHATS", f"{int(bot.get('known_chats', 0))} chats", SKY),
        ("BOT MEMORY", _human_bytes(bot.get("rss_bytes", 0)), VIOLET),
        ("BOT CPU", f"{float(bot.get('cpu_pct', 0.0)):.1f}%", AMBER if float(bot.get("cpu_pct", 0.0)) > 50 else TEXT_PRIMARY),
    ]
    for idx, (clbl, cval, ccol) in enumerate(bot_cells):
        col_i = idx % 2
        row_i = idx // 2
        cx0 = rx_col + INNER + col_i * (cell_w + cell_gap)
        cy0 = grid_y + row_i * (cell_h + cell_gap)
        _draw_inset(draw, (cx0, cy0, cx0 + cell_w, cy0 + cell_h), radius=14)
        draw.text((cx0 + 16, cy0 + 12), clbl, font=_font("sans_semi", 12), fill=TEXT_MUTED)
        draw.text((cx0 + 16, cy0 + 36), _truncate(draw, cval, f_kpi_med, cell_w - 32), font=f_kpi_med, fill=ccol)

    # =======================================================================
    # ROW 3 — FULL-WIDTH TOOLCHAIN & HOST ENVIRONMENT FOOTER
    # =======================================================================
    r3_y = r2_y + r2_h + GAP
    r3_h = H - PAD_OUT - r3_y
    _draw_card(draw, (PAD_OUT, r3_y, W - PAD_OUT, r3_y + r3_h))

    draw.text((PAD_OUT + INNER, r3_y + INNER), "RUNTIME STACK & ENVIRONMENT", font=f_eyebrow, fill=TEXT_MUTED)
    arch_str = f"{sysi.get('kernel', 'Linux')}  ·  {sysi.get('arch', platform.machine())}"
    draw.text((W - PAD_OUT - INNER - draw.textlength(arch_str, font=f_val_sm), r3_y + INNER - 2), arch_str, font=f_val_sm, fill=TEXT_MUTED)

    # 6 Toolchain Version Tiles
    stack_items = [
        ("PYTHON", sysi.get("python_ver", "N/A"), SKY),
        ("WHATSAPP", sysi.get("telethon_ver", "N/A"), VIOLET),
        ("YT-DLP", sysi.get("ytdlp_ver", "N/A"), EMERALD),
        ("DENO", sysi.get("deno_ver", "N/A"), AMBER),
        ("FFMPEG", sysi.get("ffmpeg_ver", "N/A"), ROSE),
        ("ARIA2C", sysi.get("aria2_ver", "N/A"), SKY),
    ]
    st_y = r3_y + 68
    st_h = 92
    st_gap = 16
    st_w = (total_w - INNER * 2 - st_gap * (len(stack_items) - 1)) // len(stack_items)

    for i, (name, ver, accent) in enumerate(stack_items):
        sx = PAD_OUT + INNER + i * (st_w + st_gap)
        _draw_inset(draw, (sx, st_y, sx + st_w, st_y + st_h), radius=14)
        # Clean top accent dot + label
        draw.ellipse([sx + 18, st_y + 20, sx + 26, st_y + 28], fill=accent)
        draw.text((sx + 34, st_y + 16), name, font=_font("sans_semi", 13), fill=TEXT_MUTED)
        draw.text((sx + 18, st_y + 46), _truncate(draw, str(ver), f_kpi_med, st_w - 36), font=f_kpi_med, fill=TEXT_PRIMARY)

    # Subtle bottom metadata footer line
    foot_y = st_y + st_h + 20
    draw.line([(PAD_OUT + INNER, foot_y), (W - PAD_OUT - INNER, foot_y)], fill=CARD_BORDER, width=1)
    wib_now = datetime.now(timezone(timedelta(hours=7))).strftime("%Y-%m-%d  %H:%M:%S WIB")
    left_meta = f"HOST  {sysi.get('hostname', 'server')}   ·   OS  {sysi.get('os_pretty') or sysi.get('os', 'Linux')}   ·   KERNEL  {sysi.get('kernel', 'Linux')}"
    draw.text((PAD_OUT + INNER, foot_y + 16), _truncate(draw, left_meta, f_val_sm, 1320), font=f_val_sm, fill=TEXT_DIM)
    draw.text((W - PAD_OUT - INNER - draw.textlength(wib_now, font=f_val_sm), foot_y + 16), wib_now, font=f_val_sm, fill=TEXT_DIM)

    bio = io.BytesIO()
    bio.name = "dashboard.png"
    img.save(bio, "PNG", optimize=True)
    bio.seek(0)
    return bio
