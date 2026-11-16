import fs from "node:fs";
const R = (f, a, b) => { const s = fs.readFileSync(f, "utf8"); if (!s.includes(a)) throw new Error(`${f}: anchor not found: ${a.slice(0,60)}`); fs.writeFileSync(f, s.replace(a, b)); };
// index.js
R("server/index.js", `import { artifactRel, buildFailure, writeFailureReport } from "./failure-report.js";`,
`import { artifactRel, buildFailure, writeFailureReport } from "./failure-report.js";
import { startRecording, stopRecording } from "./video.js";`);
R("server/index.js", `      result = await runFlow(flow, await driverFor(flow.target || "ntr"), ctx);`,
`      const drv = await driverFor(flow.target || "ntr");
      if ((flow.target || "ntr") === "ntr" && serial && process.env.NTR_VIDEO !== "0") {
        try { rec = startRecording(serial, artifactDir, (m) => console.warn("  " + m)); } catch (e) { console.warn(\`  video: \${e.message}\`); }
      }
      result = await runFlow(flow, drv, ctx);`);
R("server/index.js", `    let failure = null;
    const ctx = {`, `    let failure = null;
    let rec = null; // Android screen recording for this test (server/video.js)
    const ctx = {`);
R("server/index.js", `      const f = buildFailure(run, idx, { ...(failure || { error: result.error }), artifactDir });`,
`      let video = null, videoNote = rec ? null : "no video recorded for this test";
      if (rec) {
        const v = await stopRecording(rec, { keep: true, absDir: path.join(runDir, artifactDir), log: (m) => console.warn("  " + m) });
        rec = null;
        if (v?.file) video = \`\${artifactDir}/\${v.file}\`;
        videoNote = v?.note || null;
        if (v?.parts) videoNote += " (" + v.parts.map((p) => \`\${artifactDir}/\${p}\`).join(", ") + ")";
      }
      const f = buildFailure(run, idx, { ...(failure || { error: result.error }), artifactDir, video, videoNote });`);
R("server/index.js", `    emit(run, "item-end", {
      index: idx,
      status: result.status,`, `    if (rec) { stopRecording(rec, { keep: false }).catch(() => {}); rec = null; } // passed: discard video
    emit(run, "item-end", {
      index: idx,
      status: result.status,`);
// failure-report.js
R("server/failure-report.js", `    video: f.video || null,`, `    video: f.video || null,
    videoNote: f.video ? null : (f.videoNote || "video missing"),`);
R("server/failure-report.js", `    failure.screenshot ? \`SCREENSHOT \${failure.screenshot}\` : null,`,
`    failure.screenshot ? \`SCREENSHOT \${failure.screenshot}\` : null,
    failure.video ? \`VIDEO     \${failure.video}\` : \`VIDEO     (none) \${failure.videoNote || "video missing"}\`,`);
// mailer.js
R("server/mailer.js", "    `<div style=\"margin-top:6px;font-size:11px;color:${C.faint}\">Artifacts:",
"    f.video\n      ? `<div style=\"margin-top:8px;font-size:13px\"><a href=\"${esc(f.video)}\" style=\"color:${C.failed};font-weight:700\" data-path=\"runs/${esc(it.runId || \"\")}/${esc(f.video)}\">&#9654; Screen recording (failure.mp4)</a> <span style=\"font-size:11px;color:${C.faint}\">runs/${esc(it.runId || \"\")}${it.runId ? \"/\" : \"\"}${esc(f.video)}</span></div>`\n      : `<div style=\"margin-top:8px;font-size:11px;color:${C.faint}\">Video: ${esc(f.videoNote || \"missing\")}</div>`,\n    `<div style=\"margin-top:6px;font-size:11px;color:${C.faint}\">Artifacts:");
// app.js
R("public/app.js", `    a.href = \`/runs/\${encodeURIComponent(runId)}/\${f.artifactDir}/report.txt\`; a.target = "_blank";
    box.appendChild(a);
  }`, `    a.href = \`/runs/\${encodeURIComponent(runId)}/\${f.artifactDir}/report.txt\`; a.target = "_blank";
    box.appendChild(a);
  }
  if (f.video) {
    const v = el("a", "fail-link", "failure.mp4 (video)");
    v.href = \`/runs/\${encodeURIComponent(runId)}/\${f.video}\`; v.target = "_blank";
    box.appendChild(v);
  } else {
    box.appendChild(el("span", "fail-link", "Video: " + (f.videoNote || "missing")));
  }`);
console.log("patched");
