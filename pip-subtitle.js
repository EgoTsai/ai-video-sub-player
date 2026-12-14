/**
 * pip-subtitle.js — Switchable Always-On-Top 0s Sync Theater & Floating Subtitle Bar
 * (Chrome Document Picture-in-Picture)
 *
 * Two seamless 1-click modes inside the same always-on-top floating window:
 *  1. 📺 Sync Theater Mode (default for URLs):
 *     - Plays the 3s-buffered (user-adjustable 2s–5s) A/V-locked video + audio inside the
 *       resizable floating theater while the original tab stays active & muted behind it
 *       (document.hidden === false -> NEVER auto-pauses, zero double echo!).
 *     - Supports interactive ✂️ drag-to-crop right inside the floating theater to hide
 *       webpage sidebars/ads and zoom straight into the main video.
 *     - Supports ▬ temporary minimize (keeps sync playback running while you click play/seek
 *       on the original webpage behind it) and ⬜ restore.
 *  2. 🪟 Direct Subtitle Bar Mode:
 *     - Compact always-on-top subtitle strip over the original webpage with 0ms audio pass-through.
 *     - Switch back to 📺 Sync Theater anytime in 1 click without re-picking the tab!
 */

const PIP_FONT_SIZES = [
  { zh: 18, orig: 12 },
  { zh: 24, orig: 14 },
  { zh: 30, orig: 17 },
  { zh: 36, orig: 20 },
];

