import { createSocket, type Socket } from 'node:dgram';
import { isIPv4, isIPv6 } from 'node:net';
import { networkInterfaces } from 'node:os';

const multicast = '239.255.255.250',
  broadcast = '255.255.255.255',
  multicast6 = 'ff02::c';
const renderer = 'urn:schemas-upnp-org:device:MediaRenderer:1';
const transport = 'urn:schemas-upnp-org:service:AVTransport:1';
const nativeScopes = new WeakMap<URL, string>();
function literal(s: string) {
  return s.replace(/^\[|\]$/g, '');
}
function canonical(s: string) {
  const a = literal(s).split('%')[0];
  return isIPv6(a) ? literal(new URL('http://[' + a + ']/').hostname) : a;
}
export const linkLocal = (ip: string) => /^fe[89ab][0-9a-f]:/i.test(literal(ip));
export function privateHost(value: string) {
  const ip = canonical(value);
  if (isIPv4(ip))
    return /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(ip) && !/\.(0|255)$/.test(ip);
  return isIPv6(ip) && (/^f[cd][0-9a-f]{2}:/i.test(ip) || linkLocal(ip));
}
export function ipv6Scope(url: URL) {
  return nativeScopes.get(url);
}
export function destination(url: URL) {
  const scope = ipv6Scope(url);
  return literal(url.hostname) + (scope ? '%' + scope : '');
}
export function serviceKey(u: URL) {
  return u.href + '|' + (ipv6Scope(u) ?? '');
}

