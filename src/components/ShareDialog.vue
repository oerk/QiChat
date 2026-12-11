<script setup lang="ts">
import { ref, watch, onUnmounted, computed } from "vue";
import QRCode from "qrcode";
import { hostLink, guestLink, type Role } from "../lib/roomLink";

const props = defineProps<{
  open: boolean;
  roomId: string;
  roomKey: string;
  role: Role;
  /** 房间名称，进链接的 # 片段 */
  roomName: string;
}>();
const emit = defineEmits<{ close: [] }>();

const inviteToken = ref("");
const inviteExpiresAt = ref(0);
const qrDataUrl = ref("");
const now = ref(Date.now());
const error = ref("");
const copied = ref("");
let timer: number | undefined;

const remainingMs = computed(() => Math.max(0, inviteExpiresAt.value - now.value));
const countdown = computed(() => {
  const s = Math.ceil(remainingMs.value / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
});

const parts = computed(() => ({
  roomId: props.roomId,
  key: props.roomKey,
  name: props.roomName || undefined,
}));

const myLink = computed(() =>
  props.role === "host"
    ? hostLink(parts.value)
    : guestLink(parts.value, inviteToken.value || "（用房主发给你的链接）"),
);

const shareUrl = computed(() =>
  props.role === "host" && inviteToken.value
    ? guestLink(parts.value, inviteToken.value)
    : myLink.value,
);

watch(
  () => props.open,
  (open) => {
    if (open) {
      now.value = Date.now();
      timer = window.setInterval(() => (now.value = Date.now()), 1000);
      if (props.role === "host") void regenerate();
      else void renderQr(myLink.value);
    } else if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  },
);

onUnmounted(() => timer && clearInterval(timer));

async function renderQr(url: string): Promise<void> {
  try {
    qrDataUrl.value = await QRCode.toDataURL(url, {
      width: 280,
      margin: 2,
      color: { dark: "#0f172a", light: "#ffffff" },
    });
  } catch (err) {
    error.value = `二维码生成失败：${String(err)}`;
  }
}

/** 房主重新生成一个 5 分钟有效的访客邀请 */
async function regenerate(): Promise<void> {
  error.value = "";
  copied.value = "";
  try {
    const res = await fetch(`/api/rooms/${props.roomId}/invites`, { method: "POST" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { token: string; expiresAt: number };
    inviteToken.value = data.token;
    inviteExpiresAt.value = data.expiresAt;
    await renderQr(guestLink(parts.value, data.token));
  } catch (err) {
    error.value = `邀请生成失败：${String(err)}`;
  }
}

const canShare = typeof navigator !== "undefined" && "share" in navigator;

async function copy(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    copied.value = label;
    setTimeout(() => (copied.value = ""), 2000);
  } catch {
    error.value = "复制失败，请手动选择链接复制";
  }
}

async function nativeShare(): Promise<void> {
  if (!navigator.share) return;
  try {
    await navigator.share({ title: "加入我的聊天室", url: shareUrl.value });
  } catch {
    /* 用户取消 */
  }
}

function downloadQr(): void {
  const a = document.createElement("a");
  a.href = qrDataUrl.value;
  a.download = `room-${props.roomId}.png`;
  a.click();
}
</script>

<template>
  <div v-if="open" class="overlay" @click.self="emit('close')">
    <div class="card dialog">
      <div class="head">
        <h3>分享这个房间</h3>
        <button class="ghost" @click="emit('close')">关闭</button>
      </div>

      <p v-if="role === 'host'" class="small muted">
        二维码编码的是<b>访客邀请链接</b>，{{ countdown }} 后失效。房主自己的链接长期有效。
      </p>
      <p v-else class="small muted">这是你自己的房间链接。</p>

      <div class="qr-wrap">
        <img v-if="qrDataUrl" :src="qrDataUrl" alt="房间二维码" />
        <div v-else class="qr-placeholder muted">生成中…</div>
      </div>

      <div v-if="role === 'host'" class="timer mono">
        {{ remainingMs > 0 ? `此二维码 ${countdown} 后失效` : "已失效，请重新生成" }}
      </div>

      <label class="small muted">链接</label>
      <div class="mono linkbox">{{ shareUrl }}</div>

      <div class="actions">
        <button class="primary" @click="copy(shareUrl, '链接')">复制链接</button>
        <button v-if="canShare" @click="nativeShare">系统分享</button>
        <button @click="downloadQr">下载二维码</button>
        <button v-if="role === 'host'" :disabled="remainingMs > 0" @click="regenerate">
          重新生成
        </button>
      </div>

      <p v-if="copied" class="ok small">已复制{{ copied }}</p>
      <p v-if="error" class="err small">{{ error }}</p>

      <div class="host-link" v-if="role === 'host'">
        <label class="small muted">房主长期链接（不会过期，别发给对方）</label>
        <div class="mono linkbox">{{ myLink }}</div>
        <button @click="copy(myLink, '房主链接')">复制房主链接</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.overlay {
  position: fixed;
  inset: 0;
  background: var(--overlay);
  display: grid;
  place-items: center;
  padding: 16px;
  z-index: 50;
}

.dialog {
  width: min(420px, 100%);
  max-height: 90vh;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-shadow: var(--shadow);
}

.head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.head h3 {
  margin: 0;
  font-size: 17px;
}

.ghost {
  background: transparent;
  border-color: transparent;
  color: var(--muted);
}

.qr-wrap {
  display: grid;
  place-items: center;
  background: #fff;
  border-radius: 10px;
  padding: 10px;
}

.qr-wrap img {
  display: block;
  width: 280px;
  max-width: 100%;
}

.qr-placeholder {
  width: 280px;
  height: 280px;
  display: grid;
  place-items: center;
}

.timer {
  text-align: center;
  color: var(--accent);
}

.linkbox {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
  max-height: 76px;
  overflow: auto;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.ok {
  color: var(--ok);
  margin: 0;
}

.err {
  color: var(--danger);
  margin: 0;
}

.host-link {
  border-top: 1px dashed var(--border);
  padding-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
</style>
