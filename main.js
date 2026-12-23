// Pro Tools Importer: the page. Finds the session, shows what will come in, runs the import.
const ADD_ON_ID = 'com.juantunix.pro-tools-importer';
const $ = (id) => document.getElementById(id);
const L = AddOnLogic;
const TYPES = { audio: 'Audio', aux: 'Auxiliar', master: 'Master', instrument: 'Instrumento', midi: 'MIDI', folder: 'Carpeta' };

let luna, entries = [], current = null, find = () => null, signal = null;

const picked = (name) => document.querySelector(`input[name=${name}]:checked`).value;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const say = (text) => { $('status').textContent = text; };
function el(tag, text, cls) { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; }

/** Bytes of a file LUNA lets this Add On read. */
async function read(path) {
  const url = await luna.gui.serveMediaFile(ADD_ON_ID, path);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const fail = () => reject(new Error(`no se pudo leer ${L.fileName(path)}`));
    xhr.open('GET', url);
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => (xhr.response?.byteLength ? resolve(xhr.response) : fail());
    xhr.onerror = fail;
    xhr.send();
  });
}

async function listFolder(path) {
  try {
    const { files, truncated } = await luna.gui.listAllFiles(path);
    return { files: files.filter((f) => !f.isDirectory), truncated };
  } catch (e) {
    if (e.code === 'uasrv.not_permitted') throw new Error('LUNA necesita tu permiso para leer esa carpeta. Elígela otra vez y pulsa Permitir.');
    throw e;
  }
}

async function openFolder(path) {
  say('Buscando sesiones…');
  try {
    const { files, truncated } = await listFolder(path);
    entries = files;
    const found = files.filter((f) => /\.ptx$/i.test(f.name) && !/Session File Backups/i.test(f.path));
    const list = found.length ? found : files.filter((f) => /\.ptx$/i.test(f.name));
    list.sort((a, b) => (a.relativePath ?? a.name).localeCompare(b.relativePath ?? b.name, 'es', { numeric: true }));
    $('sessions').replaceChildren(...list.map((f) => { const o = el('option', f.relativePath ?? f.name); o.value = f.path; return o; }));
    $('sessions').hidden = !list.length;
    if (!list.length) { showNothing(); say('No hay sesiones .ptx en esa carpeta.'); return; }
    say(truncated ? 'Carpeta muy grande: elige la de una sola sesión.' : '');
    await openSession(list[0].path);
  } catch (e) { say(e.message); }
}

function showNothing() {
  current = null;
  $('empty').hidden = false;
  for (const id of ['preview', 'right', 'footer']) $(id).hidden = true;
}

async function openSession(path) {
  say('Leyendo sesión…');
  try {
    const plan = L.plan(PTX.parse(await read(path)));
    current = { path, name: L.fileName(path).replace(/\.ptx$/i, ''), plan, located: L.locate(plan, entries, path) };
    say('');
    render();
  } catch (e) { showNothing(); say(e.message); }
}

function render() {
  const { plan, located, name } = current;
  $('empty').hidden = true;
  for (const id of ['preview', 'right', 'footer']) $(id).hidden = false;
  $('summary').replaceChildren(el('b', name), el('div', `${plural(plan.tracks.length, 'pista', 'pistas')} · ${plural(plan.clipCount, 'clip', 'clips')} · ${plan.bpm} BPM · ${plan.rate / 1000} kHz`));
  const withPlugins = picked('plugins') === 'yes';
  $('tracks').replaceChildren(...plan.tracks.map((t) => {
    const row = el('tr'), plugins = el('td');
    t.inserts.forEach((p, i) => { if (i) plugins.append(', '); plugins.append(el('span', p.name, withPlugins && find(p.name, t.stereo) ? '' : 'no')); });
    row.append(el('td', t.name), el('td', TYPES[t.type] ?? t.type), el('td', t.type === 'audio' ? t.clips.length : '', 'n'),
      el('td', t.main ? (t.main.mute ? 'Mute' : `${t.main.volume.toFixed(1)} dB`) : '', 'n'), plugins);
    return row;
  }));
  const { ready, missing } = L.pluginReport(plan, find);
  const total = ready.size + missing.size;
  $('pluginHint').textContent = !total ? 'Esta sesión no usa plugins.'
    : `${ready.size} de ${total} plugins están en LUNA. Se cargan con sus ajustes de fábrica: los de Pro Tools no se pueden traspasar.`;
  $('foldersRow').hidden = !plan.tracks.some((t) => t.isFolder);
  const notes = plan.notes.map((n) => el('div', n, 'note'));
  if (located.missing.length) notes.unshift(el('div', `Faltan ${plural(located.missing.length, 'archivo', 'archivos')} de audio: ${located.missing.slice(0, 8).join(', ')}${located.missing.length > 8 ? '…' : ''}`, 'note bad'));
  $('more').hidden = !located.missing.length;
  $('notes').replaceChildren(...notes);
  $('progressText').textContent = '';
  setBar(0);
  renderTarget();
}

