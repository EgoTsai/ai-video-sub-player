/**
 * silent-extractor.js — Headless Zero-Playback Subtitle Extractor & Cloud Uploader (v3.1)
 *
 * Extracts full Traditional Chinese subtitles from 1 or multiple local video/audio files
 * WITHOUT rendering or playing the video (0 speaker sound, 0 visible video),
 * and automatically uploads completed `.srt` subtitles to Google Drive Cloud Vault
 * bound to each file's 3-point SHA-256 content fingerprint.
 *
 * 3-Tier Silent Audio Extraction:
 *  - Tier 1 (MP4 / MOV / M4V / M4A, ANY size 5GB+): Mp4AudioExtractor zero-RAM byte slicing + 3 parallel workers
 *  - Tier 2 (MKV / WEBM / MP3 / WAV / FLAC <= 160MB): decodeLocalMediaAudio + 3 parallel workers
 *  - Tier 3 (Huge non-MP4 > 160MB): Hidden GainNode(0) LocalLookAheadScout full scan
 */

import {
  translateAudioSegmentWithTimestamps,
  redactSecrets,
} from './gemini-client.js?v=3.2.0';
import {
  LocalLookAheadScout,
  decodeLocalMediaAudio,
  sliceLocalAudioToWavBase64,
} from './audio-capture.js?v=3.2.0';
import {
  computeLocalFileFingerprint,
  idbSaveSubtitle,
  idbGetSubtitle,
} from './subtitle-io.js?v=3.2.0';
import { Mp4AudioExtractor } from './mp4-audio-extractor.js?v=3.2.0';
import {
  isCloudConfigured,
  matchCloudSubtitle,
  saveCloudSubtitle,
} from './cloud-sync.js?v=3.2.0';

const MEMORY_DECODE_CAP = 160 * 1024 * 1024; // 160 MB
const MAX_PARALLEL_WORKERS = 3;

