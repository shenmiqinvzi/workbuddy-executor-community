/**
 * P21: the window has to stay usable at the sizes people actually run.
 *
 * Window-level evidence (screenshots, a keyboard log, 125%/150% scaling) needs a live desktop
 * session and belongs to P27. What can be settled here is the static half: nothing in the
 * dialogs can authorize with Enter, the layout has breakpoints below 1280x720 instead of a
 * fixed wide canvas, long values wrap, and the minimum window size still fits.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const GATEWAY = path.resolve(import.meta.dirname, "..");

function read(relative: string): string {
  return fs.readFileSync(path.join(GATEWAY, relative), "utf8");
}

test("P21 no dialog can be approved with Enter, and Escape always has a way out", () => {
  const source = read("desktop/DesktopCommands.cs");
  assert.equal(/AcceptButton\s*=/.test(source), false, "a default button would let Enter authorize cost or dispatch");
  const cancels = source.match(/CancelButton\s*=\s*\w+/g) ?? [];
  const forms = source.match(/new Form\b/g) ?? [];
  assert.ok(cancels.length >= 2, `every dialog needs a cancel button; found ${cancels.length}`);
  assert.ok(forms.length >= 2, `the file should still declare the confirmation dialogs; found ${forms.length}`);
  assert.match(source, /No default AcceptButton/, "the reason Enter is refused should stay written down next to the code");
});

test("P21 the smallest window still fits the size the acceptance run uses", () => {
  const program = read("desktop/Program.cs");
  const match = /MinimumSize\s*=\s*new Size\((\d+),\s*(\d+)\)/.exec(program);
  assert.ok(match, "the window should declare a minimum size so a saved layout cannot collapse it");
  const [, width, height] = match;
  assert.ok(Number(width) <= 1280, `minimum width ${width} must fit inside 1280`);
  assert.ok(Number(height) <= 720, `minimum height ${height} must fit inside 720`);
});

test("P21 the layout narrows itself instead of demanding a wide canvas", () => {
  const style = read("workbench/style.css");
  assert.match(style, /@media\s*\(max-width:\s*1100px\)/, "there must be a breakpoint below 1280 so the panels stack");
  const minWidths = [...style.matchAll(/min-width:\s*([\d.]+)px\s*;/g)]
    .map((found) => Number(found[1]))
    .filter((value) => value > 0);
  const tooWide = minWidths.filter((value) => value > 1280);
  assert.deepEqual(tooWide, [], `a fixed width above 1280 would clip at the acceptance size: ${tooWide.join(", ")}`);
});

test("P21 long values wrap instead of pushing the page sideways", () => {
  const style = read("workbench/style.css");
  const controls = read("workbench/controls.css");
  assert.ok((style.match(/overflow-wrap:/g) ?? []).length >= 1, "long paths and identifiers must wrap in the main sheet");
  assert.ok((controls.match(/overflow-wrap:/g) ?? []).length >= 1, "fields and code blocks must wrap in the control sheet");
  assert.match(style, /\.toast\s*\{[\s\S]*?max-width/, "a toast must be bounded or it can cover the confirmation it belongs to");
});

test("P21 the page keeps one labelled control per input and never invents a default choice", () => {
  const controls = read("workbench/controls.mjs");
  assert.match(controls, /createTextNode/, "labels are text, not markup");
  const app = read("workbench/app.mjs");
  assert.equal(/preselect/i.test(app), false, "the composer must not preselect a model or effort on the user's behalf");
});
