import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Адрес LangGraph Server агента. Меняется через AGENT_URL в env или здесь.
// Прокси избавляет от CORS: браузер ходит на свой origin (/agent),
// Vite проксирует на реальный агент на сервере.
const AGENT_URL = process.env.AGENT_URL || "http://localhost:8123";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5273,
    proxy: {
      "/agent": {
        target: AGENT_URL,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/agent/, ""),
      },
    },
  },
});
