/**
 * live-ws.js — Direct Browser WebSocket Client for Gemini 3.8 Live API
 * Tailored for real-time low-latency video subtitle translation (Tab Capture / Live Stream).
 * Includes contextWindowCompression + sessionResumption for uninterrupted multi-hour viewing.
 */

import { TARGET_LANGUAGES, formatGlossaryInstruction, isValidModelId, redactSecrets } from './gemini-client.js';

const LIVE_WS_ENDPOINT =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

export function buildVideoLiveInstruction(targetLang = 'zh-TW', glossary = '') {
  const langCfg = TARGET_LANGUAGES[targetLang] || TARGET_LANGUAGES['zh-TW'];
  const glossaryLine = formatGlossaryInstruction(glossary);

  return [
    `你是專業影片即時同步字幕口譯員，只負責把聽到的影片語音翻譯成字幕，絕不聊天、不回答問題、不加前言或說明。`,
    `- 無論影片說話是日文、英文、韓文、粵語或其他外語，一律直接翻譯成精簡自然的${langCfg.instruction}。`,
    `- 若影片本身講中文，直接順出自然的繁體中文口語字幕。`,
    `- 每句譯文精簡好讀，不要重複已經翻譯過的句子。`,
    glossaryLine ? `- ${glossaryLine}` : '',
    `- 若只有背景音樂、特效聲或雜音沒有人聲，保持靜默。`,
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

    this.onStateChange = null;
    this.onPartial = null;
    this.onTurnComplete = null;
    this.onUsage = null;
    this.onGoAway = null;
  }

  connect({ apiKey, model = 'gemini-3.8-live', targetLang = 'zh-TW', glossary = '', resume = false }) {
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
          done(false, new Error('Gemini Live 連線逾時，請檢查網路或改用分段即時模式'));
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
        const setup = {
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
        done(false, new Error('Live 串流連線失敗，請確認 API Key 權限或改用分段即時模式'));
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

  disconnect(clearHandle = false) {
    this.intentionalClose = true;
    this.connected = false;
    this.setupDone = false;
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

    if (sc.turnComplete || sc.interrupted) {
      const original = this.turnInputText.trim();
      const translation = this.turnOutputText.trim();
      this.turnInputText = '';
      this.turnOutputText = '';
      if ((original || translation) && this.onTurnComplete) {
        this.onTurnComplete({ original, translation: translation || original });
      }
    }
  }
}
