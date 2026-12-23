// Pro Tools Importer: turns a parsed session (ptx.js) into LUNA tracks, clips and mix.
// No DOM. `io` is how the page reads files: { read(path) -> ArrayBuffer }.
(function (root) {
  const LUNA_PER_PT_TICK = 1e5; // LUNA 96e9 ticks a beat, Pro Tools 960000
  const MAX_EFFECTS = 8;

  const fileName = (path) => path.split(/[\\/]/).pop();
  const key = (name) => name.normalize('NFC').toLowerCase();

  // ---------------------------------------------------------------- time
  /** Positions in seconds and LUNA ticks, at the one tempo the LUNA session gets. */
  function clock(session) {
    const { rate, tempo } = session;
    const bpm = tempo[0].bpm;
    const perSecond = (bpm / 60) * 96e9;
    const tickToSeconds = (ticks) => {
      let e = tempo[0];
      for (const t of tempo) if (t.ticks <= ticks) e = t;
      return e.samples / rate + ((ticks - e.ticks) / 960000) * (60 / e.bpm);
    };
    const steady = tempo.length === 1;
    return {
      bpm,
      fromSamples: (n) => Math.round((n / rate) * perSecond),
      at: (p) => p.samples !== undefined ? Math.round((p.samples / rate) * perSecond)
        : steady ? Math.round(p.ticks * LUNA_PER_PT_TICK) : Math.round(tickToSeconds(p.ticks) * perSecond),
    };
  }

  // ---------------------------------------------------------------- plan
  const sameSpot = (a, b) => a.at.samples === b.at.samples && a.at.ticks === b.at.ticks && a.length === b.length;

  /** Pair the lanes of a track into clips, each with the file channels it plays. */
  function trackClips(track, session, time) {
    const [left, right] = track.lanes;
    if (!left) return [];
    const spare = right ? [...right.clips] : [];
    return left.clips.map((c) => {
      const channels = [{ file: c.file, channel: c.channel }];
      if (right) {
        const i = spare.findIndex((o) => sameSpot(o, c));
        if (i >= 0) { const [o] = spare.splice(i, 1); channels.push({ file: o.file, channel: o.channel, offset: o.offset }); }
      }
      const start = time.at(c.at);
      const plain = time.fromSamples(c.length);
      let length = plain;
      if (c.ticks && c.at.ticks !== undefined && session.tempo.length === 1) {
        const musical = Math.round(c.ticks * LUNA_PER_PT_TICK);
        const ratio = musical / plain;
        if (Math.abs(ratio - 1) > 0.002 && ratio > 0.25 && ratio < 4) length = musical;
      }
      return {
        name: right ? c.name.replace(/\.L$/, '') : c.name, start, stop: start + length, stretched: length !== plain,
        fromNs: Math.round((c.offset / session.rate) * 1e9), toNs: Math.round(((c.offset + c.length) / session.rate) * 1e9),
        channels, flagged: c.flagged, warped: !!c.warped,
      };
    }).filter((c) => c.stop > c.start);
  }

  /** Attach each fade to the clip it belongs to. `clips` is in time order. */
  function trackFades(track, clips, time) {
    const near = (a, b) => Math.abs(a - b) <= time.fromSamples(3);
    const out = [];
    for (const f of track.lanes[0]?.fades ?? []) {
      const at = time.at(f.at), length = time.fromSamples(f.length), before = time.fromSamples(f.before);
      if (length <= 0) continue;
      const starts = clips.findIndex((c) => near(c.start, at)), ends = clips.findIndex((c) => near(c.stop, at));
      if (f.kind === 'in' && starts >= 0) out.push({ type: 'in', clip: starts, length });
      else if (f.kind === 'out' && ends >= 0) out.push({ type: 'out', clip: ends, length });
      else if (f.kind === 'cross' && starts >= 0 && ends >= 0) {
        out.push({ type: 'cross', clip: ends, next: starts, length, align: before === 0 ? 'after' : before >= length ? 'before' : 'center' });
      }
    }
    return out;
  }

  /** Which audio a clip needs. One key per distinct LUNA source. */
  function sourceFor(channels, session) {
    const files = channels.map((c) => session.files[c.file]);
    if (files.some((f) => !f)) return null;
    const [a, b] = channels;
    const whole = b ? a.file === b.file && a.channel === 0 && b.channel === 1 && files[0].channels === 2
      : files[0].channels === 1;
    const id = whole ? `${a.file}` : channels.map((c) => `${c.file}:${c.channel}`).join('+');
    return { id, whole, parts: channels.map((c) => ({ file: c.file, channel: c.channel })), name: files[0].name.replace(/\.[^.]+$/, '').replace(b && !whole ? /\.L$/ : /$^/, '') };
  }

  function plan(session) {
    const time = clock(session);
    const sources = new Map();
    const notes = [];
    const tracks = session.tracks.filter((t) => t.type !== 'other').map((t) => {
      const clips = t.type === 'audio' ? trackClips(t, session, time).sort((a, b) => a.start - b.start) : [];
      for (const c of clips) {
        const s = sourceFor(c.channels, session);
        if (s) { if (!sources.has(s.id)) sources.set(s.id, s); c.source = s.id; }
      }
      return { ...t, stereo: t.type === 'audio' ? t.channels >= 2 : t.stereo, clips, fadeList: trackFades(t, clips, time) };
    });
    const count = (fn) => tracks.reduce((n, t) => n + fn(t), 0);
    const names = (fn) => tracks.filter(fn).map((t) => t.name).join(', ');
    if (session.tempo.length > 1) notes.push(`La sesión cambia de tempo ${session.tempo.length - 1} veces. LUNA queda a ${time.bpm} BPM fijos: el audio cae en su tiempo real, pero la rejilla no lo seguirá.`);
    if (!session.tempoFound) notes.push('No encontré el tempo de la sesión; usé 120 BPM.');
    if (session.meterChanges) notes.push('La sesión tiene cambios de compás. Revisa el compás en LUNA.');
    const groups = count((t) => t.lanes[0]?.groups ?? 0);
    if (groups) notes.push(`${groups} grupos de clips no se importan. En Pro Tools, desagrúpalos (Clip > Ungroup All) y guarda.`);
    const flagged = count((t) => t.clips.filter((c) => c.flagged).length);
    if (flagged) notes.push(`${flagged} clips tienen una marca que podría ser "silenciado" en Pro Tools. Entran sonando; revísalos: ${names((t) => t.clips.some((c) => c.flagged))}.`);
    const warped = count((t) => t.clips.filter((c) => c.warped).length);
    if (warped) notes.push(`${warped} clips usan Elastic Audio con marcas internas y entran sin estirar.`);
    const wide = names((t) => t.channels > 2);
    if (wide) notes.push(`Pistas multicanal, solo entran los 2 primeros canales: ${wide}.`);
    const midi = names((t) => t.type === 'instrument' || t.type === 'midi');
    if (midi) notes.push(`Pistas MIDI o de instrumento, entran vacías (las notas y el instrumento no se importan): ${midi}.`);
    const automated = names((t) => t.main?.automated);
    if (automated) notes.push(`La automatización de volumen no se importa; queda el nivel fijo en: ${automated}.`);
    return { ...session, bpm: time.bpm, time, tracks, sources, notes, clipCount: count((t) => t.clips.length) };
  }

  // ---------------------------------------------------------------- files
  /** Match the session's audio with files found on disk. entries: [{ name, path }]. `home`: the .ptx path, whose own folder wins. */
  function locate(plan, entries, home = '') {
    const folder = home.replace(/[^\\/]*$/, '');
    const outside = (p) => (folder && p.startsWith(folder) ? 0 : 1);
    const byName = new Map();
    for (const e of entries) {
      const k = key(e.name);
      if (!byName.has(k)) byName.set(k, []);
      byName.get(k).push(e.path);
    }
    const inAudioFolder = (p) => (/[\\/]Audio Files[\\/][^\\/]+$/i.test(p) ? 0 : 1);
    const needed = new Set();
    for (const s of plan.sources.values()) for (const p of s.parts) needed.add(p.file);
    const paths = new Map(), missing = [];
    for (const i of needed) {
      const found = byName.get(key(plan.files[i].name));
      if (found) paths.set(i, [...found].sort((a, b) => outside(a) - outside(b) || inAudioFolder(a) - inAudioFolder(b) || a.length - b.length));
      else missing.push(plan.files[i].name);
    }
    return { paths, missing: missing.sort() };
  }

  // ---------------------------------------------------------------- wav
  function readWav(buffer) {
    const v = new DataView(buffer), tag = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
    if (buffer.byteLength < 44 || !/^(RIFF|RF64|BW64)$/.test(tag(0))) throw new Error('no es WAV');
    let fmt = null;
    for (let o = 12; o + 8 <= buffer.byteLength;) {
      const id = tag(o), size = v.getUint32(o + 4, true);
      if (id === 'fmt ') {
        let format = v.getUint16(o + 8, true);
        if (format === 0xfffe) format = v.getUint16(o + 32, true);
        fmt = { format, channels: v.getUint16(o + 10, true), rate: v.getUint32(o + 12, true), bytes: v.getUint16(o + 22, true) / 8 };
      } else if (id === 'data' && fmt) {
        const room = buffer.byteLength - o - 8;
        const bytes = Math.min(size, room);
        return { ...fmt, data: new Uint8Array(buffer, o + 8, bytes), frames: Math.floor(bytes / (fmt.channels * fmt.bytes)) };
      }
      o += 8 + size + (size & 1);
    }
    throw new Error('WAV sin audio');
  }

  /** Build one WAV from single channels of others: [{ wav, channel }, ...]. */
  function joinWav(parts) {
    const { format, rate, bytes } = parts[0].wav;
    if (parts.some((p) => p.wav.format !== format || p.wav.rate !== rate || p.wav.bytes !== bytes)) throw new Error('los canales tienen formatos distintos');
    const frames = Math.max(...parts.map((p) => p.wav.frames)), n = parts.length;
    const size = frames * n * bytes, out = new Uint8Array(44 + size), v = new DataView(out.buffer);
    const put = (o, s) => { for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i); };
    put(0, 'RIFF'); v.setUint32(4, 36 + size, true); put(8, 'WAVE'); put(12, 'fmt '); v.setUint32(16, 16, true);
    v.setUint16(20, format, true); v.setUint16(22, n, true); v.setUint32(24, rate, true); v.setUint32(28, rate * n * bytes, true);
    v.setUint16(32, n * bytes, true); v.setUint16(34, bytes * 8, true); put(36, 'data'); v.setUint32(40, size, true);
    parts.forEach((p, c) => {
      const { data, channels, frames: have } = p.wav;
      const step = channels * bytes, first = Math.min(p.channel, channels - 1) * bytes;
      for (let f = 0; f < have; f++) for (let b = 0; b < bytes; b++) out[44 + (f * n + c) * bytes + b] = data[f * step + first + b];
    });
    return out;
  }

  // ---------------------------------------------------------------- plugins
  const VENDORS = /\b(fabfilter|waves|uad|uaudio|universal audio|valhalla dsp|izotope|slate digital|antares|aax)\b/g;
  function pluginKey(name) {
    return name.toLowerCase().replace(/\((m|s|m->s|\d+->\d+|mono|stereo|mono\/stereo)\)/g, ' ').replace(VENDORS, ' ').replace(/[^a-z0-9]+/g, '');
  }
  function pluginShape(name) {
    const m = /\((m->s|m|s)\)\s*$/.exec(name);
    return m ? m[1] : 'any';
  }

  /** catalog: [{ id, name, installed }]. Same plugin by name, in the format that fits the track. */
  function pluginFinder(catalog) {
    const index = new Map();
    for (const p of catalog) {
      if (!p.name || p.installed === false) continue;
      const k = pluginKey(p.name);
      if (!k) continue;
      if (!index.has(k)) index.set(k, []);
      index.get(k).push({ ...p, shape: pluginShape(p.name) });
    }
    const format = (id) => (/\.vst3\./.test(id) ? 1 : /\.au\./.test(id) ? 2 : /\.vst\./.test(id) ? 3 : 0);
    return (name, stereo) => {
      const fits = (index.get(pluginKey(name)) ?? []).filter((p) => (stereo ? p.shape === 's' || p.shape === 'any' : p.shape !== 's'));
      // "UAD Auto-Tune ..." must not land on another maker's plugin of the same short name.
      const uad = /^uad\b/i.test(name);
      const pool = uad ? fits.filter((p) => /uaudio|universal_audio/.test(p.id)) : fits;
      return pool.sort((a, b) => format(a.id) - format(b.id))[0] ?? null;
    };
  }

  function pluginReport(plan, find) {
    const ready = new Map(), missing = new Map();
    for (const t of plan.tracks) for (const p of t.inserts) {
      const to = find(p.name, t.stereo) ? ready : missing;
      to.set(p.name, (to.get(p.name) ?? 0) + 1);
    }
    return { ready, missing };
  }

  // ---------------------------------------------------------------- import
  /**
   * Build the plan in `session`. options: { mix, fades, folders, plugins, find }.
   * progress(text, fraction). Returns what was made and what was not.
   */
  async function build(session, plan, located, io, options, progress = () => {}, signal = {}) {
    const report = { tracks: 0, clips: 0, fades: 0, plugins: 0, problems: [] };
    const problem = (text) => report.problems.push(text);
    const stop = () => { if (signal.cancelled) throw new Error('Importación cancelada.'); };
    const attempt = async (what, fn) => { try { return await fn(); } catch (e) { problem(`${what}: ${e.message ?? e}`); return undefined; } };

    progress('Preparando la sesión', 0);
    await session.musical.ready();
    await attempt('Tempo', () => session.musical.setTempoInEffectAt(plan.bpm, 0));

    // 1. Audio into the session.
    const sources = new Map(), wavs = new Map();
    const readPart = async (file) => {
      if (wavs.has(file)) return wavs.get(file);
      const wav = readWav(await io.read(located.paths.get(file)[0]));
      if (wavs.size > 3) wavs.delete(wavs.keys().next().value); // keep memory bounded
      wavs.set(file, wav);
      return wav;
    };
    let done = 0;
    for (const s of plan.sources.values()) {
      stop();
      progress(`Audio: ${s.name}`, 0.02 + 0.58 * (done++ / plan.sources.size));
      if (s.parts.some((p) => !located.paths.has(p.file))) continue;
      const source = await attempt(`Audio ${s.name}`, async () => {
        if (s.whole) return session.importPath(located.paths.get(s.parts[0].file)[0], { name: s.name, timeoutMs: 120000 });
        const parts = [];
        for (const p of s.parts) parts.push({ wav: await readPart(p.file), channel: p.channel });
        return session.uploadFile({ bytes: joinWav(parts), name: `${s.name}.wav`, timeoutMs: 120000 });
      });
      if (source) sources.set(s.id, source.id);
    }
    wavs.clear();

    // 2. Tracks, buses and folders.
    const made = new Map(), busFor = new Map();
    const isBus = (t) => t.type === 'aux' && !(options.folders && t.isFolder);
    let n = 0;
    for (const t of plan.tracks) {
      stop();
      progress(`Pista: ${t.name}`, 0.6 + 0.1 * (n++ / plan.tracks.length));
      const stemFormat = t.stereo ? 'stereo' : 'mono';
      await attempt(`Pista ${t.name}`, async () => {
        let channel;
        if (t.type === 'master') channel = session.master;
        else if (t.isFolder) { if (options.folders) channel = await session.newFolder({ name: t.name, mode: t.type === 'folder' ? 'container' : 'summing' }); }
        else if (isBus(t)) { if (options.mix) channel = await session.newBus({ name: t.name, stemFormat: 'stereo' }); }
        else [channel] = await session.newTrack({ name: t.name, trackType: t.type === 'audio' ? 'audio' : 'instrument', stemFormat: t.type === 'audio' ? stemFormat : 'stereo' });
        if (!channel) return;
        made.set(t.id, channel);
        report.tracks++;
        if (t.input && t.type === 'aux' && !busFor.has(t.input)) busFor.set(t.input, channel);
      });
    }

    // 3. Clips: one undo step a track.
    n = 0;
    for (const t of plan.tracks) {
      stop();
      const channel = made.get(t.id);
      progress(`Clips: ${t.name}`, 0.7 + 0.12 * (n++ / plan.tracks.length));
      const clips = t.clips.filter((c) => sources.has(c.source) && c.start >= 0);
      const early = t.clips.filter((c) => c.start < 0).length;
      if (early) problem(`${t.name}: ${early} clips empiezan antes del inicio de la sesión y no entraron.`);
      if (!channel || !clips.length) continue;
      const ids = new Map();
      const ok = await attempt(`Clips de ${t.name}`, async () => {
        await session.transaction(`Importar clips: ${t.name}`, async () => {
          for (const c of clips) {
            const clip = await session.insertClip({
              trackUid: channel.id, sourceUid: sources.get(c.source), name: c.name,
              startTick: c.start, stopTick: c.stop, sourceStartNs: c.fromNs, sourceStopNs: c.toNs,
            });
            ids.set(c, clip.id);
          }
        });
        return true;
      });
      if (!ok) continue;
      report.clips += clips.length;
      if (!options.fades || !t.fadeList.length) continue;
      await attempt(`Fades de ${t.name}`, async () => {
        const lane = session.playlistFor(channel);
        await lane.clips.load();
        await lane.clips.membersReady();
        for (const f of t.fadeList) {
          stop();
          const clip = lane.clips.byId(ids.get(t.clips[f.clip]));
          const next = f.type === 'cross' ? lane.clips.byId(ids.get(t.clips[f.next])) : null;
          if (!clip || (f.type === 'cross' && !next)) continue;
          const span = clip.stop.value - clip.start.value;
          const length = Math.min(f.length, span);
          try {
            if (f.type === 'in') await clip.setFadeIn(length, { shape: 'linear' });
            else if (f.type === 'out') await clip.setFadeOut(length, { shape: 'linear' });
            else await clip.crossfade(next, length, { align: f.align, shape: 'equal_power' });
            report.fades++;
          } catch (e) { problem(`Fade en ${t.name}: ${e.message}`); }
        }
      });
    }

    for (const m of plan.markers) await attempt(`Marcador ${m.name}`, () => session.addMarker(plan.time.fromSamples(m.samples), m.name));

    // 4. Folders, before routing: LUNA reroutes what it moves.
    if (options.folders) for (const f of plan.tracks.filter((t) => t.isFolder)) {
      const folder = made.get(f.id), inside = plan.tracks.filter((t) => t.parent === f.id && made.has(t.id)).map((t) => made.get(t.id));
      if (folder && inside.length) await attempt(`Carpeta ${f.name}`, () => session.moveToFolder(inside, folder));
    }

    // 5. Mix.
    if (options.mix) {
      // The LUNA bus that stands for a Pro Tools one: the aux that listens to it, or to the whole of which it is one side.
      const listener = (id) => busFor.get(id) ?? busFor.get(plan.buses.get(id)?.parent);
      const nameOf = (id) => plan.buses.get(id)?.name ?? 'un bus que no reconocí';
      const silent = new Map();
      // Nothing listens: Pro Tools plays nothing (often a side-chain key). Keep the send, on a muted bus.
      const silentBus = async (id) => {
        if (!silent.has(id)) {
          const bus = await session.newBus({ name: nameOf(id) });
          await bus.loadStrip();
          await bus.mute.real.set(1);
          silent.set(id, bus);
          problem(`Ningún auxiliar escucha el bus ${nameOf(id)} en Pro Tools (suele ser un side-chain). Sus envíos entran, con el bus en mute.`);
        }
        return silent.get(id);
      };
      const isOutput = (id) => !id || /^0+$/.test(id) || !!plan.buses.get(id)?.output;
      n = 0;
      for (const t of plan.tracks) {
        stop();
        progress(`Mezcla: ${t.name}`, 0.82 + 0.1 * (n++ / plan.tracks.length));
        const channel = made.get(t.id);
        if (!channel || !t.main) continue;
        await attempt(`Mezcla de ${t.name}`, async () => {
          await channel.loadStrip();
          await channel.outputs.load();
          if (t.main.volume !== 0) await channel.gain.real.set(Math.max(-144, Math.min(12, t.main.volume)));
          if (t.type === 'master') return;
          if (t.main.mute) await channel.mute.real.set(1);
          await setPans(channel.main, t.main.pans);
          const out = listener(t.main.bus);
          if (out && out !== channel) await channel.main.retarget(out.id);
          else if (!out && !isOutput(t.main.bus)) problem(`${t.name}: salía a ${nameOf(t.main.bus)}, que ningún auxiliar escucha. Va a la salida principal.`);
          let i = 0;
          for (const s of t.sends) {
            if (isOutput(s.bus)) { if (plan.buses.has(s.bus)) problem(`${t.name}: no se importó el envío a la salida física ${nameOf(s.bus)}.`); continue; }
            const bus = listener(s.bus) ?? await silentBus(s.bus);
            if (bus === channel) continue;
            const send = channel.outputs.byId(`send_${i++}`);
            if (!send) { problem(`${t.name}: no caben todos los envíos.`); break; }
            await send.retarget(bus.id);
            await send.controls.load();
            await send.gain.real.set(Math.max(-144, Math.min(12, s.volume)));
            if (s.mute) await send.mute.real.set(1);
          }
        });
      }
    }

    // 6. Plugins, last and one by one: a bad one costs only itself.
    if (options.plugins) {
      const jobs = plan.tracks.filter((t) => made.has(t.id)).flatMap((t) => t.inserts.map((p) => ({ t, p })));
      const used = new Map(), skipped = new Map();
      n = 0;
      for (const { t, p } of jobs) {
        stop();
        progress(`Plugin: ${p.name} en ${t.name}`, 0.92 + 0.08 * (n++ / jobs.length));
        const match = options.find(p.name, t.stereo);
        if (!match) { skipped.set(p.name, [...(skipped.get(p.name) ?? []), t.name]); continue; }
        const slot = used.get(t.id) ?? 0;
        if (slot >= MAX_EFFECTS) { problem(`${t.name}: ${p.name} no cabe, LUNA tiene ${MAX_EFFECTS} ranuras.`); continue; }
        await attempt(`${p.name} en ${t.name}`, async () => {
          await made.get(t.id).insert(match.id, `effect_${slot}`);
          used.set(t.id, slot + 1);
          report.plugins++;
        });
      }
      for (const [name, where] of skipped) problem(`Plugin sin equivalente en LUNA: ${name} (${where.join(', ')})`);
    }
    progress('Listo', 1);
    return report;
  }

  async function setPans(output, pans) {
    if (!pans?.length) return;
    const to = (v) => (v + 100) / 200;
    const controls = output.pans;
    if (controls.length === 1) {
      const centre = pans.length > 1 ? (pans[0] + pans[1]) / 2 : pans[0];
      if (centre !== 0) await controls[0].normalized.set(to(centre));
    } else if (pans.length > 1) {
      if (pans[0] !== -100) await controls[0].normalized.set(to(pans[0]));
      if (pans[1] !== 100) await controls[1].normalized.set(to(pans[1]));
    }
  }

  root.AddOnLogic = { plan, locate, build, readWav, joinWav, pluginFinder, pluginReport, pluginKey, fileName };
})(globalThis);
