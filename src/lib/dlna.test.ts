import { expect, it } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { describe as renderer, endpoint, locationFor, send, searches, candidates } from './dlna';

const ip = '192.168.1.5';
const root = new URL('http://192.168.1.5:9999/desc.xml');
const service = 'urn:schemas-upnp-org:service:AVTransport:1';
const xml =
  '<root xmlns="urn:schemas-upnp-org:device-1-0"><device>' +
  '<friendlyName>Living &amp; Dining</friendlyName><deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>' +
  '<serviceList><service><serviceType>' +
  service +
  '</serviceType><controlURL>/control</controlURL></service></serviceList></device></root>';
it('binds SSDP and XML addresses to the responding TV', () => {
  const supply =
    'HTTP/1.1 200 OK\r\nST: urn:schemas-upnp-org:device:MediaRenderer:1\r\nLOCATION: ' +
    root.href +
    '\r\n\r\n';
  expect(locationFor(supply, ip)?.href).toBe(root.href);
  expect(locationFor(supply, '192.168.1.4')).toBeUndefined();
  expect(renderer(xml, root)).toEqual({
    name: 'Living & Dining',
    control: new URL('/control', root),
    service,
  });
  expect(() => renderer(xml.replace('/control', 'http://192.168.1.10/control'), root)).toThrow();
  expect(() => renderer('<!DOCTYPE root>' + xml, root)).toThrow();
  for (const s of [
    'https://example.org/',
    'http://127.0.0.1',
    'http://169.254.0.1',
    'http://10.0.0.4@other.com/',
  ])
    expect(() => endpoint(s)).toThrow();
});

