/**
 * url-parser.js — Smart Video URL Parser & Largest-Video Bookmarklet Generator
 *
 * Identifies primary video streams from pasted URLs (YouTube, Vimeo, Bilibili,
 * NicoNico, Twitch, direct MP4/WebM/HLS) and generates a Chrome Bookmarklet that
 * measures every <video> and <iframe> bounding box on any webpage to isolate
 * the largest primary video element.
 */

export function parseStartTimeSeconds(raw) {
  if (!raw) return 0;
  const s = String(raw).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.floor(Number(s));
  let total = 0;
  const h = /(\d+)h/i.exec(s);
  const m = /(\d+)m/i.exec(s);
  const sec = /(\d+)s/i.exec(s);
  if (h) total += parseInt(h[1], 10) * 3600;
  if (m) total += parseInt(m[1], 10) * 60;
  if (sec) total += parseInt(sec[1], 10);
  return total;
}

export function extractYouTubeId(urlObj) {
  const host = urlObj.hostname.replace(/^www\./, '').toLowerCase();
  const path = urlObj.pathname;

  if (host === 'youtu.be') {
    const seg = path.split('/').filter(Boolean)[0];
    return seg && /^[\w-]{11}$/.test(seg) ? seg : null;
  }

  if (
    host === 'youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'music.youtube.com' ||
    host === 'youtube-nocookie.com'
  ) {
    const vParam = urlObj.searchParams.get('v');
    if (vParam && /^[\w-]{11}$/.test(vParam)) return vParam;

    const match = /^\/(shorts|embed|live|v)\/([\w-]{11})/.exec(path);
    if (match) return match[2];
  }

  return null;
}

export function parseVideoSource(input) {
  const raw = String(input || '').trim();
  if (!raw) {
    return { type: 'empty', error: '請先貼上影片網址' };
  }

  // Allow bare 11-char YouTube video ID
  if (/^[\w-]{11}$/.test(raw)) {
    return {
      type: 'youtube',
      videoId: raw,
      canonicalUrl: `https://www.youtube.com/watch?v=${raw}`,
      startTime: 0,
      platformLabel: 'YouTube',
      supportsPreTranslate: true,
    };
  }

  let normalized = raw;
  if (!/^https?:\/\//i.test(normalized)) {
    normalized = 'https://' + normalized;
  }

  let urlObj;
  try {
    urlObj = new URL(normalized);
  } catch {
    return { type: 'invalid', error: '網址格式不正確，請確認是否貼上完整網址' };
  }

  if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
    return { type: 'invalid', error: '僅支援 http:// 或 https:// 影片網址' };
  }

  // 1. YouTube (main video auto-isolated from watch/shorts/live/playlist URLs)
  const ytId = extractYouTubeId(urlObj);
  if (ytId) {
    const startTime = parseStartTimeSeconds(
      urlObj.searchParams.get('t') || urlObj.searchParams.get('start') || ''
    );
    return {
      type: 'youtube',
      videoId: ytId,
      canonicalUrl: `https://www.youtube.com/watch?v=${ytId}`,
      startTime,
      platformLabel: 'YouTube',
      supportsPreTranslate: true,
    };
  }

  const host = urlObj.hostname.replace(/^www\./, '').toLowerCase();
  const path = urlObj.pathname;

  // 2. Direct HLS (.m3u8)
  if (/\.m3u8($|\?)/i.test(path + urlObj.search)) {
    return {
      type: 'hls',
      url: urlObj.href,
      canonicalUrl: urlObj.href,
      startTime: 0,
      platformLabel: 'HLS 串流',
      supportsPreTranslate: false,
    };
  }

  // 3. Direct HTML5 video/audio files
  if (/\.(mp4|webm|mov|m4v|ogg|ogv|mp3|wav|m4a)($|\?)/i.test(path)) {
    return {
      type: 'direct',
      url: urlObj.href,
      canonicalUrl: urlObj.href,
      startTime: 0,
      platformLabel: '直連影片',
      supportsPreTranslate: true,
    };
  }

  // 4. Vimeo
  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    const vm = /\/(?:video\/)?(\d+)/.exec(path);
    if (vm) {
      return {
        type: 'embed',
        embedUrl: `https://player.vimeo.com/video/${vm[1]}?autoplay=0`,
        canonicalUrl: urlObj.href,
        platformLabel: 'Vimeo',
        supportsPreTranslate: false,
      };
    }
  }

  // 5. Bilibili
  if (host.endsWith('bilibili.com')) {
    const bv = /\/video\/(BV[\w]+)/i.exec(path);
    const av = /\/video\/av(\d+)/i.exec(path);
    if (bv) {
      return {
        type: 'embed',
        embedUrl: `https://player.bilibili.com/player.html?bvid=${encodeURIComponent(bv[1])}&high_quality=1&danmaku=0`,
        canonicalUrl: urlObj.href,
        platformLabel: 'Bilibili',
        supportsPreTranslate: false,
      };
    }
    if (av) {
      return {
        type: 'embed',
        embedUrl: `https://player.bilibili.com/player.html?aid=${encodeURIComponent(av[1])}&high_quality=1&danmaku=0`,
        canonicalUrl: urlObj.href,
        platformLabel: 'Bilibili',
        supportsPreTranslate: false,
      };
    }
  }

  // 6. NicoNico (日本動畫常用)
  if (host.endsWith('nicovideo.jp')) {
    const sm = /\/watch\/((?:sm|nm|so)\d+)/i.exec(path);
    if (sm) {
      return {
        type: 'embed',
        embedUrl: `https://embed.nicovideo.jp/watch/${encodeURIComponent(sm[1])}`,
        canonicalUrl: urlObj.href,
        platformLabel: 'NicoNico',
        supportsPreTranslate: false,
      };
    }
  }

  // 7. Dailymotion
  if (host === 'dailymotion.com' || host === 'dai.ly') {
    const dm = host === 'dai.ly' ? /^\/([a-zA-Z0-9]+)/.exec(path) : /\/video\/([a-zA-Z0-9]+)/.exec(path);
    if (dm) {
      return {
        type: 'embed',
        embedUrl: `https://www.dailymotion.com/embed/video/${encodeURIComponent(dm[1])}`,
        canonicalUrl: urlObj.href,
        platformLabel: 'Dailymotion',
        supportsPreTranslate: false,
      };
    }
  }

  // 8. Generic webpage (arbitrary Japanese / Korean / English streaming or news site)
  return {
    type: 'webpage',
    url: urlObj.href,
    canonicalUrl: urlObj.href,
    platformLabel: host,
    supportsPreTranslate: false,
  };
}

