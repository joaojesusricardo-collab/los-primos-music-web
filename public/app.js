// Los Primos Music: motor web (YouTube IFrame + LRCLIB)
let ytPlayer = null;
let currentSong = null;
let queue = [];
let currentIndex = -1;
let isShuffle = false;
let isRepeat = false;
let lyricsData = [];
let lastLyricIdx = -1;
let progressTimer = null;
let isSeeking = false;
let lastFocusBeforePlayer = null;

// Listas renderizadas, por id do container (evita JSON inline no HTML)
const renderedLists = new Map();

const $ = (id) => document.getElementById(id);
const FALLBACK_ART = '/assets/icon-512.webp';
const ICON_PLAY = '<path d="M8 5v14l11-7z"/>';
const ICON_PAUSE = '<path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/>';
const EQ = '<span class="eq" aria-hidden="true"><i></i><i></i><i></i><i></i></span>';

// Abas
const tabs = document.querySelectorAll('.tab');
const views = document.querySelectorAll('.view');
const stage = $('stage');

// Conteúdo
const homeSongList = $('homeSongList');
const searchResultsList = $('searchResultsList');
const queueList = $('queueList');
const queueCount = $('queueCount');
const searchForm = $('searchForm');
const searchInput = $('searchInput');
const clearSearchBtn = $('clearSearchBtn');

// Mini player
const miniPlayer = $('miniPlayer');
const miniProgressLine = $('miniProgressLine');
const miniThumb = $('miniThumb');
const miniTitle = $('miniTitle');
const miniArtist = $('miniArtist');
const miniPlayBtn = $('miniPlayBtn');
const miniNextBtn = $('miniNextBtn');
const miniPrevBtn = $('miniPrevBtn');
const miniOpenBtn = $('miniOpenBtn');

// Player completo
const fullPlayer = $('fullPlayer');
const closeFullPlayerBtn = $('closeFullPlayerBtn');
const toggleLyricsBtn = $('toggleLyricsBtn');
const lyricsContainer = $('lyricsContainer');
const fullCover = $('fullCover');
const fullTitle = $('fullTitle');
const fullArtist = $('fullArtist');
const fullPlayBtn = $('fullPlayBtn');
const fullPrevBtn = $('fullPrevBtn');
const fullNextBtn = $('fullNextBtn');
const shuffleBtn = $('shuffleBtn');
const repeatBtn = $('repeatBtn');
const progressSlider = $('progressSlider');
const currentTimeLabel = $('currentTimeLabel');
const totalTimeLabel = $('totalTimeLabel');

// ---------- YouTube IFrame API ----------
window.onYouTubeIframeAPIReady = function () {
  ytPlayer = new YT.Player('ytPlayer', {
    height: '200',
    width: '200',
    playerVars: { autoplay: 1, controls: 0, disablekb: 1, playsinline: 1, origin: window.location.origin },
    events: {
      onStateChange: (event) => {
        if (event.data === YT.PlayerState.PLAYING) {
          setPlayingState(true);
          startProgressTracking();
        } else if (event.data === YT.PlayerState.PAUSED) {
          setPlayingState(false);
          stopProgressTracking();
        } else if (event.data === YT.PlayerState.ENDED) {
          setPlayingState(false);
          stopProgressTracking();
          if (isRepeat) {
            ytPlayer.seekTo(0);
            ytPlayer.playVideo();
          } else {
            playNext();
          }
        }
      }
    }
  });
};

document.addEventListener('DOMContentLoaded', () => {
  setupNavigation();
  setupEventListeners();
  loadHomeHighlights();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
});

// ---------- Navegação ----------
function setupNavigation() {
  tabs.forEach((tab) => tab.addEventListener('click', () => switchTab(tab.dataset.tab)));
}

function switchTab(tabId) {
  tabs.forEach((t) => {
    const on = t.dataset.tab === tabId;
    t.classList.toggle('is-active', on);
    if (on) t.setAttribute('aria-current', 'page');
    else t.removeAttribute('aria-current');
  });
  views.forEach((v) => {
    const on = v.id === tabId;
    v.classList.toggle('is-active', on);
    v.hidden = !on;
  });
  stage.scrollTop = 0;
}

