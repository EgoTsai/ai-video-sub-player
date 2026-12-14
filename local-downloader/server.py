"""
local-downloader/server.py — 影譯字幕 本機高速影片下載助手 (v1.5)

Runs strictly on http://127.0.0.1:8788 (local loopback only!) so the GitHub Pages
frontend (https://egotsai.github.io/ai-video-sub-player/) can download videos from
YouTube & 1,000+ websites (yt-dlp + bundled ffmpeg) directly into:
    ~/Downloads/影譯字幕下載/

Features:
 - Automatic H.264/AAC MP4 merge (optimal for v1.4 zero-RAM Mp4AudioExtractor!)
 - Quality selection: 720p / 1080p / best / 480p / audio-only M4A
 - Live download progress polling (percent, speed, ETA, file size)
 - One-click Windows Explorer reveal (`explorer /select,<file>`)
 - Safe local streaming endpoint for direct one-click load into player (<=350MB)
 - Chrome Private Network Access (PNA) + strict origin allowlist CORS
"""

from __future__ import annotations

import json
import mimetypes
import os
import re
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid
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
DOWNLOAD_DIR = Path.home() / "Downloads" / "影譯字幕下載"
DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)

ALLOWED_ORIGINS = {
    "https://egotsai.github.io",
    "http://127.0.0.1:18766",
    "http://localhost:18766",
    "http://127.0.0.1:8000",
    "http://localhost:8000",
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


def is_allowed_origin(origin: str | None) -> bool:
    if not origin:
        return True
    if origin in ALLOWED_ORIGINS:
        return True
    if re.match(r"^http://(127\.0\.0\.1|localhost)(:\d+)?$", origin):
        return True
    return False


def safe_filename(name: str, max_len: int = 80) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\r\n]+', "_", str(name or "video")).strip(" .")
    return (cleaned[:max_len] or "video").strip()


def validate_url(url: str) -> str:
    u = str(url or "").strip()
    if not re.match(r"^https?://", u, re.IGNORECASE):
        raise ValueError("僅支援 http:// 或 https:// 影片網址")
    return u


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
                j["eta"] = "合併影音中..."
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
                # Check merged .mp4 or extracted .m4a sibling
                for ext in (".mp4", ".m4a", ".mkv", ".webm"):
                    alt = p.with_suffix(ext)
                    if alt.is_file():
                        final_path = alt
                        break
                if final_path:
                    break

            if not final_path or not final_path.is_file():
                # Fallback: pick newest file in DOWNLOAD_DIR modified in last 20s
                recent = sorted(
                    (f for f in DOWNLOAD_DIR.iterdir() if f.is_file() and time.time() - f.stat().st_mtime < 25),
                    key=lambda f: f.stat().st_mtime,
                    reverse=True,
                )
                if recent:
                    final_path = recent[0]

            if not final_path or not final_path.is_file():
                raise RuntimeError("下載完成但找不到輸出檔案")

            size_bytes = final_path.stat().st_size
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
                    j["finishedAt"] = int(time.time() * 1000)
            print(f"[done] {final_path.name} ({size_bytes / (1024*1024):.1f} MB)")
    except yt_dlp.utils.DownloadCancelled:
        with JOBS_LOCK:
            j = JOBS.get(job_id)
            if j:
                j["status"] = "cancelled"
                j["error"] = "已取消下載"
        print(f"[cancelled] {job_id}")
    except Exception as exc:
        err_msg = re.sub(r"\x1b\[[0-9;]*m", "", str(exc)).strip()
        with JOBS_LOCK:
            j = JOBS.get(job_id)
            if j:
                j["status"] = "error"
                j["error"] = err_msg[:350]
        print(f"[error] {job_id}: {err_msg}", file=sys.stderr)


