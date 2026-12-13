/**
 * audio-capture.js — Web Audio PCM Capture, Adaptive VAD Chunking,
 * 12kHz Mono WAV Encoding, 16kHz PCM Live Streaming, and Local Video Audio Slicing.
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

function trimSilence(samples, sampleRate, threshold = 0.007, marginMs = 150) {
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
 * Real-time audio capture from a MediaStream (e.g. Chrome Tab Capture)
 * supporting both:
 *  - VAD chunk mode (for gemini-3.5-flash-lite / gemini-4-hydrogen ultra-cheap subtitles)
 *  - Continuous 16kHz PCM streaming mode (for gemini-3.8-live WebSocket)
 */
export class StreamAudioCapture {
  constructor({
    vadThreshold = 0.014,
    silenceMs = 680,
    maxChunkMs = 7000,
    minChunkMs = 700,
    onVadChunk = null,
    onLivePcm16 = null,
    onLevel = null,
  } = {}) {
    this.vadThreshold = vadThreshold;
    this.silenceMs = silenceMs;
    this.maxChunkMs = maxChunkMs;
    this.minChunkMs = minChunkMs;
    this.onVadChunk = onVadChunk;
    this.onLivePcm16 = onLivePcm16;
    this.onLevel = onLevel;

    this.ctx = null;
    this.sourceNode = null;
    this.workletNode = null;
    this.sampleRate = 48000;
    this.running = false;
    this.paused = false;
    this.mode = 'vad'; // 'vad' | 'live'

    // VAD state
    this.preRoll = [];
    this.preRollSamples = 0;
    this.activeBuffers = [];
    this.activeSamples = 0;
    this.speaking = false;
    this.lastVoiceTs = 0;
    this.speechStartTs = 0;

    // Live PCM batcher (~140ms packets)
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
    if (monitorPlayback) {
      this.sourceNode.connect(this.ctx.destination);
    }
    this.running = true;
  }

  /**
   * Connects directly to an HTML5 <video> or <audio> element using a reusable
   * MediaElementAudioSourceNode (kept permanently routed to speakers so playback
   * audio works cleanly across multiple loaded files and mode toggles).
   */
  async startFromMediaElement(mediaEl, { mode = 'vad' } = {}) {
    this.mode = mode === 'live' ? 'live' : 'vad';
    this.paused = Boolean(mediaEl.paused);
    this._resetBuffers();

    // Reuse persistent AudioContext + MediaElementAudioSourceNode stored on the element
    if (!mediaEl.__vsAudioTap) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      await ctx.audioWorklet.addModule('./pcm-worklet.js');
      const source = ctx.createMediaElementSource(mediaEl);
      // Permanently connect to destination so user always hears normal audio!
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

    if (this.mode === 'live') {
      this.liveBuffers.push(frame);
      this.liveSamples += frame.length;
      const packetSamples = Math.round(this.sampleRate * 0.14);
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

    // VAD chunk mode
    const now = performance.now();
    const isVoice = rms >= this.vadThreshold;

    if (!this.speaking) {
      this.preRoll.push(frame);
      this.preRollSamples += frame.length;
      const maxPre = Math.round(this.sampleRate * 0.45);
      while (this.preRollSamples > maxPre && this.preRoll.length > 1) {
        const removed = this.preRoll.shift();
        this.preRollSamples -= removed.length;
      }

      if (isVoice) {
        this.speaking = true;
        this.speechStartTs = now;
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

    if (silentForMs >= this.silenceMs || elapsedMs >= this.maxChunkMs) {
      this._flushVadSegment();
    }
  }

  _flushVadSegment() {
    const buffers = this.activeBuffers;
    const sampleCount = this.activeSamples;
    this.activeBuffers = [];
    this.activeSamples = 0;
    this.speaking = false;

    const durMs = (sampleCount / this.sampleRate) * 1000;
    if (durMs < this.minChunkMs || buffers.length === 0) return;

    const merged = mergeChunks(buffers);
    const trimmed = trimSilence(merged, this.sampleRate, this.vadThreshold * 0.55, 160);
    if (!trimmed || (trimmed.length / this.sampleRate) * 1000 < 350) return;

    const wavBase64 = encodeFloat32ToWavBase64(trimmed, this.sampleRate, CHUNK_WAV_RATE);
    if (this.onVadChunk) {
      this.onVadChunk({
        base64: wavBase64,
        mimeType: 'audio/wav',
        durationSec: trimmed.length / this.sampleRate,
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
    this.sourceNode = null;
    this.ctx = null;
    this._resetBuffers();
    if (this.onLevel) this.onLevel(0);
  }
}

/**
 * Decodes a local video/audio File in browser memory into mono Float32 samples
 * so we can pre-translate any segment into timestamped Chinese subtitles
 * without uploading huge video bytes!
 */
export async function decodeLocalMediaAudio(file) {
  const MAX_DECODE_BYTES = 220 * 1024 * 1024; // 220 MB browser decode safety cap
  if (file.size > MAX_DECODE_BYTES) {
    throw new Error('檔案超過 220MB，已自動切換為「邊播放邊即時翻譯」模式');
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
  return encodeFloat32ToWavBase64(slice, sr, CHUNK_WAV_RATE);
}
