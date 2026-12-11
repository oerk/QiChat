import type { ClientMessage, ServerMessage } from "../../server/types";
import { Signaling } from "./signaling";
import { fetchIceServers } from "./turn";

export type PeerState =
  | "idle"
  | "connecting"
  | "connected"
  | "failed"
  | "closed";

export interface PeerEvents {
  onState: (state: PeerState) => void;
  /** 信令层错误（房间满、邀请过期等） */
  onSignalError: (code: string, message: string) => void;
  /** 对方离开 */
  onPeerLeft: () => void;
  /** 对方进入房间（host 侧收到后创建 offer） */
  onPeerJoined: () => void;
  /** 服务端下发的长期通行证（仅 guest） */
  onGuestPass: (token: string) => void;
  onDataChannel: (label: string, dc: RTCDataChannel) => void;
}

/**
 * WebRTC 连接管理：
 * - 只有 host 创建 DataChannel，避免双方各建一条
 * - ICE candidate 在 setRemoteDescription 之前到达要排队
 * - 所有信令串行处理，防止并发 setRemoteDescription 竞态
 */
export class Peer {
  #pc: RTCPeerConnection | null = null;
  #sig: Signaling | null = null;
  #chain: Promise<void> = Promise.resolve();
  #pendingIce: RTCIceCandidateInit[] = [];
  #hasRemote = false;
  #iceServers: RTCIceServer[] = [];
  #state: PeerState = "idle";
  /** 收到过服务端的 error 帧：onClose 不要再拿兜底文案覆盖它 */
  #gotErrorFrame = false;
  #room: { roomId: string; role: "host" | "guest"; invite?: string; pass?: string };

  constructor(
    roomId: string,
    role: "host" | "guest",
    invite: string | undefined,
    pass: string | undefined,
    private events: PeerEvents,
  ) {
    this.#room = { roomId, role, invite, pass };
  }

  get state(): PeerState {
    return this.#state;
  }

  get signalingOpen(): boolean {
    return this.#sig?.readyState === WebSocket.OPEN;
  }

