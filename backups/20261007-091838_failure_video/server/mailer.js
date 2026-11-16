// E-mail notification for a finished run: one mail per run, carrying the verdict,
// every test it executed, each test's step-by-step log, and the reason for any
// failure.
//
// Off unless both "SMTP URL" and "Email to" are set in Settings. The SMTP URL
// carries the credentials (e.g. smtps://user%40gmail.com:app-password@smtp.gmail.com:465),
// and its username doubles as the From address — Gmail and most providers reject
// anything else anyway.
//
// Markup style: tables and inline styles only. Gmail and Outlook strip <style>
// blocks, flexbox, grid and <details>, so a "modern" layout would arrive as a
// stack of unstyled divs. Everything below is what actually survives a mail
// client — which is also why the bars and pills are table cells, not divs.
import nodemailer from "nodemailer";
import fs from "node:fs/promises";
import path from "node:path";
import * as settings from "./settings-store.js";

const esc = (s) =>
  String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);

const fmtMs = (ms) =>
  ms == null ? "—" : ms >= 60000 ? `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s` : `${(ms / 1000).toFixed(1)}s`;

const fmtWhen = (iso) => {
  const d = new Date(iso);
  return isNaN(d) ? String(iso ?? "—") : d.toUTCString().replace(" GMT", " UTC");
};

// Gmail clips a message past ~102KB behind a "View entire message" link, which
// would hide the end of a long batch. These caps keep a 20-test run under it.
// ponytail: fixed caps — make them settings only if someone actually hits them.
const MAX_LINES_PER_TEST = 120;
const MAX_TOTAL_LINES = 900;

const C = {
  ink: "#1f2328", muted: "#6b7280", faint: "#9aa1ab", line: "#e4e8ee", panel: "#f7f8fa", page: "#eceff3",
  passed: "#1a7f45", failed: "#c5221f", error: "#c5221f", skipped: "#6b7280", stopped: "#9a6700",
  passedBg: "#e7f5ec", failedBg: "#fdeceb", errorBg: "#fdeceb", skippedBg: "#f1f3f5", stoppedBg: "#fdf4e3",
  // Backgrounds a status pill sits ON. They must stay lighter than the matching
  // *Bg above, or the pill vanishes into the row it is marking.
  passedTint: "#f3faf6", failedTint: "#fef5f4", errorTint: "#fef5f4", skippedTint: "#f7f8fa", stoppedTint: "#fefaf2",
};
const isFail = (st) => st === "failed" || st === "error";
const colorOf = (st) => C[st] || C.muted;
const bgOf = (st) => C[st + "Bg"] || C.skippedBg;
const tintOf = (st) => C[st + "Tint"] || C.skippedTint;
const MARK = { passed: "&#10003;", failed: "&#10007;", error: "&#10007;", skipped: "&#8211;", stopped: "&#9632;" };

const pill = (st) =>
  `<span style="display:inline-block;padding:3px 9px;border-radius:4px;font-size:10px;font-weight:700;` +
  `letter-spacing:.5px;text-transform:uppercase;color:${colorOf(st)};background:${bgOf(st)}">${esc(st)}</span>`;

// The per-test log, rebuilt from the run's own event stream — the same lines the
// Run view shows, so a mail and the UI never disagree about what happened. Lines
// are typed, not plain strings, so each can be styled: a step header should read
// louder than the chatter under it, and a failure louder still.
function itemLines(run, index) {
  const out = [];
  for (const ev of run.events || []) {
    const d = ev.data || {};
    if (d.itemIndex !== index) continue;
    if (ev.event === "step-start") out.push({ kind: "step", text: `${(d.index ?? 0) + 1}. ${d.step?.type || "step"}` });
    else if (ev.event === "log") out.push({ kind: "log", text: d.message });
    else if (ev.event === "step-end" && d.status === "failed") out.push({ kind: "fail", text: d.error });
  }
  return out;
}

// One pre-wrap block, not a styled <div> per line: an inline style on every line
// of a 900-line batch is ~100KB of markup on its own, which is how a mail ends up
// clipped behind Gmail's "View entire message". Ordinary log lines carry no markup
// at all and inherit the block's colour; only step headers and failures are wrapped.
const LINE_HTML = {
  step: (t) => `<b style="color:${C.ink}">&#9654; ${t}</b>`,
  log: (t) => `    ${t}`,
  fail: (t) => `<span style="color:${C.failed};font-weight:700">    &#10007; ${t}</span>`,
  note: (t) => `<i style="color:${C.faint}">${t}</i>`,
};

