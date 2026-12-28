// Headless-Chromium harness — serves this viewer with the *real* security
// headers (incl. CSP) from `_headers` and drives index.html, per the dev
// standards (§15) and DESIGN-SPEC §12/§13. Exit 1 on any failure.
//
// CI note: this runner's Chromium decodes WebM (VP8/VP9) but not the
// proprietary/removed codecs, so real-playback checks use the committed
// test/fixtures/sample.webm; every other fixture is generated here in Node
// (name-based gates need no real bytes).
import { chromium } from "playwright";
import http from "node:http";
import { readFileSync, writeFileSync, existsSync, statSync, mkdtempSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { checkPageView } from "./page-view.mjs";

const ROOT = process.cwd();
const PORT = Number(process.env.PORT) || 8099;

const H = {};
for (const line of readFileSync(join(ROOT, "_headers"), "utf8").split("\n")) {
  const m = line.match(/^[ \t]+([A-Za-z0-9-]+):[ \t]*(.+?)\s*$/);
  if (m && !line.trim().startsWith("#")) H[m[1]] = m[2];
}
if (!H["Content-Security-Policy"]) {
  console.error("FAIL: no Content-Security-Policy found in _headers");
  process.exit(1);
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
  ".json": "application/json", ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".xml": "application/xml", ".txt": "text/plain",
  ".webm": "video/webm", ".mp4": "video/mp4",
};
const mime = (p) => MIME[p.slice(p.lastIndexOf("."))] || "application/octet-stream";

const server = http.createServer((req, res) => {
  let p = decodeURIComponent((req.url || "/").split("?")[0]);
  if (p.endsWith("/")) p += "index.html";
  let fp = join(ROOT, p);
  if (!fp.startsWith(ROOT) || !existsSync(fp)) fp = join(ROOT, "index.html");
  try {
    res.writeHead(200, { ...H, "Content-Type": mime(fp) });
    res.end(readFileSync(fp));
  } catch (e) { res.writeHead(500); res.end(String(e)); }
});
await new Promise((r) => server.listen(PORT, r));

// -- fixtures: the real .webm is committed; the rest are name-based
const FIX = mkdtempSync(join(tmpdir(), "vv-fixtures-"));
const WEBM = join(ROOT, "test", "fixtures", "sample.webm");
writeFileSync(join(FIX, "test.json"), '{"hello":"data"}');
writeFileSync(join(FIX, "sample.xyz"), "not ours");
writeFileSync(join(FIX, "fake.avi"), "RIFF....AVI LIST....not a real avi");
// SRT sidecar: 2 cues, \r\n line endings — exercises the SRT → WebVTT converter
writeFileSync(join(FIX, "subs.srt"),
  "1\r\n00:00:00,000 --> 00:00:02,000\r\nHello subs\r\n\r\n2\r\n00:00:02,500 --> 00:00:04,000\r\nSecond cue\r\n");

const browser = await chromium.launch(
  process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}
);
const results = [];
const check = (name, ok, detail) => results.push([name, !!ok, detail]);
const errs = [];
const hook = (page) => {
  // the live analytics server is never part of a test; page-view.mjs covers it with a copy
  page.route("https://plausible.tgwab.us/**", (route) => route.abort());
  page.on("console", (m) => { if (m.type() === "error") errs.push(m.text()); });
  page.on("pageerror", (e) => errs.push(String(e)));
};

