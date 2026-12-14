/**
 * app.js — Main Controller for 影譯字幕 v3.1
 *
 * Local Media Theater + Silent Headless Subtitle Extractor & Automated Cloud Sync:
 *  1. YouTube 式自適應縮放劇院：依視窗高度自動等比縮放影片，下方永久保留清晰字幕區與控制列
 *  2. 讀取影音檔觀看：計算 3 點內容指紋（<5ms）自動媒合 Google Drive 雲端字幕庫（0.0s 對嘴・$0）
 *  3. 免播放截取字幕並上傳雲端（單檔／多檔批次）：不顯示畫面、不播聲音，零記憶體高速抽音並自動存雲端
 */

import {
  USD_TO_TWD,
  normalizeChineseTargetLang,
  calculateUsageCostUsd,
  setUsageObserver,
  translateAudioSegmentWithTimestamps,
  testGeminiApiKey,
  redactSecrets,
} from './gemini-client.js?v=3.2.0';
import {
  LocalLookAheadScout,
  decodeLocalMediaAudio,
  sliceLocalAudioToWavBase64,
} from './audio-capture.js?v=3.2.0';
import {
  serializeCuesToSrt,
  computeLocalFileFingerprint,
  idbSaveSubtitle,
  idbGetSubtitle,
  idbDeleteSubtitle,
  idbGetAllSubtitles,
} from './subtitle-io.js?v=3.2.0';
import { Mp4AudioExtractor } from './mp4-audio-extractor.js?v=3.2.0';
import {
  isCloudConfigured,
  testCloudVaultConnection,
  matchCloudSubtitle,
  saveCloudSubtitle,
  listCloudSubtitles,
  fetchCloudSubtitleByKey,
  deleteCloudSubtitle,
  generateRandomCloudToken,
  buildGasVaultScriptTemplate,
} from './cloud-sync.js?v=3.2.0';
import { SilentSubtitleExtractor } from './silent-extractor.js?v=3.2.0';

// ============================================================================
// Constants & Default Settings
// ============================================================================

const STORAGE_KEYS = {
  settings: 'vs_settings_v1',
  usage: 'vs_usage_v1',
  cacheIndex: 'vs_sub_cache_index_v1',
  cachePrefix: 'vs_sub_cache_',
  // Read-only auto-import from sibling app EgoTsai/personal-translator-pwa on same origin
  translatorPwaSettings: 'pt_settings_v1',
};

const FONT_SIZES = ['sm', 'md', 'lg', 'xl'];

const LANG_LABEL_MAP = {
  ja: '日',
  jp: '日',
  en: '英',
  ko: '韓',
  kr: '韓',
  zh: '中',
  yue: '粵',
  fr: '法',
  de: '德',
  es: '西',
  sv: '瑞',
  th: '泰',
  vi: '越',
  it: '義',
};

const DEFAULT_SETTINGS = {
  apiKey: '',
  model: 'gemini-3.5-flash-lite',
  targetLang: 'zh-TW',
  chunkSec: 45,
  chunkSecMigratedV13: true,
  prefetchMode: 'full', // 'full' | 'ahead3' | 'manual'
  autoGenerateFullSub: true,
  cloudSyncUrl: '',
  cloudSyncToken: '',
  glossary: '',
  showOriginal: true,
  overlaySubtitles: false,
  fontSizeIndex: 1, // 'md'
  playbackRate: 1,
  transcriptCollapsed: false,
};

const MAX_PRETRANS_CONCURRENCY = 3;
const LOCAL_MEMORY_DECODE_AUTO_CAP = 120 * 1024 * 1024; // <=120MB non-MP4 uses memory decode; MP4 uses zero-RAM Mp4AudioExtractor

// ============================================================================
// App State
// ============================================================================

const state = {
  settings: { ...DEFAULT_SETTINGS },
  usage: { monthKey: '', calls: 0, usd: 0 },

  // Active local media session
  mode: 'empty', // 'empty' | 'local'
  cacheKey: '',
  mediaIdentity: null, // { mediaKey, fingerprint, fileName, fileSize, targetLang }
  subtitleSource: 'none', // 'none' | 'cloud-complete' | 'local-complete' | 'ai-generating'
  completeSubtitleLock: false, // TRUE once full subtitle is matched or finished -> skips AI generation!
  fullSubGenActive: false,
  duration: 0,
  cues: [], // sorted [{ start, end, original, translation }]
  activeCueIndex: -1,
  activeSubRenderKey: '',
  subtitleOffsetSec: 0,
  detectedLang: '',

  // Local media & extractors
  localObjectUrl: '',
  localFile: null,
  localLookAheadEngine: 'none', // 'none' | 'mp4' | 'memory' | 'scout'
  localAutoGenEnabled: true,
  localIsAudioOnly: false,
  decodedLocalAudio: null,
  mp4Extractor: null,

  // Cloud Subtitle Vault (with queued completion guarantee!)
  cloudVaultItems: [],
  cloudFolderUrl: 'https://drive.google.com/drive/folders/1fB8QoQC3W7ux4lAdXpdmINdXuNIE3G7a',
  cloudSyncedCueCount: 0,
  cloudSyncInFlight: false,
  pendingCloudSync: null, // { complete, silent }
  scoutSlicesSinceCloudSync: 0,
  segsSinceCloudSync: 0,

  // Hidden Scout fallback (for >120MB non-MP4 files like MKV/WEBM/AVI)
  lookAheadScout: null,
  lookAheadQueue: [],
  lookAheadInFlight: 0,
  lookAheadEpoch: 0,
  lookAheadCoveredRanges: [], // sorted merged [{ start, end }]
  lookAheadScoutSec: 0,
  lookAheadLeadPaused: false,

  // Background pre-translation queue (concurrent 3-worker pool)
  segments: [], // [{ index, start, end, status: 'pending'|'active'|'done'|'error' }]
  pretransPaused: false,
  pretransRunning: false,
  pretransRunId: 0,
  pretransAborts: new Set(),
  sessionToken: 0,
  lastTranslatedContext: '',

  // Sync timer
  syncTimer: null,
};

// ============================================================================
// DOM References
// ============================================================================

const $ = (id) => document.getElementById(id);

const dom = {
  statusDot: $('statusDot'),
  statusText: $('statusText'),
  localFileBtn: $('localFileBtn'),
  localFileInput: $('localFileInput'),
  batchExtractBtn: $('batchExtractBtn'),
  batchExtractBtnLabel: $('batchExtractBtnLabel'),
  batchFileInput: $('batchFileInput'),
  quickModelSelect: $('quickModelSelect'),
  costPillBtn: $('costPillBtn'),
  cloudVaultBtn: $('cloudVaultBtn'),
  cloudVaultBtnLabel: $('cloudVaultBtnLabel'),
  topTranscriptToggleBtn: $('topTranscriptToggleBtn'),
  topTranscriptToggleLabel: $('topTranscriptToggleLabel'),
  settingsBtn: $('settingsBtn'),

  apiKeyBanner: $('apiKeyBanner'),
  openSettingsFromBannerBtn: $('openSettingsFromBannerBtn'),

  workspace: $('workspace'),
  playerStage: $('playerStage'),
  stageMeta: $('stageMeta'),
  platformBadge: $('platformBadge'),
  videoTitle: $('videoTitle'),
  subSourceBadge: $('subSourceBadge'),
  detectedLangBadge: $('detectedLangBadge'),
  cloudSyncNowBtn: $('cloudSyncNowBtn'),
  stageChangeFileBtn: $('stageChangeFileBtn'),
  toggleTranscriptBtn: $('toggleTranscriptBtn'),

  localMediaToolbar: $('localMediaToolbar'),
  localLiveDot: $('localLiveDot'),
  localModeLabel: $('localModeLabel'),
  localBufferBadge: $('localBufferBadge'),
  localRealtimeToggleBtn: $('localRealtimeToggleBtn'),
  localChangeFileBtn: $('localChangeFileBtn'),

  videoViewport: $('videoViewport'),
  emptyStage: $('emptyStage'),
  emptyDropzone: $('emptyDropzone'),
  heroPickFileBtn: $('heroPickFileBtn'),
  heroBatchExtractBtn: $('heroBatchExtractBtn'),
  heroCloudVaultBtn: $('heroCloudVaultBtn'),
  audioFileBackdrop: $('audioFileBackdrop'),
  audioDisc: $('audioDisc'),
  audioBackdropName: $('audioBackdropName'),
  audioBackdropSub: $('audioBackdropSub'),
  nativeVideo: $('nativeVideo'),
  seekHud: $('seekHud'),

  subtitleDock: $('subtitleDock'),
  pretransBarWrap: $('pretransBarWrap'),
  pretransStatusText: $('pretransStatusText'),
  pretransCountText: $('pretransCountText'),
  segmentTrack: $('segmentTrack'),
  subtitleDisplay: $('subtitleDisplay'),
  subZh: $('subZh'),
  subOrig: $('subOrig'),

  speedControlGroup: $('speedControlGroup'),
  seekBack5Btn: $('seekBack5Btn'),
  seekFwd5Btn: $('seekFwd5Btn'),
  toggleOrigBtn: $('toggleOrigBtn'),
  toggleOverlayBtn: $('toggleOverlayBtn'),
  fontDecBtn: $('fontDecBtn'),
  fontIncBtn: $('fontIncBtn'),
  offsetMinusBtn: $('offsetMinusBtn'),
  offsetResetBtn: $('offsetResetBtn'),
  offsetPlusBtn: $('offsetPlusBtn'),
  generateFullSubBtn: $('generateFullSubBtn'),
  pretransPauseBtn: $('pretransPauseBtn'),
  retransChunkBtn: $('retransChunkBtn'),
  exportSrtBtn: $('exportSrtBtn'),
  fullscreenBtn: $('fullscreenBtn'),

  transcriptPanel: $('transcriptPanel'),
  cueCountBadge: $('cueCountBadge'),
  copyTranscriptBtn: $('copyTranscriptBtn'),
  clearCacheBtn: $('clearCacheBtn'),
  collapseTranscriptBtn: $('collapseTranscriptBtn'),
  transcriptSearch: $('transcriptSearch'),
  transcriptList: $('transcriptList'),

  settingsModal: $('settingsModal'),
  closeSettingsBtn: $('closeSettingsBtn'),
  cancelSettingsBtn: $('cancelSettingsBtn'),
  saveSettingsBtn: $('saveSettingsBtn'),
  apiKeyInput: $('apiKeyInput'),
  toggleKeyVisibilityBtn: $('toggleKeyVisibilityBtn'),
  testKeyBtn: $('testKeyBtn'),
  apiKeyTestStatus: $('apiKeyTestStatus'),
  settingsModelSelect: $('settingsModelSelect'),
  settingsTargetLang: $('settingsTargetLang'),
  settingsChunkSec: $('settingsChunkSec'),
  settingsPrefetchMode: $('settingsPrefetchMode'),
  settingsGlossary: $('settingsGlossary'),
  settingsCloudStatePill: $('settingsCloudStatePill'),
  settingsAutoGenerateFull: $('settingsAutoGenerateFull'),
  cloudSyncUrlInput: $('cloudSyncUrlInput'),
  cloudSyncTokenInput: $('cloudSyncTokenInput'),
  generateCloudTokenBtn: $('generateCloudTokenBtn'),
  toggleCloudTokenBtn: $('toggleCloudTokenBtn'),
  testCloudBtn: $('testCloudBtn'),
  cloudTestStatus: $('cloudTestStatus'),
  copyGasScriptBtn: $('copyGasScriptBtn'),
  copySyncLinkBtn: $('copySyncLinkBtn'),
  usageStatsText: $('usageStatsText'),
  resetUsageBtn: $('resetUsageBtn'),

  cloudVaultModal: $('cloudVaultModal'),
  cloudVaultCountBadge: $('cloudVaultCountBadge'),
  closeCloudVaultBtn: $('closeCloudVaultBtn'),
  cloudVaultSearch: $('cloudVaultSearch'),
  refreshCloudVaultBtn: $('refreshCloudVaultBtn'),
  openDriveVaultLink: $('openDriveVaultLink'),
  cloudVaultList: $('cloudVaultList'),
  openCloudSettingsFromVaultBtn: $('openCloudSettingsFromVaultBtn'),
  doneCloudVaultBtn: $('doneCloudVaultBtn'),

  batchExtractModal: $('batchExtractModal'),
  batchExtractSummaryBadge: $('batchExtractSummaryBadge'),
  closeBatchExtractBtn: $('closeBatchExtractBtn'),
  batchCloudWarnBanner: $('batchCloudWarnBanner'),
  batchOpenSettingsBtn: $('batchOpenSettingsBtn'),
  batchDropzone: $('batchDropzone'),
  batchPickFilesBtn: $('batchPickFilesBtn'),
  batchSkipCloudCheckbox: $('batchSkipCloudCheckbox'),
  batchStatusSummary: $('batchStatusSummary'),
  batchJobList: $('batchJobList'),
  batchAddMoreBtn: $('batchAddMoreBtn'),
  batchStopAllBtn: $('batchStopAllBtn'),
  batchClearDoneBtn: $('batchClearDoneBtn'),
  batchOpenCloudVaultBtn: $('batchOpenCloudVaultBtn'),
  closeBatchExtractFooterBtn: $('closeBatchExtractFooterBtn'),

  toast: $('toast'),
};

// ============================================================================
// Utilities
// ============================================================================

let toastTimer = null;
function showToast(message, durationMs = 3400) {
  dom.toast.textContent = message;
  dom.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    dom.toast.classList.add('hidden');
  }, durationMs);
}

function setStatus(kind, text) {
  dom.statusDot.className = `status-dot ${kind}`;
  dom.statusText.textContent = text;
}

function formatTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function currentMonthKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function updateLangBadge(code) {
  if (!code) return;
  state.detectedLang = code;
  const src = LANG_LABEL_MAP[code.slice(0, 2)] || code.toUpperCase();
  dom.detectedLangBadge.textContent = `${src} → 中`;
  dom.detectedLangBadge.classList.remove('hidden');
}

// ============================================================================
// Persistence (Settings, Usage, IndexedDB Cache, Google Drive Cloud Vault)
// ============================================================================

function loadSettings() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEYS.settings) || '{}') || {};
  } catch {
    saved = {};
  }
  state.settings = { ...DEFAULT_SETTINGS, ...saved };
  state.settings.targetLang = normalizeChineseTargetLang(state.settings.targetLang);

  if (!saved.chunkSecMigratedV13) {
    if (Number(saved.chunkSec) === 120 || Number(saved.chunkSec) === 180) {
      state.settings.chunkSec = 45;
    }
    state.settings.chunkSecMigratedV13 = true;
    saveSettingsToStorage();
  }

  // Auto-import Gemini API Key from sibling app `personal-translator-pwa` on same origin
  if (!state.settings.apiKey) {
    try {
      const sibling = JSON.parse(localStorage.getItem(STORAGE_KEYS.translatorPwaSettings) || '{}');
      if (sibling && typeof sibling.apiKey === 'string' && sibling.apiKey.trim()) {
        state.settings.apiKey = sibling.apiKey.trim();
        saveSettingsToStorage();
        setTimeout(() => showToast('✨ 已自動沿用「隨身口譯官」的 Gemini API Key！', 4000), 500);
      }
    } catch {
      // ignore
    }
  }

  applySettingsToUI();
}

function saveSettingsToStorage() {
  try {
    localStorage.setItem(STORAGE_KEYS.settings, JSON.stringify(state.settings));
  } catch {
    // ignore storage quota
  }
}

function applySettingsToUI() {
  dom.quickModelSelect.value = state.settings.model;
  dom.apiKeyBanner.classList.toggle('hidden', Boolean(state.settings.apiKey));

  dom.subtitleDisplay.classList.toggle('hide-orig', !state.settings.showOriginal);
  dom.toggleOrigBtn.classList.toggle('active', state.settings.showOriginal);

  dom.playerStage.classList.toggle('overlay-subtitles', state.settings.overlaySubtitles);
  dom.toggleOverlayBtn.classList.toggle('active', state.settings.overlaySubtitles);
  dom.toggleOverlayBtn.textContent = state.settings.overlaySubtitles ? '位置：畫面內' : '位置：下方';

  FONT_SIZES.forEach((sz) => dom.subtitleDisplay.classList.remove(`size-${sz}`));
  const szName = FONT_SIZES[Math.max(0, Math.min(FONT_SIZES.length - 1, state.settings.fontSizeIndex))];
  dom.subtitleDisplay.classList.add(`size-${szName}`);

  applyTranscriptCollapsedUI();
  applyPlaybackRateUI();
  updateCloudStatusUI();
}

