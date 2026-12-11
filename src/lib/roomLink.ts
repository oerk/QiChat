/** 房间链接：# 片段里的内容不会发送给服务器 */

import { sanitizeName } from "./text";

export type Role = "host" | "guest";

export interface RoomLink {
  roomId: string;
  key: string;
  role: Role;
  /** 访客邀请令牌（在 query 上，服务端需要看到） */
  invite?: string;
  /** 长期通行证（只在 # 片段里，服务端只在拼 WebSocket URL 时才看到） */
  pass?: string;
  /** 房间名称（只在 # 片段里，靠分享链接传播，不进服务端） */
  name?: string;
}

export interface ParsedUrl {
  kind: "landing" | "room" | "error";
  link?: RoomLink;
  error?: string;
}

const ROOM_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;

export function parseUrl(href: string): ParsedUrl {
  const url = new URL(href);
  const params = url.searchParams;
  const hash = new URLSearchParams(url.hash.replace(/^#/, ""));

  const roomId = hash.get("room");
  const key = hash.get("key");
  const role = hash.get("role") as Role | null;
  const invite = params.get("invite") ?? undefined;
  const pass = hash.get("pass") ?? undefined;

  if (!roomId && !key) return { kind: "landing" };

  if (!roomId || !ROOM_ID_RE.test(roomId)) {
    return { kind: "error", error: "房间链接不完整或房间 ID 非法" };
  }
  if (!key || !KEY_RE.test(key)) {
    return { kind: "error", error: "缺少房间密钥（#key=...）" };
  }
  if (role !== "host" && role !== "guest") {
    return { kind: "error", error: "缺少角色（#role=host 或 guest）" };
  }

  const name = sanitizeName(hash.get("name") ?? "") || undefined;

  return { kind: "room", link: { roomId, key, role, invite, pass, name } };
}

export interface LinkParts {
  roomId: string;
  key: string;
  name?: string;
  /** 访客长期通行证，只在 # 片段里 */
  pass?: string;
}

/** 拼 # 片段。用 URLSearchParams 而不是手拼——名字里的 & # % 会截断手拼的 hash */
export function roomHash(role: Role, l: LinkParts): string {
  const p = new URLSearchParams({ room: l.roomId, key: l.key, role });
  if (l.name) p.set("name", l.name);
  if (l.pass) p.set("pass", l.pass);
  return p.toString();
}

/** 房主自己的长期链接 */
export function hostLink(l: LinkParts): string {
  const base = `${location.origin}${location.pathname}`;
  return `${base}#${roomHash("host", l)}`;
}

/** 访客邀请链接：令牌在 query 上，5 分钟后服务端拒绝 */
export function guestLink(l: LinkParts, token: string): string {
  const base = `${location.origin}${location.pathname}`;
  return `${base}?invite=${token}#${roomHash("guest", l)}`;
}

/** 从当前链接生成访客邀请（用于“复制自己的链接”场景） */
export function currentGuestLink(token: string): string {
  const url = new URL(location.href);
  url.searchParams.set("invite", token);
  return url.toString();
}
