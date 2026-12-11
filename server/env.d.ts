/**
 * Worker 环境变量与绑定。
 * 部署后可用 `npm run cf-typegen` 重新生成更完整的类型。
 */

/** WebRTC 相关的最小类型（服务端只做转发，不实现 WebRTC） */
interface RTCIceCandidateInit {
  candidate?: string | null;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

interface RTCIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

interface Env {
  /** 静态资源（Vite 构建出的 dist/） */
  ASSETS: Fetcher;
  /** 每个房间一个 Durable Object */
  ROOM: DurableObjectNamespace;

  /** ICE 提供方，逗号分隔可同时启用多个：metered / openrelay / cloudflare
   *  例如 "metered,cloudflare"。留空 = 只用 Cloudflare STUN */
  TURN_PROVIDERS?: string;
  /** 兼容旧配置：单个提供方名 */
  TURN_PROVIDER?: string;
  /** 总开关，false 时一律只用 STUN */
  TURN_ENABLED?: string;
  /** 本月 egress 达到多少 GB 时停发 Cloudflare TURN 凭据 */
  TURN_STOP_GB?: string;

  /** Cloudflare TURN key ID（非密钥，可放 [vars]；需 Realtime 激活） */
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  /** 查询 TURN 用量的 API token，需 Account Analytics 权限（secret） */
  CF_API_TOKEN?: string;
  CF_ACCOUNT_ID?: string;

  /** Metered 应用名（https://<app>.metered.live），配 METERED_TURN_API_KEY 用 */
  METERED_APP_NAME?: string;
  /** Metered credential-scoped API key（可下发给前端的那把，这里仍放服务端） */
  METERED_TURN_API_KEY?: string;
  /** 可选 region：global / asia / europe / us_east ... */
  METERED_REGION?: string;
  /** Metered Open Relay 免费 API key（备选，和上面二选一） */
  OPENRELAY_API_KEY?: string;
}