// -- main context: light system scheme, full toggle round-trip
const ctx = await browser.newContext({
  colorScheme: "light",
  viewport: { width: 1240, height: 800 },
  acceptDownloads: true,
});
const page = await ctx.newPage();
hook(page);
// instrument object-URL revocation before any page script runs
await page.addInitScript(() => {
  window.__revoked = [];
  const orig = URL.revokeObjectURL.bind(URL);
  URL.revokeObjectURL = (u) => { window.__revoked.push(String(u)); return orig(u); };
});
await page.goto(`http://localhost:${PORT}/`, { waitUntil: "load", timeout: 30000 });
await page.evaluate(() => document.fonts.ready);
check("font loads under CSP", await page.evaluate(() => [...document.fonts].some((f) => f.family.includes("JetBrains"))));
check("heading uses JetBrains Mono", await page.evaluate(() => {
  const el = document.querySelector(".doc-title") || document.querySelector(".empty-title");
  return el && getComputedStyle(el).fontFamily.includes("JetBrains Mono");
}));
check("light default with light system scheme", await page.evaluate(() => document.getElementById("bgPicker").value) === "#ffffff");
check("toggle present in toolbar", await page.evaluate(() => {
  const t = document.getElementById("themeToggle");
  return !!t && t.hasAttribute("aria-pressed") && !!t.closest("nav.actions");
}));
await page.click("#themeToggle");
check("toggle to dark sets picker #0d1117", await page.evaluate(() => document.getElementById("bgPicker").value) === "#0d1117");
check("choice persists (mykk-bg)", await page.evaluate(() => { try { return localStorage.getItem("mykk-bg") === "#0d1117"; } catch (e) { return false; } }));
await page.click("#themeToggle");
check("toggle back to light", await page.evaluate(() => document.getElementById("bgPicker").value) === "#ffffff");

// -- real playback: the committed WebM must actually decode (CI Chromium has VP8/VP9)
await page.setInputFiles("#fileInput", WEBM);
await page.waitForFunction(() => {
  const v = document.getElementById("player");
  return v && v.readyState >= 1 && v.videoWidth > 0;
}, null, { timeout: 15000 });
check("webm plays: loadedmetadata + intrinsic size + duration", await page.evaluate(() => {
  const v = document.getElementById("player");
  return v.videoWidth > 0 && v.videoHeight > 0 && v.duration > 0;
}));
check("viewing state + title + stage visible", await page.evaluate(() =>
  document.body.classList.contains("viewing") &&
  !document.getElementById("stage").hidden &&
  document.getElementById("docTitle").textContent === "sample.webm" &&
  document.title.startsWith("sample.webm")
));
check("metadata line filled", await page.evaluate(() =>
  /^\d+×\d+ · \d+:\d\d · .+ · .+/.test(document.getElementById("metaLine").textContent)
));

// keyboard: Space toggles paused; ArrowRight advances currentTime
await page.evaluate(() => {
  const v = document.getElementById("player");
  v.muted = true; v.pause(); v.currentTime = 0;
  document.body.focus();
});
await page.keyboard.press(" ");
await page.waitForFunction(() => !document.getElementById("player").paused, null, { timeout: 5000 });
check("Space plays (paused → playing)", true);
await page.keyboard.press(" ");
check("Space pauses again", await page.evaluate(() => document.getElementById("player").paused));
await page.evaluate(() => { document.getElementById("player").currentTime = 0; });
await page.keyboard.press("ArrowRight");
check("ArrowRight advances currentTime", await page.evaluate(() => document.getElementById("player").currentTime > 0));

// -- v2: frame-step while paused ("," / "." nudge ∓/± 1/30 s, clamped)
await page.evaluate(() => {
  const v = document.getElementById("player");
  v.pause(); v.currentTime = 1;
  document.body.focus();
});
await page.keyboard.press(".");
const ft1 = await page.evaluate(() => {
  const v = document.getElementById("player");
  return [v.currentTime, v.paused];
});
check('"." steps forward 1/30 s while paused', Math.abs(ft1[0] - (1 + 1 / 30)) < 0.01 && ft1[1], `t=${ft1[0]}`);
await page.keyboard.press(",");
const ft2 = await page.evaluate(() => document.getElementById("player").currentTime);
check('"," steps back 1/30 s', Math.abs(ft2 - 1) < 0.01, `t=${ft2}`);
await page.evaluate(() => { const v = document.getElementById("player"); const p = v.play(); if (p && p.catch) p.catch(() => {}); });
await page.keyboard.press(".");
check('"." while playing pauses first (documented in the hint)', await page.evaluate(() => document.getElementById("player").paused));

