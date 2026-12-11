/**
 * 信令与留言的共享类型。
 * 放在 server/ 下，Worker 和 Durable Object 都用得到。
 */

export type Role = "host" | "guest";

/** 信令 WebSocket 消息（客户端 → 服务器） */
export type ClientMessage =
  | { type: "join"; role: Role; invite?: string }
  | { type: "offer"; sdp: string }
  | { type: "answer"; sdp: string }
  | { type: "ice"; candidate: RTCIceCandidateInit | null };

/** 信令 WebSocket 消息（服务器 → 客户端） */
export type ServerMessage =
  | { type: "role"; role: Role }
  | { type: "guest-pass"; token: string }
  | { type: "peer-joined" }
  | { type: "peer-left" }
  | { type: "offer"; sdp: string }
  | { type: "answer"; sdp: string }
  | { type: "ice"; candidate: RTCIceCandidateInit | null }
  | { type: "error"; code: ErrorCode; message: string };

export type ErrorCode =
  | "ROOM_FULL"
  | "INVITE_REQUIRED"
  | "INVITE_EXPIRED"
  | "INVITE_USED"
  | "BAD_ROLE"
  | "RATE_LIMITED"
  | "FRAME_TOO_LARGE"
  | "TOO_CHATTY"
  | "ROOM_EXPIRED";

/** 留言（服务端只存密文） */
export interface StoredMessage {
  id: string;
  senderRole: Role;
  ciphertext: string;
  iv: string;
  createdAt: number;
  readAt: number | null;
  expiresAt: number;
}
