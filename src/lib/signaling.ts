import type { ClientMessage, ServerMessage } from "../../server/types";

export interface SignalingHandlers {
  onMessage: (msg: ServerMessage) => void;
  onOpen?: () => void;
  onClose?: (ev: CloseEvent) => void;
  onError?: () => void;
}

/**
 * 信令 WebSocket 封装。
 * 关键：入站消息串行处理，避免 ICE candidate 在 setRemoteDescription
 * 之前到达导致丢失——这是跨网络连不上的头号原因。
 */
export class Signaling {
  #ws: WebSocket;
  #chain: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(url: string, handlers: SignalingHandlers) {
    this.#ws = new WebSocket(url);

    this.#ws.onopen = () => handlers.onOpen?.();
    this.#ws.onerror = () => handlers.onError?.();
    this.#ws.onclose = (ev) => {
      this.#closed = true;
      handlers.onClose?.(ev);
    };
    this.#ws.onmessage = (ev) => {
      let msg: ServerMessage;
      try {
        msg = JSON.parse(String(ev.data)) as ServerMessage;
      } catch {
        return;
      }
      this.#chain = this.#chain
        .then(() => handlers.onMessage(msg))
        .catch((err) => console.error("[signaling]", err));
    };
  }

  get readyState(): number {
    return this.#ws.readyState;
  }

  send(msg: ClientMessage): void {
    if (this.#closed || this.#ws.readyState !== WebSocket.OPEN) return;
    this.#ws.send(JSON.stringify(msg));
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#ws.close(1000, "paired");
    } catch {
      /* ignore */
    }
  }

  /** 等待当前串行队列排空（供测试/重连用） */
  async drain(): Promise<void> {
    await this.#chain;
  }
}
