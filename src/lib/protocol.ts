/** DataChannel 上的应用层消息协议（聊天通道，JSON 字符串） */

export type ChatMessage =
  /** 文字内容用房间密钥 AES-GCM 加密后再放进 DataChannel */
  | { type: "text"; ciphertext: string; iv: string; ts: number }
  /** 我的显示名；旧版本收到后 switch 无分支会静默忽略 */
  | { type: "profile"; ciphertext: string; iv: string }
  /** salt：base64 的 8 字节随机前缀，接收端用它拼 nonce；没有它的必是老客户端 */
  | { type: "file-meta"; id: string; name: string; size: number; mime: string; salt: string }
  /** v: 2 = 分块 AES-GCM；缺省说明对方是老客户端，不能发密文 */
  | { type: "file-accept"; id: string; v?: number }
  | { type: "file-reject"; id: string; reason?: string }
  | { type: "file-cancel"; id: string; by: "sender" | "receiver" }
  | { type: "file-end"; id: string };

export function encodeChat(m: ChatMessage): string {
  return JSON.stringify(m);
}

export function decodeChat(raw: string): ChatMessage | null {
  try {
    const m = JSON.parse(raw) as ChatMessage;
    if (typeof m !== "object" || m === null || typeof m.type !== "string") {
      return null;
    }
    return m;
  } catch {
    return null;
  }
}

/** 单文件上限 15 MB */
export const MAX_FILE_SIZE = 15 * 1024 * 1024;
