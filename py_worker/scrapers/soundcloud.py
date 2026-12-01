import os
import re
import json
import logging
import asyncio
import time
import urllib.parse
from typing import List, Dict, Any, Optional
from dataclasses import dataclass, asdict
from urllib.parse import urlparse
import aiohttp
from .aria2_dl import aria2_download
from .youtube import prepare_audio_cover, _probe_audio_duration, YouTubeScraper

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s"
)
logger = logging.getLogger("SoundCloudScraper")


class SoundCloudScraperException(Exception):
    pass


class TrackNotFoundException(SoundCloudScraperException):
    pass


class ParsingException(SoundCloudScraperException):
    pass


@dataclass
class MediaItem:
    type: str  # "AUDIO"
    url: str
    width: int = 0
    height: int = 0


@dataclass
class SoundCloudPostData:
    post_id: str
    shortcode: str
    username: str
    user_pic: Optional[str]
    caption: str
    posted_at: int
    like_count: int
    reply_count: int
    media_type: str
    media_items: List[MediaItem]
    duration: float = 0.0
    downloaded_files: List[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


class SoundCloudScraper:
    """
    Scraper untuk SoundCloud (soundcloud.com & link pendek on.soundcloud.com).
    Mengekstrak audio stream lagu/track dan mengonversinya menjadi file MP3 berkualitas tinggi.
    """

    def __init__(self, download_dir: str = "./downloads/soundcloud", max_concurrent_downloads: int = 5):
        self.download_dir = download_dir
        self.max_concurrent_downloads = max_concurrent_downloads
        self.semaphore = asyncio.Semaphore(max_concurrent_downloads)
        self.default_client_id = "Pb72ranhoyt6gw7hM7TkzUItXlMWSNSo"
        self._cached_client_id = self.default_client_id
        os.makedirs(self.download_dir, exist_ok=True)

    async def _resolve_redirect(self, url: str) -> str:
        """Resolve link pendek on.soundcloud.com."""
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
        }
        try:
            timeout = aiohttp.ClientTimeout(total=10)
            async with aiohttp.ClientSession(headers=headers, timeout=timeout) as session:
                async with session.get(url, allow_redirects=True) as resp:
                    resolved = str(resp.url)
                    logger.info(f"[SoundCloud] Resolved {url} -> {resolved}")
                    return resolved
        except Exception as e:
            logger.warning(f"[SoundCloud] Gagal resolve redirect: {e}")
            return url

    async def _get_client_id(self) -> str:
        """Ambil atau perbarui client_id publik SoundCloud."""
        if self._cached_client_id:
            return self._cached_client_id

        try:
            headers = {"User-Agent": "Mozilla/5.0"}
            timeout = aiohttp.ClientTimeout(total=10)
            async with aiohttp.ClientSession(headers=headers, timeout=timeout) as session:
                async with session.get("https://soundcloud.com") as resp:
                    html = await resp.text()

                scripts = re.findall(r'src=\"(https://a-v2\.sndcdn\.com/assets/[^\"]+\.js)\"', html)
                for s_url in reversed(scripts):
                    async with session.get(s_url) as s_resp:
                        js = await s_resp.text()
                        m = re.findall(r'client_id:\"([a-zA-Z0-9]{32})\"', js) or re.findall(r'client_id=([a-zA-Z0-9]{32})', js)
                        if m:
                            self._cached_client_id = m[0]
                            return self._cached_client_id
        except Exception as e:
            logger.warning(f"[SoundCloud] Gagal refresh client_id dinamis: {e}")

        return self.default_client_id

    async def get_post_info(self, url: str) -> SoundCloudPostData:
        """Mengambil data lagu/track dari URL SoundCloud."""
        resolved_url = await self._resolve_redirect(url)

        # 1. Ambil metadata dan Track ID via oEmbed
        oembed_url = f"https://soundcloud.com/oembed?format=json&url={urllib.parse.quote(resolved_url)}"
        headers = {"User-Agent": "Mozilla/5.0"}

        try:
            timeout = aiohttp.ClientTimeout(total=12)
            async with aiohttp.ClientSession(headers=headers, timeout=timeout) as session:
                async with session.get(oembed_url) as resp:
                    if resp.status == 404:
                        raise TrackNotFoundException("Lagu SoundCloud tidak ditemukan atau disetel privat.")
                    if resp.status != 200:
                        raise SoundCloudScraperException(f"Gagal mengakses oEmbed SoundCloud. HTTP Status: {resp.status}")

                    oembed_data = await resp.json()
        except (TrackNotFoundException, SoundCloudScraperException):
            raise
        except Exception as e:
            raise SoundCloudScraperException(f"Network error oEmbed SoundCloud: {e}")

        html_embed = oembed_data.get("html", "")
        m_tid = re.search(r'tracks(?:%2F|/)(\d+)', html_embed)
        if not m_tid:
            raise ParsingException("Gagal mengekstrak Track ID dari embed SoundCloud.")

        track_id = m_tid.group(1)
        client_id = await self._get_client_id()

        # 2. Ambil detail track & stream transcodings via v2 API
        track_api_url = f"https://api-v2.soundcloud.com/tracks/{track_id}?client_id={client_id}"
        try:
            timeout = aiohttp.ClientTimeout(total=12)
            async with aiohttp.ClientSession(headers=headers, timeout=timeout) as session:
                async with session.get(track_api_url) as resp:
                    if resp.status != 200:
                        raise SoundCloudScraperException(f"Gagal mengambil data track API SoundCloud: HTTP {resp.status}")
                    track_data = await resp.json()
        except Exception as e:
            raise SoundCloudScraperException(f"Gagal query API track SoundCloud: {e}")

        title = track_data.get("title") or oembed_data.get("title") or "SoundCloud Track"
        user_info = track_data.get("user") or {}
        artist = user_info.get("username") or oembed_data.get("author_name") or "SoundCloud Artist"
        artwork = track_data.get("artwork_url") or oembed_data.get("thumbnail_url")
        duration_s = (track_data.get("duration", 0) or 0) / 1000.0
        like_count = track_data.get("likes_count", 0) or 0
        comment_count = track_data.get("comment_count", 0) or 0

        # Cari stream URL terbaik (prioritas progressive MP3, lalu HLS AAC)
        transcodings = track_data.get("media", {}).get("transcodings", [])
        if not transcodings:
            raise ParsingException("Tidak ditemukan stream audio yang tersedia untuk lagu ini.")

        chosen_stream_info = None
        # Cari progressive mp3 terlebih dahulu
        for t in transcodings:
            if t.get("format", {}).get("protocol") == "progressive":
                chosen_stream_info = t
                break

        # Fallback ke HLS
        if not chosen_stream_info:
            for t in transcodings:
                if t.get("format", {}).get("protocol") == "hls":
                    chosen_stream_info = t
                    break

        if not chosen_stream_info:
            chosen_stream_info = transcodings[0]

        # Resolve direct stream URL dari transcoding
        info_call_url = f"{chosen_stream_info.get('url')}?client_id={client_id}"
        try:
            timeout = aiohttp.ClientTimeout(total=10)
            async with aiohttp.ClientSession(headers=headers, timeout=timeout) as session:
                async with session.get(info_call_url) as resp:
                    if resp.status == 200:
                        s_data = await resp.json()
                        stream_direct_url = s_data.get("url")
                    else:
                        raise ParsingException(f"Gagal resolve stream URL: HTTP {resp.status}")
        except Exception as e:
            raise SoundCloudScraperException(f"Gagal menghubungi stream resolver SoundCloud: {e}")

        if not stream_direct_url:
            raise ParsingException("Stream URL audio tidak ditemukan.")

        caption = f"🎵 {title}\n👤 {artist}"

        return SoundCloudPostData(
            post_id=track_id,
            shortcode=track_id,
            username=artist,
            user_pic=artwork,
            caption=caption,
            posted_at=int(time.time()),
            like_count=like_count,
            reply_count=comment_count,
            media_type="AUDIO",
            media_items=[MediaItem(type="AUDIO", url=stream_direct_url)],
            duration=duration_s
        )

    async def _download_cover_art(self, artwork_url: Optional[str], prefix: str) -> tuple:
        """Download SoundCloud artwork via aria2c (upgrade -large -> -t500x500) and prepare full + Telegram thumb."""
        if not artwork_url or not str(artwork_url).startswith("http"):
            return None, None
        candidates = []
        if "-large." in artwork_url:
            candidates.append(artwork_url.replace("-large.", "-t500x500."))
        candidates.append(artwork_url)

        raw_img = os.path.join(self.download_dir, f"{prefix}_raw_cover.img")
        for cand_url in candidates:
            try:
                ok = await aria2_download(cand_url, raw_img, headers={"User-Agent": "Mozilla/5.0"}, connections=4, timeout=15)
                if ok and os.path.exists(raw_img) and os.path.getsize(raw_img) > 500:
                    full_c, tg_t = await asyncio.to_thread(prepare_audio_cover, raw_img, self.download_dir, prefix)
                    try:
                        os.remove(raw_img)
                    except OSError:
                        pass
                    if full_c or tg_t:
                        return full_c, tg_t
            except Exception:
                pass
        if os.path.exists(raw_img):
            try:
                os.remove(raw_img)
            except OSError:
                pass
        return None, None

    async def _download_audio(
        self,
        stream_url: str,
        dest_path: str,
        title: str,
        artist: str,
        artwork_url: Optional[str] = None,
        headers: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        """
        Download audio + cover art IN PARALLEL:
        - Progressive direct streams: 16-connection aria2c daemon + instant FFmpeg MP3 remux/tag with embedded cover.
        - HLS (.m3u8) streams: FFmpeg HLS pull in parallel with aria2c cover art + embedded ID3 cover.
        """
        async with self.semaphore:
            prefix = os.path.splitext(os.path.basename(dest_path))[0]
            cover_task = asyncio.create_task(self._download_cover_art(artwork_url, prefix))
            is_hls = (".m3u8" in stream_url.lower()) or ("/hls" in stream_url.lower()) or ("playlist" in stream_url.lower() and ".mp3" not in stream_url.lower())

            raw_audio = f"{dest_path}.raw"
            used_aria2 = False
            if not is_hls:
                dl_hdrs = dict(headers or {})
                dl_hdrs.setdefault("User-Agent", "Mozilla/5.0")
                ok_a = await aria2_download(stream_url, raw_audio, headers=dl_hdrs, connections=16, timeout=120)
                if ok_a and os.path.exists(raw_audio) and os.path.getsize(raw_audio) > 4096:
                    used_aria2 = True

            full_cover, tg_thumb = await cover_task

            input_src = raw_audio if used_aria2 else stream_url
            is_raw_mp3 = False
            if used_aria2:
                try:
                    with open(raw_audio, "rb") as f:
                        head = f.read(16)
                    if head.startswith(b"ID3") or (len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xE0) == 0xE0):
                        is_raw_mp3 = True
                except OSError:
                    pass

            def _build_cmd(with_cover: bool, copy_audio: bool) -> List[str]:
                c = ["ffmpeg", "-y", "-i", input_src]
                if with_cover and full_cover and os.path.exists(full_cover):
                    c.extend([
                        "-i", full_cover,
                        "-map", "0:a", "-map", "1:0",
                        "-c:v", "mjpeg",
                        "-id3v2_version", "3",
                        "-metadata:s:v", "title=Album cover",
                        "-metadata:s:v", "comment=Cover (front)",
                    ])
                else:
                    c.extend(["-map", "0:a", "-id3v2_version", "3"])
                if copy_audio:
                    c.extend(["-c:a", "copy"])
                else:
                    c.extend(["-c:a", "libmp3lame", "-b:a", "192k"])
                c.extend([
                    "-metadata", f"title={title}",
                    "-metadata", f"artist={artist}",
                    dest_path,
                ])
                return c

            ok = False
            try:
                proc = await asyncio.create_subprocess_exec(
                    *_build_cmd(with_cover=bool(full_cover), copy_audio=is_raw_mp3),
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL,
                )
                await proc.communicate()
                ok = (proc.returncode == 0 and os.path.exists(dest_path) and os.path.getsize(dest_path) > 4096)
                if not ok:
                    # Fallback: full re-encode without cover if copy/cover failed
                    proc2 = await asyncio.create_subprocess_exec(
                        *_build_cmd(with_cover=False, copy_audio=False),
                        stdout=asyncio.subprocess.DEVNULL,
                        stderr=asyncio.subprocess.DEVNULL,
                    )
                    await proc2.communicate()
                    ok = (proc2.returncode == 0 and os.path.exists(dest_path) and os.path.getsize(dest_path) > 4096)
            except Exception as e:
                logger.error(f"[SoundCloud] FFmpeg error: {e}")
            finally:
                for tmp_f in (raw_audio, full_cover):
                    if tmp_f and os.path.exists(tmp_f):
                        try:
                            os.remove(tmp_f)
                        except OSError:
                            pass

            if not ok:
                if tg_thumb and os.path.exists(tg_thumb):
                    try:
                        os.remove(tg_thumb)
                    except OSError:
                        pass
                return {"ok": False, "thumb": None}

            return {"ok": True, "thumb": tg_thumb}

    async def download_post(self, url: str) -> Dict[str, Any]:
        """
        Download lagu dari SoundCloud dan simpan dalam format MP3 (aria2c + cover art).
        Returns:
            {"success": True, "data": SoundCloudPostData.to_dict()} atau
            {"success": False, "error": str, "error_type": str}
        """
        try:
            post_data = await self.get_post_info(url)

            filename = f"soundcloud_{post_data.shortcode}.mp3"
            full_path = os.path.join(self.download_dir, filename)

            stream_url = post_data.media_items[0].url
            title = post_data.caption.split('\n')[0].replace("🎵", "").strip()

            dl_res = await self._download_audio(
                stream_url,
                full_path,
                title=title,
                artist=post_data.username,
                artwork_url=post_data.user_pic,
            )

            if dl_res.get("ok"):
                post_data.downloaded_files = [full_path]
                if not post_data.duration:
                    post_data.duration = float(await asyncio.to_thread(_probe_audio_duration, full_path))
                tg_thumb = dl_res.get("thumb")
                if tg_thumb and os.path.exists(tg_thumb):
                    post_data.user_pic = tg_thumb
                out_dict = post_data.to_dict()
                out_dict["thumb"] = tg_thumb if (tg_thumb and os.path.exists(tg_thumb)) else None
                return {"success": True, "data": out_dict}
            else:
                return {"success": False, "error": "Gagal merender file MP3 dari SoundCloud.", "error_type": "DownloadError"}

        except SoundCloudScraperException as sce:
            return {"success": False, "error": str(sce), "error_type": sce.__class__.__name__}
        except Exception as e:
            return {"success": False, "error": f"Internal error: {str(e)}", "error_type": "UnhandledException"}

    async def search_and_download(self, query: str) -> Dict[str, Any]:
        """Cari lagu di SoundCloud (scsearch1) lalu unduh via aria2c + embed cover art + metadata."""
        os.makedirs(self.download_dir, exist_ok=True)
        cmd = [
            "yt-dlp",
            f"scsearch1:{query}",
            "--no-playlist",
            "--no-warnings",
            "--skip-download",
            "-J",
        ]
        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
            )
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=35)
            meta = None
            if proc.returncode == 0 and stdout:
                parsed = json.loads(stdout.decode("utf-8", errors="ignore"))
                if isinstance(parsed, dict) and parsed.get("entries"):
                    entries = [e for e in parsed["entries"] if isinstance(e, dict)]
                    meta = entries[0] if entries else None
                elif isinstance(parsed, dict):
                    meta = parsed

            if not meta:
                return {"success": False, "error": "Tidak ada lagu ditemukan di SoundCloud."}

            formats = [f for f in (meta.get("formats") or []) if "preview" not in str(f.get("format_id") or "").lower()]
            if not formats:
                formats = meta.get("formats") or []
            chosen = YouTubeScraper._select_best_audio_stream(formats)
            if not chosen and formats:
                chosen = formats[-1]
            if not chosen or not chosen.get("url"):
                return {"success": False, "error": "Stream audio SoundCloud tidak ditemukan."}

            raw_title = (meta.get("title") or "SoundCloud Track").strip()
            artist = (meta.get("uploader") or meta.get("artist") or "SoundCloud").strip()
            title = raw_title
            if " - " in raw_title:
                p0, p1 = raw_title.split(" - ", 1)
                if not artist or artist.lower() == "soundcloud":
                    artist = p0.strip()
                title = p1.strip()
            title = re.sub(r'\.(?:mp3|wav|flac|m4a|ogg)$', '', title, flags=re.IGNORECASE).strip() or title

            track_id = str(meta.get("id") or int(time.time()))
            safe_name = re.sub(r'[\\/*?:"<>|]', '', title).strip()[:70] or f"sc_{track_id}"
            out_path = os.path.join(self.download_dir, f"{safe_name}.mp3")
            artwork_url = YouTubeScraper._pick_best_thumbnail_url(meta)
            duration_sec = int(meta.get("duration") or 0)

            dl_res = await self._download_audio(
                chosen["url"],
                out_path,
                title=title,
                artist=artist,
                artwork_url=artwork_url,
                headers=dict(chosen.get("http_headers") or {}),
            )
            if not dl_res.get("ok"):
                return {"success": False, "error": "Gagal mengunduh audio dari SoundCloud."}

            if not duration_sec:
                duration_sec = await asyncio.to_thread(_probe_audio_duration, out_path)

            return {
                "success": True,
                "data": {
                    "downloaded_files": [out_path],
                    "thumb": dl_res.get("thumb"),
                    "title": title,
                    "artist": artist,
                    "duration": duration_sec,
                },
            }
        except Exception as e:
            return {"success": False, "error": str(e)}
