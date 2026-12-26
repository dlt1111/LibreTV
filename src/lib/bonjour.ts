import { randomInt } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { getServers } from 'node:dns';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';

// DNS-SD via the container's local resolver. Some virtual networks forward
// .local DNS queries while ordinary SSDP multicast does not cross the bridge.
// DNS-SD instance labels are UTF-8 (including spaces and dots), not IDNA names.
// A media record alone can be a laptop, phone, or speaker. Use a coarse
// display marker; never persist model strings or instance labels.
const screenName =
  /(?:电视|電視|智慧屏|投影|television|projector|(?:^|[\s._-])(?:smart[\s_-]*)?tv(?:$|[\s._0-9-]))/i;
const screenModel = /(?:tv|television|projector|电视|電視|投影)/i;
const modelMarker = '@display-model';
const serviceTypes = [
  '_airplay._tcp.local',
  '_googlecast._tcp.local',
  '_androidtvremote2._tcp.local',
  '_dlna._tcp.local',
  '_mediarenderer._tcp.local',
  '_upnp._tcp.local',
] as const;
const privateIP = (s: string) =>
  isIPv4(s) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(s);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const serviceOf = (name: string) =>
  serviceTypes.find(
    (kind) => name.length > kind.length + 1 && name.toLowerCase().endsWith('.' + kind)
  );
type Type = 12 | 33 | 1 | 16; // PTR, SRV, A, TXT
type Query = (key: string, type: Type) => Promise<string[]>;

export function question(key: string, type: Type, id: number) {
  const kind = serviceOf(key);
  const labels = kind ? [key.slice(0, -kind.length - 1), ...kind.split('.')] : key.split('.');
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(256, 2);
  header.writeUInt16BE(1, 4);
  const parts = labels.map((s) => {
    const label = Buffer.from(s);
    if (!label.length || label.length > 63 || /[\x00-\x1f]/.test(s))
      throw Error('bad DNS-SD label');
    return Buffer.concat([Buffer.from([label.length]), label]);
  });
  return Buffer.concat([header, ...parts, Buffer.from([0, 0, type, 0, 1])]);
}

export function answers(packet: Buffer, id: number, key: string, type: Type): string[] {
  if (
    packet.length < 12 ||
    packet.length > 8192 ||
    packet.readUInt16BE(0) !== id ||
    (packet.readUInt16BE(2) & 0xfa0f) !== 0x8000 ||
    packet.readUInt16BE(4) !== 1
  )
    return [];
  function name(at: number) {
    const labels: string[] = [];
    let next = 0,
      bytes = 0;
    for (let n = 0; n < 64 && at < packet.length; n++) {
      const length = packet[at++];
      if (!length) return { next: next || at, value: labels.join('.') };
      if ((length & 192) === 192) {
        const ref = ((length & 63) << 8) | packet.readUInt8(at);
        if (ref < 12 || ref >= at - 1) throw Error('bad pointer');
        next ||= at + 1;
        at = ref;
        continue;
      }
      bytes += length + 1;
      if (length > 63 || at + length > packet.length || bytes > 254) throw Error('bad label');
      labels.push(packet.toString('utf8', at, at + length));
      at += length;
    }
    throw Error('bad name');
  }
  const result = new Set<string>();
  try {
    const q = name(12);
    if (
      !same(q.value, key) ||
      packet.readUInt16BE(q.next) !== type ||
      packet.readUInt16BE(q.next + 2) !== 1
    )
      return [];
    let at = q.next + 4;
    for (let i = 0; i < Math.min(40, packet.readUInt16BE(6)); i++) {
      const owner = name(at);
      at = owner.next;
      const kind = packet.readUInt16BE(at);
      const cls = packet.readUInt16BE(at + 2) & 0x7fff;
      const ttl = packet.readUInt32BE(at + 4);
      const size = packet.readUInt16BE(at + 8);
      at += 10;
      if (at + size > packet.length) return [];
      if (kind === type && cls === 1 && ttl && same(owner.value, key)) {
        if (type === 1 && size === 4) result.add([...packet.subarray(at, at + 4)].join('.'));
        if (type === 12 || (type === 33 && size > 6)) {
          const record = name(type === 33 ? at + 6 : at);
          if (record.next === at + size) {
            if (type === 12) result.add(record.value);
            else result.add(packet.readUInt16BE(at + 4) + ' ' + record.value);
          }
        }
        if (type === 16) {
          for (let pos = at; pos < at + size; ) {
            const n = packet[pos++];
            if (pos + n > at + size) return [];
            const field = packet.toString('utf8', pos, pos + n);
            if (/^(path|location)=/i.test(field)) result.add(field.slice(field.indexOf('=') + 1));
            if (
              /^(?:model|md|am)=/i.test(field) &&
              screenModel.test(field.slice(field.indexOf('=') + 1))
            )
              result.add(modelMarker);
            pos += n;
          }
        }
      }
      at += size;
    }
  } catch {
    return [];
  }
  return [...result];
}

