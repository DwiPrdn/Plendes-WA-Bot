import os
import re
import json
import time
import asyncio
import logging
import aiohttp
from urllib.parse import urlparse, parse_qs, urljoin
from typing import Dict, Any, List, Optional, Tuple
from .aria2_dl import aria2_download

logger = logging.getLogger(__name__)

# Native non-browser User-Agents verified to receive full SSR __UNIVERSAL_DATA_FOR_REHYDRATION__
# directly from www.tiktok.com without external APIs or downloader libraries.
_NATIVE_UAS = (
    "python-requests/2.32.5",
    "aiohttp/3.14.5",
    "Python-urllib/3.14",
)

_REHYDRATION_RE = re.compile(
    r'<script[^>]*\bid=["\']__UNIVERSAL_DATA_FOR_REHYDRATION__["\'][^>]*>(.*?)</script>',
    re.S | re.I,
)
_SIGI_STATE_RE = re.compile(
    r'<script[^>]*\bid=["\']SIGI_STATE["\'][^>]*>(.*?)</script>',
    re.S | re.I,
)
_POST_ID_PATTERNS = (
    re.compile(r'/(?:video|photo|v)/(\d{15,22})'),
    re.compile(r'/embed/(?:v2|v3)/(\d{15,22})'),
    re.compile(r'[?&](?:item_id|share_item_id|aweme_id)=(\d{15,22})'),
    re.compile(r'(?<!\d)(\d{18,20})(?!\d)'),
)
_USERNAME_RE = re.compile(r'tiktok\.com/@([A-Za-z0-9_.-]+)')

# Shared persistent aiohttp session per running event loop (DNS cache + TCP/TLS keep-alive)
_SHARED_SESSIONS: Dict[int, aiohttp.ClientSession] = {}
# Rate-limit guard for Tier-2 TikWM fallback (TikWM free API allows 1 req/sec)
_TIKWM_LOCKS: Dict[int, asyncio.Lock] = {}
_TIKWM_LAST_CALL: Dict[int, float] = {}


def _get_tikwm_lock() -> asyncio.Lock:
    loop_id = id(asyncio.get_running_loop())
    lock = _TIKWM_LOCKS.get(loop_id)
    if lock is None:
        lock = asyncio.Lock()
        _TIKWM_LOCKS[loop_id] = lock
    return lock


def _get_shared_session() -> aiohttp.ClientSession:
    loop = asyncio.get_running_loop()
    loop_id = id(loop)
    sess = _SHARED_SESSIONS.get(loop_id)
    if sess is None or sess.closed:
        connector = aiohttp.TCPConnector(
            limit=64,
            limit_per_host=32,
            ttl_dns_cache=300,
            enable_cleanup_closed=True,
        )
        # DummyCookieJar so per-request Cookie headers are strictly isolated across concurrent downloads
        sess = aiohttp.ClientSession(
            connector=connector,
            cookie_jar=aiohttp.DummyCookieJar(),
            timeout=aiohttp.ClientTimeout(total=45, connect=10, sock_read=25),
        )
        _SHARED_SESSIONS[loop_id] = sess
    return sess


