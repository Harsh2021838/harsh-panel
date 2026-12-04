// Pack: planning, lossless trimming, copying and the report. Runs in the panel (Node), not in Premiere.
import { nodeRequire } from "../../host.js";
const fs = nodeRequire("fs");
const path = nodeRequire("path");
const os = nodeRequire("os");
const cp = nodeRequire("child_process");

const TICKS = 254016000000;

const EXT = {
  video: ['mp4', 'mov', 'm4v', 'mxf', 'mts', 'm2ts', 'mkv', 'avi', 'webm', 'mpg', 'mpeg', '3gp', 'braw', 'r3d', 'crm', 'ari', 'insv'],
  audio: ['wav', 'mp3', 'aif', 'aiff', 'm4a', 'aac', 'flac', 'ogg', 'bwf'],
  graphics: ['png', 'jpg', 'jpeg', 'tif', 'tiff', 'psd', 'ai', 'eps', 'gif', 'svg', 'bmp', 'exr', 'dpx', 'webp', 'heic', 'tga', 'mogrt'],
  ae: ['aep', 'aepx'],
};
// Containers ffmpeg can stream-copy cleanly and Premiere reads back without fuss
const TRIMMABLE = ['mp4', 'mov', 'm4v'];
// Codecs where every frame is a keyframe: cut on the exact frame
const INTRA = ['prores', 'dnxhd', 'mjpeg', 'cfhd', 'v210', 'rawvideo', 'png', 'qtrle', 'hap', 'r210', 'v410'];
const IMAGE_SEQ_EXT = ['png', 'jpg', 'jpeg', 'tif', 'tiff', 'exr', 'dpx', 'tga', 'bmp'];

function ext(p) { return path.extname(p).slice(1).toLowerCase(); }
function category(p) {
  const e = ext(p);
  if (EXT.video.includes(e)) return 'Footage';
  if (EXT.audio.includes(e)) return 'Audio';
  if (EXT.graphics.includes(e)) return 'Graphics';
  if (EXT.ae.includes(e)) return 'After Effects';
  return 'Other';
}

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return (n / Math.pow(1024, i)).toFixed(i ? 1 : 0) + ' ' + u[i];
}
function fmtTime(s) {
  s = Math.max(0, s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = (s % 60).toFixed(2);
  return (h ? h + ':' : '') + String(m).padStart(2, '0') + ':' + sec.padStart(5, '0');
}

// ---------- ffmpeg ----------
function findFFmpeg(extra) {
  const home = os.homedir();
  const dirs = [];
  if (extra) dirs.push(path.dirname(extra));
  dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin',
    '/Applications/Shutter Encoder.app/Contents/Resources/Library',
    path.join(home, 'Applications/Shutter Encoder.app/Contents/Resources/Library'),
    path.join(home, 'Shutter Encoder/Shutter Encoder.app/Contents/Resources/Library'));
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    dirs.push(path.join(pf, 'ffmpeg', 'bin'), 'C:\\ffmpeg\\bin', path.join(pf, 'Shutter Encoder', 'Library'));
    (process.env.PATH || '').split(';').forEach((d) => d && dirs.push(d));
  } else {
    (process.env.PATH || '').split(':').forEach((d) => d && dirs.push(d));
  }
  const exe = process.platform === 'win32' ? '.exe' : '';
  for (const d of dirs) {
    const ff = path.join(d, 'ffmpeg' + exe), fp = path.join(d, 'ffprobe' + exe);
    if (fs.existsSync(ff) && fs.existsSync(fp)) return { ffmpeg: ff, ffprobe: fp };
  }
  return null;
}

function run(bin, args, signal) {
  return new Promise((resolve) => {
    const p = cp.spawn(bin, args);
    if (signal) { if (!signal.children) signal.children = new Set(); signal.children.add(p); }
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; if (err.length > 200000) err = err.slice(-100000); });
    p.on('error', (e) => resolve({ code: -1, out, err: String(e) }));
    p.on('close', (code) => { if (signal && signal.children) signal.children.delete(p); resolve({ code, out, err }); });
  });
}

const probeCache = new Map(), kfCache = new Map();
function stamp(file) { try { const st = fs.statSync(file); return file + '|' + st.size + '|' + st.mtimeMs; } catch (e) { return file; } }
async function probeOnce(ff, file) {
  const k = stamp(file);
  if (!probeCache.has(k)) probeCache.set(k, await probe(ff, file));
  return probeCache.get(k);
}
async function probe(ff, file) {
  const r = await run(ff.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  if (r.code !== 0) return null;
  try {
    const j = JSON.parse(r.out);
    const v = (j.streams || []).find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
    const dur = parseFloat((v && v.duration) || (j.format && j.format.duration) || '0');
    let fps = 0;
    if (v && v.r_frame_rate) { const [a, b] = v.r_frame_rate.split('/').map(Number); if (a && b) fps = a / b; }
    return {
      duration: dur,
      start: parseFloat((v && v.start_time) || '0') || 0,
      codec: v ? v.codec_name : null,
      fps,
      hasVideo: !!v,
      audio: (j.streams || []).filter((s) => s.codec_type === 'audio').map((s) => s.codec_name || ''),
    };
  } catch (e) { return null; }
}

// Latest keyframe at or before `rel` seconds (relative to the first frame)
async function keyframeBefore(ff, file, info, rel) {
  if (rel <= 0) return 0;
  if (INTRA.includes(info.codec) && info.fps) return Math.floor(rel * info.fps + 1e-6) / info.fps;
  const k = stamp(file) + '@' + rel.toFixed(3);
  if (!kfCache.has(k)) kfCache.set(k, await keyframeScan(ff, file, info, rel));
  return kfCache.get(k);
}
async function keyframeScan(ff, file, info, rel) {
  for (const win of [30, 120, Infinity]) {
    const absTarget = info.start + rel;
    const from = win === Infinity ? 0 : Math.max(0, absTarget - win);
    const r = await run(ff.ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey',
      '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', '-read_intervals', from + '%' + (absTarget + 0.5), file]);
    const kfs = r.out.split(/\s+/).map(parseFloat).filter((x) => !isNaN(x) && x <= absTarget + 1e-6);
    if (kfs.length) return Math.max(0, Math.max(...kfs) - info.start);
  }
  return 0;
}

