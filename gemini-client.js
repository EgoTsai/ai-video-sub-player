/**
 * gemini-client.js — Direct Browser REST Client for Google Gemini API
 *
 * - Primary surface: Interactions API (POST /v1/interactions, store: false)
 * - Supports YouTube URL native audio/video understanding with clipping
 *   (start_offset / end_offset + content_layers: ["audio"] for ~80% token savings)
 *   and automatic graceful fallback to low-FPS video or v1beta generateContent.
 * - Supports inline audio chunks (WAV / Ogg-Opus) for both local video pre-translation
 *   and real-time Chrome Tab Capture voice translation.
 * - Includes Official Nov/Dec 2026 Gemini Pricing & Cost Engine (aligned with personal-translator-pwa).
 */

const INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1/interactions';
const GENERATE_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

export const USD_TO_TWD = 32;

export const MODEL_CATALOG_ORDER = [
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
  'gemini-4-argon',
];

export function getFastThinkingLevel(modelId) {
  const id = String(modelId || '').toLowerCase();
  if (id.includes('3.5-flash-lite') || id.includes('3.6-flash') || id.includes('3.1-flash-lite') || id.includes('3-flash')) {
    return 'minimal';
  }
  return 'low';
}

export const TARGET_LANGUAGES = {
  'zh-TW': {
    label: '繁體中文（台灣）',
    instruction: '自然流暢的繁體中文（台灣日常慣用語，例如「影片」「軟體」「計程車」，絕不使用簡體字，也絕不直接輸出外文原文）',
  },
  'zh-CN': {
    label: '简体中文',
    instruction: '自然流畅的简体中文（绝不直接输出外文原文）',
  },
};

export function normalizeChineseTargetLang(targetLang) {
  return targetLang === 'zh-CN' ? 'zh-CN' : 'zh-TW';
}

/**
 * Returns true if a string looks like untranslated foreign text (Japanese kana,
 * Korean hangul, Thai/Cyrillic/Arabic, or Latin sentences without Chinese characters).
 */
export function needsChineseTranslation(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  // Contains Japanese Hiragana/Katakana, Korean Hangul, Cyrillic, Thai, Arabic, Greek, Devanagari
  if (/[\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0e00-\u0e7f\u0600-\u06ff\u0370-\u03ff\u0900-\u097f]/.test(s)) {
    return true;
  }
  const hasCjk = /[\u4e00-\u9fff]/.test(s);
  if (!hasCjk) {
    const latinWords = s.match(/[a-zA-Z]{2,}/g) || [];
    if (latinWords.length >= 2 || (latinWords.length === 1 && latinWords[0].length >= 5)) {
      return true;
    }
  }
  return false;
}

export function cuesNeedChineseTranslation(cues) {
  if (!Array.isArray(cues) || cues.length === 0) return false;
  const sample = cues.slice(0, Math.min(cues.length, 30));
  let nonEmpty = 0;
  let foreignCount = 0;
  for (const c of sample) {
    const t = String(c?.translation || c?.original || '').trim();
    if (!t) continue;
    nonEmpty++;
    if (needsChineseTranslation(t)) foreignCount++;
  }
  return nonEmpty > 0 && foreignCount / nonEmpty >= 0.35;
}

