/*
 * Firmware flasher for first-gen DrunkDeer boards (EXPERIMENTAL).
 *
 * Protocol reverse-engineered from DrunkDeer's Windows updater (DrunkdeerUpdater V2.3.4, UsbHid_v1.2.7.dll).
 * Nothing from that package is bundled here: the user picks the updater folder and the firmware (.enc)
 * and a small bootloader helper are read from it locally.
 *
 *  enter boot  app interface, report <appdev_report_id>, payload A5 <appdev_type> 00… → re-enumerates as 352d:1101
 *  frames      8-byte header + payload, sent as zero-padded 64-byte reports without a report id:
 *              [0] cmd  [1] seq  [2..3] (fileSize-32)/4 LE  [4..5] payload length LE  [6] 1  [7] app_start
 *  "getv"      cmd 0, payload "getv" → reply: [0]=0x30, [4..5]=len, [16..17] chip BE, [20..21] boot version BE
 *  START  '1'  payload: size LE32, version LE32 (from the file name), first 32 bytes of the .enc,
 *              + helper block for the chip: LE32 length, block, LE32 XOR of the block
 *  DATA   '2'  the rest of the .enc in 512-byte blocks, seq counting up
 *  END    '3'  payload: XOR of all DATA dwords, day, month, year LE16, second, minute, hour LE16
 *  ack         reply[0] == cmd and reply[8] == '4' (ASCII set) or 4 (binary set)
 * The .enc stays encrypted; the bootloader decrypts it. Its file name ends in the XOR of all its dwords.
 */