function updateCloudStatusUI() {
  const connected = isCloudConfigured(state.settings);
  if (dom.cloudVaultBtn) {
    dom.cloudVaultBtn.classList.toggle('active-toggle', connected);
  }
  if (dom.cloudVaultBtnLabel) {
    dom.cloudVaultBtnLabel.textContent = connected ? '雲端字幕庫' : '雲端設定';
  }
  if (dom.settingsCloudStatePill) {
    dom.settingsCloudStatePill.textContent = connected ? '已連線 Google Drive' : '未設定';
    dom.settingsCloudStatePill.classList.toggle('connected', connected);
  }
  updateSubtitleSourceBadgeUI();
}

function updateSubtitleSourceBadgeUI() {
  const hasVideo = state.mode === 'local';

  if (dom.generateFullSubBtn) {
    dom.generateFullSubBtn.classList.toggle('hidden', !hasVideo);
    if (
      state.fullSubGenActive &&
      (state.pretransRunning || (state.localLookAheadEngine === 'scout' && state.localAutoGenEnabled))
    ) {
      const doneCnt = state.segments.filter((s) => s.status === 'done').length;
      const totCnt = state.segments.length;
      const pct = totCnt > 0 ? Math.round((doneCnt / totCnt) * 100) : 0;
      dom.generateFullSubBtn.classList.add('running');
      dom.generateFullSubBtn.textContent = totCnt > 0 ? `⚡ 產生中 ${pct}%` : '⚡ 產生完整字幕中...';
    } else if (state.completeSubtitleLock) {
      dom.generateFullSubBtn.classList.remove('running');
      dom.generateFullSubBtn.textContent = '🔄 重新產生字幕';
    } else {
      dom.generateFullSubBtn.classList.remove('running');
      dom.generateFullSubBtn.textContent = '✨ 產生完整字幕';
    }
  }

  if (dom.cloudSyncNowBtn) {
    const showSyncBtn = hasVideo && state.cues.length > 0 && isCloudConfigured(state.settings);
    dom.cloudSyncNowBtn.classList.toggle('hidden', !showSyncBtn);
    if (showSyncBtn) {
      dom.cloudSyncNowBtn.textContent = state.cloudSyncInFlight
        ? '☁️ 上傳中...'
        : state.cloudSyncedCueCount >= state.cues.length && state.cloudSyncedCueCount > 0
          ? '☁️ 雲端已存'
          : '☁️ 存雲端';
    }
  }

  if (!dom.subSourceBadge) return;
  dom.subSourceBadge.classList.remove('working', 'cloud');
  if (!hasVideo || state.subtitleSource === 'none') {
    dom.subSourceBadge.classList.add('hidden');
    return;
  }

  dom.subSourceBadge.classList.remove('hidden');
  if (state.subtitleSource === 'cloud-complete') {
    dom.subSourceBadge.classList.add('cloud');
    dom.subSourceBadge.textContent = '☁️ 雲端自動媒合（$0）';
  } else if (state.subtitleSource === 'local-complete') {
    dom.subSourceBadge.textContent = '✅ 完整字幕就緒';
  } else if (state.subtitleSource === 'ai-generating') {
    dom.subSourceBadge.classList.add('working');
    dom.subSourceBadge.textContent = '⚡ 背景產生字幕中...';
  } else {
    dom.subSourceBadge.classList.add('hidden');
  }
}

let seekHudTimer = null;
function showSeekHud(text) {
  if (!dom.seekHud) return;
  dom.seekHud.textContent = text;
  dom.seekHud.classList.remove('hidden');
  clearTimeout(seekHudTimer);
  seekHudTimer = setTimeout(() => {
    dom.seekHud.classList.add('hidden');
  }, 800);
}

function applyTranscriptCollapsedUI() {
  const collapsed = Boolean(state.settings.transcriptCollapsed);
  dom.workspace.classList.toggle('transcript-collapsed', collapsed);
  if (dom.topTranscriptToggleLabel) {
    dom.topTranscriptToggleLabel.textContent = collapsed ? '◫ 展開時間軸' : '◫ 收合時間軸';
  }
  if (dom.topTranscriptToggleBtn) {
    dom.topTranscriptToggleBtn.classList.toggle('active-toggle', !collapsed);
  }
  if (dom.toggleTranscriptBtn) {
    dom.toggleTranscriptBtn.textContent = collapsed ? '☰ 展開字幕' : '☰ 收合字幕';
  }
}

function toggleTranscriptPanel(forceCollapsed) {
  state.settings.transcriptCollapsed =
    typeof forceCollapsed === 'boolean' ? forceCollapsed : !state.settings.transcriptCollapsed;
  saveSettingsToStorage();
  applyTranscriptCollapsedUI();
}

function applyPlaybackRateUI() {
  const rate = Number(state.settings.playbackRate) || 1;
  if (!dom.speedControlGroup) return;
  dom.speedControlGroup.querySelectorAll('.speed-btn').forEach((btn) => {
    const r = Number(btn.dataset.rate);
    btn.classList.toggle('active', Math.abs(r - rate) < 0.05);
  });
}

function setPlaybackRate(rate, { notify = true } = {}) {
  const validRates = [1, 1.5, 2];
  const chosen = validRates.includes(Number(rate)) ? Number(rate) : 1;
  state.settings.playbackRate = chosen;
  saveSettingsToStorage();
  applyPlaybackRateUI();

  if (state.mode === 'local') {
    try {
      dom.nativeVideo.playbackRate = chosen;
    } catch {
      // ignore
    }
    if (state.lookAheadScout) {
      state.lookAheadScout.setMainPlaybackRate(chosen);
    }
  }

  if (notify) {
    showSeekHud(`⚡ ${chosen.toFixed(1)}x 倍速`);
  }
}

function seekByDelta(deltaSec) {
  if (state.mode !== 'local') return;
  const delta = Number(deltaSec) || 0;
  if (!delta) return;

  const cur = Number(dom.nativeVideo.currentTime) || 0;
  const dur = Number.isFinite(dom.nativeVideo.duration) ? dom.nativeVideo.duration : 0;
  const target = Math.max(0, dur > 0 ? Math.min(dur - 0.1, cur + delta) : cur + delta);
  dom.nativeVideo.currentTime = target;
  if (!state.completeSubtitleLock) {
    if (state.localLookAheadEngine === 'scout') {
      handleLookAheadSeek(target);
    } else {
      prioritizeChunkForTime(target);
    }
  }
  showSeekHud(delta > 0 ? `⏩ +${delta} 秒` : `⏪ ${delta} 秒`);
  syncSubtitleLoop();
}

function loadUsage() {
  const mKey = currentMonthKey();
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEYS.usage) || 'null');
    if (raw && raw.monthKey === mKey) {
      state.usage = {
        monthKey: mKey,
        calls: Number(raw.calls) || 0,
        usd: Number(raw.usd) || 0,
      };
    } else {
      state.usage = { monthKey: mKey, calls: 0, usd: 0 };
    }
  } catch {
    state.usage = { monthKey: mKey, calls: 0, usd: 0 };
  }
  renderUsage();
}

function recordUsage({ model, usage }) {
  const mKey = currentMonthKey();
  if (state.usage.monthKey !== mKey) {
    state.usage = { monthKey: mKey, calls: 0, usd: 0 };
  }
  const cost = calculateUsageCostUsd(model, usage);
  state.usage.calls += 1;
  state.usage.usd += cost;
  try {
    localStorage.setItem(STORAGE_KEYS.usage, JSON.stringify(state.usage));
  } catch {
    // ignore
  }
  renderUsage();
}

function renderUsage() {
  const twd = state.usage.usd * USD_TO_TWD;
  dom.costPillBtn.textContent = `本月 NT$${twd.toFixed(1)}`;
  dom.usageStatsText.textContent = `本月已呼叫 ${state.usage.calls} 次 · 估算花費 $${state.usage.usd.toFixed(4)}（約 NT$${twd.toFixed(1)}）`;
}

function saveSubtitleCache({ complete = null, syncCloud = false, forceCloud = false, cloudSynced = null } = {}) {
  if (!state.cacheKey || state.cues.length === 0) return;
  const doneIndices = state.segments.filter((s) => s.status === 'done').map((s) => s.index);
  const isComplete =
    typeof complete === 'boolean'
      ? complete
      : Boolean(
          state.completeSubtitleLock ||
            (state.segments.length > 0 && state.segments.every((s) => s.status === 'done'))
        );
  const isCloudSynced =
    typeof cloudSynced === 'boolean'
      ? cloudSynced
      : Boolean(
          state.subtitleSource === 'cloud-complete' &&
            state.cloudSyncedCueCount >= state.cues.length &&
            state.cloudSyncedCueCount > 0
        );

  const payload = {
    mediaKey: state.cacheKey,
    fingerprint: state.mediaIdentity?.fingerprint || '',
    fileName: state.mediaIdentity?.fileName || '',
    fileSize: state.mediaIdentity?.fileSize || 0,
    title: dom.videoTitle?.textContent || state.mediaIdentity?.fileName || state.cacheKey,
    targetLang: state.settings.targetLang,
    updatedAt: Date.now(),
    duration: state.duration,
    chunkSec: state.settings.chunkSec,
    detectedLang: state.detectedLang,
    complete: isComplete,
    cloudSynced: isCloudSynced,
    source: state.subtitleSource,
    doneIndices,
    cues: state.cues,
  };

  idbSaveSubtitle(payload).catch(() => {});

  try {
    const serialized = JSON.stringify(payload);
    if (serialized.length < 400_000) {
      localStorage.setItem(STORAGE_KEYS.cachePrefix + state.cacheKey, serialized);
      let idx = [];
      try {
        idx = JSON.parse(localStorage.getItem(STORAGE_KEYS.cacheIndex) || '[]');
        if (!Array.isArray(idx)) idx = [];
      } catch {
        idx = [];
      }
      idx = idx.filter((k) => k !== state.cacheKey);
      idx.unshift(state.cacheKey);
      while (idx.length > 10) {
        const oldest = idx.pop();
        localStorage.removeItem(STORAGE_KEYS.cachePrefix + oldest);
      }
      localStorage.setItem(STORAGE_KEYS.cacheIndex, JSON.stringify(idx));
    }
  } catch {
    // ignore storage full
  }

  updateSubtitleSourceBadgeUI();

  if ((syncCloud || forceCloud) && isCloudConfigured(state.settings)) {
    syncCurrentSubtitlesToCloud({
      complete: isComplete,
      silent: !(forceCloud || isComplete),
    });
  }
}

function loadLegacySubtitleCache(cacheKey) {
  if (!cacheKey) return null;
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.cachePrefix + cacheKey);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function syncCurrentSubtitlesToCloud({ complete = false, silent = true } = {}) {
  if (!isCloudConfigured(state.settings)) {
    if (!silent) showToast('請先在設定中填寫 Google Drive 雲端字幕庫端點與密鑰');
    return false;
  }
  if (!state.cacheKey || state.cues.length === 0) {
    if (!silent) showToast('目前尚無字幕可上傳至雲端');
    return false;
  }

  const isFinalComplete = Boolean(complete || state.completeSubtitleLock);

  // Queue latest upload if another sync is already in flight so 100% completion is NEVER dropped!
  if (state.cloudSyncInFlight) {
    state.pendingCloudSync = {
      complete: Boolean(isFinalComplete || state.pendingCloudSync?.complete),
      silent: Boolean(silent && (state.pendingCloudSync?.silent ?? true)),
    };
    return false;
  }

  const myToken = state.sessionToken;
  const doneIndices = state.segments.filter((s) => s.status === 'done').map((s) => s.index);
  const cueSnapshotLen = state.cues.length;
  state.cloudSyncInFlight = true;
  updateSubtitleSourceBadgeUI();

  try {
    const res = await saveCloudSubtitle(
      state.settings,
      {
        mediaKey: state.cacheKey,
        fingerprint: state.mediaIdentity?.fingerprint || '',
        videoId: '',
        canonicalUrl: '',
        mediaType: 'local',
        title: dom.videoTitle?.textContent || state.mediaIdentity?.fileName || state.cacheKey,
        fileName: state.mediaIdentity?.fileName || '',
        fileSize: state.mediaIdentity?.fileSize || 0,
        duration: state.duration || dom.nativeVideo?.duration || 0,
        targetLang: state.settings.targetLang,
        detectedLang: state.detectedLang,
        cues: state.cues,
        complete: isFinalComplete,
        chunkSec: state.settings.chunkSec,
        doneIndices,
        source: state.subtitleSource || 'ai-full',
      },
      { retries: isFinalComplete ? 2 : 1 }
    );
    if (myToken !== state.sessionToken) return false;
    if (res?.ok) {
      state.cloudSyncedCueCount = cueSnapshotLen;
      if (res.folderUrl) state.cloudFolderUrl = res.folderUrl;
      if (isFinalComplete) {
        state.subtitleSource = 'cloud-complete';
        saveSubtitleCache({ complete: true, syncCloud: false, cloudSynced: true });
        setStatus('ready', `☁️ 完整字幕已自動上傳雲端（${cueSnapshotLen} 句）`);
        if (dom.pretransStatusText) {
          dom.pretransStatusText.textContent =
            '✅ 完整字幕已自動上傳至 Google Drive！下次開啟此檔案將自動媒合套用';
        }
        updateLocalToolbarUI();
        updateSubtitleSourceBadgeUI();
      }
      if (!silent || isFinalComplete) {
        showToast(`☁️ 完整字幕已自動上傳至 Google Drive「影譯字幕雲端庫」（${cueSnapshotLen} 句）！`, 4200);
      }
      return true;
    }
    if (!silent || isFinalComplete) {
      showToast(`⚠️ 完整字幕已存本機，但自動上傳雲端未成功（可點「☁️ 存雲端」重試）`, 4500);
    }
    return false;
  } catch (err) {
    if (myToken === state.sessionToken && (!silent || isFinalComplete)) {
      showToast(`⚠️ 自動上傳雲端失敗：${redactSecrets(err.message || '連線異常')}（可點「☁️ 存雲端」重試）`, 5000);
    }
    return false;
  } finally {
    state.cloudSyncInFlight = false;
    updateSubtitleSourceBadgeUI();

    if (myToken === state.sessionToken && state.pendingCloudSync) {
      const next = state.pendingCloudSync;
      state.pendingCloudSync = null;
      syncCurrentSubtitlesToCloud(next);
    }
  }
}

let pendingAutoUploadRunning = false;

/**
 * Automatically scans locally cached complete subtitles (IndexedDB + legacy localStorage)
 * that haven't been synced to Google Drive yet, and uploads them silently in the background.
 */
async function autoUploadPendingCompleteSubtitlesToCloud() {
  if (pendingAutoUploadRunning || !isCloudConfigured(state.settings)) return;
  pendingAutoUploadRunning = true;

  try {
    const recordsMap = new Map();
    const idbList = await idbGetAllSubtitles().catch(() => []);
    for (const rec of idbList) {
      if (rec && rec.mediaKey) recordsMap.set(rec.mediaKey, rec);
    }

    // Also inspect legacy localStorage cache index if any complete records were only stored there
    try {
      const legacyIdx = JSON.parse(localStorage.getItem(STORAGE_KEYS.cacheIndex) || '[]');
      if (Array.isArray(legacyIdx)) {
        for (const k of legacyIdx) {
          if (!k || recordsMap.has(k)) continue;
          const rec = loadLegacySubtitleCache(k);
          if (rec && rec.mediaKey) recordsMap.set(rec.mediaKey, rec);
        }
      }
    } catch {
      // ignore
    }

    const unsyncedComplete = Array.from(recordsMap.values()).filter(
      (rec) =>
        rec &&
        rec.complete === true &&
        rec.cloudSynced !== true &&
        Array.isArray(rec.cues) &&
        rec.cues.length > 0 &&
        rec.mediaKey
    );

    if (unsyncedComplete.length === 0) return;

    let uploadedCount = 0;
    for (const rec of unsyncedComplete) {
      if (!isCloudConfigured(state.settings)) break;
      if (rec.mediaKey === state.cacheKey && state.cloudSyncInFlight) continue;
      try {
        // Check if cloud already has an equal-or-better complete copy to avoid redundant Drive writes
        const existing = await matchCloudSubtitle(state.settings, {
          mediaKey: rec.mediaKey,
          fingerprint: rec.fingerprint || '',
          fileName: rec.fileName || '',
          fileSize: rec.fileSize || 0,
          targetLang: rec.targetLang || state.settings.targetLang || 'zh-TW',
        }).catch(() => ({ found: false }));

        if (
          existing?.found &&
          existing.complete &&
          Array.isArray(existing.cues) &&
          existing.cues.length >= rec.cues.length
        ) {
          await idbSaveSubtitle({ ...rec, cloudSynced: true, source: 'cloud-complete' });
          if (state.cacheKey === rec.mediaKey) {
            state.cloudSyncedCueCount = Math.max(state.cloudSyncedCueCount, rec.cues.length);
            state.subtitleSource = 'cloud-complete';
            updateSubtitleSourceBadgeUI();
          }
          continue;
        }

        const res = await saveCloudSubtitle(
          state.settings,
          {
            mediaKey: rec.mediaKey,
            fingerprint: rec.fingerprint || '',
            mediaType: 'local',
            title: rec.title || rec.fileName || rec.mediaKey,
            fileName: rec.fileName || '',
            fileSize: Number(rec.fileSize) || 0,
            duration: Number(rec.duration) || 0,
            targetLang: rec.targetLang || state.settings.targetLang || 'zh-TW',
            detectedLang: rec.detectedLang || '',
            cues: rec.cues,
            complete: true,
            chunkSec: Number(rec.chunkSec) || state.settings.chunkSec,
            doneIndices: Array.isArray(rec.doneIndices) ? rec.doneIndices : [],
            source: 'ai-auto-sync',
          },
          { retries: 1 }
        );

        if (res?.ok) {
          uploadedCount += 1;
          if (res.folderUrl) state.cloudFolderUrl = res.folderUrl;
          await idbSaveSubtitle({ ...rec, cloudSynced: true, source: 'cloud-complete' });
          if (state.cacheKey === rec.mediaKey) {
            state.cloudSyncedCueCount = Math.max(state.cloudSyncedCueCount, rec.cues.length);
            state.subtitleSource = 'cloud-complete';
            setStatus('ready', `☁️ 完整字幕已自動上傳雲端（${rec.cues.length} 句）`);
            updateSubtitleSourceBadgeUI();
          }
        }
      } catch {
        // Leave cloudSynced unset so it retries next time
      }
    }

    if (uploadedCount > 0) {
      showToast(`☁️ 已自動將 ${uploadedCount} 份本機完整字幕補上傳至 Google Drive 雲端字幕庫！`, 4800);
    }
  } finally {
    pendingAutoUploadRunning = false;
  }
}