function resolver(server: string): Query {
  return (key, type) =>
    new Promise((resolve) => {
      const id = randomInt(65536);
      const data = question(key, type, id);
      const socket = createSocket('udp4');
      let done = false;
      const end = (values: string[]) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          socket.close();
        } catch {
          /* no socket yet */
        }
        resolve(values);
      };
      const timer = setTimeout(() => end([]), 620);
      socket.on('error', () => end([]));
      socket.on('message', (packet) => {
        if (packet.length >= 12 && packet.readUInt16BE(0) === id)
          end(answers(packet, id, key, type));
      });
      socket.connect(53, server, () => {
        if (!done)
          socket.send(data, (err) => {
            if (err) end([]);
          });
      });
    });
}

// Legacy mDNS queries from an ephemeral port ask responders to unicast the
// reply with the original ID. This does not need UDP 5353 published by Docker.
const mdnsOn =
  (nic: string): Query =>
  (key, type) =>
    new Promise((resolve) => {
      const id = randomInt(1, 65536);
      const packet = question(key, type, id);
      packet.writeUInt16BE(0, 2);
      const socket = createSocket('udp4'),
        values = new Set<string>();
      let closed = false;
      const end = () => {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        try {
          socket.close();
        } catch {
          /* not bound */
        }
        resolve([...values]);
      };
      const timer = setTimeout(end, type === 12 ? 440 : 300);
      socket.on('error', end);
      socket.on('message', (data, peer) => {
        if (closed || peer.port !== 5353 || !privateIP(peer.address)) return;
        for (const s of answers(data, id, key, type)) {
          if (type !== 1 || s === peer.address) values.add(s);
          if (values.size >= 16) {
            end();
            break;
          }
        }
      });
      socket.bind(0, nic, () => {
        if (closed) return;
        try {
          socket.setMulticastInterface(nic);
          socket.setMulticastTTL(255);
          socket.send(packet, 5353, '224.0.0.251', (err) => {
            if (err) end();
          });
        } catch {
          end();
        }
      });
    });

function combinedResolver(server?: string): Query {
  const routes: Query[] = Object.values(networkInterfaces())
    .flatMap((values) => values || [])
    .filter((n) => !n.internal && privateIP(n.address))
    .slice(0, 4)
    .map((n) => mdnsOn(n.address));
  if (server) routes.push(resolver(server));
  return async (key, type) => {
    const results = await Promise.allSettled(routes.map((query) => query(key, type)));
    return [
      ...new Set(results.flatMap((r) => (r.status === 'fulfilled' && r.value ? r.value : []))),
    ];
  };
}

// DNS-SD yields hints, never playback targets. Only an AVTransport renderer
// verified by the UPnP description parser may appear in the device picker.
export type Hint = {
  ip: string;
  descriptions: string[];
  hosts: string[];
  rendererPorts?: number[];
  media?: boolean;
  screen?: boolean;
  label?: string;
};
const deviceTypes = new Set(['_dlna._tcp.local', '_mediarenderer._tcp.local', '_upnp._tcp.local']);

