// Pack: a PlumePack-style project packer for Premiere.
// Collects every file the project uses into one archive folder, trims the unused part of each
// clip without re-encoding (handles either side), sorts the files, saves a relinked copy of the
// project and writes a report. The original project and media are never changed.
// Host side: jsx/pack.jsx. File work: ./engine.js.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { makeHost, nodeRequire, pickFolder } from "../../host.js";
import { toolDir, lib } from "../../library.js";
import { Folder, Scissors, Copy, Close, Caret } from "../../icons.jsx";
import * as E from "./engine.js";
import useWide from "../useWide.js";

const call = makeHost("pack.jsx", "HarshPack");
const tidyHost = makeHost("tidy.jsx", "HarshTidy"); // Pack tidies the archive copy's bins with it
const fs = nodeRequire("fs"), path = nodeRequire("path"), os = nodeRequire("os");

const KEY = "harsh.pack.";
const lsGet = (k, d) => { try { const v = localStorage.getItem(KEY + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(KEY + k, JSON.stringify(v)); } catch (e) {} };
const plural = (n, one, many) => n + " " + (n === 1 ? one : many || one + "s");
const pct = (a, b) => (b ? Math.max(0, Math.round((1 - a / b) * 100)) : 0);

const HANDLES = [0, 2, 5, 10];
const LANES = [1, 2, 3, 4];
// One choice sets trim, split, handles and B-roll together. Everything else lives under More options.
const PRESETS = [
  { id: "archive", name: "Smallest", help: "For archiving. Keeps only what your sequences use, plus 5 s handles.", set: { trim: true, split: "far", wholeBroll: false }, handles: 5 },
  { id: "share", name: "Share to edit", help: "For another editor. B-roll stays whole so its timing can still change; the rest keeps 10 s handles.", set: { trim: true, split: "off", wholeBroll: true }, handles: 10 },
  { id: "copy", name: "Copy whole", help: "Nothing is trimmed. Collects every used file and relinks a copy of the project.", set: { trim: false, split: "far", wholeBroll: false }, handles: 5 },
];
const SPLITS = [["off", "Off"], ["far", "Far apart"], ["tight", "Every use"]];
const LAYOUTS = [["studio", "01/02/03"], ["type", "By type"], ["bins", "Bins"], ["disk", "Disk"], ["flat", "Flat"]];
const LAYOUT_HELP = {
  studio: "01_Asset (all assets), 02_Raw (raw files) and 03_PP (project files), like your project folders.",
  type: "Footage, Audio, Graphics and After Effects folders.",
  bins: "Same folders as your bins in the Project panel.",
  disk: "Same folders the files are in on disk now.",
  flat: "Everything in one Media folder.",
};
const FILTERS = [
  ["all", "All"],
  ["trim", "Trimmed"],
  ["copy", "Copied"],
  ["whole", "Kept whole"],
  ["broll", "B-roll"],
  ["missing", "Missing"],
  ["skip", "Not packed"],
];
// B-roll: footage that only ever sits above V1
const isBroll = (e) => e.category === "Footage" && !!e.used && (e.used.tracks || []).some((t) => t.charAt(0) === "V") && (e.used.tracks || []).indexOf("V1") < 0;
const splitOf = (o) => (o.split === false ? "off" : o.split === true || o.split == null ? "far" : o.split);
const layoutOf = (o) => o.layout || "studio";
const ACTION_LABEL = { trim: "Trim", copy: "Copy", sequence: "Copy", missing: "Missing", skip: "Not packed" };
const TAG_CLASS = { Footage: "video", Audio: "music", Graphics: "mogrt", "After Effects": "ae", Other: "" };
const GROUPS = ["Footage", "Audio", "Graphics", "After Effects", "Other"];
const ORDER = { missing: 0, trim: 1, copy: 2, sequence: 2, skip: 3 };
const fmtLeft = (sec) => (sec < 50 ? "under a minute left" : sec < 3300 ? "about " + Math.round(sec / 60) + " min left" : "about " + (sec / 3600).toFixed(1) + " h left");
const afterSize = (e) => (e.done ? e.finalSize : e.action === "missing" || e.action === "skip" ? null : e.estSize);
const inFilter = (e, f) => f === "all" || (f === "copy" ? e.action === "copy" || e.action === "sequence" : f === "whole" ? !!e.whole : f === "broll" ? isBroll(e) : e.action === f);

function stamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes());
}
const shortPath = (p) => { const h = os.homedir(); return p && p.indexOf(h) === 0 ? "~" + p.slice(h.length) : p || ""; };
function openFile(p) {
  const url = "file://" + encodeURI(p);
  try { window.cep.util.openURLInDefaultBrowser(url); } catch (e) { window.open(url); }
}

