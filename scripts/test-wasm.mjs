import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const wasmPath = fileURLToPath(new URL("../public/prpl3_core.wasm", import.meta.url));
const { instance } = await WebAssembly.instantiate(await readFile(wasmPath));
const clampLoopPoint = instance.exports.prpl3_clamp_loop_point;
const loopTarget = instance.exports.prpl3_loop_target;
const creditedMilliseconds = instance.exports.prpl3_credited_milliseconds;
const crossfadeOutGain = instance.exports.prpl3_crossfade_out_gain;
const crossfadeInGain = instance.exports.prpl3_crossfade_in_gain;

assert.equal(typeof clampLoopPoint, "function");
assert.equal(typeof loopTarget, "function");
assert.equal(typeof creditedMilliseconds, "function");
assert.equal(typeof crossfadeOutGain, "function");
assert.equal(typeof crossfadeInGain, "function");
assert.equal(clampLoopPoint(-2, 30), 0);
assert.equal(clampLoopPoint(35, 30), 30);
assert.equal(loopTarget(8, 2, 8, 1), 2);
assert.equal(loopTarget(7.9, 2, 8, 1), -1);
assert.equal(loopTarget(8, 2, 8, 0), -1);
assert.equal(creditedMilliseconds(1, 2, 900), 900);
assert.equal(creditedMilliseconds(2, 1, 1000), 0);
assert.equal(crossfadeOutGain(0), 1);
assert.equal(crossfadeInGain(0), 0);
assert.ok(Math.abs(crossfadeOutGain(0.5) - Math.SQRT1_2) < 1e-12);
assert.ok(Math.abs(crossfadeInGain(0.5) - Math.SQRT1_2) < 1e-12);
assert.equal(crossfadeOutGain(2), 0);
assert.equal(crossfadeInGain(-1), 0);

console.log("Rust WASM core checks passed.");
