import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { linkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { NextResponse } from 'next/server';
import { checkRateLimit, clearRateLimit, isPasswordConfigured } from '@/lib/auth';
import { jsonError } from '@/lib/api-guard';
import { parseNetwork, networkManaged } from '@/lib/portable/fake-ip';
import { instancePath, createCredentials, type Instance } from '@/lib/portable/instance';
import { isValidProxyUrl } from '@/lib/ssrf';
import type { SourceConfig } from '@/lib/types';

export const runtime = 'nodejs';
const limit = 64 * 1024;

function validCode(code: unknown) {
  if (typeof code !== 'string' || !/^[\w-]{24}$/.test(code)) return false;
  try {
    const { digest, expires } = JSON.parse(readFileSync(instancePath('setup-code.json'), 'utf8'));
    return (
      expires > Date.now() &&
      timingSafeEqual(createHash('sha256').update(code).digest(), Buffer.from(digest, 'hex'))
    );
  } catch {
    return false;
  }
}

function publicUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || !isValidProxyUrl(url)) return false;
  const parsed = new URL(url);
  return !parsed.username && !parsed.password;
}

function parseSources(input: unknown) {
  if (!Array.isArray(input) || input.length > 200) return;
  const urls = new Set<string>();
  const sources: SourceConfig[] = [];
  for (const item of input) {
    if (
      typeof item?.name !== 'string' ||
      !item.name.trim() ||
      !publicUrl(item.url) ||
      (item.detail && !publicUrl(item.detail)) ||
      (item.isAdult != null && typeof item.isAdult !== 'boolean')
    )
      return;
    const url = item.url.trim().replace(/\/+$/, '');
    if (urls.has(url)) return;
    urls.add(url);
    sources.push({
      key: 'env_' + sources.length,
      name: item.name.trim(),
      url,
      detail: item.detail || undefined,
      isAdult: item.isAdult === true,
    });
  }
  return sources;
}

// 限制实际读取的字节数，包括分块传输。
async function readBody(req: Request) {
  const reader = req.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return;
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function save(instance: Instance) {
  const temp = instancePath('setup-' + randomBytes(12).toString('hex'));
  try {
    writeFileSync(temp, JSON.stringify(instance), { flag: 'wx', mode: 0o600 });
    // 同卷原子创建，竞争的请求不能覆盖已写入的实例。
    linkSync(temp, instancePath('instance.json'));
  } finally {
    rmSync(temp, { force: true });
  }
  rmSync(instancePath('setup-code.json'), { force: true });
}

export async function POST(req: Request) {
  const origin = req.headers.get('origin');
  const host = req.headers.get('host');
  if (
    !host ||
    (origin !== 'https://' + host && origin !== 'http://' + host) ||
    req.headers.get('x-libretv-setup') !== '1' ||
    req.headers.get('content-type')?.split(';')[0] !== 'application/json'
  ) {
    return jsonError('请从同一站点打开初始化页面', 403);
  }
  const conflict = () => jsonError('此实例已配置，请刷新页面登录', 409);
  if (isPasswordConfigured()) return conflict();
  const key = 'setup:' + (req.headers.get('x-real-ip') || 'unknown');
  if (!checkRateLimit(key)) return jsonError('尝试过多，请 10 分钟后再试', 429);
  const body = await readBody(req).catch(() => undefined);
  if (!body) return jsonError('请检查格式，配置总大小不能超过 64 KB', 400);
  const invalid = () => jsonError('初始化码无效或已过期，请重新生成', 403);
  if (!validCode(body.code)) return invalid();
  clearRateLimit(key);

  const managed = {
    sourcesManaged: !!process.env.DEFAULT_SOURCES?.trim(),
    networkManaged: networkManaged(),
  };
  if (body.checkOnly === true) return NextResponse.json(managed);
  const { password, network } = body;
  if (typeof password !== 'string' || password.trim().length < 12 || password.length > 256) {
    return jsonError('密码需要 12 至 256 个字符，首尾空格不计入最短长度', 400);
  }
  const sources = parseSources(body.sources ?? []);
  if (!sources) return jsonError('请检查片源名称、公开网址、重复项和格式，最多 200 条', 400);
  if (
    (managed.sourcesManaged && sources.length) ||
    (managed.networkManaged && network !== undefined)
  ) {
    return jsonError('配置已由环境变量管理，请返回第一步重新确认', 409);
  }
  if (network !== undefined && (!network || !parseNetwork(network))) {
    return jsonError('请填写可信域名，以及 198.18.0.0/15 范围内的有效网段', 400);
  }

  try {
    const credentials = await createCredentials(password);
    if (isPasswordConfigured()) return conflict();
    if (!validCode(body.code)) return invalid();
    save({
      version: 1,
      ...credentials,
      sources,
      network: network && { hosts: network.hosts, cidrs: network.cidrs },
    });
    return NextResponse.json({ success: true }, { status: 201 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return conflict();
    return jsonError('初始化失败，请检查实例数据卷的写入权限', 500);
  }
}
