import { shallowReactive, ref, computed, watch, onUnmounted } from "vue";
import type { RoomLink } from "../lib/roomLink";
import { roomHash } from "../lib/roomLink";
import { Peer, type PeerState } from "../lib/peer";
import { decodeChat, encodeChat, MAX_FILE_SIZE, type ChatMessage } from "../lib/protocol";
import { seal, open, deriveKey, b64encode, b64decode } from "../lib/crypto";
import {
  sendFile,
  assertFileSize,
  FileTooLargeError,
  buildNonce,
  type TransferHandle,
} from "../lib/fileTransfer";
import { loadNames, saveNames } from "../lib/names";
import { saveRoom } from "../lib/savedRooms";
import { sanitizeName } from "../lib/text";

export interface ChatItem {
  id: string;
  kind: "text" | "file";
  mine: boolean;
  ts: number;
  text?: string;
  fileName?: string;
  fileSize?: number;
  status: "sending" | "sent" | "failed";
}

export interface NoteItem {
  id: string;
  mine: boolean;
  ts: number;
  text: string;
  readAt: number | null;
  expiresAt: number;
}

export interface TransferItem {
  id: string;
  name: string;
  size: number;
  direction: "send" | "recv";
  received: number;
  status: "pending" | "transferring" | "done" | "error" | "cancelled";
  url?: string;
  error?: string;
}

type ChannelName = "chat" | "file";

