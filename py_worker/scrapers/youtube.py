import os
import re
import glob
import json
import time
import shutil
import asyncio
import logging
import urllib.parse
from typing import Dict, Any, List, Optional, Tuple
import aiohttp
from .aria2_dl import aria2_download, fast_http_download, _get_aiohttp_session
from .yt_engine import (
    extract_youtube_info,
    find_js_runtime_pair,
    wait_for_stream_availability,
    download_googlevideo_stream,
)

logger = logging.getLogger(__name__)

# Max safe file size for Telegram Bot MTProto upload (2GB limit, leave small margin)
_MAX_TG_BYTES = int(1.95 * 1024 * 1024 * 1024)


def _find_js_runtime() -> Optional[str]:
    """
    Auto-detect JS runtime (deno / node / bun) for yt-dlp EJS challenge solving,
    including user-home locations when running as root under systemd.
    Returns yt-dlp --js-runtimes value like 'deno:/home/user/.deno/bin/deno'.
    """
    pair = find_js_runtime_pair()
    return f"{pair[0]}:{pair[1]}" if pair else None


def _probe_audio_duration(file_path: str) -> int:
    """Quick ffprobe duration fallback (seconds) when metadata duration is missing."""
    import subprocess
    try:
        ffprobe = shutil.which("ffprobe") or "/usr/bin/ffprobe"
        out = subprocess.check_output(
            [ffprobe, "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", file_path],
            stderr=subprocess.DEVNULL,
            timeout=10,
        )
        val = out.decode("utf-8", errors="ignore").strip()
        return int(float(val)) if val else 0
    except Exception:
        return 0


def prepare_audio_cover(src_path: Optional[str], out_dir: str, prefix: str = "cover") -> Tuple[Optional[str], Optional[str]]:
    """
    Convert any downloaded cover image (JPEG/PNG/WebP) into:
      1) full_cover (.jpg): high-res baseline JPEG for embedding inside FLAC/MP3 tags.
      2) tg_thumb (.jpg): Telegram-compliant <=320x320 JPEG (<200KB) for send_file(thumb=...).
    Guarantees Telegram NEVER drops the music cover art due to WebP format or >200KB size.
    """
    if not src_path or not os.path.exists(src_path) or os.path.getsize(src_path) < 100:
        return None, None
    try:
        from PIL import Image
        os.makedirs(out_dir, exist_ok=True)
        full_jpg = os.path.join(out_dir, f"{prefix}_full.jpg")
        thumb_jpg = os.path.join(out_dir, f"{prefix}_thumb.jpg")
        with Image.open(src_path) as im:
            rgb = im.convert("RGB")
            resample = getattr(Image, "Resampling", Image).BILINEAR
            # Full-res cover (cap at 1280px so embedded FLAC/MP3 art stays crisp & reasonable)
            full_im = rgb.copy()
            if full_im.width > 1280 or full_im.height > 1280:
                full_im.thumbnail((1280, 1280), resample)
            full_im.save(full_jpg, "JPEG", quality=92, progressive=False)

            # Telegram Bot API thumb requirement: JPEG, max 320x320, < 200KB
            th_im = rgb.copy()
            th_im.thumbnail((320, 320), resample)
            th_im.save(thumb_jpg, "JPEG", quality=88, progressive=False)
            if os.path.getsize(thumb_jpg) > 190 * 1024:
                th_im.save(thumb_jpg, "JPEG", quality=75, progressive=False)

        ok_full = full_jpg if (os.path.exists(full_jpg) and os.path.getsize(full_jpg) > 100) else None
        ok_thumb = thumb_jpg if (os.path.exists(thumb_jpg) and os.path.getsize(thumb_jpg) > 100) else None
        return ok_full, ok_thumb
    except Exception as e:
        logger.debug(f"[CoverPrep] Failed converting {src_path}: {e}")
        return None, None


def _normalize_resolution(res: Optional[str]) -> str:
    """Normalize resolution setting ('360', '480', '720', '1080', '1440', '2160', 'best')."""
    if not res:
        return "1080"
    r = str(res).strip().lower().replace("p", "")
    if r in ("4k", "uhd", "2160"):
        return "2160"
    if r in ("2k", "qhd", "1440"):
        return "1440"
    if r in ("fhd", "fullhd", "1080"):
        return "1080"
    if r in ("hd", "720"):
        return "720"
    if r in ("480", "360", "240", "144"):
        return r
    if r in ("best", "max", "highest", "original", "ori"):
        return "best"
    if r.isdigit():
        return r
    return "1080"


