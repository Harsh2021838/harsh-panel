// Frameshift - Tidy, host side (Premiere Pro + After Effects). Global: $.HarshTidy.
// Sorts everything in the Project panel into six bins. Nothing is deleted except bins left empty.
//   plan:  what would move where (changes nothing)
//   apply: do it
// Pack calls $.HarshTidy.tidyProject(project) on the archive copy.
// ES3 only, ASCII only. The panel calls $.HarshTidy.call("name", {args}) and gets a JSON string.
(function () {
    var api = {};
    var BINS = { asset: "01_Asset", raw: "02_Raw", seq: "03_Sequence", audio: "04_Audio", gfx: "05_Graphics(comp)", unused: "Unused" };
    var ORDER = ["asset", "raw", "seq", "audio", "gfx", "unused"];
    var AUDIO = " wav mp3 aif aiff m4a aac flac ogg bwf ";
    var VIDEO = " mp4 mov m4v mxf mts m2ts mkv avi webm mpg mpeg 3gp braw r3d crm ari insv ";
    var GFX = " aep aepx aegraphic mogrt prgraphic ";

    function hex4(n) { var h = n.toString(16); while (h.length < 4) h = "0" + h; return h; }
    function ser(v) {
        if (v === null || v === undefined) return "null";
        var t = typeof v;
        if (t === "number") return isFinite(v) ? String(v) : "null";
        if (t === "boolean") return v ? "true" : "false";
        if (t === "string") {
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

    function isAE() { return typeof CompItem !== "undefined"; }
    function extOf(p) { var m = /\.([A-Za-z0-9]+)$/.exec(p || ""); return m ? m[1].toLowerCase() : ""; }
    function has(list, e) { return e !== "" && list.indexOf(" " + e + " ") >= 0; }
    // true when the file sits in a folder called Raw (also "02_Raw", "raw files")
    function inRaw(p) {
        var parts = String(p).split(/[\\\/]/);
        for (var i = 0; i < parts.length - 1; i++) if (/^(\d+[ _-]*)?raw( files?| footage)?$/i.test(parts[i])) return true;
        return false;
    }
    function isOurs(name) {
        for (var k in BINS) if (BINS.hasOwnProperty(k) && BINS[k] === name) return true;
        return false;
    }
    function summary(rows) {
        var by = {}, moves = 0;
        for (var i = 0; i < ORDER.length; i++) by[ORDER[i]] = { bin: BINS[ORDER[i]], count: 0, move: 0, names: [] };
        for (var r = 0; r < rows.length; r++) {
            var b = by[rows[r].target];
            b.count++;
            if (!rows[r].inPlace) { b.move++; moves++; }
            if (b.names.length < 3) b.names.push(rows[r].name);
        }
        var list = [];
        for (var o = 0; o < ORDER.length; o++) list.push(by[ORDER[o]]);
        return { bins: list, moves: moves, total: rows.length };
    }

    // ------------------------------------------------------------ Premiere Pro
    function nodeOf(pi) { try { return String(pi.nodeId); } catch (e) { return ""; } }
    function pathOf(pi) { try { return pi.getMediaPath() || ""; } catch (e) { return ""; } }
    function isSeqItem(pi) { try { return pi.isSequence(); } catch (e) { return false; } }

    function pproScan(proj) {
        var seqNodes = {}, used = {}, v1 = {}, s, t, k;
        for (s = 0; s < proj.sequences.numSequences; s++) {
            var seq = proj.sequences[s];
            try { seqNodes[nodeOf(seq.projectItem)] = true; } catch (e0) {}
            var groups = [seq.videoTracks, seq.audioTracks];
            for (var g = 0; g < 2; g++) {
                for (t = 0; t < groups[g].numTracks; t++) {
                    var tr = groups[g][t];
                    for (k = 0; k < tr.clips.numItems; k++) {
                        var clip = tr.clips[k];
                        if (!clip || !clip.projectItem) continue;
                        var n = nodeOf(clip.projectItem);
                        used[n] = true;
                        if (g === 0 && t === 0) { try { v1[n] = (v1[n] || 0) + (clip.end.seconds - clip.start.seconds); } catch (e1) {} }
                    }
                }
            }
        }
        var rows = [], bins = [];
        (function walk(bin, depth) {
            for (var i = 0; i < bin.children.numItems; i++) {
                var c = bin.children[i];
                if (c.type === 2) { bins.push({ bin: c, depth: depth, name: c.name, root: depth === 0 }); walk(c, depth + 1); continue; }
                rows.push({ item: c, name: c.name, node: nodeOf(c), parent: bin, parentName: depth === 0 ? "" : bin.name, parentDepth: depth });
            }
        })(proj.rootItem, 0);

        var anyRaw = false, top = 0, r;
        for (r = 0; r < rows.length; r++) {
            var row = rows[r], p = pathOf(row.item), e = extOf(p);
            row.video = has(VIDEO, e);
            if (seqNodes[row.node]) row.target = "seq";
            else if (!used[row.node]) row.target = "unused";
            else if (!p || has(GFX, e)) row.target = "gfx";
            else if (has(AUDIO, e)) row.target = "audio";
            else if (inRaw(p)) { row.target = "raw"; anyRaw = true; }
            else row.target = "asset";
            if (row.target === "asset" && row.video && (v1[row.node] || 0) > top) top = v1[row.node];
        }
        // no Raw folder on disk: the raw file is the video that fills most of V1
        if (!anyRaw && top > 0) {
            for (r = 0; r < rows.length; r++) if (rows[r].target === "asset" && rows[r].video && (v1[rows[r].node] || 0) >= top * 0.5) rows[r].target = "raw";
        }
        for (r = 0; r < rows.length; r++) rows[r].inPlace = rows[r].parentDepth === 1 && rows[r].parentName === BINS[rows[r].target];
        return { rows: rows, bins: bins };
    }

    function pproOldBins(scan) {
        var n = 0;
        for (var i = 0; i < scan.bins.length; i++) if (!(scan.bins[i].root && isOurs(scan.bins[i].name))) n++;
        return n;
    }

    function pproApply(proj) {
        var scan = pproScan(proj), made = {}, moved = 0, failed = 0, i;
        for (i = 0; i < scan.bins.length; i++) if (scan.bins[i].root && isOurs(scan.bins[i].name)) made[scan.bins[i].name] = scan.bins[i].bin;
        // make the bins in order, so they also sort in order
        for (i = 0; i < ORDER.length; i++) {
            var name = BINS[ORDER[i]], need = false;
            for (var r = 0; r < scan.rows.length; r++) if (scan.rows[r].target === ORDER[i]) { need = true; break; }
            if (need && !made[name]) {
                var nb = proj.rootItem.createBin(name);
                if (!nb) throw new Error("Couldn't make the bin " + name + ".");
                made[name] = nb;
            }
        }
        for (i = 0; i < scan.rows.length; i++) {
            var row = scan.rows[i];
            if (row.inPlace) continue;
            try { row.item.moveBin(made[BINS[row.target]]); moved++; } catch (e) { failed++; }
        }
        // old bins that are empty now, deepest first
        scan.bins.sort(function (x, y) { return y.depth - x.depth; });
        var removed = 0;
        for (i = 0; i < scan.bins.length; i++) {
            var b = scan.bins[i];
            if (b.root && isOurs(b.name)) continue;
            try { if (b.bin.children.numItems === 0) { b.bin.deleteBin(); removed++; } } catch (e2) {}
        }
        return { moved: moved, failed: failed, removedBins: removed };
    }

    // ------------------------------------------------------------ After Effects
    function aeDepth(item) { var d = 0, f = item.parentFolder; while (f && f !== app.project.rootFolder) { d++; f = f.parentFolder; } return d; }
    function aeScan() {
        var proj = app.project, rows = [], folders = [];
        for (var i = 1; i <= proj.numItems; i++) {
            var it = proj.item(i);
            if (it instanceof FolderItem) { folders.push({ folder: it, name: it.name, depth: aeDepth(it), root: it.parentFolder === proj.rootFolder }); continue; }
            var target = "";
            if (it instanceof CompItem) target = it.usedIn.length ? "gfx" : "seq";
            else if (it instanceof FootageItem) {
                var src = it.mainSource;
                if (!(src instanceof FileSource)) continue; // solids and placeholders stay where they are
                var p = "";
                try { p = src.file ? src.file.fsName : ""; } catch (e) {}
                if (!it.usedIn.length) target = "unused";
                else if (it.hasAudio && !it.hasVideo) target = "audio";
                else if (inRaw(p)) target = "raw";
                else target = "asset";
            } else continue;
            var pf = it.parentFolder;
            rows.push({ item: it, name: it.name, target: target, inPlace: pf !== proj.rootFolder && pf.parentFolder === proj.rootFolder && pf.name === BINS[target] });
        }
        return { rows: rows, bins: folders };
    }
    function aeOldBins(scan) {
        var n = 0;
        for (var i = 0; i < scan.bins.length; i++) {
            var f = scan.bins[i];
            if ((f.root && isOurs(f.name)) || f.name === "Solids") continue;
            n++;
        }
        return n;
    }
    function aeApply() {
        var scan = aeScan(), made = {}, moved = 0, removed = 0, i;
        app.beginUndoGroup("Frameshift Tidy");
        try {
            for (i = 0; i < scan.bins.length; i++) if (scan.bins[i].root && isOurs(scan.bins[i].name)) made[scan.bins[i].name] = scan.bins[i].folder;
            for (i = 0; i < ORDER.length; i++) {
                var name = BINS[ORDER[i]], need = false;
                for (var r = 0; r < scan.rows.length; r++) if (scan.rows[r].target === ORDER[i]) { need = true; break; }
                if (need && !made[name]) made[name] = app.project.items.addFolder(name);
            }
            for (i = 0; i < scan.rows.length; i++) {
                if (scan.rows[i].inPlace) continue;
                scan.rows[i].item.parentFolder = made[BINS[scan.rows[i].target]];
                moved++;
            }
            scan.bins.sort(function (x, y) { return y.depth - x.depth; });
            for (i = 0; i < scan.bins.length; i++) {
                var f = scan.bins[i];
                if ((f.root && isOurs(f.name)) || f.name === "Solids") continue;
                if (f.folder.numItems === 0) { f.folder.remove(); removed++; }
            }
        } finally { app.endUndoGroup(); }
        return { moved: moved, failed: 0, removedBins: removed };
    }

    // ------------------------------------------------------------ commands
    function projectPath() {
        if (isAE()) return app.project.file ? app.project.file.fsName : "";
        return app.project ? app.project.path : "";
    }
    api.plan = function () {
        if (!app.project) throw new Error("Open a project first.");
        var scan = isAE() ? aeScan() : pproScan(app.project);
        var out = summary(scan.rows);
        out.oldBins = isAE() ? aeOldBins(scan) : pproOldBins(scan);
        out.project = projectPath();
        out.app = isAE() ? "AEFT" : "PPRO";
        return out;
    };
    api.apply = function (a) {
        if (!app.project) throw new Error("Open a project first.");
        if (a.expect !== undefined && a.expect !== projectPath()) throw new Error("A different project is open now. Check again first.");
        return isAE() ? aeApply() : pproApply(app.project);
    };
    api.ping = function () { return true; };

    $.HarshTidy = {
        version: 1,
        tidyProject: function (proj) { return pproApply(proj); },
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