async function lookupBestCachedSubtitle(identity, legacyKey = '') {
  if (!identity) return null;

  const [idbRec, cloudRes] = await Promise.all([
    idbGetSubtitle(identity.mediaKey).catch(() => null),
    isCloudConfigured(state.settings)
      ? matchCloudSubtitle(state.settings, identity).catch(() => ({ found: false }))
      : Promise.resolve({ found: false }),
  ]);

  let localRec = idbRec;
  if (!localRec && legacyKey) {
    localRec = loadLegacySubtitleCache(legacyKey);
  }
  if (!localRec) {
    localRec = loadLegacySubtitleCache(identity.mediaKey);
  }

  const cloudHas = Boolean(cloudRes?.found && Array.isArray(cloudRes.cues) && cloudRes.cues.length > 0);
  const localHas = Boolean(localRec && Array.isArray(localRec.cues) && localRec.cues.length > 0);
  const cloudIsComplete = Boolean(cloudHas && cloudRes.complete);
  const localIsComplete = Boolean(localHas && localRec.complete);

  if (cloudRes?.folderUrl) {
    state.cloudFolderUrl = cloudRes.folderUrl;
  }

  // If local already has a complete subtitle that cloud is missing, incomplete on, or shorter than -> use local AND auto-upload!
  if (localIsComplete && (!cloudIsComplete || localRec.cues.length > cloudRes.cues.length)) {
    return {
      from: 'local',
      complete: true,
      cues: localRec.cues,
      duration: Number(localRec.duration) || 0,
      detectedLang: localRec.detectedLang || '',
      chunkSec: Number(localRec.chunkSec) || 0,
      doneIndices: Array.isArray(localRec.doneIndices) ? localRec.doneIndices : [],
      needsCloudUpload: Boolean(isCloudConfigured(state.settings)),
    };
  }

  if (cloudHas && (!localHas || cloudIsComplete || cloudRes.cues.length >= localRec.cues.length)) {
    return {
      from: 'cloud',
      complete: cloudIsComplete,
      cues: cloudRes.cues,
      duration: Number(cloudRes.meta?.duration) || 0,
      detectedLang: cloudRes.meta?.detectedLang || '',
      chunkSec: Number(cloudRes.chunkSec) || 0,
      doneIndices: cloudRes.doneIndices || [],
      meta: cloudRes.meta || {},
    };
  }

  if (localHas) {
    return {
      from: 'local',
      complete: localIsComplete,
      cues: localRec.cues,
      duration: Number(localRec.duration) || 0,
      detectedLang: localRec.detectedLang || '',
      chunkSec: Number(localRec.chunkSec) || 0,
      doneIndices: Array.isArray(localRec.doneIndices) ? localRec.doneIndices : [],
      needsCloudUpload: Boolean(isCloudConfigured(state.settings) && localIsComplete),
    };
  }

  return null;
}

function haltAllAiPipelines() {
  state.pretransRunId += 1;
  state.pretransPaused = true;
  state.pretransRunning = false;
  state.fullSubGenActive = false;
  abortAllPretransControllers();
  state.lookAheadEpoch += 1;
  stopLocalLookAheadPipeline();
  updatePauseButtonUI();
}

function applyMatchedSubtitles({
  cues,
  source = 'cloud-complete', // 'cloud-complete' | 'local-complete'
  detectedLang = '',
  duration = 0,
  syncToCloud = false,
}) {
  if (!Array.isArray(cues) || cues.length === 0) return;

  haltAllAiPipelines();

  state.completeSubtitleLock = true;
  state.subtitleSource = source;
  state.localAutoGenEnabled = false;
  state.cues = cues.slice().sort((a, b) => a.start - b.start);
  if (duration > 0 && !state.duration) state.duration = duration;
  if (detectedLang) updateLangBadge(detectedLang);

  const maxEnd = Math.max(state.duration || 0, state.cues[state.cues.length - 1]?.end || 0);
  state.lookAheadCoveredRanges = maxEnd > 0 ? [{ start: 0, end: maxEnd }] : [];
  if (state.segments.length > 0) {
    state.segments.forEach((s) => (s.status = 'done'));
    renderSegmentTrack();
  }
  dom.pretransBarWrap.classList.add('hidden');
  dom.pretransPauseBtn.classList.add('hidden');
  dom.retransChunkBtn.classList.add('hidden');

  if (state.mode === 'local') {
    dom.audioBackdropSub.textContent = '✅ 已套用雲端完整字幕（0 延遲精準對嘴・$0 重複花費）';
    updateLocalToolbarUI();
  }

  state.activeCueIndex = -1;
  state.activeSubRenderKey = '';
  renderTranscriptList();
  updateSubtitleSourceBadgeUI();
  syncSubtitleLoop();

  if (source === 'cloud-complete') {
    state.cloudSyncedCueCount = state.cues.length;
    setStatus('ready', `☁️ 雲端自動媒合成功・已自動套用 ${state.cues.length} 句完整字幕（$0）`);
    showToast(`☁️ 雲端自動媒合成功！已套用 ${state.cues.length} 句中文字幕（免重翻）`, 4200);
  } else if (syncToCloud && isCloudConfigured(state.settings)) {
    setStatus('working', `☁️ 已套用本機完整字幕（${state.cues.length} 句），正在自動上傳雲端...`);
    showToast(`⚡ 已套用本機完整字幕（${state.cues.length} 句），自動上傳雲端中...`, 3200);
  } else {
    setStatus('ready', `✅ 已套用本機完整字幕（${state.cues.length} 句・$0）`);
    showToast(`⚡ 已自動套用完整字幕（${state.cues.length} 句）`, 3600);
  }

  if (state.cacheKey) {
    saveSubtitleCache({
      complete: true,
      syncCloud: syncToCloud,
      forceCloud: Boolean(syncToCloud),
      cloudSynced: source === 'cloud-complete',
    });
  }
}

// ============================================================================
// Subtitle Cue Management & Timeline Sync
// ============================================================================

function mergeCuesIntoState(newCues, rangeStart, rangeEnd) {
  if (!Array.isArray(newCues)) return;
  const kept = state.cues.filter((c) => c.start < rangeStart - 0.1 || c.start >= rangeEnd + 0.1);
  const combined = kept.concat(newCues);
  combined.sort((a, b) => a.start - b.start);

  const deduped = [];
  for (const c of combined) {
    const prev = deduped[deduped.length - 1];
    if (
      prev &&
      Math.abs(c.start - prev.start) < 1.4 &&
      (c.translation === prev.translation || (c.original && c.original === prev.original))
    ) {
      continue;
    }
    deduped.push(c);
  }

  state.cues = deduped;
  state.activeSubRenderKey = '';
  if (newCues.length > 0) {
    state.lastTranslatedContext = newCues
      .slice(-2)
      .map((c) => c.translation)
      .join(' ');
  }
  renderTranscriptList();
  saveSubtitleCache();
}

function renderTranscriptList() {
  const query = (dom.transcriptSearch.value || '').trim().toLowerCase();
  const total = state.cues.length;
  dom.cueCountBadge.textContent = `${total} 句`;

  if (total === 0) {
    dom.transcriptList.innerHTML =
      '<div class="transcript-empty">放入影音檔後，已媒合或剛產生的雙語字幕會列在這裡。<br />最新字幕在最上方，點擊任一句即可跳轉到該秒數！</div>';
    return;
  }

  // Always show NEWEST subtitle at the top, OLDEST at the bottom
  const indices = [];
  for (let i = total - 1; i >= 0; i--) indices.push(i);

  const frag = document.createDocumentFragment();
  let shown = 0;

  for (let k = 0; k < indices.length; k++) {
    const i = indices[k];
    const c = state.cues[i];
    if (
      query &&
      !c.translation.toLowerCase().includes(query) &&
      !c.original.toLowerCase().includes(query)
    ) {
      continue;
    }
    shown++;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cue-item' + (i === state.activeCueIndex ? ' active' : '');
    btn.dataset.index = String(i);
    btn.dataset.start = String(c.start);

    const timeEl = document.createElement('span');
    timeEl.className = 'cue-time';
    timeEl.textContent = formatTime(c.start);

    const zhEl = document.createElement('div');
    zhEl.className = 'cue-zh';
    zhEl.textContent = c.translation;

    btn.appendChild(timeEl);
    btn.appendChild(zhEl);

    if (c.original) {
      const origEl = document.createElement('div');
      origEl.className = 'cue-orig';
      origEl.textContent = c.original;
      btn.appendChild(origEl);
    }

    btn.addEventListener('click', () => seekPlayerTo(c.start));
    frag.appendChild(btn);
  }

  dom.transcriptList.innerHTML = '';
  if (shown === 0) {
    dom.transcriptList.innerHTML = '<div class="transcript-empty">找不到符合搜尋關鍵字的字幕</div>';
  } else {
    dom.transcriptList.appendChild(frag);
  }
}

function getCurrentPlayerTime() {
  if (state.mode === 'local') {
    return Number(dom.nativeVideo.currentTime) || 0;
  }
  return 0;
}

function addCoveredRange(start, end) {
  const s = Math.max(0, Number(start) || 0);
  const e = Math.max(s, Number(end) || 0);
  if (e <= s) return;
  const ranges = state.lookAheadCoveredRanges.concat([{ start: s, end: e }]);
  ranges.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const r of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end + 1.5) {
      prev.end = Math.max(prev.end, r.end);
    } else {
      merged.push({ start: r.start, end: r.end });
    }
  }
  state.lookAheadCoveredRanges = merged;
}

function isTimeCoveredByLookAhead(sec) {
  const t = Math.max(0, Number(sec) || 0);
  for (const r of state.lookAheadCoveredRanges) {
    if (t >= r.start - 0.5 && t <= r.end + 0.5) return true;
  }
  return false;
}

function getCoveredContiguousUntil(fromSec) {
  const t = Math.max(0, Number(fromSec) || 0);
  for (const r of state.lookAheadCoveredRanges) {
    if (t >= r.start - 1.0 && t <= r.end + 0.5) {
      return r.end;
    }
  }
  return t;
}

function updateLocalBufferBadge() {
  if (!dom.localBufferBadge) return;
  if (state.mode !== 'local') {
    dom.localBufferBadge.classList.add('hidden');
    return;
  }
  if (state.completeSubtitleLock) {
    dom.localBufferBadge.classList.remove('hidden', 'buffering');
    dom.localBufferBadge.textContent = `✅ 完整字幕就緒（${state.cues.length} 句・$0）`;
    return;
  }
  if (!state.settings.apiKey) {
    dom.localBufferBadge.classList.remove('hidden');
    dom.localBufferBadge.classList.add('buffering');
    dom.localBufferBadge.textContent = '🔑 請先設定 Gemini API Key';
    return;
  }
  if (!state.localAutoGenEnabled) {
    dom.localBufferBadge.classList.remove('hidden', 'buffering');
    dom.localBufferBadge.textContent = state.cues.length > 0
      ? `⏸ 已暫停產生（已有 ${state.cues.length} 句）`
      : '⏸ 已暫停背景產生';
    return;
  }
  const nowSec = getCurrentPlayerTime();
  let coveredUntil = nowSec;
  if (state.localLookAheadEngine === 'scout') {
    coveredUntil = getCoveredContiguousUntil(nowSec);
  } else if (state.segments.length > 0) {
    const curSeg = getSegmentAtTime(nowSec);
    if (curSeg && curSeg.status === 'done') {
      coveredUntil = curSeg.end;
      for (let i = curSeg.index + 1; i < state.segments.length; i++) {
        if (state.segments[i].status === 'done') coveredUntil = state.segments[i].end;
        else break;
      }
    }
  }

  const lead = Math.max(0, Math.round(coveredUntil - nowSec));
  dom.localBufferBadge.classList.remove('hidden');
  if (lead >= 3) {
    dom.localBufferBadge.classList.remove('buffering');
    dom.localBufferBadge.textContent = `✅ 已同步至 ${formatTime(coveredUntil)}（領先 +${lead}s）`;
  } else {
    dom.localBufferBadge.classList.add('buffering');
    const scoutHint =
      state.localLookAheadEngine === 'scout' && state.lookAheadScoutSec > nowSec + 1
        ? `（進度 ${formatTime(state.lookAheadScoutSec)}）`
        : '';
    dom.localBufferBadge.textContent = `⏳ 背景產生字幕中${scoutHint}...`;
  }
}

function seekPlayerTo(seconds) {
  if (state.mode !== 'local') return;
  const target = Math.max(0, Number(seconds) || 0);
  dom.nativeVideo.currentTime = target;
  dom.nativeVideo.play().catch(() => {});
  if (!state.completeSubtitleLock) {
    if (state.localLookAheadEngine === 'scout') {
      handleLookAheadSeek(target);
    } else {
      prioritizeChunkForTime(target);
    }
  }
}

function findCueIndexAtTime(t) {
  const cues = state.cues;
  if (cues.length === 0) return -1;
  let lo = 0;
  let hi = cues.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= t) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate !== -1 && t <= cues[candidate].end + 0.35) {
    return candidate;
  }
  return -1;
}