function descriptionPath(s: string) {
  // Only same-service, relative XML description paths. No arbitrary URLs,
  // credentials, queries, control paths or fragments from TXT.
  return (
    s === '/' ||
    (s.length <= 220 && /^\/[a-z0-9_./-]+\.xml$/i.test(s) && !s.includes('//') && !s.includes('..'))
  );
}

export async function bonjourHints(query?: Query): Promise<Hint[]> {
  const server = getServers().find((ip) => privateIP(ip) || (isIPv4(ip) && ip.startsWith('127.')));
  const ask = query ?? combinedResolver(server);
  const lists = await Promise.all(
    serviceTypes.map(async (kind) => {
      const names = await ask(kind, 12).catch(() => []);
      return [...new Set(names.filter((n) => serviceOf(n) === kind))].slice(0, 12);
    })
  );
  // Give each advertised protocol a turn even in rooms with many receivers.
  const items: string[] = [];
  for (let n = 0; n < 12; n++) for (const list of lists) if (list[n]) items.push(list[n]);
  const addresses = new Map<string, Promise<string[]>>();
  const results = await Promise.allSettled(
    items.slice(0, 24).map(async (instance) => {
      const kind = serviceOf(instance)!;
      const direct = deviceTypes.has(kind);
      const [records, txt] = await Promise.all([
        ask(instance, 33),
        ask(instance, 16).catch((): string[] => []),
      ]);
      const match = records
        .map((s) => /^(\d{1,5}) ([a-z0-9_-]{1,63}\.local)$/i.exec(s))
        .find((m) => m && +m[1] > 0 && +m[1] <= 65535);
      if (!match) return [];
      const port = Number(match[1]),
        host = match[2].toLowerCase();
      if (!addresses.has(host)) addresses.set(host, ask(host, 1));
      const ips = await addresses.get(host)!;
      const label = instance.slice(0, -kind.length - 1);
      const screen =
        kind === '_mediarenderer._tcp.local' ||
        kind === '_dlna._tcp.local' ||
        (screenName.test(label) &&
          (kind === '_androidtvremote2._tcp.local' ||
            ((kind === '_airplay._tcp.local' || kind === '_googlecast._tcp.local') &&
              txt.includes(modelMarker))));
      const paths = txt.filter((v) => v !== modelMarker);
      const path =
        paths.find(descriptionPath) ??
        (!paths.length && kind !== '_upnp._tcp.local' ? '/' : undefined);
      return ips
        .filter(privateIP)
        .slice(0, 2)
        .map(
          (ip): Hint => ({
            ip,
            hosts: [host],
            ...(direct ? { rendererPorts: [port] } : {}),
            ...(screen
              ? { screen: true, label: label.replace(/[\x00-\x1f]/g, ' ').slice(0, 70) }
              : {}),
            ...(kind !== '_upnp._tcp.local' ? { media: true } : {}),
            descriptions: direct && path ? ['http://' + ip + ':' + port + path] : [],
          })
        );
    })
  );
  const merged = new Map<string, Hint>();
  for (const result of results) {
    if (result.status !== 'fulfilled') continue;
    for (const item of result.value) {
      const old = merged.get(item.ip);
      if (!old) merged.set(item.ip, item);
      else {
        old.hosts = [...new Set([...old.hosts, ...item.hosts])];
        if (item.media) old.media = true;
        if (item.screen) {
          old.screen = true;
          old.label ??= item.label;
        }
        if (item.rendererPorts)
          old.rendererPorts = [...new Set([...(old.rendererPorts ?? []), ...item.rendererPorts])];
        old.descriptions = [...new Set([...old.descriptions, ...item.descriptions])];
      }
    }
  }
  return [...merged.values()].slice(0, 16);
}
