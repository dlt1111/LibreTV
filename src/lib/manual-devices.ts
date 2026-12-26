import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { isIPv4, isIPv6 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { endpoint, privateHost, linkLocal } from './dlna-net';

import { dlnaCacheDir } from './discovery-store';

const database = dlnaCacheDir + '/manual.json';
export type Saved = { id: string; name: string; address: string; identity?: string };
export class DeviceError extends Error {
  constructor(
    message: string,
    readonly status = 400
  ) {
    super(message);
  }
}
const invalid = '请输入局域网 IPv4 地址、IP:端口或完整的 HTTP 设备描述地址。';

export function parseInput(value: unknown): { ip: string; url?: URL } {
  if (typeof value !== 'string' || value.length > 640) throw new DeviceError(invalid);
  const raw = value.trim();
  const parts =
    /^(http:\/\/)?(\[[0-9a-f:]+\]|[0-9.]+)(?::([1-9][0-9]{0,4}))?(\/[a-z0-9._~+/-]*)?$/i.exec(raw);
  if (!parts) throw new DeviceError(invalid);
  const [, scheme, host, port, path] = parts;
  const ip = host.replace(/^\[|\]$/g, '');
  if (
    (host[0] === '[' ? !isIPv6(ip) : !isIPv4(ip)) ||
    !privateHost(ip) ||
    linkLocal(ip) ||
    (port && +port > 65535) ||
    (path && (path.length > 512 || path.includes('//') || path.includes('..')))
  )
    throw new DeviceError(invalid);
  const url = endpoint((scheme ? '' : 'http://') + raw, ip);
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (Object.values(networkInterfaces()).some((group) => group?.some((n) => n.address === literal)))
    throw new DeviceError(invalid);
  if (!scheme && !port && !path) {
    if (!isIPv4(literal)) throw new DeviceError(invalid);
    return { ip: literal };
  }
  return { ip: literal, url };
}

export async function readManual(): Promise<Saved[]> {
  let text: string;
  try {
    text = await readFile(database, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new DeviceError('读取手动设备失败，请检查设备记录卷。', 503);
  }
  try {
    const data = text.length <= 65536 && JSON.parse(text);
    if (!Array.isArray(data) || data.length > 16) throw Error();
    return data.map((row) => {
      const { id, name, address, identity } = row;
      if (
        typeof id !== 'string' ||
        !/^[0-9a-f-]{36}$/.test(id) ||
        typeof name !== 'string' ||
        name.length > 75 ||
        (identity !== undefined &&
          (typeof identity !== 'string' || !/^[a-f0-9]{64}$/.test(identity))) ||
        parseInput(address).url?.href !== address
      )
        throw Error();
      return { id, name, address, identity };
    });
  } catch {
    throw new DeviceError('手动设备记录异常，原记录已保留。', 503);
  }
}
export async function writeManual(data: Saved[]) {
  if (data.length > 16) throw new DeviceError('最多可保存 16 台电视，请先移除不再使用的设备。');
  const temp = database + '.' + randomUUID();
  try {
    await mkdir(dlnaCacheDir, { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    await rename(temp, database);
  } catch {
    await unlink(temp).catch(() => {});
    throw new DeviceError('未能保存设备，请检查设备记录卷是否可写。', 503);
  }
}
