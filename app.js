/**
 * app.js — Main Controller for 影譯字幕 (AI Video Sub Player)
 */

import { parseVideoSource, buildLargestVideoBookmarklet } from './url-parser.js?v=1.5.0';
import {
  USD_TO_TWD,
  TARGET_LANGUAGES,
  normalizeChineseTargetLang,
  needsChineseTranslation,
  cuesNeedChineseTranslation,
  calculateUsageCostUsd,
  setUsageObserver,
  translateYouTubeSegment,
  translateAudioSegmentWithTimestamps,
  translateLiveAudioUtteranceStream,
  translateTextToChineseFast,
  translateCuesBatchToChinese,
  testGeminiApiKey,
  redactSecrets,
} from './gemini-client.js?v=1.9.2';
import {
  StreamAudioCapture,
  LocalLookAheadScout,
  decodeLocalMediaAudio,
  sliceLocalAudioToWavBase64,
} from './audio-capture.js?v=1.10.0';
import { VideoLiveTranslator } from './live-ws.js?v=1.9.2';
import {
  formatSrtTimestamp,
  parseSubtitleFile,
  serializeCuesToSrt,
  computeLocalFileFingerprint,
  computeUrlMediaIdentity,
  idbSaveSubtitle,
  idbGetSubtitle,
  idbDeleteSubtitle,
} from './subtitle-io.js?v=1.4.0';
import { Mp4AudioExtractor } from './mp4-audio-extractor.js?v=1.8.0';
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
} from './cloud-sync.js?v=1.4.0';
import { FloatingSubtitlePiP, isDocumentPiPSupported } from './pip-subtitle.js?v=1.10.0';
import { SyncDelayBuffer, isSyncDelayBufferSupported } from './sync-delay-buffer.js?v=1.10.0';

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
  liveModel: 'gemini-3.8-live',
  liveEngine: 'vad', // 'vad' | 'live'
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
  syncTheaterEnabled: true, // Default ON: 3s broadcast A/V buffer -> TRUE 0.0s lip-sync for ANY URL!
  syncDelaySec: 3, // User-adjustable 2 / 3 / 4 / 5 sec
};

const MAX_PRETRANS_CONCURRENCY = 3;
const LOCAL_MEMORY_DECODE_AUTO_CAP = 120 * 1024 * 1024; // <=120MB non-MP4 uses memory decode; MP4 uses zero-RAM Mp4AudioExtractor!

// ============================================================================
// App State
// ============================================================================

const state = {
  settings: { ...DEFAULT_SETTINGS },
  usage: { monthKey: '', calls: 0, usd: 0 },

  // Active video session
  mode: 'empty', // 'empty' | 'youtube' | 'local' | 'direct' | 'hls' | 'embed' | 'capture' | 'webpage'
  source: null,
  cacheKey: '',
  mediaIdentity: null, // { mediaKey, fingerprint, videoId, canonicalUrl, fileName, fileSize, targetLang }
  subtitleSource: 'none', // 'none' | 'imported' | 'cloud-complete' | 'local-complete' | 'ai-generating' | 'ai-live'
  importedSubtitleLock: false, // TRUE once full/imported subtitle is loaded -> disables all realtime AI generation!
  pendingImportedSub: null, // Holds .srt cues imported before a video/URL is loaded
  fullSubGenActive: false,
  duration: 0,
  cues: [], // sorted [{ start, end, original, translation }]
  activeCueIndex: -1,
  activeSubRenderKey: '',
  subtitleOffsetSec: 0,
  detectedLang: '',

  // Players
  ytPlayer: null,
  ytReady: false,
  hlsInstance: null,
  localObjectUrl: '',
  localFile: null,
  localTranslateMode: 'lookahead', // 'lookahead' | 'realtime' | 'pretranslate'
  localLookAheadEngine: 'none', // 'none' | 'mp4' | 'memory' | 'scout'
  localRealtimeEnabled: true,
  localIsAudioOnly: false,
  decodedLocalAudio: null,
  mp4Extractor: null,

  // Cloud Subtitle Vault
  cloudVaultItems: [],
  cloudFolderUrl: 'https://drive.google.com/drive/folders/1fB8QoQC3W7ux4lAdXpdmINdXuNIE3G7a',
  cloudSyncedCueCount: 0,
  cloudSyncInFlight: false,
  scoutSlicesSinceCloudSync: 0,
  segsSinceCloudSync: 0,

  // Look-Ahead Scout (for unlimited-size local video/audio 0s sync)
  lookAheadScout: null,
  lookAheadQueue: [],
  lookAheadInFlight: 0,
  lookAheadEpoch: 0,
  lookAheadCoveredRanges: [], // sorted merged [{ start, end }]
  lookAheadScoutSec: 0,
  lookAheadLeadPaused: false,

  // Background pre-translation queue (concurrent 2-worker pool)
  segments: [], // [{ index, start, end, status: 'pending'|'active'|'done'|'error' }]
  pretransPaused: false,
  pretransRunning: false,
  pretransRunId: 0,
  pretransAborts: new Set(),
  sessionToken: 0,
  lastTranslatedContext: '',

  // Tab Capture & Live translation
  captureStream: null,
  audioCapture: null,
  liveClient: null,
  syncDelayBuffer: null,
  syncTheaterActive: false,
  syncBufferReady: false,
  syncBufferSec: 0,
  syncBufferEpoch: 0,
  captureAudioSuppressed: false,
  syncVolume: 1.0,
  syncMuted: false,
  livePendingSpeechStreamSec: null,
  livePendingSpeechPerfMs: 0,
  liveTurnStartStreamSec: null,
  liveBufferedInterim: null,
  lastLeadMarginSec: null,
  captureStartMs: 0,
  capturePaused: false,
  captureSourceUrl: '',
  liveCuesSinceCloudSync: 0,
  liveInFlight: 0,
  liveQueue: [],
  liveStreamSeq: 0,
  liveLatestDisplayedSeq: 0,
  pendingCrop: null, // { x, y, w, h } normalized 0..1
  activeCrop: null,
  cropMode: false,

  // Status mirror for Floating PiP Subtitle Bar
  lastStatusKind: 'idle',
  lastStatusText: '待命中',
  liveClearTimer: null,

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
  quickModelSelect: $('quickModelSelect'),
  costPillBtn: $('costPillBtn'),
  cloudVaultBtn: $('cloudVaultBtn'),
  cloudVaultBtnLabel: $('cloudVaultBtnLabel'),
  topTranscriptToggleBtn: $('topTranscriptToggleBtn'),
  topTranscriptToggleLabel: $('topTranscriptToggleLabel'),
  bookmarkletBtn: $('bookmarkletBtn'),
  settingsBtn: $('settingsBtn'),

  urlForm: $('urlForm'),
  videoUrlInput: $('videoUrlInput'),
  clearUrlBtn: $('clearUrlBtn'),
  loadUrlBtn: $('loadUrlBtn'),
  tabCaptureBtn: $('tabCaptureBtn'),
  localFileBtn: $('localFileBtn'),
  importSubTopBtn: $('importSubTopBtn'),
  localFileInput: $('localFileInput'),
  importSubFileInput: $('importSubFileInput'),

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
  toggleTranscriptBtn: $('toggleTranscriptBtn'),

  captureToolbar: $('captureToolbar'),
  audioMeterFill: $('audioMeterFill'),
  captureSyncModeBtn: $('captureSyncModeBtn'),
  captureDelaySelect: $('captureDelaySelect'),
  liveEngineSelect: $('liveEngineSelect'),
  openPipFromCaptureBtn: $('openPipFromCaptureBtn'),
  capturePauseBtn: $('capturePauseBtn'),
  cropToggleBtn: $('cropToggleBtn'),
  resetCropBtn: $('resetCropBtn'),
  stopCaptureBtn: $('stopCaptureBtn'),

  localMediaToolbar: $('localMediaToolbar'),
  localLiveDot: $('localLiveDot'),
  localModeLabel: $('localModeLabel'),
  localBufferBadge: $('localBufferBadge'),
  localAudioMeterFill: $('localAudioMeterFill'),
  localTranslateModeSelect: $('localTranslateModeSelect'),
  localLiveEngineSelect: $('localLiveEngineSelect'),
  localRealtimeToggleBtn: $('localRealtimeToggleBtn'),
  localChangeFileBtn: $('localChangeFileBtn'),

  videoViewport: $('videoViewport'),
  emptyStage: $('emptyStage'),
  ytPlayerHost: $('ytPlayerHost'),
  audioFileBackdrop: $('audioFileBackdrop'),
  audioDisc: $('audioDisc'),
  audioBackdropName: $('audioBackdropName'),
  audioBackdropSub: $('audioBackdropSub'),
  nativeVideo: $('nativeVideo'),
  seekHud: $('seekHud'),
  embedIframe: $('embedIframe'),
  captureStage: $('captureStage'),
  captureVideoWrap: $('captureVideoWrap'),
  captureVideo: $('captureVideo'),
  cropOverlay: $('cropOverlay'),
  cropSelectionBox: $('cropSelectionBox'),
  webpageFallback: $('webpageFallback'),
  webpageFallbackDesc: $('webpageFallbackDesc'),
  openOriginalPageLink: $('openOriginalPageLink'),
  fallbackOpenAndPipBtn: $('fallbackOpenAndPipBtn'),
  fallbackPipOnlyBtn: $('fallbackPipOnlyBtn'),
  fallbackCaptureBtn: $('fallbackCaptureBtn'),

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
  importSubBtn: $('importSubBtn'),
  pretransPauseBtn: $('pretransPauseBtn'),
  retransChunkBtn: $('retransChunkBtn'),
  exportSrtBtn: $('exportSrtBtn'),
  floatingPipBtn: $('floatingPipBtn'),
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

  bookmarkletModal: $('bookmarkletModal'),
  closeBookmarkletBtn: $('closeBookmarkletBtn'),
  doneBookmarkletBtn: $('doneBookmarkletBtn'),
  bookmarkletDragLink: $('bookmarkletDragLink'),
  copyBookmarkletBtn: $('copyBookmarkletBtn'),

  cloudVaultModal: $('cloudVaultModal'),
  cloudVaultCountBadge: $('cloudVaultCountBadge'),
  closeCloudVaultBtn: $('closeCloudVaultBtn'),
  cloudVaultSearch: $('cloudVaultSearch'),
  refreshCloudVaultBtn: $('refreshCloudVaultBtn'),
  openDriveVaultLink: $('openDriveVaultLink'),
  cloudVaultList: $('cloudVaultList'),
  openCloudSettingsFromVaultBtn: $('openCloudSettingsFromVaultBtn'),
  doneCloudVaultBtn: $('doneCloudVaultBtn'),

  toast: $('toast'),
};

// ============================================================================
// Utilities
// ============================================================================

let toastTimer = null;
function showToast(message, durationMs = 3200) {
  dom.toast.textContent = message;
  dom.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    dom.toast.classList.add('hidden');
  }, durationMs);
}

function setStatus(kind, text) {
  state.lastStatusKind = kind;
  state.lastStatusText = text;
  dom.statusDot.className = `status-dot ${kind}`;
  dom.statusText.textContent = text;
  syncFloatingPip();
}

// ============================================================================
// Always-On-Top Floating Subtitle Bar (Document Picture-in-Picture)
// ============================================================================

const floatingPip = new FloatingSubtitlePiP({
  onModelChange: (val) => {
    handlePipModelChange(val);
  },
  onPickTab: (pipWin, opts = {}) => {
    startTabCapture({ preferFloating: true, callerWindow: pipWin, theaterMode: opts.theaterMode ?? null });
  },
  onToggleTheaterMode: (nextTheater) => {
    setSyncTheaterMode(nextTheater);
  },
  onDelayChange: (sec) => {
    setSyncDelaySec(sec);
  },
  onCropChange: (crop) => {
    if (crop) {
      applyVideoCrop(crop);
    } else {
      clearVideoCrop();
    }
  },
  onVolumeChange: ({ muted, volume }) => {
    state.syncMuted = Boolean(muted);
    if (typeof volume === 'number' && Number.isFinite(volume)) {
      state.syncVolume = Math.max(0, Math.min(1, volume));
    }
    state.syncDelayBuffer?.setMuted(state.syncMuted);
    state.syncDelayBuffer?.setVolume(state.syncVolume);
  },
  onTogglePause: () => {
    toggleCapturePause();
  },
  onToggleOriginal: () => {
    state.settings.showOriginal = !state.settings.showOriginal;
    saveSettingsToStorage();
    applySettingsToUI();
  },
  onFontStep: (delta) => {
    state.settings.fontSizeIndex = Math.max(
      0,
      Math.min(FONT_SIZES.length - 1, (state.settings.fontSizeIndex || 1) + delta)
    );
    saveSettingsToStorage();
    applySettingsToUI();
  },
  onCloudSave: () => {
    syncCurrentSubtitlesToCloud({ complete: false, silent: false });
  },
  onExportSrt: () => {
    exportSrtFile();
  },
  onStopCapture: () => {
    if (state.mode === 'capture') {
      if (state.cues.length > 0 && isCloudConfigured(state.settings) && state.mediaIdentity) {
        syncCurrentSubtitlesToCloud({ complete: false, silent: true });
      }
      stopTabCaptureInternal();
      setStatus('idle', '已停止分頁即時翻譯');
      syncFloatingPip();
    }
  },
  onClose: () => {
    dom.floatingPipBtn?.classList.remove('pip-active');
    // If closing PiP while Sync Delay Theater was running inside PiP, move delayed playback cleanly to main tab!
    if (state.mode === 'capture' && state.captureStream && state.syncTheaterActive) {
      applyCapturePlaybackMode();
    }
  },
});

function getSelectedPipModelValue() {
  const isLiveMode = state.mode === 'capture' || (state.mode === 'local' && state.localTranslateMode === 'realtime');
  const eng = state.settings.liveEngine || 'vad';
  if (isLiveMode || state.mode === 'empty' || state.mode === 'webpage') {
    if (eng === 'live-translate') return 'live-translate:gemini-3.5-live-translate-preview';
    if (eng === 'live') return 'live:gemini-3.8-live';
  }
  return `vad:${state.settings.model || 'gemini-3.5-flash-lite'}`;
}

function handlePipModelChange(rawVal) {
  const str = String(rawVal || '');
  const colonIdx = str.indexOf(':');
  if (colonIdx === -1) return;
  const eng = str.slice(0, colonIdx);
  const modelId = str.slice(colonIdx + 1);

  if (eng === 'live-translate' || eng === 'live') {
    state.settings.liveEngine = eng;
    state.settings.liveModel = modelId;
  } else {
    state.settings.liveEngine = 'vad';
    state.settings.model = modelId;
  }
  saveSettingsToStorage();
  applySettingsToUI();

  if (state.mode === 'capture' && state.captureStream) {
    state.liveQueue = [];
    state.liveLatestDisplayedSeq = ++state.liveStreamSeq;
    startLiveAudioPipeline();
  } else if (state.mode === 'local' && state.localTranslateMode === 'realtime' && state.localRealtimeEnabled) {
    state.liveQueue = [];
    startLocalMediaRealtimePipeline();
  } else {
    showToast(`已切換翻譯模型：${modelId}`);
  }
  syncFloatingPip();
}

function scheduleLiveSubtitleFade() {
  if (state.liveClearTimer) {
    clearTimeout(state.liveClearTimer);
    state.liveClearTimer = null;
  }
  // In Sync Theater mode, syncSubtitleLoop() cleanly clears cues based on exact playback timestamps
  if (state.mode !== 'capture' || state.syncTheaterActive) return;
  state.liveClearTimer = setTimeout(() => {
    state.liveClearTimer = null;
    if (state.mode === 'capture' && !state.capturePaused && !state.syncTheaterActive) {
      dom.subZh.classList.remove('interim');
      dom.subZh.textContent = '';
      dom.subOrig.textContent = '';
      syncFloatingPip();
    }
  }, 5500);
}

function updateCaptureSyncUI() {
  const supported = isSyncDelayBufferSupported();
  const enabled = Boolean(state.settings.syncTheaterEnabled && supported);
  const delaySec = Math.max(2, Math.min(5, Math.round(Number(state.settings.syncDelaySec) || 3)));
  if (dom.captureSyncModeBtn) {
    dom.captureSyncModeBtn.classList.toggle('hidden', !supported);
    dom.captureSyncModeBtn.classList.toggle('active', enabled);
    dom.captureSyncModeBtn.textContent = enabled ? `📺 ${delaySec}秒對嘴：開` : '🪟 原網頁直看';
  }
  if (dom.captureDelaySelect) {
    dom.captureDelaySelect.classList.toggle('hidden', !(supported && enabled));
    dom.captureDelaySelect.value = String(delaySec);
  }
}

function updateSyncLeadStatus() {
  if (state.mode !== 'capture' || !state.syncTheaterActive || !state.syncBufferReady || state.capturePaused) return;
  const delay = Math.round(Number(state.settings.syncDelaySec) || 3);
  const lead = state.lastLeadMarginSec;
  if (typeof lead === 'number' && Number.isFinite(lead)) {
    if (lead >= 0) {
      setStatus('live', `🎯 0.0s 對嘴（緩衝 ${delay}s・提前 ${lead.toFixed(1)}s 譯好）`);
    } else if (lead > -0.6) {
      setStatus('live', `🎯 0.0s 對嘴（緩衝 ${delay}s・即時跟上）`);
    } else if (delay < 5) {
      setStatus('live', `📺 同步劇院（緩衝 ${delay}s・可調至 ${Math.min(5, delay + 1)}s）`);
    } else {
      setStatus('live', `📺 同步劇院（緩衝 ${delay}s・對嘴播放中）`);
    }
  } else {
    setStatus('live', `🎯 0.0s 同步對嘴中（緩衝 ${delay}s）`);
  }
}

async function setSyncTheaterMode(enabled) {
  const supported = isSyncDelayBufferSupported();
  const next = Boolean(enabled && supported);
  state.settings.syncTheaterEnabled = next;
  saveSettingsToStorage();
  updateCaptureSyncUI();

  if (state.mode === 'capture' && state.captureStream) {
    await applyCapturePlaybackMode();
    showToast(
      next
        ? `📺 已開啟 ${state.settings.syncDelaySec} 秒同步緩衝劇院（0.0 秒對嘴中文字幕）`
        : '🪟 已切換為輕量字幕條（直接看原網頁，0ms 同步原音）',
      3200
    );
  } else {
    syncFloatingPip();
  }
}

function setSyncDelaySec(sec) {
  const clamped = Math.max(2, Math.min(5, Math.round(Number(sec) || 3)));
  state.settings.syncDelaySec = clamped;
  saveSettingsToStorage();
  updateCaptureSyncUI();
  if (state.syncDelayBuffer && state.syncDelayBuffer.running) {
    state.syncDelayBuffer.setDelaySec(clamped);
    showToast(`⏱ 同步緩衝已調整為 ${clamped} 秒`, 2200);
  }
  syncFloatingPip();
}

