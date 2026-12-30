import { errMsg } from "./err.js";
// XM2we（2020 有线/2.4G 代）UI 控制器
/* 与 4k 族完全隔离：本文件只认 Xm2weSession，不触碰 blob / 0xA1 命令表。
 * 协议依据：okms/xm2we-linux PROTOCOL.md（真机验证），存档于 re/upstream/。 */
import { $, $el, sleep, log, banner } from "./util.js";
import { t } from "./i18n.js";
import { applyLayout } from "./layout.js";
import { resetToInitial, watchDisconnect, watchPresence } from "./presence.js";
import type { LostReason } from "./presence.js";
import { Xm2weSession, WE_MOUSE_PID, WE_MOUSE_PID2, WE_WRITES_ENABLED, setWeWrites } from "./xm2we.js";
import { buildWeDiag } from "./diag.js";

const WE_POLL_OPTS = [125, 250, 500, 1000];

let sess: Xm2weSession | null = null;
let dev: any = null;          // HIDDevice；XM2we 会话期间才非空                 // 打开的 HIDDevice
let model = "XM2we", wired = true;
let reading = false;

/* 卡片可见性统一交给 layout.ts：XM2we 走 "we" 布局（只显示它那四张卡片），
   关闭时回到 "none"（全部收起）。这样两族的显示规则只有一个来源。 */
function setConn(on: boolean, text: string) {
  const p = $el("connState");
  p.className = "status-pill" + (on ? "" : " off");
  p.textContent = text;
}

/** 安全闸门：与 connect.ts 的 isSafeToOpen **保持同步**（两份是刻意的——
 *  互相 import 会成环；改这里必须同步改那边，反之亦然）。
 *  只拒绝鼠标指针集合；键盘集合仅在与已知厂商配置集合共存时放行（警告提示）：
 *  Chrome 155 起同一 USB 接口的顶层集合合并成一个设备，有线复合鼠标必然
 *  带键盘/消费集合，一刀切拒绝会让有线路径彻底不可用（2026-10-20 诊断）。
 *  纯键盘设备没有厂商集合，在 bNotVendor 就被拦住。 */
function isSafeToOpen(d: HIDDevice): { ok: boolean; why?: string; note?: string } {
  const cols = d.collections || [];
  if (!cols.length) return { ok: false, why: t("bNoCollections") };
  if (cols.some(c => c.usagePage === 0x0001 && c.usage === 0x0002))
    return { ok: false, why: t("bRefusePointer") };
  if (!cols.some(c => c.usagePage >= 0xFF00)) return { ok: false, why: t("bNotVendor") };
  if (cols.some(c => c.usagePage === 0x0001 && c.usage === 0x0006)) {
    const hasConfig = cols.some(c =>
      (c.usagePage === 0xFF01 && c.usage === 0x02) ||
      c.usagePage === 0xFF02 ||
      (c.usagePage === 0xFFA1 && c.usage === 0x00A5));
    if (!hasConfig) return { ok: false, why: t("bRefuseKeyboard") };
    return { ok: true, note: t("bKeyboardMerged") };
  }
  return { ok: true };
}

/** 保险丝：open() 后复验，判定为系统集合则立即 close()。
 *  与 main.ts 的 openGuarded 同理——防止将来任何 filter 改动导致误开鼠标指针接口。 */
async function openGuarded(d: any): Promise<boolean> {
  const guard = isSafeToOpen(d);
  if (!guard.ok) {
    log("✗ 拒绝打开：" + guard.why);
    banner("err", guard.why);
    return false;
  }
  if (guard.note) { log("⚠ " + guard.note); banner("warn", guard.note); }
  await d.open();
  const after = isSafeToOpen(d);
  if (!after.ok) {
    log("✗ 打开后发现是系统集合，立即关闭：" + after.why);
    try { await d.close(); } catch (_) {}
    banner("err", after.why);
    return false;
  }
  return true;
}

/** 原生确认框包装：Node 里没有 window.confirm，一律当作"未确认"。 */
function confirmBox(msg: string): boolean {
  const w: any = (globalThis as any).window;
  if (!w || typeof w.confirm !== "function") return false;
  return !!w.confirm(msg);
}

