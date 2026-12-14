const APPLE_MUSIC_API = "https://amp-api.music.apple.com/v1/catalog/us";
const YOULY_SERVERS = [
  "https://lyricsplus.prjktla.my.id",
  "https://lyricsplus.atomix.one",
  "https://lyricsplus.binimum.org",
  "https://lyricsplus.prjktla.workers.dev",
  "https://lyricsplus-seven.vercel.app",
  "https://lyrics-plus-backend.vercel.app",
];
const AVID_RAW_BASE = "https://raw.githubusercontent.com/cgens67/avidtune-lyrics/main";

const APP_UA = "NimbleTuneLRCWeb/1.2 (https://vercel.app)";
let cachedAppleToken = null;

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(payload));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  if (req.method === "OPTIONS") {
    res.statusCode = 200;
    return res.end();
  }

  const urlObj = new URL(req.url || "/", "http://localhost");
  const param = (k, def = "") =>
    req.query && req.query[k] != null
      ? String(req.query[k])
      : urlObj.searchParams.get(k) ?? def;

  const mode = param("mode", "lyrics").trim();

  try {
    if (mode === "artistSearch") {
      const q = param("q").trim();
      if (!q) return sendJson(res, 400, { error: "Missing query 'q'" });
      const artists = await searchArtists(q);
      return sendJson(res, 200, { artists });
    }

    if (mode === "artistTracks") {
      const artistId = param("artistId").trim();
      const artistName = param("artistName").trim();
      const source = param("source", "deezer").trim();
      if (!artistId && !artistName) {
        return sendJson(res, 400, { error: "Missing artistId or artistName" });
      }
      const data = await getArtistTracksAndAlbums(artistId, artistName, source);
      return sendJson(res, 200, data);
    }

    if (mode === "albumTracks") {
      const albumId = param("albumId").trim();
      const artistId = param("artistId").trim();
      const artistName = param("artistName").trim();
      if (!albumId) return sendJson(res, 400, { error: "Missing albumId" });
      const tracks = await getAlbumTracks(albumId, artistId, artistName);
      return sendJson(res, 200, { tracks });
    }

    // Default: fetch lyrics for a track
    const cleanTitle = param("title").trim();
    const cleanArtist = param("artist").trim();
    const cleanAlbum = param("album").trim();
    const durationSec = Math.max(0, parseInt(param("duration", "0"), 10) || 0);
    const provider = param("provider", "all").trim();
    const deezerId = param("deezerId").trim();
    const videoId = param("videoId").trim();
    let isrc = param("isrc").trim();

    if (!cleanTitle) {
      return sendJson(res, 400, { error: "Missing 'title' query parameter" });
    }

    if (!isrc && deezerId) {
      isrc = await resolveDeezerIsrc(deezerId);
    }

    const tasks = [];
    const want = (name) => provider === "all" || provider === name;

    if (want("binilyrics")) {
      tasks.push(
        wrapProvider("BiniLyrics", () =>
          fetchBiniLyrics(cleanTitle, cleanArtist, durationSec, cleanAlbum, isrc)
        )
      );
    }
    if (want("unison")) {
      tasks.push(
        wrapProvider("Unison", () =>
          fetchUnison(cleanTitle, cleanArtist, durationSec, cleanAlbum)
        )
      );
    }
    if (want("paxsenix")) {
      tasks.push(
        wrapProvider("Paxsenix", () =>
          fetchPaxsenix(cleanTitle, cleanArtist, durationSec, cleanAlbum)
        )
      );
    }
    if (want("youlyplus")) {
      tasks.push(
        wrapProvider("LyricsPlus", () =>
          fetchYouLyPlus(cleanTitle, cleanArtist, durationSec, cleanAlbum, isrc)
        )
      );
    }
    if (want("avidlyrics")) {
      tasks.push(
        wrapProvider("AvidLyrics", () =>
          fetchAvidLyrics(cleanTitle, videoId)
        )
      );
    }
    if (want("lrclib")) {
      tasks.push(
        wrapProvider("LRCLIB", () =>
          fetchLrcLib(cleanTitle, cleanArtist, durationSec, cleanAlbum)
        )
      );
    }
    if (want("kugou")) {
      tasks.push(
        wrapProvider("KuGou", () =>
          fetchKugou(cleanTitle, cleanArtist, durationSec)
        )
      );
    }

    const results = await Promise.all(tasks);
    return sendJson(res, 200, {
      query: { title: cleanTitle, artist: cleanArtist, duration: durationSec, isrc },
      results: results.sort((a, b) => (b.quality || 0) - (a.quality || 0)),
    });
  } catch (err) {
    return sendJson(res, 500, { error: err?.message || "Server error" });
  }
};

