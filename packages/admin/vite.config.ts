import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

// 开发态额外允许的 Host（隧道 / 容器域名）用环境变量显式传入，不再内置外部通配域：
// 通配 allowedHosts 会让 DNS rebinding 防护形同虚设。
const extraAllowedHosts = (process.env.VITE_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((host) => host.trim())
  .filter(Boolean);

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "@": resolve(__dirname, "src") },
  },
  server: {
    // 默认只监听本机：0.0.0.0 会把无鉴权加固的开发态后台暴露到局域网。
    // 需要局域网/容器访问时用 `pnpm dev --host` 临时覆盖。
    host: "127.0.0.1",
    port: 5173,
    // 默认只允许 127.0.0.1 / localhost（Vite 内置）；需要额外域名时用 VITE_ALLOWED_HOSTS 显式传入。
    allowedHosts: extraAllowedHosts.length ? extraAllowedHosts : undefined,
    proxy: {
      "/api": {
        target: process.env.VITE_API_PROXY_TARGET || "http://localhost:3000",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
  },
});
