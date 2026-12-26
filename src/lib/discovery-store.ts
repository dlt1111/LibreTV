import { serviceKey } from './dlna-net';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import type { Hint } from './bonjour';

// Keep receiver records outside public/ on both the development host and Docker.
// A new IP is accepted only for the same advertised local host and renderer UDN.
export const dlnaCacheDir = 'dlna-cache';
const database = dlnaCacheDir + '/verified.json';
const inbox = dlnaCacheDir + '/announced.json';
const day = 86400000;
export type Memory = { host: string; device: string; port: number; path: string; time: number };
export const keyOf = (s: string) =>
  createHash('sha256').update(s.trim().toLowerCase()).digest('hex');
export type Candidate = { url: URL; expected?: string };
const isKey = (s: unknown) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
function safePath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length <= 512 &&
    /^\/(?!\/)[a-z0-9_./~%+-]*$/i.test(path) &&
    !path.includes('..') &&
    !/%(00|0a|0d|2e|2f|5c)/i.test(path)
  );
}
function valid(m: Memory) {
  return (
    m &&
    isKey(m.host) &&
    isKey(m.device) &&
    Number.isInteger(m.port) &&
    m.port > 0 &&
    m.port < 65536 &&
    safePath(m.path) &&
    Number.isFinite(m.time) &&
    m.time <= Date.now() + 60000 &&
    Date.now() - m.time < 90 * day
  );
}
export async function readVerified(): Promise<Memory[]> {
  try {
    const raw = await readFile(database, 'utf8');
    const data = raw.length < 65536 ? JSON.parse(raw) : [];
    return Array.isArray(data) ? data.filter(valid).slice(0, 48) : [];
  } catch {
    return [];
  }
}

// Optional one-off import of fresh SSDP replies on networks that filter
// multicast. Manually verified records are stored separately.
export async function readAnnouncements(): Promise<string[]> {
  const batch = dlnaCacheDir + '/reading-' + randomUUID();
  try {
    await rename(inbox, batch);
    const raw = await readFile(batch, 'utf8');
    if (raw.length > 32768) return [];
    const data = JSON.parse(raw);
    if (
      !Number.isFinite(data.time) ||
      Math.abs(Date.now() - data.time) > 90000 ||
      !Array.isArray(data.locations)
    )
      return [];
    return data.locations
      .filter((s: unknown) => typeof s === 'string' && s.length <= 1024)
      .slice(0, 24);
  } catch {
    return [];
  } finally {
    await unlink(batch).catch(() => {});
  }
}

export function combine(live: URL[], hints: Hint[], records: Memory[]): Candidate[] {
  const out = new Map<string, Candidate>();
  for (const url of live) out.set(serviceKey(url), { url });
  const fresh = new Set(live.map((u) => u.hostname));
  for (const h of hints) {
    if (fresh.has(h.ip)) continue;
    for (const host of h.hosts) {
      const key = keyOf(host);
      for (const m of records) {
        if (!valid(m) || m.host !== key) continue;
        const url = new URL('http://' + h.ip + ':' + m.port + m.path);
        if (!out.has(serviceKey(url))) out.set(serviceKey(url), { url, expected: m.device });
      }
    }
  }
  return [...out.values()].slice(0, 24);
}

export function remember(old: Memory[], hints: Hint[], url: URL, device?: string): Memory[] {
  if (!isKey(device) || !device || url.search || !safePath(url.pathname)) return old;
  const hint = hints.find((h) => h.ip === url.hostname);
  if (!hint) return old;
  let next = old;
  for (const hostname of hint.hosts) {
    const host = keyOf(hostname);
    const port = Number(url.port || 80);
    const prior = next.find((m) => m.host === host && m.device === device);
    if (
      prior &&
      prior.port === port &&
      prior.path === url.pathname &&
      Date.now() - prior.time < day
    )
      continue;
    next = [
      { host, device, port, path: url.pathname, time: Date.now() },
      ...next.filter((m) => m.host !== host || m.device !== device),
    ].slice(0, 48);
  }
  return next;
}
export async function saveVerified(entries: Memory[]) {
  const temp = dlnaCacheDir + '/.' + randomUUID();
  try {
    await mkdir(dlnaCacheDir, { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify(entries), { mode: 0o600, flag: 'wx' });
    await rename(temp, database);
  } catch {
    await unlink(temp).catch(() => {});
    // Live SSDP remains functional on a read-only or unavailable volume.
  }
}