async function wrapProvider(name, fn) {
  try {
    const out = await fn();
    const lrc = typeof out === "string" ? out : out?.lrc || "";
    const attribution = typeof out === "object" && out ? out.attribution || null : null;

    if (!lrc || !lrc.trim()) {
      return { provider: name, found: false, quality: 0, lrc: "" };
    }
    return {
      provider: name,
      found: true,
      quality: getQuality(lrc),
      lrc: lrc.trim(),
      attribution,
    };
  } catch (err) {
    return {
      provider: name,
      found: false,
      quality: 0,
      lrc: "",
      error: err && err.message ? err.message : "Failed",
    };
  }
}

function getQuality(lrc) {
  if (!lrc || !lrc.trim()) return 0;
  const hasWord =
    (lrc.includes("<") && lrc.includes(">") && (lrc.includes("|") || lrc.includes(":"))) ||
    /<\d{1,2}:\d{2}\.\d{2,3}>/.test(lrc);
  if (hasWord) return 3;
  const hasLine = /\[\d{2}:\d{2}\.\d{2,3}\]/.test(lrc) || /^\[bg:.*\]/m.test(lrc);
  return hasLine ? 2 : 1;
}

/* ==================== ARTIST & DISCOGRAPHY SEARCH ==================== */

function normText(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf\uac00-\ud7af]+/g, " ")
    .trim();
}

function isSameArtist(trackArtistId, trackArtistName, targetId, targetName) {
  if (targetId && trackArtistId && String(trackArtistId) === String(targetId)) return true;
  const a = normText(trackArtistName);
  const b = normText(targetName);
  if (!a || !b) return false;
  return a === b || a.startsWith(b + " ") || a.includes(b);
}

async function searchArtists(q) {
  try {
    const r = await fetchWithTimeout(
      `https://api.deezer.com/search/artist?q=${encodeURIComponent(q)}&limit=8`
    );
    if (r.ok) {
      const d = await r.json();
      if (Array.isArray(d.data) && d.data.length) {
        return d.data.map((a) => ({
          id: String(a.id),
          name: a.name,
          picture: a.picture_medium || a.picture || "",
          fans: a.nb_fan || 0,
          albums: a.nb_album || 0,
          source: "deezer",
        }));
      }
    }
  } catch {}

  const ir = await fetchWithTimeout(
    `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=musicArtist&limit=8`
  );
  if (!ir.ok) return [];
  const idata = await ir.json();
  return (idata.results || []).map((a) => ({
    id: String(a.artistId),
    name: a.artistName,
    picture: "",
    fans: 0,
    albums: 0,
    source: "itunes",
  }));
}

