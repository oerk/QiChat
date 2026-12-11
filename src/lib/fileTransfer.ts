import { MAX_FILE_SIZE } from "./protocol";

/** 16 KiB：跨浏览器最安全的分块大小 */
export const CHUNK_SIZE = 16 * 1024;
/** 发送缓冲高水位：超过就暂停 */
const HIGH_WATER = 1024 * 1024;
/** 恢复水位：低于此触发继续发送 */
const LOW_WATER = 256 * 1024;
/** 单次等待缓冲排空的上限，避免链路卡死时永久挂起 */
const DRAIN_TIMEOUT = 60_000;

export interface TransferHandle {
  /** 取消传输 */
  cancel(): void;
  /** 是否已取消 */
  cancelled: boolean;
}

export class FileTooLargeError extends Error {
  constructor(size: number) {
    super(`文件超过 ${Math.round(MAX_FILE_SIZE / 1024 / 1024)} MB 上限`);
    this.name = "FileTooLargeError";
    this.size = size;
  }
  size: number;
}

export function assertFileSize(file: File): void {
  if (file.size > MAX_FILE_SIZE) throw new FileTooLargeError(file.size);
  if (file.size === 0) throw new Error("空文件");
}

/**
 * 等发送缓冲降到阈值以下。
 *
 * 不能用 `bufferedamountlow` 事件：它只在「跨过阈值」时触发，
 * 若订阅时 bufferedAmount 已经低于阈值（小文件收尾时非常常见），
 * 事件永远不会来——挂死在这一步，发送方的进度行就永远停在「传输中」。
 * 轮询 bufferedAmount 没有这个竞态。
 */
function waitForDrain(dc: RTCDataChannel, handle: TransferHandle): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (handle.cancelled) return reject(new Error("已取消"));
      if (dc.readyState !== "open") return reject(new Error("连接已断开"));
      if (dc.bufferedAmount <= dc.bufferedAmountLowThreshold) return resolve();
      if (Date.now() - started > DRAIN_TIMEOUT) return reject(new Error("发送超时"));
      setTimeout(tick, 50);
    };
    tick();
  });
}

/** nonce = salt(8) ‖ counter(4, big-endian) = 12 字节 */
export function buildNonce(salt: Uint8Array, counter: number): Uint8Array {
  const nonce = new Uint8Array(12);
  nonce.set(salt.subarray(0, 8), 0);
  new DataView(nonce.buffer).setUint32(8, counter, false);
  return nonce;
}

/**
 * 分块发送文件，带背压，每块 AES-GCM 加密。
 * 必须在发送前检查 bufferedAmount，否则本地读取速度远快于网络，
 * 缓冲区会瞬间填满并触发 OperationError 关闭通道。
 *
 * 线上格式：`uint32 BE counter` + 密文（含 GCM tag）。
 * counter 同时用来拼 nonce 和给接收端校验顺序（DataChannel 有序，但解密是异步的）。
 */
export async function sendFile(
  dc: RTCDataChannel,
  file: File,
  key: CryptoKey,
  salt: Uint8Array,
  onProgress: (sent: number, total: number) => void,
  handle: TransferHandle,
): Promise<void> {
  assertFileSize(file);

  dc.binaryType = "arraybuffer";
  dc.bufferedAmountLowThreshold = LOW_WATER;

  let offset = 0;
  let counter = 0;
  while (offset < file.size) {
    if (handle.cancelled) throw new Error("已取消");
    if (dc.readyState !== "open") throw new Error("连接已断开");

    if (dc.bufferedAmount > HIGH_WATER) {
      await waitForDrain(dc, handle);
      continue;
    }

    const slice = file.slice(offset, offset + CHUNK_SIZE);
    const chunk = new Uint8Array(await slice.arrayBuffer());
    const nonce = buildNonce(salt, counter);
    const ct = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, chunk),
    );
    const out = new Uint8Array(4 + ct.byteLength);
    new DataView(out.buffer).setUint32(0, counter, false);
    out.set(ct, 4);
    dc.send(out);
    counter++;
    offset += chunk.byteLength;
    onProgress(offset, file.size);
  }

  // 等缓冲排空，避免最后一段还在队列里就关闭。
  // 阈值临时降到 0：小文件收尾时 bufferedAmount 可能已经低于 LOW_WATER，
  // 用 256 KB 阈值等的话会永远等不到。
  // 这里的失败不吞掉：链路断了/超时就该让这一行报错，而不是显示「完成」。
  dc.bufferedAmountLowThreshold = 0;
  if (dc.bufferedAmount > 0 && !handle.cancelled) {
    await waitForDrain(dc, handle);
  }
}