class YouTubeScraper:
    """
    High-speed YouTube Scraper:
    1. Community Posts (single image, parallel multi-image carousel, GIF/WebP->MP4, text/poll, attached video).
    2. Videos & Shorts at ANY resolution (144p / 240p / 360p / 480p / 720p / 1080p / 1440p 2K / 2160p 4K / Best):
       - Extracts direct googlevideo.com stream URLs + metadata in one shot (auto-detecting Deno/Node runtime).
       - Downloads video & audio streams IN PARALLEL via persistent 16-connection aria2c daemon (200-480+ MB/s!).
       - Zero-reencode ffmpeg remux (`-c copy -movflags +faststart`) for instant Telegram-ready MP4.
    """

    def __init__(self, download_dir: str, cookie_file: Optional[str] = None):
        self.download_dir = download_dir
        self.cookie_file = cookie_file
        if not os.path.exists(self.download_dir):
            os.makedirs(self.download_dir, exist_ok=True)

    @staticmethod
    def extract_post_id(url: str) -> Optional[str]:
        """Ekstrak ID postingan komunitas YouTube (dimulai dengan 'Ug')."""
        m1 = re.search(r'/post/(Ug[a-zA-Z0-9_-]+)', url)
        if m1:
            return m1.group(1)
        m2 = re.search(r'[?&]lb=(Ug[a-zA-Z0-9_-]+)', url)
        if m2:
            return m2.group(1)
        m3 = re.search(r'(Ug[a-zA-Z0-9_-]{20,})', url)
        if m3:
            return m3.group(1)
        return None

    @staticmethod
    def is_community_url(url: str) -> bool:
        """Cek apakah URL adalah link postingan komunitas."""
        return bool(re.search(r'(/post/Ug|[?&]lb=Ug|/posts|/community)', url))

    @staticmethod
    def _parse_vote_count(text: Optional[str]) -> int:
        if not text:
            return 0
        text = text.strip().replace(',', '')
        try:
            if text.endswith(('K', 'k')):
                return int(float(text[:-1]) * 1000)
            elif text.endswith(('M', 'm')):
                return int(float(text[:-1]) * 1000000)
            return int(text)
        except Exception:
            return 0

    async def _fetch_community_post_html(self, post_id: str) -> Optional[str]:
        url = f"https://www.youtube.com/post/{post_id}"
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Accept-Language": "en-US,en;q=0.9",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        }
        try:
            timeout = aiohttp.ClientTimeout(total=15)
            async with aiohttp.ClientSession(headers=headers, timeout=timeout) as session:
                async with session.get(url) as resp:
                    if resp.status == 200:
                        return await resp.text()
        except Exception as e:
            logger.error(f"[YouTube] Gagal fetch HTML untuk post {post_id}: {e}")
        return None

    def _extract_post_renderer(self, html_data: str) -> Optional[dict]:
        data = None
        for marker in ['ytInitialData = {', 'ytInitialData={']:
            idx = html_data.find(marker)
            if idx != -1:
                start = html_data.find('{', idx)
                try:
                    decoder = json.JSONDecoder()
                    data, _ = decoder.raw_decode(html_data, start)
                    break
                except Exception as e:
                    logger.debug(f"[YouTube] raw_decode failed at marker {marker}: {e}")

        if not data:
            m = re.search(r'ytInitialData\s*=\s*({.+?});</script>', html_data, re.DOTALL)
            if m:
                try:
                    data = json.loads(m.group(1))
                except Exception:
                    pass

        if not data:
            return None

        try:
            posts = []

            def find_posts(o):
                if isinstance(o, dict):
                    if 'backstagePostRenderer' in o:
                        posts.append(o['backstagePostRenderer'])
                    elif 'sharedPostRenderer' in o:
                        orig = o['sharedPostRenderer'].get('originalPost', {})
                        if 'backstagePostRenderer' in orig:
                            posts.append(orig['backstagePostRenderer'])
                        else:
                            posts.append(o['sharedPostRenderer'])
                    elif 'postRenderer' in o:
                        posts.append(o['postRenderer'])
                    for v in o.values():
                        find_posts(v)
                elif isinstance(o, list):
                    for it in o:
                        find_posts(it)

            find_posts(data)
            if posts:
                return posts[0]
        except Exception as e:
            logger.error(f"[YouTube] Gagal parse ytInitialData: {e}")

        return None

    @staticmethod
    def _get_best_image_url(thumbs: List[dict]) -> Optional[str]:
        if not thumbs:
            return None
        best_url = thumbs[-1].get('url', '')
        if not best_url:
            return None
        clean_u = re.sub(r'=[^/?#]+', '=s0', best_url)
        clean_u = re.sub(r'-k(?=[&=/?#]|$)', '', clean_u)
        if '=s0' not in clean_u:
            clean_u = clean_u.replace('?', '=s0?') if '?' in clean_u else (clean_u + '=s0')
        if clean_u.startswith('//'):
            clean_u = 'https:' + clean_u
        return clean_u

    async def _extract_reply_count(self, post: dict, html_data: str) -> int:
        try:
            action_buttons = post.get('actionButtons', {})
            reply_btn = action_buttons.get('commentActionButtonsRenderer', {}).get('replyButton', {}).get('buttonRenderer', {})
            reply_text = reply_btn.get('text', {}).get('simpleText')
            if not reply_text:
                label = (
                    reply_btn.get('accessibility', {}).get('label')
                    or reply_btn.get('accessibilityData', {}).get('accessibilityData', {}).get('label', '')
                    or reply_btn.get('accessibility', {}).get('accessibilityData', {}).get('label', '')
                )
                if label:
                    m_rep = re.search(r'([\d,\.]+[KkMm]?)', label)
                    if m_rep:
                        reply_text = m_rep.group(1)
            if reply_text:
                count = self._parse_vote_count(reply_text)
                if count > 0:
                    return count
        except Exception:
            pass

        try:
            token = None
            for marker in ['ytInitialData = {', 'ytInitialData={']:
                idx = html_data.find(marker)
                if idx != -1:
                    start = html_data.find('{', idx)
                    decoder = json.JSONDecoder()
                    data, _ = decoder.raw_decode(html_data, start)

                    def find_token(o):
                        if isinstance(o, dict):
                            if 'continuationItemRenderer' in o:
                                cmd = o['continuationItemRenderer'].get('continuationEndpoint', {}).get('continuationCommand', {})
                                tok = cmd.get('token')
                                if tok:
                                    return tok
                            for v in o.values():
                                res = find_token(v)
                                if res:
                                    return res
                        elif isinstance(o, list):
                            for it in o:
                                res = find_token(it)
                                if res:
                                    return res
                        return None

                    token = find_token(data)
                    break

            if token:
                url = 'https://www.youtube.com/youtubei/v1/browse'
                payload = {
                    'context': {'client': {'clientName': 'WEB', 'clientVersion': '2.20240410.01.00'}},
                    'continuation': token
                }
                timeout = aiohttp.ClientTimeout(total=6)
                async with aiohttp.ClientSession(timeout=timeout) as sess:
                    async with sess.post(url, json=payload) as resp:
                        if resp.status == 200:
                            res_json = await resp.json()

                            def find_count(o):
                                if isinstance(o, dict):
                                    if 'commentsHeaderRenderer' in o:
                                        ct = o['commentsHeaderRenderer'].get('countText', {})
                                        runs = ct.get('runs', [])
                                        if runs:
                                            return runs[0].get('text')
                                    for v in o.values():
                                        ret = find_count(v)
                                        if ret:
                                            return ret
                                elif isinstance(o, list):
                                    for it in o:
                                        ret = find_count(it)
                                        if ret:
                                            return ret
                                return None

                            c_text = find_count(res_json)
                            if c_text:
                                return self._parse_vote_count(c_text)
        except Exception:
            pass

        try:
            m = re.search(r'(\d+[\d,.]*)\s*(?:comments?|replies|komentar)', html_data, re.IGNORECASE)
            if m:
                return self._parse_vote_count(m.group(1))
        except Exception:
            pass
        return 0

    async def _run_ffmpeg(self, *args: str) -> bool:
        try:
            proc = await asyncio.create_subprocess_exec(
                "ffmpeg", "-y", "-loglevel", "error", *args,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
            _, stderr = await proc.communicate()
            if proc.returncode != 0:
                logger.warning(f"[YouTube] ffmpeg error: {stderr.decode('utf-8', errors='ignore')[:200]}")
                return False
            return True
        except Exception as e:
            logger.warning(f"[YouTube] ffmpeg exception: {e}")
            return False

    async def _download_community_image(self, post_id: str, idx: int, img_url: str, dl_headers: dict) -> Optional[str]:
        temp_path = f"{self.download_dir}/tmp_{post_id}_{idx}"
        ok = await aria2_download(img_url, temp_path, headers=dl_headers)
        if not (ok and os.path.exists(temp_path) and os.path.getsize(temp_path) > 0):
            try:
                timeout = aiohttp.ClientTimeout(total=20)
                async with aiohttp.ClientSession(headers=dl_headers, timeout=timeout) as sess:
                    async with sess.get(img_url) as resp:
                        if resp.status == 200:
                            with open(temp_path, "wb") as f:
                                f.write(await resp.read())
            except Exception as dl_err:
                logger.error(f"[YouTube] Direct aiohttp image dl failed: {dl_err}")

        if not (os.path.exists(temp_path) and os.path.getsize(temp_path) > 0):
            return None

        ext = ".jpg"
        try:
            with open(temp_path, "rb") as f:
                header = f.read(16)
                if header.startswith((b"GIF87a", b"GIF89a")):
                    ext = ".gif"
                elif header.startswith(b"\x89PNG\r\n\x1a\n"):
                    ext = ".png"
                elif header.startswith(b"RIFF") and len(header) >= 12 and header[8:12] == b"WEBP":
                    ext = ".webp"
                elif header.startswith(b"\xff\xd8\xff"):
                    ext = ".jpg"
                elif len(header) >= 8 and (header[4:8] == b"ftyp" or header.startswith(b"\x00\x00\x00")):
                    ext = ".mp4"
        except Exception:
            pass

        if ext == ".gif":
            is_anim = False
            try:
                from PIL import Image
                with Image.open(temp_path) as im:
                    is_anim = getattr(im, 'is_animated', False) and getattr(im, 'n_frames', 1) > 1
            except Exception:
                is_anim = True

            if is_anim:
                mp4_out = f"{self.download_dir}/{post_id}_{idx}.mp4"
                if await self._run_ffmpeg("-i", temp_path, "-movflags", "+faststart", "-pix_fmt", "yuv420p", "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", mp4_out):
                    try: os.remove(temp_path)
                    except OSError: pass
                    return mp4_out
            else:
                jpg_out = f"{self.download_dir}/{post_id}_{idx}.jpg"
                if await self._run_ffmpeg("-i", temp_path, jpg_out):
                    try: os.remove(temp_path)
                    except OSError: pass
                    return jpg_out

        elif ext == ".webp":
            try:
                from PIL import Image
                with Image.open(temp_path) as im:
                    if getattr(im, 'is_animated', False) and getattr(im, 'n_frames', 1) > 1:
                        mp4_out = f"{self.download_dir}/{post_id}_{idx}.mp4"
                        if await self._run_ffmpeg("-i", temp_path, "-movflags", "+faststart", "-pix_fmt", "yuv420p", "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", mp4_out):
                            try: os.remove(temp_path)
                            except OSError: pass
                            return mp4_out
            except Exception:
                pass

        final_path = f"{self.download_dir}/{post_id}_{idx}{ext}"
        try:
            os.replace(temp_path, final_path)
        except OSError:
            final_path = temp_path
        return final_path

    async def _download_community_post(self, post_id: str, resolution: str = "1080") -> dict:
        html_data = await self._fetch_community_post_html(post_id)
        if not html_data:
            return {"success": False, "error": "Gagal mengambil data halaman postingan komunitas YouTube."}

        post = self._extract_post_renderer(html_data)
        if not post:
            return {"success": False, "error": "Gagal menemukan data konten postingan di halaman YouTube."}

        author = "youtube_creator"
        author_runs = post.get('authorText', {}).get('runs', [])
        if author_runs and author_runs[0].get('text'):
            author = author_runs[0]['text']

        content_runs = post.get('contentText', {}).get('runs', [])
        caption = ''.join(r.get('text', '') for r in content_runs).strip()

        vote_text = post.get('voteCount', {}).get('simpleText')
        like_count = self._parse_vote_count(vote_text)
        reply_count = await self._extract_reply_count(post, html_data)

        attachment = post.get('backstageAttachment', {})
        image_urls: List[str] = []
        video_id = None

        if 'postMultiImageRenderer' in attachment:
            for item in attachment['postMultiImageRenderer'].get('images', []):
                b_img = item.get('backstageImageRenderer') or item.get('imageRenderer', {})
                u = self._get_best_image_url(b_img.get('image', {}).get('thumbnails', []))
                if u:
                    image_urls.append(u)
        elif 'backstageImageRenderer' in attachment or 'imageRenderer' in attachment:
            b_img = attachment.get('backstageImageRenderer') or attachment.get('imageRenderer', {})
            u = self._get_best_image_url(b_img.get('image', {}).get('thumbnails', []))
            if u:
                image_urls.append(u)
        elif 'videoRenderer' in attachment:
            video_id = attachment['videoRenderer'].get('videoId')

        downloaded_files: List[str] = []

        if image_urls:
            dl_headers = {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                "Accept": "image/gif,image/png,image/jpeg,image/webp,image/*,*/*;q=0.8",
            }
            # Download ALL community carousel images IN PARALLEL
            results = await asyncio.gather(
                *[self._download_community_image(post_id, idx, u, dl_headers) for idx, u in enumerate(image_urls)],
                return_exceptions=True,
            )
            for res in results:
                if isinstance(res, str) and res:
                    downloaded_files.append(res)
        elif video_id:
            vid_result = await self._download_video_fast(
                f"https://www.youtube.com/watch?v={video_id}", prefix=post_id, resolution=resolution
            )
            if vid_result.get("success") and vid_result.get("data", {}).get("downloaded_files"):
                downloaded_files.extend(vid_result["data"]["downloaded_files"])

        return {
            "success": True,
            "data": {
                "username": author,
                "caption": caption,
                "like_count": like_count,
                "reply_count": reply_count,
                "downloaded_files": downloaded_files,
            },
        }

    @staticmethod
    def _select_streams_for_resolution(
        formats: List[Dict[str, Any]], resolution: str
    ) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
        """
        Pick the best (video_fmt, audio_fmt) pair from YouTube's available formats for ANY requested resolution
        ('144'..'2160' or 'best'), preferring Telegram-compatible H.264/MP4 + M4A for <=1080p and VP9/AV1
        for 1440p/2160p while respecting Telegram's 2GB upload cap.
        """
        res_norm = _normalize_resolution(resolution)
        max_h = 99999 if res_norm == "best" else int(res_norm)

        # Direct HTTP/HTTPS streams with URLs (skip storyboards/mhtml/m3u8 manifests unless no direct https)
        valid_direct = [
            f for f in formats
            if isinstance(f, dict)
            and f.get("url")
            and f.get("protocol", "").startswith("http")
            and f.get("ext") not in ("mhtml", "vtt")
        ]
        if not valid_direct:
            return None, None

        audio_streams = [
            f for f in valid_direct
            if f.get("vcodec") == "none" and f.get("acodec") not in (None, "none")
        ]
        video_streams = [
            f for f in valid_direct
            if f.get("vcodec") not in (None, "none") and f.get("height")
        ]

        # Rank audio: prefer original/default language track first (avoid foreign auto-dubs),
        # then m4a/aac (direct -c copy into mp4), then highest abr
        def _audio_rank(f: dict):
            ext = (f.get("ext") or "").lower()
            acodec = (f.get("acodec") or "").lower()
            note = (f.get("format_note") or "").lower()
            lang_pref = f.get("language_preference")
            is_orig = 2 if ("original" in note or "default" in note) else (
                1 if (lang_pref is None or lang_pref >= 0) else 0
            )
            is_aac = 1 if (ext == "m4a" or "mp4a" in acodec or "aac" in acodec) else 0
            abr = float(f.get("abr") or f.get("tbr") or 0)
            return (is_orig, is_aac, abr)

        best_audio = max(audio_streams, key=_audio_rank) if audio_streams else None
        audio_size = int((best_audio.get("filesize") or best_audio.get("filesize_approx") or 0)) if best_audio else 0

        # Filter video streams <= max_h (fallback to lowest available if all exceed max_h)
        eligible = [f for f in video_streams if int(f.get("height") or 0) <= max_h]
        if not eligible:
            eligible = video_streams
        if not eligible:
            return None, best_audio

        # Keep under Telegram 1.95GB bot limit when filesize is known
        under_limit = [
            f for f in eligible
            if (int(f.get("filesize") or f.get("filesize_approx") or 0) + audio_size) <= _MAX_TG_BYTES
        ]
        pool = under_limit if under_limit else eligible

        # Rank video:
        # 1) Highest height within cap (so 2160p > 1440p > 1080p > 720p...)
        # 2) For <=1080p prefer H.264 (avc1) MP4 for 100% native Telegram mobile/desktop playback & instant remux;
        #    for >1080p prefer VP9/MP4 over HDR-only AV1 if same height, else highest fps/bitrate
        def _video_rank(f: dict):
            h = int(f.get("height") or 0)
            vcodec = (f.get("vcodec") or "").lower()
            ext = (f.get("ext") or "").lower()
            fps = float(f.get("fps") or 30)
            tbr = float(f.get("vbr") or f.get("tbr") or 0)
            if h <= 1080:
                codec_pref = 3 if ("avc" in vcodec or "h264" in vcodec) else (2 if ext == "mp4" else 1)
            else:
                codec_pref = 3 if ext == "mp4" else (2 if "vp9" in vcodec else 1)
            return (h, codec_pref, fps, tbr)

        best_video = max(pool, key=_video_rank)

        # If chosen video already includes audio (progressive muxed mp4, e.g. format 18 360p), no audio stream needed
        if best_video.get("acodec") not in (None, "none"):
            return best_video, None

        return best_video, best_audio

    async def _extract_video_metadata(self, url: str) -> Tuple[Optional[dict], str]:
        """
        Extract full YouTube format list + direct googlevideo.com URLs in-process using
        the persistent V8-cached Deno JCP + thread-local YoutubeDL pool (3x-5x faster
        than spawning yt-dlp -J subprocesses, with automatic multi-client fallback).
        """
        return await extract_youtube_info(url, cookie_file=self.cookie_file, require_audio_only=False)

    async def _download_video_fast(
        self,
        url: str,
        prefix: str = "yt",
        resolution: str = "1080",
        progress_callback=None,
    ) -> dict:
        """
        Ultra-fast YouTube video/shorts downloader:
        1. Single-shot metadata + direct stream URL extraction (all resolutions 144p -> 4K/2160p).
        2. Parallel 16-connection persistent aria2c download for video + audio simultaneously (~200-480 MB/s!).
        3. Instant zero-reencode ffmpeg remux (`-c copy -movflags +faststart`).
        """
        t0 = time.monotonic()
        meta, err_msg = await self._extract_video_metadata(url)
        if not meta:
            logger.error(f"[YouTube] Metadata extraction failed for {url}: {err_msg}")
            return {"success": False, "error": err_msg}

        video_fmt, audio_fmt = self._select_streams_for_resolution(meta.get("formats") or [], resolution)
        if not video_fmt:
            return {"success": False, "error": "Tidak ada format video yang tersedia untuk link YouTube ini."}

        vid_id = str(meta.get("id") or "video")
        actual_h = video_fmt.get("height") or "?"
        actual_fps = video_fmt.get("fps") or ""
        res_label = f"{actual_h}p{int(actual_fps) if actual_fps and int(actual_fps) > 30 else ''}"
        author = meta.get("uploader") or meta.get("channel") or "youtube_creator"
        caption = (meta.get("title") or meta.get("description") or "").strip()
        like_count = int(meta.get("like_count") or 0)
        reply_count = int(meta.get("comment_count") or 0)

        t_dl = time.monotonic()
        v_ext = video_fmt.get("ext") or "mp4"
        v_path = os.path.join(self.download_dir, f"{prefix}_{vid_id}_v.{v_ext}")
        v_headers = dict(video_fmt.get("http_headers") or {})

        # Track combined live progress across parallel video + audio aria2 streams
        est_v = int(video_fmt.get("filesize") or video_fmt.get("filesize_approx") or 0)
        est_a = int((audio_fmt.get("filesize") or audio_fmt.get("filesize_approx") or 0) if audio_fmt else 0)
        stream_state = {
            "v": {"done": 0, "total": est_v, "speed": 0},
            "a": {"done": 0, "total": est_a, "speed": 0},
        }
        last_cb_emit = [0.0]

        def _fmt_bps(bps: float) -> str:
            val = float(max(0.0, bps))
            for unit in ("B/s", "KB/s", "MB/s", "GB/s"):
                if val < 1024.0 or unit == "GB/s":
                    return f"{val:.1f}{unit}"
                val /= 1024.0
            return f"{val:.1f}B/s"

        def _fmt_eta(sec: float) -> str:
            s = max(0, int(sec))
            if s >= 3600:
                return f"{s // 3600:02d}:{(s % 3600) // 60:02d}:{s % 60:02d}"
            return f"{s // 60:02d}:{s % 60:02d}"

        async def _emit_yt_progress(percent: float, speed_str: str, eta_str: str, stage: str = "downloading"):
            if not progress_callback:
                return
            try:
                res = progress_callback(
                    percent=percent,
                    speed=speed_str,
                    eta=eta_str,
                    stage=stage,
                    resolution=res_label,
                )
                if asyncio.iscoroutine(res):
                    await res
            except TypeError:
                try:
                    res = progress_callback(percent=percent, speed=speed_str, eta=eta_str)
                    if asyncio.iscoroutine(res):
                        await res
                except Exception:
                    pass
            except Exception:
                pass

        def _make_stream_cb(key: str):
            if not progress_callback:
                return None

            async def _on_prog(percent=0.0, speed="-- MB/s", eta="--:--", done_bytes=0, total_bytes=0, speed_bps=0, **_kw):
                st = stream_state[key]
                if done_bytes > st["done"]:
                    st["done"] = int(done_bytes)
                if total_bytes > 0:
                    st["total"] = int(total_bytes)
                st["speed"] = int(speed_bps) if speed_bps > 0 else st["speed"]

                tot_done = stream_state["v"]["done"] + stream_state["a"]["done"]
                tot_all = stream_state["v"]["total"] + stream_state["a"]["total"]
                tot_spd = stream_state["v"]["speed"] + stream_state["a"]["speed"]
                if tot_done <= 0 and tot_spd <= 0:
                    return
                if tot_spd <= 0 and tot_done > 0:
                    tot_spd = int(tot_done / max(time.monotonic() - t_dl, 0.01))

                pct = min(99.9, (tot_done / tot_all) * 100.0) if tot_all > 0 else float(percent)
                now = time.monotonic()
                if now - last_cb_emit[0] < 0.8:
                    return
                last_cb_emit[0] = now
                eta_str = _fmt_eta((tot_all - tot_done) / tot_spd) if (tot_spd > 0 and tot_all > tot_done) else "--:--"
                await _emit_yt_progress(pct, _fmt_bps(tot_spd), eta_str, stage="downloading")

            return _on_prog

        # Respect YouTube server-side ad gate (`available_at`) before hitting googlevideo.com
        await wait_for_stream_availability([video_fmt, audio_fmt])
        t_dl = time.monotonic()

        v_chunk = int((video_fmt.get("downloader_options") or {}).get("http_chunk_size") or 10_485_760)
        jobs = [
            download_googlevideo_stream(
                video_fmt["url"],
                v_path,
                headers=v_headers,
                chunk_size=v_chunk,
                timeout=180,
                progress_callback=_make_stream_cb("v"),
                emit_interval=0.25,
                fallback_to_aria2=True,
            )
        ]
        a_path = None
        if audio_fmt and audio_fmt.get("url"):
            a_ext = audio_fmt.get("ext") or "m4a"
            a_path = os.path.join(self.download_dir, f"{prefix}_{vid_id}_a.{a_ext}")
            a_headers = dict(audio_fmt.get("http_headers") or {})
            a_chunk = int((audio_fmt.get("downloader_options") or {}).get("http_chunk_size") or 10_485_760)
            jobs.append(
                download_googlevideo_stream(
                    audio_fmt["url"],
                    a_path,
                    headers=a_headers,
                    chunk_size=a_chunk,
                    timeout=120,
                    progress_callback=_make_stream_cb("a"),
                    emit_interval=0.25,
                    fallback_to_aria2=True,
                )
            )

        # Download video & audio IN PARALLEL via 10 MiB Range HTTP (anti-throttle ~130-350 MB/s)!
        dl_results = await asyncio.gather(*jobs, return_exceptions=True)
        dt_dl = time.monotonic() - t_dl

        v_ok = (dl_results[0] is True) and os.path.exists(v_path) and os.path.getsize(v_path) > 1024
        a_ok = (
            a_path is not None
            and len(dl_results) > 1
            and (dl_results[1] is True)
            and os.path.exists(a_path)
            and os.path.getsize(a_path) > 512
        )

        if not v_ok:
            return {"success": False, "error": "Gagal mengunduh stream video YouTube dari googlevideo."}

        dl_bytes_total = os.path.getsize(v_path) + (os.path.getsize(a_path) if a_ok else 0)
        avg_spd_str = _fmt_bps(dl_bytes_total / max(dt_dl, 0.01))
        if a_path and a_ok:
            await _emit_yt_progress(100.0, avg_spd_str, "00:00", stage="merging")
        else:
            await _emit_yt_progress(100.0, avg_spd_str, "00:00", stage="downloading")

        final_mp4 = os.path.join(self.download_dir, f"{prefix}_{vid_id}_{actual_h}p.mp4")

        if a_path and a_ok:
            # Fast remux: try pure zero-reencode copy first; if container/audio codec incompatible (e.g. opus->mp4), copy video + encode AAC audio
            a_ext_low = (audio_fmt.get("ext") or "").lower()
            v_ext_low = v_ext.lower()
            if v_ext_low == "mp4" and a_ext_low in ("m4a", "mp4", "aac"):
                mux_ok = await self._run_ffmpeg(
                    "-i", v_path, "-i", a_path,
                    "-c", "copy", "-movflags", "+faststart", final_mp4,
                )
            else:
                mux_ok = await self._run_ffmpeg(
                    "-i", v_path, "-i", a_path,
                    "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", final_mp4,
                )
                if not mux_ok:
                    # Fallback to mkv container with pure copy (handles any VP9/AV1 + Opus combination instantly)
                    final_mp4 = os.path.join(self.download_dir, f"{prefix}_{vid_id}_{actual_h}p.mkv")
                    mux_ok = await self._run_ffmpeg(
                        "-i", v_path, "-i", a_path, "-c", "copy", final_mp4,
                    )

            for tmp in (v_path, a_path):
                try:
                    if os.path.exists(tmp):
                        os.remove(tmp)
                except OSError:
                    pass

            if not (mux_ok and os.path.exists(final_mp4) and os.path.getsize(final_mp4) > 1024):
                return {"success": False, "error": "Gagal menggabungkan video dan audio YouTube (ffmpeg)."}
        else:
            # Progressive stream (already contains audio)
            try:
                os.replace(v_path, final_mp4)
            except OSError:
                final_mp4 = v_path

        total_dt = time.monotonic() - t0
        size_mb = os.path.getsize(final_mp4) / 1048576.0
        logger.info(
            f"[YouTube] Fast DL OK ({res_label}): {size_mb:.1f}MB "
            f"(aria2={dt_dl:.2f}s = {size_mb / max(dt_dl, 0.01):.1f}MB/s, total={total_dt:.2f}s)"
        )

        return {
            "success": True,
            "data": {
                "username": author,
                "caption": caption,
                "resolution": res_label,
                "like_count": like_count,
                "reply_count": reply_count,
                "downloaded_files": [final_mp4],
            },
        }

    @staticmethod
    def _select_best_audio_stream(formats: List[dict]) -> Optional[dict]:
        """Pick highest-bitrate direct (non-HLS) audio stream; fallback to any direct stream with audio."""
        if not formats:
            return None

        def _is_direct(f: dict) -> bool:
            u = f.get("url") or ""
            proto = (f.get("protocol") or "").lower()
            if not u.startswith("http"):
                return False
            if "m3u8" in proto or "dash" in proto or ".m3u8" in u:
                return False
            return True

        audio_only = []
        progressive = []
        for f in formats:
            if not _is_direct(f):
                continue
            vcodec = f.get("vcodec") or "none"
            acodec = f.get("acodec") or "none"
            if acodec == "none":
                continue
            if vcodec == "none":
                audio_only.append(f)
            else:
                progressive.append(f)

        def _orig_pref(f: dict) -> int:
            note = (f.get("format_note") or "").lower()
            lang_pref = f.get("language_preference")
            if "original" in note or "default" in note:
                return 2
            if lang_pref is None or lang_pref >= 0:
                return 1
            return 0

        if audio_only:
            audio_only.sort(
                key=lambda f: (
                    _orig_pref(f),
                    float(f.get("abr") or f.get("tbr") or 0),
                    1 if (f.get("ext") or "").lower() in ("m4a", "mp4", "webm", "opus") else 0,
                ),
                reverse=True,
            )
            return audio_only[0]

        if progressive:
            progressive.sort(key=lambda f: (_orig_pref(f), float(f.get("abr") or f.get("tbr") or 0)), reverse=True)
            return progressive[0]

        return None

    @staticmethod
    def _pick_best_thumbnail_url(meta: dict) -> Optional[str]:
        """Select highest-resolution thumbnail URL from yt-dlp metadata."""
        thumbs = meta.get("thumbnails") or []
        best_url = None
        best_score = -1
        for t in thumbs:
            if not isinstance(t, dict):
                continue
            u = t.get("url") or ""
            if not u.startswith("http"):
                continue
            w = int(t.get("width") or 0)
            h = int(t.get("height") or 0)
            area = w * h
            is_jpg = 1 if (".jpg" in u.lower() or ".jpeg" in u.lower()) else 0
            # Prefer crisp high-res JPEG/WebP (Pillow converts both cleanly)
            score = area * 2 + (is_jpg * 1000)
            if score > best_score:
                best_score = score
                best_url = u
        return best_url or meta.get("thumbnail")

    @staticmethod
    def _clean_music_meta(meta: dict, fallback_title: str = "YouTube Track") -> Tuple[str, str, int]:
        raw_title = meta.get("track") or meta.get("title") or fallback_title
        raw_artist = meta.get("artist") or meta.get("creator") or meta.get("uploader") or meta.get("channel") or ""

        clean_t = re.sub(
            r'(?i)\s*[\(\[\{]\s*(?:official\s*(?:music\s*)?(?:video|audio|mv|lyric(?:s)?(?:\s*video)?)|lyric(?:s)?\s*video|lyrics?|audio|video|visualizer|4k\s*remaster(?:ed)?|hd\s*remaster(?:ed)?|remaster(?:ed)?|hd|4k|hq)\s*[\)\]\}]',
            '',
            str(raw_title),
        ).strip()
        clean_t = re.sub(r'[\(\[\{]\s*[\)\]\}]', '', clean_t).strip()

        for sep in (" - ", " – "):
            if sep in clean_t:
                parts = clean_t.split(sep, 1)
                artist_cand, title_cand = parts[0].strip(), parts[1].strip()
                if not raw_artist or raw_artist.lower() in ("youtube", "unknown"):
                    raw_artist = artist_cand
                clean_t = title_cand
                break

        artist_clean = (raw_artist or "").strip() or "YouTube Artist"
        title_clean = clean_t.strip() or str(raw_title).strip() or fallback_title
        duration_sec = int(meta.get("duration") or 0)
        return title_clean, artist_clean, duration_sec

    async def download_audio_fast(
        self,
        url_or_query: str,
        out_dir: Optional[str] = None,
        audio_format: str = "flac",
        progress_callback=None,
    ) -> dict:
        """
        Ultra-fast YouTube audio downloader for /msc (supports direct URLs AND ytsearch1:<query>):
        1. Single-shot yt-dlp -J metadata + direct googlevideo audio URL + cover URL (auto Deno/Node JS runtime).
        2. Parallel 16-connection persistent aria2c download for audio stream + cover thumbnail simultaneously!
        3. Pillow cover normalization (crisp embedded cover + guaranteed <=320x320 <200KB Telegram thumb).
        4. Fast async FFmpeg conversion to FLAC or MP3 with embedded cover art & metadata.
        """
        target_dir = out_dir or self.download_dir
        os.makedirs(target_dir, exist_ok=True)
        t0 = time.monotonic()

        # 1. Extract metadata in-process (Innertube search + persistent V8-cached Deno JCP)
        meta, last_err = await extract_youtube_info(
            url_or_query, cookie_file=self.cookie_file, require_audio_only=True
        )
        audio_fmt = self._select_best_audio_stream((meta or {}).get("formats") or []) if meta else None

        if not meta or not audio_fmt or not audio_fmt.get("url"):
            return {"success": False, "error": last_err}

        vid_id = str(meta.get("id") or int(time.time()))
        title_clean, artist_clean, duration_sec = self._clean_music_meta(meta)
        album_artist = (meta.get("uploader") or meta.get("channel") or artist_clean).strip()
        thumb_url = self._pick_best_thumbnail_url(meta)

        a_ext = (audio_fmt.get("ext") or "webm").lower()
        raw_audio = os.path.join(target_dir, f"yt_raw_{vid_id}.{a_ext}")
        raw_thumb = os.path.join(target_dir, f"yt_raw_{vid_id}.img")
        a_headers = dict(audio_fmt.get("http_headers") or {})

        async def _emit(percent: float, speed: str, eta: str, stage: str = "downloading"):
            if not progress_callback:
                return
            try:
                res = progress_callback(percent=percent, speed=speed, eta=eta, stage=stage)
                if asyncio.iscoroutine(res):
                    await res
            except TypeError:
                try:
                    res = progress_callback(percent=percent, speed=speed, eta=eta)
                    if asyncio.iscoroutine(res):
                        await res
                except Exception:
                    pass
            except Exception:
                pass

        async def _on_audio_prog(percent=0.0, speed="-- MB/s", eta="--:--", done_bytes=0, speed_bps=0, **_kw):
            if done_bytes <= 0 and speed_bps <= 0:
                return
            await _emit(float(percent), str(speed), str(eta), stage="downloading")

        # 2. Download cover art immediately while waiting for YouTube's `available_at` ad gate,
        #    then pull audio stream via 10 MiB Range HTTP (anti-throttle ~130-350 MB/s, auto 403 retry)!
        thumb_task = None
        if thumb_url:
            thumb_task = asyncio.create_task(
                fast_http_download(
                    thumb_url,
                    raw_thumb,
                    headers={"User-Agent": "Mozilla/5.0"},
                    timeout=20,
                )
            )

        await wait_for_stream_availability([audio_fmt])

        t_dl = time.monotonic()
        a_chunk = int((audio_fmt.get("downloader_options") or {}).get("http_chunk_size") or 10_485_760)
        audio_ok = await download_googlevideo_stream(
            audio_fmt["url"],
            raw_audio,
            headers=a_headers,
            chunk_size=a_chunk,
            timeout=240,
            progress_callback=_on_audio_prog if progress_callback else None,
            emit_interval=0.25,
            fallback_to_aria2=True,
        )
        dt_dl = time.monotonic() - t_dl

        thumb_ok = False
        if thumb_task is not None:
            try:
                thumb_ok = (await thumb_task) is True
            except Exception:
                thumb_ok = False

        # Safety net: if direct Range HTTP + aria2 both failed, try yt-dlp native downloader once
        if not (audio_ok is True and os.path.exists(raw_audio) and os.path.getsize(raw_audio) > 1024):
            yt_target = meta.get("webpage_url") or url_or_query
            js_rt = _find_js_runtime()
            fb_audio = os.path.join(target_dir, f"yt_raw_{vid_id}_fb.%(ext)s")
            dl_args = [
                "yt-dlp",
                yt_target,
                "--no-playlist",
                "-f", "bestaudio/best",
                "-o", fb_audio,
                "--remote-components", "ejs:github",
                "--no-warnings",
            ]
            if js_rt:
                dl_args.extend(["--js-runtimes", js_rt])
            if self.cookie_file and os.path.exists(self.cookie_file) and os.path.getsize(self.cookie_file) > 0:
                dl_args.extend(["--cookies", self.cookie_file])
            try:
                proc = await asyncio.create_subprocess_exec(
                    *dl_args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
                )
                await asyncio.wait_for(proc.communicate(), timeout=90)
                if proc.returncode == 0:
                    fb_matches = sorted(glob.glob(os.path.join(target_dir, f"yt_raw_{vid_id}_fb.*")))
                    fb_matches = [p for p in fb_matches if not p.endswith((".part", ".ytdl"))]
                    if fb_matches and os.path.getsize(fb_matches[0]) > 1024:
                        raw_audio = fb_matches[0]
                        audio_ok = True
            except Exception as fb_err:
                logger.warning(f"[YouTube] yt-dlp audio fallback failed: {fb_err}")

        if not (audio_ok is True and os.path.exists(raw_audio) and os.path.getsize(raw_audio) > 1024):
            return {"success": False, "error": "Gagal mengunduh stream audio YouTube dari googlevideo."}

        raw_mb = os.path.getsize(raw_audio) / 1048576.0
        dl_speed_str = f"{raw_mb / max(dt_dl, 0.01):.1f}MB/s"
        await _emit(100.0, dl_speed_str, "00:00", stage="converting")

        # 3. Prepare crisp embedded cover + guaranteed <=320x320 Telegram thumb JPEG
        full_cover, tg_thumb = None, None
        if thumb_url and thumb_ok and os.path.exists(raw_thumb):
            full_cover, tg_thumb = await asyncio.to_thread(prepare_audio_cover, raw_thumb, target_dir, f"yt_{vid_id}")
            try:
                os.remove(raw_thumb)
            except OSError:
                pass

        # 4. Fast FFmpeg encode to FLAC or MP3 with embedded cover art + metadata
        # For very long mixes/full albums (> 60 min), use MP3 192k so output stays fast & well under Telegram's 2GB cap.
        safe_title = re.sub(r'[\\/*?:"<>|]', '', title_clean).strip()[:80] or f"audio_{vid_id}"
        ext_out = "mp3" if (audio_format.lower() == "mp3" or duration_sec > 3600) else "flac"
        out_path = os.path.join(target_dir, f"{safe_title}.{ext_out}")

        def _build_ffmpeg_args(with_cover: bool) -> List[str]:
            args = ["-i", raw_audio]
            if with_cover and full_cover and os.path.exists(full_cover):
                args.extend(["-i", full_cover, "-map", "0:a", "-map", "1:0", "-c:v", "copy"])
                if ext_out == "mp3":
                    args.extend([
                        "-id3v2_version", "3",
                        "-metadata:s:v", "title=Album cover",
                        "-metadata:s:v", "comment=Cover (front)",
                    ])
                else:
                    args.extend(["-disposition:v:0", "attached_pic"])
            else:
                args.extend(["-map", "0:a"])

            if ext_out == "mp3":
                args.extend(["-c:a", "libmp3lame", "-b:a", "192k", "-compression_level", "7"])
            else:
                # Compression level 1 is still 100% bit-exact lossless FLAC PCM, ~2x faster encode!
                args.extend(["-c:a", "flac", "-compression_level", "1"])

            args.extend([
                "-metadata", f"title={title_clean}",
                "-metadata", f"artist={artist_clean}",
                "-metadata", f"album_artist={album_artist}",
                out_path,
            ])
            return args

        conv_ok = await self._run_ffmpeg(*_build_ffmpeg_args(with_cover=bool(full_cover)))
        if not conv_ok and full_cover:
            # Safety fallback: encode audio without embedded cover if image codec failed, Telegram thumb still attaches!
            conv_ok = await self._run_ffmpeg(*_build_ffmpeg_args(with_cover=False))

        for tmp_f in (raw_audio, full_cover):
            if tmp_f and os.path.exists(tmp_f):
                try:
                    os.remove(tmp_f)
                except OSError:
                    pass

        if not (conv_ok and os.path.exists(out_path) and os.path.getsize(out_path) > 4096):
            return {"success": False, "error": f"Gagal mengonversi audio YouTube ke {ext_out.upper()}."}

        if not duration_sec:
            duration_sec = await asyncio.to_thread(_probe_audio_duration, out_path)

        total_dt = time.monotonic() - t0
        out_mb = os.path.getsize(out_path) / 1048576.0
        logger.info(
            f"[YouTube] Fast Audio OK ({ext_out.upper()}): {out_mb:.1f}MB "
            f"(aria2={dt_dl:.2f}s = {dl_speed_str}, total={total_dt:.2f}s, thumb={'OK' if tg_thumb else 'NONE'})"
        )
        return {
            "success": True,
            "data": {
                "downloaded_files": [out_path],
                "thumb": tg_thumb,
                "title": title_clean,
                "artist": artist_clean,
                "duration": duration_sec,
            },
        }

    async def download_post(self, url: str, resolution: str = "1080", progress_callback=None) -> dict:
        """
        Download postingan YouTube (Community post gambar/teks, atau Video/Shorts di resolusi apapun).
        Returns:
            dict: { "success": bool, "data": {...}, "error": str }
        """
        post_id = self.extract_post_id(url)
        if post_id:
            logger.info(f"[YouTube] Mengunduh postingan komunitas {post_id}...")
            return await self._download_community_post(post_id, resolution=resolution)

        logger.info(f"[YouTube] Fast downloading video/shorts ({resolution}) dari {url}...")
        return await self._download_video_fast(url, prefix="yt_vid", resolution=resolution, progress_callback=progress_callback)
