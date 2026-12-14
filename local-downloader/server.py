"""
local-downloader/server.py — 影譯字幕 本機直連下載與高速播放伺服器 (v1.6)

Runs strictly on http://127.0.0.1:8788 (local loopback only, exclusive socket lock):
 - Serves the FULL 影譯字幕 Web App directly at http://127.0.0.1:8788/ (zero CORS/PNA friction!)
 - Also allows https://egotsai.github.io to connect cleanly via CORS + Private Network Access
 - Downloads videos from YouTube & 1,000+ websites via yt-dlp + bundled ffmpeg into
   ~/Downloads/影譯字幕下載/ as H.264/AAC MP4
 - Computes the exact same 3-point SHA-256 content fingerprint as subtitle-io.js so downloaded
   videos auto-match Google Drive Cloud Subtitles identically across devices
 - Supports HTTP Range streaming (GET/HEAD /api/file/<id>) so even 4GB+ downloaded MP4s play
   and extract audio for full .srt generation with ZERO RAM spike and ZERO manual drag-and-drop!
"""

from __future__ import annotations

import hashlib
import json
import mimetypes
import os
import re
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import yt_dlp

try:
    import imageio_ffmpeg

    FFMPEG_EXE = imageio_ffmpeg.get_ffmpeg_exe()
except Exception:
    FFMPEG_EXE = None

HOST = "127.0.0.1"
PORT = 8788
APP_DIR = Path(__file__).resolve().parent.parent
DOWNLOAD_DIR = Path.home() / "Downloads" / "影譯字幕下載"
DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)

ALLOWED_STATIC_EXTS = {".html", ".js", ".mjs", ".css", ".svg", ".png", ".ico", ".json"}

ALLOWED_ORIGINS = {
    "https://egotsai.github.io",
    f"http://{HOST}:{PORT}",
    f"http://localhost:{PORT}",
}

QUALITY_FORMATS = {
    "best": "bv*[ext=mp4][vcodec^=avc1]+ba[ext=m4a]/bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b",
    "1080": "bv*[height<=1080][ext=mp4][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[height<=1080][ext=mp4]/bv*[height<=1080]+ba/b",
    "720": "bv*[height<=720][ext=mp4][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720][ext=mp4]/bv*[height<=720]+ba/b",
    "480": "bv*[height<=480][ext=mp4]+ba[ext=m4a]/b[height<=480][ext=mp4]/bv*[height<=480]+ba/b",
    "audio": "ba[ext=m4a]/ba/b",
}

JOBS_LOCK = threading.Lock()
JOBS: dict[str, dict[str, Any]] = {}


class ExclusiveThreadingHTTPServer(ThreadingHTTPServer):
    """Prevents silent dual-bind port collisions on Windows."""

    allow_reuse_address = False
    daemon_threads = True

    def server_bind(self) -> None:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            try:
                self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            except OSError:
                pass
        super().server_bind()


def safe_print(*args: Any, **kwargs: Any) -> None:
    try:
        print(*args, **kwargs, flush=True)
    except Exception:
        pass


def is_allowed_origin(origin: str | None) -> bool:
    if not origin:
        return True
    if origin in ALLOWED_ORIGINS:
        return True
    if re.match(r"^http://(127\.0\.0\.1|localhost)(:\d+)?$", origin):
        return True
    return False


def validate_url(url: str) -> str:
    u = str(url or "").strip()
    if not re.match(r"^https?://", u, re.IGNORECASE):
        raise ValueError("僅支援 http:// 或 https:// 影片網址")
    return u