// -- v2: loop toggle (L key + header iconbtn state, §6.3 conventions)
await page.keyboard.press("l");
check("L toggles loop on (aria-pressed + .active, button in .actions)", await page.evaluate(() => {
  const v = document.getElementById("player"), b = document.getElementById("btnLoop");
  return v.loop && !b.hidden && !!b.closest("nav.actions") &&
    b.getAttribute("aria-pressed") === "true" && b.classList.contains("active");
}));
await page.keyboard.press("l");
check("L toggles loop off", await page.evaluate(() => {
  const v = document.getElementById("player"), b = document.getElementById("btnLoop");
  return !v.loop && b.getAttribute("aria-pressed") === "false" && !b.classList.contains("active");
}));

// -- v2: playback speed cycles 0.75 → 1 → 1.25 → 1.5 → 2 → 0.75 (face + aria-label track)
const wantSpeeds = [1.25, 1.5, 2, 0.75, 1];
const speedSeq = [];
for (let i = 0; i < wantSpeeds.length; i++) {
  await page.click("#btnSpeed");
  speedSeq.push(await page.evaluate(() => {
    const v = document.getElementById("player"), b = document.getElementById("btnSpeed");
    return [v.playbackRate, b.textContent, b.getAttribute("aria-label")];
  }));
}
check("speed cycles with playbackRate + face + aria-label in sync",
  speedSeq.every(([r, face, al], i) =>
    r === wantSpeeds[i] && face === wantSpeeds[i] + "×" && al === "Playback speed: " + wantSpeeds[i] + "×"),
  JSON.stringify(speedSeq));
await page.click("#btnSpeed");   // leave at 1.25× to prove the per-file reset after replace

// -- v2: PiP button visibility matches the API flag (never invoke PiP headless)
const pipEnabled = await page.evaluate(() => !!document.pictureInPictureEnabled);
const pipVisible = await page.evaluate(() => !document.getElementById("btnPip").hidden);
check("PiP button visibility matches document.pictureInPictureEnabled", pipVisible === pipEnabled,
  `enabled=${pipEnabled} visible=${pipVisible}`);

// -- v2: Media Session metadata title = file name
check("mediaSession metadata title equals the file name", await page.evaluate(() =>
  !("mediaSession" in navigator) ||
  (navigator.mediaSession.metadata && navigator.mediaSession.metadata.title === "sample.webm")
));

// -- v2: subtitle sidecar attaches while a video is open (SRT → WebVTT)
await page.setInputFiles("#fileInput", join(FIX, "subs.srt"));
await page.waitForFunction(() => {
  const v = document.getElementById("player");
  return v.querySelector("track") && v.textTracks.length === 1 &&
    v.textTracks[0].cues && v.textTracks[0].cues.length === 2;
}, null, { timeout: 10000 });
check("srt sidecar attaches (single track, mode showing, toast)", await page.evaluate(() => {
  const v = document.getElementById("player"), b = document.getElementById("btnSubs");
  return v.textTracks[0].mode === "showing" && !b.hidden &&
    b.getAttribute("aria-pressed") === "true" &&
    document.getElementById("toast").textContent === "Subtitles attached — press c to toggle";
}));
check("srt → vtt conversion correct (2 cues, comma→dot, \\r\\n handled)", await page.evaluate(() => {
  const cues = document.getElementById("player").textTracks[0].cues;
  return cues[0].startTime === 0 && Math.abs(cues[0].endTime - 2) < 1e-6 && cues[0].text === "Hello subs" &&
    Math.abs(cues[1].startTime - 2.5) < 1e-6 && Math.abs(cues[1].endTime - 4) < 1e-6 && cues[1].text === "Second cue";
}));
await page.evaluate(() => document.body.focus());
await page.keyboard.press("c");
check("c toggles subtitles to hidden", await page.evaluate(() =>
  document.getElementById("player").textTracks[0].mode === "hidden" &&
  document.getElementById("btnSubs").getAttribute("aria-pressed") === "false"
));
const subTrackUrl = await page.evaluate(() => document.querySelector("#player track").src);

