# 启聊 — 1 对 1 点对点聊天

一个**只属于两个人**的聊天室：文字、文件、留言，浏览器之间直连传输，服务器只负责帮你俩碰头。

不依赖 PeerJS，用的是原生 `RTCPeerConnection`；整套跑在 Cloudflare 免费额度上（Worker + Durable Object + 静态资源），没有第三方服务。

**在线预览**：https://p2p-chat.shoh4ood.workers.dev/ —— 作者的部署实例，打开就能建房试用（未配 TURN key，只有 STUN 兜底，双方都在对称 NAT 时可能连不上）。

---

## 消息是怎么走的

这是这个项目唯一需要先讲清楚的事：

```
你 ──文字/文件──► 对方        走 WebRTC DataChannel，点对点
      │
      └──只有「碰头」经过服务器──► 信令 + 留言暂存
```

- **聊天内容和文件不经过服务器**。服务器只做信令（帮你俩交换网络参数）和留言暂存，永远看不到聊天原文。
- **留言是加密后才存的**：AES-GCM 密文，密钥藏在链接的 `#` 片段里。浏览器不会把 `#` 后面的东西发给服务器，所以服务端拿到的只是一段没有钥匙的密文。
- 三层加密各管一段：传输层 HTTPS/WSS、WebRTC 自带 DTLS、**文件和留言**的应用层 AES-GCM。文件按 16 KiB 分块，每个文件用独立随机前缀 + 递增计数器拼出每块的 nonce。
- **聊天不落库**：刷新页面就没了，也不排队——对方不在线时消息直接提示未送达，不会替你存着。

## 能做什么

| | 说明 |
|---|---|
| **文字聊天** | 实时，带送达状态；对方不在线时会明确告诉你 |
| **文件传输** | 单个最大 **15 MB**，端到端加密，传完可校验哈希 |
| **留言** | 对方不在线时写给他。**他读到后 3 天删除**，一直没读则 **60 天过期** |
| **重进** | 访客首次进入后拿到长期通行证，之后回首页点「继续上次的房间」即可一键重进，不必再要邀请 |
| **分享** | 生成 5 分钟有效的邀请链接和二维码；房主自己的链接永不过期 |
| **房间名** | 建房时可以起个名字，随分享链接一起传给对方 |
| **称呼** | 你填的显示名会同步给对方；你给对方起的备注**只存在你自己浏览器里**，不会传出去 |
| **主题** | 白天 / 夜晚，跟随系统并记住你的选择 |

## 怎么用

1. 打开页面，（可选）填个房间名，点**创建房间**。
2. 点**分享 / 二维码**，把链接或二维码发给对方——邀请 5 分钟内有效。
3. 对方打开链接即可加入，之后就是直连聊天了。
4. 想找对方但对方不在线？切到**留言**页签写一条，他下次进来就能看到。
5. 之后再回来，首页卡片下方会列出「继续上次的房间」，点一下就回到原房间（房主和访客都会各自留一份存档）。

房间闲置 **90 天**会自动清理，未读的留言也随之消失。房间名不在服务端，它只活在链接里。

## 限制

- **只支持 1 对 1**，第二个加入的人会被拒绝——这是有意的，不是 bug。
- 聊天记录**不保存**，刷新即消失；需要留存的话请用留言。
- 需要双方都能建立 P2P 连接。极端网络环境下会走 TURN 中转——**TURN 需要你自己配 key**（见下方「部署前必须配自己的 TURN key」），不配就只有免费的 STUN 兜底，双方都在对称 NAT 时可能连不上。

## ⚠️ 部署前必须配自己的 TURN key

内置的共享 TURN 凭据**已从源码移除**，TURN 只能来自你自己配置的 API key。

**不配 key 会怎样**：`/api/rooms/:id/ice` 只返回 Cloudflare STUN（免费无限、不用 key）。绝大多数网络靠打洞就能直连，但**双方都在对称 NAT**（公司网络、部分移动网络）时会连不上——这时才轮到 TURN 兜底。

> 泄露一把 TURN 凭据能干什么、不能干什么：**能**拿它中转自己的流量、消耗你的额度（被限速甚至封禁）；**不能**读到任何聊天内容（DTLS + 文件/留言的应用层 AES-GCM，密钥只在链接 `#` 片段里）。账号级 `secretKey` 代码里没有，也永远不会下发。

### `TURN_PROVIDERS`：写谁 = 用谁

```
不写 TURN_PROVIDERS            = metered,cloudflare（默认）
TURN_PROVIDERS = "cloudflare"  = 只用 Cloudflare TURN
TURN_PROVIDERS = "metered"     = 只用 Metered
TURN_PROVIDERS = ""            = 只用 Cloudflare STUN，仓库和接口里彻底没有凭据
TURN_ENABLED = "false"         = 总开关，一律只发 STUN
```

