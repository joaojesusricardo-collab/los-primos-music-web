const express = require('express');
const cors = require('cors');
const path = require('path');
const { Readable } = require('stream');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), {
  // HTML/CSS/JS sempre revalidados; o service worker cuida do offline
  setHeaders: (res, filePath) => {
    if (/\.(html|css|js|json)$/.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
  }
}));

// Constantes InnerTube
const API_URL = 'https://music.youtube.com/youtubei/v1/';
const API_KEY = process.env.YT_API_KEY || 'AIzaSyC9XL3ZjWddXya6X74dJoCTL-WEYFDNX30';
const USER_AGENT_WEB = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const USER_AGENT_VISIONOS = 'com.google.visionos.youtube/1.04(RealityDevice17,1; U; CPU visionOS 26_6_0 like Mac OS X; US)';
const UPSTREAM_TIMEOUT_MS = 10000;

// ---------- Cache em memória com TTL ----------
function createCache(ttlMs, maxEntries) {
  const store = new Map();
  return {
    get(key) {
      const hit = store.get(key);
      if (!hit) return undefined;
      if (Date.now() > hit.expires) { store.delete(key); return undefined; }
      return hit.value;
    },
    set(key, value) {
      if (store.size >= maxEntries) store.delete(store.keys().next().value);
      store.set(key, { value, expires: Date.now() + ttlMs });
    }
  };
}
const searchCache = createCache(5 * 60 * 1000, 300);
const playerCache = createCache(30 * 60 * 1000, 500); // URLs assinadas valem ~6h

class UpstreamError extends Error {
  constructor(message, status = 502) { super(message); this.status = status; }
}

// ---------- InnerTube ----------
async function innertubeSearch(query) {
  const key = query.trim().toLowerCase();
  const cached = searchCache.get(key);
  if (cached) return cached;

  const response = await fetch(`${API_URL}search?key=${API_KEY}&prettyPrint=false`, {
    method: 'POST',
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    headers: {
      'Content-Type': 'application/json',
      'Origin': 'https://music.youtube.com',
      'Referer': 'https://music.youtube.com/',
      'User-Agent': USER_AGENT_WEB,
      'X-YouTube-Client-Name': '67',
      'X-YouTube-Client-Version': '1.20261115.14.00'
    },
    body: JSON.stringify({
      context: { client: { clientName: 'WEB_REMIX', clientVersion: '1.20261115.14.00', gl: 'BR', hl: 'pt-BR' } },
      query,
      params: 'Eg-KAQwIARAAGAAgACgAMABqChAEEAMQCRAFEAo%3D'
    })
  });
  if (!response.ok) throw new UpstreamError(`Busca respondeu ${response.status}`);

  const songs = parseSearchSongs(await response.json());
  if (songs.length) searchCache.set(key, songs); // não cacheia vazio (pode ser falha transitória)
  return songs;
}

async function innertubePlayer(videoId) {
  const cached = playerCache.get(videoId);
  if (cached) return cached;

  const response = await fetch(`${API_URL}player?key=${API_KEY}&prettyPrint=false`, {
    method: 'POST',
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    headers: {
      'Content-Type': 'application/json',
      'Origin': 'https://music.youtube.com',
      'Referer': 'https://music.youtube.com/',
      'User-Agent': USER_AGENT_VISIONOS,
      'X-YouTube-Client-Name': '101',
      'X-YouTube-Client-Version': '1.04'
    },
    body: JSON.stringify({
      context: { client: { clientName: 'VISIONOS', clientVersion: '1.04', osVersion: '26.6.0.23O770', gl: 'BR', hl: 'pt-BR' } },
      videoId
    })
  });
  if (!response.ok) throw new UpstreamError(`Player respondeu ${response.status}`);

  const data = await response.json();
  const details = data?.videoDetails || {};
  const formats = (data?.streamingData?.adaptiveFormats || [])
    .filter((f) => f.mimeType?.startsWith('audio/') && f.url);
  if (!formats.length) {
    const ps = data?.playabilityStatus || {};
    console.warn(`[player] ${videoId} sem áudio: ${ps.status || '?'} ${ps.reason || ''}`.trim());
  }

  const result = {
    audio: pickAudio(formats),
    details: {
      id: videoId,
      title: details.title || null,
      artists: (details.author || '').replace(/ - Topic$/, '') || null,
      durationSec: details.lengthSeconds ? parseInt(details.lengthSeconds, 10) : null,
      thumbnail: hiResThumb(details.thumbnail?.thumbnails?.slice(-1)[0]?.url || null)
    }
  };
  if (result.audio || result.details.title) playerCache.set(videoId, result);
  return result;
}

// AAC/MP4 primeiro: é o formato que o Safari do iPhone toca com segurança
function pickAudio(formats) {
  if (!formats.length) return null;
  const byBitrate = (a, b) => (b.bitrate || 0) - (a.bitrate || 0);
  const mp4 = formats.filter((f) => f.mimeType.startsWith('audio/mp4')).sort(byBitrate);
  return (mp4[0] || formats.slice().sort(byBitrate)[0]);
}

// Miniaturas do YouTube Music vêm em 60/120px; pede 544px
function hiResThumb(url) {
  if (!url) return null;
  if (url.includes('googleusercontent.com') || url.includes('ggpht.com')) {
    return url.replace(/=w\d+-h\d+[^/]*$/, '=w544-h544-l90-rj');
  }
  if (url.includes('i.ytimg.com')) {
    return url.replace(/\/(default|mqdefault|hqdefault|sddefault)\.jpg.*$/, '/hqdefault.jpg');
  }
  return url;
}

