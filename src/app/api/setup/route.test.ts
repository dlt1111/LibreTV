import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { instancePath } from '@/lib/portable/instance';
import { acceptFakeAnswer } from '@/lib/portable/fake-ip';
import { authenticate, isPasswordConfigured, verifySession, signSession } from '@/lib/auth';
import { GET as status } from '../status/route';
import { POST as login } from '../auth/route';
import { POST } from './route';

const site = 'http://localhost:8120';
const headers = {
  'content-type': 'application/json',
  origin: site,
  host: 'localhost:8120',
  'x-libretv-setup': '1',
};
const password = 'test-only-password';
const sources = [{ name: '示例', url: 'https://example.test/api/' }];
const network = { hosts: 'api.example.test', cidrs: '198.18.0.0/16' };
let dir: string;
function issueCode() {
  return execFileSync(process.execPath, [resolve('scripts/setup-code.mjs')], {
    cwd: dir,
    env: { ...process.env, LIBRETV_DATA_DIR: dir },
    encoding: 'utf8',
    stdio: 'pipe',
  })
    .trim()
    .split('\n')
    .at(-1)!;
}
function request(body: unknown, extra: Record<string, string> = {}) {
  return new Request(site + '/api/setup', {
    method: 'POST',
    headers: { ...headers, ...extra },
    body: JSON.stringify(body),
  });
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'libretv-test-'));
  vi.stubEnv('LIBRETV_DATA_DIR', dir);
  for (const key of [
    'PASSWORD',
    'PROXY_SECRET',
    'DEFAULT_SOURCES',
    'FAKE_IP_ALLOWED_HOSTS',
    'FAKE_IP_ENABLED',
    'FAKE_IP_CIDRS',
  ]) {
    vi.stubEnv(key, undefined);
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('已有 PASSWORD 优先，拒绝创建初始化码和写入实例', async () => {
  vi.stubEnv('PASSWORD', password);
  expect(() => issueCode()).toThrow();
  expect((await POST(request({ password }))).status).toBe(409);
  expect(await authenticate(password)).toBe(true);
  expect(existsSync(instancePath('instance.json'))).toBe(false);
});

it('拒绝跨站、缺少自定义头、伪造、过期或已替换的初始化码', async () => {
  const first = issueCode();
  const code = issueCode();
  for (const req of [
    request({ code, password }, { origin: 'http://another.test' }),
    request({ code, password }, { 'x-libretv-setup': '' }),
    request({ code, password }, { 'content-type': 'text/plain' }),
    request({ code: first, password }),
    request({ code: 'x'.repeat(24), password }),
  ])
    expect((await POST(req)).status).toBe(403);
  const file = instancePath('setup-code.json');
  const saved = readFileSync(file, 'utf8');
  expect(saved).not.toContain(code);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), expires: Date.now() - 100 }));
  expect((await POST(request({ code, password }))).status).toBe(403);
  expect(isPasswordConfigured()).toBe(false);
});

it('环境变量托管的片源和网络不会被网页覆盖', async () => {
  const code = issueCode();
  vi.stubEnv('DEFAULT_SOURCES', JSON.stringify(sources));
  vi.stubEnv('FAKE_IP_ENABLED', 'true');
  vi.stubEnv('FAKE_IP_ALLOWED_HOSTS', network.hosts);
  vi.stubEnv('FAKE_IP_CIDRS', network.cidrs);
  const res = await POST(request({ code, checkOnly: true }));
  expect(await res.json()).toEqual({ sourcesManaged: true, networkManaged: true });
  expect((await POST(request({ code, password, sources }))).status).toBe(409);
  expect((await POST(request({ code, password, network }))).status).toBe(409);
  expect((await POST(request({ code, password }))).status).toBe(201);
});

it('无效设置不会消耗初始化码或写入半成品', async () => {
  const code = issueCode();
  for (const input of [
    { password: 'short' },
    { sources: [{ name: 'x', url: 'http://127.0.0.1' }] },
    { sources: [...sources, ...sources] },
    { sources: [{ name: 'x', url: 'https://user:pw@example.test' }] },
    { sources: [{ ...sources[0], detail: 'file:///tmp/x' }] },
    { network: { ...network, hosts: '*' } },
    { network: { ...network, cidrs: '10.0.0.0/8' } },
    { ignored: 'a'.repeat(65536) },
  ])
    expect((await POST(request({ code, password, ...input }))).status).toBe(400);
  expect((await POST(request({ code, checkOnly: true }))).status).toBe(200);
  expect(isPasswordConfigured()).toBe(false);
});

it('并发初始化只能成功一次，默认无片源且没有虚拟地址例外', async () => {
  const code = issueCode();
  const responses = await Promise.all([
    POST(request({ code, password })),
    POST(request({ code, password })),
  ]);
  expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(acceptFakeAnswer(network.hosts, '198.18.0.2')).toBe(false);
  expect(await authenticate(password)).toBe(true);
});

it('密码哈希、签名、导入源与网络配置持久化，环境变量可覆盖', async () => {
  const code = issueCode();
  expect((await POST(request({ code, password, sources, network }))).status).toBe(201);
  const file = instancePath('instance.json');
  const data = readFileSync(file, 'utf8');
  expect(data).not.toContain(password);
  expect(data).not.toContain(code);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(existsSync(instancePath('setup-code.json'))).toBe(false);
  expect(() => issueCode()).toThrow();
  expect((await POST(request({ code, password }))).status).toBe(409);
  expect((await login(request({ password: 'wrong' }))).status).toBe(401);
  const logged = await login(request({ password }));
  const cookie = logged.headers.get('set-cookie')!.split(';')[0];
  expect(logged.status).toBe(200);
  const getStatus = async (cookie: string) =>
    (await status(new Request(site, { headers: { cookie } }))).json();
  expect((await getStatus('')).defaultSources).toEqual([]);
  expect(await getStatus(cookie)).toMatchObject({
    verified: true,
    defaultSources: [{ name: '示例', url: 'https://example.test/api', key: 'env_0' }],
  });
  expect(acceptFakeAnswer(network.hosts, '198.18.0.2')).toBe(true);
  expect(acceptFakeAnswer(network.hosts, '198.19.0.2')).toBe(false);
  vi.stubEnv('DEFAULT_SOURCES', '[]');
  expect((await getStatus(cookie)).defaultSources).toEqual([]);
  vi.stubEnv('FAKE_IP_ENABLED', 'false');
  expect(acceptFakeAnswer(network.hosts, '198.18.0.2')).toBe(false);
  const { token } = signSession();
  vi.resetModules();
  const afterRestart = await import('@/lib/auth');
  expect(afterRestart.verifySession(token)).toBe(true);
  expect(await afterRestart.authenticate(password)).toBe(true);
  vi.stubEnv('PASSWORD', 'other-password');
  expect(verifySession(token)).toBe(false);
  expect(await authenticate(password)).toBe(false);
  expect(await authenticate('other-password')).toBe(true);
});

it('配置损坏时不开放再次初始化', () => {
  writeFileSync(instancePath('instance.json'), '{}');
  expect(isPasswordConfigured).toThrow();
  expect(() => issueCode()).toThrow();
});