function formatSec(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function mergeCues(existing, newCues, rangeStart, rangeEnd) {
  const kept = existing.filter((c) => {
    const mid = (c.start + c.end) * 0.5;
    return mid < rangeStart - 0.1 || mid > rangeEnd + 0.1;
  });
  const combined = [...kept, ...newCues].sort((a, b) => a.start - b.start);
  const deduped = [];
  for (const cue of combined) {
    const prev = deduped[deduped.length - 1];
    if (
      prev &&
      Math.abs(prev.start - cue.start) < 0.7 &&
      prev.translation === cue.translation
    ) {
      continue;
    }
    deduped.push(cue);
  }
  return deduped;
}

export class SilentSubtitleExtractor {
  constructor({ getSettings, onChange, onJobComplete } = {}) {
    this.getSettings = getSettings;
    this.onChange = onChange || (() => {});
    this.onJobComplete = onJobComplete || (() => {});
    this.jobs = [];
    this.nextId = 1;
    this.processing = false;
    this.skipIfCloudExists = true;
  }

  setSkipIfCloudExists(enabled) {
    this.skipIfCloudExists = Boolean(enabled);
  }

  getJobs() {
    return this.jobs;
  }

  isRunning() {
    return this.jobs.some((j) =>
      ['queued', 'checking', 'extracting', 'uploading'].includes(j.status)
    );
  }

  getSummary() {
    const total = this.jobs.length;
    const done = this.jobs.filter((j) => j.status === 'done' || j.status === 'done-cloud').length;
    const failed = this.jobs.filter((j) => j.status === 'error').length;
    const cancelled = this.jobs.filter((j) => j.status === 'cancelled').length;
    const active = this.jobs.find((j) =>
      ['checking', 'extracting', 'uploading'].includes(j.status)
    ) || null;
    const pending = this.jobs.filter((j) => j.status === 'queued').length;
    return {
      total,
      done,
      failed,
      cancelled,
      pending,
      running: Boolean(active) || pending > 0,
      activeJob: active,
      activeIndex: active ? done + 1 : done,
    };
  }

  _notify() {
    this.onChange(this.jobs, this.getSummary());
  }

  addFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => f && f.size > 0);
    if (files.length === 0) return [];

    const added = [];
    for (const file of files) {
      // Avoid queueing exact same active file twice
      const dup = this.jobs.find(
        (j) =>
          j.file.name === file.name &&
          j.file.size === file.size &&
          j.file.lastModified === file.lastModified &&
          ['queued', 'checking', 'extracting', 'uploading'].includes(j.status)
      );
      if (dup) continue;

      const job = {
        id: this.nextId++,
        file,
        fileName: file.name,
        fileSize: file.size,
        durationSec: 0,
        status: 'queued', // queued | checking | extracting | uploading | done | done-cloud | error | cancelled
        engine: '',
        engineLabel: '等待排程',
        progressPct: 0,
        doneSegs: 0,
        totalSegs: 0,
        cueCount: 0,
        cues: [],
        detectedLang: '',
        latestCue: '',
        statusText: '排隊等待中...',
        cloudSaved: false,
        cloudSkippedReason: '',
        driveUrl: '',
        mediaIdentity: null,
        errorMessage: '',
        cancelled: false,
        controllers: new Set(),
        scout: null,
        mp4Extractor: null,
        objectUrl: null,
      };
      this.jobs.push(job);
      added.push(job);
    }

    this._notify();
    if (added.length > 0 && !this.processing) {
      this._processLoop();
    }
    return added;
  }

  cancelJob(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return;
    job.cancelled = true;
    this._abortJobResources(job);
    if (['queued', 'checking', 'extracting', 'uploading'].includes(job.status)) {
      job.status = 'cancelled';
      job.engineLabel = '已停止';
      job.statusText = '已取消截取';
    }
    this._notify();
  }

  removeJob(jobId) {
    const idx = this.jobs.findIndex((j) => j.id === jobId);
    if (idx === -1) return;
    const job = this.jobs[idx];
    job.cancelled = true;
    this._abortJobResources(job);
    this.jobs.splice(idx, 1);
    this._notify();
  }

  retryJob(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return;
    this._abortJobResources(job);
    job.cancelled = false;
    job.status = 'queued';
    job.errorMessage = '';
    job.progressPct = 0;
    job.doneSegs = 0;
    job.totalSegs = 0;
    job.engineLabel = '等待排程';
    job.statusText = '重新排隊中...';
    this._notify();
    if (!this.processing) {
      this._processLoop();
    }
  }

  stopAll() {
    for (const job of this.jobs) {
      if (['queued', 'checking', 'extracting', 'uploading'].includes(job.status)) {
        job.cancelled = true;
        this._abortJobResources(job);
        job.status = 'cancelled';
        job.engineLabel = '已停止';
        job.statusText = '已手動停止';
      }
    }
    this._notify();
  }

  clearCompleted() {
    this.jobs = this.jobs.filter(
      (j) => !['done', 'done-cloud', 'cancelled', 'error'].includes(j.status)
    );
    this._notify();
  }

  _abortJobResources(job) {
    for (const ctrl of job.controllers) {
      try {
        ctrl.abort();
      } catch {
        // ignore
      }
    }
    job.controllers.clear();
    if (job.scout) {
      try {
        job.scout.stop();
      } catch {
        // ignore
      }
      job.scout = null;
    }
    if (job.mp4Extractor) {
      try {
        job.mp4Extractor.close();
      } catch {
        // ignore
      }
      job.mp4Extractor = null;
    }
    if (job.objectUrl) {
      try {
        URL.revokeObjectURL(job.objectUrl);
      } catch {
        // ignore
      }
      job.objectUrl = null;
    }
  }

  async _processLoop() {
    if (this.processing) return;
    this.processing = true;
    try {
      while (true) {
        const nextJob = this.jobs.find((j) => j.status === 'queued' && !j.cancelled);
        if (!nextJob) break;
        await this._runSingleJob(nextJob);
      }
    } finally {
      this.processing = false;
      this._notify();
    }
  }

  async _saveLocalIdb(job, settings, { complete = false, doneIndices = [], cloudSynced = false } = {}) {
    if (!job.mediaIdentity || job.cues.length === 0) return;
    try {
      await idbSaveSubtitle({
        mediaKey: job.mediaIdentity.mediaKey,
        fingerprint: job.mediaIdentity.fingerprint || '',
        fileName: job.fileName,
        fileSize: job.fileSize,
        title: job.fileName,
        targetLang: settings.targetLang || 'zh-TW',
        updatedAt: Date.now(),
        duration: Math.round(job.durationSec || 0),
        chunkSec: Number(settings.chunkSec) || 45,
        detectedLang: job.detectedLang || '',
        complete: Boolean(complete),
        cloudSynced: Boolean(cloudSynced || job.cloudSaved),
        source: cloudSynced || job.cloudSaved ? 'cloud-complete' : complete ? 'local-complete' : 'ai-generating',
        doneIndices,
        cues: job.cues,
      });
    } catch {
      // ignore IndexedDB quota errors
    }
  }

  async _uploadToCloud(job, settings, { complete = false, doneIndices = [] } = {}) {
    if (!isCloudConfigured(settings)) {
      job.cloudSkippedReason = '尚未設定 Google Drive 雲端字幕庫（已保存於本機快取）';
      return { ok: false, unconfigured: true };
    }
    if (!job.mediaIdentity || job.cues.length === 0) {
      return { ok: false, empty: true };
    }
    try {
      const res = await saveCloudSubtitle(settings, {
        mediaKey: job.mediaIdentity.mediaKey,
        fingerprint: job.mediaIdentity.fingerprint || '',
        mediaType: 'local',
        title: job.fileName,
        fileName: job.fileName,
        fileSize: job.fileSize,
        duration: Math.round(job.durationSec || 0),
        targetLang: settings.targetLang || 'zh-TW',
        detectedLang: job.detectedLang || '',
        complete: Boolean(complete),
        chunkSec: Number(settings.chunkSec) || 45,
        doneIndices,
        source: 'ai-silent-extract',
        cues: job.cues,
      });
      if (res && res.ok) {
        job.cloudSaved = true;
        job.cloudSkippedReason = '';
        if (res.fileUrl || res.folderUrl) {
          job.driveUrl = res.fileUrl || res.folderUrl;
        }
        return { ok: true, res };
      }
      return { ok: false, error: res?.error || '雲端回應異常' };
    } catch (err) {
      return { ok: false, error: redactSecrets(err?.message || '雲端上傳失敗') };
    }
  }

  async _runSingleJob(job) {
    const settings = { ...this.getSettings() };
    const targetLang = settings.targetLang || 'zh-TW';
    const chunkSec = Math.max(15, Number(settings.chunkSec) || 45);
    const cloudReady = isCloudConfigured(settings);

    try {
      // Step 1: Compute 3-point SHA-256 fingerprint (<5ms)
      job.status = 'checking';
      job.engineLabel = '指紋比對中';
      job.statusText = '🔍 正在計算檔案指紋並檢查 Google Drive 雲端字幕庫...';
      this._notify();

      const identity = await computeLocalFileFingerprint(job.file, targetLang);
      if (job.cancelled) return;
      job.mediaIdentity = identity;

      // Step 2: Check Cloud Vault first (skip if already complete in cloud!)
      let resumeDoneIndices = [];
      let cloudHit = null;
      if (cloudReady) {
        try {
          const hit = await matchCloudSubtitle(settings, identity);
          if (job.cancelled) return;
          if (hit && hit.found && hit.cues?.length > 0) {
            cloudHit = hit;
          }
        } catch {
          // Cloud lookup error -> continue locally
        }
      }

      if (cloudHit && cloudHit.complete && this.skipIfCloudExists) {
        job.cues = cloudHit.cues;
        job.cueCount = cloudHit.cues.length;
        job.detectedLang = cloudHit.meta?.detectedLang || '';
        job.durationSec = Number(cloudHit.meta?.duration) || 0;
        job.cloudSaved = true;
        job.driveUrl = cloudHit.meta?.fileUrl || cloudHit.folderUrl || '';
        job.progressPct = 100;
        job.engineLabel = '☁️ 雲端已存在';
        job.status = 'done-cloud';
        job.statusText = `☁️ 雲端已有完整字幕（${job.cueCount} 句・$0 已略過）`;
        await this._saveLocalIdb(job, settings, { complete: true });
        this._notify();
        this.onJobComplete(job);
        return;
      }

      // Step 3: Check Local IndexedDB (if complete locally but NOT yet in cloud -> direct $0 upload!)
      let localHit = null;
      try {
        const rec = await idbGetSubtitle(identity.mediaKey);
        if (rec && Array.isArray(rec.cues) && rec.cues.length > 0) {
          localHit = rec;
        }
      } catch {
        // ignore
      }

      if (localHit && localHit.complete && this.skipIfCloudExists) {
        job.cues = localHit.cues;
        job.cueCount = localHit.cues.length;
        job.detectedLang = localHit.detectedLang || '';
        job.durationSec = Number(localHit.duration) || 0;
        job.progressPct = 95;
        job.engineLabel = '本機快取直傳';
        job.status = 'uploading';
        job.statusText = `☁️ 偵測到本機完整字幕（${job.cueCount} 句），直接上傳 Google Drive（$0）...`;
        this._notify();

        const up = await this._uploadToCloud(job, settings, {
          complete: true,
          doneIndices: localHit.doneIndices || [],
        });
        if (job.cancelled) return;
        if (up.ok) {
          await this._saveLocalIdb(job, settings, {
            complete: true,
            doneIndices: localHit.doneIndices || [],
            cloudSynced: true,
          });
        }
        job.progressPct = 100;
        job.status = 'done';
        job.statusText = up.ok
          ? `✅ 已從本機快取直接上傳雲端（${job.cueCount} 句・$0）`
          : `✅ 本機已有完整字幕（${job.cueCount} 句・${up.unconfigured ? '請先設定雲端網址' : up.error || '雲端上傳略過'}）`;
        this._notify();
        this.onJobComplete(job);
        return;
      }

      // If partial progress exists (from cloud or local) with matching chunkSec, resume!
      const partialSource =
        (cloudHit && cloudHit.cues?.length > 0 && cloudHit.chunkSec === chunkSec && cloudHit) ||
        (localHit && localHit.cues?.length > 0 && localHit.chunkSec === chunkSec && localHit) ||
        null;
      if (partialSource && this.skipIfCloudExists) {
        job.cues = [...partialSource.cues];
        job.cueCount = job.cues.length;
        resumeDoneIndices = Array.isArray(partialSource.doneIndices) ? partialSource.doneIndices : [];
      }

      // Must have Gemini API Key to generate new subtitles
      if (!settings.apiKey || !settings.apiKey.trim()) {
        throw new Error('請先點右上角 ⚙️ 設定 Gemini API Key 才能截取字幕');
      }

      // Step 4: Choose best Silent Zero-Playback Audio Extraction Engine
      job.status = 'extracting';
      job.statusText = '⚡ 正在解析音軌結構（免播放影片・全程靜音）...';
      this._notify();

      let mp4Extractor = null;
      let decodedAudio = null;

      // Tier 1: Zero-RAM MP4/MOV/M4V/M4A byte-level audio extractor (handles 5GB+ effortlessly)
      try {
        const ext = await Mp4AudioExtractor.fromFile(job.file);
        if (job.cancelled) {
          ext?.close();
          return;
        }
        if (ext && ext.duration > 0) {
          mp4Extractor = ext;
          job.mp4Extractor = ext;
          job.durationSec = ext.duration;
          job.engine = 'mp4';
          job.engineLabel = 'MP4 零記憶體抽音';
        }
      } catch {
        // Not an MP4/MOV or unsupported audio codec -> try Tier 2
      }

      // Tier 2: Direct Web Audio memory decode for non-MP4 <= 160MB (MP3/WAV/FLAC/OGG/MKV/WEBM)
      if (!mp4Extractor && job.fileSize <= MEMORY_DECODE_CAP) {
        try {
          job.engineLabel = '高速音軌解碼';
          job.statusText = '⚡ 正在快速解碼音軌（不播放畫面與聲音）...';
          this._notify();
          decodedAudio = await decodeLocalMediaAudio(job.file, MEMORY_DECODE_CAP);
          if (job.cancelled) return;
          job.durationSec = decodedAudio.duration;
          job.engine = 'memory';
          job.engineLabel = '高速抽音引擎';
        } catch {
          // Browser couldn't decode container directly -> fall back to Tier 3 silent scout
        }
      }

      if (mp4Extractor || decodedAudio) {
        await this._runParallelSegmentExtraction(job, settings, {
          mp4Extractor,
          decodedAudio,
          chunkSec,
          resumeDoneIndices,
        });
      } else {
        // Tier 3: Huge non-MP4 (>160MB MKV/WEBM/AVI) -> Hidden muted LocalLookAheadScout
        await this._runSilentScoutExtraction(job, settings, { chunkSec });
      }

      if (job.cancelled) return;

      // Step 5: Final Guaranteed Cloud Upload + IndexedDB save
      const doneIndices =
        job.totalSegs > 0 ? Array.from({ length: job.totalSegs }, (_, i) => i) : [];
      await this._saveLocalIdb(job, settings, { complete: true, doneIndices });

      job.status = 'uploading';
      job.progressPct = 98;
      job.statusText = cloudReady
        ? `☁️ 字幕截取完成（${job.cueCount} 句），正在上傳 Google Drive 雲端字幕庫...`
        : `💾 字幕截取完成（${job.cueCount} 句），已儲存至本機快取...`;
      this._notify();

      const uploadRes = await this._uploadToCloud(job, settings, { complete: true, doneIndices });
      if (job.cancelled) return;
      if (uploadRes.ok) {
        await this._saveLocalIdb(job, settings, { complete: true, doneIndices, cloudSynced: true });
      }

      job.progressPct = 100;
      job.status = 'done';
      if (uploadRes.ok) {
        job.statusText = `✅ 已完成截取並自動上傳 Google Drive（共 ${job.cueCount} 句）`;
      } else if (uploadRes.empty) {
        job.statusText = '✅ 掃描完成（此影片未偵測到人聲對白）';
      } else if (uploadRes.unconfigured) {
        job.statusText = `✅ 已截取 ${job.cueCount} 句並存本機（尚未設定 Google Drive 雲端網址）`;
      } else {
        job.statusText = `⚠️ 已截取 ${job.cueCount} 句存本機，但雲端上傳失敗：${uploadRes.error}`;
      }
      this._notify();
      this.onJobComplete(job);
    } catch (err) {
      if (job.cancelled) return;
      const msg = redactSecrets(err?.message || '截取字幕時發生錯誤');
      job.status = 'error';
      job.engineLabel = '截取失敗';
      job.errorMessage = msg;
      job.statusText = `❌ 失敗：${msg}`;
      this._notify();
    } finally {
      this._abortJobResources(job);
    }
  }

  async _runParallelSegmentExtraction(job, settings, { mp4Extractor, decodedAudio, chunkSec, resumeDoneIndices }) {
    const duration = Math.max(1, job.durationSec);
    const doneSet = new Set(resumeDoneIndices || []);
    const segments = [];
    for (let start = 0, idx = 0; start < duration - 0.15; start += chunkSec, idx += 1) {
      const end = Math.min(duration, start + chunkSec);
      segments.push({
        index: idx,
        start,
        end,
        status: doneSet.has(idx) ? 'done' : 'pending',
      });
    }

    job.totalSegs = segments.length;
    job.doneSegs = segments.filter((s) => s.status === 'done').length;
    job.progressPct = job.totalSegs > 0 ? Math.round((job.doneSegs / job.totalSegs) * 96) : 0;
    job.statusText = `⚡ 免播放背景截取中（${job.doneSegs}/${job.totalSegs} 段 · ${job.cueCount} 句）...`;
    this._notify();

    let nextPendingIdx = 0;
    let segsSinceCloudCheckpoint = 0;
    let fatalError = null;

    const pickNextSegment = () => {
      while (nextPendingIdx < segments.length) {
        const seg = segments[nextPendingIdx++];
        if (seg.status === 'pending') return seg;
      }
      return null;
    };

    const worker = async () => {
      while (!job.cancelled && !fatalError) {
        const seg = pickNextSegment();
        if (!seg) break;

        seg.status = 'working';
        const ctrl = new AbortController();
        job.controllers.add(ctrl);

        try {
          let wavBase64 = null;
          if (mp4Extractor) {
            wavBase64 = await mp4Extractor.extractWavBase64(seg.start, seg.end);
          } else if (decodedAudio) {
            wavBase64 = sliceLocalAudioToWavBase64(decodedAudio, seg.start, seg.end);
          }

          if (job.cancelled) break;

          if (wavBase64 === null || wavBase64 === '') {
            // Pure silence -> $0 fast skip
            seg.status = 'done';
          } else {
            const recentContext = job.cues
              .slice(-3)
              .map((c) => c.translation)
              .join(' / ');

            const res = await translateAudioSegmentWithTimestamps({
              apiKey: settings.apiKey,
              model: settings.model || 'gemini-3.5-flash-lite',
              audioBase64: wavBase64,
              mimeType: 'audio/wav',
              startSec: seg.start,
              endSec: seg.end,
              audioDurationSec: seg.end - seg.start,
              targetLang: settings.targetLang || 'zh-TW',
              glossary: settings.glossary || '',
              previousContext: recentContext,
              signal: ctrl.signal,
            });

            if (job.cancelled) break;

            if (res.detectedLanguage && !job.detectedLang) {
              job.detectedLang = res.detectedLanguage;
            }
            if (Array.isArray(res.cues) && res.cues.length > 0) {
              job.cues = mergeCues(job.cues, res.cues, seg.start, seg.end);
              job.cueCount = job.cues.length;
              const newest = res.cues[res.cues.length - 1];
              if (newest?.translation) {
                job.latestCue = `[${formatSec(newest.start)}] ${newest.translation}`;
              }
            }
            seg.status = 'done';
          }

          job.doneSegs += 1;
          job.progressPct = Math.min(96, Math.round((job.doneSegs / job.totalSegs) * 96));
          job.statusText = `⚡ 免播放截取中（${job.doneSegs}/${job.totalSegs} 段 · ${job.cueCount} 句）`;
          this._notify();

          segsSinceCloudCheckpoint += 1;
          if (segsSinceCloudCheckpoint >= 4 && job.cues.length > 0) {
            segsSinceCloudCheckpoint = 0;
            const doneIndices = segments.filter((s) => s.status === 'done').map((s) => s.index);
            this._saveLocalIdb(job, settings, { complete: false, doneIndices });
            if (isCloudConfigured(settings)) {
              this._uploadToCloud(job, settings, { complete: false, doneIndices });
            }
          }
        } catch (err) {
          if (job.cancelled || err?.name === 'AbortError') break;
          seg.status = 'error';
          if (err?.status === 401 || err?.status === 403 || err?.status === 429) {
            fatalError = err;
            break;
          }
          // Transient error: continue remaining segments cleanly
          job.doneSegs += 1;
          job.progressPct = Math.min(96, Math.round((job.doneSegs / job.totalSegs) * 96));
          this._notify();
        } finally {
          job.controllers.delete(ctrl);
        }
      }
    };

    const workerCount = Math.min(MAX_PARALLEL_WORKERS, Math.max(1, segments.length - job.doneSegs));
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (fatalError && !job.cancelled) {
      throw fatalError;
    }
  }

  async _runSilentScoutExtraction(job, settings, { chunkSec }) {
    job.engine = 'scout';
    job.engineLabel = '靜音分身掃描';
    job.statusText = '🚀 大型非 MP4 檔案：啟動靜音分身背景截取（0 音量・不顯示畫面）...';
    this._notify();

    const objectUrl = URL.createObjectURL(job.file);
    job.objectUrl = objectUrl;

    const queue = [];
    let inFlight = 0;
    let scoutEnded = false;
    let fatalError = null;
    let slicesDone = 0;
    let resolveDone;
    let rejectDone;
    const finishedPromise = new Promise((res, rej) => {
      resolveDone = res;
      rejectDone = rej;
    });

    const checkFinish = () => {
      if (job.cancelled) {
        resolveDone();
        return;
      }
      if (fatalError) {
        rejectDone(fatalError);
        return;
      }
      if (scoutEnded && queue.length === 0 && inFlight === 0) {
        resolveDone();
      }
    };

    const drainQueue = () => {
      while (!job.cancelled && !fatalError && inFlight < 2 && queue.length > 0) {
        const slice = queue.shift();
        inFlight += 1;
        const ctrl = new AbortController();
        job.controllers.add(ctrl);

        (async () => {
          try {
            if (!slice.isSilent && slice.base64) {
              const recentContext = job.cues
                .slice(-3)
                .map((c) => c.translation)
                .join(' / ');
              const res = await translateAudioSegmentWithTimestamps({
                apiKey: settings.apiKey,
                model: settings.model || 'gemini-3.5-flash-lite',
                audioBase64: slice.base64,
                mimeType: slice.mimeType || 'audio/wav',
                startSec: slice.mediaStartSec,
                endSec: slice.mediaEndSec,
                audioDurationSec: slice.wavDurationSec || slice.mediaEndSec - slice.mediaStartSec,
                targetLang: settings.targetLang || 'zh-TW',
                glossary: settings.glossary || '',
                previousContext: recentContext,
                signal: ctrl.signal,
              });
              if (job.cancelled) return;
              if (res.detectedLanguage && !job.detectedLang) {
                job.detectedLang = res.detectedLanguage;
              }
              if (Array.isArray(res.cues) && res.cues.length > 0) {
                job.cues = mergeCues(job.cues, res.cues, slice.mediaStartSec, slice.mediaEndSec);
                job.cueCount = job.cues.length;
                const newest = res.cues[res.cues.length - 1];
                if (newest?.translation) {
                  job.latestCue = `[${formatSec(newest.start)}] ${newest.translation}`;
                }
              }
            }
            slicesDone += 1;
            if (slicesDone % 4 === 0 && job.cues.length > 0) {
              this._saveLocalIdb(job, settings, { complete: false });
              if (isCloudConfigured(settings)) {
                this._uploadToCloud(job, settings, { complete: false });
              }
            }
          } catch (err) {
            if (!job.cancelled && err?.name !== 'AbortError') {
              if (err?.status === 401 || err?.status === 403 || err?.status === 429) {
                fatalError = err;
              }
            }
          } finally {
            job.controllers.delete(ctrl);
            inFlight -= 1;
            this._notify();
            drainQueue();
            checkFinish();
          }
        })();
      }
    };

    const scout = new LocalLookAheadScout({
      sliceMediaSec: Math.min(24, Math.max(12, Math.round(chunkSec / 2))),
      firstSliceMediaSec: 12,
      fullScan: true,
      onSlice: (slice) => {
        if (job.cancelled) return;
        queue.push(slice);
        drainQueue();
      },
      onProgress: (prog) => {
        if (job.cancelled) return;
        if (scout.duration > 0) {
          job.durationSec = scout.duration;
          const pct = Math.min(95, Math.round((prog.scoutSec / scout.duration) * 95));
          job.progressPct = Math.max(job.progressPct, pct);
          job.statusText = `🚀 靜音截取中（${formatSec(prog.scoutSec)} / ${formatSec(scout.duration)} · ${job.cueCount} 句）`;
          this._notify();
        }
      },
      onComplete: () => {
        scoutEnded = true;
        checkFinish();
      },
    });
    job.scout = scout;

    await scout.start(objectUrl, 0, { mainRate: 2 });
    if (scout.duration > 0) {
      job.durationSec = scout.duration;
      this._notify();
    }
    await finishedPromise;
  }
}