function syncSubtitleLoop() {
  if (state.mode !== 'local') return;

  const nowSec = getCurrentPlayerTime();
  const adjusted = nowSec + state.subtitleOffsetSec;
  const idx = findCueIndexAtTime(adjusted);
  const isLocalScout = state.localLookAheadEngine === 'scout' && !state.completeSubtitleLock;

  if (isLocalScout && state.lookAheadScout) {
    state.lookAheadScout.updateMainTime(nowSec);
  }
  updateLocalBufferBadge();

  let renderKey = '';
  let nextZh = null;
  let nextOrig = null;
  let nextInterim = false;

  if (idx !== -1) {
    const cue = state.cues[idx];
    renderKey = `cue:${idx}:${cue.start}:${cue.translation}`;
    nextZh = cue.translation;
    nextOrig = cue.original;
    nextInterim = false;
  } else if (state.completeSubtitleLock) {
    renderKey = 'complete:gap';
    nextZh = '';
    nextOrig = '';
    nextInterim = false;
  } else if (isLocalScout) {
    if (isTimeCoveredByLookAhead(adjusted)) {
      renderKey = 'scout:covered';
      nextZh = '';
      nextOrig = '';
      nextInterim = false;
    } else if (state.localAutoGenEnabled) {
      const bucket = Math.floor(nowSec / 3);
      renderKey = `scout:buffering:${bucket}`;
      nextZh = `⏳ 背景正在掃描翻譯 ${formatTime(nowSec)} 附近語音，數秒後即 0 延遲同步...`;
      nextOrig = '（完成後將自動存雲端，下次開啟秒速媒合套用）';
      nextInterim = true;
    } else {
      renderKey = 'scout:paused';
      nextZh = '';
      nextOrig = '';
      nextInterim = false;
    }
  } else {
    const curSeg = getSegmentAtTime(nowSec);
    if (curSeg && curSeg.status === 'active') {
      renderKey = `seg:active:${curSeg.index}`;
      nextZh = `⏳ AI 正在翻譯此段語音（${formatTime(curSeg.start)}–${formatTime(curSeg.end)}）...`;
      nextOrig = '完成後字幕將自動同步顯示並存至 Google Drive';
      nextInterim = true;
    } else if (curSeg && curSeg.status === 'done') {
      renderKey = 'seg:done';
      nextZh = '';
      nextOrig = '';
      nextInterim = false;
    } else if (curSeg && curSeg.status === 'pending' && !state.pretransPaused && state.settings.apiKey) {
      renderKey = `seg:pending:${curSeg.index}`;
      nextZh = `⏳ 正在排程翻譯此段語音（${formatTime(curSeg.start)}–${formatTime(curSeg.end)}）...`;
      nextOrig = '完成後字幕將自動同步顯示';
      nextInterim = true;
    }
  }

  if (renderKey && renderKey !== state.activeSubRenderKey) {
    state.activeSubRenderKey = renderKey;
    dom.subZh.classList.toggle('interim', nextInterim);
    dom.subZh.textContent = nextZh;
    dom.subOrig.textContent = nextOrig;
  }

  if (idx !== state.activeCueIndex) {
    state.activeCueIndex = idx;
    const prevEl = dom.transcriptList.querySelector('.cue-item.active');
    if (prevEl) prevEl.classList.remove('active');
    if (idx !== -1) {
      const nextEl = dom.transcriptList.querySelector(`.cue-item[data-index="${idx}"]`);
      if (nextEl) {
        nextEl.classList.add('active');
        nextEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }
  }

  if (!state.completeSubtitleLock && !state.pretransPaused && !state.pretransRunning && state.segments.length > 0) {
    const nextIdx = pickNextSegmentToTranslate(nowSec);
    if (nextIdx !== -1) {
      runPreTranslationLoop(state.sessionToken);
    }
  }
}

// ============================================================================
// Progressive Background Subtitle Generator Scheduler (3-Worker Parallel)
// ============================================================================

function initSegments(durationSec, cachedDoneIndices = [], statusMap = null) {
  const chunkSec = Number(state.settings.chunkSec) || 45;
  const firstChunkSec = Math.min(25, chunkSec);
  const effectiveDur = durationSec > 0 ? durationSec : firstChunkSec + chunkSec * 5;
  const doneSet = new Set(cachedDoneIndices);

  state.segments = [];
  let cursor = 0;
  let i = 0;
  while (cursor < effectiveDur) {
    const step = i === 0 ? firstChunkSec : chunkSec;
    const start = cursor;
    const end = durationSec > 0 ? Math.min(durationSec, start + step) : start + step;
    const preserved = statusMap ? statusMap.get(i) : null;
    state.segments.push({
      index: i,
      start,
      end,
      status: preserved || (doneSet.has(i) ? 'done' : 'pending'),
    });
    cursor = end;
    i++;
    if (end <= start) break;
  }
  renderSegmentTrack();
}

function getSegmentAtTime(sec) {
  if (state.segments.length === 0) return null;
  const t = Math.max(0, Number(sec) || 0);
  for (let i = 0; i < state.segments.length; i++) {
    const s = state.segments[i];
    if (t >= s.start && t < s.end) return s;
  }
  return state.segments[state.segments.length - 1] || null;
}

function renderSegmentTrack() {
  if (state.segments.length === 0) {
    dom.pretransBarWrap.classList.add('hidden');
    return;
  }
  dom.pretransBarWrap.classList.remove('hidden');

  const doneCount = state.segments.filter((s) => s.status === 'done').length;
  dom.pretransCountText.textContent = `${doneCount}/${state.segments.length} 段`;

  const frag = document.createDocumentFragment();
  for (const seg of state.segments) {
    const pill = document.createElement('div');
    pill.className = `seg-pill ${seg.status}`;
    const label =
      seg.status === 'done'
        ? '已完成'
        : seg.status === 'active'
          ? '翻譯中'
          : seg.status === 'error'
            ? '失敗（點擊重試）'
            : '待翻譯';
    pill.title = `${formatTime(seg.start)}–${formatTime(seg.end)}：${label}`;
    pill.addEventListener('click', () => {
      if (seg.status === 'error') {
        seg.status = 'pending';
      }
      seekPlayerTo(seg.start);
      prioritizeChunkForTime(seg.start);
    });
    frag.appendChild(pill);
  }
  dom.segmentTrack.innerHTML = '';
  dom.segmentTrack.appendChild(frag);
}

function pickNextSegmentToTranslate(playheadSec) {
  if (state.segments.length === 0 || state.completeSubtitleLock) return -1;
  const curSeg = getSegmentAtTime(playheadSec);
  const curIdx = curSeg ? curSeg.index : 0;
  const mode =
    state.fullSubGenActive || state.settings.autoGenerateFullSub
      ? 'full'
      : state.settings.prefetchMode || 'full';

  if (state.segments[curIdx] && state.segments[curIdx].status === 'pending') {
    return curIdx;
  }
  if (mode === 'manual') {
    return -1;
  }

  const maxAhead = mode === 'full' ? state.segments.length : curIdx + 5;
  for (let i = curIdx + 1; i < Math.min(state.segments.length, maxAhead); i++) {
    if (state.segments[i].status === 'pending') return i;
  }
  if (mode === 'full') {
    for (let i = 0; i < curIdx; i++) {
      if (state.segments[i].status === 'pending') return i;
    }
  }
  return -1;
}

function abortAllPretransControllers() {
  for (const ctrl of state.pretransAborts) {
    try {
      ctrl.abort();
    } catch {
      // ignore
    }
  }
  state.pretransAborts.clear();
}

function prioritizeChunkForTime(sec) {
  if (state.completeSubtitleLock || state.pretransPaused || !state.settings.apiKey) return;
  const seg = getSegmentAtTime(sec);
  if (seg && seg.status === 'pending' && !state.pretransRunning) {
    runPreTranslationLoop(state.sessionToken);
  }
}

async function runPreTranslationLoop(token) {
  if (state.pretransRunning || state.completeSubtitleLock) return;
  if (!state.settings.apiKey) {
    dom.pretransStatusText.textContent = '請先設定 Gemini API Key 以自動產生中文字幕';
    setStatus('error', '請先設定 Gemini API Key 以開始產生字幕');
    if (state.cues.length === 0) {
      dom.subZh.classList.remove('interim');
      dom.subZh.textContent = '請點右上角 ⚙️ 貼上 Gemini API Key 以自動產生中文字幕並存雲端';
      dom.subOrig.textContent = '（若已在「隨身口譯官」設定過金鑰，會自動沿用）';
    }
    dom.apiKeyBanner.classList.remove('hidden');
    return;
  }

  state.pretransRunning = true;
  if (state.settings.autoGenerateFullSub || state.settings.prefetchMode === 'full') {
    state.fullSubGenActive = true;
    state.subtitleSource = 'ai-generating';
  }
  const myRunId = ++state.pretransRunId;
  dom.pretransPauseBtn.classList.remove('hidden');
  dom.retransChunkBtn.classList.remove('hidden');
  updateSubtitleSourceBadgeUI();

  const updateActiveProgressText = () => {
    const activeSegs = state.segments.filter((s) => s.status === 'active');
    const doneCount = state.segments.filter((s) => s.status === 'done').length;
    const totalCount = state.segments.length;
    const pct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;
    if (activeSegs.length > 0) {
      const labels = activeSegs.map((s) => `#${s.index + 1} (${formatTime(s.start)}–${formatTime(s.end)})`).join('、');
      const prefix = state.fullSubGenActive
        ? `✨ 背景產生完整字幕（${pct}%・${doneCount}/${totalCount}段）：`
        : '⚡ 並發預譯中：';
      dom.pretransStatusText.textContent = `${prefix}${labels}...`;
      setStatus('working', `${prefix}${labels}`);
    }
    updateSubtitleSourceBadgeUI();
  };

  let stopReasonFatal = false;

  const worker = async () => {
    while (
      token === state.sessionToken &&
      myRunId === state.pretransRunId &&
      !state.pretransPaused &&
      !state.completeSubtitleLock &&
      !stopReasonFatal
    ) {
      const playhead = getCurrentPlayerTime();
      const nextIdx = pickNextSegmentToTranslate(playhead);
      if (nextIdx === -1) break;

      const seg = state.segments[nextIdx];
      seg.status = 'active';
      renderSegmentTrack();
      updateActiveProgressText();

      const controller = new AbortController();
      state.pretransAborts.add(controller);

      try {
        const overlapEnd = state.duration > 0 ? Math.min(state.duration, seg.end + 2) : seg.end + 2;
        let result;

        if (state.mp4Extractor) {
          const wavBase64 = await state.mp4Extractor.extractWavBase64(seg.start, overlapEnd);
          if (wavBase64 === null) {
            result = { endOfVideo: true, cues: [] };
          } else if (wavBase64 === '') {
            result = { endOfVideo: false, detectedLanguage: '', cues: [] };
          } else {
            result = await translateAudioSegmentWithTimestamps({
              apiKey: state.settings.apiKey,
              model: state.settings.model,
              audioBase64: wavBase64,
              mimeType: 'audio/wav',
              startSec: seg.start,
              endSec: overlapEnd,
              targetLang: state.settings.targetLang,
              glossary: state.settings.glossary,
              previousContext: state.lastTranslatedContext,
              signal: controller.signal,
            });
          }
        } else if (state.decodedLocalAudio) {
          const wavBase64 = sliceLocalAudioToWavBase64(state.decodedLocalAudio, seg.start, overlapEnd);
          if (wavBase64 === null) {
            result = { endOfVideo: true, cues: [] };
          } else if (wavBase64 === '') {
            result = { endOfVideo: false, detectedLanguage: '', cues: [] };
          } else {
            result = await translateAudioSegmentWithTimestamps({
              apiKey: state.settings.apiKey,
              model: state.settings.model,
              audioBase64: wavBase64,
              mimeType: 'audio/wav',
              startSec: seg.start,
              endSec: overlapEnd,
              targetLang: state.settings.targetLang,
              glossary: state.settings.glossary,
              previousContext: state.lastTranslatedContext,
              signal: controller.signal,
            });
          }
        } else {
          seg.status = 'pending';
          break;
        }

        if (token !== state.sessionToken || myRunId !== state.pretransRunId || state.completeSubtitleLock) break;

        if (result.endOfVideo) {
          state.segments = state.segments.slice(0, nextIdx);
          renderSegmentTrack();
          break;
        }

        if (result.detectedLanguage) {
          updateLangBadge(result.detectedLanguage);
        }

        if (state.segments[nextIdx]) {
          state.segments[nextIdx].status = 'done';
        }
        mergeCuesIntoState(result.cues, seg.start, seg.end);
        addCoveredRange(seg.start, seg.end);
        renderSegmentTrack();
        updateLocalBufferBadge();
        updateSubtitleSourceBadgeUI();

        // Periodic checkpoint to Google Drive every 4 completed segments
        state.segsSinceCloudSync += 1;
        if (state.segsSinceCloudSync >= 4 && isCloudConfigured(state.settings)) {
          state.segsSinceCloudSync = 0;
          syncCurrentSubtitlesToCloud({ complete: false, silent: true });
        }

        state.activeCueIndex = -1;
        state.activeSubRenderKey = '';
        syncSubtitleLoop();
      } catch (err) {
        if (err.name === 'AbortError' || token !== state.sessionToken || myRunId !== state.pretransRunId) {
          if (myRunId === state.pretransRunId && state.segments[nextIdx] && state.segments[nextIdx].status === 'active') {
            state.segments[nextIdx].status = 'pending';
          }
          if (myRunId === state.pretransRunId) renderSegmentTrack();
          break;
        }
        if (state.segments[nextIdx]) {
          state.segments[nextIdx].status = 'error';
        }
        renderSegmentTrack();
        const msg = redactSecrets(err.message || '翻譯失敗');
        dom.pretransStatusText.textContent = `⚠️ 第 ${nextIdx + 1} 段翻譯失敗：${msg}`;
        setStatus('error', '部分段落翻譯失敗，點擊紅色段落可重試');
        showToast(`第 ${nextIdx + 1} 段翻譯失敗：${msg}`, 5000);

        if (err.status === 401 || err.status === 403 || err.status === 429) {
          stopReasonFatal = true;
          state.pretransPaused = true;
          abortAllPretransControllers();
          updatePauseButtonUI();
          break;
        }
      } finally {
        state.pretransAborts.delete(controller);
      }
    }
  };

  try {
    const isFull = state.fullSubGenActive || state.settings.autoGenerateFullSub || state.settings.prefetchMode === 'full';
    const workerCount = !isFull && state.settings.prefetchMode === 'manual' ? 1 : MAX_PRETRANS_CONCURRENCY;
    const workers = [];
    for (let w = 0; w < workerCount; w++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    if (
      token === state.sessionToken &&
      myRunId === state.pretransRunId &&
      !state.pretransPaused &&
      !state.completeSubtitleLock &&
      !stopReasonFatal
    ) {
      const allDone = state.segments.length > 0 && state.segments.every((s) => s.status === 'done');
      if (allDone) {
        state.fullSubGenActive = false;
        state.completeSubtitleLock = true;
        const hasCloud = isCloudConfigured(state.settings);
        state.subtitleSource = 'local-complete';
        dom.pretransStatusText.textContent = hasCloud
          ? '☁️ 完整字幕產生完成，正在自動上傳至 Google Drive 雲端字幕庫...'
          : '✅ 全片完整字幕產生完成！設定 Google Drive 可自動同步雲端並跨裝置媒合';
        setStatus(
          hasCloud ? 'working' : 'ready',
          hasCloud
            ? `☁️ 完整字幕完成（${state.cues.length} 句），正在自動上傳雲端...`
            : `✅ 完整字幕已就緒（共 ${state.cues.length} 句・已存本機）`
        );
        saveSubtitleCache({ complete: true, syncCloud: hasCloud, forceCloud: hasCloud, cloudSynced: false });
        if (!hasCloud) {
          showToast(`🎉 完整中文字幕產生完成（${state.cues.length} 句），之後開啟本檔案將直接套用！`, 4500);
        }
      } else if (state.segments.length > 0) {
        const doneCount = state.segments.filter((s) => s.status === 'done').length;
        dom.pretransStatusText.textContent = '✅ 目前區段已預譯完成（繼續播放將自動往後翻譯）';
        setStatus('ready', `已預譯 ${doneCount}/${state.segments.length} 段（0 延遲同步中）`);
      }
      updateLocalToolbarUI();
      updateSubtitleSourceBadgeUI();
    }
  } finally {
    if (myRunId === state.pretransRunId) {
      state.pretransRunning = false;
      updateSubtitleSourceBadgeUI();
    }
  }
}

function updatePauseButtonUI() {
  dom.pretransPauseBtn.textContent = state.pretransPaused ? '▶ 繼續' : '⏸ 暫停';
  dom.pretransPauseBtn.classList.toggle('active', state.pretransPaused);
}

// ============================================================================
// Local Video/Audio File Loader & Engines
// ============================================================================

function resetCurrentSession() {
  state.sessionToken += 1;
  state.pretransRunId += 1;
  abortAllPretransControllers();
  state.pretransRunning = false;
  state.pretransPaused = false;
  state.pendingCloudSync = null;
  stopLocalLookAheadPipeline();

  if (state.localObjectUrl) {
    if (state.localObjectUrl.startsWith('blob:')) {
      URL.revokeObjectURL(state.localObjectUrl);
    }
    state.localObjectUrl = '';
  }
  if (state.mp4Extractor) {
    try {
      state.mp4Extractor.close();
    } catch {
      // ignore
    }
    state.mp4Extractor = null;
  }

  state.localFile = null;
  state.localIsAudioOnly = false;
  state.decodedLocalAudio = null;
  state.localLookAheadEngine = 'none';
  state.lookAheadCoveredRanges = [];
  state.lookAheadScoutSec = 0;
  state.lookAheadLeadPaused = false;
  state.mediaIdentity = null;
  state.subtitleSource = 'none';
  state.completeSubtitleLock = false;
  state.fullSubGenActive = false;
  state.cloudSyncedCueCount = 0;
  state.cloudSyncInFlight = false;
  state.scoutSlicesSinceCloudSync = 0;
  state.segsSinceCloudSync = 0;

  dom.nativeVideo.pause();
  dom.nativeVideo.removeAttribute('src');
  dom.nativeVideo.load();
  dom.nativeVideo.classList.remove('audio-only');

  dom.emptyStage.classList.add('hidden');
  dom.audioFileBackdrop.classList.add('hidden');
  dom.audioDisc.classList.remove('playing');
  dom.nativeVideo.classList.add('hidden');
  dom.localMediaToolbar.classList.add('hidden');
  dom.localBufferBadge.classList.add('hidden');
  dom.pretransBarWrap.classList.add('hidden');
  dom.pretransPauseBtn.classList.add('hidden');
  dom.retransChunkBtn.classList.add('hidden');
  dom.detectedLangBadge.classList.add('hidden');

  state.cues = [];
  state.segments = [];
  state.activeCueIndex = -1;
  state.activeSubRenderKey = '';
  state.lookAheadEpoch += 1;
  state.duration = 0;
  state.cacheKey = '';
  state.detectedLang = '';
  state.lastTranslatedContext = '';
  renderTranscriptList();
  updateSubtitleSourceBadgeUI();
}

function isAudioOnlyFilename(file) {
  if (!file) return false;
  if (file.type && file.type.startsWith('audio/')) return true;
  return /\.(mp3|m4a|wav|flac|ogg|aac|opus|wma)$/i.test(file.name || '');
}

function updateLocalAudioStageUI(isAudioOnly) {
  state.localIsAudioOnly = Boolean(isAudioOnly);
  dom.audioFileBackdrop.classList.toggle('hidden', !state.localIsAudioOnly);
  dom.nativeVideo.classList.toggle('audio-only', state.localIsAudioOnly);
  dom.platformBadge.textContent = state.localIsAudioOnly ? '本機音訊檔' : '本機影片檔';
}

function updateLocalToolbarUI() {
  if (state.mode !== 'local') return;
  dom.localRealtimeToggleBtn.classList.toggle('active', state.localAutoGenEnabled);
  dom.localRealtimeToggleBtn.textContent = state.localAutoGenEnabled ? '⏸ 暫停產生' : '▶ 繼續產生';

  if (state.completeSubtitleLock) {
    // Reclaim vertical viewport space for YouTube-style video scaling when subtitles are already ready
    dom.localMediaToolbar.classList.add('hidden');
    dom.localLiveDot.classList.add('paused');
    dom.localModeLabel.textContent =
      state.subtitleSource === 'cloud-complete'
        ? '☁️ 已自動套用雲端完整字幕（0 延遲・$0 費用）'
        : '✅ 完整字幕已就緒（0 延遲・$0 費用）';
    dom.localRealtimeToggleBtn.classList.add('hidden');
  } else {
    dom.localMediaToolbar.classList.remove('hidden');
    dom.localRealtimeToggleBtn.classList.remove('hidden');
    if (!state.localAutoGenEnabled || state.pretransPaused) {
      dom.localLiveDot.classList.add('paused');
      dom.localModeLabel.textContent = '背景產生字幕已暫停（已譯段落仍 0 延遲同步）';
    } else if (state.localLookAheadEngine === 'mp4') {
      dom.localLiveDot.classList.remove('paused');
      dom.localModeLabel.textContent = '⚡ MP4 零記憶體抽音・背景產生完整字幕中（完成自動存雲端）';
    } else if (state.localLookAheadEngine === 'memory') {
      dom.localLiveDot.classList.remove('paused');
      dom.localModeLabel.textContent = '🚀 並發音軌引擎・背景產生完整字幕中（完成自動存雲端）';
    } else if (state.localLookAheadEngine === 'scout') {
      dom.localLiveDot.classList.remove('paused');
      dom.localModeLabel.textContent = '🚀 隱藏分身全片掃描產生完整字幕中（完成自動存雲端）';
    } else {
      dom.localLiveDot.classList.add('paused');
      dom.localModeLabel.textContent = '背景字幕引擎就緒（0 延遲同步）';
    }
  }
  updateLocalBufferBadge();
}

function stopLocalLookAheadPipeline() {
  state.lookAheadQueue = [];
  if (state.lookAheadScout) {
    state.lookAheadScout.stop();
    state.lookAheadScout = null;
  }
  state.lookAheadScoutSec = 0;
  state.lookAheadLeadPaused = false;
  if (state.localLookAheadEngine === 'scout') {
    state.localLookAheadEngine = 'none';
  }
}

function handleLookAheadSeek(targetSec) {
  if (state.mode !== 'local' || state.localLookAheadEngine !== 'scout') return;
  if (!state.lookAheadScout || !state.localAutoGenEnabled) return;
  const t = Math.max(0, Number(targetSec) || 0);
  if (!isTimeCoveredByLookAhead(t)) {
    state.lookAheadEpoch += 1;
    state.lookAheadQueue = [];
    state.lookAheadScout.jumpTo(t).catch(() => {});
    updateLocalBufferBadge();
  }
}

async function startLocalScoutPipeline(startSec = null, { fullScan = null } = {}) {
  if (state.mode !== 'local' || !state.localObjectUrl || state.completeSubtitleLock) return;
  if (!state.settings.apiKey) {
    dom.apiKeyBanner.classList.remove('hidden');
    return;
  }

  stopLocalLookAheadPipeline();
  abortAllPretransControllers();
  state.pretransRunning = false;
  state.localLookAheadEngine = 'scout';
  const wantFullScan =
    typeof fullScan === 'boolean' ? fullScan : Boolean(state.settings.autoGenerateFullSub || state.fullSubGenActive);
  state.fullSubGenActive = wantFullScan;
  state.subtitleSource = 'ai-generating';
  dom.pretransBarWrap.classList.add('hidden');
  dom.pretransPauseBtn.classList.add('hidden');
  dom.retransChunkBtn.classList.add('hidden');
  updateSubtitleSourceBadgeUI();

  const curTime = typeof startSec === 'number' ? startSec : Number(dom.nativeVideo.currentTime) || 0;
  const startPoint = Math.max(curTime, getCoveredContiguousUntil(curTime));
  const myToken = state.sessionToken;

  const scout = new LocalLookAheadScout({
    firstSliceMediaSec: 9,
    sliceMediaSec: 16,
    overlapMediaSec: 1.2,
    maxLeadSec: 50,
    resumeLeadSec: 32,
    fullScan: wantFullScan,
    onProgress: (info) => {
      if (myToken !== state.sessionToken) return;
      state.lookAheadScoutSec = info.scoutSec;
      state.lookAheadLeadPaused = info.leadPaused;
      updateLocalToolbarUI();
    },
    onSlice: (slice) => {
      if (myToken !== state.sessionToken || state.mode !== 'local' || state.completeSubtitleLock) return;
      if (slice.isSilent) {
        addCoveredRange(slice.mediaStartSec, slice.mediaEndSec);
        updateLocalBufferBadge();
        return;
      }
      if (state.lookAheadQueue.length >= 8) {
        state.lookAheadQueue.shift();
      }
      state.lookAheadQueue.push(slice);
      drainLookAheadQueue(myToken);
    },
    onComplete: () => {
      if (myToken !== state.sessionToken || state.mode !== 'local' || !state.fullSubGenActive) return;
      const finalizeWhenDrained = () => {
        if (myToken !== state.sessionToken || state.mode !== 'local') return;
        if (state.lookAheadInFlight > 0 || state.lookAheadQueue.length > 0) {
          setTimeout(finalizeWhenDrained, 600);
          return;
        }
        state.fullSubGenActive = false;
        state.completeSubtitleLock = true;
        const hasCloud = isCloudConfigured(state.settings);
        state.subtitleSource = 'local-complete';
        stopLocalLookAheadPipeline();
        saveSubtitleCache({ complete: true, syncCloud: hasCloud, forceCloud: hasCloud, cloudSynced: false });
        updateLocalToolbarUI();
        updateSubtitleSourceBadgeUI();
        setStatus(
          hasCloud ? 'working' : 'ready',
          hasCloud
            ? `☁️ 全片完整字幕完成（${state.cues.length} 句），正在自動上傳雲端...`
            : `✅ 全片完整字幕產生完成（${state.cues.length} 句・已存本機）`
        );
        if (!hasCloud) {
          showToast(`🎉 全片字幕掃描完成（${state.cues.length} 句），之後開啟將自動套用！`, 5000);
        }
      };
      setTimeout(finalizeWhenDrained, 500);
    },
  });

  state.lookAheadScout = scout;
  updateLocalToolbarUI();
  setStatus('working', '🚀 背景掃描產生完整字幕中（0 延遲對嘴同步）...');

  try {
    await scout.start(state.localObjectUrl, startPoint, {
      mainRate: Number(state.settings.playbackRate) || 1,
    });
    if (myToken !== state.sessionToken) {
      scout.stop();
      return;
    }
    if (!state.localAutoGenEnabled) {
      scout.setUserPaused(true);
    }
    setStatus('ready', '🚀 背景產生完整字幕進行中（不限檔案大小・0 延遲對嘴）');
    updateLocalToolbarUI();
  } catch (err) {
    if (myToken !== state.sessionToken) return;
    setStatus('error', `背景掃描啟動失敗：${err.message}`);
    showToast(`無法啟動背景掃描（${err.message}），建議使用標準 MP4 / M4A / MP3 檔案`, 5500);
  }
}

async function drainLookAheadQueue(token) {
  if (
    token !== state.sessionToken ||
    state.mode !== 'local' ||
    state.localLookAheadEngine !== 'scout' ||
    !state.localAutoGenEnabled
  ) {
    return;
  }
  if (state.lookAheadInFlight >= MAX_PRETRANS_CONCURRENCY || state.lookAheadQueue.length === 0) return;

  const slice = state.lookAheadQueue.shift();
  const myEpoch = state.lookAheadEpoch;
  state.lookAheadInFlight += 1;

  try {
    const res = await translateAudioSegmentWithTimestamps({
      apiKey: state.settings.apiKey,
      model: state.settings.model,
      audioBase64: slice.base64,
      mimeType: slice.mimeType,
      startSec: slice.mediaStartSec,
      endSec: slice.mediaEndSec,
      audioDurationSec: slice.wavDurationSec,
      targetLang: state.settings.targetLang,
      glossary: state.settings.glossary,
      previousContext: state.lastTranslatedContext,
    });
    if (token !== state.sessionToken || myEpoch !== state.lookAheadEpoch || state.mode !== 'local' || state.completeSubtitleLock) {
      return;
    }
    if (res.detectedLanguage) updateLangBadge(res.detectedLanguage);
    mergeCuesIntoState(res.cues, slice.mediaStartSec, slice.mediaEndSec);
    addCoveredRange(slice.mediaStartSec, slice.mediaEndSec);
    state.activeCueIndex = -1;
    state.activeSubRenderKey = '';
    syncSubtitleLoop();
    updateLocalBufferBadge();

    state.scoutSlicesSinceCloudSync += 1;
    if (state.scoutSlicesSinceCloudSync >= 4 && isCloudConfigured(state.settings)) {
      state.scoutSlicesSinceCloudSync = 0;
      syncCurrentSubtitlesToCloud({ complete: false, silent: true });
    }
  } catch (err) {
    if (token === state.sessionToken && state.mode === 'local') {
      const msg = redactSecrets(err.message || '翻譯失敗');
      setStatus('error', `背景翻譯錯誤：${msg}`);
      if (err.status === 401 || err.status === 403 || err.status === 429) {
        state.localAutoGenEnabled = false;
        state.lookAheadScout?.setUserPaused(true);
        showToast(`API 錯誤已暫停背景翻譯：${msg}`, 5000);
        updateLocalToolbarUI();
      }
    }
  } finally {
    state.lookAheadInFlight -= 1;
    drainLookAheadQueue(token);
  }
}

async function startLocalLookAheadPipeline({ cachedDoneIndices = [] } = {}) {
  if (state.mode !== 'local' || !state.localFile || state.completeSubtitleLock) return;
  if (!state.settings.apiKey) {
    state.localAutoGenEnabled = false;
    setStatus('error', '檔案已載入・請先設定 Gemini API Key 以產生字幕並存雲端');
    dom.subZh.classList.remove('interim');
    dom.subZh.textContent = '影音檔已載入！點右上角 ⚙️ 設定 Gemini API Key 即可自動產生字幕並存至雲端';
    dom.subOrig.textContent = '';
    if (dom.audioBackdropSub) {
      dom.audioBackdropSub.textContent = '🔑 請先點右上角 ⚙️ 設定 Gemini API Key 以開始自動產生字幕';
    }
    dom.apiKeyBanner.classList.remove('hidden');
    updateLocalToolbarUI();
    updateLocalBufferBadge();
    return;
  }

  const myToken = state.sessionToken;
  const file = state.localFile;

  // Engine 1: Zero-RAM Streaming MP4 Audio Extractor (5GB+ MP4/MOV/M4V/M4A without playing!)
  if (!state.mp4Extractor) {
    try {
      const extractor = await Mp4AudioExtractor.fromFile(file);
      if (myToken !== state.sessionToken || state.completeSubtitleLock) {
        extractor?.close();
        return;
      }
      if (extractor && extractor.duration > 0) {
        state.mp4Extractor = extractor;
        state.duration = extractor.duration;
      }
    } catch {
      // Fall through cleanly to memory decode or scout
    }
  }

  if (state.mp4Extractor) {
    stopLocalLookAheadPipeline();
    state.localLookAheadEngine = 'mp4';
    state.fullSubGenActive = Boolean(state.settings.autoGenerateFullSub || state.settings.prefetchMode === 'full');
    initSegments(state.duration || dom.nativeVideo.duration || 0, cachedDoneIndices);
    state.pretransPaused = !state.localAutoGenEnabled;
    updatePauseButtonUI();
    updateLocalToolbarUI();
    updateSubtitleSourceBadgeUI();
    if (!state.pretransPaused) {
      runPreTranslationLoop(myToken);
    }
    return;
  }

  // Engine 2: Non-MP4 files <= 120MB (MP3/WAV/OGG/FLAC/small WEBM/MKV) -> instant memory decode + 3-way parallel!
  if (state.decodedLocalAudio || (file.size > 0 && file.size <= LOCAL_MEMORY_DECODE_AUTO_CAP)) {
    if (!state.decodedLocalAudio) {
      setStatus('working', '⚡ 正在快速提取音軌，馬上開始 0 延遲背景產生完整字幕...');
      dom.subZh.classList.add('interim');
      dom.subZh.textContent = '⚡ 正在快速解析音軌，約 3 秒後即自動產生完整字幕並 0 延遲同步...';
      dom.subOrig.textContent = '（完成後將自動上傳至 Google Drive，下次開啟自動媒合套用）';

      try {
        const decoded = await decodeLocalMediaAudio(file, LOCAL_MEMORY_DECODE_AUTO_CAP);
        if (myToken !== state.sessionToken || state.completeSubtitleLock) return;
        state.decodedLocalAudio = decoded;
        state.duration = decoded.duration;
      } catch {
        if (myToken !== state.sessionToken || state.completeSubtitleLock) return;
        await startLocalScoutPipeline(null, { fullScan: Boolean(state.settings.autoGenerateFullSub) });
        return;
      }
    }

    stopLocalLookAheadPipeline();
    state.localLookAheadEngine = 'memory';
    state.fullSubGenActive = Boolean(state.settings.autoGenerateFullSub || state.settings.prefetchMode === 'full');
    initSegments(state.duration || dom.nativeVideo.duration || 0, cachedDoneIndices);
    state.pretransPaused = !state.localAutoGenEnabled;
    updatePauseButtonUI();
    updateLocalToolbarUI();
    updateSubtitleSourceBadgeUI();
    if (!state.pretransPaused) {
      runPreTranslationLoop(myToken);
    }
    return;
  }

  // Engine 3: Non-MP4 large file (>120MB MKV/WEBM/AVI) -> Hidden Scout
  dom.subZh.classList.add('interim');
  dom.subZh.textContent = '🚀 已啟動背景隱藏分身掃描產生完整字幕中...';
  dom.subOrig.textContent = '免等待整檔載入！完成後將自動上傳至雲端、下次開啟自動媒合套用';
  await startLocalScoutPipeline(null, { fullScan: Boolean(state.settings.autoGenerateFullSub) });
}

async function startFullSubtitleGeneration({ forceRestart = false } = {}) {
  if (state.mode !== 'local') {
    showToast('請先讀取本機影音檔即可自動產生完整字幕並存雲端');
    return;
  }
  if (!state.settings.apiKey) {
    showToast('請先設定 Gemini API Key 才能產生完整字幕');
    openSettingsModal();
    return;
  }

  if (!forceRestart && state.fullSubGenActive && state.pretransRunning) {
    state.pretransPaused = true;
    abortAllPretransControllers();
    updatePauseButtonUI();
    updateSubtitleSourceBadgeUI();
    showToast('⏸ 已暫停產生完整字幕（再點一次可繼續）');
    return;
  }

  if (state.completeSubtitleLock) {
    state.completeSubtitleLock = false;
    state.cues = [];
    state.lookAheadCoveredRanges = [];
    state.segments.forEach((s) => (s.status = 'pending'));
    renderTranscriptList();
  }

  state.fullSubGenActive = true;
  state.subtitleSource = 'ai-generating';
  state.pretransPaused = false;
  state.localAutoGenEnabled = true;
  updatePauseButtonUI();
  updateSubtitleSourceBadgeUI();

  if (state.localLookAheadEngine === 'mp4' || state.localLookAheadEngine === 'memory') {
    if (state.segments.length === 0) {
      initSegments(state.duration || dom.nativeVideo.duration || 0, []);
    }
    runPreTranslationLoop(state.sessionToken);
  } else if (state.localLookAheadEngine === 'scout' && state.lookAheadScout) {
    state.lookAheadScout.setFullScanMode(true);
    state.lookAheadScout.setUserPaused(false);
    drainLookAheadQueue(state.sessionToken);
  } else {
    await startLocalLookAheadPipeline({ cachedDoneIndices: [] });
  }
  updateLocalToolbarUI();
  showToast('✨ 已開始背景產生整部影片完整字幕，完成後自動存至雲端！', 4000);
}

async function loadLocalVideoFile(file) {
  if (!file) return;
  resetCurrentSession();
  const myToken = state.sessionToken;
  state.mode = 'local';
  state.localFile = file;
  state.localLookAheadEngine = 'none';
  state.localAutoGenEnabled = true;
  state.localObjectUrl = URL.createObjectURL(file);

  const audioOnly = isAudioOnlyFilename(file);
  dom.stageMeta.classList.remove('hidden');
  dom.toggleTranscriptBtn.classList.remove('hidden');
  dom.localMediaToolbar.classList.remove('hidden');
  dom.videoTitle.textContent = file.name;
  dom.audioBackdropName.textContent = file.name;
  dom.audioBackdropSub.textContent = isCloudConfigured(state.settings)
    ? '☁️ 正在自動比對 Google Drive 雲端字幕庫...'
    : '🚀 正在準備背景產生完整字幕...';
  updateLocalAudioStageUI(audioOnly);

  dom.nativeVideo.removeAttribute('crossorigin');
  dom.nativeVideo.src = state.localObjectUrl;
  dom.nativeVideo.classList.remove('hidden');
  updateLocalToolbarUI();
  updateSubtitleSourceBadgeUI();

  // Step 1: Compute ultra-fast 3-point content fingerprint (<5ms)
  setStatus('working', isCloudConfigured(state.settings) ? '☁️ 正在計算檔案指紋並自動媒合雲端字幕庫...' : '正在檢查本機字幕快取...');
  dom.subZh.classList.add('interim');
  dom.subZh.textContent = isCloudConfigured(state.settings)
    ? '☁️ 正在自動比對 Google Drive 雲端字幕庫...'
    : '⏳ 正在檢查已有字幕紀錄...';
  dom.subOrig.textContent = '';

  const identity = await computeLocalFileFingerprint(file, state.settings.targetLang);
  if (myToken !== state.sessionToken) return;
  state.mediaIdentity = identity;
  state.cacheKey = identity.mediaKey;

  const legacyKey = `local_${file.name}_${file.size}_${state.settings.targetLang}`;
  const matched = await lookupBestCachedSubtitle(identity, legacyKey);
  if (myToken !== state.sessionToken) return;

  // Step 2: Cloud or Local complete subtitle found -> auto-apply ($0, no AI!)
  if (matched && matched.cues.length > 0 && matched.complete) {
    applyMatchedSubtitles({
      cues: matched.cues,
      source: matched.from === 'cloud' ? 'cloud-complete' : 'local-complete',
      detectedLang: matched.detectedLang,
      duration: matched.duration,
      syncToCloud: Boolean(matched.needsCloudUpload),
    });
    return;
  }

  // Step 3: Resume partial progress if available
  let cachedDoneIndices = [];
  if (matched && matched.cues.length > 0) {
    state.cues = matched.cues;
    state.duration = matched.duration || 0;
    if (matched.detectedLang) updateLangBadge(matched.detectedLang);
    if (matched.chunkSec === state.settings.chunkSec && Array.isArray(matched.doneIndices)) {
      cachedDoneIndices = matched.doneIndices;
    }
    if (state.cues.length > 0) {
      addCoveredRange(state.cues[0].start, state.cues[state.cues.length - 1].end);
    }
    renderTranscriptList();
    showToast(
      matched.from === 'cloud'
        ? `☁️ 已從雲端接續進度（${state.cues.length} 句），自動補完剩餘段落`
        : `⚡ 已接續本機進度（${state.cues.length} 句），自動補完剩餘段落`,
      3800
    );
  }

  // Step 4: Auto-generate full subtitle in background (works even without pressing Play!)
  if (state.settings.autoGenerateFullSub) {
    await startLocalLookAheadPipeline({ cachedDoneIndices });
  } else {
    state.localAutoGenEnabled = false;
    updateLocalToolbarUI();
    updateSubtitleSourceBadgeUI();
    dom.subZh.classList.remove('interim');
    dom.subZh.textContent = '影音檔已載入！點「✨ 產生完整字幕」即可自動產生並存至雲端';
    dom.subOrig.textContent = '（可在設定中勾選「放入影音檔自動背景產生完整字幕」）';
    setStatus('ready', '影音檔已就緒（等待產生字幕）');
  }
}

// ============================================================================
// Export (.SRT & Copy Transcript)
// ============================================================================

function exportSrtFile() {
  if (state.cues.length === 0) {
    showToast('目前還沒有可匯出的字幕');
    return;
  }
  const srtBody = serializeCuesToSrt(state.cues, { includeOriginal: state.settings.showOriginal });
  const blob = new Blob(['\uFEFF' + srtBody], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const safeName = (dom.videoTitle.textContent || 'subtitles')
    .replace(/[\\/:*?"<>|]/g, '_')
    .slice(0, 60);
  a.href = url;
  a.download = `${safeName}.srt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast(`已下載 ${safeName}.srt（共 ${state.cues.length} 句）`);
}

async function copyAllTranscript() {
  if (state.cues.length === 0) {
    showToast('目前沒有可複製的字幕');
    return;
  }
  const text = state.cues
    .map((c) => `[${formatTime(c.start)}] ${c.translation}${c.original ? `\n${c.original}` : ''}`)
    .join('\n\n');
  try {
    await navigator.clipboard.writeText(text);
    showToast(`已複製全部 ${state.cues.length} 句雙語字幕`);
  } catch {
    showToast('複製失敗，請改用「⬇ .SRT」下載');
  }
}

// ============================================================================
// Settings Modal
// ============================================================================

function openSettingsModal() {
  dom.apiKeyInput.value = state.settings.apiKey || '';
  dom.apiKeyInput.type = 'password';
  dom.toggleKeyVisibilityBtn.textContent = '顯示';
  dom.settingsModelSelect.value = state.settings.model;
  dom.settingsTargetLang.value = state.settings.targetLang;
  dom.settingsChunkSec.value = String(state.settings.chunkSec);
  dom.settingsPrefetchMode.value = state.settings.prefetchMode;
  dom.settingsGlossary.value = state.settings.glossary || '';
  if (dom.settingsAutoGenerateFull) {
    dom.settingsAutoGenerateFull.checked = state.settings.autoGenerateFullSub !== false;
  }
  if (dom.cloudSyncUrlInput) {
    dom.cloudSyncUrlInput.value = state.settings.cloudSyncUrl || '';
  }
  if (dom.cloudSyncTokenInput) {
    dom.cloudSyncTokenInput.value = state.settings.cloudSyncToken || '';
    dom.cloudSyncTokenInput.type = 'password';
    if (dom.toggleCloudTokenBtn) dom.toggleCloudTokenBtn.textContent = '顯示';
  }
  if (dom.cloudTestStatus) {
    dom.cloudTestStatus.className = 'field-hint';
    dom.cloudTestStatus.textContent =
      '字幕檔會自動存放在你的「我的雲端硬碟 > AIs > 影譯字幕雲端庫」，之後再開同一支影音檔（即使改名）都會自動媒合套用！';
  }
  dom.apiKeyTestStatus.className = 'field-hint';
  dom.apiKeyTestStatus.textContent = '支援與「隨身口譯官」共用同網域本機金鑰；可免費申請或使用 Google AI Pro 每月 $10 額度。';
  updateCloudStatusUI();
  renderUsage();
  dom.settingsModal.classList.remove('hidden');
}

function closeSettingsModal() {
  dom.settingsModal.classList.add('hidden');
}

function saveSettingsFromModal() {
  const prevLang = state.settings.targetLang;

  state.settings.apiKey = dom.apiKeyInput.value.trim();
  state.settings.model = dom.settingsModelSelect.value;
  state.settings.targetLang = normalizeChineseTargetLang(dom.settingsTargetLang.value);
  state.settings.chunkSec = Number(dom.settingsChunkSec.value) || 45;
  state.settings.prefetchMode = dom.settingsPrefetchMode.value;
  state.settings.glossary = dom.settingsGlossary.value.trim();
  if (dom.settingsAutoGenerateFull) {
    state.settings.autoGenerateFullSub = Boolean(dom.settingsAutoGenerateFull.checked);
  }
  if (dom.cloudSyncUrlInput) {
    state.settings.cloudSyncUrl = dom.cloudSyncUrlInput.value.trim();
  }
  if (dom.cloudSyncTokenInput) {
    state.settings.cloudSyncToken = dom.cloudSyncTokenInput.value.trim();
  }

  saveSettingsToStorage();
  applySettingsToUI();
  closeSettingsModal();
  showToast('✅ 設定已儲存');

  if (isCloudConfigured(state.settings)) {
    if (
      state.mode === 'local' &&
      state.completeSubtitleLock &&
      state.cues.length > 0 &&
      state.cloudSyncedCueCount < state.cues.length
    ) {
      syncCurrentSubtitlesToCloud({ complete: true, silent: false });
    }
    autoUploadPendingCompleteSubtitlesToCloud();
  }

  if (state.settings.apiKey && !state.completeSubtitleLock && state.mode === 'local') {
    if (state.localLookAheadEngine === 'none' || prevLang !== state.settings.targetLang) {
      startLocalLookAheadPipeline();
    } else if (
      (state.localLookAheadEngine === 'memory' || state.localLookAheadEngine === 'mp4') &&
      !state.pretransRunning &&
      !state.pretransPaused
    ) {
      runPreTranslationLoop(state.sessionToken);
    }
  }
}

// ============================================================================
// Cloud Subtitle Vault Modal
// ============================================================================

function closeCloudVaultModal() {
  dom.cloudVaultModal?.classList.add('hidden');
}

async function openCloudVaultModal() {
  if (!dom.cloudVaultModal) return;
  dom.cloudVaultModal.classList.remove('hidden');
  if (dom.openDriveVaultLink && state.cloudFolderUrl) {
    dom.openDriveVaultLink.href = state.cloudFolderUrl;
  }
  await refreshCloudVaultList();
}

async function refreshCloudVaultList() {
  if (!dom.cloudVaultList) return;
  if (!isCloudConfigured(state.settings)) {
    dom.cloudVaultCountBadge.textContent = '未設定';
    dom.cloudVaultList.innerHTML = '';
    const card = document.createElement('div');
    card.className = 'vault-setup-card';
    card.innerHTML =
      '<strong>☁️ 只需設定一次，所有本機影音檔字幕就會自動存到你的 Google Drive 並自動媒合！</strong>' +
      '<div>1. 點下方「⚙️ 設定雲端端點」隨機產生專屬密鑰，再點「📋 複製 Apps Script 程式碼」</div>' +
      '<div>2. 到 Google Apps Script 貼上並部署為「網頁應用程式」（執行身分：我、存取權限：所有人）</div>' +
      '<div>3. 把產生的 <code>.../exec</code> 網址貼回設定即可！所有 <code>.srt</code> 都會自動存在 <code>我的雲端硬碟 &gt; AIs &gt; 影譯字幕雲端庫</code>。</div>';
    const actions = document.createElement('div');
    actions.className = 'vault-setup-actions';
    const goSettingsBtn = document.createElement('button');
    goSettingsBtn.type = 'button';
    goSettingsBtn.className = 'primary-btn';
    goSettingsBtn.textContent = '⚙️ 前往設定雲端端點';
    goSettingsBtn.addEventListener('click', () => {
      closeCloudVaultModal();
      openSettingsModal();
    });
    actions.appendChild(goSettingsBtn);
    card.appendChild(actions);
    dom.cloudVaultList.appendChild(card);
    return;
  }

  dom.cloudVaultList.innerHTML = '<div class="transcript-empty">⏳ 正在從 Google Drive 讀取雲端字幕清單...</div>';
  try {
    const res = await listCloudSubtitles(state.settings);
    state.cloudVaultItems = res.items || [];
    if (res.folderUrl) {
      state.cloudFolderUrl = res.folderUrl;
      if (dom.openDriveVaultLink) dom.openDriveVaultLink.href = res.folderUrl;
    }
    renderCloudVaultList();
  } catch (err) {
    dom.cloudVaultList.innerHTML = `<div class="transcript-empty">❌ 讀取雲端字幕庫失敗：${err.message}</div>`;
  }
}

function renderCloudVaultList() {
  if (!dom.cloudVaultList) return;
  const q = (dom.cloudVaultSearch?.value || '').trim().toLowerCase();
  const all = state.cloudVaultItems || [];
  dom.cloudVaultCountBadge.textContent = `${all.length} 份`;

  const filtered = q
    ? all.filter(
        (it) =>
          String(it.title || '').toLowerCase().includes(q) ||
          String(it.fileName || '').toLowerCase().includes(q)
      )
    : all;

  dom.cloudVaultList.innerHTML = '';
  if (filtered.length === 0) {
    dom.cloudVaultList.innerHTML =
      all.length === 0
        ? '<div class="transcript-empty">雲端字幕庫目前是空的。<br />拖曳或選擇本機影音檔產生字幕後，就會自動歸檔在這裡！</div>'
        : '<div class="transcript-empty">找不到符合關鍵字的雲端字幕</div>';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const item of filtered) {
    const row = document.createElement('div');
    row.className = 'vault-item';

    const info = document.createElement('div');
    info.className = 'vault-item-info';

    const titleRow = document.createElement('div');
    titleRow.className = 'vault-item-title-row';
    const titleEl = document.createElement('span');
    titleEl.className = 'vault-item-title';
    titleEl.textContent = item.title || item.fileName || item.mediaKey;
    const statusTag = document.createElement('span');
    statusTag.className = 'vault-status-tag' + (item.complete ? '' : ' partial');
    statusTag.textContent = item.complete ? '完整字幕' : '部分進度';
    titleRow.appendChild(titleEl);
    titleRow.appendChild(statusTag);

    const metaRow = document.createElement('div');
    metaRow.className = 'vault-item-meta';
    const dtStr = item.updatedAt ? new Date(item.updatedAt).toLocaleString('zh-TW', { hour12: false }) : '';
    const durStr = item.duration > 0 ? formatTime(item.duration) : '';
    const parts = [
      `${Number(item.cueCount) || 0} 句`,
      durStr ? `片長 ${durStr}` : '',
      item.targetLang || 'zh-TW',
      dtStr,
    ].filter(Boolean);
    metaRow.textContent = parts.join(' · ');

    info.appendChild(titleRow);
    info.appendChild(metaRow);

    const actions = document.createElement('div');
    actions.className = 'vault-item-actions';

    if (state.mode === 'local') {
      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'mini-btn active-toggle';
      applyBtn.textContent = '套用到目前影片';
      applyBtn.addEventListener('click', async () => {
        applyBtn.disabled = true;
        applyBtn.textContent = '載入中...';
        try {
          const res = await fetchCloudSubtitleByKey(state.settings, item.mediaKey);
          if (!res.found || res.cues.length === 0) {
            showToast('找不到這份字幕的內容');
            return;
          }
          applyMatchedSubtitles({
            cues: res.cues,
            source: 'cloud-complete',
            detectedLang: res.meta?.detectedLang || '',
            duration: Number(res.meta?.duration) || 0,
            syncToCloud: false,
          });
          closeCloudVaultModal();
        } catch (err) {
          showToast(`套用失敗：${err.message}`, 4500);
        } finally {
          applyBtn.disabled = false;
          applyBtn.textContent = '套用到目前影片';
        }
      });
      actions.appendChild(applyBtn);
    }

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'mini-btn';
    dlBtn.textContent = '⬇ .SRT';
    dlBtn.addEventListener('click', async () => {
      try {
        const res = await fetchCloudSubtitleByKey(state.settings, item.mediaKey);
        if (!res.srtText) return;
        const blob = new Blob(['\uFEFF' + res.srtText], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = item.srtFileName || `${item.title || 'subtitle'}.srt`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } catch (err) {
        showToast(`下載失敗：${err.message}`);
      }
    });
    actions.appendChild(dlBtn);

    if (item.fileUrl) {
      const driveA = document.createElement('a');
      driveA.href = item.fileUrl;
      driveA.target = '_blank';
      driveA.rel = 'noopener noreferrer';
      driveA.className = 'mini-btn';
      driveA.textContent = '↗ Drive';
      actions.appendChild(driveA);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'mini-btn danger-mini';
    delBtn.textContent = '刪除';
    delBtn.addEventListener('click', async () => {
      if (!confirm(`確定要從 Google Drive 刪除「${item.title || item.fileName}」的字幕檔嗎？`)) return;
      try {
        await deleteCloudSubtitle(state.settings, item.mediaKey);
        state.cloudVaultItems = state.cloudVaultItems.filter((x) => x.mediaKey !== item.mediaKey);
        renderCloudVaultList();
        showToast('已從雲端字幕庫移除');
      } catch (err) {
        showToast(`刪除失敗：${err.message}`);
      }
    });
    actions.appendChild(delBtn);

    row.appendChild(info);
    row.appendChild(actions);
    frag.appendChild(row);
  }
  dom.cloudVaultList.appendChild(frag);
}

// ============================================================================
// Headless Silent Subtitle Extractor & Cloud Uploader (v3.1)
// ============================================================================

function formatFileSizeBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function downloadCuesAsSrt(cues, baseName) {
  if (!Array.isArray(cues) || cues.length === 0) {
    showToast('目前還沒有可匯出的字幕');
    return;
  }
  const srtBody = serializeCuesToSrt(cues, { includeOriginal: state.settings.showOriginal });
  const blob = new Blob(['\uFEFF' + srtBody], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const safeName = (baseName || 'subtitles')
    .replace(/\.[^.]+$/, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .slice(0, 70);
  a.href = url;
  a.download = `${safeName}.srt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast(`已下載 ${safeName}.srt（共 ${cues.length} 句）`);
}

let silentExtractor = null;

function ensureSilentExtractor() {
  if (silentExtractor) return silentExtractor;
  silentExtractor = new SilentSubtitleExtractor({
    getSettings: () => state.settings,
    onChange: (jobs, summary) => renderBatchExtractUI(jobs, summary),
    onJobComplete: (job) => {
      if (job.cloudSaved) {
        showToast(`☁️ 「${job.fileName}」字幕已存至 Google Drive（${job.cueCount} 句）`, 4200);
      } else if (job.cueCount > 0) {
        showToast(`✅ 「${job.fileName}」已免播放截取 ${job.cueCount} 句字幕`, 3800);
      }
      // If user is currently viewing this exact same file without complete subtitles, sync immediately!
      if (
        state.mode === 'local' &&
        state.mediaIdentity?.mediaKey &&
        job.mediaIdentity?.mediaKey === state.mediaIdentity.mediaKey &&
        !state.completeSubtitleLock &&
        job.cues.length > 0
      ) {
        applyMatchedSubtitles({
          cues: job.cues,
          source: job.cloudSaved ? 'cloud-complete' : 'local-complete',
          detectedLang: job.detectedLang,
          duration: job.durationSec,
          syncToCloud: false,
        });
      }
    },
  });
  return silentExtractor;
}

function openBatchExtractModal() {
  const extractor = ensureSilentExtractor();
  if (dom.batchCloudWarnBanner) {
    dom.batchCloudWarnBanner.classList.toggle('hidden', isCloudConfigured(state.settings));
  }
  if (dom.batchSkipCloudCheckbox) {
    dom.batchSkipCloudCheckbox.checked = extractor.skipIfCloudExists;
  }
  renderBatchExtractUI(extractor.getJobs(), extractor.getSummary());
  dom.batchExtractModal?.classList.remove('hidden');
}

function closeBatchExtractModal() {
  dom.batchExtractModal?.classList.add('hidden');
}

function enqueueBatchExtractFiles(fileList) {
  const extractor = ensureSilentExtractor();
  if (dom.batchSkipCloudCheckbox) {
    extractor.setSkipIfCloudExists(dom.batchSkipCloudCheckbox.checked);
  }
  const added = extractor.addFiles(fileList);
  if (added.length > 0) {
    showToast(`⚡ 已加入 ${added.length} 個影音檔，開始免播放截取字幕並上傳雲端！`, 3500);
  } else {
    showToast('未選擇新的影音檔（或該檔案已在排程中）');
  }
}

function renderBatchExtractUI(jobs, summary) {
  // Always keep top-bar button synced so user sees live progress even when modal is minimized!
  if (dom.batchExtractBtn && dom.batchExtractBtnLabel) {
    dom.batchExtractBtn.classList.toggle('running', summary.running);
    if (summary.running && summary.activeJob) {
      dom.batchExtractBtnLabel.textContent = `⚡ 截取中 ${summary.activeIndex}/${summary.total} · ${summary.activeJob.progressPct}%`;
    } else if (summary.running) {
      dom.batchExtractBtnLabel.textContent = `⚡ 截取中 (${summary.done}/${summary.total})`;
    } else {
      dom.batchExtractBtnLabel.textContent = '⚡ 免播放產字幕';
    }
  }

  if (dom.batchCloudWarnBanner) {
    dom.batchCloudWarnBanner.classList.toggle('hidden', isCloudConfigured(state.settings));
  }

  if (dom.batchExtractSummaryBadge) {
    if (summary.total === 0) {
      dom.batchExtractSummaryBadge.textContent = '待命中';
    } else if (summary.running) {
      dom.batchExtractSummaryBadge.textContent = `進行中 ${summary.done}/${summary.total}`;
    } else {
      dom.batchExtractSummaryBadge.textContent = `已完成 ${summary.done}/${summary.total}`;
    }
  }

  if (dom.batchStatusSummary) {
    if (summary.total === 0) {
      dom.batchStatusSummary.textContent = '尚未加入檔案';
    } else {
      const parts = [`共 ${summary.total} 檔`, `完成 ${summary.done}`];
      if (summary.pending > 0) parts.push(`排隊 ${summary.pending}`);
      if (summary.failed > 0) parts.push(`失敗 ${summary.failed}`);
      dom.batchStatusSummary.textContent = parts.join(' · ');
    }
  }

  if (dom.batchStopAllBtn) {
    dom.batchStopAllBtn.classList.toggle('hidden', !summary.running);
  }
  if (dom.batchClearDoneBtn) {
    const hasFinished = jobs.some((j) => ['done', 'done-cloud', 'cancelled', 'error'].includes(j.status));
    dom.batchClearDoneBtn.classList.toggle('hidden', !hasFinished);
  }

  if (!dom.batchJobList) return;
  if (jobs.length === 0) {
    dom.batchJobList.innerHTML =
      '<div class="transcript-empty">選擇或拖曳影音檔到此處後，系統會在背景靜音抽取音軌、翻成台灣繁體中文字幕並自動上傳至 Google Drive。<br />完成後之後只要「📁 讀取影音檔」即可秒速自動媒合套用（0.0 秒對嘴・$0 花費）！</div>';
    return;
  }

  const extractor = ensureSilentExtractor();
  dom.batchJobList.innerHTML = '';

  for (const job of jobs) {
    const isActive = ['checking', 'extracting', 'uploading'].includes(job.status);
    const isDone = job.status === 'done' || job.status === 'done-cloud';
    const isError = job.status === 'error';

    const card = document.createElement('div');
    card.className = `batch-job-card${isActive ? ' active' : isDone ? ' done' : isError ? ' error' : ''}`;

    const metaParts = [formatFileSizeBytes(job.fileSize)];
    if (job.durationSec > 0) metaParts.push(formatTime(job.durationSec));
    if (job.cueCount > 0) metaParts.push(`${job.cueCount} 句`);
    if (job.detectedLang) metaParts.push(`${job.detectedLang} → 中`);

    const top = document.createElement('div');
    top.className = 'batch-job-top';

    const info = document.createElement('div');
    info.className = 'batch-job-info';

    const nameEl = document.createElement('div');
    nameEl.className = 'batch-job-name';
    nameEl.textContent = job.fileName;

    const metaEl = document.createElement('div');
    metaEl.className = 'batch-job-meta';

    const enginePill = document.createElement('span');
    enginePill.className = 'batch-engine-pill';
    enginePill.textContent = job.engineLabel || '排程中';
    metaEl.appendChild(enginePill);

    if (job.cloudSaved) {
      const cloudPill = document.createElement('span');
      cloudPill.className = 'batch-cloud-pill';
      cloudPill.textContent = '☁️ 已存 Google Drive';
      metaEl.appendChild(cloudPill);
    }

    const metaText = document.createElement('span');
    metaText.textContent = metaParts.join(' · ');
    metaEl.appendChild(metaText);

    info.appendChild(nameEl);
    info.appendChild(metaEl);

    const actions = document.createElement('div');
    actions.className = 'batch-job-actions';

    if (isDone) {
      const watchBtn = document.createElement('button');
      watchBtn.type = 'button';
      watchBtn.className = 'mini-btn active';
      watchBtn.textContent = '▶ 觀看';
      watchBtn.title = '立即載入播放器觀看（自動套用剛產生的完整字幕）';
      watchBtn.addEventListener('click', () => {
        closeBatchExtractModal();
        loadLocalVideoFile(job.file);
      });
      actions.appendChild(watchBtn);
    }

    if (job.cues.length > 0) {
      const srtBtn = document.createElement('button');
      srtBtn.type = 'button';
      srtBtn.className = 'mini-btn';
      srtBtn.textContent = '⬇ .SRT';
      srtBtn.title = '下載 .srt 備份檔';
      srtBtn.addEventListener('click', () => downloadCuesAsSrt(job.cues, job.fileName));
      actions.appendChild(srtBtn);
    }

    if (job.driveUrl) {
      const driveLink = document.createElement('a');
      driveLink.href = job.driveUrl;
      driveLink.target = '_blank';
      driveLink.rel = 'noopener noreferrer';
      driveLink.className = 'mini-btn';
      driveLink.textContent = '↗ Drive';
      actions.appendChild(driveLink);
    }

    if (isError || job.status === 'cancelled') {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'mini-btn';
      retryBtn.textContent = '↻ 重試';
      retryBtn.addEventListener('click', () => extractor.retryJob(job.id));
      actions.appendChild(retryBtn);
    }

    if (isActive || job.status === 'queued') {
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'mini-btn danger-mini';
      cancelBtn.textContent = '停止';
      cancelBtn.addEventListener('click', () => extractor.cancelJob(job.id));
      actions.appendChild(cancelBtn);
    } else {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'mini-btn';
      delBtn.textContent = '✕';
      delBtn.title = '從清單移除';
      delBtn.addEventListener('click', () => extractor.removeJob(job.id));
      actions.appendChild(delBtn);
    }

    top.appendChild(info);
    top.appendChild(actions);
    card.appendChild(top);

    const progRow = document.createElement('div');
    progRow.className = 'batch-progress-row';
    progRow.innerHTML =
      `<div class="batch-progress-track"><div class="batch-progress-fill" style="width:${Math.max(0, Math.min(100, job.progressPct))}%"></div></div>` +
      `<span class="batch-progress-pct">${job.progressPct}%</span>`;
    card.appendChild(progRow);

    const statusLine = document.createElement('div');
    statusLine.className = 'batch-job-status';
    statusLine.textContent = job.statusText;
    card.appendChild(statusLine);

    if (job.latestCue && isActive) {
      const latest = document.createElement('div');
      latest.className = 'batch-latest-cue';
      latest.textContent = `最新字幕：${job.latestCue}`;
      card.appendChild(latest);
    }

    dom.batchJobList.appendChild(card);
  }
}

// ============================================================================
// Event Binding & Boot
// ============================================================================

function bindEvents() {
  const triggerFilePicker = () => dom.localFileInput.click();
  const triggerBatchFilePicker = () => dom.batchFileInput?.click();
  dom.localFileBtn.addEventListener('click', triggerFilePicker);
  dom.localChangeFileBtn.addEventListener('click', triggerFilePicker);
  dom.stageChangeFileBtn?.addEventListener('click', triggerFilePicker);
  dom.heroPickFileBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    triggerFilePicker();
  });
  dom.batchExtractBtn?.addEventListener('click', openBatchExtractModal);
  dom.heroBatchExtractBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openBatchExtractModal();
  });
  dom.heroCloudVaultBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openCloudVaultModal();
  });
  dom.emptyDropzone?.addEventListener('click', triggerFilePicker);
  dom.emptyDropzone?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      triggerFilePicker();
    }
  });

  dom.localFileInput.addEventListener('change', (ev) => {
    const file = ev.target.files?.[0];
    if (file) loadLocalVideoFile(file);
    dom.localFileInput.value = '';
  });

  // Headless Silent Subtitle Extractor Modal bindings
  dom.batchFileInput?.addEventListener('change', (ev) => {
    const files = Array.from(ev.target.files || []);
    if (files.length > 0) enqueueBatchExtractFiles(files);
    dom.batchFileInput.value = '';
  });
  dom.batchDropzone?.addEventListener('click', triggerBatchFilePicker);
  dom.batchDropzone?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      triggerBatchFilePicker();
    }
  });
  dom.batchPickFilesBtn?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    triggerBatchFilePicker();
  });
  dom.batchAddMoreBtn?.addEventListener('click', triggerBatchFilePicker);
  dom.batchSkipCloudCheckbox?.addEventListener('change', () => {
    ensureSilentExtractor().setSkipIfCloudExists(dom.batchSkipCloudCheckbox.checked);
  });
  dom.batchStopAllBtn?.addEventListener('click', () => {
    ensureSilentExtractor().stopAll();
    showToast('⏹ 已停止背景截取排程');
  });
  dom.batchClearDoneBtn?.addEventListener('click', () => {
    ensureSilentExtractor().clearCompleted();
  });
  dom.batchOpenSettingsBtn?.addEventListener('click', () => {
    closeBatchExtractModal();
    openSettingsModal();
  });
  dom.batchOpenCloudVaultBtn?.addEventListener('click', () => {
    closeBatchExtractModal();
    openCloudVaultModal();
  });
  dom.closeBatchExtractBtn?.addEventListener('click', closeBatchExtractModal);
  dom.closeBatchExtractFooterBtn?.addEventListener('click', closeBatchExtractModal);

  dom.generateFullSubBtn?.addEventListener('click', () => {
    startFullSubtitleGeneration({ forceRestart: state.completeSubtitleLock });
  });
  dom.cloudSyncNowBtn?.addEventListener('click', () => {
    syncCurrentSubtitlesToCloud({
      complete: Boolean(
        state.completeSubtitleLock || (state.segments.length > 0 && state.segments.every((s) => s.status === 'done'))
      ),
      silent: false,
    });
  });

  // Native local media player events
  dom.nativeVideo.addEventListener('loadedmetadata', () => {
    try {
      dom.nativeVideo.playbackRate = Number(state.settings.playbackRate) || 1;
    } catch {
      // ignore
    }
    if (state.mode !== 'local') return;
    if (Number.isFinite(dom.nativeVideo.duration) && dom.nativeVideo.duration > 0) {
      state.duration = dom.nativeVideo.duration;
    }
    if (dom.nativeVideo.videoWidth === 0) {
      updateLocalAudioStageUI(true);
    }
  });

  dom.nativeVideo.addEventListener('play', async () => {
    if (state.mode !== 'local') return;
    dom.audioDisc.classList.add('playing');
    if (state.completeSubtitleLock) {
      dom.audioBackdropSub.textContent = '✅ 播放中・已套用雲端完整字幕（0 延遲精準對嘴）';
      updateLocalToolbarUI();
      return;
    }
    dom.audioBackdropSub.textContent = '🚀 播放中・0 延遲背景字幕同步中';
    if (state.localAutoGenEnabled) {
      if (state.localLookAheadEngine === 'scout' && state.lookAheadScout) {
        await state.lookAheadScout.resumeFromUserGesture();
      } else if (state.localLookAheadEngine === 'none' && state.settings.apiKey) {
        await startLocalLookAheadPipeline();
      }
    }
    updateLocalToolbarUI();
  });

  dom.nativeVideo.addEventListener('pause', () => {
    if (state.mode !== 'local') return;
    dom.audioDisc.classList.remove('playing');
    if (state.completeSubtitleLock) {
      dom.audioBackdropSub.textContent = '⏸ 已暫停播放（已套用完整字幕）';
    } else if (state.localAutoGenEnabled) {
      dom.audioBackdropSub.textContent = '⏸ 主畫面已暫停・背景仍持續產生完整字幕並存雲端';
    }
    updateLocalToolbarUI();
  });

  dom.nativeVideo.addEventListener('seeking', () => {
    if (state.mode !== 'local' || state.completeSubtitleLock) return;
    if (state.localLookAheadEngine === 'scout') {
      handleLookAheadSeek(Number(dom.nativeVideo.currentTime) || 0);
    } else {
      prioritizeChunkForTime(Number(dom.nativeVideo.currentTime) || 0);
    }
  });

  dom.nativeVideo.addEventListener('ended', () => {
    if (state.mode !== 'local') return;
    dom.audioDisc.classList.remove('playing');
    updateLocalToolbarUI();
  });

  dom.localRealtimeToggleBtn.addEventListener('click', async () => {
    state.localAutoGenEnabled = !state.localAutoGenEnabled;
    if (state.localLookAheadEngine === 'scout') {
      state.lookAheadScout?.setUserPaused(!state.localAutoGenEnabled);
      if (state.localAutoGenEnabled) {
        drainLookAheadQueue(state.sessionToken);
      }
    } else if (state.localLookAheadEngine === 'memory' || state.localLookAheadEngine === 'mp4') {
      state.pretransPaused = !state.localAutoGenEnabled;
      if (state.pretransPaused) {
        abortAllPretransControllers();
      } else {
        runPreTranslationLoop(state.sessionToken);
      }
      updatePauseButtonUI();
    } else if (state.localAutoGenEnabled) {
      await startLocalLookAheadPipeline();
    }
    setStatus('ready', state.localAutoGenEnabled ? '🚀 已繼續背景產生完整字幕' : '⏸ 已暫停背景產生字幕');
    updateLocalToolbarUI();
  });

  // Drag & drop local video/audio file anywhere on page
  const isMediaFile = (file) =>
    file &&
    (file.type.startsWith('video/') ||
      file.type.startsWith('audio/') ||
      /\.(mp4|mkv|webm|mov|avi|m4v|mp3|m4a|wav|flac|ogg|aac)$/i.test(file.name || ''));

  document.addEventListener('dragover', (ev) => {
    if (ev.dataTransfer?.types?.includes('Files')) {
      ev.preventDefault();
      if (dom.batchExtractModal && !dom.batchExtractModal.classList.contains('hidden')) {
        dom.batchDropzone?.classList.add('drag-over');
      } else {
        dom.videoViewport.classList.add('drag-over');
      }
    }
  });
  document.addEventListener('dragleave', (ev) => {
    if (ev.relatedTarget === null) {
      dom.videoViewport.classList.remove('drag-over');
      dom.batchDropzone?.classList.remove('drag-over');
    }
  });
  document.addEventListener('drop', (ev) => {
    dom.videoViewport.classList.remove('drag-over');
    dom.batchDropzone?.classList.remove('drag-over');
    const files = Array.from(ev.dataTransfer?.files || []);
    const mediaFiles = files.filter(isMediaFile);
    if (mediaFiles.length === 0) return;
    ev.preventDefault();
    const batchOpen = dom.batchExtractModal && !dom.batchExtractModal.classList.contains('hidden');
    if (batchOpen || mediaFiles.length > 1) {
      openBatchExtractModal();
      enqueueBatchExtractFiles(mediaFiles);
    } else {
      loadLocalVideoFile(mediaFiles[0]);
    }
  });

  // Model quick switch
  dom.quickModelSelect.addEventListener('change', () => {
    state.settings.model = dom.quickModelSelect.value;
    saveSettingsToStorage();
    showToast(`已切換模型：${state.settings.model}`);
  });

  // Playback speed & ±5s seek
  if (dom.speedControlGroup) {
    dom.speedControlGroup.querySelectorAll('.speed-btn').forEach((btn) => {
      btn.addEventListener('click', () => setPlaybackRate(Number(btn.dataset.rate) || 1));
    });
  }
  dom.seekBack5Btn.addEventListener('click', () => seekByDelta(-5));
  dom.seekFwd5Btn.addEventListener('click', () => seekByDelta(5));

  // Subtitle controls
  dom.toggleOrigBtn.addEventListener('click', () => {
    state.settings.showOriginal = !state.settings.showOriginal;
    saveSettingsToStorage();
    applySettingsToUI();
  });

  dom.toggleOverlayBtn.addEventListener('click', () => {
    state.settings.overlaySubtitles = !state.settings.overlaySubtitles;
    saveSettingsToStorage();
    applySettingsToUI();
  });

  dom.fontDecBtn.addEventListener('click', () => {
    state.settings.fontSizeIndex = Math.max(0, state.settings.fontSizeIndex - 1);
    saveSettingsToStorage();
    applySettingsToUI();
  });

  dom.fontIncBtn.addEventListener('click', () => {
    state.settings.fontSizeIndex = Math.min(FONT_SIZES.length - 1, state.settings.fontSizeIndex + 1);
    saveSettingsToStorage();
    applySettingsToUI();
  });

  const updateOffset = (delta) => {
    state.subtitleOffsetSec = delta === 0 ? 0 : Number((state.subtitleOffsetSec + delta).toFixed(1));
    const sign = state.subtitleOffsetSec > 0 ? '+' : '';
    dom.offsetResetBtn.textContent = `${sign}${state.subtitleOffsetSec.toFixed(1)}s`;
    state.activeCueIndex = -1;
    state.activeSubRenderKey = '';
    syncSubtitleLoop();
  };
  dom.offsetMinusBtn.addEventListener('click', () => updateOffset(-0.5));
  dom.offsetResetBtn.addEventListener('click', () => updateOffset(0));
  dom.offsetPlusBtn.addEventListener('click', () => updateOffset(0.5));

  dom.pretransPauseBtn.addEventListener('click', () => {
    state.pretransPaused = !state.pretransPaused;
    if (state.pretransPaused) {
      abortAllPretransControllers();
    }
    updatePauseButtonUI();
    if (!state.pretransPaused) {
      runPreTranslationLoop(state.sessionToken);
    } else {
      dom.pretransStatusText.textContent = '⏸ 已暫停背景產生字幕（已譯好的字幕仍正常同步顯示）';
    }
  });

  dom.retransChunkBtn.addEventListener('click', () => {
    const seg = getSegmentAtTime(getCurrentPlayerTime());
    if (!seg) return;
    seg.status = 'pending';
    state.pretransPaused = false;
    updatePauseButtonUI();
    renderSegmentTrack();
    if (!state.pretransRunning) {
      runPreTranslationLoop(state.sessionToken);
    }
    showToast(`已排入重翻第 ${seg.index + 1} 段（${formatTime(seg.start)}–${formatTime(seg.end)}）`);
  });

  dom.exportSrtBtn.addEventListener('click', () => exportSrtFile());

  dom.fullscreenBtn.addEventListener('click', () => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      dom.playerStage.requestFullscreen?.().catch(() => {
        showToast('此瀏覽器不支援容器全螢幕');
      });
    }
  });

  dom.toggleTranscriptBtn.addEventListener('click', () => toggleTranscriptPanel());
  dom.topTranscriptToggleBtn.addEventListener('click', () => toggleTranscriptPanel());
  dom.collapseTranscriptBtn.addEventListener('click', () => toggleTranscriptPanel(true));

  dom.transcriptSearch.addEventListener('input', () => renderTranscriptList());
  dom.copyTranscriptBtn.addEventListener('click', () => copyAllTranscript());
  dom.clearCacheBtn.addEventListener('click', () => {
    if (state.cacheKey) {
      localStorage.removeItem(STORAGE_KEYS.cachePrefix + state.cacheKey);
      idbDeleteSubtitle(state.cacheKey).catch(() => {});
    }

    state.lookAheadEpoch += 1;
    state.cues = [];
    state.lookAheadCoveredRanges = [];
    state.lookAheadQueue = [];
    state.lastTranslatedContext = '';
    state.activeCueIndex = -1;
    state.activeSubRenderKey = '';
    state.completeSubtitleLock = false;
    state.subtitleSource = 'none';
    state.cloudSyncedCueCount = 0;

    const curTime = getCurrentPlayerTime();
    let restarted = false;

    if (state.mode === 'local' && state.localLookAheadEngine === 'scout') {
      if (state.lookAheadScout && state.localAutoGenEnabled) {
        state.lookAheadScout.jumpTo(curTime).catch(() => {});
        restarted = true;
      } else if (state.localAutoGenEnabled && state.settings.apiKey) {
        startLocalScoutPipeline(curTime);
        restarted = true;
      }
    } else if (state.mode === 'local' && state.segments.length > 0) {
      state.pretransRunId += 1;
      abortAllPretransControllers();
      state.pretransRunning = false;
      state.pretransPaused = false;
      state.segments.forEach((s) => (s.status = 'pending'));
      renderSegmentTrack();
      if (state.settings.apiKey) {
        runPreTranslationLoop(state.sessionToken);
        restarted = true;
      }
    } else if (state.mode === 'local' && state.settings.apiKey) {
      state.localAutoGenEnabled = true;
      startLocalLookAheadPipeline({ cachedDoneIndices: [] });
      restarted = true;
    } else {
      dom.subZh.classList.remove('interim');
      dom.subZh.textContent = '已清除此影音檔字幕快取';
      dom.subOrig.textContent = '';
    }

    renderTranscriptList();
    updateLocalToolbarUI();
    updateSubtitleSourceBadgeUI();
    syncSubtitleLoop();
    showToast(restarted ? '已清除快取，正在重新翻譯並同步雲端...' : '已清除目前影片字幕');
  });

  // Settings & Cloud Vault Modals
  dom.settingsBtn.addEventListener('click', openSettingsModal);
  dom.costPillBtn.addEventListener('click', openSettingsModal);
  dom.openSettingsFromBannerBtn.addEventListener('click', openSettingsModal);
  dom.closeSettingsBtn.addEventListener('click', closeSettingsModal);
  dom.cancelSettingsBtn.addEventListener('click', closeSettingsModal);
  dom.saveSettingsBtn.addEventListener('click', saveSettingsFromModal);

  dom.cloudVaultBtn?.addEventListener('click', openCloudVaultModal);
  dom.closeCloudVaultBtn?.addEventListener('click', closeCloudVaultModal);
  dom.doneCloudVaultBtn?.addEventListener('click', closeCloudVaultModal);
  dom.refreshCloudVaultBtn?.addEventListener('click', refreshCloudVaultList);
  dom.cloudVaultSearch?.addEventListener('input', renderCloudVaultList);
  dom.openCloudSettingsFromVaultBtn?.addEventListener('click', () => {
    closeCloudVaultModal();
    openSettingsModal();
  });

  dom.generateCloudTokenBtn?.addEventListener('click', () => {
    const tok = generateRandomCloudToken();
    dom.cloudSyncTokenInput.value = tok;
    dom.cloudSyncTokenInput.type = 'text';
    if (dom.toggleCloudTokenBtn) dom.toggleCloudTokenBtn.textContent = '隱藏';
    showToast('已產生新的專屬雲端密鑰（請同步貼入 Apps Script 的 SECRET_TOKEN）');
  });

  dom.toggleCloudTokenBtn?.addEventListener('click', () => {
    const isPwd = dom.cloudSyncTokenInput.type === 'password';
    dom.cloudSyncTokenInput.type = isPwd ? 'text' : 'password';
    dom.toggleCloudTokenBtn.textContent = isPwd ? '隱藏' : '顯示';
  });

  dom.testCloudBtn?.addEventListener('click', async () => {
    dom.cloudTestStatus.className = 'field-hint';
    dom.cloudTestStatus.textContent = '⏳ 正在測試 Google Drive 雲端字幕庫連線...';
    const res = await testCloudVaultConnection({
      cloudSyncUrl: dom.cloudSyncUrlInput.value.trim(),
      cloudSyncToken: dom.cloudSyncTokenInput.value.trim(),
    });
    dom.cloudTestStatus.className = `field-hint ${res.ok ? 'ok' : 'err'}`;
    dom.cloudTestStatus.textContent = res.ok ? `✅ ${res.message}` : `❌ ${res.message}`;
    if (res.ok && res.folderUrl) {
      state.cloudFolderUrl = res.folderUrl;
    }
  });

  dom.copyGasScriptBtn?.addEventListener('click', async () => {
    let tok = (dom.cloudSyncTokenInput?.value || state.settings.cloudSyncToken || '').trim();
    if (!tok) {
      tok = generateRandomCloudToken();
      if (dom.cloudSyncTokenInput) {
        dom.cloudSyncTokenInput.value = tok;
        dom.cloudSyncTokenInput.type = 'text';
        if (dom.toggleCloudTokenBtn) dom.toggleCloudTokenBtn.textContent = '隱藏';
      }
    }
    const scriptCode = buildGasVaultScriptTemplate(tok);
    try {
      await navigator.clipboard.writeText(scriptCode);
      showToast('📋 已複製 Apps Script 程式碼（已自動填入你的專屬密鑰）！', 4500);
    } catch {
      showToast('複製失敗，請手動從 GitHub 專案內的 CloudSubVault.gs 複製');
    }
  });

  dom.copySyncLinkBtn?.addEventListener('click', async () => {
    const payload = {
      apiKey: (dom.apiKeyInput?.value || state.settings.apiKey || '').trim(),
      cloudSyncUrl: (dom.cloudSyncUrlInput?.value || state.settings.cloudSyncUrl || '').trim(),
      cloudSyncToken: (dom.cloudSyncTokenInput?.value || state.settings.cloudSyncToken || '').trim(),
    };
    if (!payload.apiKey && !payload.cloudSyncUrl) {
      showToast('請先填寫 API Key 或雲端同步網址再複製');
      return;
    }
    try {
      const jsonStr = JSON.stringify(payload);
      const b64 = btoa(unescape(encodeURIComponent(jsonStr)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      const syncUrl = `${window.location.origin}${window.location.pathname}#sync=${b64}`;
      await navigator.clipboard.writeText(syncUrl);
      showToast('🔗 已複製跨裝置一鍵設定連結！（請妥善保存，勿公開分享）', 4500);
    } catch {
      showToast('複製連結失敗');
    }
  });

  dom.toggleKeyVisibilityBtn.addEventListener('click', () => {
    const isPwd = dom.apiKeyInput.type === 'password';
    dom.apiKeyInput.type = isPwd ? 'text' : 'password';
    dom.toggleKeyVisibilityBtn.textContent = isPwd ? '隱藏' : '顯示';
  });

  dom.testKeyBtn.addEventListener('click', async () => {
    dom.apiKeyTestStatus.className = 'field-hint';
    dom.apiKeyTestStatus.textContent = '⏳ 正在測試 Gemini API 連線...';
    const res = await testGeminiApiKey(dom.apiKeyInput.value, dom.settingsModelSelect.value);
    dom.apiKeyTestStatus.className = `field-hint ${res.ok ? 'ok' : 'err'}`;
    dom.apiKeyTestStatus.textContent = res.ok ? `✅ ${res.message}` : `❌ ${res.message}`;
  });

  dom.resetUsageBtn.addEventListener('click', () => {
    state.usage = { monthKey: currentMonthKey(), calls: 0, usd: 0 };
    try {
      localStorage.setItem(STORAGE_KEYS.usage, JSON.stringify(state.usage));
    } catch {
      // ignore
    }
    renderUsage();
    showToast('本月估算統計已歸零');
  });

  [dom.settingsModal, dom.cloudVaultModal, dom.batchExtractModal].filter(Boolean).forEach((backdrop) => {
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) {
        backdrop.classList.add('hidden');
      }
    });
  });

  // Keyboard shortcuts (← / → ±5s, B toggle original, F fullscreen, [ / ] offset)
  window.addEventListener(
    'keydown',
    (ev) => {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      if (ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return;
      const el = document.activeElement;
      const tag = el?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;
      if (state.mode !== 'local') return;
      ev.preventDefault();
      ev.stopPropagation();
      seekByDelta(ev.key === 'ArrowRight' ? 5 : -5);
    },
    true
  );

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      closeSettingsModal();
      closeCloudVaultModal();
      closeBatchExtractModal();
      return;
    }
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    if (ev.key === 'b' || ev.key === 'B') {
      dom.toggleOrigBtn.click();
    } else if (ev.key === 'f' || ev.key === 'F') {
      dom.fullscreenBtn.click();
    } else if (ev.key === '[') {
      dom.offsetMinusBtn.click();
    } else if (ev.key === ']') {
      dom.offsetPlusBtn.click();
    }
  });
}

