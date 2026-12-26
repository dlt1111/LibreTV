import { candidatesForRecovery, autoChoice, repairManual, type Recovery } from './tv-recovery';
import {
  combine,
  keyOf,
  readAnnouncements,
  readVerified,
  remember,
  saveVerified,
  type Candidate,
} from './discovery-store';
import { randomUUID } from 'node:crypto';

import { request } from 'node:http';
import { isIPv6 } from 'node:net';

import { SaxesParser } from 'saxes';
import { bonjourHints, type Hint } from './bonjour';

import {
  privateHost,
  endpoint,
  destination,
  serviceKey,
  directSearch,
  multicastSearch,
  notices,
} from './dlna-net';
import { resolveRenderer } from './renderer-address';
import { parseInput, readManual, writeManual, DeviceError, type Saved } from './manual-devices';
export { endpoint, locationFor, searches } from './dlna-net';

export type Renderer = { name: string; control: URL; service: string; identity?: string };
type Entry = Renderer & { id: string; seen: number; url: URL; auto: boolean };

// Accept only advertised locations. A Bonjour address without a location
// never leads to an attempted HTTP request unless a verified entry exists.
export function candidates(ssdp: URL[], hints: Hint[]): URL[] {
  const unique = new Map(ssdp.map((url) => [serviceKey(url), url]));
  for (const hint of hints) {
    if (!privateHost(hint.ip)) continue;
    for (const link of hint.descriptions) {
      try {
        const url = endpoint(link, hint.ip);
        unique.set(serviceKey(url), url);
      } catch {
        /* untrusted metadata */
      }
    }
  }
  return [...unique.values()].slice(0, 24);
}
async function autoDescriptors() {
  const direct = bonjourHints()
    .catch((): Hint[] => [])
    .then(async (hints) => {
      const replies = await directSearch(hints.map((h) => h.ip));
      return { hints, replies };
    });
  const [groups, { hints, replies }, saved, announcements] = await Promise.all([
    multicastSearch(),
    direct,
    readVerified(),
    readAnnouncements(),
  ]);
  for (const value of announcements) {
    try {
      const url = endpoint(value);
      if (hints.some((h) => h.ip === url.hostname)) replies.push(url);
    } catch {
      /* malformed network reply */
    }
  }
  const live = candidates([...groups, ...replies, ...notices()], hints);
  return { hints, saved, urls: combine(live, hints, saved) };
}

async function transport(url: URL, soap?: { action: string; data: string }, timeoutMs = 2250) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request(
      url,
      {
        agent: false,
        hostname: destination(url),
        family: isIPv6(destination(url).split('%')[0]) ? 6 : 4,
        method: soap ? 'POST' : 'GET',
        signal: AbortSignal.timeout(soap ? 4200 : timeoutMs),
        headers: soap
          ? {
              'Content-Type': 'text/xml; charset="utf-8"',
              SOAPAction: '"' + soap.action + '"',
              'Content-Length': Buffer.byteLength(soap.data),
            }
          : { Accept: 'text/xml, application/xml, */*' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('error', reject);
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 196608) res.destroy(new Error('Too large'));
          else chunks.push(chunk);
        });
        res.on('end', () =>
          resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString() })
        );
      }
    );
    req.on('error', reject);
    req.end(soap?.data);
  });
}

function parse(xml: string, field: (name: string, value: string) => void) {
  const parser = new SaxesParser();
  const tags: string[] = [];
  let value = '';
  parser.on('doctype', () => {
    throw Error('DTD disabled');
  });
  parser.on('opentag', (tag) => {
    if (tags.length >= 32) throw Error('Depth limit');
    tags.push(tag.name.split(':').pop()!);
    value = '';
  });
  parser.on('text', (t) => {
    value += t;
  });
  parser.on('cdata', (t) => {
    value += t;
  });
  parser.on('closetag', () => {
    field(tags.join('/'), value.trim());
    tags.pop();
    value = '';
  });
  parser.write(xml).close();
}

