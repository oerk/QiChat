# 部署到 Cloudflare

把这份仓库部署到你自己的 Cloudflare 账号，从零到上线。TURN 的免费额度、申请条件、`TURN_PROVIDERS` 语义在 [README](../README.md) 的「⚠️ 部署前必须配自己的 TURN key」一节，这里不重复；命令清单和架构坑在 [AGENTS.md](../AGENTS.md)。

## 1. 前置条件

- **Cloudflare 账号**：免费计划就够用（本项目不收费的部分：静态资源请求免费；Worker Free = 10 万请求/天，超了返回 Error 1027；Durable Objects Free 只支持 SQLite 后端 = 10 万请求/天、5 GB 存储，**超任一免费限额该类型操作直接报错，不会产生费用**。数字以官方定价页为准）
- **Node 22 / npm 11**
- 本地已 `npm install`

## 2. 首次部署

```bash
npx wrangler login      # 浏览器授权，一次即可
npm run deploy          # = npm run build && wrangler deploy
```

`npm run deploy` 这一条会**同时**创建四样东西（都写在 `wrangler.toml` 里）：

| 东西 | 来自 | 说明 |
|---|---|---|
| Worker `p2p-chat` | `name` + `main = "server/index.ts"` | 处理 `/api/*` |
| Durable Object `Room` | `[[durable_objects.bindings]]` + `[[migrations]]` | 每个聊天房间一个实例（SQLite 后端） |
| 静态资源托管 | `[assets] directory = "./dist"` | 页面与图标直接走静态资源；`run_worker_first = ["/api/*"]` 让只有 `/api/*` 先进 Worker |
| Cron 触发器 | `[triggers] crons = ["15 * * * *"]` | 每小时 15 分清理过期留言和闲置房间 |

**migration 不用手动执行**：`[[migrations]] tag = "v1"` 在 `wrangler deploy` 时自动应用（官方原文 "All migrations are applied at deployment"）。但注意——**一旦某个 Worker 用过一个 migration tag，之后每次部署都必须继续带 migration tag**；只有新建 / 改名 / 删除 Durable Object 类才需要加新 tag，改已有类的代码不需要。

部署完，打开 `https://你的worker名.你的子域.workers.dev/`：能进落地页说明**静态资源**通了（页面和图标走 `[assets]`，不经过 Worker）；Worker 要看下一节的 `/api/*` 自检才算验证到。

## 3. 配置 secrets 与 vars

先分清两类：

- **key 类必须用 `npx wrangler secret put <名字>` 存**——secret 不进 git、不进前端 bundle、不出现在任何响应里
- **非密钥（应用名、key ID、账号 ID、开关）可以写进 `wrangler.toml` 的 `[vars]`**——`[vars]` 是明文进仓库的，写 key 等于公开

`server/env.d.ts` 里 `Env` 的**全部字段**如下（表里没有的变量，代码读到的都是 `undefined`）：

| 变量 | 放哪 | 必须吗 | 不配会怎样 |
|---|---|---|---|
| `ASSETS` | 绑定（`wrangler.toml` 的 `[assets]`） | 部署时自动创建 | 不用配，`wrangler deploy` 自动绑定 |
| `ROOM` | 绑定（`[[durable_objects.bindings]]`） | 部署时自动创建 | 不用配，同上 |
| `TURN_PROVIDERS` | `[vars]` | 可选 | 走默认值（默认尝试哪几家见 README），写谁 = 用谁 |
| `TURN_PROVIDER` | `[vars]` | 可选（旧配置兼容） | 只有 `TURN_PROVIDERS` 没写时才读它 |
| `TURN_ENABLED` | `[vars]` | 可选 | 不配 = 开；写 `false` 一律只发 STUN |
| `TURN_STOP_GB` | `[vars]` | 可选 | 用默认熔断线（多少 GB 见 README） |
| `TURN_KEY_ID` | `[vars]`（非密钥） | 配 Cloudflare TURN 时要 | 该家返回空，落到下一家或只剩 STUN |
| `TURN_KEY_API_TOKEN` | **secret** | 配 Cloudflare TURN 时要 | 同上 |
| `CF_API_TOKEN` | **secret**（Account Analytics 权限） | 可选 | **不配 = `TURN_STOP_GB` 熔断完全不生效**，Cloudflare 超量按 README 写的单价直接计费 |
| `CF_ACCOUNT_ID` | `[vars]`（非密钥） | 配 `CF_API_TOKEN` 时要 | 同上（两个必须成对） |
| `METERED_APP_NAME` | `[vars]`（非密钥） | 配 Metered 时要 | 该家返回空 |
| `METERED_TURN_API_KEY` | **secret** | 配 Metered 时要 | 同上 |
| `METERED_REGION` | `[vars]` | 可选 | 用默认 region |
| `OPENRELAY_API_KEY` | **secret** | 可选（备选） | 不走 Open Relay；启用方式见下 |

```bash
npx wrangler secret put METERED_TURN_API_KEY   # Metered 凭据级 API key
npx wrangler secret put TURN_KEY_API_TOKEN     # Cloudflare TURN API token
npx wrangler secret put CF_API_TOKEN           # 可选，配了才启用熔断
npx wrangler secret put OPENRELAY_API_KEY      # 可选
```

