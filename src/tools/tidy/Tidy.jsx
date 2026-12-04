// Tidy: one click sorts the whole Project panel into six bins (Premiere) or folders (After Effects):
// 01_Asset, 02_Raw, 03_Sequence, 04_Audio, 05_Graphics(comp) and Unused. Nothing is deleted except
// bins that end up empty. Host side: jsx/tidy.jsx.
import React, { useEffect, useState } from "react";
import { makeHost, hostApp } from "../../host.js";

const call = makeHost("tidy.jsx", "HarshTidy");
const AE = hostApp === "AEFT";
const WHAT = AE
  ? {
    "01_Asset": "Footage, icons, images",
    "02_Raw": "Video from a folder called Raw",
    "03_Sequence": "Main comps (the ones you link to Premiere)",
    "04_Audio": "Audio files",
    "05_Graphics(comp)": "Precomps (comps used inside other comps)",
    Unused: "Footage no comp uses",
  }
  : {
    "01_Asset": "B-roll videos, photos, images",
    "02_Raw": "The main raw video",
    "03_Sequence": "All sequences",
    "04_Audio": "Music, SFX, voice files",
    "05_Graphics(comp)": "After Effects comps, templates, adjustment layers, black video",
    Unused: "Anything no sequence uses",
  };
const word = AE ? "folder" : "bin";
const plural = (n, one) => n + " " + (n === 1 ? one : one + "s");

export default function Tidy({ report = () => {} }) {
  const [plan, setPlan] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState(null);

  async function check() {
    setErr(""); setBusy(true);
    try { setPlan(await call("plan")); } catch (e) { setErr(e.message); setPlan(null); }
    setBusy(false);
  }
  useEffect(() => { check(); }, []);
  useEffect(() => { report(busy ? { running: true } : null); }, [busy]);

  async function tidy() {
    setErr(""); setBusy(true);
    try {
      const r = await call("apply", { expect: plan.project });
      setDone(r);
      setPlan(await call("plan"));
    } catch (e) { setErr(e.message); }
    setBusy(false);
  }

  const clean = plan && plan.moves === 0 && plan.oldBins === 0;
  return (
    <div className="tool tidy">
      <p className="help">{"Sorts everything in the Project panel into these " + word + "s. Your " + (AE ? "comps and layers" : "timelines") + " are not touched, and nothing is deleted except " + word + "s left empty."}</p>

      <div aria-live="polite">{err && <p className="msg bad">{err}</p>}</div>

      {plan && (
        <section className="summary" aria-label="What will move">
          <div className="score">
            <span className={"score-num num " + (clean ? "ok" : "warn")}>{clean ? "✓" : plan.moves}</span>
            <div className="score-text">
              <b>{clean ? "Already tidy" : plural(plan.moves, "item") + " to move"}</b>
              <span>{plural(plan.total, "item") + " in the project" + (plan.oldBins ? " · " + plural(plan.oldBins, "old " + word) + " removed once empty" : "")}</span>
            </div>
          </div>
          <ul className="rows tidy-rows">
            {plan.bins.map((b) => (
              <li key={b.bin} className={"row tidy-row" + (b.count ? "" : " done")}>
                <div className="row-head">
                  <span className="row-main">
                    <span className="row-word">{b.bin}<span className="num tidy-count">{b.count}</span></span>
                    <span className="row-where"><span className="trunc">{b.count ? b.names.join(", ") + (b.count > b.names.length ? "…" : "") : WHAT[b.bin]}</span></span>
                  </span>
                </div>
              </li>
            ))}
          </ul>
          {done && <p className="msg good">{"Done: " + plural(done.moved, "item") + " moved, " + plural(done.removedBins, "empty " + word) + " removed" + (done.failed ? ", " + done.failed + " could not be moved" : "") + "." + (AE ? " Undo once (Cmd+Z) to put everything back." : "")}</p>}
          <div className="summary-acts">
            <button className="primary" disabled={busy || clean} onClick={tidy}>{busy ? "Working…" : clean ? "Nothing to tidy" : "Tidy " + word + "s"}</button>
            <button className="ghost" disabled={busy} onClick={check}>Check again</button>
          </div>
        </section>
      )}
      {!plan && busy && <p className="help">{"Reading the project…"}</p>}
      {!plan && !busy && <button className="primary" onClick={check}>Check project</button>}
    </div>
  );
}
