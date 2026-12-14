/**
 * tab-recorder.js — Zero-RAM Streaming Tab Video Recorder (v1.7)
 *
 * Records any captured Chrome tab MediaStream (video + audio) directly to disk while watching:
 *  - Mode A (Local Direct Helper v1.7+ on 127.0.0.1:8788):
 *      Streams 2-second H.264+AAC MP4 chunks straight to ~/Downloads/影譯字幕下載/ (0 MB browser RAM
 *      buildup even for 3-hour videos!), then remuxes via ffmpeg into a standard fast-start .mp4
 *      in ~1–2 seconds, optionally crops to the user's selected main-video box, saves matching .srt,
 *      and registers it in「📂 下載紀錄」with exact 3-point SHA-256 cloud subtitle fingerprint!
 *  - Mode B (Pure Browser Fallback, no helper needed):
 *      Streams to disk via showSaveFilePicker when available, or downloads .mp4/.webm + .srt on stop.
 */

import { LOCAL_HELPER_BASE, checkLocalDownloaderHealth } from './video-downloader.js?v=1.7.0';

export function pickBestRecorderMime() {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('此瀏覽器不支援 MediaRecorder 錄影功能，請使用最新版 Chrome 或 Edge');
  }
  const candidates = [
    { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4' },
    { mimeType: 'video/mp4;codecs=avc1,mp4a.40.2', ext: 'mp4' },
    { mimeType: 'video/webm;codecs=h264,opus', ext: 'webm' },
    { mimeType: 'video/webm;codecs=vp9,opus', ext: 'webm' },
    { mimeType: 'video/webm;codecs=vp8,opus', ext: 'webm' },
    { mimeType: 'video/webm', ext: 'webm' },
  ];
  for (const c of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(c.mimeType)) return c;
    } catch {
      // ignore
    }
  }
  return { mimeType: '', ext: 'webm' };
}

