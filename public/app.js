// Los Primos Music: motor web
// Áudio nativo (<audio>) como principal, YouTube IFrame como reserva.
'use strict';

// =====================================================================
// Utilidades
// =====================================================================
const $ = (id) => document.getElementById(id);
const FALLBACK_ART = '/assets/icon-512.webp';
const ICON_PLAY = '<path d="M8 5v14l11-7z"/>';
const ICON_PAUSE = '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>';
const EQ = '<span class="eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>';
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function formatTime(seconds) {
  if (isNaN(seconds) || !isFinite(seconds) || seconds < 0) return '0:00';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

// Capas do YouTube Music em 544px (também corrige itens salvos antes da mudança no servidor)
function hiRes(url) {
  if (!url) return FALLBACK_ART;
  if (url.includes('googleusercontent.com') || url.includes('ggpht.com')) {
    return url.replace(/=w\d+-h\d+[^/]*$/, '=w544-h544-l90-rj');
  }
  return url;
}

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// "Matheus & Kauan" é uma dupla (um artista); vários artistas vêm separados por vírgula
function primaryArtist(artists) {
  return (artists || '').split(/,|\s+(?:feat\.?|ft\.)\s+/i)[0].trim();
}

// =====================================================================
// Armazenamento local
// =====================================================================
const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* cota cheia ou modo privado */ }
  }
};
const KEYS = { favs: 'lp.favorites', history: 'lp.history', searches: 'lp.searches', session: 'lp.session' };
const slim = (s) => ({ id: s.id, title: s.title, artists: s.artists, album: s.album || 'Single', thumbnail: s.thumbnail || null });

// =====================================================================
// Estado
// =====================================================================
let queue = [];
let currentIndex = -1;
let currentSong = null;
let isShuffle = false;
let isRepeat = false;
let favorites = store.get(KEYS.favs, []);
let recentPlays = store.get(KEYS.history, []);
let recentSearches = store.get(KEYS.searches, []);
let needsLoad = false;     // faixa restaurada/compartilhada ainda não carregada no motor
let resumeAt = 0;
let lyricsData = [];
let lastLyricIdx = -1;
let progressTimer = null;
let isSeeking = false;
let lastSessionSave = 0;
let previousView = 'tabHome';
let artistSongs = [];
let topSongs = [];
const renderedLists = new Map();

// =====================================================================
// DOM
// =====================================================================
const tabs = document.querySelectorAll('.tab');
const views = document.querySelectorAll('.view');
const stage = $('stage');

const homeSongList = $('homeSongList');
const searchResultsList = $('searchResultsList');
const artistSongList = $('artistSongList');
const queueList = $('queueList');
const favList = $('favList');
const recentList = $('recentList');
const recentCarousel = $('recentCarousel');
const recentShelf = $('recentShelf');
const queueCount = $('queueCount');
const favCount = $('favCount');
const queueHint = $('queueHint');

const searchForm = $('searchForm');
const searchInput = $('searchInput');
const clearSearchBtn = $('clearSearchBtn');
const recentSearchesBox = $('recentSearches');
const recentSearchesList = $('recentSearchesList');

const miniPlayer = $('miniPlayer');
const miniProgressLine = $('miniProgressLine');
const miniThumb = $('miniThumb');
const miniTitle = $('miniTitle');
const miniArtist = $('miniArtist');
const miniPlayBtn = $('miniPlayBtn');
const miniOpenBtn = $('miniOpenBtn');

const fullPlayer = $('fullPlayer');
const closeFullPlayerBtn = $('closeFullPlayerBtn');
const toggleLyricsBtn = $('toggleLyricsBtn');
const lyricsContainer = $('lyricsContainer');
const fullCover = $('fullCover');
const fullTitle = $('fullTitle');
const fullArtist = $('fullArtist');
const fullFavBtn = $('fullFavBtn');
const fullPlayBtn = $('fullPlayBtn');
const shuffleBtn = $('shuffleBtn');
const repeatBtn = $('repeatBtn');
const progressSlider = $('progressSlider');
const currentTimeLabel = $('currentTimeLabel');
const totalTimeLabel = $('totalTimeLabel');

const sheetBackdrop = $('sheetBackdrop');
const trackMenu = $('trackMenu');
const shortcutsDialog = $('shortcutsDialog');
const toastsEl = $('toasts');
const audioEl = $('audioEl');

// =====================================================================
// Motor de áudio
// =====================================================================
// Ordem de tentativa: redirect (CDN direto) → proxy (servidor repassa) → yt (IFrame).
// O modo que funcionou fica guardado na sessão para não repetir falhas.
const MODES = ['redirect', 'proxy', 'yt'];
let playbackMode = sessionStorage.getItem('lp.mode') || 'redirect';
let activeKind = null;   // 'audio' | 'yt'
let loadToken = 0;
let wantPlaying = false;
let pendingSeek = 0;
let ytPlayer = null;
let ytReady = false;
let ytPending = null;

function setPlaybackMode(mode) {
  playbackMode = mode;
  try { sessionStorage.setItem('lp.mode', mode); } catch { /* ignore */ }
}

const engine = {
  load(song, startAt = 0, autoplay = true) {
    const token = ++loadToken;
    wantPlaying = autoplay;
    stopEngines();
    if (playbackMode === 'yt') loadYt(song, startAt, autoplay, token);
    else loadAudio(song, playbackMode, startAt, autoplay, token);
  },
  play() {
    wantPlaying = true;
    if (activeKind === 'audio') audioEl.play().catch(onPlayRejected);
    else if (activeKind === 'yt' && ytReady) ytPlayer.playVideo();
  },
  pause() {
    wantPlaying = false;
    if (activeKind === 'audio') audioEl.pause();
    else if (activeKind === 'yt' && ytReady) ytPlayer.pauseVideo();
  },
  isPlaying() {
    if (activeKind === 'audio') return !audioEl.paused && !audioEl.ended;
    if (activeKind === 'yt' && ytReady && window.YT) return ytPlayer.getPlayerState() === YT.PlayerState.PLAYING;
    return false;
  },
  time() {
    if (activeKind === 'audio') return audioEl.currentTime || 0;
    if (activeKind === 'yt' && ytReady) return ytPlayer.getCurrentTime() || 0;
    return 0;
  },
  duration() {
    if (activeKind === 'audio') return isFinite(audioEl.duration) ? audioEl.duration : 0;
    if (activeKind === 'yt' && ytReady) return ytPlayer.getDuration() || 0;
    return 0;
  },
  seek(t) {
    t = Math.max(0, t);
    if (activeKind === 'audio') {
      if (audioEl.readyState >= 1) audioEl.currentTime = t; else pendingSeek = t;
    } else if (activeKind === 'yt' && ytReady) {
      ytPlayer.seekTo(t, true);
    }
  }
};

function stopEngines() {
  if (audioEl.getAttribute('src')) {
    audioEl.pause();
    audioEl.removeAttribute('src');
    audioEl.load();
  }
  if (ytReady && ytPlayer.stopVideo) ytPlayer.stopVideo();
  stopProgressTracking();
}

function loadAudio(song, mode, startAt, autoplay, token) {
  activeKind = 'audio';
  audioEl.dataset.mode = mode;
  audioEl.dataset.token = token;
  audioEl.preload = 'auto';
  pendingSeek = startAt;
  audioEl.src = `/api/play/${encodeURIComponent(song.id)}${mode === 'proxy' ? '?mode=proxy' : ''}`;
  if (autoplay) audioEl.play().catch(onPlayRejected);
}

function onPlayRejected(err) {
  // NotAllowedError = autoplay bloqueado; erros de mídia chegam pelo evento 'error'
  if (err && err.name === 'NotAllowedError') { wantPlaying = false; setPlayingState(false); }
}