// ---------- planning ----------
function imageSequence(p) {
  const e = ext(p);
  if (!IMAGE_SEQ_EXT.includes(e)) return null;
  const base = path.basename(p);
  const m = base.match(/^(.*?)(\d+)(\.[^.]+)$/);
  if (!m) return null;
  const [, prefix, digits, dotExt] = m;
  let names;
  try { names = fs.readdirSync(path.dirname(p)); } catch (e2) { return null; }
  const re = new RegExp('^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\d{' + digits.length + '}' + dotExt.replace('.', '\\.') + '$', 'i');
  const frames = names.filter((n) => re.test(n)).sort();
  return frames.length > 1 ? { prefix: prefix.replace(/[_\-. ]+$/, '') || 'sequence', frames } : null;
}

function uniqueName(taken, dir, name) {
  const e = path.extname(name), b = path.basename(name, e);
  let n = name, i = 2;
  while (taken.has(path.join(dir, n).toLowerCase())) n = b + '_' + (i++) + e;
  taken.add(path.join(dir, n).toLowerCase());
  return n;
}

// Split modes: 'far' splits a clip where 20s or more goes unused, 'tight' at every gap of 2s or more.
const SPLIT = { far: { gap: 20, max: 8 }, tight: { gap: 2, max: 40 } };
const SPLIT_PAD = 0.5; // extra tail on each part of a split clip, so the join never touches a used frame

// Used spans -> the stretches worth keeping. Uses closer than the gap (after handles) stay together.
function groupSpans(spans, handles, mode) {
  const SPLIT_GAP = mode.gap, MAX_PIECES = mode.max;
  const sorted = spans.map((x) => [Math.min(x[0], x[1]), Math.max(x[0], x[1])]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const sp of sorted) {
    const last = out[out.length - 1];
    if (last && sp[0] - last[1] < SPLIT_GAP + 2 * handles) last[1] = Math.max(last[1], sp[1]);
    else out.push([sp[0], sp[1]]);
  }
  while (out.length > MAX_PIECES) { // too many parts: close the smallest gaps
    let k = 1;
    for (let i = 2; i < out.length; i++) if (out[i][0] - out[i - 1][1] < out[k][0] - out[k - 1][1]) k = i;
    out[k - 1][1] = out[k][1];
    out.splice(k, 1);
  }
  return out;
}

/** Where things go inside the archive folder, for a layout. 'studio' = 01_Asset / 02_Raw / 03_PP. */
function archiveDirs(root, layout) {
  if (layout === 'studio') {
    const pp = path.join(root, '03_PP');
    return { project: pp, report: path.join(pp, 'Report'), asset: path.join(root, '01_Asset'), raw: path.join(root, '02_Raw'), proxies: path.join(root, '01_Asset', 'Proxies') };
  }
  const media = path.join(root, 'Media');
  return { project: path.join(root, 'Project'), report: path.join(root, 'Report'), asset: media, raw: media, proxies: path.join(media, 'Proxies') };
}
const inRawFolder = (p) => path.dirname(p).split(/[\\/]/).some((seg) => /^(\d+[ _-]*)?raw( files?| footage)?$/i.test(seg));

/** Chosen sequences plus everything nested inside them. */
function withNested(scan, chosen) {
  const byId = new Map(scan.seqs.map((q) => [q.id, q]));
  const out = new Set();
  const add = (id) => { if (out.has(id) || !byId.has(id)) return; out.add(id); byId.get(id).nested.forEach(add); };
  (chosen || scan.seqs.map((q) => q.id)).forEach(add);
  return out;
}

/** What Premiere reported -> items with `used` filled in from the chosen sequences only. */
function resolveUsage(scan, chosen) {
  const ids = withNested(scan, chosen);
  const use = new Map();
  let clips = 0;
  for (const q of scan.seqs) {
    if (!ids.has(q.id)) continue;
    clips += q.clips;
    for (const u of q.uses) {
      let g = use.get(u.path);
      if (!g) { g = { min: Infinity, max: -Infinity, count: 0, seqs: [], spans: [], tracks: [], speed: false }; use.set(u.path, g); }
      for (const sp of u.spans) { g.spans.push(sp); g.min = Math.min(g.min, sp[0]); g.max = Math.max(g.max, sp[1]); g.count++; }
      if (!g.seqs.includes(q.name)) g.seqs.push(q.name);
      u.tracks.forEach((t) => { if (!g.tracks.includes(t)) g.tracks.push(t); });
      g.speed = g.speed || u.speed;
    }
  }
  return { ids: Array.from(ids), sequences: ids.size, clips, items: scan.items.map((it) => ({ ...it, used: use.get(it.path) || null })) };
}

/** Files an After Effects project points at (footage, images, audio) that are on this computer. */
function aepFootage(file) {
  try {
    if (fs.statSync(file).size > 300 * 1024 * 1024) return [];
    const text = fs.readFileSync(file).toString('utf8');
    const seen = new Set(), out = [];
    const re = /"fullpath":"((?:[^"\\]|\\.)*)"/g;
    let m;
    while ((m = re.exec(text))) {
      let p;
      try { p = JSON.parse('"' + m[1] + '"'); } catch (e) { continue; }
      if (!p || seen.has(p)) continue;
      seen.add(p);
      try { const st = fs.statSync(p); if (st.isFile()) out.push({ path: p, size: st.size }); } catch (e) {}
    }
    return out;
  } catch (e) { return []; }
}

