<script setup lang="ts">
import { useTheme } from "../composables/useTheme";

const { theme, toggle, followSystem } = useTheme();
</script>

<template>
  <button
    class="theme-btn"
    :title="`当前：${theme === 'dark' ? '夜晚' : '白天'}，点击切换`"
    @click="toggle"
    @contextmenu.prevent="followSystem"
  >
    <span class="icon" aria-hidden="true">{{ theme === "dark" ? "🌙" : "☀️" }}</span>
    <span class="label">{{ theme === "dark" ? "夜晚" : "白天" }}</span>
  </button>
</template>

<style scoped>
.theme-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
}

.icon {
  font-size: 14px;
  line-height: 1;
}

.label {
  font-size: 13px;
}
</style>