audioEl.addEventListener('loadedmetadata', () => {
  if (pendingSeek > 0) { audioEl.currentTime = pendingSeek; pendingSeek = 0; }
});
audioEl.addEventListener('playing', () => { setBuffering(false); setPlayingState(true); startProgressTracking(); });
audioEl.addEventListener('pause', () => { if (activeKind === 'audio') { setPlayingState(false); stopProgressTracking(); saveSession(true); } });
audioEl.addEventListener('waiting', () => setBuffering(true));
audioEl.addEventListener('ended', () => { if (activeKind === 'audio') handleEnded(); });
audioEl.addEventListener('error', () => {
  if (activeKind !== 'audio' || !audioEl.getAttribute('src')) return;
  if (Number(audioEl.dataset.token) !== loadToken || !currentSong) return;
  if (!navigator.onLine) {
    setPlayingState(false);
    toast('Sem internet. Toque em tocar quando a conexão voltar.');
    return;
  }
  const resumeFrom = pendingSeek || audioEl.currentTime || 0;
  const next = MODES[MODES.indexOf(audioEl.dataset.mode) + 1] || 'yt';
  setPlaybackMode(next);
  const token = loadToken;
  if (next === 'yt') {
    audioEl.removeAttribute('src');
    audioEl.load();
    loadYt(currentSong, resumeFrom, wantPlaying, token);
  } else {
    loadAudio(currentSong, next, resumeFrom, wantPlaying, token);
  }
});

// ---------- YouTube (reserva) ----------
// A API do IFrame carrega com async: ela pode ficar pronta antes deste
// script e chamar o callback cedo demais. Cobrimos as duas ordens.
function initYtPlayer() {
  if (ytPlayer || !window.YT || !YT.Player) return;
  ytPlayer = new YT.Player('ytPlayer', {
    height: '200',
    width: '200',
    playerVars: { autoplay: 0, controls: 0, disablekb: 1, playsinline: 1, origin: window.location.origin },
    events: {
      onReady: () => {
        ytReady = true;
        if (ytPending && ytPending.token === loadToken) {
          const p = ytPending; ytPending = null;
          loadYt(p.song, p.startAt, p.autoplay, p.token);
        }
      },
      onStateChange: (e) => {
        if (activeKind !== 'yt') return;
        if (e.data === YT.PlayerState.PLAYING) { setBuffering(false); setPlayingState(true); startProgressTracking(); }
        else if (e.data === YT.PlayerState.PAUSED) { setPlayingState(false); stopProgressTracking(); saveSession(true); }
        else if (e.data === YT.PlayerState.BUFFERING) setBuffering(true);
        else if (e.data === YT.PlayerState.ENDED) handleEnded();
      },
      onError: () => {
        if (activeKind !== 'yt') return;
        toast('Esta música não está disponível. Indo para a próxima.');
        setTimeout(() => playNext(), 1200);
      }
    }
  });
}
window.onYouTubeIframeAPIReady = initYtPlayer;
if (window.YT && YT.Player) initYtPlayer();

function loadYt(song, startAt, autoplay, token) {
  activeKind = 'yt';
  if (!ytReady) {
    ytPending = { song, startAt, autoplay, token };
    setTimeout(() => {
      if (ytPending && ytPending.token === token && loadToken === token) {
        ytPending = null;
        setPlayingState(false);
        toast('Não foi possível tocar esta música agora. Tente de novo em instantes.');
      }
    }, 9000);
    return;
  }
  const args = { videoId: song.id, startSeconds: Math.floor(startAt) || 0 };
  if (autoplay) ytPlayer.loadVideoById(args); else ytPlayer.cueVideoById(args);
}

function handleEnded() {
  setPlayingState(false);
  stopProgressTracking();
  if (isRepeat) { engine.seek(0); engine.play(); }
  else playNext();
}

// =====================================================================
// Inicialização
// =====================================================================
document.addEventListener('DOMContentLoaded', () => {
  setupNavigation();
  setupEvents();
  setupSearch();
  setupLibrary();
  setupQueueDrag();
  setupLongPress();
  setupMiniSwipe();
  setupKeyboard();
  setupConnectivity();
  setupServiceWorker();
  setupMoment();
  setupShelves();
  setupChartToggle();

  updateFavCount();
  renderRecentShelf();
  renderFavShelf();
  renderRecentSearches();
  loadHomeHighlights();

  if (!openSharedSong()) restoreSession();
});

// =====================================================================
// Navegação
// =====================================================================
function setupNavigation() {
  tabs.forEach((tab) => tab.addEventListener('click', () => switchTab(tab.dataset.tab)));
}

function activeViewId() {
  const v = document.querySelector('.view.is-active');
  return v ? v.id : 'tabHome';
}

function switchTab(viewId) {
  const isNavTab = [...tabs].some((t) => t.dataset.tab === viewId);
  if (isNavTab) {
    tabs.forEach((t) => {
      const on = t.dataset.tab === viewId;
      t.classList.toggle('is-active', on);
      if (on) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
    });
  }
  views.forEach((v) => {
    const on = v.id === viewId;
    v.classList.toggle('is-active', on);
    v.hidden = !on;
  });
  stage.scrollTop = 0;
  if (viewId === 'tabSearch') renderRecentSearches();
}

// =====================================================================
// Eventos gerais (delegação)
// =====================================================================
let suppressNextClick = false;