const cleanName = (n) => String(n).replace(/[\/\\:*?"<>|]/g, '-').replace(/^\.+/, '').trim() || 'file';
function commonDir(dirs) {
  if (!dirs.length) return '';
  let parts = dirs[0].split(path.sep);
  for (const d of dirs) {
    const q = d.split(path.sep);
    let i = 0;
    while (i < parts.length && i < q.length && parts[i] === q[i]) i++;
    parts = parts.slice(0, i);
  }
  return parts.join(path.sep) || path.sep;
}

/**
 * items: [{name, path, bin, offline, proxy, used:{min,max,count,seqs,spans,tracks,speed}|null}]
 * opts: {handles, trim, split:'off'|'far'|'tight', whole:{path:true}, proxies, aeFootage, rename, layout, includeUnused}
 * (old) items: [{name, path, bin, offline, used:{min,max,count,seqs,spans}|null}] from host.jsx
 * opts: {handles, trim, organize, includeUnused}
 */
async function buildPlan(items, opts, ff, onProgress, signal) {
  // merge project items that point at the same file
  const byPath = new Map();
  for (const it of items) {
    let g = byPath.get(it.path);
    if (!g) { g = { path: it.path, names: [], used: null, offline: false, bin: it.bin || '', proxy: '' }; byPath.set(it.path, g); }
    g.names.push(it.name);
    if (it.proxy && !g.proxy) g.proxy = it.proxy;
    if (it.can === false) g.locked = true;
    g.offline = g.offline || it.offline;
    if (it.used) {
      if (g.used) continue; // same file, same usage: resolveUsage already merged it per path
      g.used = { min: it.used.min, max: it.used.max, count: 0, seqs: [], spans: [], tracks: it.used.tracks || [], speed: !!it.used.speed };
      if (it.used.spans) g.used.spans = g.used.spans.concat(it.used.spans);
      g.used.min = Math.min(g.used.min, it.used.min);
      g.used.max = Math.max(g.used.max, it.used.max);
      g.used.count += it.used.count;
      for (const s of it.used.seqs) if (!g.used.seqs.includes(s)) g.used.seqs.push(s);
    }
  }

  const plan = [];
  let i = 0;
  for (const g of byPath.values()) {
    if (signal && signal.stopped) throw new Error('Stopped.');
    onProgress && onProgress(++i, byPath.size, path.basename(g.path));
    const e = { src: g.path, name: path.basename(g.path), names: g.names, bin: g.bin, category: category(g.path), used: g.used, action: 'copy', size: 0, estSize: 0, note: '' };
    if (opts.rename && g.names[0]) {
      const x = path.extname(g.path), n = cleanName(g.names[0]);
      e.outName = n.toLowerCase().endsWith(x.toLowerCase()) ? n : n + x;
    }
    plan.push(e);

    const seq = imageSequence(g.path);
    if (!fs.existsSync(g.path)) { e.action = 'missing'; e.note = 'File not found on disk — left as is'; continue; }
    if (!g.used && !opts.includeUnused) { e.action = 'skip'; e.note = 'Not used in any sequence'; e.size = fs.statSync(g.path).size; continue; }

    if (seq) {
      e.action = 'sequence';
      e.frames = seq.frames;
      e.seqPrefix = seq.prefix;
      e.size = seq.frames.reduce((s, f) => { try { return s + fs.statSync(path.join(path.dirname(g.path), f)).size; } catch (x) { return s; } }, 0);
      e.estSize = e.size;
      e.note = seq.frames.length + ' frames';
      continue;
    }

    e.size = fs.statSync(g.path).size;
    e.estSize = e.size;
    if (g.locked) {
      // Premiere won't let a script point these at a new file: copy them along, leave the link alone.
      e.locked = true;
      e.mgt = ext(g.path) === 'aegraphic';
      if (e.mgt) e.category = 'Graphics';
      e.note = (e.mgt ? 'Motion graphics template media' : 'After Effects linked comp' + (g.names.length > 1 ? 's (' + g.names.length + ')' : ''))
        + ': copied into the archive, but the archive project still points at the original (Premiere does not let scripts relink these)';
    }
    if (opts.aeFootage !== false && e.category === 'After Effects') {
      e.aeFiles = aepFootage(g.path).filter((x) => x.path !== g.path && EXT.ae.indexOf(ext(x.path)) < 0);
    }
    if (opts.proxies && g.proxy && fs.existsSync(g.proxy)) {
      e.proxy = g.proxy;
      e.extra = (e.extra || 0) + fs.statSync(g.proxy).size;
    }
    if (!opts.trim || !g.used || e.category !== 'Footage' || !TRIMMABLE.includes(ext(g.path))) {
      if (opts.trim && g.used && e.category === 'Footage') e.note = '.' + ext(g.path) + ' is copied whole (not safe to stream-trim)';
      continue;
    }

    const info = await probeOnce(ff, g.path);
    if (!info || !info.hasVideo || !info.duration) { e.note = 'Could not read with ffprobe — copied whole'; continue; }
    e.info = info;
    e.duration = info.duration;
    e.canTrim = true;
    if (g.used.speed) { e.canTrim = false; e.note = 'Has speed-changed or reversed clips, copied whole to be safe'; continue; }
    if (e.proxy) { e.canTrim = false; e.note = 'Copied whole with its proxy (a trimmed clip would no longer match the proxy)'; continue; }
    const h = Math.max(0, Number(opts.handles) || 0);
    const spans = g.used.spans && g.used.spans.length ? g.used.spans : [[g.used.min, g.used.max]];
    const pcm = info.audio.filter((c) => c.indexOf('pcm_') === 0).length;
    const mode = SPLIT[opts.split === false ? 'off' : opts.split === true || opts.split == null ? 'far' : opts.split];
    const canSplit = mode && (pcm === 0 || pcm === info.audio.length);
    const groups = canSplit ? groupSpans(spans, h, mode) : [[g.used.min, g.used.max]];
    // each piece starts on the keyframe at or before its first used frame (minus handles)
    const pieces = [];
    for (const [a, b] of groups) {
      const start = await keyframeBefore(ff, g.path, info, Math.max(0, a - h));
      const end = Math.min(info.duration, b + h + (groups.length > 1 ? SPLIT_PAD : 0));
      const last = pieces[pieces.length - 1];
      if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
      else pieces.push({ start, end });
    }
    const keep = pieces.reduce((t, x) => t + (x.end - x.start), 0);
    e.keepStart = pieces[0].start; e.keepEnd = pieces[pieces.length - 1].end;
    if (keep / info.duration > 0.85) { e.canTrim = false; e.note = 'Uses ' + Math.round(keep / info.duration * 100) + '% of the clip, copied whole'; continue; }
    e.trimSize = Math.round(e.size * keep / info.duration);
    const vt = (g.used.tracks || []).filter((t) => t.charAt(0) === 'V');
    const broll = vt.length > 0 && vt.indexOf('V1') < 0; // only ever sits above V1
    const picked = opts.whole && Object.prototype.hasOwnProperty.call(opts.whole, g.path) ? opts.whole[g.path] : null;
    if (picked === true || (picked === null && opts.wholeBroll && broll)) {
      e.whole = true;
      e.note = (picked === true ? 'Kept whole (your choice)' : 'B-roll, kept whole') + ', so its timing can still be changed';
      continue;
    }
    e.action = 'trim';
    e.pieces = pieces;
    e.trimStart = pieces[0].start;
    e.trimEnd = pieces[pieces.length - 1].end;
    e.estSize = Math.round(e.size * keep / info.duration);
    e.note = pieces.length > 1
      ? 'Keeps ' + pieces.length + ' parts (' + fmtTime(keep) + ' of ' + fmtTime(info.duration) + '), joined into one file'
      : 'Keeps ' + fmtTime(pieces[0].start) + ' \u2013 ' + fmtTime(pieces[0].end) + ' of ' + fmtTime(info.duration);
    if (g.proxy && !opts.proxies) e.note += ' \u00b7 its proxy would no longer match, so Pack detaches it in the archive copy';
  }
  // Footage inside After Effects projects. A file Premiere also packs is not copied twice, and it
  // is kept whole there, because the comp may use parts of it the timeline doesn't.
  const bySrc = new Map(plan.map((e) => [e.src, e]));
  for (const e of plan) {
    if (!e.aeFiles || e.action === 'missing' || e.action === 'skip') continue;
    const base = path.dirname(e.src);
    let own = 0, shared = 0;
    for (const x of e.aeFiles) {
      const o = bySrc.get(x.path);
      if (o && o !== e && o.action !== 'missing' && o.action !== 'skip') {
        x.shared = true; shared++;
        if (o.action === 'trim') {
          o.action = 'copy'; o.estSize = o.size; o.canTrim = false; o.pieces = null;
          o.note = 'Kept whole: the After Effects project ' + e.name + ' uses it too';
        } else if (o.canTrim) { o.canTrim = false; }
        continue;
      }
      const rel = path.relative(base, x.path);
      x.rel = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : '';
      own++;
      e.extra = (e.extra || 0) + x.size;
    }
    const own2 = e.aeFiles.filter((x) => !x.shared);
    const bit = own ? own + ' file' + (own === 1 ? '' : 's') + ' used inside this After Effects project come along' + (shared ? ' (' + shared + ' more are already in the archive)' : '') : shared ? 'Its ' + shared + ' footage file' + (shared === 1 ? ' is' : 's are') + ' already in the archive' : 'No footage files found inside this project';
    e.note = e.note ? e.note + ' \u00b7 ' + bit : bit;
    e.aeFiles = own2;
  }
  for (const e of plan) if (e.extra && e.action !== 'missing' && e.action !== 'skip') { e.size += e.extra; e.estSize += e.extra; }
  // Raw = the client's original recording: anything kept in a folder called "raw". If the project
  // has no such folder, it is the footage that fills most of V1 (the main camera).
  const media = plan.filter((e) => (e.category === 'Footage' || e.category === 'Audio') && e.action !== 'missing' && e.action !== 'skip');
  const byFolder = media.filter((e) => inRawFolder(e.src));
  let raws = byFolder;
  if (!raws.length) {
    const usedFor = (e) => (e.used.spans || []).reduce((t, x) => t + Math.abs(x[1] - x[0]), 0);
    const onV1 = media.filter((e) => e.category === 'Footage' && e.used && (e.used.tracks || []).indexOf('V1') >= 0);
    const top = Math.max(0, ...onV1.map(usedFor));
    raws = top > 0 ? onV1.filter((e) => usedFor(e) >= top * 0.5) : [];
  }
  raws.forEach((e) => { e.raw = true; });
  return plan;
}

function summarize(plan) {
  const s = { files: plan.length, trim: 0, copy: 0, missing: 0, skip: 0, before: 0, after: 0 };
  for (const e of plan) {
    if (e.action === 'trim') s.trim++;
    else if (e.action === 'copy' || e.action === 'sequence') s.copy++;
    else if (e.action === 'missing') s.missing++;
    else if (e.action === 'skip') s.skip++;
    if (e.action !== 'missing' && e.action !== 'skip') { s.before += e.size; s.after += e.estSize; }
  }
  return s;
}

// ---------- execution ----------
const STOPPED = 'Stopped. Files already written stay in the archive folder; your project was not changed.';

/** Stop everything that's running: no new files start, running ffmpeg processes are ended. */
function stopAll(signal) {
  if (!signal) return;
  signal.stopped = true;
  if (signal.children) signal.children.forEach((p) => { try { p.kill('SIGTERM'); } catch (e) {} });
}

// One decoded frame, as a checksum. `t` is seconds from the start of the file.
async function frameHash(ff, file, t) {
  const r = await run(ff.ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', '-ss', Math.max(0, t).toFixed(6), '-i', file,
    '-an', '-frames:v', '1', '-vf', 'scale=96:-2', '-pix_fmt', 'rgb24', '-f', 'md5', '-']);
  const m = /MD5=([0-9a-f]+)/.exec(r.out);
  return m ? m[1] : null;
}

function cutArgs(src, start, len, dest, videoOnly) {
  return ['-hide_banner', '-nostdin', '-y', '-v', 'error',
    '-ss', start.toFixed(6), '-i', src, '-t', len.toFixed(6)]
    .concat(videoOnly ? ['-map', '0:v:0'] : ['-map', '0:v?', '-map', '0:a?'])
    .concat(['-c', 'copy', '-map_metadata', '0', '-avoid_negative_ts', 'disabled', dest]);
}

// Trim one stretch. Resolves to its video duration, or throws with the reason.
async function cutPiece(e, piece, dest, ff, signal, videoOnly) {
  const r = await run(ff.ffmpeg, cutArgs(e.src, piece.start, piece.end - piece.start, dest, videoOnly), signal);
  if (signal && signal.stopped) throw new Error(STOPPED);
  const check = r.code === 0 ? await probe(ff, dest) : null;
  // video must start exactly at 0 so Premiere's clip times line up
  if (!check || !check.duration || check.duration < (piece.end - piece.start) - 1.0 || Math.abs(check.start) > 0.001) {
    throw new Error(r.err.trim().split('\n').pop() || 'bad output');
  }
  return check.duration;
}

// Trim e into e.dest. One part: a straight cut. Several parts: cut the picture of each part, join
// those, lay the sound for the same stretches underneath (taken straight from the original so it
// stays in sync), then check a frame from every part against the original before trusting it.
async function trimFile(e, ff, signal) {
  const pieces = e.pieces && e.pieces.length ? e.pieces : [{ start: e.trimStart, end: e.trimEnd }];
  e._parts = [];
  try {
    if (pieces.length === 1) {
      await cutPiece(e, pieces[0], e.dest, ff, signal);
      e.map = [{ start: pieces[0].start, end: pieces[0].end, at: 0 }];
      return;
    }
    const ex = path.extname(e.dest), stem = e.dest.slice(0, -ex.length || undefined);
    const map = [];
    let at = 0;
    for (let i = 0; i < pieces.length; i++) {
      const part = stem + '.part' + (i + 1) + ex;
      e._parts.push(part);
      const dur = await cutPiece(e, pieces[i], part, ff, signal, true);
      map.push({ start: pieces[i].start, end: pieces[i].end, at });
      at += dur;
      pieces[i]._dur = dur;
    }
    const list = stem + '.parts.txt', alist = stem + '.parts-a.txt';
    const q = (p) => "'" + p.replace(/'/g, "'\\''") + "'";
    fs.writeFileSync(list, 'ffconcat version 1.0\n' + pieces.map((x, i) => 'file ' + q(e._parts[i]) + '\nduration ' + x._dur.toFixed(6)).join('\n') + '\n');
    fs.writeFileSync(alist, 'ffconcat version 1.0\n' + pieces.map((x) => 'file ' + q(e.src) + '\ninpoint ' + x.start.toFixed(6) + '\noutpoint ' + (x.start + x._dur).toFixed(6)).join('\n') + '\n');
    e._parts.push(list, alist);
    const head = ['-hide_banner', '-nostdin', '-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list];
    const audio = (e.info && e.info.audio) || [];
    let args;
    if (audio.length && audio[0].indexOf('pcm_') === 0) {
      // Uncompressed sound has no per-packet timing, so it is rebuilt sample for sample (same
      // PCM format, nothing lost) to keep every part exactly in sync.
      args = head.slice();
      pieces.forEach((x) => { args.push('-ss', x.start.toFixed(6), '-t', x._dur.toFixed(6), '-i', e.src); });
      const fc = audio.map((c, j) => pieces.map((x, i) => '[' + (i + 1) + ':a:' + j + ']').join('') + 'concat=n=' + pieces.length + ':v=0:a=1[a' + j + ']').join(';');
      args.push('-filter_complex', fc, '-map', '0:v:0');
      audio.forEach((c, j) => { args.push('-map', '[a' + j + ']', '-c:a:' + j, c); });
      args.push('-c:v', 'copy', '-avoid_negative_ts', 'disabled', e.dest);
    } else {
      args = head.concat(['-f', 'concat', '-safe', '0', '-i', alist,
        '-map', '0:v:0', '-map', '1:a?', '-c', 'copy', '-copyts', '-avoid_negative_ts', 'disabled', e.dest]);
    }
    const r = await run(ff.ffmpeg, args, signal);
    if (signal && signal.stopped) throw new Error(STOPPED);
    const check = r.code === 0 ? await probe(ff, e.dest) : null;
    if (!check || Math.abs(check.start) > 0.001 || check.duration < at - 1.0) throw new Error(r.err.trim().split('\n').pop() || 'join failed');
    // proof: a frame from the middle of every part must be the same picture in both files
    const fd = e.info && e.info.fps ? 1 / e.info.fps : 0.04;
    for (const m of map) {
      const mid = m.start + Math.floor(((m.end - m.start) / 2) / fd) * fd + fd / 2;
      const [x, y] = await Promise.all([frameHash(ff, e.src, mid), frameHash(ff, e.dest, mid - m.start + m.at)]);
      if (signal && signal.stopped) throw new Error(STOPPED);
      if (!x || x !== y) throw new Error('joined file did not match the original');
    }
    e.map = map;
  } finally {
    for (const p of e._parts) { try { fs.unlinkSync(p); } catch (x) {} }
    e._parts = [];
  }
}

// One file: trim (falls back to a whole copy if the trim isn't clean), copy, or copy an image sequence.
async function packOne(e, ff, signal) {
  if (e.action === 'sequence') {
    fs.mkdirSync(e.seqDir, { recursive: true });
    const srcDir = path.dirname(e.src);
    for (const f of e.frames) {
      if (signal && signal.stopped) throw new Error(STOPPED);
      await fs.promises.copyFile(path.join(srcDir, f), path.join(e.seqDir, f));
    }
    e.finalSize = e.size;
    e.done = true;
    return;
  }
  if (e.action === 'trim') {
    try {
      await trimFile(e, ff, signal);
      e.finalSize = fs.statSync(e.dest).size;
      e.done = true;
      return;
    } catch (err) {
      try { fs.unlinkSync(e.dest); } catch (x) {}
      if (signal && signal.stopped) throw err;
      e.note += ' · trim failed (' + String(err.message || err) + '), copied whole instead';
      e.action = 'copy';
      e.map = null;
    }
  }
  await fs.promises.copyFile(e.src, e.dest);
  e.finalSize = e.size;
  e.done = true;
}

function sizeOf(p) { try { return fs.statSync(p).size; } catch (e) { return 0; } }

/** Free bytes on the drive that holds `dir`, or null if it can't be read. */
function freeSpace(dir) {
  try {
    if (fs.statfsSync) { const st = fs.statfsSync(dir); return Number(st.bavail) * Number(st.bsize); }
  } catch (e) {}
  try {
    if (process.platform === 'win32') return null;
    const out = cp.execFileSync('df', ['-Pk', dir], { encoding: 'utf8' }).trim().split('\n').pop().trim().split(/\s+/);
    const kb = Number(out[3]);
    return isFinite(kb) ? kb * 1024 : null;
  } catch (e) { return null; }
}

/**
 * Pack every file, `opts.parallel` at a time (default 3). Biggest files start first so the slow
 * ones overlap. onProgress({done, total, active:[{name, action}], frac, bytes, bytesTotal, speed, eta}).
 */
async function execute(plan, root, opts, ff, onProgress, signal) {
  const D = archiveDirs(root, opts.layout);
  const mediaRoot = D.asset;
  const taken = new Set();
  const work = plan.filter((e) => ['trim', 'copy', 'sequence'].includes(e.action));

  // Names are decided up front, in plan order, so running in parallel never changes them.
  const layout = opts.layout || (opts.organize === false ? 'flat' : 'type');
  const root0 = layout === 'disk' ? commonDir(work.map((e) => path.dirname(e.src))) : '';
  for (const e of work) {
    let dir = mediaRoot;
    if (layout === 'studio') dir = e.category === 'After Effects' ? D.project : e.raw ? D.raw : path.join(D.asset, e.category);
    else if (layout === 'type') dir = path.join(mediaRoot, e.category);
    else if (layout === 'bins') dir = path.join(mediaRoot, ...String(e.bin || '').split('/').filter(Boolean).map(cleanName));
    else if (layout === 'disk') { const rel = path.relative(root0, path.dirname(e.src)); dir = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? path.join(mediaRoot, rel) : mediaRoot; }
    fs.mkdirSync(dir, { recursive: true });
    if (e.mgt) { // where Premiere itself keeps template media: next to the project file
      dir = path.join(D.project, 'Motion Graphics Template Media', cleanName(path.basename(path.dirname(e.src))));
      fs.mkdirSync(dir, { recursive: true });
    }
    if (e.action === 'sequence') {
      e.seqDir = path.join(dir, uniqueName(taken, dir, e.seqPrefix + '_seq'));
      e.dest = path.join(e.seqDir, path.basename(e.src));
    } else {
      e.dest = path.join(dir, uniqueName(taken, dir, e.locked ? e.name : e.outName || e.name));
    }
    if (e.proxy) {
      const pdir = D.proxies;
      fs.mkdirSync(pdir, { recursive: true });
      e.proxyDest = path.join(pdir, uniqueName(taken, pdir, path.basename(e.proxy)));
    }
    if (e.aeFiles && e.aeFiles.length) {
      // Files from the .aep's own folder keep their place next to it, so After Effects finds them
      // by itself. The rest go in one folder.
      const adir = layout === 'studio' ? path.join(D.asset, 'After Effects') : path.join(dir, path.basename(e.dest, path.extname(e.dest)) + ' footage');
      e.aeFiles.forEach((x) => {
        // 01/02/03 layout: every After Effects asset goes in 01_Asset, keeping its sub-folders (Icons/Hero/...)
        const near = !x.rel ? '' : layout === 'studio' ? path.join(adir, x.rel) : path.join(dir, x.rel);
        if (near && !taken.has(near.toLowerCase())) { taken.add(near.toLowerCase()); x.dest = near; x.near = layout !== 'studio'; }
        else x.dest = path.join(adir, uniqueName(taken, adir, path.basename(x.path)));
      });
      e.aeDir = adir;
      e.aeFar = e.aeFiles.filter((x) => !x.near).length;
    }
  }

  const queue = work.slice().sort((a, b) => (b.estSize || 0) - (a.estSize || 0));
  const total = work.reduce((s, e) => s + (e.estSize || 1), 0) || 1;
  const lanes = Math.max(1, Math.min(6, Number(opts.parallel) || 3));
  const active = new Set();
  const t0 = Date.now();
  let finished = 0, doneBytes = 0, speed = 0, lastB = 0, lastT = t0;

  // bytes written so far: finished files plus whatever the running ones have on disk
  function written() {
    let b = doneBytes;
    active.forEach((e) => {
      let n = e.action === 'sequence' ? 0 : sizeOf(e.dest);
      (e._parts || []).forEach((p) => { n += sizeOf(p); });
      b += Math.min(n, (e.estSize || 1) * 0.98);
    });
    return Math.min(b, total);
  }
  function tell(last) {
    if (!onProgress) return;
    const now = Date.now(), b = written();
    if (now - lastT >= 900) {
      const inst = Math.max(0, b - lastB) / ((now - lastT) / 1000);
      speed = speed ? speed * 0.6 + inst * 0.4 : inst;
      lastB = b; lastT = now;
    }
    const avg = b / Math.max(0.5, (now - t0) / 1000);
    const rate = speed || avg;
    onProgress({
      done: finished, total: work.length, last,
      active: Array.from(active).map((e) => ({ name: e.name, action: e.action })),
      frac: b / total, bytes: b, bytesTotal: total, speed: rate,
      eta: rate > 0 && now - t0 > 2500 ? (total - b) / rate : null,
    });
  }
  const timer = setInterval(() => tell(null), 500);

  async function lane() {
    while (queue.length) {
      if (signal && signal.stopped) return;
      const e = queue.shift();
      active.add(e);
      tell(e.action);
      try {
        await packOne(e, ff, signal);
        if (e.proxyDest) {
          try { await fs.promises.copyFile(e.proxy, e.proxyDest); e.finalSize += sizeOf(e.proxyDest); }
          catch (x) { e.proxyDest = null; e.note += ' \u00b7 proxy could not be copied (' + String(x.message || x) + ')'; }
        }
        if (e.aeDir) {
          let ok = 0;
          for (const x of e.aeFiles) {
            if (signal && signal.stopped) throw new Error(STOPPED);
            try { fs.mkdirSync(path.dirname(x.dest), { recursive: true }); await fs.promises.copyFile(x.path, x.dest); ok++; e.finalSize += x.size; } catch (y) {}
          }
          e.aeCopied = ok;
        }
      } catch (err) {
        if (signal && signal.stopped) { active.delete(e); return; }
        e.error = String(err.message || err);
        e.done = false;
      }
      active.delete(e);
      finished++;
      doneBytes += e.estSize || 1;
      tell(e.action);
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(lanes, work.length || 1) }, lane));
  } finally { clearInterval(timer); }
  if (signal && signal.stopped) throw new Error(STOPPED);
  onProgress && onProgress({ done: work.length, total: work.length, last: 'done', active: [], frac: 1, bytes: total, bytesTotal: total, speed: 0, eta: 0 });
  return plan;
}

// ---------- thumbnails ----------
const THUMB_EXT = EXT.video.concat(['png', 'jpg', 'jpeg', 'tif', 'tiff', 'gif', 'bmp', 'webp']);
function hashStr(str) { let h = 5381; for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0; return h.toString(36); }
let thumbBusy = 0;
const thumbWait = [];
/** A small JPEG of the clip (a frame from its first used part). Resolves to a file path, or null. */
async function thumb(ff, e) {
  if (!ff || !THUMB_EXT.includes(ext(e.src)) || e.action === 'missing') return null;
  const dir = path.join(os.tmpdir(), 'frameshift-pack-thumbs');
  const out = path.join(dir, hashStr(e.src + '|' + e.size) + '.jpg');
  if (fs.existsSync(out)) return out;
  if (thumbBusy >= 2) await new Promise((res) => thumbWait.push(res));
  thumbBusy++;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const t = e.category === 'Footage' ? (e.used ? e.used.min + 0.5 : 1) : 0;
    const r = await run(ff.ffmpeg, ['-hide_banner', '-nostdin', '-y', '-v', 'error', '-ss', t.toFixed(3), '-i', e.src,
      '-an', '-frames:v', '1', '-vf', 'scale=160:-2', '-q:v', '6', out]);
    return r.code === 0 && fs.existsSync(out) ? out : null;
  } catch (x) { return null; } finally {
    thumbBusy--;
    const next = thumbWait.shift();
    if (next) next();
  }
}

