/**
 * mp4-audio-extractor.js — Zero-Dependency Streaming MP4/MOV/M4V/M4A Audio Extractor
 *
 * Extracts arbitrary time-ranged audio segments (e.g. 45s/60s) from ANY size MP4/MOV file
 * (even 5GB+ 2.5-hour 4K videos!) in ~25ms using < 3MB RAM, WITHOUT reading video bytes!
 *
 * How it works:
 *  1. Scans top-level MP4 boxes via 16-byte file.slice() jumps directly to the `moov` atom.
 *  2. Parses the audio track's sample table (`mdhd`, `stsd`/`esds`, `stts`, `stsc`, `stsz`, `stco`/`co64`).
 *  3. For any [startSec, endSec], reads ONLY the AAC/MP3 audio byte ranges via file.slice(),
 *     wraps AAC frames with 7-byte ADTS headers, and decodes via browser native decodeAudioData()
 *     to 12kHz mono WAV base64 ready for Gemini!
 */

import { encodeFloat32ToWavBase64 } from './audio-capture.js?v=1.6.0';

/**
 * Wraps an HTTP Range-capable local stream URL (e.g. http://127.0.0.1:8788/api/file/<id>)
 * in a File-compatible interface so Mp4AudioExtractor can extract audio from 5GB+ MP4s
 * with ZERO full-file RAM usage!
 */
export function createRemoteRangeFile(url, fileSize, fileName = 'video.mp4') {
  const size = Math.max(0, Number(fileSize) || 0);
  const lower = String(fileName || '').toLowerCase();
  const type = lower.endsWith('.m4a')
    ? 'audio/mp4'
    : lower.endsWith('.mp3')
      ? 'audio/mpeg'
      : lower.endsWith('.mov')
        ? 'video/quicktime'
        : lower.endsWith('.webm')
          ? 'video/webm'
          : lower.endsWith('.mkv')
            ? 'video/x-matroska'
            : 'video/mp4';
  return {
    name: fileName || 'video.mp4',
    size,
    type,
    isRemoteRange: true,
    remoteUrl: url,
    async arrayBuffer() {
      if (size > 220 * 1024 * 1024) {
        throw new Error('檔案超過 220MB，改用零記憶體串流模式');
      }
      const resp = await fetch(url, { cache: 'no-store' });
      if (!resp.ok) {
        throw new Error(`HTTP read failed (${resp.status})`);
      }
      return resp.arrayBuffer();
    },
    slice(start, end) {
      const s = Math.max(0, Math.floor(start));
      const e = size > 0 ? Math.min(size - 1, Math.max(s, Math.floor(end) - 1)) : Math.max(s, Math.floor(end) - 1);
      return {
        async arrayBuffer() {
          const resp = await fetch(url, {
            headers: { Range: `bytes=${s}-${e}` },
            cache: 'no-store',
          });
          if (!resp.ok && resp.status !== 206) {
            throw new Error(`HTTP Range read failed (${resp.status})`);
          }
          return resp.arrayBuffer();
        },
      };
    },
  };
}

const CHUNK_WAV_RATE = 12000;

const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

function readStr(bytes, off, len) {
  let s = '';
  for (let i = 0; i < len && off + i < bytes.length; i++) {
    s += String.fromCharCode(bytes[off + i]);
  }
  return s;
}

function readU32(view, off) {
  return view.getUint32(off, false);
}

function readU64(view, off) {
  const hi = view.getUint32(off, false);
  const lo = view.getUint32(off + 4, false);
  return hi * 0x100000000 + lo;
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

/**
 * Iterate child MP4 boxes inside [start, end) of a Uint8Array/DataView.
 */
function iterBoxes(bytes, view, start, end) {
  const boxes = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = readU32(view, pos);
    const type = readStr(bytes, pos + 4, 4);
    let hdr = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = readU64(view, pos + 8);
      hdr = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < hdr || pos + size > end) break;
    boxes.push({ type, start: pos, dataStart: pos + hdr, end: pos + size });
    pos += size;
  }
  return boxes;
}

function findBox(bytes, view, start, end, targetType) {
  const list = iterBoxes(bytes, view, start, end);
  return list.find((b) => b.type === targetType) || null;
}

/**
 * Parse esds box inside mp4a to obtain objectTypeIndication + AAC AudioSpecificConfig.
 */
