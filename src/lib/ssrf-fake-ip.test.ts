import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LookupAddress } from 'node:dns';
import { checkUpstreamAllowed, createSSRFAgent, isPrivateIP } from './ssrf';

type Lookup = (
  hostname: string,
  options: { all: boolean },
  cb: (error: NodeJS.ErrnoException | null, addresses?: LookupAddress[]) => void
) => void;

// 截取传给连接器的 lookup，分别模拟预检查与建连两次 DNS 响应，不发起网络连接。
const mocks = vi.hoisted(() => ({
  lookup: vi.fn<Lookup>(),
  resolve: vi.fn<() => Promise<LookupAddress[]>>(),
  connector: vi.fn(),
}));
vi.mock('node:dns/promises', () => ({ default: { lookup: mocks.resolve } }));
vi.mock('node:dns', async (original) => ({
  ...(await original<typeof import('node:dns')>()),
  lookup: mocks.lookup,
}));
vi.mock('undici', async (original) => ({
  ...(await original<typeof import('undici')>()),
  buildConnector: mocks.connector,
}));

const answers = (...ips: string[]) =>
  ips.map((address) => ({
    address,
    family: address.includes(':') ? 6 : 4,
  }));
const host = 'api.example.test';
const url = 'https://' + host + '/calendar';

afterEach(() => {
  mocks.resolve.mockReset();
  vi.unstubAllEnvs();
  mocks.lookup.mockReset();
  mocks.connector.mockReset();
});

describe('Fake IP 域名匹配与建连校验', () => {
  beforeEach(() => {
    vi.stubEnv('FAKE_IP_ENABLED', 'true');
    vi.stubEnv('FAKE_IP_ALLOWED_HOSTS', host);
    vi.stubEnv('FAKE_IP_CIDRS', '198.18.1.1/32,198.19.1.0/24,198.19.255.254/32');
  });

  it.each([
    ['', host, false],
    ['*', host, false],
    ['.test', host, false],
    ['example.test', host, false],
    ['api.example.test', host, true],
    ['elsewhere.test, API.EXAMPLE.TEST', host + '.', true],
    ['.example.test', 'example.test', true],
    ['.example.test', 'a.b.example.test', true],
    ['.example.test', 'badexample.test', false],
    ['.example.test', 'api.example.test.invalid', false],
  ] as const)('配置 %s 对 %s 的放行结果为 %s', async (rules, name, allowed) => {
    vi.stubEnv('FAKE_IP_ALLOWED_HOSTS', rules);
    mocks.resolve.mockResolvedValue(answers('198.18.1.1', '198.19.255.254'));
    expect((await checkUpstreamAllowed('https://' + name)).ok).toBe(allowed);
  });

  it.each([
    '198.18.0.2',
    '198.18.0.244',
    '198.18.1.0',
    '198.19.2.1',
    '198.19.255.255',
    '127.0.0.1',
    '169.254.169.254',
    '192.168.1.1',
    '10.1.2.3',
    '100.64.0.1',
    '::1',
    'fd00:6152::2',
    '::ffff:198.19.1.1',
  ])('混合响应包含 %s 时拦截整个请求', async (blocked) => {
    mocks.resolve.mockResolvedValue(answers('198.19.1.1', blocked));
    expect((await checkUpstreamAllowed(url)).ok).toBe(false);
  });

  it('虚拟 IP 字面量及其 IPv6 映射仍然被拒绝', async () => {
    expect(isPrivateIP('198.19.1.1')).toBe(true);
    for (const ip of ['198.19.1.1', '[::ffff:198.19.1.1]']) {
      expect((await checkUpstreamAllowed('http://' + ip)).ok).toBe(false);
    }
  });

  it('建连时再次校验域名和所有新地址', async () => {
    const good = answers('198.19.1.1');
    mocks.resolve.mockResolvedValue(good);
    expect((await checkUpstreamAllowed(url)).ok).toBe(true);

    mocks.connector.mockReturnValue(() => {});
    const agent = createSSRFAgent();
    try {
      const lookup: Lookup = mocks.connector.mock.calls[0][0].lookup;
      const done = vi.fn();
      mocks.lookup.mockImplementation((_name, _opts, cb) => cb(null, good));
      lookup(host, { all: true }, done);
      expect(done).toHaveBeenLastCalledWith(null, good);
      lookup('other.example.test', { all: true }, done);
      expect(done).toHaveBeenLastCalledWith(
        expect.objectContaining({ code: 'ERR_SSRF_BLOCKED' }),
        ''
      );
      mocks.lookup.mockImplementation((_name, _opts, cb) =>
        cb(null, answers('198.19.1.1', '127.0.0.1'))
      );
      lookup(host, { all: true }, done);
      expect(done).toHaveBeenLastCalledWith(
        expect.objectContaining({ code: 'ERR_SSRF_BLOCKED' }),
        ''
      );
    } finally {
      await agent.close();
    }
  });
});