(function () {
  'use strict';

  const BOOT_VID = 0x352d, BOOT_PID = 0x1101;
  // Bootloader helper blocks inside UsbHid_v1.2.7.dll (file offset, length, SHA-256), picked by chip id.
  const HELPERS = [
    { minChip: 0x122, off: 0x1a9850, len: 0x19c, sha: '991bf37fd6e5f731c516ea4d4ef02b5ee14e25e51cc5898fa2e449fc5e990985' },
    { minChip: 0x105, off: 0x1a99f0, len: 0x1b8, sha: 'fbf8d711262615c1fcfa7abad885e124032be8990da9af01f6e31a20da762ae8' },
  ];
  const DLL_NAME = 'usbhid_v1.2.7.dll';

  // Whitelist. Only these downloads are used, and a firmware image counts as verified only if its
  // SHA-256 is listed here (the checksum in the file name catches damage, not tampering).
  // To add an updater: download it, flash it with the official tool, then add its hashes.
  const UPDATERS = [
    { name: 'DrunkdeerUpdaterV2.3.4.zip', size: 7846006, sha: '5497357ae9238cf40a1af77097d7220361ee67ba90fc048c1f2ba7d33bd05718' },
  ];
  const SOURCES = [
    (n) => `https://raw.githubusercontent.com/deerios/DrunkDeerFirmware/main/${encodeURIComponent(n)}`,
    (n) => `https://cdn.jsdelivr.net/gh/deerios/DrunkDeerFirmware@main/${encodeURIComponent(n)}`,
  ];
  const FIRMWARE = { // sha256 of .enc → updater folder (from DrunkdeerUpdater V2.3.4)
    ac9bb3f6091ccf956d661911167ffd59006935dcd5a2c32512bb6ea6ededb7f0: 'A75_ANSI_WIN',
    '08caace9d022c07d6c5f300f29db0d73234c5069a20fef5b67d760b171b76cad': 'A75_ANSI_MAC',
    d461cd11626b428631c41021704b91850e496bc25f77e6d94b719fb62cf92e71: 'A75_ISO_WIN/MAC',
    b8fa3c58b0ad2de1dc5bfc6987c8e0cb687981df05705f69be617dabdca4bb5d: 'A75_Pro_ANSI_WIN/MAC',
    '4f3fedfa3f20a71a125c736fb61f25edea743f9523113b6ceb19109a6c7a40e9': 'G60_ANSI',
    de399d16222bef4fbc3ee87e0989c8934a8610bd06b893a1856c889751233a3f: 'G60_ISO',
    e1fe6193930046513faca8b8ed8047e0ee171448015cb0391ddf8c6d14589676: 'G65_ANSI',
    efe4583609148c55dc1a40d1d9d90a9393760577c4cb9a040d481c51b4eb7f6e: 'G65_ISO',
    '8094722c00ec7dce299e760f3b44310f3ea28a4cc837a20747363cbc5d637de5': 'G75_ANSI',
    '88d4de75ae7a17a5cf75b1b729130c86e77374532fbc77c0b7fb1da9f3b55cba': 'G75_JP',
  };

  // ------------------------------------------------------------------ zip (stored / deflate only)
  async function inflateRaw(u8) {
    const ds = new DecompressionStream('deflate-raw');
    const out = new Response(new Blob([u8]).stream().pipeThrough(ds));
    return new Uint8Array(await out.arrayBuffer());
  }
  function readZip(buf) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let eocd = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('The download is not a zip archive.');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const entries = [];
    for (let k = 0; k < count; k++) {
      if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('Damaged zip directory.');
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), size = dv.getUint32(p + 24, true);
      const nl = dv.getUint16(p + 28, true), xl = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true), off = dv.getUint32(p + 42, true);
      const path = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nl));
      p += 46 + nl + xl + cl;
      if (path.endsWith('/')) continue;
      let cache = null;
      const data = async () => {
        if (cache) return cache;
        const start = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
        const raw = buf.subarray(start, start + csize);
        cache = method === 0 ? raw.slice() : method === 8 ? await inflateRaw(raw) : null;
        if (!cache || cache.length !== size) throw new Error(`Cannot unpack ${path}.`);
        return cache;
      };
      entries.push({ path, arrayBuffer: async () => (await data()).slice().buffer, text: async () => new TextDecoder().decode(await data()) });
    }
    return entries;
  }

  // Downloads the newest whitelisted updater and returns its files. onProgress(0..1).
  async function download(onProgress) {
    const up = UPDATERS[UPDATERS.length - 1];
    let lastErr;
    for (const src of SOURCES) {
      try {
        const r = await fetch(src(up.name), { cache: 'no-cache' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const reader = r.body.getReader(), parts = [];
        let got = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(value); got += value.length;
          if (onProgress) onProgress(Math.min(1, got / up.size));
          if (got > up.size) throw new Error('The download is larger than expected.');
        }
        const buf = new Uint8Array(got);
        let o = 0;
        for (const part of parts) { buf.set(part, o); o += part.length; }
        if ((await sha256(buf)) !== up.sha) throw new Error('The downloaded file does not match the verified copy.');
        return { name: up.name, files: readZip(buf) };
      } catch (err) { lastErr = err; }
    }
    const why = lastErr instanceof TypeError ? 'the browser blocked the request (network, ad blocker or site security policy)' : (lastErr && lastErr.message) || String(lastErr);
    throw new Error(`Could not download ${up.name}: ${why}. You can download it by hand and use "Folder…".`);
  }
  // Files picked with <input webkitdirectory> in the same shape as zip entries.
  const fromFolder = (fileList) => Array.from(fileList, (f) => ({ path: f.webkitRelativePath || f.name, arrayBuffer: () => f.arrayBuffer(), text: () => f.text() }));

  const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join(' ');
  const h4 = (n) => '0x' + n.toString(16).padStart(4, '0');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const xorDwords = (u8, from = 0, to = u8.length) => {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let x = 0;
    for (let i = from; i + 3 < to; i += 4) x ^= dv.getUint32(i, true);
    return x >>> 0;
  };
  async function sha256(u8) {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', u8));
    return hex(d).replace(/ /g, '');
  }
  function parseIni(text) {
    const out = {};
    let sec = '';
    for (let line of text.split(/\r?\n/)) {
      line = line.replace(/;.*$/, '').trim();
      const m = line.match(/^\[(.+)\]$/);
      if (m) { sec = m[1].trim(); out[sec] = out[sec] || {}; continue; }
      const kv = line.match(/^([^=]+)=(.*)$/);
      if (kv && sec) out[sec][kv[1].trim().toLowerCase()] = kv[2].trim();
    }
    return out;
  }
  const num = (s) => { s = String(s || '').trim(); return /^0x/i.test(s) ? parseInt(s, 16) : parseInt(s, 10); };
  const norm = (p) => p.toLowerCase().replace(/\\/g, '/').replace(/-/g, '_');

  // ------------------------------------------------------------------ dialog + log
  let dlg, logEl, barEl, btnMain, btnClose, btnCopy, lines = [], onMain = null, busy = false;

  function log(msg, kind = '') {
    const t = new Date().toTimeString().slice(0, 8);
    lines.push(`[${t}] ${msg}`);
    const div = document.createElement('div');
    div.className = 'bp-line ' + kind;
    div.textContent = `[${t}] ${msg}`;
    logEl.append(div);
    logEl.scrollTop = logEl.scrollHeight;
  }
  function progress(p) {
    barEl.hidden = p == null;
    if (p != null) barEl.firstElementChild.style.width = Math.round(p * 100) + '%';
  }
  function setMain(label, fn) {
    btnMain.hidden = !label;
    btnMain.textContent = label || '';
    btnMain.disabled = false;
    onMain = fn;
  }
  function setBusy(b) {
    busy = b;
    btnClose.disabled = b;
    if (b) window.addEventListener('beforeunload', blockUnload); else window.removeEventListener('beforeunload', blockUnload);
  }
  function blockUnload(e) { e.preventDefault(); e.returnValue = ''; }

  function build() {
    dlg = document.createElement('dialog');
    dlg.className = 'modal bootprobe';
    dlg.innerHTML = `
      <h3 class="bp-title">Firmware</h3>
      <div class="modal-body">
        <p class="bp-text"></p>
        <div class="bp-bar" hidden><i></i></div>
        <div class="bp-log" aria-live="polite"></div>
        <p class="bp-note"></p>
      </div>
      <div class="toolbar end">
        <button class="btn" type="button" data-bp="copy">Copy log</button>
        <button class="btn" type="button" data-bp="close">Close</button>
        <button class="btn primary" type="button" data-bp="main"></button>
      </div>`;
    document.body.append(dlg);
    logEl = dlg.querySelector('.bp-log');
    barEl = dlg.querySelector('.bp-bar');
    btnMain = dlg.querySelector('[data-bp=main]');
    btnClose = dlg.querySelector('[data-bp=close]');
    btnCopy = dlg.querySelector('[data-bp=copy]');
    dlg.addEventListener('cancel', (e) => e.preventDefault()); // Esc must not hide a running flash
    dlg.addEventListener('click', (e) => {
      const b = e.target.closest('[data-bp]');
      if (!b) return;
      if (b.dataset.bp === 'close' && !busy) { dlg.close(); dropPending(); }
      if (b.dataset.bp.startsWith('rc-') && !busy) recoverClick(b.dataset.bp, b);
      if (b.dataset.bp === 'main' && onMain) { btnMain.disabled = true; onMain(); }
      if (b.dataset.bp === 'copy') {
        navigator.clipboard.writeText(lines.join('\n')).then(
          () => { btnCopy.textContent = 'Copied'; setTimeout(() => { btnCopy.textContent = 'Copy log'; }, 1500); },
          () => log('Clipboard is not available, select the log text by hand.', 'err'));
      }
    });
  }
  function openDialog(title, text, note) {
    if (!dlg) build();
    lines = [];
    logEl.textContent = '';
    dlg.querySelector('.bp-title').textContent = title;
    dlg.querySelector('.bp-text').innerHTML = text;
    dlg.querySelector('.bp-note').textContent = note;
    progress(null);
    setMain(null);
    setBusy(false);
    if (!dlg.open) dlg.showModal();
  }

  // ------------------------------------------------------------------ bootloader link
  class Boot {
    constructor(dev) { this.dev = dev; this.queue = []; this.waiter = null; this.on = (e) => this.push(e); }
    async open() {
      if (!this.dev.opened) await this.dev.open();
      this.dev.addEventListener('inputreport', this.on);
    }
    async close() {
      this.dev.removeEventListener('inputreport', this.on);
      try { if (this.dev.opened) await this.dev.close(); } catch { /* ignore */ }
    }
    push(e) {
      const d = new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength).slice();
      if (this.waiter) { const w = this.waiter; this.waiter = null; w(d); } else this.queue.push(d);
    }
    next(timeout) {
      if (this.queue.length) return Promise.resolve(this.queue.shift());
      return new Promise((resolve) => {
        const t = setTimeout(() => { this.waiter = null; resolve(null); }, timeout);
        this.waiter = (d) => { clearTimeout(t); resolve(d); };
      });
    }
    // Sends a frame in 64-byte pieces and returns the reply (null on timeout).
    async exchange(frame, timeout, quiet) {
      this.queue.length = 0;
      if (!quiet) log(`→ ${hex(frame.subarray(0, Math.min(frame.length, 16)))}${frame.length > 16 ? ' …' : ''} (${frame.length} B)`);
      for (let o = 0; o < frame.length; o += 64) {
        const out = new Uint8Array(64);
        out.set(frame.subarray(o, o + 64));
        await this.dev.sendReport(0, out);
      }
      return this.next(timeout);
    }
  }

  function getvFrame(b0) { return Uint8Array.from([b0, 0, 0, 0, 0x04, 0, 0, 0, 0x67, 0x65, 0x74, 0x76]); }

  function parseGetv(d) {
    const txt = (a, b) => String.fromCharCode(...d.slice(a, b)).replace(/[^\x20-\x7e]/g, '');
    const len = d[4] | (d[5] << 8);
    const info = {
      ok: d.length >= 22 && (d[0] | 0x30) === 0x30 && (len === 0x10 || len === 0x20),
      chip: (d[16] << 8) | d[17],
      boot: (d[20] << 8) | d[21],
      uid: len >= 0x20 ? txt(24, 40) : '',
    };
    // As in the updater: ASCII commands when the reply starts with 0x30 and (chip & 0xfff) > 0x107.
    info.ascii = d[0] === 0x30 && (info.chip & 0xfff) > 0x107;
    log(`← ${hex(d.subarray(0, 40))}`, 'ok');
    log(`Header ${info.ok ? 'OK' : 'UNEXPECTED'}, text "${txt(8, 16)}"`, info.ok ? 'ok' : 'err');
    log(`Chip ${h4(info.chip)}, bootloader ${h4(info.boot)}, commands ${info.ascii ? 'ASCII' : 'binary'}${info.uid ? ', UID ' + info.uid : ''}`, 'ok');
    return info;
  }

  async function chooseBoot() {
    const got = await navigator.hid.requestDevice({ filters: [{ vendorId: BOOT_VID, productId: BOOT_PID }] });
    const dev = got[0];
    if (!dev) return null;
    log(`Device ${h4(dev.vendorId)}:${h4(dev.productId)}`);
    for (const c of dev.collections) log(`Collection usagePage=${h4(c.usagePage)} usage=${h4(c.usage)}`);
    const b = new Boot(dev);
    await b.open();
    return b;
  }

  async function getv(b) {
    for (const b0 of [0x00, 0x30]) {
      const r = await b.exchange(getvFrame(b0), 1500);
      if (r) return parseGetv(r);
      log('No reply within 1.5 s.', 'err');
    }
    return null;
  }

  async function enterBoot(device, reportId, appType) {
    const pkt = new Uint8Array(63);
    pkt[0] = 0xa5; pkt[1] = appType;
    await device.sendReport(reportId, pkt);
    log(`→ report ${reportId}: a5 ${appType.toString(16).padStart(2, '0')} 00… (enter bootloader)`, 'ok');
  }

  // ------------------------------------------------------------------ prepare (all checks, no device access)
  // files: [{ path, text(), arrayBuffer() }] from fromFolder() or download(); the updater root is where config/config.ini is.
  async function readUpdater(files) {
    const cfgEntry = files.find((f) => /(^|\/)config\/config\.ini$/i.test(f.path));
    const root = cfgEntry ? cfgEntry.path.slice(0, cfgEntry.path.length - 'config/config.ini'.length) : '';
    const byPath = new Map();
    for (const f of files) if (f.path.startsWith(root)) byPath.set(norm(f.path.slice(root.length)), f);
    const get = (p) => byPath.get(norm(p));
    const cfgFile = get('config/config.ini');
    if (!cfgFile) throw new Error('config/config.ini not found. Choose the DrunkdeerUpdater folder itself.');
    const cfg = parseIni(await cfgFile.text());
    const devices = [];
    for (const [sec, v] of Object.entries(cfg)) {
      if (!/^DEVICE\d+$/i.test(sec) || !v.identity || !v.vidandpid || !v.folder) continue;
      devices.push({
        ...v,
        idHex: v.identity.split(',').map((x) => num(x).toString(16).padStart(2, '0')).join(''),
        vidpid: v.vidandpid.split(',').map((x) => num(x).toString(16).padStart(4, '0')).join(','),
      });
    }
    return { byPath, get, devices };
  }

  // Models a bricked board can be recovered with: same protocol and the folder really exists.
  function recoverableModels(up) {
    const seen = new Set();
    return up.devices.filter((d) => {
      const k = norm(d.folder);
      if (d.updatetype || seen.has(k) || !up.get(`${d.folder}/update_config.ini`)) return false;
      seen.add(k);
      return true;
    });
  }

  // kb: { identity:[a,b,c], vid, pid } of a working keyboard.
  async function prepare(files, kb) {
    const up = await readUpdater(files);
    if (!kb.identity) throw new Error('The keyboard did not report its identity. Reconnect it and try again.');
    const idHex = kb.identity.map((v) => v.toString(16).padStart(2, '0')).join('');
    const vidpid = `${kb.vid.toString(16).padStart(4, '0')},${kb.pid.toString(16).padStart(4, '0')}`;
    const dev = up.devices.find((d) => d.idHex === idHex && d.vidpid === vidpid);
    if (!dev) throw new Error(`This updater has no firmware for identity ${idHex} on ${vidpid}.`);
    return buildPlan(up, dev);
  }

  async function buildPlan({ byPath, get }, dev) {
    if (dev.updatetype) throw new Error('This model uses a different update method (not supported here).');
    const folder = dev.folder;
    const upCfgFile = get(`${folder}/update_config.ini`);
    if (!upCfgFile) throw new Error(`Folder "${folder}" is missing from the updater.`);
    const up = parseIni(await upCfgFile.text());
    const g = (sec, key) => (up[sec] || {})[key];
    if (String(g('PRODUCT', 'program_type') || 'USB').toUpperCase() !== 'USB') throw new Error('Only program_type=USB is supported.');
    const fileName = g('BIN_FILE', 'upgrade_file') || '';
    const m = fileName.match(/^.*_([0-9a-f]{8})\.enc$/i);
    if (!m) throw new Error(`Unexpected firmware file name "${fileName}".`);
    const encFile = get(`${folder}/${fileName}`);
    if (!encFile) throw new Error(`Firmware file "${fileName}" not found.`);
    const enc = new Uint8Array(await encFile.arrayBuffer());
    if (enc.length < 64 || enc.length % 4 || (enc.length - 32) / 4 > 0xffff) throw new Error(`Firmware size ${enc.length} B is not valid.`);
    const want = parseInt(m[1], 16) >>> 0, got = xorDwords(enc);
    if (got !== want) throw new Error(`Firmware checksum mismatch (${got.toString(16)} ≠ ${m[1]}). The file is damaged.`);
    // Version field as the updater builds it: "v1.0.0" → "A100" → 0xA100.
    const vm = fileName.match(/_v(\d+(?:\.\d+)*)_[0-9a-f]{8}\.enc$/i);
    if (!vm) throw new Error('No version in the firmware file name.');
    const fileVer = parseInt(('A' + vm[1].replace(/\./g, '')).slice(0, 4), 16);
    let appStart = 0xff;
    const as = g('APP_START_ADDR', 'app_start');
    if (as) { const v = num(as); if (v > 0 && v < 0x100 && (v << 9) + enc.length - 32 <= 0x20000) appStart = v; }

    const dllFile = [...byPath.entries()].find(([p]) => p === DLL_NAME);
    if (!dllFile) throw new Error('UsbHid_v1.2.7.dll not found in the updater folder (needed for the bootloader helper).');
    const dll = new Uint8Array(await dllFile[1].arrayBuffer());
    const helpers = [];
    for (const h of HELPERS) {
      const blk = dll.slice(h.off, h.off + h.len);
      if (blk.length !== h.len || (await sha256(blk)) !== h.sha) throw new Error('UsbHid_v1.2.7.dll is a different build than expected.');
      helpers.push({ minChip: h.minChip, data: blk });
    }
    const ver = (dev.version || '').replace(/^0x0*/i, '');
    const encSha = await sha256(enc);
    return {
      verified: Boolean(FIRMWARE[encSha]), encSha,
      folder, fileName, enc, fileVer, appStart, helpers,
      target: ver ? '0.' + ver.padStart(2, '0') : '?',
      reportId: num(g('APPDEVICE_INFO', 'appdev_report_id')) || 4,
      appType: num(g('APPDEVICE_INFO', 'appdev_type')) || 1,
      addTime: num(g('UPDATE_ADD_WAIT', 'add_time')) || 1000,
    };
  }

  // ------------------------------------------------------------------ flash
  function frame(cmd, seq, sizeDw, appStart, payload) {
    const f = new Uint8Array(8 + payload.length);
    f[0] = cmd; f[1] = seq & 0xff;
    f[2] = sizeDw & 0xff; f[3] = sizeDw >> 8;
    f[4] = payload.length & 0xff; f[5] = payload.length >> 8;
    f[6] = 1; f[7] = appStart;
    f.set(payload, 8);
    return f;
  }

  async function send(b, f, ack, name, quiet) {
    for (let tries = 3; tries > 0; tries--) {
      const r = await b.exchange(f, 3000, quiet);
      if (!r) { log(`${name}: no reply, ${tries > 1 ? 'retrying' : 'giving up'}.`, 'err'); continue; }
      if (r[0] !== f[0] || r[8] !== ack) throw new Error(`${name}: bootloader refused (reply ${hex(r.subarray(0, 12))}).`);
      return;
    }
    throw new Error(`${name}: the bootloader stopped answering.`);
  }

  // open: { boot, info } from recovery, already connected and answered getv; otherwise the user picks the device.
  async function runFlash(plan, open) {
    let b, info, started = false, done = false;
    setBusy(true);
    try {
      if (open) {
        ({ boot: b, info } = open);
        pending = null;
      } else {
        b = await chooseBoot();
        if (!b) { log('No device chosen.', 'err'); setMain('Connect bootloader', () => runFlash(plan)); return; }
        await sleep(plan.addTime);
        info = await getv(b);
      }
      if (!info || !info.ok) throw new Error('The bootloader did not answer "getv" as expected.');
      if ((plan.fileVer & 0xfff) > (info.boot & 0xfff)) log(`Note: file version ${h4(plan.fileVer)} is newer than the bootloader ${h4(info.boot)}.`);
      const helper = plan.helpers.find((h) => (info.chip & 0xfff) >= h.minChip);
      const C = info.ascii ? { start: 0x31, data: 0x32, end: 0x33, ack: 0x34 } : { start: 1, data: 2, end: 3, ack: 4 };

      const enc = plan.enc, size = enc.length - 32, sizeDw = size >>> 2;
      let seq = 0;
      // START
      const extra = helper ? helper.data.length + 8 : 0;
      const p = new Uint8Array(40 + extra);
      const dv = new DataView(p.buffer);
      dv.setUint32(0, size, true);
      dv.setUint32(4, plan.fileVer, true);
      p.set(enc.subarray(0, 32), 8);
      if (helper) {
        dv.setUint32(40, helper.data.length, true);
        p.set(helper.data, 44);
        dv.setUint32(44 + helper.data.length, xorDwords(helper.data), true);
      }
      log(`START: ${size} B, version ${h4(plan.fileVer)}, helper ${helper ? helper.data.length + ' B' : 'none'}`);
      started = true;
      await send(b, frame(C.start, seq++, sizeDw, plan.appStart, p), C.ack, 'START');
      // DATA
      let x = 0, blocks = 0;
      const total = Math.ceil(size / 512);
      for (let o = 32; o < enc.length; o += 512) {
        const chunk = enc.subarray(o, Math.min(o + 512, enc.length));
        x = (x ^ xorDwords(chunk)) >>> 0;
        await send(b, frame(C.data, seq++, sizeDw, plan.appStart, chunk), C.ack, `DATA ${blocks + 1}/${total}`, true);
        blocks++;
        progress(blocks / total);
        if (blocks % 40 === 0 || blocks === total) log(`DATA ${blocks}/${total}`);
      }
      // END
      const now = new Date();
      const e = new Uint8Array(12), ev = new DataView(e.buffer);
      ev.setUint32(0, x, true);
      e[4] = now.getDate(); e[5] = now.getMonth() + 1; ev.setUint16(6, now.getFullYear(), true);
      e[8] = now.getSeconds(); e[9] = now.getMinutes(); ev.setUint16(10, now.getHours(), true);
      await send(b, frame(C.end, seq++, sizeDw, plan.appStart, e), C.ack, 'END');
      log(`Done: firmware ${plan.target} written. The keyboard restarts by itself; reconnect it in DrunkControl.`, 'ok');
      dlg.querySelector('.bp-note').textContent = 'Update finished. Reload the page and connect the keyboard.';
      done = true;
    } catch (err) {
      log('Error: ' + (err.message || err), 'err');
      dlg.querySelector('.bp-note').textContent = started
        ? 'The update stopped part-way. The keyboard stays in boot mode: try again here, or run DrunkDeer’s official updater, which finds boards in boot mode.'
        : 'Nothing was written. Press any key or replug the keyboard to leave boot mode.';
      setMain('Retry', () => runFlash(plan));
    } finally {
      if (b) await b.close();
      setBusy(false);
      if (done) setMain(null);
    }
  }

  async function flash(device, plan, info) {
    openDialog('Firmware update',
      `Sending the keyboard to bootloader mode. Wait 2–3 seconds, press <b>Connect bootloader</b> and pick <b>352d:1101</b>. Then don’t unplug the keyboard or close this tab until it finishes.`,
      'Before writing starts you can still leave boot mode by pressing any key.');
    log(`Keyboard: ${info}`);
    log(`Firmware: ${plan.folder}/${plan.fileName} → v${plan.target}, checksum OK`, 'ok');
    try { await enterBoot(device, plan.reportId, plan.appType); } catch (err) { log('Could not send the boot command: ' + (err.message || err), 'err'); }
    setMain('Connect bootloader', () => runFlash(plan));
  }

  // ------------------------------------------------------------------ recovery (board already stuck in boot mode)
  let pending = null; // { boot, info } kept open between "connect" and "flash"
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const fwVer = (v) => { v = String(v || '').replace(/^0x0*/i, ''); return v ? 'v0.' + v.padStart(2, '0') : ''; };

  async function dropPending() {
    const p = pending;
    pending = null;
    if (p) await p.boot.close();
  }

  async function recover() {
    if (!('hid' in navigator)) return;
    await dropPending();
    openDialog('Recovery mode',
      `For a keyboard that is stuck in boot mode after a failed update: no lighting, it doesn’t type and DrunkControl doesn’t find it.
       In Windows Device Manager it shows up as a HID device with <b>VID_352D&amp;PID_1101</b>.
       Press <b>Connect bootloader</b> and pick <b>352d:1101</b>. If the list is empty, the board is not in boot mode.
       <span class="bp-src"><button class="btn" type="button" data-bp="rc-enter">Try to switch to boot mode</button></span>
       <small class="bp-hint">For a board that still shows up as a DrunkDeer keyboard (but DrunkControl can’t use it): asks it to restart into boot mode, the same way the official updater does.</small>`,
      'Nothing is written until you choose the firmware and press Flash.');
    setMain('Connect bootloader', recoverConnect);
  }

  async function recoverConnect() {
    setBusy(true);
    try {
      const b = await chooseBoot();
      if (!b) { log('No device chosen.', 'err'); setMain('Connect bootloader', recoverConnect); return; }
      const info = await getv(b);
      if (!info || !info.ok) {
        await b.close();
        throw new Error('The bootloader did not answer "getv" as expected.');
      }
      pending = { boot: b, info };
      b.dev.addEventListener('disconnect', () => { if (pending && pending.boot === b) { pending = null; log('The bootloader disconnected.', 'err'); setMain('Connect bootloader', recoverConnect); } }, { once: true });
      log('Bootloader is connected. Now get the firmware.', 'ok');
      showSource();
    } catch (err) {
      log('Error: ' + (err.message || err), 'err');
      setMain('Connect bootloader', recoverConnect);
    } finally { setBusy(false); }
  }

  function showSource() {
    dlg.querySelector('.bp-text').innerHTML =
      `The bootloader can’t tell which model it belongs to, so you choose the firmware yourself.
       <span class="fw-actions bp-src"><button class="btn primary" type="button" data-bp="rc-download">Download ${esc(UPDATERS[UPDATERS.length - 1].name)}</button>
       <button class="btn" type="button" data-bp="rc-folder">Folder…</button></span>`;
    dlg.querySelector('.bp-note').textContent = 'Nothing has been written yet.';
    setMain(null);
  }

  async function recoverFiles(files, fromArchive) {
    let up;
    try { up = await readUpdater(files); } catch (err) { log('Error: ' + (err.message || err), 'err'); return; }
    const models = recoverableModels(up);
    if (!models.length) { log('This updater has no first-gen firmware.', 'err'); return; }
    const opts = models.map((d, i) => `<option value="${i}">${esc(d.folder)}${d.version ? ' · ' + esc(fwVer(d.version)) : ''}</option>`).join('');
    dlg.querySelector('.bp-text').innerHTML =
      `Choose <b>exactly</b> your model and layout. Firmware for another board flashes fine but leaves the keys wrong or the board unusable until it is flashed again.
       <b>_WIN</b> vs <b>_MAC</b>: pick the one the board used before (most boards: _WIN).
       <label class="bp-pick">Firmware <select class="select" data-bp-model><option value="">— choose —</option>${opts}</select></label>`;
    const sel = dlg.querySelector('[data-bp-model]');
    setMain(null);
    sel.addEventListener('change', async () => {
      setMain(null);
      const d = models[Number(sel.value)];
      if (!sel.value || !d) return;
      try {
        const plan = await buildPlan(up, d);
        if (fromArchive && !plan.verified) { log(`${d.folder}: not in the verified list, skipped.`, 'err'); return; }
        log(`Firmware: ${plan.folder}/${plan.fileName} → v${plan.target}, checksum OK${plan.verified ? ', SHA-256 verified' : ', NOT in the verified list'}`, plan.verified ? 'ok' : 'err');
        if (!plan.verified) dlg.querySelector('.bp-note').textContent = 'This firmware file is not one DrunkControl knows. Flash it only if it comes straight from DrunkDeer.';
        setMain(plan.verified ? `Flash ${plan.folder}` : 'Flash anyway', () => recoverFlash(plan));
      } catch (err) { log('Error: ' + (err.message || err), 'err'); }
    });
  }

  async function recoverFlash(plan) {
    dlg.querySelector('.bp-text').textContent = `Writing ${plan.folder} v${plan.target}. Don’t unplug the keyboard or close this tab.`;
    if (pending && pending.boot.dev.opened) await runFlash(plan, pending);
    else await runFlash(plan);
  }

  // Keyboard interfaces (same list as lib/mini.js): DrunkDeer Win PIDs and the Mac-mode 05ac:024f.
  const APP_FILTERS = [0x2383, 0x2386, 0x2382, 0x2384, 0x2391, 0x238f].map((pid) => ({ vendorId: 0x352d, productId: pid, usagePage: 0xff00, usage: 0 }))
    .concat({ vendorId: 0x05ac, productId: 0x024f, usagePage: 0xff00, usage: 0 });

  // Sends the "enter bootloader" command (report 4, A5 01) to a keyboard that still enumerates normally.
  async function recoverEnterBoot() {
    setBusy(true);
    let dev, openedHere = false;
    try {
      const got = await navigator.hid.requestDevice({ filters: APP_FILTERS });
      dev = got[0];
      if (!dev) { log('No keyboard chosen.', 'err'); return; }
      log(`Keyboard ${h4(dev.vendorId)}:${h4(dev.productId)} ${dev.productName || ''}`);
      if (!dev.opened) { await dev.open(); openedHere = true; }
      await enterBoot(dev, 4, 1);
      log('Wait 2–3 seconds, then press Connect bootloader. If 352d:1101 doesn’t appear, the firmware didn’t accept the command.', 'ok');
    } catch (err) {
      log('Could not send the boot command: ' + (err.message || err), 'err');
    } finally {
      // The board usually drops off USB by itself; closing a gone device can throw.
      if (dev && openedHere) { try { await dev.close(); } catch { /* ignore */ } }
      setBusy(false);
    }
  }

  function recoverClick(act, btn) {
    if (act === 'rc-enter') recoverEnterBoot();
    if (act === 'rc-folder') {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.webkitdirectory = true;
      inp.addEventListener('change', () => { if (inp.files.length) recoverFiles(fromFolder(inp.files), false); });
      inp.click();
    }
    if (act === 'rc-download') {
      btn.disabled = true;
      download((p) => { btn.textContent = `Downloading ${Math.round(p * 100)}%`; })
        .then((got) => { log(`Downloaded ${got.name}, SHA-256 OK.`, 'ok'); return recoverFiles(got.files, true); })
        .catch((err) => { log('Error: ' + (err.message || err), 'err'); if (btn.isConnected) { btn.disabled = false; btn.textContent = 'Retry download'; } });
    }
  }

  window.DCFlasher = { prepare, flash, recover, download, fromFolder, latestName: UPDATERS[UPDATERS.length - 1].name };
})();
