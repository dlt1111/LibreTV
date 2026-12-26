import type { Hint } from './bonjour';
import { setTimeout as wait } from 'node:timers/promises';
import { parseInput } from './manual-devices';

// Full UPnP MediaRenderer description locations from real device announcements.
// Keep these pairs together. Dynamic root descriptors are handled separately.
// Apply only to one selected local receiver in an authenticated picker.
const descriptions: ReadonlyArray<readonly [number, string]> = [
  [52323, '/dmr.xml'],
  [55000, '/dmr/ddd.xml'],
  [52235, '/dmr/SamsungMRDesc.xml'],
  [49200, '/MediaRendererDevDesc.xml'],
  [49494, '/description.xml'],
  [49152, '/TxMediaRenderer_desc.xml'],
  [49152, '/description.xml'],
  [52323, '/MediaRenderer.xml'],
  [49154, '/MediaRenderer/desc.xml'],
];

function paths(port: number) {
  return [
    ...new Set([
      '/',
      ...descriptions.filter(([p]) => p === port).map(([, path]) => path),
      '/description.xml',
      '/rootDesc.xml',
      '/dmr.xml',
      '/device.xml',
      '/desc.xml',
    ]),
  ];
}

type Offers = { urls: URL[]; hints: Hint[] };
export type Method = 'explicit' | 'announced' | 'path' | 'compatibility' | 'dynamic';

// Verification is a bounded same-origin HTTP GET + MediaRenderer and AVTransport
// validation. A network response or an HTTP 200 alone never qualifies.
export async function resolveRenderer<T>(
  input: unknown,
  discover: (ip: string) => Promise<Offers>,
  verify: (url: URL, timeoutMs: number) => Promise<T>,
  signal?: AbortSignal
): Promise<{ result: T; method: Method } | undefined> {
  const target = parseInput(input);
  const seen = new Set<string>();
  const check = async (urls: URL[], method: Method, limit: number, timeoutMs: number) => {
    const group: URL[] = [];
    for (const url of urls) {
      if (seen.has(url.href)) continue;
      try {
        const candidate = parseInput(url.href);
        if (candidate.ip !== target.ip || candidate.url?.href !== url.href) continue;
        seen.add(url.href);
        group.push(candidate.url);
        if (group.length >= limit) break;
      } catch {
        /* Unsafe or malformed announcements never become persistent records. */
      }
    }
    for (let i = 0; i < group.length; i += 2) {
      signal?.throwIfAborted();
      const batch = group.slice(i, i + 2);
      const checked = await Promise.allSettled(batch.map((u) => verify(u, timeoutMs)));
      const found = checked.find((r) => r.status === 'fulfilled');
      if (found) return { result: found.value, method };
    }
  };
  if (target.url) {
    const exact = await check([target.url], 'explicit', 1, 2250);
    // A full URL always means exactly that URL. Only bare IP:port requests
    // opt in to additional description paths on the specified port.
    if (exact || !/^(?:[0-9.]+|\[[0-9a-f:]+\]):\d+$/i.test(String(input).trim())) return exact;
    const port = Number(target.url.port || 80);
    return check(
      paths(port).map((p) => new URL(p, target.url)),
      'path',
      7,
      1400
    );
  }
  const { ip } = target;
  const { urls, hints } = await discover(ip);
  const matching = hints.filter((h) => h.ip === ip);
  const advertised = [...urls];
  for (const hint of matching)
    for (const raw of hint.descriptions) {
      try {
        advertised.push(new URL(raw));
      } catch {
        /* ignore invalid DNS-SD data */
      }
    }
  const reply = await check(advertised, 'announced', 4, 2250);
  if (reply) return reply;

  // SRV may supply a dynamic DLNA port without a usable TXT path. Never
  // reinterpret the ports of AirPlay, Android TV or Google Cast as UPnP.
  const dynamic: URL[] = [];
  const ports = [...new Set(matching.flatMap((h) => h.rendererPorts ?? []))];
  const choices = ports.filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535).slice(0, 2);
  for (let n = 0; n < 5; n++)
    for (const port of choices) {
      const path = paths(port)[n];
      if (path) dynamic.push(new URL('http://' + ip + ':' + port + path));
    }
  const byPort = await check(dynamic, 'path', 4, 1400);
  if (byPort) return byPort;
  const common = await check(
    descriptions.map(([port, path]) => new URL('http://' + ip + ':' + port + path)),
    'compatibility',
    descriptions.length,
    1400
  );
  if (common) return common;

  // Some renderers choose a fresh low, unprivileged HTTP port at each boot
  // and serve their UPnP document at /. This is a compatibility heuristic,
  // not a UPnP requirement. An IP alone does not authorize extended lookup:
  // a fresh matching Bonjour media service must corroborate this receiver.
  if (!matching.some((h) => h.media && h.hosts.length)) return;
  const until = Date.now() + 40000;
  let consecutiveDelays = 0;
  for (let port = 1024; port < 2048 && Date.now() < until; port += 2) {
    signal?.throwIfAborted();
    const started = Date.now();
    const candidates = [port, port + 1].map((p) => new URL('http://' + ip + ':' + p + '/'));
    const found = await check(candidates, 'dynamic', 2, 800);
    if (found) return found;
    const elapsed = Date.now() - started;
    consecutiveDelays = elapsed >= 750 ? consecutiveDelays + 1 : 0;
    if (consecutiveDelays >= 4) break;
    // At most two in flight. Always yield between pairs. Stop if the device
    // disappears, the operation is cancelled or the time budget is spent.
    await wait(Math.max(5, 60 - elapsed), undefined, { signal });
  }
}
