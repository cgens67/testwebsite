const { URL } = require('node:url');

const APPLE_MUSIC_FALLBACK_TOKEN =
  'eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiIsImtpZCI6IldlYlBsYXlLaWQifQ' +
  '.eyJpc3MiOiJBTVBXZWJQbGF5IiwiaWF0IjoxNzgxMDMyODU1LCJleHAiOjE3ODQw' +
  'NTY4NTUsInJvb3RfaHR0cHNfb3JpZ2luIjpbImFwcGxlLmNvbSJdfQ' +
  '.fiMFcJWkfSlxKP9NVA0UW9CbItD1Rge0SISuepz203XcpU762OqdCpU9M-YkmtKkjRmaIWtjsfGgqZPrlMonpA';

const AMP_BASE_URL = 'https://amp-api.music.apple.com';
const TIDAL_BASE_URL = 'https://api.tidal.com/v1/';
const TIDAL_TOKEN = 'vNVdglQOjFJJGG2U';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PREFERRED_ARTIST_VIDEO_KEYS = [
  'motionDetailRaw',
  'motionDetailTall',
  'motionDetailSquare',
  'motionSquareVideo1x1',
  'motionTallVideo3x4',
];

const PREFERRED_ALBUM_KEYS_SQUARE = [
  'motionDetailSquare',
  'motionSquareVideo1x1',
  'motionDetailRaw',
  'motionDetailTall',
  'motionTallVideo3x4',
  'motionDetailStatic',
];

const PREFERRED_ALBUM_KEYS_TALL = [
  'motionDetailTall',
  'motionTallVideo3x4',
  'motionDetailRaw',
  'motionDetailSquare',
  'motionSquareVideo1x1',
  'motionDetailStatic',
];

const ALBUM_BLACKLIST_TERMS = [
  'playlist',
  'set list',
  'essentials',
  'dj mix',
  'mixed',
  'apple music',
  "today's hits",
  'session',
];

const EDITION_WORDS = [
  'deluxe',
  'expanded',
  'remastered',
  'remix',
  'version',
  'edit',
  'mix',
  'bonus',
];

const ARTIST_DELIMITERS =
  /(?:\s*,\s*|\s*&\s*|\s+×\s+|\s+x\s+|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bwith\b)/i;

let cachedAppleToken = null;
let tokenExpiryMs = 0;
let tokenSource = 'none';
const canvasCache = new Map();

/**
 * Equivalent to MotionartworkUtils.normalizeForComparison()
 */