export function getModelPricing(modelId, now = new Date()) {
  const id = String(modelId || 'gemini-3.5-flash-lite').trim();
  const ts = now instanceof Date ? now.getTime() : Number(now) || Date.now();
  const isDec2026OrLater = ts >= Date.UTC(2026, 11, 1);

  switch (id) {
    case 'gemini-3.5-flash-lite':
      return {
        id,
        label: '3.5 Flash-Lite',
        tag: '最省・超快',
        input: 0.30,
        audioInput: 0.30,
        cachedInput: 0.03,
        output: 2.50,
      };
    case 'gemini-3.8-flash':
      return {
        id,
        label: '3.8 Flash',
        tag: '均衡・快速',
        input: isDec2026OrLater ? 0.75 : 0.75,
        audioInput: 0.75,
        cachedInput: 0.075,
        output: 3.75,
      };
    case 'gemini-3.5-live-translate-preview':
      return {
        id,
        label: '3.5 Live Translate',
        tag: '即時同步口譯',
        isLive: true,
        input: 0.75,
        audioInput: 2.50,
        cachedInput: 0.075,
        output: 4.50,
        audioOutput: 12.00,
      };
    case 'gemini-4-hydrogen':
      return {
        id,
        label: '4 Hydrogen',
        tag: 'G4 主力・高精準',
        input: 1.50,
        audioInput: 1.50,
        cachedInput: 0.075,
        output: 7.50,
      };
    case 'gemini-4-argon':
      return {
        id,
        label: '4 Argon',
        tag: '高階多模態',
        input: isDec2026OrLater ? 4.00 : 2.00,
        audioInput: isDec2026OrLater ? 4.00 : 2.00,
        cachedInput: isDec2026OrLater ? 0.20 : 0.10,
        output: isDec2026OrLater ? 20.00 : 10.00,
      };
    case 'gemini-3.8-live':
      return {
        id,
        label: '3.8 Live',
        tag: '超低延遲串流',
        isLive: true,
        input: 0.75,
        audioInput: 2.50,
        cachedInput: 0.075,
        output: 4.50,
        audioOutput: 12.00,
      };
    default:
      return {
        id,
        label: id,
        tag: '自訂模型',
        input: 1.50,
        audioInput: 1.50,
        cachedInput: 0.075,
        output: 7.50,
      };
  }
}

export function isValidModelId(modelId) {
  return /^[a-z0-9][a-z0-9._-]{1,63}$/i.test(String(modelId || '').trim());
}

export function redactSecrets(text) {
  return String(text || '').replace(/AIza[0-9A-Za-z_-]{20,}/g, '[API_KEY_REDACTED]');
}

let usageObserver = null;
export function setUsageObserver(fn) {
  usageObserver = typeof fn === 'function' ? fn : null;
}

export function calculateUsageCostUsd(modelId, usage, now = new Date()) {
  if (!usage || typeof usage !== 'object') return 0;
  const p = getModelPricing(modelId, now);

  // Supports both Interactions API (`total_input_tokens`) and generateContent/Live (`promptTokenCount`)
  const inputTok = Number(usage.total_input_tokens ?? usage.promptTokenCount ?? 0) || 0;
  const cachedTok = Number(usage.total_cached_tokens ?? usage.cachedContentTokenCount ?? 0) || 0;
  const outTok = Number(usage.total_output_tokens ?? usage.responseTokenCount ?? usage.candidatesTokenCount ?? 0) || 0;
  const thoughtTok = Number(usage.total_thought_tokens ?? usage.thoughtsTokenCount ?? 0) || 0;

  const billableInput = Math.max(0, inputTok - cachedTok);
  const inputCost = (billableInput / 1_000_000) * p.input;
  const cachedCost = (cachedTok / 1_000_000) * (p.cachedInput ?? p.input * 0.1);
  const outputCost = ((outTok + thoughtTok) / 1_000_000) * p.output;
  return inputCost + cachedCost + outputCost;
}

function reportUsage(modelId, usage) {
  if (usageObserver && usage) {
    try {
      usageObserver({ model: modelId, usage });
    } catch {
      // ignore observer error
    }
  }
}

export function formatGlossaryInstruction(glossary) {
  const clean = String(glossary || '').trim();
  if (!clean) return '';
  return `專有名詞對照（請優先採用）：${clean.slice(0, 600)}`;
}

// ============================================================================
// Structured Subtitle Schema & Robust JSON / Timestamp Parsing
// ============================================================================

