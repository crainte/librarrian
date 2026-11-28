import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwind()],
  resolve: { alias: { "@": new URL("./src", import.meta.url).pathname } },
  server: {
    // changeOrigin stays off so the API sees the Host the browser used; its cross-site check compares that with Origin.
    proxy: { "/api": { target: process.env.API_TARGET ?? "http://localhost:3000", changeOrigin: false } },
    port: 5173,
    strictPort: true,
    // Bind-mounted volumes (esp. over containers/VMs) may not emit fs events.
    watch: { usePolling: process.env.CHOKIDAR_USEPOLLING === "1" },
    hmr: { clientPort: Number(process.env.HMR_CLIENT_PORT ?? 5173) },
  },
});