const PIP_STYLES = `
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: #060a12;
  color: #f8fafc;
  font-family: "Noto Sans TC", "Microsoft JhengHei", "Inter", system-ui, -apple-system, sans-serif;
  user-select: none;
}
.pip-shell {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: radial-gradient(circle at 50% 0%, rgba(20, 184, 166, 0.14), rgba(6, 10, 18, 0.99) 65%);
  border: 1px solid rgba(45, 212, 191, 0.25);
}
.pip-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  padding: 5px 10px;
  background: rgba(15, 23, 42, 0.9);
  border-bottom: 1px solid rgba(148, 163, 184, 0.14);
  opacity: 0.72;
  transition: opacity 0.18s ease;
  flex-shrink: 0;
  z-index: 5;
}
.pip-shell:hover .pip-bar,
.pip-shell.needs-action .pip-bar,
.pip-shell.cropping .pip-bar {
  opacity: 1;
}
.pip-left {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  overflow: hidden;
  flex: 1 1 170px;
}
.pip-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #64748b;
  flex-shrink: 0;
}
.pip-dot.live {
  background: #2dd4bf;
  box-shadow: 0 0 8px rgba(45, 212, 191, 0.85);
}
.pip-dot.working {
  background: #38bdf8;
  box-shadow: 0 0 8px rgba(56, 189, 248, 0.75);
}
.pip-dot.paused {
  background: #f59e0b;
}
.pip-dot.error {
  background: #fb7185;
}
.pip-status {
  font-size: 11.5px;
  font-weight: 600;
  color: #cbd5e1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.pip-meter {
  width: 38px;
  height: 5px;
  border-radius: 99px;
  background: rgba(148, 163, 184, 0.22);
  overflow: hidden;
  flex-shrink: 0;
}
.pip-meter-fill {
  height: 100%;
  width: 0%;
  background: linear-gradient(90deg, #14b8a6, #38bdf8);
  transition: width 0.08s linear;
}
.pip-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  flex-shrink: 0;
}
.pip-btn {
  appearance: none;
  border: 1px solid rgba(148, 163, 184, 0.26);
  background: rgba(30, 41, 59, 0.88);
  color: #e2e8f0;
  border-radius: 6px;
  padding: 3px 8px;
  font-size: 11.5px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s, border-color 0.15s;
}
.pip-btn:hover {
  background: rgba(51, 65, 85, 0.95);
  border-color: rgba(45, 212, 191, 0.55);
  color: #fff;
}
.pip-btn.primary {
  background: linear-gradient(135deg, #0d9488, #0284c7);
  border-color: rgba(45, 212, 191, 0.7);
  color: #fff;
  padding: 4px 10px;
}
.pip-btn.primary:hover {
  filter: brightness(1.1);
}
.pip-btn.active {
  background: rgba(20, 184, 166, 0.22);
  border-color: rgba(45, 212, 191, 0.7);
  color: #5eead4;
}
.pip-btn.danger {
  border-color: rgba(244, 63, 94, 0.45);
  color: #fda4af;
}
.pip-btn.danger:hover {
  background: rgba(225, 29, 72, 0.3);
  color: #fff;
}
.pip-btn.hidden,
.pip-select.hidden,
.pip-vol-wrap.hidden,
.hidden {
  display: none !important;
}
.pip-select {
  appearance: auto;
  border: 1px solid rgba(45, 212, 191, 0.35);
  background: rgba(15, 23, 42, 0.94);
  color: #e2e8f0;
  border-radius: 6px;
  padding: 2px 6px;
  font-size: 11.5px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  max-width: 185px;
  outline: none;
}
.pip-select.delay-select {
  max-width: 82px;
  border-color: rgba(56, 189, 248, 0.45);
  color: #bae6fd;
}
.pip-select:hover,
.pip-select:focus {
  border-color: rgba(45, 212, 191, 0.78);
  color: #fff;
}
.pip-vol-wrap {
  display: flex;
  align-items: center;
  gap: 4px;
  background: rgba(15, 23, 42, 0.75);
  border: 1px solid rgba(148, 163, 184, 0.22);
  border-radius: 6px;
  padding: 1px 6px 1px 4px;
}
.pip-vol-btn {
  appearance: none;
  border: none;
  background: transparent;
  color: #e2e8f0;
  font-size: 12px;
  cursor: pointer;
  padding: 1px 2px;
  line-height: 1;
}
.pip-vol-range {
  width: 48px;
  height: 4px;
  accent-color: #2dd4bf;
  cursor: pointer;
}

/* Delayed Sync Theater Video Viewport */
.pip-video-stage {
  flex: 1 1 auto;
  min-height: 0;
  position: relative;
  overflow: hidden;
  background: #000;
  display: flex;
  align-items: center;
  justify-content: center;
}
.pip-video-wrap {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
}
#pipDelayedVideo {
  position: absolute;
  top: 0;
  left: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
}
#pipDelayedVideo.cropped {
  object-fit: fill;
}

/* Initial 3s Sync Buffer Warmup Overlay */
.pip-buffer-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 20px;
  background: radial-gradient(circle at 50% 45%, rgba(15, 23, 42, 0.88), rgba(6, 10, 18, 0.96));
  z-index: 3;
  text-align: center;
}
.pip-buffer-title {
  font-size: 15px;
  font-weight: 700;
  color: #f0fdfa;
}
.pip-buffer-sub {
  font-size: 12.5px;
  color: #94a3b8;
  max-width: 460px;
  line-height: 1.5;
}
.pip-buffer-bar {
  width: min(320px, 80%);
  height: 7px;
  border-radius: 99px;
  background: rgba(148, 163, 184, 0.22);
  overflow: hidden;
}
.pip-buffer-bar-fill {
  height: 100%;
  width: 0%;
  border-radius: 99px;
  background: linear-gradient(90deg, #14b8a6, #38bdf8);
  transition: width 0.18s linear;
}

/* Drag-to-Crop Overlay inside Floating Theater */
.pip-crop-overlay {
  position: absolute;
  inset: 0;
  background: rgba(2, 6, 23, 0.42);
  cursor: crosshair;
  z-index: 4;
}
.pip-crop-hint {
  position: absolute;
  top: 12px;
  left: 50%;
  transform: translateX(-50%);
  background: rgba(15, 23, 42, 0.92);
  border: 1px solid rgba(45, 212, 191, 0.6);
  color: #ccfbf1;
  padding: 6px 14px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  pointer-events: none;
  white-space: nowrap;
}
.pip-crop-box {
  position: absolute;
  border: 2px solid #2dd4bf;
  background: rgba(20, 184, 166, 0.16);
  box-shadow: 0 0 0 9999px rgba(2, 6, 23, 0.55);
  pointer-events: none;
}

/* Subtitle Stage (Full height in bar mode; pinned cinema strip in theater mode) */
.pip-stage {
  flex: 1;
  min-height: 0;
  padding: 8px 16px 12px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 5px;
  overflow: hidden;
}
.pip-shell.theater-active .pip-stage {
  flex: 0 0 auto;
  min-height: 78px;
  max-height: 138px;
  padding: 10px 18px 12px;
  background: rgba(6, 10, 18, 0.96);
  border-top: 1px solid rgba(45, 212, 191, 0.22);
}
.pip-cta-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
.pip-cta-hint {
  font-size: 13px;
  color: #cbd5e1;
  line-height: 1.45;
  max-width: 720px;
}
.pip-cta-row {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 8px;
}
.pip-cta-btn {
  appearance: none;
  border: 1px solid rgba(45, 212, 191, 0.75);
  background: linear-gradient(135deg, #14b8a6, #0ea5e9);
  color: #04131a;
  font-family: inherit;
  font-size: 13.5px;
  font-weight: 700;
  padding: 8px 17px;
  border-radius: 999px;
  cursor: pointer;
  box-shadow: 0 6px 20px rgba(20, 184, 166, 0.35);
  transition: transform 0.12s ease, filter 0.15s ease;
}
.pip-cta-btn:hover {
  filter: brightness(1.08);
  transform: translateY(-1px);
}
.pip-cta-btn.secondary {
  background: rgba(30, 41, 59, 0.9);
  border-color: rgba(148, 163, 184, 0.35);
  color: #e2e8f0;
  box-shadow: none;
  font-weight: 600;
  font-size: 12.5px;
  padding: 7px 14px;
}
.pip-cta-btn.secondary:hover {
  border-color: rgba(45, 212, 191, 0.6);
  color: #fff;
}
.pip-sub-wrap {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
}
.pip-zh {
  font-size: 24px;
  font-weight: 700;
  line-height: 1.32;
  color: #ffffff;
  text-shadow: 0 2px 10px rgba(0, 0, 0, 0.9), 0 0 2px rgba(0, 0, 0, 0.95);
  word-break: break-word;
  max-width: 100%;
}
.pip-zh.interim {
  color: #99f6e4;
}
.pip-orig {
  font-size: 14px;
  font-weight: 500;
  line-height: 1.35;
  color: #94a3b8;
  word-break: break-word;
  max-width: 100%;
}
`;

