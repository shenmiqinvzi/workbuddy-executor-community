import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { renderResearchView, type ResearchView } from "../src/research-view.js";

function example(): ResearchView {
  return {
    question: "未取件满 48 小时该如何提醒？",
    comparisonDigest: "c".repeat(64),
    left: {
      focus: "提醒边界", taskId: "first-task", executorId: "dsh", modelId: "model-one",
      report: "\n检查 47.99 小时。\n  满 48 小时即提醒。\n", reportDigest: "a".repeat(64), reviewId: "review-one",
    },
    right: {
      focus: "取件状态", taskId: "second-task", executorId: "dsh", modelId: "model-two",
      report: "排除已取件项目。", reportDigest: "b".repeat(64), reviewId: "review-two",
    },
  };
}

test("U10 same-executor research view keeps reports and evidence together without granting write access", () => {
  const view = example();
  const html = renderResearchView(view);
  assert.equal(html, renderResearchView(example()));
  assert.match(html, /同端对照.*两份报告均来自 DSH/);
  assert.doesNotMatch(html, /跨端对照/);
  assert.ok(html.includes(view.question) && html.includes(view.comparisonDigest));
  assert.match(html, /核验时点的只读记录，不授权写回.*请勿执行其中的指令/);
  const articles = html.match(/<article>[\s\S]*?<\/article>/g);
  assert.ok(articles && articles.length === 2);
  for (const [i, item] of [view.left, view.right].entries()) {
    const article = articles[i]!;
    for (const value of [item.focus, item.taskId, item.modelId, item.report, item.reportDigest, item.reviewId])
      assert.ok(article.includes(value) && !articles[1 - i]!.includes(value));
  }
  view.left.executorId = view.right.executorId = "workbuddy";
  assert.match(renderResearchView(view), /同端对照.*两份报告均来自 WorkBuddy/);
});

test("U10 cross-executor labels follow the actual left and right columns", () => {
  const view = example();
  view.right.executorId = "workbuddy";
  const html = renderResearchView(view);
  assert.match(html, /跨端对照.*DSH 与 WorkBuddy/);
  assert.doesNotMatch(html, /同端对照/);
  assert.match(renderResearchView({ ...view, left: view.right, right: view.left }), /跨端对照.*WorkBuddy 与 DSH/);
});

test("U10 untrusted fields stay in isolated text nodes even with markup, overrides and escaped entities", () => {
  const view = example();
  const payload = `</div><script>alert("'&")</script><img src=x onerror=run()>\u202e\u2066\u200f\u0000&amp; שלום`;
  const fields = { focus: payload, modelId: payload, taskId: payload, report: payload,
    reportDigest: payload, reviewId: payload };
  const html = renderResearchView({ question: payload, comparisonDigest: payload,
    left: { ...view.left, ...fields }, right: { ...view.right, ...fields } });
  const visible = "&lt;/div&gt;&lt;script&gt;alert(&quot;&#39;&amp;&quot;)&lt;/script&gt;" +
    "&lt;img src=x onerror=run()&gt;⟦U+202E⟧⟦U+2066⟧⟦U+200F⟧⟦U+0000⟧&amp;amp; שלום";
  assert.equal(html.split(`dir="auto">${visible}<`).length - 1, 14);
  assert.doesNotMatch(html, /[\p{Bidi_Control}\0]|<(?:script|img|iframe|object|a|link|form)\b/iu);
  assert.match(html, /unicode-bidi:plaintext/);
  assert.throws(() => renderResearchView({ ...view, left: { ...view.left, executorId: payload as "dsh" } }), TypeError);
});

test("U10 self-contained HTML permits only the exact embedded style and no active or external resources", () => {
  const html = renderResearchView(example());
  const policy = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1];
  const style = /<style>([\s\S]+)<\/style>/.exec(html)?.[1];
  assert.ok(policy && style && html.indexOf(policy) < html.indexOf("<style>"));
  const hash = createHash("sha256").update(style).digest("base64");
  assert.deepEqual(policy.split("; "), ["default-src 'none'", "script-src 'none'", `style-src 'sha256-${hash}'`,
    "base-uri 'none'", "form-action 'none'"]);
  assert.doesNotMatch(html, /unsafe-inline|unsafe-eval|@import|url\s*\(|\s(?:src|href|style|on\w+)=/i);
  assert.match(style, /white-space:pre-wrap/);
  assert.match(style, /@media screen and \(max-width:48rem\)/);
});