const logBlock = (lines) =>
  `<div style="margin:0;padding:10px 12px;background:${C.panel};border:1px solid ${C.line};border-radius:6px;` +
  `font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;line-height:1.6;color:${C.muted};` +
  `white-space:pre-wrap;word-break:break-word">` +
  lines.map((l) => LINE_HTML[l.kind](esc(l.text))).join("\n") +
  `</div>`;

// One failed test's evidence card: failed step, expected vs actual, the error, the
// last log lines and the screenshot taken at the moment of failure. `imgSrc(it)`
// returns the <img> src for that test (cid: when mailed, data: URI in a preview).
function failureDetail(it, imgSrc) {
  const f = it.failure;
  if (!f) return "";
  const row = (k, v, color) =>
    `<tr><td valign="top" style="padding:3px 10px 3px 0;font-size:11px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:${C.muted};white-space:nowrap;width:1%">${k}</td>` +
    `<td style="padding:3px 0;font-size:13px;color:${color || C.ink};word-break:break-word">${v}</td></tr>`;
  const stepTxt = `${f.step != null ? `Step ${f.step}` : "Final check"}${f.stepType ? ` &middot; <code>${esc(f.stepType)}</code>` : ""}` +
    (f.stepValue != null ? ` &middot; &ldquo;${esc(f.stepValue)}&rdquo;` : "") + (f.screen ? ` &middot; screen <b>${esc(f.screen)}</b>` : "");
  const src = imgSrc && imgSrc(it);
  return [
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-top:8px">`,
    row("Failed step", stepTxt),
    row("Expected", esc(f.expected), C.passed),
    row("Actual", `<b>${esc(f.actual)}</b>`, C.failed),
    `</table>`,
    f.log && f.log.length
      ? `<div style="margin-top:8px;padding:8px 10px;background:#ffffff;border:1px solid ${C.line};border-radius:4px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;line-height:1.5;color:${C.muted};white-space:pre-wrap;word-break:break-word">` +
        f.log.slice(-12).map((l) => (/✗/.test(l) ? `<span style="color:${C.failed};font-weight:700">${esc(l)}</span>` : esc(l))).join("\n") + `</div>`
      : "",
    src
      ? `<div style="margin-top:10px"><div style="font-size:11px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:${C.muted};padding-bottom:4px">Screen at the moment of failure</div>` +
        `<img src="${src}" alt="failure screenshot" width="420" style="display:block;width:100%;max-width:420px;height:auto;border:2px solid ${C.failed};border-radius:6px"></div>`
      : "",
    `<div style="margin-top:6px;font-size:11px;color:${C.faint}">Artifacts: runs/${esc(it.runId || "")}${it.runId ? "/" : ""}${esc(f.artifactDir || "")}</div>`,
  ].join("\n");
}