function setupEvents() {
  // Depois de um toque longo ou deslize, o clique que vem em seguida é descartado
  document.addEventListener('click', (e) => {
    if (suppressNextClick) { suppressNextClick = false; e.preventDefault(); e.stopPropagation(); }
  }, true);

  document.addEventListener('click', (e) => {
    const more = e.target.closest('.track-more');
    if (more) return openTrackMenu(more.dataset.list, Number(more.dataset.index), more);

    const item = e.target.closest('[data-list][data-index]');
    if (item && !e.target.closest('.drag-handle')) return playFromList(item.dataset.list, Number(item.dataset.index));

    const searchBtn = e.target.closest('[data-search]');
    if (searchBtn) {
      return quickSearch(searchBtn.dataset.search);
    }

    const gotoLib = e.target.closest('[data-goto-library]');
    if (gotoLib) { switchTab('tabLibrary'); return selectSegment(gotoLib.dataset.gotoLibrary); }

    const retry = e.target.closest('[data-retry]');
    if (retry) return retry.dataset.retry === 'home' ? loadHomeHighlights() : performSearch(searchInput.value, { force: true });

    const recent = e.target.closest('[data-recent-query]');
    if (recent) {
      searchInput.value = recent.dataset.recentQuery;
      clearSearchBtn.hidden = false;
      return performSearch(searchInput.value, { record: true });
    }

    const removeRecent = e.target.closest('[data-remove-recent]');
    if (removeRecent) {
      recentSearches = recentSearches.filter((q) => q !== removeRecent.dataset.removeRecent);
      store.set(KEYS.searches, recentSearches);
      return renderRecentSearches();
    }
  });

  document.addEventListener('contextmenu', (e) => {
    const item = e.target.closest('[data-list][data-index]');
    if (!item) return;
    e.preventDefault();
    openTrackMenu(item.dataset.list, Number(item.dataset.index), item);
  });

  $('playTopBtn').addEventListener('click', async () => {
    if (!topSongs.length) await loadHomeHighlights();
    if (topSongs.length) selectSongFromList(topSongs, 0);
  });

  // Mini player
  miniPlayBtn.addEventListener('click', togglePlay);
  $('miniNextBtn').addEventListener('click', playNext);
  $('miniPrevBtn').addEventListener('click', playPrev);
  miniOpenBtn.addEventListener('click', () => openPlayer());

  // Player completo
  closeFullPlayerBtn.addEventListener('click', () => closePlayer());
  fullPlayBtn.addEventListener('click', togglePlay);
  $('fullPrevBtn').addEventListener('click', playPrev);
  $('fullNextBtn').addEventListener('click', playNext);
  fullFavBtn.addEventListener('click', () => currentSong && toggleFavorite(currentSong));
  $('fullMoreBtn').addEventListener('click', (e) => currentSong && openTrackMenuFor(currentSong, 'player', -1, e.currentTarget));
  fullArtist.addEventListener('click', () => {
    if (!currentSong) return;
    closePlayer(true);
    openArtist(primaryArtist(currentSong.artists));
  });

  shuffleBtn.addEventListener('click', () => {
    isShuffle = !isShuffle;
    shuffleBtn.setAttribute('aria-pressed', String(isShuffle));
    saveSession(true);
  });
  repeatBtn.addEventListener('click', () => {
    isRepeat = !isRepeat;
    repeatBtn.setAttribute('aria-pressed', String(isRepeat));
    saveSession(true);
  });

  progressSlider.addEventListener('input', () => {
    isSeeking = true;
    paintSlider();
    currentTimeLabel.textContent = formatTime(Number(progressSlider.value));
  });
  progressSlider.addEventListener('change', () => {
    const t = Number(progressSlider.value);
    if (needsLoad) resumeAt = t; else engine.seek(t);
    isSeeking = false;
    saveSession(true);
  });

  toggleLyricsBtn.addEventListener('click', () => setLyricsVisible(!fullPlayer.classList.contains('show-lyrics')));

  // Fechar player arrastando para baixo
  let startY = null;
  fullPlayer.addEventListener('touchstart', (e) => {
    startY = e.target.closest('.player-lyrics, .scrub') ? null : e.touches[0].clientY;
  }, { passive: true });
  fullPlayer.addEventListener('touchend', (e) => {
    if (startY !== null && e.changedTouches[0].clientY - startY > 110) closePlayer();
    startY = null;
  });

  // Artista
  $('artistBackBtn').addEventListener('click', () => switchTab(previousView));
  $('artistPlayBtn').addEventListener('click', () => artistSongs.length && selectSongFromList(artistSongs, 0));

  // Diálogos
  sheetBackdrop.addEventListener('click', closeSheet);
  $('shortcutsCloseBtn').addEventListener('click', closeSheet);

  window.addEventListener('pagehide', () => saveSession(true));
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveSession(true); });
}