function relinkPlan(plan) {
  // pieces: source range [a, b] (ticks) now lives `off` ticks earlier in the archived file
  return plan.filter((e) => e.done && !e.locked).map((e) => ({
    orig: e.src, newPath: e.dest, proxy: e.proxyDest || '',
    pieces: (e.map || []).map((m) => ({ a: Math.round(m.start * TICKS), b: Math.round(m.end * TICKS), off: Math.round((m.start - m.at) * TICKS) })),
  }));
}

// ---------- report ----------
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function csvCell(s) { s = String(s == null ? '' : s); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }

function writeReport(root, projectName, plan, packResult, opts) {
  const dir = archiveDirs(root, opts.layout).report;
  fs.mkdirSync(dir, { recursive: true });
  const done = plan.filter((e) => e.done);
  const before = done.reduce((s, e) => s + e.size, 0);
  const after = done.reduce((s, e) => s + (e.finalSize || 0), 0);
  const label = { trim: 'Trimmed', copy: 'Copied', sequence: 'Copied (sequence)', missing: 'Missing', skip: 'Not packed' };
  const locked = plan.filter((e) => e.locked && e.done);
  const lockedComps = locked.filter((e) => !e.mgt).reduce((t, e) => t + e.names.length, 0);
  const lockedMgt = locked.filter((e) => e.mgt).reduce((t, e) => t + e.names.length, 0);

  const rows = plan.map((e) => ({
    file: e.name, category: e.category, action: e.error ? 'Error' : e.locked ? 'Copied (link unchanged)' : label[e.action],
    before: e.size, after: e.done ? e.finalSize : '', note: e.error || e.note,
    sequences: e.used ? e.used.seqs.join(', ') : '', src: e.src, dest: e.dest || '',
  }));

  const csv = [['File', 'Category', 'Action', 'Original bytes', 'Archive bytes', 'Used in', 'Note', 'Original path', 'Archive path']]
    .concat(rows.map((r) => [r.file, r.category, r.action, r.before, r.after, r.sequences, r.note, r.src, r.dest]))
    .map((r) => r.map(csvCell).join(',')).join('\n');
  fs.writeFileSync(path.join(dir, 'report.csv'), csv);

  const pr = packResult || {};
  const problems = [];
  if (pr.error) problems.push(pr.error);
  (pr.adjustFailed || []).forEach((f) => problems.push('Clip timing not updated: "' + f.clip + '" on ' + f.track + ' in "' + f.seq + '" — ' + f.reason));
  (pr.relinkFailed || []).forEach((f) => problems.push('Could not relink "' + f.name + '"' + (f.reason ? ' — ' + f.reason : '')));
  if (lockedComps) problems.push(lockedComps + ' After Effects linked comp' + (lockedComps === 1 ? '' : 's') + ' (from ' + locked.filter((e) => !e.mgt).map((e) => e.name).join(', ') + ') still point at the original .aep. Premiere does not let scripts relink Dynamic Link comps. They work on this computer; before sending the archive to someone else, select them in the archive project, right-click > Link Media, and choose the copy in the archive.');
  if (lockedMgt) problems.push(lockedMgt + ' motion graphics template item' + (lockedMgt === 1 ? ' still points' : 's still point') + ' at the original template media. A copy is next to the archive project in "Motion Graphics Template Media".');
  if (pr.seqFailed && pr.seqFailed.length) problems.push('Could not remove these sequences from the archive copy: ' + pr.seqFailed.join(', '));
  if (pr.tidyError) problems.push('Bins in the archive copy were not tidied: ' + pr.tidyError);
    if (pr.cleanError) problems.push('Unused items were not removed: ' + pr.cleanError);
  (pr.proxyFailed || []).forEach((n) => problems.push('Proxy was copied but could not be attached to "' + n + '"'));
  (pr.proxyStale || []).forEach((n) => problems.push('"' + n + '" was trimmed but still has its old full-length proxy attached. Detach the proxy in the archive copy.'));
  plan.filter((e) => e.aeFar && e.done).forEach((e) => problems.push('After Effects: ' + e.aeFar + ' file' + (e.aeFar === 1 ? '' : 's') + ' used by ' + e.name + ' came from other folders and ' + (e.aeFar === 1 ? 'is' : 'are') + ' now in "' + path.basename(path.dirname(e.aeDir)) + '/' + path.basename(e.aeDir) + '". When you open the archived .aep, relink one of them and After Effects finds the rest.'));
  plan.filter((e) => e.action === 'missing').forEach((e) => problems.push('Missing on disk: ' + e.src));
  plan.filter((e) => e.error).forEach((e) => problems.push('Error with ' + e.name + ': ' + e.error));

  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(projectName)} — Frameshift Pack report</title>
