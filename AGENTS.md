# AGENTS.md

## 项目

1 对 1 P2P 聊天 + 留言，全部跑在 Cloudflare 免费额度上。不用 PeerJS，用原生 `RTCPeerConnection`。

- 前端：Vue 3 + TypeScript + Vite（无路由库、无 Pinia、无 UI 组件库）
- 后端：Cloudflare Worker + Durable Object（SQLite + WebSocket Hibernation）
- 构建产物由 Workers Static Assets 托管，`wrangler deploy` 一条命令同时部署静态资源、Worker、DO

## 已验证的命令

以下命令都在本机实际跑通过，改动后按这个顺序验证：

```bash
npm install                 # Node 22 / npm 11
npm run check               # server(tsc) + frontend(vue-tsc) 双类型检查
npm run build               # 类型检查 + vite build → dist/
npm run dev                 # 前端 5173，/api 代理到 8787
npm run dev:worker          # 后端 8787（含 DO 本地模拟）
npm run test:e2e            # 端到端，需先起 dev:worker，且必须先 npm run build
npm run test:env            # 环境体检，解释 e2e 的点击绕行
npm run deploy              # build + wrangler deploy（需先 wrangler login）
```

**e2e 测的是 `dist/`，不是源码**：`wrangler.toml` 的 `[assets] directory = "./dist"`，
只改源码不重跑 `npm run build` 的话，e2e 跑的是上一次的旧 bundle（表现为「改了没生效」）。
所以每次 `npm run test:e2e` 之前都要 `npm run build`。

`npm run test:e2e` 覆盖：站点标题、图标与 ICE 配置（favicon/manifest 可取、manifest 内容为「启聊」、PNG 回退 icon、标题为「启聊」、副标题不是红底横幅、/ice 没配 key 返回 Cloudflare STUN、默认 metered,cloudflare）、首页源码链接（新标签/非默认样式）、聊天页新开聊天室（真开标签、当前房间不受影响、房间页无源码链接）、存档列表标题按 备注 > 房间名 > 房间ID、落地页建房、5 分钟邀请、WebRTC 建连、双向文字聊天、2 MB 文件传输（校验 SHA-256）、留言 60 天/3 天生命周期、二维码内容解码比对、邀请过期拒绝、白天/夜晚主题切换、消息行 DOM 顺序（时间在气泡上方）、房间名创建/编码/随分享链接传播、称呼同步与备注隔离、码点截断、房主改名与 hash 重写、重连后 profile 补发、访客长期通行证（下发/校验/坏凭据文案）、存档一键重进、重进后拉取等待中的留言、落地页存档列表/一键返回/加入框粘贴/删除、文件分块 AES-GCM（counter 布局/明文不可见/收端还原/发送端完成）、单槽拒收第二个文件、脏存档不影响落地页、双向混版本挡板（无 `salt` / 无 `v:2`）。当前 130 项全过。

## 架构要点

- 每个房间一个 Durable Object，房间 ID 用 `idFromName(roomId)`
- 角色（host/guest）必须放在 **WebSocket tag** 里，不能放实例字段——休眠后实例字段会丢
- 信令处理必须串行（`Signaling` 里的 promise 链），`setRemoteDescription` 之前到达的 ICE candidate 要排队
- 只有 host 创建 DataChannel；创建方要自己接 `onDataChannel` 回调，`ondatachannel` 只在对端触发
- 两条 DataChannel：`chat`（JSON，含文件控制消息）、`file`（二进制块）
- 留言只存 AES-GCM 密文，密钥来自 URL `#` 片段，不发给服务器
- 房间闲置清理 = 未读留言保留期 + 30 天（`ROOM_IDLE_MS`），用 alarm 调度，不要每小时全量扫描
- ICE **并行**查询 `TURN_PROVIDERS` 里配置的所有家（默认 `metered,cloudflare`），把有凭据的都发给浏览器；顺序只决定 `iceServers` 数组里的先后，**浏览器不按它选路**（按候选对优先级挑）；没配 key 的家返回空自动跳过、一家都没配就只剩 Cloudflare STUN；**内置 TURN 凭据已移除**，`/ice` 额外返回 `configured`（配置了谁）与 `providers`（实际生效谁）两个字段
- **房间名只走 URL `#` 片段**（`roomHash()` 用 `URLSearchParams` 拼），靠分享链接传播，不进 DO、不加接口——所以房主改名后要重新分享，对方才看得到
- **称呼走聊天通道的 `profile` 消息**，内容和聊天文字一样用房间密钥 `seal()` 加密；旧版本收到后 `decodeChat` 能解析但 `switch` 无分支，会静默忽略，不需要混版本挡板
- **备注只落 `localStorage`**（`p2p-chat:names`，按 `roomId:role` 分条），绝不通过任何通道外传；显示优先级 `我的备注 || 对方同步来的名字 || "对方"`
- 两条通道都 open 时 `watch(enabled)` 补发一次 `profile`，同时覆盖首连和重连
- **访客长期通行证**：guest 首次用 5 分钟邀请进来后，DO 签发一个房间级 `guestPass`（`ctx.storage`，无独立过期，闲置清理时一起删），经由 `guest-pass` 帧下发；客户端把它写进 URL `#` 片段并存进 `localStorage` 存档（`p2p-chat:rooms`）。**存档里的 pass 优先于 URL 里的 `?invite`**（邀请会过期，通行证不会）
- **文件也做应用层加密**：每 16 KiB 分块 `AES-GCM(房间密钥, nonce = salt(8) ‖ counter(4 BE))`，线上格式 `uint32 BE counter` + 密文。接收端解密必须串行（`subtle.decrypt` 异步，promise 顺序不保证），进度按明文字节算
- **对方重进 = 新的 RTCPeerConnection**：host 收到 `peer-joined` 必须换一条新 PC 再回 offer，在已经 `failed` 的旧 PC 上重协商会一直卡在 `connecting`；信令 WebSocket 保持不动，避免 `ROOM_FULL` 竞态

