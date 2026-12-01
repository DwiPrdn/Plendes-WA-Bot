"""
gofile_upload.py

High-throughput Gofile.io uploader:
- Uses 4MB async streaming chunks (read off the event loop) with explicit Content-Length
  instead of aiohttp's default 64KB chunked FormData reader.
- Prioritizes Gofile's low-latency Anycast endpoint (`upload.gofile.io/uploadfile`)
  with automatic fallback to AP regional endpoints and dynamic `/servers` nodes.
- Real-time non-blocking progress reporting (speed, ETA, percent).
"""
import os
import time
import json
import uuid
import socket
import asyncio
import logging
from typing import Optional, Callable, Any, List
import aiohttp

logger = logging.getLogger("GofileUpload")

# Regional & Anycast fallback endpoints (Note: upload-ap-sgp / SG Anycast is often congested ~3 MB/s,
# whereas direct `store-*.gofile.io` nodes & `upload-ap-tyo` consistently sustain 20-35+ MB/s).
REGIONAL_UPLOAD_URLS = (
    "https://upload-ap-tyo.gofile.io/uploadfile",
    "https://upload-ap-hkg.gofile.io/uploadfile",
    "https://upload.gofile.io/uploadfile",
)

UPLOAD_CHUNK_SIZE = 4 * 1024 * 1024  # 4MB per disk read / socket write


async def _get_direct_gofile_servers(session: aiohttp.ClientSession) -> List[str]:
    """Fetch Gofile's least-loaded direct store nodes from /servers in Gofile's recommended load order."""
    urls: List[str] = []
    try:
        async with session.get(
            "https://api.gofile.io/servers",
            headers={"User-Agent": "Mozilla/5.0"},
            timeout=aiohttp.ClientTimeout(total=3.0),
        ) as resp:
            if resp.status == 200:
                data = await resp.json()
                if data.get("status") == "ok":
                    # Respect Gofile's own load-balanced order in `servers` first
                    for key in ("servers", "serversAllZone"):
                        for srv in data.get("data", {}).get(key, []) or []:
                            name = srv.get("name")
                            if not name:
                                continue
                            u = f"https://{name}.gofile.io/contents/uploadfile"
                            if u not in urls:
                                urls.append(u)
                            if len(urls) >= 4:
                                return urls
    except Exception:
        pass
    return urls


async def get_best_gofile_server(session: aiohttp.ClientSession) -> str:
    """Return the fastest direct Gofile upload endpoint."""
    direct = await _get_direct_gofile_servers(session)
    return direct[0] if direct else REGIONAL_UPLOAD_URLS[0]


