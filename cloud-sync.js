/**
 * cloud-sync.js — Personal Google Drive Cloud Subtitle Vault Client
 *
 * Connects the GitHub Pages frontend to the user's personal Google Apps Script
 * Web App (`CloudSubVault.gs`), storing real `.srt` subtitle files directly in
 * Google Drive (`我的雲端硬碟 > AIs > 影譯字幕雲端庫`) with instant auto-matching
 * by YouTube ID, URL hash, local file content fingerprint, or filename+size.
 *
 * Uses `Content-Type: text/plain;charset=utf-8` on POST to avoid CORS preflight
 * with Google Apps Script Web Apps (simple CORS request -> direct JSON response!).
 */

import { parseSubtitleFile, serializeCuesToSrt } from './subtitle-io.js?v=3.2.0';

function cleanEndpoint(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

export function isCloudConfigured(settings) {
  const url = cleanEndpoint(settings?.cloudSyncUrl);
  const token = String(settings?.cloudSyncToken || '').trim();
  return Boolean(url && /^https:\/\/script\.google\.com\/macros\/s\//i.test(url) && token);
}

async function callCloudGet(settings, params, { timeoutMs = 12000 } = {}) {
  const endpoint = cleanEndpoint(settings?.cloudSyncUrl);
  const token = String(settings?.cloudSyncToken || '').trim();
  if (!endpoint || !token) throw new Error('尚未設定 Google Drive 雲端同步端點與密鑰');

  const qs = new URLSearchParams({ ...params, token });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const resp = await fetch(`${endpoint}?${qs.toString()}`, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
    });
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('雲端端點回應格式錯誤（請確認 Apps Script 已部署為「所有人皆可存取」的網頁應用程式）');
    }
    if (!resp.ok || json.ok === false) {
      throw new Error(json.error || `HTTP ${resp.status}`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

async function callCloudPost(settings, body, { timeoutMs = 35000 } = {}) {
  const endpoint = cleanEndpoint(settings?.cloudSyncUrl);
  const token = String(settings?.cloudSyncToken || '').trim();
  if (!endpoint || !token) throw new Error('尚未設定 Google Drive 雲端同步端點與密鑰');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      redirect: 'follow',
      headers: {
        // Simple content type avoids CORS OPTIONS preflight (required for Google Apps Script Web Apps)
        'Content-Type': 'text/plain;charset=utf-8',
      },
      body: JSON.stringify({ ...body, token }),
      signal: controller.signal,
    });
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error('雲端寫入回應格式錯誤（請確認 Apps Script 部署權限與網址）');
    }
    if (!resp.ok || json.ok === false) {
      throw new Error(json.error || `HTTP ${resp.status}`);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

export async function testCloudVaultConnection(settings) {
  try {
    const res = await callCloudGet(settings, { action: 'ping' }, { timeoutMs: 12000 });
    return {
      ok: true,
      folderName: res.folderName || '影譯字幕雲端庫',
      folderUrl: res.folderUrl || '',
      count: Number(res.count) || 0,
      message: `連線成功！雲端資料夾「${res.folderName || '影譯字幕雲端庫'}」目前共有 ${Number(res.count) || 0} 份字幕檔`,
    };
  } catch (err) {
    return {
      ok: false,
      message: err.name === 'AbortError' ? '雲端連線逾時，請稍後再試' : err.message || '連線失敗',
    };
  }
}

/**
 * Auto-match a video/URL against the Google Drive Cloud Subtitle Vault.
 * Matches in priority order: mediaKey -> content fingerprint -> videoId -> filename + fileSize.
 */
export async function matchCloudSubtitle(settings, query) {
  if (!isCloudConfigured(settings)) return { found: false };
  const params = {
    action: 'match',
    mediaKey: query.mediaKey || '',
    fingerprint: query.fingerprint || '',
    videoId: query.videoId || '',
    fileName: query.fileName || '',
    fileSize: query.fileSize ? String(query.fileSize) : '',
    targetLang: query.targetLang || 'zh-TW',
  };
  const res = await callCloudGet(settings, params, { timeoutMs: 12000 });
  if (!res.found) return { found: false };

  let cues = [];
  if (typeof res.srtText === 'string' && res.srtText.trim()) {
    cues = parseSubtitleFile(res.srtText, res.meta?.srtFileName || 'cloud.srt');
  } else if (Array.isArray(res.cues)) {
    cues = res.cues;
  }
  return {
    found: cues.length > 0,
    meta: res.meta || {},
    cues,
    srtText: res.srtText || '',
    complete: Boolean(res.meta?.complete),
    doneIndices: Array.isArray(res.meta?.doneIndices) ? res.meta.doneIndices : [],
    chunkSec: Number(res.meta?.chunkSec) || 0,
    folderUrl: res.folderUrl || '',
  };
}

/**
 * Save a subtitle (.srt) + matching metadata into Google Drive (`我的雲端硬碟 > AIs > 影譯字幕雲端庫`).
 * Automatically retries transient network / Apps Script cold-start errors up to `retries` times.
 */
export async function saveCloudSubtitle(settings, payload, { retries = 2 } = {}) {
  if (!isCloudConfigured(settings)) return { ok: false, skipped: true };
  const srtText =
    typeof payload.srtText === 'string' && payload.srtText.trim()
      ? payload.srtText
      : serializeCuesToSrt(payload.cues || [], { includeOriginal: true });
  if (!srtText) return { ok: false, skipped: true };

  const requestBody = {
    action: 'save',
    mediaKey: payload.mediaKey,
    fingerprint: payload.fingerprint || '',
    videoId: payload.videoId || '',
    canonicalUrl: payload.canonicalUrl || '',
    mediaType: payload.mediaType || 'local',
    title: payload.title || payload.fileName || 'untitled',
    fileName: payload.fileName || '',
    fileSize: Number(payload.fileSize) || 0,
    duration: Math.round(Number(payload.duration) || 0),
    targetLang: payload.targetLang || 'zh-TW',
    detectedLang: payload.detectedLang || '',
    cueCount: Array.isArray(payload.cues) ? payload.cues.length : Number(payload.cueCount) || 0,
    complete: Boolean(payload.complete),
    chunkSec: Number(payload.chunkSec) || 0,
    doneIndices: Array.isArray(payload.doneIndices) ? payload.doneIndices : [],
    source: payload.source || 'ai-full',
    srtText,
  };

  let lastErr = null;
  const maxAttempts = Math.max(1, Number(retries) + 1);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await callCloudPost(settings, requestBody);
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || '');
      // Do not retry permanent token/permission errors
      if (/密鑰|權限|Unauthorized|401|403/i.test(msg) || attempt >= maxAttempts) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 1400 * attempt));
    }
  }
  throw lastErr || new Error('雲端上傳失敗');
}

