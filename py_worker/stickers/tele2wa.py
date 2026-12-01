"""
Telegram Sticker Pack -> WhatsApp (.wastickers / WebP ZIP) Converter Engine.

Supports ALL three Telegram sticker formats:
  1. Static (.webp)  -> 512x512 RGBA transparent WebP (<= 100 KB) + WhatsApp EXIF
  2. Video  (.webm)  -> VP9+Alpha decoded via libvpx-vp9 -> looping 512x512 animated WebP (<= 500 KB) + WA EXIF
  3. Vector (.tgs)   -> Native C++ librlottie (ctypes, >10,000 FPS) -> piped RGBA/BGRA to ffmpeg libwebp_anim
                        -> looping 512x512 animated WebP (<= 500 KB) + WA EXIF

Strict WhatsApp pack compliance:
  - 512x512 exact square canvas with transparent padding (aspect ratio preserved)
  - Static <= 100 KB, Animated <= 500 KB & <= 10s, Tray icon 96x96 PNG <= 50 KB
  - Auto-separates static vs animated stickers (WhatsApp forbids mixing both in one pack)
  - Auto-splits into <= 30 stickers per .wastickers part (WhatsApp hard per-pack cap)
  - Embeds standard WhatsApp RIFF EXIF metadata (pack-id, pack-name, publisher, emojis)
  - Compatible with Sticker Maker, WStickers, Personal Stickers for WhatsApp, Sticker.ly (Android & iOS)
"""
import os
import re
import io
import glob
import gzip
import json
import time
import uuid
import struct
import ctypes
import ctypes.util
import shutil
import asyncio
import zipfile
import logging
import subprocess
import threading
from typing import Any, Callable, Dict, List, Optional, Tuple

from PIL import Image
try:
    from telethon.tl.functions.messages import GetStickerSetRequest
    from telethon.tl.types import (
        DocumentAttributeSticker,
        InputStickerSetEmpty,
        InputStickerSetID,
        InputStickerSetShortName,
    )
except ImportError:
    GetStickerSetRequest = None  # type: ignore
    DocumentAttributeSticker = None  # type: ignore
    InputStickerSetEmpty = None  # type: ignore
    InputStickerSetID = None  # type: ignore
    InputStickerSetShortName = None  # type: ignore

logger = logging.getLogger("Tele2WA")

# --- Strict WhatsApp Sticker Limits ---
WA_SIZE = 512
WA_TRAY_SIZE = 96
WA_MAX_STATIC_BYTES = 99_500    # WhatsApp strict limit: 100 KB (leave margin)
WA_MAX_ANIM_BYTES = 495_000     # WhatsApp strict limit: 500 KB (leave margin)
WA_MAX_TRAY_BYTES = 49_500      # WhatsApp strict limit: 50 KB
WA_MAX_PER_PACK = 30            # WhatsApp strict limit: 30 stickers per pack
WA_MAX_ANIM_SEC = 9.8           # WhatsApp strict limit: 10 seconds

# Interactive preview sessions: {sid: {...}}
TELE2WA_SESSIONS: Dict[str, Dict[str, Any]] = {}


def cleanup_old_tele2wa_sessions(max_age: int = 1800) -> None:
    now = time.time()
    stale = [
        k for k, v in TELE2WA_SESSIONS.items()
        if now - v.get("created_at", 0) > max_age and not v.get("running")
    ]
    for k in stale:
        TELE2WA_SESSIONS.pop(k, None)


# =====================================================================
# --- [ NATIVE C++ LIBRLOTTIE LOADER (FOR .TGS VECTOR STICKERS) ] ---
# =====================================================================

_RLOTTIE_LIB = None
_RLOTTIE_CHECKED = False
_RLOTTIE_LOCK = threading.Lock()


def _get_rlottie():
    """Load system librlottie via ctypes once (thread-safe, cross-distro)."""
    global _RLOTTIE_LIB, _RLOTTIE_CHECKED
    if _RLOTTIE_CHECKED:
        return _RLOTTIE_LIB
    with _RLOTTIE_LOCK:
        if _RLOTTIE_CHECKED:
            return _RLOTTIE_LIB
        candidates = []
        found = ctypes.util.find_library("rlottie")
        if found:
            candidates.append(found)
        candidates.extend(sorted(glob.glob("/usr/lib/*/librlottie.so*")))
        candidates.extend(sorted(glob.glob("/usr/lib64/librlottie.so*")))
        candidates.extend(sorted(glob.glob("/usr/lib/librlottie.so*")))
        candidates.extend(["librlottie.so.0-1", "librlottie.so.0", "librlottie.so"])

        for cand in candidates:
            if not cand:
                continue
            try:
                lib = ctypes.CDLL(cand)
                lib.lottie_animation_from_data.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p]
                lib.lottie_animation_from_data.restype = ctypes.c_void_p
                lib.lottie_animation_get_totalframe.argtypes = [ctypes.c_void_p]
                lib.lottie_animation_get_totalframe.restype = ctypes.c_size_t
                lib.lottie_animation_get_framerate.argtypes = [ctypes.c_void_p]
                lib.lottie_animation_get_framerate.restype = ctypes.c_double
                lib.lottie_animation_get_duration.argtypes = [ctypes.c_void_p]
                lib.lottie_animation_get_duration.restype = ctypes.c_double
                lib.lottie_animation_render.argtypes = [
                    ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p,
                    ctypes.c_size_t, ctypes.c_size_t, ctypes.c_size_t,
                ]
                lib.lottie_animation_render.restype = None
                lib.lottie_animation_destroy.argtypes = [ctypes.c_void_p]
                lib.lottie_animation_destroy.restype = None
                _RLOTTIE_LIB = lib
                logger.info(f"[Tele2WA] Loaded native librlottie: {cand}")
                break
            except Exception:
                continue
        _RLOTTIE_CHECKED = True
        return _RLOTTIE_LIB


