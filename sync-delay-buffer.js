/**
 * sync-delay-buffer.js — Broadcast-Style A/V Sync Delay Buffer (MSE)
 *
 * Enables TRUE 0.0-second lip-synced AI translation for ANY live browser tab
 * (including non-embeddable / anti-bot websites) without downloading or recording:
 *
 *  - Original tab audio is suppressed natively by Chrome (`suppressLocalAudioPlayback: true`).
 *  - Live tab stream (video + audio) is recorded in tiny 250ms chunks via MediaRecorder
 *    and fed into a MediaSource (MSE) SourceBuffer playing on a target <video> element
 *    locked at exactly `-delaySec` (default 3.0s, user-adjustable 2s–5s) behind live.
 *  - Meanwhile, AI listens to the 0ms real-time stream (3.0s AHEAD of the viewer!),
 *    stamps each translated cue onto this exact MSE stream timeline via
 *    `perfMsToStreamTime(perfMs)`, and displays it at 0.0s lip-sync when
 *    `video.currentTime` reaches `cue.start`!
 *  - Automatically evicts old SourceBuffer data (`remove(0, currentTime - 8)`) so
 *    multi-hour viewing uses <10 MB RAM, and gently corrects clock drift via
 *    imperceptible playbackRate nudging (0.96x–1.04x).
 */

const MIME_CANDIDATES = [
  'video/webm;codecs=vp8,opus',
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/webm;codecs=vp9,opus',
  'video/webm',
];

export function pickSupportedSyncMimeType() {
  if (typeof MediaSource === 'undefined' || typeof MediaRecorder === 'undefined') {
    return '';
  }
  for (const mime of MIME_CANDIDATES) {
    try {
      if (MediaSource.isTypeSupported(mime) && MediaRecorder.isTypeSupported(mime)) {
        return mime;
      }
    } catch {
      // ignore unsupported query
    }
  }
  return '';
}

export function isSyncDelayBufferSupported() {
  return Boolean(pickSupportedSyncMimeType());
}

export class SyncDelayBuffer {
  constructor({
    delaySec = 3.0,
    timesliceMs = 250,
    videoBitsPerSecond = 3_500_000,
    audioBitsPerSecond = 128_000,
    onStateChange = null,
    onBufferProgress = null,
    onError = null,
  } = {}) {
    this.delaySec = Math.max(1.5, Math.min(8.0, Number(delaySec) || 3.0));
    this.timesliceMs = timesliceMs;
    this.videoBitsPerSecond = videoBitsPerSecond;
    this.audioBitsPerSecond = audioBitsPerSecond;
    this.onStateChange = onStateChange;
    this.onBufferProgress = onBufferProgress;
    this.onError = onError;

    this.running = false;
    this.ready = false; // true once initial buffer is filled and delayed video started playing
    this.mimeType = '';
    this.stream = null;
    this.videoEl = null;
    this.ownerWin = window;
    this.mediaSource = null;
    this.objectUrl = '';
    this.sourceBuffer = null;
    this.recorder = null;

    this._pendingBuffers = [];
    this._evictPending = false;
    this._monitorTimer = null;
    this._startPerfMs = 0;
    this._streamBaseSec = 0;
    this._clockOffsetSec = 0; // smoothed (bufferedEnd - elapsedSinceStart)
    this._clockCalibrated = false;
    this._lastBufferedEnd = 0;
    this._lastState = 'idle'; // 'idle' | 'buffering' | 'playing' | 'error'
    this._sessionId = 0;
  }

  get currentTime() {
    if (!this.running || !this.videoEl) return 0;
    const t = Number(this.videoEl.currentTime);
    return Number.isFinite(t) ? t : 0;
  }

  get actualDelaySec() {
    if (!this.running || !this.videoEl) return 0;
    const bEnd = this._getBufferedEnd();
    if (bEnd <= 0) return 0;
    return Math.max(0, bEnd - this.currentTime);
  }

  /**
   * Returns the current live-edge timestamp in MSE `video.currentTime` coordinates.
   * Uses a smoothly calibrated wall-clock estimate anchored to `video.buffered.end`
   * so timestamps have ~10ms precision even between 250ms recorder chunks.
   */
  getLiveStreamTimeSec() {
    if (!this.running || !this._startPerfMs) return 0;
    const elapsed = Math.max(0, (performance.now() - this._startPerfMs) / 1000);
    if (!this._clockCalibrated) {
      return Math.max(this._lastBufferedEnd, elapsed);
    }
    return Math.max(0, elapsed + this._clockOffsetSec);
  }

