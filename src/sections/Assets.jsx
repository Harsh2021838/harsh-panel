import React, { useEffect, useState } from "react";
import { hostApp, pickFiles } from "../host.js";
import { Plus, Folder, Download, Film, Wave, Shapes, Image, Close } from "../icons.jsx";
import { listAssets, addAssets, removeAsset, assetsDir, previewable, fileUrl, lib, path, copyToProject } from "../library.js";

const isAE = hostApp === "AEFT";
const TYPES = [["all", "All"], ["image", "Images"], ["video", "Video"], ["audio", "Audio"], ["template", "Templates"]];
const ICON = { video: Film, audio: Wave, template: Shapes, image: Image, other: Shapes };
const ext = (n) => (n.split(".").pop() || "").toUpperCase();

function Thumb({ a }) {
  const [broken, setBroken] = useState(false);
  if (previewable(a.name) && !broken) return <img src={fileUrl(a.path)} alt="" loading="lazy" onError={() => setBroken(true)} />;
  const I = ICON[a.kind] || Shapes;
  return <span className={"thumb-icon " + a.kind}><I /><span className="thumb-ext">{ext(a.name)}</span></span>;
}

export default function Assets({ active, goDNA }) {
  const [owner, setOwner] = useState(active ? "client" : "common");
  const [items, setItems] = useState(null);
  const [type, setType] = useState("all");
  const [q, setQ] = useState("");
  const [sel, setSel] = useState([]);
  const [note, setNote] = useState("");
  const [err, setErr] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [proj, setProj] = useState(""); // where the open project is saved; assets are copied next to it
  const client = owner === "client" ? active : null;
  const label = client ? client.name : "Common";

  useEffect(() => { if (!active && owner === "client") setOwner("common"); }, [active]);
  const load = () => listAssets(client).then((a) => { setItems(a); setSel([]); setConfirm(false); }).catch((e) => setErr(e.message));
  useEffect(() => { setItems(null); load(); }, [owner, active && active.id]);

  const readProject = () => lib("projectInfo").then((r) => { setProj(r.path || ""); return r.path || ""; }).catch(() => "");
  useEffect(() => { readProject(); }, []);

  const say = (m) => { setErr(""); setNote(m); };
  // The project uses its own copy of an asset (in its Asset folder), never the library's file:
  // that way the asset travels with the project when it is shared.
  async function local(list) {
    const p = await readProject();
    const r = copyToProject(list.map((a) => a.path), p);
    return { paths: r.paths, where: r.dir ? " Copied into the project\u2019s \u201C" + path.basename(r.dir) + "\u201D folder." : " Save the project first and the files will be copied next to it." };
  }
  const fail = (e) => { setNote(""); setErr(e.message || String(e)); };

  async function add(files) {
    if (!files.length) return;
    try { const n = await addAssets(client, files); say("Added " + n + (n === 1 ? " file" : " files") + " to " + label + "."); await load(); }
    catch (e) { fail(e); }
  }
  const counts = {}; TYPES.forEach(([t]) => { counts[t] = 0; });
  (items || []).forEach((a) => { counts.all++; if (counts[a.kind] !== undefined) counts[a.kind]++; });
  const ql = q.trim().toLowerCase();
  const shown = (items || []).filter((a) => (type === "all" || a.kind === type) && (!ql || (a.name + " " + a.group).toLowerCase().indexOf(ql) !== -1));
  const selected = (items || []).filter((a) => sel.indexOf(a.path) !== -1);
  const toggle = (a) => setSel((s) => (s.indexOf(a.path) === -1 ? s.concat([a.path]) : s.filter((x) => x !== a.path)));
  const mogrt = selected.length === 1 && /\.mogrt$/i.test(selected[0].name) && !isAE;

  async function importList(list) {
    try {
      const l = await local(list);
      const r = await lib("importFiles", { paths: l.paths, bin: "Frameshift / " + label });
      say("Imported " + r.imported + (r.imported === 1 ? " file" : " files") + " into the “Frameshift / " + label + "” " + (isAE ? "folder" : "bin") + "." + l.where + (r.failed && r.failed.length ? " Couldn’t import: " + r.failed.join(", ") : ""));
    } catch (e) { fail(e); }
  }
  const importSel = () => importList(selected);
  async function place() {
    try {
      const l = await local(selected);
      if (mogrt) { const r = await lib("placeMogrt", { path: l.paths[0] }); say("Placed at the playhead on V" + r.track + "." + l.where); return; }
      const r = await lib("placeFiles", { paths: l.paths, bin: "Frameshift / " + label });
      say("Placed " + r.placed + (r.placed === 1 ? " file" : " files") + (isAE ? " in " + r.where : " at the playhead on " + r.where) + "." + l.where);
    } catch (e) { fail(e); }
  }
  // Dragging a card onto the timeline or the Project panel: hand Premiere the project's own copy.
  function dragStart(e, a) {
    try {
      const list = sel.indexOf(a.path) !== -1 ? selected : [a];
      const r = copyToProject(list.map((x) => x.path), proj);
      r.paths.forEach((p, i) => e.dataTransfer.setData("com.adobe.cep.dnd.file." + i, p));
      e.dataTransfer.effectAllowed = "copy";
    } catch (err2) { fail(err2); }
  }
  const reveal = async () => lib("openFolder", { path: selected.length === 1 ? selected[0].path : await assetsDir(client) }).catch(fail);
  async function remove() {
    try { for (const a of selected) await removeAsset(a); say("Moved " + selected.length + (selected.length === 1 ? " file" : " files") + " to the library’s _Removed folder."); await load(); }
    catch (e) { fail(e); }
  }

  return (
    <div className={"screen assets" + (dragging ? " dragging" : "")}
      onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }}
      onDrop={(e) => { e.preventDefault(); setDragging(false); add(Array.from(e.dataTransfer.files || []).map((f) => f.path).filter(Boolean)); }}>

      <div className="seg" role="radiogroup" aria-label="Whose assets">
        <button role="radio" aria-checked={owner === "client"} className={owner === "client" ? "on" : ""} disabled={!active} onClick={() => setOwner("client")}>
          {active ? active.name : "No client chosen"}
        </button>
        <button role="radio" aria-checked={owner === "common"} className={owner === "common" ? "on" : ""} onClick={() => setOwner("common")}>Common</button>
      </div>
      {!active && <p className="help">Pick a client at the top to see their own assets. <button className="link-btn" onClick={goDNA}>Add a client</button></p>}

      <div className="assets-bar">
        <div className="chips" role="group" aria-label="Type">
          {TYPES.map(([t, l]) => (
            <button key={t} className={"chip" + (type === t ? " on" : "")} aria-pressed={type === t} onClick={() => setType(t)} disabled={t !== "all" && !counts[t]}>
              {l}<span className="num">{counts[t]}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="inline assets-tools">
        <button className="ghost tight" onClick={() => add(pickFiles("Add files to " + label, ""))}><Plus /> Add files…</button>
        <button className="ghost tight" onClick={async () => lib("openFolder", { path: await assetsDir(client) }).catch(fail)}><Folder /> Open folder</button>
      </div>
      {items && items.length > 0 && <p className="help">{isAE ? "Select files, then Import or Add to comp." : "Drag a file onto the timeline, or select it and press At playhead."} The project gets its own copy, so it still has the file when you share it.</p>}
      {items && items.length > 12 && (
        <input className="search" type="search" name="asset-filter" autoComplete="off" spellCheck={false} aria-label="Filter assets" placeholder="Filter by name…" value={q} onChange={(e) => setQ(e.target.value)} />
      )}

      <div aria-live="polite">
        {note && <p className="msg good">{note}</p>}
        {err && <p className="msg bad">{err}</p>}
      </div>

      {items === null ? <p className="help pad">Loading…</p> : !items.length ? (
        <div className="empty drop-hint">
          <p className="empty-title">No {label} assets yet</p>
          <p className="dim">Add the things you reuse: stick figures, logos, icons, sounds, templates. Drag files here or use Add files.</p>
        </div>
      ) : (
        <ul className="grid">
          {shown.map((a) => {
            const on = sel.indexOf(a.path) !== -1;
            return (
              <li key={a.path}>
                <button className={"card" + (on ? " on" : "")} aria-pressed={on} onClick={() => toggle(a)} draggable={!isAE} onDragStart={(e) => dragStart(e, a)} onDoubleClick={() => { setSel([a.path]); importList([a]); }} title={a.name}>
                  <span className="thumb"><Thumb a={a} /></span>
                  <span className="card-name trunc">{a.name.replace(/\.[^.]+$/, "")}</span>
                  <span className="card-sub trunc">{a.group || ext(a.name)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {items && items.length > 0 && !shown.length && <p className="help pad">Nothing matches.</p>}

      {selected.length > 0 && (
        <div className="action-bar" role="region" aria-label="Selected assets">
          {!confirm ? (
            <>
              <span className="sel-count">{selected.length} selected</span>
              <button className="primary" onClick={importSel}><Download /> Import</button>
              <button className="ghost" onClick={place}>{isAE ? "Add to comp" : "At playhead"}</button>
              <button className="icon-btn" onClick={reveal} aria-label="Show in folder" title="Show in folder"><Folder /></button>
              <button className="icon-btn" onClick={() => setConfirm(true)} aria-label="Remove" title="Remove"><Close /></button>
            </>
          ) : (
            <>
              <span className="sel-count">Remove {selected.length === 1 ? selected[0].name : selected.length + " files"}?</span>
              <button className="ghost tight danger-btn" onClick={remove}>Remove</button>
              <button className="ghost tight" onClick={() => setConfirm(false)}>Keep</button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
