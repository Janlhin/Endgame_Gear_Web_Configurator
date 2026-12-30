// 四个布尔开关下拉（slamclick / jitter / maxFps / multiclick）的「关」必须写 false。
//
// 背景：模板里这四个下拉的 option value 是字符串 "0" / "1"，而 onchange 原先用
// `!!(e.target as HTMLSelectElement).value` —— !!"0" === true，于是用户选「关」
// 反而把 S.stage.* 置 true，并把对应的 flags 位写进设备（4k 的 0x15 / 8k 的 0x11）。
// 回归钉死：赋 "0" → 字段 false 且 flags 位为 0；赋 "1" → 字段 true 且 flags 位为 1。
import "../_domstub.js";
import { el } from "../_domstub.js";
import { render } from "../../src/render.js";
import { S } from "../../src/state.js";
import { buildPowerPayload, cpiClamp, cpiInputBounds } from "../../src/blob.js";
import { MOUSE_PIDS } from "../../src/protocol.js";

let pass = 0, fail = 0;
const ok = (cond: boolean, name: string, extra = "") => {
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name + (extra ? "  → " + extra : "")); }
};

/* 造出与模板一致的四个下拉："0"/"1" 两个 option，模拟真实 <select> 的 value 校验。 */
function boolSelect(id: string) {
  const s = el(id);
  s.tagName = "SELECT";
  s.options = [];
  for (const v of ["0", "1"]) {
    const o = el(id + "_opt_" + v);
    o.tagName = "OPTION";
    o.value = v;
    s.options.push(o);
  }
  return s;
}

const SWITCHES = [
  { id: "slamclick", key: "slamclick", bit: 0x01, gen: 2 },
  /* jitter 仅 gen1 写进 0x15 的 flags（buildPowerPayload 里按 S.gen===1 判定），
     故验 flags 位时切到 gen1；另在 gen2 下单独确认下拉本身也能关掉。 */
  { id: "jitter", key: "jitter", bit: 0x10, gen: 1 },
  { id: "maxFps", key: "maxFps", bit: 0x40, gen: 2 },
  { id: "multiclick", key: "multiclick", bit: 0x20, gen: 2 },
] as const;

const saved = { gen: S.gen, blob: S.blob, stage: S.stage };
S.gen = 2;
S.blob = new Uint8Array(1024);
S.stage = {
  ...S.stage,
  buttons: Array.from({ length: 8 }, (_, i) => ({ type: 1, code: i + 1, key: 1, filter: 8 })),
} as any;

console.log("[1] 四个布尔下拉：选「关」= false 且 flags 位为 0，选「开」= true 且 flags 位为 1");
for (const sw of SWITCHES) {
  S.gen = sw.gen;
  render();
  const sel = boolSelect(sw.id);
  for (const [value, want, wantBit] of [["0", false, 0], ["1", true, sw.bit]] as const) {
    sel.value = value;
    sel.onchange({ target: sel } as any);
    ok((S.stage as any)[sw.key] === want,
      `${sw.id} 选 "${value}" → S.stage.${sw.key} === ${want}`,
      String((S.stage as any)[sw.key]));
    const bit = buildPowerPayload()[2] & sw.bit;
    ok(bit === wantBit,
      `${sw.id} 选 "${value}" → buildPowerPayload()[2] & 0x${sw.bit.toString(16).padStart(2, "0")} === ${wantBit}`,
      String(bit));
  }
}

console.log("\n[2] jitter 在 gen2 下选「关」也要置 false（即使 0x15 不带该位）");
{
  S.gen = 2;
  render();
  const sel = boolSelect("jitter");
  sel.value = "0";
  sel.onchange({ target: sel } as any);
  ok(S.stage.jitter === false, "gen2 下 jitter 选 \"0\" → false", String(S.stage.jitter));
}

console.log("\n[3] 8k 的 gen 按 PID 派生（0x1980 / 0x1978 = gen2 → CPI 10–30000/步进 10）");
{
  ok(MOUSE_PIDS[0x1978]?.[1] === 2 && MOUSE_PIDS[0x1980]?.[1] === 2,
    "8k v2 的 MOUSE_PIDS 代数为 2");
  ok(MOUSE_PIDS[0x1966]?.[1] === 1 && MOUSE_PIDS[0x1964]?.[1] === 1 && MOUSE_PIDS[0x1976]?.[1] === 1,
    "8k v1 / PF 的 MOUSE_PIDS 代数为 1");
  const g = MOUSE_PIDS[0x1978]?.[1] ?? null;
  const bd = cpiInputBounds(g);
  ok(bd.min === 10 && bd.max === 30000 && bd.step === 10,
    "按 0x1978 派生的 gen 计算 CPI 输入框边界 = 10–30000/10",
    JSON.stringify(bd));
  ok(cpiClamp(1234, g) === 1230 && cpiClamp(10, g) === 10,
    "按 0x1978 派生的 gen 归一化 CPI（1234→1230、10→10）");
}

S.gen = saved.gen; S.blob = saved.blob; S.stage = saved.stage;

console.log("\n结果：%d 通过 / %d 失败", pass, fail);
if (fail) process.exit(1);