export function isDocumentPiPSupported() {
  return (
    typeof window !== 'undefined' &&
    'documentPictureInPicture' in window &&
    typeof window.documentPictureInPicture?.requestWindow === 'function'
  );
}

export class FloatingSubtitlePiP {
  constructor(callbacks = {}) {
    this.callbacks = callbacks;
    this.pipWindow = null;
    this.els = {};
    this._cropMode = false;
    this._activeCrop = null;
    this._videoCollapsed = false;
    this._muted = false;
    this._volume = 1.0;

    this._lastState = {
      zh: '',
      orig: '',
      interim: false,
      showOriginal: true,
      fontSizeIndex: 1,
      statusKind: 'idle',
      statusText: '懸浮字幕就緒',
      capturing: false,
      paused: false,
      needsPickTab: false,
      showCloudBtn: false,
      cueCount: 0,
      selectedModelValue: 'vad:gemini-3.5-flash-lite',
      // Sync Delay Theater state
      theaterMode: true,
      delaySec: 3,
      buffering: false,
      bufferSec: 0,
      bufferTargetSec: 3,
      syncSupported: true,
    };
  }

  get isOpen() {
    return Boolean(this.pipWindow && !this.pipWindow.closed);
  }

  get videoElement() {
    return this.isOpen ? this.els.video || null : null;
  }

  async open({ width = 940, height = 186 } = {}) {
    if (!isDocumentPiPSupported()) {
      throw new Error('此瀏覽器不支援置頂懸浮視窗（請使用新版電腦版 Chrome / Edge）');
    }
    if (this.isOpen) {
      try {
        this.pipWindow.focus();
      } catch {
        // ignore
      }
      return this.pipWindow;
    }

    const pipWin = await window.documentPictureInPicture.requestWindow({
      width,
      height,
      disallowReturnToOpener: false,
    });
    this.pipWindow = pipWin;
    this._cropMode = false;
    this._videoCollapsed = false;
    this._buildDom(pipWin);
    this._renderAll();

    pipWin.addEventListener('pagehide', () => {
      this.pipWindow = null;
      this.els = {};
      this._cropMode = false;
      this.callbacks.onClose?.();
    });

    return pipWin;
  }

  resizeTo(width, height) {
    if (!this.isOpen) return;
    try {
      this.pipWindow.resizeTo(width, height);
    } catch {
      // Some window managers restrict programmatic resize without fresh user gesture
    }
  }

