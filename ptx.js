// Pro Tools session (.ptx) reader. No DOM, no LUNA: bytes in, plain data out.
// Block layout worked out from real Pro Tools 2023-2025 sessions; the container format
// (XOR key, 0x5A blocks) is the one documented by the ptformat project.
(function (root) {
  const TICK_ZERO = 1e12; // tick positions are stored as 1e12 + ticks
  const PT_TICKS_PER_BEAT = 960000;
  const TRACK_TYPES = { 0: 'audio', 1: 'midi', 2: 'aux', 5: 'master', 7: 'instrument', 11: 'folder' };

  function decrypt(input) {
    const d = new Uint8Array(input);
    if (d.length < 0x20 || d[0] !== 0x03) throw new Error('Este archivo no es una sesión de Pro Tools.');
    const type = d[0x12], value = d[0x13];
    let mul;
    if (type === 0x01) mul = 53;
    else if (type === 0x05) mul = 11;
    else throw new Error('Versión de sesión de Pro Tools no compatible.');
    let delta = 0;
    for (let i = 0; i < 256; i++) if (((i * mul) & 0xff) === value) { delta = type === 0x05 ? (-i) & 0xff : i; break; }
    const key = new Uint8Array(256);
    for (let i = 0; i < 256; i++) key[i] = (i * delta) & 0xff;
    if (type === 0x01) for (let i = 0x14; i < d.length; i++) d[i] ^= key[i & 0xff];
    else for (let i = 0x14; i < d.length; i++) d[i] ^= key[(i >> 12) & 0xff];
    return d;
  }

  class Reader {
    constructor(bytes) {
      this.d = decrypt(bytes);
      if (this.d[0x11]) throw new Error('Sesión en formato antiguo (big-endian): ábrela en Pro Tools y guárdala como .ptx.');
      this.view = new DataView(this.d.buffer);
      this.blocks = this.scan(0x14, this.d.length);
      this.byType = new Map();
      // A type can appear twice with the first one empty: keep the first that holds something.
      for (const b of this.blocks) { const had = this.byType.get(b.ct); if (!had || (!had.children.length && b.children.length)) this.byType.set(b.ct, b); }
    }
    u16(o) { return this.view.getUint16(o, true); }
    u32(o) { return this.view.getUint32(o, true); }
    i16(o) { return this.view.getInt16(o, true); }
    i32(o) { return this.view.getInt32(o, true); }
    /** Little-endian unsigned of n bytes (safe: positions fit in 53 bits). */
    uint(o, n) { let v = 0; for (let i = n - 1; i >= 0; i--) v = v * 256 + this.d[o + i]; return v; }
    text(o, n) {
      const s = this.d.subarray(o, o + n);
      try { return new TextDecoder('utf-8', { fatal: true }).decode(s); } catch { return new TextDecoder('windows-1252').decode(s); }
    }
    hex(o, n) { let s = ''; for (let i = 0; i < n; i++) s += this.d[o + i].toString(16).padStart(2, '0'); return s; }

    parse(pos, end) {
      if (pos + 9 > end || this.d[pos] !== 0x5a) return null;
      const size = this.u32(pos + 3);
      if (size < 2 || pos + 7 + size > end) return null;
      // data: first byte after the content type; end: one past the block
      const b = { ct: this.u16(pos + 7), start: pos, data: pos + 9, end: pos + 7 + size };
      b.children = this.scan(b.data, b.end);
      return b;
    }
    scan(from, to) {
      const out = [];
      for (let i = from; i < to;) {
        const b = this.d[i] === 0x5a ? this.parse(i, to) : null;
        if (b) { out.push(b); i = b.end; } else i++;
      }
      return out;
    }
    kids(ct) { return this.byType.get(ct)?.children ?? []; }
  }

  function descend(block, ct, out = []) {
    for (const c of block.children) { if (c.ct === ct) out.push(c); else descend(c, ct, out); }
    return out;
  }

  function position(raw) {
    return raw > 9e11 ? { ticks: raw - TICK_ZERO } : { samples: raw };
  }

  function readFiles(r) {
    const list = r.byType.get(0x1004);
    if (!list) return [];
    const names = [];
    const table = list.children.find((c) => c.ct === 0x103a);
    if (table) {
      for (let i = table.data + 4; i + 13 <= table.end;) {
        const n = r.u32(i + 5);
        if (n > 1024 || i + 13 + n > table.end) break;
        const kind = r.text(i + 9 + n, 4);
        const name = r.text(i + 9, n);
        if (kind === 'EVAW' || kind === 'FFIA' || /\.(wav|aiff?|mxf)$/i.test(name)) names.push(name);
        i += 13 + n;
      }
    }
    return list.children.filter((c) => c.ct === 0x1003).map((w, index) => {
      const h = w.children.find((c) => c.ct === 0x1001);
      return {
        index, name: names[index] ?? `audio ${index}`,
        rate: h ? r.u32(h.data) : 0, channels: h ? r.d[h.data + 4] || 1 : 1,
        length: h ? r.uint(h.data + 6, 6) : 0,
      };
    });
  }

  function readRegion(r, b) {
    const h = b.children[0];
    const n = r.u32(h.data);
    let j = h.data + 4 + n;
    const sizes = [r.d[j + 1] >> 4, r.d[j + 2] >> 4];
    j += 5;
    const offset = r.uint(j, sizes[0]);
    const length = r.uint(j + sizes[0], sizes[1]);
    const region = { name: r.text(h.data + 4, n), offset, length, file: r.u32(h.end), channel: r.u32(h.end + 4) };
    // Musical length of a tick-based clip: with elastic audio it differs from the sample length.
    const w = h.children.find((c) => c.ct === 0x2636);
    if (w && w.end - w.data >= 40) {
      const ticks = r.uint(w.end - 8, 6) - r.uint(w.end - 20, 6);
      if (Math.abs(r.u32(w.end - 12) - length) <= 2 && ticks > 0) region.ticks = ticks;
      else region.warped = true;
    }
    return region;
  }

  /** `anchor` is where the fade is placed; `before` samples of `length` lie ahead of it. */
  function readFade(r, b) {
    const a = r.d[b.data + 5] >> 4, c = r.d[b.data + 5] & 15;
    const j = b.data + 8;
    const kind = r.d[j + a + c];
    return { length: r.uint(j, a), before: r.uint(j + a, c), kind: kind === 3 ? 'in' : kind === 2 ? 'out' : 'cross' };
  }

  function readTempo(r) {
    const b = r.byType.get(0x2028);
    const out = [];
    if (b) for (let i = b.data; i + 38 <= b.end; i++) {
      if (r.d[i] !== 0x54 || r.d[i + 1] !== 0x4d || r.d[i + 2] !== 0x53) continue; // "TMS"
      const samples = r.uint(i + 10, 6), ticks = r.uint(i + 18, 6) - TICK_ZERO;
      for (let o = i + 24; o + 8 <= Math.min(b.end, i + 48); o++) {
        const bpm = r.view.getFloat64(o, true);
        if (bpm >= 5 && bpm <= 500) { out.push({ samples, ticks, bpm: Math.round(bpm * 1e4) / 1e4 }); break; }
      }
    }
    return out;
  }

  function readPlugins(r) {
    return r.kids(0x1018).filter((c) => c.ct === 0x1017).map((c) => {
      const n = r.u32(c.data + 1);
      return { name: r.text(c.data + 5, n), stereo: r.d[c.data + 5 + n + 12] === 2 };
    });
  }

  function readOutput(r, b) {
    const main = b.children.find((c) => c.ct === 0x1029), dest = b.children.find((c) => c.ct === 0x260e);
    if (!main || !dest) return null;
    const pans = b.children.filter((c) => c.ct === 0x260c).map((c) => c.children[0]).filter(Boolean).map((c) => r.i16(c.end - 4));
    const auto = b.children.find((c) => c.ct === 0x260a);
    return {
      bus: r.hex(dest.data + 12, 8),
      volume: r.i32(main.data + 1) / 10,
      mute: r.i32(main.data + 5) === 1,
      pans: pans.map((p) => Math.max(-100, Math.min(100, p))),
      automated: !!auto && r.u32(auto.data + 10) > 1,
    };
  }

  function readMixer(r, b, plugins, buses) {
    let holder = descend(b, 0x261b)[0];
    if (!holder && b.children.some((c) => c.ct === 0x260d)) holder = b;
    if (!holder) holder = descend(b, 0x261e)[0] ?? b;
    const outs = holder.children.filter((c) => c.ct === 0x260d).map((c) => readOutput(r, c)).filter(Boolean);
    const rack = holder.children.find((c) => c.ct === 0x2627);
    const inserts = [];
    if (rack) for (const s of rack.children.slice(0, 10)) {
      const ref = s.ct === 0x2616 || s.ct === 0x2617 ? descend(s, 0x2626)[0] : null;
      const plugin = ref ? plugins[r.u16(ref.data)] : null;
      if (plugin) inserts.push(plugin);
    }
    // The aux input is a bus id in the block's own tail, after its last child.
    let input = null;
    const last = holder.children[holder.children.length - 1];
    for (let i = last ? last.end : holder.data; i + 12 <= holder.end && !input; i++) {
      if (r.d[i] === 0x2a && r.u32(i) === 0x2a) { const id = r.hex(i + 4, 8); if (buses.has(id)) input = id; }
    }
    return { main: outs[0] ?? null, sends: outs.slice(1), inserts, input };
  }

  function readFolders(r) {
    const b = r.byType.get(0x210c), parent = new Map();
    if (!b) return parent;
    let i = b.data;
    const id = () => { const v = r.hex(i + 9, 8); i += 17; return v; };
    const count = r.u32(i); i += 4;
    for (let f = 0; f < count && i + 21 <= b.end; f++) {
      const folder = id();
      const n = r.u32(i); i += 4;
      for (let c = 0; c < n && i + 17 <= b.end; c++) parent.set(id(), folder);
    }
    return parent;
  }

  function parse(bytes) {
    const r = new Reader(bytes);
    const rateBlock = r.byType.get(0x1028);
    if (!rateBlock || !r.byType.has(0x2519)) throw new Error('No se pudo leer la sesión: formato de Pro Tools no reconocido.');
    const files = readFiles(r);
    const regions = r.kids(0x262a).filter((c) => c.ct === 0x2629).map((c) => readRegion(r, c));
    const fades = r.kids(0x2630).filter((c) => c.ct === 0x262f).map((c) => readFade(r, c));
    const plugins = readPlugins(r);

    const buses = new Map();
    for (const c of r.kids(0x2603)) {
      if (c.ct !== 0x2602) continue;
      // name, channel count and list, parent index (0xffff: a whole path), kind, then own id and parent id
      const n = r.u32(c.data + 2), e = c.data + 6 + n, k = e + 4 + 2 * r.u32(e);
      if (k + 36 > c.end || r.u32(k + 8) !== 0x2a) continue;
      const whole = r.u16(k) === 0xffff;
      buses.set(r.hex(k + 12, 8), { name: r.text(c.data + 6, n), output: r.d[k + 3] === 1, parent: whole ? null : r.hex(k + 28, 8) });
    }

    // One lane per audio channel; a stereo track names two of them.
    const lanes = r.kids(0x1054).filter((c) => c.ct === 0x1052).map((lane) => {
      const clips = [], laneFades = []; let groups = 0;
      for (const c of lane.children) {
        const p = c.ct === 0x1050 ? c.children.find((x) => x.ct === 0x104f) : null;
        if (!p) continue;
        const index = r.u32(p.data + 2), at = position(r.uint(p.data + 7, 5));
        // After the placement: a fade flag, then (Pro Tools 2021 and later) 0 for a clip group.
        const tail = c.end - p.end;
        if (r.d[p.end]) { if (fades[index]) laneFades.push({ ...fades[index], at }); }
        else if (tail >= 2 && !r.d[p.end + 1]) groups++;
        else if (regions[index]) clips.push({ ...regions[index], at, flagged: r.d[p.data] === 1 });
      }
      return { clips, fades: laneFades, groups };
    });
    const channelsOf = new Map();
    for (const c of r.kids(0x1015)) {
      if (c.ct !== 0x1014) continue;
      const n = r.u32(c.data), name = r.text(c.data + 4, n), o = c.data + 4 + n;
      channelsOf.set(name, Array.from({ length: r.u32(o + 1) }, (_, i) => r.u16(o + 5 + 2 * i)));
    }

    // One channel of an output is an output too.
    for (const b of buses.values()) if (b.parent && buses.get(b.parent)?.output) b.output = true;

    const strips = r.kids(0x2624);
    const parents = readFolders(r);
    const tracks = r.kids(0x2519).filter((c) => c.ct === 0x251a).slice(0, strips.length).map((c, i) => {
      const n = r.u32(c.data + 2), e = c.data + 6 + n;
      const name = r.text(c.data + 6, n), type = TRACK_TYPES[r.d[c.data]] ?? 'other';
      const id = r.hex(e + 10, 8);
      const own = type === 'audio' ? (channelsOf.get(name) ?? []) : [];
      const mixer = readMixer(r, strips[i], plugins, buses);
      return {
        id, name, type, stereo: r.d[e] === 1, parent: parents.get(id) ?? null,
        channels: own.length, lanes: own.map((x) => lanes[x]).filter(Boolean), ...mixer,
      };
    });
    const folderIds = new Set(parents.values());
    for (const t of tracks) t.isFolder = t.type === 'folder' || folderIds.has(t.id);

    const markers = r.kids(0x2030).filter((c) => c.ct === 0x2077).map((c) => {
      const n = r.u32(c.data + 6);
      return { name: r.text(c.data + 10, n), samples: r.uint(c.data + 10 + n, 6) };
    }).filter((m) => m.samples < 1e11);

    const tempo = readTempo(r), meter = r.byType.get(0x2029);
    return {
      rate: r.u32(rateBlock.data + 2), tempo: tempo.length ? tempo : [{ samples: 0, ticks: 0, bpm: 120 }],
      tempoFound: tempo.length > 0, meterChanges: !!meter && meter.end - meter.data > 23,
      files, tracks, markers, buses, plugins,
    };
  }

  root.PTX = { parse, PT_TICKS_PER_BEAT };
})(globalThis);
