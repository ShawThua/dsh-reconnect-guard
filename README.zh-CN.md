# dsh-reconnect-guard

[![CI](https://github.com/ShawThua/dsh-reconnect-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/ShawThua/dsh-reconnect-guard/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-reconnect-guard.svg)](https://www.npmjs.com/package/dsh-reconnect-guard)

让已打开的 **DSH 网页**在宿主重启后还能自己回来：页面因为 launch token 随上一个宿主进程失效而开始回
`401` 时，把它送到 portal 的落地页换一份新 token。

[English](README.md) | 中文

## 单宿主网页端方案

本插件和另外两个插件都是为同一套用法写的——一台机器只跑一个常开的 DSH 网页端宿主（`dsh web --profile web`），PC 浏览器和手机共用同一批会话。三个包相互独立，可以只装其中一部分。

- [dsh-web-updater](https://github.com/ShawThua/dsh-web-updater) — 在网页端界面里检查、下载、校验并安装 DSH nightly 更新，装完后重启宿主（Windows）。
- [dsh-draft-persistence](https://github.com/ShawThua/dsh-draft-persistence) — 把未发送的输入框草稿按会话存到宿主，刷新、切会话、重启宿主后都能恢复。
- **[dsh-reconnect-guard](https://github.com/ShawThua/dsh-reconnect-guard)**（本插件）— 宿主重启后页面因旧 token 回 401 变黑时，把标签页送到已配置的 portal 换一份新 token。

三个插件在一次宿主重启前后怎么配合：[方案总览](https://github.com/ShawThua/dsh-web-updater/blob/main/docs/SETUP.zh-CN.md) · [English](https://github.com/ShawThua/dsh-web-updater/blob/main/docs/SETUP.md)

## 这套用法的来由

一台机器只跑一个 DSH 宿主（`dsh web --profile web`），PC 上的浏览器和经 Tailscale 进来的手机都开它。
宿主每次启动都会打印一份新的 launch token；已经开着的标签页拿的还是旧 token，于是每个请求都 `401`，
SPA 什么都不渲染，页面一直黑着，只能关掉再从 portal 落地页重新进。这个插件就是把最后这一步自动化。

它不是另一种登录方式。知道当前 token 的是 portal；这个插件只负责把标签页送过去。

## 为什么需要它

`dsh web` 每次启动都会换一个新的 launch token，重启前就开着的标签页地址栏里还是旧的。SPA 不会把
`401` 变成重新登录，页面于是直接空白；刷新也没用——地址栏里那个 token 就是失效的那个。

## 它做什么

- 每 15 秒用 `HEAD /` 轻探一次宿主（标签页在后台时不探，回到前台立刻探）。
- 只有 `401` 会触发动作；网络错误（宿主根本没起来）不跳——那时 portal 也没有 token。
- 等 1.5 秒后的**第二次** `401` 才动手，单次抖动不会把标签页弹走。
- 跳到配置里第一个 hostname 与当前页面相同的 portal 项（端口可以不同）：先发 no-cors 请求探活，
  跳过不可达的候选。页面在回环地址（`127.0.0.1`、`localhost`、`::1`）时，回环项也算匹配。
- 跳转目标是 portal 的 `?go=1` 入口，它 302 到当前 token 再回到应用。

## 它不做什么

- 不读取、不保存、不记录 token。上报的 URL 在离开页面前就剥掉了查询串。
- 不碰会话、存储、设置，也不碰宿主进程。
- 不猜 portal。没有配置、或当前主机不匹配任何配置项时，模块保持惰性：不探测、不跳转。

## 要求

- **DSH 网页端**宿主（`dsh web --profile web`），桌面壳不使用这个插件。
- 一个提供 `?go=1` 的 portal（302 到当前 launch token 再回应用）。作者写它时对着的是 Tailscale
  Serve 架在宿主前面的用法；插件本身只需要那个 portal URL。
- Node `^22.19.0 || >=24.0.0`（Host 半边）。无运行时依赖、无构建步骤，两半都是普通 JS。

## 安装

```bash
dsh plugin --profile web add dsh-reconnect-guard
```

或用插件管理器（设置 → 插件，或 `plugin_manager` 工具），包名 `dsh-reconnect-guard`。

用插件管理器添加 bundle；不要手改 profile 的 `package.json`，那文件由管理器维护。

### 配置 portal

在给它至少一条 portal 项之前，插件是惰性的。bundle 会插入一行 `reconnect-guard`，在 profile 的
`cordis.patch.yml` 里覆盖它的 `config`：

```yaml
- id: reconnect-guard
  config:
    portalUrls:
      - 'https://your-host.example.ts.net:9443/?go=1'
      - 'http://127.0.0.1:8444/?go=1'
```

`portalUrls` 是绝对 `http://` / `https://` URL 的列表。每项会 trim，非法项忽略，重复项去掉（保留第一次
出现的位置），最多取前 8 项。匹配的项必须与标签页当前页面的 hostname 相同；端口和协议可以不同。

## 证据日志

Host 半边提供一份只限回环的 JSONL 日志，让「那次跳转到底把页面救回来没有」事后可查。

| 接口 | 用途 |
|---|---|
| `GET /dsh-reconnect-guard/config` | `{ ok: true, portalUrls: [...] }`，客户端使用的归一化列表 |
| `GET /dsh-reconnect-guard/health` | `{ ok, events, file }` |
| `GET /dsh-reconnect-guard/events` | 最近 50 条事件 |
| `POST /dsh-reconnect-guard/event` | 追加一条事件 |

路由只对回环 peer 开放（其它回 `403`），读路由收到非 GET 回 `405`。事件写到
`$DSH_HOME/logs/dsh-reconnect-guard/events.log`，一行一个 JSON，超过 256 KB 轮转到 `events.log.1`。
客户端用 `navigator.sendBeacon` 发送（退回 `fetch` 的 `keepalive`）。

| 字段 | 含义 |
|---|---|
| `ts` | 宿主时间戳，ISO-8601 |
| `event` | `armed`（标签页加载了模块）、`redirect`（决定离开）、`returned`（同一标签页带着新 token 回来了） |
| `tab` | 每个标签页一个的 id；`redirect` 与它的 `returned` 共用 |
| `from`、`to` | 去掉查询串的 URL |
| `ms` | `returned` 专用：这次跳转花了多久 |
| `note` | 模块没有匹配到 portal 时为 `inert`，或一句简短原因 |

同一个 `tab` 的两行、相隔几秒，就是端到端的证据。

## 开发

```bash
npm test       # node test/client.test.mjs && node test/host.test.mjs
npm run check  # node --check index.js && node --check client.js
```

- `test/client.test.mjs` 用桩替换模块加载器、`location`、`sessionStorage` 与 `fetch`，不需要浏览器。
- `test/host.test.mjs` 用假请求/响应对象驱动路由，并在临时目录写一份真实日志。

在禁止子进程管道的沙箱里不要跑 `node --test`，按上面直接跑两个文件即可。

## 限制

- 只支持 DSH 网页端，且只认你配置的 portal 项。
- 不配置就惰性：没有 portal URL 就不探测、不跳转。
- portal 项只按 hostname 相等来选；用别的 hostname 打开的页面（比如局域网 IP）匹配不上 tailnet 项。
- 跳转是整页 `location.replace`：触发时标签页里没发出去的输入会丢。跨刷新留住草稿需要另一个插件。
- 限流按标签页记（`sessionStorage`）：60 秒最多一次、每小时最多三次；清站点数据会重置。

## 相关插件

- [dsh-web-updater](https://github.com/ShawThua/dsh-web-updater) — 在 DSH 网页端自己的界面里更新宿主，
  包括带当前 launch token 的手机链接。
- [dsh-draft-persistence](https://github.com/ShawThua/dsh-draft-persistence) — 把未发送的输入框草稿存到宿主，
  刷新或宿主重启后恢复。

完整方案总览：[docs/SETUP.zh-CN.md](https://github.com/ShawThua/dsh-web-updater/blob/main/docs/SETUP.zh-CN.md)。

## 许可证

MIT