export function renderRunEmail(run, { imgSrc } = {}) {
  const items = run.items || [];
  const n = (...st) => items.filter((i) => st.includes(i.status)).length;
  const passed = n("passed"), failed = n("failed", "error"), skipped = n("skipped");
  const failures = items.filter((it) => isFail(it.status));
  const totalMs = run.startedAt && run.finishedAt ? new Date(run.finishedAt) - new Date(run.startedAt) : null;
  const verdict = C[run.status] ? run.status : "skipped";
  const headline = run.status === "passed"
    ? `All ${items.length} test${items.length === 1 ? "" : "s"} passed`
    : run.status === "stopped"
      ? "Run stopped before it finished"
      : `${failed} of ${items.length} test${items.length === 1 ? "" : "s"} failed`;

  const names = failures.map((it) => it.name || it.flowId);
  const subject = `[NTR] ${String(run.status).toUpperCase()} · ${passed}/${items.length} passed` +
    (names.length ? ` · ${names.slice(0, 2).join(", ")}${names.length > 2 ? ` +${names.length - 2}` : ""}` : "");

  const p = [];

  // Inbox preview line. Hidden in the body, but it is what the mail list shows
  // next to the subject — without it, clients scrape the first visible text.
  p.push(
    `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">`,
    `${esc(headline)} · ${fmtMs(totalMs)} · ${esc(run.deviceSerial || run.target || "ntr")}`,
    `${"&#8199;&#847;".repeat(60)}</div>`,
  );

  p.push(
    `<div style="margin:0;padding:24px 12px;background:${C.page};font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:${C.ink}">`,
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr><td align="center">`,
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="680" style="width:100%;max-width:680px;background:#ffffff;border:1px solid ${C.line};border-radius:12px;overflow:hidden">`,
  );

  // ---- header: verdict glyph + headline -----------------------------------
  p.push(
    `<tr><td style="background:${C[verdict]};padding:20px 24px;color:#ffffff">`,
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>`,
    `<td width="44" valign="middle" style="width:44px">`,
    `<div style="width:38px;height:38px;line-height:38px;text-align:center;border-radius:19px;background:rgba(255,255,255,.18);font-size:19px">${MARK[verdict] || "&#9632;"}</div>`,
    `</td><td valign="middle" style="padding-left:12px">`,
    `<div style="font-size:11px;letter-spacing:1.3px;text-transform:uppercase;opacity:.85">NTR Automation &nbsp;&middot;&nbsp; run ${esc(run.status)}</div>`,
    `<div style="font-size:21px;font-weight:700;padding-top:3px">${esc(headline)}</div>`,
    `</td></tr></table></td></tr>`,
  );

  // ---- pass-rate bar: the whole run in one glance -------------------------
  const done = passed + failed + skipped;
  if (done) {
    const seg = (count, color) =>
      count ? `<td width="${Math.round((count / done) * 100)}%" style="background:${color};font-size:0;line-height:0;height:6px">&nbsp;</td>` : "";
    p.push(
      `<tr><td style="padding:0"><table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="height:6px"><tr>`,
      seg(passed, C.passed), seg(failed, C.failed), seg(skipped, C.faint),
      `</tr></table></td></tr>`,
    );
  }

  // ---- scoreboard ---------------------------------------------------------
  const score = (label, value, color, last) =>
    `<td width="25%" align="center" style="padding:16px 6px${last ? "" : `;border-right:1px solid ${C.line}`}">` +
    `<div style="font-size:24px;font-weight:700;color:${color};line-height:1.1">${esc(value)}</div>` +
    `<div style="font-size:10px;letter-spacing:.8px;text-transform:uppercase;color:${C.faint};padding-top:4px">${label}</div></td>`;
  p.push(
    `<tr><td style="border-bottom:1px solid ${C.line}">`,
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%"><tr>`,
    score("Passed", passed, passed ? C.passed : C.faint),
    score("Failed", failed, failed ? C.failed : C.faint),
    score("Skipped", skipped, skipped ? C.stopped : C.faint),
    score("Duration", fmtMs(totalMs), C.ink, true),
    `</tr></table></td></tr>`,
  );

  // ---- meta strip ---------------------------------------------------------
  const meta = [
    ["Run", run.id],
    ["Target", run.target || "ntr"],
    run.deviceSerial ? ["Device", run.deviceSerial] : null,
    ["Started", fmtWhen(run.startedAt)],
    run.repeat > 1 ? ["Repeat", `${run.repeat}x`] : null,
  ].filter(Boolean);
  p.push(
    `<tr><td style="padding:11px 24px;background:${C.panel};border-bottom:1px solid ${C.line};font-size:12px;color:${C.muted};line-height:1.9">`,
    meta.map(([k, v]) => `<span style="white-space:nowrap"><b style="color:${C.ink};font-weight:600">${esc(k)}</b> ${esc(v)}</span>`).join(" &nbsp;&middot;&nbsp; "),
    `</td></tr>`,
  );

  const heading = (text, color) =>
    `<tr><td style="padding:22px 24px 8px"><div style="font-size:11px;font-weight:700;letter-spacing:1px;` +
    `text-transform:uppercase;color:${color || C.faint}">${text}</div></td></tr>`;

  // ---- failures, first and loudest ---------------------------------------
  if (failures.length) {
    p.push(heading(`Failures (${failures.length})`, C.failed));
    for (const it of failures)
      p.push(
        `<tr><td style="padding:5px 24px">`,
        `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:${C.failedBg};border-radius:6px">`,
        `<tr><td width="4" style="width:4px;background:${C.failed};font-size:0;line-height:0;border-radius:6px 0 0 6px">&nbsp;</td>`,
        `<td style="padding:11px 14px">`,
        `<div style="font-weight:600;font-size:14px">` +
        (items.length > 1 ? `<span style="color:${C.failed};opacity:.7">#${items.indexOf(it) + 1}</span> ` : "") +
        `${esc(it.name || it.flowId)}</div>`,
        `<div style="font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;color:${C.failed};padding-top:5px;word-break:break-word">${esc(it.error || "(no reason recorded)")}</div>`,
        failureDetail({ ...it, runId: run.id }, imgSrc),
        `</td></tr></table></td></tr>`,
      );
  }

  // ---- results table ------------------------------------------------------
  p.push(
    heading(`Results (${items.length})`),
    `<tr><td style="padding:4px 24px 8px">`,
    `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="font-size:13px;border-collapse:collapse">`,
  );
  items.forEach((it, i) => {
    const bg = isFail(it.status) ? tintOf(it.status) : i % 2 ? C.panel : "#ffffff";
    p.push(
      `<tr>`,
      `<td width="3" style="width:3px;background:${colorOf(it.status)};font-size:0;line-height:0">&nbsp;</td>`,
      // Position in the batch, so a result can be named by number in a conversation.
      `<td align="right" style="padding:8px 8px 8px 10px;background:${bg};border-bottom:1px solid ${C.line};` +
      `width:1%;white-space:nowrap;color:${C.faint};font-size:11px;font-weight:700">${i + 1}</td>`,
      `<td style="padding:8px 10px 8px 6px;background:${bg};border-bottom:1px solid ${C.line};width:1%;white-space:nowrap">${pill(it.status)}</td>`,
      `<td style="padding:8px 10px 8px 0;background:${bg};border-bottom:1px solid ${C.line}">${esc(it.name || it.flowId)}</td>`,
      `<td align="right" style="padding:8px 10px 8px 0;background:${bg};border-bottom:1px solid ${C.line};color:${C.muted};white-space:nowrap;font-variant-numeric:tabular-nums">${fmtMs(it.durationMs)}</td>`,
      `</tr>`,
    );
  });
  p.push(`</table></td></tr>`);

  // ---- per-test step detail ----------------------------------------------
  p.push(heading("Step detail"));
  let budget = MAX_TOTAL_LINES;
  items.forEach((it, i) => {
    p.push(
      `<tr><td style="padding:10px 24px 0">`,
      // Tinted strip per test, so a failing one is findable while scrolling.
      `<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:${tintOf(it.status)};border-top:1px solid ${C.line};border-left:3px solid ${colorOf(it.status)};border-radius:6px 6px 0 0">`,
      `<tr><td style="padding:9px 12px">${pill(it.status)} ` +
      (items.length > 1 ? `<span style="color:${C.faint};font-size:12px;font-weight:700">${i + 1}/${items.length}</span> ` : "") +
      `<b style="font-size:14px">${esc(it.name || it.flowId)}</b>`,
      `<span style="color:${C.muted};font-size:12px"> &middot; ${fmtMs(it.durationMs)}</span></td></tr></table>`,
    );
    if (it.vars && Object.keys(it.vars).length)
      p.push(
        `<div style="padding:7px 0 6px;font-size:11px;line-height:2">`,
        Object.entries(it.vars)
          .map(([k, v]) =>
            `<span style="display:inline-block;padding:2px 8px;margin-right:5px;border:1px solid ${C.line};border-radius:10px;` +
            `color:${C.muted};font-family:ui-monospace,SFMono-Regular,Consolas,monospace;word-break:break-all">` +
            `<b style="color:${C.ink};font-weight:600">${esc(k)}</b> ${esc(v)}</span>`)
          .join(""),
        `</div>`,
      );

    let lines = itemLines(run, i);
    const notes = [];
    // Keep the tail of an over-long log: the end of a failing test is where the
    // reason lives.
    if (lines.length > MAX_LINES_PER_TEST) {
      notes.push({ kind: "note", text: `… ${lines.length - MAX_LINES_PER_TEST} earlier line(s) not shown` });
      lines = lines.slice(-MAX_LINES_PER_TEST);
    }
    if (lines.length > budget) {
      notes.push({ kind: "note", text: `… ${lines.length - Math.max(budget, 0)} line(s) not shown (mail length limit)` });
      lines = lines.slice(-Math.max(budget, 0));
    }
    budget -= lines.length;
    if (notes.length || lines.length) p.push(logBlock([...notes, ...lines]));
    if (it.error)
      p.push(
        `<div style="padding:7px 10px;margin-top:6px;background:${C.failedBg};border-radius:4px;` +
        `font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;color:${C.failed};word-break:break-word">&#10007; ${esc(it.error)}</div>`,
      );
    p.push(`</td></tr>`);
  });

  // ---- device log errors --------------------------------------------------
  const logErrors = run.logErrors || [];
  if (logErrors.length) {
    p.push(
      heading(`Device log errors (${logErrors.length})`),
      `<tr><td style="padding:4px 24px 8px"><table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="font-size:12px;border-collapse:collapse">`,
    );
    for (const g of logErrors.slice(0, 20))
      p.push(
        `<tr><td align="right" style="padding:6px 10px 6px 0;border-bottom:1px solid ${C.line};color:${C.muted};white-space:nowrap">${g.count}&times;</td>`,
        `<td style="padding:6px 10px 6px 0;border-bottom:1px solid ${C.line};font-family:ui-monospace,SFMono-Regular,Consolas,monospace;white-space:nowrap;color:${g.level === "F" ? C.failed : C.ink}">${esc(g.tag || "(no tag)")}</td>`,
        `<td style="padding:6px 0;border-bottom:1px solid ${C.line};font-family:ui-monospace,SFMono-Regular,Consolas,monospace;color:${C.muted};word-break:break-word">${esc(g.message)}</td></tr>`,
      );
    p.push(`</table></td></tr>`);
  }

  p.push(
    `<tr><td style="padding:16px 24px 20px;border-top:1px solid ${C.line};color:${C.faint};font-size:11px">`,
    `Sent automatically by NTR Automation when the run finished &middot; ${esc(run.id)}</td></tr>`,
    `</table></td></tr></table></div>`,
  );

  // Plain-text alternative, for clients and filters that never render the HTML.
  const text = [
    `Run ${run.id} — ${String(run.status).toUpperCase()}`,
    `${passed} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ""} · ${fmtMs(totalMs)}`,
    ...(failures.length
      ? ["", "FAILURES:", ...failures.flatMap((it) => [
          `  #${items.indexOf(it) + 1} ${it.name || it.flowId}: ${it.error || "(no reason recorded)"}`,
          ...(it.failure ? [`      expected: ${it.failure.expected}`, `      actual:   ${it.failure.actual}`] : []),
        ])]
      : []),
    "", "RESULTS:",
    ...items.map((it, i) => `  ${String(i + 1).padStart(2)}. [${String(it.status).toUpperCase().padEnd(7)}] ${it.name || it.flowId} (${fmtMs(it.durationMs)})`),
  ].join("\n");

  return { subject, html: p.join("\n"), text };
}

