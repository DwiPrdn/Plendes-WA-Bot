"""
aria2_dl.py

Fast downloader built on aria2c.

What changed vs the old version:
  * ONE persistent aria2c process (JSON-RPC) is shared by every download, instead of
    spawning a new aria2c per file. No process start-up / TLS handshake cost per file,
    HTTP keep-alive is reused, and DNS is cached.
  * Multiple files are queued inside aria2c (max ARIA2_MAX_CONCURRENT at a time, default 6)
    instead of every file opening 16 connections at the same time (which makes CDNs throttle
    or ban you). Just asyncio.gather() any number of aria2_download()/aria2_download_smart()
    calls, or use aria2_download_many().
  * Progress comes from aria2's real counters (tellStatus), not from parsing console output.
  * aria2_download_smart() no longer guesses the new file by diffing the folder, which was
    wrong whenever two downloads wrote into the same directory at once.
  * If the daemon cannot start, it falls back to the old one-process-per-file aria2c code,
    and then to aiohttp 1-connection, so scrapers keep working.

PREREQUISITE: aria2c must be installed and in PATH:
    sudo apt install aria2        # Debian/Ubuntu
    sudo dnf install aria2        # Fedora/RHEL

Public API (signatures unchanged):
    await aria2_download(url, dest_path, headers=..., connections=16, timeout=60) -> bool
    await aria2_download_smart(url, dest_dir, headers=..., progress_callback=...) -> dict
New:
    await aria2_download_many([(url, dest_path), ...]) -> List[bool]
    await aria2_warmup()      # optional: start the daemon at bot start-up
    await aria2_shutdown()    # optional: stop the daemon on bot shutdown
"""
import os
import re
import json
import time
import atexit
import socket
import secrets
import asyncio
import logging
from collections import deque
from typing import Dict, Optional, Any, Callable, List, Tuple, Union

try:
    import orjson as _orjson
except ImportError:
    _orjson = None

logger = logging.getLogger("Aria2DL")

_ARIA2_AVAILABLE: Optional[bool] = None

DEFAULT_BROWSER_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Sec-Fetch-Mode": "navigate",
}


def _build_headers(headers: Optional[Dict[str, str]]) -> Dict[str, str]:
    merged = dict(DEFAULT_BROWSER_HEADERS)
    if headers:
        merged.update(headers)
    return merged


def _format_speed(bps: float) -> str:
    f = float(bps)
    for unit in ("B", "KB", "MB", "GB"):
        if f < 1024.0 or unit == "GB":
            return f"{f:.1f} {unit}/s"
        f /= 1024.0
    return f"{f:.1f} B/s"


def _format_eta_sec(secs: float) -> str:
    if secs <= 0 or secs > 86400 * 7:
        return "--:--"
    total_sec = int(round(secs))
    if total_sec >= 3600:
        h = total_sec // 3600
        m = (total_sec % 3600) // 60
        s = total_sec % 60
        return f"{h:02d}:{m:02d}:{s:02d}"
    else:
        m = total_sec // 60
        s = total_sec % 60
        return f"{m:02d}:{s:02d}"


async def _check_aria2_available() -> bool:
    global _ARIA2_AVAILABLE
    if _ARIA2_AVAILABLE is not None:
        return _ARIA2_AVAILABLE
    try:
        proc = await asyncio.create_subprocess_exec(
            "aria2c", "--version",
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL
        )
        await proc.wait()
        _ARIA2_AVAILABLE = (proc.returncode == 0)
    except FileNotFoundError:
        _ARIA2_AVAILABLE = False

    if not _ARIA2_AVAILABLE:
        logger.warning(
            "aria2c nggak ketemu di PATH - install dulu (`apt install aria2`) biar "
            "download-nya kenceng. Sementara jalan pake fallback aiohttp 1-koneksi."
        )
    return _ARIA2_AVAILABLE


_AIOHTTP_SESSIONS: Dict[int, Any] = {}


def _get_aiohttp_session():
    import aiohttp
    loop_id = id(asyncio.get_running_loop())
    sess = _AIOHTTP_SESSIONS.get(loop_id)
    if sess is None or sess.closed:
        connector = aiohttp.TCPConnector(
            limit=128,
            limit_per_host=64,
            ttl_dns_cache=300,
            keepalive_timeout=60,
            enable_cleanup_closed=True,
        )
        sess = aiohttp.ClientSession(connector=connector)
        _AIOHTTP_SESSIONS[loop_id] = sess
    return sess


