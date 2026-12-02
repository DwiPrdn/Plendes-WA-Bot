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
from bs4 import BeautifulSoup
from .aria2_dl import aria2_download, fast_http_download, _get_aiohttp_session
from .youtube import _find_js_runtime, prepare_audio_cover, _probe_audio_duration, YouTubeScraper
from .yt_engine import extract_youtube_info, download_googlevideo_stream

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s"
)
logger = logging.getLogger("SpotifyScraper")

USER_AGENTS = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
]


class SpotifyScraperException(Exception):
    pass


class TrackNotFoundException(SpotifyScraperException):
    pass


class ParsingException(SpotifyScraperException):
    pass


@dataclass
class MediaItem:
    type: str  # "AUDIO"
    url: str
    width: int = 0
    height: int = 0


@dataclass
class SpotifyPostData:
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
    title: str = ""
    artist: str = ""
    cover_url: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


MAX_COLLECTION_TRACKS = 1000
_SPOTIFY_API_TOKEN_CACHE: Dict[str, Any] = {"token": "", "expires_at": 0.0}


class SpotifyScraper:
    """
    Scraper untuk platform Spotify (open.spotify.com, spotify.link).
    Mengambil metadata resmi dari Spotify (judul, artis, album, cover HD, durasi),
    mendukung single track, album, dan playlist hingga 1.000 lagu (via Spotify Web API
    Client Credentials jika SPOTIFY_CLIENT_ID & SPOTIFY_CLIENT_SECRET diatur di .env,
    dengan fallback otomatis ke embed publik hingga 100 lagu), lalu mengunduh audio
    berkualitas tinggi (MP3 320k) lengkap dengan metadata & cover art via FFmpeg.
    """

    def __init__(
        self,
        download_dir: str = "./downloads/spotify",
        cookie_file: Optional[str] = None
    ):
        self.download_dir = download_dir
        self.cookie_file = cookie_file
        os.makedirs(self.download_dir, exist_ok=True)

    async def detect_url_type(self, url: str) -> tuple:
        """
        Resolve short redirects (spotify.link / spoti.fi) and return (kind, item_id, resolved_url)
        where kind is 'track', 'playlist', 'album', or 'unknown'.
        """
        resolved_url = await self._resolve_redirects(url)
        parsed = urlparse(resolved_url)
        parts = [p for p in parsed.path.strip('/').split('/') if p]
        for kind in ("playlist", "album", "track"):
            if kind in parts:
                idx = parts.index(kind)
                if idx + 1 < len(parts):
                    item_id = parts[idx + 1].split('?')[0].split('&')[0]
                    if item_id:
                        return kind, item_id, resolved_url
        return "unknown", "", resolved_url

    async def fetch_track_cover(
        self,
        track_id: str,
        fallback_cover: str = "",
        http_session: Optional[aiohttp.ClientSession] = None,
    ) -> str:
        """Fetch official Spotify cover thumbnail for a single track via oEmbed (fast ~80ms)."""
        if not track_id:
            return fallback_cover
        oembed_url = f"https://open.spotify.com/oembed?url=https://open.spotify.com/track/{track_id}"
        headers = {"User-Agent": USER_AGENTS[0]}
        try:
            sess = http_session if (http_session is not None and not http_session.closed) else _get_aiohttp_session()
            async with sess.get(oembed_url, headers=headers, timeout=aiohttp.ClientTimeout(total=5)) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    thumb = data.get("thumbnail_url") or ""
                    if thumb:
                        return thumb
        except Exception:
            pass
        return fallback_cover

    async def _get_web_api_token(self, session: aiohttp.ClientSession) -> Optional[str]:
        """
        Obtain a cached Spotify Web API Bearer token using official Client Credentials
        (SPOTIFY_CLIENT_ID & SPOTIFY_CLIENT_SECRET from .env). Returns None if not configured.
        """
        cid = (os.getenv("SPOTIFY_CLIENT_ID") or "").strip()
        csec = (os.getenv("SPOTIFY_CLIENT_SECRET") or "").strip()
        if not cid or not csec:
            return None

        now = time.time()
        if _SPOTIFY_API_TOKEN_CACHE.get("token") and now < float(_SPOTIFY_API_TOKEN_CACHE.get("expires_at", 0)) - 60:
            return _SPOTIFY_API_TOKEN_CACHE["token"]

        try:
            import base64
            auth_b64 = base64.b64encode(f"{cid}:{csec}".encode("utf-8")).decode("ascii")
            headers = {
                "Authorization": f"Basic {auth_b64}",
                "Content-Type": "application/x-www-form-urlencoded",
            }
            async with session.post(
                "https://accounts.spotify.com/api/token",
                data={"grant_type": "client_credentials"},
                headers=headers,
                timeout=aiohttp.ClientTimeout(total=12),
            ) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    tok = data.get("access_token") or ""
                    exp = int(data.get("expires_in") or 3600)
                    if tok:
                        _SPOTIFY_API_TOKEN_CACHE["token"] = tok
                        _SPOTIFY_API_TOKEN_CACHE["expires_at"] = now + exp
                        return tok
                else:
                    logger.warning(f"[Spotify] Client Credentials token error HTTP {resp.status}")
        except Exception as e:
            logger.warning(f"[Spotify] Client Credentials token exception: {e}")
        return None

    async def _fetch_collection_via_web_api(
        self,
        session: aiohttp.ClientSession,
        kind: str,
        item_id: str,
        resolved_url: str,
        max_tracks: int = MAX_COLLECTION_TRACKS,
    ) -> Optional[Dict[str, Any]]:
        """
        Fetch up to 1,000 tracks from a Spotify playlist or album via official Spotify Web API
        (paginated in chunks of 100 for playlists, 50 for albums). Includes per-track HD cover URLs!
        """
        token = await self._get_web_api_token(session)
        if not token:
            return None

        headers = {
            "Authorization": f"Bearer {token}",
            "User-Agent": USER_AGENTS[0],
            "Accept": "application/json",
        }

        try:
            if kind == "playlist":
                meta_url = f"https://api.spotify.com/v1/playlists/{item_id}?fields=name,owner(display_name),images,tracks(total)"
                async with session.get(meta_url, headers=headers, timeout=aiohttp.ClientTimeout(total=15)) as r:
                    if r.status != 200:
                        logger.warning(f"[Spotify API] Playlist meta HTTP {r.status} for {item_id}")
                        return None
                    meta = await r.json()

                name = (meta.get("name") or "").strip()
                owner = ((meta.get("owner") or {}).get("display_name") or "Spotify").strip()
                imgs = meta.get("images") or []
                cover_url = imgs[0].get("url", "") if imgs else ""
                total_remote = int(((meta.get("tracks") or {}).get("total")) or 0)
                target = min(total_remote, max_tracks) if total_remote > 0 else max_tracks

                tracks: List[Dict[str, Any]] = []
                offset = 0
                while offset < target:
                    limit = min(100, target - offset)
                    tr_url = (
                        f"https://api.spotify.com/v1/playlists/{item_id}/tracks"
                        f"?offset={offset}&limit={limit}"
                        f"&fields=items(track(id,name,duration_ms,artists(name),album(images))),next"
                    )
                    async with session.get(tr_url, headers=headers, timeout=aiohttp.ClientTimeout(total=15)) as tr_r:
                        if tr_r.status != 200:
                            break
                        tr_data = await tr_r.json()
                    items = tr_data.get("items") or []
                    if not items:
                        break
                    for it in items:
                        tr = (it or {}).get("track")
                        if not isinstance(tr, dict):
                            continue
                        t_title = (tr.get("name") or "").strip()
                        if not t_title:
                            continue
                        t_id = tr.get("id") or ""
                        artists = tr.get("artists") or []
                        t_artist = ", ".join(a.get("name", "") for a in artists if isinstance(a, dict) and a.get("name")).strip()
                        alb_imgs = ((tr.get("album") or {}).get("images")) or []
                        t_cover = alb_imgs[0].get("url", "") if alb_imgs else cover_url
                        dur_ms = tr.get("duration_ms") or 0
                        tracks.append({
                            "track_id": t_id,
                            "title": t_title,
                            "artist": t_artist or owner or "Spotify Artist",
                            "duration": round(float(dur_ms) / 1000.0, 1) if dur_ms else 0.0,
                            "url": f"https://open.spotify.com/track/{t_id}" if t_id else "",
                            "cover_url": t_cover,
                        })
                    offset += len(items)
                    if not tr_data.get("next") or len(tracks) >= max_tracks:
                        break

                if tracks:
                    return {
                        "success": True,
                        "data": {
                            "kind": "playlist",
                            "id": item_id,
                            "name": name or "Spotify Playlist",
                            "owner": owner or "Spotify",
                            "cover_url": cover_url,
                            "tracks": tracks[:max_tracks],
                            "total_remote": total_remote or len(tracks),
                            "source_api": "web_api",
                            "url": resolved_url,
                        },
                    }

            elif kind == "album":
                meta_url = f"https://api.spotify.com/v1/albums/{item_id}"
                async with session.get(meta_url, headers=headers, timeout=aiohttp.ClientTimeout(total=15)) as r:
                    if r.status != 200:
                        return None
                    meta = await r.json()

                name = (meta.get("name") or "").strip()
                alb_artists = meta.get("artists") or []
                owner = ", ".join(a.get("name", "") for a in alb_artists if isinstance(a, dict) and a.get("name")).strip() or "Spotify"
                imgs = meta.get("images") or []
                cover_url = imgs[0].get("url", "") if imgs else ""
                tr_page = meta.get("tracks") or {}
                total_remote = int(tr_page.get("total") or 0)

                tracks = []
                def _append_album_items(items_list):
                    for tr in items_list or []:
                        if not isinstance(tr, dict):
                            continue
                        t_title = (tr.get("name") or "").strip()
                        if not t_title:
                            continue
                        t_id = tr.get("id") or ""
                        artists = tr.get("artists") or []
                        t_artist = ", ".join(a.get("name", "") for a in artists if isinstance(a, dict) and a.get("name")).strip()
                        dur_ms = tr.get("duration_ms") or 0
                        tracks.append({
                            "track_id": t_id,
                            "title": t_title,
                            "artist": t_artist or owner,
                            "duration": round(float(dur_ms) / 1000.0, 1) if dur_ms else 0.0,
                            "url": f"https://open.spotify.com/track/{t_id}" if t_id else "",
                            "cover_url": cover_url,
                        })

                _append_album_items(tr_page.get("items"))
                next_url = tr_page.get("next")
                while next_url and len(tracks) < max_tracks:
                    async with session.get(next_url, headers=headers, timeout=aiohttp.ClientTimeout(total=15)) as nr:
                        if nr.status != 200:
                            break
                        nd = await nr.json()
                    _append_album_items(nd.get("items"))
                    next_url = nd.get("next")

                if tracks:
                    return {
                        "success": True,
                        "data": {
                            "kind": "album",
                            "id": item_id,
                            "name": name or "Spotify Album",
                            "owner": owner,
                            "cover_url": cover_url,
                            "tracks": tracks[:max_tracks],
                            "total_remote": total_remote or len(tracks),
                            "source_api": "web_api",
                            "url": resolved_url,
                        },
                    }
        except Exception as e:
            logger.warning(f"[Spotify API] Fallback to embed after error on {kind}/{item_id}: {e}")
        return None

    async def get_collection_info(self, url: str, max_tracks: int = MAX_COLLECTION_TRACKS) -> Dict[str, Any]:
        """
        Extract metadata and track list for a Spotify playlist or album (up to 1,000 tracks).
        1. Uses official Spotify Web API Client Credentials (if SPOTIFY_CLIENT_ID & SPOTIFY_CLIENT_SECRET
           are set in .env) to paginate all tracks up to 1,000 with HD per-track cover URLs.
        2. Falls back automatically to open.spotify.com/embed/{playlist|album}/{id} (up to 100 tracks,
           zero API key required).
        """
        kind, item_id, resolved_url = await self.detect_url_type(url)
        if kind not in ("playlist", "album") or not item_id:
            return {"success": False, "error": "URL bukan playlist atau album Spotify yang valid."}

        embed_url = f"https://open.spotify.com/embed/{kind}/{item_id}"
        headers = {
            "User-Agent": USER_AGENTS[0],
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
        }

        name = ""
        owner = ""
        cover_url = ""
        tracks: List[Dict[str, Any]] = []

        try:
            session = _get_aiohttp_session()
            # Tier 1: Official Spotify Web API (supports up to 1,000 tracks + HD covers)
            api_res = await self._fetch_collection_via_web_api(session, kind, item_id, resolved_url, max_tracks=max_tracks)
            if api_res and api_res.get("success"):
                return api_res

            # Tier 2: Keyless Spotify embed page (up to 100 tracks)
            async with session.get(embed_url, headers=headers, timeout=aiohttp.ClientTimeout(total=15)) as resp:
                    if resp.status != 200:
                        return {"success": False, "error": f"Spotify mengembalikan status HTTP {resp.status}."}
                    html_txt = await resp.text()
                    soup = BeautifulSoup(html_txt, "html.parser")
                    next_script = soup.find("script", id="__NEXT_DATA__")
                    if not next_script or not next_script.string:
                        return {"success": False, "error": "Gagal membaca data playlist/album dari halaman Spotify."}

                    next_data = json.loads(next_script.string)
                    entity = (
                        next_data.get("props", {})
                        .get("pageProps", {})
                        .get("state", {})
                        .get("data", {})
                        .get("entity", {})
                    )
                    if not entity:
                        return {"success": False, "error": "Playlist/album Spotify tidak ditemukan atau bersifat privat."}

                    name = (entity.get("name") or entity.get("title") or "").replace("\xa0", " ").strip()
                    owner = (entity.get("subtitle") or "").replace("\xa0", " ").strip()

                    # Extract HD cover art
                    cov_sources = (entity.get("coverArt") or {}).get("sources") or []
                    if cov_sources and isinstance(cov_sources, list):
                        cover_url = cov_sources[-1].get("url") or cov_sources[0].get("url") or ""
                    if not cover_url:
                        vi_imgs = (entity.get("visualIdentity") or {}).get("image") or []
                        if vi_imgs and isinstance(vi_imgs, list):
                            cover_url = vi_imgs[-1].get("url") or vi_imgs[0].get("url") or ""

                    raw_tracks = entity.get("trackList") or []
                    for item in raw_tracks:
                        if not isinstance(item, dict):
                            continue
                        t_title = (item.get("title") or "").replace("\xa0", " ").strip()
                        t_artist = (item.get("subtitle") or "").replace("\xa0", " ").strip()
                        if not t_title:
                            continue
                        uri = item.get("uri") or ""
                        t_id = uri.split(":")[-1] if ":" in uri else (item.get("uid") or "")
                        dur_ms = item.get("duration") or 0
                        dur_sec = round(float(dur_ms) / 1000.0, 1) if dur_ms else 0.0
                        tracks.append({
                            "track_id": t_id,
                            "title": t_title,
                            "artist": t_artist or owner or "Spotify Artist",
                            "duration": dur_sec,
                            "url": f"https://open.spotify.com/track/{t_id}" if t_id else "",
                        })

                # Fallback cover via oEmbed (especially for albums)
            if not cover_url:
                try:
                    oe_url = f"https://open.spotify.com/oembed?url=https://open.spotify.com/{kind}/{item_id}"
                    async with session.get(oe_url, headers=headers, timeout=aiohttp.ClientTimeout(total=8)) as oe_resp:
                        if oe_resp.status == 200:
                            oe_data = await oe_resp.json()
                            cover_url = oe_data.get("thumbnail_url") or ""
                            name = name or (oe_data.get("title") or "").strip()
                except Exception:
                    pass
        except Exception as e:
            logger.error(f"[Spotify] Error scraping {kind} {item_id}: {e}", exc_info=True)
            return {"success": False, "error": f"Gagal mengambil {kind} Spotify: {str(e)[:120]}"}

        if not tracks:
            return {"success": False, "error": "Playlist/album kosong atau bersifat privat."}

        return {
            "success": True,
            "data": {
                "kind": kind,
                "id": item_id,
                "name": name or f"Spotify {kind.title()}",
                "owner": owner or "Spotify",
                "cover_url": cover_url,
                "tracks": tracks,
                "url": resolved_url,
            },
        }

    async def download_collection_track(
        self,
        track_meta: Dict[str, Any],
        dest_dir: Optional[str] = None,
        fallback_cover: str = "",
        index: int = 0,
        prepped_cover_path: Optional[str] = None,
        need_thumb: bool = True,
        encode_sem: Optional[asyncio.Semaphore] = None,
        http_session: Optional[aiohttp.ClientSession] = None,
    ) -> Dict[str, Any]:
        """Download a single track entry from a Spotify playlist/album as a tagged 320k MP3 with cover art."""
        out_dir = dest_dir or self.download_dir
        os.makedirs(out_dir, exist_ok=True)
        title = (track_meta.get("title") or "Spotify Track").strip()
        artist = (track_meta.get("artist") or "Spotify Artist").strip()
        track_id = track_meta.get("track_id") or f"tr_{index}_{int(time.time())}"
        duration = float(track_meta.get("duration") or 0)

        safe_name = re.sub(r'[\\/*?:"<>|]', '', f"{artist} - {title}").strip()[:75] or f"spotify_{track_id}"
        dest_path = os.path.join(out_dir, f"{safe_name}.mp3")
        search_query = f"{artist} - {title}" if artist and artist != "Spotify Artist" else title

        # Resolve per-track cover IN PARALLEL with yt-dlp stream resolution (when not reusing album cover)
        cover_url_coro = None
        cover_url = track_meta.get("cover_url") or None
        if not prepped_cover_path and not cover_url:
            cover_url_coro = self.fetch_track_cover(track_id, fallback_cover=fallback_cover, http_session=http_session)

        dl_info = await self._download_audio_stream(
            query=search_query,
            dest_path=dest_path,
            cover_url=cover_url,
            cover_url_coro=cover_url_coro,
            prepped_cover_path=prepped_cover_path,
            need_thumb=need_thumb,
            encode_sem=encode_sem,
            http_session=http_session,
            title=title,
            artist=artist,
        )
        if dl_info.get("ok") and os.path.exists(dest_path) and os.path.getsize(dest_path) > 10000:
            tg_thumb = dl_info.get("thumb")
            final_dur = duration or float(dl_info.get("duration") or 0)
            return {
                "success": True,
                "data": {
                    "title": title,
                    "artist": artist,
                    "duration": final_dur,
                    "thumb": tg_thumb if (tg_thumb and os.path.exists(tg_thumb)) else None,
                    "downloaded_files": [dest_path],
                },
            }
        return {
            "success": False,
            "error": f"Gagal mengunduh '{title}' oleh '{artist}'.",
        }

    def extract_track_id(self, url: str) -> str:
        """Mengekstrak Spotify Track ID dari URL."""
        parsed = urlparse(url)
        path = parsed.path.strip('/')
        parts = path.split('/')
        if 'track' in parts:
            idx = parts.index('track')
            if idx + 1 < len(parts):
                return parts[idx + 1].split('?')[0].split('&')[0]
        if parts:
            return parts[-1].split('?')[0].split('&')[0]
        raise SpotifyScraperException(f"Gagal mengekstrak ID lagu dari URL: {url}")

    async def _resolve_redirects(self, url: str) -> str:
        """Mengikuti redirect URL pendek (spotify.link / spoti.fi)."""
        if any(d in url for d in ["spotify.link", "spoti.fi"]):
            try:
                headers = {"User-Agent": USER_AGENTS[0]}
                session = _get_aiohttp_session()
                async with session.get(url, headers=headers, allow_redirects=True, timeout=aiohttp.ClientTimeout(total=10)) as resp:
                    return str(resp.url)
            except Exception as e:
                logger.warning(f"Gagal resolve redirect Spotify: {e}")
        return url

    async def get_post_info(self, url: str) -> SpotifyPostData:
        """
        Mengekstrak metadata lagu dari Spotify embed HTML / oEmbed.
        """
        resolved_url = await self._resolve_redirects(url)
        track_id = self.extract_track_id(resolved_url)

        embed_url = f"https://open.spotify.com/embed/track/{track_id}"
        headers = {
            "User-Agent": USER_AGENTS[0],
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9"
        }

        title = ""
        artists_str = ""
        duration_sec = 0.0
        cover_url = ""
        preview_url = ""
        release_date = ""

        try:
            session = _get_aiohttp_session()
            async with session.get(embed_url, headers=headers, timeout=aiohttp.ClientTimeout(total=15)) as resp:
                    if resp.status == 200:
                        html = await resp.text()
                        soup = BeautifulSoup(html, "html.parser")
                        next_script = soup.find("script", id="__NEXT_DATA__")
                        if next_script and next_script.string:
                            try:
                                next_data = json.loads(next_script.string)
                                entity = next_data.get("props", {}).get("pageProps", {}).get("state", {}).get("data", {}).get("entity", {})
                                if entity:
                                    title = entity.get("name") or entity.get("title") or ""
                                    artists = entity.get("artists", [])
                                    if isinstance(artists, list) and artists:
                                        artists_str = ", ".join(a.get("name", "") for a in artists if a.get("name"))
                                    elif isinstance(artists, str):
                                        artists_str = artists
                                    
                                    dur_ms = entity.get("duration", 0)
                                    if dur_ms:
                                        duration_sec = round(float(dur_ms) / 1000.0, 1)

                                    images = entity.get("visualIdentity", {}).get("image", [])
                                    if images and isinstance(images, list):
                                        cover_url = images[-1].get("url") or images[0].get("url") or ""

                                    audio_preview = entity.get("audioPreview", {})
                                    if isinstance(audio_preview, dict):
                                        preview_url = audio_preview.get("url") or ""

                                    rel_date = entity.get("releaseDate", {})
                                    if isinstance(rel_date, dict):
                                        release_date = rel_date.get("isoString", "")[:10]
                            except Exception as json_err:
                                logger.warning(f"Error parsing __NEXT_DATA__ Spotify: {json_err}")
        except Exception as e:
            logger.warning(f"Error fetching Spotify embed: {e}")

        # Fallback ke oEmbed jika judul masih kosong
        if not title:
            try:
                oembed_url = f"https://open.spotify.com/oembed?url=https://open.spotify.com/track/{track_id}"
                session = _get_aiohttp_session()
                async with session.get(oembed_url, headers=headers, timeout=aiohttp.ClientTimeout(total=10)) as resp:
                    if resp.status == 200:
                        oembed_data = await resp.json()
                        title = oembed_data.get("title", "")
                        cover_url = cover_url or oembed_data.get("thumbnail_url", "")
            except Exception as oe_err:
                logger.warning(f"Error fetching Spotify oEmbed: {oe_err}")

        if not title:
            raise TrackNotFoundException(f"Tidak dapat menemukan informasi lagu untuk Spotify Track ID {track_id}")

        if not artists_str:
            artists_str = "Spotify Artist"

        caption_clean = f"🎵 {title}\n👤 {artists_str}"
        if release_date:
            caption_clean += f"\n📅 {release_date}"

        media_items = []
        if preview_url:
            media_items.append(MediaItem(type="AUDIO", url=preview_url))
        elif cover_url:
            media_items.append(MediaItem(type="IMAGE", url=cover_url))

        return SpotifyPostData(
            post_id=track_id,
            shortcode=track_id,
            username=artists_str,
            user_pic=cover_url,
            caption=caption_clean,
            posted_at=int(time.time()),
            like_count=0,
            reply_count=0,
            media_type="AUDIO",
            media_items=media_items,
            duration=duration_sec,
            title=title,
            artist=artists_str,
            cover_url=cover_url
        )

    async def _resolve_audio_stream_via_ytdlp(
        self,
        search_spec: str,
        use_cookies: bool = False,
        http_session: Optional[aiohttp.ClientSession] = None,
    ) -> Optional[Dict[str, Any]]:
        """Resolve direct non-HLS audio stream URL & headers in-process via YTEngine (Innertube + V8-cached Deno JCP)."""
        ck = (
            self.cookie_file
            if (use_cookies and self.cookie_file and os.path.exists(self.cookie_file) and os.path.getsize(self.cookie_file) > 0)
            else None
        )
        try:
            meta, _err = await extract_youtube_info(
                search_spec,
                cookie_file=ck,
                require_audio_only=True,
                http_session=http_session,
                timeout=35.0,
            )
            if not meta:
                return None
            fmt = YouTubeScraper._select_best_audio_stream(meta.get("formats") or [])
            if fmt and fmt.get("url"):
                return {
                    "url": fmt["url"],
                    "ext": (fmt.get("ext") or "webm").lower(),
                    "headers": dict(fmt.get("http_headers") or {}),
                    "available_at": fmt.get("available_at"),
                    "chunk_size": int((fmt.get("downloader_options") or {}).get("http_chunk_size") or 10_485_760),
                    "is_youtube": "googlevideo.com" in fmt["url"],
                    "duration": float(meta.get("duration") or 0),
                    "thumbnail": YouTubeScraper._pick_best_thumbnail_url(meta),
                }
        except Exception as e:
            logger.warning(f"[Spotify] Resolve stream ({search_spec[:24]}) failed: {e}")
        return None

    async def _download_audio_stream(
        self,
        query: str,
        dest_path: str,
        cover_url: Optional[str] = None,
        title: str = "",
        artist: str = "",
        cover_url_coro=None,
        prepped_cover_path: Optional[str] = None,
        need_thumb: bool = True,
        encode_sem: Optional[asyncio.Semaphore] = None,
        http_session: Optional[aiohttp.ClientSession] = None,
    ) -> Dict[str, Any]:
        """
        Ultra-fast Spotify track downloader:
        1. Resolve direct audio URL (Tier 1: YouTube via Innertube + V8-cached Deno JCP, Tier 2: SoundCloud).
        2. Download audio stream via persistent 16-connection aria2c + HD cover via keep-alive aiohttp IN PARALLEL!
        3. Normalize cover via Pillow (or reuse pre-prepared album cover).
        4. Encode to MP3 320k (-compression_level 7, -c:v copy) with ID3v2.3 metadata & album art via FFmpeg.
        Returns {"ok": bool, "thumb": Optional[str], "duration": int}.
        """
        raw_cover = f"{dest_path}.raw_cover.img"
        temp_audio = None
        download_success = False
        resolved_dur = 0

        # Kick off cover lookup + download immediately in parallel with stream URL resolution!
        cover_task = None
        if not prepped_cover_path:
            if cover_url:
                cover_task = asyncio.create_task(
                    fast_http_download(cover_url, raw_cover, headers={"User-Agent": USER_AGENTS[0]}, timeout=20, session=http_session)
                )
            elif cover_url_coro is not None:
                async def _resolve_and_dl_cover():
                    u = await cover_url_coro
                    if u:
                        return await fast_http_download(u, raw_cover, headers={"User-Agent": USER_AGENTS[0]}, timeout=20, session=http_session)
                    return False
                cover_task = asyncio.create_task(_resolve_and_dl_cover())

        # --- Tier 1: Resolve YouTube direct audio URL & download via 16-conn aria2c ---
        stream_info = await self._resolve_audio_stream_via_ytdlp(f"ytsearch1:{query}", use_cookies=True, http_session=http_session)
        if not stream_info:
            # --- Tier 2: Fallback SoundCloud direct audio URL ---
            logger.info(f"[Spotify] Falling back to SoundCloud search for: {query}")
            stream_info = await self._resolve_audio_stream_via_ytdlp(f"scsearch1:{query}", use_cookies=False, http_session=http_session)

        if stream_info and stream_info.get("url"):
            resolved_dur = int(stream_info.get("duration") or 0)
            # If Spotify/Deezer didn't provide a cover URL, grab thumbnail from resolved track
            if not cover_task and stream_info.get("thumbnail"):
                cover_task = asyncio.create_task(
                    fast_http_download(stream_info["thumbnail"], raw_cover, headers={"User-Agent": USER_AGENTS[0]}, timeout=20, session=http_session)
                )
            temp_audio = f"{dest_path}.raw.{stream_info.get('ext') or 'webm'}"
            if os.path.exists(temp_audio):
                try:
                    os.remove(temp_audio)
                except OSError:
                    pass
            if stream_info.get("is_youtube"):
                ok_dl = await download_googlevideo_stream(
                    stream_info["url"],
                    temp_audio,
                    headers=stream_info.get("headers"),
                    available_at=stream_info.get("available_at"),
                    chunk_size=stream_info.get("chunk_size", 10_485_760),
                    timeout=120,
                    http_session=http_session,
                    fallback_to_aria2=True,
                )
            else:
                ok_dl = await aria2_download(
                    stream_info["url"],
                    temp_audio,
                    headers=stream_info.get("headers"),
                    connections=16,
                    timeout=120,
                )
            if ok_dl and os.path.exists(temp_audio) and os.path.getsize(temp_audio) > 10000:
                download_success = True

        # --- Safety fallback: direct yt-dlp download if stream was HLS-only or aria2 failed ---
        if not download_success:
            temp_audio = f"{dest_path}.raw.webm"
            if os.path.exists(temp_audio):
                try:
                    os.remove(temp_audio)
                except OSError:
                    pass
            js_rt = _find_js_runtime()
            for search_spec, use_ck in ((f"ytsearch1:{query}", True), (f"scsearch1:{query}", False)):
                dl_args = [
                    "yt-dlp",
                    search_spec,
                    "--no-playlist",
                    "-f", "bestaudio[format_id!*=preview]/bestaudio/best",
                    "-o", temp_audio,
                    "--remote-components", "ejs:github",
                    "--no-warnings",
                ]
                if js_rt:
                    dl_args.extend(["--js-runtimes", js_rt])
                if use_ck and self.cookie_file and os.path.exists(self.cookie_file):
                    dl_args.extend(["--cookies", self.cookie_file])
                try:
                    proc = await asyncio.create_subprocess_exec(
                        *dl_args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
                    )
                    await asyncio.wait_for(proc.communicate(), timeout=60)
                    if proc.returncode == 0 and os.path.exists(temp_audio) and os.path.getsize(temp_audio) > 10000:
                        download_success = True
                        break
                except Exception as e:
                    logger.warning(f"[Spotify] Fallback yt-dlp ({search_spec[:20]}) failed: {e}")

        # Collect cover download & normalize into crisp embedded cover + <=320x320 Telegram thumb
        full_cover, tg_thumb = None, None
        owns_full_cover = False
        if prepped_cover_path and os.path.exists(prepped_cover_path):
            full_cover = prepped_cover_path
        elif cover_task:
            try:
                cov_ok = await cover_task
                if cov_ok and os.path.exists(raw_cover):
                    prefix = os.path.splitext(os.path.basename(dest_path))[0]
                    full_cover, tg_thumb = await asyncio.to_thread(
                        prepare_audio_cover, raw_cover, os.path.dirname(dest_path) or self.download_dir, prefix
                    )
                    owns_full_cover = bool(full_cover)
                    if not need_thumb and tg_thumb and os.path.exists(tg_thumb):
                        try: os.remove(tg_thumb)
                        except OSError: pass
                        tg_thumb = None
            except Exception as e:
                logger.warning(f"[Spotify] Cover prep error: {e}")
            finally:
                if os.path.exists(raw_cover):
                    try:
                        os.remove(raw_cover)
                    except OSError:
                        pass

        if not download_success or not temp_audio or not os.path.exists(temp_audio):
            if owns_full_cover and full_cover and os.path.exists(full_cover):
                try: os.remove(full_cover)
                except OSError: pass
            if tg_thumb and os.path.exists(tg_thumb):
                try: os.remove(tg_thumb)
                except OSError: pass
            return {"ok": False, "thumb": None, "duration": 0}

        # --- Encode to MP3 320k (-compression_level 7, -c:v copy) with ID3v2.3 Metadata & Cover Art ---
        def _build_cmd(with_cover: bool) -> List[str]:
            c = ["ffmpeg", "-y", "-i", temp_audio]
            if with_cover and full_cover and os.path.exists(full_cover):
                c.extend([
                    "-i", full_cover,
                    "-map", "0:a", "-map", "1:0",
                    "-c:v", "copy",
                    "-id3v2_version", "3",
                    "-metadata:s:v", "title=Album cover",
                    "-metadata:s:v", "comment=Cover (front)",
                ])
            else:
                c.extend(["-map", "0:a", "-id3v2_version", "3"])
            c.extend([
                "-c:a", "libmp3lame",
                "-b:a", "320k",
                "-compression_level", "7",
                "-metadata", f"title={title}",
                "-metadata", f"artist={artist}",
                dest_path,
            ])
            return c

        async def _run_encode():
            proc = await asyncio.create_subprocess_exec(
                *_build_cmd(with_cover=bool(full_cover)),
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.DEVNULL,
            )
            await proc.communicate()
            ok = (proc.returncode == 0 and os.path.exists(dest_path) and os.path.getsize(dest_path) > 10000)
            if not ok and full_cover:
                proc2 = await asyncio.create_subprocess_exec(
                    *_build_cmd(with_cover=False),
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL,
                )
                await proc2.communicate()
                ok = (proc2.returncode == 0 and os.path.exists(dest_path) and os.path.getsize(dest_path) > 10000)
            return ok

        ok_enc = False
        try:
            if encode_sem is not None:
                async with encode_sem:
                    ok_enc = await _run_encode()
            else:
                ok_enc = await _run_encode()
        except Exception as e:
            logger.error(f"[Spotify] FFmpeg error: {e}")
        finally:
            cleanup_list = [temp_audio]
            if owns_full_cover and full_cover:
                cleanup_list.append(full_cover)
            for tmp_f in cleanup_list:
                if tmp_f and os.path.exists(tmp_f):
                    try:
                        os.remove(tmp_f)
                    except OSError:
                        pass

        if not ok_enc:
            if tg_thumb and os.path.exists(tg_thumb):
                try: os.remove(tg_thumb)
                except OSError: pass
            return {"ok": False, "thumb": None, "duration": 0}

        if need_thumb and not resolved_dur:
            resolved_dur = await asyncio.to_thread(_probe_audio_duration, dest_path)

        return {"ok": True, "thumb": tg_thumb, "duration": resolved_dur}

    async def download_post(self, url: str) -> Dict[str, Any]:
        """
        Download lagu dari Spotify dan simpan sebagai MP3 berkualitas tinggi (aria2c + embedded cover).
        """
        try:
            post_data = await self.get_post_info(url)
            filename = f"spotify_{post_data.shortcode}.mp3"
            full_path = os.path.join(self.download_dir, filename)

            search_query = f"{post_data.artist} - {post_data.title}"
            dl_info = await self._download_audio_stream(
                query=search_query,
                dest_path=full_path,
                cover_url=post_data.cover_url or None,
                title=post_data.title,
                artist=post_data.artist,
            )

            if dl_info.get("ok"):
                post_data.downloaded_files = [full_path]
                if not post_data.duration and dl_info.get("duration"):
                    post_data.duration = float(dl_info["duration"])
                tg_thumb = dl_info.get("thumb")
                if tg_thumb and os.path.exists(tg_thumb):
                    post_data.user_pic = tg_thumb
                out_dict = post_data.to_dict()
                out_dict["thumb"] = tg_thumb if (tg_thumb and os.path.exists(tg_thumb)) else None
                return {"success": True, "data": out_dict}
            else:
                return {
                    "success": False,
                    "error": f"Gagal mengunduh lagu '{post_data.title}' oleh '{post_data.artist}'.",
                    "error_type": "DownloadError"
                }

        except SpotifyScraperException as se:
            return {"success": False, "error": str(se), "error_type": se.__class__.__name__}
        except Exception as e:
            return {"success": False, "error": f"Internal error: {str(e)}", "error_type": "UnhandledException"}

    def _score_track_match(self, query: str, title: str, artist: str) -> float:
        """Menghitung relevansi judul dan artis terhadap query pencarian pengguna."""
        q = query.lower().strip()
        t = title.lower().strip()
        a = artist.lower().strip()
        words = [w for w in re.findall(r'\w+', q) if len(w) > 1]

        score = 0.0
        # Exact match on title (misal query "akad" -> title "Akad")
        if t == q:
            score += 3000.0
        elif t.startswith(q + ' ') or t.endswith(' ' + q) or f' {q} ' in f' {t} ':
            score += 1500.0
        elif q in t:
            score += 800.0

        # Exact match / partial match pada artist
        if a == q:
            score += 1200.0
        elif q in a:
            score += 500.0

        # Match gabungan artist + title (misal "payung teduh akad")
        combined = f"{a} {t}"
        if words and all(w in combined for w in words):
            score += 1000.0

        # Match per-kata
        for w in words:
            if w in t:
                score += 250.0
            if w in a:
                score += 150.0

        # Penalti jika sama sekali tidak mengandung kata dari query
        if words and not any(w in t or w in a for w in words):
            score = -1000.0

        return score

    async def search_and_download(self, query: str) -> Dict[str, Any]:
        """
        Mencari lagu berdasarkan query judul/kata kunci dan mengunduhnya sebagai MP3.
        Menggunakan Deezer API dengan relevansi scoring, fallback iTunes API & YouTube search.
        """
        try:
            clean_q = urllib.parse.quote(query.strip())
            title = ""
            artist = ""
            cover_url = ""
            duration = 0.0

            # 1. Cari via Deezer API dengan ranking relevansi (persistent keep-alive session)
            shared_sess = _get_aiohttp_session()
            try:
                meta_url = f"https://api.deezer.com/search?q={clean_q}&limit=25"
                async with shared_sess.get(meta_url, timeout=aiohttp.ClientTimeout(total=10)) as resp:
                    if resp.status == 200:
                        d = await resp.json()
                        candidates = []
                        for item in d.get("data", []):
                            t = item.get("title") or item.get("title_short") or ""
                            art = item.get("artist", {}).get("name") or ""
                            s = self._score_track_match(query, t, art)
                            if s > 0:
                                candidates.append((s, item.get("rank", 0), t, art, item))
                        if candidates:
                            candidates.sort(key=lambda x: (x[0], x[1]), reverse=True)
                            top = candidates[0]
                            title = top[2]
                            artist = top[3]
                            top_item = top[4]
                            cover_url = top_item.get("album", {}).get("cover_xl") or top_item.get("album", {}).get("cover_big") or ""
                            duration = float(top_item.get("duration", 0))
            except Exception as e:
                logger.warning(f"[Spotify] Deezer search error: {e}")

            # 2. Fallback ke iTunes Search API jika Deezer tidak menemukan hasil relevan
            if not title:
                try:
                    itunes_url = f"https://itunes.apple.com/search?term={clean_q}&entity=song&limit=15"
                    async with shared_sess.get(itunes_url, timeout=aiohttp.ClientTimeout(total=10)) as resp:
                        if resp.status == 200:
                            idat = await resp.json()
                            i_candidates = []
                            for item in idat.get("results", []):
                                t = item.get("trackName") or ""
                                art = item.get("artistName") or ""
                                s = self._score_track_match(query, t, art)
                                if s > 0:
                                    i_candidates.append((s, t, art, item))
                            if i_candidates:
                                i_candidates.sort(key=lambda x: x[0], reverse=True)
                                top = i_candidates[0]
                                title = top[1]
                                artist = top[2]
                                raw_cover = top[3].get("artworkUrl100") or ""
                                cover_url = raw_cover.replace("100x100bb.jpg", "1000x1000bb.jpg")
                                dur_ms = top[3].get("trackTimeMillis", 0)
                                duration = round(dur_ms / 1000.0, 1)
                except Exception as e:
                    logger.warning(f"[Spotify] iTunes search fallback error: {e}")

            # 3. Fallback ke YouTube search metadata in-process jika kedua API di atas tidak ada
            if not title:
                try:
                    ck = self.cookie_file if (self.cookie_file and os.path.exists(self.cookie_file)) else None
                    info, _ = await extract_youtube_info(f"ytsearch1:{query}", cookie_file=ck, require_audio_only=True, http_session=shared_sess, timeout=15.0)
                    if info:
                        full_t = info.get("title", "")
                        duration = float(info.get("duration", 0))
                        cover_url = info.get("thumbnail", "")
                        if " - " in full_t:
                            parts = full_t.split(" - ", 1)
                            artist = parts[0].strip()
                            title = re.sub(r'\(.*?\)|\[.*?\]', '', parts[1]).strip()
                        else:
                            title = re.sub(r'\(.*?\)|\[.*?\]', '', full_t).strip()
                            artist = info.get("uploader") or info.get("channel") or "Artist"
                except Exception as e:
                    logger.warning(f"[Spotify] YouTube meta fallback error: {e}")

            if not title:
                title = query.strip().title()
                artist = "Spotify Artist"

            safe_name = re.sub(r'[^a-zA-Z0-9_-]', '_', f"{artist}_{title}")[:40]
            filename = f"spotify_search_{safe_name}_{int(time.time())}.mp3"
            full_path = os.path.join(self.download_dir, filename)

            search_query = f"{artist} - {title}" if artist != "Spotify Artist" else query
            dl_info = await self._download_audio_stream(
                query=search_query,
                dest_path=full_path,
                cover_url=cover_url or None,
                title=title,
                artist=artist,
            )

            if dl_info.get("ok") and os.path.exists(full_path) and os.path.getsize(full_path) > 10000:
                tg_thumb = dl_info.get("thumb")
                final_dur = duration or float(dl_info.get("duration") or 0)
                return {
                    "success": True,
                    "data": {
                        "title": title,
                        "artist": artist,
                        "duration": final_dur,
                        "thumb": tg_thumb if (tg_thumb and os.path.exists(tg_thumb)) else None,
                        "downloaded_files": [full_path],
                    }
                }
            else:
                return {
                    "success": False,
                    "error": f"Lagu '{query}' tidak ditemukan atau gagal diunduh via Spotify."
                }
        except Exception as e:
            return {"success": False, "error": f"Error Spotify search: {str(e)}"}