// grab-frame: click the camera button, catch the download, verify PNG magic + intrinsic dims
const dlPromise = page.waitForEvent("download", { timeout: 10000 });
await page.click("#btnFrame");
const dl = await dlPromise;
const dlPath = await dl.path();
const png = readFileSync(dlPath);
const pngMagic = png.length > 24 && png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47;
const pngW = png.readUInt32BE(16), pngH = png.readUInt32BE(20);
const [vw, vh] = await page.evaluate(() => {
  const v = document.getElementById("player");
  return [v.videoWidth, v.videoHeight];
});
check("grab-frame downloads a real PNG", pngMagic, dl.suggestedFilename());
check("frame PNG has the video's intrinsic dimensions", pngW === vw && pngH === vh, `${pngW}×${pngH} vs ${vw}×${vh}`);
check("frame filename is <basename>-<m>m<s>s.png", /^sample-\d+m\d+s\.png$/.test(dl.suggestedFilename()), dl.suggestedFilename());

// drop-to-replace revokes the previous object URL; Clear revokes the current one
const url1 = await page.evaluate(() => document.getElementById("player").currentSrc);
await page.setInputFiles("#fileInput", WEBM);
await page.waitForFunction((u) => window.__revoked.includes(u), url1, { timeout: 5000 });
check("replace revokes the previous object URL", true);
check("new video clears the sidecar: track gone, button hidden, blob URL revoked",
  await page.evaluate((u) => window.__revoked.includes(u) &&
    !document.querySelector("#player track") &&
    document.getElementById("btnSubs").hidden, subTrackUrl));
check("speed resets to 1× on a new file", await page.evaluate(() =>
  document.getElementById("player").playbackRate === 1 &&
  document.getElementById("btnSpeed").textContent === "1×"
));
const url2 = await page.evaluate(() => document.getElementById("player").currentSrc);
check("load: URL reflects ?name=sample.webm", await page.evaluate(() =>
  new URLSearchParams(location.search).get("name")) === "sample.webm");
await page.click("#btnClear");
check("Clear revokes the object URL and resets the shell", await page.evaluate((u) =>
  window.__revoked.includes(u) &&
  !document.getElementById("empty").hidden &&
  document.getElementById("stage").hidden &&
  !document.body.classList.contains("viewing"), url2));
check("clear: ?name= removed from the URL", await page.evaluate(() =>
  new URLSearchParams(location.search).get("name")) === null);

// -- v2: a sidecar with NO video open keeps the normal rejection path
// (.srt/.vtt are unmapped: family toast, no route card, no attach)
await page.setInputFiles("#fileInput", join(FIX, "subs.srt"));
await page.waitForFunction(() =>
  document.getElementById("toast").classList.contains("show") &&
  document.getElementById("toast").textContent.includes("isn’t a supported video file"),
null, { timeout: 5000 });
check(".srt with no video open gets the rejection toast, no attach", await page.evaluate(() =>
  document.getElementById("routeCard").hidden && !document.querySelector("#player track")
));

// -- accept-with-notice: .avi shows the honest no-decoder card, never a silent drop
await page.setInputFiles("#fileInput", join(FIX, "fake.avi"));
check(".avi shows the accept-with-notice card", await page.evaluate(() =>
  !document.getElementById("notice").hidden &&
  document.getElementById("noticeTitle").textContent.includes(".avi") &&
  document.getElementById("noticeNote").textContent === "Your file was not uploaded anywhere."
));
// showLegacyNotice() calls clearAll() first, which wipes ?name=; it must then
// re-assert the name it is about to put in the title, or the two disagree.
check(".avi notice still names the file in ?name=", await page.evaluate(() =>
  new URLSearchParams(location.search).get("name") === "fake.avi" &&
  document.getElementById("docTitle").textContent === "fake.avi"));
await page.click("#btnClear");

// -- family router: a sibling's type gets the offer card, not the toast
await page.setInputFiles("#fileInput", join(FIX, "test.json"));
await page.waitForSelector("#routeCard:not([hidden])", { timeout: 5000 });
check("route card offers Data Viewer for .json", await page.evaluate(() =>
  document.getElementById("routeMsg").textContent.includes("belongs to Data Viewer")
));
check("route card focuses #routeGo", await page.evaluate(() => document.activeElement === document.getElementById("routeGo")));
await page.keyboard.press("Tab");
const tab1 = await page.evaluate(() => document.activeElement.id);
await page.keyboard.press("Tab");
const tab2 = await page.evaluate(() => document.activeElement.id);
check("Tab wraps between the two buttons", tab1 === "routeDismiss" && tab2 === "routeGo", `${tab1} → ${tab2}`);
await page.keyboard.press("Escape");
check("Escape dismisses the route card", await page.evaluate(() => document.getElementById("routeCard").hidden));
await page.setInputFiles("#fileInput", join(FIX, "test.json"));
await page.waitForSelector("#routeCard:not([hidden])", { timeout: 5000 });
await page.click("#routeDismiss");
check("Not now dismisses the route card", await page.evaluate(() => document.getElementById("routeCard").hidden));