/**
 * Generates a self-contained Bookmarklet that runs inside ANY webpage in Chrome:
 * - Scans every visible <video> and <iframe> in the document
 * - Computes rendered pixel area (width * height) and selects the LARGEST main video
 *   (ignoring sidebar thumbnails, tiny previews, and ads)
 * - Extracts the canonical playable source URL and opens this Web Player automatically
 */
export function buildLargestVideoBookmarklet(playerBaseUrl) {
  const cleanBase = String(playerBaseUrl || '').split('?')[0].split('#')[0];
  const fnBody = `
(function(){
  var BASE = ${JSON.stringify(cleanBase)};
  function area(el){
    var r = el.getBoundingClientRect();
    if(r.width < 160 || r.height < 90) return 0;
    var st = getComputedStyle(el);
    if(st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return 0;
    return r.width * r.height;
  }
  var best = null, bestArea = 0, bestKind = '';
  document.querySelectorAll('video').forEach(function(v){
    var a = area(v);
    if(a > bestArea){
      var s = v.currentSrc || v.src || (v.querySelector('source') && v.querySelector('source').src) || '';
      bestArea = a;
      best = { el: v, src: s, rect: v.getBoundingClientRect() };
      bestKind = 'video';
    }
  });
  document.querySelectorAll('iframe').forEach(function(f){
    var a = area(f);
    if(a > bestArea && f.src && /^https?:/i.test(f.src)){
      bestArea = a;
      best = { el: f, src: f.src, rect: f.getBoundingClientRect() };
      bestKind = 'iframe';
    }
  });
  var pageUrl = location.href;
  var targetUrl = pageUrl;
  var detectedStream = '';
  try {
    var entries = performance.getEntriesByType('resource') || [];
    for (var i = entries.length - 1; i >= 0; i--) {
      var n = entries[i] && entries[i].name || '';
      if (/^https?:\\/\\//i.test(n) && (/\\.m3u8($|\\?)/i.test(n) || /\\.(mp4|m4v|webm)($|\\?)/i.test(n))) {
        if (!/preview|thumb|sprite|ad/i.test(n)) {
          detectedStream = n;
          break;
        }
      }
    }
  } catch (e) {}
  var mode = 'url';
  if(best){
    var s = best.src || '';
    if(bestKind === 'video' && /^https?:\\/\\//i.test(s) && !/^blob:/i.test(s)){
      targetUrl = s;
    } else if(bestKind === 'iframe' && /youtube|youtu\\.be|vimeo|bilibili|nicovideo|dailymotion/i.test(s)){
      targetUrl = s;
    } else if(/youtube\\.com\\/watch|youtu\\.be\\/|vimeo\\.com|bilibili\\.com|nicovideo\\.jp/i.test(pageUrl)){
      targetUrl = pageUrl;
    } else if(detectedStream){
      targetUrl = detectedStream;
    } else {
      mode = 'tab';
      targetUrl = pageUrl;
    }
  } else {
    if(detectedStream){
      targetUrl = detectedStream;
    } else if(!/youtube\\.com\\/watch|youtu\\.be\\//i.test(pageUrl)) {
      mode = 'tab';
    }
  }
  var params = new URLSearchParams();
  params.set('url', targetUrl);
  if(targetUrl !== pageUrl) params.set('referer', pageUrl);
  params.set('title', document.title.slice(0, 100));
  if(mode === 'tab') params.set('mode', 'tab');
  if(best && best.rect){
    var vw = window.innerWidth || 1, vh = window.innerHeight || 1;
    params.set('crop', [
      (Math.max(0, best.rect.left) / vw).toFixed(4),
      (Math.max(0, best.rect.top) / vh).toFixed(4),
      (Math.min(vw, best.rect.right) / vw).toFixed(4),
      (Math.min(vh, best.rect.bottom) / vh).toFixed(4)
    ].join(','));
  }
  window.open(BASE + '?' + params.toString(), '_blank');
})();
`.replace(/\s+/g, ' ').trim();

  return 'javascript:' + encodeURIComponent(fnBody);
}
