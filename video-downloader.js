/**
 * video-downloader.js — Dual-Engine Video Downloader Client (v1.5)
 *
 * 1. Local High-Speed Downloader Helper (http://127.0.0.1:8788, yt-dlp + ffmpeg):
 *    Supports YouTube & 1,000+ websites, auto-merges into H.264/AAC MP4 inside
 *    ~/Downloads/影譯字幕下載/, reports live progress, reveals file in Explorer,
 *    and streams completed files <= 350MB directly into the player for 1-click viewing!
 *
 * 2. Pure Browser Direct Download (zero helper needed):
 *    Directly downloads accessible .mp4 / .webm / .mov / .m4a / .mp3 URLs,
 *    and even merges CORS-open .m3u8 HLS playlists into a local .ts video file.
 */

export const LOCAL_HELPER_BASE =
  typeof window !== 'undefined' &&
  (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost') &&
  window.location.port === '8788'
    ? window.location.origin
    : 'http://127.0.0.1:8788';
export const ONE_CLICK_LOAD_MAX_BYTES = 350 * 1024 * 1024; // fallback cap only when not using Range streaming

export function isRunningOnLocalServer() {
  return (
    typeof window !== 'undefined' &&
    (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost') &&
    window.location.port === '8788'
  );
}

export async function fetchLocalDownloadJob(jobId) {
  const resp = await fetch(`${LOCAL_HELPER_BASE}/api/job/${encodeURIComponent(jobId)}`, { cache: 'no-store' });
  const data = await resp.json();
  if (!resp.ok || !data?.ok) throw new Error(data?.error || '無法讀取下載狀態');
  return data.job;
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '0 B';
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

export function isDirectMediaUrl(rawUrl) {
  const u = String(rawUrl || '').trim();
  return /^https?:\/\/.+\.(mp4|webm|mov|m4v|m4a|mp3|wav|ogg|ogv)($|\?)/i.test(u);
}

export function isHlsUrl(rawUrl) {
  const u = String(rawUrl || '').trim();
  return /^https?:\/\/.+\.m3u8($|\?)/i.test(u);
}

export async function checkLocalDownloaderHealth(timeoutMs = 1800) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(`${LOCAL_HELPER_BASE}/api/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: ctrl.signal,
    });
    if (!resp.ok) return { online: false };
    const data = await resp.json();
    return {
      online: Boolean(data?.ok),
      version: data?.version || '',
      supportsRecording: Boolean(data?.supportsRecording),
      ytDlpVersion: data?.ytDlpVersion || '',
      hasFfmpeg: Boolean(data?.hasFfmpeg),
      downloadDir: data?.downloadDir || '',
    };
  } catch {
    return { online: false };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchLocalDownloadJobs() {
  const resp = await fetch(`${LOCAL_HELPER_BASE}/api/jobs`, { cache: 'no-store' });
  const data = await resp.json();
  if (!resp.ok || !data?.ok) throw new Error(data?.error || '無法讀取下載清單');
  return data;
}

export async function startLocalHelperDownload({ url, quality = '720', referer = '', title = '' }) {
  const resp = await fetch(`${LOCAL_HELPER_BASE}/api/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, quality, referer, title }),
  });
  const data = await resp.json();
  if (!resp.ok || !data?.ok) throw new Error(data?.error || '無法建立下載任務');
  return data.job;
}

export async function cancelLocalHelperDownload(jobId) {
  const resp = await fetch(`${LOCAL_HELPER_BASE}/api/cancel/${encodeURIComponent(jobId)}`, {
    method: 'POST',
  });
  return resp.ok;
}

export async function revealLocalDownloadedFile(jobId = '') {
  const resp = await fetch(`${LOCAL_HELPER_BASE}/api/reveal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId }),
  });
  return resp.ok;
}

export function getLocalDownloadFileUrl(jobId) {
  return `${LOCAL_HELPER_BASE}/api/file/${encodeURIComponent(jobId)}`;
}

/**
 * Fetches a completed local-helper file as a standard browser File object
 * so loadLocalVideoFile(file) can run zero-RAM fingerprint + cloud auto-match + MP4 extraction!
 */
export async function fetchLocalDownloadedAsFile(job) {
  if (!job || !job.id) throw new Error('無效的檔案資訊');
  if (job.fileSize > ONE_CLICK_LOAD_MAX_BYTES) {
    throw new Error('檔案超過 350MB，請點「📂 在資料夾中顯示」後直接拖曳進播放器（0 記憶體消耗！）');
  }
  const resp = await fetch(getLocalDownloadFileUrl(job.id), { cache: 'no-store' });
  if (!resp.ok) throw new Error(`無法載入本機檔案（HTTP ${resp.status}）`);
  const blob = await resp.blob();
  const fileName = job.fileName || `${job.title || 'video'}.mp4`;
  const mime = blob.type || (fileName.toLowerCase().endsWith('.m4a') ? 'audio/mp4' : 'video/mp4');
  return new File([blob], fileName, { type: mime });
}

export function buildYtDlpCliCommand(url, quality = '720') {
  const cleanUrl = String(url || '').trim();
  const fmtMap = {
    best: 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b',
    '1080': 'bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[height<=1080][ext=mp4]/bv*[height<=1080]+ba/b',
    '720': 'bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720][ext=mp4]/bv*[height<=720]+ba/b',
    '480': 'bv*[height<=480][ext=mp4]+ba[ext=m4a]/b[height<=480][ext=mp4]/bv*[height<=480]+ba/b',
    audio: 'ba[ext=m4a]/ba/b',
  };
  const fmt = fmtMap[quality] || fmtMap['720'];
  const merge = quality === 'audio' ? '-x --audio-format m4a' : '--merge-output-format mp4';
  return `python -m yt_dlp -f "${fmt}" ${merge} "${cleanUrl}"`;
}

/**
 * Pure browser direct download fallback for direct MP4/WebM/M4A URLs (when local helper is offline).
 */
export async function downloadDirectUrlInBrowser(rawUrl, suggestedName = '', onProgress = null) {
  const url = String(rawUrl || '').trim();
  if (!url) throw new Error('請輸入影片網址');
  const fileName =
    suggestedName ||
    decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || 'video.mp4').slice(0, 80);

  try {
    const resp = await fetch(url, { mode: 'cors' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const total = Number(resp.headers.get('content-length')) || 0;
    const reader = resp.body?.getReader();
    if (!reader) {
      const blob = await resp.blob();
      triggerBlobSave(blob, fileName);
      return { fileName, size: blob.size, blob };
    }
    const chunks = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (onProgress) {
        onProgress({
          received,
          total,
          percent: total > 0 ? Math.min(99, (received / total) * 100) : 0,
        });
      }
    }
    const blob = new Blob(chunks, { type: resp.headers.get('content-type') || 'video/mp4' });
    triggerBlobSave(blob, fileName);
    return { fileName, size: blob.size, blob };
  } catch {
    // CORS blocked fetch -> trigger direct browser navigation download as fallback
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return { fileName, size: 0, openedExternally: true };
  }
}

function triggerBlobSave(blob, fileName) {
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(objUrl), 10000);
}