def scan_existing_downloads() -> list[dict[str, Any]]:
    """List already-downloaded media files in DOWNLOAD_DIR so history persists across restarts."""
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
    for f in files[:25]:
        rp = str(f.resolve())
        if rp in known_paths:
            continue
        jid = "disk_" + uuid.uuid5(uuid.NAMESPACE_URL, rp).hex[:12]
        st = f.stat()
        with JOBS_LOCK:
            if jid not in JOBS:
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
        # Keep console clean (only log non-polling calls)
        if args and isinstance(args[0], str) and "/api/jobs" in args[0]:
            return
        super().log_message(fmt, *args)

    def _send_cors_headers(self) -> None:
        origin = self.headers.get("Origin")
        if origin and is_allowed_origin(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        elif not origin:
            self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")

    def _send_json(self, code: int, obj: dict[str, Any]) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > 256 * 1024:
            return {}
        raw = self.rfile.read(length).decode("utf-8", errors="replace")
        return json.loads(raw) if raw.strip() else {}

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

    def do_GET(self) -> None:
        origin = self.headers.get("Origin")
        if origin and not is_allowed_origin(origin):
            self._send_json(403, {"ok": False, "error": "Origin not allowed"})
            return

        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path in ("/", "/index.html"):
            html = STANDALONE_HTML.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)
            return

        if path == "/api/health":
            self._send_json(
                200,
                {
                    "ok": True,
                    "service": "ai-video-sub-local-downloader",
                    "version": "1.5.0",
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

        if path.startswith("/api/file/"):
            job_id = urllib.parse.unquote(path[len("/api/file/") :]).strip()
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
            self.send_header("Content-Length", str(length))
            encoded_name = urllib.parse.quote(fp.name)
            self.send_header("Content-Disposition", f"inline; filename*=UTF-8''{encoded_name}")
            if status == 206:
                self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
            self.end_headers()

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
            except (BrokenPipeError, ConnectionResetError):
                pass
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
                err_msg = re.sub(r"\x1b\[[0-9;]*m", "", str(exc)).strip()
                self._send_json(400, {"ok": False, "error": err_msg[:300]})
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
            print(f"[start] {job_id} ({quality}) {url}")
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


STANDALONE_HTML = """<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>影譯字幕 — 本機高速影片下載助手</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; font-family:"Noto Sans TC",system-ui,sans-serif; background:#0b0e14; color:#e2e8f0; }
  .wrap { max-width:780px; margin:28px auto; padding:0 18px; }
  .card { background:#131926; border:1px solid rgba(148,163,184,.22); border-radius:16px; padding:22px; box-shadow:0 16px 40px rgba(0,0,0,.45); }
  h1 { margin:0 0 6px; font-size:20px; display:flex; align-items:center; gap:10px; }
  .pill { font-size:12px; padding:3px 10px; border-radius:99px; background:rgba(16,185,129,.18); color:#6ee7b7; border:1px solid rgba(52,211,153,.4); }
  .sub { font-size:13px; color:#94a3b8; margin:0 0 16px; line-height:1.5; }
  input, select { width:100%; box-sizing:border-box; padding:11px 13px; border-radius:10px; background:#0b101b; border:1px solid rgba(148,163,184,.3); color:#f8fafc; font-size:14px; }
  .row { display:flex; gap:10px; margin-top:10px; flex-wrap:wrap; }
  .row select { flex:1; min-width:220px; }
  button, a.btn { cursor:pointer; border:none; border-radius:10px; padding:10px 16px; font-weight:700; font-size:13.5px; text-decoration:none; display:inline-flex; align-items:center; gap:6px; }
  .primary { background:linear-gradient(135deg,#14b8a6,#0ea5e9); color:#041c21; }
  .sec { background:#1e293b; color:#e2e8f0; border:1px solid rgba(148,163,184,.25); }
  .danger { background:rgba(244,63,94,.2); color:#fda4af; border:1px solid rgba(244,63,94,.35); }
  .jobs { margin-top:20px; display:flex; flex-direction:column; gap:10px; }
  .job { background:#0d1320; border:1px solid rgba(148,163,184,.2); border-radius:12px; padding:12px 14px; }
  .job-top { display:flex; justify-content:space-between; gap:10px; align-items:center; }
  .job-title { font-weight:700; font-size:13.5px; word-break:break-word; }
  .bar { height:7px; border-radius:4px; background:rgba(255,255,255,.08); margin:8px 0; overflow:hidden; }
  .fill { height:100%; background:linear-gradient(90deg,#14b8a6,#38bdf8); transition:width .25s; }
  .meta { font-size:12px; color:#94a3b8; display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; }
  .acts { display:flex; gap:6px; flex-wrap:wrap; }
  .acts button, .acts a { padding:5px 10px; font-size:12px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>⬇️ 影譯字幕 本機高速影片下載助手 <span class="pill">🟢 運作中</span></h1>
    <p class="sub" id="dirInfo">支援 YouTube 與上千網站，自動合併為標準 MP4 存入「下載\\影譯字幕下載」，下載完直接拖進影譯字幕網頁即可自動產生並雲端媒合字幕！</p>
    <form id="f">
      <input type="url" id="u" placeholder="貼上影片網址（YouTube、X、Bilibili、NicoNico、Vimeo、.m3u8、.mp4...）" required />
      <div class="row">
        <select id="q">
          <option value="720" selected>720p MP4（推薦・下載快且適合產字幕）</option>
          <option value="1080">1080p MP4（高畫質）</option>
          <option value="best">最佳畫質 MP4</option>
          <option value="480">480p MP4（極速省空間）</option>
          <option value="audio">僅下載音訊 M4A（超小・極速翻譯）</option>
        </select>
        <button type="submit" class="primary">⬇️ 開始下載</button>
        <button type="button" class="sec" id="openDir">📂 開啟下載資料夾</button>
        <a href="https://egotsai.github.io/ai-video-sub-player/" target="_blank" class="sec btn">🎬 開啟影譯字幕</a>
      </div>
    </form>
    <div class="jobs" id="jobs"></div>
  </div>
</div>
<script>
const p = new URLSearchParams(location.search);
if (p.get('url')) document.getElementById('u').value = p.get('url');
const refererParam = p.get('referer') || '';
function fmtBytes(n){ if(!n)return''; if(n>=1e9)return(n/1e9).toFixed(2)+' GB'; if(n>=1e6)return(n/1e6).toFixed(1)+' MB'; return Math.round(n/1e3)+' KB'; }
async function refresh(){
  const r = await fetch('/api/jobs').then(x=>x.json());
  if (r.downloadDir) document.getElementById('dirInfo').textContent = '儲存資料夾：' + r.downloadDir + '（下載完直接拖進影譯字幕即可 0 延遲自動產字幕！）';
  const box = document.getElementById('jobs');
  box.innerHTML = '';
  for (const j of (r.jobs || [])) {
    const el = document.createElement('div');
    el.className = 'job';
    const active = ['queued','probing','downloading','merging'].includes(j.status);
    el.innerHTML = '<div class="job-top"><div class="job-title"></div><span class="pill"></span></div>' +
      (active ? '<div class="bar"><div class="fill" style="width:'+Math.max(4,j.percent||0)+'%"></div></div>' : '') +
      '<div class="meta"><span class="mtxt"></span><div class="acts"></div></div>';
    el.querySelector('.job-title').textContent = j.fileName || j.title || j.url;
    const stMap = {queued:'排隊中',probing:'解析中...',downloading:'下載中 '+(j.percent||0)+'%',merging:'合併 MP4 中...',done:'✅ 完成',error:'❌ 失敗',cancelled:'已取消'};
    el.querySelector('.pill').textContent = stMap[j.status] || j.status;
    el.querySelector('.mtxt').textContent = j.status==='error' ? j.error : [fmtBytes(j.fileSize||j.downloadedBytes), j.speed, j.eta ? '剩餘 '+j.eta : ''].filter(Boolean).join(' · ');
    const acts = el.querySelector('.acts');
    if (active) {
      const b = document.createElement('button'); b.className='danger'; b.textContent='取消';
      b.onclick = async () => { await fetch('/api/cancel/'+j.id,{method:'POST'}); refresh(); };
      acts.appendChild(b);
    }
    if (j.status==='done') {
      const b = document.createElement('button'); b.className='primary'; b.textContent='📂 在資料夾中顯示';
      b.onclick = () => fetch('/api/reveal',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jobId:j.id})});
      acts.appendChild(b);
    }
    box.appendChild(el);
  }
}
document.getElementById('f').onsubmit = async (e) => {
  e.preventDefault();
  const url = document.getElementById('u').value.trim();
  const quality = document.getElementById('q').value;
  if (!url) return;
  await fetch('/api/download',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url,quality,referer:refererParam})});
  refresh();
};
document.getElementById('openDir').onclick = () => fetch('/api/reveal',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
refresh();
setInterval(refresh, 1200);
</script>
</body>
</html>"""


def main() -> None:
    scan_existing_downloads()
    server = ThreadingHTTPServer((HOST, PORT), DownloaderHandler)
    print("=" * 60)
    print("  影譯字幕 本機高速影片下載助手 v1.5 已啟動！")
    print(f"  本機位址 : http://{HOST}:{PORT}")
    print(f"  下載位置 : {DOWNLOAD_DIR}")
    print(f"  yt-dlp   : {getattr(yt_dlp.version, '__version__', 'ok')}")
    print(f"  ffmpeg   : {'OK' if (FFMPEG_EXE and os.path.isfile(FFMPEG_EXE)) else '未找到'}")
    print("  提示：需要下載影片時保持此視窗開啟，用完可直接關閉。")
    print("=" * 60)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已關閉影譯字幕下載助手。")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