def compute_file_fingerprint(fp: Path) -> str:
    """Exact match for subtitle-io.js computeLocalFileFingerprint (size 8B + head/mid/tail 64KB)."""
    sample = 64 * 1024
    size = fp.stat().st_size
    h = hashlib.sha256()
    h.update(struct.pack(">Q", size))
    with fp.open("rb") as f:
        if size <= sample * 3:
            h.update(f.read())
        else:
            h.update(f.read(sample))
            mid_start = max(0, (size // 2) - (sample // 2))
            f.seek(mid_start)
            h.update(f.read(sample))
            f.seek(max(0, size - sample))
            h.update(f.read(sample))
    return h.hexdigest()[:20]


def resolve_job_file(job_id: str) -> Path | None:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        file_path_str = job.get("filePath") if job else None
    if not file_path_str:
        return None
    p = Path(file_path_str).resolve()
    try:
        p.relative_to(DOWNLOAD_DIR.resolve())
    except ValueError:
        return None
    return p if p.is_file() else None


def public_job_view(job: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": job["id"],
        "url": job["url"],
        "quality": job["quality"],
        "status": job["status"],  # queued | probing | downloading | merging | done | error | cancelled
        "title": job.get("title") or "",
        "percent": round(float(job.get("percent") or 0.0), 1),
        "speed": job.get("speed") or "",
        "eta": job.get("eta") or "",
        "downloadedBytes": int(job.get("downloadedBytes") or 0),
        "totalBytes": int(job.get("totalBytes") or 0),
        "fileName": job.get("fileName") or "",
        "fileSize": int(job.get("fileSize") or 0),
        "fingerprint": job.get("fingerprint") or "",
        "duration": int(job.get("duration") or 0),
        "error": job.get("error") or "",
        "createdAt": job.get("createdAt") or 0,
        "finishedAt": job.get("finishedAt") or 0,
    }


def format_speed(bps: float | None) -> str:
    if not bps or bps <= 0:
        return ""
    mb = bps / (1024 * 1024)
    if mb >= 1:
        return f"{mb:.1f} MB/s"
    return f"{bps / 1024:.0f} KB/s"


def format_eta(sec: float | None) -> str:
    if sec is None or sec < 0:
        return ""
    s = int(sec)
    m, r = divmod(s, 60)
    h, m = divmod(m, 60)
    if h > 0:
        return f"{h}:{m:02d}:{r:02d}"
    return f"{m:02d}:{r:02d}"


def build_base_ydl_opts(referer: str = "") -> dict[str, Any]:
    opts: dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "retries": 3,
        "fragment_retries": 5,
        "concurrent_fragment_downloads": 4,
        "socket_timeout": 20,
        "http_headers": {
            "User-Agent": (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
            ),
        },
    }
    if referer and re.match(r"^https?://", referer, re.IGNORECASE):
        opts["http_headers"]["Referer"] = referer
    if FFMPEG_EXE and os.path.isfile(FFMPEG_EXE):
        opts["ffmpeg_location"] = FFMPEG_EXE
    return opts


def friendly_download_error(raw_err: str) -> str:
    clean = re.sub(r"\x1b\[[0-9;]*m", "", str(raw_err or "")).strip()
    low = clean.lower()
    if "403" in low or "cloudflare" in low or "captcha" in low or "just a moment" in low:
        return (
            "此網站有防爬蟲／Cloudflare 驗證限制，無法直接由網址下載。"
            "建議在原網頁點書籤「🎯 抓主影片並翻譯」自動抓出真實 .m3u8 串流網址再下載，或使用「🖥️ 擷取分頁即時翻」。"
        )
    if "unsupported url" in low:
        return (
            "yt-dlp 尚未直接支援此網頁結構。"
            "建議在該影片網頁按一下書籤列的「🎯 抓主影片並翻譯」抓出 .m3u8／.mp4 串流網址即可直接下載！"
        )
    return clean[:320]


def run_download_job(job_id: str) -> None:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return
        url = job["url"]
        quality = job["quality"]
        referer = job.get("referer") or ""
        cancel_ev: threading.Event = job["_cancel"]
        job["status"] = "probing"

    fmt = QUALITY_FORMATS.get(quality, QUALITY_FORMATS["720"])
    is_audio = quality == "audio"
    out_tmpl = str(DOWNLOAD_DIR / "%(title).75B [%(id).20B].%(ext)s")

    def progress_hook(d: dict[str, Any]) -> None:
        if cancel_ev.is_set():
            raise yt_dlp.utils.DownloadCancelled("使用者取消下載")
        st = d.get("status")
        with JOBS_LOCK:
            j = JOBS.get(job_id)
            if not j:
                return
            if st == "downloading":
                j["status"] = "downloading"
                dl = d.get("downloaded_bytes") or 0
                tot = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                j["downloadedBytes"] = int(dl)
                j["totalBytes"] = int(tot)
                if tot > 0:
                    j["percent"] = min(99.5, (dl / tot) * 100.0)
                elif d.get("fragment_count"):
                    idx = d.get("fragment_index") or 0
                    cnt = d.get("fragment_count") or 1
                    j["percent"] = min(99.5, (idx / cnt) * 100.0)
                j["speed"] = format_speed(d.get("speed"))
                j["eta"] = format_eta(d.get("eta"))
            elif st == "finished":
                j["status"] = "merging"
                j["percent"] = 99.5
                j["speed"] = ""
                j["eta"] = "合併 MP4 中..."
                if d.get("filename"):
                    j["_lastHookFile"] = d["filename"]

    def postprocessor_hook(d: dict[str, Any]) -> None:
        if d.get("status") == "finished":
            fp = d.get("info_dict", {}).get("filepath")
            if fp:
                with JOBS_LOCK:
                    j = JOBS.get(job_id)
                    if j:
                        j["_finalFile"] = fp

    opts = build_base_ydl_opts(referer)
    opts.update(
        {
            "format": fmt,
            "outtmpl": out_tmpl,
            "restrictfilenames": False,
            "windowsfilenames": True,
            "progress_hooks": [progress_hook],
            "postprocessor_hooks": [postprocessor_hook],
            "overwrites": False,
        }
    )
    if not is_audio:
        opts["merge_output_format"] = "mp4"
    else:
        opts["postprocessors"] = [
            {"key": "FFmpegExtractAudio", "preferredcodec": "m4a", "preferredquality": "128"}
        ]

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
            if not info:
                raise RuntimeError("無法從此網址解析出影片串流")
            if "entries" in info and info["entries"]:
                info = next((e for e in info["entries"] if e), info)

            title = str(info.get("title") or "downloaded_video")
            duration = int(info.get("duration") or 0)

            final_path: Path | None = None
            candidates: list[str] = []
            with JOBS_LOCK:
                j = JOBS.get(job_id)
                if j:
                    if j.get("_finalFile"):
                        candidates.append(j["_finalFile"])
                    if j.get("_lastHookFile"):
                        candidates.append(j["_lastHookFile"])
            req_dls = info.get("requested_downloads") or []
            for rd in req_dls:
                if isinstance(rd, dict) and rd.get("filepath"):
                    candidates.insert(0, rd["filepath"])
            try:
                candidates.append(ydl.prepare_filename(info))
            except Exception:
                pass

            for c in candidates:
                if not c:
                    continue
                p = Path(c)
                if p.is_file():
                    final_path = p
                    break
                for ext in (".mp4", ".m4a", ".mkv", ".webm"):
                    alt = p.with_suffix(ext)
                    if alt.is_file():
                        final_path = alt
                        break
                if final_path:
                    break

            if not final_path or not final_path.is_file():
                recent = sorted(
                    (f for f in DOWNLOAD_DIR.iterdir() if f.is_file() and time.time() - f.stat().st_mtime < 30),
                    key=lambda f: f.stat().st_mtime,
                    reverse=True,
                )
                if recent:
                    final_path = recent[0]

            if not final_path or not final_path.is_file():
                raise RuntimeError("下載完成但找不到輸出檔案")

            size_bytes = final_path.stat().st_size
            fingerprint = compute_file_fingerprint(final_path)
            with JOBS_LOCK:
                j = JOBS.get(job_id)
                if j:
                    j["status"] = "done"
                    j["title"] = title
                    j["duration"] = duration
                    j["percent"] = 100.0
                    j["speed"] = ""
                    j["eta"] = ""
                    j["filePath"] = str(final_path)
                    j["fileName"] = final_path.name
                    j["fileSize"] = size_bytes
                    j["fingerprint"] = fingerprint
                    j["finishedAt"] = int(time.time() * 1000)
            safe_print(f"[done] {final_path.name} ({size_bytes / (1024*1024):.1f} MB) fp={fingerprint}")
    except yt_dlp.utils.DownloadCancelled:
        with JOBS_LOCK:
            j = JOBS.get(job_id)
            if j:
                j["status"] = "cancelled"
                j["error"] = "已取消下載"
        safe_print(f"[cancelled] {job_id}")
    except Exception as exc:
        err_msg = friendly_download_error(str(exc))
        with JOBS_LOCK:
            j = JOBS.get(job_id)
            if j:
                j["status"] = "error"
                j["error"] = err_msg
        safe_print(f"[error] {job_id}: {err_msg}", file=sys.stderr)


def scan_existing_downloads() -> list[dict[str, Any]]:
    media_exts = {".mp4", ".mkv", ".webm", ".mov", ".m4v", ".m4a", ".mp3", ".wav", ".ts"}
    items: list[dict[str, Any]] = []
    known_paths: set[str] = set()
    with JOBS_LOCK:
        for j in JOBS.values():
            if j.get("filePath"):
                known_paths.add(str(Path(j["filePath"]).resolve()))

    if not DOWNLOAD_DIR.exists():
        return items
    files = sorted(
        (f for f in DOWNLOAD_DIR.iterdir() if f.is_file() and f.suffix.lower() in media_exts),
        key=lambda f: f.stat().st_mtime,
        reverse=True,
    )
    for f in files[:30]:
        rp = str(f.resolve())
        if rp in known_paths:
            continue
        jid = "disk_" + uuid.uuid5(uuid.NAMESPACE_URL, rp).hex[:12]
        st = f.stat()
        with JOBS_LOCK:
            if jid not in JOBS:
                try:
                    fp_hex = compute_file_fingerprint(f)
                except Exception:
                    fp_hex = ""
                JOBS[jid] = {
                    "id": jid,
                    "url": "",
                    "quality": "mp4",
                    "status": "done",
                    "title": f.stem,
                    "percent": 100.0,
                    "filePath": rp,
                    "fileName": f.name,
                    "fileSize": st.st_size,
                    "fingerprint": fp_hex,
                    "duration": 0,
                    "createdAt": int(st.st_mtime * 1000),
                    "finishedAt": int(st.st_mtime * 1000),
                    "_cancel": threading.Event(),
                }
            items.append(public_job_view(JOBS[jid]))
    return items


class DownloaderHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        if args and isinstance(args[0], str) and ("/api/jobs" in args[0] or "/api/job/" in args[0]):
            return
        try:
            super().log_message(fmt, *args)
        except Exception:
            pass

    def _send_cors_headers(self) -> None:
        origin = self.headers.get("Origin")
        if origin and is_allowed_origin(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        elif not origin:
            self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Range")
        self.send_header("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges")
        self.send_header("Access-Control-Allow-Private-Network", "true")

    def _send_json(self, code: int, obj: dict[str, Any]) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > 256 * 1024:
            return {}
        raw = self.rfile.read(length).decode("utf-8", errors="replace")
        return json.loads(raw) if raw.strip() else {}

    def _serve_static_app_file(self, url_path: str, head_only: bool = False) -> bool:
        rel = "index.html" if url_path in ("/", "/index.html") else url_path.lstrip("/")
        if "/" in rel or "\\" in rel or ".." in rel:
            return False
        target = (APP_DIR / rel).resolve()
        try:
            target.relative_to(APP_DIR.resolve())
        except ValueError:
            return False
        if not target.is_file() or target.suffix.lower() not in ALLOWED_STATIC_EXTS:
            return False

        ext = target.suffix.lower()
        ctype_map = {
            ".html": "text/html; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
            ".mjs": "application/javascript; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".svg": "image/svg+xml",
            ".json": "application/json; charset=utf-8",
            ".png": "image/png",
            ".ico": "image/x-icon",
        }
        data = target.read_bytes()
        self.send_response(200)
        self._send_cors_headers()
        self.send_header("Content-Type", ctype_map.get(ext, "application/octet-stream"))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if not head_only:
            self.wfile.write(data)
        return True

    def _serve_job_file(self, job_id: str, head_only: bool = False) -> None:
        fp = resolve_job_file(job_id)
        if not fp:
            self._send_json(404, {"ok": False, "error": "找不到檔案"})
            return

        file_size = fp.stat().st_size
        ctype = mimetypes.guess_type(fp.name)[0] or "video/mp4"
        range_hdr = self.headers.get("Range")
        start = 0
        end = file_size - 1
        status = 200

        if range_hdr and range_hdr.startswith("bytes="):
            m = re.match(r"bytes=(\d*)-(\d*)", range_hdr)
            if m:
                if m.group(1):
                    start = int(m.group(1))
                if m.group(2):
                    end = min(file_size - 1, int(m.group(2)))
                if start <= end < file_size:
                    status = 206

        length = end - start + 1
        self.send_response(status)
        self._send_cors_headers()
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(length))
        encoded_name = urllib.parse.quote(fp.name)
        self.send_header("Content-Disposition", f"inline; filename*=UTF-8''{encoded_name}")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
        self.end_headers()
        if head_only:
            return

        try:
            with fp.open("rb") as fh:
                fh.seek(start)
                rem = length
                while rem > 0:
                    chunk = fh.read(min(256 * 1024, rem))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    rem -= len(chunk)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def do_OPTIONS(self) -> None:
        origin = self.headers.get("Origin")
        if origin and not is_allowed_origin(origin):
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(204)
        self._send_cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_HEAD(self) -> None:
        origin = self.headers.get("Origin")
        if origin and not is_allowed_origin(origin):
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path.startswith("/api/file/"):
            job_id = urllib.parse.unquote(parsed.path[len("/api/file/") :]).strip()
            self._serve_job_file(job_id, head_only=True)
            return
        if self._serve_static_app_file(parsed.path, head_only=True):
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:
        origin = self.headers.get("Origin")
        if origin and not is_allowed_origin(origin):
            self._send_json(403, {"ok": False, "error": "Origin not allowed"})
            return

        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/health":
            self._send_json(
                200,
                {
                    "ok": True,
                    "service": "ai-video-sub-local-downloader",
                    "version": "1.6.0",
                    "ytDlpVersion": getattr(yt_dlp.version, "__version__", "unknown"),
                    "hasFfmpeg": bool(FFMPEG_EXE and os.path.isfile(FFMPEG_EXE)),
                    "downloadDir": str(DOWNLOAD_DIR),
                },
            )
            return

        if path == "/api/jobs":
            scan_existing_downloads()
            with JOBS_LOCK:
                all_jobs = sorted(
                    (public_job_view(j) for j in JOBS.values()),
                    key=lambda x: x["createdAt"],
                    reverse=True,
                )
            self._send_json(200, {"ok": True, "downloadDir": str(DOWNLOAD_DIR), "jobs": all_jobs[:30]})
            return

        if path.startswith("/api/job/"):
            job_id = urllib.parse.unquote(path[len("/api/job/") :]).strip()
            with JOBS_LOCK:
                j = JOBS.get(job_id)
                view = public_job_view(j) if j else None
            if not view:
                self._send_json(404, {"ok": False, "error": "找不到下載任務"})
                return
            self._send_json(200, {"ok": True, "job": view})
            return

        if path.startswith("/api/file/"):
            job_id = urllib.parse.unquote(path[len("/api/file/") :]).strip()
            self._serve_job_file(job_id, head_only=False)
            return

        # Serve the full 影譯字幕 Web App directly from http://127.0.0.1:8788/ !
        if self._serve_static_app_file(path, head_only=False):
            return

        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:
        origin = self.headers.get("Origin")
        if origin and not is_allowed_origin(origin):
            self._send_json(403, {"ok": False, "error": "Origin not allowed"})
            return

        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        try:
            body = self._read_json_body()
        except Exception:
            self._send_json(400, {"ok": False, "error": "Invalid JSON"})
            return

        if path == "/api/probe":
            try:
                url = validate_url(body.get("url", ""))
                referer = str(body.get("referer") or "").strip()
                opts = build_base_ydl_opts(referer)
                opts["skip_download"] = True
                with yt_dlp.YoutubeDL(opts) as ydl:
                    info = ydl.extract_info(url, download=False)
                if not info:
                    raise RuntimeError("無法取得影片資訊")
                if "entries" in info and info["entries"]:
                    info = next((e for e in info["entries"] if e), info)
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "title": str(info.get("title") or ""),
                        "duration": int(info.get("duration") or 0),
                        "extractor": str(info.get("extractor_key") or info.get("extractor") or ""),
                        "thumbnail": str(info.get("thumbnail") or ""),
                    },
                )
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": friendly_download_error(str(exc))})
            return

        if path == "/api/download":
            try:
                url = validate_url(body.get("url", ""))
            except ValueError as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
                return

            quality = str(body.get("quality") or "720").strip()
            if quality not in QUALITY_FORMATS:
                quality = "720"
            referer = str(body.get("referer") or "").strip()
            title_hint = str(body.get("title") or "").strip()

            job_id = uuid.uuid4().hex[:12]
            job = {
                "id": job_id,
                "url": url,
                "quality": quality,
                "referer": referer,
                "status": "queued",
                "title": title_hint or url,
                "percent": 0.0,
                "speed": "",
                "eta": "",
                "downloadedBytes": 0,
                "totalBytes": 0,
                "filePath": "",
                "fileName": "",
                "fileSize": 0,
                "fingerprint": "",
                "duration": 0,
                "error": "",
                "createdAt": int(time.time() * 1000),
                "finishedAt": 0,
                "_cancel": threading.Event(),
            }
            with JOBS_LOCK:
                JOBS[job_id] = job

            t = threading.Thread(target=run_download_job, args=(job_id,), daemon=True)
            t.start()
            safe_print(f"[start] {job_id} ({quality}) {url}")
            self._send_json(200, {"ok": True, "job": public_job_view(job)})
            return

        if path.startswith("/api/cancel/"):
            job_id = urllib.parse.unquote(path[len("/api/cancel/") :]).strip()
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                if job and job["status"] in ("queued", "probing", "downloading", "merging"):
                    job["_cancel"].set()
                    job["status"] = "cancelled"
                    job["error"] = "已取消下載"
            self._send_json(200, {"ok": True})
            return

        if path == "/api/reveal":
            job_id = str(body.get("jobId") or "").strip()
            fp = resolve_job_file(job_id) if job_id else None
            try:
                if fp and fp.is_file():
                    subprocess.Popen(["explorer", "/select,", str(fp)])
                else:
                    subprocess.Popen(["explorer", str(DOWNLOAD_DIR)])
                self._send_json(200, {"ok": True, "path": str(fp or DOWNLOAD_DIR)})
            except Exception as exc:
                self._send_json(500, {"ok": False, "error": str(exc)})
            return

        self._send_json(404, {"ok": False, "error": "Not found"})