async def fast_http_download(
    url: str,
    dest_path: str,
    headers: Optional[Dict[str, str]] = None,
    timeout: int = 20,
    session=None,
) -> bool:
    """
    Ultra-low-latency direct download via persistent keep-alive aiohttp session for small assets
    (thumbnails, album covers, icons). Skips aria2c JSON-RPC add/poll/remove overhead (~20-60ms
    faster per cover art), falling back automatically to aria2_download if HTTP fails.
    """
    import aiohttp
    try:
        os.makedirs(os.path.dirname(dest_path) or ".", exist_ok=True)
        sess = session if (session is not None and not session.closed) else _get_aiohttp_session()
        req_headers = _build_headers(headers)
        async with sess.get(
            url,
            headers=req_headers,
            timeout=aiohttp.ClientTimeout(total=timeout),
            allow_redirects=True,
        ) as resp:
            if resp.status in (200, 206):
                data = await resp.read()
                if data:
                    with open(dest_path, "wb") as f:
                        f.write(data)
                    return True
    except Exception:
        pass
    return await aria2_download(url, dest_path, headers=headers, connections=4, timeout=timeout)


async def _fallback_aiohttp_download(
    url: str,
    dest_path: str,
    headers: Optional[Dict[str, str]],
    progress_callback: Optional[Callable[..., Any]] = None,
    emit_interval: float = 2.0,
) -> bool:
    import aiohttp
    try:
        os.makedirs(os.path.dirname(dest_path) or ".", exist_ok=True)
        req_headers = _build_headers(headers)
        session = _get_aiohttp_session()
        async with session.get(url, headers=req_headers, timeout=aiohttp.ClientTimeout(total=180), allow_redirects=True) as resp:
            if resp.status not in (200, 206):
                logger.error(f"Fallback aiohttp gagal, HTTP {resp.status}: {url}")
                return False
            cl = resp.headers.get("Content-Length")
            total = int(cl) if (cl and cl.isdigit()) else 0
            done = 0
            started = time.monotonic()
            last_emit = 0.0
            with open(dest_path, "wb") as f:
                while True:
                    chunk = await resp.content.read(1024 * 1024)
                    if not chunk:
                        break
                    f.write(chunk)
                    done += len(chunk)
                    if progress_callback:
                        now = time.monotonic()
                        if now - last_emit >= emit_interval:
                            last_emit = now
                            elapsed = max(now - started, 0.001)
                            speed = int(done / elapsed)
                            pct = (done / total * 100.0) if total > 0 else 0.0
                            eta = _format_eta_sec((total - done) / speed) if (speed > 0 and total > done) else "--:--"
                            await _emit_progress(
                                progress_callback, pct, f"{_fmt_size(speed)}/s", eta,
                                _fmt_size(done), _fmt_size(total) if total else "N/A",
                                done_bytes=done, total_bytes=total, speed_bps=speed,
                            )
            if progress_callback and done > 0:
                elapsed = max(time.monotonic() - started, 0.001)
                speed = int(done / elapsed)
                final_total = total if total > 0 else done
                await _emit_progress(
                    progress_callback, 100.0, f"{_fmt_size(speed)}/s", "00:00",
                    _fmt_size(done), _fmt_size(final_total),
                    done_bytes=done, total_bytes=final_total, speed_bps=speed,
                )
            return True
    except Exception as e:
        logger.error(f"Fallback aiohttp download gagal: {e}")
        return False


def _parse_aria2_eta(eta_str: Optional[str]) -> Optional[str]:
    if not eta_str:
        return None
    if ":" in eta_str:
        return eta_str
    h_m = re.search(r'(\d+)h', eta_str)
    m_m = re.search(r'(\d+)m', eta_str)
    s_m = re.search(r'(\d+)s', eta_str)
    total_sec = 0
    if h_m: total_sec += int(h_m.group(1)) * 3600
    if m_m: total_sec += int(m_m.group(1)) * 60
    if s_m: total_sec += int(s_m.group(1))
    if total_sec >= 3600:
        h = total_sec // 3600
        m = (total_sec % 3600) // 60
        s = total_sec % 60
        return f"{h:02d}:{m:02d}:{s:02d}"
    else:
        m = total_sec // 60
        s = total_sec % 60
        return f"{m:02d}:{s:02d}"


