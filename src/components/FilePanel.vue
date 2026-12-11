<script setup lang="ts">
import { ref } from "vue";
import type { TransferItem } from "../composables/useRoom";

defineProps<{ transfers: TransferItem[]; enabled: boolean; online: boolean }>();
const emit = defineEmits<{ send: [file: File]; cancel: [id: string] }>();

const input = ref<HTMLInputElement | null>(null);

function onPick(ev: Event): void {
  const el = ev.target as HTMLInputElement;
  const file = el.files?.[0];
  el.value = "";
  if (file) emit("send", file);
}

function pct(t: TransferItem): number {
  if (t.size === 0) return 100;
  return Math.min(100, Math.round((t.received / t.size) * 100));
}

function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function statusLabel(t: TransferItem): string {
  switch (t.status) {
    case "pending":
      return "等待中";
    case "transferring":
      return `${pct(t)}%`;
    case "done":
      return "完成";
    case "cancelled":
      return "已取消";
    case "error":
      return t.error ?? "失败";
  }
}
</script>

<template>
  <div class="files">
    <div class="toolbar">
      <span class="small muted">单文件 ≤ 15 MB，仅双方在线时可传，不落服务器</span>
      <button class="primary small" :disabled="!enabled" @click="input?.click()">
        选择文件
      </button>
      <input ref="input" type="file" hidden @change="onPick" />
    </div>

    <p v-if="!online" class="small muted pad">对方不在线，文件无法发送。</p>
    <p v-else-if="!enabled" class="small muted pad">通道建立中…</p>

    <div class="list">
      <p v-if="transfers.length === 0" class="muted empty">还没有文件传输。</p>
      <div v-for="t in transfers" :key="t.id" class="item">
        <div class="row">
          <span class="name">
            {{ t.direction === "send" ? "↑" : "↓" }} {{ t.name }}
          </span>
          <span class="small" :class="{ done: t.status === 'done', bad: t.status === 'error' }">
            {{ statusLabel(t) }}
          </span>
        </div>
        <div class="bar">
          <div class="fill" :class="t.status" :style="{ width: pct(t) + '%' }" />
        </div>
        <div class="row meta small muted">
          <span>{{ size(t.received) }} / {{ size(t.size) }}</span>
          <span>
            <a v-if="t.status === 'done' && t.url" :href="t.url" :download="t.name">下载</a>
            <button
              v-if="t.status === 'pending' || t.status === 'transferring'"
              class="mini"
              @click="emit('cancel', t.id)"
            >
              取消
            </button>
          </span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.files {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.toolbar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
}

.pad {
  padding: 8px 12px 0;
}

.list {
  flex: 1;
  overflow-y: auto;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.empty {
  text-align: center;
  margin-top: 32px;
  font-size: 13px;
}

.item {
  background: var(--panel-2);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}

.name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.meta a {
  color: var(--accent);
}

.done {
  color: var(--ok);
}

.bad {
  color: var(--danger);
}

.bar {
  height: 6px;
  background: var(--bg);
  border-radius: 999px;
  overflow: hidden;
}

.fill {
  height: 100%;
  background: var(--accent-2);
  transition: width 0.2s;
}

.fill.done {
  background: var(--ok);
}

.fill.error,
.fill.cancelled {
  background: var(--danger);
}

.mini {
  padding: 2px 8px;
  font-size: 12px;
  margin-left: 8px;
}
</style>