// =====================================================================
// Avisos (toasts)
// =====================================================================
function toast(message, { action, onAction, duration = 3400, sticky = false } = {}) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<span>${escapeHtml(message)}</span>`;
  const remove = () => {
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), reduceMotion() ? 0 : 220);
  };
  if (action) {
    el.classList.add('has-action');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action;
    btn.addEventListener('click', () => { if (onAction) onAction(); remove(); });
    el.appendChild(btn);
  }
  // aviso simples substitui o anterior; avisos com ação (ex.: nova versão) permanecem
  if (!action) toastsEl.querySelectorAll('.toast:not(.has-action)').forEach((t) => t.remove());
  toastsEl.appendChild(el);
  if (!sticky) setTimeout(remove, duration);
  return remove;
}

// =====================================================================
// Carregamento da home e das prateleiras
// =====================================================================
async function fetchSongs(query, signal) {
  const res = await fetch('/api/search?q=' + encodeURIComponent(query), { signal });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

function skeletonRows(container, n = 6) {
  container.classList.add('skeleton');
  container.innerHTML = Array.from({ length: n }, () => `
    <li><div class="track-row"><div class="track"><span class="track-thumb"></span>
      <span class="track-info"><span class="track-title">.</span><span class="track-artist">.</span></span>
      <span></span></div></div></li>`).join('');
}

function skeletonCards(container, n = 5) {
  container.classList.add('skeleton');
  container.innerHTML = Array.from({ length: n }, () =>
    '<li><div class="card"><span class="card-art"></span><span class="card-title">.</span><span class="card-artist">.</span></div></li>').join('');
}

function errorRow(container, message, retryKey) {
  container.classList.remove('skeleton');
  container.innerHTML = `
    <li class="empty">
      <p class="empty-title">Sem conexão com o catálogo</p>
      <p>${escapeHtml(message)}</p>
      <button class="btn-retry" type="button" data-retry="${retryKey}">Tentar de novo</button>
    </li>`;
}

async function loadHomeHighlights() {
  skeletonRows(homeSongList, 8);
  try {
    topSongs = (await fetchSongs('Top Brasil 2026')).slice(0, 10);
    renderTrackList(homeSongList, topSongs, { emptyText: 'O ranking não carregou agora. Tente de novo em instantes.' });
    renderPodium();
    $('chartToggle').hidden = topSongs.length <= 5;
  } catch {
    errorRow(homeSongList, 'Verifique sua internet e tente de novo.', 'home');
  }
}

// ---------- Saudação e prateleira do momento ----------
function getMoment(date = new Date()) {
  const h = date.getHours();
  const d = date.getDay(); // 0 = domingo
  const greeting = h >= 5 && h < 12 ? 'Bom dia' : h >= 12 && h < 18 ? 'Boa tarde' : 'Boa noite';
  const weekend = (d === 5 && h >= 18) || d === 6 || (d === 0 && h < 18);
  if (weekend) return { greeting, title: 'Churrasco de fim de semana', query: 'Churrasco pagode sertanejo' };
  if (h >= 5 && h < 12) return { greeting, title: 'Para começar o dia', query: 'Acústico brasileiro' };
  if (h >= 12 && h < 18) return { greeting, title: 'Para a sua tarde', query: 'Pop brasileiro 2026' };
  if (h >= 18) return { greeting, title: 'Sofrência para a noite', query: 'Sofrência 2026' };
  return { greeting, title: 'Para a madrugada', query: 'MPB madrugada' };
}

function setupMoment() {
  const m = getMoment();
  $('greeting').textContent = m.greeting;
  $('shelfMoment').textContent = m.title;
  $('momentShelf').dataset.shelfQuery = m.query;
  $('momentMore').dataset.search = m.query;
}

// ---------- Top Brasil: pódio no banner e lista compacta ----------
function renderPodium() {
  const [first, second, third] = topSongs;
  if (!first) return;
  const lead = $('topLead');
  lead.textContent = '';
  lead.append('No topo agora: ');
  const strong = document.createElement('strong');
  strong.textContent = first.title;
  lead.append(strong, `, de ${first.artists}.`);
  const set = (sel, song, big) => {
    const img = document.querySelector(sel);
    if (img && song) img.src = big ? hiRes(song.thumbnail) : (song.thumbnail || FALLBACK_ART);
  };
  set('.podium-1', first, true);
  set('.podium-2', second);
  set('.podium-3', third);
  $('podium').classList.add('is-ready');
}

function setupChartToggle() {
  const btn = $('chartToggle');
  btn.addEventListener('click', () => {
    const open = homeSongList.classList.toggle('is-expanded');
    btn.setAttribute('aria-expanded', String(open));
    btn.textContent = open ? 'Mostrar só o top 5' : 'Ver as 10 mais tocadas';
    if (!open) homeSongList.closest('.top-chart').scrollIntoView({ block: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' });
  });
}

function setupShelves() {
  const shelves = document.querySelectorAll('[data-shelf-query]');
  const load = async (shelf) => {
    const list = shelf.querySelector('.carousel');
    skeletonCards(list);
    try {
      const songs = (await fetchSongs(shelf.dataset.shelfQuery)).slice(0, 12);
      if (!songs.length) { shelf.hidden = true; return; }
      renderCarousel(list, songs);
    } catch {
      shelf.hidden = true;
    }
  };
  if (!('IntersectionObserver' in window)) { shelves.forEach(load); return; }
  const io = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      io.unobserve(entry.target);
      load(entry.target);
    });
  }, { root: stage, rootMargin: '300px 0px' });
  shelves.forEach((s) => io.observe(s));
}

// =====================================================================
// Renderização de listas
// =====================================================================
function getList(listId) {
  switch (listId) {
    case 'queueList': return queue;
    case 'favList':
    case 'favCarousel': return favorites;
    case 'recentList':
    case 'recentCarousel': return recentPlays;
    default: return renderedLists.get(listId) || [];
  }
}

function isFavorite(id) { return favorites.some((s) => s.id === id); }

function trackHTML(song, idx, listId, { draggable = false } = {}) {
  const isCurrent = !!currentSong && currentSong.id === song.id && (listId !== 'queueList' || idx === currentIndex);
  const title = escapeHtml(song.title);
  const artists = escapeHtml(song.artists);
  return `
    <li data-row="${idx}">
      <div class="track-row">
        ${draggable ? `<button class="drag-handle" type="button" aria-hidden="true" tabindex="-1">
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M4 8h16v2H4zm0 6h16v2H4z"/></svg></button>` : ''}
        <button class="track${isCurrent ? ' is-current' : ''}" type="button" data-list="${listId}" data-index="${idx}" data-id="${escapeHtml(song.id)}"
          aria-label="Tocar ${title}, de ${artists}">
          <img class="track-thumb" src="${escapeHtml(song.thumbnail || FALLBACK_ART)}" alt="" loading="lazy" width="52" height="52">
          <span class="track-info">
            <span class="track-title">${title}</span>
            <span class="track-artist">${isFavorite(song.id) ? '<span class="fav-dot" aria-hidden="true">♥</span>' : ''}${artists}</span>
          </span>
          <span class="track-state">${isCurrent ? EQ : ''}</span>
        </button>
        <button class="track-more" type="button" data-list="${listId}" data-index="${idx}" aria-label="Mais opções para ${title}" aria-haspopup="dialog">
          <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>
        </button>
      </div>
    </li>`;
}

function emptyHTML(title, text) {
  return `<li class="empty"><p class="empty-title">${escapeHtml(title)}</p><p>${escapeHtml(text)}</p></li>`;
}

function renderTrackList(container, songs, { emptyTitle = 'Nada encontrado', emptyText = 'Confira a grafia ou tente outro nome.', draggable = false } = {}) {
  container.classList.remove('skeleton');
  const id = container.id;
  if (!['queueList', 'favList', 'recentList'].includes(id)) renderedLists.set(id, songs || []);
  if (!songs || !songs.length) { container.innerHTML = emptyHTML(emptyTitle, emptyText); return; }
  container.innerHTML = songs.map((s, i) => trackHTML(s, i, id, { draggable })).join('');
}

function renderCarousel(container, songs) {
  container.classList.remove('skeleton');
  const id = container.id;
  if (id !== 'recentCarousel' && id !== 'favCarousel') renderedLists.set(id, songs);
  container.innerHTML = songs.map((s, i) => {
    const isCurrent = !!currentSong && currentSong.id === s.id;
    return `
      <li>
        <button class="card${isCurrent ? ' is-current' : ''}" type="button" data-list="${id}" data-index="${i}" data-id="${escapeHtml(s.id)}"
          aria-label="Tocar ${escapeHtml(s.title)}, de ${escapeHtml(s.artists)}">
          <img class="card-art" src="${escapeHtml(hiRes(s.thumbnail))}" alt="" loading="lazy" width="148" height="148">
          <span class="card-title">${escapeHtml(s.title)}</span>
          <span class="card-artist">${escapeHtml(s.artists)}</span>
        </button>
      </li>`;
  }).join('');
}

function markCurrentInLists() {
  document.querySelectorAll('.track[data-id], .card[data-id]').forEach((el) => {
    let on = !!currentSong && el.dataset.id === currentSong.id;
    if (on && el.dataset.list === 'queueList') on = Number(el.dataset.index) === currentIndex;
    el.classList.toggle('is-current', on);
    const state = el.querySelector('.track-state');
    if (state) state.innerHTML = on ? EQ : '';
  });
}

// =====================================================================
// Busca
// =====================================================================
let searchController = null;
let lastSearchQuery = '';

function setupSearch() {
  const live = debounce((q) => { if (searchInput.value === q) performSearch(q); }, 400);

  searchInput.addEventListener('input', () => {
    const q = searchInput.value;
    clearSearchBtn.hidden = !q;
    if (q.trim().length >= 2) live(q);
    else if (!q.trim()) showSearchIdle();
  });
  searchInput.addEventListener('focus', () => { if (!searchInput.value.trim()) renderRecentSearches(); });

  searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    searchInput.blur();
    performSearch(searchInput.value, { record: true, force: true });
  });
  clearSearchBtn.addEventListener('click', () => {
    searchInput.value = '';
    clearSearchBtn.hidden = true;
    showSearchIdle();
    searchInput.focus();
  });
  $('clearRecentSearchesBtn').addEventListener('click', () => {
    recentSearches = [];
    store.set(KEYS.searches, recentSearches);
    renderRecentSearches();
  });
}

function showSearchIdle() {
  if (searchController) searchController.abort();
  lastSearchQuery = '';
  renderedLists.delete('searchResultsList');
  searchResultsList.classList.remove('skeleton');
  searchResultsList.innerHTML = emptyHTML('O que vai tocar?', 'Digite o nome de uma música ou artista.');
  renderRecentSearches();
}

function rememberSearch(query) {
  const q = query.trim();
  if (!q) return;
  recentSearches = [q, ...recentSearches.filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 8);
  store.set(KEYS.searches, recentSearches);
}

function renderRecentSearches() {
  const show = !searchInput.value.trim() && recentSearches.length > 0;
  recentSearchesBox.hidden = !show;
  if (!show) return;
  recentSearchesList.innerHTML = recentSearches.map((q) => `
    <li class="recent-item">
      <button class="recent-query" type="button" data-recent-query="${escapeHtml(q)}">
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>
        <span>${escapeHtml(q)}</span>
      </button>
      <button class="recent-remove" type="button" data-remove-recent="${escapeHtml(q)}" aria-label="Remover ${escapeHtml(q)} das buscas recentes">
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M6 6l12 12M18 6L6 18"/></svg>
      </button>
    </li>`).join('');
}

async function quickSearch(query) {
  switchTab('tabSearch');
  searchInput.value = query;
  clearSearchBtn.hidden = false;
  return performSearch(query);
}

async function performSearch(query, { record = false, force = false } = {}) {
  const q = (query || '').trim();
  if (!q) return null;
  if (record) rememberSearch(q);
  recentSearchesBox.hidden = true;
  if (!force && q === lastSearchQuery && renderedLists.has('searchResultsList')) return renderedLists.get('searchResultsList');
  lastSearchQuery = q;

  if (searchController) searchController.abort();
  searchController = new AbortController();
  skeletonRows(searchResultsList, 6);
  try {
    const songs = await fetchSongs(q, searchController.signal);
    renderTrackList(searchResultsList, songs, { emptyText: `Nenhum resultado para “${q}”. Confira a grafia ou tente outro nome.` });
    return songs;
  } catch (err) {
    if (err.name === 'AbortError') return null;
    errorRow(searchResultsList, navigator.onLine ? 'A busca falhou. Tente de novo.' : 'Você está sem internet.', 'search');
    return null;
  }
}

// =====================================================================
// Artista
// =====================================================================
async function openArtist(name) {
  if (!name) return;
  if (activeViewId() !== 'tabArtist') previousView = activeViewId();
  switchTab('tabArtist');
  $('artistHeading').textContent = name;
  $('artistPhoto').src = '/assets/icon-256.webp';
  artistSongs = [];
  skeletonRows(artistSongList, 8);
  try {
    const all = await fetchSongs(name);
    const needle = name.toLowerCase();
    const own = all.filter((s) => (s.artists || '').toLowerCase().includes(needle));
    artistSongs = own.length ? own : all; // só cai na busca ampla se nada bater com o nome
    if (artistSongs[0]) $('artistPhoto').src = hiRes(artistSongs[0].thumbnail);
    renderTrackList(artistSongList, artistSongs, { emptyTitle: 'Nenhuma música', emptyText: `Não encontramos músicas de ${name}.` });
  } catch {
    errorRow(artistSongList, 'Não foi possível carregar o artista. Tente de novo.', 'search');
  }
}

// =====================================================================
// Biblioteca: fila, favoritas, recentes
// =====================================================================
function setupLibrary() {
  document.querySelectorAll('.segment').forEach((seg) => {
    seg.addEventListener('click', () => selectSegment(seg.dataset.segment));
    seg.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const segs = [...document.querySelectorAll('.segment')];
      const i = segs.indexOf(seg) + (e.key === 'ArrowRight' ? 1 : -1);
      const target = segs[(i + segs.length) % segs.length];
      selectSegment(target.dataset.segment);
      target.focus();
    });
  });
  updateQueueUI();
  renderFavorites();
  renderRecentPlays();
}

function selectSegment(name) {
  const map = { queue: 'panelQueue', fav: 'panelFav', recent: 'panelRecent' };
  document.querySelectorAll('.segment').forEach((seg) => {
    const on = seg.dataset.segment === name;
    seg.classList.toggle('is-active', on);
    seg.setAttribute('aria-selected', String(on));
    seg.tabIndex = on ? 0 : -1;
  });
  Object.entries(map).forEach(([key, id]) => { $(id).hidden = key !== name; });
}

function updateQueueUI() {
  queueCount.textContent = queue.length;
  queueHint.hidden = queue.length < 2;
  renderTrackList(queueList, queue, {
    emptyTitle: 'Sua fila está vazia',
    emptyText: 'Escolha uma música no início ou na busca para começar.',
    draggable: true
  });
}

function renderFavorites() {
  renderTrackList(favList, favorites, {
    emptyTitle: 'Nenhuma favorita ainda',
    emptyText: 'Toque no coração do player ou use o menu de uma música para guardar aqui.'
  });
}

function renderRecentPlays() {
  renderTrackList(recentList, recentPlays, {
    emptyTitle: 'Nada tocado ainda',
    emptyText: 'As músicas que você ouvir aparecem aqui.'
  });
}

function renderFavShelf() {
  $('favShelf').hidden = favorites.length === 0;
  if (favorites.length) renderCarousel($('favCarousel'), favorites.slice(0, 12));
}

function renderRecentShelf() {
  recentShelf.hidden = recentPlays.length === 0;
  if (recentPlays.length) renderCarousel(recentCarousel, recentPlays.slice(0, 12));
}

function updateFavCount() { favCount.textContent = favorites.length; }

function toggleFavorite(song) {
  const was = isFavorite(song.id);
  favorites = was ? favorites.filter((s) => s.id !== song.id) : [slim(song), ...favorites];
  store.set(KEYS.favs, favorites);
  updateFavCount();
  renderFavorites();
  renderFavShelf();
  refreshFavState();
  ['homeSongList', 'searchResultsList', 'artistSongList'].forEach((id) => {
    const list = renderedLists.get(id);
    if (list && list.length) renderTrackList($(id), list);
  });
  updateQueueUI();
  renderRecentPlays();
  toast(was ? 'Removida das favoritas.' : 'Adicionada às favoritas.');
}

function refreshFavState() {
  const on = !!currentSong && isFavorite(currentSong.id);
  fullFavBtn.setAttribute('aria-pressed', String(on));
  fullFavBtn.setAttribute('aria-label', on ? 'Remover das favoritas' : 'Adicionar às favoritas');
}

function addToRecentPlays(song) {
  recentPlays = [slim(song), ...recentPlays.filter((s) => s.id !== song.id)].slice(0, 50);
  store.set(KEYS.history, recentPlays);
  renderRecentPlays();
  renderRecentShelf();
}

// ---------- Edição da fila ----------
function playNextInQueue(song) {
  if (!queue.length || currentIndex < 0) return selectSongFromList([song], 0);
  queue.splice(currentIndex + 1, 0, slim(song));
  updateQueueUI();
  saveSession(true);
  toast('Toca em seguida.');
}

function addToQueue(song) {
  if (!queue.length) {
    queue = [slim(song)];
    currentIndex = 0;
    currentSong = queue[0];
    needsLoad = true;
    resumeAt = 0;
    updateUIForSong(currentSong);
  } else {
    queue.push(slim(song));
  }
  updateQueueUI();
  saveSession(true);
  toast('Adicionada ao fim da fila.');
}

function removeFromQueue(idx) {
  if (idx === currentIndex) return;
  queue.splice(idx, 1);
  if (idx < currentIndex) currentIndex--;
  updateQueueUI();
  saveSession(true);
  toast('Removida da fila.');
}

function moveInQueue(from, to) {
  if (to < 0 || to >= queue.length || from === to) return;
  const current = queue[currentIndex];
  const [item] = queue.splice(from, 1);
  queue.splice(to, 0, item);
  currentIndex = queue.indexOf(current);
  updateQueueUI();
  saveSession(true);
}

// Arrastar para reordenar (alça)
function setupQueueDrag() {
  let drag = null;

  queueList.addEventListener('pointerdown', (e) => {
    const handle = e.target.closest('.drag-handle');
    if (!handle) return;
    e.preventDefault();
    const li = handle.closest('li');
    drag = { li, from: Number(li.dataset.row), pointerId: e.pointerId };
    li.classList.add('is-dragging');
    handle.setPointerCapture(e.pointerId);
  });

  queueList.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const rows = [...queueList.children].filter((li) => li !== drag.li);
    const before = rows.find((li) => {
      const r = li.getBoundingClientRect();
      return e.clientY < r.top + r.height / 2;
    });
    if (before) { if (drag.li.nextElementSibling !== before) queueList.insertBefore(drag.li, before); }
    else if (queueList.lastElementChild !== drag.li) queueList.appendChild(drag.li);

    // rolagem automática perto das bordas
    const sr = stage.getBoundingClientRect();
    if (e.clientY < sr.top + 60) stage.scrollTop -= 12;
    else if (e.clientY > sr.bottom - 60) stage.scrollTop += 12;
  });

  const end = (e) => {
    if (!drag || e.pointerId !== drag.pointerId) return;
    const to = [...queueList.children].indexOf(drag.li);
    drag.li.classList.remove('is-dragging');
    const from = drag.from;
    drag = null;
    if (to !== from) moveInQueue(from, to); else updateQueueUI();
  };
  queueList.addEventListener('pointerup', end);
  queueList.addEventListener('pointercancel', end);
}

// Toque longo abre o menu da faixa
function setupLongPress() {
  let timer = null;
  let origin = null;
  const cancel = () => { clearTimeout(timer); timer = null; };

  document.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    const item = e.target.closest('[data-list][data-index]');
    if (!item || e.target.closest('.track-more, .drag-handle')) return;
    origin = { x: e.clientX, y: e.clientY };
    cancel();
    timer = setTimeout(() => {
      timer = null;
      suppressNextClick = true;
      setTimeout(() => { suppressNextClick = false; }, 800);
      if (navigator.vibrate) navigator.vibrate(10);
      openTrackMenu(item.dataset.list, Number(item.dataset.index), item);
    }, 520);
  });
  document.addEventListener('pointermove', (e) => {
    if (timer && origin && Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 10) cancel();
  });
  document.addEventListener('pointerup', cancel);
  document.addEventListener('pointercancel', cancel);
  document.addEventListener('scroll', cancel, true);
}

// =====================================================================
// Menu da faixa e diálogos
// =====================================================================
let sheetReturnFocus = null;
let openSheetEl = null;

const HEART = 'M12 20.5l-1.3-1.2C5.6 14.7 2.5 11.9 2.5 8.4 2.5 5.6 4.7 3.5 7.4 3.5c1.6 0 3.2.8 4.6 2.1 1.4-1.3 3-2.1 4.6-2.1 2.7 0 4.9 2.1 4.9 4.9 0 3.5-3.1 6.3-8.2 10.9z';

function openTrackMenu(listId, idx, origin) {
  const song = getList(listId)[idx];
  if (song) openTrackMenuFor(song, listId, idx, origin);
}

function openTrackMenuFor(song, listId, idx, origin) {
  const inQueue = listId === 'queueList';
  const isPlayer = listId === 'player';
  const fav = isFavorite(song.id);
  const actions = [];
  if (!isPlayer && !(inQueue && idx === currentIndex)) actions.push(['next', 'Tocar em seguida', '<path d="M3 6h12v2H3zm0 4h12v2H3zm0 4h8v2H3zm13 0v-4l5 3-5 3z"/>']);
  if (!inQueue && !isPlayer) actions.push(['queue', 'Adicionar ao fim da fila', '<path d="M3 6h12v2H3zm0 4h12v2H3zm0 4h8v2H3zm14-1v-3h2v3h3v2h-3v3h-2v-3h-3v-2z"/>']);
  actions.push(['fav', fav ? 'Remover das favoritas' : 'Adicionar às favoritas',
    fav ? `<path d="${HEART}"/>` : `<path fill="none" stroke="currentColor" stroke-width="2" d="${HEART}"/>`]);
  actions.push(['artist', `Ver ${primaryArtist(song.artists) || 'artista'}`, '<path d="M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zm0 2c-3.3 0-8 1.7-8 5v1h16v-1c0-3.3-4.7-5-8-5z"/>']);
  actions.push(['share', 'Compartilhar', '<path d="M18 16a3 3 0 0 0-2.4 1.2l-6.7-3.4a3 3 0 0 0 0-1.6l6.7-3.4A3 3 0 1 0 15 7c0 .3 0 .5.1.8L8.4 11.2a3 3 0 1 0 0 3.6l6.7 3.4A3 3 0 1 0 18 16z"/>']);
  if (inQueue) {
    if (idx > 0) actions.push(['up', 'Mover para cima', '<path d="M12 5l-7 7h4v7h6v-7h4z"/>']);
    if (idx < queue.length - 1) actions.push(['down', 'Mover para baixo', '<path d="M12 19l7-7h-4V5H9v7H5z"/>']);
    if (idx !== currentIndex) actions.push(['remove', 'Remover da fila', '<path d="M6 7h12l-1 13H7zm3-3h6l1 2H8z"/>']);
  }

  $('trackMenuThumb').src = song.thumbnail || FALLBACK_ART;
  $('trackMenuTitle').textContent = song.title;
  $('trackMenuArtist').textContent = song.artists;
  const list = $('trackMenuActions');
  list.innerHTML = actions.map(([key, label, icon]) => `
    <li><button class="sheet-action" type="button" data-action="${key}">
      <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="currentColor">${icon}</svg>${escapeHtml(label)}
    </button></li>`).join('');

  list.onclick = (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    closeSheet();
    switch (btn.dataset.action) {
      case 'next': return playNextInQueue(song);
      case 'queue': return addToQueue(song);
      case 'fav': return toggleFavorite(song);
      case 'artist': closePlayer(true); return openArtist(primaryArtist(song.artists));
      case 'share': return shareSong(song);
      case 'up': return moveInQueue(idx, idx - 1);
      case 'down': return moveInQueue(idx, idx + 1);
      case 'remove': return removeFromQueue(idx);
    }
  };
  openSheet(trackMenu, origin);
}

function openSheet(el, origin) {
  if (openSheetEl) closeSheet();
  sheetReturnFocus = origin || document.activeElement;
  openSheetEl = el;
  sheetBackdrop.hidden = false;
  el.hidden = false;
  syncOverlayState(true);
  requestAnimationFrame(() => {
    sheetBackdrop.classList.add('is-open');
    el.classList.add('is-open');
    const first = el.querySelector('button');
    if (first) first.focus({ preventScroll: true });
  });
}

function closeSheet() {
  if (!openSheetEl) return;
  const el = openSheetEl;
  openSheetEl = null;
  el.classList.remove('is-open');
  sheetBackdrop.classList.remove('is-open');
  setTimeout(() => { el.hidden = true; if (!openSheetEl) sheetBackdrop.hidden = true; syncOverlayState(); }, reduceMotion() ? 0 : 220);
  if (sheetReturnFocus && document.contains(sheetReturnFocus)) sheetReturnFocus.focus({ preventScroll: true });
}

// Com player ou menu aberto, os avisos sobem para o topo para não cobrir os controles
function syncOverlayState(force) {
  document.body.classList.toggle('has-overlay', !!force || !fullPlayer.hidden || !!openSheetEl);
}

function trapFocus(container, e) {
  const focusables = [...container.querySelectorAll('button, [href], input, [tabindex]:not([tabindex="-1"])')]
    .filter((el) => !el.disabled && el.offsetParent !== null && el.tabIndex !== -1);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

// =====================================================================
// Compartilhar e links /?v=ID
// =====================================================================
async function shareSong(song) {
  const url = `${location.origin}/?v=${encodeURIComponent(song.id)}`;
  if (navigator.share) {
    try { await navigator.share({ title: song.title, text: `${song.title}, de ${song.artists}`, url }); return; }
    catch (err) { if (err.name === 'AbortError') return; }
  }
  try {
    await navigator.clipboard.writeText(url);
    toast('Link copiado.');
  } catch {
    toast(url, { duration: 8000 });
  }
}

function openSharedSong() {
  const id = new URLSearchParams(location.search).get('v');
  if (!id) return false;
  window.history.replaceState(null, '', location.pathname);

  fetch('/api/song/' + encodeURIComponent(id))
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
    .then((song) => {
      queue = [slim(song)];
      currentIndex = 0;
      currentSong = queue[0];
      needsLoad = true;
      resumeAt = 0;
      updateUIForSong(currentSong);
      updateQueueUI();
      setupMediaSession(currentSong);
      loadLyrics(currentSong);
      openPlayer();
      toast('Toque em tocar para ouvir a música compartilhada.');
    })
    .catch(() => { toast('Não encontramos a música deste link.'); restoreSession(); });
  return true;
}

// =====================================================================
// Sessão: retomar de onde parou
// =====================================================================
let savedDuration = 0;

function saveSession(force = false) {
  const now = Date.now();
  if (!force && now - lastSessionSave < 5000) return;
  lastSessionSave = now;
  if (!queue.length || currentIndex < 0) { store.set(KEYS.session, null); return; }
  const dur = needsLoad ? savedDuration : Math.floor(engine.duration() || 0);
  store.set(KEYS.session, {
    queue: queue.slice(0, 200).map(slim),
    index: currentIndex,
    time: Math.floor((needsLoad ? resumeAt : engine.time()) || 0),
    duration: dur,
    shuffle: isShuffle,
    repeat: isRepeat
  });
}

function restoreSession() {
  const s = store.get(KEYS.session, null);
  if (!s || !Array.isArray(s.queue) || !s.queue.length || !s.queue[s.index]) return;
  queue = s.queue;
  currentIndex = s.index;
  currentSong = queue[currentIndex];
  isShuffle = !!s.shuffle;
  isRepeat = !!s.repeat;
  shuffleBtn.setAttribute('aria-pressed', String(isShuffle));
  repeatBtn.setAttribute('aria-pressed', String(isRepeat));
  needsLoad = true;
  resumeAt = s.time || 0;
  savedDuration = s.duration || 0;

  updateUIForSong(currentSong);
  updateQueueUI();
  setupMediaSession(currentSong);
  loadLyrics(currentSong);

  if (savedDuration) {
    progressSlider.max = savedDuration;
    progressSlider.value = resumeAt;
    paintSlider();
    currentTimeLabel.textContent = formatTime(resumeAt);
    totalTimeLabel.textContent = formatTime(savedDuration);
    miniProgressLine.style.width = (resumeAt / savedDuration) * 100 + '%';
  }
}

// =====================================================================
// Reprodução
// =====================================================================
function playFromList(listId, idx) {
  if (listId === 'queueList') return selectQueueIndex(idx);
  if (listId === 'searchResultsList' && lastSearchQuery) rememberSearch(lastSearchQuery);
  selectSongFromList(getList(listId), idx);
}

function selectSongFromList(songs, index) {
  if (!songs || !songs[index]) return;
  queue = songs.map(slim);
  currentIndex = index;
  updateQueueUI();
  playCurrentSong();
}

function selectQueueIndex(index) {
  currentIndex = index;
  playCurrentSong();
  updateQueueUI();
}

function playCurrentSong() {
  const song = queue[currentIndex];
  if (!song) return;
  currentSong = song;
  needsLoad = false;
  resumeAt = 0;
  updateUIForSong(song);
  engine.load(song, 0, true);
  setupMediaSession(song);
  loadLyrics(song);
  addToRecentPlays(song);
  saveSession(true);
}

function updateUIForSong(song) {
  miniPlayer.hidden = false;
  miniThumb.src = song.thumbnail || FALLBACK_ART;
  miniTitle.textContent = song.title;
  miniArtist.textContent = song.artists;
  miniProgressLine.style.width = '0%';

  fullCover.src = hiRes(song.thumbnail);
  fullTitle.textContent = song.title;
  fullArtist.textContent = song.artists;
  fullArtist.setAttribute('aria-label', `Ver artista ${primaryArtist(song.artists)}`);
  progressSlider.value = 0;
  paintSlider();
  currentTimeLabel.textContent = '0:00';
  totalTimeLabel.textContent = '0:00';

  refreshFavState();
  markCurrentInLists();
  applyTint(song.thumbnail);
  document.title = `${song.title} | Los Primos`;
}

function togglePlay() {
  if (!currentSong) return;
  if (needsLoad) {
    needsLoad = false;
    engine.load(currentSong, resumeAt, true);
    addToRecentPlays(currentSong);
    return;
  }
  if (engine.isPlaying()) engine.pause(); else engine.play();
}

function playNext() {
  if (!queue.length) return;
  if (isShuffle && queue.length > 1) {
    let next;
    do { next = Math.floor(Math.random() * queue.length); } while (next === currentIndex);
    currentIndex = next;
  } else {
    currentIndex = (currentIndex + 1) % queue.length;
  }
  playCurrentSong();
  updateQueueUI();
}

function playPrev() {
  if (!needsLoad && engine.time() > 3) { engine.seek(0); return; }
  if (currentIndex > 0) {
    currentIndex--;
    playCurrentSong();
    updateQueueUI();
  } else if (!needsLoad) {
    engine.seek(0);
  }
}

function setPlayingState(playing) {
  document.body.classList.toggle('is-playing', playing);
  const label = playing ? 'Pausar' : 'Tocar';
  [miniPlayBtn, fullPlayBtn].forEach((btn) => {
    btn.querySelector('svg').innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
    btn.setAttribute('aria-label', label);
  });
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
}

function setBuffering(on) {
  document.body.classList.toggle('is-buffering', on);
}

function paintSlider() {
  const max = Number(progressSlider.max) || 100;
  progressSlider.style.setProperty('--pct', (Number(progressSlider.value) / max) * 100 + '%');
}

function startProgressTracking() {
  stopProgressTracking();
  const tick = () => {
    const cur = engine.time();
    const dur = engine.duration();
    if (!dur) return;
    if (!isSeeking) {
      progressSlider.max = Math.floor(dur);
      progressSlider.value = cur;
      paintSlider();
      currentTimeLabel.textContent = formatTime(cur);
    }
    totalTimeLabel.textContent = formatTime(dur);
    miniProgressLine.style.width = (cur / dur) * 100 + '%';
    syncLyrics(cur * 1000);
    saveSession();
    if ('mediaSession' in navigator && navigator.mediaSession.setPositionState) {
      try { navigator.mediaSession.setPositionState({ duration: dur, position: Math.min(cur, dur), playbackRate: 1 }); } catch { /* ignore */ }
    }
  };
  tick();
  progressTimer = setInterval(tick, 500);
}

function stopProgressTracking() {
  if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
}

// =====================================================================
// Player completo
// =====================================================================
let lastFocusBeforePlayer = null;

function openPlayer({ lyrics } = {}) {
  if (!currentSong) return;
  if (lyrics !== undefined) setLyricsVisible(lyrics);
  if (!fullPlayer.hidden) return;
  lastFocusBeforePlayer = document.activeElement;
  fullPlayer.hidden = false;
  syncOverlayState(true);
  requestAnimationFrame(() => {
    fullPlayer.classList.add('is-open');
    closeFullPlayerBtn.focus({ preventScroll: true });
  });
}

function closePlayer(silent = false) {
  if (fullPlayer.hidden) return;
  fullPlayer.classList.remove('is-open');
  const done = () => {
    fullPlayer.hidden = true;
    syncOverlayState();
    if (!silent && lastFocusBeforePlayer && document.contains(lastFocusBeforePlayer)) lastFocusBeforePlayer.focus({ preventScroll: true });
  };
  if (reduceMotion()) done(); else setTimeout(done, 430);
}

function setLyricsVisible(on) {
  fullPlayer.classList.toggle('show-lyrics', on);
  toggleLyricsBtn.setAttribute('aria-pressed', String(on));
  toggleLyricsBtn.setAttribute('aria-label', on ? 'Mostrar capa' : 'Mostrar letra');
  if (on) requestAnimationFrame(() => scrollLyricIntoView(lastLyricIdx, false));
}

// Cor do player puxada da capa
const tintCanvas = document.createElement('canvas');
tintCanvas.width = tintCanvas.height = 24;
let tintToken = 0;

function applyTint(url) {
  const token = ++tintToken;
  fullPlayer.style.removeProperty('--tint');
  if (!url) return;
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    if (token !== tintToken) return;
    try {
      const ctx = tintCanvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, 24, 24);
      const { data } = ctx.getImageData(0, 0, 24, 24);
      let r = 0, g = 0, b = 0, wsum = 0;
      for (let i = 0; i < data.length; i += 4) {
        const max = Math.max(data[i], data[i + 1], data[i + 2]);
        const min = Math.min(data[i], data[i + 1], data[i + 2]);
        const w = (max - min) / 255 + 0.05; // privilegia pixels saturados
        r += data[i] * w; g += data[i + 1] * w; b += data[i + 2] * w; wsum += w;
      }
      const [h, s] = rgbToHsl(r / wsum, g / wsum, b / wsum);
      fullPlayer.style.setProperty('--tint', `hsla(${Math.round(h)}, ${Math.round(Math.min(s, 0.75) * 100)}%, 38%, .62)`);
    } catch { /* imagem sem CORS: mantém o vinho padrão */ }
  };
  img.src = hiRes(url);
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h * 60, s, l];
}

// =====================================================================
// Mini player: deslizar para trocar de música
// =====================================================================
function setupMiniSwipe() {
  let start = null;

  miniPlayer.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' || e.target.closest('.mini-controls')) return;
    start = { x: e.clientX, y: e.clientY, id: e.pointerId, dx: 0, locked: null };
  });
  miniPlayer.addEventListener('pointermove', (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    if (start.locked === null && Math.hypot(dx, dy) > 8) start.locked = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    if (start.locked !== 'x') return;
    start.dx = dx;
    miniPlayer.style.setProperty('--swipe', dx + 'px');
    miniPlayer.classList.add('is-swiping');
  });
  const end = (e) => {
    if (!start || e.pointerId !== start.id) return;
    const { dx, locked } = start;
    start = null;
    miniPlayer.classList.remove('is-swiping');
    miniPlayer.style.removeProperty('--swipe');
    if (locked === 'x') {
      suppressNextClick = true;
      setTimeout(() => { suppressNextClick = false; }, 60);
      if (dx < -70) playNext();
      else if (dx > 70) playPrev();
    }
  };
  miniPlayer.addEventListener('pointerup', end);
  miniPlayer.addEventListener('pointercancel', end);
}

// =====================================================================
// Teclado
// =====================================================================
function setupKeyboard() {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      if (openSheetEl) return trapFocus(openSheetEl, e);
      if (!fullPlayer.hidden) return trapFocus(fullPlayer, e);
      return;
    }
    if (e.key === 'Escape') {
      if (openSheetEl) return closeSheet();
      if (!fullPlayer.hidden) return closePlayer();
      return;
    }

    const t = e.target;
    const typing = t.matches('input, textarea, select, [contenteditable="true"]');
    if (typing || e.metaKey || e.ctrlKey || e.altKey || openSheetEl) return;
    const onControl = t.matches('button, a');
    const onTab = t.matches('[role="tab"]');

    if (e.key === ' ' && !onControl) {
      e.preventDefault();
      togglePlay();
    } else if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && !onTab) {
      e.preventDefault();
      const forward = e.key === 'ArrowRight';
      if (e.shiftKey) { if (forward) playNext(); else playPrev(); }
      else if (!needsLoad && currentSong) engine.seek(engine.time() + (forward ? 10 : -10));
    } else if (e.key === '/') {
      e.preventDefault();
      closePlayer(true);
      switchTab('tabSearch');
      searchInput.focus();
    } else if (e.key.toLowerCase() === 'f' && currentSong) {
      toggleFavorite(currentSong);
    } else if (e.key.toLowerCase() === 'l' && currentSong) {
      openPlayer({ lyrics: true });
    } else if (e.key === '?') {
      openSheet(shortcutsDialog);
    }
  });
}

// =====================================================================
// Conexão
// =====================================================================
function setupConnectivity() {
  const bar = $('offlineBar');
  const update = () => {
    const offline = !navigator.onLine;
    bar.hidden = !offline;
    document.body.classList.toggle('is-offline', offline);
  };
  window.addEventListener('online', () => {
    update();
    toast('Conexão restabelecida.');
    if (!topSongs.length) loadHomeHighlights();
  });
  window.addEventListener('offline', update);
  update();
}

// =====================================================================
// Service worker com aviso de nova versão
// =====================================================================
function setupServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  let updateRequested = false;

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (updateRequested) location.reload();
  });

  navigator.serviceWorker.register('/sw.js').then((reg) => {
    const notify = (worker) => toast('Nova versão disponível.', {
      action: 'Atualizar',
      sticky: true,
      onAction: () => { updateRequested = true; saveSession(true); worker.postMessage('SKIP_WAITING'); }
    });
    if (reg.waiting && navigator.serviceWorker.controller) notify(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) notify(worker);
      });
    });
    setInterval(() => reg.update().catch(() => {}), 60 * 60 * 1000);
  }).catch(() => {});
}

// =====================================================================
// Letras (LRCLIB)
// =====================================================================
async function loadLyrics(song) {
  lyricsData = [];
  lastLyricIdx = -1;
  lyricsContainer.innerHTML = '<p class="lyrics-note">Buscando a letra…</p>';
  try {
    const res = await fetch(`/api/lyrics?title=${encodeURIComponent(song.title)}&artist=${encodeURIComponent(song.artists)}`);
    const data = await res.json();
    if (currentSong !== song) return;

    if (data.found && data.syncedLyrics) {
      lyricsData = parseLRC(data.syncedLyrics);
      lyricsContainer.innerHTML = lyricsData
        .map((l, i) => `<p class="lyric-line" id="lyric-${i}">${escapeHtml(l.text) || '♪'}</p>`).join('');
    } else if (data.found && data.plainLyrics) {
      lyricsContainer.innerHTML = `<div class="lyrics-plain">${escapeHtml(data.plainLyrics)}</div>`;
    } else {
      lyricsContainer.innerHTML = '<p class="lyrics-note">Letra indisponível para esta música.</p>';
    }
  } catch {
    if (currentSong === song) lyricsContainer.innerHTML = '<p class="lyrics-note">Não foi possível carregar a letra agora.</p>';
  }
}

function parseLRC(lrcText) {
  const out = [];
  for (const line of lrcText.split('\n')) {
    const m = line.match(/\[(\d+):(\d+(?:\.\d+)?)\](.*)/);
    if (m) out.push({ timeMs: (parseFloat(m[1]) * 60 + parseFloat(m[2])) * 1000, text: m[3].trim() });
  }
  return out.sort((a, b) => a.timeMs - b.timeMs);
}

function syncLyrics(currentMs) {
  if (!lyricsData.length) return;
  let active = -1;
  for (let i = 0; i < lyricsData.length; i++) {
    if (lyricsData[i].timeMs <= currentMs) active = i; else break;
  }
  if (active === lastLyricIdx) return;
  lastLyricIdx = active;
  lyricsContainer.querySelectorAll('.lyric-line').forEach((el, i) => {
    el.classList.toggle('highlight', i === active);
    el.classList.toggle('is-past', i < active);
  });
  scrollLyricIntoView(active, true);
}

function scrollLyricIntoView(idx, smooth) {
  const el = idx >= 0 && document.getElementById('lyric-' + idx);
  if (!el || el.offsetParent === null) return;
  const top = el.offsetTop - lyricsContainer.clientHeight * 0.38;
  lyricsContainer.scrollTo({ top, behavior: smooth && !reduceMotion() ? 'smooth' : 'auto' });
}

// =====================================================================
// MediaSession (tela de bloqueio)
// =====================================================================
function setupMediaSession(song) {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: song.title,
    artist: song.artists,
    album: song.album || 'Los Primos Music',
    artwork: [{ src: song.thumbnail ? hiRes(song.thumbnail) : '/assets/icon-512.png', sizes: '512x512' }]
  });
  const safe = (action, handler) => { try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* não suportado */ } };
  safe('play', () => (needsLoad ? togglePlay() : engine.play()));
  safe('pause', () => engine.pause());
  safe('previoustrack', playPrev);
  safe('nexttrack', playNext);
  safe('seekto', (d) => { if (d.seekTime !== undefined) engine.seek(d.seekTime); });
  safe('seekbackward', (d) => engine.seek(engine.time() - (d.seekOffset || 10)));
  safe('seekforward', (d) => engine.seek(engine.time() + (d.seekOffset || 10)));
}