// ---------- Eventos ----------
function setupEventListeners() {
  // Botões que disparam busca (banner e gêneros)
  document.querySelectorAll('[data-play-query]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.genre').forEach((g) => g.classList.toggle('is-active', g === btn));
      quickSearch(btn.dataset.playQuery, btn.classList.contains('btn-gold'));
    });
  });

  // Busca
  searchInput.addEventListener('input', () => { clearSearchBtn.hidden = !searchInput.value; });
  searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    searchInput.blur(); // fecha o teclado no mobile
    performSearch(searchInput.value);
  });
  clearSearchBtn.addEventListener('click', () => {
    searchInput.value = '';
    clearSearchBtn.hidden = true;
    searchInput.focus();
  });

  // Clique em faixa (delegação)
  [homeSongList, searchResultsList, queueList].forEach((list) => {
    list.addEventListener('click', (e) => {
      const retry = e.target.closest('[data-retry]');
      if (retry) return retryLoad(retry.dataset.retry);
      const btn = e.target.closest('.track[data-index]');
      if (!btn) return;
      const idx = Number(btn.dataset.index);
      if (list === queueList) selectQueueIndex(idx);
      else selectSongFromList(renderedLists.get(list.id) || [], idx);
    });
  });

  // Mini player
  miniPlayBtn.addEventListener('click', togglePlay);
  miniNextBtn.addEventListener('click', playNext);
  miniPrevBtn.addEventListener('click', playPrev);
  miniOpenBtn.addEventListener('click', openPlayer);

  // Player completo
  closeFullPlayerBtn.addEventListener('click', closePlayer);
  fullPlayBtn.addEventListener('click', togglePlay);
  fullPrevBtn.addEventListener('click', playPrev);
  fullNextBtn.addEventListener('click', playNext);

  shuffleBtn.addEventListener('click', () => {
    isShuffle = !isShuffle;
    shuffleBtn.setAttribute('aria-pressed', String(isShuffle));
  });
  repeatBtn.addEventListener('click', () => {
    isRepeat = !isRepeat;
    repeatBtn.setAttribute('aria-pressed', String(isRepeat));
  });

  progressSlider.addEventListener('input', () => {
    isSeeking = true;
    paintSlider();
    currentTimeLabel.textContent = formatTime(Number(progressSlider.value));
  });
  progressSlider.addEventListener('change', () => {
    if (ytPlayer && ytPlayer.seekTo) ytPlayer.seekTo(Number(progressSlider.value), true);
    isSeeking = false;
  });

  toggleLyricsBtn.addEventListener('click', () => {
    const on = fullPlayer.classList.toggle('show-lyrics');
    toggleLyricsBtn.setAttribute('aria-pressed', String(on));
    toggleLyricsBtn.setAttribute('aria-label', on ? 'Mostrar capa' : 'Mostrar letra');
    if (on) scrollLyricIntoView(lastLyricIdx, false);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !fullPlayer.hidden) closePlayer();
  });

  // Gesto: arrastar para baixo no topo do player fecha (mobile)
  let startY = null;
  fullPlayer.addEventListener('touchstart', (e) => {
    startY = e.target.closest('.player-lyrics, .scrub') ? null : e.touches[0].clientY;
  }, { passive: true });
  fullPlayer.addEventListener('touchend', (e) => {
    if (startY !== null && e.changedTouches[0].clientY - startY > 110) closePlayer();
    startY = null;
  });
}

// ---------- Abrir / fechar player ----------
function openPlayer() {
  if (!currentSong) return;
  lastFocusBeforePlayer = document.activeElement;
  fullPlayer.hidden = false;
  requestAnimationFrame(() => {
    fullPlayer.classList.add('is-open');
    closeFullPlayerBtn.focus({ preventScroll: true });
  });
}

function closePlayer() {
  fullPlayer.classList.remove('is-open');
  const done = () => {
    fullPlayer.hidden = true;
    if (lastFocusBeforePlayer) lastFocusBeforePlayer.focus({ preventScroll: true });
  };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) done();
  else fullPlayer.addEventListener('transitionend', done, { once: true });
}