  /**
   * Maps a `performance.now()` timestamp (e.g., VAD speechStartTs) into exact
   * MSE `video.currentTime` seconds so subtitles lock to 0.0s lip-sync.
   */
  perfMsToStreamTime(perfMs) {
    if (!this.running || !this._startPerfMs) return 0;
    const elapsed = (Number(perfMs) - this._startPerfMs) / 1000;
    const est = this._clockCalibrated ? elapsed + this._clockOffsetSec : elapsed;
    return Math.max(0, Number.isFinite(est) ? est : 0);
  }

  setDelaySec(newDelaySec) {
    const clamped = Math.max(1.5, Math.min(8.0, Number(newDelaySec) || 3.0));
    this.delaySec = clamped;
    if (!this.running || !this.videoEl) return;

    const range = this._getBufferedRange();
    if (!range) return;
    const span = range.end - range.start;
    if (span >= clamped) {
      const target = Math.max(range.start + 0.05, range.end - clamped);
      try {
        this.videoEl.playbackRate = 1.0;
        this.videoEl.currentTime = target;
        if (this.videoEl.paused) {
          this.videoEl.play().catch(() => {});
        }
      } catch {
        // ignore seek race
      }
      this.ready = true;
      this._emitState('playing');
    } else {
      // Need a tiny extra moment to grow buffer up to the newly requested delay
      this.ready = false;
      try {
        this.videoEl.pause();
      } catch {
        // ignore
      }
      this._emitState('buffering');
    }
  }

  setVolume(vol01) {
    if (!this.videoEl) return;
    const v = Math.max(0, Math.min(1, Number(vol01)));
    if (Number.isFinite(v)) {
      this.videoEl.volume = v;
    }
  }

  setMuted(muted) {
    if (!this.videoEl) return;
    this.videoEl.muted = Boolean(muted);
  }

