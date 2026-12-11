/** 房间内的称呼与备注：只存 localStorage，绝不通过任何通道外传 */

import { sanitizeName } from "./text";

export interface RoomNames {
  /** 我的显示名，同步给对方；空串 = 显示「自己」 */
  mine: string;
  /** 我给对方起的备注，仅本地；空串 = 显示对方同步来的名字，再没有才显示「对方」 */
  remark: string;
}

const STORAGE_KEY = "p2p-chat:names";

const EMPTY: RoomNames = { mine: "", remark: "" };

/**
 * 键必须带角色：localStorage 按 origin 共享，而同一个房间里
 * host 和 guest 两个页面可能开在同一台机器上（自己开自己的链接、
 * e2e 同源双页）。只按 roomId 存的话，一方设名字会覆盖另一方。
 */
function entryKey(roomId: string, role: string): string {
  return `${roomId}:${role}`;
}

export function loadNames(roomId: string, role: string): RoomNames {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...EMPTY };
    const all = JSON.parse(raw) as Record<string, Partial<RoomNames>>;
    const n = all[entryKey(roomId, role)];
    if (!n) return { ...EMPTY };
    return { mine: sanitizeName(n.mine ?? ""), remark: sanitizeName(n.remark ?? "") };
  } catch {
    // 隐私模式 / JSON 损坏：名字只影响显示，不值得打断用户
    return { ...EMPTY };
  }
}

export function saveNames(roomId: string, role: string, names: RoomNames): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const all = raw ? (JSON.parse(raw) as Record<string, Partial<RoomNames>>) : {};
    all[entryKey(roomId, role)] = {
      mine: sanitizeName(names.mine),
      remark: sanitizeName(names.remark),
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    /* 同上 */
  }
}