const SUBTITLE_SEGMENT_SCHEMA = {
  type: 'object',
  properties: {
    detected_language: {
      type: 'string',
      description: 'Primary spoken language code such as ja, en, ko, zh, es, fr',
    },
    cues: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          start: {
            type: 'number',
            description: 'Cue start time in seconds relative to the start of THIS audio/video clip (0 to clip duration)',
          },
          end: {
            type: 'number',
            description: 'Cue end time in seconds relative to the start of THIS clip',
          },
          original: {
            type: 'string',
            description: 'Spoken original language text for this line',
          },
          translation: {
            type: 'string',
            description: 'Natural translated subtitle text in the requested target language',
          },
        },
        required: ['start', 'end', 'original', 'translation'],
      },
    },
  },
  required: ['detected_language', 'cues'],
};

function guessMediaInputFromUrl(url) {
  const path = String(url || '').split(/[?#]/)[0].toLowerCase();
  if (path.endsWith('.mp3')) return { type: 'audio', mime_type: 'audio/mp3' };
  if (path.endsWith('.m4a')) return { type: 'audio', mime_type: 'audio/m4a' };
  if (path.endsWith('.wav')) return { type: 'audio', mime_type: 'audio/wav' };
  if (path.endsWith('.ogg') || path.endsWith('.oga')) return { type: 'audio', mime_type: 'audio/ogg' };
  if (path.endsWith('.flac')) return { type: 'audio', mime_type: 'audio/flac' };
  if (path.endsWith('.aac')) return { type: 'audio', mime_type: 'audio/aac' };
  if (path.endsWith('.webm')) return { type: 'video', mime_type: 'video/webm' };
  if (path.endsWith('.mov')) return { type: 'video', mime_type: 'video/quicktime' };
  if (path.endsWith('.avi')) return { type: 'video', mime_type: 'video/avi' };
  return { type: 'video', mime_type: 'video/mp4' };
}

function extractInteractionsText(data) {
  if (!data || typeof data !== 'object') return '';
  if (typeof data.output_text === 'string' && data.output_text) return data.output_text;

  // Interactions API v1: steps[] -> model_output -> content[] -> text
  if (Array.isArray(data.steps)) {
    const texts = [];
    for (let i = data.steps.length - 1; i >= 0; i--) {
      const step = data.steps[i];
      if (step && step.type === 'model_output' && Array.isArray(step.content)) {
        for (const block of step.content) {
          if (block && block.type === 'text' && typeof block.text === 'string') {
            texts.push(block.text);
          }
        }
        if (texts.length > 0) return texts.join('');
      }
    }
  }

  // Fallback for legacy outputs[] or candidates[]
  if (Array.isArray(data.outputs)) {
    const texts = data.outputs
      .filter((o) => o && typeof o.text === 'string')
      .map((o) => o.text);
    if (texts.length > 0) return texts.join('');
  }
  const candParts = data.candidates?.[0]?.content?.parts;
  if (Array.isArray(candParts)) {
    return candParts
      .filter((p) => p && typeof p.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('');
  }
  return '';
}

function parseJsonSafely(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Strip markdown code fences if model wrapped JSON
    const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) {
      try {
        return JSON.parse(fence[1].trim());
      } catch {
        // continue
      }
    }
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        // continue
      }
    }
  }
  return null;
}

export function parseTimestampToSeconds(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, val);
  const str = String(val || '').trim();
  if (!str) return NaN;
  if (/^\d+(\.\d+)?s?$/i.test(str)) return parseFloat(str);
  const parts = str.split(':').map((x) => parseFloat(x));
  if (parts.some((n) => Number.isNaN(n))) return NaN;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return NaN;
}

/**
 * Normalizes cue timestamps from a clipped segment [chunkStart, chunkEnd].
 * Supports optional audioDurationSec when audio was captured faster than 1.0x
 * (Look-Ahead Scout mode) so cue timestamps map linearly back to exact movie seconds.
 * Automatically detects whether the model returned relative timestamps (0..dur)
 * or absolute video timestamps (chunkStart..chunkEnd).
 */
