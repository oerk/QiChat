import { DurableObject } from "cloudflare:workers";
import type {
  ClientMessage,
  ErrorCode,
  Role,
  ServerMessage,
  StoredMessage,
} from "./types";

/** 未读留言保留 60 天；已读留言保留 3 天 */
const UNREAD_RETENTION_MS = 60 * 24 * 60 * 60 * 1000;
const READ_RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
/** 房间闲置清理 = 未读留言保留 + 30 天 = 90 天 */
const ROOM_IDLE_MS = UNREAD_RETENTION_MS + 30 * 24 * 60 * 60 * 1000;

/** 邀请链接有效期 5 分钟 */
const INVITE_TTL_MS = 5 * 60 * 1000;
/** 信令帧大小与次数限制，防止 DO 被当成聊天中继 */
const MAX_FRAME = 16 * 1024;
const MAX_FRAMES = 500;
/** alarm 校验时的时钟容差 */
const CLOCK_SKEW_MS = 30 * 1000;

const CLOSE = {
  TAKEN: 4001,
  FULL: 4009,
  BAD_ROLE: 4010,
  EXPIRED: 4408,
  OVERSIZE: 4413,
  CHATTY: 4429,
} as const;

/** 拒绝握手时使用的关闭码，前端据此提示具体原因 */
const CLOSE_FOR: Record<ErrorCode, number> = {
  ROOM_FULL: CLOSE.FULL,
  BAD_ROLE: CLOSE.BAD_ROLE,
  INVITE_REQUIRED: CLOSE.EXPIRED,
  INVITE_EXPIRED: CLOSE.EXPIRED,
  INVITE_USED: CLOSE.EXPIRED,
  ROOM_EXPIRED: CLOSE.EXPIRED,
  RATE_LIMITED: CLOSE.CHATTY,
  FRAME_TOO_LARGE: CLOSE.OVERSIZE,
  TOO_CHATTY: CLOSE.CHATTY,
};

type SqlValue = string | number | null | ArrayBuffer;

interface MessageRow extends Record<string, SqlValue> {
  id: string;
  sender_role: Role;
  ciphertext: string;
  iv: string;
  created_at: number;
  read_at: number | null;
  expires_at: number;
}

interface InviteRow extends Record<string, SqlValue> {
  token: string;
  created_at: number;
  expires_at: number;
}

