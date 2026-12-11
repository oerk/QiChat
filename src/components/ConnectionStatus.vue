<script setup lang="ts">
import { computed } from "vue";
import type { PeerState } from "../lib/peer";

const props = defineProps<{ state: PeerState; error: { code: string; message: string } | null }>();

const label = computed(() => {
  switch (props.state) {
    case "idle":
      return "未连接";
    case "connecting":
      return "连接中…";
    case "connected":
      return "已连接 · 端到端 P2P";
    case "failed":
      return "连接失败";
    case "closed":
      return "连接已断开";
  }
});

const tone = computed(() => {
  if (props.state === "connected") return "ok";
  if (props.state === "failed" || props.state === "closed") return "bad";
  return "wait";
});
</script>

<template>
  <div class="bar" :class="tone">
    <span class="dot" />
    <span>{{ label }}</span>
    <span v-if="error" class="err">· {{ error.message }}</span>
  </div>
</template>

<style scoped>
.bar {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  padding: 6px 12px;
  border-radius: 999px;
  background: var(--panel-2);
  border: 1px solid var(--border);
  color: var(--muted);
}

.dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
}

.ok {
  color: var(--ok);
  border-color: rgba(74, 222, 128, 0.35);
}

.bad {
  color: var(--danger);
  border-color: rgba(248, 113, 113, 0.35);
}

.wait {
  color: var(--accent);
}

.err {
  color: var(--danger);
}
</style>