// Every run gets runs/<id>/email-preview.html — the exact mail, screenshots inlined as
// data URIs — so it can be checked in a browser. It is only sent when Settings >
// Email mode is "send" and both SMTP URL and Email to are set; the default
// "preview" never sends. Screenshots ride as inline CID images when mailed.
const MAX_INLINE_IMAGES = 6;
export async function deliverRunEmail(run, runDir) {
  const failures = (run.items || []).filter((it) => isFail(it.status) && it.failure?.screenshot).slice(0, MAX_INLINE_IMAGES);
  const images = new Map();
  for (const it of failures) {
    try { images.set(it, await fs.readFile(path.join(runDir, it.failure.screenshot))); } catch { /* shot missing — card says so */ }
  }
  const cidOf = (it) => `fail-${(run.items || []).indexOf(it) + 1}@ntr`;
  const find = (it) => [...images.keys()].find((k) => k.flowId === it.flowId && k.name === it.name && k.failure === it.failure);
  const preview = renderRunEmail(run, {
    imgSrc: (it) => { const k = find(it); return k ? `data:image/png;base64,${images.get(k).toString("base64")}` : null; },
  });
  let previewFile = null;
  try {
    await fs.mkdir(runDir, { recursive: true });
    previewFile = path.join(runDir, "email-preview.html");
    await fs.writeFile(previewFile,
      `<!doctype html><html><head><meta charset="utf-8"><title>${esc(preview.subject)}</title></head><body style="margin:0">` +
      `<div style="font:12px monospace;padding:6px 12px;background:#fff3cd;color:#664d03">PREVIEW (not sent) &middot; Subject: ${esc(preview.subject)}</div>${preview.html}</body></html>`);
  } catch { previewFile = null; }
  const mode = String(settings.get("emailMode") || "preview").toLowerCase();
  if (mode !== "send") return { mode: "preview", sent: false, previewFile };
  const url = settings.get("smtpUrl");
  const to = settings.get("emailTo");
  if (!url || !to) return { mode, sent: false, previewFile };
  const from = decodeURIComponent(new URL(url).username || "") || to;
  const { subject, html, text } = renderRunEmail(run, { imgSrc: (it) => (find(it) ? `cid:${cidOf(find(it))}` : null) });
  const attachments = [...images.entries()].map(([it, buf]) => ({
    filename: `failure-${(run.items || []).indexOf(it) + 1}.png`, content: buf, cid: cidOf(it), contentType: "image/png",
  }));
  await nodemailer.createTransport(url).sendMail({ from, to, subject, html, text, attachments });
  return { mode, sent: true, previewFile };
}

export async function sendRunEmail(run) {
  const url = settings.get("smtpUrl");
  const to = settings.get("emailTo");
  if (!url || !to) return false;
  const from = decodeURIComponent(new URL(url).username || "") || to;
  const { subject, html, text } = renderRunEmail(run);
  await nodemailer.createTransport(url).sendMail({ from, to, subject, html, text });
  return true;
}
