import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";

function reject(): never { throw Error("无法核实本地静态预览页面。"); }

const inline = new Set("span strong em b i small time code br".split(" "));
const blocks = new Set("header main footer article section div h1 h2 h3 h4 h5 h6 p pre ul ol table".split(" "));
const structure: Record<string, string[]> = {
  html: ["head", "body"], head: ["meta", "title", "style"], title: [],
  table: ["thead", "tbody"], thead: ["tr"], tbody: ["tr"], tr: ["th", "td"], ul: ["li"], ol: ["li"],
};
const color = /^(?:#(?:[a-fA-F0-9]{3}|[a-fA-F0-9]{6})|black|white|red|green|blue|gray|transparent)$/;
const length = /^(?:0|[0-9]{1,4}(?:\.[0-9]{1,3})?(?:px|em|rem|%))$/;
const keywords: Record<string, string[]> = {
  display: ["block", "inline", "inline-block", "flex", "none"],
  "box-sizing": ["border-box", "content-box"], "align-items": ["start", "center", "end", "stretch"],
  position: ["static", "relative", "absolute"], overflow: ["hidden", "auto", "visible"],
  "text-align": ["left", "center", "right"], "font-weight": ["normal", "bold", "400", "600", "700"],
  "border-collapse": ["collapse", "separate"], "table-layout": ["fixed", "auto"], content: ['""', "''"],
};

// Only fixed property grammars. No generic CSS values, resource functions,
// custom properties, escape sequences or CSS token rewriting.
function declaration(key: string, value: string) {
  if (Object.hasOwn(keywords, key)) return keywords[key]!.includes(value);
  if (key === "color" || key === "background-color") return color.test(value);
  if (key === "background") {
    if (color.test(value)) return true;
    const gradient = /^linear-gradient\(([^()]+)\)$/.exec(value);
    if (!gradient) return false;
    const [angle, ...stops] = gradient[1]!.split(",").map(s => s.trim());
    return /^\d{1,3}deg$/.test(angle!) && stops.length >= 2 && stops.length <= 8 && stops.every(stop => {
      const [paint, ...positions] = stop.split(" ");
      return color.test(paint!) && positions.length <= 2 && positions.every(v => /^(?:100|[0-9]{1,2})%$/.test(v));
    });
  }
  if (key === "font") return /^(?:bold )?\d{1,3}px(?:\/\d{1,3}(?:\.\d{1,2}|px)?)? (?:"[A-Za-z0-9 ]{1,50}"|[A-Za-z-]{1,40})(?:, ?(?:sans-serif|serif|monospace))?$/.test(value);
  if (key === "vertical-align") return /^(?:-?\d{1,3}px|middle|top|bottom)$/.test(value);
  if (/^(?:width|height|min-height|max-width|font-size|letter-spacing|line-height|gap|top|right|bottom|left)$/.test(key))
    return length.test(value);
  const parts = value.split(" ");
  if (/^(?:margin|padding|border-radius)$/.test(key)) return parts.length <= 4 && parts.every(v => length.test(v));
  if (/^(?:margin|padding)-(?:top|right|bottom|left)$/.test(key)) return length.test(value);
  return /^border(?:-top|-right|-bottom|-left)?$/.test(key) && parts.length === 3 &&
    length.test(parts[0]!) && parts[1] === "solid" && color.test(parts[2]!);
}

function declarations(source: string) {
  const parts = source.trim().replace(/;$/, "").split(";");
  if (parts.length > 48) reject();
  const seen = new Set<string>();
  for (const part of parts) {
    const pair = part.split(":");
    const name = pair[0]!.trim();
    if (pair.length !== 2 || seen.has(name) || !declaration(name, pair[1]!.trim().replace(/[ \t\r\n]+/g, " "))) reject();
    seen.add(name);
  }
}

function stylesheet(source: string) {
  const rule = /([^{}]+)\{([^{}]*)\}/y;
  source = source.trim();
  if (!source || source.length > 65536) reject();
  for (let count = 0; rule.lastIndex < source.length; count++) {
    const match = rule.exec(source);
    if (!match || count >= 256) reject();
    for (const selector of match[1]!.split(",")) {
      const tokens = selector.trim().split(/[ \t\r\n]+/);
      if (tokens.length > 12) reject();
      tokens.forEach((token, i) => {
        if (token === ">" && i && i < tokens.length - 1 && tokens[i-1] !== ">") return;
        const simple = i === tokens.length - 1 ? token.replace(/::(?:before|after)$/, "") : token;
        if (inline.has(simple) || blocks.has(simple) || /^(?:\*|body|thead|tbody|tr|th|td|li|\[role="(?:alert|status)"\]|[.#][A-Za-z][\w-]{0,63})$/.test(simple)) return;
        reject();
      });
    }
    declarations(match[2]!);
  }
}

const metas = new Set([
  'charset="utf-8"', 'name="viewport" content="width=device-width, initial-scale=1"',
  "http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\"",
]);
function attributes(tag: string, source: string, ids: Set<string>) {
  const attr = /[ \t\r\n]+([a-z-]+)=(?:"([^"<>&]*)"|'([^'<>&]*)')/y;
  const seen = new Set<string>();
  while (attr.lastIndex < source.length) {
    const field = attr.exec(source);
    if (!field || seen.size >= 8 || seen.has(field[1]!)) reject();
    const name = field[1]!, value = field[2] ?? field[3]!;
    seen.add(name);
    if (tag === "html" && name === "lang" && /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,2}$/.test(value)) continue;
    if (["html", "head", "title", "style"].includes(tag)) reject();
    if (name === "id" && /^[A-Za-z][\w-]{0,63}$/.test(value) && !ids.has(value)) ids.add(value);
    else if (name === "style" && value.length <= 1024) declarations(value);
    else if (name === "class" && /^[A-Za-z][\w-]{0,63}(?: [A-Za-z][\w-]{0,63}){0,7}$/.test(value)) continue;
    else if (name === "aria-label" && value.length <= 160 && value.trim()) continue;
    else if (name === "role" && ["alert", "status"].includes(value)) continue;
    else if (tag === "th" && name === "scope" && ["row", "col"].includes(value)) continue;
    else reject();
  }
}

// Explicitly balanced static HTML, with one root. The only raw-text element
// is style, and its complete content must pass the CSS grammar above.
function validate(html: string) {
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\ufffd]/u.test(html.replace(/[\r\n\t]/g, ""))) reject();
  const tags = /<(\/?)([a-z][a-z0-9]*)(?=[ \t\r\n/>])([^<>]*)>/y;
  const stack: string[] = [], ids = new Set<string>(), unique = new Set<string>();
  const doctype = /^[ \t\r\n]*<!doctype html>/i.exec(html);
  let index = doctype?.[0].length ?? 0, root = "", count = 0;
  while (index < html.length) {
    const parent = stack.at(-1) ?? "";
    if (html[index] !== "<") {
      const end = html.indexOf("<", index);
      const text = html.slice(index, end < 0 ? html.length : end);
      if (/&(?!(?:amp|lt|gt|quot|apos|nbsp|#39);)/.test(text) ||
          ((!parent || (Object.hasOwn(structure, parent) && parent !== "title")) && /[^ \t\r\n]/.test(text))) reject();
      index += text.length;
      continue;
    }
    tags.lastIndex = index;
    const tag = tags.exec(html);
    if (!tag || ++count > 8192) reject();
    index = tags.lastIndex;
    const name = tag[2]!, extra = tag[3]!;
    if (extra.length > 4096) reject();
    if (tag[1]) {
      if (/[^ \t\r\n]/.test(extra) || stack.pop() !== name) reject();
      continue;
    }
    if (!parent) {
      if (root || (name !== "html" && (doctype || !(blocks.has(name) || inline.has(name))))) reject();
      root = name;
    } else if (Object.hasOwn(structure, parent)) {
      if (!structure[parent]!.includes(name) || (name === "head" && unique.has("body"))) reject();
    } else if (!inline.has(name) && (!blocks.has(name) || inline.has(parent) || /^(p|pre|h[1-6])$/.test(parent))) reject();
    const single = name === "br" || name === "meta";
    const source = single ? extra.replace(/\/$/, "") : extra;
    const attrs = source.trimEnd();
    if (/[^ \t\r\n]/.test(source.slice(attrs.length))) reject();
    if (name === "meta") {
      if (!metas.has(attrs.trim()) || unique.has(attrs.trim())) reject();
      unique.add(attrs.trim());
    } else attributes(name, attrs, ids);
    if (["head", "body", "title", "style", "main"].includes(name)) {
      if (unique.has(name)) reject();
      unique.add(name);
    }
    if (name === "style") {
      const end = html.indexOf("</style>", index);
      if (end < 0) reject();
      stylesheet(html.slice(index, end));
      index = end + 8;
    } else if (!single) {
      if (stack.length >= 32) reject();
      stack.push(name);
    }
  }
  if (!root || stack.length || (root === "html" && !unique.has("body"))) reject();
}

function read(workspace: string, page: string) {
  if (!path.isAbsolute(workspace) || /^[\\/]{2}/.test(workspace) || path.resolve(workspace) !== workspace ||
      workspace === path.parse(workspace).root || page.length > 512 || !page.endsWith(".html")) reject();
  const parts = page.split("/");
  if (parts.length > 16 || parts.some(part => !/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,99}$/u.test(part) ||
      /[. ]$|^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part.normalize("NFKC")))) reject();
  const file = path.join(workspace, ...parts);
  const root = path.parse(file).root;
  let dir = root;
  const parents = new Map<string, fs.BigIntStats>();
  for (const part of path.dirname(file).slice(root.length).split(path.sep).filter(Boolean)) {
    if (/[:\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|[. ]$/u.test(part)) reject();
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) reject();
    parents.set(dir, stat);
  }
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > 256n * 1024n || fs.realpathSync.native(file) !== file) reject();
  const same = (s: fs.BigIntStats) => s.dev === before.dev && s.ino === before.ino && s.size === before.size &&
    s.nlink === before.nlink && s.ctimeNs === before.ctimeNs && s.mtimeNs === before.mtimeNs;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!same(fs.fstatSync(fd, { bigint: true }))) reject();
    const bytes = Buffer.alloc(Number(before.size));
    for (let n = 0; n < bytes.length;) {
      const got = fs.readSync(fd, bytes, n, bytes.length - n, null);
      if (!got) reject();
      n += got;
    }
    if (!same(fs.fstatSync(fd, { bigint: true })) || !same(fs.lstatSync(file, { bigint: true })) ||
        fs.realpathSync.native(file) !== file || !isUtf8(bytes)) reject();
    for (const [name, previous] of parents) {
      const current = fs.lstatSync(name, { bigint: true });
      if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== previous.dev || current.ino !== previous.ino) reject();
    }
    validate(bytes.toString("utf8"));
    return bytes;
  } finally { fs.closeSync(fd); }
}

export function readPreviewPage(workspace: string, page: string): Buffer {
  try { return read(workspace, page); } catch { return reject(); }
}