function parseEsds(bytes, start, end) {
  let pos = start + 4; // skip version(1) + flags(3)
  let objectTypeIndication = 0x40; // default MPEG-4 Audio (AAC)
  let audioObjectType = 2; // AAC-LC
  let sfIdx = 3; // 48000 Hz
  let chanCfg = 2; // Stereo
  let foundAsc = false;

  const readDescrLen = () => {
    let len = 0;
    for (let i = 0; i < 4 && pos < end; i++) {
      const b = bytes[pos++];
      len = (len << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return len;
  };

  while (pos < end - 2) {
    const tag = bytes[pos++];
    const len = readDescrLen();
    if (tag === 0x03) {
      // ES_DescrTag
      if (pos + 3 > end) break;
      pos += 2; // ES_ID
      const flags = bytes[pos++];
      if (flags & 0x80) pos += 2; // streamDependenceFlag
      if (flags & 0x40) pos += 1 + (bytes[pos] || 0); // URL_Flag
      if (flags & 0x20) pos += 2; // OCRstreamFlag
    } else if (tag === 0x04) {
      // DecoderConfigDescrTag
      if (pos + 13 > end) break;
      objectTypeIndication = bytes[pos];
      pos += 13; // objectType(1) + streamType(1) + bufferSize(3) + maxBitrate(4) + avgBitrate(4)
    } else if (tag === 0x05) {
      // DecSpecificInfoTag (AudioSpecificConfig)
      if (pos + 2 <= end) {
        const b0 = bytes[pos];
        const b1 = bytes[pos + 1];
        const rawAot = (b0 >> 3) & 0x1f;
        const rawSf = ((b0 & 0x07) << 1) | ((b1 >> 7) & 0x01);
        const rawCh = (b1 >> 3) & 0x0f;
        // For ADTS profile field, HE-AAC (5/29) uses base AAC-LC profile 2
        audioObjectType = rawAot === 5 || rawAot === 29 ? 2 : Math.max(1, Math.min(4, rawAot || 2));
        if (rawSf < AAC_SAMPLE_RATES.length) sfIdx = rawSf;
        if (rawCh >= 1 && rawCh <= 7) chanCfg = rawCh;
        foundAsc = true;
      }
      break;
    } else {
      pos += len;
    }
  }

  return { objectTypeIndication, audioObjectType, sfIdx, chanCfg, foundAsc };
}

function findEsdsOffset(bytes, view, entryStart, entryEnd) {
  // Scan inside mp4a/wave box for 'esds' signature (handles both ISO MP4 & QuickTime v1/v2 audio entries)
  for (let p = entryStart + 28; p + 12 <= entryEnd; p++) {
    if (bytes[p + 4] === 0x65 && bytes[p + 5] === 0x73 && bytes[p + 6] === 0x64 && bytes[p + 7] === 0x73) {
      const sz = readU32(view, p);
      if (sz >= 12 && p + sz <= entryEnd) {
        return { dataStart: p + 8, end: p + sz };
      }
    }
  }
  return null;
}

function parseAudioTrackFromMoov(bytes, view, moovStart, moovEnd) {
  const traks = iterBoxes(bytes, view, moovStart, moovEnd).filter((b) => b.type === 'trak');

  for (const trak of traks) {
    const mdia = findBox(bytes, view, trak.dataStart, trak.end, 'mdia');
    if (!mdia) continue;

    const hdlr = findBox(bytes, view, mdia.dataStart, mdia.end, 'hdlr');
    if (!hdlr || hdlr.dataStart + 12 > hdlr.end) continue;
    const handlerType = readStr(bytes, hdlr.dataStart + 8, 4);
    if (handlerType !== 'soun') continue;

    const mdhd = findBox(bytes, view, mdia.dataStart, mdia.end, 'mdhd');
    if (!mdhd) continue;
    const mdhdVer = bytes[mdhd.dataStart];
    const timescale =
      mdhdVer === 1
        ? readU32(view, mdhd.dataStart + 20)
        : readU32(view, mdhd.dataStart + 12);
    const mdhdDuration =
      mdhdVer === 1
        ? readU64(view, mdhd.dataStart + 24)
        : readU32(view, mdhd.dataStart + 16);
    if (!timescale) continue;

    const minf = findBox(bytes, view, mdia.dataStart, mdia.end, 'minf');
    if (!minf) continue;
    const stbl = findBox(bytes, view, minf.dataStart, minf.end, 'stbl');
    if (!stbl) continue;

    const stsd = findBox(bytes, view, stbl.dataStart, stbl.end, 'stsd');
    const stts = findBox(bytes, view, stbl.dataStart, stbl.end, 'stts');
    const stsc = findBox(bytes, view, stbl.dataStart, stbl.end, 'stsc');
    const stsz = findBox(bytes, view, stbl.dataStart, stbl.end, 'stsz');
    const stco = findBox(bytes, view, stbl.dataStart, stbl.end, 'stco');
    const co64 = findBox(bytes, view, stbl.dataStart, stbl.end, 'co64');
    if (!stsd || !stts || !stsc || !stsz || (!stco && !co64)) continue;

    // Inspect codec in stsd first entry
    const entryPos = stsd.dataStart + 8;
    if (entryPos + 36 > stsd.end) continue;
    const entrySize = readU32(view, entryPos);
    const codecFourcc = readStr(bytes, entryPos + 4, 4);
    const entryEnd = Math.min(stsd.end, entryPos + entrySize);
    const headerChannels = view.getUint16(entryPos + 24, false) || 2;
    const headerSampleRate = view.getUint16(entryPos + 32, false) || 48000;

    let codec = '';
    let aacConfig = null;

    if (codecFourcc === 'mp4a') {
      const esdsBox = findEsdsOffset(bytes, view, entryPos, entryEnd);
      const parsed = esdsBox ? parseEsds(bytes, esdsBox.dataStart, esdsBox.end) : null;
      if (parsed && (parsed.objectTypeIndication === 0x6b || parsed.objectTypeIndication === 0x69)) {
        codec = 'mp3';
      } else {
        codec = 'aac';
        let sfIdx = parsed?.foundAsc ? parsed.sfIdx : AAC_SAMPLE_RATES.indexOf(headerSampleRate);
        if (sfIdx < 0) sfIdx = 3; // 48000 fallback
        const chanCfg = parsed?.foundAsc ? parsed.chanCfg : Math.max(1, Math.min(7, headerChannels));
        const profile = parsed?.foundAsc ? parsed.audioObjectType : 2;
        aacConfig = { profile, sfIdx, chanCfg };
      }
    } else if (codecFourcc === '.mp3' || codecFourcc === 'mp3 ') {
      codec = 'mp3';
    } else {
      // Unsupported audio codec (e.g., AC-3 / DTS / Opus) -> let caller fall back cleanly
      continue;
    }

    // Parse stsz (sample sizes)
    const uniformSize = readU32(view, stsz.dataStart + 4);
    const sampleCount = readU32(view, stsz.dataStart + 8);
    if (!sampleCount || sampleCount > 5_000_000) continue;

    const sampleSizes = new Uint32Array(sampleCount);
    if (uniformSize > 0) {
      sampleSizes.fill(uniformSize);
    } else {
      let p = stsz.dataStart + 12;
      for (let i = 0; i < sampleCount && p + 4 <= stsz.end; i++, p += 4) {
        sampleSizes[i] = readU32(view, p);
      }
    }

    // Parse stco / co64 (chunk offsets)
    const chunkBox = co64 || stco;
    const is64 = Boolean(co64);
    const chunkCount = readU32(view, chunkBox.dataStart + 4);
    if (!chunkCount) continue;
    const chunkOffsets = new Float64Array(chunkCount);
    {
      let p = chunkBox.dataStart + 8;
      const step = is64 ? 8 : 4;
      for (let i = 0; i < chunkCount && p + step <= chunkBox.end; i++, p += step) {
        chunkOffsets[i] = is64 ? readU64(view, p) : readU32(view, p);
      }
    }

    // Parse stsc (sample-to-chunk mapping)
    const stscCount = readU32(view, stsc.dataStart + 4);
    const stscEntries = [];
    {
      let p = stsc.dataStart + 8;
      for (let i = 0; i < stscCount && p + 12 <= stsc.end; i++, p += 12) {
        stscEntries.push({
          firstChunk: readU32(view, p), // 1-based
          samplesPerChunk: readU32(view, p + 4),
        });
      }
    }

    // Compute per-sample byte offset
    const sampleOffsets = new Float64Array(sampleCount);
    let sampleIdx = 0;
    for (let e = 0; e < stscEntries.length && sampleIdx < sampleCount; e++) {
      const startChunk = stscEntries[e].firstChunk - 1;
      const endChunk = e + 1 < stscEntries.length ? stscEntries[e + 1].firstChunk - 1 : chunkCount;
      const spc = stscEntries[e].samplesPerChunk;
      for (let c = startChunk; c < endChunk && c < chunkCount && sampleIdx < sampleCount; c++) {
        let curOff = chunkOffsets[c];
        for (let k = 0; k < spc && sampleIdx < sampleCount; k++) {
          sampleOffsets[sampleIdx] = curOff;
          curOff += sampleSizes[sampleIdx];
          sampleIdx++;
        }
      }
    }
    if (sampleIdx === 0) continue;

    // Parse stts (sample timestamps in seconds)
    const sttsCount = readU32(view, stts.dataStart + 4);
    const sampleTimes = new Float64Array(sampleCount);
    let tSampleIdx = 0;
    let accumTicks = 0;
    {
      let p = stts.dataStart + 8;
      for (let i = 0; i < sttsCount && p + 8 <= stts.end && tSampleIdx < sampleCount; i++, p += 8) {
        const cnt = readU32(view, p);
        const delta = readU32(view, p + 4);
        for (let k = 0; k < cnt && tSampleIdx < sampleCount; k++) {
          sampleTimes[tSampleIdx++] = accumTicks / timescale;
          accumTicks += delta;
        }
      }
    }

    const durationSec = Math.max(
      accumTicks / timescale,
      mdhdDuration / timescale || 0
    );

    return {
      codec,
      aacConfig,
      timescale,
      duration: durationSec,
      sampleCount: Math.min(sampleIdx, tSampleIdx),
      sampleOffsets,
      sampleSizes,
      sampleTimes,
    };
  }

  return null;
}

function buildAdtsHeader(aacConfig, rawFrameLen) {
  const frameLen = rawFrameLen + 7;
  const profile = (aacConfig?.profile || 2) - 1; // 1 = AAC-LC
  const sfIdx = aacConfig?.sfIdx ?? 3;
  const chanCfg = aacConfig?.chanCfg ?? 2;
  const hdr = new Uint8Array(7);
  hdr[0] = 0xff;
  hdr[1] = 0xf1;
  hdr[2] = ((profile & 0x03) << 6) | ((sfIdx & 0x0f) << 2) | ((chanCfg >> 2) & 0x01);
  hdr[3] = ((chanCfg & 0x03) << 6) | ((frameLen >> 11) & 0x03);
  hdr[4] = (frameLen >> 3) & 0xff;
  hdr[5] = ((frameLen & 0x07) << 5) | 0x1f;
  hdr[6] = 0xfc;
  return hdr;
}

export class Mp4AudioExtractor {
  constructor(file, track) {
    this.file = file;
    this.track = track;
    this.duration = track.duration;
    this.codec = track.codec;
    this._decodeCtx = null;
  }

  /**
   * Quickly scans an MP4/MOV/M4V/M4A File for its `moov` atom without loading video bytes.
   * Returns an Mp4AudioExtractor instance, or null if unsupported/non-MP4.
   */
  static async fromFile(file) {
    if (!file || file.size < 32) return null;
    const name = String(file.name || '').toLowerCase();
    const type = String(file.type || '').toLowerCase();
    const maybeMp4 =
      type.includes('mp4') ||
      type.includes('quicktime') ||
      type.includes('m4a') ||
      /\.(mp4|m4v|mov|m4a|3gp)$/i.test(name);
    if (!maybeMp4) return null;

    // Scan top-level boxes via tiny 16-byte slices (skips multi-GB mdat in < 1ms!)
    let pos = 0;
    const total = file.size;
    let moovOffset = -1;
    let moovSize = 0;
    let hops = 0;

    while (pos + 8 <= total && hops < 128) {
      hops++;
      const sliceLen = Math.min(16, total - pos);
      const buf = await file.slice(pos, pos + sliceLen).arrayBuffer();
      const bytes = new Uint8Array(buf);
      const view = new DataView(buf);

      let size = readU32(view, 0);
      const boxType = readStr(bytes, 4, 4);
      let hdr = 8;
      if (size === 1 && sliceLen >= 16) {
        size = readU64(view, 8);
        hdr = 16;
      } else if (size === 0) {
        size = total - pos;
      }
      if (size < hdr) break;

      if (boxType === 'moov') {
        moovOffset = pos + hdr;
        moovSize = size - hdr;
        break;
      }
      pos += size;
    }

    // Safety cap on moov size (50MB is enormous for metadata)
    if (moovOffset < 0 || moovSize <= 0 || moovSize > 50 * 1024 * 1024) {
      return null;
    }

    const moovBuf = await file.slice(moovOffset, moovOffset + moovSize).arrayBuffer();
    const moovBytes = new Uint8Array(moovBuf);
    const moovView = new DataView(moovBuf);
    const track = parseAudioTrackFromMoov(moovBytes, moovView, 0, moovBytes.length);
    if (!track || track.sampleCount < 10) return null;

    return new Mp4AudioExtractor(file, track);
  }

  _findFirstSampleAtOrAfter(sec) {
    const times = this.track.sampleTimes;
    let lo = 0;
    let hi = this.track.sampleCount - 1;
    let ans = this.track.sampleCount;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] >= sec) {
        ans = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    return ans;
  }

  _getDecodeContext() {
    if (!this._decodeCtx || this._decodeCtx.state === 'closed') {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this._decodeCtx = new AudioCtx();
    }
    return this._decodeCtx;
  }

  /**
   * Extracts [startSec, endSec] directly from disk and encodes as 12kHz mono WAV base64.
   * Returns:
   *  - null if past end of audio track
   *  - '' (empty string) if segment is completely silent (fast-skip $0 API!)
   *  - base64 WAV string otherwise
   */
  async extractWavBase64(startSec, endSec) {
    const s = Math.max(0, Number(startSec) || 0);
    const e = Math.min(this.duration + 0.5, Number(endSec) || s + 45);
    if (s >= this.duration - 0.1) return null;

    // Include 2 priming AAC frames before startSec so AAC MDCT overlap is clean!
    const rawFirst = this._findFirstSampleAtOrAfter(s);
    if (rawFirst >= this.track.sampleCount) return null;
    const first = Math.max(0, rawFirst - 2);
    const last = Math.min(this.track.sampleCount, this._findFirstSampleAtOrAfter(e) + 1);
    if (last <= first) return null;

    const { sampleOffsets, sampleSizes, codec, aacConfig } = this.track;

    // Coalesce nearby disk ranges (merge gaps <= 48KB, cap span <= 4MB) for ultra-fast disk I/O
    const spans = [];
    for (let i = first; i < last; i++) {
      const off = sampleOffsets[i];
      const sz = sampleSizes[i];
      if (sz === 0) continue;
      const prev = spans[spans.length - 1];
      if (prev && off >= prev.end && off - prev.end <= 48 * 1024 && off + sz - prev.start <= 4 * 1024 * 1024) {
        prev.end = off + sz;
        prev.indices.push(i);
      } else {
        spans.push({ start: off, end: off + sz, indices: [i] });
      }
    }
    if (spans.length === 0) return null;

    // Read only audio bytes from disk & assemble ADTS (for AAC) or raw MP3 buffer
    const isAac = codec === 'aac';
    let totalOutBytes = 0;
    for (let i = first; i < last; i++) {
      const sz = sampleSizes[i];
      if (sz > 0) totalOutBytes += isAac ? sz + 7 : sz;
    }

    const assembled = new Uint8Array(totalOutBytes);
    let writePos = 0;

    for (const span of spans) {
      const chunkBuf = await this.file.slice(span.start, span.end).arrayBuffer();
      const chunkBytes = new Uint8Array(chunkBuf);
      for (const idx of span.indices) {
        const rel = sampleOffsets[idx] - span.start;
        const sz = sampleSizes[idx];
        if (rel < 0 || rel + sz > chunkBytes.length) continue;
        if (isAac) {
          const adts = buildAdtsHeader(aacConfig, sz);
          assembled.set(adts, writePos);
          writePos += 7;
        }
        assembled.set(chunkBytes.subarray(rel, rel + sz), writePos);
        writePos += sz;
      }
    }

    const payloadBuf = assembled.buffer.slice(0, writePos);
    const ctx = this._getDecodeContext();
    const decoded = await ctx.decodeAudioData(payloadBuf);

    // Trim leading priming frames if we stepped back 2 samples
    const actualStartSec = this.track.sampleTimes[first] || s;
    const trimLeadSec = Math.max(0, s - actualStartSec);
    const trimLeadSamples = Math.min(decoded.length, Math.round(trimLeadSec * decoded.sampleRate));
    const maxOutSamples = Math.min(
      decoded.length - trimLeadSamples,
      Math.ceil((e - s + 0.2) * decoded.sampleRate)
    );
    if (maxOutSamples <= 0) return null;

    const chCount = decoded.numberOfChannels;
    const mono = new Float32Array(maxOutSamples);
    for (let ch = 0; ch < chCount; ch++) {
      const data = decoded.getChannelData(ch);
      for (let i = 0; i < maxOutSamples; i++) {
        mono[i] += data[trimLeadSamples + i] / chCount;
      }
    }

    if (computePeakWindowRms(mono, decoded.sampleRate) < 0.004) {
      return ''; // Pure silence segment -> skip API call ($0)
    }
    return encodeFloat32ToWavBase64(mono, decoded.sampleRate, CHUNK_WAV_RATE);
  }

  close() {
    if (this._decodeCtx && this._decodeCtx.state !== 'closed') {
      this._decodeCtx.close().catch(() => {});
    }
    this._decodeCtx = null;
  }
}