  close() {
    if (this.isOpen) {
      try {
        this.pipWindow.close();
      } catch {
        // ignore
      }
    }
    this.pipWindow = null;
    this.els = {};
    this._cropMode = false;
  }

  applyCrop(crop) {
    this._activeCrop = crop && crop.w >= 0.08 && crop.h >= 0.08 ? crop : null;
    this._applyCropToVideoEl();
    this._renderAll();
  }

  clearCrop() {
    this._activeCrop = null;
    this._cropMode = false;
    this._applyCropToVideoEl();
    this._renderAll();
  }

  _applyCropToVideoEl() {
    const v = this.els.video;
    if (!v) return;
    const c = this._activeCrop;
    if (c) {
      v.classList.add('cropped');
      v.style.width = `${(100 / c.w).toFixed(3)}%`;
      v.style.height = `${(100 / c.h).toFixed(3)}%`;
      v.style.left = `${(-(c.x / c.w) * 100).toFixed(3)}%`;
      v.style.top = `${(-(c.y / c.h) * 100).toFixed(3)}%`;
    } else {
      v.classList.remove('cropped');
      v.style.width = '100%';
      v.style.height = '100%';
      v.style.left = '0';
      v.style.top = '0';
    }
  }

  _setCropMode(enabled) {
    this._cropMode = Boolean(enabled);
    if (this._cropMode) {
      // Show full uncropped frame so user can drag accurately
      this._activeCrop = null;
      this._applyCropToVideoEl();
    }
    if (this.els.cropBox) this.els.cropBox.classList.add('hidden');
    this._renderAll();
  }

