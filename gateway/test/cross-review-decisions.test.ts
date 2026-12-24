import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {CrossReviewDecisions} from "../src/cross-review-decisions.js";
import {acceptedReviewFixture} from "./support/cross-review-accepted.js";

const stale={code:"CROSS_REVIEW_DECISION_STALE"};
const conflict={code:"CROSS_REVIEW_DECISION_CONFLICT"};
const invalid={code:"CROSS_REVIEW_DECISION_INVALID"};

test("U10 binds dispositions to an independently accepted report and never releases an implementation",async t=>{
  const {f,dispatch,inputs,ref,evidence,workspace,reopen}=await acceptedReviewFixture(t);
  const {store}=f;
  const decision=new CrossReviewDecisions(store,inputs,dispatch);
  const {inputId}=ref,requestId=randomUUID(),expectedEvidenceDigest=evidence.evidenceDigest;
  const finding={kind:"finding",first:2,last:2,decision:"confirmed",severity:"blocking",
    steps:"Evaluate the strict comparison at 48",expected:"true",actual:"false",impact:"Missed reminder",
    reason:"The implementation excludes the exact threshold",
    requirement:{first:3,last:3},target:{file:"files/src/change.js",first:1,last:1}};
  const findings={coverage:"reviewed_findings",limits:"Only the small test fixture was checked",segments:[
    {kind:"context",first:1,last:1,reason:"Report header"},
    finding,
    {...finding,first:3,last:3,decision:"dismissed",steps:"Evaluate the comparison at 47",
      expected:"false",actual:"false",impact:"No extra reminder",reason:"The reported result does not reproduce"},
    {kind:"context",first:4,last:4,reason:"Report scope"},
  ]};
  const request={inputId,requestId,expectedEvidenceDigest,findings};
  const changes=()=>store.database.prepare("SELECT total_changes() AS n").get()!.n;
  const before=changes();
  assert.equal(decision.get(inputId).status,"absent");
  assert.throws(()=>decision.preview({...request,actor:"codex"}),invalid);
  assert.throws(()=>decision.preview({...request,expectedEvidenceDigest:"0".repeat(64)}),stale);
  const preview=decision.preview(request);
  assert.equal(preview.recorded,false);
  assert.deepEqual(preview.counts,{confirmed:1,dismissed:1,unresolved:0,confirmedBlocking:1});
  assert.equal(preview.evidence.implementation.taskId,"task");
  assert.equal(preview.evidence.reviewId,evidence.reviewId);
  assert.equal(preview.adoptionAuthorized,false);
  assert.equal(changes(),before);
  const submit={...request,expectedDecisionDigest:preview.decisionDigest};
  assert.throws(()=>decision.recordFromLocalCoordinator({...submit,adoptionAuthorized:true}),invalid);
  assert.throws(()=>decision.recordFromLocalCoordinator({...submit,findings:{...findings,limits:"Changed after preview"}}),stale);
  assert.equal(decision.get(inputId).status,"absent");
  store.database.exec(`CREATE TABLE cross_review_decisions(
    input_id TEXT PRIMARY KEY NOT NULL,request_id TEXT NOT NULL UNIQUE,
    body TEXT NOT NULL,checksum TEXT NOT NULL);
    CREATE TRIGGER skip_decision BEFORE INSERT ON cross_review_decisions
      BEGIN SELECT RAISE(IGNORE); END;`);
  assert.throws(()=>decision.recordFromLocalCoordinator(submit),stale);
  assert.equal(decision.get(inputId).status,"absent");
  store.database.exec("DROP TRIGGER skip_decision");
  const original=decision.recordFromLocalCoordinator(submit);
  assert.equal(original.channel,"local_coordinator");
  const again=reopen(),other=new CrossReviewDecisions(again.store,again.inputs,again.dispatch);
  assert.deepEqual(other.recordFromLocalCoordinator(submit),original);
  const current=other.get(inputId);
  assert.equal(current.status,"current");
  assert.equal(current.decision.decisionDigest,preview.decisionDigest);
  assert.equal(current.decision.adoptionAuthorized,false);
  assert.throws(()=>other.recordFromLocalCoordinator({...submit,requestId:randomUUID()}),conflict);
  assert.throws(()=>other.recordFromLocalCoordinator({...submit,inputId:randomUUID()}),conflict);
  assert.throws(()=>other.recordFromLocalCoordinator({...submit,findings:{...findings,limits:"Edited"}}),conflict);
  const count=()=>store.database.prepare("SELECT count(*) AS n FROM cross_review_decisions").get()!.n;
  assert.equal(count(),1);
  assert.ok(store.worktrees.waitingCrossReview("task"));
  assert.equal(store.worktrees.preview("task").adoptionBlocker,"WORKTREE_CROSS_REVIEW_REQUIRED");
  assert.equal(store.listTasks().length,2);
  assert.equal(f.prompts(),1);
  // Losing either indexed key must not free it for another decision.
  const moveInput=store.database.prepare("UPDATE cross_review_decisions SET input_id=?");
  moveInput.run(randomUUID());
  assert.throws(()=>other.get(inputId),stale);
  assert.throws(()=>other.recordFromLocalCoordinator({...submit,requestId:randomUUID()}),stale);
  moveInput.run(inputId);
  const moveRequest=store.database.prepare("UPDATE cross_review_decisions SET request_id=?");
  moveRequest.run(randomUUID());
  assert.throws(()=>decision.get(inputId),stale);
  assert.throws(()=>other.recordFromLocalCoordinator({...submit,inputId:randomUUID()}),stale);
  moveRequest.run(requestId);
  assert.equal(count(),1);
  fs.appendFileSync(path.join(workspace,"files","src","change.js"),"\n");
  const past=decision.get(inputId);
  assert.equal(past.status,"history_only");
  assert.equal(past.decision,null);
  assert.equal(past.history.decisionDigest,original.decisionDigest);
  assert.equal(past.adoptionAuthorized,false);
  assert.throws(()=>other.recordFromLocalCoordinator(submit),{code:"CROSS_REVIEW_STALE"});
  assert.equal(count(),1);
  store.database.prepare("UPDATE cross_review_decisions SET body=body||' ' WHERE input_id=?").run(inputId);
  assert.throws(()=>other.get(inputId),stale);
  assert.ok(store.worktrees.waitingCrossReview("task"));
});