/** 实验写入的前置动作：显式确认 → 打开 → 强制先导出一份 EEPROM 备份。
 *  与 8k 族同一套口径（默认只读、点确认才放行、只管本次连接）。 */
function ensureWeArmed(): boolean {
  if (WE_WRITES_ENABLED) return true;
  if (!confirmBox(t("betaConfirm", model || "XM2we / OP1we"))) {
    banner("warn", t("weUnverified"));
    log("⋯ 用户取消了实验写入（保持只读）");
    return false;
  }
  setWeWrites(true);
  try { ($("btnWeExport") as any)?.click?.(); } catch (_) { /* 导出失败不阻断 */ }
  for (const id of ["btnWeApplyCpi", "btnWeApplyPerf"]) { const el = $<HTMLButtonElement>(id); if (el) el.disabled = false; }
  banner("warn", t("betaArmed"));
  log("⚠ 实验写入已开启（仅本次连接）：" + t("betaBackup"));
  return true;
}

/** 打开设备并进入 XM2we 模式。会关闭既有会话，避免两族混用同一 device。 */
export async function openXm2we(d: any) {
  await closeXm2we();
  dev = d;
  /* 有线判定必须覆盖两个鼠标 PID：0x1960 = XM2we、0x1962 = OP1we
     （2026-10-20 审计：原实现只认 0x1960，OP1we 有线会被标成 2.4G）。
     型号名也要按 PID 区分，否则 OP1we 有线会被误标成 XM2we，
     连带 EEPROM dump 标题与诊断包归属一起出错；0x1961 接收器为两者共用，
     用中性文案避免误认。 */
  wired = d.productId === WE_MOUSE_PID || d.productId === WE_MOUSE_PID2;
  const name = d.productId === WE_MOUSE_PID2 ? "OP1we"
             : d.productId === WE_MOUSE_PID ? "XM2we"
             : "XM2we / OP1we";
  model = `${name} (${wired ? "wired" : "2.4G dongle"})`;
  if (!(await openGuarded(d))) { dev = null; return; }
  sess = new Xm2weSession(d);
  /* 无线与否决定读块间隔（见 Xm2weSession.readConfig 的 35 ms）。 */
  sess.wireless = !wired;
  /* 拔线/断电时浏览器在该设备上触发 disconnect —— 走统一的复位路径 */
  watchDisconnect(d, reason => { void onWeLost(reason); });

  // 0x03/0x04 由接收器缓存，即使鼠标睡了也能答；先电量后链路（插线瞬间链路会短暂断开）
  const bat = await sess.readBattery();
  await sess.readLink();

  applyLayout("we");
  setConn(true, wired ? t("connectedWired") : t("connectedWireless"));
  log(`✓ opened ${d.productName} VID=0x${d.vendorId.toString(16)} PID=0x${d.productId.toString(16)} [${model}]`);
  log(`  usage pages: ` + (d.collections || []).map((c: any) => `pg0x${c.usagePage.toString(16)}/u0x${c.usage.toString(16)}`).join(","));
  if (bat) log(`⚡ battery ${bat.pct}%${bat.charging ? " (charging)" : ""}`);
  renderInfo();
  $el<HTMLButtonElement>("btnRefresh").disabled = false;
  await refreshWe();
  /* 只读警告必须常驻：这一族从未接过真机，界面不能假装它是"完全可用"的。 */
  if (!WE_WRITES_ENABLED) banner("warn", t("weUnverified"));
}

export async function closeXm2we() {
  setWeWrites(false);   // 实验写入许可不跨连接
  sess?.dispose();
  sess = null;
  if (dev) {
    try { if (dev.opened) await dev.close(); } catch (_) {}
    dev = null;
  }
  applyLayout("none");   // 断开后收起全部设备卡片
}

/** XM2we 侧的设备丢失：先拆掉会话（它持有 EEPROM 缓存与轮询定时器），
 *  再走统一的复位路径回到初始界面。 */
async function onWeLost(reason: LostReason) {
  await closeXm2we();
  resetToInitial(reason, model);
}