it('sends a playable URI to an isolated receiver, then plays and seeks, without sending cookies', async () => {
  const seen: string[] = [],
    messages: string[] = [],
    cookies: unknown[] = [];
  const server = createServer((req, res) => {
    const name = String(req.headers.soapaction).split('#')[1].slice(0, -1);
    cookies.push(req.headers.cookie);
    seen.push(name);
    let text = '';
    req.on('data', (part) => (text += part));
    req.on('end', () => {
      messages.push(text);
      res.writeHead(200, { 'Content-Type': 'text/xml' });
      res.end('<Response><CurrentTransportState>PLAYING</CurrentTransportState></Response>');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw Error('no address');
    const dev = {
      name: 'Test',
      service,
      control: new URL('http://127.0.0.1:' + addr.port + '/test'),
    };
    expect(
      await send(dev, {
        action: 'cast',
        url: 'https://example.org/v.m3u8?x=1&y=2',
        title: 'A < B & C',
        seconds: 63,
      })
    ).toEqual({ playing: true, seek: true });
    await send(dev, { action: 'pause' });
    await send(dev, { action: 'resume' });
    await send(dev, { action: 'stop' });
    expect(seen).toEqual([
      'SetAVTransportURI',
      'Play',
      'GetTransportInfo',
      'Seek',
      'Pause',
      'Play',
      'GetTransportInfo',
      'Stop',
    ]);
    expect(messages[0]).toContain(
      '<CurrentURI>https://example.org/v.m3u8?x=1&amp;y=2</CurrentURI>'
    );
    expect(messages[0]).toContain('A &amp;lt; B &amp;amp; C');
    expect(messages[3]).toContain('00:01:03');
    expect(cookies.every((v) => v === undefined)).toBe(true);
  } finally {
    server.close();
  }
});

it('accepts device and service replies at arbitrary advertised paths, not unrelated services', () => {
  const reply =
    'HTTP/1.1 200 OK\r\nST: urn:schemas-upnp-org:service:AVTransport:2\r\nLOCATION: ' +
    root.href +
    '\r\n\r\n';
  expect(locationFor(reply, ip)?.href).toBe(root.href);
  expect(locationFor(reply.replace('AVTransport', 'ContentDirectory'), ip)).toBeUndefined();
  expect(searches().every((m) => m.includes('MX: 1'))).toBe(true);
  expect(searches(ip).some((m) => m.includes('HOST: ' + ip + ':1900'))).toBe(true);
  expect(
    searches(ip).some((m) => m.includes('HOST: 239.255.255.250:1900') && m.includes('ST: ssdp:all'))
  ).toBe(true);
  expect(searches(ip).some((m) => m.includes('MX: 1'))).toBe(true);
  expect(searches(ip).some((m) => !m.includes('MX:'))).toBe(true);
  const hint = { ip, hosts: ['receiver.local'], descriptions: [] };
  expect(candidates([root, root], [hint]).map((u) => u.href)).toEqual([root.href]);
  expect(candidates([], [hint]).map((u) => u.href)).toEqual([]);
  expect(candidates([], [{ ...hint, descriptions: ['http://10.11.12.13:9111/a.xml'] }])).toEqual(
    []
  );
});
it('requires AVTransport within the same renderer, including embedded devices', () => {
  const tv = xml.slice(xml.indexOf('<device>'), xml.indexOf('</root>'));
  const outer = (devices: string) =>
    '<root><device><deviceType>urn:schemas-upnp-org:device:Basic:1</deviceType><deviceList>' +
    devices +
    '</deviceList></device></root>';
  expect(renderer(outer(tv), root).control.href).toBe('http://192.168.1.5:9999/control');
  expect(() =>
    renderer(
      outer(tv.replace('MediaRenderer', 'MediaServer') + tv.replace('AVTransport', 'Other')),
      root
    )
  ).toThrow();
  expect(() => renderer(xml.replace('MediaRenderer', 'MediaServer'), root)).toThrow();
  expect(() => renderer('<html><title>AirPlay</title></html>', root)).toThrow();
});

import { remember, keyOf, combine } from './discovery-store';

it('learns only a verified device, handles a changed IP, prefers and learns later port announcements', () => {
  const rendererA = renderer(xml.replace('<device>', '<device><UDN>uuid:receiver-42</UDN>'), root);
  expect(rendererA.identity).toBe(keyOf('uuid:receiver-42'));
  const hints = [{ ip, hosts: ['living.local'], descriptions: [] }];
  const initial = new URL('http://' + ip + ':53870/tv/root.xml');
  const state = remember([], hints, initial, rendererA.identity);
  expect(state[0]).toMatchObject({ port: 53870, path: '/tv/root.xml' });
  expect(JSON.stringify(state)).not.toContain(ip);
  expect(JSON.stringify(state)).not.toContain('living.local');
  const next = [{ ...hints[0], ip: '192.168.1.60' }];
  const found = combine([], next, state);
  expect(found[0].url.href).toBe('http://192.168.1.60:53870/tv/root.xml');
  expect(found[0].expected).toBe(rendererA.identity);
  const other = new URL('http://192.168.1.60:34545/music/renderer.xml');
  expect(combine([other], next, state).map((i) => i.url.href)).toEqual([other.href]);
  const learned = remember(state, next, other, rendererA.identity);
  expect(learned).toHaveLength(1);
  expect(combine([], next, learned)[0].url.href).toEqual(other.href);
});
it('never guesses ports from an IP, a new device name, missing UDN, stale data or unsafe paths', () => {
  const hint = { ip, hosts: ['receiver.local'], descriptions: [] };
  expect(combine([], [hint], [])).toEqual([]);
  expect(remember([], [hint], root)).toEqual([]);
  const entries = remember([], [hint], root, keyOf('uuid:fake'));
  expect(combine([], [], entries)).toEqual([]);
  expect(combine([], [{ ...hint, hosts: ['other.local'] }], entries)).toEqual([]);
  expect(combine([], [hint], [{ ...entries[0], time: 0 }])).toEqual([]);
  expect(combine([], [hint], [{ ...entries[0], path: '//other.host/' }])).toEqual([]);
  expect(remember([], [hint], new URL('/desc?token=private', root), keyOf('uuid:fake'))).toEqual(
    []
  );
});

import { parseInput } from './manual-devices';
import { destination, receiveNotice, notices } from './dlna-net';
it('allows explicit local targets and rejects ambiguous, public or unsafe input', () => {
  expect(parseInput(ip)).toEqual({ ip });
  expect(parseInput(ip + ':9999/desc.xml').url?.href).toEqual(root.href);
  expect(parseInput('http://[fd01::ac]:8123/device').url?.hostname).toBe('[fd01::ac]');
  for (const raw of [
    '127.0.0.1:123',
    '192.168.1.255',
    '169.254.169.254',
    '192.168.1.5:65536',
    'localhost',
    'http://192.168.1.5:0',
    'http://192.168.1.5:9000/a/../b',
    'http://0xc0a80105/',
    'https://192.168.1.5/x',
    '192.168.1.5//x',
    '192.168.1.5/%2e',
    '192.168.1.5?x=1',
    '[fe80::ab]',
    '[::ffff:192.168.1.5]',
    '192.168.1.5@10.0.0.1',
    'http://8.8.8.8',
    '10.1.1.1#x',
    undefined,
  ])
    expect(() => parseInput(raw)).toThrow();
});
it('supports multicast v6, broadcast and scoped link-local targets', () => {
  expect(searches('ff02::c').every((s) => s.includes('HOST: [ff02::c]:1900'))).toBe(true);
  expect(searches('255.255.255.255').some((s) => s.includes('ST: ssdp:all'))).toBe(true);
  const link = 'http://[fe80::ac]:8123/device';
  expect(() => endpoint(link)).toThrow();
  const scoped = endpoint(link, 'fe80::ac%eth0', undefined, 'eth0');
  expect(destination(renderer(xml, scoped).control)).toBe('fe80::ac%eth0');
  expect(() => endpoint(link, 'fe80::ad', undefined, 'eth0')).toThrow();
});
it('limits the passive cache to matching receivers, handles updates and withdrawal', () => {
  const msg = [
    'NOTIFY * HTTP/1.1',
    'NT: ' + service,
    'NTS: ssdp:alive',
    'USN: uuid:fake::' + service,
    'CACHE-CONTROL: max-age=300',
    'LOCATION: ' + root.href,
    '',
    '',
  ].join('\r\n');
  receiveNotice(msg, '192.168.1.8');
  receiveNotice(msg.replace('AVTransport', 'MediaServer'), ip);
  expect(notices()).toEqual([]);
  receiveNotice(msg, ip);
  receiveNotice(msg.replace('alive', 'update'), ip);
  expect(notices().map((u) => u.href)).toEqual([root.href]);
  receiveNotice(msg.replace('alive', 'byebye'), ip);
  expect(notices()).toEqual([]);
  receiveNotice(msg.replace('300', '0'), ip);
  expect(notices()).toEqual([]);
});

import { resolveRenderer } from './renderer-address';

const noOffers = async () => ({ urls: [], hints: [] });
it('prefers discovery, rejects other hosts, and stops before compatibility requests', async () => {
  const requested: string[] = [];
  const found = await resolveRenderer(
    ip,
    async () => ({ urls: [new URL('http://10.4.4.4:9898/'), root], hints: [] }),
    async (u) => {
      requested.push(u.href);
      return renderer(xml, u);
    }
  );
  expect(requested).toEqual([root.href]);
  expect(found?.method).toBe('announced');
});
it('uses fresh Bonjour descriptions and accepts dynamically advertised renderer ports without paths', async () => {
  const dynamic = 'http://' + ip + ':58321/description.xml';
  const srv = { ip, hosts: ['media.local'], descriptions: [], rendererPorts: [58321] };
  const verify = async (u: URL) => {
    expect(u.port).toBe('58321');
    return renderer(u.href === dynamic ? xml : '<html/>', u);
  };
  const found = await resolveRenderer(ip, async () => ({ urls: [], hints: [srv] }), verify);
  expect(found?.method).toBe('path');
  expect(found?.result.name).toBe('Living & Dining');
  expect(
    (
      await resolveRenderer(
        ip,
        async () => ({ urls: [], hints: [{ ...srv, descriptions: [dynamic] }] }),
        verify
      )
    )?.method
  ).toBe('announced');
});
it('limits fallback to explicit private IP and real rendering devices, and stops after success', async () => {
  const requests: string[] = [];
  let active = 0,
    peak = 0;
  const found = await resolveRenderer(ip, noOffers, async (u) => {
    requests.push(u.href);
    peak = Math.max(++active, peak);
    await new Promise((r) => setTimeout(r, 4));
    active--;
    return renderer(
      u.pathname === '/dmr/ddd.xml' ? xml : xml.replace('MediaRenderer', 'MediaServer'),
      u
    );
  });
  expect(found?.method).toBe('compatibility');
  expect(found?.result.control.href).toBe('http://' + ip + ':55000/control');
  expect(peak).toBeLessThanOrEqual(2);
  expect(requests.length).toBeLessThanOrEqual(4);
  expect(requests.every((u) => new URL(u).hostname === ip)).toBe(true);
});
it('keeps full URLs exact and limits explicit port lookup to the entered port', async () => {
  const visited: string[] = [];
  const verify = async (u: URL) => {
    visited.push(u.href);
    return renderer(u.pathname === '/device.xml' ? xml : '<html/>', u);
  };
  const reject = async () => {
    throw Error('should not discover');
  };
  expect(await resolveRenderer(root.href, reject, verify)).toBeUndefined();
  expect(visited).toEqual([root.href]);
  const found = await resolveRenderer(ip + ':9999', reject, verify);
  expect(found?.result.name).toBe('Living & Dining');
  expect(visited.every((u) => new URL(u).port === '9999')).toBe(true);
});
it('never broadens a failed lookup to another host or enumerates ports', async () => {
  const visited: string[] = [];
  const verify = async (u: URL) => {
    visited.push(u.href);
    throw Error('not a renderer');
  };
  await expect(resolveRenderer('8.8.8.8', noOffers, verify)).rejects.toThrow();
  expect(visited).toHaveLength(0);
  expect(await resolveRenderer(ip, noOffers, verify)).toBeUndefined();
  expect(visited.length).toBeLessThanOrEqual(10);
  expect(visited.every((u) => new URL(u).hostname === ip)).toBe(true);
  expect(new Set(visited).size).toBe(visited.length);
});

it('verifies changing root descriptions only on a matched Bonjour media receiver', async () => {
  const hints = [{ ip, hosts: ['tv.local'], descriptions: [], media: true }];
  const actual: string[] = [];
  const found = await resolveRenderer(
    ip,
    async () => ({ urls: [], hints }),
    async (u) => {
      if (u.pathname === '/') actual.push(u.href);
      return renderer(u.port === '1026' ? xml : '<html/>', u);
    }
  );
  expect(found?.method).toBe('dynamic');
  expect(found?.result.control.port).toBe('1026');
  expect(actual.length).toBeLessThanOrEqual(4);
  expect(actual.every((s) => new URL(s).hostname === ip)).toBe(true);
  for (const hint of [
    { ...hints[0], ip: '192.168.1.6' },
    { ...hints[0], media: false },
  ]) {
    const checked: string[] = [];
    await resolveRenderer(
      ip,
      async () => ({ urls: [], hints: [hint] }),
      async (u) => {
        checked.push(u.pathname);
        throw Error();
      }
    );
    expect(checked).not.toContain('/');
  }
});
it('cancels lookup as soon as the user leaves the dialog', async () => {
  const ctrl = new AbortController();
  const hints = [{ ip, hosts: ['screen.local'], descriptions: [], media: true }];
  let attempted = 0;
  await expect(
    resolveRenderer(
      ip,
      async () => ({ urls: [], hints }),
      async (u) => {
        if (u.pathname === '/') {
          attempted++;
          ctrl.abort();
        }
        throw Error();
      },
      ctrl.signal
    )
  ).rejects.toThrow();
  expect(attempted).toBeLessThanOrEqual(2);
});

import { candidatesForRecovery, autoChoice, repairManual } from './tv-recovery';
const screen = {
  ip,
  hosts: ['theatre.local'],
  screen: true,
  media: true,
  label: 'Main TV',
  descriptions: [],
};
const udn = keyOf('uuid:primary');
const savedTV = { id: 'saved1', name: 'Main TV', address: root.href, identity: udn };
it('offers one confident display and skips audio-only devices, active TVs and ambiguous screens', () => {
  const speaker = { ...screen, screen: false, ip: '192.168.1.10' };
  const second = { ...screen, ip: '192.168.1.11', hosts: ['den.local'] };
  expect(candidatesForRecovery([speaker], [], [], [])).toEqual([]);
  const one = candidatesForRecovery([speaker, screen], [], [], []);
  expect(autoChoice(one, 0)?.hint.ip).toBe(ip);
  expect(autoChoice(one, 1)).toBeUndefined();
  expect(autoChoice(candidatesForRecovery([screen, second], [], [], []), 0)).toBeUndefined();
  expect(candidatesForRecovery([screen], [], [], [{ url: root, identity: udn }])).toEqual([]);
});
it('prioritizes known UDN even on a new IP, rejects conflicting identities', () => {
  const state = remember([], [screen], root, udn);
  const moved = { ...screen, screen: false, ip: '192.168.1.33' };
  const options = candidatesForRecovery(
    [moved, { ...screen, hosts: ['other.local'] }],
    state,
    [],
    []
  );
  const choice = autoChoice(options, 0);
  expect(choice?.hint.ip).toBe(moved.ip);
  expect(choice?.expected).toBe(udn);
  expect(
    candidatesForRecovery([screen], state, [{ ...savedTV, identity: keyOf('uuid:other') }], [])
  ).toEqual([]);
  expect(candidatesForRecovery([moved], state, [], [{ identity: udn, url: root }])).toEqual([]);
});
it('repairs only a verified saved device and leaves unsafe or different URLs alone', () => {
  const rows = [savedTV];
  const other = { url: new URL('http://192.168.1.7:1692/'), identity: udn, name: 'Main TV' };
  expect(repairManual(rows, [{ ...other, identity: 'unknown' }])).toBe(rows);
  expect(repairManual(rows, [{ ...other, url: new URL('http://127.0.0.1/') }])).toBe(rows);
  expect(repairManual(rows, [other])[0]).toEqual({ ...savedTV, address: other.url.href });
  expect(rows[0].address).toBe(root.href);
});
