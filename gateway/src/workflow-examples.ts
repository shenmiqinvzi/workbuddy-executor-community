import type { WorkflowDefinition } from "./workflow-definition.js";

type Step = WorkflowDefinition["stages"][number];
type Parameter = WorkflowDefinition["parameters"][number];
const parameter = (name:string, label:string, defaultValue:string, kind:Parameter["kind"]="path"): Parameter =>
  ({name, label, defaultValue, kind});
const human = (definition:string) => ({id:"review",kind:"semantic" as const,definition});
const step = (id:string,role:string,product:string,condition:string,parent?:string):Step => ({
  id, role, templateId:id, templateVersion:1, timeoutSeconds:900, maxAttempts:3,
  dependencies:parent ? [{stageId:parent,requirement:"accepted"}] : [],
  deliverables:[product], deliveryConditions:[condition],
});

export const examples: Record<string,WorkflowDefinition> = {
  "wf-java-fix": {
    schemaVersion:"workflow/1", title:"Java 后端修复", objective:"修复业务逻辑并独立核查回归风险。",
    parameters:[parameter("source","业务源文件","src/main/java/app/OrderService.java"),
      parameter("requirement","缺陷与期望","修复重复统计已取消订单的问题，保持接口兼容。","text")],
    templates:[
      {id:"fix",version:1,objective:"只改 {{source}}。{{requirement}} 说明复现条件和已有单元测试结果。",
        allowedChanges:["{{source}}"],checks:[human("对照原始复现输入与边界用例，核对修复前后结果。")]},
      {id:"verify",version:1,objective:"只读核查 {{source}} 的修复。{{requirement}} 检查业务边界、异常处理及接口兼容性。",
        allowedChanges:[],checks:[human("列出覆盖的场景和仍需验证的风险。")]},
    ],
    stages:[step("fix","后端开发","修复与复现记录","复现用例通过且未改变公共接口。"),
      step("verify","回归审查","独立审查报告","逐条给出回归结论与依据。","fix")],
  },
  "wf-page": {
    schemaVersion:"workflow/1", title:"前端页面验收", objective:"修复页面反馈并核对不同屏幕下的显示。",
    parameters:[parameter("source","可修改文件","src/server.mjs"),parameter("test","页面测试","test/station.test.mjs"),
      parameter("requirement","修复要求","修复请求失败时的空白提示，正常页面保持不变。","text")],
    templates:[
      {id:"repair",version:1,objective:"只改 {{source}}。{{requirement}}",
        allowedChanges:["{{source}}"],checks:[{id:"baseline",kind:"node_test",file:"{{test}}",inputs:["{{source}}"]}]},
      {id:"layout",version:1,objective:"只读核查页面的正常、空白和失败状态。检查窄屏和宽屏下的排版与提示可读性。",
        allowedChanges:[],checks:[human("核对手机和桌面宽度下的结果，记录无法验证的状态。")]},
    ],
    stages:[step("repair","前端修复","页面修复和测试记录","页面测试全部通过。"),
      step("layout","页面验收","分屏宽验收报告","各状态均可辨认，内容无溢出。","repair")],
  },
  "wf-readonly": {
    schemaVersion:"workflow/1", title:"只读审查", objective:"定位风险并复核证据，全程只读。",
    parameters:[parameter("file","审查文件","README.md"),parameter("focus","关注点","步骤遗漏和不一致的描述","text")],
    templates:[
      {id:"inspect",version:1,objective:"只读检查 {{file}}。重点关注{{focus}}，按影响排序，注明位置。",
        allowedChanges:[],checks:[human("每项发现都有定位信息和依据。")]},
      {id:"triage",version:1,objective:"只读复核 {{file}} 及前一阶段的发现，排除误报并标出证据缺口。",
        allowedChanges:[],checks:[human("对每项结论注明采信或保留意见的理由。")]},
    ],
    stages:[step("inspect","审查","发现清单","标明证据位置和影响。"),
      step("triage","复核","复核后的问题清单","区分确定问题和待核实项。","inspect")],
  },
};
