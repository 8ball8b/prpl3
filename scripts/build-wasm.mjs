import { copyFile, mkdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const cargo = spawnSync(
  "cargo",
  ["build", "--manifest-path", "rust-core/Cargo.toml", "--target", "wasm32-unknown-unknown", "--release"],
  { cwd: projectRoot, stdio: "inherit" },
);

if (cargo.error) throw cargo.error;
if (cargo.status !== 0) process.exit(cargo.status ?? 1);

const outputDirectory = fileURLToPath(new URL("../public/", import.meta.url));
await mkdir(outputDirectory, { recursive: true });
await copyFile(
  fileURLToPath(new URL("../rust-core/target/wasm32-unknown-unknown/release/prpl3_core.wasm", import.meta.url)),
  fileURLToPath(new URL("../public/prpl3_core.wasm", import.meta.url)),
);
