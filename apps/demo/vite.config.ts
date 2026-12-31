import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  resolve: {
    alias: {
      // 开发/构建 demo 时直接使用引擎源码：全新克隆无需先 build 引擎，修改 shader/参数可热更新。
      "@dredge3d/engine": fileURLToPath(new URL("../../packages/engine/src/index.ts", import.meta.url)),
    },
  },
  server: { host: "127.0.0.1", port: 5191, strictPort: true },
  preview: { host: "127.0.0.1", port: 5192, strictPort: true },
  build: { target: "es2022", chunkSizeWarningLimit: 6000 },
});
