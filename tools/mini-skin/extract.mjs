/**
 * Build public/mini-skin/skin.json from the terminal APK.
 *
 * The mini LCD's pixels cannot be read back on a production unit — it is an SPI
 * panel (/dev/spiminilcd), not an Android display, the app is not debuggable and
 * adb has no root — so the web UI draws the panel from its view tree. This script
 * gives that drawing the app's own numbers: real text sizes, gravity, padding,
 * static strings and icon PNGs, pulled out of res/layout/mini_*.xml.
 *
 * Exact colours are NOT in here — those live in the skin the terminal downloads at
 * runtime — but the layouts do name each view's colour and font ROLE (primary,
 * accent, footer, bold, ...), which is what decides where the purple goes. The
 * renderer maps the roles to a palette sampled off the main screen (MINI_COLORS).
 *
 * Usage:  node tools/mini-skin/extract.mjs [path/to/base.apk]
 * With no argument the APK is pulled off the attached device.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";

const OUT = path.join(process.cwd(), "public", "mini-skin");
const AAPT2 = process.env.AAPT2 ||
  path.join(os.homedir(), "AppData/Local/Android/Sdk/build-tools/36.1.0/aapt2.exe");
// The mini subtree is laid out in the main window, so dp/sp resolve at the main
// display's density. 240dpi on the PT7010; change it if a unit reports otherwise.
const DENSITY = 240 / 160;

const run = (args) => execFileSync(AAPT2, args, { maxBuffer: 1 << 28, encoding: "utf8" });

function apkPath() {
  if (process.argv[2]) return process.argv[2];
  const line = execFileSync("adb", ["shell", "pm", "path", "com.appcard.androidterminal"], { encoding: "utf8" });
  const remote = line.trim().split("\n")[0].replace("package:", "").trim();
  const local = path.join(os.tmpdir(), "ntr-terminal.apk");
  execFileSync("adb", ["pull", remote, local], { stdio: "inherit" });
  return local;
}

// ---- resource table: id -> name, and id -> the value lines under it ----
function readResources(apk) {
  const names = new Map(), values = new Map();
  let cur = null;
  for (const line of run(["dump", "resources", apk]).split(/\r?\n/)) {
    const head = /^\s*resource (0x[0-9a-f]+) (\S+)/.exec(line);
    if (head) { cur = head[1].toLowerCase(); names.set(cur, head[2]); values.set(cur, []); continue; }
    // Every line under a resource: its value lines start with "(", an enum attr's
    // members (white(0x...)=0x1) do not, and both are needed.
    if (cur && line.trim()) values.get(cur).push(line.trim());
  }
  return { names, values };
}

const ref = (v) => (typeof v === "string" && v.startsWith("@0x") ? v.slice(1).toLowerCase() : null);

export function toPx(literal) {
  // aapt2 prints "20.000000px" / "14.000000sp" / "5.000000dp".
  const m = /^(-?[\d.]+)(px|dp|dip|sp)$/.exec(String(literal).trim());
  if (!m) return null;
  const n = parseFloat(m[1]);
  return m[2] === "px" ? n : Math.round(n * DENSITY * 100) / 100;
}

// Android gravity flags -> what a canvas needs.
export function gravity(int) {
  const g = Number(int);
  if (!Number.isFinite(g)) return {};
  const h = g & 0x07, v = g & 0x70;
  return {
    align: h === 1 ? "center" : h === 5 ? "right" : "left",
    valign: v === 0x10 ? "middle" : v === 0x50 ? "bottom" : "top",
  };
}

// `app:styleable_color="2"` in a layout is an enum index; the attr's own resource
// entry is what names it ("primary"). Same for styleable_font.
function enumNames(values, names, attrName) {
  const id = [...names].find(([, n]) => n === "attr/" + attrName)?.[0];
  const out = [];
  for (const line of values.get(id) || []) {
    const m = /^(\w+)\(0x[0-9a-f]+\)=0x([0-9a-f]+)$/.exec(line);
    if (m) out[parseInt(m[2], 16)] = m[1];
  }
  return out;
}

function main() {
  const apk = apkPath();
  const { names, values } = readResources(apk);
  const colorRoles = enumNames(values, names, "styleable_color");
  const fontRoles = enumNames(values, names, "styleable_font");
  const firstValue = (id) => (values.get(id) || []).find((l) => l.startsWith("(")) || "";
  const literal = (id) => firstValue(id).replace(/^\(\S*\)\s*/, "").replace(/^"|"$/g, "");
  const fileOf = (id) => {
    // Density-qualified drawables list several files; the densest PNG looks best.
    const pngs = (values.get(id) || []).filter((l) => /type=PNG/.test(l));
    const pick = pngs[pngs.length - 1];
    return pick ? /res\/\S+\.png/.exec(pick)?.[0] : null;
  };

  const layouts = [...names].filter(([, n]) => n.startsWith("layout/mini_"));
  const views = {}, byText = {}, images = {};

  for (const [id, name] of layouts) {
    const xml = /res\/\S+\.xml/.exec(firstValue(id))?.[0];
    if (!xml) continue;
    const tree = run(["dump", "xmltree", apk, "--file", xml]);
    for (const block of tree.split(/^\s*E: /m).slice(1)) {
      const attrs = {};
      for (const m of block.matchAll(/android:(\w+)\(0x[0-9a-f]+\)=(\S+)/g)) attrs[m[1]] = m[2];
      const app = {};
      for (const m of block.matchAll(/res-auto:(\w+)\(0x[0-9a-f]+\)=(\S+)/g)) app[m[1]] = m[2];
      const cls = block.split(/\s/)[0];
      const style = {};
      const size = attrs.textSize && (toPx(literal(ref(attrs.textSize))) ?? toPx(attrs.textSize));
      if (size) style.textSize = size;
      const pad = attrs.padding && (toPx(attrs.padding) ?? toPx(literal(ref(attrs.padding))));
      if (pad) style.padding = pad;
      if (attrs.gravity) Object.assign(style, gravity(attrs.gravity));
      if (attrs.maxLines) style.maxLines = Number(attrs.maxLines);
      // An icon with a real PNG behind it: copy it out and the renderer draws it.
      const src = ref(attrs.src || attrs.srcCompat);
      const drawable = src && names.get(src);
      const png = src && fileOf(src);
      if (drawable && png) {
        const short = drawable.split("/").pop();
        if (!images[short]) {
          fs.writeFileSync(path.join(OUT, "img", short + ".png"),
            execFileSync("unzip", ["-p", apk, png], { maxBuffer: 1 << 28 }));
          images[short] = `img/${short}.png`;
        }
        style.image = short;
      }
      if (/Mini$/.test(cls)) style.mini = true;
      const role = colorRoles[Number(app.styleable_color)];
      if (role) style.color = role;
      const font = fontRoles[Number(app.styleable_font)];
      if (font) style.font = font;

      const viewId = ref(attrs.id) && names.get(ref(attrs.id));
      const text = ref(attrs.text) ? literal(ref(attrs.text)) : null;
      if (Object.keys(style).length === 0) continue;
      if (viewId) views[viewId.split("/").pop()] = style;
      // Views with no id are matched on the string they are hard-coded to show.
      if (text) byText[text] = { ...(byText[text] || {}), ...style };
    }
  }

  const skin = { source: path.basename(apk), layouts: layouts.length, views, byText, images };
  fs.writeFileSync(path.join(OUT, "skin.json"), JSON.stringify(skin, null, 2) + "\n");
  console.log(`${Object.keys(views).length} views, ${Object.keys(byText).length} strings, ` +
              `${Object.keys(images).length} icons -> public/mini-skin/skin.json`);
}

// Only when run as a script: the test imports toPx/gravity from here.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