export class Room extends DurableObject<Env> {
  #frames = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // 心跳由运行时自动应答，休眠中的房间不会因为 ping 被唤醒计费
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
    this.#initSchema();
  }

  #initSchema() {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id          TEXT PRIMARY KEY,
        sender_role TEXT NOT NULL,
        ciphertext  TEXT NOT NULL,
        iv          TEXT NOT NULL,
        created_at  INTEGER NOT NULL,
        read_at     INTEGER,
        expires_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_expires ON messages(expires_at);
      CREATE TABLE IF NOT EXISTS invites (
        token      TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_invites_expires ON invites(expires_at);
    `);
  }

  // ── HTTP / WebSocket 入口 ────────────────────────────────────────────
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      return await this.#handleSignal(request);
    }
    return this.#handleHttp(request);
  }

  // ── 信令 ─────────────────────────────────────────────────────────────
  async #handleSignal(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const roleParam = url.searchParams.get("role");
    const invite = url.searchParams.get("invite");
    const pass = url.searchParams.get("pass");

    const roleOk = roleParam === "host" || roleParam === "guest";
    const role: Role = roleOk ? roleParam : "guest";

    let err: ErrorCode | null = null;
    let message = "";

    if (!roleOk) {
      err = "BAD_ROLE";
      message = "角色必须是 host 或 guest";
    } else if (role === "guest") {
      const e = await this.#validateGuest(invite, pass);
      if (e) {
        err = e;
        message = this.#messageFor(e);
      }
    }

    if (!err && role === "host" && this.#sockets("host").length > 0) {
      err = "ROOM_FULL";
      message = "房主已在房间中";
    }
    if (!err && role === "guest" && this.#sockets("guest").length > 0) {
      err = "ROOM_FULL";
      message = "房间已有人";
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    if (err) {
      // 先 accept 再 close：直接返回 HTTP 错误的话，浏览器只触发 onerror，
      // 前端拿不到 4408/4009 这类码，就无法提示“邀请已过期 / 房间已满”。
      // 打上 rejected 标签，webSocketClose 里 #roleOf 返回 null，不会误报 peer-left。
      this.ctx.acceptWebSocket(server, ["rejected"]);
      server.send(this.#msg({ type: "error", code: err, message }));
      server.close(CLOSE_FOR[err] ?? 4400, message);
      return new Response(null, { status: 101, webSocket: client });
    }

    // 角色写进 tag，休眠重建后仍能恢复
    this.ctx.acceptWebSocket(server, [role]);
    this.#frames = 0;

    server.send(this.#msg({ type: "role", role }));

    // 访客拿到随房间存活的长期通行证；房主链接本来就不失效，不签发
    if (role === "guest") {
      let token = await this.ctx.storage.get<string>("guestPass");
      if (!token) {
        token = crypto.randomUUID().replace(/-/g, "");
        await this.ctx.storage.put("guestPass", token);
      }
      server.send(this.#msg({ type: "guest-pass", token }));
    }

    // 对方已在线：通知 host 发起 offer
    const bothPresent =
      this.#sockets("host").length > 0 && this.#sockets("guest").length > 0;
    if (bothPresent) {
      for (const host of this.#sockets("host")) {
        host.send(this.#msg({ type: "peer-joined" }));
      }
    }

    void this.#touch();
    return new Response(null, { status: 101, webSocket: client });
  }

  /** 邀请（首次，5 分钟）或通行证（长期，随房间存活）任一有效即放行 */
  async #validateGuest(
    invite: string | null,
    pass: string | null,
  ): Promise<ErrorCode | null> {
    if (invite && !this.#validateInvite(invite)) return null;
    if (pass) {
      const stored = await this.ctx.storage.get<string>("guestPass");
      if (stored && stored === pass) return null;
    }
    if (!invite && !pass) return "INVITE_REQUIRED";
    return "INVITE_EXPIRED";
  }

  #validateInvite(token: string | null): ErrorCode | null {
    if (!token) return "INVITE_REQUIRED";
    const row = this.ctx.storage.sql
      .exec<InviteRow>(
        "SELECT token, created_at, expires_at FROM invites WHERE token = ?",
        token,
      )
      .toArray()[0] as InviteRow | undefined;
    if (!row) return "INVITE_EXPIRED";
    if (Date.now() > row.expires_at + CLOCK_SKEW_MS) return "INVITE_EXPIRED";
    return null;
  }

  webSocketMessage(ws: WebSocket, raw: ArrayBuffer | string) {
    if (typeof raw !== "string") {
      ws.close(CLOSE.OVERSIZE, "只接受文本信令");
      return;
    }
    if (raw.length > MAX_FRAME) {
      ws.close(CLOSE.OVERSIZE, "信令帧过大");
      return;
    }
    if (++this.#frames > MAX_FRAMES) {
      ws.close(CLOSE.CHATTY, "信令消息过多");
      return;
    }

    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      return;
    }

    const role = this.#roleOf(ws);
    if (!role) return;

    if (msg.type === "offer" || msg.type === "answer" || msg.type === "ice") {
      const target = role === "host" ? "guest" : "host";
      const payload = this.#msg(msg as ServerMessage);
      for (const peer of this.#sockets(target)) {
        try {
          peer.send(payload);
        } catch {
          /* 对方刚走 */
        }
      }
      void this.#touch();
    }
  }

  webSocketClose(ws: WebSocket) {
    const role = this.#roleOf(ws);
    if (!role) return;
    const target = role === "host" ? "guest" : "host";
    for (const peer of this.#sockets(target)) {
      try {
        peer.send(this.#msg({ type: "peer-left" }));
      } catch {
        /* ignore */
      }
    }
    void this.#touch();
  }

  // ── 留言 HTTP API ────────────────────────────────────────────────────
  async #handleHttp(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/invite") {
      if (request.method !== "POST") {
        return new Response("Method not allowed", { status: 405 });
      }
      const { token, expiresAt } = await this.createInvite();
      return Response.json({ token, expiresAt });
    }

    if (url.pathname !== "/messages") {
      return new Response("Not found", { status: 404 });
    }

    if (request.method === "POST") {
      return this.#createMessage(request);
    }
    if (request.method === "GET") {
      return this.#readMessages(request);
    }
    return new Response("Method not allowed", { status: 405 });
  }

  async #createMessage(request: Request): Promise<Response> {
    let body: { senderRole?: Role; ciphertext?: string; iv?: string };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return new Response("Bad json", { status: 400 });
    }
    const { senderRole, ciphertext, iv } = body;
    if (
      (senderRole !== "host" && senderRole !== "guest") ||
      typeof ciphertext !== "string" ||
      typeof iv !== "string" ||
      ciphertext.length === 0 ||
      iv.length === 0
    ) {
      return new Response("Bad payload", { status: 400 });
    }
    if (ciphertext.length > 64 * 1024) {
      return new Response("Message too large", { status: 413 });
    }

    const now = Date.now();
    const id = crypto.randomUUID();
    this.ctx.storage.sql.exec(
      `INSERT INTO messages (id, sender_role, ciphertext, iv, created_at, read_at, expires_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?)`,
      id,
      senderRole,
      ciphertext,
      iv,
      now,
      now + UNREAD_RETENTION_MS,
    );
    await this.#touch();
    return Response.json({ id, expiresAt: now + UNREAD_RETENTION_MS });
  }

  /**
   * 拉取留言。
   * 只有“非发送方”拉到时才算已读：自己的留言不能被自己的 GET 提前标成已读，
   * 否则对方还没看，60 天未读期就被缩短成 3 天。
   */
  async #readMessages(request: Request): Promise<Response> {
    const viewer = new URL(request.url).searchParams.get("role");
    const viewerRole: Role | null =
      viewer === "host" || viewer === "guest" ? viewer : null;

    const rows = this.ctx.storage.sql
      .exec<MessageRow>(
        `SELECT id, sender_role, ciphertext, iv, created_at, read_at, expires_at
         FROM messages
         WHERE expires_at > ?
         ORDER BY created_at ASC`,
        Date.now(),
      )
      .toArray() as unknown as MessageRow[];

    const now = Date.now();
    const out: StoredMessage[] = [];
    for (const row of rows) {
      const isMine = viewerRole !== null && row.sender_role === viewerRole;
      if (row.read_at === null && !isMine) {
        this.ctx.storage.sql.exec(
          "UPDATE messages SET read_at = ?, expires_at = ? WHERE id = ?",
          now,
          now + READ_RETENTION_MS,
          row.id,
        );
        out.push({
          id: row.id,
          senderRole: row.sender_role,
          ciphertext: row.ciphertext,
          iv: row.iv,
          createdAt: row.created_at,
          readAt: now,
          expiresAt: now + READ_RETENTION_MS,
        });
      } else {
        out.push({
          id: row.id,
          senderRole: row.sender_role,
          ciphertext: row.ciphertext,
          iv: row.iv,
          createdAt: row.created_at,
          readAt: row.read_at,
          expiresAt: row.expires_at,
        });
      }
    }
    await this.#touch();
    return Response.json({ messages: out });
  }

  // ── 邀请（Worker 转发过来）────────────────────────────────────────────
  async createInvite(): Promise<{ token: string; expiresAt: number }> {
    const token = crypto.randomUUID().replace(/-/g, "");
    const now = Date.now();
    const expiresAt = now + INVITE_TTL_MS;
    this.ctx.storage.sql.exec(
      "INSERT INTO invites (token, created_at, expires_at) VALUES (?, ?, ?)",
      token,
      now,
      expiresAt,
    );
    await this.#touch();
    return { token, expiresAt };
  }

  // ── 定时清理 ─────────────────────────────────────────────────────────
  async alarm() {
    const now = Date.now();

    // 1) 删除过期留言
    this.ctx.storage.sql.exec(
      "DELETE FROM messages WHERE expires_at <= ?",
      now,
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM invites WHERE expires_at <= ?",
      now,
    );

    // 2) 闲置房间清理
    const lastActivity =
      ((await this.ctx.storage.get<number>("lastActivity")) as number) ?? now;
    const idle = now - lastActivity >= ROOM_IDLE_MS;
    const connected = this.ctx.getWebSockets().length > 0;

    if (idle && !connected) {
      this.ctx.storage.sql.exec("DELETE FROM messages");
      this.ctx.storage.sql.exec("DELETE FROM invites");
      await this.ctx.storage.delete("guestPass");
      await this.ctx.storage.delete("lastActivity");
      return; // 数据清空后 Cloudflare 会回收该 DO
    }

    // 3) 重新安排下一次 alarm
    await this.#scheduleAlarm();
  }

  // ── 内部工具 ─────────────────────────────────────────────────────────
  #sockets(role: Role): WebSocket[] {
    return this.ctx.getWebSockets(role);
  }

  #roleOf(ws: WebSocket): Role | null {
    const tags = this.ctx.getTags(ws);
    return tags.includes("host") ? "host" : tags.includes("guest") ? "guest" : null;
  }

  #msg(m: ServerMessage): string {
    return JSON.stringify(m);
  }

  #messageFor(code: ErrorCode): string {
    switch (code) {
      case "INVITE_REQUIRED":
        return "需要邀请链接或访问凭证";
      case "INVITE_EXPIRED":
        return "邀请或访问凭证已过期";
      case "INVITE_USED":
        return "邀请已被使用";
      default:
        return code;
    }
  }

  async #touch() {
    const now = Date.now();
    await this.ctx.storage.put("lastActivity", now);
    await this.#scheduleAlarm(now);
  }

  /** alarm 设为「下一条留言过期时间」和「最后活跃 + 房间闲置期」中较早者 */
  async #scheduleAlarm(now = Date.now()) {
    const idleDeadline =
      (((await this.ctx.storage.get<number>("lastActivity")) as number) ??
        now) + ROOM_IDLE_MS;

    const nextMsg = this.ctx.storage.sql
      .exec<{ next: number | null }>(
        "SELECT MIN(expires_at) AS next FROM messages WHERE expires_at > ?",
        now,
      )
      .toArray()[0] as { next: number | null } | undefined;

    const candidates = [idleDeadline];
    if (nextMsg?.next != null) candidates.push(nextMsg.next);
    const next = Math.min(...candidates);
    await this.ctx.storage.setAlarm(next);
  }
}
