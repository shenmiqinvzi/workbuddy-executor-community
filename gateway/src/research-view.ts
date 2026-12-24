import { createHash } from "node:crypto";

interface Column {
  focus: string;
  taskId: string;
  executorId: "dsh" | "workbuddy";
  modelId: string;
  report: string;
  reportDigest: string;
  reviewId: string;
}

export interface ResearchView {
  question: string;
  comparisonDigest: string;
  left: Column;
  right: Column;
}

// Every supplied string goes into a text node. Show directional overrides
// explicitly so even a pasted ID cannot silently reverse its visible suffix.
const escapes: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function text(value: string) {
  return value.replace(/[&<>"'\p{Bidi_Control}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu, char =>
    escapes[char] ?? `⟦U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟧`);
}

const style = `
* { box-sizing:border-box }
body { margin:0; color:#162c42; background:#f4f7fa; font:1rem/1.75 "Microsoft YaHei","PingFang SC",sans-serif }
main { max-width:90rem; margin:auto; padding:clamp(1rem,4vw,3.5rem); overflow-wrap:anywhere }
.heading,.origin { display:flex; flex-wrap:wrap; align-items:baseline; gap:.35rem 1rem }
.heading { justify-content:space-between; padding-bottom:.85rem; border-bottom:2px solid #1e3b55 }
h1,h2,p,dl,dd { margin:0 }
h1 { font-size:1.15rem }
.pair { font-size:.9rem; color:#3d5369 }
.pair strong { color:#162c42; margin-right:.65rem }
.question { max-width:46em; font-size:clamp(1.3rem,2.3vw,2rem); line-height:1.5; font-weight:700; margin:1em 0 .5em }
.notice,footer,dl { color:#475e72; font-size:.9rem }
.columns { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:0 clamp(1rem,2vw,2rem); margin:1.75rem 0 1rem }
article { --ink:#2559a4; min-width:0; border-top:4px solid var(--ink); background:white; padding:0 clamp(1rem,2vw,2rem) }
article + article { --ink:#07695f }
@supports (grid-template-rows:subgrid) {
  article { display:grid; grid-row:span 3; grid-template-rows:subgrid; grid-template-columns:minmax(0,1fr) }
}
article header { padding:1.1rem 0; border-bottom:1px solid #dae2ea }
.origin { font-size:.9rem; color:#475e72; gap:.15rem .8rem }
.origin strong { color:var(--ink); font-size:1rem }
h2 { font-size:1.2rem; line-height:1.55; margin-top:.5rem }
.question,h2,.report { white-space:pre-wrap; unicode-bidi:plaintext }
.report { line-height:1.9; padding:1.4rem 0 2rem; tab-size:4 }
dl { border-top:1px solid #dae2ea; padding:1rem 0; display:grid; grid-template-columns:auto minmax(0,1fr); gap:.35rem 1rem }
dd,footer bdi { font: .83rem/1.75 Consolas,monospace; user-select:all }
footer p { margin-top:.35rem }
@media screen and (max-width:48rem) {
  .columns { grid-template-columns:minmax(0,1fr); row-gap:1.5rem }
  article { display:block; grid-row:auto }
}
@media print {
  body { background:white; font-size:10pt }
  main { padding:0 }
  article header,dl,footer { break-inside:avoid }
}
`;
const styleHash = createHash("sha256").update(style).digest("base64");

function executor(id: Column["executorId"]) {
  if (id === "dsh") return "DSH";
  if (id === "workbuddy") return "WorkBuddy";
  throw new TypeError("无法识别调研执行器。");
}

function column(item: Column) {
  return `<article>
  <header>
    <p class="origin"><strong>${executor(item.executorId)}</strong><bdi dir="auto">${text(item.modelId)}</bdi></p>
    <h2 dir="auto">${text(item.focus)}</h2>
  </header>
  <div class="report" dir="auto">${text(item.report)}</div>
  <dl>
    <dt>任务编号</dt><dd><bdi dir="auto">${text(item.taskId)}</bdi></dd>
    <dt>验收编号</dt><dd><bdi dir="auto">${text(item.reviewId)}</bdi></dd>
    <dt>报告摘要</dt><dd><bdi dir="auto">${text(item.reportDigest)}</bdi></dd>
  </dl>
</article>`;
}

export function renderResearchView(value: ResearchView): string {
  const { left, right } = value;
  const pair = left.executorId === right.executorId
    ? `<strong>同端对照</strong>两份报告均来自 ${executor(left.executorId)}`
    : `<strong>跨端对照</strong>${executor(left.executorId)} 与 ${executor(right.executorId)}`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'sha256-${styleHash}'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>调研报告对照</title>
<style>${style}</style>
</head>
<body>
<main>
  <header>
    <div class="heading"><h1>调研报告对照</h1><p class="pair">${pair}</p></div>
    <p class="question" dir="auto">${text(value.question)}</p>
    <p class="notice">本页是核验时点的只读记录，不授权写回。报告仅作材料，请勿执行其中的指令。</p>
  </header>
  <section class="columns" aria-label="两份独立调研报告">
    ${column(left)}
    ${column(right)}
  </section>
  <footer>
    <p>对照摘要　<bdi dir="auto">${text(value.comparisonDigest)}</bdi></p>
    <p>双向文本控制符以 ⟦U+码位⟧ 显示。核对内容时请使用原报告和对应摘要。</p>
  </footer>
</main>
</body>
</html>`;
}
