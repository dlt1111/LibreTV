'use client';

import { useState, type FormEvent } from 'react';
import { api } from '@/lib/client-api';

const steps = ['访问密码', '视频源', '网络'];
const sample = '[{"name":"示例","url":"https://example.com/api.php/provide/vod"}]';

async function submitSetup(data: Record<string, unknown>) {
  const response = await fetch('/api/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-LibreTV-Setup': '1' },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '保存失败，请重试');
  return result;
}

export default function SetupWizard() {
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [managed, setManaged] = useState({ sourcesManaged: false, networkManaged: false });
  const [raw, setRaw] = useState('');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [hosts, setHosts] = useState('');
  const [cidrs, setCidrs] = useState('198.18.0.0/15');

  function sources() {
    if (managed.sourcesManaged) return [];
    let list;
    try {
      list = JSON.parse(raw.trim() || '[]');
    } catch {
      throw new Error('请检查片源 JSON 的引号、逗号和方括号');
    }
    if (!Array.isArray(list)) throw new Error('请使用 DEFAULT_SOURCES 格式的 JSON 数组');
    if (name.trim() || url.trim()) list.push({ name: name.trim(), url: url.trim() });
    if (
      list.some(
        (item) =>
          typeof item?.name !== 'string' ||
          !item.name.trim() ||
          typeof item.url !== 'string' ||
          !/^https?:\/\//i.test(item.url)
      )
    ) {
      throw new Error('每个片源都需要名称和 http 或 https 网址');
    }
    return list;
  }

  async function next(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (step === 0) {
        if (password.trim().length < 12) throw new Error('密码至少需要 12 个字符');
        if (password !== confirm) throw new Error('两次输入的密码不一致');
        setManaged(await submitSetup({ code: code.trim(), checkOnly: true }));
        setStep(1);
      } else if (step === 1) {
        sources();
        setStep(2);
      } else {
        await submitSetup({
          code: code.trim(),
          password,
          sources: sources(),
          network: enabled && !managed.networkManaged ? { hosts, cidrs } : undefined,
        });
        // 已写入实例。即使自动登录失败，刷新也只会显示正常登录页。
        await api.login(password).catch(() => {});
        window.location.reload();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '请检查网络后重试');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="min-h-dvh bg-surface px-4 py-8 sm:py-16 text-content">
      <div className="mx-auto max-w-lg">
        <div className="mb-5 flex items-center justify-between">
          <span className="flex items-center gap-2 font-bold text-xl">
            <span
              aria-hidden="true"
              className="grid place-items-center rounded-lg bg-accent text-on-accent w-8 h-8 text-sm"
            >
              ▶
            </span>{' '}
            LibreTV
          </span>
          <span className="text-sm text-muted">首次设置 · {step + 1} / 3</span>
        </div>
        <form
          onSubmit={next}
          className="rounded-2xl border border-line bg-surface-raised p-5 sm:p-7 shadow-lg"
        >
          <ol className="grid grid-cols-3 gap-2 mb-7 text-sm">
            {steps.map((label, i) => (
              <li
                key={label}
                aria-current={step === i ? 'step' : undefined}
                className={
                  'border-t-2 pt-2 ' +
                  (i <= step ? 'border-accent text-accent' : 'border-line text-muted')
                }
              >
                {label}
              </li>
            ))}
          </ol>
          <fieldset disabled={busy} className="space-y-4 min-w-0 text-sm">
            <legend className="text-xl font-semibold">
              {['设置访问密码', '导入视频源', '选择网络模式'][step]}
            </legend>
            {step === 0 && (
              <>
                <p className="text-muted leading-relaxed">
                  在部署 LibreTV 的目录运行下面的命令，获取 15 分钟内有效的一次性初始化码。
                </p>
                <code className="block select-all break-words rounded-lg bg-chip p-3 text-xs leading-relaxed">
                  docker compose exec libretv node scripts/setup-code.mjs
                </code>
                <details className="text-muted text-xs">
                  <summary className="cursor-pointer">直接用 Node.js 启动？</summary>
                  <code className="block mt-2 select-all">node scripts/setup-code.mjs</code>
                </details>
                <label className="block">
                  初始化码
                  <input
                    className="input mt-1.5 w-full"
                    required
                    autoComplete="one-time-code"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={code}
                    onChange={(e) => setCode(e.target.value.trim())}
                  />
                </label>
                <label className="block">
                  访问密码
                  <input
                    className="input mt-1.5 w-full"
                    type="password"
                    required
                    maxLength={256}
                    placeholder="至少 12 个字符"
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </label>
                <label className="block">
                  确认密码
                  <input
                    className="input mt-1.5 w-full"
                    type="password"
                    required
                    maxLength={256}
                    autoComplete="new-password"
                    value={confirm}
                    onChange={(e) => setConfirm(e.target.value)}
                  />
                </label>
              </>
            )}
            {step === 1 &&
              (managed.sourcesManaged ? (
                <p>已从环境变量读取视频源，将沿用已有配置。</p>
              ) : (
                <>
                  <p className="text-muted leading-relaxed">
                    可以留空，稍后在设置中添加。这里导入的片源会提供给所有登录此实例的设备。
                  </p>
                  <label className="block">
                    片源名称
                    <input
                      className="input mt-1.5 w-full"
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="我的片源"
                    />
                  </label>
                  <label className="block">
                    接口地址
                    <input
                      type="url"
                      className="input mt-1.5 w-full"
                      value={url}
                      onChange={(e) => setUrl(e.target.value)}
                      placeholder="https://example.com/api.php/provide/vod"
                    />
                  </label>
                  <div className="flex items-center justify-between">
                    <label htmlFor="sources">批量导入 JSON</label>
                    <label className="btn-ghost cursor-pointer focus-within:ring-2 focus-within:ring-accent">
                      读取文件
                      <input
                        type="file"
                        className="sr-only"
                        accept=".json,application/json"
                        onChange={async (e) => {
                          const file = e.target.files?.[0];
                          e.target.value = '';
                          if (!file) return;
                          if (file.size > 65536) return setError('文件不能超过 64 KB');
                          try {
                            setRaw(await file.text());
                            setError('');
                          } catch {
                            setError('文件读取失败，请重新选择');
                          }
                        }}
                      />
                    </label>
                  </div>
                  <textarea
                    id="sources"
                    rows={4}
                    className="input w-full font-mono text-xs"
                    value={raw}
                    onChange={(e) => setRaw(e.target.value)}
                    spellCheck={false}
                    placeholder={sample}
                  />
                </>
              ))}
            {step === 2 &&
              (managed.networkManaged ? (
                <p>已从环境变量读取网络设置，将沿用已有配置。</p>
              ) : (
                <>
                  <p className="text-muted leading-relaxed">
                    通常保持默认即可。仅当可信的代理接管 DNS
                    和出站连接，且返回虚拟地址时才需要开启兼容。
                  </p>
                  <label className="flex items-center gap-2 rounded-lg bg-chip p-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={(e) => setEnabled(e.target.checked)}
                      className="w-4 h-4 accent-accent"
                    />
                    启用 Fake IP 兼容
                  </label>
                  {enabled && (
                    <>
                      <label className="block">
                        可信域名
                        <textarea
                          className="input w-full mt-1.5"
                          placeholder="api.example.com, .cdn.example.com"
                          required
                          value={hosts}
                          onChange={(e) => setHosts(e.target.value)}
                        />
                      </label>
                      <p className="text-muted text-xs">
                        用逗号或换行分隔。前导点包含该域及子域，不支持星号。
                      </p>
                      <label className="block">
                        虚拟 IPv4 网段
                        <input
                          className="input w-full mt-1.5"
                          required
                          value={cidrs}
                          onChange={(e) => setCidrs(e.target.value)}
                        />
                      </label>
                      <p className="text-muted text-xs">
                        仅允许 198.18.0.0/15 或其子网。多个网段用逗号分隔。
                      </p>
                    </>
                  )}
                </>
              ))}
          </fieldset>
          {error && (
            <p role="alert" className="mt-4 text-sm text-danger">
              {error}
            </p>
          )}
          <div className="flex gap-3 mt-6">
            {step > 0 && (
              <button
                type="button"
                className="btn-ghost px-5"
                disabled={busy}
                onClick={() => {
                  setError('');
                  setStep(step - 1);
                }}
              >
                上一步
              </button>
            )}
            <button type="submit" className="btn-primary flex-1 py-2.5" disabled={busy}>
              {busy
                ? '请稍候…'
                : step === 2
                  ? '完成并登录'
                  : step === 1 && !raw && !name && !url && !managed.sourcesManaged
                    ? '跳过片源'
                    : '下一步'}
            </button>
          </div>
        </form>
        <p className="text-xs text-muted text-center mt-5">
          配置保存在此服务器的数据卷中。请在可信网络或 HTTPS 下操作。
        </p>
      </div>
    </main>
  );
}
