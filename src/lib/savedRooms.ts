/** 可重进的房间存档：只存 localStorage，含通行证与完整链接 */

import { roomHash, type Role } from "./roomLink";

export interface SavedRoom {
  roomId: string;
  key: string;
  role: Role;
  /** 仅 guest：服务端下发的长期通行证 */
  pass?: string;
  /** 完整可重进链接（通行证在 # 片段里） */
  url: string;
  savedAt: number;
}

const STORAGE_KEY = "p2p-chat:rooms";

function keyOf(roomId: string, role: Role): string {
  return `${roomId}:${role}`;
}

function readAll(): Record<string, SavedRoom> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    // 存档是用户可改的：逐条校验形状，别让一条脏数据把整条连接搞崩
    const out: Record<string, SavedRoom> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const r = v as Partial<SavedRoom> | null;
      if (!r || typeof r !== "object") continue;
      if (typeof r.roomId !== "string" || typeof r.key !== "string" || typeof r.url !== "string") {
        continue;
      }
      if (r.role !== "host" && r.role !== "guest") continue;
      out[k] = {
        roomId: r.roomId,
        key: r.key,
        role: r.role,
        url: r.url,
        pass: typeof r.pass === "string" ? r.pass : undefined,
        savedAt: typeof r.savedAt === "number" ? r.savedAt : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function writeAll(all: Record<string, SavedRoom>): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    /* 隐私模式：存档只是便利，失败不打断使用 */
  }
}

export function listSavedRooms(): SavedRoom[] {
  return Object.values(readAll()).sort((a, b) => b.savedAt - a.savedAt);
}

/** 按 roomId+role 去重覆盖 */
export function saveRoom(r: SavedRoom): void {
  const all = readAll();
  all[keyOf(r.roomId, r.role)] = r;
  writeAll(all);
}

export function removeSavedRoom(roomId: string, role: Role): void {
  const all = readAll();
  delete all[keyOf(roomId, role)];
  writeAll(all);
}

export function findSavedRoom(roomId: string, role: Role): SavedRoom | undefined {
  return readAll()[keyOf(roomId, role)];
}

/** 房主改名后同步所有该房间存档的链接，否则从落地页回来还是旧名 */
export function renameSavedRoom(roomId: string, name: string): void {
  const all = readAll();
  let changed = false;
  for (const r of Object.values(all)) {
    if (r.roomId !== roomId) continue;
    r.url = `${location.origin}${location.pathname}#${roomHash(r.role, {
      roomId: r.roomId,
      key: r.key,
      pass: r.pass,
      name: name || undefined,
    })}`;
    changed = true;
  }
  if (changed) writeAll(all);
}
