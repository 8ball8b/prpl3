import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  resolve: {
    alias: [
      {
        find: "react-native-fs",
        replacement: fileURLToPath(new URL("./src/emptyFs.ts", import.meta.url)),
      },
    ],
  },
});
