const APPLE_MUSIC_API = "https://amp-api.music.apple.com/v1/catalog/us";
const YOULY_SERVERS = [
  "https://lyricsplus.prjktla.my.id",
  "https://lyricsplus.atomix.one",
  "https://lyricsplus.binimum.org",
  "https://lyricsplus.prjktla.workers.dev",
  "https://lyricsplus-seven.vercel.app",
  "https://lyrics-plus-backend.vercel.app",
];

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

  const cleanTitle = param("title").trim();
  const cleanArtist = param("artist").trim();
  const cleanAlbum = param("album").trim();
  const durationSec = Math.max(0, parseInt(param("duration", "0"), 10) || 0);
  const provider = param("provider", "all").trim();

  if (!cleanTitle) {
    return sendJson(res, 400, { error: "Missing 'title' query parameter" });
  }

  const tasks = [];
  const want = (name) => provider === "all" || provider === name;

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
        fetchYouLyPlus(cleanTitle, cleanArtist, durationSec, cleanAlbum)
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
    query: { title: cleanTitle, artist: cleanArtist, duration: durationSec },
    results: results.sort((a, b) => (b.quality || 0) - (a.quality || 0)),
  });
};

async function wrapProvider(name, fn) {
  try {
    const lrc = await fn();
    if (!lrc || !lrc.trim()) {
      return { provider: name, found: false, quality: 0, lrc: "" };
    }
    return {
      provider: name,
      found: true,
      quality: getQuality(lrc),
      lrc: lrc.trim(),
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

/* ==================== 1. PAXSENIX ==================== */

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
  let out = title.trim();
  for (const p of patterns) out = out.replace(p, "");
  return out.trim();
}

function cleanArtistName(artist) {
  const seps = [" & ", " and ", ", ", " x ", " X ", " feat. ", " feat ", " ft. ", " ft ", " featuring ", " with "];
  let out = artist.trim();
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
      `&types=songs&limit=15&l=en-US&platform=web&format[resources]=map&include[songs]=artists&extend=artistUrl`;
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
  const songs = (body && body.results && body.results.songs && body.results.songs.data) || [];
  const map = (body && body.resources && body.resources.songs) || {};
  return songs
    .map((s) => {
      const attr = map[s.id] && map[s.id].attributes;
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
        const diff = Math.abs(r.duration - durationMs);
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
    .slice(0, 5);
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
      { headers: { "User-Agent": "NimbleTune-Web/1.0" } }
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

/* ==================== 2. YOULYPLUS (LYRICSPLUS) ==================== */

async function fetchYouLyPlus(title, artist, durationSec, album) {
  const attempts = YOULY_SERVERS.map(async (base) => {
    const u = new URL(`${base}/v2/lyrics/get`);
    u.searchParams.set("title", title);
    if (artist) u.searchParams.set("artist", artist);
    if (durationSec > 0) u.searchParams.set("duration", String(durationSec));
    if (album) u.searchParams.set("album", album);

    const r = await fetchWithTimeout(u.toString(), {}, 5500);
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

/* ==================== 3. LRCLIB ==================== */

async function fetchLrcLib(title, artist, durationSec, album) {
  const headers = { "User-Agent": "NimbleTuneLRCWeb/1.0 (https://vercel.app)" };

  if (artist && durationSec > 0) {
    const getUrl = new URL("https://lrclib.net/api/get");
    getUrl.searchParams.set("track_name", title);
    getUrl.searchParams.set("artist_name", artist);
    getUrl.searchParams.set("duration", String(durationSec));
    if (album) getUrl.searchParams.set("album_name", album);

    const r = await fetchWithTimeout(getUrl.toString(), { headers }, 5500);
    if (r.ok) {
      const d = await r.json();
      if (d.syncedLyrics && d.syncedLyrics.trim()) return d.syncedLyrics;
      if (d.plainLyrics && d.plainLyrics.trim()) return d.plainLyrics;
    }
  }

  const searchUrl = new URL("https://lrclib.net/api/search");
  searchUrl.searchParams.set("q", artist ? `${title} ${artist}` : title);
  const sr = await fetchWithTimeout(searchUrl.toString(), { headers }, 5500);
  if (!sr.ok) return "";
  const list = await sr.json();
  if (!Array.isArray(list) || !list.length) return "";

  const syncedMatch = list.find((x) => x.syncedLyrics && x.syncedLyrics.trim());
  if (syncedMatch) return syncedMatch.syncedLyrics;
  const plainMatch = list.find((x) => x.plainLyrics && x.plainLyrics.trim());
  return plainMatch ? plainMatch.plainLyrics : "";
}

/* ==================== 4. KUGOU ==================== */

async function fetchKugou(title, artist, durationSec) {
  const keyword = artist ? `${artist} - ${title}` : title;
  const searchUrl =
    `https://lyrics.kugou.com/search?ver=1&man=yes&client=pc` +
    `&keyword=${encodeURIComponent(keyword)}` +
    `&duration=${durationSec > 0 ? durationSec * 1000 : ""}&hash=`;

  const sr = await fetchWithTimeout(searchUrl, {}, 5500);
  if (!sr.ok) return "";
  const sData = await sr.json();
  const candidates = sData && sData.candidates;
  if (!Array.isArray(candidates) || !candidates.length) return "";

  const top = candidates[0];
  const dlUrl =
    `https://lyrics.kugou.com/download?ver=1&client=pc` +
    `&id=${encodeURIComponent(top.id)}` +
    `&accesskey=${encodeURIComponent(top.accesskey)}&fmt=lrc&charset=utf8`;

  const dr = await fetchWithTimeout(dlUrl, {}, 5500);
  if (!dr.ok) return "";
  const dData = await dr.json();
  if (!dData || !dData.content) return "";

  return Buffer.from(dData.content, "base64").toString("utf8");
}

/* ==================== HELPERS & TTML PARSER ==================== */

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