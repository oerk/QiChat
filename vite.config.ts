import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

// 前端 dev 时把 /api 代理到本地 wrangler dev（默认 8787）
export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://localhost:8787",
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