  _buildDom(pipWin) {
    const doc = pipWin.document;
    doc.title = '影譯字幕 — 0 秒對嘴同步劇院 & 懸浮字幕';

    const style = doc.createElement('style');
    style.textContent = PIP_STYLES;
    doc.head.appendChild(style);

    doc.body.innerHTML = `
      <div class="pip-shell" id="pipShell">
        <div class="pip-bar">
          <div class="pip-left">
            <span class="pip-dot" id="pipDot"></span>
            <span class="pip-status" id="pipStatus">懸浮字幕就緒</span>
            <div class="pip-meter" title="影片收音量">
              <div class="pip-meter-fill" id="pipMeterFill"></div>
            </div>
          </div>
          <div class="pip-actions">
            <button type="button" class="pip-btn active hidden" id="pipModeToggleBtn" title="一鍵切換「📺 3 秒緩衝對嘴劇院（0.0 秒同步）」或「🪟 輕量字幕條（原網頁直看）」">📺 同步劇院</button>
            <select class="pip-select delay-select hidden" id="pipDelaySelect" title="調整影音同步緩衝秒數（越大越有充裕時間讓高精準模型提前翻完）">
              <option value="2">⏱ 2秒</option>
              <option value="3" selected>⏱ 3秒</option>
              <option value="4">⏱ 4秒</option>
              <option value="5">⏱ 5秒</option>
            </select>
            <button type="button" class="pip-btn hidden" id="pipCollapseVideoBtn" title="暫時縮小劇院畫面以操作背後原網頁的暫停／拉進度條（同步播放不中斷）">▬ 縮小</button>
            <button type="button" class="pip-btn hidden" id="pipCropBtn" title="在畫面上拖曳框選主影片區域，自動隱藏原網頁側欄與廣告">✂️ 框選</button>
            <button type="button" class="pip-btn hidden" id="pipResetCropBtn" title="還原完整畫面">↺ 還原</button>
            <div class="pip-vol-wrap hidden" id="pipVolWrap" title="調整同步劇院音量">
              <button type="button" class="pip-vol-btn" id="pipMuteBtn" aria-label="靜音">🔊</button>
              <input type="range" class="pip-vol-range" id="pipVolRange" min="0" max="1" step="0.05" value="1" />
            </div>
            <select class="pip-select" id="pipModelSelect" title="直接切換即時翻譯模型（切換後立刻生效，免切回主分頁）">
              <option value="live-translate:gemini-3.5-live-translate-preview">🌐 3.5 Live Translate（極速同步）</option>
              <option value="live:gemini-3.8-live">🚀 3.8 Live（極速同傳）</option>
              <option value="vad:gemini-3.5-flash-lite">⚡ 3.5 Flash-Lite（最省）</option>
              <option value="vad:gemini-3.8-flash">✨ 3.8 Flash（均衡）</option>
              <option value="vad:gemini-4-hydrogen">💎 4 Hydrogen（高精準）</option>
              <option value="vad:gemini-4-argon">🧠 4 Argon（旗艦）</option>
            </select>
            <button type="button" class="pip-btn primary" id="pipPickTabBtn" title="選取正在播放影片的 Chrome 分頁">🎙️ 選取分頁</button>
            <button type="button" class="pip-btn hidden" id="pipPauseBtn" title="暫停／繼續即時翻譯">⏸ 暫停</button>
            <button type="button" class="pip-btn" id="pipOrigBtn" title="顯示／隱藏原文">原文</button>
            <button type="button" class="pip-btn" id="pipFontDecBtn" title="縮小字體">A-</button>
            <button type="button" class="pip-btn" id="pipFontIncBtn" title="放大字體">A+</button>
            <button type="button" class="pip-btn hidden" id="pipCloudBtn" title="立即儲存字幕至 Google Drive 雲端">☁️</button>
            <button type="button" class="pip-btn hidden" id="pipSrtBtn" title="匯出 .SRT 字幕檔">⬇ .SRT</button>
            <button type="button" class="pip-btn danger hidden" id="pipStopBtn" title="停止分頁擷取">⏹</button>
          </div>
        </div>

        <div class="pip-video-stage hidden" id="pipVideoStage">
          <div class="pip-video-wrap" id="pipVideoWrap">
            <video id="pipDelayedVideo" playsinline></video>
          </div>
          <div class="pip-buffer-overlay hidden" id="pipBufferOverlay">
            <div class="pip-buffer-title" id="pipBufferTitle">⏳ 正在建立 3.0 秒同步緩衝...</div>
            <div class="pip-buffer-bar">
              <div class="pip-buffer-bar-fill" id="pipBufferBarFill"></div>
            </div>
            <div class="pip-buffer-sub">原網頁已自動靜音且不會暫停；緩衝完成後，畫面、聲音與中文字幕將以 <strong>0.0 秒精準對嘴</strong> 同步播放！</div>
          </div>
          <div class="pip-crop-overlay hidden" id="pipCropOverlay">
            <div class="pip-crop-hint">在畫面上拖曳框選「主影片範圍」，放開滑鼠即隱藏側欄與廣告</div>
            <div class="pip-crop-box hidden" id="pipCropBox"></div>
          </div>
        </div>

        <div class="pip-stage" id="pipSubStage">
          <div class="pip-cta-box hidden" id="pipCtaBox">
            <div class="pip-cta-hint" id="pipCtaHint">先在背後影片按「播放」，再點下方按鈕選取該分頁（勾選「分享分頁音訊」）。原分頁將自動靜音不暫停，享受 <strong>0.0 秒對嘴中文字幕</strong>！</div>
            <div class="pip-cta-row">
              <button type="button" class="pip-cta-btn" id="pipCtaTheaterBtn">📺 選取影片分頁（3 秒緩衝・0 秒對嘴）</button>
              <button type="button" class="pip-cta-btn secondary" id="pipCtaDirectBtn">🪟 改用輕量字幕條（直看原頁）</button>
            </div>
          </div>
          <div class="pip-sub-wrap" id="pipSubWrap">
            <div class="pip-zh" id="pipZh">等待影片聲音...</div>
            <div class="pip-orig" id="pipOrig"></div>
          </div>
        </div>
      </div>
    `;

    const q = (id) => doc.getElementById(id);
    this.els = {
      shell: q('pipShell'),
      dot: q('pipDot'),
      status: q('pipStatus'),
      meterFill: q('pipMeterFill'),
      modeToggleBtn: q('pipModeToggleBtn'),
      delaySelect: q('pipDelaySelect'),
      collapseVideoBtn: q('pipCollapseVideoBtn'),
      cropBtn: q('pipCropBtn'),
      resetCropBtn: q('pipResetCropBtn'),
      volWrap: q('pipVolWrap'),
      muteBtn: q('pipMuteBtn'),
      volRange: q('pipVolRange'),
      modelSelect: q('pipModelSelect'),
      pickTabBtn: q('pipPickTabBtn'),
      pauseBtn: q('pipPauseBtn'),
      origBtn: q('pipOrigBtn'),
      fontDecBtn: q('pipFontDecBtn'),
      fontIncBtn: q('pipFontIncBtn'),
      cloudBtn: q('pipCloudBtn'),
      srtBtn: q('pipSrtBtn'),
      stopBtn: q('pipStopBtn'),
      videoStage: q('pipVideoStage'),
      videoWrap: q('pipVideoWrap'),
      video: q('pipDelayedVideo'),
      bufferOverlay: q('pipBufferOverlay'),
      bufferTitle: q('pipBufferTitle'),
      bufferBarFill: q('pipBufferBarFill'),
      cropOverlay: q('pipCropOverlay'),
      cropBox: q('pipCropBox'),
      ctaBox: q('pipCtaBox'),
      ctaHint: q('pipCtaHint'),
      ctaTheaterBtn: q('pipCtaTheaterBtn'),
      ctaDirectBtn: q('pipCtaDirectBtn'),
      subWrap: q('pipSubWrap'),
      zh: q('pipZh'),
      orig: q('pipOrig'),
    };

    this.els.modelSelect.addEventListener('change', () => {
      this.callbacks.onModelChange?.(this.els.modelSelect.value);
    });

    this.els.pickTabBtn.addEventListener('click', () => {
      const wantTheater = Boolean(this._lastState.theaterMode && this._lastState.syncSupported);
      if (wantTheater) {
        this._videoCollapsed = false;
        this.resizeTo(960, 640);
      }
      this.callbacks.onPickTab?.(pipWin, { theaterMode: wantTheater });
    });

    this.els.ctaTheaterBtn.addEventListener('click', () => {
      this._videoCollapsed = false;
      this.resizeTo(960, 640);
      this.callbacks.onPickTab?.(pipWin, { theaterMode: true });
    });

    this.els.ctaDirectBtn.addEventListener('click', () => {
      this._videoCollapsed = false;
      this.resizeTo(940, 158);
      this.callbacks.onPickTab?.(pipWin, { theaterMode: false });
    });

    this.els.modeToggleBtn.addEventListener('click', () => {
      const nextTheater = !this._lastState.theaterMode;
      this._videoCollapsed = false;
      if (nextTheater) {
        this.resizeTo(960, 640);
      } else {
        this._cropMode = false;
        this.resizeTo(940, 158);
      }
      this.callbacks.onToggleTheaterMode?.(nextTheater);
    });

    this.els.delaySelect.addEventListener('change', () => {
      const sec = Number(this.els.delaySelect.value) || 3;
      this.callbacks.onDelayChange?.(sec);
    });

    this.els.collapseVideoBtn.addEventListener('click', () => {
      this._videoCollapsed = !this._videoCollapsed;
      if (this._videoCollapsed) {
        this._cropMode = false;
        this.resizeTo(940, 152);
      } else {
        this.resizeTo(960, 640);
      }
      this._renderAll();
    });

    this.els.cropBtn.addEventListener('click', () => {
      this._setCropMode(!this._cropMode);
    });

    this.els.resetCropBtn.addEventListener('click', () => {
      this.clearCrop();
      this.callbacks.onCropChange?.(null);
    });

    this.els.muteBtn.addEventListener('click', () => {
      this._muted = !this._muted;
      this.els.muteBtn.textContent = this._muted ? '🔇' : '🔊';
      this.callbacks.onVolumeChange?.({ muted: this._muted, volume: this._volume });
    });

    this.els.volRange.addEventListener('input', () => {
      this._volume = Math.max(0, Math.min(1, Number(this.els.volRange.value)));
      if (this._volume > 0 && this._muted) {
        this._muted = false;
        this.els.muteBtn.textContent = '🔊';
      }
      this.callbacks.onVolumeChange?.({ muted: this._muted, volume: this._volume });
    });

    this.els.pauseBtn.addEventListener('click', () => this.callbacks.onTogglePause?.());
    this.els.origBtn.addEventListener('click', () => this.callbacks.onToggleOriginal?.());
    this.els.fontDecBtn.addEventListener('click', () => this.callbacks.onFontStep?.(-1));
    this.els.fontIncBtn.addEventListener('click', () => this.callbacks.onFontStep?.(1));
    this.els.cloudBtn.addEventListener('click', () => this.callbacks.onCloudSave?.());
    this.els.srtBtn.addEventListener('click', () => this.callbacks.onExportSrt?.());
    this.els.stopBtn.addEventListener('click', () => {
      this._videoCollapsed = false;
      this._cropMode = false;
      this.resizeTo(940, 186);
      this.callbacks.onStopCapture?.();
    });

    this._bindCropHandlers();
  }