def is_already_running() -> bool:
    try:
        with urllib.request.urlopen(f"http://{HOST}:{PORT}/api/health", timeout=1.2) as r:
            return r.status == 200
    except Exception:
        return False


def main() -> None:
    auto_open = "--open" in sys.argv
    if is_already_running():
        safe_print(f"[info] 影譯字幕本機直連伺服器已在 http://{HOST}:{PORT}/ 運作中！")
        if auto_open:
            webbrowser.open(f"http://{HOST}:{PORT}/")
        return

    scan_existing_downloads()
    try:
        server = ExclusiveThreadingHTTPServer((HOST, PORT), DownloaderHandler)
    except OSError as exc:
        safe_print(f"[error] 無法綁定埠號 {PORT}（可能被舊程序佔用）：{exc}", file=sys.stderr)
        sys.exit(1)

    safe_print("=" * 64)
    safe_print("  影譯字幕 本機直連下載與播放器 v1.6 已啟動！")
    safe_print(f"  請在瀏覽器開啟 : http://{HOST}:{PORT}/")
    safe_print(f"  影片下載位置   : {DOWNLOAD_DIR}")
    safe_print(f"  yt-dlp 版本    : {getattr(yt_dlp.version, '__version__', 'ok')}")
    safe_print(f"  ffmpeg 狀態    : {'OK' if (FFMPEG_EXE and os.path.isfile(FFMPEG_EXE)) else '未找到'}")
    safe_print("  提示：需要下載或看影片時保持此視窗開啟，用完可直接關閉。")
    safe_print("=" * 64)

    if auto_open:
        threading.Timer(0.6, lambda: webbrowser.open(f"http://{HOST}:{PORT}/")).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        safe_print("\n已關閉影譯字幕本機直連伺服器。")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