export function describe(xml: string, url: URL): Renderer {
  let base = url;
  type Device = {
    identity?: string;
    name: string;
    kind: string;
    type: string;
    path: string;
    services: { type: string; path: string }[];
  };
  const devices = new Map<string, Device>();
  let selected: (Omit<Renderer, 'control'> & { path: string }) | undefined;
  parse(xml, (key, val) => {
    if (key === 'root/URLBase' && val) base = endpoint(val, url.hostname, url);
    // Some TVs expose an embedded renderer inside a different root device.
    // Never combine the device type of one sibling with another's control URL.
    const match = /^(root\/device(?:\/deviceList\/device)*)(?:\/(.*))?$/.exec(key);
    if (!match) return;
    const [, id, field] = match;
    const device: Device = devices.get(id) ?? {
      name: '',
      kind: '',
      type: '',
      path: '',
      services: [],
    };
    devices.set(id, device);
    if (field === 'UDN' && /^uuid:.+/i.test(val)) device.identity = keyOf(val);
    if (field === 'friendlyName') device.name = val.slice(0, 75);
    if (field === 'deviceType') device.kind = val;
    if (field === 'serviceList/service/serviceType') device.type = val;
    if (field === 'serviceList/service/controlURL') device.path = val;
    if (field === 'serviceList/service') {
      if (/^urn:schemas-upnp-org:service:AVTransport:\d+$/.test(device.type) && device.path) {
        device.services.push({ type: device.type, path: device.path });
      }
      device.type = device.path = '';
    }
    if (!field) {
      devices.delete(id);
      if (
        !selected &&
        /^urn:schemas-upnp-org:device:MediaRenderer:\d+$/.test(device.kind) &&
        device.services.length
      ) {
        const chosen = device.services[0];
        selected = {
          identity: device.identity,
          name: device.name || 'DLNA 电视',
          service: chosen.type,
          path: chosen.path,
        };
      }
    }
  });
  if (!selected) throw Error('No AVTransport');
  return {
    ...(selected.identity ? { identity: selected.identity } : {}),
    name: selected.name,
    service: selected.service,
    control: endpoint(selected.path, url.hostname, base),
  };
}

const receivers = new Map<string, Entry>();
let last = 0;
let recent: Entry[] = [];
let pending: Promise<void> | undefined;
let editing: Promise<unknown> | undefined;
let attempts: number[] = [];

async function inspect({ url, expected }: Candidate, timeoutMs = 2250) {
  const response = await transport(url, undefined, timeoutMs);
  if (response.status !== 200) throw Error('Unavailable');
  const device = describe(response.text, url);
  if (expected && device.identity !== expected) throw Error('Device changed');
  return { device, url };
}
function matches(a: Renderer, b: Renderer) {
  return a.identity && b.identity
    ? a.identity === b.identity
    : serviceKey(a.control) === serviceKey(b.control);
}
function savedMatch(item: Saved, d: Entry) {
  return item.identity ? d.identity === item.identity : item.address === d.url.href;
}
function register(device: Renderer, url: URL, auto: boolean) {
  const old = [...receivers.values()].find((e) => matches(e, device));
  const id = old?.id || randomUUID();
  const entry = { ...device, id, url, seen: Date.now(), auto };
  receivers.delete(id);
  if (receivers.size >= 64) receivers.delete(receivers.keys().next().value!);
  receivers.set(id, entry);
  return entry;
}
// Only a signed-in picker starts discovery. All viewers share one bounded
// resolution. Polling only reads progress and does not start more network work.
let resolving: { cancel: AbortController; task: Promise<void>; known: boolean } | undefined;
let options: Recovery[] = [];
let repairNote = '';
const failures = new Map<string, number>();
async function updateSaved(rows: Saved[], devices: Entry[]) {
  const next = repairManual(rows, devices);
  if (next === rows) return;
  try {
    await writeManual(next);
    rows.splice(0, rows.length, ...next);
  } catch {
    repairNote = '已找到电视，未能保存新地址。';
  }
}
async function resolveScreen(item: Recovery, manual: Saved[], signal: AbortSignal) {
  const h = item.hint;
  const match = await resolveRenderer(
    h.ip,
    async () => ({ urls: [], hints: [h] }),
    async (url, ms) => {
      const r = await inspect({ url, expected: item.expected }, ms);
      if (!r.device.identity) throw Error('Missing receiver identity');
      return r;
    },
    signal
  );
  signal.throwIfAborted();
  if (!match) throw Error('No verified renderer');
  const { device, url } = match.result;
  const previous = await readVerified();
  signal.throwIfAborted();
  const learned = remember(previous, [h], url, device.identity);
  if (learned !== previous) await saveVerified(learned);
  const entry = register(device, url, true);
  recent = [entry, ...recent.filter((e) => !matches(entry, e))];
  await updateSaved(manual, [entry]);
  failures.delete(item.key);
}