<style>body{font:13px/1.5 Archivo,-apple-system,Helvetica,sans-serif;background:#1b1b1b;color:#edebe6;margin:32px}h1{font-weight:600;color:#fff;margin:0}
.sub{color:#888;margin:4px 0 24px}.cards{display:flex;gap:12px;margin-bottom:24px}.c{background:#1c1c1e;border:1px solid #2c2c2e;border-radius:10px;padding:14px 18px}
.c b{display:block;font-size:22px;color:#fff}.c span{color:#888;font-size:11px;text-transform:uppercase;letter-spacing:.5px}
table{width:100%;border-collapse:collapse;font-size:12px}th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #262628;vertical-align:top}
th{color:#888;font-weight:500;text-transform:uppercase;font-size:10.5px;letter-spacing:.5px}td.n{text-align:right;white-space:nowrap}
.t{color:#f4d23c}.m,.e{color:#ff8a70}.s{color:#777}.p{background:#2a1c18;border:1px solid #553326;border-radius:10px;padding:12px 16px;margin-bottom:24px}
.p li{margin:3px 0}.ok{background:#16281e;border-color:#265a3a;color:#8fe0ad}code{color:#aaa;font-size:11px;word-break:break-all}</style></head><body>
<h1>${esc(projectName)}</h1><div class="sub">Packed ${esc(new Date().toLocaleString())} · handles ${esc(opts.handles)}s · ${opts.trim ? 'trim on' : 'trim off'}</div>
<div class="cards"><div class="c"><b>${fmtBytes(before)}</b><span>Original media</span></div><div class="c"><b>${fmtBytes(after)}</b><span>Archive media</span></div>
<div class="c"><b>${before ? Math.round((1 - after / before) * 100) : 0}%</b><span>Saved</span></div><div class="c"><b>${done.length}</b><span>Files packed</span></div>
<div class="c"><b>${pr.adjusted || 0}</b><span>Clips re-timed</span></div></div>
${problems.length ? '<div class="p"><b>Check these</b><ul>' + problems.map((p) => '<li>' + esc(p) + '</li>').join('') + '</ul></div>' : '<div class="p ok">Everything packed and relinked.</div>'}
<table><tr><th>File</th><th>Type</th><th>Action</th><th>Original</th><th>Archive</th><th>Used in</th><th>Note</th></tr>
${rows.map((r) => `<tr><td>${esc(r.file)}<br><code>${esc(r.src)}</code></td><td>${esc(r.category)}</td><td class="${r.action === 'Trimmed' ? 't' : r.action === 'Missing' ? 'm' : r.action === 'Error' ? 'e' : r.action === 'Not packed' ? 's' : ''}">${esc(r.action)}</td>
<td class="n">${fmtBytes(r.before)}</td><td class="n">${r.after === '' ? '—' : fmtBytes(r.after)}</td><td>${esc(r.sequences)}</td><td>${esc(r.note)}</td></tr>`).join('')}
</table></body></html>`;
  const htmlPath = path.join(dir, 'report.html');
  fs.writeFileSync(htmlPath, html);
  return { htmlPath, problems, before, after };
}

export { TICKS, stopAll, archiveDirs, freeSpace, thumb, resolveUsage, aepFootage, findFFmpeg, probe, buildPlan, summarize, execute, relinkPlan, writeReport, fmtBytes, fmtTime, category };
