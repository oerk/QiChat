/**
 * ICE 服务器组装：Cloudflare STUN 始终可用，
 * TURN 可同时启用多个提供方（Metered / Cloudflare TURN）。
 *
 * TURN_PROVIDERS 支持逗号分隔，例如 "metered,cloudflare"。
 * metered：有 API key 就动态签发，没有就返回 []，由调用方降级为纯 STUN。
 * cloudflare：需要 Realtime 激活 + secret。
 * 任一提供方失败自动降级，全部失败时只返回 STUN。
 */

type TurnProvider = "metered" | "cloudflare";

const PROVIDER_SET = new Set<TurnProvider>(["metered", "cloudflare"]);

/** Cloudflare STUN：免费、无限制、无需任何密钥 */
function stunServers(): RTCIceServer[] {
  return [{ urls: "stun:stun.cloudflare.com:3478" }];
}

/** 解析 TURN_PROVIDERS，去重、过滤非法值。支持 metered / openrelay / cloudflare 任意组合 */
function parseProviders(raw: string | undefined): TurnProvider[] {
  if (!raw) return [];
  const out: TurnProvider[] = [];
  for (const part of raw.split(",")) {
    let p = part.trim().toLowerCase();
    if (p === "openrelay") p = "metered"; // 旧名字，等价于 metered
    if (PROVIDER_SET.has(p as TurnProvider) && !out.includes(p as TurnProvider)) {
      out.push(p as TurnProvider);
    }
  }
  return out;
}

/** 按 urls 去重，保留先出现的（STUN 优先） */
function dedupe(servers: RTCIceServer[]): RTCIceServer[] {
  const seen = new Set<string>();
  const out: RTCIceServer[] = [];
  for (const s of servers) {
    const list = Array.isArray(s.urls) ? s.urls : [s.urls];
    const fresh = list.filter((u) => {
      const k = String(u).toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (fresh.length > 0) {
      out.push({ ...s, urls: fresh as string | string[] });
    }
  }
  return out;
}

/**
 * Metered TURN 凭据，按优先级自动选择：
 *   1. 应用级 API key（METERED_APP_NAME + METERED_TURN_API_KEY）→ 动态签发，可选 region
 *   2. Open Relay 免费 API key（OPENRELAY_API_KEY）
 *   3. 都没有 → 返回 []，由调用方降级（另一家提供方或纯 STUN）
 * 任一步失败自动落到下一步，全部失败返回 []，由调用方降级为纯 STUN。
 * 凭据不再内置：仓库里不放任何共享 TURN 用户名/密码。
 */
async function meteredServers(env: Env): Promise<RTCIceServer[]> {
  // 1) https://<app>.metered.live/api/v1/turn/credentials?apiKey=...
  if (env.METERED_APP_NAME && env.METERED_TURN_API_KEY) {
    const qs = new URLSearchParams({ apiKey: env.METERED_TURN_API_KEY });
    if (env.METERED_REGION) qs.set("region", env.METERED_REGION);
    const list = await fetchIceList(
      `https://${env.METERED_APP_NAME}.metered.live/api/v1/turn/credentials?${qs}`,
    );
    if (list) return list;
  }

  // 2) Open Relay REST API（Bearer）
  if (env.OPENRELAY_API_KEY) {
    const list = await fetchIceList(
      "https://api.openrelay.metered.ca/v1/turn/credentials",
      { headers: { Authorization: `Bearer ${env.OPENRELAY_API_KEY}` } },
    );
    if (list) return list;
  }

  // 3) 没有 key 就不发 TURN，由调用方降级为另一家或纯 STUN
  return [];
}

/** GET 一个返回 RTCIceServer[] 的接口，失败返回 null */
async function fetchIceList(
  url: string,
  init?: RequestInit,
): Promise<RTCIceServer[] | null> {
  try {
    const res = await fetch(url, init);
    if (!res.ok) return null;
    const data = (await res.json()) as RTCIceServer[] | { iceServers?: RTCIceServer[] };
    if (Array.isArray(data)) return data.length > 0 ? data : null;
    const list = (data as { iceServers?: RTCIceServer[] }).iceServers;
    return list && list.length > 0 ? list : null;
  } catch {
    return null;
  }
}

/** Cloudflare Realtime TURN：需 Realtime 激活 + 短 TTL 凭据 */
async function cloudflareTurnServers(env: Env): Promise<RTCIceServer[]> {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return [];
  if (env.TURN_ENABLED === "false") return [];

  // 用量保护：达到阈值就不再签发，只保留 STUN + 其他提供方
  const overBudget = await isOverTurnBudget(env);
  if (overBudget) return [];

  try {
    const res = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttl: 3600 }),
      },
    );
    if (!res.ok) return [];
    const data = (await res.json()) as { iceServers?: RTCIceServer[] };
    return data.iceServers ?? [];
  } catch {
    return [];
  }
}

