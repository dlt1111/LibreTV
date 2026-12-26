import { expect, it } from 'vitest';
import { answers, bonjourHints, question } from './bonjour';

const service = '_airplay._tcp.local';
const tv = '二楼.客厅.' + service;
it('round trips Chinese labels and compressed replies, rejects a loop or spoof', () => {
  const q = question(service, 12, 42);
  q[2] = 0x81;
  q[3] = 0x80;
  q[7] = 1;
  const tag = Buffer.from('二楼.客厅');
  const response = Buffer.concat([
    q,
    Buffer.from([192, 12, 0, 12, 0, 1, 0, 0, 0, 30, 0, tag.length + 3, tag.length]),
    tag,
    Buffer.from([192, 12]),
  ]);
  expect(answers(response, 42, service, 12)).toEqual([tv]);
  expect(answers(response, 43, service, 12)).toEqual([]);
  expect(answers(response, 42, '_wrong._tcp.local', 12)).toEqual([]);
  expect(answers(response.subarray(0, -1), 42, service, 12)).toEqual([]);
  expect(question(tv, 33, 0)[12]).toBe(tag.length);
  response[q.length + 1] = q.length;
  expect(answers(response, 42, service, 12)).toEqual([]);
});

it('has no name or vendor requirement and merges multiple announcements per receiver', async () => {
  let ips = ['192.168.1.42', '127.0.0.1', '169.254.1.2', '203.0.113.15'];
  const ask = async (key: string, t: number) => {
    if (t === 12 && key === service) return [tv, tv, 'wrong.other.local', 'Extra.' + service];
    if (t === 12 && key === '_googlecast._tcp.local') return ['Unknown display.' + key];
    if (t === 12 && key === '_androidtvremote2._tcp.local') return ['TV.' + key];
    if (t === 33 && key === 'Extra.' + service) return ['80 outside.example'];
    if (t === 33 && key.startsWith('TV.')) return ['6466 tv.local'];
    if (t === 33) return ['7711 example.local'];
    if (t === 1 && key === 'example.local') return ips;
    if (t === 1 && key === 'tv.local') return ['10.2.3.5'];
    return [];
  };
  expect(await bonjourHints(ask)).toEqual([
    { ip: '192.168.1.42', hosts: ['example.local'], descriptions: [], media: true },
    {
      ip: '10.2.3.5',
      hosts: ['tv.local'],
      descriptions: [],
      media: true,
      screen: true,
      label: 'TV',
    },
  ]);
  ips = ['10.11.1.25'];
  expect((await bonjourHints(ask))[0].ip).toBe('10.11.1.25');
  ips = [];
  expect(await bonjourHints(ask)).toHaveLength(1);
  expect(await bonjourHints(async () => [])).toEqual([]);
});
it('respects advertised DLNA ports and XML paths, refuses external TXT locations', async () => {
  let path = '/desc/MediaRenderer.xml';
  const ask = async (key: string, t: number) => {
    if (t === 12) return key === '_dlna._tcp.local' ? ['Room A.' + key] : [];
    if (t === 33) return ['58008 tv-name.local'];
    if (t === 16) return [path];
    if (t === 1) return ['192.168.5.3'];
    return [];
  };
  expect((await bonjourHints(ask))[0].descriptions).toEqual(['http://192.168.5.3:58008' + path]);
  for (path of [
    'http://evil.test/abc.xml',
    '//bad/a.xml',
    '/../bad.xml',
    '/reset?cmd=on',
    '/control',
  ])
    expect((await bonjourHints(ask))[0].descriptions).toEqual([]);
});
it('parses DNS-SD SRV and TXT records with custom ports and paths', () => {
  const key = 'Salon._dlna._tcp.local';
  const record = (type: 33 | 16, data: Buffer) => {
    const q = question(key, type, 123);
    q[2] = 0x81;
    q[3] = 0x80;
    q[7] = 1;
    const buf = Buffer.concat([
      q,
      Buffer.from([192, 12, 0, type, 0, 1, 0, 0, 0, 30, 0, data.length]),
      data,
    ]);
    return answers(buf, 123, key, type);
  };
  const path = Buffer.from('path=/device.xml');
  const addr = Buffer.from([0, 0, 0, 0, 0x1f, 0x90, 2, 116, 118, 5, 108, 111, 99, 97, 108, 0]);
  expect(record(33, addr)).toEqual(['8080 tv.local']);
  expect(record(16, Buffer.concat([Buffer.from([path.length]), path]))).toEqual(['/device.xml']);
});

it('requires both TV name and model on AirPlay, and discards other TXT information', async () => {
  const tag = Buffer.from('model=SmartTV123');
  const q = question(tv, 16, 88);
  q[2] = 0x81;
  q[3] = 0x80;
  q[7] = 1;
  const tags = answers(
    Buffer.concat([
      q,
      Buffer.from([192, 12, 0, 16, 0, 1, 0, 0, 0, 30, 0, tag.length + 1, tag.length]),
      tag,
    ]),
    88,
    tv,
    16
  );
  expect(tags).toEqual(['@display-model']);
  const data = async (label: string, txt: string[]) =>
    bonjourHints(async (k, t) => {
      if (t === 12) return k === service ? [label + '.' + service] : [];
      if (t === 33) return ['47277 home.local'];
      if (t === 1) return ['192.168.5.7'];
      return t === 16 ? txt : [];
    });
  expect((await data('客厅电视', tags))[0].screen).toBe(true);
  expect((await data('客厅电视', []))[0].screen).toBeUndefined();
  expect((await data('Studio', tags))[0].screen).toBeUndefined();
});