async def _stream_upload_once(
    session: aiohttp.ClientSession,
    target_url: str,
    file_path: str,
    file_name: str,
    file_size: int,
    headers: dict,
    folder_id: Optional[str],
    progress_callback: Optional[Callable[..., Any]],
) -> dict:
    boundary = f"----GofileFastBoundary{uuid.uuid4().hex}"
    safe_fname = file_name.replace('"', "'").replace("\r", "").replace("\n", "")

    prefix_parts = []
    if folder_id:
        prefix_parts.append(
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="folderId"\r\n\r\n'
            f"{folder_id}\r\n"
        )
    prefix_parts.append(
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{safe_fname}"\r\n'
        f"Content-Type: application/octet-stream\r\n\r\n"
    )
    head_bytes = "".join(prefix_parts).encode("utf-8")
    tail_bytes = f"\r\n--{boundary}--\r\n".encode("utf-8")
    total_content_len = len(head_bytes) + file_size + len(tail_bytes)

    req_headers = dict(headers)
    req_headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
    req_headers["Content-Length"] = str(total_content_len)

    bytes_sent = 0
    done_event = asyncio.Event()

    async def _body_generator():
        nonlocal bytes_sent
        yield head_bytes
        loop = asyncio.get_running_loop()
        with open(file_path, "rb") as f:
            while True:
                chunk = await loop.run_in_executor(None, f.read, UPLOAD_CHUNK_SIZE)
                if not chunk:
                    break
                bytes_sent += len(chunk)
                yield chunk
        yield tail_bytes

    async def _progress_loop():
        last_bytes = 0
        last_time = time.monotonic()
        while not done_event.is_set():
            try:
                await asyncio.sleep(2.0)
            except asyncio.CancelledError:
                break
            if done_event.is_set():
                break

            now = time.monotonic()
            current = min(bytes_sent, file_size)
            interval = max(now - last_time, 0.001)
            instant_speed = max(0.0, (current - last_bytes) / interval)
            last_bytes = current
            last_time = now

            if current >= file_size:
                action = "📤 Processing on Gofile..."
                percent = 100.0
                speed_val = 0.0
                eta_val = 0.0
            else:
                action = "📤 Uploading ke Gofile..."
                percent = min(99.0, (current / file_size) * 100.0) if file_size > 0 else 0.0
                eta_val = (file_size - current) / instant_speed if (instant_speed > 0 and file_size > current) else 0.0
                speed_val = instant_speed

            if progress_callback:
                try:
                    res = progress_callback(
                        percent=percent,
                        current=current,
                        total=file_size,
                        speed=speed_val,
                        eta=eta_val,
                        filename=file_name,
                        action=action,
                    )
                    if asyncio.iscoroutine(res):
                        asyncio.ensure_future(res)
                except Exception:
                    pass

    monitor_task = asyncio.create_task(_progress_loop()) if progress_callback else None
    t0 = time.monotonic()
    try:
        timeout = aiohttp.ClientTimeout(total=7200, sock_connect=15, sock_read=300)
        async with session.post(
            target_url,
            data=_body_generator(),
            headers=req_headers,
            timeout=timeout,
        ) as resp:
            resp_text = await resp.text()
            if resp.status != 200:
                raise RuntimeError(f"HTTP {resp.status}: {resp_text[:300]}")
            try:
                result = json.loads(resp_text)
            except Exception:
                raise RuntimeError(f"Invalid JSON (HTTP {resp.status}): {resp_text[:300]}")
            if result.get("status") != "ok":
                raise RuntimeError(f"API error: {result}")
            dt = max(time.monotonic() - t0, 0.001)
            logger.info(
                f"[GofileUpload] Uploaded {file_name} ({file_size / 1048576:.1f}MB) "
                f"via {target_url.split('/')[2]} in {dt:.1f}s = {(file_size / 1048576) / dt:.2f} MB/s"
            )
            return result["data"]
    finally:
        done_event.set()
        if monitor_task:
            monitor_task.cancel()
            try:
                await monitor_task
            except asyncio.CancelledError:
                pass


async def upload_to_gofile(
    file_path: str,
    token: Optional[str] = None,
    folder_id: Optional[str] = None,
    progress_callback: Optional[Callable[..., Any]] = None,
) -> dict:
    """
    Upload SATU file ke gofile.io dengan 4MB async streaming, explicit Content-Length,
    dan automatic endpoint fallback.
    Return dict hasil dari API ('downloadPage', 'fileId', dst).
    """
    if not os.path.exists(file_path):
        raise FileNotFoundError(f"File tidak ditemukan: {file_path}")

    headers = {"User-Agent": "Mozilla/5.0"}
    if token:
        headers["Authorization"] = f"Bearer {token}"

    file_size = os.path.getsize(file_path)
    file_name = os.path.basename(file_path)

    connector = aiohttp.TCPConnector(family=socket.AF_INET, force_close=True, ttl_dns_cache=300)
    last_err: Optional[Exception] = None

    async with aiohttp.ClientSession(connector=connector) as session:
        direct_urls = await _get_direct_gofile_servers(session)
        endpoints = direct_urls + [u for u in REGIONAL_UPLOAD_URLS if u not in direct_urls]
        for target_url in endpoints:
            try:
                data = await _stream_upload_once(
                    session, target_url, file_path, file_name, file_size,
                    headers, folder_id, progress_callback,
                )
                if progress_callback:
                    try:
                        res = progress_callback(
                            percent=100.0,
                            current=file_size,
                            total=file_size,
                            speed=0.0,
                            eta=0.0,
                            filename=file_name,
                            action="📤 Processing on Gofile...",
                        )
                        if asyncio.iscoroutine(res):
                            await res
                    except Exception:
                        pass
                return data
            except Exception as e:
                last_err = e
                logger.warning(f"[GofileUpload] Endpoint {target_url} gagal: {e}")

    raise RuntimeError(f"Gofile upload gagal di semua server: {last_err}")