// -- v2: shortcuts stay inert while the route card is open (§6.10 owns the keyboard)
await page.setInputFiles("#fileInput", WEBM);
await page.waitForFunction(() => {
  const v = document.getElementById("player");
  return v && v.readyState >= 1 && !document.getElementById("stage").hidden;
}, null, { timeout: 15000 });
await page.evaluate(() => {
  const v = document.getElementById("player");
  v.pause(); v.currentTime = 1; v.loop = false;
  document.body.focus();
});
await page.setInputFiles("#fileInput", join(FIX, "test.json"));
await page.waitForSelector("#routeCard:not([hidden])", { timeout: 5000 });
await page.keyboard.press("l");
await page.keyboard.press(".");
check("shortcuts inert while the route card is open", await page.evaluate(() => {
  const v = document.getElementById("player");
  return !v.loop && Math.abs(v.currentTime - 1) < 1e-6 && !document.getElementById("routeCard").hidden;
}));
await page.keyboard.press("Escape");

// -- v2: volume + mute persist across reload (fv-vol / fv-muted)
await page.evaluate(() => { const v = document.getElementById("player"); v.volume = 0.3; v.muted = true; });
await page.waitForFunction(() => {
  try { return localStorage.getItem("fv-vol") === "0.3" && localStorage.getItem("fv-muted") === "1"; }
  catch (e) { return false; }
}, null, { timeout: 5000 });
await page.reload({ waitUntil: "load" });
check("volume + mute persist across reload", await page.evaluate(() => {
  const v = document.getElementById("player");
  return Math.abs(v.volume - 0.3) < 1e-6 && v.muted === true;
}));

// -- unmapped extension keeps the plain rejection toast
await page.setInputFiles("#fileInput", join(FIX, "sample.xyz"));
await page.waitForSelector(".toast.show", { timeout: 5000 });
check("unmapped type gets the rejection toast", await page.evaluate(() =>
  document.getElementById("toast").textContent === "“sample.xyz” isn’t a supported video file" &&
  document.getElementById("routeCard").hidden
));
await ctx.close();

// -- direct visit with ?name=: empty-state names the last-viewed file
const q3 = await browser.newContext().then((c) => c.newPage());
hook(q3);
await q3.goto(`http://localhost:${PORT}/?name=${encodeURIComponent("sample.webm")}`, { waitUntil: "load", timeout: 30000 });
check("?name=: 'shared for' sub-line names the file", await q3.evaluate(() => {
  const sub = document.querySelector(".empty-sub");
  return /shared for/.test(sub.textContent) && /sample\.webm/.test(sub.textContent);
}));
await q3.context().close();

// -- ?name= carrying markup renders as TEXT, never parsed as HTML
const q4 = await browser.newContext().then((c) => c.newPage());
hook(q4);
const HOSTILE_NAME = "<img src=x onerror=alert(1)>.webm";
await q4.goto(`http://localhost:${PORT}/?name=${encodeURIComponent(HOSTILE_NAME)}`, { waitUntil: "load", timeout: 30000 });
check("?name=: hostile markup shows as literal text, never parsed", await q4.evaluate((name) => {
  const sub = document.querySelector(".empty-sub");
  return sub.textContent.includes(name)                 // present, verbatim
    && sub.querySelector("img") === null                // no element was built
    && sub.childNodes.length === 1                      // and the sub-line is
    && sub.childNodes[0].nodeType === 3;                // exactly one text node
}, HOSTILE_NAME));
await q4.context().close();