async def _legacy_aria2_download(
    url: str,
    dest_path: str,
    headers: Optional[Dict[str, str]] = None,
    connections: int = 16,
    timeout: int = 60,
) -> bool:
    if not await _check_aria2_available():
        return await _fallback_aiohttp_download(url, dest_path, headers)

    out_dir = os.path.dirname(dest_path) or "."
    out_name = os.path.basename(dest_path)
    os.makedirs(out_dir, exist_ok=True)

    cmd = [
        "aria2c",
        "-x", str(connections),
        "-s", str(connections),
        "-j", str(connections),
        "-k", "1M",
        "--disk-cache=32M",
        "--allow-overwrite=true",
        "--auto-file-renaming=false",
        "--file-allocation=none",
        "--max-tries=3",
        "--retry-wait=2",
        f"--connect-timeout={min(timeout, 30)}",
        f"--timeout={timeout}",
        "--summary-interval=0",
        "--console-log-level=warn",
        "-d", out_dir,
        "-o", out_name,
    ]

    effective_headers = _build_headers(headers)
    for key, value in effective_headers.items():
        cmd += ["--header", f"{key}: {value}"]

    cmd.append(url)

    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT
        )
        stdout, _ = await proc.communicate()
    except FileNotFoundError:
        return await _fallback_aiohttp_download(url, dest_path, headers)

    if proc.returncode != 0 or not os.path.exists(dest_path) or os.path.getsize(dest_path) < 1:
        log_tail = stdout.decode("utf-8", errors="ignore").strip()[-500:] if stdout else ""
        logger.warning(f"aria2c gagal (exit={proc.returncode}) buat {url}: {log_tail}. Coba fallback aiohttp...")
        return await _fallback_aiohttp_download(url, dest_path, headers)

    logger.info(f"[aria2] Berhasil unduh: {dest_path}")
    return True


async def _fallback_smart_stream_download(
    url: str,
    dest_dir: str,
    headers: Optional[Dict[str, str]] = None,
    timeout: int = 300,
    progress_callback: Optional[Callable[..., Any]] = None,
) -> Dict[str, Any]:
    """Chunked streaming fallback untuk aria2_download_smart jika aria2c gagal atau tidak tersedia."""
    import aiohttp
    os.makedirs(dest_dir, exist_ok=True)
    req_headers = _build_headers(headers)

    try:
        session = _get_aiohttp_session()
        async with session.get(url, headers=req_headers, timeout=aiohttp.ClientTimeout(total=timeout), allow_redirects=True) as resp:
            if resp.status != 200:
                return {
                    "success": False,
                    "file_path": None,
                    "error": f"HTTP {resp.status} saat streaming download URL: {url}",
                    "looks_like_html": False,
                }

            cd = resp.headers.get("Content-Disposition", "")
            filename = None
            if "filename=" in cd:
                fn_match = re.search(r'filename\*?=(?:UTF-8\'\')?["\']?([^"\';]+)["\']?', cd, re.I)
                if fn_match:
                    filename = os.path.basename(fn_match.group(1).strip())
            if not filename:
                from urllib.parse import urlparse, unquote
                path = unquote(urlparse(str(resp.url)).path)
                filename = os.path.basename(path) or f"download_{int(time.time())}"

            filename = re.sub(r'[\\/*?:"<>|]', "", filename).strip() or f"file_{int(time.time())}"
            dest_path = os.path.join(dest_dir, filename)

            total_size = 0
            cl = resp.headers.get("Content-Length")
            if cl and cl.isdigit():
                total_size = int(cl)

            downloaded_bytes = 0
            start_time = time.time()
            last_emit = 0.0

            with open(dest_path, "wb") as f:
                while True:
                    chunk = await resp.content.read(1024 * 1024)
                    if not chunk:
                        break
                    f.write(chunk)
                    downloaded_bytes += len(chunk)

                    now = time.time()
                    is_done = (total_size > 0 and downloaded_bytes >= total_size)
                    if progress_callback and (now - last_emit > 2.0 or is_done):
                        last_emit = now
                        elapsed = max(now - start_time, 0.001)
                        speed_bps = downloaded_bytes / elapsed
                        eta_sec = (total_size - downloaded_bytes) / speed_bps if (speed_bps > 0 and total_size > downloaded_bytes) else 0
                        pct = (downloaded_bytes / total_size) * 100 if total_size > 0 else 0.0

                        spd_display = _format_speed(speed_bps)
                        eta_display = _format_eta_sec(eta_sec)

                        try:
                            res = progress_callback(
                                percent=pct,
                                speed=spd_display,
                                eta=eta_display,
                                current=_format_speed(downloaded_bytes).replace("/s", ""),
                                total=_format_speed(total_size).replace("/s", "") if total_size else "N/A",
                            )
                            if asyncio.iscoroutine(res):
                                await res
                        except TypeError:
                            try:
                                res = progress_callback(pct)
                                if asyncio.iscoroutine(res):
                                    await res
                            except Exception:
                                pass
                        except Exception:
                            pass

            looks_like_html = False
            try:
                with open(dest_path, "rb") as f:
                    head = f.read(1024)
                text_head = head.decode("utf-8", errors="ignore").strip().lower()
                if text_head.startswith("<!doctype") or text_head.startswith("<html") or "<html" in text_head[:300]:
                    looks_like_html = True
                elif os.path.getsize(dest_path) < 20_000 and "<" in text_head and ("<script" in text_head or "<body" in text_head):
                    looks_like_html = True
            except Exception:
                pass

            return {"success": True, "file_path": dest_path, "error": None, "looks_like_html": looks_like_html}
    except Exception as e:
        logger.error(f"[Fallback Smart DL] Gagal: {e}")
        return {"success": False, "file_path": None, "error": str(e), "looks_like_html": False}


