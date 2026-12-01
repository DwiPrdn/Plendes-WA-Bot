"""
stickers/quote.py

Modul pembuat sticker quotation chat (/qu) dengan desain autentik ala QuotLy Bot:
- Bubble dark plum-indigo gradient halus (#2f273a -> #231d2c) khas QuotLy
- Sudut membulat besar & halus (plush pill radius) dengan ekor melengkung sweeping di kiri bawah
- Avatar bulat besar sejajar bagian bawah bubble (dengan gradient inisial jika tanpa foto profil)
- Nama pengirim tebal (Roboto-Bold) dalam palet warna cerah khas QuotLy
- Badge role & tag grup Telegram 2026:
  * Owner (Creator): pill ungu transparan + teks ungu
  * Admin: pill hijau transparan + teks hijau
  * Member dengan tag: teks abu polos tanpa pill
- Full Color Emoji (NotoColorEmoji.ttf) + fallback CJK (wqy-microhei) + 2x supersampling ke 512px WebP
"""

import os
import io
import re
import logging
import subprocess
from typing import Optional, List, Dict, Any, Tuple
from PIL import Image, ImageDraw, ImageFont

logger = logging.getLogger("QuoteSticker")

# Palet warna nama pengirim cerah & punchy ala QuotLy
QUOTLY_PEER_COLORS: List[Dict[str, Any]] = [
    {"hex": "#f878c4", "rgb": (248, 120, 196), "av_top": (255, 138, 174), "av_bot": (214, 79, 134)},  # Pink
    {"hex": "#ff9e5e", "rgb": (255, 158, 94),  "av_top": (254, 187, 91),  "av_bot": (246, 129, 54)},  # Orange
    {"hex": "#c094ff", "rgb": (192, 148, 255), "av_top": (182, 148, 249), "av_bot": (108, 97, 223)},  # Violet
    {"hex": "#72e082", "rgb": (114, 224, 130), "av_top": (154, 209, 103), "av_bot": (70, 186, 67)},   # Green
    {"hex": "#3de0d0", "rgb": (61, 224, 208),  "av_top": (83, 237, 214),  "av_bot": (40, 171, 236)},  # Aqua/Teal
    {"hex": "#6cb8ff", "rgb": (108, 184, 255), "av_top": (114, 213, 253), "av_bot": (42, 144, 241)},  # Sky Blue
    {"hex": "#ff707f", "rgb": (255, 112, 127), "av_top": (255, 132, 94),  "av_bot": (212, 82, 70)},   # Coral Red
]

# QuotLy signature dark plum-indigo gradient colors (sampled directly from QuotLy stickers)
QUOTLY_BG_TOP = (49, 41, 61)     # #31293d
QUOTLY_BG_BOT = (36, 30, 45)     # #241e2d

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

LATIN_REG_CANDIDATES = [
    "/usr/share/fonts/truetype/roboto/unhinted/RobotoTTF/Roboto-Regular.ttf",
    "/usr/share/fonts/truetype/roboto/Roboto-Regular.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    os.path.join(BASE_DIR, "fonts", "wqy-microhei.ttc"),
]

LATIN_BOLD_CANDIDATES = [
    "/usr/share/fonts/truetype/roboto/unhinted/RobotoTTF/Roboto-Bold.ttf",
    "/usr/share/fonts/truetype/roboto/unhinted/RobotoTTF/Roboto-Medium.ttf",
    "/usr/share/fonts/truetype/roboto/Roboto-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    os.path.join(BASE_DIR, "fonts", "wqy-microhei.ttc"),
]

CJK_CANDIDATES = [
    os.path.join(BASE_DIR, "fonts", "wqy-microhei.ttc"),
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
    "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf",
]

SYM_REG_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    os.path.join(BASE_DIR, "fonts", "wqy-microhei.ttc"),
]

SYM_BOLD_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    os.path.join(BASE_DIR, "fonts", "wqy-microhei.ttc"),
]

JAVA_REG_CANDIDATES = [
    "/usr/share/fonts/truetype/noto/NotoSansJavanese-Regular.ttf",
    "/usr/share/fonts/truetype/noto/NotoSansJavanese-Bold.ttf",
]

JAVA_BOLD_CANDIDATES = [
    "/usr/share/fonts/truetype/noto/NotoSansJavanese-Bold.ttf",
    "/usr/share/fonts/truetype/noto/NotoSansJavanese-Regular.ttf",
]

EMOJI_FONT_CANDIDATES = [
    "/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf",
    "/usr/share/fonts/noto/NotoColorEmoji.ttf",
    os.path.join(BASE_DIR, "fonts", "NotoColorEmoji.ttf"),
]

from core.fonts import find_font as _find_sys_font