/** The whole clip as a bar: the part kept (soft), the parts the sequences use (solid). */
function UseStrip({ e }) {
  const d = e.duration;
  if (!d || !e.used) return null;
  const x = (t) => Math.max(0, Math.min(100, (t / d) * 100)) + "%";
  const w = (a, b) => Math.max(0.6, ((Math.min(b, d) - Math.max(0, a)) / d) * 100) + "%";
  const kept = e.action === "trim" && e.pieces ? e.pieces : e.keepStart != null ? [{ start: e.keepStart, end: e.keepEnd }] : [];
  return (
    <span className="pack-strip" aria-hidden="true">
      {kept.map((k, i) => <i key={"k" + i} className="keep" style={{ left: x(k.start), width: w(k.start, k.end) }} />)}
      {(e.used.spans || [[e.used.min, e.used.max]]).map((s, i) => <i key={i} className="use" style={{ left: x(s[0]), width: w(s[0], s[1]) }} />)}
    </span>
  );
}

function SizeBars({ before, after, live }) {
  const r = before ? Math.max(0.02, Math.min(1, after / before)) : 0;
  return (
    <div className="pack-bars">
      <div className="pack-bar"><span className="lbl">Now</span><span className="track"><i style={{ width: "100%" }} className="was" /></span><span className="num">{E.fmtBytes(before)}</span></div>
      <div className="pack-bar"><span className="lbl">Archive</span><span className="track"><i style={{ width: r * 100 + "%" }} /></span><span className="num">{live ? "" : "~"}{E.fmtBytes(after)}</span></div>
    </div>
  );
}

/** A frame from the clip, with what happens to it (trim, copy, missing) as a badge. */
function Thumb({ e, ff, err }) {
  const [src, setSrc] = useState(null);
  useEffect(() => {
    let live = true;
    E.thumb(ff, e).then((p) => { if (live && p) setSrc(p.indexOf("data:") === 0 ? p : "file://" + encodeURI(p)); }).catch(() => {});
    return () => { live = false; };
  }, [e.src]);
  const label = e.error ? "Error" : ACTION_LABEL[e.action];
  return (
    <span className={"pack-thumb" + (src ? "" : " noimg")}>
      {src && <img src={src} alt="" loading="lazy" />}
      <span className={"pack-act " + (err ? "bad" : e.action)} title={label}>{e.action === "trim" ? <Scissors size={12} /> : e.action === "missing" || err ? "!" : e.action === "skip" ? "–" : <Copy size={11} />}</span>
    </span>
  );
}

function FileRow({ e, ff, open, toggle, setWhole, locked }) {
  const err = e.error || (e.done === false && e.action !== "missing" && e.action !== "skip");
  const after = afterSize(e);
  return (
    <li className={"row pack-row" + (open ? " open" : "") + (e.action === "skip" ? " done" : "")}>
      <div className="pack-rowline">
      <button className="row-head" onClick={toggle} aria-expanded={open}>
        <Thumb e={e} ff={ff} err={err} />
        <span className="row-main">
          <span className="row-word">{e.name}</span>
          <span className="row-where">
            {e.action === "missing" ? <span className="bad-text">Not found</span> : <span className="num">{E.fmtBytes(e.size)}{after != null && after !== e.size ? " → " + (e.done ? "" : "~") + E.fmtBytes(after) : ""}</span>}
            {e.raw && <span className="tag">Raw</span>}
            {e.used && e.used.seqs.length > 0 && <span className="trunc">{e.used.seqs.join(", ")}</span>}
          </span>
          {(e.action === "trim" || e.keepStart != null) && <UseStrip e={e} />}
          {e.pieces && e.pieces.length > 1 && e.action === "trim" && <span className="row-where"><span>{e.pieces.length + " parts, joined"}</span></span>}
        </span>
      </button>
      {e.canTrim && !e.done && (
        <button className={"pack-mode" + (e.whole ? " whole" : "")} disabled={locked} aria-pressed={!!e.whole}
          title={e.whole ? "Kept whole: its timing can still be changed. Click to trim it." : "Trimmed to what's used. Click to keep the whole clip."}
          onClick={() => setWhole([e.src], !e.whole)}>{e.whole ? "Whole" : "Trim"}</button>
      )}
      </div>
      {open && (
        <div className="row-body pack-detail">
          {(e.error || e.note) && <p className={e.error ? "msg bad" : "help"}>{e.error || e.note}</p>}
          {e.action !== "missing" && <p className="help num">{E.fmtBytes(e.size) + (after != null && after !== e.size ? " → " + (e.done ? "" : "~") + E.fmtBytes(after) : "")}</p>}
          <p className="help trunc" title={e.src}>{shortPath(e.src)}</p>
          {e.dest && <p className="help trunc" title={e.dest}>{"→ " + shortPath(e.dest)}</p>}
          {e.names && e.names.length > 1 && <p className="help">{"Used by " + e.names.length + " project items: " + e.names.join(", ")}</p>}
        </div>
      )}
    </li>
  );
}

