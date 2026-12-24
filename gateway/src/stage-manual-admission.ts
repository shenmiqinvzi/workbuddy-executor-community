import { AdmissionError } from "./collaboration.js";
import type { SendReservation } from "./operation-admission.js";
import type { StageReference } from "./stage-handoffs.js";
import type { StagePlans } from "./stage-plans.js";
import { StageQueueControl } from "./stage-queue-control.js";
import { StageQueueStore } from "./stage-queue-store.js";
import type { TaskStore } from "./task-store.js";

// A manual U8 submission never creates queue state. The first committed queue
// reservation owns later starts for this plan, even after a failure or edit.
export function manualStageAdmission(store: TaskStore, plans: StagePlans,
    { id, revision }: StageReference): SendReservation {
  const control = new StageQueueControl(store, plans);
  const queue = new StageQueueStore(store);
  function inspect() {
    const { paused, version } = control.view(id);
    if (paused) throw new AdmissionError("STAGE_PAUSED", "本计划已暂停，请先核对原任务。");
    if (queue.intents(id).length)
      throw new AdmissionError("STAGE_QUEUE_REQUIRED", "本计划已进入串行队列，请核对当前阶段并使用 workbuddy_start_stage。");
    return version;
  }
  const version = inspect();
  // Compare inside the fresh send's capacity transaction. This also catches
  // a pause followed by a resume while the asynchronous preflight was running.
  return () => {
    if (inspect() !== version)
      throw new AdmissionError("STAGE_CONTROL_CONFLICT", "队列状态已变化，请重新核对。");
    if (plans.get(id)?.revision !== revision)
      throw new AdmissionError("STAGE_REVISION_CONFLICT", "请重新打开计划的当前版本。");
  };
}