  async connect(): Promise<void> {
    this.#setState("connecting");

    this.#iceServers = await fetchIceServers(this.#room.roomId);
    this.#newPc();

    const qs = new URLSearchParams({ role: this.#room.role });
    if (this.#room.invite) qs.set("invite", this.#room.invite);
    // 通行证只在 # 片段里，拼 WebSocket URL 时才挪到 query 上
    if (this.#room.pass) qs.set("pass", this.#room.pass);
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const url = `${proto}://${location.host}/api/rooms/${this.#room.roomId}/ws?${qs}`;

    this.#sig = new Signaling(url, {
      onMessage: (msg) => this.#enqueue(() => this.#handle(msg)),
      onClose: (ev) => {
        // 自己发起的正常关闭（页面卸载时 close(1000, "paired")）：不算信令错误
        if (ev.code === 1000) {
          if (this.#state !== "connected") this.#setState("closed");
          return;
        }
        // 服务端在 close 之前已经发过 error 帧，文案更准，别覆盖
        if (this.#gotErrorFrame) return;
        const fallback: Record<number, [string, string]> = {
          4408: ["INVITE_EXPIRED", "邀请或访问凭证已过期"],
          4009: ["ROOM_FULL", "房间已满"],
          4010: ["BAD_ROLE", "角色无效"],
        };
        const known = fallback[ev.code];
        const msg = ev.reason || known?.[1];
        if (msg) this.events.onSignalError(known?.[0] ?? "CLOSED", msg);
        else if (this.#state !== "connected") this.#setState("closed");
      },
    });
  }

  /** 新建一条 RTCPeerConnection。
   *  对方每次「重进」都是全新的 PC（新 DTLS 指纹），在已经 failed 的旧 PC 上重协商会一直卡住，
   *  所以收到 peer-joined 时直接换新连接；信令 WebSocket 保持不动，避免 ROOM_FULL 竞态。 */
  #newPc(): void {
    try {
      this.#pc?.close();
    } catch {
      /* ignore */
    }
    this.#hasRemote = false;
    this.#pendingIce = [];

    const pc = new RTCPeerConnection({ iceServers: this.#iceServers });
    this.#pc = pc;
    this.#setState("connecting");

    pc.onicecandidate = (ev) => {
      if (pc !== this.#pc) return;
      this.#send({ type: "ice", candidate: ev.candidate?.toJSON() ?? null });
    };
    pc.onconnectionstatechange = () => {
      if (pc !== this.#pc) return;
      const s = pc.connectionState;
      if (s === "connected") this.#setState("connected");
      else if (s === "failed") this.#setState("failed");
      else if (s === "disconnected") this.#setState("connecting");
      else if (s === "closed") this.#setState("closed");
    };
    pc.ondatachannel = (ev) => {
      if (pc !== this.#pc) return;
      this.events.onDataChannel(ev.channel.label, ev.channel);
    };
  }

  /** host 侧：创建两条 DataChannel。
   *  注意 ondatachannel 只在对端触发，所以创建方必须自己接上事件，
   *  否则 host 能建连但永远收不到消息。 */
  createChannels(): void {
    if (!this.#pc) throw new Error("未连接");
    const chat = this.#pc.createDataChannel("chat", { ordered: true });
    const file = this.#pc.createDataChannel("file", {
      ordered: true,
      protocol: "binary-v1",
    });
    this.events.onDataChannel("chat", chat);
    this.events.onDataChannel("file", file);
  }

  async #handle(msg: ServerMessage): Promise<void> {
    switch (msg.type) {
      case "role":
        break;

      case "peer-joined":
        // host 收到：对方是新的 PC，换掉旧的再回 offer
        this.#newPc();
        this.events.onPeerJoined();
        break;

      case "peer-left":
        this.events.onPeerLeft();
        break;

      case "guest-pass":
        this.events.onGuestPass(msg.token);
        break;

      case "offer": {
        await this.#pc!.setRemoteDescription({ type: "offer", sdp: msg.sdp });
        this.#hasRemote = true;
        await this.#flushIce();
        const answer = await this.#pc!.createAnswer();
        await this.#pc!.setLocalDescription(answer);
        this.#send({ type: "answer", sdp: answer.sdp! });
        break;
      }

      case "answer": {
        await this.#pc!.setRemoteDescription({ type: "answer", sdp: msg.sdp });
        this.#hasRemote = true;
        await this.#flushIce();
        break;
      }

      case "ice": {
        if (!msg.candidate) return;
        if (!this.#hasRemote) {
          this.#pendingIce.push(msg.candidate);
          return;
        }
        try {
          await this.#pc!.addIceCandidate(msg.candidate);
        } catch (err) {
          console.warn("[rtc] addIceCandidate", err);
        }
        break;
      }

      case "error":
        // 标记一下：随后到达的 onClose 不能再拿兜底文案覆盖服务端的准确文案
        this.#gotErrorFrame = true;
        this.events.onSignalError(msg.code, msg.message);
        break;
    }
  }

  async #flushIce(): Promise<void> {
    const queued = this.#pendingIce.splice(0);
    for (const c of queued) {
      try {
        await this.#pc!.addIceCandidate(c);
      } catch (err) {
        console.warn("[rtc] flush ice", err);
      }
    }
  }

  /** host 收到 peer-joined 后创建 offer */
  async createOffer(): Promise<void> {
    if (!this.#pc) return;
    this.createChannels();
    const offer = await this.#pc.createOffer();
    await this.#pc.setLocalDescription(offer);
    this.#send({ type: "offer", sdp: offer.sdp! });
  }

  #send(msg: ClientMessage): void {
    this.#sig?.send(msg);
  }

  #enqueue(fn: () => Promise<void>): void {
    this.#chain = this.#chain
      .then(fn)
      .catch((err) => console.error("[rtc] signaling", err));
  }

  #setState(s: PeerState): void {
    if (this.#state === s) return;
    this.#state = s;
    this.events.onState(s);
  }

  close(): void {
    try {
      this.#pc?.close();
    } catch {
      /* ignore */
    }
    this.#sig?.close();
    this.#setState("closed");
  }
}