  _bindCropHandlers() {
    const overlay = this.els.cropOverlay;
    const box = this.els.cropBox;
    if (!overlay || !box) return;

    let dragging = false;
    let sx = 0;
    let sy = 0;
    let cx = 0;
    let cy = 0;

    const updateBox = () => {
      box.style.left = `${Math.min(sx, cx)}px`;
      box.style.top = `${Math.min(sy, cy)}px`;
      box.style.width = `${Math.abs(cx - sx)}px`;
      box.style.height = `${Math.abs(cy - sy)}px`;
    };

    overlay.addEventListener('pointerdown', (ev) => {
      if (!this._cropMode) return;
      const rect = overlay.getBoundingClientRect();
      dragging = true;
      sx = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
      sy = Math.max(0, Math.min(rect.height, ev.clientY - rect.top));
      cx = sx;
      cy = sy;
      overlay.setPointerCapture(ev.pointerId);
      box.classList.remove('hidden');
      updateBox();
    });

    overlay.addEventListener('pointermove', (ev) => {
      if (!dragging) return;
      const rect = overlay.getBoundingClientRect();
      cx = Math.max(0, Math.min(rect.width, ev.clientX - rect.left));
      cy = Math.max(0, Math.min(rect.height, ev.clientY - rect.top));
      updateBox();
    });

    overlay.addEventListener('pointerup', () => {
      if (!dragging) return;
      dragging = false;
      const rect = overlay.getBoundingClientRect();
      const x = Math.min(sx, cx) / rect.width;
      const y = Math.min(sy, cy) / rect.height;
      const w = Math.abs(cx - sx) / rect.width;
      const h = Math.abs(cy - sy) / rect.height;
      this._cropMode = false;
      box.classList.add('hidden');
      if (w >= 0.1 && h >= 0.1) {
        const crop = { x, y, w, h };
        this.applyCrop(crop);
        this.callbacks.onCropChange?.(crop);
      } else {
        this._renderAll();
      }
    });
  }

