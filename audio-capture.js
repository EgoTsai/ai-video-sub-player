/**
 * audio-capture.js — Web Audio PCM Capture, Dynamic Noise-Floor Adaptive VAD,
 * 12kHz Mono WAV Encoding, 16kHz PCM Low-Latency Live Streaming,
 * Hidden Look-Ahead Scout Pre-Capture (0s Lip-Sync for ANY local file size),
 * and Local Memory Audio Slicing.
 */

const CHUNK_WAV_RATE = 12000; // Speech-optimal, ~3x smaller than 44.1kHz WAV
const LIVE_PCM_RATE = 16000;  // Required by Gemini Live API

export function uint8ToBase64(bytes) {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.length));
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

export function resampleFloat32(samples, inputRate, targetRate) {
  if (!samples || samples.length === 0) return new Float32Array(0);
  if (inputRate === targetRate) return samples;

  const ratio = inputRate / targetRate;
  const outLen = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const srcIdx = i * ratio;
    const i0 = Math.floor(srcIdx);
    const i1 = Math.min(i0 + 1, samples.length - 1);
    const frac = srcIdx - i0;
    out[i] = samples[i0] * (1 - frac) + samples[i1] * frac;
  }
  return out;
}

export function float32ToInt16LEBytes(samples) {
  const buf = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buf);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buf);
}

