/**
 * live-ws.js — Direct Browser WebSocket Client for Gemini 3.8 Live API
 * Tuned for ultra-low-latency real-time video subtitle translation:
 *  - High-sensitivity server VAD (END_SENSITIVITY_HIGH, silenceDurationMs: 280, prefixPaddingMs: 120)
 *  - Client Hybrid VAD audioStreamEnd flush on pause/seek
 *  - contextWindowCompression + sessionResumption for uninterrupted multi-hour viewing
 *  - Automatic graceful fallback if an optional setup field is rejected
 */

import { TARGET_LANGUAGES, formatGlossaryInstruction, isValidModelId, redactSecrets } from './gemini-client.js?v=1.9.1';

const LIVE_WS_ENDPOINT =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

const LIVE_TRANSLATE_LANG_CODES = {
  'zh-TW': 'zh-Hant',
  'zh-CN': 'zh-Hans',
  en: 'en',
};

export function isLiveTranslateModel(modelId) {
  return String(modelId || '').toLowerCase().includes('live-translate');
}

export function buildVideoLiveInstruction(targetLang = 'zh-TW', glossary = '') {
  const langCfg = TARGET_LANGUAGES[targetLang] || TARGET_LANGUAGES['zh-TW'];
  const glossaryLine = formatGlossaryInstruction(glossary);

  return [
    `你是超低延遲同步字幕口譯員，只輸出影片語音的簡短同步字幕，絕不聊天、不問候、不回應問題、不加前言。`,
    `- 聽到日文、英文、韓文、粵語或其他外語時，立刻翻成精簡自然的${langCfg.instruction}（每次短句 6～22 字，邊聽邊出字，絕不累積長段落）。`,
    `- 若影片本身講中文，直接精簡輸出繁體中文口語字幕。`,
    `- 不要重複翻譯已經講過的句子。`,
    glossaryLine ? `- ${glossaryLine}` : '',
    `- 若只有背景音樂、特效聲或雜音沒有人聲，完全保持靜默。`,
  ]
    .filter(Boolean)
    .join('\n');
}

export class VideoLiveTranslator {
  constructor() {
    this.ws = null;
    this.connected = false;
    this.setupDone = false;
    this.intentionalClose = false;
    this.model = 'gemini-3.8-live';
    this.resumptionHandle = '';

    this.turnInputText = '';
    this.turnOutputText = '';
    this._lastUsageTotals = null;
    this._idleFlushTimer = null;

    this.onStateChange = null;
    this.onPartial = null;
    this.onTurnComplete = null;
    this.onUsage = null;
    this.onGoAway = null;
  }

  async connect(opts) {
    try {
      return await this._connectOnce({ ...opts, useFastVadConfig: true });
    } catch (err) {
      // If server closed before setupComplete due to optional VAD tuning field, retry once cleanly without it
      if (!this.intentionalClose && /連線關閉|INVALID_ARGUMENT|realtimeInputConfig/i.test(err?.message || '')) {
        return this._connectOnce({ ...opts, useFastVadConfig: false });
      }
      throw err;
    }
  }