_EMOJI_FONT_PATH: Optional[str] = _find_sys_font(EMOJI_FONT_CANDIDATES)
_EMOJI_FONT_OBJ: Optional[ImageFont.FreeTypeFont] = None
_EMOJI_GLYPH_CACHE: Dict[Tuple[str, int], Optional[Image.Image]] = {}
_FALLBACK_FONT_CACHE: Dict[Tuple[str, int, bool], Optional[ImageFont.FreeTypeFont]] = {}

_EMOJI_CLUSTER_RE = re.compile(
    r"(?:"
    r"[\U0001F1E6-\U0001F1FF]{2}"
    r"|[#*0-9]\uFE0F?\u20E3"
    r"|(?:[\U0001F300-\U0001FAFF\U00002600-\U000027BF\U00002300-\U000023FF\U00002B50\U00002B55\U00002934\U00002935\U00003030\U0000303D\U00003297\U00003299\U0000203C\U00002049\U00002139\U00002194-\U000021AA\U000025AA-\U000025FE]"
    r"[\uFE0F\uFE0E]?[\U0001F3FB-\U0001F3FF]?"
    r"(?:\u200D[\U0001F300-\U0001FAFF\U00002600-\U000027BF\U00002300-\U000023FF][\uFE0F\uFE0E]?[\U0001F3FB-\U0001F3FF]?)*)"
    r")"
)

_SCRIPT_RE = re.compile(
    r"(?P<java>[\uA980-\uA9DF]+)"
    r"|(?P<cjk>[\u2E80-\u9FFF\uAC00-\uD7AF\u3040-\u30FF\uFF00-\uFFEF]+)"
    r"|(?P<sym>[\u2100-\u27FF\u2900-\u2BFF\u0250-\u02AF\u1D00-\u1DBF]+)"
)


def _get_font(size: int = 24, bold: bool = False) -> ImageFont.ImageFont:
    cands = LATIN_BOLD_CANDIDATES if bold else LATIN_REG_CANDIDATES
    hit = _find_sys_font(cands)
    if hit:
        try:
            f = ImageFont.truetype(hit, size)
            f._is_bold_hint = bold  # type: ignore[attr-defined]
            return f
        except Exception:
            pass
    return ImageFont.load_default()


def _get_script_font(kind: str, size: int, bold: bool = False) -> Optional[ImageFont.FreeTypeFont]:
    key = (kind, size, bold)
    if key in _FALLBACK_FONT_CACHE:
        return _FALLBACK_FONT_CACHE[key]
    if kind == "java":
        cands = JAVA_BOLD_CANDIDATES if bold else JAVA_REG_CANDIDATES
    elif kind == "sym":
        cands = SYM_BOLD_CANDIDATES if bold else SYM_REG_CANDIDATES
    else:
        cands = CJK_CANDIDATES
    hit = _find_sys_font(cands)
    if hit:
        try:
            f = ImageFont.truetype(hit, size)
            _FALLBACK_FONT_CACHE[key] = f
            return f
        except Exception:
            pass
    _FALLBACK_FONT_CACHE[key] = None
    return None


def _get_emoji_font() -> Optional[ImageFont.FreeTypeFont]:
    global _EMOJI_FONT_OBJ
    if _EMOJI_FONT_OBJ is not None:
        return _EMOJI_FONT_OBJ
    if not _EMOJI_FONT_PATH:
        return None
    for strike in (109, 128, 72, 64):
        try:
            _EMOJI_FONT_OBJ = ImageFont.truetype(_EMOJI_FONT_PATH, strike)
            return _EMOJI_FONT_OBJ
        except Exception:
            continue
    return None


def _render_emoji_glyph(cluster: str, target_px: int) -> Optional[Image.Image]:
    key = (cluster, target_px)
    if key in _EMOJI_GLYPH_CACHE:
        return _EMOJI_GLYPH_CACHE[key]
    ef = _get_emoji_font()
    if ef is None:
        _EMOJI_GLYPH_CACHE[key] = None
        return None
    try:
        tmp = Image.new("RGBA", (180, 180), (0, 0, 0, 0))
        td = ImageDraw.Draw(tmp)
        td.text((16, 16), cluster, font=ef, embedded_color=True)
        bbox = tmp.getbbox()
        if not bbox and "\uFE0F" not in cluster:
            td.text((16, 16), cluster + "\uFE0F", font=ef, embedded_color=True)
            bbox = tmp.getbbox()
        if not bbox:
            _EMOJI_GLYPH_CACHE[key] = None
            return None
        cropped = tmp.crop(bbox)
        cw, ch = cropped.size
        scale = target_px / float(max(cw, ch))
        nw = max(1, int(round(cw * scale)))
        nh = max(1, int(round(ch * scale)))
        resized = cropped.resize((nw, nh), Image.Resampling.LANCZOS)
        if len(_EMOJI_GLYPH_CACHE) > 512:
            _EMOJI_GLYPH_CACHE.clear()
        _EMOJI_GLYPH_CACHE[key] = resized
        return resized
    except Exception as e:
        logger.debug(f"[QuoteSticker] Emoji render fallback for {cluster!r}: {e}")
        _EMOJI_GLYPH_CACHE[key] = None
        return None


