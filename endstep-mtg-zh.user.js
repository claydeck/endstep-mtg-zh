// ==UserScript==
// @name         Endstep MTG 中文卡图与界面汉化 (MTGCH)
// @namespace    https://github.com/claydeck/endstep-mtg-zh
// @version      1.1.0
// @description  将 endstep.cc 全面汉化为简体中文（含大厅、牌组构筑、限制赛、全部设置项与牌桌对战提示），并通过 MTGCH (大学院废墟) v2 批量 API 替换中文卡图、Blob 绕过 CSP 与大陆直连镜像加速。
// @author       claydeck
// @license      MIT
// @homepageURL  https://github.com/claydeck/endstep-mtg-zh
// @supportURL   https://github.com/claydeck/endstep-mtg-zh/issues
// @match        https://endstep.cc/*
// @connect      mtgch.com
// @connect      images.mtgch.com
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  // =========================================================================
  // 1. Constants & Settings
  // =========================================================================
  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  const API_BASE = 'https://mtgch.com/api/v2';
  const DB_NAME = 'endstep_mtgch_zhs_cache_v2';
  const DB_STORE = 'cards';

  const CACHE_TTL_OK_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
  const CACHE_TTL_EMPTY_MS = 3 * 24 * 60 * 60 * 1000; // 3 days

  // MTGCH /api/v2/result allows 60 req/min/IP
  const BATCH_SIZE_ID = 20;
  const BATCH_SIZE_SC = 15;
  const BATCH_SIZE_NAME = 12;
  const BATCH_DEBOUNCE_MS = 80;
  const MAX_CONCURRENT_API = 2;
  const BURST_TOKENS = 4;
  const REFILL_PER_SEC = 0.85;

  // Parallel image blob downloads (from images.mtgch.com) & LRU memory cache
  const MAX_CONCURRENT_BLOB = 6;
  const MAX_BLOB_CACHE = 450;

  const SCRYFALL_IMG_RE =
    /^https?:\/\/cards\.scryfall\.io\/(small|normal|large|png|border_crop|crop|art_crop)\/(front|back)\/[0-9a-f]\/[0-9a-f]\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(jpg|jpeg|png|webp)(?:\?.*)?$/i;

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const DEFAULT_SETTINGS = {
    enabled: true,
    translateUI: true,
    zhCardSearch: true, // Chinese card search helper in Deck Builder input.es-cn-input
    allowFallback: true,
    mirrorFallback: true, // Intercept /api/cards/image & cards.scryfall.io, fallback to images.mtgch.com/sf/
    quality: 'auto', // 'auto' | 'large'
    altPeek: true,
  };

  function loadSettings() {
    try {
      const saved = GM_getValue('settings', null);
      if (saved && typeof saved === 'object') {
        return { ...DEFAULT_SETTINGS, ...saved };
      }
    } catch (_) {
      // ignore
    }
    return { ...DEFAULT_SETTINGS };
  }

  function saveSettings(next) {
    Object.assign(settings, next);
    try {
      GM_setValue('settings', { ...settings });
    } catch (_) {
      // ignore
    }
  }

  const settings = loadSettings();

  // =========================================================================
  // 2. Endstep & Scryfall URL Parsing
  // =========================================================================
  function parseCardImageUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    if (rawUrl.startsWith('blob:') || rawUrl.startsWith('data:')) return null;
    if (rawUrl.includes('svgs.scryfall.io')) return null;

    // Format B: Direct cards.scryfall.io URL (Change Printing modal)
    const sfMatch = rawUrl.match(SCRYFALL_IMG_RE);
    if (sfMatch) {
      const size = sfMatch[1].toLowerCase();
      const side = sfMatch[2].toLowerCase();
      const id = sfMatch[3].toLowerCase();
      return {
        kind: 'id',
        key: `id:${id}`,
        id,
        side,
        size,
        set: '',
        cn: '',
        name: '',
      };
    }

    // Format A: Endstep redirect endpoint (/api/cards/image?name=...&set=...&cn=...&version=...&face=...)
    if (rawUrl.includes('/api/cards/image')) {
      let u;
      try {
        u = new URL(rawUrl, location.origin);
      } catch (_) {
        return null;
      }
      if (!u.pathname.endsWith('/api/cards/image')) return null;

      const name = (u.searchParams.get('name') || '').trim();
      const set = (u.searchParams.get('set') || '').trim().toLowerCase();
      const cn = (u.searchParams.get('cn') || '').trim();
      const faceParam = (u.searchParams.get('face') || 'front').trim().toLowerCase();
      const versionParam = (u.searchParams.get('version') || 'normal').trim().toLowerCase();

      const side = faceParam === 'back' ? 'back' : 'front';
      const size =
        versionParam === 'large'
          ? 'large'
          : versionParam === 'small'
            ? 'small'
            : versionParam === 'art_crop'
              ? 'art_crop'
              : 'normal';

      if (set && cn) {
        return {
          kind: 'sc',
          key: `sc:${set}:${cn.toLowerCase()}`,
          id: '',
          side,
          size,
          set,
          cn,
          name,
        };
      }

      if (name) {
        return {
          kind: 'nm',
          key: `nm:${name.toLowerCase()}`,
          id: '',
          side,
          size,
          set: '',
          cn: '',
          name,
        };
      }
    }

    return null;
  }

  // =========================================================================
  // 3. Native Image Hook (document-start) to Intercept /api/cards/image Early
  // =========================================================================
  const imgSrcDesc = Object.getOwnPropertyDescriptor(pageWin.HTMLImageElement.prototype, 'src');
  const origImgSrcSet = imgSrcDesc && imgSrcDesc.set ? imgSrcDesc.set : null;
  const origImgSrcGet = imgSrcDesc && imgSrcDesc.get ? imgSrcDesc.get : null;
  const origSetAttribute = pageWin.Element.prototype.setAttribute;

  const pendingImgsByKey = new Map(); // cacheKey -> Set<HTMLImageElement>

  function setRawImgSrc(img, url) {
    try {
      if (origImgSrcSet) {
        origImgSrcSet.call(img, url);
        return;
      }
      if (origSetAttribute) {
        origSetAttribute.call(img, 'src', url);
        return;
      }
    } catch (_) {
      // fallback
    }
    img.src = url;
  }

  function getRawImgSrc(img) {
    if (origImgSrcGet) {
      try {
        return origImgSrcGet.call(img) || '';
      } catch (_) {
        // ignore
      }
    }
    return img.getAttribute('src') || img.src || '';
  }

  function trackPendingImg(key, img) {
    let set = pendingImgsByKey.get(key);
    if (!set) {
      set = new Set();
      pendingImgsByKey.set(key, set);
    }
    set.add(img);
  }

  function releasePendingImagesToOriginal(key) {
    const set = pendingImgsByKey.get(key);
    if (!set) return;
    pendingImgsByKey.delete(key);
    for (const img of set) {
      if (img.dataset.mtgchKey !== key) continue;
      const orig = img.dataset.mtgchOrigSrc;
      if (orig && getRawImgSrc(img) !== orig) {
        setRawImgSrc(img, orig);
      }
    }
  }

  function clearTrackingDataset(img) {
    delete img.dataset.mtgchOrigSrc;
    delete img.dataset.mtgchKey;
    delete img.dataset.mtgchSide;
    delete img.dataset.mtgchSize;
    delete img.dataset.mtgchAppliedBlob;
    delete img.dataset.mtgchAppliedRemote;
    delete img.dataset.mtgchFailedRemote;
  }

  function shouldInterceptNetwork() {
    return settings.enabled || settings.mirrorFallback;
  }

  function handleInterceptedImgSrc(img, rawVal) {
    const val = rawVal == null ? '' : String(rawVal);
    if (!val) return false;
    if (val.startsWith('blob:')) {
      if (img.dataset && img.dataset.mtgchAppliedBlob === val) return false;
      return false;
    }

    const parsed = parseCardImageUrl(val);
    if (!parsed) {
      if (img.dataset && img.dataset.mtgchOrigSrc && val !== img.dataset.mtgchAppliedBlob) {
        clearTrackingDataset(img);
      }
      return false;
    }

    // Store descriptor for name/sc fallback lookups
    keyMetaMap.set(parsed.key, parsed);

    if (img.dataset.mtgchOrigSrc !== val) {
      img.dataset.mtgchOrigSrc = val;
      img.dataset.mtgchKey = parsed.key;
      img.dataset.mtgchSide = parsed.side;
      img.dataset.mtgchSize = parsed.size;
      delete img.dataset.mtgchAppliedBlob;
      delete img.dataset.mtgchAppliedRemote;
      delete img.dataset.mtgchFailedRemote;
    }

    if (!shouldInterceptNetwork()) return false;

    // Fast path: metadata AND blob already in memory -> apply synchronously with 0ms flicker!
    const mem = memCache.get(parsed.key);
    if (isRecordFresh(mem)) {
      const remoteUrl = selectTargetRemoteUrl(mem, parsed.side, parsed.size);
      if (!remoteUrl || img.dataset.mtgchFailedRemote === remoteUrl) {
        return false; // let original load
      }
      const cachedBlob = getCachedBlobUrl(remoteUrl);
      if (cachedBlob) {
        applyBlobUrlToImg(img, cachedBlob, remoteUrl);
        return true;
      }
      // Metadata cached, fetch blob asynchronously (skipping Scryfall request!)
      trackPendingImg(parsed.key, img);
      loadBlobAndApply(img, remoteUrl, parsed.key);
      return true;
    }

    const cd = cooldownUntil.get(parsed.key);
    if (cd && Date.now() < cd) return false;

    // Defer setting src until MTGCH batch + blob resolve so browser never hangs on blocked cards.scryfall.io!
    trackPendingImg(parsed.key, img);
    enqueueLookup(parsed, isHighPriorityImg(img));
    return true;
  }

  function installImageInterceptors() {
    try {
      if (origImgSrcSet && origImgSrcGet) {
        Object.defineProperty(pageWin.HTMLImageElement.prototype, 'src', {
          configurable: true,
          enumerable: true,
          get() {
            return origImgSrcGet.call(this);
          },
          set(val) {
            if (handleInterceptedImgSrc(this, val)) return;
            origImgSrcSet.call(this, val);
          },
        });
      }

      if (origSetAttribute) {
        pageWin.Element.prototype.setAttribute = function (name, val) {
          if (this && this.tagName === 'IMG' && typeof name === 'string' && name.toLowerCase() === 'src') {
            if (handleInterceptedImgSrc(this, val)) return;
          }
          return origSetAttribute.call(this, name, val);
        };
      }
    } catch (err) {
      console.warn('[Endstep MTGCH] Failed to install early src interceptor, falling back to DOM observer:', err);
    }
  }

  // =========================================================================
  // 4. IndexedDB + Memory Cache Layer
  // =========================================================================
  const memCache = new Map(); // cacheKey -> CacheRecord
  const enNameToZhMap = new Map(); // lowercase English card/face name -> Chinese name
  const keyMetaMap = new Map(); // cacheKey -> parsed metadata ({ kind, id, set, cn, name })
  const cooldownUntil = new Map(); // cacheKey -> timestamp

  function indexCardNamesFromRecord(key, rec) {
    if (!rec || rec.status !== 'ok') return;
    if (rec.face0Text && rec.face0Text.nameEn && rec.face0Text.name) {
      enNameToZhMap.set(rec.face0Text.nameEn.toLowerCase(), rec.face0Text.name);
    }
    if (rec.face1Text && rec.face1Text.nameEn && rec.face1Text.name) {
      enNameToZhMap.set(rec.face1Text.nameEn.toLowerCase(), rec.face1Text.name);
    }
    if (rec.face0Text && rec.face0Text.nameEn && rec.face1Text && rec.face1Text.nameEn && rec.face0Text.name && rec.face1Text.name) {
      enNameToZhMap.set(
        `${rec.face0Text.nameEn} // ${rec.face1Text.nameEn}`.toLowerCase(),
        `${rec.face0Text.name} // ${rec.face1Text.name}`
      );
    }
    if (key && key.startsWith('nm:') && rec.cardName) {
      const en = key.slice(3).trim().toLowerCase();
      if (en && !enNameToZhMap.has(en)) enNameToZhMap.set(en, rec.cardName);
    }
  }

  let dbPromise = null;
  let cachedCount = 0;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) {
          db.createObjectStore(DB_STORE, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function dbGetMany(keys) {
    const out = new Map();
    if (!keys.length) return out;
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readonly');
        const store = tx.objectStore(DB_STORE);
        for (const key of keys) {
          const req = store.get(key);
          req.onsuccess = () => {
            if (req.result) out.set(key, req.result);
          };
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) {
      // ignore
    }
    return out;
  }

  async function dbPutMany(records) {
    if (!records.length) return;
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readwrite');
        const store = tx.objectStore(DB_STORE);
        for (const rec of records) {
          store.put(rec);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
      refreshCacheCount();
    } catch (_) {
      // ignore
    }
  }

  async function dbClear() {
    memCache.clear();
    cooldownUntil.clear();
    clearBlobCache();
    try {
      const db = await openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readwrite');
        tx.objectStore(DB_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch (_) {
      // ignore
    }
    cachedCount = 0;
    updateUIStats();
  }

  async function refreshCacheCount() {
    try {
      const db = await openDB();
      const count = await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, 'readonly');
        const req = tx.objectStore(DB_STORE).count();
        req.onsuccess = () => resolve(req.result || 0);
        req.onerror = () => resolve(cachedCount);
      });
      cachedCount = count;
      updateUIStats();
    } catch (_) {
      // ignore
    }
  }

  function isRecordFresh(rec) {
    if (!rec || !rec.updatedAt) return false;
    const age = Date.now() - rec.updatedAt;
    if (rec.status === 'ok') return age < CACHE_TTL_OK_MS;
    return age < CACHE_TTL_EMPTY_MS;
  }

  // =========================================================================
  // 5. CSP-Bypassing Blob Image Loader (GM_xmlhttpRequest + LRU Cache)
  // =========================================================================
  const blobUrlCache = new Map(); // remoteUrl -> blobUrl (insertion order = LRU)
  const inFlightBlobs = new Map(); // remoteUrl -> Promise<string | null>
  const blobQueue = [];
  let activeBlobs = 0;

  function getCachedBlobUrl(remoteUrl) {
    if (!blobUrlCache.has(remoteUrl)) return null;
    const val = blobUrlCache.get(remoteUrl);
    // Refresh LRU order
    blobUrlCache.delete(remoteUrl);
    blobUrlCache.set(remoteUrl, val);
    return val;
  }

  function putCachedBlobUrl(remoteUrl, blobUrl) {
    if (blobUrlCache.has(remoteUrl)) {
      blobUrlCache.delete(remoteUrl);
    }
    blobUrlCache.set(remoteUrl, blobUrl);
    while (blobUrlCache.size > MAX_BLOB_CACHE) {
      const oldestKey = blobUrlCache.keys().next().value;
      const oldestUrl = blobUrlCache.get(oldestKey);
      blobUrlCache.delete(oldestKey);
      try {
        (pageWin.URL || URL).revokeObjectURL(oldestUrl);
      } catch (_) {
        // ignore
      }
    }
  }

  function clearBlobCache() {
    for (const url of blobUrlCache.values()) {
      try {
        (pageWin.URL || URL).revokeObjectURL(url);
      } catch (_) {
        // ignore
      }
    }
    blobUrlCache.clear();
  }

  function gmFetchBlob(url) {
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        responseType: 'blob',
        anonymous: true,
        timeout: 20000,
        onload(res) {
          if (res.status === 200 && res.response && res.response.size > 0) {
            try {
              const blobUrl = (pageWin.URL || URL).createObjectURL(res.response);
              resolve(blobUrl);
              return;
            } catch (_) {
              // ignore
            }
          }
          resolve(null);
        },
        onerror() {
          resolve(null);
        },
        ontimeout() {
          resolve(null);
        },
      });
    });
  }

  function drainBlobQueue() {
    while (activeBlobs < MAX_CONCURRENT_BLOB && blobQueue.length > 0) {
      const job = blobQueue.shift();
      activeBlobs += 1;
      gmFetchBlob(job.url)
        .then((blobUrl) => {
          if (blobUrl) putCachedBlobUrl(job.url, blobUrl);
          job.resolve(blobUrl);
        })
        .catch(() => job.resolve(null))
        .finally(() => {
          activeBlobs -= 1;
          drainBlobQueue();
        });
    }
  }

  function fetchImageAsBlobUrl(remoteUrl, highPriority = false) {
    const cached = getCachedBlobUrl(remoteUrl);
    if (cached) return Promise.resolve(cached);

    if (inFlightBlobs.has(remoteUrl)) {
      return inFlightBlobs.get(remoteUrl);
    }

    const promise = new Promise((resolve) => {
      const job = { url: remoteUrl, resolve };
      if (highPriority) {
        blobQueue.unshift(job);
      } else {
        blobQueue.push(job);
      }
      drainBlobQueue();
    }).finally(() => {
      inFlightBlobs.delete(remoteUrl);
    });

    inFlightBlobs.set(remoteUrl, promise);
    return promise;
  }

  // =========================================================================
  // 6. Paced JSON API Client (GM_xmlhttpRequest) with 429 Auto-Retry
  // =========================================================================
  function gmGetJsonRaw(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        headers: { Accept: 'application/json' },
        timeout: 20000,
        onload(res) {
          let json = null;
          try {
            json = res.responseText ? JSON.parse(res.responseText) : null;
          } catch (_) {
            json = null;
          }
          resolve({
            status: res.status,
            headers: res.responseHeaders || '',
            data: json,
          });
        },
        onerror(err) {
          reject(err || new Error('Network error'));
        },
        ontimeout() {
          reject(new Error('Request timeout'));
        },
      });
    });
  }

  function parseRetryAfterMs(rawHeaders) {
    if (!rawHeaders) return 0;
    const m = rawHeaders.match(/^retry-after:\s*(\d+)/im);
    if (!m) return 0;
    const sec = parseInt(m[1], 10);
    return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
  }

  let tokens = BURST_TOKENS;
  let lastRefill = Date.now();
  let activeApi = 0;
  let globalBackoffUntil = 0;
  let consecutive429 = 0;
  let apiTimer = null;
  const apiQueue = [];

  function refillTokens() {
    const now = Date.now();
    const elapsedSec = (now - lastRefill) / 1000;
    if (elapsedSec > 0) {
      tokens = Math.min(BURST_TOKENS, tokens + elapsedSec * REFILL_PER_SEC);
      lastRefill = now;
    }
  }

  function scheduleApiDrain(delayMs) {
    if (apiTimer) return;
    apiTimer = setTimeout(() => {
      apiTimer = null;
      drainApiQueue();
    }, Math.max(50, delayMs));
  }

  function drainApiQueue() {
    updateUIStats();
    if (apiQueue.length === 0) return;

    const now = Date.now();
    if (now < globalBackoffUntil) {
      scheduleApiDrain(globalBackoffUntil - now);
      return;
    }

    refillTokens();

    while (activeApi < MAX_CONCURRENT_API && tokens >= 1 && apiQueue.length > 0) {
      let bestIdx = 0;
      for (let i = 1; i < apiQueue.length; i++) {
        if (apiQueue[i].priority > apiQueue[bestIdx].priority) bestIdx = i;
      }
      const job = apiQueue.splice(bestIdx, 1)[0];
      tokens -= 1;
      activeApi += 1;
      updateUIStats();

      gmGetJsonRaw(job.url)
        .then((res) => {
          if (res.status === 429 || res.status === 503) {
            consecutive429 += 1;
            const waitMs =
              parseRetryAfterMs(res.headers) ||
              Math.min(25000, 2500 * Math.pow(2, Math.min(consecutive429 - 1, 3)));
            globalBackoffUntil = Date.now() + waitMs;
            if (job.retries < 4) {
              job.retries += 1;
              apiQueue.push(job);
              scheduleApiDrain(waitMs);
              return;
            }
          } else if (res.status >= 200 && res.status < 500) {
            consecutive429 = 0;
          }
          job.resolve(res);
        })
        .catch(() => {
          if (job.retries < 2) {
            job.retries += 1;
            apiQueue.push(job);
            scheduleApiDrain(1500);
            return;
          }
          job.resolve({ status: 0, headers: '', data: null });
        })
        .finally(() => {
          activeApi -= 1;
          updateUIStats();
          drainApiQueue();
        });
    }

    if (apiQueue.length > 0 && activeApi < MAX_CONCURRENT_API) {
      const waitMs = Math.ceil(((1 - tokens) / REFILL_PER_SEC) * 1000);
      scheduleApiDrain(waitMs);
    }
  }

  function pacedGetJson(url, priority = 50) {
    return new Promise((resolve) => {
      apiQueue.push({ url, priority, retries: 0, resolve });
      drainApiQueue();
    });
  }

  // =========================================================================
  // 7. MTGCH Parsing & Multi-Mode Batch Resolution (id / set+cn / name)
  // =========================================================================
  function pickUris(obj) {
    if (!obj || typeof obj !== 'object') return null;
    const small = obj.small || obj.normal || obj.large || null;
    const normal = obj.normal || obj.large || obj.small || null;
    const large = obj.large || obj.normal || obj.small || null;
    const art_crop = obj.art_crop || null;
    if (!small && !normal && !large && !art_crop) return null;
    return { small, normal, large, art_crop };
  }

  function isZhsUrl(url) {
    return typeof url === 'string' && url.includes('/zhs/');
  }

  function isMtgchMirrorUrl(url) {
    return typeof url === 'string' && url.includes('images.mtgch.com/');
  }

  function pickMirrorUris(obj, fallbackSingleUrl, artCropUrl) {
    const picked = pickUris(obj);
    if (picked && isMtgchMirrorUrl(picked.normal || picked.large || picked.small || picked.art_crop)) {
      if (!picked.art_crop && isMtgchMirrorUrl(artCropUrl)) picked.art_crop = artCropUrl;
      return picked;
    }
    if (isMtgchMirrorUrl(fallbackSingleUrl)) {
      return {
        small: fallbackSingleUrl,
        normal: fallbackSingleUrl,
        large: fallbackSingleUrl,
        art_crop: isMtgchMirrorUrl(artCropUrl) ? artCropUrl : null,
      };
    }
    return null;
  }

  function extractFaceText(face) {
    if (!face || typeof face !== 'object') return null;
    const name = (face.name_atomic || face.name_zhs || '').trim();
    const nameEn = (face.name || '').trim();
    const typeLine = (face.type_line_atomic || face.type_line_zhs || '').trim();
    const typeLineEn = (face.type_line_en || '').trim();
    const oracleHtml = (face.oracle_text_atomic_html || face.oracle_text_zhs_html || '').trim();
    if (!name && !typeLine && !oracleHtml) return null;
    return { name, nameEn, typeLine, typeLineEn, oracleHtml };
  }

  function extractFaceUrisFromResultItem(item) {
    if (!item || typeof item !== 'object') {
      return { front: null, back: null, sfFront: null, sfBack: null, face0Text: null, face1Text: null };
    }

    let front = pickUris(item.zhs_image_uris);
    if (!front && isZhsUrl(item.zhs_image_url)) {
      front = { small: item.zhs_image_url, normal: item.zhs_image_url, large: item.zhs_image_url, art_crop: null };
    }
    const sfFront = pickMirrorUris(item.image_uris, item.image_url, item.art_crop);
    const face0Text = extractFaceText(item);

    let back = null;
    let sfBack = null;
    let face1Text = null;
    if (Array.isArray(item.other_faces) && item.other_faces.length > 0) {
      const f1 = item.other_faces[0];
      if (f1) {
        back = pickUris(f1.zhs_image_uris);
        if (!back && isZhsUrl(f1.zhs_image_url)) {
          back = { small: f1.zhs_image_url, normal: f1.zhs_image_url, large: f1.zhs_image_url, art_crop: null };
        }
        sfBack = pickMirrorUris(f1.image_uris, f1.image_url, f1.art_crop);
        face1Text = extractFaceText(f1);
      }
    }

    return { front, back, sfFront, sfBack, face0Text, face1Text };
  }

  function findZhsInVersions(versions, isDfc) {
    let fallbackFront = null;
    let fallbackBack = null;
    if (!Array.isArray(versions)) return { fallbackFront, fallbackBack };

    for (const v of versions) {
      if (!v || !v.has_zhs_image) continue;
      if (!fallbackFront && v.image_uris) {
        const c = v.image_uris.normal || v.image_uris.large || v.image_uris.small;
        if (isZhsUrl(c)) fallbackFront = pickUris(v.image_uris);
      }
      if (isDfc && !fallbackBack && v.back_image_uris) {
        const c = v.back_image_uris.normal || v.back_image_uris.large || v.back_image_uris.small;
        if (isZhsUrl(c)) fallbackBack = pickUris(v.back_image_uris);
      }
      if (fallbackFront && (!isDfc || fallbackBack)) break;
    }

    return { fallbackFront, fallbackBack };
  }

  function escapeQueryName(name) {
    return name.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  function escapeQueryToken(tok) {
    if (/^[a-z0-9_-]+$/i.test(tok)) return tok;
    return `"${escapeQueryName(tok)}"`;
  }

  // Score how accurately an MTGCH result item matches a requested English card name.
  // Prevents "Lightning Bolt" from matching "Emeritus of Conflict // Lightning Bolt" or Art Series cards.
  function matchNameScore(item, targetNameLower) {
    if (!item || typeof item.name !== 'string') return 0;
    const f0 = item.name.trim().toLowerCase();
    const f1 =
      Array.isArray(item.other_faces) && item.other_faces[0] && typeof item.other_faces[0].name === 'string'
        ? item.other_faces[0].name.trim().toLowerCase()
        : '';
    const full = f1 ? `${f0} // ${f1}` : f0;
    const hasZhs = Boolean(item.zhs_image_uris || isZhsUrl(item.zhs_image_url));
    const zhsBonus = hasZhs ? 5 : 0;
    const isLikelyArtSeries = f1 && f0 === f1 && !hasZhs;
    const artPenalty = isLikelyArtSeries ? -50 : 0;

    if (full === targetNameLower) return 100 + zhsBonus + artPenalty;
    if (f0 === targetNameLower && !f1) return 95 + zhsBonus + artPenalty;
    if (f0 === targetNameLower) return 80 + zhsBonus + artPenalty;
    if (f1 === targetNameLower) return 60 + zhsBonus + artPenalty;
    return 0;
  }

  function didMatchBackFaceOnly(item, targetNameLower) {
    if (!item || typeof item.name !== 'string') return false;
    const f0 = item.name.trim().toLowerCase();
    const f1 =
      Array.isArray(item.other_faces) && item.other_faces[0] && typeof item.other_faces[0].name === 'string'
        ? item.other_faces[0].name.trim().toLowerCase()
        : '';
    return Boolean(f1 && f1 === targetNameLower && f0 !== targetNameLower);
  }

  function findBestItemForName(items, targetNameLower) {
    let best = null;
    let bestScore = 0;
    for (const item of items) {
      const score = matchNameScore(item, targetNameLower);
      if (score > bestScore) {
        bestScore = score;
        best = item;
      }
    }
    return best;
  }

  function buildRecordFromSingleCardView1(key, data) {
    const isDfc = Boolean(data.is_dfc) || (Array.isArray(data.faces) && data.faces.length > 1);
    const f0 = Array.isArray(data.faces) ? data.faces[0] : null;
    const f1 = Array.isArray(data.faces) ? data.faces[1] : null;
    const exactFront = f0 ? pickUris(f0.zhs_image_uris) : null;
    const exactBack = f1 ? pickUris(f1.zhs_image_uris) : null;
    const sfFront = f0 ? pickMirrorUris(f0.image_uris, null, f0.image_uris?.art_crop) : null;
    const sfBack = f1 ? pickMirrorUris(f1.image_uris, null, f1.image_uris?.art_crop) : null;
    const face0Text = extractFaceText(f0);
    const face1Text = extractFaceText(f1);
    const { fallbackFront, fallbackBack } = findZhsInVersions(data.versions, isDfc);
    const hasAny = Boolean(
      exactFront || exactBack || fallbackFront || fallbackBack || sfFront || sfBack || face0Text || face1Text
    );
    return {
      key,
      status: hasAny ? 'ok' : 'none',
      exactFront,
      exactBack,
      fallbackFront,
      fallbackBack,
      sfFront,
      sfBack,
      face0Text,
      face1Text,
      cardName: data.primary_name || face0Text?.name || f0?.name || '',
      updatedAt: Date.now(),
    };
  }

  async function fetchSingleCardFallback(meta, priority) {
    let url = null;
    if (meta.kind === 'id' && UUID_RE.test(meta.id)) {
      url = `${API_BASE}/card?scryfall_id=${encodeURIComponent(meta.id)}&view=1`;
    } else if (meta.kind === 'sc' && meta.set && meta.cn) {
      url = `${API_BASE}/card?set=${encodeURIComponent(meta.set)}&collector_number=${encodeURIComponent(meta.cn)}&view=1`;
    }

    if (url) {
      const res = await pacedGetJson(url, priority);
      if (res.status === 200 && res.data && typeof res.data === 'object') {
        const rec = buildRecordFromSingleCardView1(meta.key, res.data);
        if (
          !rec.exactFront &&
          !rec.fallbackFront &&
          res.data.oracle_id &&
          res.data.versions_total > (res.data.versions?.length || 0)
        ) {
          const vRes = await pacedGetJson(
            `${API_BASE}/versions?oracle_id=${encodeURIComponent(res.data.oracle_id)}`,
            priority
          );
          if (vRes.status === 200 && Array.isArray(vRes.data)) {
            const isDfc = Boolean(res.data.is_dfc) || (Array.isArray(res.data.faces) && res.data.faces.length > 1);
            const extra = findZhsInVersions(vRes.data, isDfc);
            if (!rec.fallbackFront && extra.fallbackFront) rec.fallbackFront = extra.fallbackFront;
            if (!rec.fallbackBack && extra.fallbackBack) rec.fallbackBack = extra.fallbackBack;
            if (rec.fallbackFront || rec.fallbackBack) rec.status = 'ok';
          }
        }
        return rec;
      }

      // If set+cn 404'd on MTGCH (e.g., unusual promo) and we have the card name, fall back to name lookup!
      if ((res.status === 404 || res.status === 422) && meta.name) {
        const nameRes = await pacedGetJson(
          `${API_BASE}/result?q=${encodeURIComponent(`!"${escapeQueryName(meta.name)}"`)}&include_extras=true&unique=oracle_id&prefer=default,chinese&view=1&page_size=20`,
          priority
        );
        if (nameRes.status === 200 && nameRes.data && Array.isArray(nameRes.data.items)) {
          const item = findBestItemForName(nameRes.data.items, meta.name.toLowerCase());
          if (item) {
            const { front, back, sfFront, sfBack, face0Text, face1Text } = extractFaceUrisFromResultItem(item);
            const hasAny = Boolean(front || back || sfFront || sfBack || face0Text || face1Text);
            return {
              key: meta.key,
              status: hasAny ? 'ok' : 'none',
              exactFront: null,
              exactBack: null,
              fallbackFront: front,
              fallbackBack: back,
              sfFront,
              sfBack,
              face0Text,
              face1Text,
              cardName: face0Text?.name || item.name || meta.name,
              updatedAt: Date.now(),
            };
          }
        }
      }

      if (res.status === 404 || res.status === 422) {
        return {
          key: meta.key,
          status: 'not_found',
          exactFront: null,
          exactBack: null,
          fallbackFront: null,
          fallbackBack: null,
          sfFront: null,
          sfBack: null,
          cardName: meta.name || '',
          updatedAt: Date.now(),
        };
      }

      cooldownUntil.set(meta.key, Date.now() + 15000);
      return null;
    }

    // Name fallback (with include_extras=true for tokens/emblems/special cards)
    if (meta.name) {
      const res = await pacedGetJson(
        `${API_BASE}/result?q=${encodeURIComponent(`!"${escapeQueryName(meta.name)}"`)}&include_extras=true&unique=oracle_id&prefer=default,chinese&view=1&page_size=20`,
        priority
      );
      if (res.status === 200 && res.data && Array.isArray(res.data.items)) {
        const item = findBestItemForName(res.data.items, meta.name.toLowerCase());
        if (item) {
          const { front, back, sfFront, sfBack, face0Text, face1Text } = extractFaceUrisFromResultItem(item);
          const hasAny = Boolean(front || back || sfFront || sfBack || face0Text || face1Text);
          return {
            key: meta.key,
            status: hasAny ? 'ok' : 'none',
            defaultSide: didMatchBackFaceOnly(item, meta.name.toLowerCase()) ? 'back' : 'front',
            exactFront: front,
            exactBack: back,
            fallbackFront: front,
            fallbackBack: back,
            sfFront,
            sfBack,
            face0Text,
            face1Text,
            cardName: face0Text?.name || item.name || meta.name,
            updatedAt: Date.now(),
          };
        }
        return {
          key: meta.key,
          status: 'not_found',
          exactFront: null,
          exactBack: null,
          fallbackFront: null,
          fallbackBack: null,
          sfFront: null,
          sfBack: null,
          cardName: meta.name,
          updatedAt: Date.now(),
        };
      }
      cooldownUntil.set(meta.key, Date.now() + 15000);
      return null;
    }

    return null;
  }

  // Batch collector & synchronous deduplication
  const inFlightKeys = new Set();
  const pendingHigh = new Set();
  const pendingLow = new Set();
  let batchDebounceTimer = null;

  function enqueueLookup(parsed, highPriority) {
    const key = parsed.key;
    keyMetaMap.set(key, parsed);
    if (isRecordFresh(memCache.get(key))) return;
    const cd = cooldownUntil.get(key);
    if (cd && Date.now() < cd) return;

    if (inFlightKeys.has(key)) {
      if (highPriority && pendingLow.has(key)) {
        pendingLow.delete(key);
        pendingHigh.add(key);
      }
      return;
    }

    inFlightKeys.add(key);
    if (highPriority) {
      pendingHigh.add(key);
    } else {
      pendingLow.add(key);
    }

    updateUIStats();

    if (pendingHigh.size + pendingLow.size >= BATCH_SIZE_ID) {
      if (batchDebounceTimer) {
        clearTimeout(batchDebounceTimer);
        batchDebounceTimer = null;
      }
      flushPendingKeys();
    } else if (!batchDebounceTimer) {
      batchDebounceTimer = setTimeout(() => {
        batchDebounceTimer = null;
        flushPendingKeys();
      }, BATCH_DEBOUNCE_MS);
    }
  }

  async function flushPendingKeys() {
    if (pendingHigh.size === 0 && pendingLow.size === 0) return;

    const highList = Array.from(pendingHigh);
    const lowList = Array.from(pendingLow);
    pendingHigh.clear();
    pendingLow.clear();

    const ordered = [...highList, ...lowList];
    const highSet = new Set(highList);

    const storedMap = await dbGetMany(ordered);
    const groups = {
      idHigh: [],
      idLow: [],
      scHigh: [],
      scLow: [],
      nmHigh: [],
      nmLow: [],
    };

    for (const key of ordered) {
      const rec = storedMap.get(key);
      if (isRecordFresh(rec)) {
        memCache.set(key, rec);
        inFlightKeys.delete(key);
        applyRecordToMatchingImages(key, rec);
        continue;
      }

      const meta = keyMetaMap.get(key);
      if (!meta) {
        inFlightKeys.delete(key);
        releasePendingImagesToOriginal(key);
        continue;
      }

      const isHi = highSet.has(key);
      if (meta.kind === 'id') (isHi ? groups.idHigh : groups.idLow).push(meta);
      else if (meta.kind === 'sc') (isHi ? groups.scHigh : groups.scLow).push(meta);
      else (isHi ? groups.nmHigh : groups.nmLow).push(meta);
    }

    updateUIStats();

    const dispatch = (list, size, fn, priority) => {
      for (let i = 0; i < list.length; i += size) {
        fn(list.slice(i, i + size), priority);
      }
    };

    dispatch(groups.idHigh, BATCH_SIZE_ID, fetchExactBatch, 90);
    dispatch(groups.scHigh, BATCH_SIZE_SC, fetchExactBatch, 90);
    dispatch(groups.nmHigh, BATCH_SIZE_NAME, fetchNameBatch, 90);
    dispatch(groups.idLow, BATCH_SIZE_ID, fetchExactBatch, 50);
    dispatch(groups.scLow, BATCH_SIZE_SC, fetchExactBatch, 50);
    dispatch(groups.nmLow, BATCH_SIZE_NAME, fetchNameBatch, 50);
  }

  // Batch lookup for exact printings (`id:` or `sc:`) + oracle_id Chinese fallback
  async function fetchExactBatch(metas, priority) {
    if (!metas.length) return;
    const recordsToSave = [];

    try {
      const kind = metas[0].kind;
      const q =
        kind === 'id'
          ? metas.map((m) => `scryfall_id:${m.id}`).join(' OR ')
          : metas.map((m) => `(set:${escapeQueryToken(m.set)} cn:${escapeQueryToken(m.cn)})`).join(' OR ');
      const url = `${API_BASE}/result?q=${encodeURIComponent(q)}&include_extras=true&unique=id&view=1&page_size=50`;
      const res = await pacedGetJson(url, priority);

      if (res.status !== 200 || !res.data || !Array.isArray(res.data.items)) {
        for (const m of metas) {
          const rec = await fetchSingleCardFallback(m, priority);
          if (rec) {
            memCache.set(m.key, rec);
            recordsToSave.push(rec);
            applyRecordToMatchingImages(m.key, rec);
          } else {
            releasePendingImagesToOriginal(m.key);
          }
          inFlightKeys.delete(m.key);
        }
        await dbPutMany(recordsToSave);
        updateUIStats();
        return;
      }

      const byKey = new Map();
      for (const item of res.data.items) {
        if (!item) continue;
        if (kind === 'id' && typeof item.id === 'string') {
          byKey.set(`id:${item.id.toLowerCase()}`, item);
        } else if (kind === 'sc' && typeof item.set === 'string' && item.collector_number != null) {
          byKey.set(`sc:${item.set.toLowerCase()}:${String(item.collector_number).toLowerCase()}`, item);
        }
      }

      const draftByKey = new Map();
      const missingMetas = [];
      const oracleFallbackNeeded = new Map(); // oracleId -> Set<cacheKey>

      for (const m of metas) {
        const item = byKey.get(m.key);
        if (!item) {
          missingMetas.push(m);
          continue;
        }

        const isDfc = Boolean(item.is_double_faced) || (Array.isArray(item.other_faces) && item.other_faces.length > 0);
        const { front: exactFront, back: exactBack, sfFront, sfBack, face0Text, face1Text } =
          extractFaceUrisFromResultItem(item);
        const oracleId = typeof item.oracle_id === 'string' ? item.oracle_id.toLowerCase() : '';

        const draft = {
          key: m.key,
          oracleId,
          isDfc,
          exactFront,
          exactBack,
          fallbackFront: null,
          fallbackBack: null,
          sfFront,
          sfBack,
          face0Text,
          face1Text,
          cardName: face0Text?.name || item.name || m.name || '',
        };
        draftByKey.set(m.key, draft);

        if (exactFront && (!isDfc || exactBack)) {
          const rec = {
            key: m.key,
            status: 'ok',
            exactFront,
            exactBack,
            fallbackFront: null,
            fallbackBack: null,
            sfFront,
            sfBack,
            face0Text,
            face1Text,
            cardName: draft.cardName,
            updatedAt: Date.now(),
          };
          memCache.set(m.key, rec);
          recordsToSave.push(rec);
          inFlightKeys.delete(m.key);
          applyRecordToMatchingImages(m.key, rec);
          draftByKey.delete(m.key);
        } else if (oracleId && UUID_RE.test(oracleId)) {
          if (!oracleFallbackNeeded.has(oracleId)) {
            oracleFallbackNeeded.set(oracleId, new Set());
          }
          oracleFallbackNeeded.get(oracleId).add(m.key);
        }
      }

      // Single batched oracle_id Chinese fallback
      if (oracleFallbackNeeded.size > 0) {
        const oracleIds = Array.from(oracleFallbackNeeded.keys());
        const oq = oracleIds.map((oid) => `oracle_id:${oid}`).join(' OR ');
        const fallbackUrl = `${API_BASE}/result?q=${encodeURIComponent(oq)}&include_extras=true&unique=oracle_id&prefer=default,chinese&view=1&page_size=50`;
        const fRes = await pacedGetJson(fallbackUrl, priority);

        if (fRes.status === 200 && fRes.data && Array.isArray(fRes.data.items)) {
          for (const item of fRes.data.items) {
            if (!item || typeof item.oracle_id !== 'string') continue;
            const targets = oracleFallbackNeeded.get(item.oracle_id.toLowerCase());
            if (!targets) continue;
            const { front, back, face0Text, face1Text } = extractFaceUrisFromResultItem(item);
            for (const tk of targets) {
              const draft = draftByKey.get(tk);
              if (!draft) continue;
              if (!draft.fallbackFront && front) draft.fallbackFront = front;
              if (!draft.fallbackBack && back) draft.fallbackBack = back;
              if (!draft.face0Text && face0Text) draft.face0Text = face0Text;
              if (!draft.face1Text && face1Text) draft.face1Text = face1Text;
            }
          }
        }
      }

      for (const [key, draft] of draftByKey.entries()) {
        const hasAny = Boolean(
          draft.exactFront ||
            draft.exactBack ||
            draft.fallbackFront ||
            draft.fallbackBack ||
            draft.sfFront ||
            draft.sfBack ||
            draft.face0Text ||
            draft.face1Text
        );
        const rec = {
          key,
          status: hasAny ? 'ok' : 'none',
          exactFront: draft.exactFront,
          exactBack: draft.exactBack,
          fallbackFront: draft.fallbackFront,
          fallbackBack: draft.fallbackBack,
          sfFront: draft.sfFront,
          sfBack: draft.sfBack,
          face0Text: draft.face0Text,
          face1Text: draft.face1Text,
          cardName: draft.cardName,
          updatedAt: Date.now(),
        };
        memCache.set(key, rec);
        recordsToSave.push(rec);
        inFlightKeys.delete(key);
        applyRecordToMatchingImages(key, rec);
      }

      for (const m of missingMetas) {
        const rec = await fetchSingleCardFallback(m, priority);
        if (rec) {
          memCache.set(m.key, rec);
          recordsToSave.push(rec);
          applyRecordToMatchingImages(m.key, rec);
        } else {
          releasePendingImagesToOriginal(m.key);
        }
        inFlightKeys.delete(m.key);
      }

      await dbPutMany(recordsToSave);
    } catch (err) {
      console.warn('[Endstep MTGCH] Exact batch error:', err);
      for (const m of metas) {
        if (inFlightKeys.has(m.key)) {
          cooldownUntil.set(m.key, Date.now() + 10000);
          inFlightKeys.delete(m.key);
        }
        releasePendingImagesToOriginal(m.key);
      }
    } finally {
      updateUIStats();
    }
  }

  // Batch lookup by exact English card name (default Endstep /api/cards/image?name=...)
  async function fetchNameBatch(metas, priority) {
    if (!metas.length) return;
    const recordsToSave = [];

    try {
      // Omit include_extras on primary name query to avoid Art Series noise; fall back per-card with include_extras=true for tokens/emblems!
      const q = metas.map((m) => `!"${escapeQueryName(m.name)}"`).join(' OR ');
      const url = `${API_BASE}/result?q=${encodeURIComponent(q)}&unique=oracle_id&prefer=default,chinese&view=1&page_size=50`;
      const res = await pacedGetJson(url, priority);

      if (res.status !== 200 || !res.data || !Array.isArray(res.data.items)) {
        for (const m of metas) {
          const rec = await fetchSingleCardFallback(m, priority);
          if (rec) {
            memCache.set(m.key, rec);
            recordsToSave.push(rec);
            applyRecordToMatchingImages(m.key, rec);
          } else {
            releasePendingImagesToOriginal(m.key);
          }
          inFlightKeys.delete(m.key);
        }
        await dbPutMany(recordsToSave);
        updateUIStats();
        return;
      }

      const items = res.data.items;
      const missingMetas = [];

      for (const m of metas) {
        const item = findBestItemForName(items, m.name.toLowerCase());
        if (!item) {
          missingMetas.push(m);
          continue;
        }

        const { front, back, sfFront, sfBack, face0Text, face1Text } = extractFaceUrisFromResultItem(item);
        const hasAny = Boolean(front || back || sfFront || sfBack || face0Text || face1Text);
        const rec = {
          key: m.key,
          status: hasAny ? 'ok' : 'none',
          defaultSide: didMatchBackFaceOnly(item, m.name.toLowerCase()) ? 'back' : 'front',
          exactFront: front,
          exactBack: back,
          fallbackFront: front,
          fallbackBack: back,
          sfFront,
          sfBack,
          face0Text,
          face1Text,
          cardName: face0Text?.name || item.name || m.name,
          updatedAt: Date.now(),
        };
        memCache.set(m.key, rec);
        recordsToSave.push(rec);
        inFlightKeys.delete(m.key);
        applyRecordToMatchingImages(m.key, rec);
      }

      // Retry missing names (e.g., Tokens, Emblems, special cards) with include_extras=true
      for (const m of missingMetas) {
        const rec = await fetchSingleCardFallback(m, priority);
        if (rec) {
          memCache.set(m.key, rec);
          recordsToSave.push(rec);
          applyRecordToMatchingImages(m.key, rec);
        } else {
          releasePendingImagesToOriginal(m.key);
        }
        inFlightKeys.delete(m.key);
      }

      await dbPutMany(recordsToSave);
    } catch (err) {
      console.warn('[Endstep MTGCH] Name batch error:', err);
      for (const m of metas) {
        if (inFlightKeys.has(m.key)) {
          cooldownUntil.set(m.key, Date.now() + 10000);
          inFlightKeys.delete(m.key);
        }
        releasePendingImagesToOriginal(m.key);
      }
    } finally {
      updateUIStats();
    }
  }

  // =========================================================================
  // 8. Image Resolution, Blob Application & Peek Handling
  // =========================================================================
  let isAltPeeking = false;
  let replacedOnPage = 0;
  let totalCardsOnPage = 0;

  function pickSizeFromUris(uris, origSize) {
    if (!uris) return null;
    if (origSize === 'art_crop') {
      return uris.art_crop || null;
    }
    if (settings.quality === 'large') {
      return uris.large || uris.normal || uris.small;
    }
    if (origSize === 'small') return uris.small || uris.normal || uris.large;
    if (origSize === 'large' || origSize === 'png' || origSize === 'border_crop') {
      return uris.large || uris.normal || uris.small;
    }
    return uris.normal || uris.large || uris.small;
  }

  function selectTargetRemoteUrl(rec, side, origSize) {
    if (!rec || rec.status !== 'ok') return null;

    const effectiveSide = side === 'back' || rec.defaultSide === 'back' ? 'back' : 'front';
    const sfUris = effectiveSide === 'back' ? rec.sfBack || (rec.defaultSide === 'back' ? rec.sfFront : null) : rec.sfFront;

    // Deck Builder List view uses art_crop thumbnails: MTGCH /zhs/ has no art_crop, so mirror via /sf/art_crop/ when mirrorFallback is ON
    if (origSize === 'art_crop') {
      if (settings.mirrorFallback && sfUris && sfUris.art_crop) {
        return sfUris.art_crop;
      }
      return null;
    }

    // If disabled or Alt-peeking English: use MTGCH /sf/ English mirror when mirrorFallback is ON
    if (!settings.enabled || isAltPeeking) {
      if (settings.mirrorFallback && sfUris) {
        return pickSizeFromUris(sfUris, origSize);
      }
      return null;
    }

    const exactUris =
      effectiveSide === 'back' ? rec.exactBack || (rec.defaultSide === 'back' ? rec.exactFront : null) : rec.exactFront;
    const fallbackUris =
      effectiveSide === 'back' ? rec.fallbackBack || (rec.defaultSide === 'back' ? rec.fallbackFront : null) : rec.fallbackFront;
    const zhsUris = exactUris || (settings.allowFallback ? fallbackUris : null);

    if (zhsUris) {
      return pickSizeFromUris(zhsUris, origSize);
    }

    if (settings.mirrorFallback && sfUris) {
      return pickSizeFromUris(sfUris, origSize);
    }

    return null;
  }

  function isHighPriorityImg(img) {
    if (!img.isConnected) return true;
    const orig = img.dataset.mtgchOrigSrc || '';
    if (orig.includes('version=large')) return true;
    const rect = img.getBoundingClientRect();
    return rect.width > 0 && rect.top < window.innerHeight + 300 && rect.bottom > -300;
  }

  function applyBlobUrlToImg(img, blobUrl, remoteUrl) {
    img.dataset.mtgchAppliedBlob = blobUrl;
    img.dataset.mtgchAppliedRemote = remoteUrl;
    if (getRawImgSrc(img) !== blobUrl) {
      setRawImgSrc(img, blobUrl);
    }
  }

  function loadBlobAndApply(img, remoteUrl, expectedKey) {
    const expectedSide = img.dataset.mtgchSide || 'front';
    const expectedSize = img.dataset.mtgchSize || 'normal';
    const highPrio = isHighPriorityImg(img);

    fetchImageAsBlobUrl(remoteUrl, highPrio).then((blobUrl) => {
      if (img.dataset.mtgchKey !== expectedKey) return;
      if (img.dataset.mtgchSide !== expectedSide || img.dataset.mtgchSize !== expectedSize) return;

      // Re-verify the user didn't toggle settings/peek while downloading
      const rec = memCache.get(expectedKey);
      const latestRemote = rec ? selectTargetRemoteUrl(rec, expectedSide, expectedSize) : null;
      if (latestRemote !== remoteUrl) {
        if (latestRemote) {
          loadBlobAndApply(img, latestRemote, expectedKey);
        } else {
          const orig = img.dataset.mtgchOrigSrc;
          if (orig && getRawImgSrc(img) !== orig) setRawImgSrc(img, orig);
        }
        return;
      }

      if (blobUrl) {
        applyBlobUrlToImg(img, blobUrl, remoteUrl);
        recountReplaced();
        return;
      }

      // Download failed: if /zhs/ failed, try /sf/ mirror before falling back to original URL
      img.dataset.mtgchFailedRemote = remoteUrl;
      if (remoteUrl.includes('/zhs/') && settings.mirrorFallback && rec) {
        const sfUris = expectedSide === 'back' ? rec.sfBack : rec.sfFront;
        const sfUrl = pickSizeFromUris(sfUris, expectedSize);
        if (sfUrl && sfUrl !== remoteUrl) {
          loadBlobAndApply(img, sfUrl, expectedKey);
          return;
        }
      }

      const orig = img.dataset.mtgchOrigSrc;
      delete img.dataset.mtgchAppliedBlob;
      delete img.dataset.mtgchAppliedRemote;
      if (orig && getRawImgSrc(img) !== orig) {
        setRawImgSrc(img, orig);
      }
      recountReplaced();
    });
  }

  function applyRecordToImg(img, rec, expectedKey) {
    if (!img) return;
    if (expectedKey && img.dataset.mtgchKey !== expectedKey) return;
    const origSrc = img.dataset.mtgchOrigSrc;
    if (!origSrc) return;

    const side = img.dataset.mtgchSide || 'front';
    const origSize = img.dataset.mtgchSize || 'normal';
    const remoteUrl = selectTargetRemoteUrl(rec, side, origSize);

    if (!remoteUrl || img.dataset.mtgchFailedRemote === remoteUrl) {
      delete img.dataset.mtgchAppliedBlob;
      delete img.dataset.mtgchAppliedRemote;
      if (getRawImgSrc(img) !== origSrc) {
        setRawImgSrc(img, origSrc);
      }
      return;
    }

    if (img.dataset.mtgchAppliedRemote === remoteUrl && img.dataset.mtgchAppliedBlob && getRawImgSrc(img) === img.dataset.mtgchAppliedBlob) {
      return;
    }

    const cachedBlob = getCachedBlobUrl(remoteUrl);
    if (cachedBlob) {
      applyBlobUrlToImg(img, cachedBlob, remoteUrl);
      return;
    }

    loadBlobAndApply(img, remoteUrl, img.dataset.mtgchKey);
  }

  function applyRecordToMatchingImages(key, rec) {
    indexCardNamesFromRecord(key, rec);
    const pendingSet = pendingImgsByKey.get(key);
    if (pendingSet) {
      pendingImgsByKey.delete(key);
      for (const img of pendingSet) {
        applyRecordToImg(img, rec, key);
      }
    }

    if (document.body) {
      const imgs = document.querySelectorAll('img[data-mtgch-key]');
      for (const img of imgs) {
        if (img.dataset.mtgchKey === key) {
          applyRecordToImg(img, rec, key);
        }
      }
      if (settings.translateUI) {
        scanAllCardDetailDialogs();
        scanAllGameLogs();
        scanInGameCardNameTriggers();
        scanStackAbilityBodies();
      }
    }
    recountReplaced();
  }

  function processImg(img) {
    if (!img || img.tagName !== 'IMG') return;

    const currentSrc = getRawImgSrc(img);
    const appliedBlob = img.dataset.mtgchAppliedBlob || '';
    const storedOrigSrc = img.dataset.mtgchOrigSrc || '';

    if (appliedBlob && currentSrc === appliedBlob) {
      if (!shouldInterceptNetwork()) {
        if (storedOrigSrc) setRawImgSrc(img, storedOrigSrc);
        delete img.dataset.mtgchAppliedBlob;
        delete img.dataset.mtgchAppliedRemote;
      }
      return;
    }

    // Deferred img waiting for batch/blob
    if (!currentSrc && storedOrigSrc && img.dataset.mtgchKey) {
      const key = img.dataset.mtgchKey;
      const mem = memCache.get(key);
      if (isRecordFresh(mem)) {
        applyRecordToImg(img, mem, key);
      } else {
        const meta = keyMetaMap.get(key) || parseCardImageUrl(storedOrigSrc);
        if (meta) {
          trackPendingImg(key, img);
          enqueueLookup(meta, isHighPriorityImg(img));
        }
      }
      return;
    }

    const parsed = parseCardImageUrl(currentSrc);
    if (!parsed) {
      if (storedOrigSrc && currentSrc && currentSrc !== storedOrigSrc && currentSrc !== appliedBlob) {
        clearTrackingDataset(img);
      }
      return;
    }

    keyMetaMap.set(parsed.key, parsed);

    if (storedOrigSrc !== currentSrc) {
      img.dataset.mtgchOrigSrc = currentSrc;
      img.dataset.mtgchKey = parsed.key;
      img.dataset.mtgchSide = parsed.side;
      img.dataset.mtgchSize = parsed.size;
      delete img.dataset.mtgchAppliedBlob;
      delete img.dataset.mtgchAppliedRemote;
      delete img.dataset.mtgchFailedRemote;
    }

    if (!shouldInterceptNetwork()) return;

    const mem = memCache.get(parsed.key);
    if (isRecordFresh(mem)) {
      applyRecordToImg(img, mem, parsed.key);
      return;
    }

    trackPendingImg(parsed.key, img);
    enqueueLookup(parsed, isHighPriorityImg(img));
  }

  function scanAllImages() {
    if (!document.body) return;
    const imgs = document.querySelectorAll('img');
    for (const img of imgs) {
      processImg(img);
    }
    recountReplaced();
  }

  function reapplyAllTrackedImages() {
    if (!document.body) return;
    const imgs = document.querySelectorAll('img[data-mtgch-orig-src]');
    for (const img of imgs) {
      const orig = img.dataset.mtgchOrigSrc;
      const key = img.dataset.mtgchKey;
      if (!orig || !key) continue;

      if (!shouldInterceptNetwork()) {
        delete img.dataset.mtgchAppliedBlob;
        delete img.dataset.mtgchAppliedRemote;
        if (getRawImgSrc(img) !== orig) setRawImgSrc(img, orig);
        continue;
      }

      const mem = memCache.get(key);
      if (isRecordFresh(mem)) {
        applyRecordToImg(img, mem, key);
      } else {
        const meta = keyMetaMap.get(key) || parseCardImageUrl(orig);
        if (meta) {
          trackPendingImg(key, img);
          enqueueLookup(meta, isHighPriorityImg(img));
        }
      }
    }
    recountReplaced();
  }

  let recountTimer = null;
  function recountReplaced() {
    if (!document.body || recountTimer) return;
    recountTimer = setTimeout(() => {
      recountTimer = null;
      const tracked = document.querySelectorAll('img[data-mtgch-orig-src]');
      let replaced = 0;
      for (const img of tracked) {
        const applied = img.dataset.mtgchAppliedBlob;
        if (applied && getRawImgSrc(img) === applied) {
          replaced += 1;
        }
      }
      totalCardsOnPage = tracked.length;
      replacedOnPage = replaced;
      updateUIStats();
    }, 120);
  }

  // =========================================================================
  // 9. Simplified Chinese UI Localization Engine (React-safe in-place Text)
  // =========================================================================
  const UI_EXCLUDE_SELECTOR = [
    '#endstep-mtgch-ui-host',
    '[translate="no"]',
    '[contenteditable="true"]',
    'code',
    'pre',
    'textarea',
    'script',
    'style',
    'noscript',
    'svg',
    '[data-testid="chat-input"]',
    '[data-testid="card-detail-mana"]',
    '[data-testid="card-detail-oracle"]',
    '.es-pname',
    '.es-play-host',
    '.es-hs-who',
    '.es-lb-who',
    '.wr-player-nameplate',
    '.es-tbl-name',
    '.es-play-tname',
    '.es-lib-name',
    '.es-tbl-deck-n',
    '.es-ed-name',
    '.es-hs-c-deck',
    '.es-mg-dn',
    '.es-mg-dnl',
    '.es-dl-name',
    '.es-dl-namebtn',
    '.es-dl-type',
    '.es-dl-cost',
    '.gl-card-name',
    '.gl-card-name-static',
    '.gl-line',
    '.gl-turn',
    '.gl-phase',
    '.gl-detail',
    '.es-ct-o',
    '.es-ct-tl',
    '.es-cs-tl',
    '.es-cs-h1',
    '.es-ct-fh',
    '.mtgch-zh-oracle',
    '.mtgch-zh-ability-ref',
    '#endstep-mtgch-zh-search-popup',
    '[data-testid="ability-body"]',
    '.ability-body',
    '[data-testid="chat-messages"] .body-serif',
    '.es-tbl-chat .body-serif',
    '[data-testid="table-talk"] .body-serif',
  ].join(',');

  const UI_EXACT_ENTRIES = [
    // --- Global Nav, Auth, Account, Social, Report, Footer ---
    ['Endstep home', 'Endstep 主页'],
    ['Play', '对战'],
    ['Limited', '限制赛'],
    ['Decks', '套牌'],
    ['Tournaments', '赛事'],
    ['Metagame', '环境统计'],
    ['Leaderboard', '排行榜'],
    ['History', '对局记录'],
    ['Social', '社交'],
    ['Support', '赞助支持'],
    ['Support Endstep', '支持 Endstep'],
    ['Skip to main content', '跳转到正文'],
    ['Profile', '个人主页'],
    ['Settings', '设置'],
    ['Dev log', '开发日志'],
    ['Report a problem', '反馈问题'],
    ['Sound', '音效'],
    ['Sound on.', '音效已开启。'],
    ['Sound off. Levels are in Settings.', '音效已关闭，可在“设置”中调整音量。'],
    ['Sign out', '退出登录'],
    ['What is Endstep?', '什么是 Endstep？'],
    [
      'Draft a cube, build a deck, play a pod. A full rules engine runs every match, and there is nothing to install.',
      '轮抽 Cube、构筑套牌、多人对战。内置完整万智牌规则引擎，无需安装任何客户端。',
    ],
    ['Sign in', '登录'],
    ['Create an account', '注册账号'],
    ['Create account', '创建账号'],
    ['Play as a guest', '以游客身份游玩'],
    ['Continue with Discord', '使用 Discord 登录'],
    ['Sign in with Discord', '使用 Discord 登录'],
    ['Username', '用户名'],
    ['Password', '密码'],
    ['Show password', '显示密码'],
    ['Hide password', '隐藏密码'],
    ['Forgot your password?', '忘记密码？'],
    [
      'Sign in with your username. Email addresses cannot be used to sign in, and Endstep does not send password reset emails.',
      '请使用用户名登录。不支持邮箱登录，Endstep 也不会发送密码重置邮件。',
    ],
    ['Have an account?', '已有账号？'],
    ['New here?', '还没有账号？'],
    ['By continuing, you agree to the', '继续即表示你同意'],
    ['Terms of Service', '服务条款'],
    ['Privacy Policy', '隐私政策'],
    ['Security check', '安全验证'],
    ['Validating session', '正在验证会话'],
    ['Type your username.', '请输入用户名。'],
    ['A username is 3 to 32 characters.', '用户名需为 3 至 32 个字符。'],
    ['A username is at most 64 characters.', '用户名最多 64 个字符。'],
    ['The password needs 8 or more characters.', '密码至少需要 8 个字符。'],
    ['Type your password.', '请输入密码。'],
    ['Registration failed.', '注册失败。'],
    ['Login failed.', '登录失败。'],
    ['Could not start a guest session.', '无法启动游客会话。'],
    ['Account banned', '账号已封禁'],
    ['This account is banned permanently.', '此账号已被永久封禁。'],
    ['A warning from Endstep Moderation', '来自 Endstep 管理员的警告'],
    ['I understand', '我已了解'],
    ['Chats and friends', '聊天与好友'],
    ['Conversations and friends', '会话与好友'],
    ['Friends', '好友'],
    ['Friend requests', '好友请求'],
    ['Add friend', '添加好友'],
    ['Find friends', '查找好友'],
    ['Add by username', '按用户名添加'],
    ['Send request', '发送请求'],
    ['Your friend link', '你的好友邀请链接'],
    ['Copy', '复制'],
    ['Copy invite link', '复制邀请链接'],
    ['Link copied', '链接已复制'],
    ['Online now', '当前在线'],
    ['Played recently', '最近同局'],
    ['Waiting for them', '等待对方通过'],
    ['Offline', '离线'],
    ['Online', '在线'],
    ['At a table', '在房间中'],
    ['In the queue', '正在匹配'],
    ['Yesterday', '昨天'],
    ['Today', '今天'],
    ['Tomorrow', '明天'],
    ['Sent', '已发送'],
    ['Accept', '接受'],
    ['Decline', '拒绝'],
    ['Decline and block', '拒绝并屏蔽'],
    ['Accept friend request', '接受好友请求'],
    ['Remove from my list', '移出列表'],
    ['Open chat', '打开聊天'],
    ['Delete conversation', '删除会话'],
    ['No friends yet.', '暂无好友。'],
    ['No friends or messages yet.', '暂无好友或消息。'],
    ['No one else is online right now.', '目前没有其他玩家在线。'],
    ['No friends online.', '暂无好友在线。'],
    ['Wants to be friends', '请求添加你为好友'],
    ['Your recent reports', '你最近的反馈'],
    ['Hide your recent reports', '隐藏最近的反馈'],
    ['Back to Social', '返回社交'],
    ['Report stalling', '举报恶意拖延时间'],
    ['Kind', '类型'],
    ['Bug', '故障/Bug'],
    ['Suggestion', '功能建议'],
    ['A player', '举报玩家'],
    ['What happened?', '发生了什么问题？'],
    ['What would you change?', '你希望改进什么？'],
    ['Anything a moderator should know (optional)', '需要管理员了解的其他信息（可选）'],
    ['Images', '图片'],
    ['Add image', '添加图片'],
    ['Paste one with Ctrl+V.', '可用 Ctrl+V 直接粘贴截图。'],
    ['Diagnostics attached', '已附带诊断信息'],
    ['Show', '显示'],
    ['Hide', '隐藏'],
    [
      "The page, your browser and screen, the build, and the app's recent activity.",
      '包含当前页面、浏览器与屏幕参数、构建版本及近期操作日志。',
    ],
    ['Send report', '提交反馈'],
    ['Resume report', '继续填写反馈'],
    ['Report sent. Thank you.', '反馈已提交，感谢支持！'],
    ["Couldn't send. Your report is kept.", '发送失败，已保留你填写的内容。'],
    ['Closed', '已关闭'],
    ['In review', '审核中'],
    ['Received', '已收到'],
    ['Dismiss announcement', '关闭公告'],
    ['Dismiss this announcement', '关闭此公告'],
    ['Read more', '查看详情'],
    ['Support on Patreon', '在 Patreon 支持'],
    ['Your table is ready.', '你的对局已就绪。'],
    ['Dismiss table notice', '关闭房间提醒'],
    ['Endstep was updated', 'Endstep 已更新'],
    [
      'This tab is running an older version of the app. Reload to pick up the latest.',
      '当前标签页正在运行旧版本，请刷新页面以获取最新版本。',
    ],
    ['Reload', '刷新'],
    ['You appear to be offline', '你似乎已断开网络连接'],
    ["Part of the app couldn't be loaded. Reconnect, then try again.", '部分资源加载失败，请恢复网络后重试。'],
    ['Try again', '重试'],
    ['Credits', '鸣谢'],
    ['Privacy', '隐私'],
    ['Terms', '条款'],
    ['Endstep is unofficial Fan Content permitted under the', 'Endstep 是依据以下政策制作的官方非授权粉丝内容：'],
    ['Wizards of the Coast Fan Content Policy', '威世智粉丝内容政策'],
    ['Rules engine by', '规则引擎基于'],
    ['every credit and licence', '全部鸣谢与开源许可'],

    // --- Formats & Core Terms ---
    ['Standard', '标准'],
    ['Modern', '摩登'],
    ['Pioneer', '先驱'],
    ['Legacy', '薪传'],
    ['Vintage', '特选'],
    ['Pauper', '纯铁'],
    ['Premodern', '前摩登'],
    ['Commander', '指挥官'],
    ['Duel Commander', '决斗指挥官'],
    ['Constructed', '构筑'],
    ['Variants', '特殊玩法'],
    ['Draft', '轮抽'],
    ['Sealed', '现开'],
    ['Momir Basic', '莫秘维基础'],
    ['Momir', '莫秘维'],
    ['Forgetful Fish', '健忘之鱼'],
    ['Freeplay', '自由对战'],
    ['All formats…', '全部赛制…'],
    ['All formats', '全部赛制'],
    ['Ranked', '排位'],
    ['Casual', '休闲'],
    ['Practice', '练习'],
    ['Either', '不限'],
    ['Any', '不限'],

    // --- Play Lobby (/) ---
    ['Find a match', '快速匹配'],
    ['Open a table', '创建房间'],
    ['Choose', '选择'],
    ['Change', '更换'],
    ['Pinned to Play. Press to unpin.', '已固定到对战页，点击取消固定。'],
    ['On Play for good. Press to unpin.', '已常驻对战页，点击取消固定。'],
    ['Keep on Play', '固定到对战页'],
    ['No deck needed', '无需套牌'],
    ['No formats pinned.', '未固定任何赛制。'],
    ['Tick to queue a format now. Pin it to keep it on Play.', '勾选赛制即可加入匹配；点击图钉可常驻显示在对战页。'],
    ['Done', '完成'],
    ['Length', '赛制盘数'],
    ['Quick', '快局'],
    ['Long', '长局'],
    ['Stakes', '对战性质'],
    ['Opponents within', '对手分差范围'],
    ['other', '自定义'],
    ['Ranked only', '仅限排位'],
    ['Ranked opponents stay anonymous until the game starts.', '排位对手在开局前将保持匿名。'],
    ['Find match', '开始匹配'],
    ['Play vs bot', '人机对战'],
    ['Searching', '正在匹配'],
    ['Leave queue', '取消匹配'],
    ['Opponent found', '已找到对手'],
    ['Take seat', '入座准备'],
    ['Bring your own deck.', '使用自己的套牌对战。'],
    ['vs Bot', '人机对战'],
    ['Solo practice against the AI.', '单人与 AI 练习对战。'],
    ['100-card singleton, 40 life.', '100 张单卡限制，40 点起始生命。'],
    ['Open packs, pick, pass.', '开包、选牌、传包。'],
    ['Build from six packs.', '用六包补充包现开构筑。'],
    ['No deck, random creatures.', '无需牌表，随机生成生物。'],
    ['Two duelists, one shared library.', '双人对决，共享同一副牌库。'],
    ['Any cards, no deck rules.', '任意单卡，无构筑限制。'],
    ['Have an invite code?', '有房间邀请码？'],
    ['Join', '加入'],
    ["What's happening now", '实时动态'],
    ['Search players, formats, tables', '搜索玩家、赛制或房间'],
    ['Search', '搜索'],
    ['Friends first', '好友优先'],
    ['Filling up', '即将满员'],
    ['Most seats open', '空位最多'],
    ['Most watched', '观战最多'],
    ['Longest running', '耗时最长'],
    ['Newest', '最新创建'],
    ['Name', '名称'],
    ['Hide bot games', '隐藏人机对局'],
    ['Show all tables', '显示全部房间'],
    ['Format', '赛制'],
    ['Table', '房间'],
    ['Seats', '座位'],
    ['Full', '已满'],
    ['No open tables.', '当前暂无公开房间。'],
    ['No tables match.', '没有符合条件的房间。'],
    ["Couldn't load the tables.", '房间列表加载失败。'],
    ['Player', '玩家'],
    ['Formats', '赛制'],
    ['Waiting', '等待中'],
    ['Anonymous', '匿名玩家'],
    ['Queue for this', '匹配此赛制'],
    ['Nobody in the queue.', '当前无人排队。'],
    ['Nobody matches.', '没有符合条件的玩家。'],
    ['Game', '对局'],
    ['Watching', '观战人数'],
    ['Running', '已进行'],
    ['Closed to watchers', '不允许观战'],
    ['Watch from a side', '选择视角观战'],
    ['Show fewer', '收起'],
    ['No games in progress.', '当前暂无进行中的对局。'],
    ['No games match.', '没有符合条件的对局。'],
    ['just now', '刚刚'],
    ['vs AI', '对阵 AI'],
    ['Yours', '我的'],
    ['State', '状态'],
    ['In progress', '进行中'],
    ['Starting', '即将开始'],
    ['Drafting now', '正在轮抽'],
    ['Build your deck', '构筑套牌'],
    ['Build', '去构筑'],
    ['Rejoin', '重新加入'],
    ['Return', '返回'],
    ['Back', '返回'],
    ['Nothing of yours is in progress.', '你目前没有进行中的对局。'],
    ['Nothing of yours matches.', '没有符合条件的本人对局。'],
    ['Your game', '你的对局'],
    ['Back to game', '回到对局'],
    ['Start another game', '开始新对局'],
    ['Leave game', '离开对局'],
    ['Your move', '轮到你'],
    ['skip ahead', '快速跳过'],
    ['Skip ahead', '快速跳过'],
    ['OPP TURN', '对手回合'],
    ['Opp turn', '对手回合'],
    ['Opp Turn', '对手回合'],
    ['YOUR TURN', '你的回合'],
    ['Your Turn', '你的回合'],
    ['You have won the coin toss,', '你掷硬币赢了，'],
    ['. Would you like to play or draw?', '。要选先手还是后手？'],
    ['Would you like to play or draw?', '要选先手还是后手？'],
    ['Passing left', '向左传包'],
    ['Passing right', '向右传包'],
    ['Cast or pass.', '施放或让过。'],
    ['Respond or pass.', '响应或让过。'],
    ['Declare attackers.', '宣告攻击者。'],
    ['Declare blockers.', '宣告阻挡者。'],
    ['Assign damage.', '分配伤害。'],
    ['Waiting for opponent.', '等待对手操作。'],
    ['Waiting for opponent…', '等待对手操作…'],
    ['Even', '偶数'],
    ['Odd', '奇数'],
    ['Heads', '正面'],
    ['Tails', '反面'],
    ['Khans', '可汗'],
    ['Dragons', '龙王'],
    ['Friends', '好友'],
    ['Foes', '敌手'],
    ['Would you like to mulligan?', '是否调度？'],
    ['Choose a basic land type', '选择一种基本地类别'],
    ['Choose a card name', '说出一个牌名'],
    ['Choose even or odd', '选择奇数或偶数'],
    ['Choose heads or tails', '选择正面或反面'],
    ['Choose Khans or Dragons', '选择可汗或龙王'],
    ['Choose Friends or Foes', '选择友人或敌手'],
    ['Choose an ability to activate', '选择要起动的异能'],
    ['Choose a replacement effect to apply', '选择要生效的替代性效应'],
    ['Choose a trigger to put on the stack', '选择要放进堆叠的触发式异能'],
    ['Order triggers to put on the stack', '排列触发式异能进堆叠的顺序'],
    ['Choose mana color', '选择法术力颜色'],
    ['Choose a color of mana to add', '选择要产出的法术力颜色'],
    ['Enter the battlefield tapped?', '是否横置进场？'],
    ['Go', '前往'],
    ['Still in a game', '你仍在另一局对战中'],
    ["You're still in another game. Concede it to start a new one?", '你还有未结束的对局，是否投降并开始新对局？'],
    ['Conceding forfeits the whole match, not just the current game.', '投降将直接放弃整场比赛，而不仅是当前这一局。'],
    ['Conceding forfeits the whole match and takes the rated loss.', '投降将放弃整场比赛并计为排位败场。'],
    ['Back to my game', '回到我的对局'],
    ['Back to my games', '回到我的对局'],
    ['Concede and continue', '投降并继续'],

    // --- Table Lobby (/lobby/<id>) ---
    ['Tables', '房间列表'],
    ['More for this table', '房间更多操作'],
    ['Rename table', '重命名房间'],
    ['Close table', '关闭房间'],
    ['Leave seat', '离开座位'],
    ['Back to tables', '返回房间列表'],
    ['Your table stays open', '你的房间将保持开启'],
    ['You keep your seat', '你将保留当前座位'],
    ['Loading the table…', '正在加载房间…'],
    ['Host', '房主'],
    ['Ready', '已准备'],
    ['Not ready', '未准备'],
    ['Open seat', '空位'],
    ['Unrated', '未定级'],
    ["You're in", '你已入座'],
    ['Waiting for an opponent', '等待对手加入'],
    ["Everyone's ready", '全员已准备就绪'],
    ['Your deck', '你的套牌'],
    ['Choose your deck', '选择你的套牌'],
    ['Choose your deck.', '请选择你的套牌。'],
    ['Submit Deck', '提交套牌'],
    ['Build a new deck', '新建套牌'],
    ['Loose decks', '未分组套牌'],
    ['No deck: the engine deals one', '无需套牌：系统自动分配'],
    ['Fix it in the editor', '前往编辑器修改'],
    ['Add a bot', '添加人机'],
    ['Remove the bot', '移除人机'],
    ['Difficulty', '难度'],
    ['Default', '默认'],
    ['Balanced', '均衡'],
    ['Balanced play', '攻守均衡'],
    ['Cautious', '保守'],
    ['Prefers defence and card advantage', '偏重防守与手牌优势'],
    ['Reckless', '激进'],
    ['Unpredictable', '出牌激进难测'],
    ['Experimental', '实验性'],
    ['Mirrors your deck · choose another', '镜像你的套牌 · 点击更换'],
    ['Mirrors your deck', '镜像你的套牌'],
    ['Auto-pilot, mirrors your deck', '自动托管，镜像使用你的套牌'],
    ["Choose the AI's deck", '选择 AI 使用的套牌'],
    ['The bot plays it', '由 AI 操控该套牌'],
    ['Begin', '开始'],
    ['Begin the duel', '开始对决'],
    ['Begin the draft', '开始轮抽'],
    ['Begin sealed', '开始现开'],
    ['Begin the pod', '开始多人桌'],
    ['Only the host begins', '仅房主可开始游戏'],
    ['Choose a legal deck', '请选择合规套牌'],
    ['Variant', '模式变体'],
    ['Booster', '常规补充包'],
    ['Winston', '温斯顿轮抽'],
    ["Rich Man's", '富豪轮抽'],
    ['Match', '局制'],
    ['Players', '人数'],
    ['Clock', '对局计时'],
    ['No clock', '无计时'],
    ['Pick timer', '选牌限时'],
    ['No timer', '无限时'],
    ['Spectators', '观战'],
    ['Off', '关'],
    ['On', '开'],
    ['Rewind', '悔棋/回溯'],
    ['Cheats', '作弊/调试工具'],
    ['House rules', '自定义房规'],
    ['Starting life', '起始生命'],
    ['Commander damage', '指挥官伤害'],
    ['Free mulligans', '免费调度次数'],
    ['Who can find this table', '房间可见性'],
    ['Private', '私密'],
    ['Only people with the invite link', '仅持有邀请链接的人可见'],
    ['Your friends see it in the tables list', '好友可在房间列表中看到'],
    ['Public', '公开'],
    ['Everyone sees it in the tables list', '所有玩家均可在房间列表看到'],
    ['Packs from', '补充包来源'],
    ['Official set', '官方系列'],
    ['Random set', '随机系列'],
    ['Chaos', '混沌轮抽'],
    ['Your cubes', '你的 Cube'],
    ['Cards per pack', '每包张数'],
    ['Cards per pick', '每抓张数'],
    ['Original booster size', '原始补充包大小'],
    ['Pick undo', '允许撤销选牌'],
    ['Tournament after', '轮抽后自动建赛'],
    ['Deck building', '组牌阶段'],
    ['Reset draft settings', '重置轮抽设置'],
    ['Table talk', '房间聊天'],
    ['Message the table', '在房间发送消息'],
    ['No table talk yet.', '暂无房间聊天消息。'],
    ['Say hello', '打个招呼吧'],
    ['Send', '发送'],
    ['Close this table?', '确定关闭此房间？'],
    ['The other players go back to the tables list.', '其他玩家将被移回房间列表。'],

    // --- Decks & Editor (/decks, /decks/<id>) ---
    ['New folder', '新建文件夹'],
    ['Import', '导入'],
    ['New deck', '新建套牌'],
    ['New cube', '新建 Cube'],
    ['Search decks or a card in them', '搜索套牌名或其中包含的单卡'],
    ['Search cubes or a card in them', '搜索 Cube 名称或其中包含的单卡'],
    ['View and sort', '视图与排序'],
    ['In folders', '按文件夹分组'],
    ['One list', '平铺列表'],
    ['Last edited', '最近编辑'],
    ['Your order', '自定义顺序'],
    ['Most cards', '按卡牌数量'],
    ['Sort', '排序'],
    ['Open all folders', '展开全部文件夹'],
    ['Close all folders', '收起全部文件夹'],
    ['Deck', '套牌'],
    ['Cube', '轮抽池 (Cube)'],
    ['Cards', '张数'],
    ['Edited', '编辑时间'],
    ['No format', '未设赛制'],
    ['From Cube Cobra', '来自 Cube Cobra'],
    ['Open', '打开'],
    ['Rename', '重命名'],
    ['Duplicate', '复制副本'],
    ['Export', '导出'],
    ['Change cover', '更换封面'],
    ['Set format', '设置赛制'],
    ['Clear the format tag', '清除赛制标签'],
    ['Show the issues', '查看不合规项'],
    ['Move up', '上移'],
    ['Move down', '下移'],
    ['Delete', '删除'],
    ['Delete cube', '删除 Cube'],
    ['Delete folder', '删除文件夹'],
    ['New folder inside', '新建子文件夹'],
    ['Reading your decks…', '正在读取你的套牌…'],
    ['No decks yet.', '暂无套牌。'],
    ['No cubes yet.', '暂无 Cube。'],
    ['A list, or a Moxfield, Archidekt, MTGGoldfish or TappedOut link', '粘贴牌表文本，或 Moxfield / Archidekt / MTGGoldfish / TappedOut 链接'],
    ['A list', '粘贴牌表'],
    ['A link', '从链接导入'],
    ['Import from Cube Cobra', '从 Cube Cobra 导入'],
    ['Paste a list', '粘贴牌表'],
    ['Import from a link', '从链接导入'],
    ['Saved', '已保存'],
    ['Not saved', '未保存'],
    ['Change cover art', '更换封面插画'],
    ['Deck name', '套牌名称'],
    ['Cube name', 'Cube 名称'],
    ['Find a format', '搜索赛制'],
    ['Legal', '合规'],
    ['What is not legal', '查看不合规原因'],
    ['Fix it', '自动修复'],
    ['Replace it', '替换'],
    ['Remove it', '移除'],
    ['Not implemented yet', '规则引擎暂未实现'],
    ['Legality could not be checked.', '无法检查赛制合法性。'],
    ['Undo', '撤销'],
    ['Dismiss', '关闭'],
    ['Add a card by name', '按英文牌名添加单卡'],
    ['Add a card, e.g. 4 Lightning Bolt', '添加单卡，例如 4 Lightning Bolt'],
    ['Add', '添加'],
    ['Add to', '添加到'],
    ['Main', '主牌'],
    ['Sideboard', '备牌'],
    ['Side', '备牌'],
    ['Layout', '布局'],
    ['Stacks', '堆叠分栏'],
    ['Gallery', '画廊网格'],
    ['List', '文本列表'],
    ['Group', '分组'],
    ['Group by', '分组方式'],
    ['Mana value', '法术力值'],
    ['Type', '类别'],
    ['Colour', '颜色'],
    ['Rarity', '稀有度'],
    ['Nothing', '不分组'],
    ['Compact stacks', '紧凑堆叠'],
    ['Copies', '同名卡显示'],
    ['One card with a count', '合并并显示张数'],
    ['Every copy', '逐张展开显示'],
    ['Gallery order', '画廊排序'],
    ['Card size', '卡图大小'],
    ['Card size applies to Stacks and Gallery', '卡图大小仅对“堆叠分栏”和“画廊网格”生效'],
    ['Import / Export', '导入 / 导出'],
    ['Import and export', '导入与导出'],
    ['Paste from the clipboard', '从剪贴板粘贴'],
    ['Edit as text', '以纯文本编辑'],
    ['Copy the list, or download it', '复制或下载牌表'],
    ["The deck's shape", '牌组构成'],
    ['Command zone', '统帅区'],
    ['Throne empty', '尚未指定指挥官'],
    ['Throne awaits a name', '等待指定指挥官'],
    ['Add to command zone', '加入统帅区'],
    ['Companion', '行侣'],
    ['Find a card in this list', '在牌表中搜索单卡'],
    ['Lands', '地'],
    ['Mana value 5 or more', '法术力值 5+'],
    ['Creatures', '生物'],
    ['Planeswalkers', '鹏洛客'],
    ['Instants', '瞬间'],
    ['Sorceries', '法术'],
    ['Artifacts', '神器'],
    ['Enchantments', '结界'],
    ['Battles', '战役'],
    ['Other', '其他'],
    ['Other cards', '其他牌'],
    ['Unresolved', '未识别'],
    ['Cards that could not be resolved', '无法识别的卡牌'],
    ['Create custom stack', '新建自定义分栏'],
    ['Custom stack', '自定义分栏'],
    ['Custom sideboard stack', '自定义备牌分栏'],
    ['Stack name', '分栏名称'],
    ['One fewer', '减少 1 张'],
    ['One more', '增加 1 张'],
    ['Change printing', '更换印刷版本'],
    ['Make commander', '设为指挥官'],
    ['Make companion', '设为行侣'],
    ['Not companion', '取消行侣'],
    ['Not the companion', '取消行侣'],
    ['Use as cover art', '设为封面插画'],
    ['Cover art', '封面插画'],
    ['Prefer printing', '设为偏好版本'],
    ['Use this printing in new decks', '新建套牌时默认使用此印刷版本'],
    ['Stop preferring a printing', '取消偏好版本'],
    ['No preference', '无偏好'],
    ['Remove from the cube', '从 Cube 移除'],
    ['Filter by set name or code', '按系列名称或代码筛选'],
    ['Filter by set', '按系列筛选'],
    ['Use default art', '使用默认插画'],
    ['No other printings of this card.', '该牌没有其他印刷版本。'],
    ['Load more printings', '加载更多印刷版本'],
    ['Previous card', '上一张'],
    ['Next card', '下一张'],
    ['Apply', '应用'],
    ['Automatic', '自动'],
    ['Current', '当前'],
    ['Copy or download it as a card list.', '复制或下载为牌表文本。'],
    ['Plain text', '纯文本'],
    ['MTG Arena format: Deck / Sideboard headers and (SET) collector printings.', 'MTG Arena 格式：带 Deck / Sideboard 分区与系列编号。'],
    [
      'Magic Online text: names only, sideboard after a blank line. Carries no printings, and re-importing it into Endstep folds the sideboard into the maindeck.',
      'MTGO 格式：仅含牌名，空行后为备牌（不含版本信息，重新导入 Endstep 会将备牌并入主牌）。',
    ],
    ['The list', '牌表内容'],
    ['Download', '下载'],

    // --- Limited, Metagame, Tournaments, Leaderboard, History ---
    ['Ranked runs and open tables for draft and sealed.', '排位轮抽/现开赛季与公开限制赛房间。'],
    ['Limited rating', '限制赛积分'],
    ['None yet', '暂无'],
    ['Your first finished run sets it.', '完成首轮限制赛后将获得初始积分。'],
    ['Ranked is closed right now', '排位赛当前未开放'],
    ['Ranked is in testing', '排位赛正在测试中'],
    ["Ranked isn't open to you yet", '排位赛暂未向你的账号开放'],
    ['Open settings', '打开设置'],
    ['Open tables', '公开房间'],
    ['New table', '新建房间'],
    ['No limited tables open', '暂无公开限制赛房间'],
    ['No ranked cube or set is open right now', '当前暂无开放的排位 Cube 或系列'],
    ['See open tables', '查看公开房间'],
    ['Recent runs', '近期战绩'],
    ['Run', '轮次'],
    ['Mode', '模式'],
    ['Record', '战绩'],
    ['Rating', '积分'],
    ['Leave run', '放弃本轮'],
    ['Leave this run?', '确定放弃本轮限制赛？'],
    ['Keep playing', '继续游玩'],
    ['Join the draft', '加入轮抽'],
    ['Start sealed', '开始现开'],
    ['Looking for an opponent', '正在寻找对手'],
    ['Stop looking', '停止匹配'],
    ['How a run works', '赛制规则说明'],
    ['What happens next', '后续步骤'],
    ['Your matches', '你的对局'],
    ['Your sealed pool', '你的现开牌池'],
    ['Your pool', '你的牌池'],
    ['Edit deck', '编辑套牌'],
    ['See your pool', '查看牌池'],
    ['See the cards', '查看卡牌'],
    ['Won', '胜'],
    ['Lost', '负'],
    ['Draw', '平'],
    ['Did not count', '不计分'],
    ['Formats, most played first', '按热门程度排列各赛制'],
    ['The last 30 days', '近 30 天'],
    ['Last 30 days', '近 30 天'],
    ['Rated', '排位'],
    ['Rating Any', '积分：不限'],
    ['Matches Any', '场次：不限'],
    ['About these numbers', '数据说明'],
    ['Meta share', '环境占比'],
    ['Search decks or cards', '搜索套牌或单卡'],
    ['Sort decks by', '排序依据'],
    ['Win rate', '胜率'],
    ['Share change', '占比变化'],
    ['Highest first', '从高到低'],
    ['Lowest first', '从低到高'],
    ['A to Z', 'A 到 Z'],
    ['Z to A', 'Z 到 A'],
    ['Show decks as', '展示方式'],
    ['Graph', '趋势图'],
    ['Tiles', '卡片视图'],
    ['Meta', '占比'],
    ['Meta share over time', '环境占比变化趋势'],
    ['Decks on the graph', '图表中的套牌'],
    ['Add a deck', '添加套牌'],
    ['Add a deck to the graph', '向图表添加套牌'],
    ['Find a deck', '查找套牌'],
    ['Open deck page', '打开套牌详情页'],
    ['Remove from graph', '从图表移除'],
    ['Back to the metagame formats', '返回赛制环境列表'],
    ['Numbers', '核心数据'],
    ['Sample list', '示例牌表'],
    ['Matchups', '对局胜率'],
    ['Who plays it', '常用玩家'],
    ['Copy main deck', '复制主牌'],
    ['Copy decklist', '复制完整牌表'],
    ['Copy captured cards', '复制已记录卡牌'],
    ['Opening hand', '起手数据'],
    ['Mulligan rate', '调度率'],
    ['Average game length', '平均回合/时长'],
    ['Game 1 toss', '首局掷硬币'],
    ['Play and draw', '先后手胜率'],
    ['Won the toss', '赢得掷硬币'],
    ['Lost the toss', '输掉掷硬币'],
    ['On the play', '先手'],
    ['On the draw', '后手'],
    ['You are on the draw', '你是后手'],
    ['Archetype', '套牌思路'],
    ['Match win rate', '大场胜率'],
    ['Matches', '场次'],
    ['In lists', '采用率'],
    ['With vs without', '带与不带对比'],
    ['Card type', '卡牌类别'],
    ['All types', '全部类别'],
    ['Search played cards', '搜索使用过的单卡'],
    ['Search archetypes', '搜索套牌思路'],
    ['Chart', '图表'],
    ['Bar width', '柱宽'],
    ['Narrower', '较窄'],
    ['Auto', '自动'],
    ['Wider', '较宽'],
    ['Create a tournament', '创建赛事'],
    ['Your events', '我的赛事'],
    ['Open for sign-ups', '报名中'],
    ['Finished', '已结束'],
    ['Find a finished event', '查找已结束的赛事'],
    ['Whose events', '赛事归属'],
    ['All', '全部'],
    ['Mine', '仅我的'],
    ['Any time', '不限时间'],
    ['This month', '本月'],
    ['Order', '排序'],
    ['Starting soonest', '即将开始优先'],
    ['Most players', '参与人数最多'],
    ['Swiss rounds by turnout', '按人数自动决定瑞士轮数'],
    ['Single elimination', '单淘汰制'],
    ['No cap', '不限人数'],
    ['Paused', '已暂停'],
    ['Not open yet', '尚未开放'],
    ['Start not set', '开赛时间未定'],
    ['Cancelled', '已取消'],
    ['Winner', '冠军'],
    ['Your result', '你的成绩'],
    ['Join the waitlist', '加入候补'],
    ['Enter code', '输入邀请码'],
    ['Go to your match', '前往你的对局'],
    ['Organizer', '主办方'],
    ['Co-organizer', '协办方'],
    ['Judge', '裁判'],
    ['Reading the tournament list…', '正在加载赛事列表…'],
    ['No tournaments yet.', '暂无赛事。'],
    ['Ranked ladders', '排位天梯'],
    ['How ranking works', '排位机制说明'],
    ['Ladders', '天梯列表'],
    ['Find a player or a rank', '搜索玩家或名次'],
    ['Go to rank', '跳转到名次'],
    ['Season', '赛季'],
    ['Jump to me', '定位到我'],
    ['Your standing', '你的排名'],
    ['Not rated yet', '尚未定级'],
    ['Provisional', '定级中'],
    ['Ranked score', '排位分'],
    ['The top three', '前三甲'],
    ['On the podium', '领奖台'],
    ['Top 5', '前 5 名'],
    ['Top 10', '前 10 名'],
    ['Rank', '排名'],
    ['Last 8', '近 8 场'],
    ['Previous', '上一页'],
    ['Next', '下一页'],
    ['First page', '首页'],
    ['Last page', '末页'],
    ['Play ranked', '开始排位'],
    ['All matches', '全部对局'],
    ['With replay', '含录像'],
    ['Unfinished', '未完成'],
    ['Casual / no banlist', '休闲 / 无禁牌表'],
    ['Watch', '观看录像'],
    ['Download replay', '下载录像'],
    ['Delete replay', '删除录像'],
    ['Show more', '显示更多'],
    ['Open a replay file', '打开本地录像文件'],
    ['Drop an .esreplay file here, or', '将 .esreplay 录像文件拖放到此处，或'],
    ['Choose a file', '选择文件'],
    ['It opens in your browser and is never uploaded.', '录像仅在本地浏览器打开，不会上传到服务器。'],
    ['No matches yet. Your results appear here once the first one ends.', '暂无对局记录，完成首场比赛后将显示在此处。'],
    ['No replays yet. Your next game is recorded here.', '暂无录像，下一局对战将自动记录在此。'],
    ['Find a game', '去匹配一局'],

    // --- Settings (/settings — all 6 tabs) ---
    ['Try on a table', '开桌试玩'],
    ['Account', '账号'],
    ['Visuals', '画面与视觉'],
    ['Controls', '快捷键'],
    ['Gameplay', '对局规则'],
    ['This device', '当前设备'],
    ['3 to 32 characters', '3 至 32 个字符'],
    ['Choose a picture', '选择头像'],
    ['Change picture', '更换头像'],
    ['More for your picture', '头像更多操作'],
    ['Adjust framing', '调整裁剪'],
    ['Remove picture', '移除头像'],
    ['Upload a picture', '上传头像'],
    ['PNG, JPEG or WebP.', '支持 PNG、JPEG 或 WebP 格式。'],
    ['Save picture', '保存头像'],
    ['Zoom', '缩放'],
    ['Signing in', '登录方式'],
    ['Not set.', '未设置。'],
    ['Set a password', '设置密码'],
    ['Change password', '修改密码'],
    ['Current password', '当前密码'],
    ['New password', '新密码'],
    ['New password again', '再次输入新密码'],
    ['Set password', '设置密码'],
    ['Changing it signs out your other devices.', '修改密码后将退出其他设备的登录状态。'],
    ['Not linked. Link it to sign in with Discord.', '未绑定。绑定后可使用 Discord 登录。'],
    ['Link Discord', '绑定 Discord'],
    ['Unlink', '解除绑定'],
    ['Not linked. Link it to wear your supporter mark.', '未绑定。绑定后可展示赞助者标识。'],
    ['Link Patreon', '绑定 Patreon'],
    ['Check pledge', '刷新赞助状态'],
    ['Open Patreon', '打开 Patreon'],
    ['Blocked players', '已屏蔽玩家'],
    ["You haven't blocked anyone.", '你尚未屏蔽任何玩家。'],
    ['Unblock', '取消屏蔽'],
    ['Privacy and terms', '隐私与条款'],
    ['What Endstep keeps about you, and for how long.', '了解 Endstep 保存的数据内容与期限。'],
    ['Read', '阅读'],
    ['The rules for using Endstep.', '使用 Endstep 需遵守的规则。'],
    ['A copy of your data', '导出个人数据副本'],
    ['Ask through Report a problem.', '请通过“反馈问题”提交申请。'],
    ['Ask…', '申请…'],
    ['Delete account', '注销账号'],
    ['Delete your account', '注销你的账号'],
    ['Removes your account for good. Other players keep their match history with you.', '永久删除你的账号。其他玩家仍会保留与你的历史对局记录。'],
    ['More for deleting your account', '注销账号选项'],
    ['Delete your account?', '确定要永久注销账号？'],
    ["This can't be undone.", '此操作不可撤销。'],
    ['Keep my account', '保留账号'],
    ['Restore defaults', '恢复默认'],
    ['All sound', '总音效'],
    ['Background music', '背景音乐'],
    ['Off keeps your own music playing on a phone.', '关闭后在手机上不会打断你自己的音乐播放。'],
    ['Levels', '音量调节'],
    ['Everything', '主音量'],
    ['Scales every level below.', '按比例控制下方所有音量。'],
    ['Interface', '界面音效'],
    ['Clicks and menus.', '按钮点击与菜单提示音。'],
    ['Casts, combat, triggers.', '施放咒语、战斗与触发音效。'],
    ['Music', '音乐'],
    ['Tables, drafts, deck building.', '房间、轮抽与构筑界面背景音乐。'],
    ['On an iPhone or iPad, silent mode silences Endstep too.', '在 iPhone 或 iPad 上，静音模式也会同时静音 Endstep。'],
    ['Animation speed', '动画速度'],
    ['How quickly effects play in a game.', '控制对局中动画特效的播放速度。'],
    ['Reset', '重置'],
    ['Slower', '较慢'],
    ['Faster', '较快'],
    ['Effects', '视觉特效'],
    ['Glows, trails and impacts in a game.', '对局中的发光、轨迹与打击特效。'],
    ['Subtle', '精简'],
    ['Decision text', '操作提示字号'],
    ['The size of the words in the Decision Surface and the menus at a card.', '控制决策操作栏与卡牌菜单中的文字大小。'],
    ['Large', '大'],
    ['Larger', '特大'],
    ['Phase strip', '阶段条样式'],
    ['What each step of the horizontal phase tracker shows.', '控制横向阶段条上每个步骤的显示样式。'],
    ['Icons', '图标'],
    ['Short names', '简称'],
    ['Card names over art', '卡图上叠加牌名'],
    ['On every card, in every zone.', '在所有区域的每张牌上叠加显示英文牌名。'],
    ['Action', '操作'],
    ['Key', '按键'],
    ['Game rail', '侧边栏显示'],
    ['Priority & turn', '优先权与回合'],
    ['Pass / Confirm', '让过 / 确认'],
    ['Pass until combat', '跳过至战斗阶段'],
    ['Pass until end of turn', '跳过至回合结束'],
    ['Pass until my next turn', '跳过至我的下个回合'],
    ['Pass until before my turn', '跳过至我回合前'],
    ['Pass until action or end step', '跳过至有动作或结束步骤'],
    ['Yield this turn', '本回合自动跳过'],
    ['Yield continuously', '持续自动跳过'],
    ['Yield to stack', '跳过当前堆叠'],
    ['Combat', '战斗'],
    ['Alpha Strike', '全军进攻'],
    ['Clear attackers or blocks', '清空攻击或阻挡'],
    ['Done (attack or blocks)', '确认（攻击或阻挡）'],
    ['Casting & prompts', '施放与提示'],
    ['Auto-pay mana', '自动支付法术力'],
    ['Peek behind prompt', '隐藏弹窗查看牌桌'],
    ['Cards & zones', '卡牌与区域'],
    ['Inspect hovered card', '检视悬停的卡牌'],
    ['Fixed keys', '固定快捷键'],
    ['Does', '功能'],
    ['⏎ Confirm (alias)', '⏎ 确认（备用）'],
    ['Esc Cancel / close', 'Esc 取消 / 关闭'],
    ['? Keyboard shortcuts', '? 查看快捷键'],
    ['1–9 Pick listed option / hand card', '1–9 选择列表项 / 手牌'],
    ['SHIFT (+confirm) OK & remember', 'SHIFT (+确认) 确认并记住'],
    ['W U B R G Pick mana color', 'W U B R G 选择法术力颜色'],
    ['↑ ↓ Navigate / step values', '↑ ↓ 切换选项 / 调整数值'],
    ['Tab Move focus', 'Tab 切换焦点'],
    ['CTRL (hold) Retain priority on cast', 'CTRL (按住) 施放后保留优先权'],
    ['CTRL+SHIFT Toggle hold priority', 'CTRL+SHIFT 切换持续保留优先权'],
    ['R Reset damage assignment', 'R 重置伤害分配'],
    ['F2 Confirm or pass (legacy)', 'F2 确认或让过（旧版）'],
    ['Confirm empty attacks', '空攻击确认'],
    ['Ask before ending combat with no attackers when some could attack.', '有可攻击生物却未宣告攻击时，先弹窗确认再结束战斗。'],
    ['Order graveyard', '坟墓场入坟排序'],
    ['When several cards go to your graveyard at once. Holding priority always asks.', '多张牌同时进入坟墓场时是否询问顺序（保留优先权时始终询问）。'],
    ['When a card cares', '仅相关牌在场时'],
    ['Always', '总是询问'],
    ['Reveal strip', '展示牌条停留时长'],
    ['Show revealed cards over the board for this many seconds. 0 turns it off; the log keeps every reveal.', '牌桌上方展示公开牌的秒数。设为 0 关闭（日志仍会记录）。'],
    ['Phase stops', '阶段停顿点'],
    ['Reset to defaults', '恢复默认停顿'],
    [
      'The game stops and gives you priority in these steps. Your choices apply to every match and can still be changed in game.',
      '游戏将在勾选的步骤停顿并给予你优先权。此设置对所有对局生效，对局中也可随时修改。',
    ],
    ['Step', '步骤'],
    ['Your turn', '你的回合'],
    ["Opponent's turn", '对手回合'],
    ['Alerts', '消息提醒'],
    ['When a game needs your move, someone joins your table, or a game starts.', '当轮到你操作、有人加入房间或对局开始时提醒你。'],
    ['Pop-ups on other tabs', '后台标签页桌面通知'],
    ['Allowed', '已允许'],
    ['Blocked', '已拦截'],
    ['Not available', '不可用'],
    ['Allow pop-ups', '允许桌面通知'],
    ['Allowed. Alerts reach you on another tab or app.', '已允许。切换标签页或应用时也能收到提醒。'],
    ['Install Endstep', '安装 Endstep 应用'],
    ["Use your browser's menu: Install, or Add to Home Screen.", '在浏览器菜单中选择“安装”或“添加到主屏幕”。'],
    ['How to install', '如何安装'],
    ['Install', '安装'],

    // --- In-Game UI: Phases, Priority, Zones, Stack, Combat, Mana, Log, Post-Match ---
    ['Play first', '选先手'],
    ['Draw first', '选后手'],
    ['Mulligan', '调度'],
    ['YOU', '你'],
    ['OPP', '对手'],
    ['You have priority', '你拥有优先权'],
    ['Opponent has priority', '对手拥有优先权'],
    ['Your priority', '你的优先权'],
    ['UNTAP', '重置'],
    ['Untap', '重置'],
    ['UPKEEP', '维持'],
    ['Upkeep', '维持'],
    ['DRAW', '抓牌'],
    ['MAIN 1', '行动1'],
    ['Main 1', '行动阶段 1'],
    ['combat', '战斗'],
    ['BEG.', '战始'],
    ['Begin Combat', '战斗开始'],
    ['ATTACKERS', '宣告攻击'],
    ['Attackers', '宣告攻击者'],
    ['BLOCKERS', '宣告阻挡'],
    ['Blockers', '宣告阻挡者'],
    ['1ST STRIKE', '先攻'],
    ['1st Strike', '先攻伤害'],
    ['DAMAGE', '伤害'],
    ['Damage', '战斗伤害'],
    ['END C.', '战终'],
    ['End Combat', '战斗结束'],
    ['main', '行动'],
    ['MAIN 2', '行动2'],
    ['Main 2', '行动阶段 2'],
    ['ending', '结束'],
    ['END STEP', '结束'],
    ['End Step', '结束步骤'],
    ['End step', '结束步骤'],
    ['CLEANUP', '清除'],
    ['Cleanup', '清除步骤'],
    ['Main phase', '行动阶段'],
    ['Main phase (post-combat)', '战后行动阶段'],
    ['Phase steps and stops', '阶段步骤与停顿点'],
    ['Phase stops changed from the defaults', '已自定义阶段停顿点'],
    ['Advance to the next phase (F)', '推进至下一阶段 (F)'],
    ['Pass Priority', '让过优先权'],
    ['Passing…', '让过中…'],
    ['Pass and lose mana', '让过并清空法术力'],
    ['Floating mana empties if you pass.', '让过后法术力池中剩余的法术力将被清空。'],
    ['Auto-pass', '自动跳过'],
    ['Pass priority shortcuts', '快速跳过优先权'],
    ['End of turn', '直至回合结束'],
    ['Before my turn', '直至我回合前'],
    ['Action / end step', '直至有动作/结束步骤'],
    ['Next turn', '直至下个回合'],
    ['Pass priority until end of turn?', '跳过优先权直至本回合结束？'],
    ["You'll auto-pass through the rest of this turn. Cancel anytime with Esc.", '本回合剩余阶段将自动让过，可随时按 Esc 取消。'],
    ['Auto-passing until', '自动跳过至'],
    ['Auto-passing to', '自动跳过至'],
    ['Skipping to', '正在跳过至'],
    ['Click or press Escape to cancel', '点击或按 Esc 取消'],
    ['Hold', '保留优先权'],
    ['Hold ⌃⇧', '保留 ⌃⇧'],
    [
      'Hold priority — click or press Ctrl+Shift to keep priority after you cast, pause auto-yields and order every graveyard batch',
      '保留优先权 — 点击或按 Ctrl+Shift：施放后保持优先权、暂停自动跳过，并手动排序每次入坟',
    ],
    ['Holding priority, click or press Ctrl+Shift to release', '正在保留优先权，点击或按 Ctrl+Shift 解除'],
    ['Holding priority. Auto-yields are paused until you release it. Ctrl+Shift to release.', '正在保留优先权，自动跳过已暂停。按 Ctrl+Shift 解除。'],
    ['Auto-yields paused', '自动跳过已暂停'],
    ['Undo last action', '撤销上一步操作'],
    [
      'Take back the whole action you are in the middle of, including anything already paid',
      '撤回当前正在进行的完整操作（包括已支付的费用）',
    ],
    ['Battlefield', '战场'],
    ['The battlefield is empty.', '战场上没有永久物。'],
    ['Resize battlefield split', '拖动调整战场分割线'],
    ['Hand', '手牌'],
    ['Drag to resize hand cards', '拖动调整手牌大小'],
    ['cards in hand', '张手牌'],
    ['Library', '牌库'],
    ['cards in deck', '张牌库'],
    ["You can't currently see any cards in your library...", '你目前无法查看牌库中的任何牌…'],
    ['Graveyard', '坟墓场'],
    ['Recency', '按入坟顺序'],
    ['CMC', '法术力值'],
    ['Pop out', '独立弹窗'],
    ['Shared graveyard', '共享坟墓场'],
    ['Exile', '放逐区'],
    ['Outside the game', '游戏外'],
    ['Outside the Game', '游戏外'],
    ['Life total', '生命总值'],
    ['Poison', '中毒'],
    ['poison counter', '中毒指示物'],
    ['Energy', '能量'],
    ['energy counter', '能量指示物'],
    ['Experience', '经验'],
    ['experience counter', '经验指示物'],
    ['rad counter', '辐射指示物'],
    ['Monarch', '君主'],
    ['The initiative', '先制权'],
    ['Initiative', '先制权'],
    ['An enduring story', '传纪'],
    ["City's Blessing", '都市祝福'],
    ["The city's blessing", '都市祝福'],
    ['The Ring', '魔戒'],
    ['The Ring has tempted them', '魔戒已引诱'],
    ['Active Effects', '生效中的效应'],
    ['Keyword Effects', '异能效应'],
    ['Commander Effect', '指挥官效应'],
    ['Emblem', '徽记'],
    ['Dungeon', '地城'],
    ['Effect', '效应'],
    ['Lethal', '致命'],
    ['Deciding', '思考决策中'],
    ['Revealed cards tracker', '已展示卡牌记录'],
    ['No cards revealed yet.', '尚未展示任何卡牌。'],
    ['No cards tracked.', '暂无记录卡牌。'],
    ['The stack is empty.', '堆叠为空。'],
    ['Spell', '咒语'],
    ['Triggered Ability', '触发式异能'],
    ['Triggered ability', '触发式异能'],
    ['Activated Ability', '起动式异能'],
    ['Activated ability', '起动式异能'],
    ['Mana Ability', '法术力异能'],
    ['Mana ability', '法术力异能'],
    ['Replacement', '替代性效应'],
    ['Replacement effect', '替代性效应'],
    ['Auto-yield', '自动跳过'],
    ['Always Yes', '总是选“是”'],
    ['Always No', '总是选“否”'],
    ['Disable auto-yields', '关闭自动跳过'],
    ['Auto-yields', '自动跳过列表'],
    ['Standing orders', '预设自动响应'],
    ["Abilities you've told the engine to resolve without stopping for your priority.", '你已设置无需停顿、直接结算的异能列表。'],
    ['Active. Marked abilities resolve on their own.', '已启用：标记的异能将自动结算。'],
    ['Paused. Yielded abilities wait for you.', '已暂停：已标记的异能仍会停顿等待你。'],
    ['Remember for', '生效范围'],
    ['This game', '仅本局'],
    ['This match', '整场比赛'],
    ['No auto-yields or trigger answers.', '暂无自动跳过或触发预设。'],
    ['Remembered orders', '已记住的预设'],
    ['Forget', '清除'],
    ['Forget all', '全部清除'],
    ['Menu', '菜单'],
    ['Board menu', '牌桌菜单'],
    ['Show decklist', '查看牌表'],
    ['Now', '当前'],
    ['Registered', '登记牌表'],
    ['As you sideboarded it', '换备后牌表'],
    ['As you submitted it', '提交时牌表'],
    ['Copy list', '复制牌表'],
    ['Keyboard shortcuts', '快捷键一览'],
    ['Enter fullscreen', '进入全屏'],
    ['Exit fullscreen', '退出全屏'],
    ['Arrange layout', '自定义布局'],
    ['Undo layout change', '撤销布局修改'],
    ['Reset layout', '重置布局'],
    ['Export layout…', '导出布局…'],
    ['Import layout from file…', '从文件导入布局…'],
    ['Ask to rewind the turn', '请求回溯本回合'],
    ['Leave replay', '退出录像'],
    ['Concede', '投降'],
    ['Concede game', '本局投降'],
    ['Concede match', '整场投降'],
    ['Concede?', '确认投降？'],
    ['Concede game?', '确认本局投降？'],
    ['Concede match?', '确认整场投降？'],
    ["You'll lose. This can't be undone.", '你将直接输掉对局，此操作不可撤销。'],
    ["Lose this game. The match continues. This can't be undone.", '输掉当前这一局（比赛继续），此操作不可撤销。'],
    ["Forfeit the series. Your opponent wins the match. This can't be undone.", '放弃整场比赛并判对手获胜，此操作不可撤销。'],
    ['Show back face', '查看背面'],
    ['Show front face', '查看正面'],
    ['Current keywords', '当前异能'],
    ['Active keyword abilities', '当前生效的关键词异能'],
    ['No ability text', '无规则叙述'],
    ['can be activated', '可起动'],
    ['Show all attached cards', '展开所有贴附卡牌'],
    ['Stack the attached cards', '收起贴附卡牌'],
    ['Your attack', '你的攻击'],
    ['Declare attackers', '宣告攻击者'],
    ['Alpha strike', '全军进攻'],
    ['Attack with all eligible creatures', '所有可攻击生物全军进攻'],
    ['Declare blockers', '宣告阻挡者'],
    ['Order attackers', '排序攻击者'],
    ['Order blockers', '排序阻挡者'],
    ['Assign damage', '分配伤害'],
    ['Assign lethal', '分配致命伤害'],
    ['Divide the shield', '分配阻挡/护盾'],
    ['On the board', '在战场上'],
    ['Select any target', '选择任意目标'],
    ['Tap a highlighted target', '点击高亮目标'],
    ['Choose targets', '选择目标'],
    ['No targets.', '无合法目标。'],
    ['No blocks.', '不阻挡。'],
    ['Confirm', '确认'],
    ['Cancel', '取消'],
    ['Done & remember', '确认并记住'],
    ['Skip', '跳过'],
    ['Hide recorded prompt to see the board', '暂时隐藏提示以查看牌桌'],
    ['Show prompt', '显示操作提示'],
    ['Auto Pay', '自动支付'],
    ['Auto pay (A)', '自动支付 (A)'],
    ['Pay', '支付'],
    ["Don't pay", '不支付'],
    ["Don't Pay — decline this cost", '不支付 — 拒绝支付此费用'],
    ['Cancel mana payment and return spell', '取消支付法术力并退回咒语'],
    ['Other sources', '其他来源'],
    ['Pay 2 life', '支付 2 点生命'],
    ['Pool', '法术力池'],
    ['over budget', '超出可用法术力'],
    ['Forced cast — must pay', '强制施放 — 必须支付'],
    ["Can't pay this cost.", '无法支付此费用。'],
    ['Scry', '占卜'],
    ['Surveil', '刺探'],
    ['Keep on Top', '保留在牌库顶'],
    ['Top', '牌库顶'],
    ['Bottom', '牌库底'],
    ['Order Cards', '排列卡牌顺序'],
    ['Order Abilities', '排列异能顺序'],
    ['Resolve earlier (move left)', '更早结算（左移）'],
    ['Resolve later (move right)', '更晚结算（右移）'],
    ['Order cards put into Exile', '排列置入放逐区的牌'],
    ['Order cards put onto the Battlefield', '排列放进战场的牌'],
    ['Order cards put into your Graveyard', '排列置入你坟墓场的牌'],
    ['Order cards put on the bottom of your Library', '排列置于你牌库底的牌'],
    ['Choose a pile', '选择牌堆'],
    ['Empty pile', '空牌堆'],
    ['Name a card', '说出一个牌名'],
    ['Name it', '确认牌名'],
    ['Choose a type', '选择一个类别'],
    ['Choose a number', '选择一个数字'],
    ['White', '白色'],
    ['Blue', '蓝色'],
    ['Black', '黑色'],
    ['Red', '红色'],
    ['Green', '绿色'],
    ['Colorless', '无色'],
    ['SIDEBOARD / LESSONS', '备牌 / 课程'],
    ['COMMAND ZONE', '统帅区'],
    ['Loop shortcut', '循环捷径'],
    ['Agree', '同意'],
    ['Refuse', '拒绝'],
    ['Cheats apply while you hold priority', '仅在你拥有优先权时可用作弊工具'],
    ['Spawn to hand', '生成到手牌'],
    ['Draw cards', '抓牌'],
    ['Add mana', '增加法术力'],
    ['Log', '日志'],
    ['Game log', '对局日志'],
    ['Open the whole log', '展开完整日志'],
    ['Close game log', '关闭对局日志'],
    ['Toggle search', '切换搜索'],
    ['Search events…', '搜索日志事件…'],
    ['Filter events', '筛选事件'],
    ['More actions', '更多操作'],
    ['Log actions', '日志操作'],
    ['Events', '事件'],
    ['Seen cards', '已见卡牌'],
    ['↓ New events', '↓ 新事件'],
    ['No events yet', '暂无日志事件'],
    ['Spells', '咒语'],
    ['Zones', '区域'],
    ['Misc', '其他'],
    ['You', '你'],
    ['Notices', '系统通知'],
    ['Essentials', '精简'],
    ['Turns, damage, life, outcomes', '仅回合、伤害、生命与胜负'],
    ['+ spells, combat, choices', '+ 咒语、战斗与抉择'],
    ['Verbose', '详细'],
    ['+ phases, shuffles, all chatter', '+ 阶段、洗牌与全部细节'],
    ['Copy as text', '复制为纯文本'],
    ['Copy as Markdown', '复制为 Markdown'],
    ['Game over', '对局结束'],
    ['Chat', '聊天'],
    ['Chat messages', '聊天记录'],
    ['The table is silent.', '牌桌目前很安静。'],
    ['Quick replies', '快捷短语'],
    ['Quick replies only', '仅允许快捷短语'],
    ['Good luck, have fun', '祝你好运，玩得开心'],
    ['Good game', '打得不错 (GG)'],
    ['Thanks', '谢谢'],
    ['Sorry', '抱歉'],
    ["I'm here", '我在'],
    ['Mute for this match', '本场比赛静音对方'],
    ['Muted for this match', '已在本场静音对方'],
    ['Unmute', '取消静音'],
    ['Reply', '回复'],
    ['Cancel reply', '取消回复'],
    ['Sideboarding', '换备中'],
    ['Choose commanders', '选择指挥官'],
    ['Move cards between your main deck and sideboard.', '在主牌与备牌之间调整卡牌。'],
    ['Basic lands', '基本地'],
    ['Peek at board', '查看牌桌'],
    ['Keep current', '保持当前牌表'],
    ['Withdraw', '撤回提交'],
    ['Discard changes', '放弃修改'],
    ['Submitted. Waiting for your opponent.', '已提交，等待对手完成换备。'],
    ['Submitted. Waiting for the other players.', '已提交，等待其他玩家完成换备。'],
    ['You are away', '你当前处于离开状态'],
    ['Waiting on you', '正在等待你的操作'],
    ['Stepped away', '暂时离开'],
    ['Still deciding', '仍在思考'],
    ['Are you still there?', '你还在吗？'],
    ['Last call', '最后警告'],
    ['Come back before the timer ends or you forfeit the match.', '请在倒计时结束前返回，否则将判负。'],
    ['Act before the timer ends or you forfeit the match.', '请在倒计时结束前操作，否则将判负。'],
    ['Match Record', '比赛战绩'],
    ['Victory', '胜利'],
    ['Defeat', '战败'],
    ['Game won.', '赢得本局。'],
    ['Game lost.', '输掉本局。'],
    ['Game drawn.', '本局平局。'],
    ["The game froze, so this match isn't counted.", '对局卡死，本场比赛不计成绩。'],
    ['Final turn', '最后回合'],
    ["You've been eliminated", '你已被淘汰'],
    ['Rematch', '再来一局'],
    ['Accept Rematch', '接受再来一局'],
    ['Waiting for your opponents to accept…', '等待对手接受再来一局…'],
    ['The rematch was declined.', '对方拒绝了再来一局。'],
    ['The rematch request was withdrawn.', '再来一局请求已撤回。'],
    // --- Long In-Game Hover Tooltips, Phase Help & Shortcut Descriptions ---
    [
      'The proceed key — passes priority, or confirms whatever the game is asking (blocks, damage, targets, selections).',
      '通用确认键 — 让过优先权，或确认当前操作（阻挡、伤害分配、指定目标、卡牌选择等）。',
    ],
    [
      'Auto-pass priority until your next combat. Can be pre-queued while waiting.',
      '自动让过优先权直到你的下个战斗阶段（等待时也可提前预约）。',
    ],
    ['Auto-pass priority until the end of this turn.', '自动让过优先权直到本回合结束。'],
    ['Auto-pass priority until the start of your next turn.', '自动让过优先权直到你下个回合开始。'],
    [
      'Auto-pass priority to the end step of the turn right before yours (the last window before your untap). Works in 2/3/4-player games.',
      '自动让过优先权直到你回合前的那个结束步骤（重置前最后一个响应窗口），支持 2/3/4 人局。',
    ],
    [
      'Auto-pass priority until an opponent casts a spell, activates or triggers an ability, attacks, or the nearest end step arrives, whichever comes first.',
      '自动让过优先权，直到对手施放咒语、起动/触发异能、宣告攻击，或到达最近的结束步骤（以先到者为准）。',
    ],
    ['Toggle auto-yield for the rest of the current turn.', '切换本回合剩余时间自动跳过。'],
    ['Toggle continuous auto-yield until you cancel it.', '切换持续自动跳过，直到手动取消。'],
    [
      'Pass priority repeatedly until the stack finishes resolving — stopping if an opponent adds to it, while your own triggers keep it going. Never skips a phase.',
      '持续让过优先权直到当前堆叠结算完毕（对手往堆叠加东西时会停下，自己的触发不会中断，且绝不跳过阶段）。',
    ],
    ['Only available while you hold priority over a non-empty stack', '仅在堆叠非空且你拥有优先权时可用'],
    ['My next turn', '我的下个回合'],
    ['This turn', '本回合'],
    ['Continuous', '持续跳过'],
    ['Stack', '当前堆叠'],
    ['Holding priority — click or press Ctrl+Shift to release', '正在保留优先权 — 点击或按 Ctrl+Shift 解除'],
    [
      'Holding priority, auto-yields paused — click or press Ctrl+Shift to release',
      '正在保留优先权（自动跳过已暂停）— 点击或按 Ctrl+Shift 解除',
    ],
    [
      'Hold priority — Ctrl+Shift to keep priority after you cast, pause auto-yields and order every graveyard batch',
      '保留优先权 — 按 Ctrl+Shift：施放后保持优先权、暂停自动跳过并手动排序入坟',
    ],
    ['Holding priority. Ctrl+Shift to release.', '正在保留优先权，按 Ctrl+Shift 解除。'],
    ['Paused while Hold Priority is on. Resumes when you release it.', '保留优先权期间已暂停，解除后自动恢复。'],
    ['Keep priority after you cast, and pause auto-yields', '施放后保持优先权，并暂停自动跳过'],
    [
      'Take back your last action — a land drop, an activation, a cast — whenever the engine says it is still reversible. Works mid-cast too: from a targeting, mode or payment prompt it rewinds the whole cast.',
      '撤回上一步可撤销的操作（下地、起动异能、施放咒语等）；施放中途选目标/模式/支付费用时也可整体撤回。',
    ],
    [
      'Declare every eligible attacker while declaring attackers. With several things to attack and nobody attacking yet, it first asks which one; once someone attacks, it adds everyone else.',
      '宣告攻击时一键选定全部可攻击生物（有多个可攻击对象且尚未进攻时先询问攻击目标）。',
    ],
    ['Alpha strike…', '全军进攻…'],
    ['Alpha', '全攻'],
    ['Alpha…', '全攻…'],
    [
      'Clear every attacker you have chosen while declaring attackers, or every block while declaring blockers.',
      '一键清空已选的所有攻击者或阻挡者。',
    ],
    [
      'Finish declaring attackers or blockers. Unset, the Pass / Confirm key does it. Set, this key does, and Pass / Confirm and F2 no longer do (Enter still does), so passing priority can never end your attack or your blocks by accident.',
      '确认攻击或阻挡。未绑定时由“让过/确认”键触发；绑定后仅此键与 Enter 生效，避免误按让过直接结束攻防。',
    ],
    ['Advance to the next phase', '推进至下一阶段'],
    ['Let the engine pick a legal payment for the cost being paid.', '由规则引擎自动选择合法法术力支付当前费用。'],
    ['Collapse an open prompt window to peek at the battlefield; press again to restore.', '收起当前提示窗口以查看战场，再按一次恢复。'],
    ['Hide recorded prompt', '隐藏操作提示'],
    ['Pin the card under the cursor to the detail panel (same as right-click).', '将鼠标悬停的卡牌固定到详情面板（同右键）。'],
    ['Menu — card size, decklist, settings, concede. Esc opens it, or right-click the board.', '菜单 — 卡图大小、牌表、设置、投降（按 Esc 或右键牌桌打开）。'],
    [
      'Two thumbs set the smallest and largest card size; cards auto-fit between them. Drag or use arrow keys. Double-click to reset.',
      '两个滑块分别设定最小和最大卡图尺寸，卡牌会在区间内自适应。可拖动或用方向键微调，双击重置。',
    ],
    ['Auto-yielded — priority passes automatically', '已自动跳过 — 将自动让过优先权'],
    ['Auto-yielding', '自动跳过中'],
    ["Or swipe the step up for the opponent's turn, down for yours.", '或向上滑动步骤设为对手回合停顿、向下滑动设为自己回合停顿。'],
    ['Untap all permanents.', '重置全部永久物。'],
    ['Trigger upkeep effects.', '触发维持步骤效应。'],
    ['Draw a card.', '抓一张牌。'],
    ['Combat begins.', '进入战斗阶段。'],
    ['First-strike damage.', '结算先攻伤害。'],
    ['Combat damage.', '结算战斗伤害。'],
    ['Combat ends.', '战斗阶段结束。'],
    ['End-of-turn triggers.', '触发回合结束效应。'],

    // --- Limited / Draft / Sealed Table UI ---
    ['Pack', '补充包'],
    ['Pick', '选牌'],
    ['Your pack', '当前补充包'],
    ['Your next pack', '下一包'],
    ['Your first pack', '第一包'],
    ['Waiting for a pack', '等待补充包传来'],
    ['Waiting for your next pack', '等待下一包传来'],
    ['Your picks', '已选卡牌'],
    ['Booster draft', '补充包轮抽'],
    ['Draft Complete', '轮抽完成'],
    ['Your Draft Pool', '你的轮抽牌池'],
    ['Sort pack', '排序补充包'],
    ['Pack order', '原始顺序'],
    ['Passes left', '向左传包'],
    ['Passes right', '向右传包'],
    ['Time is up; the server picks for you', '倒计时结束，系统已自动为你选牌'],
    ['auto-pick', '自动选牌'],
    ['to pick', '待选'],
    ['at most', '至多'],
    ['Choose a card', '选择一张牌'],
    ['Undo pick', '撤销选牌'],
    ['Undo your last pick (Ctrl+Z)', '撤销上一次选牌 (Ctrl+Z)'],
    ['Your last pack has been passed on, so that pick is final.', '上一包已经传给下家，该次选牌无法撤销。'],
    ['Bot seat · picks at once', 'AI 座位 · 立即选牌'],
    ['Left · a bot picks for this seat', '已离开 · 由 AI 接管选牌'],
    ['Your draft seat went to a bot', '你的轮抽座位已由 AI 接管'],
    ['Basic land in your deck', '套牌中的基本地'],
    ['40 or more', '已满 40 张'],
    ['Mainboard must be at least 40 cards', '主牌至少需要 40 张'],
    ['Draft pool', '轮抽牌池'],
    ['Sealed pool', '现开牌池'],
    ['Mana curve', '法术力曲线'],
    ['Colours', '颜色分布'],
    ['Deck-building time has ended', '构筑倒计时已结束'],
    ['time is up', '时间到'],
    ['Submit deck', '提交套牌'],
    ['Submitting…', '提交中…'],
    ['Register deck', '登记套牌'],
    ['Retry registration', '重试登记'],
    ['Registering…', '登记中…'],
    ['Save deck', '保存套牌'],
    ['Saving…', '保存中…'],
    ['Save to your decks', '保存到我的套牌库'],
    ['Save deck to my library', '将此套牌保存到套牌库'],
    ['Waiting for your opponent. The game starts as soon as they submit theirs.', '正在等待对手提交套牌，对方提交后将立刻开局。'],
    ["Everyone's ready · starting", '全员就绪 · 即将开始'],
    ['Other players ready', '其他玩家已就绪'],
    ['Opponent ready', '对手已就绪'],
    ['Other players editing…', '其他玩家构筑中…'],
    ['Opponent editing…', '对手构筑中…'],

    // --- Tournaments Detail View ---
    ['Pairings', '对阵表'],
    ['Standings', '排名榜'],
    ['Bracket', '淘汰赛对阵'],
    ['Top cut', '淘汰赛阶段'],
    ['Decklists', '牌表'],
    ['Points', '积分'],
    [
      "Standings in the order the server placed them: match points, then opponents' match-win percentage, then game-win percentage, then opponents' game-win percentage.",
      '排名按服务器计算顺序排列：场分 → 对手场胜率 (OMW%) → 局胜率 (GW%) → 对手局胜率 (OGW%)。',
    ],
    [
      "Ties break on OMW% (your opponents' match-win rate, not your own), then GW%, then OGW%; each opponent counts as at least 33%, and a bye is not an opponent.",
      '同分依次比较 OMW%（对手场胜率）、GW%、OGW%；每位对手胜率保底按 33% 计，轮空不计为对手。',
    ],
    ['No results yet. Standings appear once the first round reports.', '暂无成绩，首轮结束后将生成排名。'],
    ['Dropped', '已弃赛'],
    ['Disqualified', '已取消资格'],
    ['Result', '结果'],
    ['Actions', '操作'],
    ['Round to show', '查看轮次'],
    ['This round has not been paired yet. Tables appear the moment the pairing lands.', '本轮尚未配对，配对完成后将立即显示桌次。'],
    ['Repeat pairing', '重复对阵'],
    ['Round running over time', '本轮已超时'],
    ['You won', '你赢了'],
    ['You lost', '你输了'],
    ['Drawn', '平局'],
    ['Intentional draw', '协议平局 (ID)'],
    ['Intentional draw 0-0-3', '协议平局 0-0-3'],
    ['Draw 0-0-1', '平局 0-0-1'],
    ['Offer a draw', '提议平局'],
    ['Record the draw', '确认登记平局'],
    ['Correct a result', '修正结果'],
    ['Corrected result', '已修正的结果'],
    ['Custom count', '自定义比分'],
    ['No result yet', '暂无结果'],
    ['a double no-show', '双方均未到场'],
    ['closed without a result', '无结果关闭'],
    ['an intentional draw', '协议平局'],
    ['Bye', '轮空'],
    ['A bye.', '本轮轮空。'],
    ['You have a bye this round.', '你本轮轮空。'],
    ["It counts as a 2–0 win, three match points, and for nobody else's tiebreakers.", '计为 2–0 获胜并得 3 分，不计入其他玩家小分。'],
    ['Give a bye', '给予轮空'],
    ['Bye for', '轮空玩家'],
    ['Drop from event', '退出比赛'],
    ['Drop from event?', '确定退出本场赛事？'],
    [
      'You will not be paired again, and this cannot be undone. Your results stay, and your opponent this round is given the win.',
      '退赛后将不再参与后续配对且不可撤销；已有成绩保留，本轮对手将判胜。',
    ],
    ['You dropped from the event.', '你已退出本场赛事。'],
    ['Leave event', '离开赛事'],
    ['You left the event.', '你已离开本场赛事。'],
    ['Leave the waitlist', '退出候补名单'],
    ['You left the waitlist.', '你已退出候补名单。'],
    ['Drop disconnected players', '踢出掉线玩家'],
    ['Check in', '签到'],
    ['You are checked in.', '你已完成签到。'],
    ['Check-in is open.', '签到已开放。'],
    ['Not checked in at the start: dropped.', '开赛前未签到将被自动退赛。'],
    ['The organizer will open check-in before the start.', '主办方将在开赛前开放签到。'],
    ['Players not checked in at the start are dropped.', '开赛前未签到的玩家将被自动退赛。'],
    ['Open check-in now', '立即开放签到'],
    ['Checked in', '已签到'],
    ['Checking in…', '签到中…'],
    [
      "Press I'm here when you are ready to play. The game starts once you both have; having this page open does not count.",
      '准备好对战后请点击“我在”。双方确认后对局自动开始（仅打开页面不算签到）。',
    ],
    ['The check-in clock is stopped.', '签到倒计时已暂停。'],
    ['The seat deadline has passed', '入座截止时间已过'],
    ['Report a problem with this table', '反馈此桌问题'],
    ['Report a problem with the event', '反馈此赛事问题'],
    ['What kind of problem', '问题类型'],
    ['Wrong result', '比分登记错误'],
    ['Opponent not responding', '对手无响应'],
    ['Technical problem', '技术故障'],
    ['Conduct', '不当行为'],
    ['Something else', '其他问题'],
    ['Reports', '反馈列表'],
    ['Elimination bracket', '单淘汰对阵图'],
    ['Swiss', '瑞士轮'],
    ['Round robin', '循环赛'],
    ['The bracket is drawn from every player when the event starts.', '淘汰赛对阵图将在赛事开始时自动生成。'],
    ['To be decided', '待定'],
    ['Champion', '冠军'],
    ['Registration', '报名'],
    ['Sign-ups open', '开放报名中'],
    ['Joining…', '加入中…'],
    ['Join late', '迟到补报'],
    ['Entry code', '参赛邀请码'],
    ['From the organizer, or in the link they shared.', '由主办方提供，或包含在分享链接中。'],
    ['An entry code from the organizer.', '输入主办方提供的邀请码。'],
    ['Entry code options', '邀请码选项'],
    ['Make a new code', '重新生成邀请码'],
    ['The old code and every link with it stop working.', '旧邀请码及对应链接将立即失效。'],
    ['You are in.', '报名成功。'],
    ['You are on the waitlist.', '你已进入候补名单。'],
    ['Who can enter', '参赛权限'],

    // --- Profile, 404, Connection & Invite Error Banners ---
    ['The link may be old, or what it pointed to was deleted.', '该链接可能已过期，或指向的内容已被删除。'],
    ['Rated matches', '排位场次'],
    ['Record · win rate', '战绩 · 胜率'],
    ['Win streak', '连胜'],
    ['best', '最高'],
    ['No ranked matches yet. Your record appears after your first rated match.', '暂无排位对局，完成首场排位后将显示战绩。'],
    ["This player hasn't finished a ranked match yet.", '该玩家尚未完成任何排位对局。'],
    ['Unranked', '未定级'],
    ['on the ladder', '（天梯排名）'],
    ['Peak', '历史最高'],
    ['Recent matches', '近期对局'],
    ['Tournament results', '赛事成绩'],
    ['Pinned badges', '展示徽章'],
    ['Earned badges', '已获徽章'],
    ['Badges', '徽章'],
    ['Administrator', '管理员'],
    ['Friend request sent', '已发送好友请求'],
    ['Message', '发消息'],
    ['Remove friend', '删除好友'],
    ['Block', '屏蔽'],
    ['Report…', '举报…'],
    [
      'Connection interrupted — reconnecting… your seat is held for the grace period.',
      '网络连接中断 — 正在重连… 保护期内将为你保留座位。',
    ],
    [
      'Connection interrupted — reconnecting. Your seat is held for the grace period.',
      '网络连接中断，正在重连。保护期内将为你保留座位。',
    ],
    ['— waiting for them to reconnect', '— 等待对方重连'],
    ['— concedes in', '— 判负倒计时'],
    [
      'Your action could not reach this game. Refresh the page to reconnect, then try again.',
      '你的操作未能送达服务器，请刷新页面重连后重试。',
    ],
    ['That action was not accepted. Please try again.', '该操作未被接受，请重试。'],
    ['Connection restricted', '连接受限'],
    ['That table is full', '该房间已满员'],
    ['Every seat is taken.', '所有座位都已被占用。'],
    ['No table matches that invite code', '未找到匹配此邀请码的房间'],
    ['The code may be mistyped, or the table may have closed.', '邀请码可能有误，或该房间已关闭。'],
    ['Lobby not found with that invite code', '未找到对应邀请码的房间'],
    ['An invite code is 4 to 16 letters and digits, or the whole invite link.', '邀请码为 4~16 位字母数字，或直接粘贴完整邀请链接。'],
    ['That table has already started', '该房间已开始游戏'],
    ['Ask the host for a new invite link when they open the next one.', '请待房主开启下一局后获取新的邀请链接。'],
    ['That is a practice table', '这是一个人机练习房间'],
    ['The second seat belongs to a bot, so there is no room for a guest.', '另一个座位由 AI 占用，无法加入其他玩家。'],
    ["You're still in another game", '你仍在另一局对战中'],
    ['Finish or concede it, then open the invite link again.', '请先结束或投降当前对局，再重新打开邀请链接。'],
    ['Could not join that table', '无法加入该房间'],
    ['Something went wrong reaching the table.', '连接房间时出错。'],

    ['OK', '确定'],
    ['Close', '关闭'],
    ['Save', '保存'],
    ['Yes', '是'],
    ['No', '否'],
    ['Edit', '编辑'],
    ['Create', '创建'],
    ['Submit', '提交'],
    ['Continue', '继续'],
    ['Loading…', '加载中…'],
    ['Watch replay', '观看本场录像'],
    ['Return to Lobby', '返回大厅'],

    // --- Loop Shortcuts, In-Game Status Badges, Idle/Forfeit, Zone Pop-outs & Replay Player ---
    ['proposes a loop shortcut: repeat', '提议执行循环捷径：重复'],
    ['Enter 1 to act after the first iteration.', '输入 1 表示在第 1 次循环后立即介入操作。'],
    ['It has already been shortened to 1 iteration — accept it or let it run.', '已缩短至仅 1 次循环 — 请选择接受或让其执行。'],
    ['Repeat count too high, must be less than 20', '重复次数过高，需小于 20 次'],
    ['Everyone has agreed.', '全员已同意。'],
    ['Your turn to answer. You are the last to be asked.', '轮到你表态（你是最后一位需确认的玩家）。'],
    ['Your clock is running until you answer.', '在你回复前，你的对局计时将继续扣除。'],
    [
      'Your clock is running, and it runs out before this accepts itself — answer to keep playing.',
      '你的计时将在自动接受前耗尽 — 请尽快回复以继续对局。',
    ],
    ['Nothing decided', '尚未决定'],

    ['ATTACKING', '进攻中'],
    ['BLOCKING', '阻挡中'],
    ['BLOCKED BY', '被阻挡'],
    ['TARGETING', '指定目标中'],
    ['PHASED OUT', '已跃离'],
    ['Phased out', '已跃离'],
    ['Transformed', '已转化'],
    ['Summoning sick', '召唤失调'],
    ['Summoning sick — cannot attack', '召唤失调 — 无法攻击'],
    ['Must attack', '必须进攻'],
    ['Must attack.', '必须进攻。'],
    ['Combat · Divide Damage', '战斗 · 分配伤害'],
    ['ASSIGNED DAMAGE', '已分配伤害'],
    ['PREVENT', '防止'],
    ['KEYWORDS', '异能关键词'],
    ['Keywords', '异能关键词'],
    ['Keyword', '异能关键词'],
    ['Keyword abilities', '关键词异能'],
    ['COUNTERS', '指示物'],
    ['Counters', '指示物'],
    ['damage this turn', '本回合已受伤害'],
    ['Deathtouch · 1 is lethal', '死触 · 1 点伤害即致命'],
    ['Trample · every blocker must be lethal to spill over', '践踏 · 需对每个阻挡者分配致命伤害后才可穿透'],
    ['Reset damage assignment', '重置伤害分配'],
    ['(Mana will be lost!)', '（多余法术力将流失！）'],
    ['Click your plate to pay 2 life', '点击你的生命铭牌以支付 2 点生命'],
    ['Send every eligible creature at one target you pick next', '让全部可攻击生物集中进攻你接下来选定的目标'],
    ['Alpha at target…', '集火进攻目标…'],
    ['Clear all attackers', '清空所有攻击者'],
    ['face down', '牌面朝下'],
    ['face down in exile', '牌面朝下放逐'],
    ['face up in exile', '牌面朝上放逐'],
    ['Show face-down', '查看牌背'],
    ['Chosen values', '已选定项'],
    ['One ability from this card is on the stack', '此牌有 1 个异能在堆叠上'],
    ['On stack', '在堆叠上'],
    ['(can be activated)', '（可起动）'],
    ['Monarch — draw a card at your end step', '君主 — 在你结束步骤开始时抓一张牌'],
    ['Initiative — venture further into Undercity at your upkeep', '先制权 — 在你维持开始时深入探索地底城'],
    ["City's Blessing — 10 or more permanents control the city", '都市祝福 — 操控十个或更多永久物即可获得'],
    [
      'An enduring story — you kept three or more artifacts, legendaries, and/or Sagas',
      '长存故事 — 你保留了至少三个神器、传奇永久物或传纪',
    ],
    ['The Ring tempts you', '魔戒引诱你'],

    ['Come back to the game or you forfeit the match.', '请返回对局，否则将直接判负。'],
    ['Act now or you forfeit the match.', '请立即操作，否则将直接判负。'],
    ['Take an action or you forfeit the match.', '请进行操作，否则将直接判负。'],
    ['If the timer ends, they forfeit automatically.', '倒计时结束时对方将自动判负。'],
    ['If the timer ends, they forfeit the match.', '倒计时结束时对方将直接判负。'],
    ['Your opponent', '你的对手'],
    ['You left this game', '你已离开本局对战'],
    ['Leave this game?', '确定离开本局对战？'],
    ['Return to the game', '回到对局'],
    ['Stop spectating', '退出观战'],
    ['Spectating', '观战中'],
    [
      'Detach this zone into a movable, resizable window you can keep open during your turn',
      '将此区域拆出为可拖动、可缩放的独立浮窗，回合中可常驻查看',
    ],
    ['Send to the floating tracker', '发送到悬浮追踪窗'],
    ['Shared across all zone pop-outs & the reveal tracker.', '适用于全部区域独立浮窗与展示牌追踪窗。'],
    ['Drag to resize · double-click to reset', '拖动调整尺寸 · 双击恢复默认'],
    ['Drag, click, or use arrow keys to resize. Double-click to reset.', '拖动、点击或按方向键调整尺寸，双击恢复默认。'],
    [
      'Drag down to shrink. Drag up to grow. Double-tap to reset. Use arrow keys to resize or Home to reset.',
      '下拉缩小、上拉放大，双击重置；也可用方向键微调或按 Home 重置。',
    ],
    ['Keep pulling to tuck the hand', '继续下拉以收起手牌'],
    ['Move to decision panel (Esc)', '切换至决策面板 (Esc)'],
    ['Open the decisions list.', '打开决策列表。'],
    ['Hide (the log keeps it)', '隐藏（日志中仍会保留）'],
    ['Hidden from your opponent. Only you may look.', '对对手隐藏，仅你可见。'],
    ['Reveal notes stay', '保留展示提示'],
    [
      'Reveals, discards and scries beside the board. They hold while you point at them.',
      '在牌桌旁显示公开、弃牌与占卜记录，鼠标悬停时保持停留。',
    ],
    ['Whatever was played this turn stays seen.', '本回合使用过的牌将保持可见。'],
    ['Remove this reveal', '移除此条展示记录'],
    ['Move chat window. Use arrow keys to reposition.', '移动聊天窗口（可用方向键调整位置）。'],
    ['Resize chat window. Use arrow keys to resize.', '缩放聊天窗口（可用方向键调整尺寸）。'],
    ['Close chat', '关闭聊天'],
    ['Close decklist', '关闭牌表'],
    ['Close preview', '关闭预览'],
    ['Look at this card', '查看此牌'],
    [
      'The game has started; a forfeit clock runs against whichever seat it is waiting on. The countdown is on the board.',
      '对局已开始，当前被等待的座位正在进行判负倒计时（见牌桌上方）。',
    ],
    ['Could not join spectate session.', '无法加入观战。'],
    ['Could not reconnect to game. The game may have ended.', '无法重连到对局，该局可能已经结束。'],
    ['This game could not be loaded.', '无法加载该对局。'],
    ['This game has ended and can no longer be resumed.', '该对局已结束，无法继续。'],
    ['This game has ended.', '该对局已结束。'],
    ['Timed out waiting for game state.', '等待对局状态超时。'],
    ['Load failed', '加载失败'],
    ['Copy diagnostics', '复制诊断信息'],

    ['Next frame', '下一帧'],
    ['Previous frame', '上一帧'],
    ['Next decision', '下一个决策点'],
    ['Previous decision', '上一个决策点'],
    ['Next decision (Shift+→)', '下一个决策点 (Shift+→)'],
    ['Previous decision (Shift+←)', '上一个决策点 (Shift+←)'],
    ['Replay shortcuts', '录像快捷键'],
    ['Replay not found', '未找到该录像'],
    ['Player view', '玩家视角'],
    ['View mode', '查看模式'],
    ['Recorded actions', '已记录操作'],
    ['Recorded perspectives', '已记录视角'],
    ['No available perspective', '暂无可用视角'],
    ['No decisions', '无决策记录'],
    ['No decisions were recorded.', '本段录像未记录到决策点。'],
    ['No actions or events were captured in this perspective.', '该视角下未记录到任何操作或事件。'],
    ['No part of the match was recorded.', '本场比赛未保存录像数据。'],
    ['This recording contains no board frames.', '该录像中不包含牌桌画面帧。'],
    ['This recording cannot be drawn', '无法渲染该录像画面'],
    [
      'The recorded board is damaged. Other player views may still be available.',
      '当前视角的牌桌记录已损坏，可尝试切换其他玩家视角。',
    ],
    [
      'Recorded on an older version of Endstep. Some board details may look different.',
      '该录像录制自旧版 Endstep，部分牌桌细节显示可能略有差异。',
    ],
    ['Recorded perspectives become reviewable after the match ends.', '对局结束后方可回看各玩家视角。'],
    [
      'The match is still being recorded. Player views become available after it ends.',
      '比赛仍在录制中，结束后将开放玩家视角回看。',
    ],
    ['This perspective is no longer available.', '该视角已不可用。'],
    ['About this recording', '关于此录像'],
    ['Loading match recording…', '正在加载对局录像…'],
    ['The match recording could not be loaded.', '无法加载对局录像。'],
    ["Couldn't load the replay", '无法加载录像'],
    ["This replay can't be opened", '无法打开此录像'],
    ['This replay has nothing to show', '此录像无内容可显示'],
    ['This replay is too large to open', '此录像文件过大，无法打开'],
    ['This file is too large to be a replay.', '该文件体积过大，不是有效的录像文件。'],
    ["It's larger than the viewer can open.", '文件超出录像播放器支持的大小上限。'],
    ['The replay file is damaged.', '录像文件已损坏。'],
    ["This replay file is damaged and can't be opened.", '录像文件已损坏，无法打开。'],
    ['This replay needs a newer version of Endstep', '此录像需要更新版本的 Endstep 才能打开'],
    [
      'This replay was saved by a newer version of Endstep. Reload the page to update, then try again.',
      '此录像由更高版本的 Endstep 保存，请刷新页面更新后重试。',
    ],
    ['This replay is from a version of Endstep that can no longer be opened.', '此录像来自已停止兼容的旧版 Endstep，无法打开。'],
    [
      "Replay files aren't kept after the page reloads. Choose it again to keep watching.",
      '刷新页面后本地录像不会保留，请重新选择文件继续观看。',
    ],
    ['Open the file again', '重新打开文件'],
    ['Drop the file to open the replay', '松开鼠标以打开录像文件'],
    ['Back to replays', '返回录像列表'],
    ['That replay was already deleted.', '该录像已被删除。'],
    ['It may have been deleted or passed the keep limit.', '该录像可能已被删除，或超出了保留数量上限。'],
    ['Wait crosses a recording gap.', '等待时段跨越了录像中断区间。'],
    ['Board at', '当前牌桌时刻'],

    // --- Comprehensive TableView (Lobby / Room) Additions ---
    ['Casual games', '休闲对战'],
    ['Bring a deck. Banlist applies.', '自带套牌，适用赛制禁牌表。'],
    ['Competitive 1v1 Commander, 20 life.', '竞技 1v1 指挥官，20 点起始生命。'],
    ['No deck, random creatures each turn.', '无需套牌，每回合随机召唤生物。'],
    ['Open packs, pick cards, pass left.', '开包、选牌、向左传包。'],
    ['Open six packs, build a 40-card deck.', '开启六包补充包，构筑 40 张套牌。'],
    ['Draft packs', '轮抽补充包'],
    ['Sealed packs', '现开补充包'],
    ['All packs', '全部补充包'],
    ['A set per pack', '每包单独选系列'],
    ['Every pack from a different set', '每包来自不同系列'],
    ['One random set for the whole draft', '整场轮抽随机一个系列'],
    ['Same set for every pack', '所有补充包使用同一系列'],
    ['Set for every pack', '统一指定补充包系列'],
    ['All sets A–Z', '全部系列 (A–Z)'],
    ['Search sets', '搜索系列'],
    ['Sets', '系列'],
    ['Packs', '补充包'],
    ['Cards from a printed set, gathered into packs', '按指定官方系列模拟生成补充包'],
    ['Chaos theme', '混沌主题'],
    ['Choose a cube', '选择一个 Cube'],
    ['Build a cube', '新建 Cube'],
    ['Search cubes', '搜索 Cube'],
    ['You have no cube yet.', '你还没有创建 Cube。'],
    ['The host is choosing a cube', '房主正在选择 Cube'],
    ['The host is choosing', '房主正在设置'],
    ['Choose its deck', '选择其套牌'],
    ["Choose the bots' decks", '选择人机使用的套牌'],
    ['Choose the shared deck', '选择共享牌库'],
    ['Choosing a deck', '正在选择套牌'],
    ['Chosen by the host', '由房主选定'],
    ['Shared deck', '共享牌库'],
    ["The AI's deck", 'AI 的套牌'],
    ["The AI can't pilot", 'AI 暂无法操控'],
    ['Passes every turn · mirrors your deck', '每回合自动让过 · 镜像你的套牌'],
    ['Auto-pilot', '自动托管'],
    ['Change game', '切换模式'],
    ['Table name', '房间名称'],
    ['Table talk messages', '房间聊天记录'],
    ['Watching this table', '正在旁观此房间'],
    ['This table', '当前房间'],
    ['From a table', '来自房间'],
    ['Remove from table', '移出房间'],
    ['Full profile', '完整主页'],
    ['Opponent', '对手'],
    ['Recent', '最近'],
    ['Starting…', '正在启动…'],
    ['One moment', '请稍候'],
    ['Trying again…', '正在重试…'],
    ['Needs a second player.', '需要第二位玩家加入。'],
    ['Needs a second player. Started before one sits, the games are casual.', '需要第二位玩家；在对手入座前开始将视为休闲局。'],
    ['No ranked season is running, so nothing rates right now.', '当前暂无进行中的排位赛季，本局不计积分。'],
    ['This format has no ranked ladder right now.', '此赛制当前未开放排位天梯。'],
    ['Ranked needs a claimed account name, not a guest one.', '排位赛需要正式账号，游客账号无法参与。'],
    ['Ranked opens once your account is 3 days old and has finished 3 matches.', '账号注册满 3 天且完成 3 场对局后将解锁排位赛。'],
    ['Set a password or link Discord, and this table will count toward your rating.', '设置密码或绑定 Discord 后，此房间即可计入排位积分。'],
    ['One of the seats cannot play ranked, so this match will not count.', '房间内有座位暂不满足排位资格，本场不计积分。'],
    ["This table's settings put it outside ranked, so it will not count.", '当前房间自定义设置不符合排位规范，本场不计积分。'],
    ['Both chairs are the same account, so there is nothing to rate.', '双方为同一账号，本局不计排位积分。'],
    ['Your account cannot play ranked at the moment.', '你的账号目前暂无法进行排位对战。'],
    ['Game 1 is starting', '第 1 局即将开始'],
    ['The draft is starting', '轮抽即将开始'],
    ['The packs are opening', '正在开启补充包'],
    ['The host closed the table.', '房主已关闭该房间。'],
    ['The host removed you from the table.', '房主已将你移出房间。'],
    ['They leave this table.', '对方将离开此房间。'],
    ['You leave this table.', '你将离开此房间。'],
    ["You left the table — you've blocked someone sitting at it.", '你已离开该房间（房间内有你屏蔽的玩家）。'],
    ["Decks are built from each player's sealed pool.", '每位玩家将使用各自的现开牌池构筑套牌。'],
    ['Decks are drafted during play.', '套牌将在轮抽过程中现场抽取构筑。'],
    ['This table has custom draft settings. Reset them before starting.', '此房间包含自定义轮抽配置，请先重置后再开始。'],
    ['The decks chosen at this table are cleared, and everyone chooses again.', '本房间已选套牌已清空，请所有玩家重新选择。'],
    ['Dandân mulligan', '丹丹调度规则'],
    ['Anything goes', '无限制规则'],
    ['Chat is offline.', '聊天服务当前离线。'],
    ['Lobby not found', '未找到该房间'],
    ['Mode not loaded', '模式加载失败'],
    ['Not loaded', '尚未加载'],
    ['What a missed deadline costs', '超时未到的处罚说明'],
    [
      'Leaving early or missing the deadline pauses matchmaking: 1 minute at first, doubling with each repeat, up to 30 minutes.',
      '提前退局或错过入座截止时间将触发匹配冷却：首次 1 分钟，累犯翻倍，最高 30 分钟。',
    ],
    ["Couldn't change the bot.", '无法更改人机设置。'],
    ["Couldn't clear the deck.", '无法清除已选套牌。'],
    ["Couldn't copy the invite link — copy it manually.", '无法自动复制邀请链接，请手动复制。'],
    ["Couldn't keep the deck.", '无法保留当前套牌。'],
    ["Couldn't send the request.", '发送请求失败。'],
    ["Couldn't set the deck.", '设置套牌失败。'],
    ["Couldn't unblock.", '取消屏蔽失败。'],
    ['Deck building time not saved.', '构筑时长设置未保存。'],
    ['Failed to add the bot', '添加人机失败'],
    ['Failed to begin match', '开始对局失败'],
    ['Failed to block that player', '屏蔽该玩家失败'],
    ['Failed to change format', '切换赛制失败'],
    ['Failed to close the table', '关闭房间失败'],
    ['Failed to leave the table', '离开房间失败'],
    ['Failed to remove that player', '移出玩家失败'],
    ['Failed to remove the bot', '移除人机失败'],
    ['Failed to rename the table', '重命名房间失败'],
    ['Failed to set cube', '设置 Cube 失败'],
    ['Failed to set draft variant', '设置轮抽变体失败'],
    ['Failed to set pod size', '设置房间人数失败'],
    ['Failed to set shared deck', '设置共享牌库失败'],
    ['Failed to start draft', '开启轮抽失败'],
    ['Failed to start sealed', '开启现开失败'],
    ['Failed to update bot seats', '更新人机座位失败'],
    ['Failed to update cheats setting', '更新作弊工具开关失败'],
    ['Failed to update clock', '更新计时设置失败'],
    ['Failed to update format', '更新赛制失败'],
    ['Failed to update game rule', '更新对局规则失败'],
    ['Failed to update match length', '更新局制失败'],
    ['Failed to update mulligan rule', '更新调度规则失败'],
    ['Failed to update pack settings', '更新补充包设置失败'],
    ['Failed to update rewind setting', '更新悔棋设置失败'],
    ['Failed to update spectator setting', '更新观战设置失败'],
    ['Failed to update the pick timer', '更新选牌限时失败'],
    ['Failed to update visibility', '更新可见性失败'],

    // --- Play Lobby, Social, Report, Support & Global (main) Additions ---
    ['(current)', '（当前）'],
    [': Rated games only. Your ladder rating moves.', '：仅限排位局，将结算天梯积分变动。'],
    [': Rated or unrated, whichever pairs first.', '：排位与休闲不限，优先匹配最快对局。'],
    [': Unrated games only. Nothing is at stake.', '：仅限休闲局，不影响排位积分。'],
    ['A gold frame for your profile picture', '专属金色头像框'],
    ['An ornate violet frame for your profile picture', '专属华丽紫晶头像框'],
    ['A supporter name colour and sigil', '赞助者专属昵称配色与徽标'],
    [
      'All tiers include a custom profile picture and the option to display an achievement badge beside your name.',
      '所有赞助档位均支持自定义上传头像，并可在昵称旁佩戴成就徽章。',
    ],
    ['Add Endstep to your home screen for a full-screen, app-like table.', '将 Endstep 添加到主屏幕，享受全屏应用级牌桌体验。'],
    ['Add it to your home screen for a full-screen table.', '添加到主屏幕即可全屏开局。'],
    ['Add to Home Screen', '添加到主屏幕'],
    ['Admin', '管理员'],
    ['Against you', '与你交手'],
    ['All updates', '全部更新日志'],
    ['Also in the log', '日志中亦有记录'],
    ['An unclaimed seat is a match loss.', '逾期未入座将直接判负。'],
    ['Announcement', '系统公告'],
    ['Any clock', '任意计时'],
    ['Any deck', '任意套牌'],
    ['Anything a moderator should know', '需要管理员了解的补充信息'],
    ['At the limit', '已达上限'],
    ['Back to conversations', '返回会话列表'],
    ['Back to top', '回到顶部'],
    ['Being rated', '正在结算积分'],
    ['Booster Draft', '补充包轮抽'],
    ['Winston Draft', '温斯顿轮抽'],
    ["Rich Man's Draft", '富豪轮抽'],
    ['Pod draft', '多人桌轮抽'],
    ['Ranked Draft', '排位轮抽'],
    ['Browse tables', '浏览公开房间'],
    ["Casual games only — ranked uses the ladder's clock.", '仅限休闲局生效（排位赛统一采用天梯计时）。'],
    ["Ranked's clock is fixed by its ladder, so this doesn't apply.", '排位赛计时由天梯统一规定，此项不生效。'],
    ['Abusive or hateful messages', '辱骂或仇恨言论'],
    ['Cheating or colluding', '作弊或串通刷分'],
    ['Commander bracket dispute', '指挥官强度分级争议'],
    ['Offensive name or picture', '违规昵称或头像'],
    ['Stalling or leaving games', '恶意拖延或挂机退局'],
    ['Slow play is not stalling.', '正常慢打不算恶意拖延。'],
    ['I understand that slow play is not stalling', '我了解正常慢打不属于恶意拖延'],
    ['Choose emoji', '选择表情'],
    ['Emoji chooser', '表情选择器'],
    ['Emoji', '表情'],
    ['Search emoji', '搜索表情'],
    ['Search emoji…', '搜索表情…'],
    ['No emoji found.', '未找到对应表情。'],
    ['No emoji match.', '没有匹配的表情。'],
    ['Choose the match this happened in, or Not about a specific match.', '请选择事发对局，或选择“不针对特定对局”。'],
    [
      'Choose the match this happened in, or Not about a specific match. Its recording can be kept for staff review.',
      '请选择事发对局，或选择“不针对特定对局”（对应录像将被保留供核查）。',
    ],
    ['Choose the match this happened in.', '请选择事发对局。'],
    ['Choose the match this happened in. Available recordings can be kept for staff review.', '请选择事发对局（可用录像将被保留供核查）。'],
    ['Choose the match…', '选择对局…'],
    ['Choose what happened.', '请选择问题类型。'],
    ['Describe it first.', '请先填写问题描述。'],
    ['Say what happened.', '请说明具体情况。'],
    ['What happened', '事发经过'],
    ['Not about a specific match', '不针对特定对局'],
    ['Related match', '关联对局'],
    ['Add details for the moderators', '补充供管理员核查的细节'],
    ['Add details or screenshots to this report. Moderators may reply here.', '可在此补充文字或截图，管理员可能会直接在此回复。'],
    ['Add screenshots', '添加截图'],
    ['Screenshots to send', '待发送的截图'],
    ['Images to send', '待发送的图片'],
    ['Paste a screenshot with Ctrl+V.', '可用 Ctrl+V 直接粘贴截图。'],
    ['Taking a screenshot…', '正在截取页面截图…'],
    ['Sending screenshots…', '正在上传截图…'],
    ['This page', '当前页面'],
    ['Clear and reload', '清空缓存并刷新'],
    ['Clear search', '清除搜索'],
    ['Clear selection', '清除选择'],
    ['Clearing…', '正在清理…'],
    ['Code or invite link', '房间邀请码或完整链接'],
    ['Community and help', '社区与帮助'],
    ['Conceding…', '正在投降…'],
    ['Copied the message.', '消息已复制。'],
    ['Copy text', '复制文本'],
    ["Couldn't check this game. Try again.", '无法检查该对局状态，请重试。'],
    ["Couldn't copy here. Select the link instead.", '无法自动复制，请手动选中链接复制。'],
    ["Couldn't copy here. Select the text instead.", '无法自动复制，请手动选中文本复制。'],
    ["Couldn't copy the link.", '复制链接失败。'],
    ["Couldn't copy the message.", '复制消息失败。'],
    ["Couldn't join the queue", '加入匹配队列失败'],
    ["Couldn't leave the queue", '退出匹配队列失败'],
    ["Couldn't remove that report from your list.", '无法将该反馈从列表移除。'],
    ["Couldn't save your pinned formats. They are as they were.", '保存固定赛制失败，已恢复原样。'],
    ["Couldn't send the report. Try again.", '提交反馈失败，请重试。'],
    ['Counted from your ladder score in each ticked format:', '根据所选赛制的天梯积分范围匹配：'],
    ['Creating…', '正在创建…'],
    ['Deleted player', '已注销玩家'],
    ['Design note', '设计说明'],
    ['Design notes', '设计说明'],
    ['Development log', '开发日志'],
    ['Dismissed.', '已关闭。'],
    ['Earlier', '更早'],
    ['Either stakes', '排位/休闲均可'],
    ['Enable', '启用'],
    ['Enable notifications', '开启桌面通知'],
    ['Endstep Moderation', 'Endstep 管理团队'],
    ['Endstep hit an unexpected error and couldn\'t continue. Going home usually clears it.', 'Endstep 遇到意外错误无法继续，返回首页通常可恢复。'],
    ["Endstep still can't load this page", 'Endstep 仍无法加载此页面'],
    ["Endstep will clear this device's stored copy of the app and load it again.", 'Endstep 将清理本机缓存的应用副本并重新加载。'],
    ['Failed to block. Try again.', '屏蔽失败，请重试。'],
    ['Failed to join lobby', '加入房间失败'],
    ['Failed to open table', '创建房间失败'],
    ['Find a friend or a conversation', '搜索好友或聊天会话'],
    ['Find a game, report a bug, talk Magic.', '约战找局、反馈 Bug、交流万智牌。'],
    ['Finishing matches brings the cost of leaving back down.', '正常完赛会逐步降低退赛扣分惩罚。'],
    ['Friend request', '好友请求'],
    ['Full platform announcement details.', '查看完整平台公告详情。'],
    ['Get notified', '接收提醒'],
    ['Go Home', '返回首页'],
    ['Go to the home page', '前往首页'],
    ['Go to the table', '前往房间'],
    ['Go →', '前往 →'],
    ['In queue', '匹配中'],
    ['Queue', '匹配队列'],
    ['Players in the queue', '排队中的玩家'],
    ['Join the Discord', '加入 Discord 社区'],
    ['Manage on Patreon', '前往 Patreon 管理'],
    ['Patreon and Discord', 'Patreon 与 Discord'],
    ['Kept the report on your list.', '已将该反馈保留在列表中。'],
    ['Know when a player joins your table or your game starts — even on another tab.', '即使切换到了其他标签页，有人入座或对局开始时也会及时提醒。'],
    ['Leaving again before your free leave returns costs rating.', '在免费弃赛次数恢复前再次放弃本轮将扣除积分。'],
    ['Leaving ends the match. The cards you were dealt for it are saved to your decks.', '放弃将结束本场对局，你抽到的牌池已自动保存到套牌库。'],
    ['Leaving now costs less than one rating point.', '现在放弃扣除的积分不足 1 分。'],
    ['Leaving now costs no rating. It uses your free leave.', '现在放弃不扣分（消耗本次免费弃赛机会）。'],
    ['Your free leave comes back once you go a while without leaving.', '保持一段时间不提前放弃后，免费弃赛机会将自动恢复。'],
    ['Length and stakes for this format', '此赛制的局制与性质'],
    ['Live', '进行中'],
    ['Live games', '实时对局'],
    ['Load earlier', '加载更早消息'],
    ['Load older', '加载更早记录'],
    ['Load older conversations', '加载更早会话'],
    ['Loading', '加载中'],
    ['Loading conversations…', '正在加载会话…'],
    ['Loading profile…', '正在加载主页…'],
    ['Loading recent matches…', '正在加载近期对局…'],
    ['Loading tables…', '正在加载房间列表…'],
    ['Loading your report…', '正在加载你的反馈…'],
    ['Maintenance notice', '维护通知'],
    ['Match in progress', '对局进行中'],
    ['Matchmaking is paused.', '匹配已暂时暂停。'],
    ['Message a player from the Friends rail or their profile.', '可从好友栏或对方个人主页发起私信。'],
    ['Message failed to send.', '消息发送失败。'],
    ['Message not sent.', '消息未发送。'],
    ['Message not sent. Try again.', '消息发送失败，请重试。'],
    ['Message…', '输入消息…'],
    ['Messages', '消息'],
    ['Moderators read it, with the message attached. They are not told who sent the report.', '管理员会连同该条消息一并查阅，且不会向被举报人透露举报者身份。'],
    ['Monthly roundup', '月度更新汇总'],
    ['More', '更多'],
    ['More pages', '更多页面'],
    ['Mulligan or keep', '选择保留或调度'],
    ['New', '新'],
    ['New games are paused for a moment.', '系统正短暂暂停新开对局，请稍候。'],
    ['New message', '新消息'],
    ['Next steps', '下一步'],
    ['No conversations yet.', '暂无聊天会话。'],
    ['No match', '无对局'],
    ['No messages yet.', '暂无消息。'],
    ['No messages yet. Say hello.', '暂无消息，打个招呼吧。'],
    ['No recent matches found. You can still send this report.', '未找到近期对局，但你仍可直接提交此反馈。'],
    ['No updates yet.', '暂无更新。'],
    ['Not now', '暂不'],
    ['Not sent.', '未发送。'],
    ['Nothing to preview.', '暂无可预览内容。'],
    ['Pasted image', '已粘贴图片'],
    ['Pay mana', '支付法术力'],
    ['Pick in your draft soon, or your seat goes to a bot', '请尽快完成轮抽选牌，否则座位将由 AI 接管'],
    ['Pin to Play', '固定到对战页'],
    ['Preview', '预览'],
    ['Profile unavailable.', '无法查看个人主页。'],
    ['Reading the invite', '正在解析邀请链接'],
    ['Recent matches could not be loaded. You can still send this report.', '近期对局加载失败，你仍可直接提交此反馈。'],
    ["Reloading didn't fix it", '刷新未能解决问题'],
    ['Removed the report from your list. The staff still have it, and a reply brings it back.', '已从列表中隐藏该反馈（管理员仍可查看，若有回复将重新显示）。'],
    ['Request sent', '好友请求已发送'],
    ['Retry', '重试'],
    ['Search your decks', '搜索你的套牌'],
    ['Sending…', '发送中…'],
    ['Share', '分享'],
    ['Sideboard your deck', '调整备牌'],
    ['Sign in to add friends.', '登录后即可添加好友。'],
    ['Signing in…', '正在登录…'],
    ['Signing you in with Discord', '正在通过 Discord 登录'],
    ['Site information and credits', '站点信息与鸣谢'],
    ['Something went wrong', '出现了一些问题'],
    ['Something went wrong reaching the table. Try again in a moment.', '连接房间失败，请稍后重试。'],
    ['Something went wrong signing you in with Discord. Please try again.', 'Discord 登录出错，请重试。'],
    ['Sort and filter live games', '排序与筛选实时对局'],
    ['Sort and filter tables', '排序与筛选房间'],
    ['Starting now', '即将开始'],
    ['Take your seat', '入座'],
    ['Thank you.', '感谢支持。'],
    ["That didn't go through.", '请求未成功送达。'],
    ['That invite is for a table you have already joined.', '你已经在该邀请链接对应的房间中。'],
    ['That report was already removed from your list.', '该反馈已从你的列表中移除。'],
    ["That's you.", '这是你自己。'],
    ['The latest update', '最新更新'],
    ['The security check could not load. Check your connection and reload the page.', '安全验证加载失败，请检查网络后刷新页面。'],
    ['The security check hit a problem. Reload the page and try again.', '安全验证出现异常，请刷新页面重试。'],
    ["The table is waiting on your pick. A released seat is drafted by a bot for the rest of the draft, and can't be rejoined.", '牌桌正在等待你选牌；若放弃座位，本场余下轮抽将由 AI 接管且无法重新加入。'],
    ['Their name shows once the match starts.', '对手昵称将在对局开始后显示。'],
    ["They won't be able to send you messages. You can unblock them anytime — from this conversation or Settings.", '对方将无法向你发送消息，你可随时在聊天或设置中解除屏蔽。'],
    ['This account has been banned.', '此账号已被封禁。'],
    ['This game is still starting. Try again in a moment.', '该对局仍在初始化，请稍后再试。'],
    ['This report could not be loaded.', '无法加载该反馈记录。'],
    ['This report holds all the images it can.', '此反馈的附图数量已达上限。'],
    ['This report is closed. If something new happens, file a new report.', '此反馈已关闭；如有新情况，请提交新的反馈。'],
    ['Tick at least one format.', '请至少勾选一个赛制。'],
    ['Try another code', '尝试其他邀请码'],
    ['Type a username.', '请输入用户名。'],
    ['View picture', '查看大图'],
    ['View full profile', '查看完整主页'],
    ["Warnings don't restrict play. Repeated conduct can lead to a matchmaking timeout or a ban.", '警告本身不会限制游玩，但反复违规可能导致匹配冷却或封禁。'],
    ['Watch game', '观战'],
    ["We couldn't complete your Discord sign-in. Please try again in a moment.", '未能完成 Discord 登录，请稍后重试。'],
    ["We couldn't confirm that game ended, so nothing new was started.", '无法确认上一局是否已结束，因此未开启新对局。'],
    ["We couldn't fetch your Discord profile. Please try again in a moment.", '无法获取你的 Discord 资料，请稍后重试。'],
    ["We couldn't reach the server, so nothing new was started.", '无法连接服务器，因此未开启新对局。'],
    ['Write', '编辑'],
    ["You cancelled Discord sign-in. Try again whenever you're ready.", '你已取消 Discord 登录，随时可重新尝试。'],
    ['You wrote:', '你填写了：'],
    ["You're already at this table", '你已经在此房间中'],
    ["You're queued for Casual instead of Ranked. Nothing is at stake.", '你当前处于休闲匹配队列，不影响排位积分。'],
    ["You're still in another game, and it is just starting.", '你仍在另一局即将开始的对战中。'],
    ["You're still in another game. Finish it before starting a new one.", '你还有未完成的对局，请先结束再开启新对局。'],
    ['You:', '你：'],
    ["Your Discord sign-in session didn't carry through. Please try signing in again.", 'Discord 登录状态已丢失，请重新登录。'],
    ['Your Discord sign-in session expired. Please try signing in with Discord again.', 'Discord 登录会话已过期，请重新使用 Discord 登录。'],
    ['Your Limited run', '你的限制赛轮次'],
    ['Your account', '你的账号'],
    ['Your decks', '你的套牌'],
    ['Your friends list could not be read.', '无法读取你的好友列表。'],
    ['Your game is starting', '你的对局即将开始'],
    ['Your message', '你的消息'],
    ['Your pick', '轮到你选牌'],
    ["Your pinned formats couldn't be loaded, so changes here won't be saved.", '无法加载固定赛制列表，此处的修改暂不会保存。'],
    ['Your recent matches are still loading. Choose one when they appear.', '近期对局仍在加载中，显示后即可选择。'],
    ['Your rematch request was declined.', '对方拒绝了你的再战邀请。'],
    ['Your report', '你的反馈'],
    ['Your table', '你的房间'],
    ['Your tournament table is open', '你的锦标赛牌桌已就绪'],
    ['Access from this connection is restricted.', '当前网络连接的访问受限。'],
    ['spectator', '观战者'],
    ['optional', '可选'],
    ['blocked', '已屏蔽'],
    ['a month', '每月'],

    // --- GameView, GameRoute, SideboardView, CardPreview, CardSheet Additions ---
    ['A result was recorded', '结果已记录'],
    ['Answer it in the dock instead', '改在底部停靠栏回复'],
    ['Answer it on the Decision Surface instead (Esc)', '改在左侧决策栏回复 (Esc)'],
    ['Answer the loop shortcut proposal.', '请回应循环捷径提议。'],
    ['Answer the prompt', '回应当前操作提示'],
    ['Applies', '生效'],
    ['Apply earlier (move left)', '更先生效（左移）'],
    ['Apply later (move right)', '更后生效（右移）'],
    ['Area menu', '区域菜单'],
    ['Arrange Cards', '排列卡牌'],
    ['Arrange the layout', '调整牌桌布局'],
    ['Arrange: pick an area to move', '布局模式：请选择要移动的区域'],
    ['Arranging the layout. Pick an area to move, or press Escape to finish.', '正在调整布局：点击选择要移动的区域，按 Esc 完成。'],
    ['As button', '折叠为按钮'],
    ['As chat', '展开为聊天窗'],
    ['Auto-yield options', '自动跳过选项'],
    ['Auto-yield set — priority will be passed automatically while this resolves', '已设置自动跳过 — 此项结算时将自动让过优先权'],
    ['Between games', '局间阶段'],
    ['Both players are sideboarding.', '双方正在换备。'],
    ['The players are sideboarding.', '玩家们正在换备。'],
    ['Bottom of Library', '牌库底'],
    ['Top of Library', '牌库顶'],
    ['Cancel Request', '取消请求'],
    ['Card name', '卡牌名称'],
    ['Card names', '显示牌名'],
    ['Cards in hand', '手牌'],
    ["Cast permission isn't currently active.", '当前时机暂不可施放。'],
    ['Castable only', '仅看可施放'],
    ['Show castable cards only', '仅显示当前可施放的牌'],
    ['Choose cards', '选择卡牌'],
    ['Choose rail shortcuts…', '自定义侧栏快捷键…'],
    ['Clear all', '全部清除'],
    ['Cleared when this game ends.', '本局结束后自动清除。'],
    ['Kept through the match, cleared when it ends.', '整场比赛期间保留，比赛结束后清除。'],
    ['Saved on this device until you forget them.', '将保存在本机，直到你手动清除。'],
    ['Click a card to send it', '点击卡牌即可移动'],
    ['Close reveal tracker', '关闭展示牌追踪窗'],
    ['Close reveals panel', '关闭展示牌面板'],
    ['Expand reveal tracker', '展开展示牌追踪窗'],
    ['Minimize reveal tracker', '最小化展示牌追踪窗'],
    ['Remove all revealed cards from panel', '清空所有展示记录'],
    ['Closest to bottom', '最靠近牌库底'],
    ['Collapse the stack', '收起堆叠'],
    ['Command Zone', '统帅区'],
    ['Copy game log:', '复制对局日志：'],
    ['Copy log', '复制日志'],
    ['Cycle', '循环'],
    ['Detail', '详情'],
    ['Docked the chat in place', '已将聊天窗停靠固定'],
    ['Folded the chat into its button', '已将聊天窗折叠为按钮'],
    ['The chat cannot be a button where it is.', '聊天窗在当前位置无法折叠为按钮。'],
    ['There is no room for the chat there. Make room in Arrange layout.', '该处空间不足，请先在“自定义布局”中腾出位置。'],
    ['Earlier (move left)', '靠前（左移）'],
    ['Later (move right)', '靠后（右移）'],
    ['Face Down', '牌面朝下'],
    ['Face down', '牌面朝下'],
    ['First', '首个'],
    ['Last', '末尾'],
    ['Float', '悬浮窗口'],
    ['Game Log', '对局日志'],
    ['Open game log', '打开对局日志'],
    ['Whole log', '完整日志'],
    ['Log view', '日志视图'],
    ['Search game log', '搜索对局日志'],
    ['Search log', '搜索日志'],
    ['Search cards by name or type', '按牌名或类别搜索卡牌'],
    ['Scroll to newest events', '滚动到最新事件'],
    ['Go to proposal', '查看提议'],
    ['Leave', '离开'],
    ['Left of', '位于左侧'],
    ['Right of', '位于右侧'],
    ['Message hidden', '消息已隐藏'],
    ['Move the stack over your hand', '将堆叠移至手牌上方'],
    ['Move the stack to mid-screen', '将堆叠移至屏幕中央'],
    ['Mute chat', '静音聊天'],
    ['Mute chat: hide new messages for the rest of this match', '静音聊天：本场比赛剩余时间隐藏新消息'],
    ['Unmute chat: show the messages hidden since you muted it', '取消静音：显示静音期间隐藏的消息'],
    ['New column, left', '左侧新建列'],
    ['New column, right', '右侧新建列'],
    ['New row, bottom', '底部新建行'],
    ['New row, top', '顶部新建行'],
    ['No answer recorded.', '未记录到回复。'],
    ['No card highlighted', '未高亮任何卡牌'],
    ['No card is revealed on top of your library.', '你的牌库顶目前没有已展示的牌。'],
    ['No castable cards here.', '此处暂无可施放的牌。'],
    ['No matches', '无匹配项'],
    ['No result', '无结果'],
    ['Not applied', '未生效'],
    ['Nothing on top', '牌库顶无牌'],
    ['Nothing to arrange', '暂无可调整项'],
    ['There are no cards to arrange.', '没有需要排列的卡牌。'],
    ['Opp priority', '对手优先权'],
    ['Order cards', '排列卡牌'],
    ['Pending actions', '待处理操作'],
    ['Phase tracker', '阶段追踪条'],
    ['Play sideways anyway', '仍然横屏游玩'],
    ['Turn your phone upright', '请将手机竖屏握持'],
    ['The table is laid out for a phone held upright. The game keeps going meanwhile.', '移动端牌桌为竖屏排版设计，对局将在后台继续进行。'],
    ['Put back', '放回'],
    ['Put first', '置于最前'],
    ['Recorded decision', '已记录决策'],
    ['Rematch unavailable. Returning to lobby.', '无法再来一局，正在返回大厅。'],
    ['Replacement Effects', '替代性效应'],
    ['Requesting rematch…', '正在请求再来一局…'],
    ['Return to tournament', '返回锦标赛'],
    ['Return to Limited', '返回限制赛'],
    ['Return to lobby', '返回大厅'],
    ['Back to sideboarding', '返回换备界面'],
    ['Back to the event', '返回赛事'],
    ['Back to your event', '返回你的赛事'],
    ['Revealed', '已展示'],
    ['Reveals', '展示记录'],
    ['Showing top-of-library cards', '正在显示牌库顶卡牌'],
    ['Showing top-of-library cards revealed to you.', '显示当前对你公开的牌库顶卡牌。'],
    ['Smaller', '缩小'],
    ['Someone scried', '有玩家进行了占卜'],
    ['Someone surveiled', '有玩家进行了刺探'],
    ['Stop spectating and leave this game', '退出观战并离开此对局'],
    ['The Stack', '堆叠'],
    ['The game asks something new', '对局有新的操作提示'],
    [
      "The game froze, so this match isn't counted: no rating change, and it won't appear in match history.",
      '对局卡死，本场不计入统计：积分不变，也不会记录到对局历史中。',
    ],
    ['To Surface', '移至决策栏'],
    ['To dock', '移至底部栏'],
    ['Type a name…', '输入牌名…'],
    ['Undone', '已撤销'],
    [
      'Use this order without asking whenever these same effects meet again this game. Forget it under Auto-yields.',
      '本局中再次同时遇到这些效应时自动按此顺序结算，不再询问（可在“自动跳过列表”中清除）。',
    ],
    ['You are on the play', '你是先手'],
    ['You chose', '你选择了'],
    ['You finished', '你已完成'],
    ['You passed.', '你让过了优先权。'],
    ['Your blocks', '你的阻挡分配'],
    ['Your decision', '你的决策'],
    ['Zone card size', '区域卡图大小'],
    ['Zone card size range', '区域卡图缩放范围'],
    ['Zone is empty.', '该区域为空。'],
    ['A watcher', '一位观战者'],
    ['Allow', '允许'],
    ['An error occurred', '发生错误'],
    ['Connected', '已连接'],
    ['Connecting...', '正在连接…'],
    ['Disconnected', '已断开连接'],
    ['Game may have ended or server restarted. Reconnecting...', '对局可能已结束或服务器已重启，正在重连…'],
    ['Game session has not initialized yet.', '对局会话尚未初始化完成。'],
    ['Joining game', '正在进入对局'],
    ['Locate the table', '定位房间'],
    ['Match unavailable', '对局不可用'],
    ['Network error', '网络错误'],
    ['Open the connection', '建立连接'],
    ['Retry now', '立即重试'],
    ["Run matches can't be rematched — queue your next one from Limited.", '限制赛轮次对局不可直接再战，请返回限制赛页匹配下一场。'],
    ["Tournament tables can't be rematched — your next round is paired for you.", '锦标赛牌桌不可直接再战，下一轮将自动为你配对。'],
    ['Server updating — reconnecting shortly…', '服务器正在更新，稍后将自动重连…'],
    ['Session expired', '登录会话已过期'],
    ['This is taking longer than it should.', '加载时间超出预期。'],
    ['This match has ended or no longer exists.', '该对局已结束或不再存在。'],
    [
      'Too many Endstep tabs are connected. Close another tab to make room. This tab will retry automatically.',
      '已连接的 Endstep 标签页过多，请关闭其他标签页，当前页将自动重试。',
    ],
    ['Try disabling shields for endstep.cc, or a different browser or network.', '请尝试为 endstep.cc 关闭拦截盾/广告拦截，或更换浏览器与网络。'],
    ['Keep your current deck for the next game, or reload to try again.', '可保持当前牌表进入下一局，或刷新重试。'],
    ['Opening your deck…', '正在打开你的套牌…'],
    ["Reloading didn't fix it. Clear and reload loads a fresh copy of the app.", '若刷新无效，可点击“清空缓存并刷新”重新加载应用。'],
    ['Your deck did not load.', '你的套牌加载失败。'],
    ['Your deck is taking a while to load.', '你的套牌加载较慢，请稍候。'],
    ['Your sideboard is submitted. Reload to see it again.', '你的备牌已提交，刷新页面可再次查看。'],
    ['(gained)', '（获得）'],
    ['(lost)', '（失去）'],
    ['Color', '颜色'],
    ['Loyalty', '忠诚'],
    ['Merged Cards', '合变堆叠牌'],
    ['Token', '衍生物'],
    ['Card text unavailable', '暂无规则文本'],
    ['Flip', '翻面'],
    ['Power and toughness', '力量 / 防御力'],
    ['Activate', '起动'],
    ['Active effects', '生效中的效应'],
    ['Active turn.', '当前回合。'],
    ['Already chosen', '已选定'],
    ['Cast', '施放'],
    ['Chosen', '已选'],
    ['Drag to resize · double-tap to reset', '拖动调整尺寸 · 双击恢复默认'],
    ['Names unavailable.', '名称暂不可用。'],
    ['Or hold Alt and drag any area', '或按住 Alt 拖动任意区域'],
    ['Required', '必填'],
    ['Stop', '停顿'],
    ['Turn order', '回合顺序'],
    ["Stop on opponent's turn", '在对手回合停顿'],
    ['Stop on your turn', '在你的回合停顿'],

    // --- Decks, Editor, DeckBuild, DecklistModal, DeckList, DeckPicker, ArtPicker Additions ---
    ['Add card', '添加单卡'],
    ['Back to the table', '返回房间'],
    ['Card search is not answering. Try again in a moment.', '搜牌服务暂时无响应，请稍后重试。'],
    ['Change art', '更换插画'],
    ['Change printing…', '更换印刷版本…'],
    ['Changed the cover.', '已更换封面插画。'],
    ['Checking…', '正在检查…'],
    ['Clear', '清空'],
    ['Clear the companion', '取消行侣'],
    ['Colorless commander', '无色指挥官'],
    ['Colour of its mana symbols', '按法术力符号颜色'],
    ['Commander suggestions', '指挥官推荐'],
    ["Couldn't remove the preferred printing. Try again.", '取消偏好版本失败，请重试。'],
    ["Couldn't save the preferred printing. Try again.", '保存偏好版本失败，请重试。'],
    ['Deck part', '套牌分区'],
    ['Done →', '完成 →'],
    ['Edit as text…', '以纯文本编辑…'],
    ['Export…', '导出…'],
    ['Fills this cube', '填充此 Cube'],
    ['Find a card', '查找单卡'],
    ['Fix a card', '修复单卡'],
    ['Fix this card…', '修复此牌…'],
    ['Import from Cube Cobra…', '从 Cube Cobra 导入…'],
    ['Import from a link…', '从链接导入…'],
    ['Imported from Cube Cobra', '已从 Cube Cobra 导入'],
    ['In this cube', '在此 Cube 中'],
    ['It fills this deck.', '将填入此套牌。'],
    ["It replaces this deck's list (it asks first).", '将替换当前套牌列表（操作前会先确认）。'],
    ['Made here', '本地新建'],
    ['Main deck', '主牌'],
    ['Moxfield, Archidekt, MTGGoldfish, TappedOut…', '支持 Moxfield、Archidekt、MTGGoldfish、TappedOut…'],
    ['No cards match.', '没有匹配的卡牌。'],
    ['Nothing here reads as a card list.', '未能识别出有效的牌表格式。'],
    ['Nothing in the clipboard reads as a card list.', '剪贴板中未识别到有效的牌表。'],
    ['Paste a list…', '粘贴牌表…'],
    ['Remove', '移除'],
    ['Replaces the list (it asks first)', '将替换现有牌表（操作前会先确认）'],
    ['Restricted cards', '限牌'],
    ['Search by name — pick the card to seat it on the throne.', '按牌名搜索并指定你的指挥官。'],
    ['Search unavailable — check your connection and try again.', '搜索不可用，请检查网络后重试。'],
    ["The card's name", '卡牌名称'],
    ["The clipboard could not be read. Check your browser's clipboard permissions.", '无法读取剪贴板，请检查浏览器的剪贴板权限。'],
    ['The clipboard is bare. Copy a card list first.', '剪贴板为空，请先复制一份牌表。'],
    ['The cover could not be changed. Try again in a moment.', '无法更换封面，请稍后重试。'],
    ['The cube could not be made.', '创建 Cube 失败。'],
    ['The deck did not bind. Try again.', '套牌绑定失败，请重试。'],
    ['Trying…', '正在尝试…'],
    ['Type a commander name…', '输入指挥官名称…'],
    ['Untitled Cube', '未命名 Cube'],
    ['no longer in the sideboard', '已不在备牌中'],
    ['or drag a card here', '或将卡牌拖放到此处'],
    ['Drag to reorder inside a folder', '拖动可在文件夹内调整排序'],
    ['Folder name', '文件夹名称'],
    ['Its cubes', '其包含的 Cube'],
    ['Its decks', '其包含的套牌'],
    ['Move to…', '移动到…'],
    ['Not in a folder', '未归类'],
    ['Set format…', '设置赛制…'],
    ['The cover could not be put back.', '无法恢复原封面。'],
    ['The folder could not be made.', '新建文件夹失败。'],
    ['The folder could not be moved back.', '无法移回文件夹。'],
    ['The folder could not be renamed.', '重命名文件夹失败。'],
    ['The format could not be put back.', '无法恢复原赛制。'],
    ['The old name could not be put back.', '无法恢复原名称。'],
    ['Top level', '顶层目录'],
    ['View', '查看'],
    ['Alphabetical', '按字母顺序'],
    ['Always this printing', '始终使用此版本'],
    ['Close the draft complete note', '关闭轮抽完成提示'],
    ['Deck saved', '套牌已保存'],
    ['Deck submitted', '套牌已提交'],
    ['Draft complete.', '轮抽已完成。'],
    ['Draft complete', '轮抽完成'],
    ['Every card of your pool is in the deck.', '你牌池中的全部卡牌都已放入主牌。'],
    ['Failed to load pool', '加载牌池失败'],
    ['Failed to save deck', '保存套牌失败'],
    ['Failed to submit deck', '提交套牌失败'],
    ['In your deck', '已在套牌中'],
    ['In your sideboard', '已在备牌中'],
    ['Lands, then mana value', '先地牌，再按法术力值'],
    ['Loading pool…', '正在加载牌池…'],
    ['Move 1 to the deck', '移入 1 张至主牌'],
    ['Move 1 to the sideboard', '移出 1 张至备牌'],
    ['My decks', '我的套牌'],
    ['No grouping', '不分组'],
    ['No pool found. Deck building opens after a completed draft or a sealed pool.', '未找到可用牌池，完成轮抽或开启现开后将开放构筑。'],
    ['Nothing in your deck yet. Move cards in from the sideboard.', '套牌目前为空，请从备牌/牌池中移入卡牌。'],
    ['Nothing to build', '暂无可构筑内容'],
    ['Remove preference', '取消版本偏好'],
    ['Remove the preferred printing', '移除偏好印刷版本'],
    ['Show it', '查看'],
    ['This table is gone', '该房间已不存在'],
    ['To sideboard', '移至备牌'],
    ['To the deck', '移至主牌'],
    ['To the tables', '返回房间列表'],
    ['Tournament registration is closed.', '锦标赛报名已截止。'],
    ['Use this printing in future decks', '今后新建套牌默认使用此版本'],
    ['As registered. You have not sideboarded.', '当前与登记牌表一致，尚未换备。'],
    ['Copied to the clipboard.', '已复制到剪贴板。'],
    ["Couldn't copy. Check clipboard access and try again.", '复制失败，请检查剪贴板权限后重试。'],
    ['Empty.', '为空。'],
    ['No main deck.', '主牌为空。'],
    ['Reading your deck as it stands now…', '正在读取当前套牌…'],
    ['Reading your deck…', '正在读取你的套牌…'],
    ['The deck you registered, before sideboarding.', '你登记提交的原始牌表（换备前）。'],
    ['The game has not started yet.', '对局尚未开始。'],
    ['This match is over, so your current deck can no longer be read.', '本场比赛已结束，无法再读取实时牌表。'],
    ['Which deck', '选择套牌'],
    ['Your current deck could not be read.', '无法读取你当前的套牌。'],
    ['Your deck as it stands now.', '你当前的实时牌表。'],
    ['Your deck could not be read.', '无法读取你的套牌。'],
    ['Your deck is being changed. Try again in a moment.', '套牌正在变动中，请稍后再试。'],
    ['All cards', '全部卡牌'],
    ['Common', '普通 (C)'],
    ['Uncommon', '非普通 (U)'],
    ['Rare', '稀有 (R)'],
    ['Mythic', '秘稀 (M)'],
    ['Mythic rare', '秘稀'],
    ['Land', '地'],
    ['Multicolor', '多色'],
    ['Other rarity', '其他稀有度'],
    ['Not found', '未找到'],
    ['· not found', '· 未找到'],
    ['Any deck · casual rules', '任意套牌 · 休闲规则'],
    ['Awaiting opponent…', '等待对手…'],
    ['Failed to load decks', '加载套牌列表失败'],
    ['Gathering your library…', '正在整理牌库…'],
    ['This deck has no cards — edit it first.', '这套牌里还没有卡牌，请先编辑。'],
    ['Your deck is submitted. The duel begins when your opponent picks theirs.', '你的套牌已提交，待对手选定套牌后对局即刻开始。'],
    ["Couldn't load printings — Scryfall may be temporarily unavailable.", '无法加载印刷版本 — Scryfall 可能暂时不可用。'],
    ['Filter by set name or code…', '按系列名称或代码筛选…'],
    ['Loading printings…', '正在加载印刷版本…'],
    ['Pick a printing. Your choice shows in the deck and in-game — your opponent sees it too.', '选择一个印刷版本，它将在套牌与对局中展示（对手也能看到）。'],
    ['Cube Cobra link or id', 'Cube Cobra 链接或 ID'],
    ['Like cubecobra.com/cube/overview/vintagecube, or just vintagecube.', '例如 cubecobra.com/cube/overview/vintagecube 或直接填 vintagecube。'],
    ['No cards yet. Add some, and any of them can be the cover.', '暂无卡牌；添加卡牌后任选一张即可作为封面。'],
    ['Nothing here reads as a card list: one card per line, like “4 Lightning Bolt”.', '未识别到有效牌表：请每行写一张牌，例如 “4 Lightning Bolt”。'],
    ['One card per line. A “Sideboard” line starts the sideboard; MTGA and MTGO exports work as they are.', '每行一张牌，写 “Sideboard” 行起为备牌；可直接粘贴 MTGA / MTGO 导出格式。'],
    ['Paste the list instead', '改为粘贴牌表'],
    ['Reading the cards…', '正在读取卡牌…'],
    ["The deck's link", '套牌链接'],
    ['Card names with printings and section headers — reads back into Endstep, Moxfield, and Archidekt.', '含版本信息与分区标题，可直接重新导入 Endstep、Moxfield 和 Archidekt。'],
    ['This name was generated from its cards; no one has chosen it yet.', '该名称根据单卡自动生成，尚未由人工命名。'],

    // --- Settings, Visuals, Preview, RankedDraft & DraftRoute Additions ---
    ['Alerts show inside Endstep. Allow pop-ups to get them on another tab too.', '站点内默认会显示提醒；允许桌面通知后在其他标签页也能收到。'],
    ["Any card's art, or a picture of your own.", '可选用任意卡牌插画，或上传自定义图片。'],
    ["Any card's art.", '可选用任意卡牌插画。'],
    ['At the table, in lists, in chat.', '在牌桌、列表与聊天中生效。'],
    ["Blocked in this browser's settings. Alerts still show inside Endstep.", '已被浏览器设置拦截（站内提醒仍会正常显示）。'],
    ['Could not delete your account. Nothing was deleted.', '注销账号失败，未删除任何数据。'],
    ['Could not load your account. Reload the page to try again.', '无法加载账号信息，请刷新页面重试。'],
    ['Could not load your account. Close Settings and open it again to try again.', '无法加载账号信息，请关闭设置后重新打开。'],
    ['Could not save. Try again.', '保存失败，请重试。'],
    ["Couldn't check your pledge.", '无法刷新赞助状态。'],
    ["Couldn't load the printings.", '无法加载版本列表。'],
    ["Couldn't load your linked accounts.", '无法加载已绑定账号。'],
    ["Couldn't put your picture back.", '无法恢复原头像。'],
    ["Couldn't reach Patreon. Nothing changed.", '无法连接 Patreon，未作任何更改。'],
    ["Couldn't remove your picture.", '移除头像失败。'],
    ["Couldn't unlink Discord.", '解绑 Discord 失败。'],
    ["Couldn't unlink Patreon.", '解绑 Patreon 失败。'],
    ['Delete account…', '注销账号…'],
    ['Deleting…', '正在注销…'],
    ['Discord and Patreon', 'Discord 与 Patreon'],
    ['Discord unlinked. Sign in with your name and password.', '已解绑 Discord，后续请使用用户名与密码登录。'],
    ['Drag the picture to place it.', '拖动图片调整位置。'],
    ['Endstep is installed. Open it from your home screen.', 'Endstep 已安装，可从主屏幕直接打开。'],
    ['Failed to unblock. Try again.', '取消屏蔽失败，请重试。'],
    ['Installed', '已安装'],
    ['Installed on this device.', '已安装在此设备上。'],
    ['Just checked. Give it a minute before trying again.', '刚刚检查过，请过一分钟后再试。'],
    ['Link cancelled.', '绑定已取消。'],
    ['Linked.', '已绑定。'],
    ['Linked. No pledge showing yet.', '已绑定，暂未检测到有效赞助记录。'],
    ['Linked. Set a password before you unlink it.', '已绑定；解绑前请先设置账号密码。'],
    ['Linked. You can sign in with Discord or your password.', '已绑定，可使用 Discord 或密码登录。'],
    ['No art', '无插画'],
    ['No pledge found on that Patreon account yet.', '该 Patreon 账号下暂未检测到赞助记录。'],
    ['No printings found.', '未找到印刷版本。'],
    ['On an iPhone or iPad, from Safari.', '在 iPhone 或 iPad 上请通过 Safari 添加。'],
    ['Opens full screen from your home screen or dock.', '从主屏幕或程序坞打开即可全屏运行。'],
    ["Patreon linked. We don't see a pledge on this account yet. If you just pledged, it can take a moment.", '已绑定 Patreon，暂未同步到赞助状态；若刚赞助请稍等片刻。'],
    ["Patreon linking isn't available right now.", 'Patreon 绑定服务暂不可用。'],
    ['Patreon unlinked. Your mark is gone from your name.', '已解绑 Patreon，昵称旁的赞助标识已移除。'],
    ['Picture removed.', '头像已移除。'],
    ['Picture saved.', '头像已保存。'],
    ['Profile picture', '个人头像'],
    ['Search a card by name', '按牌名搜索卡牌'],
    ["Set a password first, or you'd have no way in.", '请先设置密码，否则解绑后将无法登录。'],
    ['Something went wrong linking that account. Try again.', '绑定该账号时出错，请重试。'],
    ['Supporters can upload a picture of their own.', '赞助者可上传自定义头像图片。'],
    ['That Patreon account is already linked to another Endstep account.', '该 Patreon 账号已绑定至其他 Endstep 账号。'],
    ['That account is no longer available. Sign in again.', '该账号已不可用，请重新登录。'],
    ['That file could not be read as an image.', '无法将该文件识别为有效图片。'],
    ['That image is very large. Try one under 12 MB.', '图片过大，请选择 12 MB 以内的图片。'],
    ['That link attempt expired. Try again.', '绑定请求已过期，请重试。'],
    ['That picture could not be prepared.', '无法处理该图片。'],
    ['This account already has a different Discord linked. Unlink that one first, then link this.', '此账号已绑定其他 Discord，请先解绑后再重新绑定。'],
    ["This browser can't show them. Alerts still show inside Endstep.", '当前浏览器不支持桌面通知（站内提醒仍正常显示）。'],
    ['Turn alerts on to allow them as pop-ups on another tab.', '开启消息提醒后，方可允许后台标签页桌面通知。'],
    ['Upload a profile picture', '上传头像'],
    ['What is kept, and for how long', '保存的数据内容与期限'],
    ['Your account was deleted.', '你的账号已永久注销。'],
    ['Your account was deleted. Other open tabs may stay signed in for a few minutes.', '你的账号已注销，其他已打开的标签页可能会在几分钟内退出登录。'],
    ['Your mark:', '你的标识：'],
    ['Your password', '你的密码'],
    ['Your picture', '你的头像'],
    ['Your picture, framed. Drag or use the arrow keys to move it, plus and minus to zoom.', '头像裁剪预览：可拖动或按方向键移动，按 +/- 缩放。'],
    ['A practice table: nothing here is a game. Every change is saved as you make it.', '设置预览牌桌（非真实对局），所有修改都会实时自动保存。'],
    ['Settings preview', '设置预览'],
    ['Try your settings', '实时测试设置'],
    ['Move the settings panel: arrow keys, Shift for bigger steps', '移动设置面板：方向键微调，按住 Shift 加快移动'],
    ['Choosing a name for a guest account runs the same quick check as creating an account.', '为游客账号取名同样会进行与注册账号一致的安全校验。'],
    ['Forgot it? Confirm with Discord instead', '忘记密码？改用 Discord 验证'],
    ['Keys that cannot change', '固定快捷键（不可修改）'],
    ['Keys you can change', '可自定义快捷键'],
    ['Take this name', '使用此名称'],

    ['(now)', '（当前）'],
    ['A match in progress always finishes, even past the deadline or if you leave the run.', '进行中的对局总会正常打完，即使超过截止时间或已放弃本轮。'],
    ['After the draft, at your own pace', '轮抽结束后可按自己的节奏约战'],
    ["Anyone who doesn't confirm in time loses their place.", '未及时确认准备的玩家将失去席位。'],
    ['At your own pace', '自由安排节奏'],
    ["At your pod's table", '在你的轮抽桌进行'],
    ['Back to the draft', '返回轮抽'],
    ['Closest rating first, then wider', '优先匹配相近分段，随后逐步放宽'],
    ['Confirm now', '立即确认'],
    ['Confirm to start', '确认开始'],
    ['Could not confirm. Try again.', '确认失败，请重试。'],
    ['Could not enter that run.', '无法参加此轮限制赛。'],
    ['Could not join the pod.', '加入轮抽桌失败。'],
    ['Could not join the queue.', '加入队列失败。'],
    ['Could not leave the pod queue.', '退出轮抽桌队列失败。'],
    ['Could not leave the queue.', '退出队列失败。'],
    ['Could not leave the run.', '放弃本轮失败。'],
    ['Every seat is a player', '全员真人玩家'],
    ['From your pool, no time limit', '使用牌池构筑，不限时间'],
    ['How leaving is rated has not been decided yet.', '提前弃赛的扣分规则尚未最终确定。'],
    ["If you don't confirm in time, you stop looking. It costs nothing.", '超时未确认将自动退出匹配，不会有任何处罚。'],
    ["I'm ready", '我已就绪'],
    ['Leave the pod', '离开轮抽桌'],
    ['Leaving now costs no rating', '现在放弃不扣分'],
    ['Leaving now is free: it uses your free leave.', '现在放弃免费（将使用免费弃赛机会）。'],
    ['Leaving the pod is free. Once the draft starts, quitting it ends the run and can hold you out of the pod queue for a while.', '开抽前离开多人桌无处罚；一旦开始轮抽，中途退出将结束本轮并可能暂时无法排轮抽桌。'],
    ['Leaving…', '正在退出…'],
    ['Looking', '匹配中'],
    ['Not played', '未进行'],
    ['Opens your packs and starts your run.', '开启补充包并正式开始本轮现开。'],
    ['Quitting the draft ends the run, prices its matches like leaving, and can hold you out of the pod queue for a while.', '中途退出轮抽会直接结束本轮、按退赛结算积分，并可能暂时限制轮抽桌匹配。'],
    ['Ranked could not be read.', '无法读取排位信息。'],
    ['Ranked run', '排位轮次'],
    ['Return to the match', '回到对局'],
    ['Run complete.', '本轮已完成。'],
    ['Search the cards', '搜索卡牌'],
    ['Starts when you find a match', '匹配到对手后立即开始'],
    ['Take as long as you need. Your matches start once you submit it, and you can change it between matches.', '构筑不限时，提交套牌后即可开始匹配，对局之间也可随时调整。'],
    ['The match starts when you both have. Your opponent is named when it starts.', '双方均确认后对局即开始，届时将显示对手昵称。'],
    ['The pod is full', '轮抽桌已满员'],
    ['This run ends after this match.', '本场对局结束后本轮即完结。'],
    ['Up next', '接下来'],
    ['When one opens, it will be here. Open tables are still running draft and sealed.', '新赛季开放后会显示在此处；公开房间仍可自由游玩轮抽与现开。'],
    ['When the rating is in, this run moves to Recent runs and you can start another.', '积分结算完毕后，本轮将移入“近期战绩”，你即可开启新一轮。'],
    ['You left a draft recently, so the pod queue is closed to you for a while.', '你近期中途退出过轮抽，轮抽桌队列暂时对你关闭。'],
    ['Your Limited rating is being updated.', '正在更新你的限制赛积分。'],
    ['Your Limited rating moves once, when the run ends.', '限制赛积分将在整轮结束时统一结算一次。'],
    ['Your Limited rating moves once, when the run ends. Leaving a run early can cost rating.', '限制赛积分将在整轮结束时统一结算，提前放弃可能会扣分。'],
    ['Your pod is ready', '你的轮抽桌已就绪'],
    ['Your run', '你的轮次'],
    ['Your run ends when the match in progress finishes.', '当前对局结束后，本轮将随之结束。'],
    ['Back to Lobby', '返回大厅'],
    ['Continue to Game', '继续进入对局'],
    ['Grid', '网格视图'],
    ["It may have finished or been closed, or the table hasn't started dealing yet.", '该轮抽可能已结束/关闭，或房间尚未开始发包。'],
    ['No spells drafted.', '尚未抽取任何咒语。'],
    ['None.', '无。'],
    ['Opening deck building…', '正在进入构筑界面…'],
    ['Opening your first pack', '正在打开第一包补充包'],
    ['Shuffling the cube.', '正在洗切 Cube 牌池。'],
    ["This draft isn't running", '此轮抽未在进行中'],
    ['This draft was closed', '此轮抽已关闭'],
    ['You left it, your seat was released for missing picks, or it belongs to another table.', '你已离开、因超时漏选被收回座位，或此链接属于其他房间。'],
    ['You were removed from this draft', '你已被移出此次轮抽'],
    ["You're not in this draft", '你不在此次轮抽中'],

    // --- Profile, Leaderboard, History, Replay, HowRanking & Metagame Additions ---
    ['Back to Play', '返回对战'],
    ['Beside your name', '佩戴于昵称旁'],
    ['Date', '日期'],
    ['Earn a badge to pin it here', '获得徽章后即可固定展示在此'],
    ['Earned', '已获得'],
    ['Edit profile', '编辑个人资料'],
    ['Event', '赛事'],
    ['Finished tournaments, newest first', '已结束的赛事（按时间倒序）'],
    ['From events and seasons', '来自赛事与赛季'],
    ['Given for a finish, not counted.', '按赛事名次颁发，不计入场次统计。'],
    ['Last seen', '最后在线'],
    ['Loading the results…', '正在加载成绩…'],
    ['Loading the standings…', '正在加载排名…'],
    ['Move to first', '移至首位'],
    ['No longer awarded.', '已绝版，不再颁发。'],
    ['No such player', '未找到该玩家'],
    ['Only counted matches are measured, as set out under “Which matches count”.', '仅统计有效场次，详见“哪些对局计入统计”。'],
    ['Pin a badge', '固定一枚徽章'],
    ['Pin to your profile', '固定到个人主页'],
    ['Place', '名次'],
    ['Stop wearing beside your name', '取消在昵称旁佩戴'],
    ['That could not be saved. Try again.', '保存失败，请重试。'],
    ["The standings couldn't be read just now. The record above is unaffected.", '暂时无法读取排名，上方战绩不受影响。'],
    ["This player hasn't finished a tournament yet.", '该玩家尚未完成过任何赛事。'],
    ["This profile couldn't be read just now.", '暂时无法读取该个人主页。'],
    ['Three are pinned. Unpin one to pin another.', '最多固定 3 枚徽章，请先取消固定一枚。'],
    ["Tournament results couldn't be read just now.", '暂时无法读取赛事成绩。'],
    ['Unpin', '取消固定'],
    ['Wear beside your name', '佩戴到昵称旁'],
    ['Wearing your supporter mark.', '正在昵称旁显示赞助者标识。'],
    ['Which matches count', '哪些对局计入统计'],
    ["Your badges couldn't be read just now. The record above is unaffected.", '暂时无法读取徽章，上方战绩不受影响。'],
    ['Your finishes appear here once you complete a tournament.', '完成首场锦标赛后，你的成绩将显示在这里。'],
    ["Your recent matches couldn't be read just now.", '暂时无法读取近期对局。'],
    ['Your supporter mark', '你的赞助者标识'],
    ['(you)', '（你）'],
    ['Ladder pages', '天梯分页'],
    ['Loading the ladders', '正在加载天梯列表'],
    ['Loading the ladder…', '正在加载天梯榜…'],
    ['Next page', '下一页'],
    ['Previous page', '上一页'],
    ['No ranked ladders are open right now. When a season starts, its formats appear here.', '当前暂无开放的排位天梯，新赛季开启后将在此显示。'],
    ['See the ladders', '查看天梯列表'],
    ["The ladder couldn't be read.", '无法读取该天梯榜。'],
    ["The ladders couldn't be read.", '无法读取天梯列表。'],
    ['Unplaced', '未上榜'],
    ['You have no rating on this ladder', '你在此天梯暂无积分'],
    ['You, final', '你（已定级）'],
    ['You: provisional', '你：定级中'],
    ['You: unranked', '你：未定级'],
    ['Your rank', '你的排名'],
    ['Your row', '你所在的行'],
    ['Download failed. Try again.', '下载失败，请重试。'],
    ['Drop one file at a time.', '请每次只拖放一个录像文件。'],
    ['Loading your matches…', '正在加载你的对局…'],
    ['Loading your replays…', '正在加载你的录像…'],
    ["More couldn't be read. Try Show more again.", '加载更多失败，请再次点击“显示更多”。'],
    ['Opening…', '正在打开…'],
    ['Preparing download…', '正在准备下载…'],
    ["Replays aren't available yet.", '录像功能暂未开放。'],
    ["Replays couldn't be loaded.", '无法加载录像列表。'],
    ["That file isn't an Endstep replay.", '该文件不是有效的 Endstep 录像文件。'],
    ["The file couldn't be read. Try again.", '文件读取失败，请重试。'],
    ["The replay couldn't be deleted. Try again.", '删除录像失败，请重试。'],
    ["Your matches couldn't be read just now.", '暂时无法读取你的对局记录。'],
    ["Your replays couldn't be read just now.", '暂时无法读取你的录像记录。'],
    ['Your supporter allowance has ended.', '你的赞助者录像额度已到期。'],
    ['Check your connection and try again.', '请检查网络连接后重试。'],
    ['Choose file', '选择文件'],
    ['Close the topmost panel', '关闭最顶层面板'],
    ['Decisions', '决策点'],
    ['Decisions list', '决策点列表'],
    ['Download replay file', '下载录像文件'],
    ['From a file', '来自本地文件'],
    ['Games', '盘数'],
    ['Leave the replay', '退出录像'],
    ['Loading replay…', '正在加载录像…'],
    ['More replay actions', '更多录像操作'],
    ['Not recorded', '未录制'],
    ['Older version', '旧版本'],
    ['Opened from a file on this device. It was not uploaded.', '正在打开本机本地文件，不会上传到服务器。'],
    ['Partial recording', '部分录像'],
    ['Pin a card preview', '固定卡牌预览'],
    ['Play / pause', '播放 / 暂停'],
    ['Playback speed', '播放倍速'],
    ['Preparing replay…', '正在准备录像…'],
    ['Previous / next decision', '上 / 下一个决策点'],
    ['Previous / next frame', '上 / 下一帧'],
    ['Previous / next game', '上 / 下一局'],
    ['Previous / next turn', '上 / 下一回合'],
    ['Priority · Passed', '优先权 · 已让过'],
    ['Recorded', '已录制'],
    ['Recorded on an older version of Endstep. Some details may look different.', '该录像录制自旧版 Endstep，部分细节可能略有差异。'],
    ['Recording ends before the match did.', '录像在比赛结束前中止。'],
    ['Recording ends here', '录像到此结束'],
    ['Reload the page to update, then open it again.', '请刷新页面更新后重新打开。'],
    ['Replay', '录像'],
    ['Replay controls', '录像播放控制'],
    ['Replay position', '录像进度'],
    ['Show passes', '显示让过步骤'],
    ["Skipped a part that wasn't recorded.", '已跳过未录制片段。'],
    ['Slower / faster', '减速 / 加速'],
    ['Start / end', '跳至开头 / 结尾'],
    ['The match was drawn.', '本场比赛战平。'],
    ['The recording stops before the match ended.', '录制在比赛结束前停止。'],
    ['Watch again', '重播'],
    ['You lost the match.', '你输掉了这场比赛。'],
    ['You won the match.', '你赢得了这场比赛。'],
    ['Play a rated match at least once every 30 days.', '每 30 天至少完成 1 场排位对局以保持上榜。'],
    ['Play ten rated matches against at least five different opponents with match history.', '与至少 5 位不同对手完成 10 场有效排位对局。'],
    ['Stay ranked', '保持天梯排名'],
    ['Your rating, held back a little until enough rated matches back it up. Playing firms it up; time away eases it down a little.', '在排位场次充足前你的展示分会略有保守；多打对局会稳固分数，长时间不玩则会缓慢回落。'],
    ['All games', '全部对局'],
    ['all games', '全部对局'],
    ['Average copies', '平均张数'],
    ['Average game', '平均对局'],
    ['Bars', '柱状图'],
    ['Brought by', '使用玩家数'],
    ['Captured cards copied. The registration may be incomplete.', '已复制记录到的单卡（牌表可能不完整）。'],
    ['Checking reference windows…', '正在核对参考周期…'],
    ['Choose an example to view or copy.', '选择一份示例牌表查看或复制。'],
    ['Clear filters', '清除筛选'],
    ['Clear the search', '清除搜索'],
    ['Close other sample lists', '收起其他示例牌表'],
    ['Current window', '当前周期'],
    ['Decklist copied.', '完整牌表已复制。'],
    ['Main deck copied.', '主牌已复制。'],
    ['Each player once, at their average rating before their matches in this window.', '每位玩家仅计一次，取其在本周期对局前的平均分。'],
    ['Every player', '全部玩家'],
    ['Every rated', '全部排位'],
    ['Fits the players', '匹配玩家分布'],
    ['Game 1', '第 1 局'],
    ['Game 2 after losing game 1', '输掉第 1 局后的第 2 局'],
    ['Game 2 after winning game 1', '赢得第 1 局后的第 2 局'],
    ['Game 3', '第 3 局'],
    ['Game win rate by game and by play or draw, wins–losses under each', '按局数与先后手拆分的单局胜率（下方为胜–负场数）'],
    ['game 1, where the toss is random', '第 1 局（随机掷硬币决定先后手）'],
    ['reached only at 1–1', '仅在 1–1 平局时进入'],
    ['In every list, so there is nothing to compare it with', '所有牌表均携带，无可对比样本'],
    ['It may have been merged into another deck when decks were last worked out, or the link is mistyped.', '该思路可能已在最新环境归类中合并到其他套牌，或链接地址有误。'],
    ['Larger rating ranges', '更宽分数段'],
    ['Smaller rating ranges', '更细分段'],
    ['Likely', '大概率'],
    ['List to show', '展示牌表'],
    ['Loading cards', '正在加载单卡'],
    ['Loading matchups', '正在加载对局胜率'],
    ['Loading more archetypes…', '正在加载更多思路…'],
    ['Loading more cards…', '正在加载更多单卡…'],
    ['Loading ratings', '正在加载分段数据'],
    ['Loading the deck', '正在加载套牌'],
    ['Loading the numbers', '正在加载数据'],
    ['Loading the sample list', '正在加载示例牌表'],
    ['Loading decks', '正在加载套牌列表'],
    ['Loading more decks…', '正在加载更多套牌…'],
    ['Loading the graph', '正在加载趋势图'],
    ['Loading formats', '正在加载赛制列表'],
    ['The metagame could not be loaded.', '环境统计数据加载失败。'],
    ['Matches against it', '对阵场次'],
    ['Minimum matches', '最低场次'],
    ['Most played', '使用最多'],
    ['Mulligans', '调度次数'],
    ['No archetypes meet these filters in this window.', '当前周期内没有符合筛选条件的套牌思路。'],
    ['No cards in this window.', '当前周期内暂无单卡数据。'],
    ['No cards match these filters.', '没有符合筛选条件的单卡。'],
    ['No days to draw in this window.', '当前周期内暂无可绘制的数据。'],
    ['No decided matches', '暂无已分胜负的对局'],
    ['No different public sample lists are available from these windows.', '这些周期内暂无其他可公开的示例牌表。'],
    ['No list is shown.', '暂不展示牌表。'],
    ['No lists were registered for this deck in this window.', '当前周期内该套牌无登记牌表。'],
    ['No rated play in this window, so there are no ratings to show.', '当前周期内无排位对局，暂无分段数据。'],
    ['No sideboard cards in this window.', '当前周期内无备牌数据。'],
    ['No won toss with a recorded choice in this window.', '当前周期内无已记录先后手选择的掷硬币数据。'],
    ['Other sample lists', '其他示例牌表'],
    ['Rating bins', '分段区间'],
    ['Ratings exist only on the ladder.', '分段数据仅来源于排位天梯。'],
    ['See rated play', '查看排位数据'],
    ['See the card table', '查看单卡采用表'],
    ["Share of players by rating; percentages use each group's own total", '各分段玩家占比（百分比按各自组内总人数计算）'],
    ['Show all', '显示全部'],
    ['Show ratings as', '分段展示方式'],
    ['Sort matchups', '对阵排序'],
    ['Sort matchups by', '对阵排序依据'],
    ['Texture', '对局特征'],
    ['The cards could not be loaded.', '单卡数据加载失败。'],
    ['The clipboard is blocked. Select and copy the list.', '剪贴板访问受限，请手动选中牌表复制。'],
    ['The deck could not be loaded.', '套牌数据加载失败。'],
    ['The matchups could not be loaded. The rest of the page is current.', '对局胜率加载失败，页面其余数据仍为最新。'],
    ['The next archetypes could not be loaded.', '加载更多思路失败。'],
    ['The next cards could not be loaded.', '加载更多单卡失败。'],
    ['The ratings could not be loaded.', '分段数据加载失败。'],
    ['The sideboard and commanders are not shown.', '备牌与指挥官暂不展示。'],
    ["These examples were released in their own windows; they do not describe this window's most popular list.", '这些示例发布于各自对应周期，并不代表当前周期最热门构筑。'],
    ['This deck', '此套牌'],
    ["Too few of this deck's cards have enough matches to compare", '该套牌中拥有足够对局样本的单卡太少，无法进行对比'],
    ['Total', '总计'],
    ['Which cards', '单卡统计'],
    ['Deck pages show every rating.', '套牌详情页将展示全分段数据。'],
    ['Every deck on the list is on the graph.', '列表中的全部套牌均已加入趋势图。'],
    ['No decks on the graph. Add one below.', '趋势图中暂无套牌，可在下方添加。'],
    ['No ranked season is open, so there is no season to show. Pick another window.', '当前没有开放的排位赛季，请切换其他时间范围。'],
    ['On the list', '在列表中'],
    ['One day is one point, so the graph shows the last 7 days, today marked.', '每天对应一个数据点，当前展示近 7 天趋势（已标出今日）。'],
    ['One day is one point, so the graph shows the last 7 days, yesterday marked.', '每天对应一个数据点，当前展示近 7 天趋势（已标出昨日）。'],
    ['The deck', '该套牌'],
    ['The decks could not be loaded. The graph is still current.', '套牌列表加载失败，趋势图仍为最新。'],
    ['The next decks could not be loaded.', '加载更多套牌失败。'],

    // --- Tournaments List, Creation Form, Event Page & Series Additions ---
    ['Ended', '已结束'],
    ['Event or organizer', '搜索赛事或主办方'],
    ['Finished events could not be read.', '无法读取已结束赛事列表。'],
    ['My events', '我的赛事'],
    ['No events ended yet.', '暂无已结束的赛事。'],
    ['No finished events match.', '没有符合条件的已结束赛事。'],
    ['None of your events has finished yet.', '你参加的赛事尚未有已结束的场次。'],
    ['Only you can see it', '仅你本人可见'],
    ['Order and format of open events', '开放赛事的排序与赛制'],
    ['Page unavailable', '页面暂不可用'],
    ['This page is unavailable.', '此页面暂不可用。'],
    ['Players:', '玩家：'],
    ['Search finished events', '搜索已结束赛事'],
    ['Status', '状态'],
    ['That could not be undone.', '该操作无法撤销。'],
    ['The tournament list could not be read.', '无法读取赛事列表。'],
    ['When', '时间'],
    ['You could not be entered. Try again.', '报名失败，请重试。'],
    ['Your events in progress', '进行中的我的赛事'],
    ['Your events not started yet', '尚未开始的我的赛事'],
    ['Your match is waiting', '你的比赛正在等待开始'],
    ['Create tournament', '创建赛事'],
    ['Edit event', '编辑赛事'],
    ['Save changes', '保存修改'],
    ['Best of 1', '一局定胜负 (BO1)'],
    ['Best of 3', '三局两胜 (BO3)'],
    ['Best of 5', '五局三胜 (BO5)'],
    ['One game, no sideboarding', '单局定胜负，无换备'],
    ['Best of three, sideboarding between games', '三局两胜，局间换备'],
    ['Forge plays a best of five to three wins', '五局三胜，先胜三局者晋级'],
    ['Choose a format', '选择赛制'],
    ['Choose a format.', '请选择一个赛制。'],
    ['Choose a date', '选择日期'],
    ['Clock, each player', '每位玩家计时'],
    ['Top-cut clock', '淘汰赛计时'],
    ['Top-cut matches', '淘汰赛局制'],
    ['Replaces the clock above for the cut', '淘汰赛阶段将替代上方计时设置'],
    ['One bank for the whole match', '整场比赛共用总计时'],
    ['A match can run as long as it takes', '不限单场总时长'],
    ['Without a clock a match can run indefinitely, so a round waits for every table', '无计时时单场可能持续很久，每轮需等全部牌桌完赛'],
    ['Seat grace', '入座宽限期'],
    ['Then an empty seat is a no-show', '超时未入座将判缺席'],
    ['No automatic no-shows', '不自动判缺席'],
    ['No one is dropped for missing seats', '不会因未入座自动退赛'],
    ['Unlimited grace: no automatic no-shows, so a round waits for every table', '无限宽限期：不自动判缺席，每轮等待所有牌桌完成'],
    ['Drop a disconnected player', '踢出掉线玩家'],
    ['Drop after no-shows', '缺席后自动退赛'],
    ['When reconnect grace runs out', '重连保护期结束后'],
    ['A dropped player keeps their results', '退赛玩家保留已有成绩'],
    ['Cover', '封面'],
    ['Change card', '更换卡牌'],
    ['A card', '指定卡牌'],
    ['Your card', '你的卡牌'],
    ["Format's art", '赛制默认插画'],
    ["The format's art", '赛制默认插画'],
    ['The picture on the event\'s card in the list', '赛事列表中显示的封面图'],
    ['Description', '简介'],
    ['Prizes', '奖励'],
    ['Rules', '规则'],
    ['Description, rules, prizes', '赛事简介、规则与奖励'],
    ['Line breaks and web links are kept.', '支持保留换行与网址链接。'],
    ['Bragging rights.', '荣誉与名次。'],
    ['Name the event.', '请填写赛事名称。'],
    ['Visibility', '可见性'],
    ['Listed for everyone', '公开显示在赛事列表'],
    ['Unlisted', '不公开列出'],
    ['Reachable by link', '仅通过链接访问'],
    ['Friends only', '仅限好友'],
    ['Only your accepted friends', '仅限已添加的好友'],
    ['Anyone can join', '所有人均可报名'],
    ['Anyone who passes the gates', '满足门槛条件即可报名'],
    ['Minimum rating', '最低积分要求'],
    ['Minimum rated matches', '最低排位场次要求'],
    ['Expected players', '预计人数'],
    ['Sets the suggested rounds and cut', '用于推荐瑞士轮数与淘汰赛规模'],
    ['Fewest players to start', '最少开赛人数'],
    ['No maximum', '不限上限'],
    ['Sign-ups close when full', '满员后自动截止报名'],
    ['Already open', '立即开放报名'],
    ['Players see it once you open registration.', '开放报名后玩家即可看到此赛事。'],
    ['Players who signed up stay signed up.', '已报名的玩家不受影响。'],
    ['Starts', '开赛时间'],
    ['Starts on its own if enough players are ready', '人数达标时自动开赛'],
    ['Fewer ready at the start: it stays open', '开赛时就绪人数不足则继续等待'],
    ['Times are in your time zone', '所有时间均按你的本地时区显示'],
    ['Enter valid times above', '请在上方输入有效时间'],
    ['Check-in', '签到'],
    ['Not checked in at the start: dropped', '开赛未签到自动退赛'],
    ['Structure', '赛制结构'],
    ['Swiss only', '仅瑞士轮'],
    ['Swiss rounds', '瑞士轮数'],
    ['Swiss round', '瑞士轮'],
    ['No cut', '无淘汰赛'],
    ['No top cut', '无淘汰赛'],
    ['The bracket is the event', '全程单淘汰'],
    ['After the round robin', '循环赛之后'],
    ['A round robin is always capped', '循环赛必须设定人数上限'],
    ['A round robin takes up to 10', '循环赛最多支持 10 人'],
    ['Seeding', '种子顺位'],
    ['By rating', '按积分排序'],
    ['Random', '随机排序'],
    ['Drawn at random when the event starts', '开赛时随机抽签'],
    ['Set by the draft', '按轮抽座位决定'],
    ['Set by the standings', '按当前排名决定'],
    ['Running the rounds', '轮次推进方式'],
    ['Pairing', '配对方式'],
    ['Pairs when every table is done', '全部牌桌结束后自动配对'],
    ['Waits for you to pair it', '等待主办方手动配对'],
    ['Longest a round runs', '单轮最长时长'],
    ['Same as the rounds', '与瑞士轮一致'],
    ['Intentional draws', '协议平局'],
    ['Late entry', '迟到补报'],
    ['No one joins once it starts', '开赛后禁止加入'],
    ['Missed rounds count as losses', '错过轮次计为败场'],
    ['Through round', '截止至轮次'],
    ['Who reads decklists', '牌表公开权限'],
    ['Decklists are final at the start.', '开赛后牌表即锁定。'],
    ['Players read every list once it starts', '开赛后所有玩家可查阅全部牌表'],
    ['Shown when the event ends', '赛事结束后公开'],
    ["Only the cut's lists, when it ends (the top 8 with no cut, or in single elimination)", '赛后仅公开淘汰赛牌表（无淘汰赛时公开前 8）'],
    ['Only you and your staff', '仅主办方与裁判可见'],
    ['Whole field', '全场选手'],
    ['Series', '系列赛'],
    ['Events with the same series name share a leaderboard.', '同名系列赛的各场赛事共享一张积分榜。'],
    ['Settings are locked', '设置已锁定'],
    ['This event is under way, so its settings can no longer be edited.', '赛事已开始，无法再修改设置。'],
    ['The changes could not be saved.', '修改保存失败。'],
    ['The tournament could not be created.', '创建赛事失败。'],
    ['Reading formats…', '正在加载赛制…'],
    ['Reading the event…', '正在加载赛事…'],
    ['Reading the tournament…', '正在加载锦标赛…'],
    ['Loading page…', '正在加载页面…'],
    ['Never', '从不'],
    ['Never in a bracket', '淘汰赛中不允许'],
    ['None', '无'],
    ['Next round', '下一轮'],
    ['After deck building', '构筑结束后'],
    ['After my review', '待我审核后'],
    ['Empty: you open them yourself', '留空表示由你手动开放'],
    ['Everyone signed up plays', '所有报名玩家均参赛'],
    ['Sized to the players ready at the start', '按开赛时就绪人数自动调整'],
    ['One per opponent', '每位对手单独计算'],
    ['One per opponent, set when it starts', '按对手人数在开赛时设定'],
    ['About', '关于'],
    ['About the event.', '关于此赛事。'],
    ['About this event', '赛事详情'],
    ['Activity log', '操作日志'],
    ['Add someone', '添加人员'],
    ['Add to a series', '加入系列赛'],
    ['Allow back', '允许重新加入'],
    ['Allowed, before or during a game', '允许（开局前或对局中）'],
    ['Answered', '已回复'],
    ['Answer…', '回复…'],
    ['Back to deck building', '返回构筑'],
    ['Between matches', '对局之间'],
    ['Cancel event', '取消赛事'],
    ['Change pairings', '调整对阵'],
    ['Change series', '更改系列赛'],
    ['Change this pairing…', '修改此桌对阵…'],
    ['Check-in is not open yet.', '签到尚未开放。'],
    ['Checking who is ready…', '正在检查就绪状态…'],
    ['Choose a deck', '选择套牌'],
    ['Choose a table', '选择牌桌'],
    ['Close early…', '提前结束本轮…'],
    ['Closed at the start', '开赛时已关闭'],
    ['Continuous construction', '持续构筑（局间可改牌）'],
    ['Copy link', '复制链接'],
    ['Copy link to this event', '复制赛事链接'],
    ['Correct the result…', '修正比分…'],
    ['Create similar', '复制创建类似赛事'],
    ['Deck building is under way.', '正在进行构筑阶段。'],
    ['Deck building status', '构筑状态'],
    ['Decklists are open: every list can be read once the event starts.', '牌表公开：开赛后可查看所有选手牌表。'],
    ['Decklists are private to each player and the staff.', '牌表私密：仅选手本人与赛事工作人员可见。'],
    ['Decklists are shown when the event ends.', '赛事结束后将公开牌表。'],
    ['Decks stay as registered.', '套牌全程保持登记状态不变。'],
    ['Details', '详情'],
    ['Disconnected players stay in the event.', '掉线玩家不会自动退赛。'],
    ['Disqualified. This cannot be undone.', '已取消资格，此操作不可撤销。'],
    ['Done. Players are told.', '已完成，已通知相关玩家。'],
    ['Drawn games', '平局数'],
    ['Dropped at the start', '开赛时未签到退赛'],
    ["Each takes the other's table.", '双方将互换牌桌。'],
    ['Ends it for everyone.', '将为所有人终止赛事。'],
    ['Event actions', '赛事操作'],
    ['Event chat', '赛事聊天'],
    ['Event chat messages', '赛事聊天消息'],
    ['Event offered to you', '收到赛事主办权移交邀请'],
    ['Extend deck building', '延长构筑时间'],
    ['Find a player', '搜索玩家'],
    ['First player', '第一位玩家'],
    ['Format, matches, entry, staff', '赛制、局制、报名与工作人员'],
    ['Game counts feed GW% and OGW%.', '单局胜负将计入 GW% 与 OGW% 小分。'],
    ['Games won and drawn', '单局胜 / 平数'],
    ['Hand the event on', '移交主办权'],
    ['Held', '已暂停推进'],
    ['Hide answered', '隐藏已回复'],
    ['Hide match recording', '隐藏对局录像'],
    ['Intentional draws are allowed.', '允许协议平局。'],
    ['Intentional draws are off.', '禁止协议平局。'],
    ['Keep apart', '避免配对'],
    ['Keep apart from…', '避免与某人配对…'],
    ['Keep as is', '保持原样'],
    ['Keep it', '保留'],
    ['Keep players apart', '设置避开配对'],
    ['Keep two players apart', '让两位玩家避开配对'],
    ['Late entry is off.', '未开放迟到补报。'],
    ['Late entry until', '补报截止至'],
    ['Link copied.', '链接已复制。'],
    ['Longest round', '单轮最长时长'],
    ['Match recording', '对局录像'],
    ['Message the event', '在赛事频道发言'],
    ['Minimum', '下限'],
    ['More time', '加时'],
    ['More time on a clock…', '为对局计时加时…'],
    ['More time to take their seats…', '延长入座宽限时间…'],
    ['Needs you', '需要你处理'],
    ['New entry code made.', '已生成新的邀请码。'],
    ['New owner', '新主办方'],
    ['No deck', '未选套牌'],
    ['No deck yet', '尚未登记套牌'],
    ['No limit', '无限制'],
    ['No notices yet.', '暂无赛事公告。'],
    ['No one is kept apart.', '当前无避开配对设置。'],
    ['No reports.', '暂无问题反馈。'],
    ['No round has been paired yet.', '尚未进行任何轮次配对。'],
    ['No table is being played.', '当前无进行中的牌桌。'],
    ['No table is waiting for a player.', '当前无等待入座的牌桌。'],
    ['Nobody else helps run this event yet.', '暂无其他协办人或裁判。'],
    ['Nobody has signed up yet.', '目前尚未有玩家报名。'],
    ['Not checked in', '未签到'],
    ['Not yet', '尚未'],
    ['Nothing has been changed yet.', '尚未作出任何修改。'],
    ['Notice', '公告'],
    ['Notice actions', '公告操作'],
    ['Notice removed.', '公告已删除。'],
    ['Offer it', '发起移交'],
    ['Offer withdrawn.', '移交已撤回。'],
    ['On a player\'s clock', '按玩家独立计时'],
    ["Only the cut's lists, when it ends", '赛后仅公开淘汰赛牌表'],
    ["Only the top cut's decklists are shown, when the event ends.", '赛事结束后仅公开晋级淘汰赛的牌表。'],
    ['Open registration', '开放报名'],
    ["Open to the organizer's friends only.", '仅向主办方好友开放。'],
    ['Open: every list once the event starts', '公开：开赛后可见所有牌表'],
    ['Over time', '已超时'],
    ['Pair them anyway', '强制配对'],
    ['Pair two players', '手动配对两人'],
    ['Pair with', '配对对象'],
    ['Paused by the organizer', '已被主办方暂停'],
    ['Paused by the organizer.', '赛事已被主办方暂停。'],
    ['Paused.', '已暂停。'],
    ['Players and staff', '选手与工作人员'],
    ['Players are building their decks.', '选手们正在构筑套牌。'],
    ["Players can't see this event yet.", '选手们目前尚无法看到此赛事。'],
    ['Players may rebuild from their pool between matches.', '选手可在对局之间用牌池重新调整套牌。'],
    ['Playing', '对局中'],
    ['Post', '发布'],
    ['Post a notice', '发布公告'],
    ['Post notice', '发布公告'],
    ['Printable standings', '可打印排名表'],
    ['Private to each player and the staff', '仅本人与工作人员可见'],
    ['Public results', '公开成绩'],
    ['Public results page', '公开成绩页'],
    ['Reading the chat…', '正在加载聊天…'],
    ['Reading the log…', '正在加载日志…'],
    ['Reason', '原因'],
    ['Rebuild deck', '调整套牌'],
    ['Register your deck before building closes.', '请在构筑截止前登记你的套牌。'],
    ['Registration is open. Players can find the event now.', '报名已开放，玩家现在可以搜索并加入此赛事。'],
    ['Remove from staff', '移出工作人员'],
    ['Remove notice', '删除公告'],
    ['Reset…', '重置…'],
    ['Resumed.', '已恢复进行。'],
    ['Role', '角色'],
    ['Round', '轮次'],
    ['Round clock', '本轮倒计时'],
    ['Round time', '每轮时长'],
    ['Round to correct', '选择需修正的轮次'],
    ['Rounds', '总轮数'],
    ['Run the event', '管理赛事'],
    ['Save series', '保存系列赛'],
    ['Send and close', '发送并关闭'],
    ['Sign-ups are open.', '报名开放中。'],
    ['Signed up', '已报名'],
    ['Staff', '工作人员'],
    ['Start now', '立即开赛'],
    ['Start the event', '开始赛事'],
    ['Step down', '辞去职务'],
    ['Stop', '停止'],
    ['Swap two players', '交换两位玩家'],
    ['Swap with', '交换对象'],
    ['Table in play', '进行中的牌桌'],
    ['Table to correct', '选择需修正的牌桌'],
    ['Table waiting', '等待中的牌桌'],
    ['Tables that have not started', '尚未开始的牌桌'],
    ['Take it over', '接管赛事'],
    ['Take off the waitlist', '移出候补名单'],
    ['The event has started.', '赛事已开始。'],
    ['The event is cancelled. Everyone is told.', '赛事已取消，已通知所有选手。'],
    ['The event is finished.', '赛事已圆满结束。'],
    ['The event is paused.', '赛事已暂停。'],
    ['The event is running.', '赛事进行中。'],
    ['The result is in the standings.', '成绩已更新至排名榜。'],
    ['This event was cancelled.', '此赛事已取消。'],
    ['This match was a draw.', '本场比赛为平局。'],
    ['This table has no tournament result.', '此牌桌暂无赛事成绩。'],
    ['Tournament deck-building time remaining', '锦标赛构筑剩余时间'],
    ['View deck', '查看套牌'],
    ['View decklist', '查看牌表'],
    ['Void and re-pair', '作废并重新配对'],
    ['Withdraw the offer', '撤回移交'],
    ['You are out of this event.', '你已退出本场赛事。'],
    ['You are registered.', '你已完成报名。'],
    ['You can change your deck until the event starts.', '开赛前你可随时更换套牌。'],
    ['You can rebuild between matches.', '你可以在对局之间重新调整套牌。'],
    ['You judge', '你担任裁判'],
    ['You organize', '你是主办方'],
    ['You stepped down.', '你已辞去赛事职务。'],
    ['You were disqualified from this event.', '你已被取消本场赛事资格。'],
    ['Your deck comes from the draft.', '你的套牌来自本次轮抽。'],
    ['Your deck is registered.', '你的套牌已登记。'],
    ['Your deck is registered. Waiting for the other builders.', '你的套牌已登记，正在等待其他玩家完成构筑。'],
    ['Your entry', '你的参赛状态'],
    ['Your game opens when you are both here.', '双方均入座签到后对局自动开启。'],
    ['Your report is sent. The organizer and judges see it.', '反馈已提交，主办方与裁判将尽快处理。'],
    ['Your reports', '你的反馈'],
    ['Your table hit a problem. The organizer has been notified.', '你的牌桌遇到问题，已通知主办方。'],
    ['· Repeat pairing', '· 重复对阵'],
    ['Decklist', '牌表'],
    ['Print', '打印'],
    ['Reading the results…', '正在加载成绩…'],
    ['Results unavailable', '成绩暂不可用'],
    ['Results unavailable.', '成绩暂不可用。'],
    ['Final standings, in place order', '最终排名（按名次排列）'],
    ['No standings yet.', '暂无排名。'],
    ['Chat history unavailable.', '聊天记录暂不可用。'],
    ['Table chat', '牌桌聊天'],
    ['Average opponents\' match-win percentage', '平均对手场胜率'],
    ['Avg OMW%', '平均 OMW%'],
    ['No event in this series has finished yet.', '此系列赛尚无已结束的赛事。'],
    ['Reading the series…', '正在加载系列赛…'],
    ['Series unavailable', '系列赛暂不可用'],
    ["The series' events", '系列赛包含的赛事'],
    ['Wins, losses, draws', '胜–负–平'],
    ['checked in for this round', '已在本轮签到'],
    ['Not legal in', '不合规于'],
    ['Keep it for', '保留用于'],
    ['Picked for', '选用于'],
    ['Press Begin within', '请在倒计时内点击开始：'],
    ['The servers are busy — try again in', '服务器繁忙 — 重试倒计时：'],
    ['No card matches.', '没有匹配的卡牌。'],
    ['Play your matches by', '请在以下时间前完成对局：'],
    ['You can join a pod again in', '可再次加入轮抽桌倒计时：'],
    ['Won by', '冠军：'],
    ['Settings copied from', '设置复制自'],
    ['Founding Patron is open until', '创始赞助者开放截止至'],
    ['No one goes by', '未找到该用户名：'],
    ['Your matches with', '你与对方的交手记录：'],
    [', pinned', '，已固定'],
    ['No player matching', '未找到匹配玩家：'],
    ['Not rated on', '暂未定级于'],
    ['There is no ranked ladder for', '该赛制暂无排位天梯：'],
    [', the computer opponent', '（人机对手）'],
    ['Not legal ·', '不合规 ·'],
    ['Decisions ·', '决策点 ·'],
    ['Auto ·', '自动 ·'],
    ['Reconnecting (attempt', '正在重连（第'],
    ['Sideboard window did not load:', '换备界面加载失败：'],
    ['Choosing card art replaces your uploaded picture, and uploading is a supporter benefit: you would need to', '选择卡图将替换你上传的自定义头像；上传自定义头像属于赞助者权益，届时需要'],
    ['support Endstep', '赞助支持 Endstep'],
  ];

  const UI_EXACT_MAP = new Map(UI_EXACT_ENTRIES);

  function translateSubTerm(str) {
    const clean = str.trim();
    if (clean === 'Draw') return '抓牌';
    return UI_EXACT_MAP.get(clean) || clean;
  }

  const UI_PATTERNS = [
    [/^(\d[\d,]*)\s+online\s*·\s*(\d[\d,]*)\s+games?$/i, (_, a, b) => `${a} 人在线 · ${b} 局对战`],
    [/^(\d+)\s+of\s+(\d+)$/, (_, a, b) => `${a} / ${b}`],
    [/^(\d+)\s+open seats?$/i, (_, n) => `${n} 个空位`],
    [/^(\d+)\s+friends?\s+online$/i, (_, n) => `${n} 位好友在线`],
    [/^Keep (\d+)$/, (_, n) => `保留 ${n} 张`],
    [/^Keep this (\d+)-card hand, or mulligan\?$/, (_, n) => `保留这手 ${n} 张牌，还是调度？`],
    [/^Mulligan to (\d+)$/, (_, n) => `调度至 ${n} 张`],
    [
      /^(?:Confirm\s*·\s*)?You have won the coin toss, (.+?)\. Would you like to play or draw\?$/,
      (_, p) => `你掷硬币赢了，${p}。要选先手还是后手？`,
    ],
    [
      /^(?:Confirm\s*·\s*)?You lost the last game, (.+?)\. Would you like to play or draw\?$/,
      (_, p) => `你输掉了上一局，${p}。要选先手还是后手？`,
    ],
    [/^OPP TURN\s+T(\d+)$/i, (_, n) => `对手回合 T${n}`],
    [/^YOUR TURN\s+T(\d+)$/i, (_, n) => `你的回合 T${n}`],
    [/^Pack (\d+)\s*·\s*[Pp]ick (\d+)$/, (_, a, b) => `第 ${a} 包 · 第 ${b} 抓`],
    [/^Pack (\d+) passes (left|right)$/i, (_, n, d) => `第 ${n} 包向${d.toLowerCase() === 'left' ? '左' : '右'}传包`],
    [/^The table: (\d+) drafters,\s*(.+)$/i, (_, n, rest) => `本桌：${n} 人轮抽，${translateSubTerm(rest)}`],
    [/^Sort pack:\s*(.+)$/, (_, s) => `排序补充包：${translateSubTerm(s)}`],
    [/^(.+?) left to pick$/, (_, t) => `剩余选牌时间 ${t}`],
    [/^Packs move within (.+)$/, (_, t) => `${t} 后自动传包`],
    [
      /^Still there\? Pick within (\d+) seconds or a bot takes your seat for the rest of the draft\.$/,
      (_, n) => `还在吗？请在 ${n} 秒内选牌，否则本场轮抽余下部分将由 AI 接管。`,
    ],
    [/^Deck (\d+) \/ (\d+)$/, (_, a, b) => `套牌 ${a} / ${b}`],
    [/^(\d+) more cards? to (\d+) or more$/, (_, n, m) => `还需 ${n} 张达到 ${m} 张以上`],
    [/^(\d+) other spells?$/, (_, n) => `${n} 其他咒语`],
    [/^(.+?) left to register$/, (_, t) => `剩余构筑提交时间 ${t}`],
    [/^Ready (\d+) of (\d+)\.?$/, (_, a, b) => `已就绪 ${a} / ${b}。`],
    [/^Waiting for (.+)$/, (_, p) => `等待 ${p}`],
    [/^One fewer (Plains|Island|Swamp|Mountain|Forest)$/, (_, l) => `减少 1 张${translateBasicLand(l)}`],
    [/^One more (Plains|Island|Swamp|Mountain|Forest)$/, (_, l) => `增加 1 张${translateBasicLand(l)}`],
    [/^(Plains|Island|Swamp|Mountain|Forest) in your deck$/, (_, l) => `套牌中的${translateBasicLand(l)}`],
    [/^(Set|Remove) stop on (.+?)\s*—\s*(your turn|opponent's turn)$/i, (_, act, ph, who) =>
      `${act.toLowerCase() === 'set' ? '设置' : '取消'}${who.toLowerCase() === 'your turn' ? '你的回合' : '对手回合'}「${translateSubTerm(ph)}」停顿`],
    [/^Current phase:\s*(.+)$/, (_, ph) => `当前阶段：${translateSubTerm(ph)}`],
    [/^Stops at (.+)$/, (_, ph) => `${translateSubTerm(ph)} 停顿设置`],
    [
      /^(.+?)\s*—\s*tap for stops, or swipe up for an opponent-turn stop, down for a your-turn stop$/,
      (_, ph) => `${translateSubTerm(ph)} — 点击设置停顿，上滑设对手回合停顿、下滑设自己回合停顿`,
    ],
    [/^(.+?)\s*\(([^,()]+),\s*Esc to cancel\)$/, (_, lbl, k) => `${translateSubTerm(lbl)}（${k}，Esc 取消）`],
    [/^Undo last action \((.+?)\)$/, (_, k) => `撤销上一步操作 (${k})`],
    [
      /^Take back the whole action you are in the middle of, including anything already paid \((.+?)\)$/,
      (_, k) => `撤回当前正在进行的完整操作（含已付费用）(${k})`,
    ],
    [/^Attack with all eligible creatures at (.+)$/, (_, t) => `所有可攻击生物全军进攻 ${t}`],
    [/^Hide prompt to peek at the board\s*[—-]\s*(.+)$/, (_, k) => `隐藏提示查看牌桌 — ${k}`],
    [/^Show prompt\s*[—-]\s*(.+)$/, (_, k) => `显示操作提示 — ${k}`],
    [/^Accept all (\d+)$/i, (_, n) => `全部接受 (${n} 次)`],
    [/^Accept all (\d+) iterations\.$/i, (_, n) => `接受全部 ${n} 次循环。`],
    [/^Accepts automatically in (\d+)s$/i, (_, n) => `${n} 秒后自动接受`],
    [/^Enter a number from 1 to (\d+) to act sooner\.$/i, (_, n) => `可输入 1 至 ${n} 的数字以提前介入操作。`],
    [
      /^Leave the field blank to accept all (\d+) iterations, or enter a smaller count to act sooner\.$/i,
      (_, n) => `留空表示接受全部 ${n} 次循环，或输入更小次数以提前介入。`,
    ],
    [/^Your loop is running: all opponents accepted all (\d+)\.$/i, (_, n) => `循环执行中：所有对手均已同意全部 ${n} 次。`],
    [/^Your loop is running: your opponent accepted all (\d+)\.$/i, (_, n) => `循环执行中：对手已同意全部 ${n} 次。`],
    [
      /^Your loop is running: your opponent did not answer, so all (\d+) were accepted\.$/i,
      (_, n) => `循环执行中：对手未回复，已自动同意全部 ${n} 次。`,
    ],
    [
      /^Your opponent shortened your loop to (\d+) of (\d+) iterations\s*[—-]\s*they act after iteration (\d+)\.$/i,
      (_, a, b, c) => `对手将你的循环缩短为 ${a} / ${b} 次 — 对方将在第 ${c} 次循环后介入。`,
    ],
    [
      /^Waiting for (.+?)\s*[—-]\s*(.+?) accepts automatically in (\d+)s\.$/i,
      (_, a, b, s) => `等待 ${a} — ${b} 将在 ${s} 秒后自动接受。`,
    ],
    [
      /^Waiting for (.+?)\s*[—-]\s*(.+?)'s clock runs out in (\d+)s\.$/i,
      (_, a, b, s) => `等待 ${a} — ${b} 的计时还剩 ${s} 秒。`,
    ],
    [/^Resolution order, (\d+) abilities\. The leftmost resolves first\.$/i, (_, n) => `结算顺序（共 ${n} 个异能，最左侧最先结算）。`],
    [/^(.+?) abilities from this card are on the stack$/i, (_, n) => `此牌有 ${n} 个异能在堆叠上`],
    [/^(\d+) of (\d+) damage left to assign\.$/i, (_, a, b) => `剩余 ${a} / ${b} 点伤害待分配。`],
    [/^Attached to (.+)$/i, (_, x) => `结附/佩戴于 ${x}`],
    [/^Chosen color:\s*(.+)$/i, (_, x) => `已选颜色：${translateSubTerm(x)}`],
    [/^Chosen type:\s*(.+)$/i, (_, x) => `已选类别：${translateSubTerm(x)}`],
    [/^Chosen number:\s*(.+)$/i, (_, x) => `已选数字：${x}`],
    [/^Chosen direction:\s*(.+)$/i, (_, x) => `已选方向：${x}`],
    [/^Chosen odd or even:\s*(.+)$/i, (_, x) => `已选奇偶：${translateSubTerm(x)}`],
    [/^Named card:\s*(.+)$/i, (_, x) => `已指定牌名：${x}`],
    [/^(.+?) is your companion\.$/i, (_, x) => `${x} 是你的行侣。`],
    [/^(.+?) is no longer your companion\.$/i, (_, x) => `${x} 已不再是你的行侣。`],
    [/^Companion\s*[—-]\s*put (.+?) into your hand$/i, (_, x) => `行侣 — 将 ${x} 置于你手上`],
    [/^Attacked with (.+?)\.$/i, (_, x) => `已指派 ${x} 进攻。`],
    [/^(.+?):\s*(.+?) has priority\.$/i, (_, a, b) => `${a}：${b} 拥有优先权。`],
    [/^(.+?) has priority\.$/i, (_, p) => `${p} 拥有优先权。`],
    [/^(.+?) is deciding\.$/i, (_, p) => `${p} 正在思考决策。`],
    [/^(.+?) is typing…$/i, (_, p) => `${p} 正在输入…`],
    [/^(.+?) is still connected\.$/i, (_, p) => `${p} 仍保持连接。`],
    [/^All (\d+) opponents are still connected\.$/i, (_, n) => `全部 ${n} 位对手仍在线。`],
    [/^All (\d+) opponents have closed the game\.$/i, (_, n) => `全部 ${n} 位对手均已关闭对局。`],
    [/^(.+?) left the game before answering\.$/i, (_, p) => `${p} 未作回复即离开了对局。`],
    [/^(.+?) has closed the game\.$/i, (_, p) => `${p} 已关闭对局窗口。`],
    [/^(.+?) did not answer in time\.$/i, (_, p) => `${p} 未能在规定时间内回复。`],
    [/^(.+?) stepped away\. They forfeit if the timer ends\.$/i, (_, p) => `${p} 暂时离开，倒计时结束将自动判负。`],
    [/^(.+?) must act now or forfeit the match\.$/i, (_, p) => `${p} 必须立即操作，否则将判负。`],
    [/^Waiting for (.+?) to act\. They forfeit if the timer ends\.$/i, (_, p) => `正在等待 ${p} 操作，倒计时结束将自动判负。`],
    [/^Showing (.+?)'s board$/i, (_, p) => `当前查看 ${p} 的战场`],
    [/^View command zone\s*[—-]\s*(.+)$/i, (_, x) => `查看统帅区 — ${x}`],
    [/^Outside the game\s*[—-]\s*(.+)$/i, (_, x) => `游戏外 — ${x}`],
    [/^Recording starts on turn (\d+) of game (\d+)\.$/i, (_, a, b) => `录像从第 ${b} 局第 ${a} 回合开始。`],
    [/^The replay against (.+)$/i, (_, p) => `对阵 ${p} 的录像`],
    [/^Download replay of (.+)$/i, (_, p) => `下载对阵 ${p} 的录像`],
    [/^Deleted the replay against (.+?)\.$/i, (_, p) => `已删除对阵 ${p} 的录像。`],
    [/^Preparing the download of the replay against (.+)$/i, (_, p) => `正在准备下载对阵 ${p} 的录像`],
    [/^Round (\d+) of (\d+)$/, (_, a, b) => `第 ${a} / ${b} 轮`],
    [/^Round (\d+)$/, (_, n) => `第 ${n} 轮`],
    [/^Top cut,\s*round (\d+)$/i, (_, n) => `淘汰赛 · 第 ${n} 轮`],
    [/^Top cut\s*·\s*Round (\d+)$/i, (_, n) => `淘汰赛 · 第 ${n} 轮`],
    [/^Round of (\d+)$/, (_, n) => `${n} 强赛`],
    [/^Top (\d+)$/, (_, n) => `${n} 强`],
    [/^Table (\d+)\s*·\s*bye$/i, (_, n) => `第 ${n} 桌 · 轮空`],
    [/^Table (\d+)$/, (_, n) => `第 ${n} 桌`],
    [/^(\d+) tables? still playing$/, (_, n) => `还有 ${n} 桌正在进行`],
    [/^Round (\d+): you have a bye$/, (_, n) => `第 ${n} 轮：你本轮轮空`],
    [/^You offered a draw\. Waiting for (.+?)\.$/, (_, p) => `你已提议平局，等待 ${p} 回复。`],
    [/^(.+?) offers an intentional draw\.$/, (_, p) => `${p} 提议协议平局。`],
    [/^Disqualify (.+)$/, (_, p) => `取消 ${p} 资格`],
    [/^Check-in opens (.+?)\.$/, (_, t) => `签到开放时间：${t}。`],
    [/^(\d+:\d+) to take your seat$/, (_, t) => `剩余入座时间 ${t}`],
    [/^OMW (\d+(?:\.\d+)?)%\s*·\s*GW (\d+(?:\.\d+)?)%\s*·\s*OGW (\d+(?:\.\d+)?)%$/, (_, a, b, c) => `对手场胜 ${a}% · 局胜 ${b}% · 对手局胜 ${c}%`],
    [/^·\s*(.+?)\s+on (\d+) points$/, (_, pl, pt) => `· 第 ${pl} 名（${pt} 分）`],
    [/^Last (\d+)$/, (_, n) => `近 ${n} 场`],
    [/^Joined (.+)$/, (_, d) => `注册于 ${d}`],
    [/^Last seen (.+)$/, (_, d) => `上次在线 ${d}`],
    [/^No page at (.+)$/, (_, p) => `页面不存在：${p}`],
    [/^(.+?) lost connection\. Waiting for them to reconnect\.$/, (_, p) => `${p} 已断线，正在等待对方重连。`],
    [/^(.+?) lost connection\. Their seat concedes if they do not return\.$/, (_, p) => `${p} 已断线，超时未归将自动判负。`],
    [/^(.+?) lost connection$/, (_, p) => `${p} 已断线`],
    [/^(\d+)s ago$/, (_, n) => `${n} 秒前`],
    [/^(\d+)m ago$/, (_, n) => `${n} 分钟前`],
    [/^(\d+)h ago$/, (_, n) => `${n} 小时前`],
    [/^(\d+)d ago$/, (_, n) => `${n} 天前`],
    [/^(\d+) days? ago$/, (_, n) => `${n} 天前`],
    [/^Select (\d+) cards? to put on the bottom of your library\.?$/i, (_, n) => `选择 ${n} 张牌置于你的牌库底。`],
    [/^Put (\d+) cards? on the bottom of your library\.?$/i, (_, n) => `将 ${n} 张牌置于你的牌库底。`],
    [/^(?:Select|Choose) (\d+) cards? to discard\.?$/i, (_, n) => `选择弃掉 ${n} 张牌。`],
    [/^(?:Select|Choose) a card to discard\.?$/i, () => '选择弃掉 1 张牌。'],
    [/^(?:Select|Choose) a color\.?$/i, () => '选择一种颜色。'],
    [/^(?:Select|Choose) a creature type\.?$/i, () => '选择一个生物类别。'],
    [/^(?:Select|Choose) a card type\.?$/i, () => '选择一个卡牌类别。'],
    [/^(?:Select|Choose) a player\.?$/i, () => '选择一位牌手。'],
    [/^(?:Select|Choose) a target\.?$/i, () => '选择一个目标。'],
    [/^(?:Select|Choose) up to (\d+) targets?\.?$/i, (_, n) => `选择至多 ${n} 个目标。`],
    [/^(?:Select|Choose) (\d+) targets?\.?$/i, (_, n) => `选择 ${n} 个目标。`],
    [/^Choose a value for X\.?$/i, () => '选择 X 的数值。'],
    [/^Choose one\s*[—:-]?$/i, () => '选择一项：'],
    [/^Choose two\s*[—:-]?$/i, () => '选择两项：'],
    [/^Pay (.+)\?$/, (_, c) => `是否支付 ${translateForgeCost(c)}？`],
    [/^Draw a card\?$/i, () => '是否抓一张牌？'],
    [/^Shuffle your library\?$/i, () => '是否洗你的牌库？'],
    [/^Reveal (.+)\?$/i, (_, x) => `是否展示 ${x}？`],
    [/^Look at the top (\d+) cards? of your library\.?$/i, (_, n) => `检视你牌库顶的 ${n} 张牌。`],
    [/^T (\d+)\s*·\s*Your turn\s*·\s*(.+)$/, (_, n, ph) => `T${n} · 你的回合 · ${translateSubTerm(ph)}`],
    [/^T (\d+)\s*·\s*Opponent's turn\s*·\s*(.+)$/, (_, n, ph) => `T${n} · 对手回合 · ${translateSubTerm(ph)}`],
    [/^T (\d+)\s*·\s*Your turn$/, (_, n) => `T${n} · 你的回合`],
    [/^T (\d+)\s*·\s*Opponent's turn$/, (_, n) => `T${n} · 对手回合`],
    [
      /^Your turn, turn (\d+), active player (.+?), storm count (\d+)$/,
      (_, n, p, s) => `你的回合，第 ${n} 回合，主动牌手 ${p}，风暴数 ${s}`,
    ],
    [/^The Stack\s*·\s*(\d+)$/, (_, n) => `堆叠 · ${n}`],
    [/^Graveyard \((\d+)\)$/, (_, n) => `坟墓场 (${n})`],
    [/^Exile \((\d+)\)$/, (_, n) => `放逐区 (${n})`],
    [/^Open library \((\d+) cards?\)$/, (_, n) => `查看牌库 (${n} 张)`],
    [/^(.+?)'s Graveyard\s*·\s*(\d+) cards?$/, (_, p, n) => `${p} 的坟墓场 · ${n} 张牌`],
    [/^(.+?)'s Library\s*·\s*(\d+) cards? total\s*·\s*(\d+) visible$/, (_, p, t, v) => `${p} 的牌库 · 共 ${t} 张 · 可见 ${v} 张`],
    [/^Seats (\d+) of (\d+)$/, (_, a, b) => `座位 ${a} / ${b}`],
    [/^(\d+) of (\d+) seats taken$/, (_, a, b) => `已入座 ${a} / ${b}`],
    [/^Tables (\d+)$/, (_, n) => `房间 ${n}`],
    [/^In queue (\d+)$/, (_, n) => `匹配中 ${n}`],
    [/^Live (\d+)$/, (_, n) => `进行中 ${n}`],
    [/^Yours (\d+)$/, (_, n) => `我的 ${n}`],
    [/^Friends (\d+) online$/, (_, n) => `好友 (${n} 在线)`],
    [/^Main deck (\d+)$/, (_, n) => `主牌 ${n}`],
    [/^Sideboard (\d+)$/, (_, n) => `备牌 ${n}`],
    [/^Decks (\d+)$/, (_, n) => `套牌 ${n}`],
    [/^Cubes (\d+)$/, (_, n) => `轮抽池 ${n}`],
    [/^(\d+) creatures?$/, (_, n) => `${n} 生物`],
    [/^(\d+) spells?$/, (_, n) => `${n} 咒语`],
    [/^(\d+) lands?$/, (_, n) => `${n} 地`],
    [/^(\d+) cards?$/, (_, n) => `${n} 张牌`],
    [/^(\d+) games?$/, (_, n) => `${n} 局`],
    [/^(\d+) issues?$/, (_, n) => `${n} 个问题`],
    [/^(\d+) life$/, (_, n) => `${n} 点生命`],
    [/^(\d+) of (\d+) games?$/, (_, a, b) => `${a} / ${b} 局对战`],
    [/^Show (\d+) more$/, (_, n) => `再显示 ${n} 项`],
    [/^(\d+) left$/, (_, n) => `剩余 ${n} 席`],
    [/^Legal in (.+?)\s*·\s*(\d+) cards?$/, (_, fmt, n) => `符合 ${translateSubTerm(fmt)} · ${n} 张牌`],
    [/^Not legal in (.+)$/, (_, fmt) => `不符合 ${translateSubTerm(fmt)} 赛制`],
    [/^No (.+?) deck$/, (_, fmt) => `暂无 ${translateSubTerm(fmt)} 套牌`],
    [/^Keep it for (.+)$/, (_, fmt) => `保留用于 ${translateSubTerm(fmt)}`],
    [/^Pin (.+?) to Play$/, (_, fmt) => `将 ${translateSubTerm(fmt)} 固定到对战页`],
    [/^Mana value (\d+)$/, (_, n) => `法术力值 ${n}`],
    [/^Begin with (.+)$/, (_, d) => `使用 ${d} 开始`],
    [/^Waiting on (.+)$/, (_, p) => `等待 ${p}`],
    [/^Opponent found: (.+)$/, (_, p) => `已找到对手：${p}`],
    [/^Your deck: (.+)$/, (_, d) => `你的套牌：${d}`],
    [/^Sideboarding for game (\d+)$/, (_, n) => `第 ${n} 局换备`],
    [/^Move one to (.+)$/, (_, z) => `移动 1 张至${translateSubTerm(z)}`],
    [/^Move all (\d+) to (.+)$/, (_, n, z) => `移动全部 ${n} 张至${translateSubTerm(z)}`],
    [/^Won vs (.+)$/, (_, p) => `战胜 ${p}`],
    [/^Won the match after (\d+) games?$/, (_, n) => `经 ${n} 局赢得本场比赛`],
    [/^The match was drawn after (\d+) games?$/, (_, n) => `经 ${n} 局本场比赛平局`],
    [/^You wrest the match from (.+)$/, (_, p) => `你战胜了 ${p}`],
    [/^You yield the match to (.+)$/, (_, p) => `你向 ${p} 认输`],
    [/^Game started\. (.+?) goes first\.$/, (_, p) => `对局开始，${p} 先手。`],
    [/^(.+?) has kept a hand of (\d+) cards?$/, (_, p, n) => `${p} 保留了 ${n} 张起手`],
    [/^(.+?): Kept (\d+)$/, (_, p, n) => `${p}：保留 ${n} 张`],
    [/^(.+?) played (.+)$/, (_, p, c) => `${p} 使用了 ${c}`],
    [/^(.+?) cast (.+?)\s*→\s*(.+)$/, (_, p, c, t) => `${p} 施放了 ${c} → ${t}`],
    [/^(.+?) cast (.+)$/, (_, p, c) => `${p} 施放了 ${c}`],
    [/^(.+?) triggered (.+)$/, (_, p, c) => `${p} 触发了 ${c}`],
    [/^(.+?) declared (\d+) attackers?$/, (_, p, n) => `${p} 宣告了 ${n} 个攻击者`],
    [/^Damage: (\d+) hit$/, (_, n) => `伤害：造成 ${n} 点`],
    [/^Discarded: (.+)$/, (_, c) => `弃置：${c}`],
    [/^Target (.+)$/, (_, t) => `指定目标：${t}`],
    [/^Commander tax \+(\d+)$/, (_, n) => `统帅税 +${n}`],
    [/^from (\d+) to (\d+)$/, (_, a, b) => `从 ${a} 到 ${b}`],
    [/^Sort: (.+?)\s*·\s*(.+)$/, (_, a, b) => `排序：${translateSubTerm(a)} · ${translateSubTerm(b)}`],
    [/^Sort: (.+)$/, (_, a) => `排序：${translateSubTerm(a)}`],
    [/^Export (.+)$/, (_, n) => `导出 ${n}`],
    [/^More for (.+)$/, (_, c) => `${c} 的更多操作`],
    [/^Change printing of (.+)$/, (_, c) => `更换 ${c} 的印刷版本`],
    [/^Remove one (.+)$/, (_, c) => `减少 1 张 ${c}`],
    [/^Add one (.+)$/, (_, c) => `增加 1 张 ${c}`],
    [/^Copies of (.+)$/, (_, c) => `${c} 的张数`],
    [/^Preview (.+)$/, (_, c) => `预览 ${c}`],
    [/^(.+?) details$/, (_, c) => `${c} 详情`],
    [/^Auto-yield options for (.+)$/, (_, c) => `${c} 的自动跳过选项`],
    [/^Stop (.+?) \(your turn\)$/, (_, ph) => `在你的回合于${translateSubTerm(ph)}停顿`],
    [/^Stop (.+?) \(opponent's turn\)$/, (_, ph) => `在对手回合于${translateSubTerm(ph)}停顿`],
    [/^Watch (.+?) vs (.+)$/, (_, a, b) => `观战 ${a} 对阵 ${b}`],
    [/^Watch (.+?)'s game$/, (_, p) => `观战 ${p} 的对局`],
    [/^Watch from (.+?)'s side$/, (_, p) => `从 ${p} 的视角观战`],
    [/^Watch this (\d+)-player game$/, (_, n) => `观战这场 ${n} 人对局`],
    [/^Block (.+?)\?$/, (_, p) => `确认屏蔽 ${p}？`],
    [/^Block (.+)$/, (_, p) => `屏蔽 ${p}`],
    [/^Blocked (.+?)\. You won't be seated together or message each other\.$/, (_, p) => `已屏蔽 ${p}，你们将不会再同桌或互发消息。`],
    [/^Blocked (.+?)\.$/, (_, p) => `已屏蔽 ${p}。`],
    [/^Unblocked (.+?)\.$/, (_, p) => `已取消屏蔽 ${p}。`],
    [/^You blocked (.+?)\.$/, (_, p) => `你已屏蔽 ${p}。`],
    [/^You unblocked (.+?)\.$/, (_, p) => `你已取消屏蔽 ${p}。`],
    [/^Friend request sent to (.+?)\.$/, (_, p) => `已向 ${p} 发送好友请求。`],
    [/^Request sent to (.+?)\.$/, (_, p) => `已向 ${p} 发送请求。`],
    [/^You and (.+?) are friends\.$/, (_, p) => `你与 ${p} 已成为好友。`],
    [/^Friends with (.+?) again\.$/, (_, p) => `已与 ${p} 重新成为好友。`],
    [/^You're already friends with (.+?)\.$/, (_, p) => `你已经是 ${p} 的好友。`],
    [/^Removed (.+?) from your friends\.$/, (_, p) => `已将 ${p} 移出好友列表。`],
    [/^Accept (.+?)'s request$/, (_, p) => `接受 ${p} 的好友请求`],
    [/^Decline (.+?)'s request$/, (_, p) => `拒绝 ${p} 的好友请求`],
    [/^Declined (.+?)'s request\.$/, (_, p) => `已拒绝 ${p} 的好友请求。`],
    [/^Declined and blocked (.+?)\.$/, (_, p) => `已拒绝并屏蔽 ${p}。`],
    [/^Cancel your request to (.+)$/, (_, p) => `撤回发给 ${p} 的好友请求`],
    [/^Cancelled your request to (.+?)\.$/, (_, p) => `已撤回发给 ${p} 的请求。`],
    [/^Add (.+?) as a friend$/, (_, p) => `添加 ${p} 为好友`],
    [/^Conversation with (.+)$/, (_, p) => `与 ${p} 的聊天`],
    [/^Message from (.+)$/, (_, p) => `来自 ${p} 的消息`],
    [/^Message (.+)$/, (_, p) => `给 ${p} 发消息`],
    [/^(.+?) sent you a message$/, (_, p) => `${p} 给你发来一条消息`],
    [/^Report (.+)$/, (_, p) => `举报 ${p}`],
    [/^Report about (.+?) sent\. A moderator will look at it\.$/, (_, p) => `关于 ${p} 的举报已提交，管理员将尽快核查。`],
    [/^Replying to (.+)$/, (_, p) => `回复 ${p}`],
    [/^Reason: (.+)$/, (_, r) => `原因：${r}`],
    [/^Your account: (.+)$/, (_, p) => `你的账号：${p}`],
    [/^Won by (.+)$/, (_, p) => `冠军：${p}`],
    [/^(.+?) is now (.+)\.$/, (_, d, fmt) => `${d} 已设为 ${translateSubTerm(fmt)}。`],

    // --- TableView & Play Lobby Dynamic Templates ---
    [/^Best of (\d+)$/i, (_, n) => `BO${n}`],
    [/^Pack (\d+)$/, (_, n) => `第 ${n} 包`],
    [/^Bot (\d+)$/, (_, n) => `人机 ${n}`],
    [/^(\d+) players?$/, (_, n) => `${n} 名玩家`],
    [/^(\d+) more players?$/, (_, n) => `还需 ${n} 名玩家`],
    [/^(\d+) seats? open$/, (_, n) => `${n} 个空位`],
    [/^(\d+) of (\d+) seated$/, (_, a, b) => `已入座 ${a} / ${b}`],
    [/^Waiting for players\s*·\s*(\d+) of (\d+)$/, (_, a, b) => `等待玩家入座 · ${a} / ${b}`],
    [/^Too many seated\s*·\s*(\d+) of (\d+)$/, (_, a, b) => `入座人数过多 · ${a} / ${b}`],
    [/^Waiting on (.+?) and (\d+) more$/, (_, p, n) => `等待 ${p} 及另外 ${n} 人`],
    [/^Not ready\s*·\s*picked for (.+)$/, (_, f) => `未准备 · 当前套牌用于 ${translateSubTerm(f)}`],
    [/^Set by the (.+?) ladder$/, (_, f) => `由 ${translateSubTerm(f)} 天梯统一规定`],
    [/^Who can find this table:\s*(.+)$/, (_, v) => `房间可见性：${translateSubTerm(v)}`],
    [/^Invite code (.+)$/, (_, c) => `邀请码 ${c}`],
    [/^Choose (.+?)'s deck$/, (_, p) => `选择 ${p} 的套牌`],
    [/^Your deck for (.+)$/, (_, f) => `你在 ${translateSubTerm(f)} 使用的套牌`],
    [/^Change your (.+?) deck$/, (_, f) => `更换你的 ${translateSubTerm(f)} 套牌`],
    [/^Choose a (.+?) deck$/, (_, f) => `选择一套 ${translateSubTerm(f)} 套牌`],
    [/^Your (.+?) rating$/, (_, f) => `你的 ${translateSubTerm(f)} 排位分`],
    [/^Format for (.+)$/, (_, d) => `${d} 的赛制`],
    [/^Set format for (.+)$/, (_, d) => `为 ${d} 设置赛制`],
    [/^Change the game to (.+?)\?$/, (_, g) => `确认切换模式为 ${translateSubTerm(g)}？`],
    [/^Now (.+?)\. Deck choices were cleared\.$/, (_, g) => `已切换为 ${translateSubTerm(g)}，已选套牌已清空。`],
    [/^Now (.+?)\.$/, (_, g) => `已切换为 ${translateSubTerm(g)}。`],
    [/^Unsupported cards:\s*(.+)$/, (_, c) => `规则引擎暂不支持的牌：${c}`],
    [/^Provisional\s*·\s*(.+)$/, (_, a) => `定级中 · ${a}`],
    [
      /^No rating change: you have met this opponent (\d+) times in (\d+) days, and only the first (\d+) count\.$/,
      (_, m, d, l) => `本场不计积分：近 ${d} 天内已与该对手交手 ${m} 次，仅前 ${l} 次计分。`,
    ],
    [/^(\d+) min each$/, (_, n) => `每人 ${n} 分钟`],
    [/^(\d+) min$/, (_, n) => `${n} 分钟`],
    [/^(\d+) minutes?$/, (_, n) => `${n} 分钟`],
    [/^(\d+) seconds?$/, (_, n) => `${n} 秒`],
    [/^In (\d+) min$/, (_, n) => `${n} 分钟后`],
    [/^(\d+) free mulligans?$/, (_, n) => `${n} 次免费调度`],
    [/^(\d+) commander damage$/, (_, n) => `${n} 点指挥官伤害`],
    [/^(\d+) unread messages?$/, (_, n) => `${n} 条未读消息`],
    [/^(\d+) in the queue\.$/, (_, n) => `${n} 人正在匹配队列中。`],
    [/^All (\d+) friends$/, (_, n) => `全部 ${n} 位好友`],
    [/^All tables \((\d+)\)$/, (_, n) => `全部房间 (${n})`],
    [/^Your recent reports \((\d+)\)$/, (_, n) => `你最近的反馈 (${n})`],
    [/^Show all decks \((\d+) more\)$/, (_, n) => `显示全部套牌（还有 ${n} 套）`],
    [/^Show only decks for (.+)$/, (_, f) => `仅显示 ${translateSubTerm(f)} 套牌`],
    [/^No (.+?) decks\.$/, (_, f) => `暂无 ${translateSubTerm(f)} 套牌。`],
    [/^No (.+?) tables open\.$/, (_, f) => `暂无公开的 ${translateSubTerm(f)} 房间。`],
    [/^Art by (.+)$/, (_, a) => `插画：${a}`],
    [/^In a game\s*·\s*Bo(\d+)$/i, (_, n) => `对局中 · BO${n}`],
    [/^In a game$/, () => '对局中'],
    [/^Game (\d+) is starting$/, (_, n) => `第 ${n} 局即将开始`],
    [/^Round (\d+) paired$/, (_, n) => `第 ${n} 轮已完成配对`],
    [/^Round (\d+): new pairing$/, (_, n) => `第 ${n} 轮：新的对阵`],
    [/^Round (\d+)\s*[—-]\s*take your seat$/, (_, n) => `第 ${n} 轮 — 请入座`],
    [/^Round (\d+): your table is ready\.$/, (_, n) => `第 ${n} 轮：你的牌桌已就绪。`],
    [/^Check in for round (\d+) now, or lose the match$/, (_, n) => `请立即为第 ${n} 轮签到，否则判负`],
    [/^Check in for round (\d+) by (.+?), or lose the match$/, (_, n, t) => `请在 ${t} 前为第 ${n} 轮签到，否则判负`],
    [/^Ready to build\s*·\s*(\d+) cards?$/, (_, n) => `可开始构筑 · ${n} 张牌`],
    [/^Build a deck from your (.+?) pool, (\d+) cards?$/, (_, f, n) => `使用你的${translateSubTerm(f)}牌池构筑套牌（${n} 张）`],
    [/^Pin (.+)$/, (_, f) => `固定 ${translateSubTerm(f)}`],
    [/^Unpinned (.+?)\.$/, (_, f) => `已取消固定 ${translateSubTerm(f)}。`],
    [/^Achievement unlocked:\s*(.+)$/, (_, a) => `解锁成就：${a}`],
    [/^Since (.+)$/, (_, d) => `始于 ${d}`],
    [/^Waiting (.+)$/, (_, t) => `已等待 ${t}`],
    [/^Joining table (.+)$/, (_, t) => `正在加入房间 ${t}`],
    [/^You're still in a game against (.+?)\. Concede it to start a new one\?$/, (_, p) => `你仍在与 ${p} 的对局中，是否投降以开始新对局？`],
    [/^You're still in a game against (.+?), and it is just starting\.$/, (_, p) => `你仍在与 ${p} 即将开始的对局中。`],
    [/^Pick in your draft within (\d+)s, or your seat goes to a bot$/, (_, n) => `请在 ${n} 秒内完成选牌，否则座位将由 AI 接管`],
    [/^(.+?)'s deck$/, (_, p) => `${p} 的套牌`],
  ];

  const BASIC_LAND_MAP = {
    Plains: '平原',
    Island: '海岛',
    Swamp: '沼泽',
    Mountain: '山脉',
    Forest: '树林',
  };

  function translateBasicLand(name) {
    return BASIC_LAND_MAP[name] || name;
  }

  function translatePageTitle(title) {
    if (!title) return null;
    const hasDot = title.startsWith('● ');
    const core = hasDot ? title.slice(2) : title;
    let zh = null;
    if (core === 'Endstep: a fast browser client for constructed, cube draft, sealed, and multiplayer pods') {
      zh = 'Endstep：网页万智牌构筑 / 轮抽 / 现开 / 多人对战平台';
    } else if (core === 'Game · Endstep') {
      zh = '对局中 · Endstep';
    } else if (core === 'Your move — Endstep') {
      zh = '轮到你了 — Endstep';
    } else {
      const mVs = core.match(/^vs (.+?) · Endstep$/);
      if (mVs) zh = `对阵 ${mVs[1]} · Endstep`;
    }
    if (!zh) return null;
    return hasDot ? `● ${zh}` : zh;
  }

  let origPageTitle = '';
  let appliedPageTitle = '';

  function syncPageTitle() {
    const cur = document.title || '';
    if (!settings.translateUI) {
      if (appliedPageTitle && cur === appliedPageTitle && origPageTitle) {
        document.title = origPageTitle;
      }
      appliedPageTitle = '';
      return;
    }
    if (cur === appliedPageTitle) return;
    const zh = translatePageTitle(cur);
    if (zh && zh !== cur) {
      origPageTitle = cur;
      appliedPageTitle = zh;
      document.title = zh;
    }
  }

  // =========================================================================
  // 9b. Original Forge Rules-Engine Prompt Translator
  // =========================================================================
  const FORGE_NOUN_MAP = {
    card: '牌',
    cards: '牌',
    creature: '生物',
    creatures: '生物',
    land: '地',
    lands: '地',
    'basic land': '基本地',
    'basic lands': '基本地',
    artifact: '神器',
    artifacts: '神器',
    enchantment: '结界',
    enchantments: '结界',
    planeswalker: '鹏洛客',
    planeswalkers: '鹏洛客',
    battle: '战役',
    battles: '战役',
    instant: '瞬间',
    instants: '瞬间',
    sorcery: '法术',
    sorceries: '法术',
    permanent: '永久物',
    permanents: '永久物',
    'nonland permanent': '非地永久物',
    'nonland permanents': '非地永久物',
    'noncreature spell': '非生物咒语',
    spell: '咒语',
    spells: '咒语',
    token: '衍生物',
    tokens: '衍生物',
    player: '牌手',
    opponent: '对手',
    target: '目标',
    targets: '目标',
  };

  function translateForgeNounPhrase(raw) {
    let s = (raw || '').trim();
    if (!s) return s;

    let prefix = '';
    const mUpTo = s.match(/^up to (\d+)\s+(.+)$/i);
    if (mUpTo) {
      prefix = `至多 ${mUpTo[1]} 个/张`;
      s = mUpTo[2];
    } else if (/^any number of\s+/i.test(s)) {
      prefix = '任意数量的';
      s = s.replace(/^any number of\s+/i, '');
    } else if (/^(\d+)\s+/.test(s)) {
      const mNum = s.match(/^(\d+)\s+(.+)$/);
      prefix = `${mNum[1]} 个/张`;
      s = mNum[2];
    } else if (/^(?:a|an|another|one)\s+/i.test(s)) {
      prefix = /^another\s+/i.test(s) ? '另一个' : '1 个/张';
      s = s.replace(/^(?:a|an|another|one)\s+/i, '');
    }

    const mods = [];
    if (/\byou control\b/i.test(s)) {
      mods.push('由你操控的');
      s = s.replace(/\s*\byou control\b/i, '');
    }
    if (/\ban opponent controls\b/i.test(s)) {
      mods.push('对手操控的');
      s = s.replace(/\s*\ban opponent controls\b/i, '');
    }
    if (/\bin your graveyard\b/i.test(s)) {
      mods.push('你坟墓场中的');
      s = s.replace(/\s*\bin your graveyard\b/i, '');
    }
    if (/\bfrom your graveyard\b/i.test(s)) {
      mods.push('你坟墓场中的');
      s = s.replace(/\s*\bfrom your graveyard\b/i, '');
    }
    if (/\bin your hand\b/i.test(s)) {
      mods.push('你手牌中的');
      s = s.replace(/\s*\bin your hand\b/i, '');
    }
    if (/\bfrom your hand\b/i.test(s)) {
      mods.push('你手牌中的');
      s = s.replace(/\s*\bfrom your hand\b/i, '');
    }
    if (/\bfrom your library\b/i.test(s)) {
      mods.push('你牌库中的');
      s = s.replace(/\s*\bfrom your library\b/i, '');
    }
    if (/\buntapped\b/i.test(s)) {
      mods.push('未横置的');
      s = s.replace(/\buntapped\s*/i, '');
    }
    if (/\btapped\b/i.test(s)) {
      mods.push('已横置的');
      s = s.replace(/\btapped\s*/i, '');
    }
    if (/\battacking\b/i.test(s)) {
      mods.push('正在攻击的');
      s = s.replace(/\battacking\s*/i, '');
    }
    if (/\bblocking\b/i.test(s)) {
      mods.push('正在阻挡的');
      s = s.replace(/\bblocking\s*/i, '');
    }

    const core = s.trim();
    const mapped = FORGE_NOUN_MAP[core.toLowerCase()] || core;
    return `${prefix}${mods.join('')}${mapped}`;
  }

  function translateForgeCost(raw) {
    let s = (raw || '').trim();
    s = s.replace(/\b(\d+|X)\s+life\b/gi, '$1 点生命');
    s = s.replace(/\b(\d+|X)\s+mana\b/gi, '$1 点法术力');
    s = s.replace(/\b(\d+|X)\s+energy\b/gi, '$1 点能量');
    return s;
  }

  const FORGE_PROMPT_RULES = [
    [/^(?:Select|Choose) (.+?) to discard\.?$/i, (_, x) => `选择弃掉${translateForgeNounPhrase(x)}。`],
    [/^(?:Select|Choose) (.+?) to sacrifice\.?$/i, (_, x) => `选择牺牲${translateForgeNounPhrase(x)}。`],
    [/^(?:Select|Choose) (.+?) to exile\.?$/i, (_, x) => `选择放逐${translateForgeNounPhrase(x)}。`],
    [/^(?:Select|Choose) (.+?) to reveal\.?$/i, (_, x) => `选择展示${translateForgeNounPhrase(x)}。`],
    [/^(?:Select|Choose) (.+?) to destroy\.?$/i, (_, x) => `选择消灭${translateForgeNounPhrase(x)}。`],
    [/^(?:Select|Choose) (.+?) to counter\.?$/i, (_, x) => `选择反击${translateForgeNounPhrase(x)}。`],
    [/^(?:Select|Choose) (.+?) to tap\.?$/i, (_, x) => `选择横置${translateForgeNounPhrase(x)}。`],
    [/^(?:Select|Choose) (.+?) to untap\.?$/i, (_, x) => `选择重置${translateForgeNounPhrase(x)}。`],
    [
      /^(?:Select|Choose) (.+?) to return to (?:your|its owner's) hand\.?$/i,
      (_, x) => `选择移回手牌：${translateForgeNounPhrase(x)}。`,
    ],
    [
      /^(?:Select|Choose) (.+?) to put onto the battlefield( tapped)?\.?$/i,
      (_, x, tap) => `选择放进战场${tap ? '（横置）' : ''}：${translateForgeNounPhrase(x)}。`,
    ],
    [/^(?:Select|Choose) (.+?) to put into your hand\.?$/i, (_, x) => `选择置于你手上：${translateForgeNounPhrase(x)}。`],
    [
      /^(?:Select|Choose) (.+?) to put into your graveyard\.?$/i,
      (_, x) => `选择置入你坟墓场：${translateForgeNounPhrase(x)}。`,
    ],
    [
      /^(?:Select|Choose) (.+?) to put on (?:the )?top of your library\.?$/i,
      (_, x) => `选择置于你牌库顶：${translateForgeNounPhrase(x)}。`,
    ],
    [
      /^(?:Select|Choose) (.+?) to put on (?:the )?bottom of your library\.?$/i,
      (_, x) => `选择置于你牌库底：${translateForgeNounPhrase(x)}。`,
    ],
    [
      /^(?:Select|Choose) (.+?) to cast( without paying (?:its|their) mana cost)?\.?$/i,
      (_, x, free) => `选择施放${free ? '（免付法术力费用）' : ''}：${translateForgeNounPhrase(x)}。`,
    ],
    [/^(?:Select|Choose) (?:a )?target for (.+?)\.?$/i, (_, x) => `为 ${x} 选择目标。`],
    [/^Select target (.+?)\.?$/i, (_, x) => `选择目标：${translateForgeNounPhrase(x)}。`],
    [/^Choose (\d+) modes?(?: for (.+?))?\.?$/i, (_, n, c) => (c ? `为 ${c} 选择 ${n} 项模式。` : `选择 ${n} 项模式。`)],
    [/^Choose a mode(?: for (.+?))?\.?$/i, (_, c) => (c ? `为 ${c} 选择一项模式。` : '选择一项模式。')],
    [/^Choose how to pay (.+?)\.?$/i, (_, c) => `选择如何支付 ${c}。`],
    [/^Choose a creature to block (.+?)\.?$/i, (_, c) => `选择要阻挡 ${c} 的生物。`],
    [/^Choose which creature (.+?) blocks\.?$/i, (_, c) => `选择 ${c} 要阻挡的生物。`],
    [
      /^Assign (\d+) (?:combat )?damage(?: from (.+?))?\.?$/i,
      (_, n, src) => (src ? `分配来自 ${src} 的 ${n} 点战斗伤害。` : `分配 ${n} 点战斗伤害。`),
    ],
    [/^Pay 2 life to have (.+?) enter(?: the battlefield)? untapped\?$/i, (_, c) => `是否支付 2 点生命让 ${c} 未横置进场？`],
    [/^Have (.+?) enter(?: the battlefield)? tapped\?$/i, (_, c) => `是否让 ${c} 横置进场？`],
    [/^Reveal (.+?) from your hand\?$/i, (_, x) => `是否从你手牌展示${translateForgeNounPhrase(x)}？`],
    [/^Pay (.+?) to (.+?)\?$/i, (_, cost, act) => `是否支付 ${translateForgeCost(cost)} 以 ${act}？`],
    [/^Sacrifice (.+?)\?$/i, (_, x) => `是否牺牲${translateForgeNounPhrase(x)}？`],
    [/^Discard (.+?)\?$/i, (_, x) => `是否弃掉${translateForgeNounPhrase(x)}？`],
    [/^Exile (.+?)\?$/i, (_, x) => `是否放逐${translateForgeNounPhrase(x)}？`],
    [/^Tap (.+?)\?$/i, (_, x) => `是否横置${translateForgeNounPhrase(x)}？`],
    [/^Untap (.+?)\?$/i, (_, x) => `是否重置${translateForgeNounPhrase(x)}？`],
    [/^Cast (.+?)\?$/i, (_, x) => `是否施放 ${x}？`],
    [/^Play (.+?)\?$/i, (_, x) => `是否使用 ${x}？`],
    [/^Activate (.+?)\?$/i, (_, x) => `是否起动 ${x}？`],
    [/^Return (.+?) to your hand\?$/i, (_, x) => `是否将 ${x} 移回你手上？`],
    [/^Put (.+?) onto the battlefield\?$/i, (_, x) => `是否将 ${x} 放进战场？`],
    [/^Put (.+?) into your hand\?$/i, (_, x) => `是否将 ${x} 置于你手上？`],
    [/^Put (.+?) into your graveyard\?$/i, (_, x) => `是否将 ${x} 置入你坟墓场？`],
    [/^Put (.+?) on top of your library\?$/i, (_, x) => `是否将 ${x} 置于你牌库顶？`],
    [/^Put (.+?) on the bottom of your library\?$/i, (_, x) => `是否将 ${x} 置于你牌库底？`],
    [/^Keep (.+?) on top of your library\?$/i, (_, x) => `是否将 ${x} 留在你牌库顶？`],
    [/^Search your library for (.+?)\.?$/i, (_, x) => `从你的牌库中搜寻${translateForgeNounPhrase(x)}。`],
    [/^(?:Would you like to|Do you want to|May) draw a card\?$/i, () => '是否抓一张牌？'],
    [/^(?:Would you like to|Do you want to|May) shuffle your library\?$/i, () => '是否洗你的牌库？'],
    [/^(?:Would you like to|Do you want to) use (.+?)\?$/i, (_, x) => `是否使用 ${x}？`],
  ];

  // In-game-only post-match sentence fragments & MTG keyword abilities (scoped to /game, /spectate, /replay
  // so Metagame archetype names like "Storm", "Infect", "Cascade" are never mis-translated)
  const IN_GAME_FRAGMENT_MAP = new Map([
    ['You and', '你与'],
    ['drew after', '战平，历经'],
    ['The match was drawn after', '本场比赛平局，历经'],
    ['You wrest the match from', '你击败了'],
    ['You take the match after', '你赢得了本场比赛，历经'],
    ['You yield the match to', '你向对手认输：'],
    ['takes the match after', '赢得了本场比赛，历经'],
    ['after', '，历经'],
    ['turns.', '回合。'],
    ['turns', '回合'],
    ['turn.', '回合。'],
    ['Last turn', '最后回合'],
  ]);

  // Full MTG Comprehensive Rules keyword dictionary synced from MTGCH official CR (https://mtgch.com/cr):
  // Section 702 (all 195 keyword abilities, 702.2–702.196) + Section 701 keyword actions + Section 207.2c ability words.
  const IN_GAME_KEYWORD_MAP = new Map([
    // --- CR 702 Keyword Abilities (702.2 - 702.196) ---
    ['deathtouch', '死触'],
    ['defender', '守军'],
    ['double strike', '连击'],
    ['enchant', '结附'],
    ['equip', '佩带'],
    ['first strike', '先攻'],
    ['flash', '闪现'],
    ['flying', '飞行'],
    ['haste', '敏捷'],
    ['hexproof', '辟邪'],
    ['indestructible', '不灭'],
    ['intimidate', '威吓'],
    ['landwalk', '地行者'],
    ['lifelink', '系命'],
    ['protection', '保护'],
    ['reach', '延势'],
    ['shroud', '帷幕'],
    ['trample', '践踏'],
    ['vigilance', '警戒'],
    ['ward', '守护'],
    ['banding', '结合'],
    ['rampage', '狂暴'],
    ['cumulative upkeep', '累积维持'],
    ['flanking', '侧面攻击'],
    ['phasing', '时间跳跃'],
    ['buyback', '购回'],
    ['shadow', '次元幽影'],
    ['cycling', '循环'],
    ['echo', '返响'],
    ['horsemanship', '马术'],
    ['fading', '消退'],
    ['kicker', '增幅'],
    ['flashback', '返照'],
    ['madness', '疯魔'],
    ['fear', '恐惧'],
    ['morph', '变身'],
    ['amplify', '增强'],
    ['provoke', '挑拨'],
    ['storm', '风暴'],
    ['affinity', '共鸣'],
    ['entwine', '打包'],
    ['modular', '套件'],
    ['sunburst', '辉映'],
    ['bushido', '武士道'],
    ['soulshift', '转生'],
    ['splice', '通联'],
    ['offering', '献祭'],
    ['ninjutsu', '忍术'],
    ['epic', '历传'],
    ['convoke', '召集'],
    ['dredge', '发掘'],
    ['transmute', '易质'],
    ['bloodthirst', '嗜血'],
    ['haunt', '缠身'],
    ['replicate', '覆诵'],
    ['forecast', '预报'],
    ['graft', '接殖'],
    ['recover', '复还'],
    ['ripple', '涟动'],
    ['split second', '转瞬'],
    ['suspend', '延缓'],
    ['vanishing', '消逝'],
    ['absorb', '抵受'],
    ['aura swap', '灵气转换'],
    ['delve', '掘穴'],
    ['fortify', '构工'],
    ['frenzy', '狂热'],
    ['gravestorm', '坟场风暴'],
    ['poisonous', '剧毒'],
    ['transfigure', '易形'],
    ['champion', '夺冠'],
    ['changeling', '化形'],
    ['evoke', '呼魂'],
    ['hideaway', '掩蔽'],
    ['prowl', '伺机'],
    ['reinforce', '补强'],
    ['conspire', '协力'],
    ['persist', '留存'],
    ['wither', '干枯'],
    ['retrace', '追溯'],
    ['devour', '吞噬'],
    ['exalted', '颂威'],
    ['unearth', '破坟'],
    ['cascade', '倾曳'],
    ['annihilator', '歼灭'],
    ['level up', '升级'],
    ['rebound', '弹回'],
    ['umbra armor', '本影甲'],
    ['infect', '侵染'],
    ['battle cry', '战嚎'],
    ['living weapon', '活化武器'],
    ['undying', '不息'],
    ['miracle', '奇迹'],
    ['soulbond', '魂系'],
    ['overload', '超载'],
    ['scavenge', '食腐'],
    ['unleash', '脱缰'],
    ['cipher', '暗码'],
    ['evolve', '进化'],
    ['extort', '敲诈'],
    ['fuse', '融咒'],
    ['bestow', '神授'],
    ['tribute', '致敬'],
    ['dethrone', '义勇'],
    ['hidden agenda', '秘案'],
    ['outlast', '延生'],
    ['prowess', '灵技'],
    ['dash', '掩袭'],
    ['exploit', '榨取'],
    ['menace', '威慑'],
    ['renown', '铭勇'],
    ['awaken', '醒转'],
    ['devoid', '虚色'],
    ['ingest', '摄食'],
    ['myriad', '繁影'],
    ['surge', '潮涌'],
    ['skulk', '潜匿'],
    ['emerge', '化生'],
    ['escalate', '增效'],
    ['melee', '乱斗'],
    ['crew', '搭载'],
    ['fabricate', '装配'],
    ['partner', '拍档'],
    ['undaunted', '不屈'],
    ['improvise', '拼造'],
    ['aftermath', '余响'],
    ['embalm', '遗存'],
    ['eternalize', '永生'],
    ['afflict', '折磨'],
    ['ascend', '登殿'],
    ['assist', '助力'],
    ['jump-start', '再起'],
    ['mentor', '训导'],
    ['afterlife', '往生'],
    ['riot', '起事'],
    ['spectacle', '揭幕'],
    ['escape', '逸脱'],
    ['companion', '行侣'],
    ['mutate', '合变'],
    ['encore', '返场'],
    ['boast', '炫威'],
    ['foretell', '预示'],
    ['demonstrate', '示范'],
    ['daybound', '昼形'],
    ['nightbound', '夜形'],
    ['daybound and nightbound', '昼形与夜形'],
    ['disturb', '惊扰'],
    ['decayed', '败朽'],
    ['cleave', '贯通'],
    ['training', '见习'],
    ['compleated', '完化'],
    ['reconfigure', '重配'],
    ['blitz', '急袭'],
    ['casualty', '催命'],
    ['enlist', '征列'],
    ['read ahead', '跳读'],
    ['ravenous', '贪食'],
    ['squad', '小队'],
    ['space sculptor', '太空塑师'],
    ['visit', '造访'],
    ['prototype', '试作'],
    ['living metal', '金属生命体'],
    ['more than meets the eye', '远超所见'],
    ['for mirrodin!', '秘罗万岁！'],
    ['toxic', '下毒'],
    ['backup', '后援'],
    ['bargain', '加码'],
    ['craft', '化炼'],
    ['disguise', '伪装'],
    ['solved', '侦结'],
    ['plot', '设谋'],
    ['saddle', '乘驾'],
    ['spree', '追欢'],
    ['freerunning', '自由奔跑'],
    ['gift', '礼赠'],
    ['offspring', '繁生'],
    ['impending', '隐现'],
    ['exhaust', '竭绝'],
    ['max speed', '速度极限'],
    ['start your engines!', '发动引擎！'],
    ['harmonize', '谐颂'],
    ['mobilize', '动员'],
    ['job select', '职业选择'],
    ['tiered', '分级'],
    ['station', '蓄势'],
    ['warp', '跃迁'],
    ['infinity', '∞（无限）'],
    ['∞', '∞（无限）'],
    ['mayhem', '疯乱'],
    ['web-slinging', '蛛丝甩荡'],
    ['firebending', '振火'],
    ['sneak', '奇袭'],
    ['increment', '递增'],
    ['paradigm', '定式'],
    ['power-up', '超能'],
    ['teamwork', '联合'],
    ['storied', '立传'],
    ['beam me up', '光束传送'],

    // --- Keyword Sub-variants & Legacy Names ---
    ['multikicker', '多重增幅'],
    ['megamorph', '巨变身'],
    ['commander ninjutsu', '指挥官忍术'],
    ['totem armor', '替身甲'],
    ['plainswalk', '平原行者'],
    ['islandwalk', '海岛行者'],
    ['swampwalk', '沼泽行者'],
    ['mountainwalk', '山脉行者'],
    ['forestwalk', '树林行者'],
    ['nonbasic landwalk', '非基本地行者'],
    ['snow landwalk', '雪境地行者'],
    ['legendary landwalk', '传奇地行者'],
    ['plainscycling', '循环平原'],
    ['islandcycling', '循环海岛'],
    ['swampcycling', '循环沼泽'],
    ['mountaincycling', '循环山脉'],
    ['forestcycling', '循环树林'],
    ['basic landcycling', '循环基本地'],
    ['landcycling', '循环地'],
    ['wizardcycling', '循环法术师'],
    ['slivercycling', '循环裂片妖'],
    ['typecycling', '类别循环'],

    // --- CR 701 Keyword Actions ---
    ['behold', '请援'],
    ['fight', '互斗'],
    ['goad', '煽惑'],
    ['investigate', '探查'],
    ['mill', '磨'],
    ['regenerate', '重生'],
    ['scry', '占卜'],
    ['surveil', '刺探'],
    ['transform', '转化'],
    ['convert', '转换'],
    ['fateseal', '论命'],
    ['clash', '比点'],
    ['planeswalk', '时空换境'],
    ['set in motion', '发动'],
    ['abandon', '撤废'],
    ['proliferate', '增殖'],
    ['detain', '拘留'],
    ['populate', '殖民'],
    ['monstrosity', '蛮化'],
    ['bolster', '振励'],
    ['manifest', '显化'],
    ['meld', '融合'],
    ['exert', '耗竭'],
    ['explore', '勘察'],
    ['assemble', '组装'],
    ['adapt', '演化'],
    ['amass', '囤兵'],
    ['venture into the dungeon', '深入地城'],
    ['connive', '筹谋'],
    ['incubate', '抚育'],
    ['the ring tempts you', '魔戒引诱你'],
    ['face a villainous choice', '面临邪恶抉择'],
    ['time travel', '时间旅行'],
    ['discover', '倾探'],
    ['cloak', '匿伏'],
    ['collect evidence', '搜证'],
    ['suspect', '怀疑'],
    ['forage', '觅粮'],
    ['manifest dread', '显化惧象'],
    ['endure', '续战'],
    ['harness', '掌控'],
    ['airbend', '截气'],
    ['earthbend', '运土'],
    ['waterbend', '截水'],
    ['blight', '衰萎'],
    ['recruit', '募兵'],
    ['empower jace', '聚能杰斯'],
    ['assimilate', '同化'],

    // --- CR 207.2c Ability Words ---
    ['adamant', '固色'],
    ['addendum', '附案'],
    ['alliance', '联手'],
    ['battalion', '协战'],
    ['battlefront', '前线'],
    ['bloodrush', '血激'],
    ['celebration', '欢庆'],
    ['channel', '魂力'],
    ['chroma', '渲色'],
    ['cohort', '齐力'],
    ['constellation', '星彩'],
    ['converge', '聚辉'],
    ["council's dilemma", '议争'],
    ['coven', '鸠集'],
    ['delirium', '躁狂'],
    ['descend 4', '落坟4'],
    ['descend 8', '落坟8'],
    ['disappear', '消失'],
    ['domain', '领土'],
    ['eerie', '异景'],
    ['eminence', '威仪'],
    ['enrage', '激怒'],
    ['fateful hour', '命悬一刻'],
    ['fathomless descent', '落坟无边'],
    ['federation', '星际联邦'],
    ['ferocious', '威猛'],
    ['flurry', '连咒'],
    ['formidable', '强横'],
    ['grandeur', '声威'],
    ['hellbent', '背水战'],
    ['heroic', '勇行'],
    ['imprint', '压印'],
    ['infusion', '输注'],
    ['inspired', '启悟'],
    ['join forces', '携手'],
    ['kinship', '血族'],
    ['landfall', '地落'],
    ['lieutenant', '副官'],
    ['magecraft', '魔艺'],
    ['metalcraft', '金技'],
    ['morbid', '丧心'],
    ['opus', '炫示'],
    ['pack tactics', '集群战术'],
    ['paradox', '悖论'],
    ['parley', '论争'],
    ['radiance', '辉耀'],
    ['raid', '突击'],
    ['rally', '奋扬'],
    ['renew', '复新'],
    ['repartee', '连辞'],
    ['revolt', '反抗'],
    ['rulebreaker', '逾矩'],
    ['secret council', '密议'],
    ['seek out', '找寻'],
    ['spell mastery', '精熟咒语'],
    ['strange new worlds', '奇异新世界'],
    ['strive', '积力'],
    ['survival', '生还'],
    ['sweep', '扫平'],
    ['tempting offer', '诱引'],
    ['threshold', '门槛'],
    ['undergrowth', '朽力'],
    ['valiant', '英武'],
    ['vivid', '异彩'],
    ['void', '空洞'],
    ['will of the council', '议定'],
  ]);

  const PROT_TARGET_MAP = {
    white: '白',
    blue: '蓝',
    black: '黑',
    red: '红',
    green: '绿',
    colorless: '无色',
    multicolored: '多色',
    monocolored: '单色',
    artifacts: '神器',
    creatures: '生物',
    instants: '瞬间',
    sorceries: '法术',
    enchantments: '结界',
    planeswalkers: '鹏洛客',
    lands: '地',
    demons: '恶魔',
    dragons: '龙',
    goblins: '鬼怪',
    zombies: '灵俑',
    everything: '一切',
  };

  const AFFINITY_TARGET_MAP = {
    artifacts: '神器',
    plains: '平原',
    islands: '海岛',
    swamps: '沼泽',
    mountains: '山脉',
    forests: '树林',
    creatures: '生物',
    enchantments: '结界',
    lands: '地',
    equipment: '武具',
    food: '食品',
    tokens: '衍生物',
    outlaws: '歹徒',
    lizards: '蜥蜴',
    knights: '骑士',
    goblins: '鬼怪',
    elves: '妖精',
    zombies: '灵俑',
    orcs: '半兽人',
    slivers: '裂片妖',
    arcane: '古咒',
    'instant or sorcery': '瞬间或法术',
  };

  function translateInGameKeyword(str) {
    const exact = IN_GAME_KEYWORD_MAP.get(str.toLowerCase());
    if (exact) return exact;

    let m;
    if ((m = str.match(/^Affinity for (.+)$/i))) {
      const t = AFFINITY_TARGET_MAP[m[1].toLowerCase()] || translateSubTerm(m[1]);
      return `${t}共鸣`;
    }
    if ((m = str.match(/^Protection from (.+)$/i))) {
      const t = PROT_TARGET_MAP[m[1].toLowerCase()] || translateSubTerm(m[1]);
      return `反${t}保护`;
    }
    if ((m = str.match(/^Hexproof from (.+)$/i))) {
      const t = PROT_TARGET_MAP[m[1].toLowerCase()] || translateSubTerm(m[1]);
      return `反${t}辟邪`;
    }
    if ((m = str.match(/^Enchant (.+)$/i))) {
      const t = AFFINITY_TARGET_MAP[m[1].toLowerCase()] || translateForgeNounPhrase(m[1]);
      return `结附于${t}`;
    }
    if ((m = str.match(/^Splice onto (.+?)\s+(\{[^}]+\}(?:\s*\{[^}]+\})*)$/i))) {
      const t = AFFINITY_TARGET_MAP[m[1].toLowerCase()] || translateSubTerm(m[1]);
      return `通联${t} ${m[2]}`;
    }
    if ((m = str.match(/^Partner with (.+)$/i))) {
      return `与 ${m[1]} 拍档`;
    }
    if ((m = str.match(/^Amass ([A-Za-z]+)\s+(\d+|X)$/i))) {
      const t = AFFINITY_TARGET_MAP[m[1].toLowerCase()] || m[1];
      return `囤兵${t} ${m[2]}`;
    }
    // Generic parameterized keyword with number + dash cost (e.g. "Suspend 3—{W}", "Impending 4—{1}{G}{G}", "Awaken 4—{5}{B}{B}")
    if ((m = str.match(/^([A-Za-z][A-Za-z\s'-]{1,26}?)\s+(\d+|X)\s*[—-]\s*(.+)$/))) {
      const kw = IN_GAME_KEYWORD_MAP.get(m[1].toLowerCase());
      if (kw) return `${kw} ${m[2]}～${translateForgeCost(m[3])}`;
    }
    // Generic parameterized keyword with dash cost (e.g. "Ward—Pay 2 life", "Blitz—{2}{B}{B}", "Cumulative upkeep—{1}")
    if ((m = str.match(/^([A-Za-z][A-Za-z\s'-]{1,26}?)\s*[—-]\s*(.+)$/))) {
      const kw = IN_GAME_KEYWORD_MAP.get(m[1].toLowerCase());
      if (kw) return `${kw}～${translateForgeCost(m[2])}`;
    }
    // Generic parameterized keyword with number or mana cost (covers all 195+ CR 702 keywords: Ward {2}, Saddle 1, Crew 3, Warp {1}{U}, Mobilize 2, etc.)
    if ((m = str.match(/^([A-Za-z][A-Za-z\s'-]{1,26}?)\s+(\d+|X|\{[^}]+\}(?:\s*\{[^}]+\})*)$/))) {
      const kw = IN_GAME_KEYWORD_MAP.get(m[1].toLowerCase());
      if (kw) return `${kw} ${m[2]}`;
    }
    return null;
  }

  function translateUiString(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const normalized = raw.replace(/\u2019/g, "'").replace(/\u00A0/g, ' ');
    const inMatchRoute =
      location.pathname.startsWith('/game') ||
      location.pathname.startsWith('/spectate') ||
      location.pathname.startsWith('/replay');

    // Context-sensitive disambiguation for words with different meanings across pages
    if (normalized === 'Draw') {
      return location.pathname.startsWith('/settings') || inMatchRoute ? '抓牌' : '平';
    }
    if (normalized === 'Full') {
      return location.pathname.startsWith('/settings') ? '完整' : '已满';
    }
    if (normalized === 'Table') {
      return location.pathname.startsWith('/metagame') ? '表格' : '房间';
    }

    const exact = UI_EXACT_MAP.get(normalized);
    if (exact) return exact;

    if (inMatchRoute) {
      const frag = IN_GAME_FRAGMENT_MAP.get(normalized);
      if (frag) return frag;
    }

    for (let i = 0; i < UI_PATTERNS.length; i++) {
      const [re, fn] = UI_PATTERNS[i];
      const m = normalized.match(re);
      if (m) return fn(...m);
    }

    for (let i = 0; i < FORGE_PROMPT_RULES.length; i++) {
      const [re, fn] = FORGE_PROMPT_RULES[i];
      const m = normalized.match(re);
      if (m) return fn(...m);
    }

    if (inMatchRoute) {
      const kw = translateInGameKeyword(normalized);
      if (kw) return kw;
    }

    // Generic middle-dot ("A · B") composite splitter (e.g. "Practice · Constructed", "Ranked · Modern")
    if (normalized.includes(' · ')) {
      const parts = normalized.split(' · ');
      if (parts.length >= 2 && parts.length <= 4) {
        let changed = 0;
        let allSafe = true;
        const out = parts.map((p) => {
          const t = p.trim();
          if (!t) return p;
          if (/^[\d,./%+:-]+$/.test(t)) return t;
          const tr = translateUiString(t);
          if (tr && tr !== t) {
            changed += 1;
            return tr;
          }
          allSafe = false;
          return t;
        });
        if (changed > 0 && (allSafe || changed >= 1)) {
          return out.join(' · ');
        }
      }
    }
    return null;
  }

  // System placeholders that live inside user-content containers (.es-tbl-deck-n / .es-tbl-name)
  // so we translate Endstep's built-in prompts without ever touching a player's username or deck name.
  const SYSTEM_SLOT_PLACEHOLDERS = new Set([
    'Mirrors your deck · choose another',
    'Mirrors your deck',
    'Auto-pilot, mirrors your deck',
    'Choose your deck',
    'Choose your deck.',
    "Choose the AI's deck",
    'No deck: the engine deals one',
    'No deck needed',
    'No deck chosen',
    'Open seat',
  ]);

  const textStateMap = new WeakMap(); // Text -> { orig, applied }
  const attrStateMap = new WeakMap(); // Element -> { [attr]: { orig, applied } }
  const UI_ATTRS = ['placeholder', 'title', 'aria-label'];

  function isExcludedForUi(node) {
    const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    if (!el) return true;
    return Boolean(el.closest && el.closest(UI_EXCLUDE_SELECTOR));
  }

  function translateSpecialContextText(textNode, trimmed) {
    const parent = textNode.parentElement;
    if (!parent) return null;

    // Top-bar live counter: <b>1,653</b><span> online</span><span> · </span><b>314</b><span> games</span>
    if (parent.closest('.es-live-fig')) {
      if (trimmed === 'online') return '人在线';
      if (trimmed === 'games' || trimmed === 'game') return '局对战';
    }
    if (parent.closest('.es-play-sec-count') && trimmed === 'online') {
      return '人在线';
    }

    // System placeholders inside .es-tbl-deck-n / .es-tbl-name (without touching real deck/player names)
    if (parent.closest('.es-tbl-deck-n, .es-tbl-name')) {
      const norm = trimmed.replace(/\u2019/g, "'").replace(/\u00A0/g, ' ');
      if (SYSTEM_SLOT_PLACEHOLDERS.has(norm) || /^\d+\s+open seats?$/i.test(norm)) {
        return translateUiString(norm);
      }
    }
    return null;
  }

  function processTextNode(textNode) {
    if (!textNode || textNode.nodeType !== Node.TEXT_NODE) return;

    const cur = textNode.nodeValue || '';
    const state = textStateMap.get(textNode);

    if (!settings.translateUI) {
      if (state && cur === state.applied) {
        textNode.nodeValue = state.orig;
      }
      textStateMap.delete(textNode);
      return;
    }

    if (state && cur === state.applied) return;

    const trimmed = cur.trim();
    if (!trimmed) return;

    let zh = translateSpecialContextText(textNode, trimmed);
    if (!zh) {
      if (isExcludedForUi(textNode)) return;
      zh = translateUiString(trimmed);
    }
    if (!zh || zh === trimmed) return;

    let leading = cur.slice(0, cur.indexOf(trimmed));
    const trailing = cur.slice(cur.indexOf(trimmed) + trimmed.length);
    if (/^[，。、；：！？）】」』]/.test(zh)) leading = '';
    const nextVal = leading + zh + trailing;

    textStateMap.set(textNode, { orig: cur, applied: nextVal });
    textNode.nodeValue = nextVal;
  }

  function processElementAttrs(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return;
    if (isExcludedForUi(el)) return;

    let map = attrStateMap.get(el);

    if (!settings.translateUI) {
      if (!map) return;
      for (const attr of UI_ATTRS) {
        const st = map[attr];
        if (st && el.getAttribute(attr) === st.applied) {
          el.setAttribute(attr, st.orig);
        }
      }
      attrStateMap.delete(el);
      return;
    }

    for (const attr of UI_ATTRS) {
      const cur = el.getAttribute(attr);
      if (!cur) continue;
      const st = map ? map[attr] : null;
      if (st && cur === st.applied) continue;

      const trimmed = cur.trim();
      if (!trimmed) continue;
      const zh = translateUiString(trimmed);
      if (!zh || zh === trimmed) continue;

      if (!map) {
        map = {};
        attrStateMap.set(el, map);
      }
      map[attr] = { orig: cur, applied: zh };
      el.setAttribute(attr, zh);
    }
  }

  function symbolToScryfallCode(token) {
    const inner = token.replace(/^\{|\}$/g, '').trim().toUpperCase();
    if (inner === '1/2') return 'HALF';
    return inner.replace(/\//g, '');
  }

  function buildOracleFragmentFromMtgchHtml(oracleHtml) {
    const frag = document.createDocumentFragment();
    if (!oracleHtml) return frag;

    const doc = new DOMParser().parseFromString(`<div>${oracleHtml}</div>`, 'text/html');
    const root = doc.body.firstElementChild;
    if (!root) return frag;

    const paragraphs = root.querySelectorAll('p');
    const blocks = paragraphs.length > 0 ? Array.from(paragraphs) : [root];

    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      const p = document.createElement('p');
      p.style.cssText = 'margin:0 0 0.55em 0;line-height:1.5;';
      if (i === blocks.length - 1) p.style.marginBottom = '0';

      for (const child of Array.from(block.childNodes)) {
        if (child.nodeType === Node.TEXT_NODE) {
          p.appendChild(document.createTextNode(child.textContent || ''));
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          if (child.classList && child.classList.contains('chromana')) {
            const sym = (child.textContent || '').trim();
            const code = symbolToScryfallCode(sym);
            if (code) {
              const symImg = document.createElement('img');
              symImg.className = 'es-pip';
              symImg.alt = sym;
              symImg.src = `https://svgs.scryfall.io/card-symbols/${encodeURIComponent(code)}.svg`;
              symImg.style.cssText = 'display:inline-block;height:1.05em;width:auto;vertical-align:-0.16em;margin:0 1px;';
              p.appendChild(symImg);
            } else {
              p.appendChild(document.createTextNode(sym));
            }
          } else {
            p.appendChild(document.createTextNode(child.textContent || ''));
          }
        }
      }

      if (p.childNodes.length > 0) frag.appendChild(p);
    }

    return frag;
  }

  const detailTextNodesMap = new WeakMap(); // dialog -> Map<Text, { orig, applied }>

  function normalizeTypeLineForCompare(s) {
    return (s || '').replace(/[\u2014\u2013]/g, '-').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  function restoreCardDetailDialog(dialog, oracleEl) {
    if (oracleEl) {
      if (oracleEl.dataset.mtgchOrigHidden === '1') {
        oracleEl.style.display = '';
        delete oracleEl.dataset.mtgchOrigHidden;
      }
      const sib = oracleEl.nextElementSibling;
      if (sib && sib.classList && sib.classList.contains('mtgch-zh-oracle')) {
        sib.style.display = 'none';
      }
    }
    if (dialog) {
      const saved = detailTextNodesMap.get(dialog);
      if (saved) {
        for (const [tn, st] of saved.entries()) {
          if (tn.isConnected && tn.nodeValue === st.applied) {
            tn.nodeValue = st.orig;
          }
        }
        saved.clear();
      }
      delete dialog.dataset.mtgchDetailSig;
    }
  }

  function setLongestTextNodeInEl(container, el, text, savedMap) {
    if (!el || !text) return;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let best = null;
    let tn;
    while ((tn = walker.nextNode())) {
      if (!best || (tn.nodeValue || '').length > (best.nodeValue || '').length) best = tn;
    }
    if (!best) return;
    const raw = best.nodeValue || '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed === text) return;
    const leading = raw.slice(0, raw.indexOf(trimmed));
    const trailing = raw.slice(raw.indexOf(trimmed) + trimmed.length);
    const nextVal = leading + text + trailing;
    savedMap.set(best, { orig: raw, applied: nextVal });
    best.nodeValue = nextVal;
  }

  function applyOracleOverlay(oracleEl, oracleHtml) {
    const sib = oracleEl.nextElementSibling;
    if (oracleHtml) {
      let zhBox = sib && sib.classList && sib.classList.contains('mtgch-zh-oracle') ? sib : null;
      if (!zhBox) {
        zhBox = document.createElement('div');
        zhBox.className = 'mtgch-zh-oracle';
        zhBox.setAttribute('translate', 'no');
        zhBox.style.cssText = 'font-size:inherit;color:inherit;white-space:normal;';
        oracleEl.insertAdjacentElement('afterend', zhBox);
      }
      zhBox.replaceChildren(buildOracleFragmentFromMtgchHtml(oracleHtml));
      zhBox.style.display = '';
      oracleEl.style.display = 'none';
      oracleEl.dataset.mtgchOrigHidden = '1';
    } else if (oracleEl.dataset.mtgchOrigHidden === '1') {
      oracleEl.style.display = '';
      delete oracleEl.dataset.mtgchOrigHidden;
      if (sib && sib.classList && sib.classList.contains('mtgch-zh-oracle')) sib.style.display = 'none';
    }
  }

  function translateCardDetailDialog(oracleEl) {
    if (!oracleEl || !oracleEl.isConnected) return;
    const dialog = oracleEl.closest('[role="dialog"], [role="region"]') || oracleEl.parentElement;
    if (!dialog) return;

    if (!settings.translateUI || isAltPeeking) {
      restoreCardDetailDialog(dialog, oracleEl);
      return;
    }

    const img = dialog.querySelector('img[data-mtgch-key]') || dialog.querySelector('img[data-testid="card-img"]');
    let key = '';
    let side = 'front';
    if (img) {
      if (!img.dataset.mtgchKey) processImg(img);
      key = img.dataset.mtgchKey || '';
      side = img.dataset.mtgchSide || 'front';
    }
    if (!key) {
      const label = (dialog.getAttribute('aria-label') || '').replace(/\s*(?:details|详情)\s*$/i, '').trim();
      if (label) {
        key = `nm:${label.toLowerCase()}`;
        if (!keyMetaMap.has(key)) {
          keyMetaMap.set(key, { kind: 'nm', key, id: '', side: 'front', size: 'normal', set: '', cn: '', name: label });
        }
      }
    }
    if (!key) return;

    const rec = memCache.get(key);
    if (!isRecordFresh(rec)) {
      const meta = keyMetaMap.get(key) || (img ? parseCardImageUrl(img.dataset.mtgchOrigSrc || getRawImgSrc(img)) : null);
      if (meta) enqueueLookup(meta, true);
      return;
    }

    const effectiveSide = side === 'back' || rec.defaultSide === 'back' ? 'back' : 'front';
    const faceText = effectiveSide === 'back' ? rec.face1Text || rec.face0Text : rec.face0Text;
    if (!faceText) {
      restoreCardDetailDialog(dialog, oracleEl);
      return;
    }

    const sig = `${key}:${effectiveSide}`;
    const sib = oracleEl.nextElementSibling;
    const hasActiveOverlay = sib && sib.classList && sib.classList.contains('mtgch-zh-oracle') && sib.style.display !== 'none';
    if (dialog.dataset.mtgchDetailSig === sig && hasActiveOverlay) return;

    const prevSaved = detailTextNodesMap.get(dialog);
    if (prevSaved) {
      for (const [tn, st] of prevSaved.entries()) {
        if (tn.isConnected && tn.nodeValue === st.applied) tn.nodeValue = st.orig;
      }
      prevSaved.clear();
    }

    applyOracleOverlay(oracleEl, faceText.oracleHtml);

    const targetNameEn = (faceText.nameEn || '').toLowerCase();
    const targetTypeEn = normalizeTypeLineForCompare(faceText.typeLineEn);
    if (faceText.name || faceText.typeLine) {
      let saved = detailTextNodesMap.get(dialog);
      if (!saved) {
        saved = new Map();
        detailTextNodesMap.set(dialog, saved);
      }
      const walker = document.createTreeWalker(dialog, NodeFilter.SHOW_TEXT);
      let tn;
      while ((tn = walker.nextNode())) {
        const parent = tn.parentElement;
        if (!parent) continue;
        if (parent.closest('[data-testid="card-detail-oracle"], .mtgch-zh-oracle, [data-testid="card-detail-mana"]')) {
          continue;
        }
        const raw = tn.nodeValue || '';
        const trimmed = raw.trim();
        if (!trimmed) continue;

        let replacement = null;
        if (faceText.name && targetNameEn && trimmed.toLowerCase() === targetNameEn) {
          replacement = faceText.name;
        } else if (faceText.typeLine && targetTypeEn && normalizeTypeLineForCompare(trimmed) === targetTypeEn) {
          replacement = faceText.typeLine;
        }

        if (replacement && replacement !== trimmed) {
          const leading = raw.slice(0, raw.indexOf(trimmed));
          const trailing = raw.slice(raw.indexOf(trimmed) + trimmed.length);
          const nextVal = leading + replacement + trailing;
          saved.set(tn, { orig: raw, applied: nextVal });
          tn.nodeValue = nextVal;
        }
      }
    }

    dialog.dataset.mtgchDetailSig = sig;
  }

  // Translate CardSheet (.es-cs) & Classic Card Box (.es-ct)
  function translateCardSheetContainer(container, nameSel, typeSel, oracleSel) {
    if (!container || !container.isConnected) return;
    const nameEl = container.querySelector(nameSel);
    const oracleEl = container.querySelector(oracleSel);
    if (!nameEl || !oracleEl) return;

    if (!settings.translateUI || isAltPeeking) {
      restoreCardDetailDialog(container, oracleEl);
      return;
    }

    // Preserve original English name in dataset so re-scans after translation still know the card
    let enName = container.dataset.mtgchSheetEnName || '';
    const currentNameText = (nameEl.textContent || '').trim();
    if (!enName && currentNameText && !/[\u4e00-\u9fff]/.test(currentNameText)) {
      enName = currentNameText;
      container.dataset.mtgchSheetEnName = enName;
    } else if (currentNameText && !/[\u4e00-\u9fff]/.test(currentNameText) && currentNameText !== enName) {
      enName = currentNameText;
      container.dataset.mtgchSheetEnName = enName;
      delete container.dataset.mtgchDetailSig;
    }

    const img = container.querySelector('img[data-mtgch-key]');
    let key = img && img.dataset.mtgchKey ? img.dataset.mtgchKey : '';
    let side = img && img.dataset.mtgchSide ? img.dataset.mtgchSide : 'front';
    if (!key && enName) {
      key = `nm:${enName.toLowerCase()}`;
      if (!keyMetaMap.has(key)) {
        keyMetaMap.set(key, { kind: 'nm', key, id: '', side: 'front', size: 'normal', set: '', cn: '', name: enName });
      }
    }
    if (!key) return;

    const rec = memCache.get(key);
    if (!isRecordFresh(rec)) {
      const meta = keyMetaMap.get(key);
      if (meta) enqueueLookup(meta, true);
      return;
    }

    const effectiveSide = side === 'back' || rec.defaultSide === 'back' ? 'back' : 'front';
    const faceText = effectiveSide === 'back' ? rec.face1Text || rec.face0Text : rec.face0Text;
    if (!faceText) return;

    const sig = `${key}:${effectiveSide}`;
    const sib = oracleEl.nextElementSibling;
    const hasActiveOverlay = sib && sib.classList && sib.classList.contains('mtgch-zh-oracle') && sib.style.display !== 'none';
    if (container.dataset.mtgchDetailSig === sig && hasActiveOverlay) return;

    let saved = detailTextNodesMap.get(container);
    if (saved) {
      for (const [tn, st] of saved.entries()) {
        if (tn.isConnected && tn.nodeValue === st.applied) tn.nodeValue = st.orig;
      }
      saved.clear();
    } else {
      saved = new Map();
      detailTextNodesMap.set(container, saved);
    }

    applyOracleOverlay(oracleEl, faceText.oracleHtml);
    if (faceText.name) setLongestTextNodeInEl(container, nameEl, faceText.name, saved);
    const typeEl = container.querySelector(typeSel);
    if (typeEl && faceText.typeLine) setLongestTextNodeInEl(container, typeEl, faceText.typeLine, saved);

    container.dataset.mtgchDetailSig = sig;
  }

  function scanAllCardDetailDialogs() {
    if (!document.body) return;
    const oracles = document.querySelectorAll('[data-testid="card-detail-oracle"]');
    for (const el of oracles) {
      translateCardDetailDialog(el);
    }
    const sheets = document.querySelectorAll('.es-cs');
    for (const sheet of sheets) {
      translateCardSheetContainer(sheet, '.es-cs-h1 h2', '.es-cs-tl', '.es-ct-o');
    }
    const classics = document.querySelectorAll('.es-ct');
    for (const box of classics) {
      if (box.closest('.es-cs')) continue;
      translateCardSheetContainer(box, '.es-ct-fh b', '.es-ct-tl', '.es-ct-o');
    }
  }

  // =========================================================================
  // 9c. Game Log Full-Line Translator (.gl-line, .gl-turn, .gl-phase, .gl-card-name)
  // =========================================================================
  const LOG_ZONE_MAP = {
    Library: '牌库',
    Hand: '手牌',
    Battlefield: '战场',
    Graveyard: '坟墓场',
    Exile: '放逐区',
    Stack: '堆叠',
    Command: '统帅区',
    Sideboard: '备牌',
  };

  const LOG_PHASE_MAP = {
    UNTAP: '重置步骤',
    UPKEEP: '维持步骤',
    DRAW: '抓牌步骤',
    BEGINNING: '开始阶段',
    MAIN1: '行动阶段 1',
    PRECOMBAT_MAIN: '行动阶段 1',
    'MAIN PHASE': '行动阶段',
    MAIN_PHASE: '行动阶段',
    'MAIN PHASE (POST-COMBAT)': '战后行动阶段',
    COMBAT: '战斗阶段',
    COMBAT_BEGIN: '战斗开始',
    BEGIN_COMBAT: '战斗开始',
    COMBAT_DECLARE_ATTACKERS: '宣告攻击者',
    COMBAT_DECLARE_BLOCKERS: '宣告阻挡者',
    COMBAT_FIRST_STRIKE_DAMAGE: '先攻伤害',
    COMBAT_DAMAGE: '战斗伤害',
    COMBAT_END: '战斗结束',
    MAIN2: '行动阶段 2',
    POSTCOMBAT_MAIN: '行动阶段 2',
    ENDING: '结束阶段',
    'END STEP': '结束步骤',
    END_STEP: '结束步骤',
    END_OF_TURN: '结束步骤',
    END: '结束步骤',
    CLEANUP: '清除步骤',
  };

  function translateGameLogSentence(en) {
    let out = en;
    const Z = '(Library|Hand|Battlefield|Graveyard|Exile|Stack|Command|Sideboard)';

    out = out.replace(new RegExp(`^(.+?): ${Z} -> ${Z}$`), (_, who, fromZ, toZ) => {
      const subject = who === 'a card' ? '一张牌' : who;
      return `${subject}：${LOG_ZONE_MAP[fromZ] || fromZ} → ${LOG_ZONE_MAP[toZ] || toZ}`;
    });

    out = out.replace(/^Game started\. (.+) goes first\.$/, '对局开始，$1 先手。');
    out = out.replace(/^(.+) chose to mulligan\.?$/, '$1 选择调度。');
    out = out.replace(/^(.+) mulliganed to (\d+)\.?$/, '$1 调度至 $2 张。');
    out = out.replace(/^(.+) keeps (\d+) cards? after (\d+) mulligans?\.?$/, '$1 调度 $3 次后保留 $2 张。');
    out = out.replace(/^(.+) (?:keeps|kept) (\d+)(?: cards?)?\.?$/, '$1 保留了 $2 张。');
    out = out.replace(/^(.+) has kept a hand of (\d+) cards?\.?$/, '$1 保留了 $2 张起手。');
    out = out.replace(/^(.+) shuffled their library\.?$/, '$1 洗了牌库。');

    out = out.replace(/^(.+?) played (.+)$/, '$1 使用了 $2');
    out = out.replace(/^(.+?) cast (.+?)( targeting)?$/, (_, p, c, tgt) => `${p} 施放了 ${c}${tgt ? '（指定目标）' : ''}`);
    out = out.replace(
      /^(.+?) activated (.+?)( targeting)?$/,
      (_, p, c, tgt) => `${p} 起动了 ${c}${tgt ? '（指定目标）' : ''}`
    );
    out = out.replace(
      /^(.+?) triggered (.+?)( targeting)?$/,
      (_, p, c, tgt) => `${p} 触发了 ${c}${tgt ? '（指定目标）' : ''}`
    );
    out = out.replace(/^(.+?) declared (\d+) attackers?$/, '$1 宣告了 $2 个攻击者');
    out = out.replace(/^(.+?) declared (\d+) blockers?$/, '$1 宣告了 $2 个阻挡者');
    out = out.replace(/^(.+)'s life: (\d+) -> (\d+)$/, '$1 的生命：$2 → $3');
    out = out.replace(/^(.+) deals (\d+) combat damage to (.+?)\.?$/, '$1 对 $3 造成 $2 点战斗伤害。');
    out = out.replace(/^(.+) deals (\d+) damage to (.+?)\.?$/, '$1 对 $3 造成 $2 点伤害。');
    out = out.replace(
      /^(.+) got (\d+) ([+-]\d+\/[+-]\d+) counter\(s\) \((\d+) total\)$/,
      '$1 获得 $2 个 $3 指示物（共 $4 个）'
    );
    out = out.replace(/^(.+) phased out\.?$/, '$1 跃离。');
    out = out.replace(/^(.+) phased in\.?$/, '$1 跃回。');
    out = out.replace(/^(.+) took back their last action\.?$/, '$1 撤销了上一步操作。');
    out = out.replace(
      /^(.+) surveiled \((\d+) to (top|graveyard)\)$/,
      (_, p, n, w) => `${p} 刺探 ${n} 张（置于${w === 'top' ? '牌库顶' : '坟墓场'}）`
    );
    out = out.replace(/^(.+) scried (\d+)\.?$/, '$1 占卜 $2。');
    out = out.replace(/^(.+) enters(?: the battlefield)? tapped\.?$/, '$1 横置进场。');
    out = out.replace(/^Combat ended\.?$/, '战斗阶段结束。');
    out = out.replace(/^Send countered spell to Graveyard\.?$/, '已被反击的咒语置入坟墓场。');
    out = out.replace(/^(.+?) milled (.+?) and (.+?)\.?$/, '$1 磨掉了 $2 与 $3。');
    out = out.replace(/^(.+?) milled (\d+) cards?\.?$/, '$1 磨掉了 $2 张牌。');
    out = out.replace(/^(.+?) draws? (\d+) cards?\.?$/, '$1 抓了 $2 张牌。');
    out = out.replace(/^(.+?) draws? a card\.?$/, '$1 抓了一张牌。');
    out = out.replace(/^(.+) removed from stack\.?$/, '$1 离开堆叠。');
    out = out.replace(/^removed from stack\.?$/, '离开堆叠。');

    out = out.replace(/\[Zone Changer: (.+?)\]/g, '[区域变更：$1]');
    out = out.replace(/\[Attacker: (.+?)\]/g, '[攻击者：$1]');
    out = out.replace(/\[Phase: (.+?)\]/g, '[阶段：$1]');
    out = out.replace(/\[Targeting: (.+?)\]/g, '[目标：$1]');
    out = out.replace(/\[Card: (.+?)\]/g, '[卡牌：$1]');
    out = out.replace(/\[Activator: (.+?)\]/g, '[起动者：$1]');
    out = out.replace(/\[SpellAbility: (.+?)\]/g, '[异能：$1]');

    if (out !== en) out = out.replace(/\.\s*$/, '。');
    return out;
  }

  const logLineSavedMap = new WeakMap(); // lineEl -> Array<{ node: Text, orig: string, applied: string }>

  function restoreLogLine(lineEl) {
    const saved = logLineSavedMap.get(lineEl);
    if (!saved) return;
    for (const entry of saved) {
      if (entry.node.isConnected && entry.node.nodeValue === entry.applied) {
        entry.node.nodeValue = entry.orig;
      }
    }
    logLineSavedMap.delete(lineEl);
    delete lineEl.dataset.mtgchLogDone;
  }

  function translateGameLogLine(lineEl) {
    if (!lineEl || !lineEl.isConnected) return;
    if (!settings.translateUI) {
      restoreLogLine(lineEl);
      return;
    }
    if (lineEl.dataset.mtgchLogDone === '1') return;

    const gaps = [[]];
    let hasImg = false;
    (function collect(node) {
      for (let c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === Node.TEXT_NODE) {
          gaps[gaps.length - 1].push(c);
        } else if (c.nodeType === Node.ELEMENT_NODE) {
          if (c.tagName === 'IMG') {
            hasImg = true;
          } else if (c.classList && (c.classList.contains('gl-card-name') || c.classList.contains('gl-card-name-static'))) {
            gaps.push([]);
          } else {
            collect(c);
          }
        }
      }
    })(lineEl);

    if (hasImg) return;

    let assembled = '';
    for (let i = 0; i < gaps.length; i++) {
      if (i > 0) assembled += `\u0001${i - 1}\u0001`;
      for (const tn of gaps[i]) assembled += tn.nodeValue || '';
    }
    const trimmed = assembled.replace(/\s+/g, ' ').trim();
    if (!trimmed || /[\u4e00-\u9fff]/.test(trimmed)) return;

    const zh = translateGameLogSentence(trimmed);
    if (!zh || zh === trimmed) return;

    const parts = [];
    let last = 0;
    let m;
    const re = /\u0001(\d+)\u0001/g;
    while ((m = re.exec(zh))) {
      parts.push(zh.slice(last, m.index));
      if (Number(m[1]) !== parts.length - 1) return;
      last = re.lastIndex;
    }
    parts.push(zh.slice(last));
    if (parts.length !== gaps.length) return;
    for (let i = 0; i < gaps.length; i++) {
      if (parts[i] && gaps[i].length === 0) return;
    }

    const saved = [];
    for (let i = 0; i < gaps.length; i++) {
      const nodes = gaps[i];
      if (!nodes.length) continue;
      saved.push({ node: nodes[0], orig: nodes[0].nodeValue, applied: parts[i] });
      nodes[0].nodeValue = parts[i];
      for (let k = 1; k < nodes.length; k++) {
        saved.push({ node: nodes[k], orig: nodes[k].nodeValue, applied: '' });
        nodes[k].nodeValue = '';
      }
    }
    logLineSavedMap.set(lineEl, saved);
    lineEl.dataset.mtgchLogDone = '1';
  }

  function translateLogCardNameButton(btn) {
    if (!btn || !btn.isConnected) return;

    if (!settings.translateUI || isAltPeeking) {
      if (btn.dataset.mtgchEnName && btn.dataset.mtgchZhApplied === '1') {
        const tw = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
        const first = tw.nextNode();
        if (first) first.nodeValue = btn.dataset.mtgchEnName;
        delete btn.dataset.mtgchZhApplied;
      }
      return;
    }

    let enName = btn.dataset.mtgchEnName || '';
    const cur = (btn.textContent || '').trim();
    if (!enName && cur && !/[\u4e00-\u9fff]/.test(cur)) {
      enName = cur;
      btn.dataset.mtgchEnName = enName;
    }
    if (!enName) return;
    if (btn.dataset.mtgchZhApplied === '1' && /[\u4e00-\u9fff]/.test(cur)) return;

    const key = `nm:${enName.toLowerCase()}`;
    const rec = memCache.get(key);
    if (!isRecordFresh(rec)) {
      if (!keyMetaMap.has(key)) {
        keyMetaMap.set(key, { kind: 'nm', key, id: '', side: 'front', size: 'normal', set: '', cn: '', name: enName });
      }
      enqueueLookup(keyMetaMap.get(key), false);
      return;
    }

    const zhName = rec.defaultSide === 'back' ? rec.face1Text?.name || rec.cardName : rec.face0Text?.name || rec.cardName;
    if (!zhName || zhName === enName) return;

    const tw = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
    const first = tw.nextNode();
    if (first) {
      first.nodeValue = zhName;
      let extra;
      while ((extra = tw.nextNode())) extra.nodeValue = '';
      btn.dataset.mtgchZhApplied = '1';
    }
  }

  function scanAllGameLogs() {
    if (!document.body) return;

    // 1. Turn headers (.gl-turn) — keep compact T1/T2/T3 labels as-is, only translate turn owner
    const turns = document.querySelectorAll('.gl-turn');
    for (const el of turns) {
      const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let tn;
      while ((tn = tw.nextNode())) {
        const st = textStateMap.get(tn);
        if (!settings.translateUI) {
          if (st && tn.nodeValue === st.applied) tn.nodeValue = st.orig;
          textStateMap.delete(tn);
          continue;
        }
        if (st && tn.nodeValue === st.applied) continue;
        const cur = (tn.nodeValue || '').trim();
        let zh = null;
        if (cur === 'Your turn') zh = '你的回合';
        else if (cur === "Opponent's turn") zh = '对手回合';
        else if (/^(.+)'s turn$/.test(cur)) zh = cur.replace(/^(.+)'s turn$/, '$1 的回合');
        if (zh) {
          const raw = tn.nodeValue || '';
          const leading = raw.slice(0, raw.indexOf(cur));
          const trailing = raw.slice(raw.indexOf(cur) + cur.length);
          const nextVal = leading + zh + trailing;
          textStateMap.set(tn, { orig: raw, applied: nextVal });
          tn.nodeValue = nextVal;
        }
      }
    }

    // 2. Phase headers (.gl-phase)
    const phases = document.querySelectorAll('.gl-phase');
    for (const el of phases) {
      const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let tn;
      while ((tn = tw.nextNode())) {
        const st = textStateMap.get(tn);
        if (!settings.translateUI) {
          if (st && tn.nodeValue === st.applied) tn.nodeValue = st.orig;
          textStateMap.delete(tn);
          continue;
        }
        if (st && tn.nodeValue === st.applied) continue;
        const cur = (tn.nodeValue || '').trim();
        const zh = LOG_PHASE_MAP[cur.toUpperCase()] || LOG_PHASE_MAP[cur.replace(/\s+/g, '_').toUpperCase()];
        if (zh) {
          textStateMap.set(tn, { orig: tn.nodeValue, applied: zh });
          tn.nodeValue = zh;
        }
      }
    }

    // 3. Log event lines (.gl-line)
    const lines = document.querySelectorAll('.gl-line');
    for (const line of lines) {
      translateGameLogLine(line);
    }

    // 4. Card name buttons (.gl-card-name, .gl-card-name-static)
    const cardBtns = document.querySelectorAll('.gl-card-name, .gl-card-name-static');
    for (const btn of cardBtns) {
      translateLogCardNameButton(btn);
    }

    // 5. Log details (.gl-detail)
    const details = document.querySelectorAll('.gl-detail');
    for (const d of details) {
      const tw = document.createTreeWalker(d, NodeFilter.SHOW_TEXT);
      let tn;
      while ((tn = tw.nextNode())) {
        const st = textStateMap.get(tn);
        if (!settings.translateUI) {
          if (st && tn.nodeValue === st.applied) tn.nodeValue = st.orig;
          textStateMap.delete(tn);
          continue;
        }
        if (st && tn.nodeValue === st.applied) continue;
        const raw = tn.nodeValue || '';
        if (raw.includes('Discarded:')) {
          const next = raw.replace('Discarded:', '弃置：');
          textStateMap.set(tn, { orig: raw, applied: next });
          tn.nodeValue = next;
        }
      }
    }
  }

  // Translate interactive card-name triggers in game UI (e.g. Decision Surface "Steam Vents" header with dotted underline)
  function scanInGameCardNameTriggers() {
    if (!document.body) return;
    if (!location.pathname.startsWith('/game') && !location.pathname.startsWith('/spectate')) return;

    // 1. Explicit preview buttons/triggers (aria-label="Preview <Card>" / "预览 <Card>")
    const previewEls = document.querySelectorAll('button[aria-label^="Preview "], button[aria-label^="预览 "], [data-card-name]');
    for (const el of previewEls) {
      if (el.closest('.es-dl-name, .es-dl-namebtn, .gl-card-name, .gl-card-name-static, #endstep-mtgch-ui-host')) continue;
      translateLogCardNameButton(el);
    }

    // 2. Card names in the Decision Surface / Stack headers matching cards already known in this match
    if (enNameToZhMap.size === 0) return;
    const candidates = document.querySelectorAll('h1, h2, h3, h4, button, span, div');
    for (const el of candidates) {
      if (el.childElementCount > 0) continue;
      if (
        el.closest(
          '#endstep-mtgch-ui-host, [translate="no"], .es-pname, .wr-player-nameplate, .gl-line, .gl-card-name, .gl-card-name-static, [data-testid="card-detail-oracle"], .mtgch-zh-oracle, [data-testid="chat-messages"]'
        )
      ) {
        continue;
      }

      if (!settings.translateUI || isAltPeeking) {
        if (el.dataset.mtgchInlineCardEn && el.dataset.mtgchInlineCardZh === '1') {
          const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          const first = tw.nextNode();
          if (first) first.nodeValue = el.dataset.mtgchInlineCardEn;
          delete el.dataset.mtgchInlineCardZh;
        }
        continue;
      }

      const raw = el.textContent || '';
      const trimmed = raw.trim();
      if (!trimmed || trimmed.length > 64 || /[\u4e00-\u9fff]/.test(trimmed)) continue;

      const zh = enNameToZhMap.get(trimmed.toLowerCase());
      if (!zh || zh === trimmed) continue;

      const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const first = tw.nextNode();
      if (first && !tw.nextNode()) {
        el.dataset.mtgchInlineCardEn = first.nodeValue;
        const leading = first.nodeValue.slice(0, first.nodeValue.indexOf(trimmed));
        const trailing = first.nodeValue.slice(first.nodeValue.indexOf(trimmed) + trimmed.length);
        first.nodeValue = leading + zh + trailing;
        el.dataset.mtgchInlineCardZh = '1';
      }
    }
  }

  // =========================================================================
  // 9d. Stack Ability Chinese Reference ([data-testid="ability-body"])
  // =========================================================================
  function scanStackAbilityBodies() {
    if (!document.body) return;
    const bodies = document.querySelectorAll('[data-testid="ability-body"]');
    for (const body of bodies) {
      const existingRef =
        body.nextElementSibling && body.nextElementSibling.classList.contains('mtgch-zh-ability-ref')
          ? body.nextElementSibling
          : null;

      if (!settings.translateUI || isAltPeeking) {
        if (existingRef) existingRef.style.display = 'none';
        continue;
      }

      const stackItem = body.closest('[data-stack-item-kind], [data-stack-item-id]') || body.parentElement;
      if (!stackItem) continue;

      let key = '';
      let side = 'front';
      const img = stackItem.querySelector('img[data-mtgch-key]');
      if (img && img.dataset.mtgchKey) {
        key = img.dataset.mtgchKey;
        side = img.dataset.mtgchSide || 'front';
      } else {
        const previewName = (stackItem.getAttribute('data-stack-item-preview') || '').trim();
        if (previewName) {
          key = `nm:${previewName.toLowerCase()}`;
          if (!keyMetaMap.has(key)) {
            keyMetaMap.set(key, {
              kind: 'nm',
              key,
              id: '',
              side: 'front',
              size: 'normal',
              set: '',
              cn: '',
              name: previewName,
            });
          }
        }
      }
      if (!key) continue;

      const rec = memCache.get(key);
      if (!isRecordFresh(rec)) {
        const meta = keyMetaMap.get(key);
        if (meta) enqueueLookup(meta, true);
        continue;
      }

      const effectiveSide = side === 'back' || rec.defaultSide === 'back' ? 'back' : 'front';
      const faceText = effectiveSide === 'back' ? rec.face1Text || rec.face0Text : rec.face0Text;
      if (!faceText || !faceText.oracleHtml) {
        if (existingRef) existingRef.style.display = 'none';
        continue;
      }

      const sig = `${key}:${effectiveSide}`;
      if (existingRef && existingRef.dataset.mtgchAbilitySig === sig) {
        existingRef.style.display = '';
        continue;
      }

      const refEl = existingRef || document.createElement('div');
      if (!existingRef) {
        refEl.className = 'mtgch-zh-ability-ref';
        refEl.setAttribute('translate', 'no');
        refEl.style.cssText =
          'margin:4px 8px 6px;padding:4px 8px;border-left:2px solid rgba(212,175,55,0.65);background:rgba(255,255,255,0.04);border-radius:0 4px 4px 0;font-size:11.5px;line-height:1.45;color:rgba(240,235,220,0.92);';
        body.insertAdjacentElement('afterend', refEl);
      }
      refEl.replaceChildren(buildOracleFragmentFromMtgchHtml(faceText.oracleHtml));
      refEl.dataset.mtgchAbilitySig = sig;
      refEl.style.display = '';
    }
  }

  // =========================================================================
  // 9e. Deck Builder Chinese Card Search Helper (input.es-cn-input)
  // =========================================================================
  const nativeInputValSetter = Object.getOwnPropertyDescriptor(pageWin.HTMLInputElement.prototype, 'value')?.set;
  let zhSearchPopup = null;
  let zhSearchTimer = null;
  let zhSearchSeq = 0;
  let zhActiveInput = null;
  let zhSearchItems = [];
  let zhHighlightIdx = -1;

  function ensureZhSearchPopup() {
    if (zhSearchPopup && zhSearchPopup.isConnected) return zhSearchPopup;
    zhSearchPopup = document.createElement('div');
    zhSearchPopup.id = 'endstep-mtgch-zh-search-popup';
    zhSearchPopup.setAttribute('translate', 'no');
    zhSearchPopup.style.cssText =
      'position:fixed;display:none;z-index:2147483645;max-height:320px;overflow-y:auto;border-radius:8px;border:1px solid rgba(255,255,255,0.18);background:rgba(17,21,30,0.98);color:#f3f4f6;box-shadow:0 10px 28px rgba(0,0,0,0.55);font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;font-size:12px;';
    document.body.appendChild(zhSearchPopup);
    return zhSearchPopup;
  }

  function hideZhSearchPopup() {
    if (zhSearchPopup) zhSearchPopup.style.display = 'none';
    zhSearchItems = [];
    zhHighlightIdx = -1;
  }

  function positionZhSearchPopup(input) {
    if (!zhSearchPopup || !input) return;
    const rect = input.getBoundingClientRect();
    zhSearchPopup.style.left = `${Math.max(8, rect.left)}px`;
    zhSearchPopup.style.top = `${rect.bottom + 4}px`;
    zhSearchPopup.style.width = `${Math.max(260, rect.width)}px`;
  }

  function applyZhSearchPick(item) {
    if (!zhActiveInput || !item) return;
    const raw = zhActiveInput.value || '';
    const qtyMatch = raw.match(/^\s*(\d+x?\s+)/i);
    const prefix = qtyMatch ? qtyMatch[1] : '';
    const enVal = `${prefix}${item.enName}`;

    if (nativeInputValSetter) {
      nativeInputValSetter.call(zhActiveInput, enVal);
    } else {
      zhActiveInput.value = enVal;
    }
    zhActiveInput.dispatchEvent(new Event('input', { bubbles: true }));
    zhActiveInput.focus();
    hideZhSearchPopup();
  }

  function renderZhSearchItems(items, statusText) {
    const popup = ensureZhSearchPopup();
    if (!zhActiveInput) return;
    positionZhSearchPopup(zhActiveInput);
    popup.replaceChildren();

    const header = document.createElement('div');
    header.style.cssText =
      'padding:5px 10px;font-size:11px;color:#94a3b8;border-bottom:1px solid rgba(255,255,255,0.08);display:flex;justify-content:space-between;';
    header.textContent = statusText || 'MTGCH 中文搜牌（点击填入英文名）';
    popup.appendChild(header);

    zhSearchItems = items;
    zhHighlightIdx = items.length > 0 ? 0 : -1;

    if (!items.length) {
      if (!statusText) {
        const empty = document.createElement('div');
        empty.style.cssText = 'padding:10px;color:#94a3b8;text-align:center;';
        empty.textContent = '未找到匹配中文单卡';
        popup.appendChild(empty);
      }
      popup.style.display = 'block';
      return;
    }

    items.forEach((item, idx) => {
      const row = document.createElement('div');
      row.dataset.idx = String(idx);
      row.style.cssText =
        'padding:7px 10px;cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:8px;border-bottom:1px solid rgba(255,255,255,0.05);';
      if (idx === zhHighlightIdx) row.style.background = 'rgba(52,211,153,0.16)';

      const left = document.createElement('div');
      left.style.cssText = 'min-width:0;flex:1;';
      const zhEl = document.createElement('div');
      zhEl.style.cssText = 'font-weight:600;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
      zhEl.textContent = item.zhName;
      const enEl = document.createElement('div');
      enEl.style.cssText = 'font-size:11px;color:#94a3b8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
      enEl.textContent = item.enName;
      left.appendChild(zhEl);
      left.appendChild(enEl);

      const right = document.createElement('span');
      right.style.cssText = 'font-size:10px;color:#cbd5e1;opacity:0.75;flex-shrink:0;';
      right.textContent = item.typeLine || '';

      row.appendChild(left);
      row.appendChild(right);

      row.addEventListener('mouseenter', () => {
        zhHighlightIdx = idx;
        updateZhSearchHighlight();
      });
      row.addEventListener('mousedown', (e) => {
        e.preventDefault();
        applyZhSearchPick(item);
      });
      popup.appendChild(row);
    });

    popup.style.display = 'block';
  }

  function updateZhSearchHighlight() {
    if (!zhSearchPopup) return;
    const rows = zhSearchPopup.querySelectorAll('div[data-idx]');
    for (const r of rows) {
      r.style.background = Number(r.dataset.idx) === zhHighlightIdx ? 'rgba(52,211,153,0.16)' : '';
    }
  }

  async function runZhCardSearch(query) {
    const seq = ++zhSearchSeq;
    renderZhSearchItems([], '正在搜索 MTGCH 中文卡库…');
    try {
      const url = `${API_BASE}/result?q=${encodeURIComponent(query)}&unique=oracle_id&prefer=default,chinese&view=1&page_size=8`;
      const res = await pacedGetJson(url, 95);
      if (seq !== zhSearchSeq) return;
      if (res.status !== 200 || !res.data || !Array.isArray(res.data.items)) {
        renderZhSearchItems([], '搜索失败，请稍后重试');
        return;
      }
      const list = [];
      const seen = new Set();
      for (const it of res.data.items) {
        if (!it || !it.name) continue;
        const f1Name = Array.isArray(it.other_faces) && it.other_faces[0]?.name ? it.other_faces[0].name : '';
        const enName = f1Name && f1Name !== it.name ? `${it.name} // ${f1Name}` : it.name;
        if (seen.has(enName)) continue;
        seen.add(enName);
        const f1Zh = Array.isArray(it.other_faces) && it.other_faces[0] ? it.other_faces[0].name_atomic || it.other_faces[0].name_zhs || '' : '';
        const f0Zh = it.name_atomic || it.name_zhs || it.name;
        const zhName = f1Zh && f1Zh !== f0Zh ? `${f0Zh} // ${f1Zh}` : f0Zh;
        list.push({
          enName,
          zhName,
          typeLine: (it.type_line_atomic || it.type_line_zhs || '').split('～')[0].trim(),
        });
      }
      renderZhSearchItems(list, '');
    } catch (_) {
      if (seq === zhSearchSeq) renderZhSearchItems([], '搜索出错');
    }
  }

  function bindDeckChineseSearchInputs() {
    if (!document.body || !settings.zhCardSearch) return;
    const inputs = document.querySelectorAll('input.es-cn-input');
    for (const input of inputs) {
      if (input.dataset.mtgchZhSearchBound === '1') continue;
      input.dataset.mtgchZhSearchBound = '1';

      input.addEventListener('input', () => {
        if (!settings.zhCardSearch) {
          hideZhSearchPopup();
          return;
        }
        zhActiveInput = input;
        const raw = (input.value || '').replace(/^\s*\d+x?\s+/i, '').trim();
        if (!raw || !/[\u4e00-\u9fff]/.test(raw)) {
          hideZhSearchPopup();
          return;
        }
        clearTimeout(zhSearchTimer);
        zhSearchTimer = setTimeout(() => runZhCardSearch(raw), 240);
      });

      input.addEventListener(
        'keydown',
        (e) => {
          if (!zhSearchPopup || zhSearchPopup.style.display === 'none' || zhSearchItems.length === 0) return;
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            zhHighlightIdx = (zhHighlightIdx + 1) % zhSearchItems.length;
            updateZhSearchHighlight();
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            zhHighlightIdx = (zhHighlightIdx - 1 + zhSearchItems.length) % zhSearchItems.length;
            updateZhSearchHighlight();
          } else if (e.key === 'Enter' && zhHighlightIdx >= 0) {
            e.preventDefault();
            e.stopPropagation();
            applyZhSearchPick(zhSearchItems[zhHighlightIdx]);
          } else if (e.key === 'Escape') {
            hideZhSearchPopup();
          }
        },
        true
      );

      input.addEventListener('blur', () => {
        setTimeout(hideZhSearchPopup, 180);
      });
    }
  }

  function translateUiSubtree(root) {
    if (!root) return;
    syncPageTitle();
    bindDeckChineseSearchInputs();
    if (root.nodeType === Node.TEXT_NODE) {
      processTextNode(root);
      return;
    }
    if (root.nodeType !== Node.ELEMENT_NODE) return;
    if (isExcludedForUi(root) && !(root.matches && root.matches('.es-tbl-deck-n, .es-tbl-name'))) {
      scanAllCardDetailDialogs();
      scanAllGameLogs();
      scanInGameCardNameTriggers();
      scanStackAbilityBodies();
      return;
    }

    processElementAttrs(root);

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.nodeType === Node.TEXT_NODE) {
        processTextNode(node);
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        processElementAttrs(node);
      }
    }
    scanAllCardDetailDialogs();
    scanAllGameLogs();
    scanInGameCardNameTriggers();
    scanStackAbilityBodies();
  }

  const pendingUiRoots = new Set();
  let uiRafId = 0;

  function scheduleUiTranslation(node) {
    if (!node || !document.body) return;
    pendingUiRoots.add(node);
    if (uiRafId) return;
    uiRafId = requestAnimationFrame(() => {
      uiRafId = 0;
      const roots = Array.from(pendingUiRoots);
      pendingUiRoots.clear();
      if (roots.includes(document.body)) {
        translateUiSubtree(document.body);
        return;
      }
      for (const r of roots) {
        if (r.isConnected) translateUiSubtree(r);
      }
    });
  }

  // =========================================================================
  // 10. DOM MutationObserver, Safety Sweep, SPA Route Hooks & Alt-Peek
  // =========================================================================
  const domObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'attributes') {
        if (m.attributeName === 'src' && m.target && m.target.tagName === 'IMG') {
          processImg(m.target);
        } else if (settings.translateUI && m.target && m.target.nodeType === Node.ELEMENT_NODE) {
          processElementAttrs(m.target);
        }
      } else if (m.type === 'characterData') {
        if (settings.translateUI) scheduleUiTranslation(m.target);
      } else if (m.type === 'childList') {
        for (const node of m.addedNodes) {
          if (node.nodeType === Node.TEXT_NODE) {
            if (settings.translateUI) scheduleUiTranslation(node);
            continue;
          }
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.id === 'endstep-mtgch-ui-host') continue;
          if (node.tagName === 'IMG') {
            processImg(node);
          } else if (node.querySelectorAll) {
            const imgs = node.querySelectorAll('img');
            for (const img of imgs) processImg(img);
          }
          if (settings.translateUI) scheduleUiTranslation(node);
        }
      }
    }
    recountReplaced();
  });

  function hookRouteChanges() {
    let lastPath = location.pathname;
    const onRouteChange = () => {
      if (location.pathname === lastPath) return;
      lastPath = location.pathname;
      if (settings.translateUI) scheduleUiTranslation(document.body);
      setTimeout(() => {
        scanAllImages();
        if (settings.translateUI) scheduleUiTranslation(document.body);
      }, 200);
      setTimeout(() => {
        scanAllImages();
        if (settings.translateUI) scheduleUiTranslation(document.body);
      }, 900);
      updateUIStats();
    };

    const origPushState = pageWin.history.pushState;
    pageWin.history.pushState = function (...args) {
      const ret = origPushState.apply(this, args);
      onRouteChange();
      return ret;
    };

    const origReplaceState = pageWin.history.replaceState;
    pageWin.history.replaceState = function (...args) {
      const ret = origReplaceState.apply(this, args);
      onRouteChange();
      return ret;
    };

    window.addEventListener('popstate', onRouteChange);
  }

  function setupAltPeek() {
    window.addEventListener(
      'keydown',
      (e) => {
        if (!settings.altPeek || !settings.enabled) return;
        if (e.key === 'Alt' && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
          // Prevent Windows Chrome/Edge from moving focus to the browser menu bar on Alt release
          e.preventDefault();
          if (!isAltPeeking) {
            isAltPeeking = true;
            reapplyAllTrackedImages();
            scanAllCardDetailDialogs();
            scanAllGameLogs();
            scanInGameCardNameTriggers();
            scanStackAbilityBodies();
            updateUIStats();
          }
        }
      },
      true
    );

    const endPeek = () => {
      if (!isAltPeeking) return;
      isAltPeeking = false;
      reapplyAllTrackedImages();
      scanAllCardDetailDialogs();
      scanAllGameLogs();
      scanInGameCardNameTriggers();
      scanStackAbilityBodies();
      updateUIStats();
    };

    window.addEventListener(
      'keyup',
      (e) => {
        if (e.key === 'Alt' && isAltPeeking) {
          e.preventDefault();
          endPeek();
        }
      },
      true
    );
    window.addEventListener('blur', endPeek);
  }

  function startSafetySweep() {
    setInterval(() => {
      if (settings.translateUI && document.body) {
        scheduleUiTranslation(document.body);
      }
      if (!shouldInterceptNetwork() || isAltPeeking) return;
      const imgs = document.querySelectorAll('img[src*="/api/cards/image"], img[src*="cards.scryfall.io"]');
      for (const img of imgs) {
        processImg(img);
      }
    }, 1500);
  }

  // =========================================================================
  // 11. Compact Floating Control Panel (Shadow DOM isolated)
  // =========================================================================
  let uiRefs = null;

  function createFloatingUI() {
    const host = document.createElement('div');
    host.id = 'endstep-mtgch-ui-host';
    // Sit cleanly above Endstep's bottom-right Hold Priority button
    host.style.cssText =
      'position:fixed;right:14px;bottom:58px;z-index:2147483640;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;';
    document.body.appendChild(host);

    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; }
        .wrap { position: relative; display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
        .fab {
          display: inline-flex; align-items: center; gap: 6px;
          height: 34px; padding: 0 12px; border-radius: 999px;
          border: 1px solid rgba(255,255,255,0.18);
          background: rgba(20, 24, 34, 0.88); color: #f3f5f8;
          font-size: 12px; font-weight: 600; cursor: pointer;
          box-shadow: 0 4px 16px rgba(0,0,0,0.35);
          backdrop-filter: blur(8px);
          transition: transform .12s ease, background .15s ease;
          user-select: none;
        }
        .fab:hover { background: rgba(30, 36, 52, 0.96); transform: translateY(-1px); }
        .dot { width: 8px; height: 8px; border-radius: 50%; background: #34d399; flex-shrink: 0; }
        .dot.off { background: #94a3b8; }
        .dot.peek { background: #fbbf24; }
        .badge {
          display: none; padding: 1px 6px; border-radius: 999px;
          background: #2563eb; color: #fff; font-size: 11px; font-weight: 600;
        }
        .badge.show { display: inline-block; }

        .panel {
          display: none; width: 298px; padding: 14px;
          border-radius: 12px;
          border: 1px solid rgba(255,255,255,0.14);
          background: rgba(17, 21, 30, 0.96); color: #e5e7eb;
          box-shadow: 0 12px 32px rgba(0,0,0,0.5);
          backdrop-filter: blur(12px);
          font-size: 12px; line-height: 1.4;
        }
        .panel.open { display: block; }
        .title {
          display: flex; justify-content: space-between; align-items: center;
          margin-bottom: 10px; padding-bottom: 8px;
          border-bottom: 1px solid rgba(255,255,255,0.1);
          font-size: 13px; font-weight: 700; color: #fff;
        }
        .title small { font-weight: 400; color: #94a3b8; font-size: 11px; }
        .row {
          display: flex; justify-content: space-between; align-items: center;
          padding: 6px 0; gap: 8px;
        }
        .row label { color: #d1d5db; cursor: pointer; }
        input[type="checkbox"] { width: 15px; height: 15px; accent-color: #34d399; cursor: pointer; }
        select {
          background: #1f2937; color: #f3f4f6;
          border: 1px solid rgba(255,255,255,0.16); border-radius: 6px;
          padding: 3px 6px; font-size: 12px; outline: none;
        }
        .stats {
          margin: 8px 0 10px; padding: 8px; border-radius: 8px;
          background: rgba(255,255,255,0.05); color: #cbd5e1;
          display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; text-align: center;
        }
        .stats b { display: block; font-size: 13px; color: #fff; }
        .stats span { font-size: 10px; color: #94a3b8; }
        .actions { display: flex; gap: 8px; }
        .btn {
          flex: 1; padding: 6px 8px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.14);
          background: rgba(255,255,255,0.07); color: #f3f4f6;
          font-size: 12px; cursor: pointer; transition: background .12s ease;
        }
        .btn:hover { background: rgba(255,255,255,0.15); }
        .btn.danger { color: #fca5a5; border-color: rgba(248,113,113,0.3); }
        .btn.danger:hover { background: rgba(248,113,113,0.15); }
        .hint { margin-top: 8px; font-size: 11px; color: #94a3b8; }
      </style>
      <div class="wrap">
        <div class="panel" id="panel">
          <div class="title">
            <span>Endstep 中文汉化</span>
            <small>v1.1.0 · MTGCH</small>
          </div>

          <div class="row">
            <label for="opt-ui">汉化网站界面 (UI)</label>
            <input type="checkbox" id="opt-ui" />
          </div>

          <div class="row">
            <label for="opt-zh-search" title="在构筑页搜牌框输入中文时，自动调用 MTGCH 提示候选并填入英文名">构筑页中文搜牌辅助</label>
            <input type="checkbox" id="opt-zh-search" />
          </div>

          <div class="row">
            <label for="opt-enabled">启用中文卡图替换</label>
            <input type="checkbox" id="opt-enabled" />
          </div>

          <div class="row">
            <label for="opt-mirror" title="拦截 /api/cards/image 重定向与 Scryfall 请求，无中文图或按 Alt 看英文时改走 MTGCH 英文图床镜像">大陆直连镜像加速 (全走 MTGCH)</label>
            <input type="checkbox" id="opt-mirror" />
          </div>

          <div class="row">
            <label for="opt-fallback" title="指定异画/系列无中文卡图时，自动回退同牌其他中文印刷版本">无中文版自动回退异画</label>
            <input type="checkbox" id="opt-fallback" />
          </div>

          <div class="row">
            <label for="opt-quality">卡图清晰度</label>
            <select id="opt-quality">
              <option value="auto">跟随原图 (悬浮自动高清)</option>
              <option value="large">全部强制高清 (large)</option>
            </select>
          </div>

          <div class="row">
            <label for="opt-alt">按住 Alt 临时看英文图</label>
            <input type="checkbox" id="opt-alt" />
          </div>

          <div class="stats">
            <div><b id="st-replaced">0/0</b><span>本页已加速/换图</span></div>
            <div><b id="st-cached">0</b><span>本地已缓存</span></div>
            <div><b id="st-queue">0</b><span>查询中</span></div>
          </div>

          <div class="actions">
            <button class="btn" id="btn-rescan">重新扫描</button>
            <button class="btn danger" id="btn-clear">清空缓存</button>
          </div>

          <div class="hint">已通过 Blob 绕过站点 CSP 限制，仅本地替换卡图。</div>
        </div>

        <button class="fab" id="fab" title="点击打开 Endstep 中文卡图设置">
          <span class="dot" id="fab-dot"></span>
          <span id="fab-label">中</span>
          <span class="badge" id="fab-badge">0</span>
        </button>
      </div>
    `;

    const $ = (id) => shadow.getElementById(id);
    const panel = $('panel');
    const fab = $('fab');
    const optUI = $('opt-ui');
    const optZhSearch = $('opt-zh-search');
    const optEnabled = $('opt-enabled');
    const optMirror = $('opt-mirror');
    const optFallback = $('opt-fallback');
    const optQuality = $('opt-quality');
    const optAlt = $('opt-alt');

    optUI.checked = settings.translateUI;
    optZhSearch.checked = settings.zhCardSearch;
    optEnabled.checked = settings.enabled;
    optMirror.checked = settings.mirrorFallback;
    optFallback.checked = settings.allowFallback;
    optQuality.value = settings.quality;
    optAlt.checked = settings.altPeek;

    fab.addEventListener('click', () => {
      panel.classList.toggle('open');
      if (panel.classList.contains('open')) refreshCacheCount();
    });

    optUI.addEventListener('change', () => {
      saveSettings({ translateUI: optUI.checked });
      translateUiSubtree(document.body);
    });

    optZhSearch.addEventListener('change', () => {
      saveSettings({ zhCardSearch: optZhSearch.checked });
      if (!settings.zhCardSearch) hideZhSearchPopup();
      else bindDeckChineseSearchInputs();
    });

    optEnabled.addEventListener('change', () => {
      saveSettings({ enabled: optEnabled.checked });
      reapplyAllTrackedImages();
      if (shouldInterceptNetwork()) scanAllImages();
      updateUIStats();
    });

    optMirror.addEventListener('change', () => {
      saveSettings({ mirrorFallback: optMirror.checked });
      reapplyAllTrackedImages();
      if (shouldInterceptNetwork()) scanAllImages();
      updateUIStats();
    });

    optFallback.addEventListener('change', () => {
      saveSettings({ allowFallback: optFallback.checked });
      reapplyAllTrackedImages();
    });

    optQuality.addEventListener('change', () => {
      saveSettings({ quality: optQuality.value });
      reapplyAllTrackedImages();
    });

    optAlt.addEventListener('change', () => {
      saveSettings({ altPeek: optAlt.checked });
      if (!settings.altPeek && isAltPeeking) {
        isAltPeeking = false;
        reapplyAllTrackedImages();
      }
      updateUIStats();
    });

    $('btn-rescan').addEventListener('click', () => {
      cooldownUntil.clear();
      scanAllImages();
    });

    $('btn-clear').addEventListener('click', async () => {
      await dbClear();
      const imgs = document.querySelectorAll('img[data-mtgch-orig-src]');
      for (const img of imgs) {
        const orig = img.dataset.mtgchOrigSrc;
        delete img.dataset.mtgchAppliedBlob;
        delete img.dataset.mtgchAppliedRemote;
        delete img.dataset.mtgchFailedRemote;
        if (orig) setRawImgSrc(img, orig);
      }
      recountReplaced();
      if (shouldInterceptNetwork()) scanAllImages();
    });

    uiRefs = {
      fabDot: $('fab-dot'),
      fabLabel: $('fab-label'),
      fabBadge: $('fab-badge'),
      stReplaced: $('st-replaced'),
      stCached: $('st-cached'),
      stQueue: $('st-queue'),
      optEnabled,
      optUI,
    };

    updateUIStats();
  }

  function updateUIStats() {
    if (!uiRefs) return;
    const active = settings.enabled;
    const pending = inFlightKeys.size + inFlightBlobs.size;

    uiRefs.fabDot.className = 'dot' + (isAltPeeking ? ' peek' : active ? '' : ' off');
    uiRefs.fabLabel.textContent = isAltPeeking ? 'EN(预览)' : active ? '中' : settings.mirrorFallback ? 'EN(镜像)' : 'EN';
    uiRefs.fabBadge.textContent = String(pending);
    uiRefs.fabBadge.className = 'badge' + (pending > 0 ? ' show' : '');

    uiRefs.stReplaced.textContent = `${replacedOnPage}/${totalCardsOnPage}`;
    uiRefs.stCached.textContent = String(cachedCount);
    uiRefs.stQueue.textContent = String(pending);
    uiRefs.optEnabled.checked = settings.enabled;
  }

  function registerMenuCommands() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    GM_registerMenuCommand('切换界面汉化开关', () => {
      saveSettings({ translateUI: !settings.translateUI });
      if (uiRefs && uiRefs.optUI) uiRefs.optUI.checked = settings.translateUI;
      translateUiSubtree(document.body);
    });
    GM_registerMenuCommand('切换中文卡图开关', () => {
      saveSettings({ enabled: !settings.enabled });
      reapplyAllTrackedImages();
      if (shouldInterceptNetwork()) scanAllImages();
      updateUIStats();
    });
    GM_registerMenuCommand('清空中文卡图本地缓存', () => {
      dbClear();
    });
  }

  // =========================================================================
  // 12. Bootstrap
  // =========================================================================
  installImageInterceptors();

  function initDOM() {
    if (!document.body) return;
    createFloatingUI();
    registerMenuCommands();
    hookRouteChanges();
    setupAltPeek();
    refreshCacheCount();

    domObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['src', 'placeholder', 'title', 'aria-label'],
    });

    scanAllImages();
    bindDeckChineseSearchInputs();
    if (settings.translateUI) translateUiSubtree(document.body);
    startSafetySweep();
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', initDOM, { once: true });
  } else {
    initDOM();
  }
})();