export async function listCloudSubtitles(settings) {
  if (!isCloudConfigured(settings)) return { items: [], folderUrl: '' };
  const res = await callCloudGet(settings, { action: 'list' }, { timeoutMs: 12000 });
  return {
    items: Array.isArray(res.items) ? res.items : [],
    folderName: res.folderName || '影譯字幕雲端庫',
    folderUrl: res.folderUrl || '',
  };
}

export async function fetchCloudSubtitleByKey(settings, mediaKey) {
  if (!isCloudConfigured(settings)) throw new Error('尚未設定雲端字幕庫');
  const res = await callCloudGet(settings, { action: 'get', mediaKey }, { timeoutMs: 15000 });
  if (!res.found) return { found: false };
  const cues = parseSubtitleFile(res.srtText || '', res.meta?.srtFileName || 'cloud.srt');
  return {
    found: cues.length > 0,
    meta: res.meta || {},
    cues,
    srtText: res.srtText || '',
  };
}

export async function deleteCloudSubtitle(settings, mediaKey) {
  if (!isCloudConfigured(settings)) throw new Error('尚未設定雲端字幕庫');
  return callCloudPost(settings, { action: 'delete', mediaKey });
}

export function generateRandomCloudToken() {
  const bytes = new Uint8Array(18);
  if (globalThis.crypto?.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return 'vsub_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function buildGasVaultScriptTemplate(tokenPlaceholder = '請改成你的專屬密鑰') {
  return `/**
 * CloudSubVault.gs — 影譯字幕 Google Drive 雲端字幕庫 (v1.4)
 *
 * 自動在「我的雲端硬碟 > AIs > 影譯字幕雲端庫」儲存與自動媒合 .srt 字幕檔。
 *
 * 部署方式（只需設定一次，永久免重新登入）：
 * 1. 前往 https://script.google.com/home -> 點「新專案」
 * 2. 將本程式碼全部貼上並儲存（Ctrl+S）
 * 3. 修改下方 SECRET_TOKEN 成你設定視窗中的專屬密鑰
 * 4. 點右上角「部署」->「新增部署作業」-> 類型選「網頁應用程式」
 *    - 執行身分：「我」
 *    - 誰可以存取：「所有人」
 * 5. 點「部署」完成授權，將產生的網頁應用程式網址（.../exec）貼回「影譯字幕」設定即可！
 */

const PARENT_AIS_FOLDER_ID = '1fB8QoQC3W7ux4lAdXpdmINdXuNIE3G7a'; // 我的雲端硬碟 > AIs
const VAULT_FOLDER_NAME = '影譯字幕雲端庫';
const INDEX_FILE_NAME = '_subtitle_index.json';
const SECRET_TOKEN = '${tokenPlaceholder}';

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function verifyToken(token) {
  const expected = PropertiesService.getScriptProperties().getProperty('VAULT_TOKEN') || SECRET_TOKEN;
  return Boolean(expected && token && String(token).trim() === String(expected).trim());
}

function getVaultFolder() {
  let parent = null;
  try {
    parent = DriveApp.getFolderById(PARENT_AIS_FOLDER_ID);
  } catch (e) {
    parent = DriveApp.getRootFolder();
  }
  const it = parent.getFoldersByName(VAULT_FOLDER_NAME);
  if (it.hasNext()) return it.next();
  return parent.createFolder(VAULT_FOLDER_NAME);
}

function readIndex(folder) {
  const it = folder.getFilesByName(INDEX_FILE_NAME);
  if (!it.hasNext()) return { version: 1, items: {} };
  try {
    const raw = it.next().getBlob().getDataAsString('UTF-8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.items === 'object') return parsed;
  } catch (e) {}
  return { version: 1, items: {} };
}

function writeIndex(folder, indexObj) {
  const content = JSON.stringify(indexObj, null, 2);
  const it = folder.getFilesByName(INDEX_FILE_NAME);
  if (it.hasNext()) {
    it.next().setContent(content);
  } else {
    folder.createFile(INDEX_FILE_NAME, content, MimeType.PLAIN_TEXT);
  }
}

function sanitizeFileName(name) {
  return String(name || 'subtitle')
    .replace(/[\\\\/:*?"<>|\\r\\n]+/g, '_')
    .replace(/\\s+/g, ' ')
    .trim()
    .slice(0, 70) || 'subtitle';
}

function findMatchingEntry(items, params) {
  const mediaKey = String(params.mediaKey || '').trim();
  const fingerprint = String(params.fingerprint || '').trim();
  const videoId = String(params.videoId || '').trim();
  const fileName = String(params.fileName || '').trim().toLowerCase();
  const fileSize = Number(params.fileSize) || 0;
  const targetLang = String(params.targetLang || 'zh-TW').trim();

  if (mediaKey && items[mediaKey]) return items[mediaKey];

  const all = Object.keys(items).map(function (k) { return items[k]; });
  // Priority 2: Content fingerprint + language
  if (fingerprint) {
    for (var i = 0; i < all.length; i++) {
      if (all[i].fingerprint === fingerprint && (!targetLang || all[i].targetLang === targetLang)) {
        return all[i];
      }
    }
  }
  // Priority 3: YouTube videoId + language
  if (videoId) {
    for (var j = 0; j < all.length; j++) {
      if (all[j].videoId === videoId && (!targetLang || all[j].targetLang === targetLang)) {
        return all[j];
      }
    }
  }
  // Priority 4: Exact filename + fileSize + language
  if (fileName && fileSize > 0) {
    for (var k = 0; k < all.length; k++) {
      if (
        String(all[k].fileName || '').toLowerCase() === fileName &&
        Number(all[k].fileSize) === fileSize &&
        (!targetLang || all[k].targetLang === targetLang)
      ) {
        return all[k];
      }
    }
  }
  // Priority 5: Same filename fallback (when user re-encoded/re-downloaded same named video)
  if (fileName) {
    for (var m = 0; m < all.length; m++) {
      if (
        String(all[m].fileName || '').toLowerCase() === fileName &&
        (!targetLang || all[m].targetLang === targetLang)
      ) {
        return all[m];
      }
    }
  }
  return null;
}

function doGet(e) {
  try {
    const p = (e && e.parameter) || {};
    if (!verifyToken(p.token)) {
      return jsonOut({ ok: false, error: '密鑰驗證失敗（token 不符）' });
    }
    const action = String(p.action || 'ping');
    const folder = getVaultFolder();
    const index = readIndex(folder);
    const items = index.items || {};

    if (action === 'ping') {
      return jsonOut({
        ok: true,
        folderName: folder.getName(),
        folderId: folder.getId(),
        folderUrl: folder.getUrl(),
        count: Object.keys(items).length,
      });
    }

    if (action === 'list') {
      const list = Object.keys(items)
        .map(function (k) { return items[k]; })
        .sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
      return jsonOut({
        ok: true,
        folderName: folder.getName(),
        folderUrl: folder.getUrl(),
        items: list,
      });
    }

    if (action === 'match' || action === 'get') {
      const entry = action === 'get' ? items[String(p.mediaKey || '')] : findMatchingEntry(items, p);
      if (!entry || !entry.fileId) {
        return jsonOut({ ok: true, found: false, folderUrl: folder.getUrl() });
      }
      try {
        const file = DriveApp.getFileById(entry.fileId);
        if (file.isTrashed()) {
          return jsonOut({ ok: true, found: false, folderUrl: folder.getUrl() });
        }
        const srtText = file.getBlob().getDataAsString('UTF-8');
        return jsonOut({
          ok: true,
          found: true,
          meta: entry,
          srtText: srtText,
          folderUrl: folder.getUrl(),
        });
      } catch (err) {
        return jsonOut({ ok: true, found: false, folderUrl: folder.getUrl() });
      }
    }

    return jsonOut({ ok: false, error: '不支援的操作：' + action });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    const raw = (e && e.postData && e.postData.contents) || '{}';
    const data = JSON.parse(raw);
    if (!verifyToken(data.token)) {
      return jsonOut({ ok: false, error: '密鑰驗證失敗（token 不符）' });
    }

    const action = String(data.action || 'save');
    const folder = getVaultFolder();
    const index = readIndex(folder);
    if (!index.items) index.items = {};

    if (action === 'save') {
      const mediaKey = String(data.mediaKey || '').trim();
      const srtText = String(data.srtText || '');
      if (!mediaKey || !srtText) {
        return jsonOut({ ok: false, error: '缺少 mediaKey 或字幕內容' });
      }

      const existing = index.items[mediaKey];
      const baseTitle = sanitizeFileName(data.title || data.fileName || mediaKey);
      const langTag = sanitizeFileName(data.targetLang || 'zh-TW');
      const srtFileName = baseTitle + '_' + langTag + '.srt';
      let file = null;

      if (existing && existing.fileId) {
        try {
          const prev = DriveApp.getFileById(existing.fileId);
          if (!prev.isTrashed()) {
            prev.setContent('\\uFEFF' + srtText);
            if (prev.getName() !== srtFileName) prev.setName(srtFileName);
            file = prev;
          }
        } catch (err) {}
      }
      if (!file) {
        file = folder.createFile(srtFileName, '\\uFEFF' + srtText, MimeType.PLAIN_TEXT);
      }

      const meta = {
        mediaKey: mediaKey,
        fingerprint: String(data.fingerprint || ''),
        videoId: String(data.videoId || ''),
        canonicalUrl: String(data.canonicalUrl || ''),
        mediaType: String(data.mediaType || 'local'),
        title: String(data.title || data.fileName || mediaKey),
        fileName: String(data.fileName || ''),
        fileSize: Number(data.fileSize) || 0,
        duration: Number(data.duration) || 0,
        targetLang: String(data.targetLang || 'zh-TW'),
        detectedLang: String(data.detectedLang || ''),
        cueCount: Number(data.cueCount) || 0,
        complete: Boolean(data.complete),
        chunkSec: Number(data.chunkSec) || 0,
        doneIndices: Array.isArray(data.doneIndices) ? data.doneIndices : [],
        source: String(data.source || 'ai-full'),
        srtFileName: srtFileName,
        fileId: file.getId(),
        fileUrl: file.getUrl(),
        updatedAt: Date.now(),
      };

      index.items[mediaKey] = meta;
      writeIndex(folder, index);

      return jsonOut({
        ok: true,
        meta: meta,
        folderUrl: folder.getUrl(),
      });
    }

    if (action === 'delete') {
      const mediaKey = String(data.mediaKey || '').trim();
      const existing = index.items[mediaKey];
      if (existing && existing.fileId) {
        try {
          DriveApp.getFileById(existing.fileId).setTrashed(true);
        } catch (err) {}
      }
      delete index.items[mediaKey];
      writeIndex(folder, index);
      return jsonOut({ ok: true, deleted: mediaKey });
    }

    return jsonOut({ ok: false, error: '不支援的 POST 操作：' + action });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}
`;
}