function startResolution(item: Recovery, manual: Saved[]) {
  if (resolving || editing || item.expires <= Date.now()) return;
  options = options.filter((opt) => opt.id !== item.id);
  const cancel = new AbortController();
  repairNote = '';
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(62000)]);
  const task = resolveScreen(item, manual, signal)
    .catch(() => {
      if (cancel.signal.aborted) return;
      failures.set(item.key, Date.now());
      repairNote = '未能验证这台电视，请确认已开启 DLNA 接收后再查找。';
    })
    .finally(() => {
      last = Date.now();
      resolving = undefined;
    });
  resolving = { cancel, task, known: !!item.expected };
}

export async function selectScreen(id: string) {
  if (resolving || pending || editing) throw new DeviceError('正在查找，请稍后再试。', 409);
  const pick = options.find((opt) => opt.id === id && opt.expires > Date.now());
  if (!pick) throw new DeviceError('设备列表已更新，请重新查找。', 409);
  const rows = await readManual();
  if (resolving || pending || editing || !options.includes(pick))
    throw new DeviceError('请重新查找。', 409);
  startResolution(pick, rows);
  return present(rows);
}

function present(manual: Saved[], warning?: string) {
  return {
    devices: recent.map(({ id, name }) => ({ id, name })),
    saved: manual.map((row) => ({
      id: row.id,
      name: row.name,
      address: row.address,
      online: recent.some((e) => savedMatch(row, e)),
    })),
    warning: warning || repairNote || undefined,
    searching: resolving ? (resolving.known ? 'recover' : 'initial') : undefined,
    choices: options
      .filter((opt) => opt.expires > Date.now())
      .map(({ id, name }) => ({ id, name })),
  };
}
async function discover(manual: Saved[], force: boolean) {
  repairNote = '';
  options = [];
  const configured = (process.env.DLNA_RENDERERS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 12);
  const automatic = configured.length ? undefined : await autoDescriptors();
  const urls: Candidate[] = automatic?.urls ?? configured.map((s) => ({ url: endpoint(s) }));
  const autoCount = urls.length;
  const known = new Set(urls.map((c) => serviceKey(c.url)));
  for (const row of manual) {
    const url = endpoint(row.address);
    if (!known.has(serviceKey(url))) urls.push({ url, expected: row.identity });
  }
  const list = await Promise.allSettled(urls.map((c) => inspect(c)));
  const found: Entry[] = [];
  let learned = automatic?.saved ?? [];
  for (const [id, e] of receivers) if (Date.now() - e.seen > 4 * 3600000) receivers.delete(id);
  for (const [i, item] of list.entries()) {
    if (item.status !== 'fulfilled') continue;
    const { device, url } = item.value;
    if (automatic && i < autoCount)
      learned = remember(learned, automatic.hints, url, device.identity);
    if (!found.some((d) => matches(d, device))) found.push(register(device, url, i < autoCount));
  }
  if (automatic && learned !== automatic.saved) await saveVerified(learned);
  last = Date.now();
  recent = found;
  await updateSaved(manual, found);
  if (!automatic || editing) return;
  for (const [key, when] of failures) if (Date.now() - when > 180000) failures.delete(key);
  options = candidatesForRecovery(automatic.hints, learned, manual, found).filter(
    (t) => Date.now() - (failures.get(t.key) ?? 0) > (force ? 10000 : 180000)
  );
  const pick = autoChoice(options, found.length);
  if (pick) startResolution(pick, manual);
}

