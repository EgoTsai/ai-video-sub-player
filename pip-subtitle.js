/**
 * pip-subtitle.js — Always-on-Top Floating Subtitle Bar (Document Picture-in-Picture)
 *
 * Opens a sleek, always-on-top cinema subtitle bar via Chrome's Document Picture-in-Picture API
 * so users stay directly on the original video webpage:
 *  - Video tab remains foreground (document.hidden === false) -> NEVER auto-pauses!
 *  - Native video controls (Play/Pause/Seek/Speed/Volume/Fullscreen) work directly on the video!
 *  - Users can pick/switch the video tab, adjust font size, toggle original text, pause/resume
 *    translation, export .SRT, or save to Google Drive right from the floating bar!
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
  background: #070b14;
  color: #f8fafc;
  font-family: "Noto Sans TC", "Microsoft JhengHei", "Inter", system-ui, -apple-system, sans-serif;
  user-select: none;
}
.pip-shell {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: radial-gradient(circle at 50% 0%, rgba(20, 184, 166, 0.14), rgba(7, 11, 20, 0.98) 65%);
  border: 1px solid rgba(45, 212, 191, 0.25);
}
.pip-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 10px;
  background: rgba(15, 23, 42, 0.85);
  border-bottom: 1px solid rgba(148, 163, 184, 0.14);
  opacity: 0.58;
  transition: opacity 0.18s ease;
  flex-shrink: 0;
}
.pip-shell:hover .pip-bar,
.pip-shell.needs-action .pip-bar {
  opacity: 1;
}
.pip-left {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  overflow: hidden;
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
  width: 44px;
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
  gap: 5px;
  flex-shrink: 0;
}
.pip-btn {
  appearance: none;
  border: 1px solid rgba(148, 163, 184, 0.26);
  background: rgba(30, 41, 59, 0.85);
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
  padding: 4px 11px;
}
.pip-btn.primary:hover {
  filter: brightness(1.1);
}
.pip-btn.active {
  background: rgba(20, 184, 166, 0.22);
  border-color: rgba(45, 212, 191, 0.65);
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
.pip-btn.hidden {
  display: none;
}
.pip-select {
  appearance: auto;
  border: 1px solid rgba(45, 212, 191, 0.35);
  background: rgba(15, 23, 42, 0.92);
  color: #e2e8f0;
  border-radius: 6px;
  padding: 2px 6px;
  font-size: 11.5px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  max-width: 195px;
  outline: none;
}
.pip-select:hover,
.pip-select:focus {
  border-color: rgba(45, 212, 191, 0.75);
  color: #fff;
}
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
.pip-cta-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
.pip-cta-box.hidden {
  display: none;
}
.pip-cta-hint {
  font-size: 13px;
  color: #cbd5e1;
  line-height: 1.45;
}
.pip-cta-btn {
  appearance: none;
  border: 1px solid rgba(45, 212, 191, 0.75);
  background: linear-gradient(135deg, #14b8a6, #0ea5e9);
  color: #04131a;
  font-family: inherit;
  font-size: 14px;
  font-weight: 700;
  padding: 8px 18px;
  border-radius: 999px;
  cursor: pointer;
  box-shadow: 0 6px 20px rgba(20, 184, 166, 0.35);
  transition: transform 0.12s ease, filter 0.15s ease;
}
.pip-cta-btn:hover {
  filter: brightness(1.08);
  transform: translateY(-1px);
}
.pip-sub-wrap {
  width: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
}
.pip-sub-wrap.hidden {
  display: none;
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
.pip-orig.hidden {
  display: none;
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
    };
  }

  get isOpen() {
    return Boolean(this.pipWindow && !this.pipWindow.closed);
  }

  async open({ width = 940, height = 154 } = {}) {
    if (!isDocumentPiPSupported()) {
      throw new Error('此瀏覽器不支援置頂懸浮字幕條（請使用新版電腦版 Chrome / Edge）');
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
    this._buildDom(pipWin);
    this._renderAll();

    pipWin.addEventListener('pagehide', () => {
      this.pipWindow = null;
      this.els = {};
      this.callbacks.onClose?.();
    });

    return pipWin;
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
  }

  _buildDom(pipWin) {
    const doc = pipWin.document;
    doc.title = '影譯字幕 — 置頂懸浮中文字幕條';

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
            <select class="pip-select" id="pipModelSelect" title="直接切換即時翻譯模型（切換後立刻生效，免切回主分頁）">
              <option value="live-translate:gemini-3.5-live-translate-preview">🌐 3.5 Live Translate（極速同步）</option>
              <option value="live:gemini-3.8-live">🚀 3.8 Live（極速同傳）</option>
              <option value="vad:gemini-3.5-flash-lite">⚡ 3.5 Flash-Lite（最省）</option>
              <option value="vad:gemini-3.8-flash">✨ 3.8 Flash（均衡）</option>
              <option value="vad:gemini-4-hydrogen">💎 4 Hydrogen（高精準）</option>
              <option value="vad:gemini-4-argon">🧠 4 Argon（旗艦）</option>
            </select>
            <button type="button" class="pip-btn primary" id="pipPickTabBtn" title="選取正在播放影片的 Chrome 分頁開始即時翻譯（會自動留在原影片分頁，絕不暫停！）">🎙️ 選取影片分頁</button>
            <button type="button" class="pip-btn hidden" id="pipPauseBtn" title="暫停／繼續即時翻譯">⏸ 暫停</button>
            <button type="button" class="pip-btn" id="pipOrigBtn" title="顯示／隱藏原文">原文</button>
            <button type="button" class="pip-btn" id="pipFontDecBtn" title="縮小字體">A-</button>
            <button type="button" class="pip-btn" id="pipFontIncBtn" title="放大字體">A+</button>
            <button type="button" class="pip-btn hidden" id="pipCloudBtn" title="立即儲存字幕至 Google Drive 雲端">☁️ 存雲端</button>
            <button type="button" class="pip-btn hidden" id="pipSrtBtn" title="匯出 .SRT 字幕檔">⬇ .SRT</button>
            <button type="button" class="pip-btn danger hidden" id="pipStopBtn" title="停止分頁音訊擷取">⏹ 停止</button>
          </div>
        </div>
        <div class="pip-stage">
          <div class="pip-cta-box hidden" id="pipCtaBox">
            <div class="pip-cta-hint" id="pipCtaHint">切到你的影片分頁後，點下方按鈕選取該分頁並勾選「分享分頁音訊」即可原地下字幕、絕不暫停！</div>
            <button type="button" class="pip-cta-btn" id="pipCtaPickBtn">🎙️ 選取這個影片分頁開始翻譯</button>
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
      modelSelect: q('pipModelSelect'),
      pickTabBtn: q('pipPickTabBtn'),
      pauseBtn: q('pipPauseBtn'),
      origBtn: q('pipOrigBtn'),
      fontDecBtn: q('pipFontDecBtn'),
      fontIncBtn: q('pipFontIncBtn'),
      cloudBtn: q('pipCloudBtn'),
      srtBtn: q('pipSrtBtn'),
      stopBtn: q('pipStopBtn'),
      ctaBox: q('pipCtaBox'),
      ctaHint: q('pipCtaHint'),
      ctaPickBtn: q('pipCtaPickBtn'),
      subWrap: q('pipSubWrap'),
      zh: q('pipZh'),
      orig: q('pipOrig'),
    };

    this.els.modelSelect.addEventListener('change', () => {
      this.callbacks.onModelChange?.(this.els.modelSelect.value);
    });
    this.els.pickTabBtn.addEventListener('click', () => this.callbacks.onPickTab?.(pipWin));
    this.els.ctaPickBtn.addEventListener('click', () => this.callbacks.onPickTab?.(pipWin));
    this.els.pauseBtn.addEventListener('click', () => this.callbacks.onTogglePause?.());
    this.els.origBtn.addEventListener('click', () => this.callbacks.onToggleOriginal?.());
    this.els.fontDecBtn.addEventListener('click', () => this.callbacks.onFontStep?.(-1));
    this.els.fontIncBtn.addEventListener('click', () => this.callbacks.onFontStep?.(1));
    this.els.cloudBtn.addEventListener('click', () => this.callbacks.onCloudSave?.());
    this.els.srtBtn.addEventListener('click', () => this.callbacks.onExportSrt?.());
    this.els.stopBtn.addEventListener('click', () => this.callbacks.onStopCapture?.());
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

  _renderAll() {
    if (!this.isOpen || !this.els.shell) return;
    const s = this._lastState;

    this.els.shell.classList.toggle('needs-action', Boolean(s.needsPickTab));
    this.els.dot.className = `pip-dot ${s.paused ? 'paused' : s.statusKind || ''}`;
    this.els.status.textContent = s.statusText || '懸浮字幕';

    this.els.pickTabBtn.textContent = s.capturing ? '🔄 換分頁' : '🎙️ 選取影片分頁';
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

    this.els.ctaBox.classList.toggle('hidden', !s.needsPickTab);
    this.els.subWrap.classList.toggle('hidden', Boolean(s.needsPickTab));

    const fontCfg = PIP_FONT_SIZES[Math.max(0, Math.min(PIP_FONT_SIZES.length - 1, Number(s.fontSizeIndex) || 1))];
    this.els.zh.style.fontSize = `${fontCfg.zh}px`;
    this.els.orig.style.fontSize = `${fontCfg.orig}px`;
    this.els.zh.classList.toggle('interim', Boolean(s.interim));
    this.els.zh.textContent = s.zh || '🎧 正在聆聽影片聲音，講話時即時浮現中文字幕...';

    const showOrigText = Boolean(s.showOriginal) && Boolean(s.orig);
    this.els.orig.classList.toggle('hidden', !showOrigText);
    this.els.orig.textContent = s.orig || '';
  }
}