export function encodeFloat32ToWavBase64(floatSamples, inputRate, targetRate = CHUNK_WAV_RATE) {
  const resampled = resampleFloat32(floatSamples, inputRate, targetRate);
  const pcmLen = resampled.length * 2;
  const buffer = new ArrayBuffer(44 + pcmLen);
  const view = new DataView(buffer);

  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + pcmLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, pcmLen, true);

  let offset = 44;
  for (let i = 0; i < resampled.length; i++) {
    const s = Math.max(-1, Math.min(1, resampled[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return uint8ToBase64(new Uint8Array(buffer));
}

function mergeChunks(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function computePeakWindowRms(samples, sampleRate) {
  if (!samples || samples.length === 0) return 0;
  const winLen = Math.max(1, Math.round(0.05 * sampleRate));
  let peak = 0;
  for (let start = 0; start < samples.length; start += winLen) {
    const end = Math.min(samples.length, start + winLen);
    let sumSq = 0;
    for (let i = start; i < end; i++) sumSq += samples[i] * samples[i];
    const r = Math.sqrt(sumSq / (end - start));
    if (r > peak) peak = r;
  }
  return peak;
}

function trimSilence(samples, sampleRate, threshold = 0.007, marginMs = 120) {
  const winLen = Math.max(1, Math.round(0.02 * sampleRate));
  const numWins = Math.ceil(samples.length / winLen);
  let first = -1;
  let last = -1;

  for (let w = 0; w < numWins; w++) {
    const start = w * winLen;
    const end = Math.min(samples.length, start + winLen);
    let sumSq = 0;
    for (let i = start; i < end; i++) sumSq += samples[i] * samples[i];
    if (Math.sqrt(sumSq / (end - start)) >= threshold) {
      if (first === -1) first = w;
      last = w;
    }
  }
  if (first === -1) return null;

  const margin = Math.round((marginMs / 1000) * sampleRate);
  const s = Math.max(0, first * winLen - margin);
  const e = Math.min(samples.length, (last + 1) * winLen + margin);
  return e > s ? samples.subarray(s, e) : null;
}

/**
 * Real-time low-latency audio capture from a MediaStream (Chrome Tab Capture)
 * or HTML5 <video>/<audio> element, supporting:
 *  - Dynamic Adaptive Noise-Floor VAD chunking (resists BGM, cuts phrases in ~1.8-3.0s)
 *  - Continuous 16kHz PCM streaming mode (~80ms packets for Gemini 3.8 Live WebSocket)
 */
export class StreamAudioCapture {
  constructor({
    vadThreshold = 0.011,
    silenceMs = 320,
    softPauseMs = 170,
    softFlushAfterMs = 1900,
    maxChunkMs = 3000,
    minChunkMs = 450,
    onVadChunk = null,
    onLivePcm16 = null,
    onLevel = null,
  } = {}) {
    this.vadThreshold = vadThreshold;
    this.silenceMs = silenceMs;
    this.softPauseMs = softPauseMs;
    this.softFlushAfterMs = softFlushAfterMs;
    this.maxChunkMs = maxChunkMs;
    this.minChunkMs = minChunkMs;
    this.onVadChunk = onVadChunk;
    this.onLivePcm16 = onLivePcm16;
    this.onLevel = onLevel;

    this.ctx = null;
    this.sourceNode = null;
    this.workletNode = null;
    this.monitorGainNode = null;
    this.sampleRate = 48000;
    this.running = false;
    this.paused = false;
    this.mode = 'vad'; // 'vad' | 'live'

    // Dynamic ambient noise floor estimator (handles BGM/crowd ambience without waiting maxChunkMs)
    this.noiseFloorRms = 0.006;

    // VAD state
    this.preRoll = [];
    this.preRollSamples = 0;
    this.activeBuffers = [];
    this.activeSamples = 0;
    this.speaking = false;
    this.lastVoiceTs = 0;
    this.speechStartTs = 0;

    // Live PCM batcher (~80ms packets for ultra-low Live API latency)
    this.liveBuffers = [];
    this.liveSamples = 0;
  }

  setMode(mode) {
    this.mode = mode === 'live' ? 'live' : 'vad';
    this._resetBuffers();
  }

  setPaused(paused, { flush = false } = {}) {
    if (paused && flush && this.mode === 'vad' && this.speaking) {
      this._flushVadSegment();
    }
    this.paused = Boolean(paused);
    if (this.paused) {
      this._resetBuffers();
      if (this.onLevel) this.onLevel(0);
    }
  }

  clearBuffers() {
    this._resetBuffers();
  }

  _resetBuffers() {
    this.preRoll = [];
    this.preRollSamples = 0;
    this.activeBuffers = [];
    this.activeSamples = 0;
    this.speaking = false;
    this.liveBuffers = [];
    this.liveSamples = 0;
  }

  async resumeContext() {
    if (this.ctx && this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
  }

  async startFromStream(mediaStream, { mode = 'vad', monitorPlayback = false } = {}) {
    this.stop();
    const audioTracks = mediaStream.getAudioTracks();
    if (!audioTracks || audioTracks.length === 0) {
      throw new Error('未擷取到分頁音訊！請在 Chrome 分享視窗勾選「分享分頁音訊（Share tab audio）」');
    }

    const audioOnlyStream = new MediaStream(audioTracks);
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AudioCtx();
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
    this.sampleRate = this.ctx.sampleRate || 48000;
    this.mode = mode === 'live' ? 'live' : 'vad';
    this.paused = false;
    this.noiseFloorRms = 0.006;
    this._resetBuffers();

    await this.ctx.audioWorklet.addModule('./pcm-worklet.js');
    this.sourceNode = this.ctx.createMediaStreamSource(audioOnlyStream);
    this.workletNode = new AudioWorkletNode(this.ctx, 'pcm-capture-processor');

    this.workletNode.port.onmessage = (ev) => {
      if (!this.running || this.paused) return;
      const samples = ev.data;
      if (samples && samples.length > 0) {
        this._handleFrame(samples);
      }
    };

    this.sourceNode.connect(this.workletNode);
    this.monitorGainNode = this.ctx.createGain();
    this.monitorGainNode.gain.value = monitorPlayback ? 1 : 0;
    this.sourceNode.connect(this.monitorGainNode);
    this.monitorGainNode.connect(this.ctx.destination);
    this.running = true;
  }

  /**
   * Instant glitch-free toggle of 0ms live pass-through monitoring
   * (used when switching between Sync Delay Theater and Direct Subtitle Bar
   * while `suppressLocalAudioPlayback: true` keeps the original tab muted).
   */
  setMonitorPlayback(enabled) {
    if (!this.monitorGainNode || !this.ctx) return;
    try {
      this.monitorGainNode.gain.setTargetAtTime(enabled ? 1 : 0, this.ctx.currentTime, 0.015);
    } catch {
      this.monitorGainNode.gain.value = enabled ? 1 : 0;
    }
  }

  /**
   * Connects directly to an HTML5 <video> or <audio> element using a reusable
   * MediaElementAudioSourceNode (kept permanently routed to speakers).
   */
  async startFromMediaElement(mediaEl, { mode = 'vad' } = {}) {
    this.mode = mode === 'live' ? 'live' : 'vad';
    this.paused = Boolean(mediaEl.paused);
    this.noiseFloorRms = 0.006;
    this._resetBuffers();

    if (!mediaEl.__vsAudioTap) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      await ctx.audioWorklet.addModule('./pcm-worklet.js');
      const source = ctx.createMediaElementSource(mediaEl);
      source.connect(ctx.destination);
      mediaEl.__vsAudioTap = { ctx, source };
    }

    const { ctx, source } = mediaEl.__vsAudioTap;
    this.ctx = ctx;
    this.sourceNode = source;
    this.sampleRate = ctx.sampleRate || 48000;
    this._isPersistentElementSource = true;

    if (ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch {
        // Will resume on play user gesture
      }
    }

    if (this.workletNode) {
      try {
        this.sourceNode.disconnect(this.workletNode);
        this.workletNode.disconnect();
      } catch {
        // ignore
      }
    }

    this.workletNode = new AudioWorkletNode(ctx, 'pcm-capture-processor');
    this.workletNode.port.onmessage = (ev) => {
      if (!this.running || this.paused) return;
      const samples = ev.data;
      if (samples && samples.length > 0) {
        this._handleFrame(samples);
      }
    };

    this.sourceNode.connect(this.workletNode);
    this.running = true;
  }

  _handleFrame(frame) {
    let sumSq = 0;
    for (let i = 0; i < frame.length; i++) sumSq += frame[i] * frame[i];
    const rms = Math.sqrt(sumSq / frame.length);

    if (this.onLevel) {
      this.onLevel(Math.min(1, rms * 9));
    }

    // Update adaptive background noise floor: drops fast on quiet frames, adapts slowly upward on sustained BGM
    if (rms < this.noiseFloorRms) {
      this.noiseFloorRms = this.noiseFloorRms * 0.9 + rms * 0.1;
    } else if (!this.speaking) {
      this.noiseFloorRms = Math.min(0.055, this.noiseFloorRms * 0.992 + rms * 0.008);
    } else {
      // Very slow rise during active speech/BGM so sustained background music won't lock VAD forever
      this.noiseFloorRms = Math.min(0.06, this.noiseFloorRms * 0.996 + rms * 0.004);
    }

    if (this.mode === 'live') {
      this.liveBuffers.push(frame);
      this.liveSamples += frame.length;
      const packetSamples = Math.round(this.sampleRate * 0.08);
      if (this.liveSamples >= packetSamples) {
        const merged = mergeChunks(this.liveBuffers);
        this.liveBuffers = [];
        this.liveSamples = 0;
        const resampled = resampleFloat32(merged, this.sampleRate, LIVE_PCM_RATE);
        const pcmBytes = float32ToInt16LEBytes(resampled);
        if (this.onLivePcm16) {
          this.onLivePcm16(uint8ToBase64(pcmBytes), rms >= this.vadThreshold * 0.6);
        }
      }
      return;
    }

    // Dynamic threshold adapts to background music while staying sensitive to quiet dialogue
    const dynamicThreshold = Math.max(this.vadThreshold, this.noiseFloorRms * 1.55 + 0.0035);
    const now = performance.now();
    const isVoice = rms >= dynamicThreshold;

    if (!this.speaking) {
      this.preRoll.push(frame);
      this.preRollSamples += frame.length;
      const maxPre = Math.round(this.sampleRate * 0.14);
      while (this.preRollSamples > maxPre && this.preRoll.length > 1) {
        const removed = this.preRoll.shift();
        this.preRollSamples -= removed.length;
      }

      if (isVoice) {
        this.speaking = true;
        const preRollMs = (this.preRollSamples / this.sampleRate) * 1000;
        this.speechStartTs = Math.max(0, now - preRollMs);
        this.lastVoiceTs = now;
        this.activeBuffers = this.preRoll.slice();
        this.activeSamples = this.preRollSamples;
        this.preRoll = [];
        this.preRollSamples = 0;
      }
      return;
    }

    // Currently collecting speech
    this.activeBuffers.push(frame);
    this.activeSamples += frame.length;
    if (isVoice) {
      this.lastVoiceTs = now;
    }

    const elapsedMs = now - this.speechStartTs;
    const silentForMs = now - this.lastVoiceTs;

    // Smart early flush: if we already have >= 1.9s of speech and hit a brief breath pause (170ms),
    // flush right away instead of waiting for full silenceMs or maxChunkMs!
    const shouldEarlyFlush = elapsedMs >= this.softFlushAfterMs && silentForMs >= this.softPauseMs;
    if (silentForMs >= this.silenceMs || shouldEarlyFlush || elapsedMs >= this.maxChunkMs) {
      this._flushVadSegment();
    }
  }

  _flushVadSegment() {
    const buffers = this.activeBuffers;
    const sampleCount = this.activeSamples;
    const startPerfMs = this.speechStartTs || performance.now();
    const endPerfMs = this.lastVoiceTs || performance.now();
    this.activeBuffers = [];
    this.activeSamples = 0;
    this.speaking = false;

    const durMs = (sampleCount / this.sampleRate) * 1000;
    if (durMs < this.minChunkMs || buffers.length === 0) return;

    const merged = mergeChunks(buffers);
    const trimThresh = Math.max(0.005, this.noiseFloorRms * 0.9);
    const trimmed = trimSilence(merged, this.sampleRate, trimThresh, 110);
    if (!trimmed || (trimmed.length / this.sampleRate) * 1000 < 280) return;

    const wavBase64 = encodeFloat32ToWavBase64(trimmed, this.sampleRate, CHUNK_WAV_RATE);
    if (this.onVadChunk) {
      this.onVadChunk({
        base64: wavBase64,
        mimeType: 'audio/wav',
        durationSec: trimmed.length / this.sampleRate,
        speechStartPerfMs: startPerfMs,
        speechEndPerfMs: Math.max(startPerfMs + 250, endPerfMs),
      });
    }
  }

  stop() {
    this.running = false;
    this.paused = false;
    if (this._isPersistentElementSource) {
      try {
        if (this.sourceNode && this.workletNode) {
          this.sourceNode.disconnect(this.workletNode);
        }
      } catch {
        // ignore
      }
      try {
        this.workletNode?.disconnect();
      } catch {
        // ignore
      }
      this.workletNode = null;
      this.sourceNode = null;
      this.ctx = null;
      this._isPersistentElementSource = false;
      this._resetBuffers();
      if (this.onLevel) this.onLevel(0);
      return;
    }

    try {
      this.workletNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.monitorGainNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.sourceNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.ctx?.close();
    } catch {
      // ignore
    }
    this.workletNode = null;
    this.monitorGainNode = null;
    this.sourceNode = null;
    this.ctx = null;
    this._resetBuffers();
    if (this.onLevel) this.onLevel(0);
  }
}

/**
 * Hidden Look-Ahead Scout Pre-Capture for Local Video/Audio Files (ANY file size, 0s lip-sync!).
 *
 * Spawns an offscreen <video> pointing to the same Blob URL, routed into a silent
 * GainNode(0) + AudioWorkletNode so the user hears ZERO scout audio while it runs
 * 1.6x-2.4x ahead of the main player, emitting short timestamped WAV slices
 * [mediaStartSec, mediaEndSec] BEFORE the main player reaches those timestamps!
 */
export class LocalLookAheadScout {
  constructor({
    firstSliceMediaSec = 9,
    sliceMediaSec = 16,
    overlapMediaSec = 1.2,
    maxLeadSec = 50,
    resumeLeadSec = 32,
    fullScan = false,
    onSlice = null,
    onProgress = null,
    onLevel = null,
    onComplete = null,
  } = {}) {
    this.firstSliceMediaSec = firstSliceMediaSec;
    this.sliceMediaSec = sliceMediaSec;
    this.overlapMediaSec = overlapMediaSec;
    this.maxLeadSec = maxLeadSec;
    this.resumeLeadSec = resumeLeadSec;
    this.fullScan = Boolean(fullScan);
    this.onSlice = onSlice;
    this.onProgress = onProgress;
    this.onLevel = onLevel;
    this.onComplete = onComplete;

    this.video = null;
    this.ctx = null;
    this.sourceNode = null;
    this.workletNode = null;
    this.muteGain = null;
    this.sampleRate = 48000;

    this.running = false;
    this.userPaused = false;
    this.leadPaused = false;
    this.needsFirstShortSlice = true;
    this.mainPlaybackRate = 1;
    this.mainCurrentTime = 0;
    this.duration = 0;

    this.sliceBuffers = [];
    this.sliceSamples = 0;
    this.sliceStartMediaSec = null;
    this.tailOverlapSamples = null;
    this.tailOverlapMediaSec = 0;
    this.isSeeking = false;
    this.emittedUntilSec = 0;
    this.lastCatchupJumpMs = 0;
    this.monitorTimer = null;
  }

  _computeScoutRate() {
    const main = Number(this.mainPlaybackRate) || 1;
    if (main >= 2) return 2.4;
    if (main >= 1.5) return 2.0;
    return 1.75;
  }

  async start(objectUrl, startMediaSec = 0, { mainRate = 1 } = {}) {
    this.stop();
    this.mainPlaybackRate = mainRate;
    this.mainCurrentTime = Math.max(0, Number(startMediaSec) || 0);
    this.emittedUntilSec = this.mainCurrentTime;
    this.needsFirstShortSlice = true;
    this.userPaused = false;
    this.leadPaused = false;

    const video = document.createElement('video');
    if (/^https?:\/\//i.test(String(objectUrl || ''))) {
      video.crossOrigin = 'anonymous';
    }
    video.src = objectUrl;
    video.preload = 'auto';
    video.playsInline = true;
    video.muted = false; // MUST stay false so MediaElementAudioSourceNode gets real PCM; silence is handled by GainNode(0)
    video.volume = 1;
    video.preservesPitch = true;
    // Keep technically inside viewport (at 2x2px near-invisible) so Chrome never throttles hidden <video> decoding
    video.style.cssText =
      'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.001;pointer-events:none;z-index:-1;';
    document.body.appendChild(video);
    this.video = video;

    await new Promise((resolve, reject) => {
      const onLoaded = () => {
        cleanup();
        resolve();
      };
      const onErr = () => {
        cleanup();
        reject(new Error('無法載入超前預聽音軌'));
      };
      const timer = setTimeout(() => {
        cleanup();
        resolve();
      }, 6000);
      const cleanup = () => {
        clearTimeout(timer);
        video.removeEventListener('loadedmetadata', onLoaded);
        video.removeEventListener('error', onErr);
      };
      video.addEventListener('loadedmetadata', onLoaded);
      video.addEventListener('error', onErr);
      if (video.readyState >= 1) onLoaded();
    });

    this.duration = Number.isFinite(video.duration) ? video.duration : 0;

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AudioCtx();
    await this.ctx.audioWorklet.addModule('./pcm-worklet.js');
    this.sampleRate = this.ctx.sampleRate || 48000;

    this.sourceNode = this.ctx.createMediaElementSource(video);
    this.workletNode = new AudioWorkletNode(this.ctx, 'pcm-capture-processor');
    this.muteGain = this.ctx.createGain();
    this.muteGain.gain.value = 0; // Guaranteed 0.0 speaker output!

    this.sourceNode.connect(this.workletNode);
    this.sourceNode.connect(this.muteGain);
    this.muteGain.connect(this.ctx.destination);

    this.workletNode.port.onmessage = (ev) => {
      if (!this.running || this.userPaused || this.leadPaused || this.isSeeking) return;
      if (!this.video || this.video.paused || this.video.ended) return;
      const frame = ev.data;
      if (frame && frame.length > 0) {
        this._handleFrame(frame);
      }
    };

    video.addEventListener('ended', () => {
      if (!this.running) return;
      this._flushSlice(true);
      this._emitProgress();
      if (this.onComplete) this.onComplete();
    });

    this.running = true;
    await this._seekAndPlay(this.mainCurrentTime);

    this.monitorTimer = setInterval(() => this._checkLeadControl(), 350);
  }

  async resumeFromUserGesture() {
    if (!this.running || !this.video) return;
    if (this.ctx && this.ctx.state === 'suspended') {
      try {
        await this.ctx.resume();
      } catch {
        // ignore
      }
    }
    if (!this.userPaused && !this.leadPaused && !this.isSeeking && this.video.paused && !this.video.ended) {
      try {
        this.video.playbackRate = this._computeScoutRate();
        await this.video.play();
      } catch {
        // ignore
      }
    }
  }

  setMainPlaybackRate(rate) {
    this.mainPlaybackRate = Number(rate) || 1;
    if (this.video && this.running) {
      try {
        this.video.playbackRate = this._computeScoutRate();
      } catch {
        // ignore
      }
    }
  }

  setUserPaused(paused) {
    this.userPaused = Boolean(paused);
    if (!this.video || !this.running) return;
    if (this.userPaused) {
      this.video.pause();
    } else if (!this.leadPaused && !this.video.ended) {
      this.resumeFromUserGesture();
    }
    this._emitProgress();
  }

  updateMainTime(mainSec) {
    this.mainCurrentTime = Math.max(0, Number(mainSec) || 0);
    this._checkLeadControl();
  }

  async jumpTo(targetMediaSec) {
    if (!this.running || !this.video) return;
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    const target = Math.max(0, Number(targetMediaSec) || 0);
    this.mainCurrentTime = target;
    this.emittedUntilSec = target;
    this.needsFirstShortSlice = true;
    this.leadPaused = false;
    this.lastCatchupJumpMs = Date.now();
    this._clearCurrentSlice(true);
    await this._seekAndPlay(target);
  }

  async _seekAndPlay(targetSec) {
    if (!this.video) return;
    this.isSeeking = true;
    this._clearCurrentSlice(true);
    const clamped =
      this.duration > 0 ? Math.min(Math.max(0, targetSec), Math.max(0, this.duration - 0.1)) : Math.max(0, targetSec);

    await new Promise((resolve) => {
      const onSeeked = () => {
        clearTimeout(t);
        this.video?.removeEventListener('seeked', onSeeked);
        resolve();
      };
      const t = setTimeout(() => {
        this.video?.removeEventListener('seeked', onSeeked);
        resolve();
      }, 1500);
      this.video.addEventListener('seeked', onSeeked);
      try {
        this.video.currentTime = clamped;
      } catch {
        onSeeked();
      }
    });

    this.isSeeking = false;
    if (!this.running || !this.video) return;

    this.video.playbackRate = this._computeScoutRate();
    if (!this.userPaused && !this.leadPaused) {
      if (this.ctx && this.ctx.state === 'suspended') {
        try {
          await this.ctx.resume();
        } catch {
          // Will start when user clicks play
        }
      }
      try {
        await this.video.play();
      } catch {
        // Autoplay policy before user gesture — resumeFromUserGesture() will kick in on Play!
      }
    }
    this._emitProgress();
  }

  _clearCurrentSlice(dropOverlap = false) {
    this.sliceBuffers = [];
    this.sliceSamples = 0;
    this.sliceStartMediaSec = null;
    if (dropOverlap) {
      this.tailOverlapSamples = null;
      this.tailOverlapMediaSec = 0;
    }
  }

  setFullScanMode(enabled) {
    this.fullScan = Boolean(enabled);
    if (this.fullScan && this.leadPaused && this.running && this.video && !this.userPaused && !this.video.ended) {
      this.leadPaused = false;
      this.video.playbackRate = this._computeScoutRate();
      this.video.play().catch(() => {});
      this._emitProgress();
    }
  }

  _checkLeadControl() {
    if (!this.running || !this.video || this.userPaused || this.isSeeking) return;
    const scoutTime = Number(this.video.currentTime) || 0;
    const leadSec = scoutTime - this.mainCurrentTime;

    // Auto-catch-up if scout ever falls >3.5s behind main player (skip catch-up when doing full-file sequential scan)
    if (!this.fullScan && leadSec < -3.5 && !this.video.ended && Date.now() - this.lastCatchupJumpMs > 3500) {
      this.lastCatchupJumpMs = Date.now();
      this.jumpTo(this.mainCurrentTime + 0.5).catch(() => {});
      return;
    }

    if (!this.fullScan && !this.leadPaused && leadSec >= this.maxLeadSec) {
      this._flushSlice(true);
      this.leadPaused = true;
      this.video.pause();
      this._emitProgress();
    } else if (this.leadPaused && (this.fullScan || leadSec < this.resumeLeadSec) && !this.video.ended) {
      this.leadPaused = false;
      this.video.playbackRate = this._computeScoutRate();
      this.video.play().catch(() => {});
      this._emitProgress();
    } else {
      this._emitProgress();
    }
  }

  _handleFrame(frame) {
    const curMedia = Number(this.video?.currentTime) || 0;
    if (this.sliceStartMediaSec === null) {
      this.sliceStartMediaSec = Math.max(0, curMedia - this.tailOverlapMediaSec);
      if (this.tailOverlapSamples && this.tailOverlapSamples.length > 0) {
        this.sliceBuffers.push(this.tailOverlapSamples);
        this.sliceSamples += this.tailOverlapSamples.length;
        this.tailOverlapSamples = null;
      }
    }

    this.sliceBuffers.push(frame);
    this.sliceSamples += frame.length;

    if (this.onLevel) {
      let sumSq = 0;
      for (let i = 0; i < frame.length; i++) sumSq += frame[i] * frame[i];
      this.onLevel(Math.min(1, Math.sqrt(sumSq / frame.length) * 8));
    }

    const mediaElapsed = curMedia - this.sliceStartMediaSec;
    const targetMediaDur = this.needsFirstShortSlice ? this.firstSliceMediaSec : this.sliceMediaSec;
    if (mediaElapsed >= targetMediaDur) {
      this._flushSlice(false);
    }
  }

  _flushSlice(isEndOrPause) {
    if (this.sliceBuffers.length === 0 || this.sliceStartMediaSec === null) return;

    const buffers = this.sliceBuffers;
    const mediaStartSec = this.sliceStartMediaSec;
    const mediaEndSec = Number(this.video?.currentTime) || mediaStartSec;
    this.sliceBuffers = [];
    this.sliceSamples = 0;
    this.sliceStartMediaSec = null;

    const mediaDurationSec = mediaEndSec - mediaStartSec;
    if (mediaDurationSec < (isEndOrPause ? 1.0 : 2.5)) return;

    const merged = mergeChunks(buffers);
    const wavDurationSec = merged.length / this.sampleRate;
    if (wavDurationSec < 0.6) return;

    // Sanity check: discard if a seek disrupted timing drastically
    const ratio = mediaDurationSec / wavDurationSec;
    if (ratio < 0.4 || ratio > 4.5) return;

    // Retain ~1.2s of audio tail as overlap for next slice so boundary sentences are never chopped
    if (!isEndOrPause && this.overlapMediaSec > 0) {
      const overlapWavSec = this.overlapMediaSec / Math.max(0.5, ratio);
      const overlapSamples = Math.min(merged.length, Math.round(overlapWavSec * this.sampleRate));
      if (overlapSamples > 0) {
        this.tailOverlapSamples = merged.slice(merged.length - overlapSamples);
        this.tailOverlapMediaSec = this.overlapMediaSec;
      }
    } else {
      this.tailOverlapSamples = null;
      this.tailOverlapMediaSec = 0;
    }

    this.needsFirstShortSlice = false;
    this.emittedUntilSec = Math.max(this.emittedUntilSec, mediaEndSec);

    // Check peak energy — skip completely silent segments (saves API cost!)
    const peakRms = computePeakWindowRms(merged, this.sampleRate);
    if (peakRms < 0.004) {
      if (this.onSlice) {
        this.onSlice({
          isSilent: true,
          mediaStartSec,
          mediaEndSec,
          wavDurationSec,
        });
      }
      this._emitProgress();
      return;
    }

    const base64 = encodeFloat32ToWavBase64(merged, this.sampleRate, CHUNK_WAV_RATE);
    if (this.onSlice) {
      this.onSlice({
        isSilent: false,
        base64,
        mimeType: 'audio/wav',
        mediaStartSec,
        mediaEndSec,
        wavDurationSec,
      });
    }
    this._emitProgress();
  }

  _emitProgress() {
    if (!this.onProgress || !this.video) return;
    const scoutSec = Number(this.video.currentTime) || 0;
    this.onProgress({
      scoutSec,
      emittedUntilSec: this.emittedUntilSec,
      leadSec: scoutSec - this.mainCurrentTime,
      paused: this.userPaused || this.leadPaused || this.video.paused,
      leadPaused: this.leadPaused,
      ended: Boolean(this.video.ended),
      rate: Number(this.video.playbackRate) || this._computeScoutRate(),
    });
  }

  stop() {
    this.running = false;
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
    this._clearCurrentSlice(true);
    try {
      this.workletNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.sourceNode?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.muteGain?.disconnect();
    } catch {
      // ignore
    }
    try {
      this.ctx?.close();
    } catch {
      // ignore
    }
    if (this.video) {
      try {
        this.video.pause();
        this.video.removeAttribute('src');
        this.video.load();
        this.video.remove();
      } catch {
        // ignore
      }
    }
    this.workletNode = null;
    this.sourceNode = null;
    this.muteGain = null;
    this.ctx = null;
    this.video = null;
    if (this.onLevel) this.onLevel(0);
  }
}

/**
 * Decodes a local video/audio File in browser memory into mono Float32 samples
 * so we can pre-translate any segment instantaneously without real-time playback.
 */
export async function decodeLocalMediaAudio(file, maxBytes = 220 * 1024 * 1024) {
  if (file.size > maxBytes) {
    throw new Error(`檔案超過 ${Math.round(maxBytes / (1024 * 1024))}MB，已自動切換為「超前分身預聽」模式`);
  }
  const arrayBuffer = await file.arrayBuffer();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(arrayBuffer);
    const chCount = decoded.numberOfChannels;
    const len = decoded.length;
    const mono = new Float32Array(len);
    for (let ch = 0; ch < chCount; ch++) {
      const data = decoded.getChannelData(ch);
      for (let i = 0; i < len; i++) {
        mono[i] += data[i] / chCount;
      }
    }
    return {
      samples: mono,
      sampleRate: decoded.sampleRate,
      duration: decoded.duration,
    };
  } finally {
    try {
      await ctx.close();
    } catch {
      // ignore
    }
  }
}

export function sliceLocalAudioToWavBase64(decodedAudio, startSec, endSec) {
  const sr = decodedAudio.sampleRate;
  const sIdx = Math.max(0, Math.floor(startSec * sr));
  const eIdx = Math.min(decodedAudio.samples.length, Math.ceil(endSec * sr));
  if (eIdx <= sIdx) return null;
  const slice = decodedAudio.samples.subarray(sIdx, eIdx);
  if (computePeakWindowRms(slice, sr) < 0.004) return ''; // Pure silence fast-skip
  return encodeFloat32ToWavBase64(slice, sr, CHUNK_WAV_RATE);
}