function sendError(res, err, fallbackMessage) {
  const status = err.name === 'TimeoutError' ? 504 : (err.status || 500);
  console.error(fallbackMessage, err.message);
  res.status(status).json({ error: fallbackMessage });
}

// ---------- Rotas ----------
app.get('/api/search', async (req, res) => {
  const query = (req.query.q || '').toString();
  if (!query.trim()) return res.status(400).json({ error: 'Parâmetro q é obrigatório' });
  try {
    res.set('Cache-Control', 'public, max-age=120');
    res.json(await innertubeSearch(query));
  } catch (err) {
    sendError(res, err, 'Falha ao buscar músicas');
  }
});

// Metadados de uma faixa (usado por links compartilhados /?v=ID)
app.get('/api/song/:videoId', async (req, res) => {
  try {
    const { details } = await innertubePlayer(req.params.videoId);
    if (!details.title) return res.status(404).json({ error: 'Música não encontrada' });
    res.json({ ...details, album: 'Single' });
  } catch (err) {
    sendError(res, err, 'Falha ao obter a música');
  }
});

app.get('/api/stream/:videoId', async (req, res) => {
  try {
    const { audio, details } = await innertubePlayer(req.params.videoId);
    if (!audio) return res.status(404).json({ error: 'Nenhum stream de áudio disponível' });
    if (req.query.redirect === 'true') return res.redirect(audio.url);
    res.json({
      url: audio.url,
      mimeType: audio.mimeType,
      bitrate: audio.bitrate,
      durationMs: details.durationSec ? details.durationSec * 1000 : null
    });
  } catch (err) {
    sendError(res, err, 'Falha ao obter URL de áudio');
  }
});

// Áudio para o <audio> nativo.
//   padrão: redireciona para a CDN (sem custo de banda no servidor)
//   ?mode=proxy: repassa o stream com suporte a Range (quando a URL é presa ao IP do servidor)
app.get('/api/play/:videoId', async (req, res) => {
  try {
    const { audio } = await innertubePlayer(req.params.videoId);
    if (!audio) return res.status(404).send('Áudio não encontrado');

    if (req.query.mode !== 'proxy') {
      res.set('Cache-Control', 'no-store');
      return res.redirect(302, audio.url);
    }

    const controller = new AbortController();
    req.on('close', () => controller.abort());
    const upstream = await fetch(audio.url, {
      signal: controller.signal,
      headers: {
        'User-Agent': USER_AGENT_VISIONOS,
        ...(req.headers.range ? { Range: req.headers.range } : {})
      }
    });
    if (!upstream.ok && upstream.status !== 206) {
      return res.status(upstream.status).send('Falha no stream');
    }

    res.status(upstream.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = upstream.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (!upstream.headers.get('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'no-store');
    Readable.fromWeb(upstream.body).on('error', () => res.end()).pipe(res);
  } catch (err) {
    if (err.name === 'AbortError') return;
    console.error('Erro no stream:', err.message);
    if (!res.headersSent) res.status(500).send('Erro interno');
  }
});

// Letras sincronizadas (LRCLIB)
app.get('/api/lyrics', async (req, res) => {
  try {
    const { title, artist, duration } = req.query;
    if (!title || !artist) return res.status(400).json({ error: 'Título e artista são obrigatórios' });

    let url = `https://lrclib.net/api/get?track_name=${encodeURIComponent(title)}&artist_name=${encodeURIComponent(artist)}`;
    if (duration) url += `&duration=${encodeURIComponent(duration)}`;

    const response = await fetch(url, {
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      headers: { 'User-Agent': 'LosPrimosMusic-Web/1.1' }
    });
    if (!response.ok) return res.json({ found: false });

    const data = await response.json();
    res.set('Cache-Control', 'public, max-age=86400');
    res.json({ found: true, syncedLyrics: data.syncedLyrics || null, plainLyrics: data.plainLyrics || null });
  } catch {
    res.json({ found: false });
  }
});

// ---------- Parsing da busca ----------
function parseSearchSongs(json) {
  try {
    const sections = json?.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents || [];
    const songs = [];

    for (const section of sections) {
      const items = section?.musicShelfRenderer?.contents || [];
      for (const item of items) {
        const renderer = item.musicResponsiveListItemRenderer;
        if (!renderer) continue;

        const playButton = renderer?.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer;
        const videoId = playButton?.playNavigationEndpoint?.watchEndpoint?.videoId;
        if (!videoId) continue;

        const flexColumns = renderer.flexColumns || [];
        const titleRun = flexColumns[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0];
        const title = titleRun?.text || 'Música';

        const artistRuns = flexColumns[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || [];
        const artists = [];
        let album = null;

        for (const run of artistRuns) {
          const text = run.text;
          if (text === ' • ' || !text.trim()) continue;
          const browseId = run.navigationEndpoint?.browseEndpoint?.browseId;
          if (browseId?.startsWith('UC')) artists.push(text);
          else if (browseId?.startsWith('MPRE') || browseId?.startsWith('FEx')) album = text;
          else if (artists.length === 0) artists.push(text);
        }

        const thumbnails = renderer?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails || [];
        songs.push({
          id: videoId,
          title,
          artists: artists.join(', ') || 'Vários artistas',
          album: album || 'Single',
          thumbnail: hiResThumb(thumbnails[thumbnails.length - 1]?.url || null)
        });
      }
    }
    return songs;
  } catch {
    return [];
  }
}

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`🎵 Los Primos Music Web rodando em:`);
    console.log(`Local:   http://localhost:${PORT}`);
    console.log(`Na rede: http://0.0.0.0:${PORT} (acesse pelo iPhone no mesmo Wi-Fi)`);
  });
}

module.exports = app;
