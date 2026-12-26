import { randomUUID } from 'node:crypto';
import type { Hint } from './bonjour';
import { keyOf, type Memory } from './discovery-store';
import { parseInput, type Saved } from './manual-devices';

export type Recovery = {
  id: string;
  name: string;
  hint: Hint;
  expected?: string;
  key: string;
  expires: number;
};
type Online = { url: URL; identity?: string };

// Keep every choice tied to a fresh DNS-SD result. Never let the UI supply a
// destination to this operation. A known host carries its previous UPnP UDN.
export function candidatesForRecovery(
  hints: Hint[],
  records: Memory[],
  manual: Saved[],
  online: Online[]
) {
  const list: Recovery[] = [];
  for (const h of hints) {
    if (!h.media || !h.hosts.length || online.some((d) => d.url.hostname === h.ip)) continue;
    try {
      if (parseInput(h.ip).ip !== h.ip) continue;
    } catch {
      continue;
    }
    const keys = h.hosts.map(keyOf);
    const old = records.filter((r) => keys.includes(r.host));
    const pinned = manual.filter((r) => new URL(r.address).hostname === h.ip && r.identity);
    if (!old.length && !h.screen) continue;
    const ids = new Set([...old.map((r) => r.device), ...pinned.map((r) => r.identity!)]);
    // Never move a saved route to a different device or silently select
    // between two identities on a reused address.
    if (ids.size > 1 || online.some((d) => d.identity && ids.has(d.identity))) continue;
    const expected = [...ids][0];
    const key = expected || keyOf(keys.sort().join('|'));
    list.push({
      id: randomUUID(),
      hint: h,
      key,
      expected,
      expires: Date.now() + 90000,
      name: h.label || pinned[0]?.name || '局域网电视 ' + (list.length + 1),
    });
  }
  return list.sort((a, b) => Number(!!b.expected) - Number(!!a.expected));
}

export function autoChoice(list: Recovery[], online: number) {
  const lost = list.filter((t) => t.expected);
  if (lost.length === 1) return lost[0];
  if (!online && list.length === 1) return list[0];
  // Multiple unverified displays require a name selection, never a LAN-wide lookup.
  return undefined;
}

export function repairManual(rows: Saved[], devices: (Online & { name: string })[]) {
  let changed = false;
  const updated = rows.map((row) => {
    if (!row.identity) return row;
    const found = devices.find((d) => d.identity === row.identity);
    if (!found || found.url.href === row.address) return row;
    try {
      const address = parseInput(found.url.href).url?.href;
      if (address !== found.url.href) return row;
      changed = true;
      return { ...row, address, name: found.name };
    } catch {
      return row;
    }
  });
  return changed ? updated : rows;
}