**可靠的是「写谁」**：不写哪家，哪家的条目根本不下发——想只烧某一家的额度，就把另一家从列表里去掉。**顺序只决定条目在 `iceServers` 数组里的先后，浏览器并不按这个选路**：同时配两家时，ICE 会给两家都收集 relay 候选、再按候选对优先级挑，实际走哪家不一定。另外某家没配 key、调用失败或被 `TURN_STOP_GB` 熔断，该家返回空，**自动落到下一家**。

### 免费额度与申请条件

| 提供方 | 免费额度 | 要信用卡吗 | 超量后果 | 怎么申请 |
|---|---|---|---|---|
| **Cloudflare Realtime TURN** | 1,000 GB/月 egress（与 SFU 共用；入流量免费） | **需要**（开通 Realtime/TURN 要绑卡；Cloudflare 免费计划注册本身不要卡，两回事） | **$0.05/GB 直接计费，官方没写停点** → 本项目内置 `TURN_STOP_GB`（默认 950 GB）熔断兜底，**但要先配 `CF_API_TOKEN` + `CF_ACCOUNT_ID` 才生效**（见下「配置」，不配就是无上限计费） | Cloudflare 账号 → 激活 Realtime → 建 TURN key，拿 `TURN_KEY_ID` + `TURN_KEY_API_TOKEN` |
| **Metered（自家 app）** | 500 MB/月（入+出），定价页标为 Free Trial | **不要**（定价页明写 No credit card required） | 免费档硬上限，官方没写超了会怎样 | 注册账号 → 建 app → 拿 `METERED_APP_NAME` + `METERED_TURN_API_KEY` |
| **Metered Open Relay** | 20 GB/月 | 官方页面没写；有第三方称要绑卡才给 20 GB | 未公布 | 免费账号 → 拿 `OPENRELAY_API_KEY` |
| Cloudflare STUN | 免费无限 | 不要 | 无 | 无，永远可用 |

*额度与条款以各家官方页面为准，会变。*

### 配置

密钥走 `wrangler secret put`，**不要写进 `wrangler.toml` 的 `[vars]`**（`[vars]` 是明文进仓库的）：

```bash
npx wrangler secret put METERED_TURN_API_KEY     # Metered 凭据级 API key
npx wrangler secret put TURN_KEY_API_TOKEN       # Cloudflare TURN API token
npx wrangler secret put OPENRELAY_API_KEY        # 可选，Open Relay
npx wrangler secret put CF_API_TOKEN             # 可选，查用量；配了才启用 TURN_STOP_GB 熔断（Account Analytics 权限）
```

应用名、key ID、账号 ID 不是密钥，可以放 `[vars]`：

```toml
[vars]
TURN_PROVIDERS = "metered,cloudflare"   # 写谁 = 用谁
METERED_APP_NAME = "你的应用名"
TURN_KEY_ID = "你的TURN_KEY_ID"
CF_ACCOUNT_ID = "你的账号ID"            # 配套 CF_API_TOKEN，启用 TURN_STOP_GB 熔断
```

> **Open Relay** 走的是 Metered 同一套代码：配好 `OPENRELAY_API_KEY` 之后，在 `TURN_PROVIDERS` 里写 `metered`（或旧名 `openrelay`，两者等价）即可。

### 自查

```bash
curl -s https://你的域名/api/rooms/demo1234/ice
# configured=[]                          → 总开关关了（TURN_ENABLED=false）或 TURN_PROVIDERS=""
# configured 非空、providers=[]、你还没填 key → 正常：configured 只是「会去尝试谁」的默认名单，按上面「配置」填 key 即可
# 同上，但你已经填过 key                  → key 填错 / secret 名字打错 / 配套变量漏了（server/ 无 console，tail 看不到，对着「配置」那张表核对）
# providers 含 "metered" / "cloudflare"    → 对应那家在发凭据
# iceServers 里出现旧的共享凭据            → 内置凭据没删干净（人工 grep 仓库确认）
```

`configured` = `TURN_PROVIDERS` 里写了谁（也就是会去尝试谁），`providers` = 实际发出凭据的家。两个都只回显名字，不含任何密钥。

## 开发

```bash
npm install
npm run dev          # 前端 5173
npm run dev:worker   # 后端 8787，另开一个终端
npm run test:e2e     # 端到端（先起 dev:worker，且必须先 npm run build）
npm run deploy       # 部署（需先 npx wrangler login）
```

技术栈：**Vue 3 + TypeScript + Vite**（无路由库、无 Pinia、无 UI 组件库）+ **Cloudflare Worker / Durable Object**。

部署到 Cloudflare 的完整步骤（首次部署、secrets 清单、部署后验证、自定义域名、常见报错、回滚）见 [`docs/deploy.md`](./docs/deploy.md)。

命令的完整清单、架构要点、以及踩过的坑，都在 [`AGENTS.md`](./AGENTS.md) 里——那份是写给接手的人（和 AI）的，这份是写给第一次打开仓库的人的。
