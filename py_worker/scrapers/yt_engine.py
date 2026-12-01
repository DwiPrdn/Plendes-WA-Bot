"""
High-speed in-process YouTube / yt-dlp extraction engine.

Key optimizations over repeated `yt-dlp -J` subprocess spawning:
1. Persistent V8-cached Deno JS Challenge Provider (`FastDenoJCP`):
   - Registers via yt-dlp's official `@register_provider` / `@register_preference` plugin API.
   - Keeps ONE long-lived Deno worker process with `yt_dlp_ejs` lib+core loaded in V8 and
     caches the preprocessed YouTube player AST inside V8 memory (LRU max 8 players).
   - Cuts YouTube JS challenge solving from ~2,560ms -> ~40ms (~60x faster) and cuts CPU
     usage by >98% during concurrent Spotify playlist downloads.
2. Thread-local persistent `yt_dlp.YoutubeDL` instances on a dedicated ThreadPoolExecutor:
   - Eliminates ~500ms Python + extractor import overhead per request and keeps HTTP/TLS
     connections warm across calls.
   - Automatically invalidates cached instances if the cookie file changes on disk.
   - Fast primary profile (`web_creator` + `player_skip=['webpage']` + `skip=['translated_subs','hls','dash']`)
     returning full 144p..4K formats + complete metadata, with automatic multi-client fallback.
3. Fast direct YouTube Innertube Search (`innertube_search_video_id`):
   - Resolves `ytsearch1:<query>` to top videoId in ~0.4-0.6s via persistent keep-alive HTTP
     instead of ~1.8s via yt-dlp's web client config + playlist search pipeline.
"""
import os
import json
import glob
import atexit
import shutil
import asyncio
import logging
import tempfile
import threading
import collections
import subprocess
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, List, Optional, Tuple

import aiohttp

from .aria2_dl import _get_aiohttp_session

try:
    import orjson as _orjson
except ImportError:
    _orjson = None

logger = logging.getLogger("YTEngine")

_JS_RUNTIME_CACHE: Optional[Tuple[str, str]] = None
_JS_RUNTIME_CHECKED = False


def find_js_runtime_pair() -> Optional[Tuple[str, str]]:
    """Auto-detect JS runtime as (name, executable_path), cached after first lookup."""
    global _JS_RUNTIME_CACHE, _JS_RUNTIME_CHECKED
    if _JS_RUNTIME_CHECKED:
        return _JS_RUNTIME_CACHE
    candidates = [
        ("deno", shutil.which("deno")),
        ("deno", os.path.expanduser("~/.deno/bin/deno")),
        ("deno", "/root/.deno/bin/deno"),
        ("deno", "/usr/local/bin/deno"),
        ("deno", "/usr/bin/deno"),
        *[("deno", p) for p in sorted(glob.glob("/home/*/.deno/bin/deno"))],
        ("bun", shutil.which("bun")),
        ("bun", os.path.expanduser("~/.bun/bin/bun")),
        *[("bun", p) for p in sorted(glob.glob("/home/*/.bun/bin/bun"))],
        ("node", shutil.which("node")),
        ("node", "/usr/bin/node"),
        ("node", "/usr/local/bin/node"),
    ]
    for nvm_node in sorted(glob.glob("/home/*/.nvm/versions/node/*/bin/node"), reverse=True):
        candidates.append(("node", nvm_node))

    for rt_name, path in candidates:
        if path and os.path.isfile(path) and os.access(path, os.X_OK):
            _JS_RUNTIME_CACHE = (rt_name, path)
            _JS_RUNTIME_CHECKED = True
            return _JS_RUNTIME_CACHE
    _JS_RUNTIME_CHECKED = True
    return None


def _dumps_line(obj: dict) -> str:
    if _orjson is not None:
        return _orjson.dumps(obj).decode("utf-8") + "\n"
    return json.dumps(obj, separators=(",", ":")) + "\n"


def _loads_str(s: str) -> dict:
    if _orjson is not None:
        return _orjson.loads(s)
    return json.loads(s)


# =====================================================================
# --- [ PERSISTENT V8-CACHED DENO EJS SOLVER ] ---
# =====================================================================