export async function listRenderers(force = false, statusOnly = false) {
  if (editing) await editing.catch(() => {});
  let warning: string | undefined;
  const manual = await readManual().catch(() => {
    warning = '无法读取手动设备，仍可自动查找。';
    return [];
  });
  if (!statusOnly && !resolving && !editing && Date.now() - last >= (force ? 800 : 4000)) {
    pending ??= discover(manual, force).finally(() => {
      pending = undefined;
    });
    await pending;
  }
  return present(manual, warning);
}

export async function editRenderer(action: 'add' | 'remove', input: unknown, signal?: AbortSignal) {
  if (editing) throw new DeviceError('正在更新设备，请稍后再试。', 409);
  const task = (async () => {
    if (pending) await pending;
    if (resolving) {
      const current = resolving;
      current.cancel.abort();
      await current.task;
    }
    repairNote = '';
    options = [];
    const rows = await readManual();
    if (action === 'remove') {
      const row = rows.find((r) => r.id === input);
      if (!row) throw new DeviceError('该设备已被移除，请重新查找。', 404);
      const next = rows.filter((r) => r.id !== input);
      await writeManual(next);
      for (const [id, d] of receivers) if (!d.auto && savedMatch(row, d)) receivers.delete(id);
      recent = recent.filter((e) => receivers.has(e.id));
      last = 0;
      return present(next);
    }
    const { url } = parseInput(input);
    signal?.throwIfAborted();
    attempts = attempts.filter((t) => Date.now() - t < 60000);
    if (attempts.length >= 12) throw new DeviceError('添加过于频繁，请稍后再试。', 429);
    attempts.push(Date.now());
    let hintsForReceiver: Hint[] = [];
    const match = await resolveRenderer(
      input,
      async (ip) => {
        const [direct, hints] = await Promise.all([
          directSearch([ip]).catch(() => []),
          bonjourHints().catch(() => []),
        ]);
        hintsForReceiver = hints.filter((h) => h.ip === ip);
        const urls = [
          ...direct,
          ...notices(),
          ...recent.map((e) => e.url),
          ...rows.map((r) => endpoint(r.address)),
        ];
        return { urls, hints };
      },
      (u, timeout) => inspect({ url: u }, timeout),
      signal
    );
    signal?.throwIfAborted();
    if (!match)
      throw new DeviceError(
        url
          ? '未验证到 DLNA 播放设备。请检查电视的接收开关、端口和描述文件路径。'
          : '没有找到可用的 DLNA 服务。请确认电视已开启投屏，或补充 IP:端口、完整的 HTTP 设备描述地址。',
        422
      );
    const { device, url: source } = match.result;
    const address = source.href;
    const same = (r: Saved) =>
      r.address === address || (!!device.identity && r.identity === device.identity);
    const row = {
      id: rows.find(same)?.id || randomUUID(),
      address,
      name: device.name,
      identity: device.identity,
    };
    const next = [row, ...rows.filter((r) => !same(r))];
    await writeManual(next);
    // Update an existing learned route only if its Bonjour host AND UPnP
    // identity match. A first-time manual record remains entirely removable.
    if (hintsForReceiver.length && device.identity) {
      const previous = await readVerified();
      const known = hintsForReceiver.filter((h) =>
        h.hosts.some((host) =>
          previous.some((row) => row.host === keyOf(host) && row.device === device.identity)
        )
      );
      const updated = remember(previous, known, source, device.identity);
      if (updated !== previous) await saveVerified(updated);
    }
    const old = recent.find((e) => matches(e, device));
    const entry = register(device, source, old?.auto ?? false);
    recent = [entry, ...recent.filter((e) => e.id !== entry.id && e.url.href !== address)];
    return { ...present(next), method: match.method };
  })();
  editing = task;
  try {
    return await task;
  } finally {
    editing = undefined;
  }
}
const esc = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
type Command = 'SetAVTransportURI' | 'Play' | 'Stop' | 'Pause' | 'Seek' | 'GetTransportInfo';
export function envelope(device: Renderer, action: Command, args: Record<string, string>) {
  const fields = Object.entries({ InstanceID: '0', ...args })
    .map(([k, v]) => '<' + k + '>' + esc(v) + '</' + k + '>')
    .join('');
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    '<s:Body><u:' +
    action +
    ' xmlns:u="' +
    device.service +
    '">' +
    fields +
    '</u:' +
    action +
    '></s:Body></s:Envelope>'
  );
}
async function soap(device: Renderer, command: Command, args: Record<string, string> = {}) {
  const result = await transport(device.control, {
    action: device.service + '#' + command,
    data: envelope(device, command, args),
  });
  let state = '',
    fault = false;
  if (result.text.trim())
    parse(result.text, (name, value) => {
      if (name.endsWith('/CurrentTransportState')) state = value;
      if (name.endsWith('/Fault')) fault = true;
    });
  if (result.status < 200 || result.status >= 300 || fault)
    throw Error('Renderer rejected request');
  return state;
}