/* 清点用的「设备位」——4k / XM1 / 8k 那条在 connect.ts 里登记。
   只有一条会真正存在设备，另一条自然一直为空。 */
watchPresence("we", () => dev, reason => { void onWeLost(reason); });

/* 页面切走/关闭时释放接口——WebHID 独占不释放会造成系统侧设备异常。
 * 与 main.ts 的 releaseAllDevices() 是同一道保险，两处都注册不冲突。 */
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => { closeXm2we(); });
}

function renderInfo() {
  if (!sess) return;
  $el("weModel").textContent = model;
  $el("weConn").textContent = wired ? t("wiredMode") : t("wirelessMode");
  const b = sess.battery;
  $el("weBattery").textContent = b ? (b.charging ? t("charging", b.pct) : b.pct + "%") : "—";
  const l = sess.linkUp;
  $el("weLink").textContent = l === null ? t("weLinkUnknown") : l ? t("weLinkUp") : t("weLinkDown");
}

/* ---------- 渲染 ---------- */
function renderCpi() {
  const s = sess; if (!s) return;
  const tb = $el("weCpiRows"); tb.innerHTML = "";
  const table = s.cpiTable();
  const leds = s.ledColors();
  const act = s.activeLevel();          // 生效档（0 基）；null = 读不到
  if (!table.length) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td colspan="5" class="muted">${t("weNoDevice")}</td>`;
    tb.appendChild(tr);
  }
  for (const r of table) {
    const tr = document.createElement("tr");
    const led = leds.find(l => l.slot === r.slot);
    const swatch = led
      ? `<span style="display:inline-block;width:14px;height:14px;border-radius:3px;vertical-align:middle;border:1px solid #ccc;background:rgb(${led.rgb.join(",")})"></span>`
      : `<span class="muted">—</span>`;
    tr.innerHTML =
      `<td>${t("weSlot")} ${r.slot}${r.slot === (act === null ? 1 : act + 1) ? `<b>${t("weSlot1Tag")}</b>` : ""}</td>` +
      `<td><input type="number" id="weCx${r.slot}" min="50" max="19000" step="50" value="${r.x}" style="width:84px"></td>` +
      `<td><input type="number" id="weCy${r.slot}" min="50" max="19000" step="50" value="${r.y}" style="width:84px"></td>` +
      `<td>${swatch}</td>` +
      `<td class="muted">${r.ok ? "✓" : `<span style="color:var(--c-sem-err-fg)">${t("weBadRecord")}</span>`}</td>`;
    tb.appendChild(tr);
  }

  const pol = $el<HTMLSelectElement>("wePolling");
  pol.innerHTML = "";
  for (const hz of WE_POLL_OPTS) {
    const o = document.createElement("option");
    o.value = String(hz); o.textContent = hz + " Hz";
    pol.appendChild(o);
  }
  const cur = s.polling();
  /* 直接按 Hz 回填即可：cur 不在 <option> 里时浏览器会自行置空。
     曾误写成 `POLLING_BY_MASK[0] !== undefined` —— 该表没有键 0，守卫恒假，
     下拉于是恒空（issue #1 真机复现：packet 明明解出 1000 Hz，界面仍是空）。 */
  pol.value = cur !== null ? String(cur) : "";
  if (cur === null) { const o = document.createElement("option"); o.value = ""; o.textContent = "—"; pol.prepend(o); }

  const db = $el<HTMLInputElement>("weDebounce");
  const d = s.debounce();
  if (document.activeElement !== db) db.value = d === null ? "" : String(d);

  /* LOD 只有两档（官方工具亦如此），标签用 "1 mm"/"2 mm" 语言中立，无需新增词条。
     若读到的值不在 1/2 之内，补一个原始值选项，避免界面假装只有两档。 */
  const lodEl = $el<HTMLSelectElement>("weLod");
  lodEl.innerHTML = "";
  for (const mm of [1, 2]) {
    const o = document.createElement("option");
    o.value = String(mm); o.textContent = `${mm} mm`;
    lodEl.appendChild(o);
  }
  const lod = s.lod();
  if (lod !== null && lod !== 1 && lod !== 2) {
    const o = document.createElement("option");
    o.value = String(lod); o.textContent = `0x${lod.toString(16)}`;
    lodEl.prepend(o);
  }
  lodEl.value = lod === null ? "" : String(lod);

  /* 休眠：只读。厂商工具显示 raw × 10，但单位未确认，故不提供编辑入口 ——
     写一个单位不明的字段等于赌博，而这个字段对用户也没有紧迫价值。 */
  const sl = s.sleepRaw();
  $el<HTMLInputElement>("weSleep").value = sl === null ? "—" : `0x${sl.toString(16).padStart(2, "0")} (${sl})`;
}

function renderKeys() {
  const s = sess; if (!s) return;
  const tb = $el("weBtnRows"); tb.innerHTML = "";
  for (const r of s.keyTable()) {
    const tr = document.createElement("tr");
    const [typ, code, param] = r.raw;
    tr.innerHTML =
      `<td>${t("weSlot")} ${r.slot}</td>` +
      `<td>${r.label}</td>` +
      `<td class="muted">0x${typ.toString(16).padStart(2, "0")} / 0x${code.toString(16).padStart(2, "0")} / 0x${param.toString(16).padStart(2, "0")}</td>` +
      `<td class="muted">${r.ok ? "✓" : `<span style="color:var(--c-sem-err-fg)">${t("weBadRecord")}</span>`}</td>`;
    tb.appendChild(tr);
  }
}

/* ---------- 读 / 写 ---------- */
export async function refreshWe() {
  if (!sess) return;
  if (reading) return;
  reading = true;
  $el<HTMLButtonElement>("btnRefresh").disabled = true;
  try {
    log(`→ EEPROM read (0x${(0xB4 + 1).toString(16)} bytes, ~${Math.ceil(0xB5 / 10)} frames)`);
    await sess.readConfig((done, total) => {
      const b = $el("banner");
      if (done < total) { b.className = "banner warn"; b.textContent = t("weReadProgress", done, total); }
    });
    await sess.readBattery();
    await sess.readLink();
    renderInfo(); renderCpi(); renderKeys();
    banner("ok", t("weReadOk"));
    log(`✓ EEPROM read OK — polling=${sess.polling() ?? "?"} debounce=${sess.debounce() ?? "?"} cpi=${sess.cpiTable().map(c => c.x).join("/")}`);
    for (const r of sess.cpiTable()) if (!r.ok) log(`⚠ CPI slot ${r.slot} checksum mismatch`);
    for (const r of sess.keyTable()) if (!r.ok) log(`⚠ key slot ${r.slot} checksum mismatch`);
  } catch (e) {
    const asleep = /asleep|timed out|超时/i.test(errMsg(e));
    banner("err", (asleep ? t("weWakeHint") + " " : "") + errMsg(e));
    log("✗ " + errMsg(e));
  } finally {
    reading = false;
    $el<HTMLButtonElement>("btnRefresh").disabled = false;
  }
}

/** 应用 CPI + LED 颜色（每槽一条 4 字节记录，逐条回读验证） */
async function applyCpi() {
  if (!sess) return banner("err", t("weNoDevice"));
  if (!ensureWeArmed()) return;
  try {
    const slots = sess.cpiTable();
    if (!slots.length) throw new Error(t("weNoDevice"));
    const leds = sess.ledColors();
    let n = 0;
    for (const r of slots) {
      const ix = $<HTMLInputElement>("weCx" + r.slot), iy = $<HTMLInputElement>("weCy" + r.slot);
      const x = parseInt(ix?.value ?? "", 10), y = parseInt(iy?.value ?? "", 10);
      if (!isFinite(x) || !isFinite(y)) continue;
      if (x !== r.x || y !== r.y) { await sess.writeCpiSlot(r.slot, x, y); log(`✓ CPI slot ${r.slot} → ${x}x${y}`); n++; await sleep(120); }
      else {
        // LED 颜色在页面上只展示不编辑，这里保持原样不动
        void leds;
      }
    }
    log(n ? `✓ ${n} CPI record(s) written` : "✓ CPI unchanged");
    banner("ok", t("weApplyOk"));
    await refreshWe();
  } catch (e) { banner("err", errMsg(e)); log("✗ " + errMsg(e)); }
}

/** 应用回报率 + 去抖（成对标量：值 + 0x55 补码） */
async function applyPerf() {
  if (!sess) return banner("err", t("weNoDevice"));
  if (!ensureWeArmed()) return;
  try {
    /* ★ 只写真正变了的字段。nqble 实测反馈：只想改 LOD，日志里却连着重写了
       回报率与去抖（值未变，故无害）。每多写一个字节就多一次改坏的机会。
       旧实现里只有 LOD 有「值相同就跳过」的守卫；回报率无条件写，
       去抖靠「输入框是否有焦点」判断 —— 那个判据在改同一张卡里别的控件时恒为真，
       等于没生效。三个字段现在用同一条规则：与刚读到的值相同就不写。 */
    let wrote = 0;
    const hz = parseInt($el<HTMLSelectElement>("wePolling").value, 10);
    const curHz = sess.polling();
    if (isFinite(hz) && hz > 0 && hz !== curHz) {
      await sess.writePolling(hz);
      log(`✓ polling rate → ${hz} Hz (mask 0x${(1000 / hz).toString(16)})`);
      wrote++;
    }
    const dbEl = $el<HTMLInputElement>("weDebounce");
    const db = parseInt(dbEl.value, 10);
    const curDb = sess.debounce();
    if (isFinite(db) && db >= 0 && db !== curDb) {
      await sess.writeDebounce(db);
      log(`✓ debounce → ${db} ms`);
      wrote++;
    }
    const lodEl = $el<HTMLSelectElement>("weLod");
    const wantLod = parseInt(lodEl.value, 10);
    if ((wantLod === 1 || wantLod === 2) && wantLod !== sess.lod()) {
      await sess.writeLod(wantLod);
      log(`✓ LOD → ${wantLod} mm`);
      wrote++;
    }
    if (wrote === 0) log("⋯ 没有字段发生变化，未发送任何写入");
    banner("ok", t("weApplyOk"));
    await refreshWe();
  } catch (e) { banner("err", errMsg(e)); log("✗ " + errMsg(e)); }
}

/* ---------- 事件绑定（启动时调用一次） ---------- */
export function bindXm2weUI(download: (data: any, name: string, type?: string) => void) {
  $el("btnWeApplyCpi").onclick = () => applyCpi();
  $el("btnWeApplyPerf").onclick = () => applyPerf();
  /* ★ 按钮保持可点：点下去会先弹确认（ensureWeArmed），确认才真的写。
     置灰反而堵死了远程志愿者参与验证的唯一入口；协议层 writeRecord 的闸门仍在。 */
  $el("btnWeExport").onclick = () => {
    if (!sess?.mem.size) return banner("err", t("weNoDevice"));
    const head = `# XM2we EEPROM dump — ${model} — ${new Date().toISOString()}\n` +
                 `# 0x55-complement records; a valid checksum proves record boundaries only.\n`;
    download(head + sess.dumpHex(), `xm2we-eeprom-${Date.now()}.txt`, "text/plain");
  };
  $el("btnWeExportJson").onclick = () => {
    if (!sess?.mem.size) return banner("err", t("weNoDevice"));
    download(JSON.stringify(sess.toJSON(), null, 2), `xm2we-config-${Date.now()}.json`, "application/json");
  };
  $el("btnWeDiag").onclick = () => {
    if (!sess) return banner("err", t("weNoDevice"));
    try {
      download(JSON.stringify(buildWeDiag(sess, model), null, 2), `xm2we-diag-${Date.now()}.json`, "application/json");
      banner("ok", t("diagSaved"));
      log("✓ 测试数据包已导出（含 EEPROM 转储、解码表与通讯日志）");
    } catch (e) { banner("err", errMsg(e)); }
  };
  $el("btnWeLog").onclick = () => {
    const l = $el("log");
    $el("cardWeTools").appendChild(l);
    l.style.display = l.style.display === "block" ? "none" : "block";
  };
  document.addEventListener("langchange", () => { renderInfo(); renderCpi(); renderKeys(); });
}

export function isXm2weOpen() { return !!sess; }