## 坑（都是实际踩过的）

- **留言已读判定**：GET 必须带 `?role=`，只有「非发送方」拉到才算已读。否则发信方自己刷新一次就把对方的 60 天未读期砍成 3 天。
- **响应式代理**：`ref([]).push(obj)` 之后，渲染用的是代理副本，直接改原始 `obj` 不会触发更新（界面会永远停在「发送中…」）。要么 push 后取 `arr[i]` 再改，要么用 `find()` 拿到的代理。
- **`reactive()` 不要包 `RTCDataChannel`**：会深度代理原生对象，用 `shallowReactive`。
- **`readyState` 不是响应式的**：通道从 `connecting`→`open` 不会触发重渲染，需要手动 bump 一个计数器。
- **Worker 转发给 DO 时要改写路径**：`stub.fetch(request)` 保留 `/api/rooms/:id/...`，DO 内部按 `/messages` 判断会 404。
- **拒绝 WebSocket 要先 accept 再 close**：直接返回 HTTP 409 的话浏览器只触发 `onerror`，前端拿不到 4408/4009 这类码。被拒的 socket 打 `rejected` tag，避免 `webSocketClose` 误报 `peer-left`。
- **`App.vue` 的 `link` 是初始化时解析一次的常量，且全项目没有 `hashchange` 监听**：改 `location.hash` 不会让它重新求值。所以房主改名必须同时更新 `roomName` 这个 ref **和** hash，绝不能靠改 hash 触发重新解析，也绝不能 `location.reload()`（那会把整个 `useRoom` 和 WebRTC 连接重建一遍）。
- **`wrangler dev` 可能持有过期的静态资源清单**：刚 `npm run build` 完，e2e 却报落地页 `/` 或 `/index.html` 404（其它文件 200）。`touch dist/index.html` 或重启 `dev:worker` 即可。
- **`page.$(sel)` 找不到元素时 resolve `null`，不抛异常**：`p3.$(sel).then(() => true)` 这种写法永远为真，测试在功能缺失时也会绿。判空要写 `!!(await page.$(sel))`。
- **只改 hash 的链接是同文档导航**：`location.href = 同源/#...` 不会重新加载，项目又没有 `hashchange` 监听——落地页「继续上次的房间」必须 `location.href = url` 之后再 `location.reload()`（同 `createRoom`）。
- **同 origin 的 `localStorage` 在所有 page 之间共享**：访客存档里的通行证会把旧测试的「坏 invite」顶掉，所以验证 invite 单独失效的断言必须放进 `browser.createBrowserContext()`（干净存储），否则永远等不到错误提示。
- **`innerText.includes(id.slice(0,8))` 会撞车**：同一房间的 host 行和 guest 行前缀相同，存档列表断言要按 `data-room` + `data-role` 精确定位。
- **文件收发都是单槽**：待发文件、`salt`、接收状态各只有一份。新的 `file-meta` 或选新文件时，只要上一单还在 `pending`/`transferring` 就必须直接拒绝，否则新单会被旧单的 accept 顶着发错字节，两边的行再也对不上。
- **等缓冲排空不能只靠 `bufferedamountlow` 事件**：小文件收尾时 `bufferedAmount` 可能已经低于阈值，事件永远不会触发，`sendFile` 挂死、发送端永远停在「传输中」。`waitForDrain` 改成轮询 `bufferedAmount`。
- **`b64decode(msg.salt)` 要包 try**：对端发来的 `salt` 是任意字符串，`atob` 抛 `InvalidCharacterError` 会变成未捕获的 rejection，行永远停在「等待中」。

## 测试环境的坑（不是应用 bug）

本机 headless Chrome 138 里 **IntersectionObserver 回调不触发**，而 puppeteer 的 `scrollIntoViewIfNeeded` 依赖它，所以 `page.click()` / `handle.click()` 会永久挂起。e2e 里统一用 `realClick()`（`clickablePoint()` 拿坐标 + `page.mouse.click()`）。

`realClick()` 里必须**先调原生 `el.scrollIntoView({block:"center"})` 再取 `clickablePoint()`**：puppeteer 默认 viewport 是 **800×600**，元素滚出视口时 `getContentQuads` 拿不到盒子，`clickablePoint()` 直接抛 `Node is either not clickable or not an Element`（落地页卡片一高就会踩到）。原生 `scrollIntoView` 是纯 DOM，不依赖 IntersectionObserver，可用。

另外 `page.waitForFunction` 默认按 `rAF` 轮询，本机渲染管线不正常会假超时——**所有 `waitForFunction` 都要显式写 `polling: 100`**。

## 目录

```
server/            Worker + Durable Object
  index.ts         路由（静态资源 / ws / ice / invites / messages）
  room.ts          DO：信令、留言、邀请、alarm 清理
  ice.ts           ICE 组装（Metered / Cloudflare，可同时启用）
  types.ts         信令与留言的共享类型
  env.d.ts         Env 与 WebRTC 最小类型声明
src/
  lib/             纯 TS，不依赖 Vue：peer/signaling/protocol/crypto/fileTransfer/turn/roomLink/text/names/savedRooms
  composables/     useRoom（状态绑定）、useTheme
  components/      ChatPanel / NotePanel / FilePanel / ShareDialog / ConnectionStatus / ThemeToggle
  App.vue          落地页 + 房间页
e2e/               run.mjs 端到端，debug.mjs 环境体检
wrangler.toml      assets + DO binding + migration + cron
```