async function getArtistTracksAndAlbums(artistId, artistName, source) {
  if (source === "itunes") {
    const r = await fetchWithTimeout(
      `https://itunes.apple.com/lookup?id=${encodeURIComponent(artistId)}&entity=song&limit=100`
    );
    const d = r.ok ? await r.json() : { results: [] };
    const seen = new Set();
    const tracks = (d.results || [])
      .filter((x) => x.wrapperType === "track" && isSameArtist(x.artistId, x.artistName, artistId, artistName))
      .filter((x) => {
        const key = normText(x.trackName);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map((x) => ({
        id: `it_${x.trackId}`,
        deezerId: "",
        title: x.trackName,
        artist: x.artistName,
        album: x.collectionName || "",
        cover: x.artworkUrl100 || "",
        duration: x.trackTimeMillis ? Math.round(x.trackTimeMillis / 1000) : 0,
        isrc: "",
      }));
    return { tracks, albums: [] };
  }

  const [topRes, albRes] = await Promise.all([
    fetchWithTimeout(`https://api.deezer.com/artist/${encodeURIComponent(artistId)}/top?limit=100`),
    fetchWithTimeout(`https://api.deezer.com/artist/${encodeURIComponent(artistId)}/albums?limit=40`),
  ]);

  const topJson = topRes.ok ? await topRes.json() : { data: [] };
  const albJson = albRes.ok ? await albRes.json() : { data: [] };

  const seen = new Set();
  const tracks = (topJson.data || [])
    .filter((t) => isSameArtist(t.artist?.id, t.artist?.name, artistId, artistName))
    .filter((t) => {
      const k = normText(t.title);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .map((t) => ({
      id: `dz_${t.id}`,
      deezerId: String(t.id),
      title: t.title,
      artist: t.artist?.name || artistName,
      album: t.album?.title || "",
      cover: t.album?.cover_medium || t.album?.cover || "",
      duration: t.duration || 0,
      isrc: t.isrc || "",
    }));

  const albums = (albJson.data || []).map((a) => ({
    id: String(a.id),
    title: a.title,
    cover: a.cover_medium || a.cover || "",
    releaseDate: a.release_date || "",
    type: a.record_type || "album",
  }));

  return { tracks, albums };
}

async function getAlbumTracks(albumId, artistId, artistName) {
  const r = await fetchWithTimeout(
    `https://api.deezer.com/album/${encodeURIComponent(albumId)}`
  );
  if (!r.ok) return [];
  const album = await r.json();
  const list = album?.tracks?.data || [];

  return list
    .filter((t) => !artistName || isSameArtist(t.artist?.id, t.artist?.name, artistId, artistName))
    .map((t) => ({
      id: `dz_${t.id}`,
      deezerId: String(t.id),
      title: t.title,
      artist: t.artist?.name || artistName || album.artist?.name || "",
      album: album.title || "",
      cover: album.cover_medium || album.cover || "",
      duration: t.duration || 0,
      isrc: t.isrc || "",
    }));
}

async function resolveDeezerIsrc(deezerId) {
  try {
    const r = await fetchWithTimeout(
      `https://api.deezer.com/track/${encodeURIComponent(deezerId)}`,
      {},
      3000
    );
    if (!r.ok) return "";
    const d = await r.json();
    return d.isrc || "";
  } catch {
    return "";
  }
}

/* ==================== 1. AVIDLYRICS ==================== */

function toAvidCleanedTitle(title) {
  return String(title || "")
    .replace(/\s*\([^)]*\)|\s*\[[^\]]*\]/g, "")
    .trim();
}

function toAvidUnderscore(title) {
  return toAvidCleanedTitle(title)
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9\u00c0-\u024f\u3040-\u30ff\u4e00-\u9faf\uac00-\ud7af]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function toAvidNoSpaces(title) {
  return toAvidCleanedTitle(title)
    .toLowerCase()
    .replace(/[^a-z0-9\u00c0-\u024f\u3040-\u30ff\u4e00-\u9faf\uac00-\ud7af]+/g, "");
}

function toAvidRawUnderscore(title) {
  return String(title || "")
    .trim()
    .replace(/\s+/g, "_");
}

async function fetchAvidLyrics(title, videoId) {
  const candidates = [];
  if (videoId) candidates.push(`lyrics/${encodeURIComponent(videoId)}.lrc`);

  const u1 = toAvidUnderscore(title);
  const u2 = toAvidNoSpaces(title);
  const u3 = toAvidRawUnderscore(title);

  if (u1) candidates.push(`lyrics/sorted/${encodeURIComponent(u1)}.lrc`);
  if (u2 && u2 !== u1) candidates.push(`lyrics/sorted/${encodeURIComponent(u2)}.lrc`);
  if (u3) candidates.push(`lyrics/sorted/${encodeURIComponent(u3)}.lrc`);

  const uniquePaths = [...new Set(candidates)];
  const ts = Date.now();

  const results = await Promise.all(
    uniquePaths.map(async (path) => {
      try {
        const r = await fetchWithTimeout(`${AVID_RAW_BASE}/${path}?t=${ts}`, {}, 4000);
        if (!r.ok) return null;
        const text = (await r.text()).trim();
        return text ? { path, text } : null;
      } catch {
        return null;
      }
    })
  );

  const hit = results.find(Boolean);
  if (!hit) return "";
  return {
    lrc: hit.text,
    attribution: {
      text: `AvidLyrics (${hit.path})`,
      url: `https://github.com/cgens67/avidtune-lyrics/blob/main/${hit.path}`,
    },
  };
}

/* ==================== 2. BINILYRICS / LRC.RED ==================== */

async function fetchBiniLyrics(title, artist, durationSec, album, isrc) {
  if (isrc) {
    try {
      const r = await fetchWithTimeout(
        `https://lrc.red/s/${encodeURIComponent(isrc)}.ttml`,
        { headers: { "User-Agent": APP_UA } },
        4500
      );
      if (r.ok) {
        const body = await r.text();
        if (/<tt[\s>]/i.test(body)) {
          const parsed = parseTTMLToLRC(body);
          if (parsed) return { lrc: parsed, attribution: { text: "BiniLyrics / lrc.red", url: "https://lrc.red" } };
        } else if (body.trim()) {
          return { lrc: body.trim(), attribution: { text: "BiniLyrics / lrc.red", url: "https://lrc.red" } };
        }
      }
    } catch {}
  }

  const u = new URL("https://lyrics-api.binimum.org/");
  if (isrc) {
    u.searchParams.set("isrc", isrc);
  } else {
    u.searchParams.set("track", title);
    if (artist) u.searchParams.set("artist", artist);
    if (album) u.searchParams.set("album", album);
    if (durationSec > 0) u.searchParams.set("duration", String(durationSec));
  }

  const r = await fetchWithTimeout(u.toString(), { headers: { "User-Agent": APP_UA } }, 5000);
  if (!r.ok) return "";
  const data = await r.json();
  const list = Array.isArray(data?.results) ? data.results : [];

  for (const item of list.slice(0, 3)) {
    const lyricsUrl = item?.lyricsUrl;
    if (!lyricsUrl || typeof lyricsUrl !== "string" || !lyricsUrl.startsWith("https://")) continue;

    const lr = await fetchWithTimeout(lyricsUrl, { headers: { "User-Agent": APP_UA } }, 5000);
    if (!lr.ok) continue;
    const raw = await lr.text();
    if (/<tt[\s>]/i.test(raw)) {
      const parsed = parseTTMLToLRC(raw);
      if (parsed) return { lrc: parsed, attribution: { text: "BiniLyrics", url: "https://lrc.red" } };
    } else if (raw.trim()) {
      return { lrc: raw.trim(), attribution: { text: "BiniLyrics", url: "https://lrc.red" } };
    }
  }
  return "";
}

/* ==================== 3. UNISON ==================== */

async function fetchUnison(title, artist, durationSec, album) {
  const headers = { "User-Agent": APP_UA };

  const formatEntry = (entry) => {
    if (!entry || !entry.lyrics) return "";
    const lrc =
      entry.format === "ttml" || /<tt[\s>]/i.test(entry.lyrics)
        ? parseTTMLToLRC(entry.lyrics)
        : entry.lyrics.trim();
    if (!lrc) return "";

    return {
      lrc,
      attribution: {
        text: "Lyrics from Unison",
        url: entry.videoId
          ? `https://unison.betterlyrics.org/song/${encodeURIComponent(entry.videoId)}`
          : "https://unison.betterlyrics.org",
        submitter: entry.submitter?.displayName || null,
        submitterUrl: entry.submitter?.keyId
          ? `https://unison.betterlyrics.org/curator/${encodeURIComponent(entry.submitter.keyId)}`
          : null,
      },
    };
  };

  const attempts = [
    { song: title, artist, album, duration: durationSec > 0 ? String(durationSec) : "" },
    { song: title, artist },
  ];

  for (const params of attempts) {
    const u = new URL("https://unison.betterlyrics.org/lyrics");
    Object.entries(params).forEach(([k, v]) => {
      if (v) u.searchParams.set(k, v);
    });
    const r = await fetchWithTimeout(u.toString(), { headers }, 4500);
    if (r.ok) {
      const json = await r.json();
      if (json?.success && json?.data) {
        const res = formatEntry(json.data);
        if (res) return res;
      }
    }
  }

  const searchUrl = new URL("https://unison.betterlyrics.org/lyrics/search");
  searchUrl.searchParams.set("q", artist ? `${title} ${artist}` : title);
  const sr = await fetchWithTimeout(searchUrl.toString(), { headers }, 4500);
  if (!sr.ok) return "";
  const sJson = await sr.json();
  const list = Array.isArray(sJson?.data) ? sJson.data : [];
  const tNorm = normText(cleanSongTitle(title));
  const aNorm = normText(cleanArtistName(artist));

  const match = list.find((item) => {
    const itSong = normText(item.song || "");
    const itArtist = normText(item.artist || "");
    const titleOk = itSong === tNorm || itSong.includes(tNorm) || tNorm.includes(itSong);
    const artistOk = !aNorm || itArtist.includes(aNorm) || aNorm.includes(itArtist);
    return titleOk && artistOk;
  });

  if (!match) return "";
  if (match.lyrics) return formatEntry(match);

  if (match.id) {
    const dr = await fetchWithTimeout(
      `https://unison.betterlyrics.org/lyrics/${encodeURIComponent(match.id)}`,
      { headers },
      4500
    );
    if (dr.ok) {
      const dJson = await dr.json();
      if (dJson?.data) return formatEntry(dJson.data);
    }
  }
  return "";
}

/* ==================== 4. PAXSENIX ==================== */

async function getAppleToken(forceRefresh = false) {
  if (cachedAppleToken && !forceRefresh) return cachedAppleToken;

  const mainRes = await fetchWithTimeout("https://beta.music.apple.com");
  const mainHtml = await mainRes.text();
  const jsMatch = mainHtml.match(/\/assets\/index~[^/"]+\.js/);
  if (!jsMatch) throw new Error("Apple index JS not found");

  const jsRes = await fetchWithTimeout(`https://beta.music.apple.com${jsMatch[0]}`);
  const jsBody = await jsRes.text();
  const tokenMatch = jsBody.match(/eyJ[A-Za-z0-9\-_=]+\.[A-Za-z0-9\-_=]+\.[A-Za-z0-9\-_=]+/);
  if (!tokenMatch) throw new Error("Apple Music token not found");

  cachedAppleToken = tokenMatch[0];
  return cachedAppleToken;
}

function cleanSongTitle(title) {
  const patterns = [
    /\s*\(.*?(official|video|audio|lyrics|lyric|visualizer|hd|hq|4k|remaster|remix|live|acoustic|version|edit|extended|radio|clean|explicit).*?\)/gi,
    /\s*\[.*?(official|video|audio|lyrics|lyric|visualizer|hd|hq|4k|remaster|remix|live|acoustic|version|edit|extended|radio|clean|explicit).*?\]/gi,
    /\s*【.*?】/g,
    /\s*\|.*$/g,
    /\s*-\s*(official|video|audio|lyrics|lyric|visualizer).*$/gi,
    /\s*\(feat\..*?\)/gi,
    /\s*\(ft\..*?\)/gi,
    /\s*feat\..*$/gi,
    /\s*ft\..*$/gi,
    /\s*\([^)]*\d{4}[^)]*\)/gi,
  ];
  let out = String(title || "").trim();
  for (const p of patterns) out = out.replace(p, "");
  return out.trim();
}

function cleanArtistName(artist) {
  const seps = [" & ", " and ", ", ", " x ", " X ", " feat. ", " feat ", " ft. ", " ft ", " featuring ", " with "];
  let out = String(artist || "").trim();
  for (const sep of seps) {
    const idx = out.toLowerCase().indexOf(sep.toLowerCase());
    if (idx !== -1) {
      out = out.slice(0, idx);
      break;
    }
  }
  return out.trim();
}

async function searchAppleMusic(query) {
  const runSearch = async (token) => {
    const url =
      `${APPLE_MUSIC_API}/search?term=${encodeURIComponent(query)}` +
      `&types=songs&limit=12&l=en-US&platform=web&format[resources]=map&include[songs]=artists&extend=artistUrl`;
    return fetchWithTimeout(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: "https://music.apple.com",
        Referer: "https://music.apple.com/",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:95.0) Gecko/20100101 Firefox/95.0",
        Accept: "application/json",
        "x-apple-renewal": "true",
      },
    });
  };

  let token = await getAppleToken(false);
  let r = await runSearch(token);
  if (r.status === 401) {
    token = await getAppleToken(true);
    r = await runSearch(token);
  }
  if (!r.ok) return [];

  const body = await r.json();
  const songs = body?.results?.songs?.data || [];
  const map = body?.resources?.songs || {};
  return songs
    .map((s) => {
      const attr = map[s.id]?.attributes;
      if (!attr) return null;
      return {
        id: s.id,
        trackName: attr.name || "",
        artistName: attr.artistName || "",
        duration: attr.durationInMillis ? Math.floor(attr.durationInMillis / 1000) : null,
      };
    })
    .filter(Boolean);
}