export function normalizeSegmentCues(rawCues, chunkStart, chunkEnd, audioDurationSec = null) {
  if (!Array.isArray(rawCues) || rawCues.length === 0) return [];
  const mediaDur = Math.max(1, chunkEnd - chunkStart);
  const clipDur =
    typeof audioDurationSec === 'number' && Number.isFinite(audioDurationSec) && audioDurationSec >= 0.5
      ? audioDurationSec
      : mediaDur;
  const scale = mediaDur / clipDur;

  const parsed = [];
  for (const item of rawCues) {
    if (!item || typeof item !== 'object') continue;
    const start = parseTimestampToSeconds(item.start);
    const end = parseTimestampToSeconds(item.end);
    const translation = String(item.translation || '').trim();
    const original = String(item.original || '').trim();
    if (!translation && !original) continue;
    if (Number.isNaN(start)) continue;
    parsed.push({
      rawStart: start,
      rawEnd: Number.isNaN(end) || end <= start ? start + 2.5 : end,
      original,
      translation: translation || original,
    });
  }
  if (parsed.length === 0) return [];

  // Auto-detect absolute vs relative timestamps when chunkStart >= 45s and scale ~ 1
  let isAbsolute = false;
  if (chunkStart >= 45 && Math.abs(scale - 1) < 0.15) {
    const absHits = parsed.filter(
      (c) => c.rawStart >= chunkStart - 4 && c.rawStart <= chunkEnd + 4
    ).length;
    const relHits = parsed.filter(
      (c) => c.rawStart >= 0 && c.rawStart <= clipDur + 4
    ).length;
    if (absHits > relHits) {
      isAbsolute = true;
    }
  }

  const out = [];
  for (const c of parsed) {
    let s = isAbsolute ? c.rawStart : chunkStart + c.rawStart * scale;
    let e = isAbsolute ? c.rawEnd : chunkStart + c.rawEnd * scale;
    if (s < chunkStart - 2 || s > chunkEnd + 2) continue;
    s = Math.max(chunkStart, Math.min(chunkEnd - 0.15, s));
    e = Math.max(s + 0.55, Math.min(chunkEnd + 1.2, e));
    out.push({
      start: Number(s.toFixed(2)),
      end: Number(e.toFixed(2)),
      original: c.original,
      translation: c.translation,
    });
  }

  out.sort((a, b) => a.start - b.start);
  // Prevent heavy overlap between consecutive cues
  for (let i = 0; i < out.length - 1; i++) {
    if (out[i].end > out[i + 1].start + 0.08) {
      out[i].end = Math.max(out[i].start + 0.45, out[i + 1].start);
    }
  }
  return out;
}

function buildSubtitlePrompt({ durationSec, targetLang = 'zh-TW', glossary = '', previousContext = '' }) {
  const langCfg = TARGET_LANGUAGES[normalizeChineseTargetLang(targetLang)];
  const glossaryLine = formatGlossaryInstruction(glossary);
  const ctxLine = previousContext
    ? `前一段最後台詞參考（保持人名與語氣一致，勿重複輸出前段內容）：「${previousContext.slice(-160)}」`
    : '';
  const durStr = Number(durationSec).toFixed(1);

  return [
    `你是專業影視雙語字幕翻譯師。這段音訊總長度精確為 ${durStr} 秒，請自動偵測音訊中的任何語言並將所有對白與旁白切分成自然好讀的中文字幕條目。`,
    `規則：`,
    `1. start 與 end 必須以「本音訊開頭為 0.0 秒」起算（範圍 0.0 到 ${durStr} 秒），請嚴格貼合實際人聲開始與結束的秒數（誤差務必小於 0.5 秒，不要提前也不要延後）；單句約 1.2～4.5 秒、每句譯文不超過 26 個中文字。`,
    `2. 無論說話語言是日文、英文、韓文、粵語、泰文、法文、德文、西班牙文或任何其他語言，translation 欄位一律強制翻譯成${langCfg.instruction}！絕對禁止在 translation 欄位直接輸出日文假名、韓文或未翻譯的英文句子；若原本就是中文，translation 直接輸出整理後的繁體中文。`,
    `3. original 欄位保留該句原語逐字稿（日文用漢字假名、英文保留原文、韓文保留韓文）。`,
    `4. 忽略純背景音樂與無意義雜音；若完全沒有人聲對話，回傳空陣列 cues: []。`,
    glossaryLine,
    ctxLine,
  ]
    .filter(Boolean)
    .join('\n');
}