function syncFloatingPip(override = {}) {
  if (!floatingPip.isOpen) return;
  const capturing = state.mode === 'capture' && Boolean(state.captureStream);
  const hasActiveMedia =
    capturing || state.mode === 'youtube' || state.mode === 'local' || state.mode === 'direct' || state.mode === 'hls';
  const supported = isSyncDelayBufferSupported();
  const theaterMode = Boolean(state.settings.syncTheaterEnabled && supported);
  const delaySec = Math.max(2, Math.min(5, Math.round(Number(state.settings.syncDelaySec) || 3)));

  floatingPip.update({
    zh: dom.subZh?.textContent || '',
    orig: dom.subOrig?.textContent || '',
    interim: Boolean(dom.subZh?.classList.contains('interim')),
    showOriginal: Boolean(state.settings.showOriginal),
    fontSizeIndex: state.settings.fontSizeIndex,
    statusKind: state.lastStatusKind,
    statusText: state.lastStatusText,
    capturing,
    paused: Boolean(state.capturePaused),
    needsPickTab: !hasActiveMedia,
    showCloudBtn: isCloudConfigured(state.settings) && Boolean(state.mediaIdentity),
    cueCount: state.cues.length,
    selectedModelValue: getSelectedPipModelValue(),
    theaterMode,
    delaySec,
    buffering: Boolean(capturing && state.syncTheaterActive && !state.syncBufferReady),
    bufferSec: state.syncBufferSec || 0,
    bufferTargetSec: delaySec,
    syncSupported: supported,
    ...override,
  });
}

async function openFloatingSubtitleBar({ promptPickTab = false } = {}) {
  if (!isDocumentPiPSupported()) {
    showToast('此瀏覽器不支援置頂懸浮視窗（請使用新版 Chrome / Edge），改用分頁同步播放模式', 4500);
    await startTabCapture();
    return false;
  }
  if (!state.settings.apiKey && state.mode !== 'youtube' && state.mode !== 'local') {
    showToast('請先設定 Gemini API Key 才能即時翻譯字幕');
    openSettingsModal();
    return false;
  }
  try {
    const alreadyCapturingTheater =
      state.mode === 'capture' &&
      Boolean(state.captureStream) &&
      Boolean(state.settings.syncTheaterEnabled && isSyncDelayBufferSupported());
    const openWidth = alreadyCapturingTheater ? 960 : 940;
    const openHeight = alreadyCapturingTheater ? 640 : promptPickTab ? 196 : 158;
    await floatingPip.open({ width: openWidth, height: openHeight });
    dom.floatingPipBtn?.classList.add('pip-active');
    syncFloatingPip(promptPickTab ? { needsPickTab: true } : {});
    if (alreadyCapturingTheater) {
      await applyCapturePlaybackMode();
    }
    return true;
  } catch (err) {
    showToast(`無法開啟置頂懸浮視窗：${err.message}`, 4500);
    return false;
  }
}

function toggleCapturePause() {
  if (state.mode !== 'capture') return;
  state.capturePaused = !state.capturePaused;
  if (state.capturePaused) {
    state.audioCapture?.setPaused(true, { flush: true });
    state.liveClient?.sendAudioStreamEnd();
    if (dom.capturePauseBtn) {
      dom.capturePauseBtn.textContent = '▶ 繼續';
      dom.capturePauseBtn.classList.add('active');
    }
    setStatus('ready', '⏸ 已暫停即時翻譯（靜止不消耗 API）');
  } else {
    state.audioCapture?.resumeContext?.();
    state.audioCapture?.setPaused(false);
    if (dom.capturePauseBtn) {
      dom.capturePauseBtn.textContent = '⏸ 暫停';
      dom.capturePauseBtn.classList.remove('active');
    }
    if (state.syncTheaterActive) {
      updateSyncLeadStatus();
    } else {
      setStatus('live', `🎙️ 分頁即時聽譯中（${state.settings.model}）`);
    }
  }
  syncFloatingPip();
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
  const dst = state.settings.targetLang === 'en' ? '英' : '中';
  dom.detectedLangBadge.textContent = `${src} → ${dst}`;
  dom.detectedLangBadge.classList.remove('hidden');
}

// ============================================================================
// Persistence (Settings, Usage, Subtitle Cache)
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

  // Migrate v1.2 default 120s chunk to v1.3 fast 45s short-chunk default once
  if (!saved.chunkSecMigratedV13) {
    if (Number(saved.chunkSec) === 120 || Number(saved.chunkSec) === 180) {
      state.settings.chunkSec = 45;
    }
    state.settings.chunkSecMigratedV13 = true;
    saveSettingsToStorage();
  }

  // Auto-import Gemini API Key from sibling app `personal-translator-pwa` on same origin!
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
  dom.liveEngineSelect.value = state.settings.liveEngine || 'vad';
  dom.localLiveEngineSelect.value = state.settings.liveEngine || 'vad';
  updateCaptureSyncUI();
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
  syncFloatingPip();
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
  const hasVideo = state.mode !== 'empty';
  const canGenerate =
    state.mode === 'youtube' || state.mode === 'local';

  if (dom.generateFullSubBtn) {
    dom.generateFullSubBtn.classList.toggle('hidden', !canGenerate);
    if (state.fullSubGenActive && (state.pretransRunning || (state.localLookAheadEngine === 'scout' && state.localRealtimeEnabled))) {
      const doneCnt = state.segments.filter((s) => s.status === 'done').length;
      const totCnt = state.segments.length;
      const pct = totCnt > 0 ? Math.round((doneCnt / totCnt) * 100) : 0;
      dom.generateFullSubBtn.classList.add('running');
      dom.generateFullSubBtn.textContent = totCnt > 0 ? `⚡ 產生中 ${pct}%` : '⚡ 產生完整字幕中...';
    } else if (state.importedSubtitleLock) {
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
        ? '☁️ 同步中...'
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
    dom.subSourceBadge.textContent = '☁️ 雲端自動匯入（免即時生成）';
  } else if (state.subtitleSource === 'imported') {
    dom.subSourceBadge.textContent = '📥 已匯入字幕檔（免即時生成）';
  } else if (state.subtitleSource === 'local-complete') {
    dom.subSourceBadge.textContent = '✅ 完整字幕就緒（免即時生成）';
  } else if (state.subtitleSource === 'ai-generating') {
    dom.subSourceBadge.classList.add('working');
    dom.subSourceBadge.textContent = '⚡ 正在產生完整字幕檔...';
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
    dom.toggleTranscriptBtn.textContent = collapsed ? '☰ 展開時間軸' : '☰ 收合時間軸';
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
  if (dom.speedControlGroup) {
    dom.speedControlGroup.querySelectorAll('.speed-btn').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.rate) === rate);
    });
  }
}

function setPlaybackRate(rate, { notify = true } = {}) {
  const cleanRate = [1, 1.5, 2].includes(Number(rate)) ? Number(rate) : 1;
  state.settings.playbackRate = cleanRate;
  saveSettingsToStorage();
  applyPlaybackRateUI();

  if (state.mode === 'youtube' && state.ytPlayer && state.ytReady) {
    try {
      state.ytPlayer.setPlaybackRate(cleanRate);
    } catch {
      // ignore
    }
  }
  if (dom.nativeVideo) {
    try {
      dom.nativeVideo.playbackRate = cleanRate;
    } catch {
      // ignore
    }
  }
  if (state.lookAheadScout) {
    state.lookAheadScout.setMainPlaybackRate(cleanRate);
  }
  if (notify) {
    showSeekHud(`⚡ 播放速度 ${cleanRate.toFixed(1)}x`);
  }
}

function seekByDelta(deltaSec) {
  if (state.mode === 'youtube' && state.ytPlayer && state.ytReady) {
    try {
      const cur = Number(state.ytPlayer.getCurrentTime()) || 0;
      const dur = Number(state.ytPlayer.getDuration()) || 0;
      const next = Math.max(0, dur > 0 ? Math.min(dur, cur + deltaSec) : cur + deltaSec);
      state.ytPlayer.seekTo(next, true);
      if (!state.importedSubtitleLock) {
        prioritizeChunkForTime(next);
      }
      const arrow = deltaSec >= 0 ? `⏩ +${deltaSec} 秒` : `⏪ ${deltaSec} 秒`;
      showSeekHud(`${arrow}（${formatTime(next)}）`);
    } catch {
      // ignore
    }
    return;
  }

  if (state.mode === 'local' || state.mode === 'direct' || state.mode === 'hls') {
    const cur = Number(dom.nativeVideo.currentTime) || 0;
    const dur = Number.isFinite(dom.nativeVideo.duration) ? dom.nativeVideo.duration : 0;
    const next = Math.max(0, dur > 0 ? Math.min(dur, cur + deltaSec) : cur + deltaSec);
    dom.nativeVideo.currentTime = next;
    if (!state.importedSubtitleLock) {
      if (state.mode === 'local' && state.localTranslateMode === 'realtime') {
        state.audioCapture?.clearBuffers();
        state.liveClient?.sendAudioStreamEnd();
      } else if (state.mode === 'local' && state.localTranslateMode === 'lookahead' && state.localLookAheadEngine === 'scout') {
        handleLookAheadSeek(next);
      } else {
        prioritizeChunkForTime(next);
      }
    }
    const arrow = deltaSec >= 0 ? `⏩ +${deltaSec} 秒` : `⏪ ${deltaSec} 秒`;
    showSeekHud(`${arrow}（${formatTime(next)}）`);
  }
}

function loadUsage() {
  const mk = currentMonthKey();
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEYS.usage) || '{}');
    if (raw && raw.monthKey === mk) {
      state.usage = {
        monthKey: mk,
        calls: Number(raw.calls) || 0,
        usd: Number(raw.usd) || 0,
      };
    } else {
      state.usage = { monthKey: mk, calls: 0, usd: 0 };
    }
  } catch {
    state.usage = { monthKey: mk, calls: 0, usd: 0 };
  }
  renderUsage();
}