  async start(mediaStream, videoEl, { muted = false, volume = 1.0 } = {}) {
    this.stop();

    const mime = pickSupportedSyncMimeType();
    if (!mime) {
      throw new Error('此瀏覽器不支援 MSE 同步緩衝引擎（請使用新版電腦版 Chrome / Edge）');
    }
    if (!mediaStream || !videoEl) {
      throw new Error('缺少串流來源或播放器元素');
    }

    const mySession = ++this._sessionId;
    this.mimeType = mime;
    this.stream = mediaStream;
    this.videoEl = videoEl;
    // Always instantiate MediaSource & ObjectURL on the SAME Window that owns videoEl (critical for Document PiP!)
    this.ownerWin = videoEl.ownerDocument?.defaultView || window;
    this.running = true;
    this.ready = false;
    this._pendingBuffers = [];
    this._evictPending = false;
    this._startPerfMs = 0;
    this._streamBaseSec = 0;
    this._clockOffsetSec = 0;
    this._clockCalibrated = false;
    this._lastBufferedEnd = 0;
    this._emitState('buffering');

    const MediaSourceCtor = this.ownerWin.MediaSource || window.MediaSource;
    const UrlApi = this.ownerWin.URL || window.URL;

    this.mediaSource = new MediaSourceCtor();
    this.objectUrl = UrlApi.createObjectURL(this.mediaSource);

    videoEl.srcObject = null;
    videoEl.src = this.objectUrl;
    videoEl.muted = Boolean(muted);
    videoEl.volume = Math.max(0, Math.min(1, Number(volume) || 1));
    videoEl.playsInline = true;
    videoEl.autoplay = false;

    await new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(new Error('MSE 同步緩衝初始化逾時'));
      }, 6000);

      const onSourceOpen = () => {
        clearTimeout(timeoutId);
        if (mySession !== this._sessionId || !this.running) {
          resolve();
          return;
        }
        try {
          const sb = this.mediaSource.addSourceBuffer(this.mimeType);
          sb.mode = 'segments';
          this.sourceBuffer = sb;

          sb.addEventListener('updateend', () => {
            if (mySession !== this._sessionId || !this.running) return;
            this._onSourceBufferUpdateEnd();
          });
          sb.addEventListener('error', () => {
            if (mySession !== this._sessionId || !this.running) return;
            // Attempt to keep pumping remaining queue on transient decode warning
            this._pumpQueue();
          });

          this._startRecorder(mySession);
          this._startMonitorLoop(mySession);
          resolve();
        } catch (err) {
          reject(err);
        }
      };

      this.mediaSource.addEventListener('sourceopen', onSourceOpen, { once: true });
    });
  }

  _startRecorder(mySession) {
    const recOpts = { mimeType: this.mimeType };
    if (this.videoBitsPerSecond > 0) recOpts.videoBitsPerSecond = this.videoBitsPerSecond;
    if (this.audioBitsPerSecond > 0) recOpts.audioBitsPerSecond = this.audioBitsPerSecond;

    const RecorderCtor = this.ownerWin.MediaRecorder || window.MediaRecorder;
    const rec = new RecorderCtor(this.stream, recOpts);
    this.recorder = rec;
    this._startPerfMs = performance.now();

    rec.ondataavailable = (ev) => {
      if (mySession !== this._sessionId || !this.running) return;
      if (!ev.data || ev.data.size === 0) return;
      ev.data
        .arrayBuffer()
        .then((buf) => {
          if (mySession !== this._sessionId || !this.running) return;
          if (!buf || buf.byteLength === 0) return;
          this._pendingBuffers.push(buf);
          // Safety cap: never let unbounded chunks pile up if SourceBuffer stalls
          if (this._pendingBuffers.length > 48) {
            this._pendingBuffers.splice(0, this._pendingBuffers.length - 24);
          }
          this._pumpQueue();
        })
        .catch(() => {});
    };

    rec.onerror = (ev) => {
      if (mySession !== this._sessionId || !this.running) return;
      const msg = ev?.error?.message || '同步緩衝編碼器發生錯誤';
      this._emitState('error');
      this.onError?.(new Error(msg));
    };

    rec.start(this.timesliceMs);
  }

  _pumpQueue() {
    if (!this.running || !this.sourceBuffer || !this.mediaSource) return;
    if (this.mediaSource.readyState !== 'open') return;
    if (this.sourceBuffer.updating) return;

    // Periodic memory eviction so 3-hour watching stays under ~8 MB RAM
    if (this._evictPending && this.videoEl) {
      this._evictPending = false;
      const range = this._getBufferedRange();
      const cur = this.currentTime;
      if (range && cur - range.start > 14) {
        const removeEnd = Math.max(range.start, cur - 8);
        if (removeEnd > range.start + 0.5) {
          try {
            this.sourceBuffer.remove(0, removeEnd);
            return;
          } catch {
            // ignore eviction race, proceed to append
          }
        }
      }
    }

    if (this._pendingBuffers.length === 0) return;
    const nextChunk = this._pendingBuffers.shift();
    try {
      this.sourceBuffer.appendBuffer(nextChunk);
    } catch (err) {
      if (err && err.name === 'QuotaExceededError') {
        // Put chunk back and evict aggressively right behind currentTime
        this._pendingBuffers.unshift(nextChunk);
        const cur = this.currentTime;
        if (cur > 2.5) {
          try {
            this.sourceBuffer.remove(0, cur - 1.5);
            return;
          } catch {
            // ignore
          }
        }
      }
    }
  }

  _onSourceBufferUpdateEnd() {
    const range = this._getBufferedRange();
    if (range) {
      this._lastBufferedEnd = range.end;
      if (!this._clockCalibrated && range.end > 0) {
        this._streamBaseSec = range.start;
        const elapsed = (performance.now() - this._startPerfMs) / 1000;
        // Live edge is slightly ahead of bufferedEnd by ~0.5 * timeslice
        this._clockOffsetSec = range.end + (this.timesliceMs / 1000) * 0.5 - elapsed;
        this._clockCalibrated = true;
      } else if (range.end > 0) {
        const elapsed = (performance.now() - this._startPerfMs) / 1000;
        const sampleOffset = range.end + (this.timesliceMs / 1000) * 0.5 - elapsed;
        // Slow EMA keeps timeline rock-steady without jitter
        this._clockOffsetSec = this._clockOffsetSec * 0.88 + sampleOffset * 0.12;
      }

      const span = range.end - range.start;
      if (!this.ready) {
        const currentHeld = this.videoEl && this.currentTime > range.start ? range.end - this.currentTime : span;
        this.onBufferProgress?.({
          bufferedSec: Math.min(this.delaySec, currentHeld),
          targetSec: this.delaySec,
        });

        if (currentHeld >= this.delaySec - 0.12) {
          this.ready = true;
          const startAt = Math.max(range.start + 0.04, range.end - this.delaySec);
          try {
            this.videoEl.currentTime = startAt;
            this.videoEl.playbackRate = 1.0;
            this.videoEl.play().catch(() => {});
          } catch {
            // ignore
          }
          this._emitState('playing');
        }
      } else if (this.currentTime - range.start > 16) {
        this._evictPending = true;
      }
    }

    this._pumpQueue();
  }

  _startMonitorLoop(mySession) {
    if (this._monitorTimer) clearInterval(this._monitorTimer);
    this._monitorTimer = setInterval(() => {
      if (mySession !== this._sessionId || !this.running || !this.videoEl) return;
      const range = this._getBufferedRange();
      if (!range) return;

      if (!this.ready) {
        const span = range.end - range.start;
        this.onBufferProgress?.({
          bufferedSec: Math.min(this.delaySec, span),
          targetSec: this.delaySec,
        });
        return;
      }

      // If video somehow paused on a micro-underrun and buffer is healthy again, resume smoothly
      if (this.videoEl.paused && range.end - this.currentTime >= Math.min(1.0, this.delaySec * 0.5)) {
        this.videoEl.play().catch(() => {});
      }

      // Ensure we didn't fall behind evicted buffered.start
      if (this.currentTime < range.start - 0.05) {
        try {
          this.videoEl.currentTime = Math.max(range.start + 0.08, range.end - this.delaySec);
        } catch {
          // ignore
        }
        return;
      }

      // Smooth drift correction keeps exact target delaySec without audible glitches
      const actual = range.end - this.currentTime;
      const drift = actual - this.delaySec;

      if (Math.abs(drift) > 2.4) {
        try {
          this.videoEl.playbackRate = 1.0;
          this.videoEl.currentTime = Math.max(range.start + 0.05, range.end - this.delaySec);
        } catch {
          // ignore
        }
      } else if (drift > 0.45) {
        this.videoEl.playbackRate = 1.04;
      } else if (drift < -0.45) {
        this.videoEl.playbackRate = 0.96;
      } else if (Math.abs(drift) < 0.2 && this.videoEl.playbackRate !== 1.0) {
        this.videoEl.playbackRate = 1.0;
      }

      // Schedule periodic memory cleanup
      if (this.currentTime - range.start > 15) {
        this._evictPending = true;
        this._pumpQueue();
      }
    }, 900);
  }

  _getBufferedRange() {
    if (!this.videoEl) return null;
    try {
      const b = this.videoEl.buffered;
      if (!b || b.length === 0) return null;
      return {
        start: b.start(0),
        end: b.end(b.length - 1),
      };
    } catch {
      return null;
    }
  }

  _getBufferedEnd() {
    const r = this._getBufferedRange();
    return r ? r.end : 0;
  }

  _emitState(st) {
    if (this._lastState === st) return;
    this._lastState = st;
    this.onStateChange?.(st);
  }

  stop() {
    this._sessionId += 1;
    this.running = false;
    this.ready = false;
    this._pendingBuffers = [];
    this._evictPending = false;

    if (this._monitorTimer) {
      clearInterval(this._monitorTimer);
      this._monitorTimer = null;
    }

    if (this.recorder) {
      try {
        if (this.recorder.state !== 'inactive') {
          this.recorder.stop();
        }
      } catch {
        // ignore
      }
      this.recorder.ondataavailable = null;
      this.recorder.onerror = null;
      this.recorder = null;
    }

    if (this.mediaSource) {
      try {
        if (this.mediaSource.readyState === 'open') {
          this.mediaSource.endOfStream();
        }
      } catch {
        // ignore
      }
      this.mediaSource = null;
    }
    this.sourceBuffer = null;

    if (this.videoEl) {
      try {
        this.videoEl.pause();
        this.videoEl.removeAttribute('src');
        this.videoEl.load();
      } catch {
        // ignore
      }
      this.videoEl = null;
    }

    if (this.objectUrl) {
      try {
        const UrlApi = this.ownerWin?.URL || window.URL;
        UrlApi.revokeObjectURL(this.objectUrl);
      } catch {
        // ignore
      }
      this.objectUrl = '';
    }

    this.stream = null;
    this._lastState = 'idle';
  }
}
