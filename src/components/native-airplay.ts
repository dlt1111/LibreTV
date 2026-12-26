// The regular ArtPlayer AirPlay button stays attached to its own HLS/MMS video.
// This independent, inline element receives the episode URL before the user taps.
type SafariVideo = HTMLVideoElement & {
  webkitShowPlaybackTargetPicker?: () => void;
  webkitCurrentPlaybackTargetIsWireless?: boolean;
};

function hasAirPlay(video: SafariVideo) {
  return (
    typeof video.webkitShowPlaybackTargetPicker === 'function' &&
    !!video.canPlayType('application/vnd.apple.mpegurl')
  );
}

export function airPlayControls(open: () => void) {
  if (!hasAirPlay(document.createElement('video'))) return [];
  return [
    {
      name: 'native-airplay',
      position: 'right' as const,
      index: 51,
      tooltip: '原生隔空播放',
      html:
        '<button type="button" aria-label="原生隔空播放" aria-pressed="false" class="grid h-full w-full place-items-center">' +
        '<span class="rounded border border-current px-0.5 py-0.5 text-[11px] font-medium leading-none">原生</span></button>',
      click: open,
    },
  ];
}

function directSource(raw: string) {
  try {
    let url = new URL(raw, location.href);
    if (url.origin === location.origin && url.pathname === '/api/proxy') {
      url = new URL(url.searchParams.get('url') || '');
    }
    if (
      !/^https?:$/.test(url.protocol) ||
      url.username ||
      url.password ||
      (url.origin === location.origin && url.pathname.startsWith('/api/'))
    )
      return '';
    return url.href;
  } catch {
    return '';
  }
}

interface SessionOptions {
  host: HTMLElement;
  local: SafariVideo;
  url: string;
  hint: (text: string) => void;
  begin: (session: AirPlaySession) => void;
  save?: (position: number, duration: number) => void;
  back: (position: number, resume: boolean, ended: boolean) => void;
}

export interface AirPlaySession {
  video: HTMLVideoElement;
  start(): void;
  save(): void;
  dispose(): void;
}

