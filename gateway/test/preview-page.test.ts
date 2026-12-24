import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { readPreviewPage } from "../src/preview-page.js";

const invalid = { message: "无法核实本地静态预览页面。" };
const minimal = "<main>sample</main>";

function fixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "preview-page-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const base = path.join(root, "project");
  const file = path.join(base, "index.html");
  fs.mkdirSync(base);
  function read(data: string | Buffer) {
    fs.writeFileSync(file, data);
    return readPreviewPage(base, "index.html");
  }
  return { root, base, file, read };
}

test("U12.3 return exact bytes for a local fragment and a complete station page with restricted CSS", t => {
  const { base, read } = fixture(t);
  assert.deepEqual(read(minimal), Buffer.from(minimal));
  const dir = path.join(base, "页面");
  fs.mkdirSync(dir);
  const page = [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">",
    "<title>驿站</title><style>",
    'body { margin: 0; font: 15px/1.5 "Microsoft YaHei", sans-serif }',
    'header strong::before { content: ""; background: linear-gradient(90deg,#168273 42%,#e6f7ef 42% 58%,#168273 58%); }',
    'main > p { margin: 6px 0 20px } th, td { padding: 0 24px } [role="alert"] { color: #b22f27 }',
    '</style></head><body><header><strong>晴川</strong><time>10:10</time></header>',
    '<main><h1>待取包裹<span id="count">1</span></h1><section aria-label="待取包裹列表">',
    '<table><thead><tr><th>编号</th></tr></thead><tbody><tr><th scope="row">No. 1</th></tr></tbody></table>',
    '<p role="alert" style="color: red">提示 &amp; &lt;escaped&gt;</p></section></main></body></html>',
  ].join("\r\n");
  fs.writeFileSync(path.join(dir, "列表.html"), page);
  assert.deepEqual(readPreviewPage(base, "页面/列表.html"), Buffer.from(page));
});

test("U12.3 reject active or navigable elements, unknown attributes and malformed HTML", t => {
  const { read } = fixture(t);
  for (const value of [
    '<a href="#notice">Go</a>', '<a>Go</a>', "<script>private()</script>", '<img src="remote">',
    "<svg><script></script></svg>", "<math></math>", "<iframe></iframe>", "<noscript></noscript>",
    "<form><button>Go</button></form>", "<template></template>", "<details></details>", "<link>",
    "<main onclick='private()'></main>", '<p onload="private()">hello</p>', '<p data-id="x">hello</p>',
    '<p id="x" id="y">text</p>', '<div><p id="x"></p><p id="x"></p></div>',
    '<main title="x" accesskey="k">text</main>', "<p id=test>x</p>", '<div id="a"class="b">x</div>',
    "<b/>", "<p/>content</p>", "<div><span></div></span>", "<main></main><p>extra</p>",
    "<p><div>block</div></p>", "<p>text &unknown;</p>", "<main><!--comment--></main>",
    "<html><head><title>Demo</title></head></html>", "<html><body><script/></body></html>",
    '<html><head><meta http-equiv="refresh" content="0;url=/"></head><body></body></html>',
    "<html><head><base href='https://example.test/'></head><body></body></html>",
    "<table><tr><td>cell</td></tr></table>", "<section>".repeat(33) + "</section>".repeat(33),
    "<main" + " ".repeat(65536) + "x></main>",
  ]) assert.throws(() => read(value), invalid);
});

test("U12.3 only explicit CSS selectors, declarations and values are accepted", t => {
  const { read } = fixture(t);
  for (const source of [
    '@import "external";', 'body{background: url("example.png")}', 'body{background: u\\72l(remote)}',
    "body{color: expression(code)}", "body{--unsafe: black;color: var(--unsafe)}",
    "body{font: 12px url(file)}", "body{background:linear-gradient(90deg,red,url(file))}",
    "body { color: red; color: blue }", "body { background: #fff; unknown: 1 }", "body { color: red",
    "body { color: red } extra", "a:visited { color: red }", 'div[class^="a"] {color: red}',
    "body { color: red }</style><script>private()</script><style>body{color: blue}",
    "body{color:red}" + " ".repeat(60000) + "invalid",
  ]) assert.throws(() => read("<html><head><style>" + source + "</style></head><body></body></html>"), invalid);
  assert.throws(() => read('<main style="background:url(remote)">x</main>'), invalid);
});

test("U12.3 reject malformed UTF-8, hidden controls and overflow by byte length", t => {
  const { read } = fixture(t);
  const full = "<p>" + "a".repeat(256 * 1024 - 7) + "</p>";
  assert.equal(read(full).length, 256 * 1024);
  assert.throws(() => read(full.replace("a", "字")), invalid);
  assert.throws(() => read(Buffer.concat([Buffer.from("<p>"), Buffer.from([0xc0, 0xaf]), Buffer.from("</p>")])), invalid);
  for (const c of ["\0", "\u001b", "\u202e", "\u200b", "\u007f", "\ufffd"])
    assert.throws(() => read("<p>private" + c + "</p>"), invalid);
});

test("U12.3 refuse noncanonical roots, absolute or ambiguous filenames, directories and shared files", t => {
  const { root, base, file, read } = fixture(t);
  read(minimal);
  fs.writeFileSync(path.join(root, "outside.html"), minimal);
  fs.mkdirSync(path.join(base, "folder.html"));
  for (const workspace of ["project", root + path.sep + "." + path.sep + "project", base + " ", base + ".",
    base + ":stream", base + "\n", base + path.sep, "//localhost/share", "\\\\?\\C:\\private"])
    assert.throws(() => readPreviewPage(workspace, "index.html"), invalid);
  for (const page of ["../outside.html", "sub/../../outside.html", "./index.html", file, "C:index.html",
    "index.html:stream.html", "index.htm", "index.html?other.html", "folder.html", "sub\\index.html", "index.html."])
    assert.throws(() => readPreviewPage(base, page), invalid);
  fs.linkSync(file, path.join(root, "shared.html"));
  assert.throws(() => readPreviewPage(base, "index.html"), invalid);
});

test("U12.3 reject linked roots and ancestor junctions even when the destination points inside", t => {
  const { root, base, read } = fixture(t);
  read(minimal);
  const alias = path.join(root, "alias");
  fs.symlinkSync(base, alias, "junction");
  assert.throws(() => readPreviewPage(alias, "index.html"), invalid);
  fs.symlinkSync(base, path.join(base, "nested"), "junction");
  assert.throws(() => readPreviewPage(base, "nested/index.html"), invalid);
  const external = path.join(root, "other");
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, "index.html"), minimal);
  fs.symlinkSync(external, path.join(base, "outside"), "junction");
  assert.throws(() => readPreviewPage(base, "outside/index.html"), invalid);
});
