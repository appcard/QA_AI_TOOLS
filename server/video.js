// Android screen recording per test, kept only for failed tests.
// `adb shell screenrecord` stops at 180 s, so segments are chained. Recording is
// best effort: every error is logged and swallowed, a test never waits on it.
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const ADB = process.env.ADB_PATH || "adb";
// ffmpeg: the env override, else a known install spot, else the first one on PATH.
const FFMPEG_EXE = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
const FFMPEG = process.env.FFMPEG_PATH ||
  [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "ffmpeg.exe"),
    "C:\\development\\thaichi\\node_modules\\ffmpeg-static\\ffmpeg.exe",
    "/opt/homebrew/bin/ffmpeg", // Homebrew, Apple silicon
    "/usr/local/bin/ffmpeg",    // Homebrew, Intel
    ...(process.env.PATH || "").split(path.delimiter).filter(Boolean).map((d) => path.join(d, FFMPEG_EXE)),
  ].filter(Boolean).find((p) => existsSync(p)) || null;
const SEG = Number(process.env.NTR_VIDEO_SEG) || 20;   // rolling segment length (s)
const KEEP = Number(process.env.NTR_VIDEO_KEEP) || 2;   // segments kept on device
export const CLIP = Number(process.env.NTR_VIDEO_CLIP) || 30; // failure.mp4 max length (s)
const ws = (serial, a) => (serial ? ["-s", serial, ...a] : a);

function run(bin, args, timeout = 30000) {
  return new Promise((resolve) => {
    let out = "", p;
    try { p = spawn(bin, args, { windowsHide: true }); } catch (e) { return resolve({ code: -1, out: e.message }); }
    const t = setTimeout(() => { try { p.kill(); } catch {} }, timeout);
    p.stdout?.on("data", (d) => (out += d)); p.stderr?.on("data", (d) => (out += d));
    p.on("error", (e) => { clearTimeout(t); resolve({ code: -1, out: e.message }); });
    p.on("close", (code) => { clearTimeout(t); resolve({ code, out }); });
  });
}

export function startRecording(serial, tag, log = console.warn) {
  const id = `ntrrec_${String(tag).replace(/\W+/g, "_")}_${Date.now()}`;
  const rec = { serial, id, segs: [], stopped: false, pid: null, done: Promise.resolve(), quick: 0 };
  const next = () => {
    if (rec.stopped) return;
    const remote = `/sdcard/${id}_${rec.n || 0}.mp4`;
    rec.segs.push(remote);
    // Rolling window: drop segments older than the last KEEP so disk stays flat.
    while (rec.segs.length > KEEP) { const old = rec.segs.shift(); run(ADB, ws(serial, ["shell", "rm", "-f", old]), 15000); }
    rec.n = (rec.n || 0) + 1;
    const t0 = Date.now();
    let p;
    // Run in a device shell that prints its own pid, so stop() kills only this
    // recorder - never another test's.
    try { p = spawn(ADB, ws(serial, ["shell", `screenrecord --time-limit ${SEG} ${remote} & echo NTRPID:$!; wait`]), { windowsHide: true }); }
    catch (e) { log(`video: screenrecord failed to start: ${e.message}`); return; }
    let err = "";
    p.stdout.on("data", (d) => { const m = /NTRPID:(\d+)/.exec(String(d)); if (m) rec.pid = m[1]; else err += d; });
    p.stderr.on("data", (d) => (err += d));
    rec.done = new Promise((r) => { p.on("close", r); p.on("error", (e) => { log(`video: ${e.message}`); r(); }); });
    p.on("close", () => {
      if (rec.stopped) return;
      if (Date.now() - t0 < 5000) {
        if (++rec.quick >= 3) { log(`video: screenrecord keeps exiting, giving up for this test: ${err.trim().slice(0, 200)}`); return; }
      } else rec.quick = 0;
      next();
    });
  };
  next();
  return rec;
}

// Stop recording. keep=false: delete device files. keep=true: pull into absDir,
// concatenate to failure.mp4 if ffmpeg is there, else keep the segments.
export async function stopRecording(rec, { keep, absDir, log = console.warn }) {
  if (!rec) return null;
  rec.stopped = true;
  try {
    if (rec.pid) await run(ADB, ws(rec.serial, ["shell", "kill", "-INT", rec.pid]), 8000);
    await Promise.race([rec.done, new Promise((r) => setTimeout(r, 6000))]);
    const rm = () => run(ADB, ws(rec.serial, ["shell", "rm", "-f", ...rec.segs]), 15000);
    if (!keep) { rm(); return null; }  // fire and forget
    await fs.mkdir(absDir, { recursive: true });
    const local = [];
    for (let i = 0; i < rec.segs.length; i++) {
      const dst = path.join(absDir, `failure-part${String(i + 1).padStart(2, "0")}.mp4`);
      const r = await run(ADB, ws(rec.serial, ["pull", rec.segs[i], dst]), 120000);
      if (r.code === 0 && existsSync(dst)) local.push(dst); else log(`video: pull failed for ${rec.segs[i]}: ${r.out.trim()}`);
    }
    rm();
    if (!local.length) return { file: null, note: "video missing: no segment could be pulled" };
    const out = path.join(absDir, "failure.mp4");
    if (FFMPEG) {
      // Join the kept segments and keep only the last CLIP seconds (ending at the failure).
      const list = path.join(absDir, "segments.txt");
      await fs.writeFile(list, local.map((f) => `file '${f.replace(/\\/g, "/")}'`).join("\n"));
      const joined = path.join(absDir, "joined.mp4");
      let r = await run(FFMPEG, ["-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", joined], 120000);
      if (r.code === 0 && existsSync(joined)) {
        r = await run(FFMPEG, ["-y", "-sseof", `-${CLIP}`, "-i", joined, "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", out], 180000);
        if (r.code === 0 && existsSync(out)) {
          for (const f of [...local, list, joined]) await fs.rm(f, { force: true });
          return { file: "failure.mp4", note: null };
        }
      }
      log(`video: ffmpeg trim failed: ${r.out.slice(-300)}`);
    }
    if (local.length === 1) { await fs.rename(local[0], out); return { file: "failure.mp4", note: "untrimmed (ffmpeg unavailable)" }; }
    if (FFMPEG) {
      const list = path.join(absDir, "segments.txt");
      await fs.writeFile(list, local.map((f) => `file '${f.replace(/\\/g, "/")}'`).join("\n"));
      const r = await run(FFMPEG, ["-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", out], 120000);
      if (r.code === 0 && existsSync(out)) {
        for (const f of [...local, list]) await fs.rm(f, { force: true });
        return { file: "failure.mp4", note: null };
      }
      log(`video: ffmpeg concat failed: ${r.out.slice(-300)}`);
    }
    return { file: null, parts: local.map((f) => path.basename(f)), note: `ffmpeg ${FFMPEG ? "concat failed" : "not available"}; video kept as ${local.length} segments` };
  } catch (e) {
    log(`video: ${e.message}`);
    return { file: null, note: `video missing: ${e.message}` };
  }
}
