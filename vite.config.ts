import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

const host = process.env.TAURI_DEV_HOST;

/**
 * The client page in a real Tauri webview (the Mac shell): Tauri defines
 * `window.__TAURI_INTERNALS__` and its methods with `Object.defineProperty`
 * (neither writable nor configurable), so the page's shim
 * (`src/client/tauriShim.ts`) cannot take their place. `@tauri-apps/api`
 * reads the shim's own global first instead. Set nowhere else (the desktop,
 * the phone): there it changes nothing. Build only: the Mac loads pc1's build.
 */
function tauriShimIndirection(): Plugin {
  return {
    name: "arkadia-tauri-shim-indirection",
    apply: "build",
    transform(code, id) {
      if (!/[\\/]node_modules[\\/]@tauri-apps[\\/]api[\\/]core\.js$/.test(id))
        return null;
      return {
        code: code.replace(
          /window\.__TAURI_INTERNALS__/g,
          "(window.__ARKADIA_TAURI_INTERNALS__ || window.__TAURI_INTERNALS__)",
        ),
        map: null,
      };
    },
  };
}

export default defineConfig(async () => ({
  plugins: [react(), tailwindcss(), tauriShimIndirection()],

  // Arkadia Lab's build script sets this flag, as for the Rust side (`lab.rs`).
  define: {
    __ARKADIA_LAB__: JSON.stringify(process.env.ARKADIA_LAB_BUILD === "1"),
  },

  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@renderer": path.resolve(__dirname, "./crates/terminal-renderer/pkg"),
      // The chat server's pure modules the page shares (`visualHtml.ts`).
      "@chat-server": path.resolve(__dirname, "./chat-server"),
    },
  },

  // wasm-pack outputs a tree under crates/terminal-renderer/pkg.
  // It lives outside Vite's project root, so we whitelist it for fs access.
  // The .wasm asset is loaded via fetch(import.meta.url + '...'); allowing
  // it as an asset keeps Vite from trying to pre-bundle it.
  assetsInclude: ["**/*.wasm"],

  // Tauri expects a fixed port; fail if it's not available
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
    // The phone and client pages under `tauri dev` (mobile.html, client.html): the same routes as
    // behind `tailscale serve`, to the debug build's server and gate.
    proxy: {
      "/ws": { target: "ws://127.0.0.1:47601", ws: true, changeOrigin: true },
      "/image": { target: "http://127.0.0.1:47601", changeOrigin: true },
      "/video": { target: "http://127.0.0.1:47601", changeOrigin: true },
      "/gate": {
        target: "http://127.0.0.1:47611",
        changeOrigin: true,
        rewrite: (p: string) => p.replace(/^\/gate/, ""),
      },
    },
  },

  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    target:
      process.env.TAURI_ENV_PLATFORM === "windows" ? "chrome105" : "safari13",
    minify: !process.env.TAURI_ENV_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
    rollupOptions: {
      // The phone companion page and the Mac client page, served by Arkadia's
      // own server (src-tauri remote).
      input: {
        main: path.resolve(__dirname, "index.html"),
        mobile: path.resolve(__dirname, "mobile.html"),
        client: path.resolve(__dirname, "client.html"),
      },
    },
  },
}));
