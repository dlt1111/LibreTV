import { BlockList, isIPv4 } from 'node:net';
import { readInstance, type NetworkSettings } from './instance';

const pool = new BlockList();
pool.addSubnet('198.18.0.0', 15, 'ipv4');

function split(value: string) {
  return value
    .toLowerCase()
    .split(/[,\s]+/)
    .filter(Boolean);
}

function validRule(rule: string) {
  return (
    rule.length <= 254 &&
    /^\.?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(rule)
  );
}

export function parseNetwork({ hosts, cidrs }: NetworkSettings) {
  if (typeof hosts !== 'string' || typeof cidrs !== 'string') return;
  const rules = split(hosts);
  if (!rules.length || !rules.every(validRule)) return;
  const ranges = split(cidrs);
  if (!ranges.length) return;
  const addresses = new BlockList();
  for (const range of ranges) {
    const match = /^([0-9.]+)\/(\d{2})$/.exec(range);
    if (!match || !isIPv4(match[1]) || !pool.check(match[1], 'ipv4')) return;
    const prefix = Number(match[2]);
    if (prefix < 15 || prefix > 32) return;
    const ip = match[1].split('.').reduce((n, octet) => n * 256 + Number(octet), 0);
    if (ip % 2 ** (32 - prefix) !== 0) return;
    addresses.addSubnet(match[1], prefix, 'ipv4');
  }
  return { rules, addresses };
}

export function networkManaged() {
  return (
    process.env.FAKE_IP_ENABLED !== undefined ||
    process.env.FAKE_IP_ALLOWED_HOSTS !== undefined ||
    process.env.FAKE_IP_CIDRS !== undefined
  );
}

// 预检和建连会多次使用同一组规则。只缓存最近一组，配置变化时重新校验。
let cached: (NetworkSettings & { policy: ReturnType<typeof parseNetwork> }) | undefined;

function compile(settings: NetworkSettings) {
  const { hosts, cidrs } = settings;
  if (!cached || cached.hosts !== hosts || cached.cidrs !== cidrs) {
    cached = { hosts, cidrs, policy: parseNetwork(settings) };
  }
  return cached.policy;
}

function policy() {
  if (networkManaged()) {
    if (!/^(true|1)$/i.test(process.env.FAKE_IP_ENABLED?.trim() ?? '')) return;
    return compile({
      hosts: process.env.FAKE_IP_ALLOWED_HOSTS ?? '',
      cidrs: process.env.FAKE_IP_CIDRS ?? '198.18.0.0/15',
    });
  }
  try {
    const saved = readInstance()?.network;
    return saved && compile(saved);
  } catch {
    // 配置无法读取时不对保留地址应用例外。
    return;
  }
}

/** 仅对域名的 DNS 应答生效，预检和建连共用；不改变 URL 字面量校验。 */
export function acceptFakeAnswer(hostname: string, address: string): boolean {
  if (!isIPv4(address) || !pool.check(address, 'ipv4')) return false;
  const config = policy();
  if (!config?.addresses.check(address, 'ipv4')) return false;
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return config.rules.some(
    (rule) => host === rule.replace(/^\./, '') || (rule.startsWith('.') && host.endsWith(rule))
  );
}