  update(patch = {}) {
    Object.assign(this._lastState, patch);
    if (!this.isOpen) return;
    this._renderAll();
  }

  updateLevel(level01) {
    if (!this.isOpen || !this.els.meterFill) return;
    const pct = Math.max(0, Math.min(100, Math.round((Number(level01) || 0) * 100)));
    this.els.meterFill.style.width = `${pct}%`;
  }

  updateBufferProgress(bufferedSec, targetSec) {
    this._lastState.bufferSec = bufferedSec;
    this._lastState.bufferTargetSec = targetSec;
    if (!this.isOpen || !this.els.bufferBarFill) return;
    const t = Math.max(0.5, Number(targetSec) || 3);
    const b = Math.max(0, Math.min(t, Number(bufferedSec) || 0));
    const pct = Math.round((b / t) * 100);
    this.els.bufferBarFill.style.width = `${pct}%`;
    if (this.els.bufferTitle) {
      this.els.bufferTitle.textContent = `⏳ 正在建立 ${t.toFixed(1)} 秒同步緩衝（${b.toFixed(1)}s / ${t.toFixed(1)}s）...`;
    }
  }

  _renderAll() {
    if (!this.isOpen || !this.els.shell) return;
    const s = this._lastState;
    const showTheaterVideo = Boolean(s.capturing && s.theaterMode && s.syncSupported && !this._videoCollapsed);
    const isTheaterMode = Boolean(s.capturing && s.theaterMode && s.syncSupported);

    this.els.shell.classList.toggle('needs-action', Boolean(s.needsPickTab));
    this.els.shell.classList.toggle('theater-active', showTheaterVideo);
    this.els.shell.classList.toggle('cropping', Boolean(this._cropMode));

    this.els.dot.className = `pip-dot ${s.paused ? 'paused' : s.statusKind || ''}`;
    this.els.status.textContent = s.statusText || '懸浮字幕';

    // Mode toggle & Sync Theater controls
    this.els.modeToggleBtn.classList.toggle('hidden', !(s.capturing && s.syncSupported));
    this.els.modeToggleBtn.classList.toggle('active', Boolean(s.theaterMode));
    this.els.modeToggleBtn.textContent = s.theaterMode ? '🪟 切字幕條' : '📺 3秒劇院';

    this.els.delaySelect.classList.toggle('hidden', !isTheaterMode);
    const delayStr = String(Math.round(Number(s.delaySec) || 3));
    if (this.els.delaySelect.value !== delayStr) {
      const hasOpt = Array.from(this.els.delaySelect.options).some((o) => o.value === delayStr);
      if (hasOpt) this.els.delaySelect.value = delayStr;
    }

    this.els.collapseVideoBtn.classList.toggle('hidden', !isTheaterMode);
    this.els.collapseVideoBtn.textContent = this._videoCollapsed ? '⬜ 展開劇院' : '▬ 縮小';
    this.els.collapseVideoBtn.classList.toggle('active', this._videoCollapsed);

    this.els.cropBtn.classList.toggle('hidden', !showTheaterVideo);
    this.els.cropBtn.classList.toggle('active', this._cropMode);
    this.els.resetCropBtn.classList.toggle('hidden', !(showTheaterVideo && this._activeCrop));
    this.els.volWrap.classList.toggle('hidden', !isTheaterMode);

    this.els.pickTabBtn.textContent = s.capturing ? '🔄 換分頁' : '🎙️ 選取分頁';
    this.els.pickTabBtn.classList.toggle('primary', !s.capturing);

    if (this.els.modelSelect && s.selectedModelValue && this.els.modelSelect.value !== s.selectedModelValue) {
      const hasOpt = Array.from(this.els.modelSelect.options).some((o) => o.value === s.selectedModelValue);
      if (hasOpt) this.els.modelSelect.value = s.selectedModelValue;
    }

    this.els.pauseBtn.classList.toggle('hidden', !s.capturing);
    this.els.pauseBtn.textContent = s.paused ? '▶ 繼續' : '⏸ 暫停';
    this.els.pauseBtn.classList.toggle('active', Boolean(s.paused));

    this.els.stopBtn.classList.toggle('hidden', !s.capturing);
    this.els.origBtn.classList.toggle('active', Boolean(s.showOriginal));

    const hasCues = Number(s.cueCount) > 0;
    this.els.srtBtn.classList.toggle('hidden', !hasCues);
    this.els.cloudBtn.classList.toggle('hidden', !(hasCues && s.showCloudBtn));

    // Video Stage visibility
    this.els.videoStage.classList.toggle('hidden', !showTheaterVideo);
    this.els.bufferOverlay.classList.toggle('hidden', !(showTheaterVideo && s.buffering));
    this.els.cropOverlay.classList.toggle('hidden', !(showTheaterVideo && this._cropMode));
    if (showTheaterVideo && s.buffering) {
      this.updateBufferProgress(s.bufferSec, s.bufferTargetSec || s.delaySec || 3);
    }

    this.els.ctaBox.classList.toggle('hidden', !s.needsPickTab);
    this.els.subWrap.classList.toggle('hidden', Boolean(s.needsPickTab));
    if (this.els.ctaTheaterBtn) {
      this.els.ctaTheaterBtn.classList.toggle('hidden', !s.syncSupported);
      const sec = Math.round(Number(s.delaySec) || 3);
      this.els.ctaTheaterBtn.textContent = `📺 選取影片分頁（${sec} 秒緩衝・0 秒對嘴）`;
    }

    const fontCfg = PIP_FONT_SIZES[Math.max(0, Math.min(PIP_FONT_SIZES.length - 1, Number(s.fontSizeIndex) || 1))];
    this.els.zh.style.fontSize = `${fontCfg.zh}px`;
    this.els.orig.style.fontSize = `${fontCfg.orig}px`;
    this.els.zh.classList.toggle('interim', Boolean(s.interim));
    this.els.zh.textContent =
      s.zh ||
      (isTheaterMode
        ? s.buffering
          ? '⏳ 正在建立同步緩衝，馬上開始 0.0 秒精準對嘴中文字幕...'
          : '🎯 0.0 秒同步對嘴待命中，影片講話即精準浮現中文字幕'
        : '🎧 正在聆聽影片聲音，講話時即時浮現中文字幕...');

    const showOrigText = Boolean(s.showOriginal) && Boolean(s.orig);
    this.els.orig.classList.toggle('hidden', !showOrigText);
    this.els.orig.textContent = s.orig || '';
  }
}