async function postInteractions({ apiKey, body, signal }) {
  const resp = await fetch(INTERACTIONS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey.trim(),
    },
    body: JSON.stringify(body),
    signal,
  });

  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // non-json error
  }

  if (!resp.ok) {
    const errMsg = json?.error?.message || text.slice(0, 300) || `HTTP ${resp.status}`;
    const err = new Error(redactSecrets(errMsg));
    err.status = resp.status;
    err.rawBody = text;
    throw err;
  }

  return json;
}

async function postGenerateContentFallback({ apiKey, model, parts, schema, signal }) {
  const url = `${GENERATE_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
        responseSchema: schema,
      },
    }),
    signal,
  });

  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // ignore
  }

  if (!resp.ok) {
    const errMsg = json?.error?.message || text.slice(0, 300) || `HTTP ${resp.status}`;
    const err = new Error(redactSecrets(errMsg));
    err.status = resp.status;
    throw err;
  }
  return json;
}

// ============================================================================
// 1. YouTube Segment Pre-Translation (Interactions API + Auto-Fallback)
// ============================================================================

export async function translateYouTubeSegment({
  apiKey,
  model = 'gemini-3.5-flash-lite',
  youtubeUrl,
  startSec = 0,
  endSec = 120,
  targetLang = 'zh-TW',
  glossary = '',
  previousContext = '',
  signal,
}) {
  if (!apiKey || !apiKey.trim()) throw new Error('請先在右上角 ⚙️ 設定 Gemini API Key');
  if (!isValidModelId(model)) throw new Error('無效的 Gemini 模型設定');

  const durationSec = Math.max(10, endSec - startSec);
  const prompt = buildSubtitlePrompt({ durationSec, targetLang, glossary, previousContext });

  // Attempt 1: Interactions API v1 with content_layers: ["audio"] (maximum token savings)
  // Attempt 2: Interactions API v1 with low-FPS static clipping (fps: 0.25)
  // Attempt 3: generateContent v1beta with fileData + videoMetadata
  let responseData = null;

  const makeInteractionsBody = (processing) => ({
    model,
    store: false,
    input: [
      {
        type: 'video',
        uri: youtubeUrl,
        processing,
      },
      { type: 'text', text: prompt },
    ],
    generation_config: {
      thinking_level: getFastThinkingLevel(model),
    },
    response_format: {
      type: 'text',
      mime_type: 'application/json',
      schema: SUBTITLE_SEGMENT_SCHEMA,
    },
  });

  try {
    responseData = await postInteractions({
      apiKey,
      body: makeInteractionsBody({
        type: 'static',
        start_offset: `${Math.floor(startSec)}s`,
        end_offset: `${Math.ceil(endSec)}s`,
        content_layers: ['audio'],
      }),
      signal,
    });
  } catch (err1) {
    if (err1.name === 'AbortError') throw err1;
    // Check if start_offset is past the end of the YouTube video -> cleanly stop pre-translation!
    if (err1.status === 400 && /offset|duration|exceed|past|out of range|beyond/i.test(err1.message)) {
      return { endOfVideo: true, detectedLanguage: '', cues: [] };
    }
    if (err1.status === 401 || err1.status === 403 || err1.status === 429) {
      throw err1;
    }

    // Retry Attempt 2: Interactions API without content_layers (fps: 0.25)
    try {
      responseData = await postInteractions({
        apiKey,
        body: makeInteractionsBody({
          type: 'static',
          start_offset: `${Math.floor(startSec)}s`,
          end_offset: `${Math.ceil(endSec)}s`,
          fps: 0.25,
        }),
        signal,
      });
    } catch (err2) {
      if (err2.name === 'AbortError') throw err2;
      if (err2.status === 400 && /offset|duration|exceed|past|out of range|beyond/i.test(err2.message)) {
        return { endOfVideo: true, detectedLanguage: '', cues: [] };
      }
      if (err2.status === 401 || err2.status === 403 || err2.status === 429) {
        throw err2;
      }

      // Retry Attempt 3: generateContent v1beta fallback
      try {
        responseData = await postGenerateContentFallback({
          apiKey,
          model,
          parts: [
            {
              fileData: { fileUri: youtubeUrl, mimeType: 'video/mp4' },
              videoMetadata: {
                startOffset: `${Math.floor(startSec)}s`,
                endOffset: `${Math.ceil(endSec)}s`,
                fps: 0.25,
              },
            },
            { text: prompt },
          ],
          schema: SUBTITLE_SEGMENT_SCHEMA,
          signal,
        });
      } catch (err3) {
        if (err3.name === 'AbortError') throw err3;
        if (err3.status === 400 && /offset|duration|exceed|past|out of range|beyond/i.test(err3.message)) {
          return { endOfVideo: true, detectedLanguage: '', cues: [] };
        }
        throw err3;
      }
    }
  }

  reportUsage(model, responseData.usage || responseData.usageMetadata);

  const rawText = extractInteractionsText(responseData);
  const parsed = parseJsonSafely(rawText);
  if (!parsed) {
    throw new Error('AI 回傳字幕格式解析失敗，請重試本段');
  }

  let cues = normalizeSegmentCues(parsed.cues, startSec, endSec);
  if (cuesNeedChineseTranslation(cues)) {
    cues = await translateCuesBatchToChinese({ apiKey, model, cues, targetLang, glossary });
  }
  return {
    endOfVideo: false,
    detectedLanguage: String(parsed.detected_language || '').trim().toLowerCase(),
    cues,
  };
}

// ============================================================================
// 2. Local Video / Audio Chunk Pre-Translation (Timestamped Cues)
// ============================================================================

export async function translateAudioSegmentWithTimestamps({
  apiKey,
  model = 'gemini-3.5-flash-lite',
  audioBase64,
  mimeType = 'audio/wav',
  startSec = 0,
  endSec = 45,
  audioDurationSec = null,
  targetLang = 'zh-TW',
  glossary = '',
  previousContext = '',
  signal,
}) {
  if (!apiKey || !apiKey.trim()) throw new Error('請先在右上角 ⚙️ 設定 Gemini API Key');

  const promptDuration =
    typeof audioDurationSec === 'number' && Number.isFinite(audioDurationSec) && audioDurationSec >= 0.5
      ? audioDurationSec
      : Math.max(2, endSec - startSec);
  const prompt = buildSubtitlePrompt({ durationSec: promptDuration, targetLang, glossary, previousContext });

  let responseData = null;
  try {
    responseData = await postInteractions({
      apiKey,
      body: {
        model,
        store: false,
        input: [
          { type: 'audio', data: audioBase64, mime_type: mimeType },
          { type: 'text', text: prompt },
        ],
        generation_config: { thinking_level: getFastThinkingLevel(model) },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: SUBTITLE_SEGMENT_SCHEMA,
        },
      },
      signal,
    });
  } catch (err1) {
    if (err1.name === 'AbortError' || err1.status === 401 || err1.status === 403 || err1.status === 429) {
      throw err1;
    }
    responseData = await postGenerateContentFallback({
      apiKey,
      model,
      parts: [
        { inlineData: { mimeType, data: audioBase64 } },
        { text: prompt },
      ],
      schema: SUBTITLE_SEGMENT_SCHEMA,
      signal,
    });
  }

  reportUsage(model, responseData.usage || responseData.usageMetadata);
  const parsed = parseJsonSafely(extractInteractionsText(responseData));
  if (!parsed) throw new Error('音訊字幕解析失敗');

  let cues = normalizeSegmentCues(parsed.cues, startSec, endSec, audioDurationSec);
  if (cuesNeedChineseTranslation(cues)) {
    cues = await translateCuesBatchToChinese({ apiKey, model, cues, targetLang, glossary });
  }
  return {
    detectedLanguage: String(parsed.detected_language || '').trim().toLowerCase(),
    cues,
  };
}

// ============================================================================
// 3. Direct Public HTTPS Media URL Background Subtitle Generator (Zero Playback!)
// ============================================================================

export async function translateDirectMediaUrl({
  apiKey,
  model = 'gemini-3.5-flash-lite',
  mediaUrl,
  durationSec = 0,
  targetLang = 'zh-TW',
  glossary = '',
  signal,
}) {
  if (!apiKey || !apiKey.trim()) throw new Error('請先在右上角 ⚙️ 設定 Gemini API Key');
  if (!isValidModelId(model)) throw new Error('無效的 Gemini 模型設定');

  const mediaSpec = guessMediaInputFromUrl(mediaUrl);
  const langCfg = TARGET_LANGUAGES[normalizeChineseTargetLang(targetLang)];
  const glossaryLine = formatGlossaryInstruction(glossary);
  const durHint = durationSec > 0 ? `本影音總長度約 ${Number(durationSec).toFixed(1)} 秒。` : '';

  const prompt = [
    `你是專業影視雙語字幕翻譯師。${durHint}請自動偵測這段影音中的任何語言，為整段影音產生完整、精準時間軸的中文字幕。`,
    `規則：`,
    `1. start 與 end 以秒數計算（從 0.0 秒開始），嚴格貼合實際人聲開始與結束的時間；單句約 1.2～4.5 秒、每句譯文不超過 26 個中文字。`,
    `2. 無論說話語言是日文、英文、韓文、粵語、泰文、法文、德文、西班牙文或任何其他語言，translation 欄位一律強制翻譯成${langCfg.instruction}！絕對禁止輸出外文原文。`,
    `3. original 欄位保留該句原語逐字稿。`,
    `4. 忽略純背景音樂與雜音；若無人聲，回傳 cues: []。`,
    glossaryLine,
  ]
    .filter(Boolean)
    .join('\n');

  const responseData = await postInteractions({
    apiKey,
    body: {
      model,
      store: false,
      input: [
        { type: mediaSpec.type, uri: mediaUrl, mime_type: mediaSpec.mime_type },
        { type: 'text', text: prompt },
      ],
      generation_config: { thinking_level: getFastThinkingLevel(model) },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: SUBTITLE_SEGMENT_SCHEMA,
      },
    },
    signal,
  });

  reportUsage(model, responseData.usage || responseData.usageMetadata);
  const parsed = parseJsonSafely(extractInteractionsText(responseData));
  if (!parsed) throw new Error('直連網址字幕解析失敗');

  const rawList = Array.isArray(parsed.cues) ? parsed.cues : [];
  const inferredEnd =
    durationSec > 0
      ? durationSec
      : Math.max(
          30,
          ...rawList.map((c) => parseTimestampToSeconds(c?.end ?? c?.start) || 0)
        ) + 5;
  let cues = normalizeSegmentCues(rawList, 0, inferredEnd);
  if (cuesNeedChineseTranslation(cues)) {
    cues = await translateCuesBatchToChinese({ apiKey, model, cues, targetLang, glossary });
  }
  return {
    detectedLanguage: String(parsed.detected_language || '').trim().toLowerCase(),
    cues,
    inferredDuration: cues.length > 0 ? cues[cues.length - 1].end : durationSec,
  };
}

// ============================================================================
// 4. Fast Text-to-Chinese Rescue & Imported Foreign SRT Auto-Translator
// ============================================================================

export async function translateTextToChineseFast({
  apiKey,
  text,
  targetLang = 'zh-TW',
  glossary = '',
  signal,
}) {
  const clean = String(text || '').trim();
  if (!clean || !apiKey || !apiKey.trim()) return clean;
  const langCfg = TARGET_LANGUAGES[normalizeChineseTargetLang(targetLang)];
  const glossaryLine = formatGlossaryInstruction(glossary);
  const prompt = [
    `自動偵測以下字幕的語言，一律直接翻譯成精簡自然的${langCfg.instruction}。`,
    `只輸出翻譯後的中文字幕本身，不要加引號、編號或任何說明。`,
    glossaryLine,
    `原文：${clean}`,
  ]
    .filter(Boolean)
    .join('\n');

  try {
    const data = await postInteractions({
      apiKey,
      body: {
        model: 'gemini-3.5-flash-lite',
        store: false,
        input: prompt,
        generation_config: { max_output_tokens: 120, thinking_level: 'minimal' },
      },
      signal,
    });
    reportUsage('gemini-3.5-flash-lite', data.usage);
    const out = extractInteractionsText(data).replace(/^["「『]+|["」』]+$/g, '').trim();
    return out || clean;
  } catch {
    return clean;
  }
}

export async function translateCuesBatchToChinese({
  apiKey,
  model = 'gemini-3.5-flash-lite',
  cues = [],
  targetLang = 'zh-TW',
  glossary = '',
  onProgress = null,
}) {
  if (!apiKey || !apiKey.trim() || !Array.isArray(cues) || cues.length === 0) return cues;
  const langCfg = TARGET_LANGUAGES[normalizeChineseTargetLang(targetLang)];
  const glossaryLine = formatGlossaryInstruction(glossary);
  const useModel = isValidModelId(model) ? model : 'gemini-3.5-flash-lite';
  const batchSize = 35;
  const out = cues.map((c) => ({ ...c }));

  for (let offset = 0; offset < out.length; offset += batchSize) {
    const slice = out.slice(offset, offset + batchSize);
    const lines = slice.map((c, idx) => `${idx + 1}|${String(c.original || c.translation || '').replace(/\s+/g, ' ').trim()}`);
    const prompt = [
      `你是專業影視字幕翻譯師。請自動偵測以下每行字幕的語言，一律翻譯成自然流暢的${langCfg.instruction}。`,
      `規則：嚴格保留行數與「編號|中文譯文」格式（例如 1|你好嗎），不可合併或漏行，不可加任何前言或說明。`,
      glossaryLine,
      lines.join('\n'),
    ]
      .filter(Boolean)
      .join('\n');

    try {
      const data = await postInteractions({
        apiKey,
        body: {
          model: useModel,
          store: false,
          input: prompt,
          generation_config: { thinking_level: getFastThinkingLevel(useModel) },
        },
      });
      reportUsage(useModel, data.usage);
      const raw = extractInteractionsText(data);
      const translatedMap = new Map();
      for (const ln of raw.split('\n')) {
        const m = ln.trim().match(/^(\d+)\s*[|｜:：]\s*(.+)$/);
        if (m) translatedMap.set(Number(m[1]) - 1, m[2].trim());
      }
      for (let i = 0; i < slice.length; i++) {
        const origText = String(slice[i].original || slice[i].translation || '').trim();
        const zh = translatedMap.get(i);
        if (zh) {
          out[offset + i].original = origText;
          out[offset + i].translation = zh;
        }
      }
    } catch {
      // keep original batch on transient error and proceed
    }
    if (onProgress) {
      onProgress(Math.min(out.length, offset + batchSize), out.length);
    }
  }
  return out;
}

// ============================================================================
// 5. API Key Connectivity Test
// ============================================================================

export async function testGeminiApiKey(apiKey, model = 'gemini-3.5-flash-lite') {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) return { ok: false, message: '請先輸入 Gemini API Key' };

  const startMs = performance.now();
  try {
    const data = await postInteractions({
      apiKey: cleanKey,
      body: {
        model,
        store: false,
        input: '請只回覆 OK',
        generation_config: { max_output_tokens: 16, thinking_level: getFastThinkingLevel(model) },
      },
    });
    reportUsage(model, data.usage);
    const ms = Math.round(performance.now() - startMs);
    return { ok: true, message: `連線成功！（${model}，回應 ${ms}ms）` };
  } catch (err) {
    return { ok: false, message: `連線失敗：${redactSecrets(err.message)}` };
  }
}
