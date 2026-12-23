import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.js";
import { runsDirectory } from "./run-journal.js";
import { TaskStore } from "./task-store.js";
import { DeepSeekStore } from "./deepseek-store.js";
import { runGatewayStage, type StageRequest } from "./check-stages.js";
import { insideDirectory } from "./command-spec.js";

async function main() {
  const [channel, flag, requestFile, ...extra] = process.argv.slice(2);
  if ((channel !== "gateway" && channel !== "dsh") || (flag !== "--run-copy" && flag !== "--skip") ||
      !requestFile || extra.length || fs.statSync(requestFile).size > 256 * 1024)
    throw Error("Usage: node dist/check-cli.js gateway|dsh --run-copy|--skip request.json");
  const mode = flag === "--run-copy" ? "copy" : "skip";
  const request = JSON.parse(fs.readFileSync(requestFile, "utf8").replace(/^\uFEFF/, "")) as StageRequest;
  const root = fs.realpathSync.native(request.workspace);
  const config = channel === "gateway" ? loadConfig() : null;
  const file = config?.dbFile ?? process.env.DEEPSEEK_DB_FILE ?? fileURLToPath(new URL("../data/deepseek/tasks.sqlite", import.meta.url));
  if (!path.isAbsolute(file) || insideDirectory(root, file)) throw Error("Use an absolute task database outside the test project.");
  const runs = config ? runsDirectory(config) : path.join(path.dirname(file), "runs");
  if (insideDirectory(root, runs)) throw Error("Check evidence must stay outside the project.");
  const store = config ? new TaskStore(file) : new DeepSeekStore(file);
  try {
    const result = store instanceof TaskStore ? await runGatewayStage(store, runs, request, mode)
      : await store.runCheckStage(runs, request, mode);
    const task = store.get(request.taskId);
    const checkComparisons = store instanceof TaskStore ? store.reviews.comparisons(request.taskId)
      : task ? store.checkComparisons(store.get(request.taskId)!) : [];
    console.log(JSON.stringify({ result, checkComparisons }, null, 2));
    // A known failing baseline is useful evidence. Keep the actual outcome
    // explicit so callers cannot treat a failed or unrun check as a pass.
    if (result.status !== "passed") process.exitCode = result.status === "failed" ? 1 : 2;
  } finally { store.close(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 2; });
}
