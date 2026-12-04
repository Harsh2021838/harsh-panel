// Frameshift - Pack, host side (Premiere Pro).
// analyze: every file the project points at, and which part of it the sequences use.
// pack:    save, Save As the archive copy, shift clip in/out points for trimmed files, relink, save.
// ES3 only, ASCII only. The panel calls $.HarshPack.call("name", {args}) and gets a JSON string.
(function () {
    var api = {};

    function hex4(n) { var h = n.toString(16); while (h.length < 4) h = "0" + h; return h; }
    function ser(v) {
        if (v === null || v === undefined) return "null";
        var t = typeof v;
        if (t === "number") return isFinite(v) ? String(v) : "null";
        if (t === "boolean") return v ? "true" : "false";
        if (t === "string") {
            if (!/["\\\x00-\x1f\x7f-\uffff]/.test(v)) return '"' + v + '"';
            var out = '"';
            for (var i = 0; i < v.length; i++) {
                var c = v.charCodeAt(i), ch = v.charAt(i);
                if (ch === '"') out += '\\"';
                else if (ch === "\\") out += "\\\\";
                else if (c < 32 || c > 126) out += "\\u" + hex4(c);
                else out += ch;
            }
            return out + '"';
        }
        if (v instanceof Array) {
            var a = [];
            for (var j = 0; j < v.length; j++) a.push(ser(v[j]));
            return "[" + a.join(",") + "]";
        }
        var parts = [];
        for (var k in v) if (v.hasOwnProperty(k)) parts.push(ser(k) + ":" + ser(v[k]));
        return "{" + parts.join(",") + "}";
    }

    function isSeq(pi) { try { return pi.isSequence(); } catch (e) { return false; } }
    function mediaPath(pi) { try { return pi.getMediaPath() || ""; } catch (e) { return ""; } }
    function makeTime(ticks) { var t = new Time(); t.ticks = String(Math.round(ticks)); return t; }
    function fileName(p) { return p ? new File(p).name : ""; }

    // Overlapping or touching uses become one span, so the list stays short and complete.
    function mergeSpans(spans) {
        spans.sort(function (x, y) { return x[0] - y[0]; });
        var out = [];
        for (var i = 0; i < spans.length; i++) {
            var last = out.length ? out[out.length - 1] : null;
            if (last && spans[i][0] <= last[1] + 0.5) { if (spans[i][1] > last[1]) last[1] = spans[i][1]; }
            else out.push([spans[i][0], spans[i][1]]);
        }
        return out;
    }

    // The part of a trimmed file that holds this clip's in..out, or null.
    function pieceFor(e, inT, outT) {
        var tol = 25401600000; // a tenth of a second, in ticks
        var lo = Math.min(inT, outT), hi = Math.max(inT, outT);
        for (var i = 0; i < e.pieces.length; i++) {
            if (lo >= e.pieces[i].a - tol && hi <= e.pieces[i].b + tol) return e.pieces[i];
        }
        return null;
    }

    function walk(item, bin, out) {
        for (var i = 0; i < item.children.numItems; i++) {
            var c = item.children[i];
            if (c.type === 2) walk(c, bin + "/" + c.name, out);
            else if (!isSeq(c)) out.push({ item: c, bin: bin });
        }
    }

    // Every clip in the given sequences. fn(clip, seq, trackName). Clips that are themselves
    // sequences (nests, multicam) go to nestFn(clip, seq) instead.
    function eachClipIn(seqList, fn, nestFn) {
        for (var s = 0; s < seqList.length; s++) {
            var seq = seqList[s];
            var groups = [seq.videoTracks, seq.audioTracks];
            for (var g = 0; g < 2; g++) {
                for (var t = 0; t < groups[g].numTracks; t++) {
                    var tr = groups[g][t];
                    for (var k = 0; k < tr.clips.numItems; k++) {
                        var clip = tr.clips[k];
                        if (!clip || !clip.projectItem) continue;
                        if (isSeq(clip.projectItem)) { if (nestFn) nestFn(clip, seq); continue; }
                        fn(clip, seq, (g === 0 ? "V" : "A") + (t + 1));
                    }
                }
            }
        }
    }
    function allSeqs(proj) {
        var out = [];
        for (var s = 0; s < proj.sequences.numSequences; s++) out.push(proj.sequences[s]);
        return out;
    }
    function seqId(seq) { try { return String(seq.sequenceID); } catch (e) { return ""; } }
    function nodeOf(pi) { try { return String(pi.nodeId); } catch (e) { return ""; } }
    function speedChanged(clip) {
        try { if (Math.abs(clip.getSpeed() - 1) > 0.0001) return true; } catch (e) {}
        try { if (clip.isSpeedReversed()) return true; } catch (e2) {}
        return false;
    }
    function proxyOf(pi) {
        try { if (pi.hasProxy()) { var p = pi.getProxyPath(); return p ? String(p) : ""; } } catch (e) {}
        return "";
    }
    function samePath(x, y) {
        if (x === y) return true;
        try { return new File(x).fsName === new File(y).fsName; } catch (e) { return false; }
    }

    // What the project holds: every media item, and for every sequence the files it uses
    // (which stretches, on which tracks) and the sequences nested inside it.
    api.analyze = function () {
        var proj = app.project;
        if (!proj || !proj.rootItem) throw new Error("Open a project first.");
        var list = [];
        walk(proj.rootItem, "", list);
        var items = [];
        for (var i = 0; i < list.length; i++) {
            var it = list[i].item, p2 = mediaPath(it);
            if (!p2) continue;
            var off = false;
            try { off = it.isOffline(); } catch (e) {}
            // Dynamic Link comps and motion graphics template media can't be relinked by a script
            var can = true;
            try { can = !!it.canChangeMediaPath(); } catch (eCan) {}
            items.push({ name: it.name, path: p2, bin: list[i].bin, offline: off, proxy: proxyOf(it), can: can });
        }
        var seqs = allSeqs(proj), byNode = {}, out = [];
        for (var s = 0; s < seqs.length; s++) { try { byNode[nodeOf(seqs[s].projectItem)] = seqId(seqs[s]); } catch (e3) {} }
        for (var s2 = 0; s2 < seqs.length; s2++) {
            var uses = {}, nested = {}, clips = 0;
            eachClipIn([seqs[s2]], function (clip, seq, track) {
                var p = mediaPath(clip.projectItem);
                if (!p) return;
                clips++;
                var a = clip.inPoint.seconds, b = clip.outPoint.seconds;
                var u = uses[p];
                if (!u) u = uses[p] = { spans: [], tracks: {}, speed: false };
                u.spans.push([Math.min(a, b), Math.max(a, b)]);
                u.tracks[track] = true;
                if (speedChanged(clip)) u.speed = true;
            }, function (clip) {
                var id = byNode[nodeOf(clip.projectItem)];
                if (id) nested[id] = true;
            });
            var useList = [];
            for (var p3 in uses) if (uses.hasOwnProperty(p3)) {
                var tr = [];
                for (var tn in uses[p3].tracks) if (uses[p3].tracks.hasOwnProperty(tn)) tr.push(tn);
                useList.push({ path: p3, spans: mergeSpans(uses[p3].spans), tracks: tr, speed: uses[p3].speed });
            }
            var nest = [];
            for (var n in nested) if (nested.hasOwnProperty(n)) nest.push(n);
            out.push({ id: seqId(seqs[s2]), name: seqs[s2].name, clips: clips, nested: nest, uses: useList });
        }
        return { projectName: proj.name, projectPath: proj.path, items: items, seqs: out };
    };

    // In the archive copy: drop unchosen sequences, shift clips on trimmed files, relink, attach
    // proxies, clear out what isn't used, save. The original project is only saved, never changed.
    api.pack = function (a) {
        var res = { adjusted: 0, relinked: 0, locked: 0, adjustFailed: [], relinkFailed: [], seqRemoved: 0, seqFailed: [], removed: 0, cleanError: "", proxies: 0, proxyFailed: [], proxyStale: [] };
        var f = new File(a.planFile);
        f.encoding = "UTF-8";
        if (!f.open("r")) throw new Error("Couldn't read the pack plan. Try again.");
        var plan = eval("(" + f.read() + ")");
        f.close();
        var byOrig = {};
        for (var i = 0; i < plan.length; i++) byOrig[plan[i].orig] = plan[i];

        if (app.project.path !== a.expectProject) throw new Error("A different project is open now. Open " + fileName(a.expectProject) + " and analyze again.");
        app.project.save();
        app.project.saveAs(a.newProject);

        var proj = null, want = fileName(a.newProject);
        for (var j = 0; j < app.projects.numProjects; j++) {
            if (fileName(app.projects[j].path) === want) { proj = app.projects[j]; break; }
        }
        if (!proj) throw new Error("Premiere didn't open the archive copy, so nothing was relinked. Your original project is unchanged.");

        // 0) keep only the chosen sequences (and what they nest)
        if (a.keepSeqs && a.keepSeqs.length) {
            var keep = {};
            for (var k0 = 0; k0 < a.keepSeqs.length; k0++) keep[a.keepSeqs[k0]] = true;
            var drop = [], every = allSeqs(proj);
            for (var d = 0; d < every.length; d++) if (!keep[seqId(every[d])]) drop.push(every[d]);
            for (var d2 = 0; d2 < drop.length; d2++) {
                var nm = drop[d2].name, gone = false;
                try { gone = proj.deleteSequence(drop[d2]); } catch (eS) {}
                if (gone) res.seqRemoved++; else res.seqFailed.push(nm);
            }
        }
        var seqs = allSeqs(proj);

        // 1) clips on trimmed files: shift in/out by the trim offset, keep their place on the timeline
        var usedNodes = {};
        eachClipIn(seqs, function (clip, seq, track) {
            usedNodes[nodeOf(clip.projectItem)] = true;
            var e = byOrig[mediaPath(clip.projectItem)];
            if (!e || !e.pieces || !e.pieces.length) return;
            var pc = pieceFor(e, Number(clip.inPoint.ticks), Number(clip.outPoint.ticks));
            if (!pc) { res.adjustFailed.push({ seq: seq.name, track: track, clip: clip.name, reason: "uses a part of the file that wasn't kept" }); return; }
            var off = Number(pc.off);
            if (!off) return;
            var st = Number(clip.start.ticks), en = Number(clip.end.ticks);
            var ni = Number(clip.inPoint.ticks) - off, no = Number(clip.outPoint.ticks) - off;
            try {
                clip.inPoint = makeTime(ni);
                clip.outPoint = makeTime(no);
                var okPos = Number(clip.start.ticks) === st && Number(clip.end.ticks) === en;
                if (!okPos) {
                    try { clip.start = makeTime(st); clip.end = makeTime(en); } catch (e2) {}
                    okPos = Number(clip.start.ticks) === st && Number(clip.end.ticks) === en;
                }
                var okIn = Math.abs(Number(clip.inPoint.ticks) - ni) < 1000 && Math.abs(Number(clip.outPoint.ticks) - no) < 1000;
                if (okIn && okPos) res.adjusted++;
                else res.adjustFailed.push({ seq: seq.name, track: track, clip: clip.name, reason: "in/out or position didn't take" });
            } catch (err) {
                res.adjustFailed.push({ seq: seq.name, track: track, clip: clip.name, reason: String(err.message || err) });
            }
        });

        // 2) relink every project item to its archived file; 3) proxies
        var list = [];
        walk(proj.rootItem, "", list);
        var unused = [], usedCount = 0;
        for (var un in usedNodes) if (usedNodes.hasOwnProperty(un) && un) usedCount++;
        var canClean = a.clean && usedCount > 0;
        if (a.clean && !canClean) res.cleanError = "couldn't tell which items are in use, so nothing was removed";
        for (var m = 0; m < list.length; m++) {
            var it = list[m].item, e3 = byOrig[mediaPath(it)];
            if (canClean && nodeOf(it) && !usedNodes[nodeOf(it)]) { unused.push(it); continue; }
            if (!e3) continue;
            var trimmed = e3.pieces && e3.pieces.length;
            try {
                var can = true;
                try { can = it.canChangeMediaPath(); } catch (eC) {}
                if (!can) { res.locked++; continue; }
                it.changeMediaPath(e3.newPath, true);
                if (samePath(mediaPath(it), e3.newPath)) {
                    res.relinked++;
                    if (trimmed) { try { it.clearInPoint(); it.clearOutPoint(); } catch (e4) {} }
                } else { res.relinkFailed.push({ name: it.name, path: e3.orig }); continue; }
            } catch (e5) {
                res.relinkFailed.push({ name: it.name, path: e3.orig, reason: String(e5.message || e5) });
                continue;
            }
            if (e3.proxy) {
                var okP = false;
                try { it.attachProxy(e3.proxy, 0); okP = samePath(proxyOf(it), e3.proxy); } catch (e6) {}
                if (okP) res.proxies++; else res.proxyFailed.push(it.name);
            } else if (trimmed && proxyOf(it)) {
                // a full-length proxy no longer matches a trimmed clip
                var off2 = false;
                try { if (it.detachProxy) { it.detachProxy(); off2 = !proxyOf(it); } } catch (e7) {}
                if (!off2) res.proxyStale.push(it.name);
            }
        }

        // 4) clear out what no remaining sequence uses
        if (canClean && unused.length) {
            try {
                var tmp = proj.rootItem.createBin("_Pack unused");
                if (!tmp) throw new Error("couldn't make a bin");
                for (var u = 0; u < unused.length; u++) { try { unused[u].moveBin(tmp); res.removed++; } catch (e8) {} }
                tmp.deleteBin();
            } catch (e9) { res.cleanError = String(e9.message || e9); res.removed = 0; }
        }
        // 5) sort the archive copy's Project panel into the standard bins (jsx/tidy.jsx)
        if (a.tidy) {
            try {
                if (!$.HarshTidy || !$.HarshTidy.tidyProject) throw new Error("Tidy isn't loaded");
                res.tidy = $.HarshTidy.tidyProject(proj);
            } catch (eT) { res.tidyError = String(eT.message || eT); }
        }
        proj.save();
        res.projectPath = proj.path;
        return res;
    };

    api.openProject = function (a) {
        if (!new File(a.path).exists) throw new Error("That project isn't there any more: " + a.path);
        app.openDocument(a.path, true, false, false, true);
        return true;
    };

    api.info = function () { return { project: app.project ? app.project.name : "", path: app.project ? app.project.path : "" }; };

    $.HarshPack = {
        version: 5,
        call: function (name, arg) {
            try {
                if (!api[name]) throw new Error("Unknown command: " + name);
                return ser({ ok: true, data: api[name](arg || {}) });
            } catch (e) {
                return ser({ ok: false, error: String(e.message || e) + (e.line ? " (line " + e.line + ")" : "") });
            }
        }
    };
})();
