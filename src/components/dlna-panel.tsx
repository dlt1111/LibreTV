'use client';

import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';

interface Device {
  id: string;
  name: string;
}
type SavedDevice = Device & { address: string; online: boolean };
type Search = 'initial' | 'recover';
type Action =
  | 'progress'
  | 'select'
  | 'add'
  | 'remove'
  | 'discover'
  | 'cast'
  | 'pause'
  | 'resume'
  | 'stop';
export type DlnaHandle = { open(): void };

export function dlnaButton(open: () => void) {
  return {
    name: 'dlna',
    index: 49,
    position: 'right' as const,
    tooltip: 'DLNA 投屏',
    html:
      '<button aria-label="DLNA 投屏" type="button" style="display:grid;place-items:center;width:100%;height:100%;color:inherit">' +
      '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">' +
      '<path d="M3 8V5a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-5M3 11a9 9 0 0 1 9 9M3 15a5 5 0 0 1 5 5"/>' +
      '<circle cx="3.7" cy="19.3" r="1.4" fill="currentColor" stroke="none"/></svg></button>',
    click: open,
  };
}

async function command(
  action: Action,
  id?: string,
  media?:
    | { url: string; title: string; seconds: number }
    | { address: string }
    | { refresh: boolean },
  caller?: AbortSignal
) {
  const response = await fetch('/api/dlna', {
    method: 'POST',
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-LibreTV-DLNA': '1' },
    body: JSON.stringify({ action, id, ...media }),
    signal: caller || AbortSignal.timeout(26000),
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error || '操作失败，请重试');
  return data as {
    devices?: Device[];
    saved?: SavedDevice[];
    choices?: Device[];
    searching?: Search;
    warning?: string;
    playing?: boolean;
    seek?: boolean;
  };
}

type Props = {
  ref: Ref<DlnaHandle>;
  url: string;
  title: string;
  video: () => HTMLVideoElement | null;
};
export function DlnaPanel({ ref, url, title, video }: Props) {
  const modal = useRef<HTMLDialogElement>(null);
  const [adding, setAdding] = useState(false);
  const [searching, setSearching] = useState<Search | null>(null);
  const [choices, setChoices] = useState<Device[]>([]);
  const [saved, setSaved] = useState<SavedDevice[]>([]);
  const [address, setAddress] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showing, setShowing] = useState(false);
  const opened = useRef(0);
  const [devices, setDevices] = useState<Device[]>([]);
  const [active, setActive] = useState<(Device & { episode: string; paused: boolean }) | null>(
    null
  );
  const [busy, setBusy] = useState<Action | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const current = useRef(url);
  current.current = url;
  const pending = useRef(false);
  const addingRequest = useRef<AbortController | null>(null);
  useEffect(() => () => addingRequest.current?.abort(), []);

  const run = useCallback(
    async (action: Action, device?: Device, refresh = false) => {
      if (pending.current) return;
      pending.current = true;
      const controller = action === 'add' ? new AbortController() : null;
      addingRequest.current = controller;
      const deadline = controller ? setTimeout(() => controller.abort(), 72000) : undefined;
      if (action !== 'progress') setBusy(action);
      setError('');
      try {
        if (
          action === 'discover' ||
          action === 'add' ||
          action === 'remove' ||
          action === 'progress' ||
          action === 'select'
        ) {
          const data = await command(
            action,
            device?.id,
            action === 'add' ? { address: address.trim() } : { refresh },
            controller?.signal
          );
          setDevices(data.devices || []);
          setSearching(data.searching || null);
          setChoices(data.choices || []);
          setSaved(data.saved || []);
          if (action !== 'progress') setConfirm('');
          if (action === 'add') {
            setAdding(false);
            setAddress('');
          }
          const location = data.saved?.[0]?.address;
          setNote(
            data.warning ||
              (action === 'add' && location
                ? '已验证并保存 ' + location
                : action === 'remove'
                  ? '已移除手动记录。'
                  : '')
          );
          return;
        }
        if (!device) return;
        const result = await command(
          action,
          device.id,
          action === 'cast' ? { url, title, seconds: video()?.currentTime || 0 } : undefined
        );
        if (action === 'cast') {
          setActive({ ...device, episode: url, paused: false });
          setNote(
            result.playing
              ? result.seek === false
                ? '电视已播放，未能同步进度。'
                : '电视已开始播放，可以锁屏。'
              : '已发送，请确认电视有画面。未确认播放时，本机不会自动暂停。'
          );
          if (result.playing && current.current === url) video()?.pause();
        } else if (action === 'stop') {
          setActive(null);
          setNote('已停止投屏。');
        } else {
          setActive((old) => old && { ...old, paused: action === 'pause' });
          setNote(
            action === 'pause'
              ? '已暂停。'
              : result.playing
                ? '电视已继续播放。'
                : '已发送继续播放请求。'
          );
        }
      } catch (e) {
        setError(
          e instanceof Error && e.name === 'Error' ? e.message : '设备未响应，请检查连接并重试。'
        );
      } finally {
        clearTimeout(deadline);
        addingRequest.current = null;
        pending.current = false;
        setBusy(null);
      }
    },
    [address, title, url, video]
  );

  useImperativeHandle(ref, () => ({
    open() {
      if (!modal.current || modal.current.open) return;
      setShowing(true);
      opened.current = Date.now();
      setAddress('');
      setAdding(false);
      setConfirm('');
      setError('');
      modal.current.showModal();
      if (!active) {
        setNote('');
        void run('discover');
      }
    },
  }));

  // Progress is read-only. A single recovery is shared by all open players.
  const runLatest = useRef(run);
  useEffect(() => {
    runLatest.current = run;
  }, [run]);
  useEffect(() => {
    if (!showing || !searching || active || adding || error || confirm) return;
    const timer = setInterval(() => {
      if (modal.current?.open) void runLatest.current('progress');
    }, 1500);
    return () => clearInterval(timer);
  }, [showing, searching, active, adding, error, confirm]);

  // Briefly retry an empty picker for late SSDP announcements. No background polling.
  useEffect(() => {
    if (
      !showing ||
      active ||
      adding ||
      busy ||
      error ||
      confirm ||
      searching ||
      choices.length ||
      devices.length ||
      Date.now() - opened.current > 48000
    )
      return;
    const timer = setTimeout(() => {
      if (modal.current?.open) void run('discover');
    }, 12000);
    return () => clearTimeout(timer);
  }, [
    showing,
    active,
    adding,
    busy,
    error,
    confirm,
    searching,
    choices.length,
    devices.length,
    run,
  ]);
  const canStart = !active || active.episode !== url;
  return (
    <dialog
      ref={modal}
      aria-label="DLNA 投屏"
      onClose={() => {
        addingRequest.current?.abort();
        setShowing(false);
      }}
      onKeyDown={(e) => e.stopPropagation()}
      className="m-auto w-[min(92vw,390px)] max-h-[86dvh] overflow-y-auto rounded-2xl bg-surface-raised text-content shadow-2xl p-5 backdrop:bg-black/65"
    >
      <div className="flex items-center justify-between mb-3">
        <h2 className="font-semibold">{adding ? '手动添加设备' : 'DLNA 投屏'}</h2>
        <button className="btn-ghost btn-sm" onClick={() => modal.current?.close()}>
          关闭
        </button>
      </div>
      {!adding && <p className="truncate text-sm text-muted mb-3">{title}</p>}
      {!adding && active && (
        <div className="rounded-xl p-3 bg-accent/10 mb-3">
          <strong className="text-sm break-words">{active.name}</strong>
          <div className="flex gap-2 mt-2">
            <button
              className="btn-ghost btn-sm"
              disabled={!!busy}
              onClick={() => run(active.paused ? 'resume' : 'pause', active)}
            >
              {active.paused ? '继续播放' : '暂停'}
            </button>
            <button
              className="btn-ghost btn-sm text-danger"
              disabled={!!busy}
              onClick={() => run('stop', active)}
            >
              停止投屏
            </button>
          </div>
        </div>
      )}
      <div role="status" className="break-all text-sm leading-relaxed text-muted">
        {adding ? (
          busy === 'discover' ? (
            '正在查找，可先输入地址…'
          ) : (
            ''
          )
        ) : busy ? (
          busy === 'discover' ? (
            '正在查找同一局域网的电视…'
          ) : busy === 'remove' ? (
            '正在移除…'
          ) : (
            '正在连接电视…'
          )
        ) : searching && !active ? (
          <span className="flex gap-2 items-start">
            <span
              aria-hidden="true"
              className="mt-1 inline-block size-4 shrink-0 rounded-full border-2 border-accent/30 border-t-accent motion-safe:animate-spin"
            />
            <span>
              {searching === 'recover'
                ? '电视的原地址未响应，正在重新连接…'
                : '发现了电视，正在验证 DLNA 投屏服务…'}
              <span className="mt-1 block text-xs">
                动态端口查找可能需要约 40 秒，找到后将自动显示。
              </span>
            </span>
          </span>
        ) : active && active.episode !== url ? (
          '电视仍在播放上一集，选择设备可改投当前集。'
        ) : (
          note
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-danger my-2">
          {error}
        </p>
      )}
      {canStart && !adding && (
        <div className="space-y-2 mt-3">
          {devices.map((dev) => (
            <button
              key={dev.id}
              className="btn-primary w-full justify-between text-sm"
              disabled={!!busy}
              onClick={() => run('cast', dev)}
            >
              <span className="truncate">{dev.name}</span>
              <span className="shrink-0">投到此处</span>
            </button>
          ))}
          {!searching && choices.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs text-muted">选择要验证的电视，无需填写 IP。</p>
              {choices.map((choice) => (
                <button
                  type="button"
                  className="btn-ghost w-full justify-between text-sm"
                  key={choice.id}
                  disabled={!!busy}
                  onClick={() => run('select', choice)}
                >
                  <span className="truncate">{choice.name}</span>
                  <span className="shrink-0">验证设备</span>
                </button>
              ))}
            </div>
          )}
          {!busy && !searching && !choices.length && !devices.length && !error && !note && (
            <p className="text-sm text-muted leading-relaxed">
              未找到电视。请开启电视的 DLNA 接收功能，并确认它与 LibreTV 服务器在同一局域网。
            </p>
          )}
          <div className="grid grid-cols-2 gap-2">
            <button
              className="btn-ghost btn-sm"
              disabled={!!busy || !!searching}
              onClick={() => run('discover', undefined, true)}
            >
              重新查找
            </button>
            <button
              className="btn-ghost btn-sm"
              disabled={!!busy && busy !== 'discover'}
              onClick={() => {
                setAdding(true);
                setError('');
                setNote('');
                setConfirm('');
              }}
            >
              手动添加
            </button>
          </div>
          {!!saved.length && (
            <details className="pt-1 text-sm" open={saved.some((row) => !row.online) || undefined}>
              <summary className="cursor-pointer text-muted py-1">
                手动添加的设备（{saved.length}）
              </summary>
              {saved.map((row) => (
                <div key={row.id} className="py-2 border-t border-line">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex gap-2 items-center">
                        <span className="truncate">{row.name}</span>
                        <span
                          className={
                            'text-xs shrink-0 ' + (row.online ? 'text-accent' : 'text-muted')
                          }
                        >
                          {row.online ? '在线' : '离线'}
                        </span>
                      </div>
                      <p dir="ltr" className="text-xs text-muted break-all">
                        {row.address}
                      </p>
                    </div>
                    {confirm !== row.id && (
                      <button
                        className="btn-ghost btn-sm shrink-0"
                        disabled={!!busy}
                        onClick={() => setConfirm(row.id)}
                      >
                        移除
                      </button>
                    )}
                  </div>
                  {confirm === row.id && (
                    <div className="mt-2">
                      <p className="text-xs text-muted">移除后，自动查找到的设备仍会显示。</p>
                      <div className="flex justify-end gap-2 mt-2">
                        <button
                          className="btn-ghost btn-sm"
                          disabled={!!busy}
                          onClick={() => setConfirm('')}
                        >
                          取消
                        </button>
                        <button
                          className="btn-ghost btn-sm text-danger"
                          disabled={!!busy}
                          onClick={() => run('remove', row)}
                        >
                          确认移除
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </details>
          )}
          <p className="text-xs text-muted pt-1 leading-relaxed">
            电视会直接读取本集视频。若无法播放，请换源或检查电视是否支持 HLS。
          </p>
        </div>
      )}
      {adding && (
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void run('add');
          }}
        >
          <label className="block text-sm font-medium">
            电视 IP 或设备描述地址
            <input
              className="input w-full mt-2 text-base"
              type="text"
              dir="ltr"
              autoFocus
              required
              maxLength={640}
              placeholder="例如 192.168.1.20"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              disabled={busy === 'add'}
              value={address}
              onChange={(e) => {
                setAddress(e.target.value);
                setError('');
              }}
            />
          </label>
          <div className="text-xs text-muted leading-relaxed rounded-xl bg-chip p-3">
            <p>
              只填电视 IP 即可自动查找 DLNA 端口和路径。若未找到，可填
              IP:端口，或粘贴完整的设备描述地址，例如
            </p>
            <p className="mt-1 text-content break-all" dir="ltr">
              http://192.168.1.20:8080/desc.xml
            </p>
          </div>
          <p className="text-xs text-muted">
            {busy === 'add'
              ? '正在验证电视。查找动态端口可能需要约 40 秒，关闭窗口可取消。'
              : '验证后保存到此 LibreTV，不会播放视频。动态端口查找可能需要约 40 秒。'}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="btn-ghost"
              disabled={busy === 'add'}
              onClick={() => {
                setAdding(false);
                setError('');
              }}
            >
              返回
            </button>
            <button
              type="submit"
              className="btn-primary flex-1"
              disabled={!!busy || !address.trim()}
            >
              {busy === 'add' ? '正在查找并验证…' : '验证并添加'}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}