export type Job =
  | { action: 'pause' | 'resume' | 'stop' }
  | { action: 'cast'; url: string; title: string; seconds: number };

export async function send(device: Renderer, job: Job) {
  if (job.action === 'stop') {
    await soap(device, 'Stop');
    return {};
  }
  if (job.action === 'pause') {
    await soap(device, 'Pause');
    return {};
  }
  if (job.action === 'cast') {
    const mime = /\.mp4(?:[?#]|$)/i.test(job.url) ? 'video/mp4' : 'application/vnd.apple.mpegurl';
    const meta =
      '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ' +
      'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
      '<item id="0" parentID="-1" restricted="1"><dc:title>' +
      esc(job.title) +
      '</dc:title>' +
      '<upnp:class>object.item.videoItem</upnp:class><res protocolInfo="http-get:*:' +
      mime +
      ':*">' +
      esc(job.url) +
      '</res></item></DIDL-Lite>';
    await soap(device, 'SetAVTransportURI', { CurrentURI: job.url, CurrentURIMetaData: meta });
  }
  await soap(device, 'Play', { Speed: '1' });
  let state = '';
  for (let i = 0; i < 3; ++i) {
    await new Promise((done) => setTimeout(done, 320));
    try {
      state = await soap(device, 'GetTransportInfo');
    } catch {
      break;
    }
    if (!state || state === 'PLAYING' || state === 'PAUSED_PLAYBACK') break;
  }
  let seek = true;
  if (state === 'PLAYING' && job.action === 'cast' && job.seconds >= 5) {
    const seconds = Math.floor(job.seconds);
    const pos = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
      .map((n) => String(n).padStart(2, '0'))
      .join(':');
    try {
      await soap(device, 'Seek', { Unit: 'REL_TIME', Target: pos });
    } catch {
      seek = false;
    }
  }
  return { playing: state === 'PLAYING', seek };
}

const busy = new Set<string>();
export async function control(id: string, job: Job) {
  const device = receivers.get(id);
  if (!device || Date.now() - device.seen > 4 * 3600000 || busy.has(id)) throw Error('Unavailable');
  busy.add(id);
  try {
    return await send(device, job);
  } finally {
    busy.delete(id);
  }
}