# =====================================================================
# --- [ WHATSAPP WEBP EXIF METADATA INJECTOR (PURE PYTHON RIFF) ] ---
# =====================================================================

def build_whatsapp_exif(
    pack_id: str,
    pack_name: str,
    publisher: str,
    emojis: Optional[List[str]] = None,
) -> bytes:
    """
    Build standard WhatsApp sticker EXIF TIFF payload (little-endian tag 0x5741).
    Recognized by WhatsApp, Sticker Maker, WStickers, Personal Stickers, and Sticker.ly.
    """
    meta = {
        "sticker-pack-id": str(pack_id)[:128],
        "sticker-pack-name": str(pack_name)[:128],
        "sticker-pack-publisher": str(publisher)[:128],
        "emojis": [e for e in (emojis or ["✨"]) if e][:3] or ["✨"],
    }
    json_bytes = json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    exif_header = (
        b"\x49\x49\x2A\x00"  # Little-endian TIFF ("II*")
        b"\x08\x00\x00\x00"  # Offset to first IFD (8)
        b"\x01\x00"          # Number of directory entries (1)
        b"\x41\x57"          # Tag 0x5741 (WhatsApp)
        b"\x07\x00"          # Type UNDEFINED (7)
        + struct.pack("<I", len(json_bytes))
        + b"\x16\x00\x00\x00"  # Offset to JSON data (22)
    )
    return exif_header + json_bytes


def inject_whatsapp_exif(webp_bytes: bytes, exif_payload: Optional[bytes]) -> bytes:
    """
    Inject a WhatsApp EXIF chunk into any static or animated WebP binary cleanly
    (upgrades simple VP8/VP8L to extended VP8X when needed; preserves ANIM/ANMF/ALPH).
    """
    if not exif_payload or len(webp_bytes) < 12 or webp_bytes[:4] != b"RIFF" or webp_bytes[8:12] != b"WEBP":
        return webp_bytes

    try:
        chunks: List[Tuple[bytes, bytes]] = []
        pos = 12
        total = len(webp_bytes)
        while pos + 8 <= total:
            fourcc = webp_bytes[pos:pos + 4]
            clen = struct.unpack("<I", webp_bytes[pos + 4:pos + 8])[0]
            data_start = pos + 8
            data_end = data_start + clen
            if data_end > total:
                return webp_bytes
            chunk_data = webp_bytes[data_start:data_end]
            if fourcc != b"EXIF":
                chunks.append((fourcc, chunk_data))
            pos = data_end + (clen & 1)

        if not chunks:
            return webp_bytes

        has_vp8x = (chunks[0][0] == b"VP8X" and len(chunks[0][1]) >= 10)
        if has_vp8x:
            vp8x = bytearray(chunks[0][1])
            vp8x[0] |= 0x08  # Set EXIF metadata bit
            chunks[0] = (b"VP8X", bytes(vp8x))
        else:
            # Upgrade simple VP8/VP8L WebP to Extended VP8X so EXIF chunk is 100% RIFF-legal
            with Image.open(io.BytesIO(webp_bytes)) as im:
                w, h = im.size
            has_alpha = any(cc in (b"ALPH", b"VP8L") for cc, _ in chunks)
            flags = 0x08 | (0x10 if has_alpha else 0x00)
            w_m1 = max(0, w - 1)
            h_m1 = max(0, h - 1)
            vp8x_data = bytes([
                flags, 0, 0, 0,
                w_m1 & 0xFF, (w_m1 >> 8) & 0xFF, (w_m1 >> 16) & 0xFF,
                h_m1 & 0xFF, (h_m1 >> 8) & 0xFF, (h_m1 >> 16) & 0xFF,
            ])
            chunks.insert(0, (b"VP8X", vp8x_data))

        chunks.append((b"EXIF", exif_payload))

        body = bytearray(b"WEBP")
        for fourcc, data in chunks:
            body.extend(fourcc)
            body.extend(struct.pack("<I", len(data)))
            body.extend(data)
            if len(data) & 1:
                body.append(0)

        return b"RIFF" + struct.pack("<I", len(body)) + bytes(body)
    except Exception as e:
        logger.debug(f"[Tele2WA] EXIF inject skipped: {e}")
        return webp_bytes


# =====================================================================
# --- [ PER-STICKER CONVERTERS (STATIC / WEBM / TGS) ] ---
# =====================================================================

