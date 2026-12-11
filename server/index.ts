/**
 * Worker 入口：静态资源 + 信令 WebSocket + 留言 API + ICE 凭据
 */
import { Room } from "./room";
import { getIceServers } from "./ice";

export { Room };

const ROOM_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // ── 静态资源（/api 之外全部走 Vite 构建产物）──────────────────
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }

    // ── /api/rooms/:id/ws → 信令 WebSocket ──────────────────────
    const wsMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/ws$/);
    if (wsMatch) {
      const roomId = wsMatch[1];
      if (!ROOM_ID_RE.test(roomId)) {
        return new Response("Bad room id", { status: 400 });
      }
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("Expected websocket", { status: 426 });
      }
      const stub = env.ROOM.get(env.ROOM.idFromName(roomId));
      // 角色和邀请通过 query 传给 Durable Object
      return stub.fetch(request);
    }

    // ── /api/rooms/:id/ice → STUN / TURN 凭据 ───────────────────
    const iceMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/ice$/);
    if (iceMatch) {
      if (!ROOM_ID_RE.test(iceMatch[1])) {
        return new Response("Bad room id", { status: 400 });
      }
      return getIceServers(env);
    }

    // ── /api/rooms/:id/invites → 生成 5 分钟邀请 ─────────────────
    const inviteMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/invites$/);
    if (inviteMatch) {
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405 });
      }
      if (!ROOM_ID_RE.test(inviteMatch[1])) {
        return new Response("Bad room id", { status: 400 });
      }
      const stub = env.ROOM.get(env.ROOM.idFromName(inviteMatch[1]));
      return stub.fetch(new Request("https://room/invite", { method: "POST" }));
    }

    // ── /api/rooms/:id/messages → 留言 ──────────────────────────
    const msgMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/messages$/);
    if (msgMatch) {
      if (!ROOM_ID_RE.test(msgMatch[1])) {
        return new Response("Bad room id", { status: 400 });
      }
      // 转发时把路径改写成 DO 内部路由，否则 DO 看到的是完整 /api/... 路径
      const stub = env.ROOM.get(env.ROOM.idFromName(msgMatch[1]));
      return stub.fetch(
        new Request(`https://room/messages?${url.searchParams}`, request),
      );
    }

    return new Response("Not found", { status: 404 });
  },

  /** 每小时兜底：真正的清理由各房间 DO 的 alarm 自己调度 */
  async scheduled(_controller: ScheduledController, _env: Env, _ctx: ExecutionContext) {
    /* no-op */
  },
} satisfies ExportedHandler<Env>;

