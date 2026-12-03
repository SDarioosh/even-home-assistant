import { defineConfig, loadEnv, type Plugin } from "vite";

// Dev-only: requests to /ha/* are proxied here so the browser avoids CORS.
// Set HA_PROXY_TARGET in .env.local, e.g. https://abc123.ui.nabu.casa or http://127.0.0.1:8123 for the mock.
function haDiscoveryPlugin(target: string): Plugin {
  return {
    name: "ha-discovery",
    configureServer(server) {
      server.middlewares.use("/api/ha-discover", (_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ url: target }));
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const haProxyTarget = env.HA_PROXY_TARGET || env.VITE_HA_BASE_URL || "http://homeassistant.local:8123";
  return {
    base: "./",
    build: {
      assetsDir: ".",
    },
    plugins: [haDiscoveryPlugin(haProxyTarget)],
    server: {
      host: true,
      port: 3000,
      strictPort: true,
      proxy: {
        "/ha": {
          target: haProxyTarget,
          changeOrigin: true,
          secure: true,
          rewrite: (path) => path.replace(/^\/ha/, ""),
        },
      },
    },
    preview: {
      host: true,
      port: 3000,
      strictPort: true,
    },
  };
});