function renderTarget() {
  const open = luna.sessions.current();
  const radio = document.querySelector('input[name=target][value=open]');
  radio.disabled = !open;
  if (!open && radio.checked) document.querySelector('input[name=target][value=new]').checked = true;
  $('targetHint').textContent = picked('target') === 'open' ? 'Se añade a lo que ya tienes y cambia el tempo de la sesión.'
    : open ? `LUNA cerrará “${open.name.value ?? 'la sesión actual'}”. Guárdala antes.` : '';
}

const setBar = (f) => { $('bar').firstElementChild.style.transform = `scaleX(${f})`; };

function busy(on) {
  for (const e of document.querySelectorAll('header button, header select, #right input, #right button')) e.disabled = on;
  $('import').disabled = on;
  $('cancel').hidden = !on;
  if (!on) renderTarget();
}

async function runImport() {
  const { plan, located, name } = current;
  const options = { mix: $('mix').checked, fades: $('fades').checked, folders: $('folders').checked, plugins: picked('plugins') === 'yes', find };
  signal = { cancelled: false };
  busy(true);
  try {
    let session;
    if (picked('target') === 'new') {
      $('progressText').textContent = 'Creando sesión…';
      session = await luna.sessions.create({ name, timeoutMs: 60000 });
    } else session = luna.sessions.current();
    await session.ready();
    const report = await L.build(session, plan, located, { read }, options, (text, f) => { $('progressText').textContent = text; setBar(f); }, signal);
    $('progressText').textContent = `Listo: ${plural(report.tracks, 'pista', 'pistas')}, ${plural(report.clips, 'clip', 'clips')}, ${plural(report.fades, 'fade', 'fades')}${options.plugins ? `, ${plural(report.plugins, 'plugin', 'plugins')}` : ''}. Guarda la sesión en LUNA.`;
    $('notes').replaceChildren(...report.problems.map((p) => el('div', p, 'note bad')), ...plan.notes.map((p) => el('div', p, 'note')));
  } catch (e) {
    $('progressText').textContent = e.message;
  } finally { busy(false); }
}

async function pickFolder(title) {
  const [folder] = await luna.gui.chooseFolders({ title });
  return folder;
}

async function start() {
  for (;;) {
    try { luna = await Luna.connect({ requestTimeoutMs: 60000 }); break; } catch (e) {
      say(e instanceof Luna.NotRunning ? 'Esperando a LUNA…' : e.message);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  Luna.bindShortcuts(luna);
  await luna.sessions.ready();
  luna.sessions.focused.onChange(() => { if (current) renderTarget(); });
  if (!(await luna.gui.available())) { say('Abre este complemento dentro de LUNA.'); $('choose').disabled = true; return; }
  say('');

  $('choose').onclick = async () => { const f = await pickFolder('Carpeta de la sesión de Pro Tools'); if (f) await openFolder(f); };
  $('sessions').onchange = () => openSession($('sessions').value);
  $('more').onclick = async () => {
    const f = await pickFolder('Carpeta con el audio que falta');
    if (!f) return;
    try { entries = [...entries, ...(await listFolder(f)).files]; current.located = L.locate(current.plan, entries, current.path); render(); } catch (e) { say(e.message); }
  };
  $('import').onclick = runImport;
  $('cancel').onclick = () => { if (signal) { signal.cancelled = true; $('progressText').textContent = 'Cancelando…'; } };
  for (const e of document.querySelectorAll('input[name=plugins]')) e.onchange = render;
  for (const e of document.querySelectorAll('input[name=target]')) e.onchange = renderTarget;
  if (Luna.canDropPaths()) Luna.onPathDrop({ drop: ({ paths }) => {
    if (!paths[0] || $('choose').disabled) return;
    if (/\.ptx$/i.test(paths[0])) say('Arrastra la carpeta de la sesión, no el .ptx, para que LUNA pueda leer también el audio.');
    else void openFolder(paths[0]);
  } });

  await luna.plugins.load();
  find = L.pluginFinder(luna.plugins.items.map((p) => ({ id: p.id, name: p.name.value, installed: p.installed.value })));
  if (current) render();
}

start();