async def _legacy_aria2_download_smart(
    url: str,
    dest_dir: str,
    headers: Optional[Dict[str, str]] = None,
    connections: int = 16,
    timeout: int = 300,
    progress_callback: Optional[Callable[..., Any]] = None,
) -> Dict[str, Any]:
    if not await _check_aria2_available():
        logger.info("[aria2_download_smart] aria2c tidak ada, beralih ke chunked streaming fallback.")
        return await _fallback_smart_stream_download(url, dest_dir, headers=headers, timeout=timeout, progress_callback=progress_callback)

    os.makedirs(dest_dir, exist_ok=True)
    before = set(os.listdir(dest_dir))

    cmd = [
        "aria2c",
        "-x", str(connections),
        "-s", str(connections),
        "-j", str(connections),
        "-k", "1M",
        "--disk-cache=64M",
        "--allow-overwrite=true",
        "--auto-file-renaming=true",
        "--file-allocation=none",
        "--max-tries=3",
        "--retry-wait=2",
        f"--connect-timeout={min(timeout, 30)}",
        f"--timeout={timeout}",
        "--summary-interval=1",
        "--console-log-level=warn",
        "-d", dest_dir,
    ]
    effective_headers = _build_headers(headers)
    for key, value in effective_headers.items():
        cmd += ["--header", f"{key}: {value}"]
    cmd.append(url)

    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT
        )
    except FileNotFoundError:
        return await _fallback_smart_stream_download(url, dest_dir, headers=headers, timeout=timeout, progress_callback=progress_callback)

    last_emit = 0.0
    log_tail = []
    full_pattern = re.compile(
        r'\[#[0-9a-fA-F]+\s+([\d\.]+\w+)/([\d\.]+\w+)\((\d+)%\).*?DL:([\d\.]+\w+)(?:\s+ETA:(\w+))?\]'
    )

    while True:
        line = await proc.stdout.readline()
        if not line:
            break
        text_line = line.decode("utf-8", errors="ignore").strip()
        if text_line:
            log_tail.append(text_line)
            if len(log_tail) > 10:
                log_tail.pop(0)

        if progress_callback:
            full_match = full_pattern.search(text_line)
            pct_match = re.search(r'\((\d{1,3})%\)', text_line) if not full_match else None

            if full_match or pct_match:
                now = time.time()
                if now - last_emit > 2.0:
                    last_emit = now
                    try:
                        if full_match:
                            cur_str, tot_str, pct_str, spd_str, eta_raw = full_match.groups()
                            pct = float(pct_str)
                            spd_clean = spd_str.replace("iB", "B")
                            spd_display = f"{spd_clean}/s" if not spd_clean.endswith("/s") else spd_clean
                            eta_display = _parse_aria2_eta(eta_raw)
                            try:
                                res = progress_callback(
                                    percent=pct,
                                    speed=spd_display,
                                    eta=eta_display,
                                    current=cur_str.replace("iB", "B"),
                                    total=tot_str.replace("iB", "B"),
                                )
                            except TypeError:
                                res = progress_callback(pct)
                        else:
                            pct = float(pct_match.group(1))
                            res = progress_callback(pct)

                        if asyncio.iscoroutine(res):
                            await res
                    except Exception:
                        pass

    await proc.wait()

    after = set(os.listdir(dest_dir))
    new_files = [f for f in (after - before) if not f.endswith((".aria2", ".part"))]

    if proc.returncode != 0 or not new_files:
        tail_msg = "\n".join(log_tail[-5:])
        logger.warning(f"aria2c gagal (exit={proc.returncode}): {tail_msg}. Mencoba streaming fallback...")
        fallback_res = await _fallback_smart_stream_download(url, dest_dir, headers=headers, timeout=timeout, progress_callback=progress_callback)
        if fallback_res["success"]:
            return fallback_res
        return {
            "success": False,
            "file_path": None,
            "error": tail_msg or f"aria2c exit code {proc.returncode}",
            "looks_like_html": False,
        }

    file_path = os.path.join(dest_dir, new_files[0])

    looks_like_html = False
    try:
        with open(file_path, "rb") as f:
            head = f.read(1024)
        text_head = head.decode("utf-8", errors="ignore").strip().lower()
        if text_head.startswith("<!doctype") or text_head.startswith("<html") or "<html" in text_head[:300]:
            looks_like_html = True
        elif os.path.getsize(file_path) < 20_000 and "<" in text_head and ("<script" in text_head or "<body" in text_head):
            looks_like_html = True
    except Exception:
        pass

    return {"success": True, "file_path": file_path, "error": None, "looks_like_html": looks_like_html}