/**
 * 本月 Cloudflare TURN egress 是否已超过阈值。
 * 查询结果按隔离进程缓存 10 分钟，避免每个 ICE 请求都打 GraphQL。
 */
const usageCache = new Map<string, { over: boolean; at: number }>();
const USAGE_TTL_MS = 10 * 60 * 1000;

async function isOverTurnBudget(env: Env): Promise<boolean> {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) return false;
  const stopGb = Number(env.TURN_STOP_GB ?? "950");
  if (!Number.isFinite(stopGb) || stopGb <= 0) return false;

  const month = new Date().toISOString().slice(0, 7); // YYYY-MM
  const hit = usageCache.get(month);
  if (hit && Date.now() - hit.at < USAGE_TTL_MS) return hit.over;

  const over = await queryTurnEgress(env, month, stopGb);
  usageCache.set(month, { over, at: Date.now() });
  return over;
}

/** GraphQL 查询本月 TURN egress（GB）。出错时保守返回 false（不阻断服务）。 */
async function queryTurnEgress(env: Env, month: string, stopGb: number): Promise<boolean> {
  const since = `${month}-01T00:00:00Z`;
  try {
    const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.CF_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: `query($since: Date!, $accountTag: String!) {
          viewer {
            accounts(filter: { accountTag: $accountTag }) {
              callsTurnUsageAdaptiveGroups(
                filter: { datetime_ge: $since }
                limit: 1
              ) {
                max { egressBytes }
              }
            }
          }
        }`,
        variables: {
          since,
          accountTag: env.CF_ACCOUNT_ID,
        },
      }),
    });
    if (!res.ok) return false;
    const json = (await res.json()) as {
      data?: {
        viewer?: {
          accounts?: Array<{
            callsTurnUsageAdaptiveGroups?: Array<{ max?: { egressBytes?: number } }>;
          }>;
        };
      };
    };
    const group =
      json.data?.viewer?.accounts?.[0]?.callsTurnUsageAdaptiveGroups?.[0];
    const bytes = group?.max?.egressBytes ?? 0;
    const gb = bytes / 1024 ** 3;
    return gb >= stopGb;
  } catch {
    return false;
  }
}

export async function getIceServers(env: Env): Promise<Response> {
  const masterOff = env.TURN_ENABLED === "false";
  // 写谁 = 用谁：不写哪家，哪家的条目不下发。顺序只决定条目在 iceServers 里的先后，
  // 浏览器不按这个选路（ICE 给所有 TURN 收集 relay 候选，再按候选对优先级挑）。
  // 某家没配 key、调用失败或被 TURN_STOP_GB 熔断 → 该家返回 []，自动落到下一家。
  // 默认 metered,cloudflare：只写 "metered" 的话，只配 Cloudflare key 的部署一家都用不上。
  // TURN_PROVIDERS="" 只发 STUN；TURN_ENABLED="false" 是总开关。
  const raw = env.TURN_PROVIDERS ?? env.TURN_PROVIDER ?? "metered,cloudflare";
  const providers = masterOff ? [] : parseProviders(raw);

  // Cloudflare STUN 始终返回
  const base = stunServers();

  // configured = 配置里写了谁（TURN_PROVIDERS 解析结果），providers = 实际发出凭据的家。
  // 只回显配置名，不含任何密钥。
  if (providers.length === 0) {
    return Response.json({ iceServers: base, providers: [], configured: [] });
  }

  const results = await Promise.allSettled(
    providers.map((p) =>
      p === "metered" ? meteredServers(env) : cloudflareTurnServers(env),
    ),
  );

  const extra: RTCIceServer[] = [];
  const active: string[] = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled" && r.value.length > 0) {
      extra.push(...r.value);
      active.push(providers[i]);
    }
  });

  return Response.json({
    iceServers: dedupe([...base, ...extra]),
    providers: active,
    configured: providers,
  });
}