// ---------- Carregamento ----------
function skeleton(container, n = 6) {
  container.classList.add('skeleton');
  container.innerHTML = Array.from({ length: n }, () => `
    <li><div class="track"><span class="track-thumb"></span>
      <span class="track-info"><span class="track-title">.</span><span class="track-artist">.</span></span>
      <span></span></div></li>`).join('');
}

function errorState(container, message, retryKey) {
  container.classList.remove('skeleton');
  container.innerHTML = `
    <li class="empty">
      <p class="empty-title">Sem conexão com o catálogo</p>
      <p>${escapeHtml(message)}</p>
      <button class="btn-retry" type="button" data-retry="${retryKey}">Tentar de novo</button>
    </li>`;
}

let lastQuery = '';
function retryLoad(key) {
  if (key === 'home') loadHomeHighlights();
  else performSearch(lastQuery);
}

async function loadHomeHighlights() {
  skeleton(homeSongList, 8);
  try {
    const res = await fetch('/api/search?q=' + encodeURIComponent('Top Brasil 2026'));
    if (!res.ok) throw new Error();
    renderSongList(homeSongList, await res.json());
  } catch {
    errorState(homeSongList, 'Verifique sua internet e tente de novo.', 'home');
  }
}

async function quickSearch(query, autoplay) {
  switchTab('tabSearch');
  searchInput.value = query;
  clearSearchBtn.hidden = false;
  const songs = await performSearch(query);
  if (autoplay && songs && songs.length) selectSongFromList(songs, 0);
}

async function performSearch(query) {
  if (!query || !query.trim()) return null;
  lastQuery = query;
  skeleton(searchResultsList, 6);
  try {
    const res = await fetch('/api/search?q=' + encodeURIComponent(query));
    if (!res.ok) throw new Error();
    const songs = await res.json();
    renderSongList(searchResultsList, songs, query);
    return songs;
  } catch {
    errorState(searchResultsList, 'A busca falhou. Verifique sua internet e tente de novo.', 'search');
    return null;
  }
}

// ---------- Renderização ----------
function trackHTML(song, idx, isCurrent) {
  return `
    <li>
      <button class="track${isCurrent ? ' is-current' : ''}" type="button" data-index="${idx}" data-id="${escapeHtml(song.id)}"
        aria-label="Tocar ${escapeHtml(song.title)}, de ${escapeHtml(song.artists)}">
        <img class="track-thumb" src="${escapeHtml(song.thumbnail || FALLBACK_ART)}" alt="" loading="lazy" width="52" height="52">
        <span class="track-info">
          <span class="track-title">${escapeHtml(song.title)}</span>
          <span class="track-artist">${escapeHtml(song.artists)}</span>
        </span>
        <span class="track-state">${isCurrent ? EQ : ''}</span>
      </button>
    </li>`;
}

function renderSongList(container, songs, query) {
  container.classList.remove('skeleton');
  if (!songs || songs.length === 0) {
    renderedLists.delete(container.id);
    container.innerHTML = `
      <li class="empty">
        <p class="empty-title">Nada encontrado</p>
        <p>${query ? `Nenhum resultado para “${escapeHtml(query)}”. ` : ''}Confira a grafia ou tente outro nome.</p>
      </li>`;
    return;
  }
  renderedLists.set(container.id, songs);
  container.innerHTML = songs.map((s, i) => trackHTML(s, i, currentSong && currentSong.id === s.id)).join('');
}

function updateQueueUI() {
  queueCount.textContent = queue.length;
  if (!queue.length) {
    queueList.innerHTML = `
      <li class="empty">
        <p class="empty-title">Sua fila está vazia</p>
        <p>Escolha uma música no início ou na busca para começar.</p>
      </li>`;
    return;
  }
  queueList.innerHTML = queue.map((s, i) => trackHTML(s, i, i === currentIndex)).join('');
}

function markCurrentInLists(song) {
  document.querySelectorAll('.track[data-id]').forEach((btn) => {
    const on = btn.dataset.id === song.id;
    btn.classList.toggle('is-current', on);
    const state = btn.querySelector('.track-state');
    if (state) state.innerHTML = on ? EQ : '';
  });
}