export default function Pack({ report = () => {} }) {
  const [ff, setFF] = useState(() => E.findFFmpeg(lsGet("ffmpeg", "")));
  const [dest, setDest] = useState(() => lsGet("dest", ""));
  const [handles, setHandles] = useState(() => lsGet("handles", 5));
  const [lanes, setLanes] = useState(() => lsGet("lanes", 3));
  const [opts, setOpts] = useState(() => lsGet("opts", { trim: true, includeUnused: false }));
  const [chosen, setChosen] = useState(null);   // sequence ids to pack; null = all
  const [whole, setWholeMap] = useState({});    // clips the user wants untrimmed, by path
  const [usage, setUsage] = useState(null);
  const [seqOpen, setSeqOpen] = useState(false);
  const [more, setMore] = useState(false);
  const [planning, setPlanning] = useState(false); // re-working the plan after a setting changed
  const wide = useWide();
  const [phase, setPhase] = useState("idle"); // idle | analyzing | ready | confirm | packing | done
  const [prog, setProg] = useState({ frac: 0, label: "" });
  const [scan, setScan] = useState(null);   // what Premiere said
  const [plan, setPlan] = useState(null);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState("");
  const [filter, setFilter] = useState("all");
  const [openRow, setOpenRow] = useState(null);
  const [shown, setShown] = useState(120);
  const [history, setHistory] = useState([]);
  const [editSetup, setEditSetup] = useState(false);
  const [q, setQ] = useState("");
  const [shut, setShut] = useState({}); // groups folded closed
  const signal = useRef(null);
  const t0 = useRef(0);

  const busy = phase === "analyzing" || phase === "packing";
  useEffect(() => { lsSet("dest", dest); }, [dest]);
  useEffect(() => { lsSet("handles", handles); }, [handles]);
  useEffect(() => { lsSet("lanes", lanes); }, [lanes]);
  useEffect(() => { lsSet("opts", opts); }, [opts]);
  useEffect(() => { report(busy ? { running: true } : null); }, [busy]);
  useEffect(() => { readHistory().then(setHistory).catch(() => {}); }, []);

  // Settings can change after Analyze: the plan below is rebuilt from what Premiere already told us.
  const change = (fn) => { fn(); if (phase === "confirm") setPhase("ready"); };
  const setOpt = (k, v) => change(() => setOpts({ ...opts, [k]: v }));
  const split = splitOf(opts), layout = layoutOf(opts);
  const preset = !opts.trim ? "copy" : (PRESETS.find((p) => p.id !== "copy" && p.set.split === split && !!p.set.wholeBroll === !!opts.wholeBroll && p.handles === handles) || { id: "custom" }).id;
  const applyPreset = (p) => change(() => { setOpts({ ...opts, ...p.set }); setHandles(p.handles); });

  useEffect(() => {
    if (!scan || !ff || phase === "packing" || phase === "done") return undefined;
    let live = true;
    const sig = { stopped: false };
    if (phase === "analyzing") signal.current = sig;
    const u = E.resolveUsage(scan, chosen);
    setPlanning(true);
    E.buildPlan(u.items, { ...opts, split, layout, handles, whole }, ff,
      (i, n, name) => { if (live && phase === "analyzing") setProg({ frac: i / n, label: "Looking at " + name + "\u2026" }); }, sig)
      .then((p) => { if (!live) return; setUsage(u); setPlan(p); setPlanning(false); setPhase((ph) => (ph === "analyzing" ? "ready" : ph)); })
      .catch((e) => { if (!live) return; setPlanning(false); setErr(e.message); setScan(null); setPlan(null); setPhase("idle"); });
    return () => { live = false; sig.stopped = true; };
  }, [scan, chosen, opts, handles, whole]);

  // Trim / keep-whole choices are remembered per project.
  function setWhole(paths, on) {
    const next = { ...whole };
    paths.forEach((p) => { next[p] = !!on; });
    change(() => setWholeMap(next));
    if (scan) { const all = lsGet("whole", {}); all[scan.projectPath] = next; lsSet("whole", all); }
  }
  const seqIds = usage ? usage.ids : [];
  const allSeqs = !scan || !usage || usage.ids.length === scan.seqs.length;
  function toggleSeq(id) {
    const base = chosen || scan.seqs.map((q) => q.id);
    change(() => setChosen(base.indexOf(id) >= 0 ? base.filter((x) => x !== id) : base.concat([id])));
  }

  const sum = useMemo(() => (plan ? E.summarize(plan) : null), [plan]);
  const counts = useMemo(() => {
    const c = {};
    if (plan) FILTERS.forEach(([id]) => { c[id] = plan.filter((e) => inFilter(e, id)).length; });
    return c;
  }, [plan]);
  const groups = useMemo(() => {
    if (!plan) return [];
    const needle = q.trim().toLowerCase();
    const hit = plan.filter((e) => inFilter(e, filter) && (!needle || e.name.toLowerCase().indexOf(needle) >= 0));
    return GROUPS.map((cat) => {
      const rows = hit.filter((e) => e.category === cat).sort((a, b) => (ORDER[a.action] - ORDER[b.action]) || (b.size - a.size));
      const packed = rows.filter((e) => e.action !== "missing" && e.action !== "skip");
      return { cat, rows, before: packed.reduce((t, e) => t + e.size, 0), after: packed.reduce((t, e) => t + (afterSize(e) || 0), 0), exact: packed.every((e) => e.done) };
    }).filter((g) => g.rows.length);
  }, [plan, filter, q]);
  const rowCount = groups.reduce((t, g) => t + g.rows.length, 0);
  const shownTrimmable = useMemo(() => [].concat(...groups.map((g) => g.rows)).filter((e) => e.canTrim), [groups]);
  const free = useMemo(() => (plan && dest ? E.freeSpace(dest) : null), [plan, dest, phase]);
  const tooBig = phase !== "done" && free != null && sum && sum.after * 1.02 > free;

  function pickFF() {
    const r = window.cep.fs.showOpenDialogEx(false, false, "Select the ffmpeg program (ffprobe must be next to it)", "/opt/homebrew/bin", []);
    const p = r && r.data && r.data[0];
    if (!p) return;
    const found = E.findFFmpeg(p);
    if (found) { lsSet("ffmpeg", p); setFF(found); setErr(""); }
    else setErr("ffprobe wasn't found next to that ffmpeg. Pick an ffmpeg that has ffprobe in the same folder.");
  }

  function stop() {
    if (!signal.current) return;
    E.stopAll(signal.current);
    setProg((p) => ({ ...p, label: "Stopping…" }));
  }

  async function analyze() {
    setErr(""); setResult(null); setPlan(null); setUsage(null); setScan(null); setOpenRow(null); setShown(120); setFilter("all"); setEditSetup(false); setQ(""); setChosen(null);
    if (!ff) { setErr("Pack needs ffmpeg to trim footage. Install it (brew install ffmpeg) or pick one, then try again."); return; }
    setPhase("analyzing"); t0.current = Date.now();
    setProg({ frac: 0, label: "Reading the project\u2026" });
    try {
      const s = await call("analyze");
      if (!s.items.length) throw new Error("This project has no media files to pack.");
      setWholeMap(lsGet("whole", {})[s.projectPath] || {});
      setScan(s); // the effect above builds the plan
    } catch (e) {
      setErr(e.message);
      setPhase("idle");
    }
  }

  async function pack() {
    setErr("");
    if (!dest || !fs.existsSync(dest)) { setErr("Choose where the archive should go first."); setPhase("ready"); return; }
    setPhase("packing"); t0.current = Date.now();
    signal.current = { stopped: false };
    const projName = String(scan.projectName || "Project").replace(/\.prproj$/i, "").replace(/(_Archive)+$/i, "") || "Project";
    const root = path.join(dest, projName.replace(/[\/\\:*?"<>|]/g, "-") + "_Archive_" + stamp());
    const o = { ...opts, split, layout, handles, parallel: lanes };
    try {
      const dirs = E.archiveDirs(root, layout);
      fs.mkdirSync(dirs.project, { recursive: true });
      const work = plan.map((e) => ({ ...e }));
      await E.execute(work, root, o, ff, (p) => setProg({
        frac: p.frac * 0.92,
        label: p.last === "done" ? "Files done" : p.done + " of " + p.total + " files",
        detail: p.last === "done" ? "" : E.fmtBytes(p.bytes) + " of " + E.fmtBytes(p.bytesTotal)
          + (p.speed > 0 ? " \u00B7 " + E.fmtBytes(p.speed) + "/s" : "") + (p.eta != null && p.eta > 0 ? " \u00B7 " + fmtLeft(p.eta) : ""),
        active: p.active.map((a) => ({ name: a.name, trim: a.action === "trim" })),
      }), signal.current);
      setPlan(work);

      setProg({ frac: 0.95, label: "Saving the archive project and relinking…" });
      const planFile = path.join(os.tmpdir(), "frameshift-pack-" + Date.now() + ".json");
      fs.writeFileSync(planFile, JSON.stringify(E.relinkPlan(work)));
      const newProject = path.join(dirs.project, projName + "_Archive.prproj");
      let res;
      const tidy = opts.tidy !== false;
      if (tidy) { try { await tidyHost("ping"); } catch (e) {} }
      try { res = await call("pack", { planFile, newProject, expectProject: scan.projectPath, keepSeqs: allSeqs ? [] : seqIds, clean: !!opts.clean, tidy }); }
      catch (e) { res = { error: e.message, adjusted: 0, relinked: 0, adjustFailed: [], relinkFailed: [] }; }
      try { fs.unlinkSync(planFile); } catch (e) {}

      const rep = E.writeReport(root, projName, work, res, o);
      const r = { root, report: rep.htmlPath, project: res.projectPath || newProject, original: scan.projectPath, res, before: rep.before, after: rep.after,
        problems: rep.problems, files: work.filter((e) => e.done).length, ms: Date.now() - t0.current, at: Date.now(), name: projName };
      setResult(r);
      setPhase("done");
      setProg({ frac: 1, label: "" });
      addHistory(r).then(setHistory).catch(() => {});
    } catch (e) {
      setErr(e.message);
      setPhase("ready");
    }
    signal.current = null;
  }
  function reset() { setPhase("idle"); setPlan(null); setResult(null); setScan(null); setUsage(null); }

  async function backToOriginal() {
    try { await call("openProject", { path: result.original }); } catch (e) { setErr(e.message); }
  }

  const trimDisabled = !opts.trim;
  return (
    <div className={"tool pack" + (wide ? " qc-split" : "")}>
      <div className="qc-left">
      {!ff && (
        <div className="msg warn">
          Pack uses ffmpeg to trim footage without re-encoding. Install it with <b>brew install ffmpeg</b> (or Shutter Encoder), then reopen Pack.{" "}
          <button className="link-btn" onClick={pickFF}>Pick ffmpeg…</button>
        </div>
      )}

      {plan && !editSetup && !wide ? (
        <div className="setup-line">
          <span className="grow trunc" title={dest}>
            {(preset !== "custom" ? PRESETS.find((p) => p.id === preset).name : opts.trim ? "Custom, " + handles + "s handles" : "No trim") + ", " + LAYOUTS.find((l) => l[0] === layout)[1].toLowerCase() + (layout === "studio" ? " folders" : "")
              + (opts.proxies ? ", proxies" : "") + (opts.clean ? ", clean" : "") + " \u2192 " + (dest ? path.basename(dest) : "no folder")}
          </span>
          <button className="ghost tight" disabled={busy || phase === "done"} onClick={() => setEditSetup(true)}>Change</button>
        </div>
      ) : (
      <div className="controls">
        <div className="pane pack-dest">
          <Folder size={15} />
          <span className="grow trunc" title={dest}>{dest ? shortPath(dest) : <span className="dim">Choose where the archive goes</span>}</span>
          <button className="ghost tight" disabled={busy} onClick={() => { const d = pickFolder("Where should the archive go?"); if (d) setDest(d); }}>{dest ? "Change" : "Choose…"}</button>
        </div>

        <div className="pack-presets" role="radiogroup" aria-label="What is this pack for?">
          {PRESETS.map((p) => (
            <button key={p.id} role="radio" aria-checked={preset === p.id} className={"pack-preset" + (preset === p.id ? " on" : "")} disabled={busy} onClick={() => applyPreset(p)}>{p.name}</button>
          ))}
        </div>
        <p className="help">{preset === "custom" ? "Your own settings (see More options). Your original project and media stay untouched." : PRESETS.find((p) => p.id === preset).help + " Your original project and media stay untouched."}</p>

        <button className="link-btn pack-more" aria-expanded={more} onClick={() => setMore(!more)}><span className={"caret" + (more ? " open" : "")}><Caret size={11} /></span>{" More options"}</button>
        {more && (
        <div className="pack-options">
        <div className="chips" role="group" aria-label="Options">
            <button className={"chip" + (opts.trim ? " on" : "")} aria-pressed={!!opts.trim} disabled={busy} onClick={() => setOpt("trim", !opts.trim)}>Trim unused footage</button>
            <button className={"chip" + (opts.trim && opts.wholeBroll ? " on" : "")} aria-pressed={!!opts.wholeBroll} disabled={busy || !opts.trim} title="Footage that only sits above V1 is copied whole, so its timing can still be changed" onClick={() => setOpt("wholeBroll", !opts.wholeBroll)}>Keep B-roll whole</button>
            <button className={"chip" + (opts.proxies ? " on" : "")} aria-pressed={!!opts.proxies} disabled={busy} title="Copies attached proxies into Media/Proxies and keeps them attached. Clips with a proxy are copied whole." onClick={() => setOpt("proxies", !opts.proxies)}>Include proxies</button>
            <button className={"chip" + (opts.aeFootage !== false ? " on" : "")} aria-pressed={opts.aeFootage !== false} disabled={busy} title="Also copies the icons, images and footage used inside linked After Effects projects" onClick={() => setOpt("aeFootage", opts.aeFootage === false)}>AE comp footage</button>
            <button className={"chip" + (opts.rename ? " on" : "")} aria-pressed={!!opts.rename} disabled={busy} title="Archived files are named after the clip's name in the Project panel" onClick={() => setOpt("rename", !opts.rename)}>Name from project</button>
            <button className={"chip" + (opts.clean ? " on" : "")} aria-pressed={!!opts.clean} disabled={busy} title="Removes clips no packed sequence uses from the archive copy of the project" onClick={() => change(() => setOpts({ ...opts, clean: !opts.clean, includeUnused: opts.clean ? opts.includeUnused : false }))}>Clean archive project</button>
            <button className={"chip" + (opts.tidy !== false ? " on" : "")} aria-pressed={opts.tidy !== false} disabled={busy} title="The archive copy's Project panel is sorted into 01_Asset, 02_Raw, 03_Sequence, 04_Audio, 05_Graphics(comp)" onClick={() => setOpt("tidy", opts.tidy === false)}>Tidy bins</button>
            <button className={"chip" + (opts.includeUnused && !opts.clean ? " on" : "")} aria-pressed={!!opts.includeUnused} disabled={busy || !!opts.clean} onClick={() => setOpt("includeUnused", !opts.includeUnused)}>Copy unused media</button>
          </div>

          <div className={"pack-handles" + (trimDisabled ? " off" : "")}>
            <span className="gap-size-label">Handles</span>
            <div className="seg small" role="radiogroup" aria-label="Seconds kept before and after each used part">
              {HANDLES.map((n) => (
                <button key={n} role="radio" aria-checked={handles === n} className={handles === n ? "on" : ""} disabled={busy || trimDisabled} onClick={() => change(() => setHandles(n))}>{n}</button>
              ))}
            </div>
            <span className="gap-size-label">sec each side</span>
          </div>

          <div className={"pack-handles" + (trimDisabled ? " off" : "")}>
            <span className="gap-size-label">Split</span>
            <div className="seg small" role="radiogroup" aria-label="Split a clip that is used in several places">
              {SPLITS.map(([id, label]) => (
                <button key={id} role="radio" aria-checked={split === id} className={split === id ? "on" : ""} disabled={busy || trimDisabled} onClick={() => setOpt("split", id)}>{label}</button>
              ))}
            </div>
          </div>

          <div className="pack-handles">
            <span className="gap-size-label">Folders</span>
            <div className="seg small" role="radiogroup" aria-label="How the archive's Media folder is laid out">
              {LAYOUTS.map(([id, label]) => (
                <button key={id} role="radio" aria-checked={layout === id} className={layout === id ? "on" : ""} disabled={busy} onClick={() => change(() => setOpts({ ...opts, layout: id }))}>{label}</button>
              ))}
            </div>
          </div>

          <div className="pack-handles">
            <span className="gap-size-label">At once</span>
            <div className="seg small" role="radiogroup" aria-label="How many files to pack at the same time">
              {LANES.map((n) => (
                <button key={n} role="radio" aria-checked={lanes === n} className={lanes === n ? "on" : ""} disabled={busy} onClick={() => setLanes(n)}>{n}</button>
              ))}
            </div>
            <span className="gap-size-label">{lanes === 1 ? "file (slow or network drive)" : "files"}</span>
          </div>

          <p className="help">{LAYOUT_HELP[layout] + (opts.trim && split === "tight" ? " Every use of a clip is kept as its own part: the smallest archive, with the least room to re-edit." : "")}</p>

        </div>
        )}

        {!plan && phase !== "done" && (
          <button className="primary" disabled={busy || !ff} onClick={analyze}>{phase === "analyzing" ? "Analyzing…" : "Analyze project"}</button>
        )}
        {plan && editSetup && !wide && <button className="ghost tight" onClick={() => setEditSetup(false)}>Done</button>}
      </div>
      )}
      </div>
      <div className="qc-right">
      {wide && !plan && !busy && phase !== "done" && history.length === 0 && <p className="qc-empty">Sizes and the file list show here after you press Analyze project.</p>}

      {busy && (
        <div className="pack-run" aria-live="polite">
          <div className="meter"><div className="fill" style={{ transform: "scaleX(" + Math.max(0.02, prog.frac) + ")" }} /></div>
          <div className="running-row">
            <span className="status trunc">{prog.label}{prog.detail && phase === "packing" ? <span className="num pack-eta">{prog.detail}</span> : null}</span>
            <button className="ghost tight" onClick={stop} disabled={!signal.current || signal.current.stopped}><Close size={12} /> Stop</button>
          </div>
          {phase === "packing" && prog.active && prog.active.length > 0 && (
            <ul className="pack-active">
              {prog.active.map((a) => (
                <li key={a.name}><span className={"pack-act small " + (a.trim ? "trim" : "copy")}>{a.trim ? <Scissors size={11} /> : <Copy size={10} />}</span><span className="trunc">{a.name}</span></li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div aria-live="polite">{err && <p className="msg bad">{err}</p>}</div>

      {plan && sum && usage && phase !== "done" && (
        <section className={"summary" + (planning ? " is-updating" : "")} aria-label="Analysis" aria-busy={planning}>
          <div className="score">
            <span className="score-num num ok">{pct(sum.after, sum.before)}<small>%</small></span>
            <div className="score-text">
              <b>{planning ? "Updating\u2026" : sum.before - sum.after > 0 ? "~" + E.fmtBytes(sum.before - sum.after) + " smaller" : "Ready to collect"}</b>
              <span>{plural(sum.trim + sum.copy, "file")} from {plural(usage.sequences, "sequence")} {"·"} {plural(usage.clips, "clip")}</span>
            </div>
          </div>
          <SizeBars before={sum.before} after={sum.after} />
          {/_Archive\.prproj$/i.test(scan.projectName || "") && <p className="msg warn">This project is already an archive copy made by Pack. To pack your real project, open the original first (after a pack: <b>Back to original project</b>).</p>}
          {sum.missing > 0 && <p className="msg warn">{sum.missing === 1 ? "1 file is missing on disk. It stays offline" : sum.missing + " files are missing on disk. They stay offline"} in the archive copy. Relink first if you need {sum.missing === 1 ? "it" : "them"}.</p>}

          {free != null && <p className={tooBig ? "msg bad" : "help num"}>{tooBig
            ? "Not enough room: the archive needs about " + E.fmtBytes(sum.after) + " and this drive has " + E.fmtBytes(free) + " free. Choose another folder."
            : E.fmtBytes(free) + " free on this drive"}</p>}

          {phase === "confirm" ? (
            <div className="confirm-box">
              <p>Premiere will <b>save your project</b>, then open the archive copy in its place. Your original project and media aren't changed.</p>
              {(!allSeqs || opts.clean) && <p className="help">{"In the archive copy only: " + [!allSeqs ? plural(scan.seqs.length - seqIds.length, "unticked sequence") + " removed" : "", opts.clean ? "unused clips removed" : ""].filter(Boolean).join(", ") + "."}</p>}
              <p className="help trunc" title={dest}>{"Into " + shortPath(dest)}</p>
              <div className="inline">
                <button className="ghost tight strong" disabled={planning} onClick={pack}>Pack now</button>
                <button className="ghost tight" onClick={() => setPhase("ready")}>Cancel</button>
              </div>
            </div>
          ) : phase === "ready" && (
            <div className="summary-acts">
              <button className="primary" disabled={!dest || tooBig || planning || !(sum.trim + sum.copy)} onClick={() => setPhase("confirm")}>{!dest ? "Choose a folder first" : sum.trim + sum.copy ? "Pack project" : "Nothing to pack"}</button>
              <button className="ghost" onClick={analyze}>Analyze again</button>
            </div>
          )}
        </section>
      )}

      {phase === "done" && result && (
        <section className="summary" aria-label="Packed">
          <div className="score">
            <span className={"score-num num" + (result.problems.length ? " warn" : " ok")}>{result.problems.length || "✓"}</span>
            <div className="score-text">
              <b>{result.problems.length ? plural(result.problems.length, "thing") + " to check" : "Packed"}</b>
              <span>{plural(result.files, "file")} {"·"} {plural(result.res.adjusted || 0, "clip")} re-timed {"·"} {(result.ms / 1000).toFixed(0)}s</span>
            </div>
          </div>
          <SizeBars before={result.before} after={result.after} live />
          {result.problems.length > 0 && (
            <div className="msg warn pack-problems">
              {result.problems.slice(0, 4).map((p, i) => <div key={i}>{p}</div>)}
              {result.problems.length > 4 && <div>{"+ " + (result.problems.length - 4) + " more in the report"}</div>}
            </div>
          )}
          {(result.res.seqRemoved > 0 || result.res.removed > 0 || result.res.proxies > 0 || result.res.tidy) && <p className="help">{[result.res.seqRemoved ? plural(result.res.seqRemoved, "sequence") + " removed" : "", result.res.removed ? plural(result.res.removed, "unused item") + " removed" : "", result.res.proxies ? plural(result.res.proxies, "proxy", "proxies") + " attached" : "", result.res.tidy ? "bins tidied" : ""].filter(Boolean).join(" \u00B7 ") + " in the archive copy."}</p>}
          {!result.res.error && <p className="help">Premiere has the archive copy open now. Scrub it once before you delete anything.</p>}
          <div className="summary-acts">
            <button className="primary" onClick={() => lib("openFolder", { path: result.root }).catch((e) => setErr(e.message))}><Folder size={14} /> Open archive</button>
            <button className="ghost" onClick={() => openFile(result.report)}>Report</button>
          </div>
          <div className="inline">
            <button className="ghost tight" onClick={backToOriginal}>Back to original project</button>
            <button className="ghost tight" onClick={reset}>Pack another</button>
          </div>
        </section>
      )}

      {plan && (
        <>
          {scan && scan.seqs.length > 1 && phase !== "done" && (
            <section className="pack-group pack-seqs">
              <button className="pack-group-head" aria-expanded={seqOpen} onClick={() => setSeqOpen(!seqOpen)}>
                <span className={"caret" + (seqOpen ? " open" : "")}><Caret size={11} /></span>
                <span className="tag">Sequences</span>
                <span className="count num">{seqIds.length + " of " + scan.seqs.length}</span>
                <span className="grow" />
                <span className="size">{allSeqs ? "All packed" : "Only ticked ones packed"}</span>
              </button>
              {seqOpen && (
                <div className="pack-seq-list">
                  {scan.seqs.map((sq) => {
                    const picked = (chosen || scan.seqs.map((x) => x.id)).indexOf(sq.id) >= 0;
                    const viaNest = !picked && seqIds.indexOf(sq.id) >= 0;
                    return (
                      <label key={sq.id} className={"check-inline pack-seq" + (viaNest ? " via" : "")}>
                        <input type="checkbox" checked={picked || viaNest} disabled={busy || viaNest} onChange={() => toggleSeq(sq.id)} />
                        <span className="trunc grow">{sq.name}</span>
                        <span className="num dim">{viaNest ? "nested" : plural(sq.clips, "clip")}</span>
                      </label>
                    );
                  })}
                  <div className="inline">
                    <button className="ghost tight" disabled={busy} onClick={() => change(() => setChosen(null))}>All</button>
                    <button className="ghost tight" disabled={busy} onClick={() => change(() => setChosen([]))}>None</button>
                  </div>
                  {!allSeqs && <p className="help">Unticked sequences are removed from the archive copy. Your original project keeps them.</p>}
                </div>
              )}
            </section>
          )}
          <div className="chips pack-filter" role="group" aria-label="Show">
            {FILTERS.filter(([id]) => id === "all" || counts[id]).map(([id, label]) => (
              <button key={id} className={"chip" + (filter === id ? " on" : "")} aria-pressed={filter === id} onClick={() => { setFilter(id); setShown(120); }}>
                {label} <span className="num">{counts[id]}</span>
              </button>
            ))}
          </div>
          {plan.length > 8 && (
            <input className="search" type="search" name="pack-filter" autoComplete="off" spellCheck={false} aria-label="Find a file" placeholder={"Find a file\u2026"} value={q} onChange={(ev) => { setQ(ev.target.value); setShown(120); }} />
          )}
          {rowCount === 0 && <p className="help">{"No files match."}</p>}
          {shownTrimmable.length > 1 && phase !== "done" && (
            <div className="pack-bulk">
              <span className="gap-size-label">{plural(shownTrimmable.length, "trimmable clip") + " shown"}</span>
              <button className="ghost tight" disabled={busy} onClick={() => setWhole(shownTrimmable.map((e) => e.src), false)}>Trim all</button>
              <button className="ghost tight" disabled={busy} onClick={() => setWhole(shownTrimmable.map((e) => e.src), true)}>Keep all whole</button>
            </div>
          )}
          {(() => {
            let left = shown;
            return groups.map((g) => {
              const open = !shut[g.cat];
              const rows = open ? g.rows.slice(0, Math.max(0, left)) : [];
              left -= rows.length;
              return (
                <section key={g.cat} className="pack-group">
                  <button className="pack-group-head" aria-expanded={open} onClick={() => setShut({ ...shut, [g.cat]: open })}>
                    <span className={"caret" + (open ? " open" : "")}><Caret size={11} /></span>
                    <span className={"tag " + (TAG_CLASS[g.cat] || "")}>{g.cat}</span>
                    <span className="count num">{g.rows.length}</span>
                    <span className="grow" />
                    {g.before > 0 && <span className="num size">{E.fmtBytes(g.before)}{g.after !== g.before ? " \u2192 " + (g.exact ? "" : "~") + E.fmtBytes(g.after) : ""}</span>}
                  </button>
                  {rows.length > 0 && (
                    <ol className="rows pack-list">
                      {rows.map((e) => (
                        <FileRow key={e.src} e={e} ff={ff} open={openRow === e.src} toggle={() => setOpenRow(openRow === e.src ? null : e.src)} setWhole={setWhole} locked={busy || phase === "done"} />
                      ))}
                    </ol>
                  )}
                </section>
              );
            });
          })()}
          {rowCount > shown && <button className="ghost show-more" onClick={() => setShown(shown + 200)}>Show more</button>}
          {opts.trim && <p className="help pack-legend"><i className="k" /> kept <i className="u" /> used in a sequence. Trim / Whole on a clip switches it; a clip kept whole can still be re-timed by whoever gets the archive. B-roll means footage only used above V1. MP4, MOV and M4V are trimmed; MXF, MTS, BRAW, R3D, audio and graphics are copied whole.</p>}
        </>
      )}

      {!plan && !busy && history.length > 0 && (
        <section className="pack-history">
          <div className="section-title">Recent packs</div>
          <ul className="rows">
            {history.slice(0, 5).map((h) => (
              <li key={h.root} className="row">
                <div className="row-head">
                  <span className="row-main">
                    <span className="row-word">{h.name}</span>
                    <span className="row-where"><span className="num">{E.fmtBytes(h.before)} {"→"} {E.fmtBytes(h.after)}</span><span>{new Date(h.at).toLocaleDateString()}</span></span>
                  </span>
                  <button className="ghost tight" onClick={() => lib("openFolder", { path: h.root }).catch((e) => setErr(e.message))}><Folder size={13} /></button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      </div>
    </div>
  );
}

// Recent packs live in the Frameshift Library: Tools/Pack/history.json
async function historyFile() { return path.join(await toolDir("Pack"), "history.json"); }
async function readHistory() {
  const f = await historyFile();
  try { return JSON.parse(fs.readFileSync(f, "utf8")).filter((h) => fs.existsSync(h.root)); } catch (e) { return []; }
}
async function addHistory(r) {
  const list = await readHistory();
  const next = [{ name: r.name, root: r.root, before: r.before, after: r.after, at: r.at }].concat(list.filter((h) => h.root !== r.root)).slice(0, 20);
  fs.writeFileSync(await historyFile(), JSON.stringify(next, null, 2));
  return next;
}