function recordUsage({ model, usage }) {
  const mk = currentMonthKey();
  if (state.usage.monthKey !== mk) {
    state.usage = { monthKey: mk, calls: 0, usd: 0 };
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

function saveSubtitleCache({ complete = null, syncCloud = false, forceCloud = false } = {}) {
  if (!state.cacheKey || state.cues.length === 0) return;
  const doneIndices = state.segments.filter((s) => s.status === 'done').map((s) => s.index);
  const isComplete =
    typeof complete === 'boolean'
      ? complete
      : Boolean(
          state.importedSubtitleLock ||
            (state.segments.length > 0 && state.segments.every((s) => s.status === 'done'))
        );

  const payload = {
    mediaKey: state.cacheKey,
    fingerprint: state.mediaIdentity?.fingerprint || '',
    videoId: state.mediaIdentity?.videoId || '',
    canonicalUrl: state.mediaIdentity?.canonicalUrl || '',
    fileName: state.mediaIdentity?.fileName || '',
    fileSize: state.mediaIdentity?.fileSize || 0,
    title: dom.videoTitle?.textContent || state.mediaIdentity?.fileName || state.cacheKey,
    targetLang: state.settings.targetLang,
    updatedAt: Date.now(),
    duration: state.duration,
    chunkSec: state.settings.chunkSec,
    detectedLang: state.detectedLang,
    complete: isComplete,
    source: state.subtitleSource,
    doneIndices,
    cues: state.cues,
  };

  // Unlimited IndexedDB storage (never hits 5MB localStorage ceiling on 2.5-hour movies!)
  idbSaveSubtitle(payload).catch(() => {});

  // Keep lightweight localStorage mirror for smaller caches (< 400KB) for backward compatibility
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
    syncCurrentSubtitlesToCloud({ complete: isComplete, silent: !forceCloud });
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
  if (state.cloudSyncInFlight && silent) return false;

  const myToken = state.sessionToken;
  const doneIndices = state.segments.filter((s) => s.status === 'done').map((s) => s.index);
  const cueSnapshotLen = state.cues.length;
  state.cloudSyncInFlight = true;
  updateSubtitleSourceBadgeUI();

  try {
    const res = await saveCloudSubtitle(state.settings, {
      mediaKey: state.cacheKey,
      fingerprint: state.mediaIdentity?.fingerprint || '',
      videoId: state.mediaIdentity?.videoId || '',
      canonicalUrl: state.mediaIdentity?.canonicalUrl || '',
      mediaType: state.mode,
      title: dom.videoTitle?.textContent || state.mediaIdentity?.fileName || state.cacheKey,
      fileName: state.mediaIdentity?.fileName || '',
      fileSize: state.mediaIdentity?.fileSize || 0,
      duration: state.duration || dom.nativeVideo?.duration || 0,
      targetLang: state.settings.targetLang,
      detectedLang: state.detectedLang,
      cues: state.cues,
      complete: Boolean(complete || state.importedSubtitleLock),
      chunkSec: state.settings.chunkSec,
      doneIndices,
      source: state.subtitleSource || 'ai-full',
    });
    if (myToken !== state.sessionToken) return false;
    if (res?.ok) {
      state.cloudSyncedCueCount = cueSnapshotLen;
      if (res.folderUrl) state.cloudFolderUrl = res.folderUrl;
      if (!silent) {
        showToast(`☁️ 已儲存至 Google Drive「影譯字幕雲端庫」（${cueSnapshotLen} 句）`);
      }
      return true;
    }
    return false;
  } catch (err) {
    if (!silent) {
      showToast(`雲端儲存失敗：${err.message}`, 4500);
    }
    return false;
  } finally {
    state.cloudSyncInFlight = false;
    updateSubtitleSourceBadgeUI();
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

  if (cloudRes?.folderUrl) {
    state.cloudFolderUrl = cloudRes.folderUrl;
  }

  if (cloudHas && (!localHas || cloudRes.complete || cloudRes.cues.length >= localRec.cues.length)) {
    return {
      from: 'cloud',
      complete: Boolean(cloudRes.complete),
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
      complete: Boolean(localRec.complete),
      cues: localRec.cues,
      duration: Number(localRec.duration) || 0,
      detectedLang: localRec.detectedLang || '',
      chunkSec: Number(localRec.chunkSec) || 0,
      doneIndices: Array.isArray(localRec.doneIndices) ? localRec.doneIndices : [],
      needsCloudUpload: Boolean(isCloudConfigured(state.settings) && !cloudHas && localRec.complete),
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
  stopLocalRealtimePipeline();

  if (state.mode === 'capture') {
    state.liveQueue = [];
    if (state.audioCapture) {
      state.audioCapture.stop();
      state.audioCapture = null;
    }
    if (state.liveClient) {
      state.liveClient.disconnect(true);
      state.liveClient = null;
    }
    dom.audioMeterFill.style.width = '0%';
  }

  updatePauseButtonUI();
}

function applyImportedOrMatchedSubtitles({
  cues,
  source = 'imported', // 'imported' | 'cloud-complete' | 'local-complete'
  detectedLang = '',
  duration = 0,
  label = '',
  syncToCloud = false,
}) {
  if (!Array.isArray(cues) || cues.length === 0) return;

  // Immediately stop ALL realtime AI / scout / pre-translation pipelines (User Req #2: 匯入後不再即時生成!)
  haltAllAiPipelines();

  state.importedSubtitleLock = true;
  state.subtitleSource = source;
  state.localRealtimeEnabled = false;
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
    dom.audioBackdropSub.textContent = '✅ 已載入完整字幕檔（免即時生成・0 延遲精準同步）';
    updateLocalToolbarUI();
  }

  state.activeCueIndex = -1;
  state.activeSubRenderKey = '';
  renderTranscriptList();
  updateSubtitleSourceBadgeUI();
  syncSubtitleLoop();

  if (source === 'cloud-complete') {
    state.cloudSyncedCueCount = state.cues.length;
    setStatus('ready', `☁️ 雲端自動媒合成功・已匯入 ${state.cues.length} 句完整字幕（免即時生成）`);
    showToast(`☁️ 雲端自動媒合成功！已自動匯入 ${state.cues.length} 句字幕（免即時生成）`, 4200);
  } else if (source === 'local-complete') {
    setStatus('ready', `✅ 已載入完整字幕（${state.cues.length} 句・免即時生成）`);
    showToast(`⚡ 已自動匯入完整字幕快取（${state.cues.length} 句・免即時生成）`, 3600);
  } else {
    setStatus('ready', `📥 已匯入字幕檔「${label || 'SRT'}」（${state.cues.length} 句・已停用即時生成）`);
    showToast(`📥 已匯入 ${state.cues.length} 句字幕，已自動停用即時 AI 生成！`, 4200);
  }

  if (state.cacheKey) {
    saveSubtitleCache({ complete: true, syncCloud: syncToCloud });
  }
}

async function importSubtitleFromFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    let cues = parseSubtitleFile(text, file.name);
    if (!cues || cues.length === 0) {
      showToast('⚠️ 無法從這個檔案解析出有效字幕，請確認是標準 .srt / .vtt / .ass 檔', 4500);
      return;
    }

    // Auto-detect language: if imported subtitle file is foreign (Japanese/English/Korean/etc.),
    // automatically translate all lines into Chinese while preserving exact timestamps!
    if (cuesNeedChineseTranslation(cues)) {
      if (state.settings.apiKey) {
        setStatus('working', `🌐 偵測到外文字幕檔，自動翻譯成中文中（0/${cues.length} 句）...`);
        showToast(`🌐 偵測到外文字幕檔（共 ${cues.length} 句），自動翻譯成中文並保留原時間軸...`, 4500);
        cues = await translateCuesBatchToChinese({
          apiKey: state.settings.apiKey,
          model: state.settings.model,
          cues,
          targetLang: state.settings.targetLang,
          glossary: state.settings.glossary,
          onProgress: (done, total) => {
            setStatus('working', `🌐 外文字幕檔自動翻譯成中文中（${done}/${total} 句）...`);
          },
        });
      } else {
        showToast('偵測到外文字幕檔；設定 Gemini API Key 後匯入即自動全轉繁體中文！', 5000);
      }
    }

    const shouldSyncCloud = Boolean(state.cacheKey && isCloudConfigured(state.settings));
    applyImportedOrMatchedSubtitles({
      cues,
      source: 'imported',
      label: file.name,
      syncToCloud: shouldSyncCloud,
    });

    if (state.mode === 'empty') {
      state.pendingImportedSub = { cues: state.cues.slice(), label: file.name };
      dom.stageMeta.classList.remove('hidden');
      dom.toggleTranscriptBtn.classList.remove('hidden');
      dom.subZh.classList.remove('interim');
      dom.subZh.textContent = `📥 已匯入 ${cues.length} 句中文字幕！請載入影片檔或貼上網址即可同步播放`;
      dom.subOrig.textContent = '匯入字幕後將直接播放此字幕檔，不會啟動 AI 即時生成';
    } else if (shouldSyncCloud) {
      showToast(`📥 已匯入 ${cues.length} 句中文字幕並自動存至 Google Drive 綁定此影片！`, 4500);
    }
  } catch (err) {
    showToast(`匯入字幕失敗：${err.message}`, 4500);
  }
}

// ============================================================================
// Subtitle Merging, Active Sync & Transcript Rendering
// ============================================================================

function mergeCuesIntoState(newCues, rangeStart, rangeEnd) {
  // Replace cues strictly inside [rangeStart, rangeEnd) to allow clean re-translation
  const kept = state.cues.filter((c) => c.start < rangeStart - 0.1 || c.start >= rangeEnd - 0.1);
  const combined = kept.concat(newCues);
  combined.sort((a, b) => a.start - b.start);

  // Deduplicate overlapping boundary lines within 1.4s with same/similar translation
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

function appendLiveCue({
  original,
  translation,
  startSec = null,
  endSec = null,
  syncEpoch = null,
  updateDisplay = true,
}) {
  const cleanOrig = String(original || '').trim();
  const cleanTrans = String(translation || '').trim();
  const sourceForRescue = cleanTrans || cleanOrig;
  if (!sourceForRescue) return;

  // Never let untranslated foreign text (Japanese/Korean/English) leak onto the main Chinese subtitle line!
  const needsRescue = !cleanTrans || needsChineseTranslation(cleanTrans);
  if (needsRescue && state.settings.apiKey) {
    const myToken = state.sessionToken;
    const rescueSrc = cleanOrig && needsChineseTranslation(cleanOrig) ? cleanOrig : sourceForRescue;
    if (updateDisplay && cleanOrig && !state.syncTheaterActive) {
      dom.subOrig.textContent = cleanOrig;
      syncFloatingPip();
    }
    translateTextToChineseFast({
      apiKey: state.settings.apiKey,
      text: rescueSrc,
      targetLang: state.settings.targetLang,
      glossary: state.settings.glossary,
    })
      .then((zhText) => {
        if (myToken !== state.sessionToken) return;
        const finalZh = String(zhText || '').trim();
        if (!finalZh) return;
        commitChineseLiveCue({
          original: cleanOrig || (finalZh !== rescueSrc ? rescueSrc : ''),
          translation: finalZh,
          startSec,
          endSec,
          syncEpoch,
          updateDisplay,
        });
      })
      .catch(() => {});
    return;
  }

  commitChineseLiveCue({
    original: cleanOrig,
    translation: cleanTrans || cleanOrig,
    startSec,
    endSec,
    syncEpoch,
    updateDisplay,
  });
}

function commitChineseLiveCue({
  original,
  translation,
  startSec = null,
  endSec = null,
  syncEpoch = null,
  updateDisplay = true,
}) {
  let start;
  let end;
  if (typeof startSec === 'number' && Number.isFinite(startSec)) {
    start = Math.max(0, startSec);
    end = typeof endSec === 'number' && endSec > start ? endSec : start + 3.0;
  } else if (state.mode === 'local') {
    const cur = Number(dom.nativeVideo.currentTime) || 0;
    start = Math.max(0, cur - 2.0);
    end = cur + 1.0;
  } else {
    const elapsedSec = Math.max(0, (Date.now() - state.captureStartMs) / 1000);
    start = Math.max(0, elapsedSec - 2);
    end = elapsedSec + 2.0;
  }

  // If rescue translation arrived after delayed playhead already passed end, extend slightly so viewer doesn't miss it
  if (
    syncEpoch !== null &&
    state.syncTheaterActive &&
    state.syncDelayBuffer &&
    state.syncBufferReady &&
    syncEpoch === state.syncBufferEpoch
  ) {
    const nowPlay = state.syncDelayBuffer.currentTime;
    state.lastLeadMarginSec = start - nowPlay;
    if (end < nowPlay + 0.65) {
      end = Math.max(end, nowPlay + 2.1);
    }
    updateSyncLeadStatus();
  }

  const cue = {
    start: Number(start.toFixed(2)),
    end: Number(end.toFixed(2)),
    original: original || '',
    translation: translation || '',
    createdAt: Date.now(),
    syncEpoch: syncEpoch ?? null,
  };
  if (!cue.translation) return;
  state.cues.push(cue);
  if (state.mode === 'local') {
    state.cues.sort((a, b) => a.start - b.start);
  }
  if (state.cues.length > 800) {
    state.cues.shift();
  }
  state.lastTranslatedContext = cue.translation;
  if (updateDisplay && !state.syncTheaterActive) {
    dom.subZh.classList.remove('interim');
    dom.subZh.textContent = cue.translation;
    dom.subOrig.textContent = cue.original;
    syncFloatingPip();
    scheduleLiveSubtitleFade();
  }
  renderTranscriptList(true);
  if (state.mode === 'local') {
    saveSubtitleCache();
  } else if (state.mode === 'capture' && state.mediaIdentity) {
    state.liveCuesSinceCloudSync += 1;
    if (state.liveCuesSinceCloudSync >= 5) {
      state.liveCuesSinceCloudSync = 0;
      saveSubtitleCache({ complete: false, syncCloud: isCloudConfigured(state.settings) });
    }
  }
}

function renderTranscriptList(scrollToTop = false) {
  const query = (dom.transcriptSearch.value || '').trim().toLowerCase();
  const total = state.cues.length;
  dom.cueCountBadge.textContent = `${total} 句`;

  if (total === 0) {
    dom.transcriptList.innerHTML =
      '<div class="transcript-empty">載入影片後，已翻譯的雙語字幕會即時列在這裡。<br />最新字幕在最上方，點擊任一句即可跳轉！</div>';
    return;
  }

  // Always show NEWEST subtitle at the top, OLDEST at the bottom
  const indices = [];
  for (let i = 0; i < total; i++) indices.push(i);
  const isRealtimeOrder =
    state.mode === 'capture' || (state.mode === 'local' && state.localTranslateMode === 'realtime');
  if (isRealtimeOrder) {
    indices.sort((a, b) => {
      const ca = state.cues[a].createdAt || 0;
      const cb = state.cues[b].createdAt || 0;
      if (cb !== ca) return cb - ca;
      return b - a;
    });
  } else {
    indices.reverse();
  }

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
    dom.transcriptList.innerHTML = '<div class="transcript-empty">找不到符合關鍵字的字幕</div>';
  } else {
    dom.transcriptList.appendChild(frag);
    if (scrollToTop) {
      dom.transcriptList.scrollTop = 0;
    }
  }
}

function getCurrentPlayerTime() {
  if (state.mode === 'youtube' && state.ytPlayer && state.ytReady) {
    try {
      return Number(state.ytPlayer.getCurrentTime()) || 0;
    } catch {
      return 0;
    }
  }
  if (state.mode === 'local' || state.mode === 'direct' || state.mode === 'hls') {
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
  if (state.mode !== 'local' || state.localTranslateMode === 'realtime') {
    dom.localBufferBadge.classList.add('hidden');
    return;
  }
  if (state.importedSubtitleLock) {
    dom.localBufferBadge.classList.remove('hidden', 'buffering');
    dom.localBufferBadge.textContent = `✅ 完整字幕就緒（${state.cues.length} 句・免即時生成）`;
    return;
  }
  const nowSec = getCurrentPlayerTime();
  let coveredUntil = nowSec;
  if (state.localTranslateMode === 'lookahead' && state.localLookAheadEngine === 'scout') {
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
        ? `（分身預聽 ${formatTime(state.lookAheadScoutSec)}）`
        : '';
    dom.localBufferBadge.textContent = `⏳ 正在超前預譯${scoutHint}...`;
  }
}

function seekPlayerTo(seconds) {
  const target = Math.max(0, Number(seconds) || 0);
  if (state.mode === 'youtube' && state.ytPlayer && state.ytReady) {
    state.ytPlayer.seekTo(target, true);
    state.ytPlayer.playVideo();
    if (!state.importedSubtitleLock) {
      prioritizeChunkForTime(target);
    }
  } else if (state.mode === 'local' || state.mode === 'direct' || state.mode === 'hls') {
    dom.nativeVideo.currentTime = target;
    dom.nativeVideo.play().catch(() => {});
    if (!state.importedSubtitleLock) {
      if (state.mode === 'local' && state.localTranslateMode === 'lookahead' && state.localLookAheadEngine === 'scout') {
        handleLookAheadSeek(target);
      } else {
        prioritizeChunkForTime(target);
      }
    }
  }
}

function findCueIndexAtTime(t) {
  const cues = state.cues;
  if (cues.length === 0) return -1;
  // Binary search for last cue with start <= t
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

function findSyncCaptureCueIndexAtTime(t, epoch) {
  const cues = state.cues;
  let bestIdx = -1;
  let bestStart = -1;
  for (let i = cues.length - 1; i >= 0; i--) {
    const c = cues[i];
    if (c.syncEpoch !== epoch) continue;
    if (c.start <= t && t <= c.end + 0.25) {
      if (c.start >= bestStart) {
        bestStart = c.start;
        bestIdx = i;
      }
    }
  }
  return bestIdx;
}

function syncSubtitleLoop() {
  // Broadcast-Style 0.0s Sync Delay Theater for live Chrome Tab Capture!
  if (state.mode === 'capture' && state.syncTheaterActive && state.syncDelayBuffer) {
    if (!state.syncBufferReady) return;
    const nowSec = state.syncDelayBuffer.currentTime;
    const adjusted = nowSec + state.subtitleOffsetSec;
    const idx = findSyncCaptureCueIndexAtTime(adjusted, state.syncBufferEpoch);

    let renderKey = '';
    let nextZh = '';
    let nextOrig = '';
    let nextInterim = false;

    if (idx !== -1) {
      const cue = state.cues[idx];
      renderKey = `sync-cue:${idx}:${cue.start}:${cue.translation}`;
      nextZh = cue.translation;
      nextOrig = cue.original;
      nextInterim = false;
    } else if (
      state.liveBufferedInterim &&
      state.liveBufferedInterim.syncEpoch === state.syncBufferEpoch &&
      adjusted >= state.liveBufferedInterim.start &&
      adjusted <= state.liveBufferedInterim.start + 6.0 &&
      state.liveBufferedInterim.translation &&
      !needsChineseTranslation(state.liveBufferedInterim.translation)
    ) {
      renderKey = `sync-interim:${state.liveBufferedInterim.start}:${state.liveBufferedInterim.translation}`;
      nextZh = state.liveBufferedInterim.translation;
      nextOrig = state.liveBufferedInterim.original || '';
      nextInterim = true;
    } else {
      renderKey = 'sync:gap';
      nextZh = '';
      nextOrig = '';
      nextInterim = false;
    }

    if (renderKey !== state.activeSubRenderKey) {
      state.activeSubRenderKey = renderKey;
      dom.subZh.classList.toggle('interim', nextInterim);
      dom.subZh.textContent = nextZh;
      dom.subOrig.textContent = nextOrig;
      syncFloatingPip();
    }

    if (idx !== state.activeCueIndex) {
      state.activeCueIndex = idx;
      const prevEl = dom.transcriptList.querySelector('.cue-item.active');
      if (prevEl) prevEl.classList.remove('active');
      if (idx !== -1) {
        const nextEl = dom.transcriptList.querySelector(`.cue-item[data-index="${idx}"]`);
        if (nextEl) nextEl.classList.add('active');
      }
    }
    return;
  }

  if (state.mode !== 'youtube' && state.mode !== 'local' && state.mode !== 'direct' && state.mode !== 'hls') {
    return;
  }

  // Late-resolve YouTube duration if it wasn't available onReady
  if (state.mode === 'youtube' && state.ytPlayer && state.ytReady) {
    try {
      const d = Number(state.ytPlayer.getDuration()) || 0;
      if (d > 0 && Math.abs(d - state.duration) > 3) {
        state.duration = d;
        if (!state.importedSubtitleLock) {
          rebuildSegmentsPreservingDone();
        }
      }
    } catch {
      // ignore
    }
  }

  const nowSec = getCurrentPlayerTime();
  const adjusted = nowSec + state.subtitleOffsetSec;
  const idx = findCueIndexAtTime(adjusted);
  const isLocalRealtime = state.mode === 'local' && state.localTranslateMode === 'realtime' && !state.importedSubtitleLock;
  const isLocalScout =
    state.mode === 'local' &&
    state.localTranslateMode === 'lookahead' &&
    state.localLookAheadEngine === 'scout' &&
    !state.importedSubtitleLock;

  if (isLocalScout && state.lookAheadScout) {
    state.lookAheadScout.updateMainTime(nowSec);
  }
  if (state.mode === 'local' && !isLocalRealtime) {
    updateLocalBufferBadge();
  }

  // Build a deterministic render key so bottom subtitles ALWAYS update whenever cue, coverage, or status changes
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
  } else if (state.importedSubtitleLock) {
    renderKey = 'imported:gap';
    nextZh = '';
    nextOrig = '';
    nextInterim = false;
  } else if (isLocalScout) {
    if (isTimeCoveredByLookAhead(adjusted)) {
      renderKey = 'scout:covered';
      nextZh = '';
      nextOrig = '';
      nextInterim = false;
    } else if (state.localRealtimeEnabled) {
      const bucket = Math.floor(nowSec / 3);
      renderKey = `scout:buffering:${bucket}`;
      nextZh = `⏳ 超前分身正在預譯 ${formatTime(nowSec)} 附近語音，數秒後即 0 延遲同步...`;
      nextOrig = '（可稍微暫停 5 秒讓前段先緩衝，或繼續播放自動追上）';
      nextInterim = true;
    } else {
      renderKey = 'scout:paused';
      nextZh = '';
      nextOrig = '';
      nextInterim = false;
    }
  } else if (!isLocalRealtime) {
    const curSeg = getSegmentAtTime(nowSec);
    if (curSeg && curSeg.status === 'active') {
      renderKey = `seg:active:${curSeg.index}`;
      nextZh = `⏳ AI 正在翻譯此段語音（${formatTime(curSeg.start)}–${formatTime(curSeg.end)}）...`;
      nextOrig = '完成後字幕將自動同步顯示';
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
    syncFloatingPip();
  }

  if (idx !== state.activeCueIndex) {
    state.activeCueIndex = idx;
    // Highlight active item in sidebar without rebuilding DOM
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

  // Ensure upcoming chunks stay queued if user scrubbed ahead
  if (!state.importedSubtitleLock && !state.pretransPaused && !state.pretransRunning && state.segments.length > 0) {
    const nextIdx = pickNextSegmentToTranslate(nowSec);
    if (nextIdx !== -1) {
      runPreTranslationLoop(state.sessionToken);
    }
  }
}

// ============================================================================
// Progressive Background Pre-Translation Scheduler
// ============================================================================

function initSegments(durationSec, cachedDoneIndices = [], statusMap = null) {
  const chunkSec = Number(state.settings.chunkSec) || 45;
  // Fast warm-start: Segment 0 is 25s (or chunkSec if smaller) so first synced subtitles appear in ~3s!
  const firstChunkSec = Math.min(25, chunkSec);
  const effectiveDur = durationSec > 0 ? durationSec : firstChunkSec + chunkSec * 7;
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

function rebuildSegmentsPreservingDone() {
  const statusMap = new Map();
  for (const s of state.segments) {
    if (s.status === 'done' || s.status === 'active' || s.status === 'error') {
      statusMap.set(s.index, s.status);
    }
  }
  initSegments(state.duration, [], statusMap);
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
        ? '已預譯'
        : seg.status === 'active'
          ? '翻譯中'
          : seg.status === 'error'
            ? '失敗（點擊重試）'
            : '待預譯';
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
  if (state.segments.length === 0 || state.importedSubtitleLock) return -1;
  const curSeg = getSegmentAtTime(playheadSec);
  const curIdx = curSeg ? curSeg.index : 0;
  const mode = state.fullSubGenActive || state.settings.autoGenerateFullSub ? 'full' : state.settings.prefetchMode || 'ahead3';

  // Always prioritize current playhead chunk first!
  if (state.segments[curIdx] && state.segments[curIdx].status === 'pending') {
    return curIdx;
  }
  if (mode === 'manual') {
    return -1;
  }

  // In full-subtitle mode, scan forward from playhead to end, then fill any earlier chunks [0..curIdx-1]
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
  if (state.importedSubtitleLock || state.pretransPaused || !state.settings.apiKey) return;
  const seg = getSegmentAtTime(sec);
  if (seg && seg.status === 'pending' && !state.pretransRunning) {
    runPreTranslationLoop(state.sessionToken);
  }
}

async function runPreTranslationLoop(token) {
  if (state.pretransRunning || state.importedSubtitleLock) return;
  if (!state.settings.apiKey) {
    dom.pretransStatusText.textContent = '請先設定 Gemini API Key 以啟用自動翻譯字幕';
    setStatus('error', '影片已就緒・請設定 Gemini API Key 開始翻譯');
    if (state.cues.length === 0) {
      dom.subZh.classList.remove('interim');
      dom.subZh.textContent = '影片已就緒！點右上角 ⚙️ 貼上 Gemini API Key 或直接點「📥 匯入字幕」';
      dom.subOrig.textContent = '（若已在「隨身口譯官」設定過金鑰，在 GitHub Pages 線上版會自動沿用）';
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
      const prefix = state.fullSubGenActive ? `✨ 自動產生完整字幕檔（${pct}%・${doneCount}/${totalCount}段）：` : '⚡ 並發預譯中：';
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
      !state.importedSubtitleLock &&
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

        if (state.mode === 'youtube' && state.source?.canonicalUrl) {
          result = await translateYouTubeSegment({
            apiKey: state.settings.apiKey,
            model: state.settings.model,
            youtubeUrl: state.source.canonicalUrl,
            startSec: seg.start,
            endSec: overlapEnd,
            targetLang: state.settings.targetLang,
            glossary: state.settings.glossary,
            previousContext: state.lastTranslatedContext,
            signal: controller.signal,
          });
        } else if (state.mode === 'local' && state.mp4Extractor) {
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
        } else if (state.mode === 'local' && state.decodedLocalAudio) {
          const wavBase64 = sliceLocalAudioToWavBase64(state.decodedLocalAudio, seg.start, overlapEnd);
          if (wavBase64 === null) {
            result = { endOfVideo: true, cues: [] };
          } else if (wavBase64 === '') {
            // Pure silence segment -> skip API call cleanly ($0)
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

        if (token !== state.sessionToken || myRunId !== state.pretransRunId || state.importedSubtitleLock) break;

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

        // Periodic checkpoint to Google Drive every 4 completed segments so partial work is never lost!
        state.segsSinceCloudSync += 1;
        if (state.segsSinceCloudSync >= 4 && isCloudConfigured(state.settings)) {
          state.segsSinceCloudSync = 0;
          syncCurrentSubtitlesToCloud({ complete: false, silent: true });
        }

        // Immediately refresh current subtitle display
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
      !state.importedSubtitleLock &&
      !stopReasonFatal
    ) {
      const allDone = state.segments.length > 0 && state.segments.every((s) => s.status === 'done');
      if (allDone) {
        state.fullSubGenActive = false;
        state.importedSubtitleLock = true;
        state.subtitleSource = isCloudConfigured(state.settings) ? 'cloud-complete' : 'local-complete';
        dom.pretransStatusText.textContent = isCloudConfigured(state.settings)
          ? '✅ 完整字幕檔產生完成並已自動同步至雲端！之後開啟將自動匯入、免再生成'
          : '✅ 全片完整字幕檔產生完成！可點「⬇ .SRT」下載，或設定 Google Drive 自動存雲端';
        setStatus('ready', `✅ 完整字幕已就緒（共 ${state.cues.length} 句・免即時生成）`);
        saveSubtitleCache({ complete: true, syncCloud: true });
        if (isCloudConfigured(state.settings)) {
          showToast(`🎉 完整字幕檔產生完成（${state.cues.length} 句），已自動存至 Google Drive 雲端！`, 5000);
        } else {
          showToast(`🎉 完整字幕檔產生完成（${state.cues.length} 句），之後開啟本影片將直接載入！`, 4500);
        }
      } else if (state.segments.length > 0) {
        const doneCount = state.segments.filter((s) => s.status === 'done').length;
        dom.pretransStatusText.textContent = '✅ 目前區段已預譯完成（繼續播放將自動往後並發預譯）';
        setStatus('ready', `已預譯 ${doneCount}/${state.segments.length} 段（0 延遲同步中）`);
      }
      updateLocalBufferBadge();
      updateSubtitleSourceBadgeUI();
    }
  } finally {
    if (state.pretransRunId === myRunId) {
      state.pretransRunning = false;
      updateSubtitleSourceBadgeUI();
    }
  }
}

function updatePauseButtonUI() {
  dom.pretransPauseBtn.textContent = state.pretransPaused ? '▶ 繼續預譯' : '⏸ 暫停預譯';
  dom.pretransPauseBtn.classList.toggle('active', state.pretransPaused);
}

// ============================================================================
// Player Lifecycle & Mode Switching
// ============================================================================

function resetCurrentSession() {
  state.sessionToken += 1;
  abortAllPretransControllers();
  state.pretransRunning = false;
  state.pretransPaused = false;
  updatePauseButtonUI();

  stopLocalLookAheadPipeline();
  stopTabCaptureInternal();

  if (state.hlsInstance) {
    try {
      state.hlsInstance.destroy();
    } catch {
      // ignore
    }
    state.hlsInstance = null;
  }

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
  state.liveStreamSeq = 0;
  state.liveLatestDisplayedSeq = 0;
  state.mediaIdentity = null;
  state.subtitleSource = 'none';
  state.importedSubtitleLock = false;
  state.fullSubGenActive = false;
  state.cloudSyncedCueCount = 0;
  state.cloudSyncInFlight = false;
  state.scoutSlicesSinceCloudSync = 0;
  state.segsSinceCloudSync = 0;

  if (state.ytPlayer && state.ytReady) {
    try {
      state.ytPlayer.stopVideo();
    } catch {
      // ignore
    }
  }

  dom.nativeVideo.pause();
  dom.nativeVideo.removeAttribute('src');
  dom.nativeVideo.load();
  dom.nativeVideo.classList.remove('audio-only');
  dom.embedIframe.src = 'about:blank';

  dom.emptyStage.classList.add('hidden');
  dom.ytPlayerHost.classList.add('hidden');
  dom.audioFileBackdrop.classList.add('hidden');
  dom.audioDisc.classList.remove('playing');
  dom.nativeVideo.classList.add('hidden');
  dom.embedIframe.classList.add('hidden');
  dom.captureStage.classList.add('hidden');
  dom.webpageFallback.classList.add('hidden');
  dom.captureToolbar.classList.add('hidden');
  dom.localMediaToolbar.classList.add('hidden');
  dom.localBufferBadge.classList.add('hidden');
  dom.localAudioMeterFill.style.width = '0%';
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

let ytApiPromise = null;
function ensureYouTubeIframeAPI() {
  if (window.YT && typeof window.YT.Player === 'function') {
    return Promise.resolve(window.YT);
  }
  if (ytApiPromise) return ytApiPromise;

  ytApiPromise = new Promise((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      if (typeof prev === 'function') prev();
      resolve(window.YT);
    };
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    tag.async = true;
    tag.onerror = () => reject(new Error('無法載入 YouTube 播放器元件'));
    document.head.appendChild(tag);
  });
  return ytApiPromise;
}

async function fetchYouTubeTitle(canonicalUrl) {
  try {
    const resp = await fetch(`https://noembed.com/embed?url=${encodeURIComponent(canonicalUrl)}`);
    if (!resp.ok) return '';
    const data = await resp.json();
    return String(data.title || '').trim();
  } catch {
    return '';
  }
}

async function loadFromUrl(rawInput, { providedTitle = '' } = {}) {
  const parsed = parseVideoSource(rawInput);
  if (parsed.type === 'empty' || parsed.type === 'invalid') {
    showToast(parsed.error);
    return;
  }

  resetCurrentSession();
  state.source = parsed;
  dom.stageMeta.classList.remove('hidden');
  dom.toggleTranscriptBtn.classList.remove('hidden');
  dom.platformBadge.textContent = parsed.platformLabel;
  dom.videoTitle.textContent = providedTitle || parsed.canonicalUrl;

  if (parsed.type === 'youtube') {
    await mountYouTubePlayer(parsed, providedTitle);
    return;
  }

  if (parsed.type === 'direct' || parsed.type === 'hls') {
    await mountDirectOrHlsVideo(parsed);
    return;
  }

  if (parsed.type === 'embed') {
    state.mode = 'embed';
    dom.embedIframe.src = parsed.embedUrl;
    dom.embedIframe.classList.remove('hidden');
    dom.subZh.textContent = `已鎖定 ${parsed.platformLabel} 主影片！`;
    dom.subOrig.textContent = '此平台受瀏覽器跨域限制無法直接抽音，請點上方「🖥️ 擷取 Chrome 分頁即時翻」（選目前分頁並勾選音訊）即可開始即時中文字幕！';
    setStatus('ready', `已載入 ${parsed.platformLabel} 主影片（可搭配分頁擷取即時翻譯）`);
    return;
  }

  // Generic webpage -> check cloud subtitle vault for URL + guide to 2-step Floating Subtitle Bar!
  state.mode = 'webpage';
  state.captureSourceUrl = parsed.url;
  const webIdentity = await computeUrlMediaIdentity(parsed, state.settings.targetLang);
  state.mediaIdentity = webIdentity;
  state.cacheKey = webIdentity.mediaKey;

  dom.webpageFallback.classList.remove('hidden');
  dom.openOriginalPageLink.href = parsed.url;
  dom.webpageFallbackDesc.textContent = `此網站（${parsed.platformLabel}）禁止外部嵌入，且切換分頁時常會自動暫停。改用「📺 3 秒同步緩衝劇院」可自動把原分頁靜音、畫面與聲音緩衝 3 秒，讓 AI 提前翻完、實現真正 0.0 秒精準對嘴！`;
  dom.subZh.textContent = '點上方「📺 開啟原網頁＋3 秒對嘴劇院」，享受 0.0 秒精準對嘴中文字幕！';
  dom.subOrig.textContent = '原網頁留在後方絕不自動暫停；劇院內隨時可一鍵切回輕量字幕條或切換 AI 模型';
  setStatus('ready', `已準備 3 秒對嘴同步劇院：${parsed.platformLabel}`);

  // Auto-match Cloud Subtitle Vault in case this URL already has saved subtitles
  lookupBestCachedSubtitle(webIdentity).then((matched) => {
    if (!matched || matched.cues.length === 0 || state.mode !== 'webpage') return;
    state.cues = matched.cues;
    renderTranscriptList();
    updateSubtitleSourceBadgeUI();
    showToast(`☁️ 此網址在雲端已有 ${matched.cues.length} 句歷史字幕紀錄（列於右側時間軸，可隨時匯出 .SRT）`, 4800);
  });
}

async function mountYouTubePlayer(parsed, providedTitle) {
  const myToken = state.sessionToken;
  state.mode = 'youtube';
  const identity = await computeUrlMediaIdentity(parsed, state.settings.targetLang);
  if (myToken !== state.sessionToken) return;
  state.mediaIdentity = identity;
  state.cacheKey = identity.mediaKey;
  dom.ytPlayerHost.classList.remove('hidden');

  setStatus('working', isCloudConfigured(state.settings) ? '☁️ 正在比對雲端字幕庫與載入 YouTube 主影片...' : '正在載入 YouTube 主影片...');
  dom.subZh.classList.add('interim');
  dom.subZh.textContent = isCloudConfigured(state.settings)
    ? '☁️ 正在比對 Google Drive 雲端字幕庫...'
    : '正在載入影片與準備 AI 字幕翻譯...';
  dom.subOrig.textContent = '';
  updateSubtitleSourceBadgeUI();

  if (!providedTitle) {
    fetchYouTubeTitle(parsed.canonicalUrl).then((t) => {
      if (t && state.source?.videoId === parsed.videoId) {
        dom.videoTitle.textContent = t;
      }
    });
  }

  // 1. If user pre-imported a .srt before pasting URL, attach it directly & skip AI!
  let matchedComplete = false;
  if (state.pendingImportedSub && state.pendingImportedSub.cues.length > 0) {
    const pending = state.pendingImportedSub;
    state.pendingImportedSub = null;
    matchedComplete = true;
    applyImportedOrMatchedSubtitles({
      cues: pending.cues,
      source: 'imported',
      label: pending.label,
      syncToCloud: isCloudConfigured(state.settings),
    });
  } else {
    // Auto-match against Cloud Subtitle Vault + IndexedDB local cache!
    const matched = await lookupBestCachedSubtitle(identity, `yt_${parsed.videoId}_${state.settings.targetLang}`);
    if (myToken !== state.sessionToken) return;

    if (matched && matched.cues.length > 0) {
      if (matched.complete) {
        matchedComplete = true;
        applyImportedOrMatchedSubtitles({
          cues: matched.cues,
          source: matched.from === 'cloud' ? 'cloud-complete' : 'local-complete',
          detectedLang: matched.detectedLang,
          duration: matched.duration,
          syncToCloud: Boolean(matched.needsCloudUpload),
        });
      } else {
        state.cues = matched.cues;
        state.duration = matched.duration || 0;
        if (matched.detectedLang) updateLangBadge(matched.detectedLang);
        const doneIdx = matched.chunkSec === state.settings.chunkSec ? matched.doneIndices || [] : [];
        initSegments(state.duration, doneIdx);
        renderTranscriptList();
        showToast(
          matched.from === 'cloud'
            ? `☁️ 已載入雲端部分字幕（${state.cues.length} 句），將自動接續補完剩餘段落`
            : `⚡ 已載入本機部分字幕（${state.cues.length} 句），將自動接續補完剩餘段落`,
          3600
        );
      }
    }
  }

  try {
    const YT = await ensureYouTubeIframeAPI();
    if (myToken !== state.sessionToken) return;

    const onPlayerReady = (durSec) => {
      if (myToken !== state.sessionToken) return;
      if (durSec > 0) state.duration = durSec;
      if (state.importedSubtitleLock || matchedComplete) {
        updateSubtitleSourceBadgeUI();
        return;
      }
      if (state.segments.length === 0) initSegments(state.duration, []);
      else rebuildSegmentsPreservingDone();
      if (state.settings.autoGenerateFullSub || state.settings.prefetchMode !== 'manual') {
        state.fullSubGenActive = Boolean(state.settings.autoGenerateFullSub || state.settings.prefetchMode === 'full');
        runPreTranslationLoop(myToken);
      }
    };

    if (state.ytPlayer && state.ytReady) {
      state.ytPlayer.loadVideoById({
        videoId: parsed.videoId,
        startSeconds: parsed.startTime || 0,
      });
      setTimeout(() => {
        if (myToken !== state.sessionToken) return;
        const dur = Number(state.ytPlayer.getDuration()) || 0;
        onPlayerReady(dur);
      }, 900);
    } else {
      dom.ytPlayerHost.innerHTML = '<div id="ytInnerPlayer"></div>';
      state.ytReady = false;
      state.ytPlayer = new YT.Player('ytInnerPlayer', {
        width: '100%',
        height: '100%',
        videoId: parsed.videoId,
        playerVars: {
          autoplay: 0,
          rel: 0,
          modestbranding: 1,
          playsinline: 1,
          start: parsed.startTime || 0,
        },
        events: {
          onReady: (ev) => {
            state.ytReady = true;
            if (myToken !== state.sessionToken) return;
            try {
              ev.target.setPlaybackRate(Number(state.settings.playbackRate) || 1);
            } catch {
              // ignore
            }
            const d = Number(ev.target.getDuration()) || 0;
            const title = ev.target.getVideoData?.()?.title;
            if (title && !providedTitle) dom.videoTitle.textContent = title;
            onPlayerReady(d);
          },
          onError: (ev) => {
            showToast(`YouTube 播放器回報錯誤（代碼 ${ev.data}），若該片禁止嵌入可改用「擷取分頁」`, 5000);
          },
        },
      });
    }
  } catch (err) {
    setStatus('error', err.message);
    showToast(err.message);
  }
}

async function mountDirectOrHlsVideo(parsed) {
  const myToken = state.sessionToken;
  state.mode = parsed.type;
  const identity = await computeUrlMediaIdentity(parsed, state.settings.targetLang);
  if (myToken !== state.sessionToken) return;
  state.mediaIdentity = identity;
  state.cacheKey = identity.mediaKey;
  dom.nativeVideo.classList.remove('hidden');

  if (parsed.type === 'hls') {
    if (dom.nativeVideo.canPlayType('application/vnd.apple.mpegurl')) {
      dom.nativeVideo.src = parsed.url;
    } else {
      try {
        await loadScriptOnce('https://cdn.jsdelivr.net/npm/hls.js@1/dist/hls.min.js');
        if (window.Hls && window.Hls.isSupported()) {
          const hls = new window.Hls();
          hls.loadSource(parsed.url);
          hls.attachMedia(dom.nativeVideo);
          state.hlsInstance = hls;
        } else {
          showToast('此瀏覽器不支援 HLS 播放');
        }
      } catch {
        showToast('無法載入 HLS 串流解碼器');
      }
    }
  } else {
    dom.nativeVideo.src = parsed.url;
  }

  if (state.pendingImportedSub && state.pendingImportedSub.cues.length > 0) {
    const pending = state.pendingImportedSub;
    state.pendingImportedSub = null;
    applyImportedOrMatchedSubtitles({
      cues: pending.cues,
      source: 'imported',
      label: pending.label,
      syncToCloud: isCloudConfigured(state.settings),
    });
    return;
  }

  const matched = await lookupBestCachedSubtitle(identity);
  if (myToken !== state.sessionToken) return;
  if (matched && matched.cues.length > 0) {
    applyImportedOrMatchedSubtitles({
      cues: matched.cues,
      source: matched.from === 'cloud' ? 'cloud-complete' : 'local-complete',
      detectedLang: matched.detectedLang,
      duration: matched.duration,
      syncToCloud: Boolean(matched.needsCloudUpload),
    });
    return;
  }

  dom.subZh.textContent = '影片已就緒！可直接「📥 匯入字幕」或點擊「🖥️ 擷取分頁即時翻」上中文字幕';
  dom.subOrig.textContent = '（若要自動產生完整字幕檔並存雲端，建議使用 YouTube 網址或「📁 讀取影音檔」）';
  setStatus('ready', `已載入 ${parsed.platformLabel}`);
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
  const mode = state.localTranslateMode;
  const isRealtime = mode === 'realtime';
  const isLookAhead = mode === 'lookahead';

  dom.localTranslateModeSelect.value = mode;
  dom.localLiveEngineSelect.value = state.settings.liveEngine || 'vad';
  dom.localLiveEngineSelect.classList.toggle('hidden', !isRealtime);
  dom.localRealtimeToggleBtn.classList.toggle('hidden', mode === 'pretranslate');
  dom.localRealtimeToggleBtn.classList.toggle('active', state.localRealtimeEnabled);

  if (isLookAhead) {
    dom.localRealtimeToggleBtn.textContent = state.localRealtimeEnabled ? '🚀 超前預譯：開' : '⏸ 超前預譯：關';
  } else {
    dom.localRealtimeToggleBtn.textContent = state.localRealtimeEnabled ? '🎙️ 即時翻譯：開' : '⏸ 即時翻譯：關';
  }

  const isPlaying = !dom.nativeVideo.paused && !dom.nativeVideo.ended;
  if (state.importedSubtitleLock) {
    dom.localLiveDot.classList.add('paused');
    dom.localModeLabel.textContent =
      state.subtitleSource === 'cloud-complete'
        ? '☁️ 已自動匯入雲端完整字幕（免即時生成・$0 費用）'
        : state.subtitleSource === 'imported'
          ? '📥 已匯入外掛字幕檔（免即時生成・$0 費用）'
          : '✅ 完整字幕已就緒（免即時生成・$0 費用）';
    dom.localRealtimeToggleBtn.classList.add('hidden');
  } else if (mode === 'pretranslate') {
    dom.localLiveDot.classList.toggle('paused', state.pretransPaused);
    dom.localModeLabel.textContent = '整檔高速並發產生完整字幕（0 延遲）';
  } else if (isLookAhead) {
    if (!state.localRealtimeEnabled) {
      dom.localLiveDot.classList.add('paused');
      dom.localModeLabel.textContent = '超前預譯已暫停（已譯段落仍 0 延遲同步）';
    } else if (state.localLookAheadEngine === 'mp4') {
      dom.localLiveDot.classList.toggle('paused', state.pretransPaused);
      dom.localModeLabel.textContent = '⚡ MP4 高速串流抽音・背景自動產生完整字幕中';
    } else if (state.localLookAheadEngine === 'memory') {
      dom.localLiveDot.classList.toggle('paused', state.pretransPaused);
      dom.localModeLabel.textContent = '🚀 快速音軌並發・背景自動產生完整字幕中';
    } else if (state.localLookAheadEngine === 'scout') {
      dom.localLiveDot.classList.toggle('paused', state.lookAheadLeadPaused && !isPlaying);
      dom.localModeLabel.textContent = state.fullSubGenActive
        ? '🚀 隱藏分身全片掃描產生完整字幕中'
        : state.lookAheadLeadPaused
          ? '🚀 超前緩衝充足（0 延遲對嘴同步）'
          : '🚀 隱藏分身超前預聽中（0 延遲同步）';
    } else {
      dom.localLiveDot.classList.add('paused');
      dom.localModeLabel.textContent = '超前同步預譯就緒（0 延遲）';
    }
  } else if (!state.localRealtimeEnabled) {
    dom.localLiveDot.classList.add('paused');
    dom.localModeLabel.textContent = '即時翻譯已暫停';
  } else if (isPlaying) {
    dom.localLiveDot.classList.remove('paused');
    dom.localModeLabel.textContent =
      state.settings.liveEngine === 'live' ? '🚀 3.8 Live 極速同傳中' : '⚡ 影音檔極速串流聽譯中';
  } else {
    dom.localLiveDot.classList.add('paused');
    dom.localModeLabel.textContent = '即時串流就緒（按播放即開始）';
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
  dom.localAudioMeterFill.style.width = '0%';
}

function handleLookAheadSeek(targetSec) {
  if (state.mode !== 'local' || state.localTranslateMode !== 'lookahead' || state.localLookAheadEngine !== 'scout') {
    return;
  }
  if (!state.lookAheadScout || !state.localRealtimeEnabled) return;

  const target = Math.max(0, Number(targetSec) || 0);
  const coveredUntil = getCoveredContiguousUntil(target);
  const leadFromTarget = coveredUntil - target;
  // If user jumped to an untranslated region and scout isn't already scanning right here, re-aim scout immediately!
  const scoutNear = state.lookAheadScoutSec >= target - 1 && state.lookAheadScoutSec <= target + 12;
  if (leadFromTarget < 12 && !scoutNear) {
    state.lookAheadQueue = [];
    state.lookAheadScout.jumpTo(target).catch(() => {});
    updateLocalBufferBadge();
  }
}

async function startLocalScoutPipeline(startSec = null, { fullScan = null } = {}) {
  if (state.mode !== 'local' || !state.localObjectUrl || state.importedSubtitleLock) return;
  if (!state.settings.apiKey) {
    dom.apiKeyBanner.classList.remove('hidden');
    return;
  }

  stopLocalRealtimePipeline();
  stopLocalLookAheadPipeline();
  abortAllPretransControllers();
  state.pretransRunning = false;
  state.localLookAheadEngine = 'scout';
  const wantFullScan = typeof fullScan === 'boolean' ? fullScan : Boolean(state.settings.autoGenerateFullSub || state.fullSubGenActive);
  state.fullSubGenActive = wantFullScan;
  state.subtitleSource = wantFullScan ? 'ai-generating' : 'ai-live';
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
    onLevel: (lvl) => {
      dom.localAudioMeterFill.style.width = `${Math.round(lvl * 100)}%`;
    },
    onProgress: (info) => {
      if (myToken !== state.sessionToken) return;
      state.lookAheadScoutSec = info.scoutSec;
      state.lookAheadLeadPaused = info.leadPaused;
      updateLocalToolbarUI();
    },
    onSlice: (slice) => {
      if (myToken !== state.sessionToken || state.mode !== 'local' || state.localTranslateMode !== 'lookahead' || state.importedSubtitleLock) return;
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
      // Wait briefly for in-flight scout slices to finish, then seal & upload complete subtitle!
      const finalizeWhenDrained = () => {
        if (myToken !== state.sessionToken || state.mode !== 'local') return;
        if (state.lookAheadInFlight > 0 || state.lookAheadQueue.length > 0) {
          setTimeout(finalizeWhenDrained, 600);
          return;
        }
        state.fullSubGenActive = false;
        state.importedSubtitleLock = true;
        state.subtitleSource = isCloudConfigured(state.settings) ? 'cloud-complete' : 'local-complete';
        stopLocalLookAheadPipeline();
        saveSubtitleCache({ complete: true, syncCloud: true });
        updateLocalToolbarUI();
        updateSubtitleSourceBadgeUI();
        setStatus('ready', `✅ 全片字幕產生完成（${state.cues.length} 句・已停用即時生成）`);
        showToast(
          isCloudConfigured(state.settings)
            ? `🎉 全片字幕掃描完成（${state.cues.length} 句）並已自動存至 Google Drive 雲端！`
            : `🎉 全片字幕掃描完成（${state.cues.length} 句），之後開啟將自動載入！`,
          5000
        );
      };
      setTimeout(finalizeWhenDrained, 500);
    },
  });

  state.lookAheadScout = scout;
  updateLocalToolbarUI();
  setStatus('working', '🚀 隱藏超前分身啟動中（領先 15～50 秒預譯，達成 0 延遲同步）...');

  try {
    await scout.start(state.localObjectUrl, startPoint, {
      mainRate: Number(state.settings.playbackRate) || 1,
    });
    if (myToken !== state.sessionToken) {
      scout.stop();
      return;
    }
    if (!state.localRealtimeEnabled) {
      scout.setUserPaused(true);
    }
    setStatus('ready', '🚀 超前同步預譯進行中（不限檔案大小・0 延遲對嘴同步）');
    updateLocalToolbarUI();
  } catch (err) {
    if (myToken !== state.sessionToken) return;
    showToast(`超前分身啟動失敗（${err.message}），自動切換為極速串流即時模式`, 5000);
    state.localTranslateMode = 'realtime';
    state.localLookAheadEngine = 'none';
    updateLocalToolbarUI();
    if (!dom.nativeVideo.paused) {
      await startLocalMediaRealtimePipeline();
    }
  }
}

async function drainLookAheadQueue(token) {
  if (
    token !== state.sessionToken ||
    state.mode !== 'local' ||
    state.localTranslateMode !== 'lookahead' ||
    state.localLookAheadEngine !== 'scout' ||
    !state.localRealtimeEnabled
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
    if (token !== state.sessionToken || myEpoch !== state.lookAheadEpoch || state.mode !== 'local' || state.importedSubtitleLock) return;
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
      const msg = redactSecrets(err.message || '超前預譯失敗');
      setStatus('error', `超前預譯錯誤：${msg}`);
      if (err.status === 401 || err.status === 403 || err.status === 429) {
        state.localRealtimeEnabled = false;
        state.lookAheadScout?.setUserPaused(true);
        showToast(`API 錯誤已暫停超前預譯：${msg}`, 5000);
        updateLocalToolbarUI();
      }
    }
  } finally {
    state.lookAheadInFlight -= 1;
    drainLookAheadQueue(token);
  }
}

async function startLocalLookAheadPipeline({ cachedDoneIndices = [] } = {}) {
  if (state.mode !== 'local' || !state.localFile || state.importedSubtitleLock) return;
  if (!state.settings.apiKey) {
    setStatus('error', '檔案已載入・請先設定 Gemini API Key 或點「📥 匯入字幕」');
    dom.subZh.classList.remove('interim');
    dom.subZh.textContent = '影音檔已載入！點右上角 ⚙️ 設定 Gemini API Key 即可自動產生字幕，或直接「📥 匯入字幕」';
    dom.subOrig.textContent = '';
    dom.apiKeyBanner.classList.remove('hidden');
    return;
  }

  const myToken = state.sessionToken;
  const file = state.localFile;

  // Engine 1 (BEST for MP4/MOV/M4V/M4A of ANY size — even 5GB 2.5-hour videos!):
  // Zero-RAM Streaming MP4 Audio Extractor -> 3-way concurrent full subtitle generation at 50x+ realtime!
  if (!state.mp4Extractor) {
    try {
      const extractor = await Mp4AudioExtractor.fromFile(file);
      if (myToken !== state.sessionToken || state.importedSubtitleLock) {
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
    stopLocalRealtimePipeline();
    stopLocalLookAheadPipeline();
    state.localLookAheadEngine = 'mp4';
    state.fullSubGenActive = Boolean(state.settings.autoGenerateFullSub || state.settings.prefetchMode === 'full');
    initSegments(state.duration || dom.nativeVideo.duration || 0, cachedDoneIndices);
    state.pretransPaused = !state.localRealtimeEnabled;
    updatePauseButtonUI();
    updateLocalToolbarUI();
    updateSubtitleSourceBadgeUI();
    if (!state.pretransPaused) {
      runPreTranslationLoop(myToken);
    }
    return;
  }

  // Engine 2: Non-MP4 files <= 120MB (MP3/WAV/OGG/FLAC/small WEBM/MKV) -> instant memory decode + 3-way concurrent!
  if (state.decodedLocalAudio || (file.size > 0 && file.size <= LOCAL_MEMORY_DECODE_AUTO_CAP)) {
    if (!state.decodedLocalAudio) {
      setStatus('working', '⚡ 正在快速提取音軌，馬上開始 0 延遲並發產生完整字幕...');
      dom.subZh.classList.add('interim');
      dom.subZh.textContent = '⚡ 正在快速解析音軌，約 3 秒後即自動產生完整字幕並 0 延遲同步...';
      dom.subOrig.textContent = '（完成後將自動儲存至雲端，下次開啟即自動匯入、免重翻）';

      try {
        const decoded = await decodeLocalMediaAudio(file, LOCAL_MEMORY_DECODE_AUTO_CAP);
        if (myToken !== state.sessionToken || state.localTranslateMode !== 'lookahead' || state.importedSubtitleLock) return;
        state.decodedLocalAudio = decoded;
        state.duration = decoded.duration;
      } catch {
        if (myToken !== state.sessionToken || state.localTranslateMode !== 'lookahead' || state.importedSubtitleLock) return;
        await startLocalScoutPipeline(null, { fullScan: Boolean(state.settings.autoGenerateFullSub) });
        return;
      }
    }

    stopLocalRealtimePipeline();
    stopLocalLookAheadPipeline();
    state.localLookAheadEngine = 'memory';
    state.fullSubGenActive = Boolean(state.settings.autoGenerateFullSub || state.settings.prefetchMode === 'full');
    initSegments(state.duration || dom.nativeVideo.duration || 0, cachedDoneIndices);
    state.pretransPaused = !state.localRealtimeEnabled;
    updatePauseButtonUI();
    updateLocalToolbarUI();
    updateSubtitleSourceBadgeUI();
    if (!state.pretransPaused) {
      runPreTranslationLoop(myToken);
    }
    return;
  }

  // Engine 3: Non-MP4 large file (>120MB MKV/WEBM/AVI) -> Hidden Look-Ahead Scout (continuous full-scan when enabled!)
  dom.subZh.classList.add('interim');
  dom.subZh.textContent = '🚀 已啟動「隱藏超前分身」掃描產生完整字幕中...';
  dom.subOrig.textContent = '免等待整檔載入！可直接按播放，完成後將自動存至雲端、下次開啟即自動匯入';
  await startLocalScoutPipeline(null, { fullScan: Boolean(state.settings.autoGenerateFullSub) });
}

async function startFullSubtitleGeneration({ forceRestart = false } = {}) {
  if (state.mode !== 'youtube' && state.mode !== 'local') {
    showToast('請先載入 YouTube 網址或本機影音檔，即可一鍵產生完整字幕檔');
    return;
  }
  if (!state.settings.apiKey) {
    showToast('請先設定 Gemini API Key 才能產生完整字幕檔');
    openSettingsModal();
    return;
  }

  // If currently generating and user clicked without forceRestart, toggle pause/resume cleanly
  if (!forceRestart && state.fullSubGenActive && state.pretransRunning) {
    state.pretransPaused = true;
    abortAllPretransControllers();
    updatePauseButtonUI();
    updateSubtitleSourceBadgeUI();
    showToast('⏸ 已暫停產生完整字幕（再點一次可繼續）');
    return;
  }

  // Lift imported lock if user explicitly clicked "重新產生字幕"
  if (state.importedSubtitleLock) {
    state.importedSubtitleLock = false;
    state.cues = [];
    state.lookAheadCoveredRanges = [];
    state.segments.forEach((s) => (s.status = 'pending'));
    renderTranscriptList();
  }

  state.fullSubGenActive = true;
  state.subtitleSource = 'ai-generating';
  state.pretransPaused = false;
  state.localRealtimeEnabled = true;
  updatePauseButtonUI();
  updateSubtitleSourceBadgeUI();

  if (state.mode === 'youtube') {
    if (state.segments.length === 0) {
      initSegments(state.duration || Number(state.ytPlayer?.getDuration?.()) || 0, []);
    } else if (forceRestart) {
      state.segments.forEach((s) => (s.status = 'pending'));
      renderSegmentTrack();
    }
    runPreTranslationLoop(state.sessionToken);
    showToast('✨ 已開始背景並發產生全片完整字幕檔，完成後自動存至雲端！', 4000);
    return;
  }

  // Local media file
  state.localTranslateMode = 'lookahead';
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
  showToast('✨ 已開始背景產生整部影片完整字幕檔，完成後自動存至雲端！', 4000);
}

async function loadLocalVideoFile(file) {
  if (!file) return;
  resetCurrentSession();
  const myToken = state.sessionToken;
  state.mode = 'local';
  state.localFile = file;
  state.localTranslateMode = 'lookahead';
  state.localLookAheadEngine = 'none';
  state.localRealtimeEnabled = true;
  state.localObjectUrl = URL.createObjectURL(file);

  const audioOnly = isAudioOnlyFilename(file);
  dom.stageMeta.classList.remove('hidden');
  dom.toggleTranscriptBtn.classList.remove('hidden');
  dom.localMediaToolbar.classList.remove('hidden');
  dom.videoTitle.textContent = file.name;
  dom.audioBackdropName.textContent = file.name;
  dom.audioBackdropSub.textContent = isCloudConfigured(state.settings)
    ? '☁️ 正在自動比對 Google Drive 雲端字幕庫...'
    : '🚀 正在準備字幕（支援自動產生完整字幕檔）...';
  updateLocalAudioStageUI(audioOnly);

  dom.nativeVideo.removeAttribute('crossorigin');
  dom.nativeVideo.src = state.localObjectUrl;
  dom.nativeVideo.classList.remove('hidden');
  updateLocalToolbarUI();
  updateSubtitleSourceBadgeUI();

  // Step 1: Compute ultra-fast 3-point content fingerprint (<5ms)
  setStatus('working', isCloudConfigured(state.settings) ? '☁️ 正在計算檔案指紋並自動比對雲端字幕庫...' : '正在檢查本機字幕快取...');
  dom.subZh.classList.add('interim');
  dom.subZh.textContent = isCloudConfigured(state.settings)
    ? '☁️ 正在自動比對 Google Drive 雲端字幕庫...'
    : '⏳ 正在檢查已有字幕紀錄...';
  dom.subOrig.textContent = '';

  const identity = await computeLocalFileFingerprint(file, state.settings.targetLang);
  if (myToken !== state.sessionToken) return;
  state.mediaIdentity = identity;
  state.cacheKey = identity.mediaKey;

  // Step 1B: If user pre-imported a .srt before choosing this video file, bind it immediately & skip AI!
  if (state.pendingImportedSub && state.pendingImportedSub.cues.length > 0) {
    const pending = state.pendingImportedSub;
    state.pendingImportedSub = null;
    applyImportedOrMatchedSubtitles({
      cues: pending.cues,
      source: 'imported',
      label: pending.label,
      syncToCloud: isCloudConfigured(state.settings),
    });
    return;
  }

  const legacyKey = `local_${file.name}_${file.size}_${state.settings.targetLang}`;
  const matched = await lookupBestCachedSubtitle(identity, legacyKey);
  if (myToken !== state.sessionToken) return;

  // Step 2: If Cloud or Local already has a COMPLETE subtitle -> auto-import & DO NOT start realtime generation!
  if (matched && matched.cues.length > 0 && matched.complete) {
    applyImportedOrMatchedSubtitles({
      cues: matched.cues,
      source: matched.from === 'cloud' ? 'cloud-complete' : 'local-complete',
      detectedLang: matched.detectedLang,
      duration: matched.duration,
      syncToCloud: Boolean(matched.needsCloudUpload),
    });
    return;
  }

  // Step 3: If partial subtitle exists, restore existing cues & resume remaining segments!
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
        ? `☁️ 已從雲端接續先前進度（${state.cues.length} 句），自動補完剩餘段落`
        : `⚡ 已接續本機先前進度（${state.cues.length} 句），自動補完剩餘段落`,
      3800
    );
  }

  // Step 4: Auto-generate full subtitle (or wait if user disabled autoGenerateFullSub)
  if (state.settings.autoGenerateFullSub) {
    await startLocalLookAheadPipeline({ cachedDoneIndices });
  } else {
    state.localRealtimeEnabled = false;
    updateLocalToolbarUI();
    updateSubtitleSourceBadgeUI();
    dom.subZh.classList.remove('interim');
    dom.subZh.textContent = '影片已載入！可點「✨ 產生完整字幕」或「📥 匯入字幕」';
    dom.subOrig.textContent = '（可在設定中勾選「放入檔案自動產生完整字幕檔」）';
    setStatus('ready', '影片已就緒（等待產生或匯入字幕）');
  }
}

function stopLocalRealtimePipeline() {
  state.liveQueue = [];
  if (state.audioCapture) {
    state.audioCapture.stop();
    state.audioCapture = null;
  }
  if (state.liveClient) {
    state.liveClient.disconnect(true);
    state.liveClient = null;
  }
  dom.localAudioMeterFill.style.width = '0%';
}

async function startLocalMediaRealtimePipeline() {
  if (state.mode !== 'local' || state.localTranslateMode !== 'realtime') return;
  if (!state.localRealtimeEnabled) return;
  if (!state.settings.apiKey) {
    showToast('請先設定 Gemini API Key 以啟用即時翻譯');
    dom.apiKeyBanner.classList.remove('hidden');
    return;
  }

  const engine = state.settings.liveEngine || 'vad';
  dom.localLiveEngineSelect.value = engine;
  stopLocalRealtimePipeline();

  state.audioCapture = new StreamAudioCapture({
    vadThreshold: 0.011,
    silenceMs: 220,
    softPauseMs: 120,
    softFlushAfterMs: 1050,
    maxChunkMs: 1900,
    minChunkMs: 320,
    onLevel: (lvl) => {
      dom.localAudioMeterFill.style.width = `${Math.round(lvl * 100)}%`;
      floatingPip.updateLevel(lvl);
    },
    onVadChunk: (chunk) => {
      if (state.mode !== 'local' || state.localTranslateMode !== 'realtime' || !state.localRealtimeEnabled) return;
      chunk.mediaEndSec = Number(dom.nativeVideo.currentTime) || 0;
      enqueueVadTranslation(chunk);
    },
    onLivePcm16: (b64) => {
      if (state.liveClient && state.liveClient.setupDone && !dom.nativeVideo.paused) {
        state.liveClient.sendAudioChunk(b64);
      }
    },
  });

  if (engine === 'live' || engine === 'live-translate') {
    const liveModelId =
      engine === 'live-translate' ? 'gemini-3.5-live-translate-preview' : state.settings.liveModel || 'gemini-3.8-live';
    const liveLabel = engine === 'live-translate' ? '3.5 Live Translate 連續極速同步' : '3.8 Live 極速同傳';
    setStatus('working', `正在連線 Gemini ${liveLabel}串流...`);
    const client = new VideoLiveTranslator();
    state.liveClient = client;

    client.onUsage = ({ model, usage }) => recordUsage({ model, usage });
    client.onPartial = ({ original, translation, detectedLanguage }) => {
      if (state.mode !== 'local') return;
      if (detectedLanguage) updateLangBadge(detectedLanguage);
      if (translation && !needsChineseTranslation(translation)) {
        dom.subZh.classList.add('interim');
        dom.subZh.textContent = translation;
      }
      if (original) {
        dom.subOrig.textContent = original;
      }
      syncFloatingPip();
    };
    client.onTurnComplete = ({ original, translation, detectedLanguage }) => {
      if (state.mode !== 'local') return;
      if (detectedLanguage) updateLangBadge(detectedLanguage);
      if (translation || original) {
        appendLiveCue({ original, translation });
      }
    };
    client.onGoAway = () => {
      if (state.mode === 'local' && state.liveClient === client) {
        client
          .connect({
            apiKey: state.settings.apiKey,
            model: liveModelId,
            targetLang: state.settings.targetLang,
            glossary: state.settings.glossary,
            resume: true,
          })
          .catch(() => {});
      }
    };
    client.onStateChange = (st, detail) => {
      if (st === 'ready') {
        setStatus('live', `🚀 影音檔 ${liveLabel}進行中`);
        updateLocalToolbarUI();
      } else if (st === 'closed' && state.mode === 'local' && state.localTranslateMode === 'realtime') {
        client
          .connect({
            apiKey: state.settings.apiKey,
            model: liveModelId,
            targetLang: state.settings.targetLang,
            glossary: state.settings.glossary,
            resume: true,
          })
          .catch(() => {
            showToast('Live 連線中斷，已自動切回極速串流模式');
            state.settings.liveEngine = 'vad';
            saveSettingsToStorage();
            applySettingsToUI();
            startLocalMediaRealtimePipeline();
          });
      } else if (st === 'error') {
        setStatus('error', detail || 'Live 串流錯誤');
      }
    };

    try {
      await client.connect({
        apiKey: state.settings.apiKey,
        model: liveModelId,
        targetLang: state.settings.targetLang,
        glossary: state.settings.glossary,
      });
      await state.audioCapture.startFromMediaElement(dom.nativeVideo, { mode: 'live' });
      state.audioCapture.setPaused(dom.nativeVideo.paused);
      updateLocalToolbarUI();
    } catch (err) {
      const nextEng = engine === 'live-translate' ? 'live' : 'vad';
      showToast(`${liveLabel}連線失敗（${err.message}），自動切換為 ${nextEng === 'live' ? '3.8 Live' : '極速串流'}模式`, 4500);
      state.settings.liveEngine = nextEng;
      saveSettingsToStorage();
      applySettingsToUI();
      await startLocalMediaRealtimePipeline();
    }
    return;
  }

  // Default realtime: Dynamic Adaptive VAD + SSE Streaming
  try {
    await state.audioCapture.startFromMediaElement(dom.nativeVideo, { mode: 'vad' });
    state.audioCapture.setPaused(dom.nativeVideo.paused);
    if (!dom.nativeVideo.paused) {
      setStatus('live', `⚡ 影音檔極速串流聽譯中（${state.settings.model}）`);
    }
    updateLocalToolbarUI();
  } catch (err) {
    setStatus('error', `無法連接影音檔音軌：${err.message}`);
    showToast(`無法連接影音檔音軌：${err.message}`, 5000);
  }
}

async function switchLocalTranslateMode(newMode) {
  if (state.mode !== 'local' || !state.localFile) return;
  if (newMode === state.localTranslateMode) return;

  if (state.importedSubtitleLock) {
    showToast('目前已載入完整字幕檔（免即時生成）；若要重譯請點「🔄 重新產生字幕」', 3800);
    dom.localTranslateModeSelect.value = state.localTranslateMode;
    return;
  }

  abortAllPretransControllers();
  state.pretransRunning = false;
  stopLocalRealtimePipeline();
  stopLocalLookAheadPipeline();

  if (newMode === 'lookahead') {
    state.localTranslateMode = 'lookahead';
    state.localRealtimeEnabled = true;
    updateLocalToolbarUI();
    showToast('🚀 已切換為「超前同步預譯（0 延遲・不限大小）」');
    await startLocalLookAheadPipeline();
    return;
  }

  if (newMode === 'realtime') {
    state.localTranslateMode = 'realtime';
    state.localLookAheadEngine = 'none';
    state.localRealtimeEnabled = true;
    dom.pretransBarWrap.classList.add('hidden');
    dom.pretransPauseBtn.classList.add('hidden');
    dom.retransChunkBtn.classList.add('hidden');
    updateLocalToolbarUI();
    if (!dom.nativeVideo.paused) {
      await startLocalMediaRealtimePipeline();
    } else {
      setStatus('ready', '已切回極速串流即時模式（按播放即開始）');
    }
    showToast('🎙️ 已切換為「邊播邊即時翻（極速串流）」');
    return;
  }

  // Explicit full memory pre-translation mode (up to 220MB)
  state.localTranslateMode = 'pretranslate';
  state.localLookAheadEngine = 'memory';
  updateLocalToolbarUI();
  const myToken = state.sessionToken;

  if (!state.decodedLocalAudio) {
    setStatus('working', '正在解析本機影音檔音軌以進行整檔並發預譯...');
    dom.subZh.classList.add('interim');
    dom.subZh.textContent = '⏳ 正在本機提取音軌，馬上開始背景並發預譯整部字幕...';
    dom.subOrig.textContent = '（若檔案大於 220MB，會自動切回「超前同步預譯」不限大小）';

    try {
      const decoded = await decodeLocalMediaAudio(state.localFile, 220 * 1024 * 1024);
      if (myToken !== state.sessionToken || state.localTranslateMode !== 'pretranslate') return;
      state.decodedLocalAudio = decoded;
      state.duration = decoded.duration;
    } catch (err) {
      if (myToken !== state.sessionToken) return;
      showToast(err.message, 5000);
      state.localTranslateMode = 'lookahead';
      state.localRealtimeEnabled = true;
      updateLocalToolbarUI();
      await startLocalScoutPipeline();
      return;
    }
  }

  const cached = (await idbGetSubtitle(state.cacheKey)) || loadLegacySubtitleCache(state.cacheKey);
  const doneIndices =
    cached && cached.chunkSec === state.settings.chunkSec && Array.isArray(cached.doneIndices)
      ? cached.doneIndices
      : [];
  initSegments(state.duration || dom.nativeVideo.duration || 0, doneIndices);
  state.pretransPaused = false;
  updatePauseButtonUI();
  runPreTranslationLoop(myToken);
}

function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) {
      resolve();
      return;
    }
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Script load failed'));
    document.head.appendChild(s);
  });
}

// ============================================================================
// Chrome Tab Capture + Live Translation + Interactive Main-Video Crop Lock
// ============================================================================

async function startTabCapture({ preferFloating = false, callerWindow = window, theaterMode = null } = {}) {
  if (!state.settings.apiKey) {
    showToast('請先設定 Gemini API Key 再啟動即時翻譯');
    openSettingsModal();
    return;
  }
  const activeNav =
    callerWindow?.navigator?.mediaDevices && typeof callerWindow.navigator.mediaDevices.getDisplayMedia === 'function'
      ? callerWindow.navigator
      : navigator;
  if (!activeNav.mediaDevices || typeof activeNav.mediaDevices.getDisplayMedia !== 'function') {
    showToast('此瀏覽器不支援分頁擷取，請使用電腦版 Chrome / Edge');
    return;
  }

  const syncSupported = isSyncDelayBufferSupported();
  const wantTheater =
    theaterMode !== null
      ? Boolean(theaterMode && syncSupported)
      : Boolean(state.settings.syncTheaterEnabled && syncSupported);
  if (syncSupported && theaterMode !== null) {
    state.settings.syncTheaterEnabled = wantTheater;
    saveSettingsToStorage();
    updateCaptureSyncUI();
  }

  const useFloatingFocus = Boolean(preferFloating || floatingPip.isOpen);
  const supportedConstraints = activeNav.mediaDevices.getSupportedConstraints?.() || {};
  const audioConstraints = {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  };
  // Always suppress original tab's raw speakers when supported so we can switch 1-click between
  // 3s Sync Delay Theater (delayed audio) and Direct Subtitle Bar (0ms pass-through) with ZERO echo!
  if (supportedConstraints.suppressLocalAudioPlayback) {
    audioConstraints.suppressLocalAudioPlayback = true;
  }

  const displayOpts = {
    video: { frameRate: { ideal: wantTheater ? 30 : 20, max: 60 } },
    audio: audioConstraints,
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
  };

  // Use CaptureController so Chrome AUTOMATICALLY focuses the video tab in Floating PiP mode -> NEVER auto-pauses!
  const ControllerCtor = callerWindow?.CaptureController || window.CaptureController;
  if (typeof ControllerCtor === 'function') {
    try {
      const controller = new ControllerCtor();
      controller.setFocusBehavior(useFloatingFocus ? 'focus-captured-surface' : 'no-focus-change');
      displayOpts.controller = controller;
    } catch {
      // ignore if browser rejects focus behavior
    }
  }

  let stream;
  try {
    stream = await activeNav.mediaDevices.getDisplayMedia(displayOpts);
  } catch (err) {
    if (err.name !== 'NotAllowedError') {
      showToast(`無法啟動分頁擷取：${err.message}`);
    }
    return;
  }

  const audioTracks = stream.getAudioTracks();
  if (!audioTracks || audioTracks.length === 0) {
    stream.getTracks().forEach((t) => t.stop());
    showToast('⚠️ 沒有收到分頁聲音！請重新點擊並在彈窗勾選「分享分頁音訊」', 5500);
    if (floatingPip.isOpen) {
      floatingPip.update({
        statusKind: 'error',
        statusText: '⚠️ 未勾選「分享分頁音訊」— 請再點一次選取分頁並勾選音訊！',
        needsPickTab: true,
      });
    }
    return;
  }

  // Detect whether Chrome suppressed the original tab's local audio playback
  const audioSettings = audioTracks[0]?.getSettings?.() || {};
  const videoSettings = stream.getVideoTracks()[0]?.getSettings?.() || {};
  const isBrowserTab = videoSettings.displaySurface === 'browser';
  const suppressedLocalAudio =
    audioSettings.suppressLocalAudioPlayback === true ||
    (isBrowserTab &&
      audioSettings.suppressLocalAudioPlayback !== false &&
      Boolean(supportedConstraints.suppressLocalAudioPlayback));

  const savedCrop = state.pendingCrop;
  const preservedUrl = state.captureSourceUrl || state.source?.url || (dom.videoUrlInput?.value || '').trim();
  resetCurrentSession();
  state.pendingCrop = null;
  state.mode = 'capture';
  state.captureStream = stream;
  state.captureAudioSuppressed = suppressedLocalAudio;
  state.captureStartMs = Date.now();
  state.capturePaused = false;
  state.captureSourceUrl = preservedUrl;
  state.liveCuesSinceCloudSync = 0;

  if (dom.capturePauseBtn) {
    dom.capturePauseBtn.textContent = '⏸ 暫停';
    dom.capturePauseBtn.classList.remove('active');
  }

  dom.stageMeta.classList.remove('hidden');
  dom.toggleTranscriptBtn.classList.remove('hidden');
  dom.captureToolbar.classList.remove('hidden');
  dom.captureStage.classList.remove('hidden');
  updateCaptureSyncUI();
  dom.platformBadge.textContent = wantTheater
    ? '📺 0秒對嘴同步劇院'
    : floatingPip.isOpen
      ? '🪟 懸浮字幕即時翻'
      : 'Chrome 分頁即時翻';
  const trackLabel = stream.getVideoTracks()[0]?.label || '正在擷取的 Chrome 分頁';
  dom.videoTitle.textContent = trackLabel;

  // Bind URL identity so live translated subtitles can auto-save to Google Drive Cloud Vault!
  if (preservedUrl && /^https?:\/\//i.test(preservedUrl)) {
    const parsedForId = parseVideoSource(preservedUrl);
    computeUrlMediaIdentity(parsedForId, state.settings.targetLang)
      .then((identity) => {
        if (state.mode !== 'capture') return;
        state.mediaIdentity = identity;
        state.cacheKey = identity.mediaKey;
        updateSubtitleSourceBadgeUI();
        syncFloatingPip();
      })
      .catch(() => {});
  }

  // Apply Bookmarklet-detected largest video crop automatically if present!
  if (savedCrop) {
    applyVideoCrop(savedCrop);
    showToast('🎯 已自動裁切並鎖定最大主影片區域！', 3500);
  } else {
    clearVideoCrop();
  }

  // Listen for user clicking Chrome's built-in "Stop sharing" button
  stream.getVideoTracks()[0]?.addEventListener('ended', () => {
    if (state.mode === 'capture') {
      if (state.cues.length > 0 && isCloudConfigured(state.settings) && state.mediaIdentity) {
        syncCurrentSubtitlesToCloud({ complete: false, silent: true });
      }
      stopTabCaptureInternal();
      setStatus('idle', '分頁擷取已結束');
      showToast('已停止分頁擷取');
    }
  });

  await applyCapturePlaybackMode();
  await startLiveAudioPipeline();
  syncFloatingPip({ needsPickTab: false });
}

async function applyCapturePlaybackMode() {
  if (state.mode !== 'capture' || !state.captureStream) return;

  if (state.syncDelayBuffer) {
    state.syncDelayBuffer.stop();
    state.syncDelayBuffer = null;
  }

  state.livePendingSpeechStreamSec = null;
  state.liveTurnStartStreamSec = null;
  state.liveBufferedInterim = null;
  state.lastLeadMarginSec = null;
  state.activeSubRenderKey = '';

  const wantTheater = Boolean(state.settings.syncTheaterEnabled && isSyncDelayBufferSupported());
  const delaySec = Math.max(2, Math.min(5, Math.round(Number(state.settings.syncDelaySec) || 3)));

  if (wantTheater) {
    state.syncTheaterActive = true;
    state.syncBufferReady = false;
    state.syncBufferSec = 0;
    state.syncBufferEpoch += 1;

    if (state.liveClearTimer) {
      clearTimeout(state.liveClearTimer);
      state.liveClearTimer = null;
    }

    // Mute 0ms pass-through audio monitor so user ONLY hears the 3s-delayed A/V-locked theater audio!
    state.audioCapture?.setMonitorPlayback(false);

    const pipVideo = floatingPip.isOpen ? floatingPip.videoElement : null;
    const targetVideo = pipVideo || dom.captureVideo;

    if (pipVideo) {
      // Main tab keeps muted preview cleared while PiP Theater owns the MSE delayed video
      dom.captureVideo.srcObject = null;
      dom.captureVideo.muted = true;
    }

    dom.platformBadge.textContent = '📺 0秒對嘴同步劇院';
    setStatus('working', `⏳ 建立 ${delaySec}.0 秒同步緩衝中...`);
    dom.subZh.classList.add('interim');
    dom.subZh.textContent = `⏳ 正在建立 ${delaySec}.0 秒同步緩衝，馬上開始 0.0 秒對嘴中文字幕...`;
    dom.subOrig.textContent = state.captureAudioSuppressed
      ? '原分頁已自動靜音且不會暫停；AI 正提前翻譯中！'
      : '提示：請將原影片分頁靜音以免雙重聲音，AI 正提前翻譯中！';
    syncFloatingPip();

    const myToken = state.sessionToken;
    const myEpoch = state.syncBufferEpoch;

    const buf = new SyncDelayBuffer({
      delaySec,
      onBufferProgress: ({ bufferedSec, targetSec }) => {
        if (myToken !== state.sessionToken || myEpoch !== state.syncBufferEpoch) return;
        state.syncBufferSec = bufferedSec;
        floatingPip.updateBufferProgress(bufferedSec, targetSec);
        if (!state.syncBufferReady) {
          dom.subZh.classList.add('interim');
          dom.subZh.textContent = `⏳ 建立同步緩衝 ${bufferedSec.toFixed(1)}s / ${targetSec.toFixed(1)}s...`;
        }
      },
      onStateChange: (st) => {
        if (myToken !== state.sessionToken || myEpoch !== state.syncBufferEpoch) return;
        if (st === 'playing') {
          state.syncBufferReady = true;
          state.syncBufferSec = buf.delaySec;
          state.activeSubRenderKey = '';
          dom.subZh.classList.remove('interim');
          dom.subZh.textContent = '🎯 0.0 秒同步對嘴已就緒！';
          dom.subOrig.textContent = '';
          updateSyncLeadStatus();
          syncFloatingPip();
        } else if (st === 'buffering') {
          state.syncBufferReady = false;
          setStatus('working', `⏳ 調整同步緩衝至 ${buf.delaySec.toFixed(0)} 秒...`);
          syncFloatingPip();
        }
      },
      onError: (err) => {
        if (myToken !== state.sessionToken || myEpoch !== state.syncBufferEpoch) return;
        showToast(`同步緩衝異常（${err.message}），已切回輕量字幕條模式`, 4500);
        setSyncTheaterMode(false);
      },
    });
    state.syncDelayBuffer = buf;

    try {
      await buf.start(state.captureStream, targetVideo, {
        muted: state.syncMuted,
        volume: state.syncVolume,
      });
      if (state.activeCrop) {
        if (pipVideo) floatingPip.applyCrop(state.activeCrop);
      }
    } catch (err) {
      if (myToken !== state.sessionToken) return;
      showToast(`無法啟動 3 秒同步劇院（${err.message}），自動切回原網頁字幕條`, 4500);
      state.settings.syncTheaterEnabled = false;
      saveSettingsToStorage();
      updateCaptureSyncUI();
      await applyCapturePlaybackMode();
    }
    return;
  }

  // Direct / Subtitle-Bar mode (0ms pass-through audio if original tab audio was suppressed)
  state.syncTheaterActive = false;
  state.syncBufferReady = false;
  state.syncBufferSec = 0;

  dom.captureVideo.srcObject = state.captureStream;
  dom.captureVideo.muted = true; // Never play audio from captureVideo in direct mode
  dom.captureVideo.play().catch(() => {});

  // Seamless 0ms live audio pass-through if Chrome suppressed original tab speakers!
  state.audioCapture?.setMonitorPlayback(Boolean(state.captureAudioSuppressed));

  dom.platformBadge.textContent = floatingPip.isOpen ? '🪟 懸浮字幕即時翻' : 'Chrome 分頁即時翻';
  if (!state.capturePaused) {
    setStatus('live', `🎙️ 分頁即時聽譯中（${state.settings.liveEngine === 'vad' ? state.settings.model : state.settings.liveEngine}）`);
  }
  syncFloatingPip();
}

async function startLiveAudioPipeline() {
  if (!state.captureStream) return;
  const engine = state.settings.liveEngine || 'vad';
  dom.liveEngineSelect.value = engine;

  if (state.audioCapture) {
    state.audioCapture.stop();
    state.audioCapture = null;
  }
  if (state.liveClient) {
    state.liveClient.disconnect(true);
    state.liveClient = null;
  }

  state.livePendingSpeechStreamSec = null;
  state.liveTurnStartStreamSec = null;
  state.liveBufferedInterim = null;

  const shouldMonitorDirect = !state.syncTheaterActive && Boolean(state.captureAudioSuppressed);

  state.audioCapture = new StreamAudioCapture({
    vadThreshold: 0.011,
    silenceMs: 220,
    softPauseMs: 120,
    softFlushAfterMs: 1050,
    maxChunkMs: 1900,
    minChunkMs: 320,
    onLevel: (lvl) => {
      dom.audioMeterFill.style.width = `${Math.round(lvl * 100)}%`;
      floatingPip.updateLevel(lvl);
    },
    onVadChunk: (chunk) => {
      if (state.mode !== 'capture' || state.capturePaused) return;
      if (state.syncTheaterActive && state.syncDelayBuffer && state.syncDelayBuffer.running) {
        chunk.syncEpoch = state.syncBufferEpoch;
        chunk.streamStartSec = state.syncDelayBuffer.perfMsToStreamTime(chunk.speechStartPerfMs);
        chunk.streamEndSec = state.syncDelayBuffer.perfMsToStreamTime(chunk.speechEndPerfMs);
      }
      enqueueVadTranslation(chunk);
    },
    onLivePcm16: (b64, isVoice) => {
      if (state.syncTheaterActive && state.syncDelayBuffer && state.syncDelayBuffer.running) {
        const nowPerf = performance.now();
        if (isVoice) {
          if (state.livePendingSpeechStreamSec === null) {
            state.livePendingSpeechStreamSec = Math.max(0, state.syncDelayBuffer.getLiveStreamTimeSec() - 0.14);
          }
          state.livePendingSpeechPerfMs = nowPerf;
        } else if (
          state.liveTurnStartStreamSec === null &&
          state.livePendingSpeechStreamSec !== null &&
          nowPerf - state.livePendingSpeechPerfMs > 1800
        ) {
          state.livePendingSpeechStreamSec = null;
        }
      }
      if (state.liveClient && state.liveClient.setupDone && !state.capturePaused) {
        state.liveClient.sendAudioChunk(b64);
      }
    },
  });

  if (engine === 'live' || engine === 'live-translate') {
    const liveModelId =
      engine === 'live-translate' ? 'gemini-3.5-live-translate-preview' : state.settings.liveModel || 'gemini-3.8-live';
    const liveLabel = engine === 'live-translate' ? '3.5 Live Translate 連續極速同步' : '3.8 Live 極速同傳';
    if (!state.syncTheaterActive) {
      setStatus('working', `正在連線 Gemini ${liveLabel}串流...`);
      dom.subZh.classList.add('interim');
      dom.subZh.textContent = `⏳ 正在連線 Gemini ${liveLabel}引擎...`;
      dom.subOrig.textContent = '';
      syncFloatingPip();
    }

    const client = new VideoLiveTranslator();
    state.liveClient = client;

    client.onUsage = ({ model, usage }) => recordUsage({ model, usage });
    client.onPartial = ({ original, translation, detectedLanguage }) => {
      if (detectedLanguage) updateLangBadge(detectedLanguage);
      if (state.syncTheaterActive && state.syncDelayBuffer && state.syncDelayBuffer.running) {
        const liveNow = state.syncDelayBuffer.getLiveStreamTimeSec();
        if (state.liveTurnStartStreamSec === null) {
          const onset = state.livePendingSpeechStreamSec;
          state.liveTurnStartStreamSec =
            onset !== null && liveNow - onset <= 4.2 ? onset : Math.max(0, liveNow - 0.9);
        }
        state.liveBufferedInterim = {
          syncEpoch: state.syncBufferEpoch,
          start: state.liveTurnStartStreamSec,
          original,
          translation,
        };
        return;
      }
      if (translation && !needsChineseTranslation(translation)) {
        dom.subZh.classList.add('interim');
        dom.subZh.textContent = translation;
      }
      if (original) {
        dom.subOrig.textContent = original;
      }
      syncFloatingPip();
      scheduleLiveSubtitleFade();
    };
    client.onTurnComplete = ({ original, translation, detectedLanguage }) => {
      if (detectedLanguage) updateLangBadge(detectedLanguage);
      if (state.syncTheaterActive && state.syncDelayBuffer && state.syncDelayBuffer.running) {
        const liveNow = state.syncDelayBuffer.getLiveStreamTimeSec();
        const startSec =
          state.liveTurnStartStreamSec ?? state.livePendingSpeechStreamSec ?? Math.max(0, liveNow - 1.2);
        const endSec = Math.max(startSec + 1.8, liveNow + 0.55);
        state.liveTurnStartStreamSec = null;
        state.livePendingSpeechStreamSec = null;
        state.liveBufferedInterim = null;
        if (translation || original) {
          appendLiveCue({
            original,
            translation,
            startSec,
            endSec,
            syncEpoch: state.syncBufferEpoch,
            updateDisplay: false,
          });
        }
        return;
      }
      if (translation || original) {
        appendLiveCue({ original, translation });
      }
    };
    client.onGoAway = () => {
      if (state.mode === 'capture' && state.liveClient === client) {
        client
          .connect({
            apiKey: state.settings.apiKey,
            model: liveModelId,
            targetLang: state.settings.targetLang,
            glossary: state.settings.glossary,
            resume: true,
          })
          .catch(() => {});
      }
    };
    client.onStateChange = (st, detail) => {
      if (st === 'ready') {
        if (state.syncTheaterActive) {
          updateSyncLeadStatus();
        } else {
          setStatus('live', `🌐 Gemini ${liveLabel}進行中`);
        }
      } else if (st === 'closed' && state.mode === 'capture') {
        setStatus('working', 'Live 連線重連中...');
        client
          .connect({
            apiKey: state.settings.apiKey,
            model: liveModelId,
            targetLang: state.settings.targetLang,
            glossary: state.settings.glossary,
            resume: true,
          })
          .catch((e) => {
            setStatus('error', e.message);
            showToast(`Live 重連失敗，已自動切回短分段極速模式`, 4000);
            state.settings.liveEngine = 'vad';
            saveSettingsToStorage();
            applySettingsToUI();
            startLiveAudioPipeline();
          });
      } else if (st === 'error') {
        setStatus('error', detail || 'Live 串流錯誤');
      }
    };

    try {
      await client.connect({
        apiKey: state.settings.apiKey,
        model: liveModelId,
        targetLang: state.settings.targetLang,
        glossary: state.settings.glossary,
      });
      await state.audioCapture.startFromStream(state.captureStream, {
        mode: 'live',
        monitorPlayback: shouldMonitorDirect,
      });
      if (!state.syncTheaterActive) {
        dom.subZh.classList.remove('interim');
        dom.subZh.textContent = `🎧 已連線（${liveLabel}）！直接在原影片按播放即邊聽邊譯`;
        dom.subOrig.textContent = floatingPip.isOpen
          ? '直接留在原影片分頁觀看即可，不會自動暫停！'
          : '提示：點上方「📺 懸浮劇院」即可享受 0 秒對嘴同步！';
        syncFloatingPip();
      }
    } catch (err) {
      const nextEng = engine === 'live-translate' ? 'live' : 'vad';
      showToast(`${liveLabel}連線失敗（${err.message}），自動切換為 ${nextEng === 'live' ? '3.8 Live' : '短分段極速'}模式`, 4500);
      state.settings.liveEngine = nextEng;
      saveSettingsToStorage();
      applySettingsToUI();
      await startLiveAudioPipeline();
    }
    return;
  }

  // Default: VAD Chunked Live Translation (super accurate & great with 3s Sync Delay Buffer!)
  try {
    await state.audioCapture.startFromStream(state.captureStream, {
      mode: 'vad',
      monitorPlayback: shouldMonitorDirect,
    });
    if (state.syncTheaterActive) {
      if (state.syncBufferReady) updateSyncLeadStatus();
    } else {
      setStatus('live', `🎙️ 分頁即時聽譯中（${state.settings.model}）`);
      dom.subZh.classList.remove('interim');
      dom.subZh.textContent = '🎧 正在聆聽分頁音訊！直接在原影片按播放即浮現中文字幕';
      dom.subOrig.textContent = floatingPip.isOpen
        ? '直接留在原影片分頁觀看即可，不會自動暫停！'
        : '提示：點上方「📺 3秒對嘴」即可切換 0.0 秒精準對嘴模式！';
      syncFloatingPip();
    }
  } catch (err) {
    setStatus('error', err.message);
    showToast(err.message, 5000);
  }
}

function enqueueVadTranslation(chunk) {
  chunk.capturedAt = Date.now();
  // In Sync Theater mode, we buffer 3–5s ahead so allow up to 3 queued utterances (no dropped dialogue!);
  // in Direct mode keep at most 1 newest pending utterance so live subtitles never drift behind.
  const maxQueue = state.mode === 'capture' && state.syncTheaterActive ? 3 : 1;
  while (state.liveQueue.length >= maxQueue) {
    state.liveQueue.shift();
  }
  state.liveQueue.push(chunk);
  drainVadQueue();
}

async function drainVadQueue() {
  const isRealtimeActive =
    state.mode === 'capture' ||
    (state.mode === 'local' && state.localTranslateMode === 'realtime' && state.localRealtimeEnabled);
  const maxInFlight = state.mode === 'capture' && state.syncTheaterActive ? 3 : 2;
  if (state.liveInFlight >= maxInFlight || state.liveQueue.length === 0 || !isRealtimeActive) return;

  const chunk = state.liveQueue.shift();
  const maxAgeMs = state.mode === 'capture' && state.syncTheaterActive ? 8500 : 4500;
  if (chunk.capturedAt && Date.now() - chunk.capturedAt > maxAgeMs) {
    drainVadQueue();
    return;
  }

  const activeMode = state.mode;
  const myToken = state.sessionToken;
  const seq = ++state.liveStreamSeq;
  const isSyncedChunk =
    activeMode === 'capture' &&
    typeof chunk.streamStartSec === 'number' &&
    Number.isFinite(chunk.streamStartSec) &&
    chunk.syncEpoch === state.syncBufferEpoch;
  state.liveInFlight += 1;

  try {
    const res = await translateLiveAudioUtteranceStream({
      apiKey: state.settings.apiKey,
      model: state.settings.model,
      audioBase64: chunk.base64,
      mimeType: chunk.mimeType,
      targetLang: state.settings.targetLang,
      glossary: state.settings.glossary,
      previousContext: state.lastTranslatedContext,
      onPartial: ({ translation, original, detectedLanguage }) => {
        if (myToken !== state.sessionToken || state.mode !== activeMode) return;
        if (detectedLanguage) updateLangBadge(detectedLanguage);
        // In Sync Theater mode, stash interim with its exact speechStartSec so syncSubtitleLoop()
        // ONLY displays it once the delayed video actually reaches speechStartSec!
        if (isSyncedChunk && state.syncTheaterActive) {
          if (translation && !needsChineseTranslation(translation)) {
            state.liveBufferedInterim = {
              syncEpoch: chunk.syncEpoch,
              start: chunk.streamStartSec,
              original,
              translation,
            };
          }
          return;
        }
        if (seq < state.liveLatestDisplayedSeq) return;
        state.liveLatestDisplayedSeq = seq;
        if (translation && !needsChineseTranslation(translation)) {
          dom.subZh.classList.add('interim');
          dom.subZh.textContent = translation;
        }
        if (original) {
          dom.subOrig.textContent = original;
        }
        syncFloatingPip();
        scheduleLiveSubtitleFade();
      },
    });
    if (myToken !== state.sessionToken || state.mode !== activeMode) return;
    if (res.detectedLanguage) updateLangBadge(res.detectedLanguage);
    if (res.hasSpeech && (res.translation || res.original)) {
      if (isSyncedChunk && state.syncTheaterActive && chunk.syncEpoch === state.syncBufferEpoch) {
        const startSec = chunk.streamStartSec;
        const endSec = Math.max(
          startSec + 1.8,
          (typeof chunk.streamEndSec === 'number' ? chunk.streamEndSec : startSec + (chunk.durationSec || 1.6)) + 0.55
        );
        if (
          state.liveBufferedInterim &&
          state.liveBufferedInterim.syncEpoch === chunk.syncEpoch &&
          Math.abs(state.liveBufferedInterim.start - startSec) < 0.3
        ) {
          state.liveBufferedInterim = null;
        }
        appendLiveCue({
          original: res.original,
          translation: res.translation,
          startSec,
          endSec,
          syncEpoch: chunk.syncEpoch,
          updateDisplay: false,
        });
      } else {
        const isStaleDisplay = seq < state.liveLatestDisplayedSeq;
        if (!isStaleDisplay) {
          state.liveLatestDisplayedSeq = seq;
        }
        if (activeMode === 'local' && typeof chunk.mediaEndSec === 'number') {
          const endSec = chunk.mediaEndSec;
          const startSec = Math.max(0, endSec - (chunk.durationSec || 1.8));
          appendLiveCue({
            original: res.original,
            translation: res.translation,
            startSec,
            endSec,
            updateDisplay: !isStaleDisplay,
          });
        } else {
          appendLiveCue({
            original: res.original,
            translation: res.translation,
            updateDisplay: !isStaleDisplay,
          });
        }
      }
    }
  } catch (err) {
    if (myToken === state.sessionToken && state.mode === activeMode) {
      setStatus('error', `即時翻譯錯誤：${redactSecrets(err.message)}`);
    }
  } finally {
    state.liveInFlight -= 1;
    drainVadQueue();
  }
}

function stopTabCaptureInternal() {
  state.liveQueue = [];
  state.capturePaused = false;
  state.syncTheaterActive = false;
  state.syncBufferReady = false;
  state.syncBufferSec = 0;
  state.captureAudioSuppressed = false;
  state.livePendingSpeechStreamSec = null;
  state.liveTurnStartStreamSec = null;
  state.liveBufferedInterim = null;
  state.lastLeadMarginSec = null;
  if (state.liveClearTimer) {
    clearTimeout(state.liveClearTimer);
    state.liveClearTimer = null;
  }
  if (state.syncDelayBuffer) {
    state.syncDelayBuffer.stop();
    state.syncDelayBuffer = null;
  }
  if (state.audioCapture) {
    state.audioCapture.stop();
    state.audioCapture = null;
  }
  if (state.liveClient) {
    state.liveClient.disconnect(true);
    state.liveClient = null;
  }
  if (state.captureStream) {
    state.captureStream.getTracks().forEach((t) => t.stop());
    state.captureStream = null;
  }
  dom.captureVideo.srcObject = null;
  dom.audioMeterFill.style.width = '0%';
  floatingPip.updateLevel(0);
  setCropMode(false);
  clearVideoCrop();
  syncFloatingPip();
}

// ============================================================================
// Interactive Main-Video Crop Lock (GPU CSS Viewport Zoom)
// ============================================================================

function applyVideoCrop(crop) {
  if (!crop || crop.w < 0.08 || crop.h < 0.08) return;
  state.activeCrop = crop;
  dom.captureVideo.classList.add('cropped');
  dom.captureVideo.style.width = `${(100 / crop.w).toFixed(3)}%`;
  dom.captureVideo.style.height = `${(100 / crop.h).toFixed(3)}%`;
  dom.captureVideo.style.left = `${(-(crop.x / crop.w) * 100).toFixed(3)}%`;
  dom.captureVideo.style.top = `${(-(crop.y / crop.h) * 100).toFixed(3)}%`;
  dom.resetCropBtn.classList.remove('hidden');
  floatingPip.applyCrop(crop);
}

function clearVideoCrop() {
  state.activeCrop = null;
  dom.captureVideo.classList.remove('cropped');
  dom.captureVideo.style.width = '100%';
  dom.captureVideo.style.height = '100%';
  dom.captureVideo.style.left = '0';
  dom.captureVideo.style.top = '0';
  dom.resetCropBtn.classList.add('hidden');
  floatingPip.clearCrop();
}

function setCropMode(enabled) {
  state.cropMode = Boolean(enabled);
  dom.cropToggleBtn.classList.toggle('active', state.cropMode);
  dom.cropOverlay.classList.toggle('hidden', !state.cropMode);
  dom.cropSelectionBox.classList.add('hidden');
  if (state.cropMode) {
    // Show full uncropped frame so user can drag accurately
    clearVideoCrop();
  }
}

function bindCropDragHandlers() {
  let dragging = false;
  let startX = 0;
  let startY = 0;
  let curX = 0;
  let curY = 0;

  dom.cropOverlay.addEventListener('pointerdown', (ev) => {
    if (!state.cropMode) return;
    const rect = dom.cropOverlay.getBoundingClientRect();
    dragging = true;
    startX = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
    startY = Math.max(0, Math.min(rect.height, ev.clientY - rect.top));
    curX = startX;
    curY = startY;
    dom.cropOverlay.setPointerCapture(ev.pointerId);
    dom.cropSelectionBox.classList.remove('hidden');
    updateBox();
  });

  dom.cropOverlay.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    const rect = dom.cropOverlay.getBoundingClientRect();
    curX = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
    curY = Math.max(0, Math.min(rect.height, ev.clientY - rect.top));
    updateBox();
  });

  dom.cropOverlay.addEventListener('pointerup', () => {
    if (!dragging) return;
    dragging = false;
    const rect = dom.cropOverlay.getBoundingClientRect();
    const x1 = Math.min(startX, curX) / rect.width;
    const y1 = Math.min(startY, curY) / rect.height;
    const w = Math.abs(curX - startX) / rect.width;
    const h = Math.abs(curY - startY) / rect.height;

    setCropMode(false);
    if (w >= 0.1 && h >= 0.1) {
      applyVideoCrop({ x: x1, y: y1, w, h });
      showToast('✂️ 已鎖定主影片範圍！點「還原全畫面」可隨時恢復');
    } else {
      showToast('框選範圍太小，已取消裁切');
    }
  });

  function updateBox() {
    const left = Math.min(startX, curX);
    const top = Math.min(startY, curY);
    const width = Math.abs(curX - startX);
    const height = Math.abs(curY - startY);
    dom.cropSelectionBox.style.left = `${left}px`;
    dom.cropSelectionBox.style.top = `${top}px`;
    dom.cropSelectionBox.style.width = `${width}px`;
    dom.cropSelectionBox.style.height = `${height}px`;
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
// Modals (Settings & Bookmarklet)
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
      '字幕檔會以標準 .srt 存放在你的「我的雲端硬碟 > AIs > 影譯字幕雲端庫」，之後再開同影片或網址就會自動媒合匯入、免重翻！';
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
  const prevChunk = state.settings.chunkSec;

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

  // If a YouTube/local video was waiting for API key (and not locked by imported subtitle), kick off translation!
  if (state.settings.apiKey && !state.importedSubtitleLock) {
    if (state.mode === 'youtube' || (state.mode === 'local' && state.localTranslateMode === 'pretranslate')) {
      if (prevLang !== state.settings.targetLang || prevChunk !== state.settings.chunkSec) {
        state.cues = [];
        initSegments(state.duration, []);
        renderTranscriptList();
      }
      if (!state.pretransRunning && !state.pretransPaused) {
        runPreTranslationLoop(state.sessionToken);
      }
    } else if (state.mode === 'local' && state.localTranslateMode === 'lookahead') {
      if (state.localLookAheadEngine === 'none' || prevLang !== state.settings.targetLang) {
        startLocalLookAheadPipeline();
      } else if (
        (state.localLookAheadEngine === 'memory' || state.localLookAheadEngine === 'mp4') &&
        !state.pretransRunning &&
        !state.pretransPaused
      ) {
        runPreTranslationLoop(state.sessionToken);
      }
    } else if (state.mode === 'local' && state.localTranslateMode === 'realtime') {
      if (!dom.nativeVideo.paused) {
        startLocalMediaRealtimePipeline();
      } else {
        setStatus('ready', '影音檔已載入・按下播放鍵立即進行極速串流翻譯');
        dom.subZh.textContent = '🎧 已設定金鑰！按下播放鍵即自動極速串流翻譯成中文字幕';
      }
    }
  }
}

function openBookmarkletModal() {
  const baseUrl = window.location.origin + window.location.pathname;
  const code = buildLargestVideoBookmarklet(baseUrl);
  dom.bookmarkletDragLink.href = code;
  dom.bookmarkletModal.classList.remove('hidden');
}

function closeBookmarkletModal() {
  dom.bookmarkletModal.classList.add('hidden');
}

// ============================================================================
// Cloud Subtitle Vault Modal (Browse, Auto-Apply, Download, Delete)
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
      '<strong>☁️ 只需設定一次，即可把字幕檔自動存到你的 Google Drive 並自動媒合！</strong>' +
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
          String(it.fileName || '').toLowerCase().includes(q) ||
          String(it.videoId || '').toLowerCase().includes(q)
      )
    : all;

  dom.cloudVaultList.innerHTML = '';
  if (filtered.length === 0) {
    dom.cloudVaultList.innerHTML =
      all.length === 0
        ? '<div class="transcript-empty">雲端字幕庫目前是空的。<br />載入影片並產生或匯入字幕後，就會自動歸檔在這裡！</div>'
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
      item.mediaType === 'youtube' ? 'YouTube' : '本機／網址',
      item.targetLang || 'zh-TW',
      dtStr,
    ].filter(Boolean);
    metaRow.textContent = parts.join(' · ');

    info.appendChild(titleRow);
    info.appendChild(metaRow);

    const actions = document.createElement('div');
    actions.className = 'vault-item-actions';

    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'mini-btn active-toggle';
    applyBtn.textContent = '套用字幕';
    applyBtn.addEventListener('click', async () => {
      applyBtn.disabled = true;
      applyBtn.textContent = '載入中...';
      try {
        const res = await fetchCloudSubtitleByKey(state.settings, item.mediaKey);
        if (!res.found || res.cues.length === 0) {
          showToast('找不到這份字幕的內容');
          return;
        }
        applyImportedOrMatchedSubtitles({
          cues: res.cues,
          source: 'cloud-complete',
          detectedLang: res.meta?.detectedLang || '',
          duration: Number(res.meta?.duration) || 0,
          label: item.title || item.fileName,
          syncToCloud: false,
        });
        closeCloudVaultModal();
      } catch (err) {
        showToast(`套用失敗：${err.message}`, 4500);
      } finally {
        applyBtn.disabled = false;
        applyBtn.textContent = '套用字幕';
      }
    });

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

    actions.appendChild(applyBtn);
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
// Event Binding & Boot
// ============================================================================