// ---------- Reprodução ----------
function selectSongFromList(songs, index) {
  queue = songs.slice();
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
  updateUIForSong(song);

  if (ytPlayer && ytPlayer.loadVideoById) {
    ytPlayer.loadVideoById({ videoId: song.id, startSeconds: 0 });
    ytPlayer.playVideo();
  }
  setupMediaSession(song);
  loadLyrics(song);
}

function updateUIForSong(song) {
  const art = song.thumbnail || FALLBACK_ART;
  miniPlayer.hidden = false;
  miniThumb.src = art;
  miniTitle.textContent = song.title;
  miniArtist.textContent = song.artists;
  miniProgressLine.style.width = '0%';

  fullCover.src = art;
  fullTitle.textContent = song.title;
  fullArtist.textContent = song.artists;
  progressSlider.value = 0;
  paintSlider();
  currentTimeLabel.textContent = '0:00';
  totalTimeLabel.textContent = '0:00';

  markCurrentInLists(song);
}

function togglePlay() {
  if (!currentSong || !ytPlayer || !ytPlayer.getPlayerState) return;
  if (ytPlayer.getPlayerState() === YT.PlayerState.PLAYING) ytPlayer.pauseVideo();
  else ytPlayer.playVideo();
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
  if (ytPlayer && ytPlayer.getCurrentTime && ytPlayer.getCurrentTime() > 3) {
    ytPlayer.seekTo(0, true);
  } else if (currentIndex > 0) {
    currentIndex--;
    playCurrentSong();
    updateQueueUI();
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

function paintSlider() {
  const max = Number(progressSlider.max) || 100;
  const pct = (Number(progressSlider.value) / max) * 100;
  progressSlider.style.setProperty('--pct', pct + '%');
}

function startProgressTracking() {
  stopProgressTracking();
  progressTimer = setInterval(() => {
    if (!ytPlayer || !ytPlayer.getCurrentTime || !ytPlayer.getDuration) return;
    const cur = ytPlayer.getCurrentTime();
    const dur = ytPlayer.getDuration();
    if (!dur || isNaN(dur)) return;

    if (!isSeeking) {
      progressSlider.max = Math.floor(dur);
      progressSlider.value = cur;
      paintSlider();
      currentTimeLabel.textContent = formatTime(cur);
    }
    totalTimeLabel.textContent = formatTime(dur);
    miniProgressLine.style.width = (cur / dur) * 100 + '%';
    syncLyrics(cur * 1000);
  }, 400);
}

function stopProgressTracking() {
  if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
}

// ---------- Letras (LRCLIB) ----------
async function loadLyrics(song) {
  lyricsData = [];
  lastLyricIdx = -1;
  lyricsContainer.innerHTML = '<p class="lyrics-note">Buscando a letra…</p>';
  try {
    const res = await fetch(`/api/lyrics?title=${encodeURIComponent(song.title)}&artist=${encodeURIComponent(song.artists)}`);
    const data = await res.json();
    if (currentSong !== song) return; // usuário já trocou de faixa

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
    lyricsContainer.innerHTML = '<p class="lyrics-note">Não foi possível carregar a letra. Ela volta a ser buscada na próxima música.</p>';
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
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const top = el.offsetTop - lyricsContainer.clientHeight * 0.38;
  lyricsContainer.scrollTo({ top, behavior: smooth && !reduce ? 'smooth' : 'auto' });
}

// ---------- MediaSession (tela de bloqueio) ----------
function setupMediaSession(song) {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: song.title,
    artist: song.artists,
    album: song.album || 'Los Primos Music',
    artwork: [{ src: song.thumbnail || '/assets/icon-512.png', sizes: '512x512' }]
  });
  navigator.mediaSession.setActionHandler('play', () => ytPlayer && ytPlayer.playVideo && ytPlayer.playVideo());
  navigator.mediaSession.setActionHandler('pause', () => ytPlayer && ytPlayer.pauseVideo && ytPlayer.pauseVideo());
  navigator.mediaSession.setActionHandler('previoustrack', playPrev);
  navigator.mediaSession.setActionHandler('nexttrack', playNext);
}

// ---------- Utils ----------
function formatTime(seconds) {
  if (isNaN(seconds) || seconds === Infinity) return '0:00';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