export function prepareAirPlay(options: SessionOptions): AirPlaySession | null {
  const { host, local, url, hint, begin, save, back } = options;
  const src = directSource(url);
  const video: SafariVideo = document.createElement('video');
  if (!src || !hasAirPlay(video)) return null;

  const panel = document.createElement('div');
  panel.dataset.nativeAirplay = 'standby';
  panel.className = 'absolute inset-0';
  panel.inert = true;
  const exit = document.createElement('button');
  exit.type = 'button';
  exit.className =
    'absolute left-1/2 top-2 -translate-x-1/2 whitespace-nowrap rounded-full bg-black/70 px-3 py-2 text-xs text-white focus-visible:ring-2';
  exit.textContent = '返回播放器';
  video.className = 'h-full w-full object-contain';
  video.preload = 'metadata';
  video.playsInline = true;
  video.setAttribute('x-webkit-airplay', 'allow');
  video.disableRemotePlayback = false;
  panel.append(video, exit);
  host.append(panel);

  const events = new AbortController();
  const { signal } = events;
  let waiting = false;
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  let wireless = false;
  let wasPlaying = false;
  let oldDisabled = false;
  let position = 0;
  let duration = 0;
  let lastSave = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;

  const mark = (connected: boolean) => {
    const button = host.querySelector('.art-control-native-airplay button');
    button?.setAttribute('aria-pressed', String(connected));
    exit.textContent = connected ? '隔空播放中 · 返回本机' : '返回播放器';
  };
  const snapshot = () => {
    if (!active || signal.aborted || video.ended) return;
    if (
      !video.error &&
      !video.seeking &&
      video.readyState >= 1 &&
      Number.isFinite(video.currentTime)
    ) {
      position = video.currentTime;
      if (Number.isFinite(video.duration)) duration = video.duration;
    }
    if (Number.isFinite(duration) && duration > 0) {
      save?.(position, duration);
      lastSave = Date.now();
    }
  };
  const reset = () => {
    clearTimeout(timer);
    active = wireless = false;
    attempt++;
    video.pause();
    video.controls = false;
    panel.dataset.nativeAirplay = 'standby';
    panel.inert = true;
    local.disableRemotePlayback = oldDisabled;
    mark(false);
  };
  const close = (failed = false) => {
    if (!active) return;
    const ended = video.ended;
    const resume = !ended && (wireless && !failed ? !video.paused : wasPlaying);
    snapshot();
    const wasRemote = wireless;
    reset();
    if (wasRemote && !ended) {
      // Release the wireless player. Keep it ready for another intentional tap.
      video.load();
    }
    back(position, resume, ended);
  };
  const route = () => {
    if (!active) return;
    if (video.webkitCurrentPlaybackTargetIsWireless) {
      wireless = true;
      clearTimeout(timer);
      mark(true);
      panel.dataset.nativeAirplay = 'connected';
    } else if (wireless) close();
  };
  video.addEventListener(
    'loadedmetadata',
    () => {
      if (!waiting) return;
      clearTimeout(waitTimer);
      waiting = false;
      hint('已准备好，再点「原生」选择设备');
    },
    { signal }
  );
  video.addEventListener(
    'playing',
    () => {
      if (active && !wireless) panel.dataset.nativeAirplay = 'playing';
    },
    { signal }
  );
  video.addEventListener(
    'timeupdate',
    () => {
      if (active && Date.now() - lastSave > 5000) snapshot();
    },
    { signal }
  );
  video.addEventListener('seeked', snapshot, { signal });
  video.addEventListener('pause', snapshot, { signal });
  video.addEventListener('ended', () => close(), { signal });
  video.addEventListener(
    'error',
    () => {
      if (active || waiting) hint('原生直连失败，请换源或用 DLNA');
      clearTimeout(waitTimer);
      waiting = false;
      close(true);
    },
    { signal }
  );
  video.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', route, { signal });
  exit.addEventListener('click', () => close(), { signal });
  for (const name of ['click', 'dblclick', 'touchstart', 'touchmove', 'touchend']) {
    panel.addEventListener(name, (e) => e.stopPropagation(), { signal });
  }

  const session: AirPlaySession = {
    video,
    save: snapshot,
    dispose() {
      if (signal.aborted) return;
      snapshot();
      events.abort();
      clearTimeout(waitTimer);
      if (active) reset();
      video.removeAttribute('src');
      video.load();
      panel.remove();
    },
    start() {
      if (active || signal.aborted) return;
      if (local.webkitCurrentPlaybackTargetIsWireless) {
        hint('请先结束当前隔空播放');
        return;
      }
      // Some Safari configurations delay the metadata request until a gesture.
      // Do not interrupt playback or open an empty picker in that case.
      if (video.error || video.readyState < 1) {
        if (!waiting) {
          waiting = true;
          waitTimer = setTimeout(() => {
            waiting = false;
            hint('原生视频加载超时，可再试或用 DLNA');
          }, 12000);
          if (video.error || video.networkState !== video.NETWORK_LOADING) video.load();
        }
        hint('正在准备原生播放…');
        return;
      }
      position = local.currentTime || 0;
      duration = local.duration;
      wasPlaying = !local.paused;
      oldDisabled = local.disableRemotePlayback;
      active = true;
      lastSave = 0;
      const token = ++attempt;
      begin(session);
      local.pause();
      local.disableRemotePlayback = true;
      panel.inert = false;
      panel.dataset.nativeAirplay = 'selecting';
      video.controls = true;
      const failed = () => {
        if (token !== attempt || !active || wireless) return;
        close(true);
        hint('无法启动原生投屏，请重试或用 DLNA');
      };
      try {
        if (Number.isFinite(video.duration))
          position = Math.min(position, Math.max(0, video.duration - 0.25));
        video.currentTime = position;
        // One synchronous picker call. Never reopen it on media readiness or cancellation.
        void video.play().catch((error: unknown) => {
          // WebKit can interrupt a local play request as it moves to a wireless route.
          if (!(error instanceof DOMException && error.name === 'AbortError')) failed();
        });
        // WebKit's picker has no cancellation callback. Restore the old player if dismissed.
        timer = setTimeout(() => {
          if (token !== attempt || wireless) return;
          if (video.webkitCurrentPlaybackTargetIsWireless) route();
          else close(true);
        }, 20000);
        video.webkitShowPlaybackTargetPicker?.();
      } catch {
        failed();
      }
    },
  };
  video.src = src;
  return session;
}
