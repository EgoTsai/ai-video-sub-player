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
  'gemini-4-hydrogen',
  'gemini-4-argon',
  'gemini-3.8-live',
];

export const TARGET_LANGUAGES = {
  'zh-TW': {
    label: '繁體中文（台灣）',
    instruction: '自然流暢的繁體中文（台灣日常慣用語，例如「影片」「軟體」「計程車」，不用簡體字）',
  },
  'zh-CN': {
    label: '简体中文',
    instruction: '自然流畅的简体中文',
  },
  en: {
    label: 'English',
    instruction: 'natural, idiomatic English subtitles',
  },
};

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

const LIVE_CHUNK_SCHEMA = {
  type: 'object',
  properties: {
    has_speech: { type: 'boolean' },
    detected_language: { type: 'string' },
    original: { type: 'string' },
    translation: { type: 'string' },
  },
  required: ['has_speech', 'detected_language', 'original', 'translation'],
};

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
 * Automatically detects whether the model returned relative timestamps (0..dur)
 * or absolute video timestamps (chunkStart..chunkEnd).
 */
export function normalizeSegmentCues(rawCues, chunkStart, chunkEnd) {
  if (!Array.isArray(rawCues) || rawCues.length === 0) return [];
  const dur = Math.max(1, chunkEnd - chunkStart);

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
      rawEnd: Number.isNaN(end) || end <= start ? start + 3.0 : end,
      original,
      translation: translation || original,
    });
  }
  if (parsed.length === 0) return [];

  // Auto-detect absolute vs relative timestamps when chunkStart >= 45s
  let isAbsolute = false;
  if (chunkStart >= 45) {
    const absHits = parsed.filter(
      (c) => c.rawStart >= chunkStart - 4 && c.rawStart <= chunkEnd + 4
    ).length;
    const relHits = parsed.filter(
      (c) => c.rawStart >= 0 && c.rawStart <= dur + 4
    ).length;
    if (absHits > relHits) {
      isAbsolute = true;
    }
  }

  const out = [];
  for (const c of parsed) {
    let s = isAbsolute ? c.rawStart : chunkStart + c.rawStart;
    let e = isAbsolute ? c.rawEnd : chunkStart + c.rawEnd;
    if (s < chunkStart - 2 || s > chunkEnd + 2) continue;
    s = Math.max(chunkStart, Math.min(chunkEnd - 0.2, s));
    e = Math.max(s + 0.6, Math.min(chunkEnd + 1.5, e));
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
    if (out[i].end > out[i + 1].start + 0.1) {
      out[i].end = Math.max(out[i].start + 0.5, out[i + 1].start);
    }
  }
  return out;
}

function buildSubtitlePrompt({ durationSec, targetLang = 'zh-TW', glossary = '', previousContext = '' }) {
  const langCfg = TARGET_LANGUAGES[targetLang] || TARGET_LANGUAGES['zh-TW'];
  const glossaryLine = formatGlossaryInstruction(glossary);
  const ctxLine = previousContext
    ? `前一段最後台詞參考（保持人名與語氣一致，勿重複輸出前段內容）：「${previousContext.slice(-160)}」`
    : '';

  return [
    `你是專業影視雙語字幕翻譯師。請仔細聆聽這段長約 ${Math.round(durationSec)} 秒的影片語音，將所有對白與旁白切分成自然好讀的字幕條目。`,
    `規則：`,
    `1. start 與 end 必須以「本片段開頭為 0 秒」起算（範圍 0 到 ${Math.round(durationSec)}），單位為秒（例如 3.5、8.2），每句盡量精準貼合實際說話起訖，單句 1.5～6 秒、每句譯文不超過 26 個中文字以方便閱讀。`,
    `2. 無論說話語言是日文、英文、韓文、粵語或其他外語，translation 欄位一律翻譯成${langCfg.instruction}；若原本就是中文，translation 直接輸出整理後的繁體中文。`,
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
      temperature: 0.2,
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

  const cues = normalizeSegmentCues(parsed.cues, startSec, endSec);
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
  endSec = 90,
  targetLang = 'zh-TW',
  glossary = '',
  previousContext = '',
  signal,
}) {
  if (!apiKey || !apiKey.trim()) throw new Error('請先在右上角 ⚙️ 設定 Gemini API Key');

  const durationSec = Math.max(5, endSec - startSec);
  const prompt = buildSubtitlePrompt({ durationSec, targetLang, glossary, previousContext });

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
        generation_config: { temperature: 0.2 },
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

  return {
    detectedLanguage: String(parsed.detected_language || '').trim().toLowerCase(),
    cues: normalizeSegmentCues(parsed.cues, startSec, endSec),
  };
}

// ============================================================================
// 3. Real-Time Tab Capture / Live Audio Utterance Translation (VAD Chunks)
// ============================================================================

export async function translateLiveAudioUtterance({
  apiKey,
  model = 'gemini-3.5-flash-lite',
  audioBase64,
  mimeType = 'audio/wav',
  targetLang = 'zh-TW',
  glossary = '',
  previousContext = '',
  signal,
}) {
  if (!apiKey || !apiKey.trim()) throw new Error('請先設定 Gemini API Key');
  const langCfg = TARGET_LANGUAGES[targetLang] || TARGET_LANGUAGES['zh-TW'];
  const glossaryLine = formatGlossaryInstruction(glossary);
  const ctxLine = previousContext ? `前一句上下文參考：「${previousContext.slice(-100)}」` : '';

  const prompt = [
    `你是影片即時同步字幕翻譯員。請聆聽這段簡短影片語音片段：`,
    `- 若只有背景音樂、音效或雜音，設 has_speech=false 並留空字串。`,
    `- 若有人聲說話（日文／英文／韓文／其他外語或中文），設 has_speech=true，original 寫原語內容，translation 翻成精簡自然的${langCfg.instruction}（像電影字幕，不要加前言或解釋）。`,
    glossaryLine,
    ctxLine,
  ]
    .filter(Boolean)
    .join('\n');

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
        generation_config: { temperature: 0.15 },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: LIVE_CHUNK_SCHEMA,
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
      schema: LIVE_CHUNK_SCHEMA,
      signal,
    });
  }

  reportUsage(model, responseData.usage || responseData.usageMetadata);
  const parsed = parseJsonSafely(extractInteractionsText(responseData));
  if (!parsed) return { hasSpeech: false, detectedLanguage: '', original: '', translation: '' };

  return {
    hasSpeech: Boolean(parsed.has_speech && (parsed.translation || parsed.original)),
    detectedLanguage: String(parsed.detected_language || '').trim().toLowerCase(),
    original: String(parsed.original || '').trim(),
    translation: String(parsed.translation || '').trim(),
  };
}

// ============================================================================
// 4. API Key Connectivity Test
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
        generation_config: { max_output_tokens: 16, temperature: 0 },
      },
    });
    reportUsage(model, data.usage);
    const ms = Math.round(performance.now() - startMs);
    return { ok: true, message: `連線成功！（${model}，回應 ${ms}ms）` };
  } catch (err) {
    return { ok: false, message: `連線失敗：${redactSecrets(err.message)}` };
  }
}