function applyIncomingSyncHash() {
  const hash = String(window.location.hash || '');
  if (!hash.startsWith('#sync=')) return;
  try {
    let b64 = hash.slice(6).replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const jsonStr = decodeURIComponent(escape(atob(b64)));
    const data = JSON.parse(jsonStr);
    let updated = false;
    if (data && typeof data === 'object') {
      if (typeof data.apiKey === 'string' && data.apiKey.trim()) {
        state.settings.apiKey = data.apiKey.trim();
        updated = true;
      }
      if (typeof data.cloudSyncUrl === 'string' && data.cloudSyncUrl.trim()) {
        state.settings.cloudSyncUrl = data.cloudSyncUrl.trim();
        updated = true;
      }
      if (typeof data.cloudSyncToken === 'string' && data.cloudSyncToken.trim()) {
        state.settings.cloudSyncToken = data.cloudSyncToken.trim();
        updated = true;
      }
    }
    history.replaceState(null, '', window.location.pathname + window.location.search);
    if (updated) {
      saveSettingsToStorage();
      applySettingsToUI();
      setTimeout(() => showToast('✨ 已自動套用跨裝置 API Key 與 Google Drive 雲端字幕庫設定！', 4500), 400);
    }
  } catch {
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }
}

function init() {
  setUsageObserver(recordUsage);
  loadSettings();
  applyIncomingSyncHash();
  loadUsage();
  bindEvents();

  state.syncTimer = setInterval(syncSubtitleLoop, 60);

  // Automatically sync any previously completed local subtitles to Google Drive
  if (isCloudConfigured(state.settings)) {
    setTimeout(() => {
      autoUploadPendingCompleteSubtitlesToCloud();
    }, 1200);
  }
}

init();