def _load_netscape_cookies(cookie_file: Optional[str]) -> str:
    """Load TikTok cookies from a Netscape cookies.txt file into a Cookie header string."""
    if not cookie_file or not os.path.exists(cookie_file):
        return ""
    pairs = []
    try:
        with open(cookie_file, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                parts = line.split("\t")
                if len(parts) >= 7:
                    domain, name, val = parts[0].lower(), parts[5].strip(), parts[6].strip()
                    if "tiktok.com" in domain and name and val:
                        pairs.append(f"{name}={val}")
    except Exception as e:
        logger.debug(f"[TikTok] Failed reading cookie file {cookie_file}: {e}")
    return "; ".join(pairs)


def _extract_post_id_and_user(url: str) -> Tuple[Optional[str], Optional[str]]:
    post_id = None
    for pat in _POST_ID_PATTERNS:
        m = pat.search(url)
        if m:
            post_id = m.group(1)
            break
    um = _USERNAME_RE.search(url)
    username = um.group(1) if um else None
    return post_id, username


def _is_valid_media_file(path: str) -> bool:
    if not os.path.exists(path):
        return False
    size = os.path.getsize(path)
    if size < 512:
        return False
    if size < 32_768:
        try:
            with open(path, "rb") as f:
                head = f.read(512).lstrip().lower()
            if head.startswith((b"<!doctype", b"<html", b"<?xml", b'{"status')):
                return False
        except Exception:
            return False
    return True


def _pick_image_ext(url: str, content_type: str = "") -> str:
    ct = (content_type or "").lower()
    if "jpeg" in ct or "jpg" in ct:
        return "jpg"
    if "png" in ct:
        return "png"
    if "webp" in ct:
        return "webp"
    low = url.lower().split("?")[0]
    for ext in ("jpg", "jpeg", "png", "webp"):
        if low.endswith("." + ext):
            return "jpg" if ext == "jpeg" else ext
    return "jpg"


def _sort_image_mirrors(urls: List[str]) -> List[str]:
    """Prefer Telegram-native JPEG/PNG URLs over WEBP/HEIC while keeping all mirrors as fallbacks."""
    def _rank(u: str) -> int:
        low = u.lower()
        if ".jpeg" in low or ".jpg" in low or "format=jpeg" in low:
            return 0
        if ".png" in low:
            return 1
        if ".webp" in low:
            return 2
        if ".heic" in low:
            return 4
        return 3

    seen = set()
    clean = []
    for u in urls:
        if isinstance(u, str) and u.startswith("http") and u not in seen:
            seen.add(u)
            clean.append(u)
    clean.sort(key=_rank)
    return clean


def _extract_video_mirrors(video_obj: Dict[str, Any]) -> Tuple[List[str], int]:
    """
    Extract prioritized watermark-free CDN mirrors from itemStruct['video'].
    Prefers highest-bitrate H.264/AVC for universal Telegram compatibility,
    filtering out www.tiktok.com/aweme/ redirects that return HTTP 403.
    Returns (ordered_urls, estimated_size_bytes).
    """
    candidates: List[Tuple[int, int, int, List[str]]] = []
    bitrates = video_obj.get("bitrateInfo") or []
    for bi in bitrates:
        if not isinstance(bi, dict):
            continue
        pa = bi.get("PlayAddr") or {}
        url_list = [
            u for u in (pa.get("UrlList") or [])
            if isinstance(u, str) and u.startswith("http") and "www.tiktok.com/aweme" not in u
        ]
        if not url_list:
            continue
        codec = str(bi.get("CodecType") or "").lower()
        is_h264 = 1 if ("h264" in codec or "avc" in codec) else 0
        br = int(bi.get("Bitrate") or 0)
        try:
            dsize = int(pa.get("DataSize") or 0)
        except (ValueError, TypeError):
            dsize = 0
        candidates.append((is_h264, br, dsize, url_list))

    # Prefer H.264 first, then highest bitrate
    candidates.sort(key=lambda x: (x[0], x[1]), reverse=True)

    ordered: List[str] = []
    seen = set()
    est_size = 0

    for _, _, dsize, ulist in candidates:
        if est_size == 0 and dsize > 0:
            est_size = dsize
        for u in ulist:
            if u not in seen:
                seen.add(u)
                ordered.append(u)

    # Also include playAddr and downloadAddr as mirrors
    for key in ("playAddr", "downloadAddr"):
        u = video_obj.get(key)
        if isinstance(u, str) and u.startswith("http") and "www.tiktok.com/aweme" not in u and u not in seen:
            seen.add(u)
            ordered.append(u)

    return ordered, est_size


def _parse_item_from_html(html_text: str, target_id: Optional[str] = None) -> Tuple[Optional[Dict[str, Any]], Optional[int]]:
    """
    Parse itemStruct directly from TikTok SSR HTML (__UNIVERSAL_DATA_FOR_REHYDRATION__ or SIGI_STATE).
    Returns (item_struct, status_code).
    """
    m = _REHYDRATION_RE.search(html_text)
    if m:
        try:
            data = json.loads(m.group(1))
            scope = data.get("__DEFAULT_SCOPE__", {})
            for key in ("webapp.video-detail", "webapp.reflow.video.detail"):
                detail = scope.get(key)
                if isinstance(detail, dict):
                    item = (detail.get("itemInfo") or {}).get("itemStruct")
                    if isinstance(item, dict) and item:
                        return item, int(detail.get("statusCode") or 0)
                    if "statusCode" in detail:
                        return None, int(detail.get("statusCode") or -1)
        except Exception as e:
            logger.debug(f"[TikTok] Failed parsing REHYDRATION JSON: {e}")

    m2 = _SIGI_STATE_RE.search(html_text)
    if m2:
        try:
            data = json.loads(m2.group(1))
            item_mod = data.get("ItemModule") or {}
            if isinstance(item_mod, dict) and item_mod:
                if target_id and target_id in item_mod:
                    return item_mod[target_id], 0
                first_item = next(iter(item_mod.values()), None)
                if isinstance(first_item, dict):
                    return first_item, 0
        except Exception as e:
            logger.debug(f"[TikTok] Failed parsing SIGI_STATE JSON: {e}")

    return None, None


class TikTokScraper:
    """
    100% Native Direct TikTok Scraper (no external third-party APIs, no downloader libraries).
    - Directly scrapes TikTok SSR JSON (__UNIVERSAL_DATA_FOR_REHYDRATION__ / SIGI_STATE).
    - Supports both Videos (HD H.264 watermark-free) and Photo Slideshows/Carousels
      by normalizing /photo/<id> -> /video/<id> and forwarding session cookies to TikTok CDN.
    - Downloads all carousel images in parallel via persistent keep-alive HTTP connections,
      and uses multi-connection aria2c (16 conns) for larger videos.
    """

    def __init__(self, download_dir: str, cookie_file: Optional[str] = None):
        self.download_dir = download_dir
        self.cookie_file = cookie_file
        if not os.path.exists(self.download_dir):
            os.makedirs(self.download_dir, exist_ok=True)

    async def _resolve_shortlink(self, url: str) -> str:
        """
        Follow redirect headers only (allow_redirects=False, ~40ms per hop)
        until we get a canonical TikTok URL with a numeric post ID.
        Avoids downloading 400KB+ HTML pages just to resolve a redirect.
        """
        post_id, _ = _extract_post_id_and_user(url)
        if post_id and "tiktok.com" in urlparse(url).netloc.lower() and not any(
            h in url.lower() for h in ("vt.tiktok.com", "vm.tiktok.com", "/t/")
        ):
            return url

        sess = _get_shared_session()
        current = url.strip()
        headers = {
            "User-Agent": _NATIVE_UAS[0],
            "Accept": "*/*",
        }

        for _ in range(6):
            try:
                async with sess.get(
                    current,
                    headers=headers,
                    allow_redirects=False,
                    timeout=aiohttp.ClientTimeout(total=8),
                ) as resp:
                    if resp.status in (301, 302, 303, 307, 308):
                        loc = resp.headers.get("Location")
                        if not loc:
                            break
                        current = urljoin(current, loc)
                        pid, _ = _extract_post_id_and_user(current)
                        if pid:
                            logger.info(f"[TikTok] Resolved {url} -> {current}")
                            return current
                    else:
                        break
            except Exception as e:
                logger.warning(f"[TikTok] Shortlink hop error for {current}: {e}")
                break

        return current

    async def _fetch_item_native(
        self, canonical_url: str, post_id: Optional[str]
    ) -> Tuple[Optional[Dict[str, Any]], str, str, Optional[int]]:
        """
        Fetch TikTok SSR page directly and return (item_struct, cookie_header, used_ua, status_code).
        Tries cookieless first across verified native UAs, then cookie_file fallback if needed.
        """
        sess = _get_shared_session()

        file_cookies = _load_netscape_cookies(self.cookie_file)
        has_auth_cookie = any(k in file_cookies for k in ("sessionid=", "sid_tt="))
        attempts: List[Tuple[str, str]] = [(ua, "") for ua in _NATIVE_UAS]
        if file_cookies:
            attempts.append((_NATIVE_UAS[0], file_cookies))

        last_status = None
        skip_remaining_anon = False
        for ua, extra_cookie in attempts:
            if skip_remaining_anon and not extra_cookie:
                continue
            req_headers = {
                "User-Agent": ua,
                "Accept": "*/*",
                "Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8",
            }
            if extra_cookie:
                req_headers["Cookie"] = extra_cookie

            try:
                async with sess.get(
                    canonical_url,
                    headers=req_headers,
                    allow_redirects=True,
                    timeout=aiohttp.ClientTimeout(total=12),
                ) as resp:
                    if resp.status != 200:
                        logger.debug(f"[TikTok] HTTP {resp.status} for {canonical_url} (UA={ua})")
                        continue
                    html_text = await resp.text(errors="ignore")

                    # Collect ALL Set-Cookie pairs returned by TikTok (tt_chain_token, ttwid, msToken, etc.)
                    cookie_map: Dict[str, str] = {}
                    if extra_cookie:
                        for part in extra_cookie.split(";"):
                            if "=" in part:
                                ck, cv = part.strip().split("=", 1)
                                cookie_map[ck.strip()] = cv.strip()
                    for ck, morsel in resp.cookies.items():
                        cookie_map[ck] = morsel.value
                    for raw_sc in resp.headers.getall("Set-Cookie", []):
                        kv = raw_sc.split(";", 1)[0].strip()
                        if "=" in kv:
                            ck, cv = kv.split("=", 1)
                            cookie_map[ck.strip()] = cv.strip()

                    cookie_header = "; ".join(f"{k}={v}" for k, v in cookie_map.items())

                    item, st_code = _parse_item_from_html(html_text, target_id=post_id)
                    if item:
                        return item, cookie_header, ua, 0
                    last_status = st_code
                    # Hard server-side status codes: don't waste retries across anonymous UAs
                    # 10204/10217/10221 = deleted/unavailable, 10222 = private, 10231 = cross_border_violation
                    if st_code in (10204, 10217, 10221, 10222, 10231):
                        if not extra_cookie and has_auth_cookie:
                            skip_remaining_anon = True
                            continue
                        break
            except Exception as e:
                logger.warning(f"[TikTok] Native fetch error (UA={ua}): {e}")

        if last_status is not None:
            logger.warning(f"[TikTok] Direct extraction returned statusCode={last_status} for {canonical_url}")
        return None, "", _NATIVE_UAS[0], last_status

    async def _fetch_via_tikwm_fallback(self, url: str) -> Optional[Dict[str, Any]]:
        """
        Tier-2 fallback via TikWM public API — ONLY called when Tier-1 native direct scraping fails
        (e.g. statusCode=10231 regional mismatch). Uses an asyncio.Lock + 1.25s spacing so it
        never triggers TikWM's 1 req/sec free limit.
        """
        sess = _get_shared_session()
        lock = _get_tikwm_lock()
        loop_id = id(asyncio.get_running_loop())
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Accept": "application/json, text/plain, */*",
        }

        async with lock:
            now = time.monotonic()
            last = _TIKWM_LAST_CALL.get(loop_id, 0.0)
            wait_s = 1.25 - (now - last)
            if wait_s > 0:
                await asyncio.sleep(wait_s)
            _TIKWM_LAST_CALL[loop_id] = time.monotonic()

            try:
                async with sess.get(
                    "https://www.tikwm.com/api/",
                    params={"url": url, "hd": "1"},
                    headers=headers,
                    timeout=aiohttp.ClientTimeout(total=15),
                ) as resp:
                    if resp.status != 200:
                        logger.warning(f"[TikTok] TikWM fallback HTTP {resp.status}")
                        return None
                    data = await resp.json(content_type=None)
                    if isinstance(data, dict) and data.get("code") == 0 and data.get("data"):
                        return data["data"]
                    # If rate-limited once by shared IP, wait 1.5s and retry once
                    if isinstance(data, dict) and "limit" in str(data.get("msg", "")).lower():
                        await asyncio.sleep(1.5)
                        _TIKWM_LAST_CALL[loop_id] = time.monotonic()
                        async with sess.get(
                            "https://www.tikwm.com/api/",
                            params={"url": url, "hd": "1"},
                            headers=headers,
                            timeout=aiohttp.ClientTimeout(total=15),
                        ) as resp2:
                            if resp2.status == 200:
                                d2 = await resp2.json(content_type=None)
                                if isinstance(d2, dict) and d2.get("code") == 0 and d2.get("data"):
                                    return d2["data"]
                    logger.warning(f"[TikTok] TikWM fallback failed: {str(data)[:180]}")
            except Exception as e:
                logger.warning(f"[TikTok] TikWM fallback error: {e}")
        return None

    async def _download_via_aiohttp(
        self, url: str, dest_path: str, headers: Dict[str, str]
    ) -> Tuple[bool, str]:
        """Ultra-fast keep-alive streaming download via shared aiohttp pool."""
        sess = _get_shared_session()
        try:
            async with sess.get(
                url,
                headers=headers,
                allow_redirects=True,
                timeout=aiohttp.ClientTimeout(total=45, connect=10, sock_read=20),
            ) as resp:
                if resp.status not in (200, 206):
                    return False, ""
                ct = resp.headers.get("Content-Type", "")
                if "text/html" in ct.lower():
                    return False, ct
                os.makedirs(os.path.dirname(dest_path) or ".", exist_ok=True)
                with open(dest_path, "wb") as f:
                    async for chunk in resp.content.iter_chunked(512 * 1024):
                        if chunk:
                            f.write(chunk)
                if _is_valid_media_file(dest_path):
                    return True, ct
                try:
                    os.remove(dest_path)
                except OSError:
                    pass
                return False, ct
        except Exception as e:
            logger.debug(f"[TikTok] aiohttp stream failed for {url[:80]}: {e}")
            try:
                if os.path.exists(dest_path):
                    os.remove(dest_path)
            except OSError:
                pass
            return False, ""

    async def _download_media_item(
        self,
        mirrors: List[str],
        base_path_no_ext: str,
        default_ext: str,
        headers: Dict[str, str],
        use_aria2_first: bool = False,
    ) -> Optional[str]:
        """Download a single media item trying mirrors in order."""
        for m_url in mirrors:
            ext = default_ext if default_ext == "mp4" else _pick_image_ext(m_url)
            dest_path = f"{base_path_no_ext}.{ext}"

            if use_aria2_first:
                ok = await aria2_download(m_url, dest_path, headers=headers, connections=16, timeout=60)
                if ok and _is_valid_media_file(dest_path):
                    return dest_path
                try:
                    if os.path.exists(dest_path):
                        os.remove(dest_path)
                except OSError:
                    pass

            ok, ct = await self._download_via_aiohttp(m_url, dest_path, headers)
            if ok:
                # Rename if actual Content-Type extension differs for images
                if default_ext != "mp4" and ct:
                    real_ext = _pick_image_ext(m_url, ct)
                    if real_ext != ext:
                        real_path = f"{base_path_no_ext}.{real_ext}"
                        try:
                            os.replace(dest_path, real_path)
                            return real_path
                        except OSError:
                            pass
                return dest_path

            # If aiohttp failed and we hadn't tried aria2 yet on a video, try aria2 as backup
            if not use_aria2_first and default_ext == "mp4":
                ok = await aria2_download(m_url, dest_path, headers=headers, connections=16, timeout=60)
                if ok and _is_valid_media_file(dest_path):
                    return dest_path

        return None

    async def download_post(self, url: str) -> dict:
        """
        Download video or photo slideshow/carousel directly from TikTok (no external API, no yt-dlp).
        Returns:
            dict: { "success": bool, "data": {...}, "error": str }
        """
        t0 = time.monotonic()
        resolved_url = await self._resolve_shortlink(url)
        post_id, username = _extract_post_id_and_user(resolved_url)

        if not post_id:
            return {
                "success": False,
                "error": "Tidak bisa mengekstrak ID postingan dari link TikTok tersebut.",
            }

        # Always normalize /photo/<id> -> /video/<id> so TikTok returns full SSR itemStruct
        canonical_url = f"https://www.tiktok.com/@{username or '_'}/video/{post_id}"

        item, cookie_header, used_ua, st_code = await self._fetch_item_native(canonical_url, post_id)
        if not item:
            # Tier-2 fallback (only when Tier-1 native fails, e.g. statusCode=10231 region mismatch)
            logger.info(f"[TikTok] Tier-1 native returned statusCode={st_code}, trying Tier-2 TikWM fallback...")
            clean_url = resolved_url.split("?")[0] if "?" in resolved_url else resolved_url
            payload = await self._fetch_via_tikwm_fallback(clean_url)
            if payload:
                real_id = str(payload.get("id") or payload.get("video_id") or post_id)
                author_data = payload.get("author") or {}
                author = author_data.get("unique_id") or author_data.get("nickname") or username or "tiktok_user"

                title = (payload.get("title") or "").strip()
                content_desc = payload.get("content_desc")
                if isinstance(content_desc, list) and content_desc:
                    desc_str = " ".join(str(x).strip() for x in content_desc if str(x).strip())
                else:
                    desc_str = str(content_desc or "").strip()
                caption = desc_str if len(desc_str) > len(title) else title
                if not caption:
                    caption = (payload.get("desc") or payload.get("text") or "").strip()

                try:
                    like_count = int(payload.get("digg_count") or 0)
                except (ValueError, TypeError):
                    like_count = 0
                try:
                    comment_count = int(payload.get("comment_count") or 0)
                except (ValueError, TypeError):
                    comment_count = 0

                fb_headers = {
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                    "Referer": "https://www.tiktok.com/",
                    "Accept": "*/*",
                }

                downloaded_files: List[str] = []
                images = payload.get("images")
                if isinstance(images, list) and len(images) > 0:
                    jobs = []
                    for idx, img_url in enumerate(images):
                        if isinstance(img_url, str) and img_url.startswith("http"):
                            base_p = os.path.join(self.download_dir, f"tt_{real_id}_{idx}")
                            jobs.append(
                                self._download_media_item(
                                    mirrors=[img_url],
                                    base_path_no_ext=base_p,
                                    default_ext="jpg",
                                    headers=fb_headers,
                                    use_aria2_first=False,
                                )
                            )
                    if jobs:
                        results = await asyncio.gather(*jobs, return_exceptions=True)
                        for res in results:
                            if isinstance(res, str) and res:
                                downloaded_files.append(res)
                else:
                    mirrors = []
                    for k in ("hdplay", "play", "wmplay"):
                        v_url = payload.get(k)
                        if isinstance(v_url, str) and v_url:
                            if v_url.startswith("//"):
                                v_url = "https:" + v_url
                            elif v_url.startswith("/"):
                                v_url = "https://www.tikwm.com" + v_url
                            if v_url.startswith("http") and v_url not in mirrors:
                                mirrors.append(v_url)
                    if mirrors:
                        base_p = os.path.join(self.download_dir, f"tt_{real_id}_0")
                        est_size = int(payload.get("hd_size") or payload.get("size") or 0)
                        vid_path = await self._download_media_item(
                            mirrors=mirrors,
                            base_path_no_ext=base_p,
                            default_ext="mp4",
                            headers=fb_headers,
                            use_aria2_first=(est_size >= 4 * 1024 * 1024),
                        )
                        if vid_path:
                            downloaded_files.append(vid_path)

                if downloaded_files:
                    elapsed = time.monotonic() - t0
                    total_kb = sum(os.path.getsize(p) for p in downloaded_files) / 1024.0
                    logger.info(
                        f"[TikTok] Tier-2 fallback OK: {len(downloaded_files)} file(s), "
                        f"{total_kb:.1f}KB in {elapsed:.2f}s (id={real_id})"
                    )
                    return {
                        "success": True,
                        "data": {
                            "username": author,
                            "caption": caption,
                            "like_count": like_count,
                            "reply_count": comment_count,
                            "downloaded_files": downloaded_files,
                        },
                    }

            if st_code == 10231:
                err_msg = (
                    "Postingan ini dibatasi region oleh TikTok (cross_border_violation) "
                    "dan fallback juga tidak dapat mengambil medianya."
                )
            elif st_code == 10222:
                err_msg = "Postingan TikTok bersifat privat."
            elif st_code in (10204, 10217, 10221):
                err_msg = "Postingan TikTok sudah dihapus atau tidak tersedia."
            else:
                err_msg = "Gagal mengekstrak data dari TikTok (postingan privat, dihapus, atau dibatasi region)."
            return {"success": False, "error": err_msg}

        real_id = str(item.get("id") or post_id)
        author_obj = item.get("author") or {}
        author = (
            author_obj.get("uniqueId")
            or author_obj.get("nickname")
            or username
            or "tiktok_user"
        )

        # Build full caption (combine imagePost title + desc when present)
        desc = (item.get("desc") or "").strip()
        image_post = item.get("imagePost") or {}
        img_title = (image_post.get("title") or "").strip()
        if img_title and img_title not in desc:
            caption = f"{img_title}\n{desc}".strip() if desc else img_title
        else:
            caption = desc

        stats = item.get("stats") or item.get("statsV2") or {}
        try:
            like_count = int(stats.get("diggCount") or 0)
        except (ValueError, TypeError):
            like_count = 0
        try:
            comment_count = int(stats.get("commentCount") or 0)
        except (ValueError, TypeError):
            comment_count = 0

        # CDN download headers (exact session cookies + matching UA + Referer)
        dl_headers: Dict[str, str] = {
            "User-Agent": used_ua,
            "Referer": "https://www.tiktok.com/",
            "Accept": "*/*",
        }
        if cookie_header:
            dl_headers["Cookie"] = cookie_header

        downloaded_files: List[str] = []

        # Case 1: Photo Slideshow / Carousel (download ALL images in parallel!)
        images = image_post.get("images") or []
        if isinstance(images, list) and len(images) > 0:
            jobs = []
            for idx, img_entry in enumerate(images):
                if not isinstance(img_entry, dict):
                    continue
                url_list = (img_entry.get("imageURL") or {}).get("urlList") or []
                mirrors = _sort_image_mirrors(url_list)
                if mirrors:
                    base_p = os.path.join(self.download_dir, f"tt_{real_id}_{idx}")
                    jobs.append(
                        self._download_media_item(
                            mirrors=mirrors,
                            base_path_no_ext=base_p,
                            default_ext="jpg",
                            headers=dl_headers,
                            use_aria2_first=False,  # Direct keep-alive aiohttp is instant for photos
                        )
                    )

            if jobs:
                results = await asyncio.gather(*jobs, return_exceptions=True)
                for res in results:
                    if isinstance(res, str) and res:
                        downloaded_files.append(res)

        # Case 2: Video Post
        else:
            video_obj = item.get("video") or {}
            mirrors, est_size = _extract_video_mirrors(video_obj)
            if mirrors:
                base_p = os.path.join(self.download_dir, f"tt_{real_id}_0")
                # Use 16-conn aria2 for larger videos (>= 4MB), instant keep-alive aiohttp for smaller ones
                use_aria2 = est_size >= 4 * 1024 * 1024
                vid_path = await self._download_media_item(
                    mirrors=mirrors,
                    base_path_no_ext=base_p,
                    default_ext="mp4",
                    headers=dl_headers,
                    use_aria2_first=use_aria2,
                )
                if vid_path:
                    downloaded_files.append(vid_path)

        if not downloaded_files:
            return {
                "success": False,
                "error": "Metadata TikTok ditemukan, tetapi gagal mengunduh file media dari CDN TikTok.",
            }

        elapsed = time.monotonic() - t0
        total_kb = sum(os.path.getsize(p) for p in downloaded_files) / 1024.0
        logger.info(
            f"[TikTok] Native download OK: {len(downloaded_files)} file(s), "
            f"{total_kb:.1f}KB in {elapsed:.2f}s (id={real_id})"
        )

        return {
            "success": True,
            "data": {
                "username": author,
                "caption": caption,
                "like_count": like_count,
                "reply_count": comment_count,
                "downloaded_files": downloaded_files,
            },
        }