export function useRoom(link: RoomLink) {
  const state = ref<PeerState>("idle");
  const signalError = ref<{ code: string; message: string } | null>(null);
  const chatItems = ref<ChatItem[]>([]);
  const notes = ref<NoteItem[]>([]);
  const transfers = ref<TransferItem[]>([]);
  const noteSyncing = ref(false);
  const noteError = ref("");

  const connected = computed(() => state.value === "connected");
  const hasPeer = computed(
    () => state.value === "connected" || state.value === "connecting",
  );

  let key: CryptoKey | null = null;
  let peer: Peer | null = null;
  let chatDc: RTCDataChannel | null = null;
  let fileDc: RTCDataChannel | null = null;
  let transfer: TransferHandle | null = null;

  // shallowReactive：值是原生 RTCDataChannel，不能被 Vue 深度代理，
  // 否则方法调用会丢 this、事件回调行为异常。
  const channels = shallowReactive<Record<ChannelName, RTCDataChannel | null>>({
    chat: null,
    file: null,
  });

  // readyState 是原生属性，变化不会触发响应式；用一个计数器手动 bump
  const dcTick = ref(0);

  /** 可以真正收发了：P2P 已连上，且两条 DataChannel 都 open */
  const enabled = computed(() => {
    void dcTick.value;
    return (
      state.value === "connected" &&
      channels.chat?.readyState === "open" &&
      channels.file?.readyState === "open"
    );
  });

  // ── 称呼与备注 ──────────────────────────────────────────────────
  const stored = loadNames(link.roomId, link.role);
  const myName = ref(stored.mine);
  const remark = ref(stored.remark);
  /** 对方同步来的显示名，只放内存——对方一连上就会重发，没必要持久化 */
  const peerName = ref("");

  /** 服务端下发的长期通行证；空串 = 还没拿到 */
  const guestPass = ref(link.pass ?? "");

  const myLabel = computed(() => myName.value || "自己");
  const peerLabel = computed(() => remark.value || peerName.value || "对方");

  async function sendProfile(): Promise<void> {
    if (!chatDc || chatDc.readyState !== "open" || !key) return;
    try {
      // 和聊天文字一样用房间密钥加密，没理由让名字裸奔
      const sealed = await seal(key, myName.value);
      chatDc.send(encodeChat({ type: "profile", ...sealed }));
    } catch (err) {
      console.error("[chat] profile", err);
    }
  }

  function setMyName(v: string): void {
    myName.value = sanitizeName(v);
    saveNames(link.roomId, link.role, { mine: myName.value, remark: remark.value });
    void sendProfile();
  }

  function setRemark(v: string): void {
    remark.value = sanitizeName(v);
    saveNames(link.roomId, link.role, { mine: myName.value, remark: remark.value });
    // 备注只写本地，不发送任何消息
  }

  // 两条通道都 open 就补发一次，同时覆盖首连和重连
  watch(enabled, (on) => {
    if (on) void sendProfile();
  });

  async function init(): Promise<void> {
    // 房主也入档，保证能从落地页的「继续上次的房间」回来（房主链接本身不失效）
    if (link.role === "host") {
      saveRoom({
        roomId: link.roomId,
        key: link.key,
        role: "host",
        url: `${location.origin}${location.pathname}#${roomHash("host", {
          roomId: link.roomId,
          key: link.key,
          name: link.name,
        })}`,
        savedAt: Date.now(),
      });
    }

    key = await deriveKey(link.key);

    peer = new Peer(link.roomId, link.role, link.invite, link.pass, {
      onState: (s) => {
        state.value = s;
        if (s !== "connected") {
          channels.chat = null;
          channels.file = null;
          chatDc = null;
          fileDc = null;
        }
      },
      onSignalError: (code, message) => {
        signalError.value = { code, message };
      },
      onPeerLeft: () => {
        chatItems.value.push({
          id: crypto.randomUUID(),
          kind: "text",
          mine: false,
          ts: Date.now(),
          text: "对方已离开，消息未送达",
          status: "failed",
        });
        transfers.value = transfers.value.map((t) =>
          t.status === "transferring" || t.status === "pending"
            ? { ...t, status: "error", error: "对方已离开" }
            : t,
        );
      },
      onPeerJoined: () => {
        // 只有 host 发起 offer，DataChannel 也只由 host 创建
        if (link.role === "host") void peer?.createOffer();
      },
      onGuestPass: (token) => {
        guestPass.value = token;
        // 把通行证拼进当前 URL 的 # 片段，再存整条可重进链接。
        // 必须清掉 ?invite：它会过期，且存档链接不该带一次性凭证。
        const url = new URL(location.href);
        url.search = "";
        const hash = new URLSearchParams(url.hash.replace(/^#/, ""));
        hash.set("pass", token);
        url.hash = hash.toString();
        location.hash = url.hash;
        saveRoom({
          roomId: link.roomId,
          key: link.key,
          role: link.role,
          pass: token,
          url: url.toString(),
          savedAt: Date.now(),
        });
      },
      onDataChannel: (label, dc) => {
        attachChannel(label as ChannelName, dc);
      },
    });

    await peer.connect();
  }

  function attachChannel(name: ChannelName, dc: RTCDataChannel): void {
    channels[name] = dc;
    dc.binaryType = "arraybuffer";

    // readyState 变化不会触发 Vue 响应式，手动 bump 让 enabled 重新计算
    const bump = () => {
      dcTick.value++;
    };
    dc.onopen = bump;
    dc.onclose = bump;
    dc.onclosing = bump;

    if (name === "chat") {
      chatDc = dc;
      dc.onmessage = (ev) => void onChatRaw(String(ev.data));
    } else {
      fileDc = dc;
      dc.onmessage = (ev) => onFileChunk(ev.data as ArrayBuffer);
      dc.addEventListener("close", () => {
        const active = transfers.value.find(
          (t) => t.status === "transferring" || t.status === "pending",
        );
        if (active) {
          active.status = "error";
          active.error = "连接已断开";
        }
      });
    }
  }

  // ── 聊天 ──────────────────────────────────────────────────────────
  async function sendText(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (!chatDc || chatDc.readyState !== "open") {
      chatItems.value.push({
        id: crypto.randomUUID(),
        kind: "text",
        mine: true,
        ts: Date.now(),
        text: trimmed,
        status: "failed",
      });
      return;
    }

    const item: ChatItem = {
      id: crypto.randomUUID(),
      kind: "text",
      mine: true,
      ts: Date.now(),
      text: trimmed,
      status: "sending",
    };
    chatItems.value.push(item);
    // push 进 ref 数组后，真正参与渲染的是响应式代理；
    // 直接改上面的原始 item 不会触发更新，界面会永远停在“发送中…”。
    const live = chatItems.value[chatItems.value.length - 1];

    try {
      // 应用层再加一层 AES-GCM，即使 DataChannel 被中间人也读不到
      const sealed = await seal(key!, trimmed);
      chatDc.send(encodeChat({ type: "text", ...sealed, ts: item.ts }));
      live.status = "sent";
    } catch (err) {
      live.status = "failed";
      console.error("[chat] send", err);
    }
  }

  async function onChatRaw(raw: string): Promise<void> {
    const msg = decodeChat(raw);
    if (!msg) return;

    switch (msg.type) {
      case "text": {
        let text = "";
        try {
          text = await open(key!, { ciphertext: msg.ciphertext, iv: msg.iv });
        } catch {
          text = "（解密失败）";
        }
        chatItems.value.push({
          id: crypto.randomUUID(),
          kind: "text",
          mine: false,
          ts: msg.ts,
          text,
          status: "sent",
        });
        break;
      }

      case "profile": {
        try {
          peerName.value = sanitizeName(
            await open(key!, { ciphertext: msg.ciphertext, iv: msg.iv }),
          );
        } catch {
          // 解密失败保持原值，继续回落到「对方」
        }
        break;
      }

      case "file-meta":
        onFileMeta(msg);
        break;

      case "file-accept": {
        // v:2 才说明对方会解密；老客户端的 accept 没这个字段
        if (msg.v !== 2) {
          const t0 = transfers.value.find((x) => x.id === msg.id);
          if (t0) {
            t0.status = "error";
            t0.error = "对方客户端版本过旧，请刷新页面";
          }
          // 告诉对方取消，否则他的那一行会一直停在「等待中」
          chatDc?.send(encodeChat({ type: "file-cancel", id: msg.id, by: "sender" }));
          break;
        }
        startSend(msg.id);
        break;
      }

      case "file-reject": {
        const t = transfers.value.find((x) => x.id === msg.id);
        if (t) {
          t.status = "error";
          t.error = msg.reason ?? "对方拒绝接收";
        }
        break;
      }

      case "file-cancel": {
        const t = transfers.value.find((x) => x.id === msg.id);
        if (t && t.status !== "done") {
          t.status = "cancelled";
          t.error = msg.by === "sender" ? "发送方取消" : "接收方取消";
        }
        // 丢掉接收状态：迟到的旧块不能再被算进下一单
        if (recv && recv.id === msg.id) recv = null;
        if (msg.by === "receiver") transfer?.cancel();
        break;
      }

      case "file-end": {
        const t = transfers.value.find((x) => x.id === msg.id);
        // 接收端的解密是异步的：file-end 可能先到，等解密链把字节补齐再收尾
        if (t && recv && recv.id === msg.id && t.status === "transferring" && t.received >= t.size) {
          finalizeRecv(recv, t);
        }
        break;
      }
    }
  }

  // ── 文件 ──────────────────────────────────────────────────────────
  /** 接收状态：解密必须串行——subtle.decrypt 是异步的，promise 完成顺序不保证 */
  interface RecvState {
    id: string;
    name: string;
    size: number;
    mime: string;
    salt: Uint8Array;
    /** 下一块期望的 counter */
    expected: number;
    chain: Promise<void>;
    buffers: Uint8Array[];
    /** 已解出的明文字节数（进度条语义保持按明文算） */
    received: number;
    failed: boolean;
  }
  let recv: RecvState | null = null;

  async function sendFileRequest(file: File): Promise<void> {
    if (!chatDc || chatDc.readyState !== "open" || !fileDc || fileDc.readyState !== "open") {
      signalError.value = { code: "NO_PEER", message: "对方不在线，文件未发送" };
      return;
    }
    // 发送槽是单槽（pending / salt 挂在函数上）：上一单还没落地就不接新单，
    // 否则新文件的 accept 会去发旧文件、两边的行再也对不上。
    if (transfers.value.some((t) => t.status === "pending" || t.status === "transferring")) {
      signalError.value = { code: "BUSY", message: "正在传输其他文件，请稍候" };
      return;
    }
    try {
      assertFileSize(file);
    } catch (err) {
      signalError.value = {
        code: "FILE_TOO_LARGE",
        message: err instanceof FileTooLargeError ? err.message : String(err),
      };
      return;
    }

    const id = crypto.randomUUID();
    const salt = crypto.getRandomValues(new Uint8Array(8));
    transfers.value.push({
      id,
      name: file.name,
      size: file.size,
      direction: "send",
      received: 0,
      status: "pending",
    });

    (sendFileRequest as unknown as { pending?: File }).pending = file;
    (sendFileRequest as unknown as { pendingId?: string }).pendingId = id;
    (sendFileRequest as unknown as { salt?: Uint8Array }).salt = salt;

    chatDc.send(
      encodeChat({
        type: "file-meta",
        id,
        name: file.name,
        size: file.size,
        mime: file.type || "application/octet-stream",
        salt: b64encode(salt),
      }),
    );
  }

  function onFileMeta(msg: Extract<ChatMessage, { type: "file-meta" }>): void {
    if (!msg.salt) {
      chatDc?.send(
        encodeChat({ type: "file-reject", id: msg.id, reason: "对方客户端版本过旧，请刷新页面" }),
      );
      return;
    }
    let salt: Uint8Array;
    try {
      salt = b64decode(msg.salt);
    } catch {
      chatDc?.send(encodeChat({ type: "file-reject", id: msg.id, reason: "文件元数据无效" }));
      return;
    }
    if (salt.byteLength !== 8) {
      chatDc?.send(encodeChat({ type: "file-reject", id: msg.id, reason: "文件元数据无效" }));
      return;
    }
    if (msg.size > MAX_FILE_SIZE) {
      chatDc?.send(encodeChat({ type: "file-reject", id: msg.id, reason: "文件超过 15 MB" }));
      return;
    }
    if (transfers.value.some((t) => t.status === "pending" || t.status === "transferring")) {
      chatDc?.send(encodeChat({ type: "file-reject", id: msg.id, reason: "正在传输其他文件" }));
      return;
    }

    recv = {
      id: msg.id,
      name: msg.name,
      size: msg.size,
      mime: msg.mime,
      salt,
      expected: 0,
      chain: Promise.resolve(),
      buffers: [],
      received: 0,
      failed: false,
    };
    transfers.value.push({
      id: msg.id,
      name: msg.name,
      size: msg.size,
      direction: "recv",
      received: 0,
      status: "pending",
    });
    chatDc?.send(encodeChat({ type: "file-accept", id: msg.id, v: 2 }));
  }

  async function startSend(id: string): Promise<void> {
    const file = (sendFileRequest as unknown as { pending?: File }).pending;
    const salt = (sendFileRequest as unknown as { salt?: Uint8Array }).salt;
    const pendingId = (sendFileRequest as unknown as { pendingId?: string }).pendingId;
    const t = transfers.value.find((x) => x.id === id);
    if (!t) return;
    // 迟到的 accept（比如旧单被取消后又选了新文件）不能拿去发新文件的字节
    if (pendingId !== id) return;
    if (!file || !salt || !key || !fileDc || fileDc.readyState !== "open") {
      // 别静默丢单：否则这一行会永远停在「等待中」
      t.status = "error";
      t.error = "文件发送失败：连接或密钥不可用";
      return;
    }

    t.status = "transferring";
    const handle: TransferHandle = {
      cancelled: false,
      cancel() {
        this.cancelled = true;
      },
    };
    transfer = handle;

    try {
      await sendFile(
        fileDc,
        file,
        key,
        salt,
        (sent) => {
          t.received = sent;
        },
        handle,
      );
      if (handle.cancelled) {
        t.status = "cancelled";
        chatDc?.send(encodeChat({ type: "file-cancel", id, by: "sender" }));
      } else {
        t.status = "done";
        chatDc?.send(encodeChat({ type: "file-end", id }));
      }
    } catch (err) {
      t.status = handle.cancelled ? "cancelled" : "error";
      t.error = String(err);
    } finally {
      transfer = null;
      (sendFileRequest as unknown as { pending?: File }).pending = undefined;
      (sendFileRequest as unknown as { salt?: Uint8Array }).salt = undefined;
      (sendFileRequest as unknown as { pendingId?: string }).pendingId = undefined;
    }
  }

  /** 一块密文：`uint32 BE counter` + AES-GCM 密文 */
  function onFileChunk(buf: ArrayBuffer): void {
    const s = recv;
    if (!s || s.failed) return;
    s.chain = s.chain
      .then(async () => {
        if (s.failed) return;
        const counter = new DataView(buf).getUint32(0, false);
        const t = transfers.value.find((x) => x.id === s.id);
        if (counter !== s.expected) {
          s.failed = true;
          if (t) {
            t.status = "error";
            t.error = "块序号不连续";
          }
          chatDc?.send(encodeChat({ type: "file-cancel", id: s.id, by: "receiver" }));
          return;
        }
        let plain: ArrayBuffer;
        try {
          plain = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: buildNonce(s.salt, counter) },
            key!,
            buf.slice(4),
          );
        } catch {
          s.failed = true;
          if (t) {
            t.status = "error";
            t.error = "解密失败";
          }
          chatDc?.send(encodeChat({ type: "file-cancel", id: s.id, by: "receiver" }));
          return;
        }
        s.buffers.push(new Uint8Array(plain));
        s.expected++;
        s.received += plain.byteLength;
        if (t) {
          t.received = s.received;
          t.status = "transferring";
        }
        if (s.received > s.size) {
          // 声明的大小和实际明文不符：不能把超出的内容当成「完成」
          s.failed = true;
          if (t) {
            t.status = "error";
            t.error = "文件大小与声明不符";
          }
          chatDc?.send(encodeChat({ type: "file-cancel", id: s.id, by: "receiver" }));
          return;
        }
        if (s.received === s.size) finalizeRecv(s, t);
      })
      .catch(() => undefined);
  }

  function finalizeRecv(s: RecvState, t: TransferItem | undefined): void {
    // 已取消的行不能被迟到的解密链「复活」成完成
    if (!t || t.status === "cancelled") return;
    const blob = new Blob(s.buffers as BlobPart[], { type: s.mime });
    t.status = "done";
    t.received = blob.size;
    t.url = URL.createObjectURL(blob);
    if (recv === s) recv = null;
    chatDc?.send(encodeChat({ type: "file-end", id: s.id }));
  }

  function cancelTransfer(id: string): void {
    const t = transfers.value.find((x) => x.id === id);
    if (!t || t.status === "done") return;
    transfer?.cancel();
    t.status = "cancelled";
    if (recv && recv.id === id) recv = null;
    chatDc?.send(encodeChat({ type: "file-cancel", id, by: t.direction === "send" ? "sender" : "receiver" }));
  }

  // ── 留言 ──────────────────────────────────────────────────────────
  async function loadNotes(): Promise<void> {
    noteSyncing.value = true;
    noteError.value = "";
    try {
      const res = await fetch(
        `/api/rooms/${link.roomId}/messages?role=${link.role}`,
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as {
        messages: Array<{
          id: string;
          senderRole: string;
          ciphertext: string;
          iv: string;
          createdAt: number;
          readAt: number | null;
          expiresAt: number;
        }>;
      };

      const mineRole = link.role;
      const out: NoteItem[] = [];
      for (const m of data.messages) {
        let text = "";
        try {
          text = await open(key!, { ciphertext: m.ciphertext, iv: m.iv });
        } catch {
          text = "（解密失败）";
        }
        out.push({
          id: m.id,
          mine: m.senderRole === mineRole,
          ts: m.createdAt,
          text,
          readAt: m.readAt,
          expiresAt: m.expiresAt,
        });
      }
      notes.value = out;
    } catch (err) {
      noteError.value = `留言同步失败：${String(err)}`;
    } finally {
      noteSyncing.value = false;
    }
  }

  async function sendNote(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    const sealed = await seal(key!, trimmed);
    const res = await fetch(`/api/rooms/${link.roomId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        senderRole: link.role,
        ciphertext: sealed.ciphertext,
        iv: sealed.iv,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    await loadNotes();
  }

  function destroy(): void {
    peer?.close();
    for (const t of transfers.value) {
      if (t.url) URL.revokeObjectURL(t.url);
    }
  }

  onUnmounted(destroy);

  return {
    state,
    signalError,
    connected,
    enabled,
    hasPeer,
    chatItems,
    notes,
    transfers,
    noteSyncing,
    noteError,
    channels,
    myName,
    remark,
    peerName,
    guestPass,
    myLabel,
    peerLabel,
    setMyName,
    setRemark,
    init,
    sendText,
    sendFileRequest,
    cancelTransfer,
    loadNotes,
    sendNote,
    destroy,
  };
}