function scoreAppleResults(results, title, artist, durationSec) {
  const durationMs = durationSec * 1000;
  const stripParens = /\s*\(.*?\)|\s*\[.*?\]/g;
  const targetTitle = title.replace(stripParens, "").toLowerCase().trim();
  const targetArtist = cleanArtistName(artist).toLowerCase();
  const targetMixed = /mixed/i.test(title);
  const targetRemix = /remix/i.test(title);

  return results
    .map((r) => {
      let score = 0;
      if (durationSec > 0 && r.duration != null) {
        const diff = Math.abs(r.duration * 1000 - durationMs);
        if (diff <= 2000) score += 100;
        else if (diff <= 5000) score += 50;
        else if (diff <= 10000) score += 10;
        else score -= 50;
      }
      const rTitle = r.trackName.replace(stripParens, "").toLowerCase().trim();
      if (rTitle === targetTitle) score += 80;
      else if (rTitle.includes(targetTitle) || targetTitle.includes(rTitle)) score += 40;

      if (/mixed/i.test(r.trackName) && !targetMixed) score -= 60;
      if (/remix/i.test(r.trackName) && !targetRemix) score -= 40;

      const rArtist = r.artistName.toLowerCase();
      if (targetArtist && rArtist.includes(targetArtist)) score += 50;
      else if (targetArtist) {
        const words = targetArtist.split(/\s+/).filter((w) => w.length > 2);
        if (words.some((w) => rArtist.includes(w))) score += 25;
      }
      return { ...r, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4);
}

async function fetchPaxsenix(title, artist, durationSec, album) {
  const ct = cleanSongTitle(title);
  const ca = cleanArtistName(artist);
  const queries = [ca ? `${ct} ${ca}` : ct, ct];
  if (album) queries.push(`${ct} ${ca} ${album}`.trim());

  let scored = [];
  for (const q of queries) {
    const raw = await searchAppleMusic(q);
    if (raw.length) {
      scored = scoreAppleResults(raw, title, artist, durationSec);
      if (scored.length) break;
    }
  }
  if (!scored.length) return "";

  let best = "";
  let bestQ = 0;

  for (const item of scored) {
    const r = await fetchWithTimeout(
      `https://lyrics.paxsenix.org/apple-music/lyrics?id=${encodeURIComponent(item.id)}`,
      { headers: { "User-Agent": APP_UA } }
    );
    if (!r.ok) continue;
    const data = await r.json();

    let lrc = "";
    if (data.ttmlContent && data.ttmlContent.trim()) {
      lrc = parseTTMLToLRC(data.ttmlContent);
    }
    if (!lrc && data.elrcMultiPerson && data.elrcMultiPerson.trim()) lrc = data.elrcMultiPerson;
    if (!lrc && data.elrc && data.elrc.trim()) lrc = data.elrc;
    if (!lrc && data.plain && data.plain.trim()) lrc = data.plain;
    if (!lrc && Array.isArray(data.content) && data.content.length) {
      if (data.type !== "Syllable") {
        lrc = data.content
          .map((line) => (line.text || []).map((w) => w.text).join(" "))
          .filter((s) => s.trim())
          .join("\n");
      } else {
        lrc = data.content
          .map((line) => {
            const lineText = (line.text || []).map((w) => w.text).join(" ");
            if (!lineText.trim()) return "";
            const tag = formatMsBracket(line.timestamp || 0);
            const agent = line.background ? "{bg}" : line.oppositeTurn ? "{agent:v2}" : "{agent:v1}";
            const words = (line.text || [])
              .map((w) => `${w.text}:${(w.timestamp || 0) / 1000}:${(w.endtime || 0) / 1000}`)
              .join("|");
            return words ? `${tag}${agent}${lineText}\n<${words}>` : `${tag}${agent}${lineText}`;
          })
          .filter(Boolean)
          .join("\n");
      }
    }

    const q = getQuality(lrc);
    if (q > bestQ) {
      bestQ = q;
      best = lrc;
    }
    if (bestQ === 3) break;
  }

  return best;
}

/* ==================== 5. YOULYPLUS (LYRICSPLUS) ==================== */

async function fetchYouLyPlus(title, artist, durationSec, album, isrc) {
  const attempts = YOULY_SERVERS.map(async (base) => {
    const u = new URL(`${base}/v2/lyrics/get`);
    u.searchParams.set("title", title);
    if (artist) u.searchParams.set("artist", artist);
    if (durationSec > 0) u.searchParams.set("duration", String(durationSec));
    if (album) u.searchParams.set("album", album);
    if (isrc) u.searchParams.set("isrc", isrc);

    const r = await fetchWithTimeout(u.toString(), {}, 5000);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();

    const synced = data.syncedLyrics && data.syncedLyrics.trim();
    if (synced) return synced;

    if (Array.isArray(data.lyrics) && data.lyrics.length) {
      return data.lyrics
        .map((item) => {
          const lineTime = item.time || 0;
          const isBg = (item.syllabus || []).some((s) => s.isBackground === true);
          const prefix = formatMsBracket(lineTime, true) + (isBg ? "{bg}" : "");
          if (Array.isArray(item.syllabus) && item.syllabus.length) {
            return (
              prefix +
              item.syllabus
                .map((syl) => `${formatMsAngle(syl.time || 0)}${syl.text || ""}`)
                .join("")
                .trimEnd()
            );
          }
          return prefix + (item.text || "");
        })
        .join("\n");
    }

    const plain = data.plainLyrics && data.plainLyrics.trim();
    if (plain) return plain;
    throw new Error("Empty lyrics");
  });

  return Promise.any(attempts);
}

/* ==================== 6. LRCLIB ==================== */

async function fetchLrcLib(title, artist, durationSec, album) {
  const headers = { "User-Agent": APP_UA };

  if (artist && durationSec > 0) {
    const getUrl = new URL("https://lrclib.net/api/get");
    getUrl.searchParams.set("track_name", title);
    getUrl.searchParams.set("artist_name", artist);
    getUrl.searchParams.set("duration", String(durationSec));
    if (album) getUrl.searchParams.set("album_name", album);

    const r = await fetchWithTimeout(getUrl.toString(), { headers }, 5000);
    if (r.ok) {
      const d = await r.json();
      if (d.syncedLyrics && d.syncedLyrics.trim()) return d.syncedLyrics;
      if (d.plainLyrics && d.plainLyrics.trim()) return d.plainLyrics;
    }
  }

  const searchUrl = new URL("https://lrclib.net/api/search");
  searchUrl.searchParams.set("q", artist ? `${title} ${artist}` : title);
  const sr = await fetchWithTimeout(searchUrl.toString(), { headers }, 5000);
  if (!sr.ok) return "";
  const list = await sr.json();
  if (!Array.isArray(list) || !list.length) return "";

  const syncedMatch = list.find((x) => x.syncedLyrics && x.syncedLyrics.trim());
  if (syncedMatch) return syncedMatch.syncedLyrics;
  const plainMatch = list.find((x) => x.plainLyrics && x.plainLyrics.trim());
  return plainMatch ? plainMatch.plainLyrics : "";
}

/* ==================== 7. KUGOU ==================== */

async function fetchKugou(title, artist, durationSec) {
  const keyword = artist ? `${artist} - ${title}` : title;
  const searchUrl =
    `https://lyrics.kugou.com/search?ver=1&man=yes&client=pc` +
    `&keyword=${encodeURIComponent(keyword)}` +
    `&duration=${durationSec > 0 ? durationSec * 1000 : ""}&hash=`;

  const sr = await fetchWithTimeout(searchUrl, {}, 5000);
  if (!sr.ok) return "";
  const sData = await sr.json();
  const candidates = sData?.candidates;
  if (!Array.isArray(candidates) || !candidates.length) return "";

  const top = candidates[0];
  const dlUrl =
    `https://lyrics.kugou.com/download?ver=1&client=pc` +
    `&id=${encodeURIComponent(top.id)}` +
    `&accesskey=${encodeURIComponent(top.accesskey)}&fmt=lrc&charset=utf8`;

  const dr = await fetchWithTimeout(dlUrl, {}, 5000);
  if (!dr.ok) return "";
  const dData = await dr.json();
  if (!dData?.content) return "";

  return Buffer.from(dData.content, "base64").toString("utf8");
}

/* ==================== TTML PARSER & FORMATTERS ==================== */

function formatMsBracket(ms, threeDigits = false) {
  const m = String(Math.floor(ms / 60000)).padStart(2, "0");
  const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, "0");
  if (threeDigits) {
    const frac = String(Math.floor(ms % 1000)).padStart(3, "0");
    return `[${m}:${s}.${frac}]`;
  }
  const cs = String(Math.floor((ms % 1000) / 10)).padStart(2, "0");
  return `[${m}:${s}.${cs}]`;
}

function formatMsAngle(ms) {
  const m = String(Math.floor(ms / 60000)).padStart(2, "0");
  const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, "0");
  const frac = String(Math.floor(ms % 1000)).padStart(3, "0");
  return `<${m}:${s}.${frac}>`;
}