  _connectOnce({
    apiKey,
    model = 'gemini-3.8-live',
    targetLang = 'zh-TW',
    glossary = '',
    resume = false,
    useFastVadConfig = true,
  }) {
    const handleToUse = resume ? this.resumptionHandle : '';
    this.disconnect(!resume);

    if (!apiKey || !apiKey.trim()) {
      return Promise.reject(new Error('請先在右上角 ⚙️ 設定 Gemini API Key'));
    }

    const cleanModel = String(model || 'gemini-3.8-live').trim();
    if (!isValidModelId(cleanModel)) {
      return Promise.reject(new Error('無效的 Live 模型設定'));
    }

    this.intentionalClose = false;
    this.model = cleanModel;
    this._lastUsageTotals = null;
    this.turnInputText = '';
    this.turnOutputText = '';

    const wsUrl = `${LIVE_WS_ENDPOINT}?key=${encodeURIComponent(apiKey.trim())}`;
    this._emitState('connecting');

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (ok, val) => {
        if (settled) return;
        settled = true;
        if (ok) resolve(val);
        else reject(val);
      };

      const timeoutId = setTimeout(() => {
        if (!this.setupDone) {
          this.disconnect(true);
          done(false, new Error('Gemini Live 連線逾時，請檢查網路或改用極速串流模式'));
        }
      }, 12000);

      let ws;
      try {
        ws = new WebSocket(wsUrl);
      } catch (err) {
        clearTimeout(timeoutId);
        const safe = redactSecrets(err?.message || '無法建立 Live WebSocket');
        this._emitState('error', safe);
        done(false, new Error(safe));
        return;
      }

      this.ws = ws;

      ws.onopen = () => {
        this.connected = true;
        const modelResource = this.model.startsWith('models/') ? this.model : `models/${this.model}`;
        let setup;

        if (isLiveTranslateModel(this.model)) {
          // Dedicated low-latency continuous-stream Live Translation setup (gemini-3.5-live-translate-preview)
          const targetCode = LIVE_TRANSLATE_LANG_CODES[targetLang] || 'zh-Hant';
          const glossaryLine = formatGlossaryInstruction(glossary);
          setup = {
            model: modelResource,
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            generationConfig: {
              responseModalities: ['AUDIO'],
              translationConfig: {
                targetLanguageCode: targetCode,
                echoTargetLanguage: false,
              },
            },
          };
          if (glossaryLine) {
            setup.systemInstruction = {
              parts: [{ text: `翻譯成自然精簡的口語字幕。${glossaryLine}` }],
            };
          }
        } else {
          setup = {
            model: modelResource,
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: 'Kore' },
                },
              },
            },
            systemInstruction: {
              parts: [{ text: buildVideoLiveInstruction(targetLang, glossary) }],
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            contextWindowCompression: {
              slidingWindow: {},
            },
            sessionResumption: handleToUse ? { handle: handleToUse } : {},
          };