_DENO_DRIVER_TAIL = r'''
const _dec = new TextDecoder();
const _enc = new TextEncoder();
const _reader = Deno.stdin.readable.getReader();
const _preCache = new Map();
const _MAX_CACHE = 8;
let _buf = "";

async function _writeAll(bytes) {
  let off = 0;
  while (off < bytes.length) {
    off += await Deno.stdout.write(bytes.subarray(off));
  }
}

while (true) {
  const { value, done } = await _reader.read();
  if (done) break;
  _buf += _dec.decode(value, { stream: true });
  let nl;
  while ((nl = _buf.indexOf("\n")) !== -1) {
    const line = _buf.slice(0, nl).trim();
    _buf = _buf.slice(nl + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.mode === "ping") {
        await _writeAll(_enc.encode('{"type":"pong"}\n'));
        continue;
      }
      let req;
      if (msg.mode === "cached") {
        const pre = _preCache.get(msg.player_url);
        if (!pre) {
          await _writeAll(_enc.encode('{"type":"miss"}\n'));
          continue;
        }
        req = { type: "preprocessed", preprocessed_player: pre, requests: msg.requests };
      } else {
        req = { type: "player", player: msg.player, requests: msg.requests, output_preprocessed: true };
      }
      const res = jsc(req);
      if (res && res.preprocessed_player && msg.player_url) {
        if (_preCache.size >= _MAX_CACHE) {
          const oldest = _preCache.keys().next().value;
          _preCache.delete(oldest);
        }
        _preCache.set(msg.player_url, res.preprocessed_player);
        delete res.preprocessed_player;
      }
      await _writeAll(_enc.encode(JSON.stringify(res) + "\n"));
    } catch (e) {
      await _writeAll(_enc.encode(JSON.stringify({ type: "error", error: String(e) }) + "\n"));
    }
  }
}
'''