function normalizeForComparison(str) {
  if (!str) return '';
  return String(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Equivalent to AppleMusicMotionartworkProvider / TidalMotionartworkProvider artistMatches()
 */
function artistMatches(requested, returnedListOrString) {
  if (!requested || !String(requested).trim()) return true;

  const requestedList = String(requested)
    .split(ARTIST_DELIMITERS)
    .map(normalizeForComparison)
    .filter(Boolean);

  let returnedTokens;
  if (Array.isArray(returnedListOrString)) {
    returnedTokens = returnedListOrString.flatMap((name) => {
      const full = normalizeForComparison(name);
      const split = String(name || '')
        .split(ARTIST_DELIMITERS)
        .map(normalizeForComparison)
        .filter(Boolean);
      return [full, ...split];
    });
  } else {
    returnedTokens = String(returnedListOrString || '')
      .split(ARTIST_DELIMITERS)
      .map(normalizeForComparison)
      .filter(Boolean);
  }

  const returnedList = [...new Set(returnedTokens.filter(Boolean))];
  if (requestedList.length === 0 || returnedList.length === 0) return false;
  return requestedList.every((req) => returnedList.some((res) => res === req));
}

function isBlacklistedAlbum(name = '', collectionName = '') {
  const n = String(name).toLowerCase();
  const c = String(collectionName).toLowerCase();
  return ALBUM_BLACKLIST_TERMS.some((term) => n.includes(term) || c.includes(term));
}

async function getOrFetchAppleToken(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedAppleToken && now < tokenExpiryMs - 60_000) {
    return { token: cachedAppleToken, source: 'cached', expiryMs: tokenExpiryMs };
  }

  try {
    const browseRes = await fetch('https://music.apple.com/us/browse', {
      headers: { 'User-Agent': BROWSER_UA },
      signal: AbortSignal.timeout(12_000),
    });
    const html = await browseRes.text();

    const scriptRegex = /\/assets\/index(?:-legacy)?[~-][a-zA-Z0-9_-]+\.js/g;
    const scripts = [...new Set(html.match(scriptRegex) || [])];

    let fetchedToken = null;
    let fetchedExpMs = 0;

    for (const scriptPath of scripts) {
      const scriptUrl = `https://music.apple.com${scriptPath}`;
      const scriptRes = await fetch(scriptUrl, {
        headers: { 'User-Agent': BROWSER_UA },
        signal: AbortSignal.timeout(15_000),
      });
      const scriptText = await scriptRes.text();

      const tokenRegex = /ey[a-zA-Z0-9_-]+\.ey[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g;
      const tokens = scriptText.match(tokenRegex) || [];

      for (const token of tokens) {
        try {
          const payloadPart = token.split('.')[1];
          const decoded = Buffer.from(payloadPart, 'base64url').toString('utf8');
          if (decoded.includes('iss') && decoded.includes('exp')) {
            const parsed = JSON.parse(decoded);
            const expSeconds = Number(parsed.exp) || 0;
            if (expSeconds * 1000 > now) {
              fetchedToken = token;
              fetchedExpMs = expSeconds * 1000;
              break;
            }
          }
        } catch {
          // Ignore invalid JWT candidates
        }
      }
      if (fetchedToken) break;
    }

    if (fetchedToken) {
      cachedAppleToken = fetchedToken;
      tokenExpiryMs = fetchedExpMs;
      tokenSource = 'scraped';
      return { token: cachedAppleToken, source: 'scraped', expiryMs: tokenExpiryMs };
    }
  } catch (err) {
    console.warn('[AppleMusic] Token scrape error:', err.message);
  }

  tokenSource = 'fallback';
  return { token: APPLE_MUSIC_FALLBACK_TOKEN, source: 'fallback', expiryMs: 0 };
}

function getEntryVideoUrl(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const candidate = entry.video || entry.videoUrl || entry.hlsUrl || entry.url;
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  // Ignore static image URL templates if encountered on editorialArtwork
  if (trimmed.includes('{w}') || /\.(jpe?g|png|webp)(\?|$)/i.test(trimmed)) return null;
  return trimmed;
}

function extractEditorialVariants(editorialData, category, preferredKeys = PREFERRED_ARTIST_VIDEO_KEYS) {
  if (!editorialData || typeof editorialData !== 'object') return [];
  const variants = [];
  const seenKeys = new Set();

  for (const key of preferredKeys) {
    const url = getEntryVideoUrl(editorialData[key]);
    if (url) {
      variants.push({ key, category, videoUrl: url, preferred: true });
      seenKeys.add(key);
    }
  }

  for (const [key, entry] of Object.entries(editorialData)) {
    if (seenKeys.has(key)) continue;
    const url = getEntryVideoUrl(entry);
    if (url) {
      variants.push({ key, category, videoUrl: url, preferred: false });
    }
  }

  return variants;
}

function formatArtworkUrl(artworkObj, size = 600) {
  const raw = artworkObj?.url;
  if (!raw || typeof raw !== 'string') return null;
  return raw.replace('{w}', String(size)).replace('{h}', String(size));
}

function buildMatchedAlbum(id, attrs) {
  return {
    id: String(id || ''),
    name: attrs?.name || '',
    artistName: attrs?.artistName || '',
    releaseDate: attrs?.releaseDate || '',
    trackCount: attrs?.trackCount || 0,
    genres: attrs?.genreNames || [],
    appleMusicUrl: attrs?.url || null,
    artworkUrl: formatArtworkUrl(attrs?.artwork, 600),
  };
}

async function queryAvidCanvas(artistName) {
  const start = Date.now();
  const formattedName = artistName.toLowerCase().replace(/[^a-z0-9]/g, '_');
  const trace = {
    provider: 'AvidCanvas',
    formattedName,
    checks: [],
    url: null,
    mimeType: null,
    durationMs: 0,
  };

  if (!formattedName.trim()) {
    trace.durationMs = Date.now() - start;
    return trace;
  }

  const baseUrl = `https://raw.githubusercontent.com/cgens67/avidtune-canvas/main/canvas/${formattedName}`;

  for (const ext of ['mp4', 'm3u8']) {
    const candidate = `${baseUrl}.${ext}`;
    try {
      const res = await fetch(candidate, {
        method: 'HEAD',
        signal: AbortSignal.timeout(5_000),
      });
      trace.checks.push({ url: candidate, status: res.status, ok: res.ok });
      if (res.ok) {
        trace.url = candidate;
        trace.mimeType = ext === 'mp4' ? 'video/mp4' : 'application/x-mpegURL';
        break;
      }
    } catch (err) {
      trace.checks.push({ url: candidate, status: 0, ok: false, error: err.message });
    }
  }

  trace.durationMs = Date.now() - start;
  return trace;
}

async function queryAppleMusicArtist(artistName, storefront = 'us', artistId = '') {
  const start = Date.now();
  const trace = {
    provider: 'Apple Music',
    storefront,
    tokenSource: null,
    matchedArtist: null,
    candidates: [],
    variants: [],
    url: null,
    mimeType: null,
    durationMs: 0,
    error: null,
  };

  if (!artistName.trim() && !artistId.trim()) {
    trace.durationMs = Date.now() - start;
    return trace;
  }

  try {
    const tokenInfo = await getOrFetchAppleToken();
    trace.tokenSource = tokenInfo.source;

    const ampHeaders = {
      Authorization: `Bearer ${tokenInfo.token}`,
      Origin: 'https://music.apple.com',
      Referer: 'https://music.apple.com/',
      'User-Agent': BROWSER_UA,
    };

    let candidateIds = [];

    if (artistId) {
      candidateIds = [{ id: artistId, name: artistName || artistId, score: 100 }];
      trace.candidates = candidateIds;
    } else {
      const searchUrl = new URL(`${AMP_BASE_URL}/v1/catalog/${encodeURIComponent(storefront)}/search`);
      searchUrl.searchParams.set('term', artistName);
      searchUrl.searchParams.set('types', 'artists');
      searchUrl.searchParams.set('limit', '5');

      const searchRes = await fetch(searchUrl, {
        headers: ampHeaders,
        signal: AbortSignal.timeout(15_000),
      });

      if (!searchRes.ok) {
        trace.error = `Search API HTTP ${searchRes.status}`;
        trace.durationMs = Date.now() - start;
        return trace;
      }

      const searchJson = await searchRes.json();
      const artistsData = searchJson?.results?.artists?.data || [];

      const lowerQuery = normalizeForComparison(artistName);
      candidateIds = artistsData
        .map((obj) => {
          const resultName = obj?.attributes?.name || '';
          const lowerResult = normalizeForComparison(resultName);
          if (!lowerResult.includes(lowerQuery) && !lowerQuery.includes(lowerResult)) {
            return null;
          }
          const score = lowerResult === lowerQuery ? 10 : 5;
          return { score, name: resultName, id: obj?.id };
        })
        .filter(Boolean)
        .sort((a, b) => b.score - a.score);

      trace.candidates = candidateIds.map((r) => ({
        id: r.id,
        name: r.name,
        score: r.score,
      }));
    }

    for (const candidate of candidateIds) {
      if (candidate.score < 4 || !candidate.id) continue;

      const artistUrl = new URL(
        `${AMP_BASE_URL}/v1/catalog/${encodeURIComponent(storefront)}/artists/${encodeURIComponent(candidate.id)}`
      );
      artistUrl.searchParams.set('extend', 'editorialVideo,editorialArtwork');

      const artistRes = await fetch(artistUrl, {
        headers: ampHeaders,
        signal: AbortSignal.timeout(15_000),
      });

      if (!artistRes.ok) continue;

      const artistJson = await artistRes.json();
      const firstData = artistJson?.data?.[0];
      const attrs = firstData?.attributes || {};

      const evVariants = extractEditorialVariants(attrs.editorialVideo, 'editorialVideo', PREFERRED_ARTIST_VIDEO_KEYS);
      const eaVariants = extractEditorialVariants(attrs.editorialArtwork, 'editorialArtwork', PREFERRED_ARTIST_VIDEO_KEYS);
      const allVariants = [...evVariants, ...eaVariants];

      if (allVariants.length > 0) {
        const primaryUrl = allVariants[0].videoUrl;
        trace.matchedArtist = {
          id: candidate.id,
          name: attrs.name || candidate.name,
          genres: attrs.genreNames || [],
          appleMusicUrl: attrs.url || null,
          artworkUrl: formatArtworkUrl(attrs.artwork, 600),
        };
        trace.variants = allVariants;
        trace.url = primaryUrl;
        trace.mimeType = primaryUrl.toLowerCase().includes('.mp4')
          ? 'video/mp4'
          : 'application/x-mpegURL';
        break;
      }
    }
  } catch (err) {
    trace.error = err.message;
  }

  trace.durationMs = Date.now() - start;
  return trace;
}

async function fetchAppleAlbumMotion(albumId, storefront, ampHeaders, preferredKeys) {
  if (!albumId || String(albumId).startsWith('pl.')) return null;

  const albumUrl = new URL(
    `${AMP_BASE_URL}/v1/catalog/${encodeURIComponent(storefront)}/albums/${encodeURIComponent(albumId)}`
  );
  albumUrl.searchParams.set('extend', 'editorialVideo');
  albumUrl.searchParams.set('include', 'tracks');

  const res = await fetch(albumUrl, {
    headers: ampHeaders,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) return null;

  const root = await res.json();
  const albumObj = root?.data?.[0];
  if (!albumObj) return null;

  const attrs = albumObj.attributes || {};
  const albumName = attrs.name || '';
  if (isBlacklistedAlbum(albumName)) return null;

  const variants = extractEditorialVariants(attrs.editorialVideo, 'editorialVideo', preferredKeys);
  return {
    matchedAlbum: buildMatchedAlbum(albumId, attrs),
    variants,
  };
}

/**
 * Port of AppleMusicMotionartworkProvider.kt (getByAlbumId + getByAlbumArtist)
 */
async function queryAppleMusicAlbum({ album = '', artist = '', albumId = '', storefront = 'us', prefer = 'square' }) {
  const start = Date.now();
  const preferredKeys = prefer === 'tall' ? PREFERRED_ALBUM_KEYS_TALL : PREFERRED_ALBUM_KEYS_SQUARE;

  const trace = {
    provider: 'Apple Music',
    storefront,
    tokenSource: null,
    matchedAlbum: null,
    candidates: [],
    variants: [],
    url: null,
    mimeType: null,
    durationMs: 0,
    error: null,
  };

  if (!album.trim() && !albumId.trim()) {
    trace.durationMs = Date.now() - start;
    return trace;
  }

  try {
    const tokenInfo = await getOrFetchAppleToken();
    trace.tokenSource = tokenInfo.source;

    const ampHeaders = {
      Authorization: `Bearer ${tokenInfo.token}`,
      Origin: 'https://music.apple.com',
      Referer: 'https://music.apple.com/',
      'User-Agent': BROWSER_UA,
    };

    if (albumId) {
      trace.candidates = [{ id: albumId, name: album || albumId, score: 100 }];
      const fetched = await fetchAppleAlbumMotion(albumId, storefront, ampHeaders, preferredKeys);
      if (fetched) {
        trace.matchedAlbum = fetched.matchedAlbum;
        if (fetched.variants.length > 0) {
          trace.variants = fetched.variants;
          trace.url = fetched.variants[0].videoUrl;
          trace.mimeType = trace.url.toLowerCase().includes('.mp4') ? 'video/mp4' : 'application/x-mpegURL';
        }
      }
      trace.durationMs = Date.now() - start;
      return trace;
    }

    let searchTerm = album;
    if (artist && !album.toLowerCase().includes(artist.toLowerCase())) {
      searchTerm = `${artist} ${album}`;
    }

    const searchUrl = new URL(`${AMP_BASE_URL}/v1/catalog/${encodeURIComponent(storefront)}/search`);
    searchUrl.searchParams.set('term', searchTerm);
    searchUrl.searchParams.set('types', 'albums');
    searchUrl.searchParams.set('limit', '10');
    searchUrl.searchParams.set('extend', 'editorialVideo');
    searchUrl.searchParams.set('include', 'albums');

    const searchRes = await fetch(searchUrl, {
      headers: ampHeaders,
      signal: AbortSignal.timeout(15_000),
    });

    if (!searchRes.ok) {
      trace.error = `Search API HTTP ${searchRes.status}`;
      trace.durationMs = Date.now() - start;
      return trace;
    }

    const searchJson = await searchRes.json();
    const results = searchJson?.results?.albums?.data || [];
    const normTerm = normalizeForComparison(album);

    const scoredResults = results
      .map((item) => {
        const attrs = item?.attributes;
        if (!attrs) return null;

        const resultName = attrs.name || '';
        const resultArtistName = attrs.artistName || '';
        const resultCollectionName = attrs.albumName || attrs.collectionName || '';

        if (isBlacklistedAlbum(resultName, resultCollectionName)) return null;

        const hasArtistFilter = Boolean(artist && artist.trim());
        const isArtistMatch = hasArtistFilter ? artistMatches(artist, resultArtistName) : false;
        if (hasArtistFilter && !isArtistMatch) return null;

        let score = 0;
        if (isArtistMatch) score += 10;

        const normResultName = normalizeForComparison(resultName);
        if (normResultName === normTerm) {
          score += 15;
        } else if (normResultName.includes(normTerm) || normTerm.includes(normResultName)) {
          score += 7;
        } else {
          score -= 10;
        }

        for (const word of EDITION_WORDS) {
          const inTerm = album.toLowerCase().includes(word);
          const inResult = resultName.toLowerCase().includes(word);
          if (inTerm && inResult) score += 5;
          else if (inTerm !== inResult && inResult) score -= 3;
        }

        return {
          score,
          item,
          id: item.id,
          name: resultName,
          artistName: resultArtistName,
        };
      })
      .filter(Boolean)
      .sort((a, b) => b.score - a.score);

    trace.candidates = scoredResults.map((r) => ({
      id: r.id,
      name: `${r.name} — ${r.artistName}`,
      score: r.score,
    }));

    const minScore = artist && artist.trim() ? 12 : 7;

    for (const candidate of scoredResults) {
      if (candidate.score < minScore) continue;
      const targetAlbumId = candidate.id;
      if (!targetAlbumId || String(targetAlbumId).startsWith('pl.')) continue;

      const attrs = candidate.item.attributes || {};
      if (!trace.matchedAlbum) {
        trace.matchedAlbum = buildMatchedAlbum(targetAlbumId, attrs);
      }

      // 1. Check immediate editorialVideo on the search hit
      const immediateVariants = extractEditorialVariants(
        attrs.editorialVideo,
        'editorialVideo',
        preferredKeys
      );
      if (immediateVariants.length > 0) {
        trace.matchedAlbum = buildMatchedAlbum(targetAlbumId, attrs);
        trace.variants = immediateVariants;
        trace.url = immediateVariants[0].videoUrl;
        trace.mimeType = trace.url.toLowerCase().includes('.mp4') ? 'video/mp4' : 'application/x-mpegURL';
        break;
      }

      // 2. Full album lookup
      const fetched = await fetchAppleAlbumMotion(targetAlbumId, storefront, ampHeaders, preferredKeys);
      if (fetched && fetched.variants.length > 0) {
        trace.matchedAlbum = fetched.matchedAlbum;
        trace.variants = fetched.variants;
        trace.url = fetched.variants[0].videoUrl;
        trace.mimeType = trace.url.toLowerCase().includes('.mp4') ? 'video/mp4' : 'application/x-mpegURL';
        break;
      }
    }
  } catch (err) {
    trace.error = err.message;
  }

  trace.durationMs = Date.now() - start;
  return trace;
}

function findTidalSection(source, key) {
  if (!source || typeof source !== 'object') return null;
  if (Array.isArray(source)) {
    for (const element of source) {
      const found = findTidalSection(element, key);
      if (found) return found;
    }
    return null;
  }
  if (Array.isArray(source.items)) return source;
  if (source[key]) {
    const found = findTidalSection(source[key], key);
    if (found) return found;
  }
  for (const val of Object.values(source)) {
    const found = findTidalSection(val, key);
    if (found) return found;
  }
  return null;
}

function formatTidalVideoUrl(id) {
  if (!id || typeof id !== 'string') return null;
  const parts = id.split('-');
  if (parts.length !== 5) return null;
  return `https://resources.tidal.com/videos/${parts[0]}/${parts[1]}/${parts[2]}/${parts[3]}/${parts[4]}/1280x1280.mp4`;
}

function formatTidalCoverUrl(coverId) {
  if (!coverId || typeof coverId !== 'string') return null;
  return `https://resources.tidal.com/images/${coverId.replace(/-/g, '/')}/640x640.jpg`;
}

/**
 * Port of TidalMotionartworkProvider.kt (getByAlbumArtist)
 */
async function queryTidalAlbum({ album = '', artist = '', storefront = 'us' }) {
  const start = Date.now();
  const countryCode = /^[a-z]{2}$/i.test(storefront) ? storefront.toUpperCase() : 'US';

  const trace = {
    provider: 'Tidal',
    countryCode,
    matchedAlbum: null,
    candidates: [],
    variants: [],
    url: null,
    mimeType: null,
    durationMs: 0,
    error: null,
  };

  if (!album.trim()) {
    trace.durationMs = Date.now() - start;
    return trace;
  }

  try {
    const query = artist ? `${album} ${artist}` : album;
    const searchUrl = new URL(`${TIDAL_BASE_URL}search`);
    searchUrl.searchParams.set('query', query);
    searchUrl.searchParams.set('limit', '10');
    searchUrl.searchParams.set('types', 'ALBUMS');
    searchUrl.searchParams.set('countryCode', countryCode);

    const res = await fetch(searchUrl, {
      headers: {
        'X-Tidal-Token': TIDAL_TOKEN,
        'User-Agent': BROWSER_UA,
      },
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      trace.error = `Tidal API HTTP ${res.status}`;
      trace.durationMs = Date.now() - start;
      return trace;
    }

    const root = await res.json();
    const section = findTidalSection(root, 'albums');
    const items = Array.isArray(section?.items) ? section.items : [];
    const normTargetAlbum = normalizeForComparison(album);

    for (const obj of items) {
      const resultTitle = obj?.title || '';
      const allArtistNames = Array.isArray(obj?.artists)
        ? obj.artists.map((a) => a?.name).filter(Boolean)
        : (obj?.artist?.name ? [obj.artist.name] : []);
      const combinedArtistStr = allArtistNames.join(', ');

      const titleMatch = normalizeForComparison(resultTitle) === normTargetAlbum;
      if (!titleMatch) {
        trace.candidates.push({
          name: `${resultTitle}${combinedArtistStr ? ` — ${combinedArtistStr}` : ''}`,
          score: 'title mismatch',
        });
        continue;
      }

      if (artist && artist.trim() && !artistMatches(artist, allArtistNames)) {
        trace.candidates.push({
          name: `${resultTitle} — ${combinedArtistStr}`,
          score: 'artist mismatch',
        });
        continue;
      }

      const videoCover = obj?.videoCover;
      const videoUrl = formatTidalVideoUrl(videoCover);
      const albumMeta = {
        id: String(obj?.id || ''),
        name: resultTitle,
        artistName: combinedArtistStr,
        releaseDate: obj?.releaseDate || '',
        trackCount: obj?.numberOfTracks || 0,
        genres: [],
        tidalUrl: obj?.url || null,
        artworkUrl: formatTidalCoverUrl(obj?.cover),
      };

      if (!trace.matchedAlbum) {
        trace.matchedAlbum = albumMeta;
      }

      trace.candidates.push({
        name: `${resultTitle}${combinedArtistStr ? ` — ${combinedArtistStr}` : ''}`,
        score: videoUrl ? 'videoCover' : 'no videoCover',
      });

      if (videoUrl) {
        trace.matchedAlbum = albumMeta;
        trace.variants = [
          {
            key: 'tidalVideoCover',
            category: 'tidal',
            videoUrl,
            preferred: true,
          },
        ];
        trace.url = videoUrl;
        trace.mimeType = 'video/mp4';
        break;
      }
    }
  } catch (err) {
    trace.error = err.message;
  }

  trace.durationMs = Date.now() - start;
  return trace;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  res.end(JSON.stringify(payload));
}

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    return res.end();
  }

  const reqUrl = new URL(req.url, `https://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname;

  if (pathname === '/api/health') {
    return sendJson(res, 200, {
      status: 'ok',
      runtime: 'vercel-serverless',
      supports: ['artist', 'album'],
      tokenCached: Boolean(cachedAppleToken && Date.now() < tokenExpiryMs - 60_000),
      tokenSource,
      cacheSize: canvasCache.size,
    });
  }

  if (pathname === '/api/cache/clear' && req.method === 'POST') {
    canvasCache.clear();
    return sendJson(res, 200, { cleared: true, cacheSize: 0 });
  }

  if (pathname === '/api/canvas' && req.method === 'GET') {
    const type = (reqUrl.searchParams.get('type') || 'artist').toLowerCase() === 'album' ? 'album' : 'artist';
    const artist = (reqUrl.searchParams.get('artist') || '').trim();
    const album = (reqUrl.searchParams.get('album') || '').trim();
    const id = (reqUrl.searchParams.get('id') || '').trim();
    const storefront = (reqUrl.searchParams.get('storefront') || 'us').toLowerCase();
    const prefer = (reqUrl.searchParams.get('prefer') || 'square').toLowerCase() === 'tall' ? 'tall' : 'square';
    const skipCache = reqUrl.searchParams.get('refresh') === 'true';

    const defaultProviders = type === 'album' ? ['Apple Music', 'Tidal'] : ['AvidCanvas', 'Apple Music'];
    const orderParam = reqUrl.searchParams.get('order') || defaultProviders.join(',');
    const enabledParam = reqUrl.searchParams.get('enabled') || defaultProviders.join(',');

    if (type === 'artist' && !artist && !id) {
      return sendJson(res, 400, { error: 'Artist name or ID is required.' });
    }
    if (type === 'album' && !album && !id) {
      return sendJson(res, 400, { error: 'Album name or ID is required.' });
    }

    const enabledSet = new Set(enabledParam.split(',').map((s) => s.trim()).filter(Boolean));
    const orderList = orderParam
      .split(',')
      .map((s) => s.trim())
      .filter((p) => defaultProviders.includes(p));

    for (const p of defaultProviders) {
      if (!orderList.includes(p)) orderList.push(p);
    }

    const cacheKey = [
      type,
      storefront,
      type === 'album' ? normalizeForComparison(album) : normalizeForComparison(artist),
      type === 'album' ? normalizeForComparison(artist) : '',
      id,
      type === 'album' ? prefer : '',
      orderList.join(','),
      [...enabledSet].sort().join(','),
    ].join('|');

    if (!skipCache && canvasCache.has(cacheKey)) {
      return sendJson(res, 200, { ...canvasCache.get(cacheKey), fromCache: true });
    }

    const traces = [];
    let resolvedUrl = null;
    let resolvedProvider = null;
    let resolvedMimeType = null;
    let matchedArtist = null;
    let matchedAlbum = null;
    let variants = [];

    if (type === 'artist') {
      for (const providerName of orderList) {
        if (!enabledSet.has(providerName)) {
          traces.push({ provider: providerName, skipped: true, reason: 'Disabled in settings' });
          continue;
        }

        if (providerName === 'AvidCanvas') {
          if (!artist) {
            traces.push({ provider: 'AvidCanvas', skipped: true, reason: 'No artist name provided' });
            continue;
          }
          const t = await queryAvidCanvas(artist);
          traces.push(t);
          if (t.url && !resolvedUrl) {
            resolvedUrl = t.url;
            resolvedProvider = 'AvidCanvas';
            resolvedMimeType = t.mimeType;
            variants.push({ key: 'avidCanvas', category: 'github', videoUrl: t.url, preferred: true });
            break;
          }
        } else if (providerName === 'Apple Music') {
          const t = await queryAppleMusicArtist(artist, storefront, id);
          traces.push(t);
          if (t.url && !resolvedUrl) {
            resolvedUrl = t.url;
            resolvedProvider = 'Apple Music';
            resolvedMimeType = t.mimeType;
            matchedArtist = t.matchedArtist;
            variants = t.variants;
            break;
          }
        }
      }
    } else {
      // Album pipeline: Apple Music (editorialVideo) + Tidal (videoCover 1280x1280.mp4)
      for (const providerName of orderList) {
        if (!enabledSet.has(providerName)) {
          traces.push({ provider: providerName, skipped: true, reason: 'Disabled in settings' });
          continue;
        }

        if (providerName === 'Apple Music') {
          const t = await queryAppleMusicAlbum({
            album,
            artist,
            albumId: id,
            storefront,
            prefer,
          });
          traces.push(t);

          if (t.matchedAlbum && !matchedAlbum) {
            matchedAlbum = t.matchedAlbum;
          }

          if (t.url && !resolvedUrl) {
            resolvedUrl = t.url;
            resolvedProvider = 'Apple Music';
            resolvedMimeType = t.mimeType;
            matchedAlbum = t.matchedAlbum;
            variants = t.variants;
            break;
          }
        } else if (providerName === 'Tidal') {
          const effectiveAlbum = album || matchedAlbum?.name || '';
          const effectiveArtist = artist || matchedAlbum?.artistName || '';
          const t = await queryTidalAlbum({
            album: effectiveAlbum,
            artist: effectiveArtist,
            storefront,
          });
          traces.push(t);

          if (t.matchedAlbum) {
            matchedAlbum = matchedAlbum
              ? {
                  ...t.matchedAlbum,
                  genres: matchedAlbum.genres?.length ? matchedAlbum.genres : t.matchedAlbum.genres,
                  releaseDate: matchedAlbum.releaseDate || t.matchedAlbum.releaseDate,
                  artworkUrl: matchedAlbum.artworkUrl || t.matchedAlbum.artworkUrl,
                }
              : t.matchedAlbum;
          }

          if (t.url && !resolvedUrl) {
            resolvedUrl = t.url;
            resolvedProvider = 'Tidal';
            resolvedMimeType = t.mimeType;
            variants = t.variants;
            break;
          }
        }
      }
    }

    const payload = {
      type,
      artist,
      album,
      id: id || null,
      storefront,
      prefer: type === 'album' ? prefer : undefined,
      cacheKey,
      fromCache: false,
      resolvedUrl,
      resolvedProvider,
      resolvedMimeType,
      matchedArtist,
      matchedAlbum,
      variants,
      traces,
      timestamp: Date.now(),
    };

    if (resolvedUrl) {
      canvasCache.set(cacheKey, payload);
    }

    const cacheHeader =
      !skipCache && resolvedUrl
        ? { 'Cache-Control': 's-maxage=3600, stale-while-revalidate=86400' }
        : { 'Cache-Control': 'no-store' };

    return sendJson(res, 200, payload, cacheHeader);
  }

  return sendJson(res, 404, { error: 'Not found' });
};