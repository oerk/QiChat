/** 用户输入的显示名 / 房间名清洗：trim、去控制字符和零宽/方向控制符、按码点截断 */

const CONTROL_RE = /[\u0000-\u001f\u007f]/g;

/**
 * 零宽与双向控制字符：trim() 不认它们，只输入这些字符的名字会变成
 * 一个「看着是空白」的标题——和空名字是同一个失败模式，只是绕了条路。
 * U+200B-200F 零宽/方向标记，U+202A-202E 双向嵌入与覆盖，
 * U+2060-2064 词连接符/不可见运算符，U+2066-2069 双向隔离，U+FEFF 零宽不换行空格。
 */
const INVISIBLE_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;

/** 最长 32 个 Unicode 码点（不是 32 个 UTF-16 单元——emoji 会占两个单元） */
export const MAX_NAME = 32;

/**
 * 返回值可能是空串，由调用方决定「空 = 没填」。
 * 按码点截断：`[...s]` 会把代理对拆成完整字符，`s.slice(0, 32)` 会切碎 emoji。
 */
export function sanitizeName(raw: string): string {
  const clean = raw.trim().replace(CONTROL_RE, "").replace(INVISIBLE_RE, "");
  // 去掉不可见字符后可能又露出首尾空格，再 trim 一次
  return [...clean.trim()].slice(0, MAX_NAME).join("");
}
