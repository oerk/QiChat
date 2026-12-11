<script setup lang="ts">
import { ref } from "vue";
import type { ChatItem } from "../composables/useRoom";

defineProps<{
  items: ChatItem[];
  enabled: boolean;
  online: boolean;
  /** 我的显示名（默认「自己」）与我给对方起的备注（默认「对方」） */
  myLabel: string;
  peerLabel: string;
}>();
const emit = defineEmits<{ send: [text: string] }>();

const draft = ref("");
const listEl = ref<HTMLElement | null>(null);

function formatSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function time(ts: number): string {
  const d = new Date(ts);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function submit(): void {
  const t = draft.value;
  if (!t.trim()) return;
  emit("send", t);
  draft.value = "";
}
</script>

<template>
  <div class="chat">
    <div ref="listEl" class="list">
      <p v-if="items.length === 0" class="muted empty">
        聊天内容只在双方在线时通过 P2P 传输，不经过服务器，刷新即消失。
      </p>
      <div v-for="m in items" :key="m.id" class="row" :class="m.mine ? 'mine' : 'theirs'">
        <div class="meta small muted">
          <span v-if="m.mine && m.status === 'sending'">发送中…</span>
          <span v-else-if="m.mine && m.status === 'failed'" class="bad">未送达</span>
          <span v-else>{{ time(m.ts) }} · {{ m.mine ? myLabel : peerLabel }}</span>
        </div>
        <div class="bubble">
          <template v-if="m.kind === 'text'">{{ m.text }}</template>
          <template v-else>
            📎 {{ m.fileName }}
            <span class="small muted">（{{ formatSize(m.fileSize ?? 0) }}）</span>
          </template>
        </div>
      </div>
    </div>

    <form class="composer" @submit.prevent="submit">
      <input
        v-model="draft"
        type="text"
        placeholder="输入消息…"
        autocomplete="off"
        :disabled="!enabled"
      />
      <button class="primary" type="submit" :disabled="!enabled || !draft.trim()">发送</button>
    </form>
    <p v-if="!online" class="small muted hint">对方不在线，消息无法送达。可以写“留言”。</p>
    <p v-else-if="!enabled" class="small muted hint">通道建立中…</p>
  </div>
</template>

<style scoped>
.chat {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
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

.row {
  display: flex;
  flex-direction: column;
  max-width: 78%;
}

.row.mine {
  align-self: flex-end;
  align-items: flex-end;
}

.row.theirs {
  align-self: flex-start;
}

.bubble {
  padding: 8px 12px;
  border-radius: 14px;
  background: var(--panel-2);
  white-space: pre-wrap;
  word-break: break-word;
}

.mine .bubble {
  background: var(--accent-2);
  color: #04222f;
}

.meta {
  font-size: 12px;
  margin-bottom: 2px;
}

.bad {
  color: var(--danger);
}

.composer {
  display: flex;
  gap: 8px;
  padding: 10px;
  border-top: 1px solid var(--border);
}

.hint {
  margin: 0;
  padding: 0 12px 10px;
}
</style>
