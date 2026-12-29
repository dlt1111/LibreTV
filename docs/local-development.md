# LibreTV 二次开发与部署

基于 [LibreSpark/LibreTV v2.24.5](https://github.com/LibreSpark/LibreTV/releases/tag/v2.24.5)。应用版本号沿用上游，`2.24.5-r3` 标识本次本地镜像构建。此分支不附带个人密码、片源或域名列表。

## 从源码启动

在项目根目录使用支持可选 `env_file` 的 Docker Compose（2.24 或更高版本）。运行以下命令后打开 [本机 8080](http://127.0.0.1:8080)。

```bash
docker compose up -d --build
docker compose exec libretv node scripts/setup-code.mjs
```

已有 `PASSWORD` 时只运行第一条。新实例可在网页输入一次性初始化码，设置至少 12 个字符的密码。初始化码 15 分钟内有效，重新生成即替换旧码。完成后无法再用此命令修改密码。通过反向代理部署时请保留原始 Host 和端口，在 HTTPS 或可信网络中完成设置。

- 可以填写单个片源，或粘贴、选择 `DEFAULT_SOURCES` 格式的 JSON 数组。支持 `name`、`url` 以及可选的 `detail` 和布尔值 `isAdult`。最多 200 条，单次配置请求不超过 64 KB。只导入有权使用的来源。
- 片源可跳过，日后在浏览器设置中添加。向导导入的片源供所有登录设备使用，浏览器里自行添加的片源和观看历史按站点保存在各设备。
- 普通网络保持默认即可。只有确认 DNS 和出站连接由同一套可信代理接管时才需要启用虚拟 IP 兼容。

```json
[{"name":"示例","url":"https://example.com/api.php/provide/vod"}]
```

## 开发和正式部署

| 用途 | 入口 | 端口 | 配置与数据 |
| --- | --- | --- | --- |
| 本机热更新 | `pnpm dev:local` | 本机 8080 | Next.js 读取本地环境，数据在 `.libretv/` 和 `dlna-cache/` |
| Docker 开发 | `docker-compose.yml` | 本机 8080，可设 `LIBRETV_DEV_PORT` | 项目 `libretv-dev`，依次加载可选的 `.env` 和 `.env.local` |
| 正式部署 | `compose.prod.yml` | 本机 8899，可设 `LIBRETV_BIND` 和 `LIBRETV_PORT` | 项目 `libretv-prod`，只加载部署目录的 `.env`，使用独立的卷 |

### 本机热更新

推荐 Node.js 22 或 24 和 pnpm。运行 `pnpm install --frozen-lockfile` 后执行 `pnpm dev:local`。未设置密码时，在同一目录的另一终端执行 `node scripts/setup-code.mjs`。可用 `.env.local` 覆盖开发配置。环境变量变更后重启开发服务。不要同时在相同端口启动两个实例。

### 正式部署

下面的示例适用于**新实例**。只需在同一台机器构建一次，把正式模板单独放到一个空目录，避免带入开发环境。已有同名目录时请另选空目录。

```bash
docker build -t libretv-local:2.24.5-r3 .
mkdir ../libretv-prod && cp compose.prod.yml ../libretv-prod/compose.yaml && cd ../libretv-prod
docker compose up -d
docker compose exec libretv node scripts/setup-code.mjs
```

打开 [本机 8899](http://127.0.0.1:8899)。模板只运行现成镜像，默认指向本机构建的固定版本。需要从自己的镜像仓库拉取时，在正式目录的 `.env` 中将 `LIBRETV_IMAGE` 设为已发布的完整镜像名和标签。局域网使用时将 `LIBRETV_BIND` 设为服务器的局域网地址，仅对可信设备开放。配置变更通过 `docker compose up -d` 生效。

**现有实例升级**时保留原 Compose 项目名、端口、绑定地址、`.env` 和 `dlna-cache` 卷，只替换镜像引用并为 `/app/.libretv` 增加独立的 `instance-data` 卷。切换项目名会使用不同的卷，切换访问地址会影响浏览器读取原有历史。请先备份旧配置和卷，并保留旧镜像标签以便回退。不要用 `down -v` 停止需要保留数据的实例。

## 配置优先级

1. 有非空 `PASSWORD` 时走原登录流程，忽略整个向导实例文件，保留原密码及会话签名逻辑。`PROXY_SECRET` 仍优先用于签名。
2. 未配置 `PASSWORD` 时，向导将密码的 scrypt 哈希、独立会话密钥、片源和网络选择保存在 `/app/.libretv/instance.json`。请像保护 `.env` 一样保护和备份这个文件。不要把它复制到公开目录或镜像。数据丢失后需要恢复备份或重新初始化。
3. 非空的 `DEFAULT_SOURCES` 优先于向导中的片源。`[]` 表示显式清空。网络变量也会覆盖向导设置。向导会跳过由环境变量管理的选项。
4. 设备记录继续使用 `/app/dlna-cache`。`DLNA_ENABLED=0` 可关闭服务端 DLNA 接口。两种 Compose 都会持久化这两个目录。

## 虚拟 IP 兼容

默认关闭。若使用 Surge、Clash、Mihomo 或 sing-box 等工具并收到了虚拟 IPv4，可在向导中开启，或在对应环境文件中同时配置以下变量。示例域名请换成实际可信主机。

```dotenv
FAKE_IP_ENABLED=true
FAKE_IP_CIDRS=198.18.0.0/15
FAKE_IP_ALLOWED_HOSTS=api.example.com,.cdn.example.com
```

- `FAKE_IP_ENABLED` 仅接受 `true` 或 `1` 开启。完整主机名精确匹配，前导点匹配该域名和子域名。只信任必要的接口、海报或播放域名，避免把共享域名整体列入。星号、IP 和单标签条目无效。
- 网段可省略，默认 `198.18.0.0/15`，也可指定其中一个或多个对齐的 IPv4 子网。主机和网段列表以逗号或空白分隔。域名为空或规则格式错误时新例外不生效。
- **升级提示**　从 `2.24.5-r2` 起，仅识别上面三个通用网络变量。旧版用户请先将原域名列表复制到 `FAKE_IP_ALLOWED_HOSTS`，将实际允许的地址范围精确拆成 CIDR 列表填入 `FAKE_IP_CIDRS`，再显式启用。省略网段会使用整个默认地址池。
- 任意一项存在时，以环境变量为准。显式设置 `FAKE_IP_ENABLED=false` 关闭例外。移除全部三项后才读取向导保存的网络设置。
- 例外只针对主机名解析得到的虚拟地址。URL 直接填写保留 IP、私网地址或 IPv6 映射地址仍受原检查限制。请求前和直接建连时都检查 DNS 结果，混入其他受限地址时拒绝访问。应用无法从虚拟地址判断代理最终连接的真实目标。无需开启 `LIVE_ALLOW_PRIVATE`。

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

开发模式和生产构建共用 `.next/`，构建前先停止开发服务。Vitest 仅在测试进程内配置上游用例的示例域名。兼容性测试位于 `src/lib/ssrf-fake-ip.test.ts`，覆盖默认拒绝、域名边界、混合应答和建连时地址变化。

Dockerfile 沿用上游的 `package-lock.json`，本地开发使用 `pnpm-lock.yaml`。修改依赖时让两份锁文件与 `package.json` 一致。

## 同步上游

`origin` 指向个人 Fork，`upstream` 指向官方仓库。提交或暂存本地修改并停止开发服务后，可在工作区干净时执行以下操作。

```bash
git fetch upstream --tags
git switch main
git merge --ff-only upstream/main
git switch dev/airplay-surge
git merge main
```

独立模块位于 `src/lib/portable/`、`src/components/portable/`、`src/app/api/setup/` 和 `scripts/setup-code.mjs`。合并时重点检查 `auth`、`status` 的登录和预置片源读取、`src/lib/ssrf.ts` 的两个 DNS 校验点、播放器和 Dockerfile，再重跑测试。若上游更新了依赖，用 `pnpm import` 从合并后的 npm 锁文件刷新 pnpm 锁文件，再执行 `pnpm install --frozen-lockfile`。上述命令只更新本地分支。