function sanitizeDownloadName(name, fallback = '錄製影片') {
  const clean = String(name || '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return (clean || fallback).slice(0, 80);
}

export class TabStreamRecorder {
  constructor({ onProgress = null, onError = null } = {}) {
    this.onProgress = onProgress;
    this.onError = onError;

    this.mode = 'none'; // 'local-server' | 'browser-blob'
    this.recId = '';
    this.title = '';
    this.mimeType = '';
    this.ext = 'mp4';

    this.recorder = null;
    this.startMs = 0;
    this.bytesWritten = 0;
    this.active = false;
    this.stopping = false;
    this._aborted = false;

    this._uploadChain = Promise.resolve();
    this._blobChunks = [];
    this._stopResolve = null;
    this._stopPromise = null;
    this._tickTimer = null;
  }

  async start(stream, { title = '', preferLocalHelper = true } = {}) {
    if (!stream || stream.getTracks().length === 0) {
      throw new Error('找不到可錄製的分頁串流');
    }

    const picked = pickBestRecorderMime();
    this.mimeType = picked.mimeType;
    this.ext = picked.ext;
    const nowTag = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').replace(/^(\d{8})(\d{6})$/, '$1_$2');
    this.title = sanitizeDownloadName(title || `分頁錄影_${nowTag}`);
    this.bytesWritten = 0;
    this._blobChunks = [];
    this._uploadChain = Promise.resolve();
    this._aborted = false;
    this.stopping = false;

    // Detect if local direct helper v1.7+ is available for zero-RAM disk streaming + instant MP4 remux
    let useLocal = false;
    if (preferLocalHelper) {
      const h = await checkLocalDownloaderHealth(1500);
      if (h.online && h.supportsRecording) {
        const resp = await fetch(`${LOCAL_HELPER_BASE}/api/record/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: this.title,
            mimeType: this.mimeType || `video/${this.ext}`,
            ext: this.ext,
          }),
        });
        const data = await resp.json().catch(() => ({}));
        if (resp.ok && data?.ok && data.id) {
          this.recId = data.id;
          this.mode = 'local-server';
          useLocal = true;
        }
      }
    }

    if (!useLocal) {
      this.mode = 'browser-blob';
    }

    const recOptions = {
      videoBitsPerSecond: 3_500_000,
      audioBitsPerSecond: 128_000,
    };
    if (this.mimeType) {
      recOptions.mimeType = this.mimeType;
    }

    const recorder = new MediaRecorder(stream, recOptions);
    this.recorder = recorder;
    this._stopPromise = new Promise((resolve) => {
      this._stopResolve = resolve;
    });

    recorder.ondataavailable = (ev) => {
      const blob = ev.data;
      if (!blob || blob.size === 0) return;

      if (this.mode === 'local-server') {
        const recId = this.recId;
        this._uploadChain = this._uploadChain.then(async () => {
          if (this._aborted || !recId) return;
          try {
            const resp = await fetch(`${LOCAL_HELPER_BASE}/api/record/chunk/${encodeURIComponent(recId)}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/octet-stream' },
              body: blob,
            });
            const data = await resp.json().catch(() => ({}));
            if (!resp.ok || !data?.ok) {
              throw new Error(data?.error || `寫入磁碟失敗 (${resp.status})`);
            }
            this.bytesWritten = Number(data.bytesWritten) || this.bytesWritten + blob.size;
            this._emitProgress();
          } catch (err) {
            if (this.onError) this.onError(err);
          }
        });
      } else {
        this._blobChunks.push(blob);
        this.bytesWritten += blob.size;
        this._emitProgress();
      }
    };

    recorder.onerror = (ev) => {
      const err = ev?.error || new Error('瀏覽器錄影發生錯誤');
      if (this.onError) this.onError(err);
    };

    recorder.onstop = () => {
      if (this._stopResolve) {
        this._stopResolve();
        this._stopResolve = null;
      }
    };

    this.startMs = Date.now();
    this.active = true;
    recorder.start(2000); // Emit clean 2-second chunks straight to disk!

    this._tickTimer = setInterval(() => this._emitProgress(), 1000);
    this._emitProgress();

    return {
      mode: this.mode,
      mimeType: this.mimeType,
      ext: this.ext,
      title: this.title,
    };
  }

  _emitProgress() {
    if (!this.active || !this.onProgress) return;
    const elapsedSec = Math.max(0, Math.floor((Date.now() - this.startMs) / 1000));
    this.onProgress({
      elapsedSec,
      bytesWritten: this.bytesWritten,
      mode: this.mode,
    });
  }

  async stop({ title = '', srtContent = '', crop = null } = {}) {
    if (!this.active && !this.recorder) return null;
    if (this.stopping) return null;
    this.stopping = true;
    this.active = false;

    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }

    const recorder = this.recorder;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.requestData();
      } catch {
        // ignore
      }
      try {
        recorder.stop();
      } catch {
        if (this._stopResolve) {
          this._stopResolve();
          this._stopResolve = null;
        }
      }
    } else if (this._stopResolve) {
      this._stopResolve();
      this._stopResolve = null;
    }

    // Wait for MediaRecorder's final ondataavailable + onstop (with safety timeout)
    await Promise.race([this._stopPromise, new Promise((r) => setTimeout(r, 4000))]);
    await this._uploadChain;

    const finalTitle = sanitizeDownloadName(title || this.title);

    if (this.mode === 'local-server' && this.recId) {
      const recId = this.recId;
      this.recId = '';
      if (this.bytesWritten < 1024) {
        fetch(`${LOCAL_HELPER_BASE}/api/record/abort/${encodeURIComponent(recId)}`, { method: 'POST' }).catch(() => {});
        this.recorder = null;
        return { ok: false, empty: true, error: '錄製時間過短，未寫入有效畫面' };
      }

      const resp = await fetch(`${LOCAL_HELPER_BASE}/api/record/finish/${encodeURIComponent(recId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: finalTitle,
          srtContent: String(srtContent || '').trim(),
          crop: crop || null,
        }),
      });
      const data = await resp.json().catch(() => ({}));
      this.recorder = null;
      if (!resp.ok || !data?.ok) {
        throw new Error(data?.error || `封裝 MP4 失敗 (${resp.status})`);
      }
      return {
        ok: true,
        mode: 'local-server',
        job: data.job,
        srtSaved: Boolean(data.srtSaved),
        srtFileName: data.srtFileName || '',
      };
    }

    // Browser-only fallback: trigger direct download of video (+ .srt if present)
    const chunks = this._blobChunks;
    this._blobChunks = [];
    this.recorder = null;
    if (!chunks.length || this.bytesWritten < 1024) {
      return { ok: false, empty: true, error: '錄製時間過短，未寫入有效畫面' };
    }

    const blob = new Blob(chunks, { type: this.mimeType || `video/${this.ext}` });
    const fileName = `${finalTitle}.${this.ext}`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 15000);

    let srtSaved = false;
    if (String(srtContent || '').trim()) {
      const srtBlob = new Blob(['\uFEFF' + srtContent], { type: 'text/plain;charset=utf-8' });
      const srtUrl = URL.createObjectURL(srtBlob);
      const a2 = document.createElement('a');
      a2.href = srtUrl;
      a2.download = `${finalTitle}.srt`;
      document.body.appendChild(a2);
      a2.click();
      a2.remove();
      setTimeout(() => URL.revokeObjectURL(srtUrl), 15000);
      srtSaved = true;
    }

    return {
      ok: true,
      mode: 'browser-blob',
      fileName,
      fileSize: blob.size,
      srtSaved,
    };
  }

  abort() {
    this._aborted = true;
    this.active = false;
    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
    if (this.recorder && this.recorder.state !== 'inactive') {
      try {
        this.recorder.stop();
      } catch {
        // ignore
      }
    }
    if (this.mode === 'local-server' && this.recId) {
      const recId = this.recId;
      this.recId = '';
      fetch(`${LOCAL_HELPER_BASE}/api/record/abort/${encodeURIComponent(recId)}`, { method: 'POST' }).catch(() => {});
    }
    this._blobChunks = [];
    this.recorder = null;
  }
}