def _split_rich_runs(text: str) -> List[Tuple[str, str]]:
    if not text:
        return []
    runs: List[Tuple[str, str]] = []
    pos = 0
    for m in _EMOJI_CLUSTER_RE.finditer(text):
        if m.start() > pos:
            _append_text_subruns(text[pos:m.start()], runs)
        runs.append((m.group(0), "emoji"))
        pos = m.end()
    if pos < len(text):
        _append_text_subruns(text[pos:], runs)
    return runs


def _append_text_subruns(chunk: str, out: List[Tuple[str, str]]):
    p = 0
    for m in _SCRIPT_RE.finditer(chunk):
        if m.start() > p:
            out.append((chunk[p:m.start()], "latin"))
        out.append((m.group(0), m.lastgroup or "cjk"))
        p = m.end()
    if p < len(chunk):
        out.append((chunk[p:], "latin"))


def _font_pixel_size(font: ImageFont.ImageFont) -> int:
    return int(getattr(font, "size", 32))


def _measure_rich_width(draw_ctx: ImageDraw.ImageDraw, text: str, font: ImageFont.ImageFont) -> int:
    if not text:
        return 0
    fsize = _font_pixel_size(font)
    is_bold = bool(getattr(font, "_is_bold_hint", False))
    emoji_px = max(12, int(round(fsize * 1.02)))
    total_w = 0.0
    for seg, kind in _split_rich_runs(text):
        if kind == "emoji":
            glyph = _render_emoji_glyph(seg, emoji_px)
            if glyph is not None:
                total_w += glyph.width + max(2, fsize // 18)
                continue
            # Not a color emoji (e.g. kaomoji ◡ or text heart ♡) -> fallback to DejaVuSans symbol font
            sf = _get_script_font("sym", fsize, bold=is_bold) or font
            total_w += draw_ctx.textlength(seg, font=sf)
            continue
        elif kind in ("cjk", "sym", "java"):
            sf = _get_script_font(kind, fsize, bold=is_bold) or font
            total_w += draw_ctx.textlength(seg, font=sf)
            continue
        total_w += draw_ctx.textlength(seg, font=font)
    return int(round(total_w))


def _draw_rich_text(
    canvas: Image.Image,
    draw_ctx: ImageDraw.ImageDraw,
    xy: Tuple[int, int],
    text: str,
    fill: str,
    font: ImageFont.ImageFont,
):
    if not text:
        return
    x, y = xy
    fsize = _font_pixel_size(font)
    is_bold = bool(getattr(font, "_is_bold_hint", False))
    emoji_px = max(12, int(round(fsize * 1.02)))
    ref_bb = draw_ctx.textbbox((0, 0), "Ag", font=font)
    ref_top = ref_bb[1]
    ref_h = max(1, ref_bb[3] - ref_bb[1])
    cur_x = float(x)

    for seg, kind in _split_rich_runs(text):
        if kind == "emoji":
            glyph = _render_emoji_glyph(seg, emoji_px)
            if glyph is not None:
                gy = int(round(y + ref_top + (ref_h - glyph.height) / 2))
                canvas.alpha_composite(glyph, (int(round(cur_x)), gy))
                cur_x += glyph.width + max(2, fsize // 18)
                continue
            # Not a color emoji (e.g. kaomoji ◡ or text heart ♡) -> fallback to DejaVuSans symbol font
            sf = _get_script_font("sym", fsize, bold=is_bold) or font
            draw_ctx.text((cur_x, y), seg, fill=fill, font=sf)
            cur_x += draw_ctx.textlength(seg, font=sf)
            continue
        elif kind in ("cjk", "sym", "java"):
            sf = _get_script_font(kind, fsize, bold=is_bold) or font
            draw_ctx.text((cur_x, y), seg, fill=fill, font=sf)
            cur_x += draw_ctx.textlength(seg, font=sf)
            continue
        draw_ctx.text((cur_x, y), seg, fill=fill, font=font)
        cur_x += draw_ctx.textlength(seg, font=font)


def _truncate_text(draw_ctx: ImageDraw.ImageDraw, text: str, font: ImageFont.ImageFont, max_w: int) -> str:
    if not text:
        return ""
    if _measure_rich_width(draw_ctx, text, font) <= max_w:
        return text
    tokens: List[str] = []
    for seg, kind in _split_rich_runs(text):
        if kind == "emoji":
            tokens.append(seg)
        else:
            tokens.extend(list(seg))
    while tokens:
        tokens.pop()
        candidate = "".join(tokens).rstrip() + "..."
        if _measure_rich_width(draw_ctx, candidate, font) <= max_w:
            return candidate
    return "..."


def _draw_custom_rounded_mask(
    mdraw: ImageDraw.ImageDraw,
    x0: int,
    y0: int,
    x1: int,
    y1: int,
    r_tl: int,
    r_tr: int,
    r_br: int,
    r_bl: int,
):
    """Menggambar rounded rectangle dengan radius berbeda di tiap sudut (fill penuh lalu ukir 4 sudut luar)."""
    w = x1 - x0 + 1
    h = y1 - y0 + 1
    max_r = min(w // 2, h // 2)
    r_tl = max(0, min(r_tl, max_r))
    r_tr = max(0, min(r_tr, max_r))
    r_br = max(0, min(r_br, max_r))
    r_bl = max(0, min(r_bl, max_r))

    # Fill entire rectangle solid, then carve each corner cleanly with an exact quarter circle
    mdraw.rectangle((x0, y0, x1, y1), fill=255)
    if r_tl > 0:
        mdraw.rectangle((x0, y0, x0 + r_tl - 1, y0 + r_tl - 1), fill=0)
        mdraw.pieslice((x0, y0, x0 + 2 * r_tl, y0 + 2 * r_tl), 180, 270, fill=255)
    if r_tr > 0:
        mdraw.rectangle((x1 - r_tr + 1, y0, x1, y0 + r_tr - 1), fill=0)
        mdraw.pieslice((x1 - 2 * r_tr, y0, x1, y0 + 2 * r_tr), 270, 360, fill=255)
    if r_br > 0:
        mdraw.rectangle((x1 - r_br + 1, y1 - r_br + 1, x1, y1), fill=0)
        mdraw.pieslice((x1 - 2 * r_br, y1 - 2 * r_br, x1, y1), 0, 90, fill=255)
    if r_bl > 0:
        mdraw.rectangle((x0, y1 - r_bl + 1, x0 + r_bl - 1, y1), fill=0)
        mdraw.pieslice((x0, y1 - 2 * r_bl, x0 + 2 * r_bl, y1), 90, 180, fill=255)


def _draw_quotly_bubble(
    canvas: Image.Image,
    bx: int,
    by: int,
    bw: int,
    bh: int,
    r_tl: int,
    r_tr: int,
    r_br: int,
    r_bl: int,
    with_tail: bool,
    scale: int,
):
    """
    Menggambar bubble autentik khas QuotLy (mendukung multi-message stacked corners):
    - Gradien dark plum-indigo halus (#31293d -> #241e2d) + subtle edge sheen
    - Sudut kiri atas/bawah kecil (tight corner) saat menyambung antar pesan dari pengirim yang sama
    - Sudut kanan membulat besar (plush pill) & ekor melengkung sweeping pada pesan terakhir pengirim
    """
    tail_w = 16 * scale
    tail_h = min(30 * scale, max(16 * scale, bh // 2))
    full_w = bw + (tail_w if with_tail else 0)
    ox = tail_w if with_tail else 0

    # Subtle vertical QuotLy dark-plum gradient (#31293d -> #241e2d)
    grad = Image.new("RGBA", (full_w, bh), (0, 0, 0, 0))
    gdraw = ImageDraw.Draw(grad)
    r1, g1, b1 = QUOTLY_BG_TOP
    r2, g2, b2 = QUOTLY_BG_BOT
    for y in range(bh):
        t = y / float(max(1, bh - 1))
        gdraw.line(
            [(0, y), (full_w, y)],
            fill=(
                int(r1 + (r2 - r1) * t),
                int(g1 + (g2 - g1) * t),
                int(b1 + (b2 - b1) * t),
                255,
            ),
        )

    mask = Image.new("L", (full_w, bh), 0)
    mdraw = ImageDraw.Draw(mask)

    _draw_custom_rounded_mask(
        mdraw,
        ox, 0, ox + bw - 1, bh - 1,
        r_tl=r_tl, r_tr=r_tr, r_br=r_br,
        r_bl=0 if with_tail else r_bl,
    )

    if with_tail:
        # Sweeping concave QuotLy tail on bottom-left
        mdraw.rectangle((0, bh - tail_h, ox + 2, bh - 1), fill=255)
        mdraw.ellipse((-tail_w, bh - 2 * tail_h, tail_w, bh - 1), fill=0)

    bubble = Image.new("RGBA", (full_w, bh), (0, 0, 0, 0))
    bubble.paste(grad, (0, 0), mask)

    # Subtle crisp outer glass-like rim highlight (matching QuotLy's clean edge finish)
    from PIL import ImageFilter
    edge = mask.filter(ImageFilter.FIND_EDGES)
    rim_tint = Image.new("RGBA", (full_w, bh), (255, 255, 255, 34))
    rim_layer = Image.new("RGBA", (full_w, bh), (0, 0, 0, 0))
    rim_layer.paste(rim_tint, (0, 0), edge)
    bubble = Image.alpha_composite(bubble, rim_layer)

    canvas.alpha_composite(bubble, (bx - ox, by))


def _make_initial_avatar(size: int, sender_name: str, peer: Dict[str, Any]) -> Image.Image:
    av = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(av)
    r1, g1, b1 = peer["av_top"]
    r2, g2, b2 = peer["av_bot"]
    for y in range(size):
        t = y / float(max(1, size - 1))
        d.line([(0, y), (size, y)], fill=(
            int(r1 + (r2 - r1) * t),
            int(g1 + (g2 - g1) * t),
            int(b1 + (b2 - b1) * t),
            255,
        ))
    parts = [p for p in (sender_name or "U").split() if p]
    inits = (parts[0][0] + (parts[1][0] if len(parts) > 1 else "")).upper() or "?"
    font = _get_font(int(size * 0.42), bold=True)
    bb = d.textbbox((0, 0), inits, font=font)
    tw, th = bb[2] - bb[0], bb[3] - bb[1]
    d.text(((size - tw) / 2 - bb[0], (size - th) / 2 - bb[1]), inits, fill="#ffffff", font=font)
    return av


def _round_image_corners(im: Image.Image, radius: int) -> Image.Image:
    im_rgba = im.convert("RGBA")
    w, h = im_rgba.size
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, w, h), radius=radius, fill=255)
    out = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    out.paste(im_rgba, (0, 0), mask)
    return out


def extract_media_image(media_bytes: Optional[bytes]) -> Optional[Image.Image]:
    if not media_bytes:
        return None
    try:
        im = Image.open(io.BytesIO(media_bytes))
        im.load()
        return im.convert("RGBA")
    except Exception:
        pass
    try:
        cmd = [
            "ffmpeg", "-y", "-i", "pipe:0",
            "-vframes", "1", "-f", "image2pipe", "-c:v", "png", "pipe:1"
        ]
        proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        stdout_data, _ = proc.communicate(input=media_bytes, timeout=4)
        if stdout_data:
            im = Image.open(io.BytesIO(stdout_data))
            im.load()
            return im.convert("RGBA")
    except Exception as e:
        logger.debug(f"[extract_media_image] ffmpeg error: {e}")
    return None


def render_multi_quote_bubble(messages: List[Dict[str, Any]]) -> bytes:
    """
    Merender daftar pesan obrolan menjadi stiker WebP bergaya QuotLy Bot
    (#31293d -> #241e2d dark plum gradient, plush rounded corners, sweeping tail,
    bold vibrant names, Telegram 2026 Owner/Admin/Member badges, dan full Color Emoji).
    """
    if not messages:
        raise ValueError("messages list tidak boleh kosong")

    SCALE = 2

    font_name = _get_font(29 * SCALE, bold=True)
    font_title_badge = _get_font(19 * SCALE, bold=True)
    font_title_member = _get_font(19 * SCALE, bold=False)
    font_text = _get_font(31 * SCALE, bold=False)
    font_reply_name = _get_font(22 * SCALE, bold=True)
    font_reply_text = _get_font(21 * SCALE, bold=False)

    # Telegram 2026 Group Title / Tag styles:
    # - owner:  translucent purple pill + vibrant purple text
    # - admin:  translucent green pill  + vibrant green text
    # - member: plain muted text only (no pill background)
    TITLE_STYLES = {
        "owner":  {"pill": (176, 126, 255, 56), "fg": "#c89bff", "is_pill": True},
        "admin":  {"pill": (76, 217, 100, 48),  "fg": "#5ce070", "is_pill": True},
        "member": {"pill": None,                "fg": "#9188a0", "is_pill": False},
    }

    pad_x = 26 * SCALE
    pad_y = 18 * SCALE
    avatar_size = 76 * SCALE
    max_bubble_w = 620 * SCALE
    min_bubble_w = 130 * SCALE
    line_h = 40 * SCALE
    text_color = "#f2f1f5"

    dummy_img = Image.new("RGBA", (1, 1))
    draw_d = ImageDraw.Draw(dummy_img)

    computed_bubbles = []
    max_total_w = 0

    for i, m in enumerate(messages):
        sender_name = (m.get("sender_name") or "Telegram User").strip()
        user_id = m.get("user_id", 0)
        peer = QUOTLY_PEER_COLORS[abs(user_id) % len(QUOTLY_PEER_COLORS)]
        name_color = peer["hex"]
        text = (m.get("text") or "").strip()
        reply_sender = m.get("reply_sender")
        reply_text = m.get("reply_text")
        reply_uid = m.get("reply_user_id")
        reply_peer = QUOTLY_PEER_COLORS[abs(reply_uid) % len(QUOTLY_PEER_COLORS)] if reply_uid is not None else peer

        media_bytes = m.get("media_bytes")
        media_img = extract_media_image(media_bytes) if media_bytes else None

        is_same = (i > 0 and messages[i - 1].get("user_id") == user_id)
        is_last_in_group = (i == len(messages) - 1) or (messages[i + 1].get("user_id") != user_id)
        show_name = not is_same

        sender_title = (m.get("sender_title") or "").strip()
        sender_role = (m.get("sender_role") or "").strip().lower()
        if sender_role not in TITLE_STYLES:
            sender_role = "member" if sender_title else ""
        if not sender_title and sender_role in ("owner", "admin"):
            sender_title = sender_role

        name_w, name_h = 0, 0
        title_w, title_pill_w = 0, 0
        title_style = TITLE_STYLES.get(sender_role) if (show_name and sender_title) else None
        title_font = font_title_badge if (title_style and title_style["is_pill"]) else font_title_member
        title_pad_x = 11 * SCALE if (title_style and title_style["is_pill"]) else 0
        title_gap = 22 * SCALE if title_style else 0

        if show_name:
            name_w = _measure_rich_width(draw_d, sender_name, font_name)
            nb = draw_d.textbbox((0, 0), "Ag", font=font_name)
            name_h = nb[3] - nb[1]
            if title_style and sender_title:
                max_title_text_w = 175 * SCALE
                sender_title = _truncate_text(draw_d, sender_title, title_font, max_title_text_w)
                title_w = _measure_rich_width(draw_d, sender_title, title_font)
                title_pill_w = title_w + title_pad_x * 2

        header_row_w = name_w + (title_gap + title_pill_w if title_style else 0)

        has_reply = bool(reply_sender and reply_text)
        reply_h = 56 * SCALE if has_reply else 0

        media_w, media_h = 0, 0
        if media_img:
            mw, mh = media_img.size
            fit_side = 240 * SCALE
            s_fit = min(fit_side / mw, fit_side / mh, 1.0)
            media_w = max(10, int(mw * s_fit))
            media_h = max(10, int(mh * s_fit))

        lines: List[str] = []
        line_w_limit = max_bubble_w - pad_x * 2
        if text:
            for paragraph in text.splitlines():
                words = paragraph.split()
                if not words:
                    if lines:
                        lines.append("")
                    continue
                curr: List[str] = []
                for w in words:
                    test = " ".join(curr + [w])
                    if _measure_rich_width(draw_d, test, font_text) <= line_w_limit:
                        curr.append(w)
                    else:
                        if curr:
                            lines.append(" ".join(curr))
                            curr = []
                        # Break very long single tokens (e.g. URLs) cleanly across lines so nothing overflows bubble edge
                        if _measure_rich_width(draw_d, w, font_text) > line_w_limit:
                            chunk = ""
                            for ch in w:
                                if chunk and _measure_rich_width(draw_d, chunk + ch, font_text) > line_w_limit:
                                    lines.append(chunk)
                                    chunk = ch
                                else:
                                    chunk += ch
                            if chunk:
                                curr = [chunk]
                        else:
                            curr = [w]
                if curr:
                    lines.append(" ".join(curr))

        max_lines_allowed = 12 if len(messages) > 1 else 16
        if len(lines) > max_lines_allowed:
            lines = lines[:max_lines_allowed]
            lines[-1] = _truncate_text(draw_d, lines[-1], font_text, line_w_limit)

        line_widths = [_measure_rich_width(draw_d, l, font_text) for l in lines]
        max_line_w = max(line_widths) if line_widths else 0

        content_w = max(header_row_w, max_line_w, media_w, 72 * SCALE)
        if has_reply:
            r_est = max(
                _measure_rich_width(draw_d, str(reply_sender), font_reply_name),
                min(_measure_rich_width(draw_d, str(reply_text), font_reply_text), line_w_limit - 24 * SCALE),
            ) + 28 * SCALE
            content_w = max(content_w, min(line_w_limit, r_est))

        bubble_w = min(max_bubble_w, max(min_bubble_w, content_w + pad_x * 2))

        h_calc = pad_y
        if show_name:
            h_calc += name_h + 11 * SCALE
        if has_reply:
            h_calc += reply_h + 10 * SCALE
        if media_img:
            h_calc += media_h + (10 * SCALE if lines else 0)
        if lines:
            h_calc += len(lines) * line_h
        h_calc += pad_y - 4 * SCALE
        # Hanya jaga tinggi minimal sebesar avatar pada bubble tunggal; bubble lanjutan (multi-msg) ramping pas konten!
        bubble_h = max(h_calc, avatar_size + 8 * SCALE) if (not is_same and is_last_in_group) else max(h_calc, 56 * SCALE)

        msg_total_w = avatar_size + 22 * SCALE + bubble_w + 10 * SCALE
        max_total_w = max(max_total_w, msg_total_w)

        computed_bubbles.append({
            "msg": m,
            "peer": peer,
            "reply_peer": reply_peer,
            "show_name": show_name,
            "name_color": name_color,
            "name_h": name_h,
            "sender_title": sender_title if title_style else "",
            "title_style": title_style,
            "title_font": title_font,
            "title_w": title_w,
            "title_pill_w": title_pill_w,
            "title_pad_x": title_pad_x,
            "title_gap": title_gap,
            "has_reply": has_reply,
            "reply_h": reply_h,
            "media_img": media_img,
            "media_w": media_w,
            "media_h": media_h,
            "lines": lines,
            "bubble_w": bubble_w,
            "bubble_h": bubble_h,
            "is_same": is_same,
            "is_last_in_group": is_last_in_group,
        })

    total_canvas_h = 10 * SCALE
    for i_cb, cb in enumerate(computed_bubbles):
        total_canvas_h += cb["bubble_h"]
        if i_cb + 1 < len(computed_bubbles):
            nxt_same = computed_bubbles[i_cb + 1]["is_same"]
            total_canvas_h += (4 * SCALE if nxt_same else 16 * SCALE)
    total_canvas_h += 10 * SCALE
    total_canvas_w = max_total_w

    canvas = Image.new("RGBA", (total_canvas_w, total_canvas_h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)

    cur_y = 10 * SCALE
    big_r = 34 * SCALE    # Signature plush QuotLy pill corner radius
    small_r = 8 * SCALE   # Tight kissing left corner for grouped multi-messages

    for i_cb, cb in enumerate(computed_bubbles):
        m = cb["msg"]
        peer = cb["peer"]
        reply_peer = cb["reply_peer"]
        show_name = cb["show_name"]
        bubble_w = cb["bubble_w"]
        bubble_h = cb["bubble_h"]
        name_color = cb["name_color"]
        is_same = cb["is_same"]
        is_last = cb["is_last_in_group"]

        bx = 4 * SCALE + avatar_size + 18 * SCALE
        by = cur_y

        # Per-corner radii matching QuotLy multi-message stacking:
        # - Top of stack:    TL=big,   TR=big, BR=big, BL=small
        # - Middle of stack: TL=small, TR=big, BR=big, BL=small
        # - Bottom of stack: TL=small, TR=big, BR=big, BL=tail
        # - Standalone:      TL=big,   TR=big, BR=big, BL=tail
        r_tl = small_r if is_same else big_r
        r_bl = small_r if not is_last else 0

        _draw_quotly_bubble(
            canvas, bx, by, bubble_w, bubble_h,
            r_tl=r_tl, r_tr=big_r, r_br=big_r, r_bl=r_bl,
            with_tail=is_last, scale=SCALE,
        )

        # Big crisp circular avatar flush with bottom of sender's last bubble
        if is_last:
            av_x = 4 * SCALE
            av_y = by + bubble_h - avatar_size
            avatar_bytes = m.get("avatar_bytes")
            av_loaded = None
            if avatar_bytes:
                try:
                    raw_av = Image.open(io.BytesIO(avatar_bytes)).convert("RGBA")
                    side = min(raw_av.width, raw_av.height)
                    left = (raw_av.width - side) // 2
                    top = (raw_av.height - side) // 2
                    raw_av = raw_av.crop((left, top, left + side, top + side))
                    av_loaded = raw_av.resize((avatar_size, avatar_size), Image.Resampling.LANCZOS)
                except Exception as e:
                    logger.debug(f"[QuoteSticker] Avatar load error: {e}")
                    av_loaded = None

            if not av_loaded:
                av_loaded = _make_initial_avatar(avatar_size, m.get("sender_name", "User"), peer)

            mask = Image.new("L", (avatar_size, avatar_size), 0)
            ImageDraw.Draw(mask).ellipse((0, 0, avatar_size, avatar_size), fill=255)
            canvas.paste(av_loaded, (av_x, av_y), mask)

        # Konten di dalam bubble
        inner_y = by + pad_y - 2 * SCALE
        if show_name:
            avail_name_w = bubble_w - pad_x * 2
            if cb["title_style"] and cb["sender_title"]:
                avail_name_w = max(80 * SCALE, avail_name_w - cb["title_pill_w"] - cb["title_gap"])
            t_name = _truncate_text(draw, m.get("sender_name", ""), font_name, avail_name_w)
            _draw_rich_text(canvas, draw, (bx + pad_x, inner_y), t_name, fill=name_color, font=font_name)

            # Group Role Title / Tag (Owner purple pill, Admin green pill, Member plain muted text)
            if cb["title_style"] and cb["sender_title"]:
                ts = cb["title_style"]
                tf = cb["title_font"]
                t_bb = draw.textbbox((0, 0), "Ag", font=tf)
                t_text_h = max(1, t_bb[3] - t_bb[1])
                right_edge = bx + bubble_w - pad_x
                if ts["is_pill"]:
                    pill_h = max(t_text_h + 10 * SCALE, cb["name_h"] + 2 * SCALE)
                    pill_x1 = right_edge - cb["title_pill_w"]
                    pill_y1 = inner_y + (cb["name_h"] - pill_h) // 2 + 2 * SCALE
                    pill_layer = Image.new("RGBA", (cb["title_pill_w"], pill_h), (0, 0, 0, 0))
                    pdraw = ImageDraw.Draw(pill_layer)
                    pdraw.rounded_rectangle(
                        (0, 0, cb["title_pill_w"] - 1, pill_h - 1),
                        radius=pill_h // 2,
                        fill=ts["pill"],
                    )
                    canvas.alpha_composite(pill_layer, (pill_x1, pill_y1))
                    txt_x = pill_x1 + cb["title_pad_x"]
                    txt_y = pill_y1 + (pill_h - t_text_h) // 2 - t_bb[1]
                    _draw_rich_text(canvas, draw, (txt_x, txt_y), cb["sender_title"], fill=ts["fg"], font=tf)
                else:
                    txt_x = right_edge - cb["title_w"]
                    txt_y = inner_y + (cb["name_h"] - t_text_h) // 2 + 2 * SCALE - t_bb[1]
                    _draw_rich_text(canvas, draw, (txt_x, txt_y), cb["sender_title"], fill=ts["fg"], font=tf)

            inner_y += cb["name_h"] + 12 * SCALE

        if cb["has_reply"]:
            rx = bx + pad_x
            rw = bubble_w - pad_x * 2
            rh = cb["reply_h"]
            rr, rg, rb = reply_peer["rgb"]
            rep_layer = Image.new("RGBA", (rw, rh), (0, 0, 0, 0))
            rdraw = ImageDraw.Draw(rep_layer)
            rdraw.rounded_rectangle((0, 0, rw, rh), radius=10 * SCALE, fill=(rr, rg, rb, 34))
            rdraw.rounded_rectangle((0, 0, 4 * SCALE, rh), radius=2 * SCALE, fill=(rr, rg, rb, 255))
            canvas.alpha_composite(rep_layer, (rx, inner_y))

            inner_w = rw - (14 + 10) * SCALE
            r_name = _truncate_text(draw, str(m.get("reply_sender", "")), font_reply_name, inner_w)
            r_text = _truncate_text(draw, str(m.get("reply_text", "")), font_reply_text, inner_w)
            _draw_rich_text(canvas, draw, (rx + 12 * SCALE, inner_y + 5 * SCALE), r_name, fill=reply_peer["hex"], font=font_reply_name)
            _draw_rich_text(canvas, draw, (rx + 12 * SCALE, inner_y + 29 * SCALE), r_text, fill="#d4cfe0", font=font_reply_text)
            inner_y += rh + 10 * SCALE

        if cb["media_img"]:
            mw, mh = cb["media_w"], cb["media_h"]
            resized_media = cb["media_img"].resize((mw, mh), Image.Resampling.LANCZOS)
            alpha_ext = resized_media.getchannel("A").getextrema()
            if alpha_ext and alpha_ext[0] >= 250:
                resized_media = _round_image_corners(resized_media, 14 * SCALE)
            canvas.alpha_composite(resized_media, (bx + pad_x, inner_y))
            inner_y += mh + (10 * SCALE if cb["lines"] else 0)

        for l in cb["lines"]:
            _draw_rich_text(canvas, draw, (bx + pad_x, inner_y), l, fill=text_color, font=font_text)
            inner_y += line_h

        if i_cb + 1 < len(computed_bubbles):
            nxt_same = computed_bubbles[i_cb + 1]["is_same"]
            cur_y += bubble_h + (4 * SCALE if nxt_same else 16 * SCALE)
        else:
            cur_y += bubble_h

    # Downsample kanvas ke standar stiker Telegram (sisi terpanjang tepat 512px)
    max_d = max(total_canvas_w, total_canvas_h)
    s_512 = 512.0 / max_d
    new_w = int(round(total_canvas_w * s_512))
    new_h = int(round(total_canvas_h * s_512))
    if new_w % 2 != 0:
        new_w += 1
    if new_h % 2 != 0:
        new_h += 1
    new_w = min(512, max(2, new_w))
    new_h = min(512, max(2, new_h))

    final_sticker = canvas.resize((new_w, new_h), Image.Resampling.LANCZOS)

    out = io.BytesIO()
    final_sticker.save(out, format="WEBP", quality=95, method=6)
    return out.getvalue()


def render_quote_bubble(
    sender_name: str,
    text: str,
    avatar_bytes: Optional[bytes] = None,
    reply_sender: Optional[str] = None,
    reply_text: Optional[str] = None,
    time_str: str = "",
    user_id: int = 0,
    media_bytes: Optional[bytes] = None
) -> bytes:
    msg = {
        "sender_name": sender_name,
        "text": text,
        "avatar_bytes": avatar_bytes,
        "reply_sender": reply_sender,
        "reply_text": reply_text,
        "time_str": time_str,
        "user_id": user_id,
        "media_bytes": media_bytes,
    }
    return render_multi_quote_bubble([msg])
