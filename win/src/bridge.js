// Injected into the Audiobookshelf page (main world) via webContents.executeJavaScript.
// Hooks directly into the player's Vue component (MediaPlayerContainer) of the ABS web client,
// so control goes the same way as the web's buttons (including progress sync to the server).
//
// It also fixes the web player's sync (same rules as ABS Player for Android):
//  - on pause it saves the position to the server right away (the web does not; up to 20 s would be lost),
//  - before resuming after a pause it reads the server position and takes it over when another
//    device moved it meanwhile (the web would resume from its old position and overwrite it),
//  - while paused it follows changes from other devices (socket → store) and takes the position over at once.
(() => {
  if (window.__absPlayer) return true;

  const coverCache = new Map();
  let inProgressCache = { at: 0, data: null };
  const watch = {
    playing: false,
    sessionId: null,
    sessionAt: 0,      // when the current session started (ms)
    syncedPos: null,   // the position we believe the server has
    pausedAt: 0,       // when we paused (ms, PC clock)
    checkedAt: 0,      // last look at the server while paused (ms)
    verify: false,     // the server could not be read before play: look before the next sync writes
    notice: null,
    noticeUntil: 0
  };

  function findPlayer() {
    const cached = window.__absPlayerVm;
    if (cached && !cached._isDestroyed) return cached;
    const root = window.$nuxt;
    if (!root) return null;
    const stack = [root];
    while (stack.length) {
      const vm = stack.pop();
      if (vm && vm.playerHandler && typeof vm.playPause === 'function' && typeof vm.jumpForward === 'function') {
        window.__absPlayerVm = vm;
        return vm;
      }
      if (vm && vm.$children) stack.push(...vm.$children);
    }
    return null;
  }

  function store() {
    return window.$nuxt && window.$nuxt.$store;
  }

  function axios() {
    return window.$nuxt && window.$nuxt.$axios;
  }

  function token() {
    try { return store().getters['user/getToken'] || null; } catch (e) { return null; }
  }

  function basePath() {
    try { return (window.$nuxt.$config && window.$nuxt.$config.routerBasePath) || ''; } catch (e) { return ''; }
  }

  function notify(text) {
    watch.notice = text;
    watch.noticeUntil = Date.now() + 6000;
  }

  // Cover downloaded with authorization and turned into a data: URL, so the popup (another origin) can always show it.
  async function coverData(relSrc) {
    if (!relSrc) return null;
    if (coverCache.has(relSrc)) return coverCache.get(relSrc);
    coverCache.set(relSrc, null); // prevents parallel downloads
    try {
      const url = new URL(relSrc, location.href).href;
      const headers = {};
      const t = token();
      if (t) headers.Authorization = 'Bearer ' + t;
      const res = await fetch(url, { headers, credentials: 'include' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const blob = await res.blob();
      if (!blob.type.startsWith('image/')) throw new Error('not an image');
      const data = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = reject;
        r.readAsDataURL(blob);
      });
      coverCache.set(relSrc, data);
      if (coverCache.size > 30) coverCache.delete(coverCache.keys().next().value);
      return data;
    } catch (e) {
      coverCache.delete(relSrc);
      return null;
    }
  }

  function coverSrc(item) {
    try { return store().getters['globals/getLibraryItemCoverSrc'](item, null, false); } catch (e) { return null; }
  }

  async function inProgress() {
    if (Date.now() - inProgressCache.at < 30000 && inProgressCache.data) return inProgressCache.data;
    try {
      const res = await axios().$get('/api/me/items-in-progress');
      const items = (res.libraryItems || []).slice(0, 8);
      const out = [];
      for (const li of items) {
        const md = (li.media && li.media.metadata) || {};
        out.push({
          id: li.id,
          episodeId: li.recentEpisode ? li.recentEpisode.id : null,
          title: li.recentEpisode ? li.recentEpisode.title : md.title,
          author: md.authorName || md.author || '',
          left: leftOf(li),
          ebook: !!(li.media && (String(li.media.ebookFormat || '').toLowerCase() === 'epub' ||
            (li.media.ebookFile && /epub/i.test(li.media.ebookFile.ebookFormat || '')))),
          cover: await coverData(coverSrc(li))
        });
      }
      inProgressCache = { at: Date.now(), data: out };
      return out;
    } catch (e) {
      return [];
    }
  }

  /** Remaining seconds of an in-progress item (from the user's progress in the store), or null. */
  function leftOf(li) {
    try {
      const p = store().getters['user/getUserMediaProgress'](li.id, li.recentEpisode ? li.recentEpisode.id : null);
      if (p && p.duration > 0) return Math.max(0, p.duration - (p.currentTime || 0));
    } catch (e) { /* no time left */ }
    return null;
  }

  function currentTime(vm) {
    const ph = vm.playerHandler;
    try { return ph && ph.player ? ph.getCurrentTime() : (vm.currentTime || 0); } catch (e) { return vm.currentTime || 0; }
  }

  // ---------- synchronizace ----------

  /** Sends the current position to the server and waits for the answer. */
  async function syncNow(vm) {
    const ph = vm && vm.playerHandler;
    if (!ph || !ph.currentSessionId) return false;
    const t = currentTime(vm);
    const listened = Math.max(0, Math.floor(ph.listeningTimeSinceSync || 0));
    try {
      await axios().$post(`/api/session/${ph.currentSessionId}/sync`, { currentTime: t, timeListened: listened }, { timeout: 9000, progress: false });
      ph.listeningTimeSinceSync = Math.max(0, (ph.listeningTimeSinceSync || 0) - listened);
      ph.lastSyncTime = t;
      watch.syncedPos = t;
      return true;
    } catch (e) {
      return false;
    }
  }

  function withTimeout(p, ms) {
    return Promise.race([p, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
  }

  /** Before resuming: take over a newer server position if another device moved it. */
  async function checkBeforeResume(vm) {
    const item = vm.streamLibraryItem;
    const ph = vm.playerHandler;
    if (!item || !ph) return;
    if (Date.now() - watch.sessionAt < 5000) return; // just loaded with the start position
    const p = await withTimeout(axios().$get(`/api/me/progress/${item.id}`).catch(() => null), 4000);
    if (!p || typeof p.currentTime !== 'number') {
      watch.verify = true; // waking up / no network: the first sync checks first (never overwrite a newer position)
      return;
    }
    watch.verify = false;
    const cur = currentTime(vm);
    const known = watch.syncedPos != null ? watch.syncedPos : cur;
    if (Math.abs(p.currentTime - known) > 3 && Math.abs(p.currentTime - cur) > 3) {
      quietSeek(ph, p.currentTime);
      watch.syncedPos = p.currentTime;
      notify('moved');
    }
  }

  // ---------- jumps: "Undo" bar and a session of its own for the place before the jump ----------
  const JUMP_SEC = 60;
  const JUMP_BAR_MS = 8000;
  const jump = { from: null, until: 0, quiet: false, pendingFrom: null };

  /** { n, t }: chapter number and the time in it, or null without chapters. */
  function chapterPlace(chapters, sec) {
    if (!chapters || chapters.length < 2) return null;
    let i = 0;
    for (let k = 0; k < chapters.length; k++) if (chapters[k].start <= sec + 0.001) i = k;
    return { n: i + 1, t: Math.max(0, sec - chapters[i].start) };
  }

  function quietSeek(ph, t) {
    jump.quiet = true;
    try { ph.seek(t, false); } finally { jump.quiet = false; }
  }

  /**
   * A jump of a minute or more: the web player's session ends at the place before it and a new one starts at the new
   * place (as the Android app does), so the listening history keeps where you were.
   */
  async function splitSession(ph, from, to) {
    const sid = ph.currentSessionId;
    const item = ph.libraryItem;
    if (!sid || !item || ph.isHlsTranscode || ph.episodeId) return false;
    const ax = axios();
    // the player's own syncs go nowhere meanwhile, so nothing writes the new place into the old session
    ph.currentSessionId = null;
    try {
      const listened = Math.max(0, Math.floor(ph.listeningTimeSinceSync || 0));
      ph.listeningTimeSinceSync = 0;
      await ax.$post(`/api/session/${sid}/sync`, { timeListened: listened, currentTime: from }, { progress: false, timeout: 9000 });
      jump.pendingFrom = null;
      await ax.$post(`/api/session/${sid}/close`, null, { progress: false, timeout: 6000 }).catch(() => {});
      const duration = ph.getDuration ? ph.getDuration() : 0;
      await ax.$patch(`/api/me/progress/${item.id}`, duration > 0 ? { currentTime: to, duration, progress: Math.min(1, to / duration) } : { currentTime: to }, { progress: false }).catch(() => {});
      const ses = await ax.$post(`/api/items/${item.id}/play`, {
        deviceInfo: { clientName: 'Abs Web', deviceId: ph.getDeviceId ? ph.getDeviceId() : undefined },
        forceDirectPlay: true, forceTranscode: false, mediaPlayer: 'html5', supportedMimeTypes: []
      }, { progress: false, timeout: 9000 });
      if (ph.libraryItem === item && ses && ses.id) {
        ph.setSessionId(ses.id);
        ph.lastSyncTime = 0;
        if (!ph.playerPlaying) ph.sendProgressSync(ph.getCurrentTime());
        return true;
      }
      if (ses && ses.id) ax.$post(`/api/session/${ses.id}/close`, null, { progress: false }).catch(() => {});
    } catch (e) {
      if (ph.currentSessionId === null && ph.libraryItem === item) ph.currentSessionId = sid; // offline: carry on
    }
    return false;
  }

  function onSeek(ph, from, to) {
    if (jump.quiet || !ph.player || !isFinite(from) || !isFinite(to)) return false;
    const now = Date.now();
    const active = jump.from != null && now < jump.until;
    const big = Math.abs(to - from) >= JUMP_SEC;
    if (active && Math.abs(to - jump.from) < 1.5) jump.from = null; // "Undo" (from the popup or a phone)
    else if (big) {
      jump.from = active ? jump.from : from;
      jump.until = now + JUMP_BAR_MS;
    }
    if (!big) return false;
    const start = jump.pendingFrom != null ? jump.pendingFrom : from;
    jump.pendingFrom = start;
    splitSession(ph, start, to);
    return true;
  }

  /** Wraps the player's play/playPause with the server check (once per PlayerHandler instance). */
  function patchHandler(vm) {
    const ph = vm.playerHandler;
    if (!ph || ph.__absPlayerPatched) return;
    ph.__absPlayerPatched = true;
    if (typeof ph.seek === 'function') {
      // every seek of the web player (popup, web page chapters / bar, phone): a jump splits the session
      const origSeek = ph.seek.bind(ph);
      ph.seek = function (time, shouldSync = true) {
        let from = NaN;
        try { from = ph.getCurrentTime(); } catch (e) {}
        const big = onSeek(ph, from, time);
        // a big jump syncs the new session itself (the old one must end at the place before the jump)
        return origSeek(time, big ? false : shouldSync);
      };
    }
    if (typeof ph.sendProgressSync === 'function') {
      const origSync = ph.sendProgressSync.bind(ph);
      ph.sendProgressSync = function (t) {
        if (!watch.verify) return origSync(t);
        // the server was not readable before play: a newer position from another device wins over ours
        const item = vm.streamLibraryItem;
        axios().$get(`/api/me/progress/${item.id}`, { progress: false }).then((p) => {
          if (!p || typeof p.currentTime !== 'number') return; // still offline: the player keeps trying
          watch.verify = false;
          const known = watch.syncedPos;
          if (p.lastUpdate > watch.pausedAt + 1500 && known != null && Math.abs(p.currentTime - known) > 3 &&
              Math.abs(p.currentTime - currentTime(vm)) > 3) {
            quietSeek(ph, p.currentTime);
            watch.syncedPos = p.currentTime;
            notify('moved');
            return;
          }
          origSync(t);
        }, () => {});
      };
    }
    if (typeof ph.playPause === 'function') {
      const origPlayPause = ph.playPause.bind(ph);
      ph.playPause = function () {
        if (ph.playerPlaying) return origPlayPause();
        checkBeforeResume(vm).finally(() => origPlayPause());
      };
    }
    if (typeof ph.play === 'function') {
      const origPlay = ph.play.bind(ph);
      ph.play = function () {
        checkBeforeResume(vm).finally(() => origPlay());
      };
    }
  }

  /**
   * Paused: ask the server itself now and then too – the socket that updates the store drops (PC asleep, network
   * change) and then a position from another device would never arrive.
   */
  async function pollWhilePaused(vm, force) {
    const item = vm.streamLibraryItem;
    const ph = vm.playerHandler;
    if (!item || !ph || !ph.player || vm.isPlaying) return;
    if (!force && Date.now() - watch.checkedAt < PAUSED_POLL_MS) return;
    if (Date.now() - watch.sessionAt < 5000) return; // just loaded with the intended start position
    watch.checkedAt = Date.now();
    const p = await withTimeout(axios().$get(`/api/me/progress/${item.id}`, { progress: false }).catch(() => null), 6000);
    if (!p || typeof p.currentTime !== 'number' || !p.lastUpdate || vm.isPlaying || vm.streamLibraryItem !== item) return;
    if (p.lastUpdate <= watch.pausedAt + 1500) return; // from before the pause (or our own)
    const cur = currentTime(vm);
    if (Math.abs(p.currentTime - cur) > 3) {
      quietSeek(ph, p.currentTime);
      watch.syncedPos = p.currentTime;
      notify('moved');
    }
    watch.pausedAt = p.lastUpdate;
  }
  const PAUSED_POLL_MS = 15000;

  /** Paused: a position from another device (socket updates the store) is taken over at once. */
  function followWhilePaused(vm) {
    const item = vm.streamLibraryItem;
    const ph = vm.playerHandler;
    if (!item || !ph || !ph.player) return;
    let p = null;
    try { p = store().getters['user/getUserMediaProgress'](item.id, vm.streamEpisode ? vm.streamEpisode.id : null); } catch (e) {}
    if (!p || typeof p.currentTime !== 'number' || !p.lastUpdate) return;
    if (p.lastUpdate <= watch.pausedAt + 1500) return; // a change from before the pause (or our own)
    const cur = currentTime(vm);
    if (Math.abs(p.currentTime - cur) > 3) {
      quietSeek(ph, p.currentTime);
      watch.syncedPos = p.currentTime;
      notify('moved');
    }
    watch.pausedAt = p.lastUpdate;
  }

  async function tick() {
    const vm = findPlayer();
    if (!vm || !vm.streamLibraryItem || !vm.playerHandler) {
      watch.playing = false;
      return;
    }
    patchHandler(vm);
    const ph = vm.playerHandler;
    if (ph.currentSessionId !== watch.sessionId) {
      watch.sessionId = ph.currentSessionId;
      watch.sessionAt = Date.now();
      watch.syncedPos = null;
    }
    const playing = !!vm.isPlaying;
    if (watch.playing && !playing) {
      watch.pausedAt = Date.now();
      await syncNow(vm);
    } else if (!playing) {
      followWhilePaused(vm);
      pollWhilePaused(vm, false).catch(() => {});
    }
    watch.playing = playing;
  }
  setInterval(() => { tick().catch(() => {}); }, 1000);

  // ---------- state for the mini player / remote devices ----------

  // since when the page has no player component where we look for it
  let missingSince = 0;

  async function state() {
    const s = store();
    const loggedIn = !!(s && s.state.user && s.state.user.user);
    const vm = findPlayer();
    if (!vm) {
      // The ABS web app keeps its player in the layout once signed in. Still missing after 20 s (or no Nuxt app
      // at all) = this ABS version is built differently: say so instead of "Loading…" for ever.
      if (!missingSince) missingSince = Date.now();
      const broken = Date.now() - missingSince > 20000 && (loggedIn || !window.$nuxt);
      return { ready: false, loggedIn, broken };
    }
    missingSince = 0;
    const item = vm.streamLibraryItem;
    if (!item) {
      return { ready: true, loggedIn, item: null, inProgress: loggedIn ? (await inProgress()).slice(0, 3) : [] };
    }
    let author = '';
    try {
      author = vm.podcastAuthor || (vm.authors || []).map((a) => a.name).join(', ') || (vm.mediaMetadata && vm.mediaMetadata.authorName) || '';
    } catch (e) {}
    const ch = vm.currentChapter;
    const ph = vm.playerHandler;
    const ui = vm.$refs && vm.$refs.audioPlayer;
    const vc = ui && ui.$refs && ui.$refs.volumeControl;
    const volume = ui && typeof ui.volume === 'number' ? ui.volume : 1;
    const chapters = vm.chapters || [];
    return {
      ready: true,
      loggedIn,
      item: {
        id: item.id,
        title: vm.title,
        author,
        series: (vm.mediaMetadata && vm.mediaMetadata.seriesName) || '',
        cover: await coverData(coverSrc(item))
      },
      isPlaying: !!vm.isPlaying,
      loading: !!vm.playerLoading,
      currentTime: vm.currentTime || 0,
      duration: vm.totalDuration || 0,
      rate: vm.currentPlaybackRate || 1,
      chapter: ch ? { title: ch.title, start: ch.start, end: ch.end, index: chapters.indexOf(ch) + 1, total: chapters.length } : null,
      hasChapters: chapters.length > 0,
      chaptersKey: item.id + ':' + chapters.length + ':' + (chapters.length ? chapters[chapters.length - 1].end : 0),
      volume,
      muted: !!(vc && vc.isMute) || volume <= 0,
      jumpBack: ph.jumpBackwardAmount || 10,
      jumpFwd: ph.jumpForwardAmount || 10,
      sleepRemaining: vm.sleepTimerSet ? vm.sleepTimerRemaining : null,
      jumpFrom: jump.from != null && Date.now() < jump.until ? jump.from : null,
      jumpAt: jump.from != null && Date.now() < jump.until ? chapterPlace(chapters, jump.from) : null,
      notice: Date.now() < watch.noticeUntil ? watch.notice : null
    };
  }

  function cmd(name, arg) {
    const vm = findPlayer();
    if (name === 'cover') return coverData(`${basePath()}/api/items/${encodeURIComponent(arg)}/cover`);
    if (name === 'user') {
      try {
        const u = store().state.user.user;
        return { username: u.username, userId: u.id };
      } catch (e) { return null; }
    }
    if (!vm) return false;
    const ui = vm.$refs && vm.$refs.audioPlayer;
    switch (name) {
      case 'playPause':
        if (!vm.streamLibraryItem) return false;
        vm.playPause();
        return true;
      case 'play':
        if (!vm.streamLibraryItem) return false;
        if (!vm.isPlaying) vm.playPause();
        return true;
      case 'pauseSync':
        // pause and wait until the server has saved the position (handoff to another device)
        return (async () => {
          if (!vm.streamLibraryItem) return null;
          if (vm.isPlaying) vm.playPause();
          await new Promise((r) => setTimeout(r, 250));
          watch.playing = false;
          watch.pausedAt = Date.now();
          await syncNow(vm);
          return { id: vm.streamLibraryItem.id, time: currentTime(vm) };
        })();
      case 'handoff':
        // pause, save the position and close the session (playback continues elsewhere)
        return (async () => {
          if (!vm.streamLibraryItem) return null;
          const id = vm.streamLibraryItem.id;
          if (vm.isPlaying) vm.playPause();
          const time = currentTime(vm);
          watch.playing = false;
          // the other device can start right away; saving the position and closing the session finish here in the background
          (async () => {
            await new Promise((r) => setTimeout(r, 250));
            try { await syncNow(vm); } catch (e) {}
            try { vm.closePlayer(); } catch (e) {}
            inProgressCache.at = 0;
          })();
          return { id, time };
        })();
      case 'jumpBack':
        vm.jumpBackward();
        return true;
      case 'jumpFwd':
        vm.jumpForward();
        return true;
      case 'seek':
        if (typeof arg === 'number' && isFinite(arg)) vm.seek(Math.max(0, arg));
        return true;
      case 'skip':
        if (typeof arg === 'number' && isFinite(arg)) vm.seek(Math.max(0, currentTime(vm) + arg));
        return true;
      case 'prevChapter':
        if (ui && ui.prevChapter) ui.prevChapter();
        return true;
      case 'nextChapter':
        if (ui && ui.goToNext) ui.goToNext();
        return true;
      case 'rate': {
        const r = Math.min(3, Math.max(0.5, Number(arg) || 1));
        if (ui && typeof ui.playbackRateChanged === 'function') {
          ui.playbackRate = r; // also updates the web controls and saves it to the user settings
          ui.playbackRateChanged(r);
        } else {
          vm.setPlaybackRate(r);
        }
        return true;
      }
      case 'volume': {
        const v = Math.min(1, Math.max(0, Number(arg)));
        if (isNaN(v)) return false;
        const vc = ui && ui.$refs && ui.$refs.volumeControl;
        if (vc) {
          if (v > 0 && vc.isMute) vc.isMute = false;
          vc.volume = v; // same path as the web's slider (also saved to localStorage)
        } else {
          if (ui) ui.volume = v;
          vm.setVolume(v);
        }
        return true;
      }
      case 'mute': {
        const vc = ui && ui.$refs && ui.$refs.volumeControl;
        if (vc && typeof vc.toggleMute === 'function') vc.toggleMute();
        else if (ui && typeof ui.toggleMute === 'function') ui.toggleMute();
        return true;
      }
      case 'recent':
        return inProgress();
      case 'readerInfo':
        // e-book reader: audio chapters (for sync), listening and reading position, auth for the download
        return (async () => {
          const li = await axios().$get('/api/items/' + arg.id + '?expanded=1');
          let p = null;
          try { p = await axios().$get('/api/me/progress/' + arg.id); } catch (e) { p = null; }
          const m = li.media || {};
          const ext = String((m.ebookFile && (m.ebookFile.ebookFormat || (m.ebookFile.metadata && m.ebookFile.metadata.ext))) || m.ebookFormat || '').replace(/^\./, '').toLowerCase();
          return {
            id: li.id,
            title: (m.metadata && m.metadata.title) || '',
            ext,
            // identifies the file's content: a replaced EPUB on the server is downloaded again
            version: m.ebookFile ? [m.ebookFile.ino, m.ebookFile.metadata && m.ebookFile.metadata.size,
              m.ebookFile.metadata && m.ebookFile.metadata.mtimeMs].join('-') : '0',
            duration: m.duration || 0,
            chapters: (m.chapters || []).map((c) => ({ start: c.start, end: c.end, title: c.title })),
            currentTime: p ? p.currentTime || 0 : 0,
            ebookLocation: p ? p.ebookLocation || null : null,
            ebookProgress: p ? p.ebookProgress || null : null,
            url: new URL(basePath() + '/api/items/' + li.id + '/ebook', location.origin).href,
            token: token()
          };
        })();
      case 'saveEbook':
        return axios().$patch('/api/me/progress/' + arg.id, Object.assign({ ebookLocation: arg.cfi }, arg.progress ? { ebookProgress: arg.progress } : {}))
          .then(() => true, () => false);
      case 'chapters':
        return (vm.chapters || []).map((c, i) => ({ n: i + 1, title: c.title, start: c.start, end: c.end }));
      case 'refreshPosition':
        pollWhilePaused(vm, true).catch(() => {});
        return true;
      case 'history':
        // listening sessions of a book on the server (all devices of this account), newest first
        return axios().$get('/api/me/item/listening-sessions/' + encodeURIComponent(arg) + '?itemsPerPage=60&page=0', { progress: false })
          .then((r) => r, () => null);
      case 'playItem': {
        if (!arg || !arg.id) return false;
        // the same book is already loaded (paused): ABS would not start it again – seek and play
        if (vm.streamLibraryItem && vm.streamLibraryItem.id === arg.id && !arg.episodeId && vm.playerHandler && vm.playerHandler.player) {
          if (typeof arg.startTime === 'number' && isFinite(arg.startTime)) {
            vm.seek(Math.max(0, arg.startTime));
          }
          if (!vm.isPlaying) vm.playPause();
          return true;
        }
        const payload = { libraryItemId: arg.id, episodeId: arg.episodeId || null };
        if (typeof arg.startTime === 'number' && isFinite(arg.startTime)) payload.startTime = arg.startTime;
        watch.sessionAt = Date.now(); // the start position is intended, do not check it against the server
        window.$nuxt.$eventBus.$emit('play-item', payload);
        inProgressCache.at = 0;
        return true;
      }
      default:
        return false;
    }
  }

  // ---------- audio output (speakers, Bluetooth, headphones…) for the audiobook only ----------
  let wantedSink = null; // { id, label } – null = the Windows default

  function audioElements() {
    const els = new Set(document.querySelectorAll('audio'));
    const vm = findPlayer();
    const inner = vm && vm.playerHandler && vm.playerHandler.player && vm.playerHandler.player.player;
    if (inner instanceof HTMLMediaElement) els.add(inner);
    return [...els].filter((a) => typeof a.setSinkId === 'function');
  }

  async function outputs() {
    const devs = (await navigator.mediaDevices.enumerateDevices())
      .filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'communications');
    return { list: devs.map((d) => ({ id: d.deviceId, label: d.label })), current: wantedSink ? wantedSink.id : 'default' };
  }

  /** The chosen output for every audio element of the player (also a new one, e.g. after another book). */
  async function applySink() {
    const els = audioElements();
    if (!wantedSink) {
      for (const a of els) if (a.sinkId && a.sinkId !== 'default') await a.setSinkId('').catch(() => {});
      return;
    }
    if (els.every((a) => a.sinkId === wantedSink.id)) return;
    // the id can change (the device was reconnected): find it by its name then
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput');
    const d = devs.find((x) => x.deviceId === wantedSink.id) || devs.find((x) => x.label && x.label === wantedSink.label);
    if (!d) return; // not connected: Windows' default plays
    wantedSink = { id: d.deviceId, label: d.label };
    for (const a of els) if (a.sinkId !== d.deviceId) await a.setSinkId(d.deviceId).catch(() => {});
  }

  async function setOutput(o) {
    wantedSink = o && o.id && o.id !== 'default' ? { id: o.id, label: o.label || '' } : null;
    await applySink();
    return true;
  }

  window.__absPlayer = {
    state: async () => { applySink().catch(() => {}); return state(); },
    cmd, outputs, setOutput
  };
  return true;
})();