# =====================================================================
# --- [ PERSISTENT aria2c DAEMON (JSON-RPC over localhost) ] ---
# =====================================================================

ARIA2_MAX_CONCURRENT = int(os.environ.get("ARIA2_MAX_CONCURRENT", "32"))
_DAEMON_RETRY_COOLDOWN = 60.0     # seconds before trying to start a daemon that failed to start
_STATUS_KEYS = ["status", "totalLength", "completedLength", "downloadSpeed",
                "errorCode", "errorMessage", "files"]
_RPC_SESSIONS: Dict[int, Any] = {}


def _get_rpc_session():
    import aiohttp
    loop_id = id(asyncio.get_running_loop())
    sess = _RPC_SESSIONS.get(loop_id)
    if sess is None or sess.closed:
        connector = aiohttp.TCPConnector(
            limit=64,
            limit_per_host=64,
            keepalive_timeout=60,
            force_close=False,
        )
        sess = aiohttp.ClientSession(connector=connector)
        _RPC_SESSIONS[loop_id] = sess
    return sess


class Aria2RPCError(Exception):
    pass


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


async def _read_chunked(reader, timeout: float) -> bytes:
    out = b""
    while True:
        size_line = await asyncio.wait_for(reader.readline(), timeout)
        size = int(size_line.split(b";")[0].strip() or b"0", 16)
        if size == 0:
            await asyncio.wait_for(reader.readline(), timeout)
            return out
        out += await asyncio.wait_for(reader.readexactly(size), timeout)
        await asyncio.wait_for(reader.readline(), timeout)


