# LibreTV 本地二次开发

当前分支 `dev/airplay-surge` 从 [LibreSpark/LibreTV v2.24.5](https://github.com/LibreSpark/LibreTV/releases/tag/v2.24.5) 开始。播放器迁自本地 2.24.1 投屏版 `d5bc1dcc47`。应用版本号沿用上游，具体改动可用 `git log --oneline main..HEAD` 查看。

## 在 Mac 上开发

推荐 Node.js 24 和 pnpm。已配置的机器直接运行 `pnpm dev:local`。首次从代码创建环境时，先安装依赖和配置登录密码。

```bash
pnpm install --frozen-lockfile
test -f .env.local || (umask 077 && cp .env.example .env.local)
```

编辑 `.env.local`，替换示例密码。运行 `pnpm dev:local` 后打开 [本地站点](http://127.0.0.1:8080)。此命令只监听本机，修改源文件会自动刷新。手机无法通过这个地址访问 Mac。调整环境变量后重新启动开发服务。

- `PASSWORD` 控制登录，`PROXY_SECRET` 可为开发实例单独设置会话密钥。
- `DEFAULT_SOURCES` 是片源 JSON 数组，外层用单引号包裹。浏览器设置和观看记录按站点分别保存。
- `DLNA_ENABLED=0` 可关闭服务端投屏接口。电视记录保存在项目下的 `dlna-cache/`，仅在保存时创建。容器内对应 `/app/dlna-cache`。
- Git 和 Docker 构建都忽略 `.env.local`、`dlna-cache/`。请勿将密码、完整片源链接或真实电视记录写进代码和示例。

## Surge 虚拟 IP

[Surge 的 DNS 应答器](https://manual.nssurge.com/dns/advanced.html) 会向应用返回虚拟地址。连接建立时 Surge 再根据域名分流。因此即使最终策略是直连，LibreTV 仍可能先收到保留地址。

仅在确认由 Surge 接管 DNS 和出站流量的可信环境中，给 `.env.local` 添加需要的域名。以下仅展示语法。

```dotenv
SURGE_FAKE_IP_HOSTS=api.bgm.tv,lain.bgm.tv,movie.douban.com,.cdn.example.com
```

- 普通名称只匹配该主机。以点开头的条目匹配自身和所有子域。优先添加完整主机名。不要信任多人可创建子域的共享服务。星号无效。
- 只对上述域名解析出的 IPv4 地址 `198.18.1.1` 至 `198.19.255.254` 例外。请求前和直连建连时使用同一规则，任一解析结果属于其他被拦截网段都会拒绝请求。直接填写虚拟 IP、回环、内网地址和 IPv6 映射地址仍受原规则限制。
- 新增片源或更换 CDN 后，可在浏览器网络面板查找失败的请求，核对接口、海报、播放和重定向涉及的域名。只把确认可信的域名加入列表。应用无法透过虚拟地址判断 Surge 最终选择的真实目标。
- 删除变量或留空即恢复上游默认检查。无需改系统 DNS、Surge 规则、OrbStack 网络或开启 `LIVE_ALLOW_PRIVATE`。

## 播放和投屏

- Safari 支持时保留播放器的 AirPlay 入口，另有「原生」。当前集会预加载原生视频元数据。点「原生」后由 Safari 选择设备，退出时把进度交还播放器。无需书签。
- 点 DLNA 图标后才开始设备查找。可手动添加、重新验证、控制播放和移除设备。开发版使用独立缓存。
- 接收端必须能直接访问媒体地址并支持编码。投屏时电视无法复用网页的登录 Cookie、服务器转发或本地广告过滤。真机验收需在电视出画后锁屏，确认继续播放，再回到手机检查进度和切集。

## 检查和构建

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

开发模式和生产构建共用 `.next/`，构建前先停止开发服务。Vitest 仅在测试进程内配置上游用例的示例域名。兼容性测试位于 `src/lib/ssrf-surge.test.ts`，覆盖默认拒绝、域名边界、混合应答和建连时地址变化。

Docker 开发实例也使用 8080 端口。先停止同端口服务，再在磁盘空间充足时运行以下命令。

```bash
docker compose --env-file .env.local config --quiet
docker compose --env-file .env.local up -d --build
```

需要停止时运行 `docker compose --env-file .env.local down`。Compose 使用项目 `libretv-dev`、本地镜像 `libretv-local:dev` 和独立的设备记录卷。上游发布的镜像不含本分支改动。Dockerfile 使用上游的 `package-lock.json`，本地开发使用 `pnpm-lock.yaml`。更新依赖时要让两份锁文件与 `package.json` 一致。

## 同步上游

`origin` 指向个人 Fork，`upstream` 指向官方仓库。提交或暂存本地修改并停止开发服务后，可在工作区干净时执行以下操作。

```bash
git fetch upstream --tags
git switch main
git merge --ff-only upstream/main
git switch dev/airplay-surge
git merge main
```

更新后检查播放器的进度恢复逻辑和 `src/lib/ssrf.ts` 的两个 DNS 校验点，再重跑测试。若上游更新了依赖，用 `pnpm import` 从合并后的 npm 锁文件刷新 pnpm 锁文件，再执行 `pnpm install --frozen-lockfile`。上述命令只更新本地分支。