```toml
[vars]
TURN_PROVIDERS = "..."     # 语义与默认值见 README
METERED_APP_NAME = "你的应用名"
TURN_KEY_ID = "你的TURN_KEY_ID"
CF_ACCOUNT_ID = "你的账号ID"
```

> **secret 名字打错会怎样**：不报错。`Env` 里这些字段全是可选的，读到 `undefined` 后代码里的守卫（如 `if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return [];`）直接静默跳过该功能——**表现是「部署成功但 TURN 没生效」**，所以配完一定要做下一节的验证。

## 4. 部署后验证

**① 接口自查**

```bash
curl -s https://你的域名/api/rooms/demo1234/ice
```

按返回的三个字段读：

| 你看到的 | 意味着 | 下一步 |
|---|---|---|
| `configured: []` | 总开关关了（`TURN_ENABLED=false`）、`TURN_PROVIDERS` 是空串，**或里面写的提供方名全都不合法**（拼错的名字会被过滤掉） | 想用 TURN 就改 `[vars]`，名字只认 README 列的那几个 |
| `configured` 非空、`providers: []`，**你还没填任何 key** | 正常——`configured` 只是「会去尝试谁」的名单 | 按第 3 节填 key |
| `configured` 非空、`providers: []`，**你已经填过 key** | key 填错 / secret 名字打错（读到 `undefined`）/ 该家的配套变量漏了（如只给了 `METERED_TURN_API_KEY` 没给 `METERED_APP_NAME`）/ 该家被熔断 | 核对第 3 节的表，两家各自的 key 必须**成对**填 |
| `providers` 含某家名字 | 那家真的在发凭据 | 没问题 |
| `iceServers` 里出现任何 `username`/`credential` 而你没配过 key | 有人往仓库里塞了内置凭据 | 删掉（本仓库已移除，不该出现） |

> 这些失败在代码里是**静默返回空**的（`server/` 下没有任何 `console.*`），所以 `npx wrangler tail` 看不到它们——**核对第 3 节的表比看日志管用**。

**② 走一遍真流程**：打开站点 → 建房 → 另一个设备/浏览器加入 → 发条文字。能连上说明 Worker、DO、信令 WebSocket、DataChannel 全通。

**③ 看实时日志**：

```bash
npx wrangler tail
```

## 5. 自定义域名（可选）

控制台路径：**Workers & Pages → 选中你的 Worker → Settings → Domains & Routes → Add → Custom Domain**。前提是这个域名的 zone 已在**同一账号**下，且该 hostname 没有已被占用的 CNAME；之后 Cloudflare 自动建 DNS 记录并签发证书（多级子域也支持）。注意 `www` 和根域是两个 hostname，要分别加。

也可以不进控制台，在 `wrangler.toml` 里写 `[[routes]]` + `custom_domain = true`，随部署创建。

> 界面和字段名会变，**以[官方文档](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)为准**。

## 6. 常见报错

| 现象 | 原因 | 处理 |
|---|---|---|
| `wrangler login` 报授权失败 / 400 | 本地 OAuth 过期（本机实际遇到过） | 重新 `npx wrangler login` |
| 部署报 `assets directory ... does not exist` | `wrangler.toml` 指向 `./dist`，但你没先 build | `npm run build`（`npm run deploy` 已内置） |
| DO migration 报 tag 已用过 / 冲突 | 某个 migration tag 已经在这个环境应用过 | 改已有 DO 类不需要新 tag；新建/改名/删除类才加新 `[[migrations]]` tag |
| 部署成功但 TURN 死了 | secret 名字打错 → `env.X` 是 `undefined`，**不报错** | 第 3 节的表核对名字，第 4 节验证 |
| 本地 e2e 报落地页 `/` 404（其它文件 200） | `wrangler dev` 持有过期的静态资源清单 | `touch dist/index.html` 或重启 `npm run dev:worker` |
| 想改代码后线上没生效 | 改的是本地、没部署 | `npm run deploy`；e2e 只测本地 `dist/` |

**`npm run dev:worker` 和 `npm run deploy` 不是一回事**：前者只在本机 8787 起服务（含 DO 本地模拟），不碰线上；后者才是发布。

## 7. 回滚与清理

```bash
npx wrangler versions list         # 列出版本（Workers 保留最近 30 天）
npx wrangler rollback <version-id> # 回滚到指定版本
```

> **`wrangler rollback` 是立即生效的生产写操作。** 不带 `<version-id>` 时它会回滚到「上一个稳定版本」，而且**在非交互环境里不会停下来等确认**——本机实测过：它自己接受了默认消息和 `confirm` 的默认值 `true`，直接把 100% 流量切了过去（连 `npx wrangler versions` 这种「只想看看」的裸命令也会因为 TTY 缺失而走完整流程）。交互式终端里会问一次，但也只问一次。稳妥顺序：`npx wrangler versions list` 记下 ID → `npx wrangler rollback <version-id>`；自动化脚本里才故意加 `--yes`。

> **删 Worker = 删数据**：Durable Object 里的房间和留言数据跟着 Worker 一起没，没有独立的「只删代码留数据」。要留数据就先 `npx wrangler versions list` 记下 ID 回滚，别直接删。