describe('Fake IP 配置优先级与网段边界', () => {
  it('规则变化后立即更新，禁用或配置错误时不沿用之前的例外', async () => {
    vi.stubEnv('FAKE_IP_ENABLED', 'true');
    vi.stubEnv('FAKE_IP_ALLOWED_HOSTS', host);
    vi.stubEnv('FAKE_IP_CIDRS', '198.18.1.0/24,198.19.0.0/16');
    mocks.resolve.mockResolvedValue(answers('198.18.1.0', '198.18.1.255', '198.19.255.255'));
    expect((await checkUpstreamAllowed(url)).ok).toBe(true);
    vi.stubEnv('FAKE_IP_CIDRS', '198.19.0.0/16');
    expect((await checkUpstreamAllowed(url)).ok).toBe(false);
    vi.stubEnv('FAKE_IP_CIDRS', '198.18.0.0/15');
    expect((await checkUpstreamAllowed(url)).ok).toBe(true);
    vi.stubEnv('FAKE_IP_ALLOWED_HOSTS', '*');
    expect((await checkUpstreamAllowed(url)).ok).toBe(false);
    vi.stubEnv('FAKE_IP_ALLOWED_HOSTS', host);
    vi.stubEnv('FAKE_IP_ENABLED', undefined);
    expect((await checkUpstreamAllowed(url)).ok).toBe(false);
  });


  it.each([
    [undefined, host, undefined, '198.18.1.1', false],
    ['true', undefined, undefined, '198.18.1.1', false],
    ['false', host, '198.18.0.0/15', '198.18.1.1', false],
    ['1', host, undefined, '198.18.0.2', true],
    ['true', '.example.test', '198.18.0.0/24,198.19.1.1/32', '198.19.1.1', true],
    ['true', '.example.test', '198.18.0.0/24', '198.19.1.1', false],
    ['true', 'other.example.test', '198.18.0.0/15', '198.19.1.1', false],
    ['true', '', '198.18.0.0/15', '198.19.1.1', false],
    ['true', host + ',*', '198.18.0.0/15', '198.19.1.1', false],
    ['true', host, '198.18.1.1/16', '198.18.1.1', false],
    ['true', host, '198.18.0.0/14', '198.18.1.1', false],
    ['true', host, '198.18.0.0/15,10.0.0.0/8', '198.18.1.1', false],
    ['true', host, '198.18.0.0/15', '127.0.0.1', false],
    ['true', host, '198.18.0.0/15', '::ffff:198.19.1.1', false],
  ] as const)('开关 %s，域名 %s，网段 %s 对 %s 结果为 %s', async (enabled, hosts, cidrs, address, ok) => {
    vi.stubEnv('FAKE_IP_ENABLED', enabled);
    vi.stubEnv('FAKE_IP_ALLOWED_HOSTS', hosts);
    vi.stubEnv('FAKE_IP_CIDRS', cidrs);
    mocks.resolve.mockResolvedValue(answers(address));
    expect((await checkUpstreamAllowed(url)).ok).toBe(ok);
    expect((await checkUpstreamAllowed('https://198.18.1.1/')).ok).toBe(false);
  });

  it('同样校验建连时切换到白名单网段以外的地址', async () => {
    vi.stubEnv('FAKE_IP_ENABLED', 'true');
    vi.stubEnv('FAKE_IP_ALLOWED_HOSTS', host);
    vi.stubEnv('FAKE_IP_CIDRS', '198.18.0.0/24');
    mocks.resolve.mockResolvedValue(answers('198.18.0.2'));
    expect((await checkUpstreamAllowed(url)).ok).toBe(true);
    mocks.connector.mockReturnValue(() => {});
    const agent = createSSRFAgent();
    try {
      const lookup: Lookup = mocks.connector.mock.calls[0][0].lookup;
      const done = vi.fn();
      mocks.lookup.mockImplementation((_name, _opts, cb) =>
        cb(null, answers('198.18.0.2', '198.19.1.1'))
      );
      lookup(host, { all: true }, done);
      expect(done).toHaveBeenCalledWith(expect.objectContaining({ code: 'ERR_SSRF_BLOCKED' }), '');
    } finally {
      await agent.close();
    }
  });
});