// -- ?name= with a quote payload: asserted for ENCODING FIDELITY, not for
// attribute escaping. This sink is textContent and the name never lands in
// attribute position, so a quote cannot open an attribute here no matter how
// the value is handled — a test claiming otherwise passes unconditionally and
// was removed rather than shipped (it passed against a raw innerHTML sink).
// What this DOES catch is a naive escaper added upstream: any repo that starts
// pre-escaping the name would show a literal &quot; here and fail.
const QUOTE_NAME = 'a" b\' c & d.webm';
const q5 = await browser.newContext().then((c) => c.newPage());
hook(q5);
await q5.goto(`http://localhost:${PORT}/?name=${encodeURIComponent(QUOTE_NAME)}`, { waitUntil: "load", timeout: 30000 });
check("?name=: quotes and ampersands survive verbatim as text", await q5.evaluate((name) => {
  const sub = document.querySelector(".empty-sub");
  return sub.textContent.includes(name);
}, QUOTE_NAME));
await q5.context().close();

// -- opened from disk, as the README says: every script must load from index.html's
// own folder, not from the site's root
const pDisk = await browser.newContext().then((c) => c.newPage());
hook(pDisk);
await pDisk.goto(pathToFileURL(join(ROOT, "index.html")).href, { waitUntil: "load", timeout: 30000 });
await pDisk.setInputFiles("#fileInput", WEBM);
check("opened from disk: a chosen video plays", await pDisk.waitForFunction(() => {
  const v = document.getElementById("player");
  return document.body.classList.contains("viewing") && v && v.videoWidth > 0 && v.duration > 0;
}, null, { timeout: 10000 }).then(() => true, () => false));
await pDisk.context().close();

// -- footer year: comes from the visitor's clock, so set that clock to a later year
const pYear = await browser.newContext().then((c) => c.newPage());
hook(pYear);
await pYear.clock.setFixedTime(new Date("2031-06-15T12:00:00Z"));
await pYear.goto(`http://localhost:${PORT}/`, { waitUntil: "load", timeout: 30000 });
const footerYear = await pYear.evaluate(() => document.getElementById("footer-year").textContent);
check("footer shows the current year", footerYear === "2031", footerYear);
await pYear.context().close();

// -- fresh context with dark system scheme: must default dark
const ctx2 = await browser.newContext({ colorScheme: "dark" });
const p2 = await ctx2.newPage();
hook(p2);
await p2.goto(`http://localhost:${PORT}/`, { waitUntil: "load", timeout: 30000 });
check("system-dark default (#0d1117)", await p2.evaluate(() => document.getElementById("bgPicker").value) === "#0d1117");

// -- receiver hardening: a malformed #fvh must boot clean and clear the hash
const p3 = await ctx2.newPage();
hook(p3);
await p3.goto(`http://localhost:${PORT}/#fvh=%zz`, { waitUntil: "load", timeout: 30000 });
check("#fvh=%zz boots clean and clears the hash", await p3.evaluate(() =>
  location.hash === "" && !document.getElementById("empty").hidden
));
await ctx2.close();

// -- Every file this site actually ships JavaScript in. Today that is
// index.html alone; it becomes index.html + app.js the moment the inline
// script is extracted. Two checks below scanned index.html directly, which
// coupled them to that layout rather than to what they assert.
const SHIPPED = ["index.html", ...readdirSync(ROOT).filter((f) => f.endsWith(".js"))]
  .filter((f) => existsSync(join(ROOT, f)));
const shippedSrc = SHIPPED.map((f) => readFileSync(join(ROOT, f), "utf8")).join("\n");
const idx = readFileSync(join(ROOT, "index.html"), "utf8");   // markup checks stay on the document