// Never take a zone ID or a second target host from an untrusted advertisement.
// The outgoing network interface for link-local IPv6 is derived from reception.
export function endpoint(raw: string, peer?: string, base?: URL, iface?: string) {
  if (/[\x00-\x1f\\]/.test(raw)) throw Error('Invalid address');
  const input = raw.replace(/^(http:\/\/\[[0-9a-f:]+)%(?:25)?[a-z0-9_.-]+\]/i, '$1]');
  const url = new URL(input, base);
  const addr = canonical(url.hostname);
  if (
    url.protocol !== 'http:' ||
    url.username ||
    url.password ||
    url.hash ||
    url.port === '0' ||
    !privateHost(addr) ||
    (peer && canonical(peer) !== addr)
  )
    throw Error('Invalid renderer URL');
  if (linkLocal(addr)) {
    const scope = iface || (base && ipv6Scope(base));
    if (!scope || !/^[a-z0-9_.-]+$/i.test(scope)) throw Error('Missing IPv6 scope');
    nativeScopes.set(url, scope);
  }
  return url;
}
export function searches(host = multicast) {
  const group = host === multicast || host === multicast6 || host === broadcast;
  const dst = host === broadcast ? multicast : isIPv6(host) ? '[' + host + ']' : host;
  const packet = (target: string, mx: boolean) =>
    [
      'M-SEARCH * HTTP/1.1',
      'HOST: ' + dst + ':1900',
      'MAN: "ssdp:discover"',
      ...(mx ? ['MX: 1'] : []),
      'ST: ' + target,
      '',
      '',
    ].join('\r\n');
  if (group)
    return (host === broadcast ? ['ssdp:all', renderer] : [renderer, transport, 'ssdp:all']).map(
      (t) => packet(t, true)
    );
  return [
    packet(renderer, false),
    packet(transport, false),
    packet('upnp:rootdevice', false),
    packet(renderer, true),
    packet('ssdp:all', true).replace('HOST: ' + dst + ':', 'HOST: ' + multicast + ':'),
  ];
}
const targetType = /^urn:schemas-upnp-org:(?:device:MediaRenderer|service:AVTransport):\d+$/i;
function field(message: string, key: string) {
  return new RegExp('^' + key + ':[ \\t]*([^\\r\\n]*)', 'im').exec(message)?.[1]?.trim();
}
export function locationFor(message: string, peer: string, iface?: string) {
  if (message.length > 8192 || !privateHost(peer)) return;
  if (/^NOTIFY \* HTTP\/1\.[01]\r?\n/i.test(message)) {
    if (
      !/^ssdp:(?:alive|update)$/i.test(field(message, 'NTS') || '') ||
      !targetType.test(field(message, 'NT') || '')
    )
      return;
  } else {
    const st = field(message, 'ST') || '';
    if (
      !/^HTTP\/1\.[01] 200\b/i.test(message) ||
      (!targetType.test(st) && !/^upnp:rootdevice$/i.test(st))
    )
      return;
  }
  const raw = field(message, 'LOCATION');
  if (!raw || raw.length > 1500 || !/^http:\/\//i.test(raw)) return;
  try {
    return endpoint(raw, peer, undefined, iface);
  } catch {
    return;
  }
}

type Nic = { name: string; ip: string; v6: boolean; index?: number };
function interfaces(): Nic[] {
  const out: Nic[] = [];
  for (const [name, ips] of Object.entries(networkInterfaces())) {
    const found = new Set<string>();
    for (const it of ips || []) {
      if (it.internal || found.has(it.family) || (it.family === 'IPv4' && !privateHost(it.address)))
        continue;
      if (
        it.family === 'IPv6' &&
        !linkLocal(it.address) &&
        ips?.some((i) => i.family === 'IPv6' && linkLocal(i.address))
      )
        continue;
      found.add(it.family);
      out.push({
        name,
        ip: canonical(it.address),
        v6: it.family === 'IPv6',
        index: it.family === 'IPv6' ? it.scopeid : undefined,
      });
    }
  }
  return out.slice(0, 12);
}
function stop(sock: Socket) {
  try {
    sock.close();
  } catch {
    /* bind failed */
  }
}

// Listen only after authenticated discovery starts. No HTTP fetch on NOTIFY.
// The receiver must still serve a valid description during a user lookup.
const announcements = new Map<string, { url: URL; expires: number; usn: string }>();
const listeners = new Map<string, Socket>();
export function receiveNotice(msg: string, peer: string, iface?: string) {
  if (msg.length > 8192 || !/^NOTIFY \* HTTP\/1\.[01]\r?\n/i.test(msg) || !privateHost(peer))
    return;
  const usn = (field(msg, 'USN') || '').split('::')[0].slice(0, 150);
  if (/^ssdp:byebye$/i.test(field(msg, 'NTS') || '')) {
    for (const [k, a] of announcements)
      if (usn && a.usn === usn && canonical(a.url.hostname) === canonical(peer))
        announcements.delete(k);
    return;
  }
  const url = locationFor(msg, peer, iface);
  if (!url) return;
  const age = Number(/max-age\s*=\s*(\d+)/i.exec(field(msg, 'CACHE-CONTROL') || '')?.[1] ?? 180);
  const key = serviceKey(url);
  announcements.delete(key);
  if (age) announcements.set(key, { url, usn, expires: Date.now() + Math.min(age, 1800) * 1000 });
  if (announcements.size > 48) announcements.delete(announcements.keys().next().value!);
}
export function notices() {
  const out: URL[] = [];
  for (const [k, item] of announcements) {
    if (item.expires <= Date.now()) announcements.delete(k);
    else out.push(item.url);
  }
  return out;
}
function listen(nics: Nic[], v6: boolean) {
  if (!nics.length) return;
  const label = v6 ? 'udp6' : 'udp4';
  if (listeners.has(label)) return;
  const s = createSocket({ type: label, reuseAddr: true, ipv6Only: v6 });
  listeners.set(label, s);
  const close = () => {
    listeners.delete(label);
    stop(s);
  };
  s.on('error', close);
  s.on('message', (buf, peer) => {
    if (buf.length > 8192) return;
    const zone = peer.address.split('%')[1];
    const iface = v6
      ? nics.find((n) => n.name === zone || (n.index && String(n.index) === zone))?.name ||
        (nics.length === 1 ? nics[0].name : undefined)
      : undefined;
    receiveNotice(buf.toString(), peer.address, iface);
  });
  s.bind(1900, v6 ? '::' : '0.0.0.0', () => {
    let joined = false;
    for (const nic of nics) {
      try {
        s.addMembership(v6 ? multicast6 : multicast, v6 ? '::%' + nic.name : nic.ip);
        joined = true;
      } catch {
        /* next interface */
      }
    }
    if (!joined) close();
    else s.unref();
  });
}
function query(nic: Nic | undefined, peers?: string[]): Promise<URL[]> {
  const v6 = nic?.v6 ?? false;
  const targets = peers
    ? [...new Set(peers.filter((ip) => isIPv4(ip) && privateHost(ip)))].slice(0, 16)
    : v6
      ? [multicast6]
      : [multicast, broadcast];
  if (!targets.length) return Promise.resolve([]);
  return new Promise((resolve) => {
    const s = createSocket(v6 ? 'udp6' : 'udp4');
    const seen = new Map<string, URL>();
    let done = false;
    const delayed: NodeJS.Timeout[] = [];
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const t of delayed) clearTimeout(t);
      stop(s);
      resolve([...seen.values()]);
    }
    const timer = setTimeout(finish, peers ? 1850 : 2000);
    s.on('error', finish);
    s.on('message', (b, peer) => {
      if (done || b.length > 8192 || seen.size >= 24 || (peers && !targets.includes(peer.address)))
        return;
      const url = locationFor(b.toString(), peer.address, nic?.name);
      if (url) seen.set(serviceKey(url), url);
    });
    const binding = !nic
      ? '0.0.0.0'
      : v6
        ? nic.ip + (linkLocal(nic.ip) ? '%' + nic.name : '')
        : nic.ip;
    s.bind(0, binding, () => {
      if (done) return;
      try {
        if (nic) {
          s.setMulticastInterface(v6 ? '::%' + nic.name : nic.ip);
          s.setMulticastTTL(2);
          if (!v6) s.setBroadcast(true);
        }
        for (const target of targets)
          for (const message of searches(target)) {
            const send = () => {
              if (done) return;
              try {
                s.send(message, 1900, target + (v6 ? '%' + nic?.name : ''), () => {});
              } catch {
                /* optional path unavailable */
              }
            };
            if (peers && message.includes('MX:')) delayed.push(setTimeout(send, 320));
            else send();
          }
      } catch {
        finish();
      }
    });
  });
}
export async function directSearch(ips: string[]) {
  return query(undefined, ips);
}
export async function multicastSearch() {
  const nics = interfaces();
  for (const v6 of [false, true]) {
    try {
      listen(
        nics.filter((n) => n.v6 === v6),
        v6
      );
    } catch {
      /* active search can still work */
    }
  }
  const results = await Promise.allSettled(nics.map((n) => query(n)));
  return results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
}
