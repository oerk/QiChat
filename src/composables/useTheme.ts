import { ref, watchEffect } from "vue";

export type Theme = "light" | "dark";

const STORAGE_KEY = "p2p-chat-theme";
const LIGHT_QUERY = "(prefers-color-scheme: light)";

function readStored(): Theme | null {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === "light" || v === "dark" ? v : null;
  } catch {
    return null;
  }
}

function systemTheme(): Theme {
  try {
    return window.matchMedia(LIGHT_QUERY).matches ? "light" : "dark";
  } catch {
    return "dark";
  }
}

/**
 * 主题：显式选择存 localStorage；没选过就跟随系统，
 * 系统切换明暗时也会跟着变。
 *
 * index.html 里已经有一段内联脚本先写好了 <html data-theme>，避免首屏闪白，
 * 这里只负责后续切换。
 */
const theme = ref<Theme>(
  document.documentElement.dataset.theme === "light" ||
    document.documentElement.dataset.theme === "dark"
    ? document.documentElement.dataset.theme
    : (readStored() ?? systemTheme()),
);

/** 是否由用户手动指定过（指定后不再跟随系统） */
const explicit = ref(readStored() !== null);

export function useTheme() {
  watchEffect(() => {
    const el = document.documentElement;
    el.dataset.theme = theme.value;
    el.style.colorScheme = theme.value;
    try {
      document
        .querySelector('meta[name="theme-color"]')
        ?.setAttribute("content", theme.value === "light" ? "#f1f5f9" : "#0f172a");
    } catch {
      /* ignore */
    }
  });

  // 没手动选过时跟随系统
  try {
    window.matchMedia(LIGHT_QUERY).addEventListener("change", (ev) => {
      if (!explicit.value) theme.value = ev.matches ? "light" : "dark";
    });
  } catch {
    /* 老浏览器不支持 addEventListener(matchMedia) */
  }

  function toggle(): void {
    theme.value = theme.value === "dark" ? "light" : "dark";
    explicit.value = true;
    try {
      localStorage.setItem(STORAGE_KEY, theme.value);
    } catch {
      /* 隐私模式下写不了，忽略 */
    }
  }

  /** 切回“跟随系统” */
  function followSystem(): void {
    explicit.value = false;
    theme.value = systemTheme();
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }

  const isDark = () => theme.value === "dark";

  return { theme, isDark, toggle, followSystem };
}