// -- FV-MAP governance: the block between the markers deep-equals the canonical map
//
// Located by CONTENT, not by filename. The §6.10 contract is "this block
// matches family-map.json"; where it lives is not part of it. Reading
// index.html only meant that moving the script to a .js file left mStart at
// -1, a nonsense slice, and a failure reading as a map mismatch rather than
// as a missing block.
const FV_MARK = "/* FV-MAP-START";
const fvFile = SHIPPED.find((f) => readFileSync(join(ROOT, f), "utf8").includes(FV_MARK));
const fvText = fvFile ? readFileSync(join(ROOT, fvFile), "utf8") : "";
check("FV-MAP block is present in exactly one shipped file", !!fvFile, fvFile || "no file contains " + FV_MARK);
const mStart = fvText.indexOf(FV_MARK);
const mEnd = fvText.indexOf("/* FV-MAP-END */");
let mapOk = false, mapDetail = "";
try {
  const block = fvText.slice(fvText.indexOf("*/", mStart) + 2, mEnd);
  const got = new Function(block + "; return { FAMILY, FAMILY_HUB, FAMILY_NAMES, FAMILY_MAP };")();
  const want = JSON.parse(readFileSync(join(ROOT, "test", "family-map.json"), "utf8"));
  const deepEq = (a, b) => JSON.stringify(sort(a)) === JSON.stringify(sort(b));
  const sort = (o) => (o && typeof o === "object" && !Array.isArray(o))
    ? Object.keys(o).sort().reduce((r, k) => (r[k] = sort(o[k]), r), {}) : o;
  mapOk = mStart !== -1 && mEnd !== -1 &&
    deepEq(got.FAMILY, want.family) && got.FAMILY_HUB === want.hub &&
    deepEq(got.FAMILY_NAMES, want.names) && deepEq(got.FAMILY_MAP, want.map);
  if (!mapOk) mapDetail = "FV-MAP block ≠ family-map.json";
} catch (e) { mapDetail = String(e); }
check("FV-MAP block deep-equals canonical family-map.json", mapOk, mapDetail);

// -- static assertions
const sz = (p) => (existsSync(join(ROOT, p)) ? statSync(join(ROOT, p)).size : 0);
check("fonts present", sz("fonts/JetBrainsMono-Bold.subset.woff2") > 10000 && sz("fonts/JetBrainsMono-ExtraBold.subset.woff2") > 10000 && sz("fonts/OFL.txt") > 0);
check("favicon.ico present", sz("favicon.ico") > 2000);
check("og.png + apple-touch-icon.png present", sz("og.png") > 10000 && sz("apple-touch-icon.png") > 500);
check("site.webmanifest valid", (() => { try { return !!JSON.parse(readFileSync(join(ROOT, "site.webmanifest"), "utf8")).name; } catch (e) { return false; } })());
check("llms/ads/security.txt present", sz("llms.txt") > 0 && sz("ads.txt") > 0 && sz(".well-known/security.txt") > 0);
const csp = H["Content-Security-Policy"];
check("CSP: default-src 'none' + media-src 'self' blob:", /default-src 'none'/.test(csp) && /media-src 'self' blob:/.test(csp));
check("CSP allows self fonts + manifest", /font-src[^;]*'self'/.test(csp) && /manifest-src 'self'/.test(csp));
check("head links (manifest + favicon.ico)", idx.includes('rel="manifest"') && idx.includes("/favicon.ico"));
// Scans every shipped source, not just index.html. Against the document alone
// this check would keep PASSING after the inline script is extracted -- it
// would simply have nothing left to look at, which is the failure mode where a
// green result means the instrument stopped rather than the hazard went away.
check("no eval / new Function in any shipped source",
  !/\beval\s*\(/.test(shippedSrc) && !/new Function/.test(shippedSrc),
  `scanned: ${SHIPPED.join(", ")}`);

// External-resource network noise (analytics offline) is allowed; CSP
// violations always fail. They are matched first, because Chromium prints the
// whole policy in the message, and the policy names the Plausible host.
const CSP = /Content Security Policy/i;
const ALLOW = [/plausible/i, /net::ERR/i, /Failed to load resource/i];
const real = errs.filter((e) => CSP.test(e) || !ALLOW.some((re) => re.test(e)));
check("no unexpected console/CSP errors", real.length === 0, real[0]);

// -- what the analytics server gets: never a file name, a link in a file, or a private referrer
await checkPageView({ browser, check, root: ROOT, port: PORT, sample: "page-view-sample.webm", linked: false });

await browser.close();
server.close();

let failed = 0;
for (const [name, ok, detail] of results) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? "  — " + String(detail).slice(0, 160) : ""}`);
  if (!ok) failed++;
}
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
