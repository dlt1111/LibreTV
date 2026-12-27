import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

for (const path of ['.env.local', '.env']) {
  if (existsSync(path)) process.loadEnvFile(path);
}
const dir = process.env.LIBRETV_DATA_DIR || '.libretv';
if (process.env.PASSWORD || existsSync(join(dir, 'instance.json'))) {
  console.error('此实例已配置，不能使用初始化码重置密码。');
  process.exit(1);
}

mkdirSync(dir, { recursive: true, mode: 0o700 });
const code = randomBytes(18).toString('base64url');
const digest = createHash('sha256').update(code).digest('hex');
const tmp = join(dir, 'code-' + randomBytes(8).toString('hex'));
writeFileSync(tmp, JSON.stringify({ digest, expires: Date.now() + 15 * 60_000 }), {
  mode: 0o600,
  flag: 'wx',
});
renameSync(tmp, join(dir, 'setup-code.json'));
console.log('一次性初始化码（15 分钟内有效，重新生成后旧码失效）');
console.log(code);