async def _http_json_post_stdlib(port: int, body: bytes, timeout: float = 15.0) -> dict:
    """Stdlib fallback JSON-RPC client if aiohttp is unavailable."""
    head = (
        "POST /jsonrpc HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n"
        f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
    ).encode()
    reader, writer = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", port), timeout)
    try:
        sock = writer.get_extra_info("socket")
        if sock is not None:
            try:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass
        writer.write(head + body)
        await writer.drain()
        raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout)
        headers: Dict[str, str] = {}
        for line in raw_head.decode("latin-1").split("\r\n")[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        if "content-length" in headers:
            data = await asyncio.wait_for(reader.readexactly(int(headers["content-length"])), timeout)
        elif headers.get("transfer-encoding", "").lower() == "chunked":
            data = await _read_chunked(reader, timeout)
        else:
            data = await asyncio.wait_for(reader.read(-1), timeout)
    finally:
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:
            pass
    return _orjson.loads(data) if _orjson is not None else json.loads(data.decode("utf-8"))


async def _http_json_post(port: int, payload: dict, timeout: float = 15.0) -> dict:
    """Persistent keep-alive HTTP/1.1 JSON-RPC client with orjson serialization."""
    body = _orjson.dumps(payload) if _orjson is not None else json.dumps(payload).encode()
    try:
        import aiohttp
        sess = _get_rpc_session()
        async with sess.post(
            f"http://127.0.0.1:{port}/jsonrpc",
            data=body,
            headers={"Content-Type": "application/json"},
            timeout=aiohttp.ClientTimeout(total=timeout),
        ) as resp:
            raw = await resp.read()
        return _orjson.loads(raw) if _orjson is not None else json.loads(raw.decode("utf-8"))
    except ImportError:
        return await _http_json_post_stdlib(port, body, timeout=timeout)


async def _raw_rpc(port: int, secret: str, method: str, *params):
    payload = {"jsonrpc": "2.0", "id": "1", "method": method, "params": [f"token:{secret}", *params]}
    data = await _http_json_post(port, payload)
    if "error" in data:
        raise Aria2RPCError(str(data["error"].get("message", data["error"])))
    return data.get("result")


class _Aria2Daemon:
    def __init__(self):
        self.proc: Optional[asyncio.subprocess.Process] = None
        self.port: Optional[int] = None
        self.secret: Optional[str] = None
        self._lock: Optional[asyncio.Lock] = None
        self._drain_task: Optional[asyncio.Future] = None
        self._stderr_tail: deque = deque(maxlen=20)
        self._retry_after = 0.0
        self._counter = 0

    def alive(self) -> bool:
        return self.proc is not None and self.proc.returncode is None

    async def _drain(self, stream):
        try:
            while True:
                line = await stream.readline()
                if not line:
                    return
                self._stderr_tail.append(line.decode("utf-8", errors="ignore").strip())
        except Exception:
            return

    async def _wait_ready(self, proc, port, secret, deadline: float = 6.0) -> bool:
        end = time.monotonic() + deadline
        while time.monotonic() < end:
            if proc.returncode is not None:
                return False
            try:
                await _raw_rpc(port, secret, "aria2.getVersion")
                return True
            except Exception:
                await asyncio.sleep(0.05)
        return False

    async def _kill(self, proc):
        if proc is None or proc.returncode is not None:
            return
        try:
            proc.terminate()
            await asyncio.wait_for(proc.wait(), 3)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    async def _start(self) -> bool:
        await self._kill(self.proc)
        if self._drain_task:
            self._drain_task.cancel()
        self.proc = None

        # Tier 1 adds --stop-with-process so aria2c dies with the bot even on SIGKILL.
        # If this aria2c build rejects an option, tier 2 retries with the conservative set.
        for with_extras in (True, False):
            port = _free_port()
            secret = secrets.token_hex(16)
            cmd = [
                "aria2c",
                "--enable-rpc=true",
                "--rpc-listen-all=false",
                f"--rpc-listen-port={port}",
                f"--rpc-secret={secret}",
                f"--max-concurrent-downloads={ARIA2_MAX_CONCURRENT}",
                "--max-connection-per-server=16",
                "--split=16",
                "--min-split-size=1M",
                "--disk-cache=256M",
                "--file-allocation=none",
                "--allow-overwrite=true",
                "--max-download-result=200",
                "--console-log-level=warn",
            ]
            if with_extras:
                cmd.extend([
                    f"--stop-with-process={os.getpid()}",
                    "--enable-http-keep-alive=true",
                    "--enable-http-pipelining=false",
                    "--http-accept-gzip=false",
                    "--optimize-concurrent-downloads=true",
                    "--async-dns=true",
                ])
            try:
                proc = await asyncio.create_subprocess_exec(
                    *cmd, stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
                )
            except FileNotFoundError:
                return False
            self._stderr_tail.clear()
            drain = asyncio.ensure_future(self._drain(proc.stderr))
            if await self._wait_ready(proc, port, secret):
                self.proc, self.port, self.secret, self._drain_task = proc, port, secret, drain
                logger.info(f"[aria2] daemon started (pid={proc.pid}, port={port}, "
                            f"max concurrent downloads={ARIA2_MAX_CONCURRENT})")
                return True
            tail = " | ".join(self._stderr_tail)
            drain.cancel()
            await self._kill(proc)
            logger.warning(f"[aria2] daemon failed to start (extras={with_extras}): {tail}")
        return False

    async def ensure(self) -> bool:
        if self.alive():
            return True
        if time.monotonic() < self._retry_after:
            return False
        if self._lock is None:
            self._lock = asyncio.Lock()
        async with self._lock:
            if self.alive():
                return True
            if time.monotonic() < self._retry_after:
                return False
            ok = await self._start()
            if not ok:
                self._retry_after = time.monotonic() + _DAEMON_RETRY_COOLDOWN
            return ok

    async def rpc(self, method: str, *params):
        return await _raw_rpc(self.port, self.secret, method, *params)

    async def shutdown(self):
        if self.alive():
            try:
                await asyncio.wait_for(self.rpc("aria2.shutdown"), 3)
            except Exception:
                pass
            await self._kill(self.proc)
        if self._drain_task:
            self._drain_task.cancel()
        self.proc = None

    def kill_sync(self):
        try:
            if self.proc is not None and self.proc.returncode is None:
                self.proc.terminate()
        except Exception:
            pass


_daemon = _Aria2Daemon()
atexit.register(_daemon.kill_sync)


async def aria2_warmup() -> bool:
    """Optional: call at bot start-up so the first download doesn't pay the daemon start-up time."""
    return bool(await _check_aria2_available() and await _daemon.ensure())


async def aria2_shutdown():
    """Optional: call on bot shutdown."""
    await _daemon.shutdown()


# =====================================================================
# --- [ DOWNLOAD HELPERS ] ---
# =====================================================================

def _fmt_size(n: float) -> str:
    f = float(n)
    for unit in ("B", "KB", "MB", "GB"):
        if f < 1024.0 or unit == "GB":
            return f"{f:.1f}{unit}"
        f /= 1024.0
    return f"{f:.1f}B"


def _looks_like_html_file(path: str) -> bool:
    try:
        with open(path, "rb") as f:
            head = f.read(1024)
        text_head = head.decode("utf-8", errors="ignore").strip().lower()
        if text_head.startswith("<!doctype") or text_head.startswith("<html") or "<html" in text_head[:300]:
            return True
        if os.path.getsize(path) < 20_000 and "<" in text_head and ("<script" in text_head or "<body" in text_head):
            return True
    except Exception:
        pass
    return False


def _build_options(dest_dir: str, out_name: Optional[str], headers: Optional[Dict[str, str]],
                   connections: int, timeout: int, unique_name: bool) -> Dict[str, Any]:
    conns = max(1, int(connections))
    opts: Dict[str, Any] = {
        "dir": os.path.abspath(dest_dir),
        "split": str(conns),
        "max-connection-per-server": str(min(conns, 16)),
        "min-split-size": "1M",
        "max-tries": "3",
        "retry-wait": "2",
        "connect-timeout": str(min(timeout, 30)),
        "timeout": str(timeout),
        # explicit destination: overwrite it. unknown name: never clobber a file another download is writing.
        "allow-overwrite": "false" if unique_name else "true",
        "auto-file-renaming": "true" if unique_name else "false",
        "header": [f"{k}: {v}" for k, v in _build_headers(headers).items()],
    }
    if out_name:
        opts["out"] = out_name
    return opts


async def _emit_progress(
    cb,
    pct,
    speed,
    eta,
    current,
    total,
    done_bytes: int = 0,
    total_bytes: int = 0,
    speed_bps: int = 0,
):
    try:
        try:
            res = cb(
                percent=pct,
                speed=speed,
                eta=eta,
                current=current,
                total=total,
                done_bytes=done_bytes,
                total_bytes=total_bytes,
                speed_bps=speed_bps,
            )
        except TypeError:
            try:
                res = cb(percent=pct, speed=speed, eta=eta, current=current, total=total)
            except TypeError:
                res = cb(pct)
        if asyncio.iscoroutine(res):
            await res
    except Exception:
        pass


async def _rpc_download(
    url: str,
    options: Dict[str, Any],
    progress_callback: Optional[Callable[..., Any]] = None,
    emit_interval: float = 2.0,
) -> Tuple[bool, Optional[str], Optional[str]]:
    """Queue `url` on the daemon and wait for it. Returns (ok, file_path, error_message)."""
    d = _daemon
    gid = await d.rpc("aria2.addUri", [url], options)
    started = time.monotonic()
    last_emit = 0.0
    try:
        while True:
            st = await d.rpc("aria2.tellStatus", gid, _STATUS_KEYS)
            status = st.get("status")
            if status == "complete":
                path = next((f.get("path") for f in st.get("files", []) if f.get("path")), None)
                if progress_callback:
                    total = int(st.get("totalLength") or st.get("completedLength") or 0)
                    done = int(st.get("completedLength") or total)
                    elapsed = max(time.monotonic() - started, 0.001)
                    speed = int(st.get("downloadSpeed") or 0) or int(done / elapsed)
                    await _emit_progress(
                        progress_callback, 100.0, f"{_fmt_size(speed)}/s", "00:00",
                        _fmt_size(done), _fmt_size(total) if total else "N/A",
                        done_bytes=done, total_bytes=total, speed_bps=speed,
                    )
                return True, path, None
            if status in ("error", "removed"):
                return False, None, st.get("errorMessage") or status

            if progress_callback and status == "active":
                now = time.monotonic()
                if now - last_emit >= emit_interval:
                    last_emit = now
                    total = int(st.get("totalLength") or 0)
                    done = int(st.get("completedLength") or 0)
                    speed = int(st.get("downloadSpeed") or 0)
                    pct = (done / total * 100.0) if total > 0 else 0.0
                    eta = _format_eta_sec((total - done) / speed) if (speed > 0 and total > done) else "--:--"
                    await _emit_progress(
                        progress_callback, pct, f"{_fmt_size(speed)}/s", eta,
                        _fmt_size(done), _fmt_size(total) if total else "N/A",
                        done_bytes=done, total_bytes=total, speed_bps=speed,
                    )

            elapsed = time.monotonic() - started
            await asyncio.sleep(
                0.01 if elapsed < 0.5 else (0.025 if elapsed < 2.0 else (0.08 if elapsed < 8.0 else 0.2))
            )
    except asyncio.CancelledError:
        try:
            await asyncio.shield(d.rpc("aria2.remove", gid))   # stop the transfer if the caller cancels
        except Exception:
            pass
        raise
    finally:
        try:
            await asyncio.shield(d.rpc("aria2.removeDownloadResult", gid))   # free aria2's result memory
        except Exception:
            pass


# =====================================================================
# --- [ PUBLIC API ] ---
# =====================================================================

async def aria2_download(
    url: str,
    dest_path: str,
    headers: Optional[Dict[str, str]] = None,
    connections: int = 16,
    timeout: int = 60,
    progress_callback: Optional[Callable[..., Any]] = None,
    emit_interval: float = 2.0,
) -> bool:
    if not await _check_aria2_available():
        return await _fallback_aiohttp_download(
            url, dest_path, headers, progress_callback=progress_callback, emit_interval=emit_interval
        )

    out_dir = os.path.dirname(dest_path) or "."
    out_name = os.path.basename(dest_path)
    os.makedirs(out_dir, exist_ok=True)

    if await _daemon.ensure():
        try:
            opts = _build_options(out_dir, out_name, headers, connections, timeout, unique_name=False)
            ok, _path, err = await _rpc_download(
                url, opts, progress_callback=progress_callback, emit_interval=emit_interval
            )
            if ok and os.path.exists(dest_path) and os.path.getsize(dest_path) >= 1:
                logger.info(f"[aria2] Downloaded: {dest_path}")
                return True
            logger.warning(f"aria2 failed for {url}: {err}. Trying aiohttp fallback...")
            return await _fallback_aiohttp_download(
                url, dest_path, headers, progress_callback=progress_callback, emit_interval=emit_interval
            )
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.warning(f"aria2 daemon error ({e!r}); using one-shot aria2c process instead.")

    return await _legacy_aria2_download(url, dest_path, headers, connections, timeout)


async def aria2_download_smart(
    url: str,
    dest_dir: str,
    headers: Optional[Dict[str, str]] = None,
    connections: int = 16,
    timeout: int = 300,
    progress_callback: Optional[Callable[..., Any]] = None,
) -> Dict[str, Any]:
    if not await _check_aria2_available():
        logger.info("[aria2_download_smart] aria2c not found, using chunked streaming fallback.")
        return await _fallback_smart_stream_download(url, dest_dir, headers=headers, timeout=timeout,
                                                     progress_callback=progress_callback)

    os.makedirs(dest_dir, exist_ok=True)

    if await _daemon.ensure():
        try:
            opts = _build_options(dest_dir, None, headers, connections, timeout, unique_name=True)
            ok, path, err = await _rpc_download(url, opts, progress_callback)
            # If a host rejects 16 simultaneous connections (429/503/rate-limit/reset),
            # step down to 4 connections via aria2 before falling all the way back to 1-conn aiohttp.
            if not ok and connections > 4 and err and any(
                k in str(err).lower() for k in ("429", "503", "403", "reset", "closed", "timeout", "aborted")
            ):
                logger.warning(f"aria2 (16 conns) ditolak/error untuk {url}: {err}. Retry aria2 dengan 4 koneksi...")
                opts_step = _build_options(dest_dir, None, headers, 4, timeout, unique_name=True)
                ok, path, err = await _rpc_download(url, opts_step, progress_callback)
            if ok and path and os.path.exists(path):
                file_path = os.path.join(dest_dir, os.path.basename(path))
                return {"success": True, "file_path": file_path, "error": None,
                        "looks_like_html": _looks_like_html_file(file_path)}
            logger.warning(f"aria2 failed for {url}: {err}. Trying streaming fallback...")
            fallback_res = await _fallback_smart_stream_download(
                url, dest_dir, headers=headers, timeout=timeout, progress_callback=progress_callback)
            if fallback_res["success"]:
                return fallback_res
            return {"success": False, "file_path": None,
                    "error": err or fallback_res.get("error") or "aria2 download failed",
                    "looks_like_html": False}
        except asyncio.CancelledError:
            raise
        except Exception as e:
            logger.warning(f"aria2 daemon error ({e!r}); using one-shot aria2c process instead.")

    return await _legacy_aria2_download_smart(url, dest_dir, headers, connections, timeout, progress_callback)


async def aria2_download_many(
    items: List[Union[Tuple[str, str], Dict[str, Any]]],
    headers: Optional[Dict[str, str]] = None,
    connections: int = 16,
    timeout: int = 60,
) -> List[bool]:
    """
    Download many files at once. Each item is (url, dest_path) or
    {"url": ..., "dest_path": ..., "headers": {...}}. Returns one bool per item, same order.
    aria2c runs ARIA2_MAX_CONCURRENT at a time and queues the rest.
    """
    jobs = []
    for it in items:
        if isinstance(it, dict):
            jobs.append(aria2_download(it["url"], it["dest_path"], headers=it.get("headers", headers),
                                       connections=connections, timeout=timeout))
        else:
            jobs.append(aria2_download(it[0], it[1], headers=headers, connections=connections, timeout=timeout))
    results = await asyncio.gather(*jobs, return_exceptions=True)
    return [r is True for r in results]
