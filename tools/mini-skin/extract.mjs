/**
 * Build public/mini-skin/skin.json from the terminal APK.
 *
 * The mini LCD's pixels cannot be read back on a production unit — it is an SPI
 * panel (/dev/spiminilcd), not an Android display, the app is not debuggable and
 * adb has no root — so the web UI draws the panel from its view tree. This script
 * gives that drawing the app's own numbers: real text sizes, gravity, padding,
 * static strings and icon PNGs, pulled out of res/layout/mini_*.xml.
 *
 * Views with no id of their own (most icons) are keyed by the nearest ancestor that
 * has one — "optin_email_container>ImageView" — which is how the renderer finds them.
 * Vector drawables are rewritten as SVG, and the Lato faces the Styleable*Mini views
 * are set in are copied out, so the drawing uses the panel's own icons and type.
 *
 * Theme colours are NOT in here — primary/accent come down with the terminal's
 * configuration (front_end_data.dynamic_style) — but the layouts do name each view's
 * colour and font ROLE (primary, accent, footer, bold, ...), and the fixed colours
 * (the close button's red, the indication greens) are ordinary resources, read into
 * `colors`. The renderer maps the roles to the theme (MINI_THEME in app.js).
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

// The newest build-tools of whichever SDK is installed; $AAPT2 overrides.
function findAapt2() {
  const exe = process.platform === "win32" ? "aapt2.exe" : "aapt2";
  const sdks = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(os.homedir(), "AppData/Local/Android/Sdk"),
    path.join(os.homedir(), "Library/Android/sdk"),
    path.join(os.homedir(), "Android/Sdk"),
  ].filter(Boolean);
  for (const sdk of sdks) {
    const tools = path.join(sdk, "build-tools");
    if (!fs.existsSync(tools)) continue;
    const versions = fs.readdirSync(tools).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const v of versions) {
      const candidate = path.join(tools, v, exe);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return exe; // hope it is on PATH
}
const AAPT2 = process.env.AAPT2 || findAapt2();
// The mini subtree is laid out in the main window, so dp/sp resolve at the main
// display's density. 240dpi on the PT7010; change it if a unit reports otherwise.
const DENSITY = 240 / 160;
// A TextView with no textSize of its own gets the framework's 14sp.
const DEFAULT_TEXT_PX = 14 * DENSITY;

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
    if (!cur || !line.trim()) continue;
    const lines = values.get(cur);
    const last = lines[lines.length - 1];
    // A string with a line break in it is printed across lines: put it back together.
    if (last && /^\(\S*\) "/.test(last) && !/"$/.test(last)) lines[lines.length - 1] = last + "\n" + line.trim();
    else lines.push(line.trim());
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

// aapt2's `dump xmltree` as a tree of {name, attrs, app, children}: `attrs` holds the
// android: (and un-namespaced) attributes, `app` the res-auto ones. Nesting is by
// indent. A quoted value is printed twice — the second, "(Raw: ...)", is the clean one.
export function parseXmlTree(dump) {
  const root = { children: [] };
  const stack = [{ indent: -1, node: root }];
  for (const line of dump.split(/\r?\n/)) {
    const el = /^(\s*)E: (\S+)/.exec(line);
    if (el) {
      const node = { name: el[2], attrs: {}, app: {}, children: [] };
      while (stack[stack.length - 1].indent >= el[1].length) stack.pop();
      stack[stack.length - 1].node.children.push(node);
      stack.push({ indent: el[1].length, node });
      continue;
    }
    const at = /^\s*A: (?:(\S+?):)?([\w.]+)(?:\(0x[0-9a-f]+\))?=(.*)$/.exec(line);
    if (!at || stack.length < 2) continue;
    const raw = /\(Raw: "(.*)"\)\s*$/.exec(at[3]);
    const bag = /res-auto$/.test(at[1] || "") ? "app" : "attrs";
    stack[stack.length - 1].node[bag][at[2]] = raw ? raw[1] : at[3].trim();
  }
  return root.children;
}

// "#aarrggbb" (how aapt2 prints every colour) -> what CSS and SVG want.
export function cssColor(argb) {
  const m = /^#([0-9a-f]{2})?([0-9a-f]{6})$/i.exec(String(argb).trim());
  if (!m) return null;
  const opacity = m[1] ? Math.round((parseInt(m[1], 16) / 255) * 100) / 100 : 1;
  return { color: "#" + m[2].toLowerCase(), opacity };
}

// A vector drawable as a standalone SVG. `resolve` follows colour references. Only
// what the panel's icons use: paths, groups and a whole-image tint — clip-paths are
// dropped, the ones in these icons clip to the viewport.
export function vectorToSvg(vector, resolve = (v) => v) {
  const num = (v, or = 0) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : or);
  const w = num(vector.attrs.viewportWidth);
  const h = num(vector.attrs.viewportHeight);
  if (!w || !h) return null;
  // A tint replaces every colour and keeps only the path's alpha (SRC_IN).
  const tint = vector.attrs.tint && cssColor(resolve(vector.attrs.tint));
  const paint = (name, v) => {
    const c = v && cssColor(resolve(v));
    if (!c || c.opacity === 0) return ` ${name}="none"`;
    const color = tint ? tint.color : c.color;
    const opacity = tint ? c.opacity * tint.opacity : c.opacity;
    return ` ${name}="${color}"` + (opacity < 1 ? ` ${name}-opacity="${opacity}"` : "");
  };
  const draw = (node) => {
    const a = node.attrs;
    if (node.name === "group") {
      const t = [];
      if (a.translateX || a.translateY) t.push(`translate(${num(a.translateX)} ${num(a.translateY)})`);
      if (a.rotation) t.push(`rotate(${num(a.rotation)} ${num(a.pivotX)} ${num(a.pivotY)})`);
      if (a.scaleX || a.scaleY) t.push(`scale(${num(a.scaleX, 1)} ${num(a.scaleY, 1)})`);
      return `<g${t.length ? ` transform="${t.join(" ")}"` : ""}>${node.children.map(draw).join("")}</g>`;
    }
    if (node.name !== "path" || !a.pathData) return "";
    let out = `<path d="${a.pathData}"` + paint("fill", a.fillColor);
    if (a.fillType === "1") out += ` fill-rule="evenodd"`;
    if (a.strokeColor) {
      out += paint("stroke", a.strokeColor) + ` stroke-width="${num(a.strokeWidth, 1)}"`;
      if (a.strokeLineCap === "1") out += ` stroke-linecap="round"`;
      if (a.strokeLineCap === "2") out += ` stroke-linecap="square"`;
      if (a.strokeLineJoin === "1") out += ` stroke-linejoin="round"`;
      if (a.strokeLineJoin === "2") out += ` stroke-linejoin="bevel"`;
    }
    return out + "/>";
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    vector.children.map(draw).join("") + "</svg>\n";
}

// The class uiautomator reports for a view: custom views answer with the framework
// widget they extend, so StyleableTextViewMini is a TextView in the dump.
export function dumpClass(cls) {
  const short = cls.split(".").pop();
  if (/Image/.test(short)) return /Button/.test(short) ? "ImageButton" : "ImageView";
  if (/Button/.test(short)) return "Button";
  if (/EditText/.test(short)) return "EditText";
  if (/Text/.test(short)) return "TextView";
  return short;
}

// The framework attributes a style can carry that the drawing cares about.
const STYLE_ATTRS = {
  "0x01010095": "textSize", "0x01010098": "textColor", "0x010100af": "gravity",
  "0x01010153": "maxLines", "0x010100d5": "padding", "0x010100d6": "paddingLeft",
  "0x010100d8": "paddingRight", "0x010103b3": "paddingStart", "0x010103b4": "paddingEnd",
  "0x010103ac": "fontFamily",
};
const ANDROID_COLORS = { "0x0106000b": "#ffffffff", "0x0106000c": "#ff000000", "0x0106000d": "#00000000" };
// Fixed colours the panel uses, by the name the renderer knows them under.
const COLOR_RESOURCES = {
  close: "colorClose", footer: "colorFooterText", general: "colorDefault", indication: "colorIndication",
  indication_bad: "colorIndicationBad", indication_warning: "colorIndicationWarning",
};
// StyleableFontMini's faces. Heavy is left out: 660 KB for a weight no mini layout asks for.
const FONT_ROLES = ["light", "regular", "bold", "italic"];
const MINI_ROOT = "activity_main_mini_screen";

function main() {
  const apk = apkPath();
  const { names, values } = readResources(apk);
  const byName = new Map([...names].map(([id, n]) => [n, id]));
  const colorRoles = enumNames(values, names, "styleable_color");
  const fontRoles = enumNames(values, names, "styleable_font");
  const firstValue = (id) => (values.get(id) || []).find((l) => l.startsWith("(")) || "";
  const literal = (id) => firstValue(id).replace(/^\(\S*\)\s*/, "").replace(/^"|"$/g, "");
  // "@0x7f060035" (layouts) or "@color/black" (styles) -> the resource's id.
  const idOf = (v) => ref(v) || (typeof v === "string" && v[0] === "@" ? byName.get(v.slice(1)) : null) || null;
  // Follow references down to a literal: a dimen, a colour, a string.
  const resolve = (v, depth = 0) => {
    const id = idOf(v);
    if (!id || depth > 5) return v;
    return ANDROID_COLORS[id] || resolve(literal(id), depth + 1);
  };
  const extract = (file, to) => {
    fs.mkdirSync(path.dirname(path.join(OUT, to)), { recursive: true });
    fs.writeFileSync(path.join(OUT, to), execFileSync("unzip", ["-p", apk, file], { maxBuffer: 1 << 28 }));
  };
  const xmlTree = (file) => parseXmlTree(run(["dump", "xmltree", apk, "--file", file]));

  const views = {}, byText = {}, images = {};

  // An icon the renderer can draw: a PNG as it is (the densest looks best), a vector
  // rewritten as SVG. Nine-patches and the other XML drawables are left alone.
  function image(id) {
    const short = names.get(id)?.split("/").pop();
    if (!short) return null;
    if (images[short]) return short;
    const lines = values.get(id) || [];
    const pngs = lines.filter((l) => /type=PNG/.test(l) && !/\.9\.png/.test(l));
    const png = pngs.length && /res\/\S+\.png/.exec(pngs[pngs.length - 1])?.[0];
    if (png) {
      extract(png, `img/${short}.png`);
      images[short] = `img/${short}.png`;
      return short;
    }
    const xml = /res\/\S+\.xml/.exec(lines.find((l) => /type=XML/.test(l)) || "")?.[0];
    const vector = xml && xmlTree(xml).find((n) => n.name === "vector");
    const svg = vector && vectorToSvg(vector, resolve);
    if (!svg) return null;
    fs.mkdirSync(path.join(OUT, "img"), { recursive: true });
    fs.writeFileSync(path.join(OUT, "img", short + ".svg"), svg);
    images[short] = `img/${short}.svg`;
    return short;
  }

  // What a style contributes, parents first so the child's own values win.
  function styleAttrs(id, depth = 0) {
    const attrs = {}, app = {};
    const lines = (id && depth < 8 && values.get(id)) || [];
    const parent = /parent=\S+ \((0x[0-9a-f]+)\)/.exec(lines[0] || "");
    if (parent) {
      const up = styleAttrs(parent[1], depth + 1);
      Object.assign(attrs, up.attrs);
      Object.assign(app, up.app);
    }
    for (const line of lines.slice(1)) {
      const framework = /^(0x[0-9a-f]+)=(.*)$/.exec(line);
      if (framework && STYLE_ATTRS[framework[1]]) attrs[STYLE_ATTRS[framework[1]]] = framework[2];
      const own = /^(\w+)\(0x[0-9a-f]+\)=(.*)$/.exec(line);
      if (own) app[own[1]] = own[2];
    }
    return { attrs, app };
  }

  function viewStyle(node) {
    const inherited = styleAttrs(idOf(node.attrs.style));
    const attrs = { ...inherited.attrs, ...node.attrs };
    const app = { ...inherited.app, ...node.app };
    const cls = node.name.split(".").pop();
    const isText = /Text|Button/.test(cls) && !/Image/.test(cls);
    const px = (name) => (attrs[name] == null ? null : toPx(resolve(attrs[name])));
    const style = {};

    // An auto-sized view fits its text to its box, which is what the renderer does
    // when it is given no size.
    const size = px("textSize") || (isText && !app.autoSizeTextType ? DEFAULT_TEXT_PX : null);
    if (size) style.textSize = size;
    const pad = px("padding");
    const padL = px("paddingStart") ?? px("paddingLeft") ?? pad;
    const padR = px("paddingEnd") ?? px("paddingRight") ?? pad;
    if (pad) style.padding = pad;
    if (padL && padL !== pad) style.padL = padL;
    if (padR && padR !== pad) style.padR = padR;
    if (attrs.gravity) Object.assign(style, gravity(attrs.gravity));
    else if (isText && /Button/.test(cls)) Object.assign(style, { align: "center", valign: "middle" });
    else if (isText) style.align = attrs.textAlignment === "4" ? "center" : "left"; // TextView's default
    if (attrs.maxLines) style.maxLines = Number(attrs.maxLines);
    const src = idOf(attrs.src || attrs.srcCompat);
    const icon = src && image(src);
    if (icon) style.image = icon;
    if (/Mini$/.test(cls)) style.mini = true;
    const role = colorRoles[Number(app.styleable_color)];
    if (role) style.color = role;
    // A colour written into the layout, as opposed to a role the theme fills in.
    const fixed = attrs.textColor && cssColor(resolve(attrs.textColor));
    if (fixed) style.textColor = fixed.color;
    const font = fontRoles[Number(app.styleable_font)];
    if (font) style.font = font;
    const family = names.get(idOf(attrs.fontFamily)) || "";
    if (family.startsWith("font/lato_")) {
      style.lato = true;
      style.font ??= family.slice("font/lato_".length);
    }
    if (isText && /Button/.test(cls))
      style.button = /^StyleableButton/.test(cls) ? "primary" : cls === "CloseButton" ? "close" : "plain";
    if (/^(false|0x0+|0)$/.test(app.styleable_fill || "")) style.fill = false;
    return style;
  }

  function walk(node, parentId) {
    const style = viewStyle(node);
    const viewId = names.get(idOf(node.attrs.id))?.split("/").pop();
    const text = node.attrs.text != null ? resolve(node.attrs.text) : null;
    if (Object.keys(style).length) {
      if (viewId) views[viewId] = style;
      // A view with no id is found through the nearest ancestor that has one (the
      // first of its class under it) or, failing that, the string it is hard-coded to show.
      else if (parentId) views[`${parentId}>${dumpClass(node.name)}`] ??= style;
      if (text) byText[text] = { ...(byText[text] || {}), ...style };
    }
    for (const child of node.children) walk(child, viewId || parentId);
  }

  const find = (node, id) =>
    names.get(idOf(node.attrs.id)) === "id/" + id ? node : node.children.map((c) => find(c, id)).find(Boolean);
  const layoutFile = (id) => /res\/\S+\.xml/.exec(firstValue(id))?.[0];

  const layouts = [...names].filter(([, n]) => n.startsWith("layout/mini_"));
  for (const [id] of layouts) {
    const xml = layoutFile(id);
    if (xml) for (const top of xmlTree(xml)) walk(top, null);
  }
  // The frame every mini view sits in — it owns the close button and the indicator.
  const main = layoutFile(byName.get("layout/activity_main"));
  const frame = main && xmlTree(main).map((n) => find(n, MINI_ROOT)).find(Boolean);
  if (frame) walk(frame, null);

  const colors = {};
  for (const [key, name] of Object.entries(COLOR_RESOURCES)) {
    const c = cssColor(resolve("@color/" + name));
    if (c) colors[key] = c.color;
  }
  const fonts = {};
  for (const role of FONT_ROLES) {
    const file = /res\/\S+\.(ttf|otf)/.exec(firstValue(byName.get("font/lato_" + role)));
    if (!file) continue;
    fonts[role] = `fonts/lato_${role}.${file[1]}`;
    extract(file[0], fonts[role]);
  }

  const skin = { source: path.basename(apk), layouts: layouts.length, views, byText, images, colors, fonts };
  fs.writeFileSync(path.join(OUT, "skin.json"), JSON.stringify(skin, null, 2) + "\n");
  console.log(`${Object.keys(views).length} views, ${Object.keys(byText).length} strings, ` +
              `${Object.keys(images).length} icons, ${Object.keys(fonts).length} fonts -> public/mini-skin/skin.json`);
}

// Only when run as a script: the test imports toPx/gravity from here.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
