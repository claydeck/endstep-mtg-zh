// ==UserScript==
// @name         Endstep MTG 中文卡图替换 (MTGCH)
// @namespace    https://github.com/claydeck/endstep-mtg-zh
// @version      1.0.0
// @description  通过 MTGCH (大学院废墟) v2 批量 API 将 endstep.cc 上的万智牌卡图替换为简体中文，使用 GM_xmlhttpRequest Blob 绕过站点严格 CSP 并前置拦截 Scryfall 重定向（解决中国大陆直连加载不出卡图的问题）。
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
  const DB_NAME = 'endstep_mtgch_zhs_cache_v1';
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
  const keyMetaMap = new Map(); // cacheKey -> parsed metadata ({ kind, id, set, cn, name })
  const cooldownUntil = new Map(); // cacheKey -> timestamp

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

  function extractFaceUrisFromResultItem(item) {
    if (!item || typeof item !== 'object') {
      return { front: null, back: null, sfFront: null, sfBack: null };
    }

    let front = pickUris(item.zhs_image_uris);
    if (!front && isZhsUrl(item.zhs_image_url)) {
      front = { small: item.zhs_image_url, normal: item.zhs_image_url, large: item.zhs_image_url, art_crop: null };
    }
    const sfFront = pickMirrorUris(item.image_uris, item.image_url, item.art_crop);

    let back = null;
    let sfBack = null;
    if (Array.isArray(item.other_faces) && item.other_faces.length > 0) {
      const f1 = item.other_faces[0];
      if (f1) {
        back = pickUris(f1.zhs_image_uris);
        if (!back && isZhsUrl(f1.zhs_image_url)) {
          back = { small: f1.zhs_image_url, normal: f1.zhs_image_url, large: f1.zhs_image_url, art_crop: null };
        }
        sfBack = pickMirrorUris(f1.image_uris, f1.image_url, f1.art_crop);
      }
    }

    return { front, back, sfFront, sfBack };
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
    const { fallbackFront, fallbackBack } = findZhsInVersions(data.versions, isDfc);
    const hasAny = Boolean(exactFront || exactBack || fallbackFront || fallbackBack || sfFront || sfBack);
    return {
      key,
      status: hasAny ? 'ok' : 'none',
      exactFront,
      exactBack,
      fallbackFront,
      fallbackBack,
      sfFront,
      sfBack,
      cardName: data.primary_name || f0?.name_zhs || f0?.name || '',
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
            const { front, back, sfFront, sfBack } = extractFaceUrisFromResultItem(item);
            const hasAny = Boolean(front || back || sfFront || sfBack);
            return {
              key: meta.key,
              status: hasAny ? 'ok' : 'none',
              exactFront: null,
              exactBack: null,
              fallbackFront: front,
              fallbackBack: back,
              sfFront,
              sfBack,
              cardName: item.name_atomic || item.name_zhs || item.name || meta.name,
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
          const { front, back, sfFront, sfBack } = extractFaceUrisFromResultItem(item);
          const hasAny = Boolean(front || back || sfFront || sfBack);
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
            cardName: item.name_atomic || item.name_zhs || item.name || meta.name,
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
        const { front: exactFront, back: exactBack, sfFront, sfBack } = extractFaceUrisFromResultItem(item);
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
          cardName: item.name_atomic || item.name_zhs || item.name || m.name || '',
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
            const { front, back } = extractFaceUrisFromResultItem(item);
            for (const tk of targets) {
              const draft = draftByKey.get(tk);
              if (!draft) continue;
              if (!draft.fallbackFront && front) draft.fallbackFront = front;
              if (!draft.fallbackBack && back) draft.fallbackBack = back;
            }
          }
        }
      }

      for (const [key, draft] of draftByKey.entries()) {
        const hasAny = Boolean(
          draft.exactFront || draft.exactBack || draft.fallbackFront || draft.fallbackBack || draft.sfFront || draft.sfBack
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

        const { front, back, sfFront, sfBack } = extractFaceUrisFromResultItem(item);
        const hasAny = Boolean(front || back || sfFront || sfBack);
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
          cardName: item.name_atomic || item.name_zhs || item.name || m.name,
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
  // 9. DOM MutationObserver, Safety Sweep, SPA Route Hooks & Alt-Peek
  // =========================================================================
  const domObserver = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.type === 'attributes' && m.target && m.target.tagName === 'IMG') {
        processImg(m.target);
      } else if (m.type === 'childList') {
        for (const node of m.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.tagName === 'IMG') {
            processImg(node);
          } else if (node.querySelectorAll) {
            const imgs = node.querySelectorAll('img');
            for (const img of imgs) processImg(img);
          }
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
      setTimeout(scanAllImages, 200);
      setTimeout(scanAllImages, 900);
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
      if (!shouldInterceptNetwork() || isAltPeeking) return;
      const imgs = document.querySelectorAll('img[src*="/api/cards/image"], img[src*="cards.scryfall.io"]');
      for (const img of imgs) {
        processImg(img);
      }
    }, 1500);
  }

  // =========================================================================
  // 10. Compact Floating Control Panel (Shadow DOM isolated)
  // =========================================================================
  let uiRefs = null;

  function createFloatingUI() {
    const host = document.createElement('div');
    host.id = 'endstep-mtgch-ui-host';
    host.style.cssText =
      'position:fixed;right:14px;bottom:14px;z-index:2147483640;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;';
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
            <span>Endstep 中文卡图</span>
            <small>v1.0.0 · MTGCH</small>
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
    const optEnabled = $('opt-enabled');
    const optMirror = $('opt-mirror');
    const optFallback = $('opt-fallback');
    const optQuality = $('opt-quality');
    const optAlt = $('opt-alt');

    optEnabled.checked = settings.enabled;
    optMirror.checked = settings.mirrorFallback;
    optFallback.checked = settings.allowFallback;
    optQuality.value = settings.quality;
    optAlt.checked = settings.altPeek;

    fab.addEventListener('click', () => {
      panel.classList.toggle('open');
      if (panel.classList.contains('open')) refreshCacheCount();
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
  // 11. Bootstrap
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
      attributes: true,
      attributeFilter: ['src'],
    });

    scanAllImages();
    startSafetySweep();
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', initDOM, { once: true });
  } else {
    initDOM();
  }
})();