function parseTtmlTimeSec(raw) {
  if (!raw) return null;
  const t = raw.trim();
  if (t.endsWith("s")) {
    const v = parseFloat(t.slice(0, -1));
    return Number.isFinite(v) ? v : null;
  }
  const parts = t.split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

function unescapeXml(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function getAttr(tag, name) {
  const re = new RegExp(`(?:^|\\s)(?:ttm:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const m = tag.match(re);
  return m ? (m[1] ?? m[2] ?? "") : null;
}

function parseTTMLToLRC(ttml) {
  const tokens = ttml.match(/<[^>]+>|[^<]+/g) || [];
  const lines = [];
  let p = null;
  const spanStack = [];

  for (const tok of tokens) {
    if (tok.startsWith("<?") || tok.startsWith("<!--")) continue;

    if (tok.startsWith("</")) {
      const tag = tok.slice(2, -1).trim().toLowerCase();
      if (tag === "span" && p && spanStack.length) {
        const sp = spanStack.pop();
        if (sp.role === "x-translation" || sp.role === "x-roman") continue;

        if (sp.role === "x-bg") {
          const bgText = sp.text.trim();
          if (bgText) {
            lines.push({
              startTimeMs: Math.round((sp.beginSec ?? p.startTimeMs / 1000) * 1000),
              text: bgText,
              words: sp.words,
              agent: p.agent,
              isBackground: true,
            });
          }
        } else {
          const target = spanStack.length ? spanStack[spanStack.length - 1] : p;
          if (sp.beginSec != null && sp.endSec != null && sp.text.trim()) {
            target.words.push({
              text: sp.text.trim(),
              startTimeSec: sp.beginSec,
              endTimeSec: sp.endSec,
            });
          }
          target.text += sp.text;
        }
      } else if (tag === "p" && p) {
        const text = p.text.trim();
        if (text) {
          lines.push({
            startTimeMs: p.startTimeMs,
            text,
            words: p.words,
            agent: p.agent,
            isBackground: p.isBackground,
          });
        }
        p = null;
        spanStack.length = 0;
      }
    } else if (tok.startsWith("<")) {
      const selfClosing = tok.endsWith("/>");
      const nameMatch = tok.match(/^<\s*([a-zA-Z0-9:_-]+)/);
      if (!nameMatch) continue;
      const tag = nameMatch[1].toLowerCase();
      if (selfClosing) continue;

      if (tag === "p") {
        const beginSec = parseTtmlTimeSec(getAttr(tok, "begin")) ?? 0;
        p = {
          startTimeMs: Math.round(beginSec * 1000),
          agent: getAttr(tok, "agent"),
          isBackground: getAttr(tok, "role") === "x-bg",
          text: "",
          words: [],
        };
      } else if (tag === "span" && p) {
        spanStack.push({
          role: getAttr(tok, "role"),
          beginSec: parseTtmlTimeSec(getAttr(tok, "begin")),
          endSec: parseTtmlTimeSec(getAttr(tok, "end")),
          text: "",
          words: [],
        });
      }
    } else if (p) {
      const inIgnored = spanStack.some((s) => s.role === "x-translation" || s.role === "x-roman");
      if (inIgnored) continue;
      const txt = unescapeXml(tok);
      if (spanStack.length) spanStack[spanStack.length - 1].text += txt;
      else p.text += txt;
    }
  }

  lines.sort((a, b) => a.startTimeMs - b.startTimeMs);
  return lines
    .map((line) => {
      const marker =
        (line.isBackground ? "{bg}" : "") +
        (line.agent ? `{agent:${line.agent}}` : "");
      const header = `${formatMsBracket(line.startTimeMs)}${marker}${line.text}`;
      if (!line.words.length) return header;
      const wordsStr = line.words
        .map((w) => `${w.text}:${w.startTimeSec}:${w.endTimeSec}`)
        .join("|");
      return `${header}\n<${wordsStr}>`;
    })
    .join("\n");
}