class _PersistentDenoDaemon:
    """Long-lived Deno worker with in-V8 preprocessed player AST cache."""

    def __init__(self, deno_path: str, lib_code: str, core_code: str):
        self.deno_path = deno_path
        self.lib_code = lib_code
        self.core_code = core_code
        self._lock = threading.Lock()
        self._cached_urls: set = set()
        self._script_path: Optional[str] = None
        self.proc: Optional[subprocess.Popen] = None
        self._start_locked()

    def _start_locked(self) -> None:
        self._stop_locked()
        fd, path = tempfile.mkstemp(prefix="plendes_ejs_", suffix=".js")
        os.chmod(path, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(self.lib_code)
            f.write("\nObject.assign(globalThis, lib);\n")
            f.write(self.core_code)
            f.write("\n")
            f.write(_DENO_DRIVER_TAIL)
        self._script_path = path
        self.proc = subprocess.Popen(
            [
                self.deno_path, "run",
                "--ext=js", "--no-code-cache", "--no-prompt", "--no-remote",
                "--no-lock", "--node-modules-dir=none", "--no-config",
                "--no-npm", "--cached-only",
                self._script_path,
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
        self._cached_urls.clear()

    def _stop_locked(self) -> None:
        if self.proc is not None:
            try:
                if self.proc.poll() is None:
                    self.proc.terminate()
                    try:
                        self.proc.wait(timeout=2)
                    except Exception:
                        self.proc.kill()
            except Exception:
                pass
            self.proc = None
        if self._script_path and os.path.exists(self._script_path):
            try:
                os.unlink(self._script_path)
            except OSError:
                pass
            self._script_path = None
        self._cached_urls.clear()

    def _rpc_locked(self, payload: dict) -> dict:
        if self.proc is None or self.proc.poll() is not None:
            self._start_locked()
        assert self.proc is not None and self.proc.stdin is not None and self.proc.stdout is not None
        self.proc.stdin.write(_dumps_line(payload))
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("Persistent Deno worker closed stdout unexpectedly")
        return _loads_str(line)

    def ping(self) -> bool:
        with self._lock:
            try:
                res = self._rpc_locked({"mode": "ping"})
                return res.get("type") == "pong"
            except Exception:
                return False

    def solve(self, player_url: str, json_reqs: List[dict], get_player_fn) -> dict:
        with self._lock:
            for attempt in range(2):
                try:
                    if player_url in self._cached_urls:
                        res = self._rpc_locked({
                            "mode": "cached",
                            "player_url": player_url,
                            "requests": json_reqs,
                        })
                        if res.get("type") != "miss":
                            return res
                        self._cached_urls.discard(player_url)

                    player_code = get_player_fn()
                    res = self._rpc_locked({
                        "mode": "raw",
                        "player_url": player_url,
                        "player": player_code,
                        "requests": json_reqs,
                    })
                    if res.get("type") != "error":
                        self._cached_urls.add(player_url)
                    return res
                except Exception as e:
                    logger.warning(f"[YTEngine] Persistent Deno error (attempt {attempt + 1}): {e}")
                    self._start_locked()
            raise RuntimeError("Persistent Deno failed after restart")

    def close(self) -> None:
        with self._lock:
            self._stop_locked()


_DENO_DAEMON: Optional[_PersistentDenoDaemon] = None
_DENO_DAEMON_LOCK = threading.Lock()
_JCP_REGISTERED = False
_JCP_REG_LOCK = threading.Lock()


def _cleanup_deno_daemon() -> None:
    global _DENO_DAEMON
    if _DENO_DAEMON is not None:
        _DENO_DAEMON.close()
        _DENO_DAEMON = None


atexit.register(_cleanup_deno_daemon)


def _ensure_fast_jcp_registered() -> None:
    """Register FastDenoJCP once into yt-dlp's JCP provider registry."""
    global _JCP_REGISTERED
    if _JCP_REGISTERED:
        return
    with _JCP_REG_LOCK:
        if _JCP_REGISTERED:
            return
        try:
            from yt_dlp.extractor.youtube.jsc._builtin.deno import DenoJCP
            from yt_dlp.extractor.youtube.jsc.provider import (
                JsChallengeProviderError,
                JsChallengeProviderResponse,
                JsChallengeResponse,
                JsChallengeType,
                NChallengeOutput,
                SigChallengeOutput,
                register_preference,
                register_provider,
            )

            @register_provider
            class FastDenoJCP(DenoJCP):
                PROVIDER_NAME = "fast_deno"

                def _real_bulk_solve(self, /, requests):
                    global _DENO_DAEMON
                    try:
                        with _DENO_DAEMON_LOCK:
                            if _DENO_DAEMON is None or (
                                _DENO_DAEMON.proc is not None and _DENO_DAEMON.proc.poll() is not None
                            ):
                                _DENO_DAEMON = _PersistentDenoDaemon(
                                    self.runtime_info.path,
                                    self._lib_script.code,
                                    self._core_script.code,
                                )
                        daemon = _DENO_DAEMON
                    except Exception as init_err:
                        logger.warning(f"[YTEngine] FastDenoJCP init fallback to built-in DenoJCP: {init_err}")
                        yield from super()._real_bulk_solve(requests)
                        return

                    grouped = collections.defaultdict(list)
                    for req in requests:
                        grouped[req.input.player_url].append(req)

                    for player_url, grp in grouped.items():
                        vid = next((r.video_id for r in grp), None)
                        json_reqs = [{"type": r.type.value, "challenges": r.input.challenges} for r in grp]
                        try:
                            out = daemon.solve(
                                player_url,
                                json_reqs,
                                lambda _v=vid, _p=player_url: self._get_player(_v, _p),
                            )
                        except Exception as solve_err:
                            logger.warning(f"[YTEngine] FastDenoJCP solve fallback: {solve_err}")
                            yield from super()._real_bulk_solve(grp)
                            continue

                        if out.get("type") == "error":
                            raise JsChallengeProviderError(out["error"])

                        for req, rdata in zip(grp, out["responses"], strict=True):
                            if rdata["type"] == "error":
                                yield JsChallengeProviderResponse(req, None, rdata["error"])
                            else:
                                yield JsChallengeProviderResponse(
                                    req,
                                    JsChallengeResponse(
                                        req.type,
                                        (
                                            NChallengeOutput(rdata["data"])
                                            if req.type is JsChallengeType.N
                                            else SigChallengeOutput(rdata["data"])
                                        ),
                                    ),
                                )

            @register_preference(FastDenoJCP)
            def _fast_deno_pref(provider, requests):
                return 5000

            _JCP_REGISTERED = True
            logger.info("[YTEngine] Registered FastDenoJCP (persistent V8-cached EJS solver)")
        except Exception as e:
            logger.warning(f"[YTEngine] Could not register FastDenoJCP (using built-in solver): {e}")
            _JCP_REGISTERED = True


# =====================================================================
# --- [ THREAD-LOCAL PERSISTENT YoutubeDL POOL ] ---
# =====================================================================

_YT_EXECUTOR = ThreadPoolExecutor(max_workers=10, thread_name_prefix="yt_engine")
_THREAD_LOCAL = threading.local()


def _cookie_key(cookie_file: Optional[str]) -> Tuple[Optional[str], float]:
    if cookie_file and os.path.exists(cookie_file) and os.path.getsize(cookie_file) > 0:
        try:
            return cookie_file, os.path.getmtime(cookie_file)
        except OSError:
            return cookie_file, 0.0
    return None, 0.0


def _get_thread_ydl(profile: str, cookie_file: Optional[str]):
    """Return a cached thread-local yt_dlp.YoutubeDL instance for (profile, cookie_file)."""
    _ensure_fast_jcp_registered()
    import yt_dlp

    ck_path, ck_mtime = _cookie_key(cookie_file) if profile != "sc" else (None, 0.0)
    cache_key = (profile, ck_path, ck_mtime)
    cache: dict = getattr(_THREAD_LOCAL, "ydl_cache", None)
    if cache is None:
        cache = {}
        _THREAD_LOCAL.ydl_cache = cache

    ydl = cache.get(cache_key)
    if ydl is not None:
        return ydl

    opts: Dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "noplaylist": True,
        "ignore_no_formats_error": True,
        "remote_components": ["ejs:github"],
        "socket_timeout": 20,
    }
    rt_pair = find_js_runtime_pair()
    if rt_pair:
        opts["js_runtimes"] = {rt_pair[0]: {"path": rt_pair[1]}}
    if ck_path:
        opts["cookiefile"] = ck_path

    if profile == "fast":
        opts["extractor_args"] = {
            "youtube": {
                "player_client": ["web_creator"],
                "player_skip": ["webpage"],
                "skip": ["translated_subs", "hls", "dash"],
            }
        }
    elif profile == "default":
        opts["extractor_args"] = {
            "youtube": {
                "skip": ["translated_subs"],
            }
        }
    elif profile == "fallback_tv":
        opts["extractor_args"] = {
            "youtube": {
                "player_client": ["tv", "web_safari", "web"],
                "skip": ["translated_subs"],
            }
        }
    elif profile == "sc":
        opts["format"] = "bestaudio/best"

    # Evict old entries on same thread if cookie rotated
    if len(cache) >= 8:
        old_key = next(iter(cache))
        old_ydl = cache.pop(old_key, None)
        try:
            if old_ydl is not None:
                old_ydl.close()
        except Exception:
            pass

    ydl = yt_dlp.YoutubeDL(opts)
    cache[cache_key] = ydl
    return ydl


def _has_playable_formats(meta: Optional[dict], require_audio_only: bool = False) -> bool:
    if not isinstance(meta, dict):
        return False
    fmts = meta.get("formats")
    if not fmts:
        return False
    for f in fmts:
        if not isinstance(f, dict):
            continue
        u = f.get("url") or ""
        if not u.startswith("http"):
            continue
        proto = (f.get("protocol") or "").lower()
        ext = (f.get("ext") or "").lower()
        if ext in ("mhtml", "vtt"):
            continue
        if require_audio_only:
            if "m3u8" in proto or "dash" in proto or ".m3u8" in u:
                continue
            if f.get("acodec") not in (None, "none"):
                return True
        else:
            if f.get("vcodec") not in (None, "none") or f.get("acodec") not in (None, "none"):
                return True
    return False


def _unwrap_entry(parsed: Any) -> Optional[dict]:
    if isinstance(parsed, dict) and parsed.get("entries"):
        entries = [e for e in parsed["entries"] if isinstance(e, dict)]
        return entries[0] if entries else None
    if isinstance(parsed, dict):
        return parsed
    return None


def _extract_sync(
    target: str,
    cookie_file: Optional[str],
    profiles: Tuple[str, ...],
    require_audio_only: bool,
) -> Tuple[Optional[dict], str]:
    last_err = "Gagal mengambil metadata YouTube."
    for profile in profiles:
        try:
            ydl = _get_thread_ydl(profile, cookie_file)
            parsed = ydl.extract_info(target, download=False)
            meta = _unwrap_entry(parsed)
            if _has_playable_formats(meta, require_audio_only=require_audio_only):
                return meta, ""
        except Exception as e:
            last_err = str(e)[-300:] or last_err
    return None, last_err


# =====================================================================
# --- [ FAST DIRECT INNERTUBE SEARCH ] ---
# =====================================================================

async def innertube_search_video_id(
    query: str,
    http_session: Optional[aiohttp.ClientSession] = None,
) -> Optional[str]:
    """
    Resolve top YouTube videoId for a query via direct Innertube search API (~0.4-0.6s)
    instead of yt-dlp's slow ytsearch1: web-client-config + playlist flow (~1.8s).
    """
    q = (query or "").strip()
    if not q:
        return None
    url = "https://www.youtube.com/youtubei/v1/search?prettyPrint=false"
    payload = {
        "context": {
            "client": {
                "clientName": "WEB",
                "clientVersion": "2.20250501.00.00",
                "hl": "en",
                "gl": "US",
            }
        },
        "query": q,
    }
    try:
        sess = http_session if (http_session is not None and not http_session.closed) else _get_aiohttp_session()
        async with sess.post(
            url,
            json=payload,
            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"},
            timeout=aiohttp.ClientTimeout(total=8),
        ) as resp:
            if resp.status != 200:
                return None
            raw = await resp.read()
        data = _orjson.loads(raw) if _orjson is not None else json.loads(raw.decode("utf-8", errors="ignore"))

        # Iterative DFS for the very first videoRenderer (identical match to ytsearch1:)
        stack: List[Any] = [data]
        while stack:
            node = stack.pop()
            if isinstance(node, dict):
                vr = node.get("videoRenderer")
                if isinstance(vr, dict):
                    vid = vr.get("videoId")
                    if isinstance(vid, str) and len(vid) == 11:
                        return vid
                vals = list(node.values())
                for v in reversed(vals):
                    if isinstance(v, (dict, list)):
                        stack.append(v)
            elif isinstance(node, list):
                for it in reversed(node):
                    if isinstance(it, (dict, list)):
                        stack.append(it)
    except Exception as e:
        logger.debug(f"[YTEngine] Innertube search fallback ({q[:30]}): {e}")
    return None


# =====================================================================
# --- [ PUBLIC ASYNC API ] ---
# =====================================================================

async def extract_youtube_info(
    url_or_query: str,
    cookie_file: Optional[str] = None,
    require_audio_only: bool = False,
    http_session: Optional[aiohttp.ClientSession] = None,
    timeout: float = 45.0,
) -> Tuple[Optional[dict], str]:
    """
    Extract YouTube or SoundCloud metadata + direct stream URLs in-process with persistent
    V8-cached Deno JCP + thread-local YoutubeDL pool + automatic multi-client fallback.
    Returns (meta_dict, error_message).
    """
    loop = asyncio.get_running_loop()
    spec = (url_or_query or "").strip()
    if not spec:
        return None, "URL atau query kosong."

    if spec.startswith("scsearch"):
        try:
            return await asyncio.wait_for(
                loop.run_in_executor(_YT_EXECUTOR, _extract_sync, spec, None, ("sc",), True),
                timeout=timeout,
            )
        except asyncio.TimeoutError:
            return None, "Timeout mengambil metadata SoundCloud."

    target = spec
    if spec.startswith("ytsearch1:"):
        q = spec[len("ytsearch1:"):].strip()
        vid = await innertube_search_video_id(q, http_session=http_session)
        if vid:
            target = f"https://www.youtube.com/watch?v={vid}"

    # Fast primary profile first; automatically falls back to default & tv/web_safari/web
    profiles: Tuple[str, ...] = ("fast", "default", "fallback_tv")
    try:
        meta, err = await asyncio.wait_for(
            loop.run_in_executor(
                _YT_EXECUTOR, _extract_sync, target, cookie_file, profiles, require_audio_only
            ),
            timeout=timeout,
        )
        if meta:
            return meta, ""
        # If Innertube videoId lookup failed to produce streams, retry original ytsearch1 spec
        if target != spec:
            meta2, err2 = await asyncio.wait_for(
                loop.run_in_executor(
                    _YT_EXECUTOR, _extract_sync, spec, cookie_file, ("default",), require_audio_only
                ),
                timeout=timeout,
            )
            if meta2:
                return meta2, ""
            return None, err2 or err
        return None, err
    except asyncio.TimeoutError:
        return None, "Timeout mengambil metadata YouTube."
    except Exception as e:
        return None, str(e)


async def warmup_yt_engine() -> None:
    """
    Pre-import yt_dlp, register FastDenoJCP, and spin up the persistent Deno V8 worker
    at bot startup so even the very first YouTube/Spotify download runs with zero cold start.
    """
    def _warm_sync():
        global _DENO_DAEMON
        _ensure_fast_jcp_registered()
        rt_pair = find_js_runtime_pair()
        if rt_pair and rt_pair[0] == "deno":
            try:
                import yt_dlp_ejs.yt.solver
                with _DENO_DAEMON_LOCK:
                    if _DENO_DAEMON is None:
                        _DENO_DAEMON = _PersistentDenoDaemon(
                            rt_pair[1],
                            yt_dlp_ejs.yt.solver.lib(),
                            yt_dlp_ejs.yt.solver.core(),
                        )
                    ok = _DENO_DAEMON.ping()
                logger.info(f"[YTEngine] Pre-warmed persistent Deno EJS daemon (ping={'OK' if ok else 'FAIL'})")
            except Exception as e:
                logger.debug(f"[YTEngine] Warmup skipped: {e}")

    try:
        loop = asyncio.get_running_loop()
        await loop.run_in_executor(_YT_EXECUTOR, _warm_sync)
    except Exception as e:
        logger.debug(f"[YTEngine] Warmup error: {e}")
