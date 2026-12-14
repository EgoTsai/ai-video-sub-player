/**
 * CloudSubVault.gs — 影譯字幕 Google Drive 雲端字幕庫 (v1.4)
 *
 * 自動在「我的雲端硬碟 > AIs > 影譯字幕雲端庫」儲存與自動媒合 .srt 字幕檔。
 *
 * 部署方式（只需設定一次，永久免重新登入）：
 * 1. 前往 https://script.google.com/home -> 點「新專案」
 * 2. 將本程式碼全部貼上並儲存（Ctrl+S）
 * 3. 修改下方 SECRET_TOKEN 成你在「影譯字幕」設定中產生的專屬密鑰
 * 4. 點右上角「部署」->「新增部署作業」-> 類型選「網頁應用程式」
 *    - 執行身分：「我」
 *    - 誰可以存取：「所有人」
 * 5. 點「部署」完成授權，將產生的網頁應用程式網址（.../exec）貼回「影譯字幕」設定即可！
 */

const PARENT_AIS_FOLDER_ID = '1fB8QoQC3W7ux4lAdXpdmINdXuNIE3G7a'; // 我的雲端硬碟 > AIs
const VAULT_FOLDER_NAME = '影譯字幕雲端庫';
const INDEX_FILE_NAME = '_subtitle_index.json';
const SECRET_TOKEN = 'CHANGE_ME_TO_YOUR_SECRET_TOKEN';

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function verifyToken(token) {
  const expected = PropertiesService.getScriptProperties().getProperty('VAULT_TOKEN') || SECRET_TOKEN;
  return Boolean(expected && expected !== 'CHANGE_ME_TO_YOUR_SECRET_TOKEN' && token && String(token).trim() === String(expected).trim());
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
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .replace(/\s+/g, ' ')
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
  // Priority 2: Content fingerprint + language (matches even if file was renamed or moved to another PC!)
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
  // Priority 5: Same filename fallback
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
            prev.setContent('\uFEFF' + srtText);
            if (prev.getName() !== srtFileName) prev.setName(srtFileName);
            file = prev;
          }
        } catch (err) {}
      }
      if (!file) {
        file = folder.createFile(srtFileName, '\uFEFF' + srtText, MimeType.PLAIN_TEXT);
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
