<script setup lang="ts">
import { ref, computed } from "vue";
import type { NoteItem } from "../composables/useRoom";

const props = defineProps<{
  notes: NoteItem[];
  syncing: boolean;
  error: string;
  role: string;
}>();
const emit = defineEmits<{ send: [text: string]; refresh: [] }>();

const draft = ref("");

const sorted = computed(() => [...props.notes].sort((a, b) => a.ts - b.ts));

function submit(): void {
  const t = draft.value;
  if (!t.trim()) return;
  emit("send", t);
  draft.value = "";
}

function expiryLabel(n: NoteItem): string {
  const d = new Date(n.expiresAt);
  const p = (x: number) => String(x).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return n.mine
    ? n.readAt
      ? `对方已读 · ${stamp} 删除`
      : `未读 · ${stamp} 删除`
    : n.readAt
      ? `已读 · ${stamp} 删除`
      : `未读 · ${stamp} 删除`;
}

function fmt(ts: number): string {
  const d = new Date(ts);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
</script>

<template>
  <div class="notes">
    <div class="toolbar">
      <span class="small muted">
        对方离线时写在这里；查收后保留 3 天，未读最多 60 天
      </span>
      <button class="small" :disabled="syncing" @click="emit('refresh')">
        {{ syncing ? "同步中…" : "刷新" }}
      </button>
    </div>

    <p v-if="error" class="err small">{{ error }}</p>

    <div class="list">
      <p v-if="sorted.length === 0" class="muted empty">还没有留言。</p>
      <div
        v-for="n in sorted"
        :key="n.id"
        class="item"
        :class="n.mine ? 'mine' : 'theirs'"
      >
        <div class="body">
          <span class="tag small">{{ n.mine ? "我发出的" : "给我的" }}</span>
          <span class="text">{{ n.text }}</span>
        </div>
        <div class="meta small muted">
          {{ fmt(n.ts) }} · {{ expiryLabel(n) }}
        </div>
      </div>
    </div>

    <form class="composer" @submit.prevent="submit">
      <input
        v-model="draft"
        type="text"
        placeholder="写一条留言（仅文字）…"
        autocomplete="off"
      />
      <button class="primary" type="submit" :disabled="!draft.trim()">留下</button>
    </form>
  </div>
</template>

<style scoped>
.notes {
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

.err {
  color: var(--danger);
  margin: 8px 12px 0;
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
  padding: 8px 10px;
}

.item.mine {
  border-color: rgba(56, 189, 248, 0.35);
}

.body {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.tag {
  color: var(--accent);
  font-size: 12px;
}

.text {
  white-space: pre-wrap;
  word-break: break-word;
}

.meta {
  margin-top: 6px;
  font-size: 12px;
}

.composer {
  display: flex;
  gap: 8px;
  padding: 10px;
  border-top: 1px solid var(--border);
}
</style>