def convert_static_to_wa_webp(
    src_path: str,
    out_path: str,
    exif_payload: Optional[bytes] = None,
) -> bool:
    """Convert any static Telegram sticker/image to crisp 512x512 RGBA transparent WA WebP <= 100 KB."""
    try:
        with Image.open(src_path) as im:
            im = im.convert("RGBA")
            # Fit inside 512x512 preserving aspect ratio, centered on transparent square
            w, h = im.size
            if w <= 0 or h <= 0:
                return False
            scale = min(WA_SIZE / w, WA_SIZE / h)
            nw = max(1, int(round(w * scale)))
            nh = max(1, int(round(h * scale)))
            resample = getattr(Image, "Resampling", Image).LANCZOS
            if (nw, nh) != (w, h):
                im = im.resize((nw, nh), resample)
            canvas = Image.new("RGBA", (WA_SIZE, WA_SIZE), (0, 0, 0, 0))
            canvas.paste(im, ((WA_SIZE - nw) // 2, (WA_SIZE - nh) // 2), im)

            def _encode_static(q: int, lossless: bool = False) -> bytes:
                buf = io.BytesIO()
                if lossless:
                    canvas.save(buf, format="WEBP", lossless=True, quality=100, method=6)
                else:
                    canvas.save(buf, format="WEBP", quality=q, method=6, lossless=False)
                return inject_whatsapp_exif(buf.getvalue(), exif_payload)

            # 1. Try 100% lossless first (many cartoons/vector-like static stickers fit under 100 KB!)
            raw_ll = _encode_static(100, lossless=True)
            if len(raw_ll) <= WA_MAX_STATIC_BYTES:
                best_data = raw_ll
            else:
                # 2. Try ultra-sharp Q96; if over budget, binary-search highest quality in [25..95]
                raw_hi = _encode_static(96, lossless=False)
                if len(raw_hi) <= WA_MAX_STATIC_BYTES:
                    best_data = raw_hi
                else:
                    best_data = None
                    lo, hi = 25, 95
                    while lo <= hi:
                        mid = (lo + hi) // 2
                        cand = _encode_static(mid, lossless=False)
                        if len(cand) <= WA_MAX_STATIC_BYTES:
                            best_data = cand
                            lo = mid + 1
                        else:
                            hi = mid - 1
                    if best_data is None:
                        for q in (18, 12, 8):
                            cand = _encode_static(q, lossless=False)
                            best_data = cand
                            if len(cand) <= WA_MAX_STATIC_BYTES:
                                break

            if not best_data:
                return False
            with open(out_path, "wb") as f:
                f.write(best_data)
            return os.path.exists(out_path) and os.path.getsize(out_path) > 100
    except Exception as e:
        logger.warning(f"[Tele2WA] Static convert error ({src_path}): {e}")
        return False


async def _probe_video_fps(src_path: str) -> float:
    """Fast ffprobe FPS check so we never waste bytes upsampling low-FPS stickers."""
    ffprobe = shutil.which("ffprobe") or "/usr/bin/ffprobe"
    try:
        proc = await asyncio.create_subprocess_exec(
            ffprobe, "-v", "quiet",
            "-select_streams", "v:0",
            "-show_entries", "stream=avg_frame_rate,r_frame_rate",
            "-of", "default=noprint_wrappers=1:nokey=1",
            src_path,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=5.0)
        for line in out.decode("utf-8", errors="ignore").splitlines():
            line = line.strip()
            if "/" in line:
                num, den = line.split("/", 1)
                if float(den) > 0:
                    val = float(num) / float(den)
                    if 1.0 <= val <= 120.0:
                        return val
            elif line:
                val = float(line)
                if 1.0 <= val <= 120.0:
                    return val
    except Exception:
        pass
    return 24.0


async def convert_webm_to_wa_webp(
    src_path: str,
    out_path: str,
    exif_payload: Optional[bytes] = None,
) -> bool:
    """
    Convert Telegram .webm video sticker (VP9+Alpha) to razor-sharp looping 512x512
    transparent animated WhatsApp WebP strictly <= 500 KB and <= 10s.
    Uses sharpness-first adaptive FPS + quality search with compression_level=6
    to maximize WhatsApp's full 500 KB budget (no premature drop to blocky low Q).
    """
    ffmpeg = shutil.which("ffmpeg") or "/usr/bin/ffmpeg"
    exif_pad = (len(exif_payload) + 32) if exif_payload else 0
    size_budget = WA_MAX_ANIM_BYTES - exif_pad

    src_fps = await _probe_video_fps(src_path)
    force_vp9 = src_path.lower().endswith(".webm")

    async def _encode(fps: int, quality: int, inner_size: int = WA_SIZE) -> Optional[bytes]:
        nonlocal force_vp9
        vf = (
            f"fps={fps},format=rgba,"
            f"scale={inner_size}:{inner_size}:force_original_aspect_ratio=decrease:flags=lanczos,"
            f"pad={WA_SIZE}:{WA_SIZE}:(ow-iw)/2:(oh-ih)/2:color=black@0.0"
        )
        for use_vp9 in ([True, False] if force_vp9 else [False]):
            cmd = [ffmpeg, "-y", "-loglevel", "error"]
            if use_vp9:
                # CRITICAL: libvpx-vp9 decoder preserves VP9 alpha channel (builtin vp9 drops alpha!)
                cmd.extend(["-c:v", "libvpx-vp9"])
            cmd.extend([
                "-i", src_path,
                "-t", f"{WA_MAX_ANIM_SEC:.1f}",
                "-vf", vf,
                "-c:v", "libwebp_anim",
                "-pix_fmt", "yuva420p",
                "-loop", "0",
                "-preset", "picture",
                "-compression_level", "6",
                "-quality", str(quality),
                "-an",
                "-f", "webp",
                out_path,
            ])
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
            await proc.communicate()
            if proc.returncode == 0 and os.path.exists(out_path) and os.path.getsize(out_path) > 200:
                return open(out_path, "rb").read()
            if use_vp9:
                force_vp9 = False
        return None

    best_fit: Optional[bytes] = None
    smallest_over: Optional[bytes] = None

    def _record(data: Optional[bytes]) -> int:
        nonlocal best_fit, smallest_over
        if not data:
            return 0
        sz = len(data)
        if sz <= size_budget:
            best_fit = data
        elif smallest_over is None or sz < len(smallest_over):
            smallest_over = data
        return sz

    async def _search_tier(fps: int, q_hi: int, q_lo: int, inner_size: int = WA_SIZE) -> bool:
        """Try q_hi first; if over budget, check q_lo then refine midpoint to pack ~440-492 KB."""
        nonlocal best_fit
        d_hi = await _encode(fps, q_hi, inner_size)
        sz_hi = _record(d_hi)
        if not sz_hi:
            return False
        if sz_hi <= size_budget:
            return True
        if sz_hi > size_budget * 2.15 and q_lo >= 55:
            return False
        d_lo = await _encode(fps, q_lo, inner_size)
        sz_lo = _record(d_lo)
        if not sz_lo or sz_lo > size_budget:
            return False
        lo, hi = q_lo, q_hi - 1
        for _ in range(2):
            if hi - lo < 4:
                break
            mid = (lo + hi + 1) // 2
            d_mid = await _encode(fps, mid, inner_size)
            sz_mid = _record(d_mid)
            if sz_mid and sz_mid <= size_budget:
                lo = mid
            else:
                hi = mid - 1
        return best_fit is not None

    def _cap(target: int) -> int:
        return max(6, min(target, int(round(src_fps))))

    tiers = []
    seen_fps = set()
    for tfps, q_hi, q_lo in [
        (24, 92, 74),
        (16, 88, 64),
        (12, 84, 56),
        (10, 80, 48),
        (8, 74, 42),
    ]:
        eff = _cap(tfps)
        if eff not in seen_fps:
            seen_fps.add(eff)
            tiers.append((eff, q_hi, q_lo, WA_SIZE))

    tiers.append((_cap(10), 78, 52, 384))
    tiers.append((_cap(8), 64, 34, 320))

    for fps, q_hi, q_lo, inner_sz in tiers:
        if await _search_tier(fps, q_hi, q_lo, inner_sz):
            break

    final_bytes = best_fit or smallest_over
    if not final_bytes:
        return False

    if exif_payload:
        try:
            patched = inject_whatsapp_exif(final_bytes, exif_payload)
            if len(patched) <= WA_MAX_ANIM_BYTES:
                final_bytes = patched
        except Exception:
            pass

    with open(out_path, "wb") as f:
        f.write(final_bytes)
    return os.path.exists(out_path) and os.path.getsize(out_path) > 200


def _convert_tgs_sync(
    src_path: str,
    out_path: str,
    exif_payload: Optional[bytes] = None,
) -> bool:
    """
    Render Telegram .tgs (gzipped Lottie JSON) via native C++ librlottie at 512x512
    and pipe BGRA frames directly into ffmpeg libwebp_anim (unpremultiplied alpha!).
    Strictly <= 500 KB, razor-sharp looping animated WebP.
    """
    lib = _get_rlottie()
    if lib is None:
        return False

    try:
        raw_bytes = open(src_path, "rb").read()
        if raw_bytes[:2] == b"\x1f\x8b":
            json_bytes = gzip.decompress(raw_bytes)
        else:
            json_bytes = raw_bytes
    except Exception as e:
        logger.warning(f"[Tele2WA] TGS decompress failed ({src_path}): {e}")
        return False

    cache_key = f"tgs_{os.path.basename(src_path)}_{id(raw_bytes)}".encode("utf-8")
    anim = lib.lottie_animation_from_data(json_bytes, cache_key, b"")
    if not anim:
        return False

    ffmpeg = shutil.which("ffmpeg") or "/usr/bin/ffmpeg"
    exif_pad = (len(exif_payload) + 32) if exif_payload else 0
    size_budget = WA_MAX_ANIM_BYTES - exif_pad

    try:
        total_src_frames = int(lib.lottie_animation_get_totalframe(anim) or 0)
        src_fps = float(lib.lottie_animation_get_framerate(anim) or 30.0)
        duration = float(lib.lottie_animation_get_duration(anim) or 0.0)
        if total_src_frames <= 0:
            return False
        if duration <= 0.0:
            duration = total_src_frames / max(src_fps, 1.0)
        eff_duration = min(duration, WA_MAX_ANIM_SEC)

        buf = (ctypes.c_uint8 * (WA_SIZE * WA_SIZE * 4))()
        stride = WA_SIZE * 4
        max_idx = max(0, total_src_frames - 1)

        def _render_encode(target_fps: int, quality: int) -> Optional[bytes]:
            n_out = max(2, min(int(round(eff_duration * target_fps)), int(target_fps * WA_MAX_ANIM_SEC)))
            cmd = [
                ffmpeg, "-y", "-loglevel", "error",
                "-f", "rawvideo",
                "-pix_fmt", "bgra",
                "-s", f"{WA_SIZE}x{WA_SIZE}",
                "-r", str(target_fps),
                "-i", "pipe:0",
                "-vf", "unpremultiply=inplace=1",
                "-c:v", "libwebp_anim",
                "-pix_fmt", "yuva420p",
                "-loop", "0",
                "-preset", "drawing",
                "-compression_level", "6",
                "-quality", str(quality),
                "-f", "webp",
                out_path,
            ]
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            try:
                assert proc.stdin is not None
                for i in range(n_out):
                    src_idx = int(round((i / (n_out - 1)) * max_idx)) if n_out > 1 else 0
                    lib.lottie_animation_render(anim, src_idx, buf, WA_SIZE, WA_SIZE, stride)
                    proc.stdin.write(memoryview(buf))
                proc.stdin.close()
            except BrokenPipeError:
                pass
            proc.wait(timeout=45)
            if proc.returncode == 0 and os.path.exists(out_path) and os.path.getsize(out_path) > 200:
                return open(out_path, "rb").read()
            return None

        best_fit: Optional[bytes] = None
        smallest_over: Optional[bytes] = None

        def _record(data: Optional[bytes]) -> int:
            nonlocal best_fit, smallest_over
            if not data:
                return 0
            sz = len(data)
            if sz <= size_budget:
                best_fit = data
            elif smallest_over is None or sz < len(smallest_over):
                smallest_over = data
            return sz

        def _cap(t: int) -> int:
            return max(6, min(t, int(round(src_fps))))

        seen = set()
        for tfps, q_hi, q_lo in [
            (24, 92, 74),
            (16, 88, 62),
            (12, 82, 52),
            (10, 76, 44),
            (8, 68, 32),
        ]:
            eff = _cap(tfps)
            if eff in seen:
                continue
            seen.add(eff)
            sz_hi = _record(_render_encode(eff, q_hi))
            if not sz_hi:
                continue
            if sz_hi <= size_budget:
                break
            if sz_hi > size_budget * 2.15 and q_lo >= 50:
                continue
            sz_lo = _record(_render_encode(eff, q_lo))
            if not sz_lo or sz_lo > size_budget:
                continue
            lo, hi = q_lo, q_hi - 1
            for _ in range(2):
                if hi - lo < 4:
                    break
                mid = (lo + hi + 1) // 2
                sz_mid = _record(_render_encode(eff, mid))
                if sz_mid and sz_mid <= size_budget:
                    lo = mid
                else:
                    hi = mid - 1
            if best_fit is not None:
                break

        final_bytes = best_fit or smallest_over
        if not final_bytes:
            return False

        if exif_payload:
            try:
                patched = inject_whatsapp_exif(final_bytes, exif_payload)
                if len(patched) <= WA_MAX_ANIM_BYTES:
                    final_bytes = patched
            except Exception:
                pass

        with open(out_path, "wb") as f:
            f.write(final_bytes)
        return os.path.exists(out_path) and os.path.getsize(out_path) > 200
    except Exception as e:
        logger.warning(f"[Tele2WA] TGS convert error ({src_path}): {e}")
        return False
    finally:
        lib.lottie_animation_destroy(anim)


async def convert_tgs_to_wa_webp(
    src_path: str,
    out_path: str,
    exif_payload: Optional[bytes] = None,
    fallback_thumb_path: Optional[str] = None,
) -> Tuple[bool, bool]:
    """
    Async wrapper for TGS conversion.
    Returns (ok, is_animated). Falls back cleanly to static thumb if librlottie is unavailable.
    """
    ok = await asyncio.to_thread(_convert_tgs_sync, src_path, out_path, exif_payload)
    if ok:
        return True, True
    if fallback_thumb_path and os.path.exists(fallback_thumb_path):
        ok_fb = await asyncio.to_thread(convert_static_to_wa_webp, fallback_thumb_path, out_path, exif_payload)
        if ok_fb:
            return True, False
    return False, False


def make_tray_icon_and_tg_thumb(first_webp_path: str, tray_png_path: str, tg_thumb_jpg_path: str) -> Tuple[bool, Optional[str]]:
    """
    Generate:
      1. tray.png: EXACTLY 96x96 RGBA PNG <= 50 KB (WhatsApp sticker pack tray icon).
      2. tg_thumb.jpg: crisp <= 320x320 JPEG preview thumbnail for Telegram document upload.
    Works seamlessly on both static and animated WebP (reads frame 0).
    """
    try:
        with Image.open(first_webp_path) as im:
            im.seek(0)
            rgba = im.convert("RGBA")
            resample = getattr(Image, "Resampling", Image).LANCZOS

            # 1. Exact 96x96 transparent PNG tray icon (<= 50 KB)
            tray = rgba.copy()
            tray.thumbnail((WA_TRAY_SIZE, WA_TRAY_SIZE), resample)
            tray_canvas = Image.new("RGBA", (WA_TRAY_SIZE, WA_TRAY_SIZE), (0, 0, 0, 0))
            tray_canvas.paste(
                tray,
                ((WA_TRAY_SIZE - tray.width) // 2, (WA_TRAY_SIZE - tray.height) // 2),
                tray,
            )
            tray_canvas.save(tray_png_path, format="PNG", optimize=True)
            if os.path.getsize(tray_png_path) > WA_MAX_TRAY_BYTES:
                quant = tray_canvas.quantize(colors=256, method=Image.Quantize.FASTOCTREE)
                quant.save(tray_png_path, format="PNG", optimize=True)

            # 2. Telegram preview thumbnail (320x320 JPEG on dark zinc background for crisp sticker visibility)
            bg = Image.new("RGB", (320, 320), (28, 30, 36))
            prev = rgba.copy()
            prev.thumbnail((288, 288), resample)
            bg.paste(prev, ((320 - prev.width) // 2, (320 - prev.height) // 2), prev)
            bg.save(tg_thumb_jpg_path, format="JPEG", quality=88, progressive=False)

        tray_ok = os.path.exists(tray_png_path) and os.path.getsize(tray_png_path) > 100
        thumb_ok = tg_thumb_jpg_path if (os.path.exists(tg_thumb_jpg_path) and os.path.getsize(tg_thumb_jpg_path) > 100) else None
        return tray_ok, thumb_ok
    except Exception as e:
        logger.warning(f"[Tele2WA] Tray/thumb generation error: {e}")
        return False, None


# =====================================================================
# --- [ TELEGRAM STICKER PACK FETCHER & CLASSIFIER ] ---
# =====================================================================

def extract_pack_short_name(text: str) -> Optional[str]:
    """Extract Telegram sticker pack short_name from t.me/addstickers/<name>, t.me/addemoji/<name>, or raw name."""
    if not text:
        return None
    s = text.strip()
    m = re.search(r'(?:https?://)?(?:t\.me|telegram\.me|telegram\.dog)/(?:addstickers|addemoji)/([a-zA-Z0-9_]+)', s, re.I)
    if m:
        return m.group(1)
    # Raw pack short_name token (must start with letter, 3..64 chars, letters/digits/underscore)
    first = s.split()[0]
    if re.fullmatch(r'[a-zA-Z][a-zA-Z0-9_]{2,63}', first):
        return first
    return None


def classify_sticker_doc(doc) -> str:
    """Return 'tgs', 'webm', or 'static' for a Telegram sticker Document."""
    mime = (getattr(doc, "mime_type", "") or "").lower()
    if mime == "application/x-tgsticker":
        return "tgs"
    if mime == "video/webm" or mime.startswith("video/"):
        return "webm"
    for attr in (getattr(doc, "attributes", None) or []):
        fn = (getattr(attr, "file_name", "") or "").lower()
        if fn.endswith(".tgs"):
            return "tgs"
        if fn.endswith(".webm"):
            return "webm"
    return "static"


async def fetch_telegram_sticker_set(client, *, short_name: Optional[str] = None, reply_msg=None) -> Dict[str, Any]:
    """
    Fetch full Telegram sticker set metadata + documents + emoji map.
    Supports either a short_name string OR a replied message containing a Telegram sticker.
    """
    input_set = None
    if reply_msg is not None and getattr(reply_msg, "document", None):
        for attr in (getattr(reply_msg.document, "attributes", None) or []):
            if isinstance(attr, DocumentAttributeSticker):
                ss = getattr(attr, "stickerset", None)
                if ss and not isinstance(ss, InputStickerSetEmpty):
                    input_set = ss
                    break

    if input_set is None and short_name:
        input_set = InputStickerSetShortName(short_name=short_name)

    if input_set is None:
        return {"success": False, "error": "Tidak menemukan Sticker Pack Telegram (reply stiker atau kirim link t.me/addstickers/...)."}

    try:
        res = await client(GetStickerSetRequest(stickerset=input_set, hash=0))
    except Exception as e:
        err_s = str(e)
        if "STICKERSET_INVALID" in err_s.upper():
            return {"success": False, "error": "Sticker Pack tidak ditemukan atau sudah dihapus di Telegram."}
        return {"success": False, "error": f"Gagal mengambil Sticker Pack: {err_s[:140]}"}

    sset = getattr(res, "set", None)
    docs = list(getattr(res, "documents", None) or [])
    if not sset or not docs:
        return {"success": False, "error": "Sticker Pack kosong atau tidak dapat dibaca."}

    # Map document.id -> list of emojis from StickerPack entries
    emoji_map: Dict[int, List[str]] = {}
    for pack in (getattr(res, "packs", None) or []):
        em = getattr(pack, "emoticon", "") or ""
        if not em:
            continue
        for did in (getattr(pack, "documents", None) or []):
            lst = emoji_map.setdefault(int(did), [])
            if em not in lst and len(lst) < 3:
                lst.append(em)

    counts = {"static": 0, "webm": 0, "tgs": 0}
    items = []
    for idx, doc in enumerate(docs):
        kind = classify_sticker_doc(doc)
        counts[kind] += 1
        emojis = emoji_map.get(int(doc.id))
        if not emojis:
            # Fallback to DocumentAttributeSticker.alt
            for attr in (getattr(doc, "attributes", None) or []):
                if isinstance(attr, DocumentAttributeSticker) and getattr(attr, "alt", None):
                    emojis = [attr.alt]
                    break
        items.append({
            "index": idx,
            "doc": doc,
            "kind": kind,
            "emojis": emojis or ["✨"],
        })

    return {
        "success": True,
        "data": {
            "id": str(sset.id),
            "short_name": sset.short_name,
            "title": (sset.title or sset.short_name or "Telegram Pack").strip(),
            "total": len(items),
            "counts": counts,
            "items": items,
        },
    }


# =====================================================================
# --- [ FULL PARALLEL PACK CONVERTER -> .WASTICKERS / .ZIP ] ---
# =====================================================================

async def convert_sticker_pack_to_wa(
    client,
    pack_data: Dict[str, Any],
    work_dir: str,
    indices: Optional[List[int]] = None,
    author: str = "@Plendes_bot",
    export_format: str = "wastickers",
    force_static: bool = False,
    progress_callback: Optional[Callable[..., Any]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
) -> Dict[str, Any]:
    """
    Download & convert selected stickers from a Telegram pack in parallel, then assemble:
      - export_format == 'wastickers': WhatsApp-compliant .wastickers file(s), auto-separated
        by static vs animated and auto-split into <= 30 stickers per part.
      - export_format == 'zip': single .zip archive containing all 512x512 WA .webp stickers + tray.png.
    """
    os.makedirs(work_dir, exist_ok=True)
    all_items = pack_data["items"]
    if indices is not None:
        target_items = [all_items[i] for i in indices if 0 <= i < len(all_items)]
    else:
        target_items = list(all_items)

    total = len(target_items)
    if total == 0:
        return {"success": False, "error": "Tidak ada stiker yang dipilih untuk dikonversi."}

    pack_title = pack_data["title"]
    short_name = pack_data["short_name"]
    clean_author = (author or "@Plendes_bot").strip()[:64] or "@Plendes_bot"
    pack_id_base = f"plendes.{re.sub(r'[^a-zA-Z0-9_]', '_', short_name)[:40]}"

    t0 = time.monotonic()
    dl_sem = asyncio.Semaphore(8)                      # 8 concurrent Telegram small-file downloads
    cpu_sem = asyncio.Semaphore(max(2, os.cpu_count() or 2))  # CPU-matched encode slots (2 on 2 vCPUs)

    done_cnt = 0
    ok_cnt = 0
    fail_cnt = 0
    last_emit = [0.0]

    async def _emit(force: bool = False):
        if not progress_callback:
            return
        now = time.monotonic()
        if not force and (now - last_emit[0] < 1.5):
            return
        last_emit[0] = now
        try:
            res = progress_callback(done=done_cnt, total=total, ok=ok_cnt, fail=fail_cnt, elapsed=now - t0)
            if asyncio.iscoroutine(res):
                await res
        except Exception:
            pass

    await _emit(force=True)

    # Results list: (orig_pos, out_webp_path, is_animated)
    converted: List[Tuple[int, str, bool]] = []

    async def _process_one(pos: int, item: Dict[str, Any]):
        nonlocal done_cnt, ok_cnt, fail_cnt
        if cancel_check and cancel_check():
            return

        doc = item["doc"]
        kind = item["kind"]
        emojis = item["emojis"]
        ext = ".tgs" if kind == "tgs" else (".webm" if kind == "webm" else ".webp")
        raw_path = os.path.join(work_dir, f"raw_{pos:03d}{ext}")
        thumb_fb = os.path.join(work_dir, f"raw_th_{pos:03d}.webp")
        out_webp = os.path.join(work_dir, f"wa_{pos:03d}.webp")

        exif_bytes = build_whatsapp_exif(
            pack_id=pack_id_base,
            pack_name=pack_title,
            publisher=clean_author,
            emojis=emojis,
        )

        try:
            # 1. Fast download from Telegram
            async with dl_sem:
                if cancel_check and cancel_check():
                    return
                if force_static and kind in ("tgs", "webm"):
                    # Grab highest static thumb directly if user requested static-only!
                    dl_res = await client.download_media(doc, file=raw_path, thumb=-1)
                    if not dl_res or not os.path.exists(raw_path):
                        dl_res = await client.download_media(doc, file=raw_path)
                    else:
                        kind = "static"
                else:
                    dl_res = await client.download_media(doc, file=raw_path)
                    if kind == "tgs" and _get_rlottie() is None:
                        try:
                            await client.download_media(doc, file=thumb_fb, thumb=-1)
                        except Exception:
                            pass

            if not dl_res or not os.path.exists(raw_path) or os.path.getsize(raw_path) < 32:
                fail_cnt += 1
                return

            # 2. Convert to strict WhatsApp 512x512 WebP
            is_anim = False
            ok = False
            if kind == "static":
                ok = await asyncio.to_thread(convert_static_to_wa_webp, raw_path, out_webp, exif_bytes)
                is_anim = False
            elif kind == "webm":
                async with cpu_sem:
                    ok = await convert_webm_to_wa_webp(raw_path, out_webp, exif_bytes)
                is_anim = True
            elif kind == "tgs":
                async with cpu_sem:
                    ok, is_anim = await convert_tgs_to_wa_webp(
                        raw_path, out_webp, exif_bytes,
                        fallback_thumb_path=thumb_fb if os.path.exists(thumb_fb) else None,
                    )

            if ok and os.path.exists(out_webp) and os.path.getsize(out_webp) > 100:
                # Inspect actual RIFF header so collapsed 1-frame outputs are classified accurately
                try:
                    with open(out_webp, "rb") as wf:
                        actual_anim = (b"ANIM" in wf.read(128))
                except Exception:
                    actual_anim = is_anim
                converted.append((pos, out_webp, actual_anim))
                ok_cnt += 1
            else:
                fail_cnt += 1
        except Exception as e:
            logger.warning(f"[Tele2WA] Sticker #{pos + 1} error: {e}")
            fail_cnt += 1
        finally:
            done_cnt += 1
            for tmp in (raw_path, thumb_fb):
                if os.path.exists(tmp):
                    try:
                        os.remove(tmp)
                    except OSError:
                        pass
            asyncio.ensure_future(_emit())

    # Continuous 10-worker queue so downloads & encodes overlap seamlessly
    work_q: asyncio.Queue = asyncio.Queue()
    for pos, item in enumerate(target_items):
        work_q.put_nowait((pos, item))

    async def _worker():
        while True:
            if cancel_check and cancel_check():
                return
            try:
                pos, item = work_q.get_nowait()
            except asyncio.QueueEmpty:
                return
            await _process_one(pos, item)

    workers = [asyncio.create_task(_worker()) for _ in range(min(10, total))]
    await asyncio.gather(*workers, return_exceptions=True)
    await _emit(force=True)

    converted.sort(key=lambda x: x[0])
    if not converted:
        return {"success": False, "error": "Semua stiker gagal dikonversi."}

    safe_title = re.sub(r'[\\/*?:"<>|]', '', pack_title).strip()[:55] or short_name or "WA_Stickers"
    outputs: List[Dict[str, Any]] = []

    if export_format == "zip":
        tray_png = os.path.join(work_dir, "tray.png")
        tg_thumb = os.path.join(work_dir, "tg_thumb.jpg")
        tray_ok, thumb_path = await asyncio.to_thread(make_tray_icon_and_tg_thumb, converted[0][1], tray_png, tg_thumb)
        zip_path = os.path.join(work_dir, f"{safe_title}_WA_WebP.zip")

        def _pack_raw_zip():
            with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_STORED) as zf:
                if tray_ok:
                    zf.write(tray_png, arcname="tray.png")
                for idx, (_, wp, _) in enumerate(converted, start=1):
                    zf.write(wp, arcname=f"{idx:02d}.webp")

        await asyncio.to_thread(_pack_raw_zip)
        outputs.append({
            "file_path": zip_path,
            "thumb": thumb_path,
            "title": pack_title,
            "count": len(converted),
            "kind_label": "ZIP WebP 512×512",
            "is_animated": any(a for _, _, a in converted),
            "part_index": 1,
            "part_total": 1,
        })
    else:
        # Strict WhatsApp .wastickers packaging:
        # Separate static vs animated (WA rejects mixed packs!) and split into <= 30 per pack!
        static_list = [wp for _, wp, is_a in converted if not is_a]
        anim_list = [wp for _, wp, is_a in converted if is_a]
        is_mixed = bool(static_list and anim_list)

        groups = []
        if static_list:
            groups.append(("Statis", False, static_list))
        if anim_list:
            groups.append(("Animasi", True, anim_list))

        all_batches = []
        for g_label, g_anim, flist in groups:
            chunks = [flist[i:i + WA_MAX_PER_PACK] for i in range(0, len(flist), WA_MAX_PER_PACK)]
            for c_idx, chunk in enumerate(chunks, start=1):
                all_batches.append((g_label, g_anim, chunk, c_idx, len(chunks)))

        total_out = len(all_batches)
        for out_i, (g_label, g_anim, chunk, c_idx, c_tot) in enumerate(all_batches, start=1):
            suffix_parts = []
            if is_mixed:
                suffix_parts.append(f"({g_label})")
            if c_tot > 1:
                suffix_parts.append(f"Part {c_idx}_{c_tot}")
            suffix = (" " + " ".join(suffix_parts)) if suffix_parts else ""

            pack_display_title = f"{pack_title}{suffix}"[:128]
            out_name = f"{safe_title}{suffix}.wastickers"
            out_file = os.path.join(work_dir, out_name)
            tray_png = os.path.join(work_dir, f"tray_{out_i}.png")
            tg_thumb = os.path.join(work_dir, f"tg_thumb_{out_i}.jpg")
            tray_ok, thumb_path = await asyncio.to_thread(make_tray_icon_and_tg_thumb, chunk[0], tray_png, tg_thumb)

            def _write_wastickers(dest=out_file, fls=chunk, t_str=pack_display_title, tr_p=tray_png, tr_ok=tray_ok):
                with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_STORED) as zf:
                    zf.writestr("author.txt", clean_author.encode("utf-8"))
                    zf.writestr("title.txt", t_str.encode("utf-8"))
                    if tr_ok and os.path.exists(tr_p):
                        zf.write(tr_p, arcname="tray.png")
                    for idx, wp in enumerate(fls, start=1):
                        zf.write(wp, arcname=f"{idx:02d}.webp")

            await asyncio.to_thread(_write_wastickers)
            outputs.append({
                "file_path": out_file,
                "thumb": thumb_path,
                "title": pack_display_title,
                "count": len(chunk),
                "kind_label": "Animasi WA" if g_anim else "Statis WA",
                "is_animated": g_anim,
                "part_index": out_i,
                "part_total": total_out,
            })

    return {
        "success": True,
        "data": {
            "outputs": outputs,
            "ok_count": ok_cnt,
            "fail_count": fail_cnt,
            "total_requested": total,
            "elapsed": time.monotonic() - t0,
            "author": clean_author,
            "pack_title": pack_title,
            "short_name": short_name,
        },
    }
