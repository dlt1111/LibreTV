import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SourceConfig } from '../types';

export interface NetworkSettings {
  hosts: string;
  cidrs: string;
}

export interface Instance {
  version: 1;
  salt: string;
  hash: string;
  secret: string;
  sources: SourceConfig[];
  network?: NetworkSettings;
}

export function instancePath(file: string) {
  return join(process.env.LIBRETV_DATA_DIR || '.libretv', file);
}

// 初始化只写一次。不能缓存“未初始化”，各路由可能在不同的模块实例中运行。
let cached: { path: string; data: Instance } | undefined;
export function readInstance(): Instance | undefined {
  if (process.env.PASSWORD) return;
  const path = instancePath('instance.json');
  if (cached?.path === path) return cached.data;
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  const data: Instance = JSON.parse(raw);
  if (
    data?.version !== 1 ||
    !/^[0-9a-f]{32}$/.test(data.salt) ||
    !/^[0-9a-f]{64}$/.test(data.hash) ||
    !/^[0-9a-f]{64}$/.test(data.secret) ||
    !Array.isArray(data.sources)
  ) {
    throw new Error('实例配置无效，请检查数据卷或恢复备份');
  }
  cached = { path, data };
  return data;
}

function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export async function createCredentials(password: string) {
  const salt = randomBytes(16).toString('hex');
  const hash = (await derive(password, salt)).toString('hex');
  return { salt, hash, secret: randomBytes(32).toString('hex') };
}

export async function verifyInstancePassword(password: string) {
  const instance = readInstance();
  if (!instance || password.length > 256) return false;
  return timingSafeEqual(await derive(password, instance.salt), Buffer.from(instance.hash, 'hex'));
}