function bindEvents() {
  dom.urlForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    loadFromUrl(dom.videoUrlInput.value);
  });

  dom.videoUrlInput.addEventListener('input', () => {
    dom.clearUrlBtn.classList.toggle('hidden', !dom.videoUrlInput.value);
  });

  dom.clearUrlBtn.addEventListener('click', () => {
    dom.videoUrlInput.value = '';
    dom.clearUrlBtn.classList.add('hidden');
    dom.videoUrlInput.focus();
  });

  dom.tabCaptureBtn.addEventListener('click', () => {
    if (isDocumentPiPSupported()) {
      openFloatingSubtitleBar({ promptPickTab: state.mode !== 'capture' });
    } else {
      startTabCapture();
    }
  });
  dom.openPipFromCaptureBtn?.addEventListener('click', () => openFloatingSubtitleBar({ promptPickTab: false }));
  dom.capturePauseBtn?.addEventListener('click', () => toggleCapturePause());
  dom.fallbackOpenAndPipBtn?.addEventListener('click', async () => {
    const targetUrl = state.source?.url || dom.openOriginalPageLink?.href || '';
    // Start Document PiP synchronously while opener tab holds fresh user activation,
    // and open the original video webpage right alongside it so user lands directly on the video!
    const pipPromise = openFloatingSubtitleBar({ promptPickTab: true });
    if (targetUrl && /^https?:\/\//i.test(targetUrl)) {
      const opened = window.open(targetUrl, '_blank', 'noopener,noreferrer');
      if (!opened) {
        dom.openOriginalPageLink?.classList.remove('hidden');
        showToast('瀏覽器阻擋自動彈窗，請點「↗ 開啟原網頁」開啟影片分頁', 4500);
      }
    }
    await pipPromise;
  });
  dom.fallbackPipOnlyBtn?.addEventListener('click', () => openFloatingSubtitleBar({ promptPickTab: true }));
  dom.fallbackCaptureBtn.addEventListener('click', () => startTabCapture());

  dom.localFileBtn.addEventListener('click', () => dom.localFileInput.click());
  dom.localChangeFileBtn.addEventListener('click', () => dom.localFileInput.click());
  dom.localFileInput.addEventListener('change', (ev) => {
    const file = ev.target.files?.[0];
    if (file) loadLocalVideoFile(file);
    dom.localFileInput.value = '';
  });

  // Subtitle file import (.srt / .vtt / .ass / .json) -> immediately disables realtime AI generation!
  dom.importSubTopBtn?.addEventListener('click', () => dom.importSubFileInput?.click());
  dom.importSubBtn?.addEventListener('click', () => dom.importSubFileInput?.click());
  dom.importSubFileInput?.addEventListener('change', (ev) => {
    const file = ev.target.files?.[0];
    if (file) importSubtitleFromFile(file);
    dom.importSubFileInput.value = '';
  });

  // Manual 1-click "Generate Full Subtitle" & "Save to Cloud Now"
  dom.generateFullSubBtn?.addEventListener('click', () => {
    startFullSubtitleGeneration({ forceRestart: state.importedSubtitleLock });
  });
  dom.cloudSyncNowBtn?.addEventListener('click', () => {
    syncCurrentSubtitlesToCloud({
      complete: Boolean(state.importedSubtitleLock || (state.segments.length > 0 && state.segments.every((s) => s.status === 'done'))),
      silent: false,
    });
  });

  // Local media player lifecycle -> automatic live audio translation on Play/Pause/Seek!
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
    if (state.importedSubtitleLock) {
      dom.audioBackdropSub.textContent = '✅ 播放中・已匯入完整字幕（免即時生成・0 延遲同步）';
      updateLocalToolbarUI();
      return;
    }
    dom.audioBackdropSub.textContent =
      state.localTranslateMode === 'realtime'
        ? '⚡ 播放中・極速串流語音翻譯進行中...'
        : '🚀 播放中・0 延遲超前預譯字幕同步中';

    if (state.localTranslateMode === 'lookahead' && state.localRealtimeEnabled) {
      if (state.localLookAheadEngine === 'scout' && state.lookAheadScout) {
        await state.lookAheadScout.resumeFromUserGesture();
      } else if (state.localLookAheadEngine === 'none' && state.settings.apiKey) {
        await startLocalLookAheadPipeline();
      }
    } else if (state.localTranslateMode === 'realtime' && state.localRealtimeEnabled) {
      if (!state.audioCapture) {
        await startLocalMediaRealtimePipeline();
      } else {
        await state.audioCapture.resumeContext();
        state.audioCapture.setPaused(false);
        setStatus(
          'live',
          state.settings.liveEngine === 'live'
            ? '🚀 影音檔 3.8 Live 極速同傳進行中'
            : `⚡ 影音檔極速串流聽譯中（${state.settings.model}）`
        );
      }
    }
    updateLocalToolbarUI();
  });

  dom.nativeVideo.addEventListener('pause', () => {
    if (state.mode !== 'local') return;
    dom.audioDisc.classList.remove('playing');
    if (state.importedSubtitleLock) {
      dom.audioBackdropSub.textContent = '⏸ 已暫停播放（已匯入字幕，無 API 消耗）';
      updateLocalToolbarUI();
      return;
    }
    if (state.localTranslateMode === 'realtime') {
      state.audioCapture?.setPaused(true, { flush: true });
      state.liveClient?.sendAudioStreamEnd();
      dom.audioBackdropSub.textContent = '⏸ 已暫停播放（靜止不消耗 API 額度）';
      setStatus('ready', '已暫停播放（再按播放即繼續即時翻譯）');
    } else if (state.localTranslateMode === 'lookahead' && state.localRealtimeEnabled) {
      dom.audioBackdropSub.textContent = '⏸ 主畫面已暫停・背景仍持續產生完整字幕檔中';
    }
    updateLocalToolbarUI();
  });

  dom.nativeVideo.addEventListener('seeking', () => {
    if (state.mode !== 'local' || state.importedSubtitleLock) return;
    if (state.localTranslateMode === 'realtime') {
      state.audioCapture?.clearBuffers();
      state.liveClient?.sendAudioStreamEnd();
    } else if (state.localTranslateMode === 'lookahead' && state.localLookAheadEngine === 'scout') {
      handleLookAheadSeek(Number(dom.nativeVideo.currentTime) || 0);
    } else {
      prioritizeChunkForTime(Number(dom.nativeVideo.currentTime) || 0);
    }
  });

  dom.nativeVideo.addEventListener('ended', () => {
    if (state.mode !== 'local') return;
    dom.audioDisc.classList.remove('playing');
    if (state.localTranslateMode === 'realtime') {
      state.audioCapture?.setPaused(true, { flush: true });
      state.liveClient?.sendAudioStreamEnd();
      dom.audioBackdropSub.textContent = '✅ 播放結束（可點右下角「⬇ .SRT」下載字幕檔）';
      setStatus('ready', `播放結束・共即時翻譯 ${state.cues.length} 句字幕`);
    }
    updateLocalToolbarUI();
  });

  dom.localTranslateModeSelect.addEventListener('change', () => {
    switchLocalTranslateMode(dom.localTranslateModeSelect.value);
  });

  dom.localLiveEngineSelect.addEventListener('change', () => {
    state.settings.liveEngine = dom.localLiveEngineSelect.value;
    dom.liveEngineSelect.value = state.settings.liveEngine;
    saveSettingsToStorage();
    if (state.mode === 'local' && state.localTranslateMode === 'realtime' && state.localRealtimeEnabled) {
      startLocalMediaRealtimePipeline();
    }
  });

  dom.localRealtimeToggleBtn.addEventListener('click', async () => {
    state.localRealtimeEnabled = !state.localRealtimeEnabled;
    if (state.localTranslateMode === 'lookahead') {
      if (state.localLookAheadEngine === 'scout') {
        state.lookAheadScout?.setUserPaused(!state.localRealtimeEnabled);
        if (state.localRealtimeEnabled) {
          drainLookAheadQueue(state.sessionToken);
        }
      } else if (state.localLookAheadEngine === 'memory' || state.localLookAheadEngine === 'mp4') {
        state.pretransPaused = !state.localRealtimeEnabled;
        if (state.pretransPaused) {
          abortAllPretransControllers();
        } else {
          runPreTranslationLoop(state.sessionToken);
        }
        updatePauseButtonUI();
      } else if (state.localRealtimeEnabled) {
        await startLocalLookAheadPipeline();
      }
      setStatus('ready', state.localRealtimeEnabled ? '🚀 已恢復超前同步預譯' : '⏸ 已暫停超前同步預譯');
    } else {
      if (!state.localRealtimeEnabled) {
        stopLocalRealtimePipeline();
        setStatus('ready', '已暫停本機影音檔即時翻譯');
      } else if (!dom.nativeVideo.paused) {
        await startLocalMediaRealtimePipeline();
      }
    }
    updateLocalToolbarUI();
  });

  // Drag & drop local video/audio OR subtitle (.srt/.vtt/.ass) file anywhere onto the page
  const isMediaFile = (file) =>
    file &&
    (file.type.startsWith('video/') ||
      file.type.startsWith('audio/') ||
      /\.(mp4|mkv|webm|mov|avi|m4v|mp3|m4a|wav|flac|ogg|aac)$/i.test(file.name || ''));
  const isSubtitleFile = (file) =>
    file && /\.(srt|vtt|ass|ssa)$/i.test(file.name || '');

  document.addEventListener('dragover', (ev) => {
    if (ev.dataTransfer?.types?.includes('Files')) {
      ev.preventDefault();
      dom.videoViewport.classList.add('drag-over');
    }
  });
  document.addEventListener('dragleave', (ev) => {
    if (ev.relatedTarget === null) {
      dom.videoViewport.classList.remove('drag-over');
    }
  });
  document.addEventListener('drop', (ev) => {
    dom.videoViewport.classList.remove('drag-over');
    const files = Array.from(ev.dataTransfer?.files || []);
    if (files.length === 0) return;
    const media = files.find(isMediaFile);
    const sub = files.find(isSubtitleFile);
    if (media && sub) {
      ev.preventDefault();
      loadLocalVideoFile(media).then(() => importSubtitleFromFile(sub));
    } else if (sub) {
      ev.preventDefault();
      importSubtitleFromFile(sub);
    } else if (media) {
      ev.preventDefault();
      loadLocalVideoFile(media);
    }
  });

  // Model & Live Engine quick switches
  dom.quickModelSelect.addEventListener('change', () => {
    state.settings.model = dom.quickModelSelect.value;
    saveSettingsToStorage();
    syncFloatingPip();
    showToast(`已切換模型：${state.settings.model}`);
  });

  dom.captureSyncModeBtn?.addEventListener('click', () => {
    setSyncTheaterMode(!state.settings.syncTheaterEnabled);
  });

  dom.captureDelaySelect?.addEventListener('change', () => {
    setSyncDelaySec(Number(dom.captureDelaySelect.value) || 3);
  });

  dom.liveEngineSelect.addEventListener('change', () => {
    state.settings.liveEngine = dom.liveEngineSelect.value;
    saveSettingsToStorage();
    syncFloatingPip();
    if (state.mode === 'capture') {
      startLiveAudioPipeline();
    }
  });

  dom.cropToggleBtn.addEventListener('click', () => setCropMode(!state.cropMode));
  dom.resetCropBtn.addEventListener('click', () => {
    clearVideoCrop();
    showToast('已還原完整分頁畫面');
  });
  dom.stopCaptureBtn.addEventListener('click', () => {
    if (state.cues.length > 0 && isCloudConfigured(state.settings) && state.mediaIdentity) {
      syncCurrentSubtitlesToCloud({ complete: false, silent: true });
    }
    stopTabCaptureInternal();
    setStatus('idle', '已停止分頁擷取');
  });

  // Playback speed (1.0x / 1.5x / 2.0x) & ±5s quick buttons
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
      dom.pretransStatusText.textContent = '⏸ 已暫停後台預譯（已譯好的字幕仍正常同步顯示）';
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
  dom.floatingPipBtn?.addEventListener('click', () => {
    if (floatingPip.isOpen) {
      floatingPip.close();
    } else {
      openFloatingSubtitleBar({ promptPickTab: state.mode === 'empty' || state.mode === 'webpage' });
    }
  });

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

    // Invalidate any in-flight look-ahead / pre-translation responses from before clearing
    state.lookAheadEpoch += 1;
    state.cues = [];
    state.lookAheadCoveredRanges = [];
    state.lookAheadQueue = [];
    state.lastTranslatedContext = '';
    state.activeCueIndex = -1;
    state.activeSubRenderKey = '';
    state.importedSubtitleLock = false;
    state.subtitleSource = 'none';
    state.cloudSyncedCueCount = 0;

    const curTime = getCurrentPlayerTime();
    let restarted = false;

    if (state.mode === 'local' && state.localTranslateMode === 'lookahead' && state.localLookAheadEngine === 'scout') {
      if (state.lookAheadScout && state.localRealtimeEnabled) {
        state.lookAheadScout.jumpTo(curTime).catch(() => {});
        restarted = true;
      } else if (state.localRealtimeEnabled && state.settings.apiKey) {
        startLocalScoutPipeline(curTime);
        restarted = true;
      }
    } else if (state.segments.length > 0) {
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
    } else if (state.mode === 'local' && state.localTranslateMode === 'realtime') {
      state.liveQueue = [];
      state.audioCapture?.clearBuffers();
      state.liveClient?.sendAudioStreamEnd();
      dom.subZh.classList.remove('interim');
      dom.subZh.textContent = '';
      dom.subOrig.textContent = '';
    } else if (state.mode === 'capture') {
      state.liveQueue = [];
      state.liveBufferedInterim = null;
      state.audioCapture?.clearBuffers();
      dom.subZh.classList.remove('interim');
      dom.subZh.textContent = '';
      dom.subOrig.textContent = '';
    } else {
      dom.subZh.classList.remove('interim');
      dom.subZh.textContent = '已清除此影片字幕快取';
      dom.subOrig.textContent = '';
    }

    renderTranscriptList();
    updateLocalToolbarUI();
    updateSubtitleSourceBadgeUI();
    syncSubtitleLoop();
    showToast(restarted ? '已清除字幕快取，正在從目前播放位置重新翻譯...' : '已清除目前影片字幕');
  });

  // Modals (Settings, Cloud Vault, Bookmarklet)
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

  dom.bookmarkletBtn.addEventListener('click', openBookmarkletModal);
  dom.closeBookmarkletBtn.addEventListener('click', closeBookmarkletModal);
  dom.doneBookmarkletBtn.addEventListener('click', closeBookmarkletModal);
  dom.bookmarkletDragLink.addEventListener('click', (ev) => {
    ev.preventDefault();
    showToast('請「按住這個按鈕並拖曳」到 Chrome 書籤列上使用！', 4000);
  });
  dom.copyBookmarkletBtn.addEventListener('click', async () => {
    const baseUrl = window.location.origin + window.location.pathname;
    const code = buildLargestVideoBookmarklet(baseUrl);
    try {
      await navigator.clipboard.writeText(code);
      showToast('已複製書籤程式碼！可在 Chrome 新增書籤並貼到網址欄');
    } catch {
      showToast('複製失敗，請直接拖曳上方按鈕到書籤列');
    }
  });

  // Close modal on backdrop click or Escape
  [dom.settingsModal, dom.bookmarkletModal, dom.cloudVaultModal].filter(Boolean).forEach((backdrop) => {
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) {
        backdrop.classList.add('hidden');
      }
    });
  });

  // Capture-phase ArrowLeft / ArrowRight (±5s) so native <video controls> doesn't double-jump
  window.addEventListener(
    'keydown',
    (ev) => {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      if (ev.ctrlKey || ev.altKey || ev.metaKey || ev.shiftKey) return;
      const el = document.activeElement;
      const tag = el?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return;
      if (state.mode !== 'youtube' && state.mode !== 'local' && state.mode !== 'direct' && state.mode !== 'hls') {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      seekByDelta(ev.key === 'ArrowRight' ? 5 : -5);
    },
    true
  );

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      closeSettingsModal();
      closeBookmarkletModal();
      closeCloudVaultModal();
      if (state.cropMode) setCropMode(false);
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

  bindCropDragHandlers();
}

function handleIncomingQueryParams() {
  const params = new URLSearchParams(window.location.search);
  const urlParam = params.get('url');
  const titleParam = params.get('title') || '';
  const modeParam = params.get('mode') || '';
  const cropParam = params.get('crop') || '';

  if (cropParam) {
    const nums = cropParam.split(',').map(Number);
    if (nums.length === 4 && nums.every((n) => Number.isFinite(n))) {
      const [x1, y1, x2, y2] = nums;
      const w = x2 - x1;
      const h = y2 - y1;
      if (w >= 0.1 && h >= 0.1 && w <= 1 && h <= 1) {
        state.pendingCrop = { x: x1, y: y1, w, h };
      }
    }
  }

  if (urlParam) {
    dom.videoUrlInput.value = urlParam;
    dom.clearUrlBtn.classList.remove('hidden');
    if (modeParam === 'tab') {
      loadFromUrl(urlParam, { providedTitle: titleParam });
    } else {
      loadFromUrl(urlParam, { providedTitle: titleParam });
    }
  }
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
    // Strip secrets from URL bar immediately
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
  handleIncomingQueryParams();

  state.syncTimer = setInterval(syncSubtitleLoop, 60);
}

init();
