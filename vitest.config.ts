import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    // 测试进程只信任上游网络测试与 mock fetch 使用的示例域名。
    // 在 Surge 下保留实际 DNS 和连接校验，不依赖开发机的个人配置。
    env: {
      SURGE_FAKE_IP_HOSTS: [
        'example.com', 'cms-a.example.com', 'cms-b.example.com', 'cms.example.com',
        'cdn.ok.test', 'direct.test', 'fake.test', 'iptv.test', 'newest.test',
        'range.test', 'static.err.test', 'tv.test',
      ].join(','),
    },
  },
  resolve: {
    alias: { '@': path.resolve(__dirname, './src') },
  },
});