          if (useFastVadConfig) {
            setup.realtimeInputConfig = {
              automaticActivityDetection: {
                disabled: false,
                startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
                endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
                prefixPaddingMs: 100,
                silenceDurationMs: 220,
              },
            };
          }
        }

        try {
          ws.send(JSON.stringify({ setup }));
        } catch (err) {
          clearTimeout(timeoutId);
          done(false, new Error(redactSecrets(err?.message || '發送 Live setup 失敗')));
        }
      };

      ws.onmessage = async (event) => {
        try {
          const text = typeof event.data === 'string' ? event.data : await event.data.text();
          const msg = JSON.parse(text);
          this._handleMessage(msg, () => {
            clearTimeout(timeoutId);
            done(true);
          });
        } catch {
          // ignore malformed frame
        }
      };

      ws.onerror = () => {
        clearTimeout(timeoutId);
        this._emitState('error', 'Live 串流連線中斷');
        done(false, new Error('Live 串流連線失敗，請確認 API Key 權限或改用極速串流模式'));
      };

      ws.onclose = (ev) => {
        clearTimeout(timeoutId);
        const wasSetup = this.setupDone;
        this.connected = false;
        this.setupDone = false;
        if (!settled) {
          const reason = redactSecrets(ev.reason || `代碼 ${ev.code}`);
          this._emitState('error', reason);
          done(false, new Error(`Live 連線關閉（${reason}）`));
        } else if (!this.intentionalClose) {
          this._emitState('closed', wasSetup ? '連線已中斷，可自動重連' : ev.reason || '');
        }
      };
    });
  }

  sendAudioChunk(base64Pcm16) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.setupDone) return;
    try {
      this.ws.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              mimeType: 'audio/pcm;rate=16000',
              data: base64Pcm16,
            },
          },
        })
      );
    } catch {
      // ignore send error
    }
  }

  /**
   * Hybrid VAD signal: flushes any pending speech segment immediately on pause/seek.
   */
  sendAudioStreamEnd() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.setupDone) return;
    try {
      this.ws.send(
        JSON.stringify({
          realtimeInput: {
            audioStreamEnd: true,
          },
        })
      );
    } catch {
      // ignore
    }
  }

  disconnect(clearHandle = false) {
    this.intentionalClose = true;
    this.connected = false;
    this.setupDone = false;
    if (this._idleFlushTimer) {
      clearTimeout(this._idleFlushTimer);
      this._idleFlushTimer = null;
    }
    if (clearHandle) this.resumptionHandle = '';
    if (this.ws) {
      try {
        this.ws.close(1000, 'client disconnect');
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  _emitState(state, detail = '') {
    if (this.onStateChange) this.onStateChange(state, detail);
  }

  _handleMessage(msg, onSetupComplete) {
    if (msg.setupComplete !== undefined) {
      this.setupDone = true;
      this._emitState('ready');
      onSetupComplete();
      return;
    }

    if (msg.sessionResumptionUpdate?.newHandle) {
      this.resumptionHandle = msg.sessionResumptionUpdate.newHandle;
    }

    if (msg.goAway) {
      if (this.onGoAway) this.onGoAway(msg.goAway.timeLeft || '');
    }

    if (msg.usageMetadata && this.onUsage) {
      const um = msg.usageMetadata;
      const curPrompt = Math.max(0, Number(um.promptTokenCount) || 0);
      const curOut = Math.max(0, Number(um.responseTokenCount ?? um.candidatesTokenCount) || 0);
      const curThink = Math.max(0, Number(um.thoughtsTokenCount) || 0);
      const prev = this._lastUsageTotals;
      const isCum = prev && curPrompt >= prev.prompt && curOut >= prev.out && curThink >= prev.think;
      const dPrompt = isCum ? curPrompt - prev.prompt : curPrompt;
      const dOut = isCum ? curOut - prev.out : curOut;
      const dThink = isCum ? curThink - prev.think : curThink;
      this._lastUsageTotals = { prompt: curPrompt, out: curOut, think: curThink };
      if (dPrompt > 0 || dOut > 0 || dThink > 0) {
        this.onUsage({
          model: this.model,
          usage: {
            promptTokenCount: dPrompt,
            responseTokenCount: dOut,
            thoughtsTokenCount: dThink,
          },
        });
      }
    }

    const sc = msg.serverContent;
    if (!sc) return;

    let updated = false;
    if (sc.inputTranscription && typeof sc.inputTranscription.text === 'string') {
      this.turnInputText += sc.inputTranscription.text;
      updated = true;
    }
    if (sc.outputTranscription && typeof sc.outputTranscription.text === 'string') {
      this.turnOutputText += sc.outputTranscription.text;
      updated = true;
    }

    const parts = sc.modelTurn?.parts;
    if (Array.isArray(parts)) {
      for (const p of parts) {
        if (p && typeof p.text === 'string' && !p.thought && !sc.outputTranscription) {
          this.turnOutputText += p.text;
          updated = true;
        }
      }
    }

    if (updated && this.onPartial) {
      this.onPartial({
        original: this.turnInputText.trim(),
        translation: this.turnOutputText.trim(),
      });
    }

    const commitCurrentTurn = () => {
      if (this._idleFlushTimer) {
        clearTimeout(this._idleFlushTimer);
        this._idleFlushTimer = null;
      }
      const original = this.turnInputText.trim();
      const translation = this.turnOutputText.trim();
      this.turnInputText = '';
      this.turnOutputText = '';
      if ((original || translation) && this.onTurnComplete) {
        this.onTurnComplete({ original, translation: translation || original });
      }
    };

    // Continuous-stream Live Translate doesn't always emit turnComplete between sentences ->
    // cleanly flush on sentence punctuation or brief pause so subtitles never pile up!
    if (updated) {
      const outTrim = this.turnOutputText.trim();
      const isTranslate = isLiveTranslateModel(this.model);
      const hitSentenceEnd = outTrim.length >= 4 && /[。！？!?…\n]$/.test(outTrim);
      const hitLengthCap = outTrim.length >= (isTranslate ? 30 : 42) && /[，,、；; ]$/.test(outTrim);
      const hitHardCap = outTrim.length >= 48;

      if (hitSentenceEnd || hitLengthCap || hitHardCap) {
        commitCurrentTurn();
      } else if (isTranslate && outTrim.length > 0) {
        if (this._idleFlushTimer) clearTimeout(this._idleFlushTimer);
        this._idleFlushTimer = setTimeout(() => {
          if (this.turnOutputText.trim()) commitCurrentTurn();
        }, 1500);
      }
    }

    if (sc.turnComplete || sc.interrupted) {
      commitCurrentTurn();
    }
  }
}
