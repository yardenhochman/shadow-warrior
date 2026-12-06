// Loads the led crate's wasm build (what the engine and the lab's A side run) in node, so a proto effect can be compared with the game's own
// frames headless: `import { wasm } from './wasm_node.mjs'; const { CooldownRenderer, LedRenderer } = await wasm();`
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../js/led-wasm');
let mod = null;
export async function wasm() {
  if (mod) return mod;
  mod = await import(path.join(dir, 'shadow_warrior_led_wasm.js'));
  mod.initSync({ module: fs.readFileSync(path.join(dir, 'shadow_warrior_led_wasm_bg.wasm')) });
  return mod;
}
