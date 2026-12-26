//! Exact 8 LLM tools (including task_refactor and task_acceptance_submit), JSON schemas, role filtering, and hard role checks.

use crate::git;
use crate::graph;
use crate::models::{
    ErrorCode, GateVerdict, MAX_CONCURRENT_PER_PROJECT, OrchestratorError, ProjectGraph, Result,
    RunMode, Status, StructureDiagnostics, TaskAttachment, TaskRecord, ToolRole,
    summarize_projects,
};
use crate::orchestrator::RoutingView;
use crate::orchestrator::{
    AcceptanceSubmitInput, CreateTaskInput, DispatchProjectInput, ManualGuideInput, RefactorPlanInput,
    TaskManagerEngine,
    QuestionInput,
};
use crate::structure;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fmt::Write;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    pub output_schema: Value,
    pub roles: Vec<ToolRole>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolOutput {
    pub data: Value,
}

fn text_output_schema(extra: Value) -> Value {
    let mut props = serde_json::Map::new();
    props.insert("text".into(), json!({ "type": "string" }));
    if let Value::Object(map) = extra {
        for (k, v) in map {
            props.insert(k, v);
        }
    }
    json!({
        "type": "object",
        "properties": props,
        "required": ["text"]
    })
}

fn all_specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "task_dispatch".into(),
            description: "将任务按项目目录转交给对应项目管理器并创建/复用任务卡片。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "project": { "type": "string", "description": "目标项目目录路径" },
                    "text": { "type": "string", "description": "完整任务描述" },
                    "title": { "type": "string", "description": "可选简洁标题" },
                    "source": { "type": "string", "description": "可选来源标识" },
                    "runMode": { "type": "string", "enum": ["cwd", "worktree"] },
                    "needsReview": { "type": "boolean" },
                    "dispatchId": { "type": "string", "description": "派发批次 ID（来自派发简报的 dispatchId）；原样传入以把该批次附件挂到任务卡片" }
                },
                "required": ["project", "text"],
                "additionalProperties": false
            }),
            output_schema: text_output_schema(json!({
                "taskId": { "type": "string" },
                "project": { "type": "string" },
                "managerSessionId": { "type": "string" },
                "delivered": { "type": "string" },
                "reused": { "type": "boolean" },
                "attachmentWarning": { "type": "string" }
            })),
            roles: vec![ToolRole::Global, ToolRole::General],
        },
        ToolSpec {
            name: "task_create".into(),
            description: "在指定项目目录下直接创建一张待执行任务卡片；自治默认（L2+）会立即拉起就绪执行会话，传 startNow=false 或 draft=true 可只建卡不启动。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "project": { "type": "string", "description": "项目目录路径" },
                    "text": { "type": "string", "description": "任务内容" },
                    "title": { "type": "string", "description": "可选任务标题" },
                    "runMode": { "type": "string", "enum": ["cwd", "worktree"] },
                    "needsReview": { "type": "boolean" },
                    "goalId": { "type": "string", "description": "所属项目目标圆圈 ID（可选）" },
                    "batch": { "type": "string", "description": "所属批次标识（如 第1批）" },
                    "dependsOn": { "type": "array", "items": { "type": "string" }, "description": "前置依赖任务 ID 列表" },
                    "model": { "type": "string", "description": "可选执行模型路由（provider/model，开启 AI 自动选模时生效）" },
                    "skipTest": { "type": "boolean", "description": "仅纯文档/配置类任务传 true 跳过独立测试会话；代码任务请保持默认 false" },
                    "skipReview": { "type": "boolean", "description": "为 true 时跳过新任务「先审视、后启动」hold（仅已审视过的任务传 true）" },
                    "startNow": { "type": "boolean", "description": "是否创建后立即启动；省略时默认 false（先排队等待结构审视/编排）" },
                    "draft": { "type": "boolean", "description": "true 只建卡不启动（优先于 startNow）" },
                    "attachments": {
                        "type": "array",
                        "description": "可选任务附件引用（来自上传接口/简报的 {kind:'image'|'file', attachment:{...}, addedAt} 对象数组，最多 20 个，按 attachmentId 去重）",
                        "items": {
                            "type": "object",
                            "properties": {
                                "kind": { "type": "string", "enum": ["image", "file"] },
                                "attachment": { "type": "object", "description": "ImageAttachmentRef 或 FileAttachmentRef（attachmentId 为 sha256:<64hex>）" },
                                "addedAt": { "type": "integer" }
                            },
                            "required": ["kind", "attachment"],
                            "additionalProperties": false
                        }
                    }
                },
                "required": ["project", "text"],
                "additionalProperties": false
            }),
            output_schema: text_output_schema(json!({
                "taskId": { "type": "string" }
            })),
            roles: vec![ToolRole::Project, ToolRole::General],
        },
        ToolSpec {
            name: "task_refactor".into(),
            description: "自主重构项目编排图与任务清单：新增/更新/删除功能目标圆圈(goals)与中途/最终验收圈(gates)，合并重复任务(依赖并集)、拆分任务(splitTasks 并重连下游)、调整先后依赖与插队顺序(priority/order)、拆成多执行对话并自动拉起就绪任务；传 reviewSummary 记录结构审视留痕并放行待审视 hold（只允许调整未开始任务）。自动暂停任务必须填写 pauseReason，系统会通知用户确认；能用依赖表达阻塞请用 dependsOn，需要用户决策请用 task_question。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "project": { "type": "string", "description": "项目目录路径" },
                    "upsertGoals": {
                        "type": "array",
                        "description": "新增或更新的功能目标圆圈列表",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": { "type": "string" },
                                "title": { "type": "string" },
                                "description": { "type": "string" },
                                "batch": { "type": "string" },
                                "dependsOn": { "type": "array", "items": { "type": "string" } },
                                "finalized": { "type": "boolean" },
                                "paused": { "type": "boolean" },
                                "pauseReason": { "type": "string" },
                                "order": { "type": "integer" }
                            },
                            "required": ["id", "title"],
                            "additionalProperties": false
                        }
                    },
                    "removeGoalIds": { "type": "array", "items": { "type": "string" } },
                    "upsertGates": {
                        "type": "array",
                        "description": "【已停用】阶段验收圈已废除并忽略；验收统一走每日固定时段批量 AI 验收。",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": { "type": "string" },
                                "title": { "type": "string" },
                                "goalIds": { "type": "array", "items": { "type": "string" } },
                                "blocking": { "type": "boolean" },
                                "skipAcceptance": { "type": "boolean", "description": "为 true 时该验收圈不自动起验收会话（仅用于免人工验收场景）" },
                                "order": { "type": "integer" },
                                "reviewBrief": {
                                    "type": "object",
                                    "description": "该验收圈的人工评审指南（阅读清单 + 通过标准，两项都必填）",
                                    "properties": {
                                        "readingList": {
                                            "type": "array",
                                            "description": "要阅读哪些内容（验收前先读的材料，至少 1 项）",
                                            "items": {
                                                "type": "object",
                                                "properties": {
                                                    "title": { "type": "string", "description": "材料名称" },
                                                    "location": { "type": "string", "description": "在哪读：项目相对/绝对路径+行号或小节、URL、任务卡片或汇报标题" },
                                                    "focus": { "type": "string", "description": "重点看什么/读完要核对哪些信息" }
                                                },
                                                "required": ["title", "location", "focus"],
                                                "additionalProperties": false
                                            }
                                        },
                                        "passCriteria": {
                                            "type": "array",
                                            "description": "验收通过标准：逐条可核对的判定条件，全部满足才算通过",
                                            "items": { "type": "string" }
                                        }
                                    },
                                    "required": ["readingList", "passCriteria"],
                                    "additionalProperties": false
                                }
                            },
                            "required": ["id", "title"],
                            "additionalProperties": false
                        }
                    },
                    "removeGateIds": { "type": "array", "items": { "type": "string" } },
                    "upsertTasks": {
                        "type": "array",
                        "description": "新增或更新的任务卡片列表（绑定 goalId、batch、dependsOn 或暂缓/恢复）；paused=true 时必须同时提供 pauseReason",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": { "type": "string" },
                                "title": { "type": "string" },
                                "content": { "type": "string" },
                                "goalId": { "type": "string" },
                                "batch": { "type": "string" },
                                "dependsOn": { "type": "array", "items": { "type": "string" } },
                                "runMode": { "type": "string", "enum": ["cwd", "worktree"] },
                                "needsReview": { "type": "boolean" },
                                "paused": { "type": "boolean" },
                                "pauseReason": { "type": "string", "description": "自动暂停的明确原因与恢复条件（paused=true 时必填，会展示并通知用户）" },
                                "model": { "type": "string", "description": "可选执行模型路由（provider/model）；显式传入总会校验并生效" },
                                "skipTest": { "type": "boolean", "description": "仅纯文档/配置任务传 true 跳过独立测试会话" },
                                "priority": { "type": "string", "enum": ["p0", "p1", "p2", "p3"], "description": "排队优先级 P0 最高；未设的排在显式优先级之后" },
                                "order": { "type": "integer", "description": "同优先级内的排序号（越小越先）" },
                                "attachments": {
                                    "type": "array",
                                    "description": "可选任务附件引用（提供则替换该任务附件列表，按 attachmentId 去重；不传则保留原附件）",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "kind": { "type": "string", "enum": ["image", "file"] },
                                            "attachment": { "type": "object" },
                                            "addedAt": { "type": "integer" }
                                        },
                                        "required": ["kind", "attachment"],
                                        "additionalProperties": false
                                    }
                                }
                            },
                            "additionalProperties": false
                        }
                    },
                    "mergeTasks": {
                        "type": "array",
                        "description": "将重复或重叠的非运行中任务合并进目标任务并重写下游依赖",
                        "items": {
                            "type": "object",
                            "properties": {
                                "targetTaskId": { "type": "string" },
                                "mergeFromTaskIds": { "type": "array", "items": { "type": "string" } },
                                "title": { "type": "string" },
                                "content": { "type": "string" }
                            },
                            "required": ["targetTaskId", "mergeFromTaskIds"],
                            "additionalProperties": false
                        }
                    },
                    "removeTaskIds": { "type": "array", "items": { "type": "string" } },
                    "splitTasks": {
                        "type": "array",
                        "description": "把未开始 queued 任务拆成多张可独立验收的子任务并重连下游依赖（源任务归档删除）；into 每项字段同 upsertTasks（id/title/content/goalId/batch/dependsOn/runMode/needsReview/paused/pauseReason/model/skipTest/priority/order），每项都需要 content，未填字段继承源任务",
                        "items": {
                            "type": "object",
                            "properties": {
                                "taskId": { "type": "string" },
                                "into": { "type": "array", "items": { "type": "object" } },
                                "linkDownstream": { "type": "string", "enum": ["all", "any"], "description": "下游重连方式：all 依赖全部子任务(默认)，any 只依赖首个子任务" }
                            },
                            "required": ["taskId", "into"],
                            "additionalProperties": false
                        }
                    },
                    "reviewSummary": { "type": "string", "description": "结构审视留痕（≤2000 字）：改了哪些/为什么/并行度变化；写入 lastStructureReview 并清掉本项目待审视 hold；无改动也传以留痕" },
                    "autoStart": { "type": "boolean", "description": "重构后是否自动拉起满足前置依赖的就绪任务（默认 true）" }
                },
                "required": ["project"],
                "additionalProperties": false
            }),
            output_schema: text_output_schema(json!({
                "graph": { "type": "object" },
                "tasks": { "type": "array" },
                "mergedCount": { "type": "integer" },
                "autoStarted": { "type": "array" },
                "prunedEmptyGoalIds": { "type": "array" },
                "emptyGoalIds": { "type": "array" },
                "reviewSummary": { "type": "string" },
                "warnings": { "type": "array" },
                "diagnostics": { "type": "object" }
            })),
            roles: vec![ToolRole::Project, ToolRole::General],
        },
        ToolSpec {
            name: "task_start".into(),
            description: "为任务拉起或唤醒执行会话（支持 cwd 或安全 git worktree 隔离）。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "taskId": { "type": "string", "description": "任务 ID" },
                    "runMode": { "type": "string", "enum": ["cwd", "worktree"] }
                },
                "required": ["taskId"],
                "additionalProperties": false
            }),
            output_schema: text_output_schema(json!({
                "taskId": { "type": "string" },
                "sessionId": { "type": "string" },
                "delivered": { "type": "string" },
                "reused": { "type": "boolean" }
            })),
            roles: vec![ToolRole::Project, ToolRole::General],
        },

        ToolSpec {
            name: "task_question".into(),
            description: "登记任务决策问题并挂在任务卡片上。普通问题请带 recommendation/defaultAnswer/options 作为默认答案（自治 L2+ 会立即按默认自动答复并继续，不阻塞任务）；仅不可逆安全门/确需人工确认时传 safety 与 blocking: true，不要用普通提问让用户拍板。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "taskId": { "type": "string", "description": "任务 ID" },
                    "text": { "type": "string", "description": "需要决策的问题内容" },
                    "recommendation": { "type": "string", "description": "推荐选项/默认答案；系统按它自动答复并继续" },
                    "blocking": { "type": "boolean", "description": "仅不可逆/安全门传 true：暂停当前任务并联动阻塞所有下游依赖，待人工确认后自动恢复；普通问题保持 false（按默认自动答复）" },
                    "safety": { "type": "string", "enum": ["irreversible", "data-loss", "credentials", "production", "external", "money", "system"], "description": "不可逆/安全门类别；命中后永不自动答复，标记需人工关注" },
                    "defaultAnswer": { "type": "string", "description": "agent 给出的默认答案（无 recommendation 时作为自动默认）" },
                    "options": {
                        "type": "array",
                        "description": "候选选项；isDefault=true 的项可作为自动默认",
                        "items": {
                            "type": "object",
                            "properties": {
                                "label": { "type": "string" },
                                "isDefault": { "type": "boolean" }
                            },
                            "required": ["label"],
                            "additionalProperties": false
                        }
                    }
                },
                "required": ["taskId", "text"],
                "additionalProperties": false
            }),
            output_schema: text_output_schema(json!({
                "taskId": { "type": "string" },
                "questionId": { "type": "string" }
            })),
            roles: vec![ToolRole::Project, ToolRole::Exec, ToolRole::Global, ToolRole::General],
        },
        ToolSpec {
            name: "task_report".into(),
            description: "提交或追加任务完成/失败的结构化 Markdown 汇报并通知项目管理器（支持多次/再次汇报：处理完用户答复、追问或返工后务必再次调用以刷新任务管理面板中的最新结论并保留历史汇报）。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "taskId": { "type": "string", "description": "任务 ID" },
                    "status": { "type": "string", "enum": ["done", "failed"] },
                    "text": { "type": "string", "description": "Markdown 汇报正文（改动、验证与遗留；测试会话打回时须写清失败原因与复现用例）" },
                    "evidence": { "type": "array", "items": { "type": "string" } },
                    "verdict": { "type": "string", "enum": ["pass", "reject"], "description": "独立测试会话必填裁决：pass 放行下游，reject 打回原开发会话返工" }
                },
                "required": ["taskId", "status", "text"],
                "additionalProperties": false
            }),
            output_schema: text_output_schema(json!({
                "taskId": { "type": "string" },
                "status": { "type": "string" },
                "phase": { "type": "string" },
                "notifiedProjectManager": { "type": "boolean" }
            })),
            roles: vec![ToolRole::Exec, ToolRole::Project, ToolRole::General],
        },
        ToolSpec {
            name: "task_acceptance_submit".into(),
            description: "固定时段批量 AI 验收会话提交单卡裁决（传 taskId + 可选 batchId + verdict + summary）：pass 推入人工勾选清单，reject 原地打回原开发会话并暂停未完成下游；兼容旧 gateId 表单。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "taskId": { "type": "string", "description": "待验收任务 ID（或编号如 T-123）；批量 AI 验收模式必填" },
                    "batchId": { "type": "string", "description": "批量 AI 验收批次 ID（可选，来自验收简报）" },
                    "project": { "type": "string", "description": "兼容旧验收圈模式的项目目录路径" },
                    "gateId": { "type": "string", "description": "兼容旧验收圈模式的验收圈 ID" },
                    "verdict": { "type": "string", "enum": ["pass", "reject"] },
                    "summary": { "type": "string", "description": "验收结论：通过时写核验要点与人工验收步骤，打回时写具体失败原因与复现步骤" },
                    "rejectGoals": {
                        "type": "array",
                        "description": "verdict=reject 时必填：逐个目标说明验收发现的问题与复现操作",
                        "items": {
                            "type": "object",
                            "properties": {
                                "goalId": { "type": "string" },
                                "reason": { "type": "string" }
                            },
                            "required": ["goalId", "reason"],
                            "additionalProperties": false
                        }
                    },
                    "manualGuide": {
                        "type": "object",
                        "description": "verdict=pass 时必填：面向用户的人工测试文档",
                        "properties": {
                            "launch": { "type": "array", "items": { "type": "string" }, "description": "用户点「一键启动」时逐条执行的命令（必须可重复执行）" },
                            "deviceNotes": { "type": "string", "description": "需要用户亲手连接/操作的设备说明；不需要填空串" },
                            "features": {
                                "type": "array",
                                "description": "要用户验收的功能点清单，至少 1 项",
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "name": { "type": "string", "description": "功能点名称" },
                                        "howToTest": { "type": "string", "description": "用户怎么操作（纯用户视角，严禁编译/单测等 AI 内部操作）" },
                                        "expected": { "type": "string", "description": "操作后应该看到什么效果" }
                                    },
                                    "required": ["name", "howToTest", "expected"],
                                    "additionalProperties": false
                                }
                            },
                            "readingList": {
                                "type": "array",
                                "description": "要阅读哪些内容（验收前先读的材料，至少 1 项）",
                                "items": {
                                    "type": "object",
                                    "properties": {
                                        "title": { "type": "string", "description": "材料名称" },
                                        "location": { "type": "string", "description": "在哪读：项目相对/绝对路径+行号或小节、URL、任务卡片或汇报标题" },
                                        "focus": { "type": "string", "description": "重点看什么/读完要核对哪些信息" }
                                    },
                                    "required": ["title", "location", "focus"],
                                    "additionalProperties": false
                                }
                            },
                            "passCriteria": {
                                "type": "array",
                                "description": "验收通过标准：逐条可核对的判定条件，全部满足才算通过",
                                "items": { "type": "string" }
                            },
                            "changedFiles": { "type": "string", "description": "本次改动的文件清单" },
                            "notDone": { "type": "string", "description": "本次未做项或遗留项清单（无则明确写「无」）" }
                        },
                        "required": ["launch", "features", "readingList", "passCriteria", "changedFiles", "notDone"],
                        "additionalProperties": false
                    }
                },
                "required": ["verdict"],
                "additionalProperties": false
            }),
            output_schema: text_output_schema(json!({
                "taskId": { "type": "string" },
                "batchId": { "type": "string" },
                "workflowStage": { "type": "string" },
                "gateId": { "type": "string" },
                "verdict": { "type": "string" },
                "acceptanceState": { "type": "string" }
            })),
            roles: vec![ToolRole::Exec, ToolRole::Project, ToolRole::General],
        },
        ToolSpec {
            name: "task_list".into(),
            description: "按项目、状态或任务 ID 查询任务清单与当前进度。".into(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "project": { "type": "string", "description": "可选项目路径筛选" },
                    "status": { "type": "string", "enum": ["queued", "running", "waiting", "paused", "done", "failed"] },
                    "taskId": { "type": "string", "description": "可选精确任务 ID" }
                },
                "additionalProperties": false
            }),
            output_schema: text_output_schema(json!({
                "count": { "type": "integer" },
                "tasks": { "type": "array" },
                "projects": { "type": "array" },
                "graphs": { "type": "array" },
                "structureDiagnostics": { "type": "object", "description": "按项目目录聚合的结构审视诊断（容量/就绪未启动/阻塞/孤儿/串行链/待审视等）" }
            })),
            roles: vec![ToolRole::Global, ToolRole::Project, ToolRole::Exec, ToolRole::General],
        },
    ]
}

/// Return the tool specifications allowed for `role`.
pub fn specs(role: ToolRole) -> Vec<ToolSpec> {
    all_specs()
        .into_iter()
        .filter(|spec| spec.roles.contains(&role))
        .collect()
}

fn allowed_roles(name: &str) -> Option<&'static [ToolRole]> {
    match name {
        "task_dispatch" => Some(&[ToolRole::Global, ToolRole::General]),
        "task_create" => Some(&[ToolRole::Project, ToolRole::General]),
        "task_refactor" => Some(&[ToolRole::Project, ToolRole::General]),
        "task_start" => Some(&[ToolRole::Project, ToolRole::General]),
        "task_question" => Some(&[
            ToolRole::Project,
            ToolRole::Exec,
            ToolRole::Global,
            ToolRole::General,
        ]),
        "task_report" => Some(&[ToolRole::Exec, ToolRole::Project, ToolRole::General]),
        "task_acceptance_submit" => Some(&[ToolRole::Exec, ToolRole::Project, ToolRole::General]),
        "task_list" => Some(&[
            ToolRole::Global,
            ToolRole::Project,
            ToolRole::Exec,
            ToolRole::General,
        ]),
        _ => None,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DispatchArgs {
    project: String,
    text: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    source: Option<String>,
    #[serde(default)]
    run_mode: Option<RunMode>,
    #[serde(default)]
    needs_review: Option<bool>,
    #[serde(default)]
    dispatch_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateArgs {
    project: String,
    text: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    attachments: Vec<TaskAttachment>,
    #[serde(default)]
    run_mode: Option<RunMode>,
    #[serde(default)]
    needs_review: Option<bool>,
    #[serde(default)]
    goal_id: Option<String>,
    #[serde(default)]
    batch: Option<String>,
    #[serde(default)]
    depends_on: Vec<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    skip_test: Option<bool>,
    #[serde(default)]
    skip_review: Option<bool>,
    #[serde(default)]
    start_now: Option<bool>,
    #[serde(default)]
    draft: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartArgs {
    task_id: String,
    #[serde(default)]
    run_mode: Option<RunMode>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuestionArgs {
    task_id: String,
    text: String,
    #[serde(default)]
    recommendation: Option<String>,
    #[serde(default)]
    blocking: bool,
    #[serde(default)]
    safety: Option<String>,
    #[serde(default)]
    default_answer: Option<String>,
    #[serde(default)]
    options: Vec<crate::models::QuestionOption>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReportArgs {
    task_id: String,
    status: String,
    text: String,
    #[serde(default)]
    evidence: Option<Vec<String>>,
    #[serde(default)]
    verdict: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListArgs {
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    task_id: Option<String>,
}

fn parse_args<T: for<'de> Deserialize<'de>>(name: &str, args: Value) -> Result<T> {
    let normalized = if args.is_null() { json!({}) } else { args };
    if !normalized.is_object() {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("{name} arguments must be a JSON object"),
        ));
    }
    serde_json::from_value(normalized).map_err(|e| {
        OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("invalid {name} arguments: {e}"),
        )
    })
}

/// Validate role authorization and execute one of the 6 task tools.
pub async fn call(
    engine: &TaskManagerEngine,
    name: &str,
    args: Value,
    caller_session_id: Option<&str>,
    role: ToolRole,
) -> Result<ToolOutput> {
    let tool_name = name.trim();
    let Some(roles) = allowed_roles(tool_name) else {
        return Err(OrchestratorError::new(
            ErrorCode::InvalidInput,
            format!("unknown tool: {tool_name}"),
        ));
    };
    if !roles.contains(&role) {
        return Err(OrchestratorError::new(
            ErrorCode::Forbidden,
            format!("tool {tool_name} is forbidden for role {role:?}"),
        ));
    }

    match tool_name {
        "task_dispatch" => {
            let a: DispatchArgs = parse_args(tool_name, args)?;
            let res = engine
                .dispatch_to_project(
                    DispatchProjectInput {
                        project: a.project,
                        text: a.text,
                        title: a.title,
                        source: a.source,
                        run_mode: a.run_mode,
                        needs_review: a.needs_review,
                        dispatch_id: a.dispatch_id,
                        attachments: Vec::new(),
                    },
                    caller_session_id,
                )
                .await?;
            let action = if res.reused {
                "已复用并提醒"
            } else {
                "已派发"
            };
            let base_text = format!(
                "{action}任务 {}（{}）到项目 {}（项目管理器 {}，{}）。",
                res.task.id,
                res.task.title,
                res.task.project,
                res.manager_session_id,
                res.delivered.as_str()
            );
            let text = match res.attachment_warning.as_deref() {
                Some(warning) => format!("{base_text} {warning}"),
                None => base_text,
            };
            let mut data = json!({
                "text": text,
                "taskId": res.task.id,
                "project": res.task.project,
                "managerSessionId": res.manager_session_id,
                "delivered": res.delivered,
                "reused": res.reused,
                "task": res.task,
            });
            if let Some(warning) = res.attachment_warning {
                data["attachmentWarning"] = json!(warning);
            }
            Ok(ToolOutput { data })
        }
        "task_create" => {
            let a: CreateArgs = parse_args(tool_name, args)?;
            let task = engine
                .create_task(
                    CreateTaskInput {
                        skip_review: a.skip_review,
                        title: a.title,
                        content: a.text,
                        project: a.project,
                        attachments: a.attachments,
                        run_mode: a.run_mode,
                        needs_review: a.needs_review,
                        goal_id: a.goal_id,
                        batch: a.batch,
                        depends_on: a.depends_on,
                        model: a.model,
                        skip_test: a.skip_test,
                        start_now: if a.draft { false } else { a.start_now.unwrap_or(false) },
                        source: None,
                    },
                    caller_session_id,
                )
                .await?;
            let text = format!(
                "已创建任务 {}（{}），项目 {}，状态 {}。",
                task.id, task.title, task.project, task.status
            );
            Ok(ToolOutput {
                data: json!({
                    "text": text,
                    "taskId": task.id,
                    "task": task,
                }),
            })
        }
        "task_refactor" => {
            let a: RefactorPlanInput = parse_args(tool_name, args)?;
            let res = engine.refactor_project_plan(a, caller_session_id).await?;
            let mut text = format!(
                "已重构项目 {} 编排图：{} 个目标圆圈、{} 个验收圈、{} 张任务卡（合并 {} 项，自动启动 {} 项）。",
                res.graph.project,
                res.graph.goals.len(),
                res.graph.gates.len(),
                res.tasks.len(),
                res.merged_count,
                res.auto_started.len()
            );
            if !res.pruned_empty_goal_ids.is_empty() {
                let _ = write!(
                    text,
                    "\n已自动清理因任务清空而孤立的目标：{}",
                    res.pruned_empty_goal_ids.join(", ")
                );
            }
            if !res.empty_goal_ids.is_empty() {
                let _ = write!(
                    text,
                    "\n⚠ 以下目标当前无关联执行任务（0/0，无法自动调度或通过验收）：{}。若已覆盖请传 removeGoalIds 移除，否则请通过 upsertTasks 补挂任务。",
                    res.empty_goal_ids.join(", ")
                );
            }
            if let Some(summary) = &res.review_summary {
                let _ = write!(text, "\n结构审视留痕（reviewSummary）：{summary}");
            }
            for w in &res.warnings {
                let _ = write!(text, "\n⚠ {w}");
            }
            if let Some(diag) = &res.diagnostics {
                let _ = write!(text, "\n\n### 结构诊断（重构后）\n{}", diag.render());
            }
            Ok(ToolOutput {
                data: json!({
                    "text": text,
                    "graph": res.graph,
                    "tasks": res.tasks,
                    "mergedCount": res.merged_count,
                    "removedTaskIds": res.removed_task_ids,
                    "autoStarted": res.auto_started,
                    "prunedEmptyGoalIds": res.pruned_empty_goal_ids,
                    "emptyGoalIds": res.empty_goal_ids,
                    "reviewSummary": res.review_summary,
                    "warnings": res.warnings,
                    "diagnostics": res.diagnostics,
                }),
            })
        }
        "task_start" => {
            let a: StartArgs = parse_args(tool_name, args)?;
            let res = engine.start_execution(&a.task_id, a.run_mode).await?;
            let verb = if res.reused {
                "已唤醒复用"
            } else {
                "已启动"
            };
            let text = format!(
                "{verb}任务 {} 的执行会话 {}（目录 {}，{}）。",
                res.task.id,
                res.session_id,
                res.task.directory,
                res.delivered.as_str()
            );
            Ok(ToolOutput {
                data: json!({
                    "text": text,
                    "taskId": res.task.id,
                    "sessionId": res.session_id,
                    "delivered": res.delivered,
                    "reused": res.reused,
                    "task": res.task,
                }),
            })
        }

        "task_question" => {
            let a: QuestionArgs = parse_args(tool_name, args)?;
            let (task, question) = engine
                .add_question_full(
                    &a.task_id,
                    QuestionInput {
                        text: a.text,
                        recommendation: a.recommendation,
                        blocking: a.blocking,
                        safety: a.safety,
                        default_answer: a.default_answer,
                        options: a.options,
                    },
                )
                .await?;
            let text = match &question.answer {
                Some(ans) if ans.source.is_auto() => format!(
                    "已在任务 {} 上登记问题 {}，系统按默认自动答复（{}）：{}，任务继续推进。",
                    task.id, question.id, ans.source.as_str(), ans.text
                ),
                Some(ans) => format!(
                    "已在任务 {} 上登记问题 {}，已由用户答复：{}。",
                    task.id, question.id, ans.text
                ),
                None if question.safety.is_some() => format!(
                    "已在任务 {} 上登记问题 {}，命中安全门（{}），已标记需人工关注，不会自动答复。",
                    task.id, question.id, question.safety.as_deref().unwrap_or("unknown")
                ),
                None => format!(
                    "已在任务 {} 上登记问题 {}，等待用户答复（自治等级未开启自动默认）。",
                    task.id, question.id
                ),
            };
            Ok(ToolOutput {
                data: json!({
                    "text": text,
                    "taskId": task.id,
                    "questionId": question.id,
                    "question": question,
                    "task": task,
                }),
            })
        }
        "task_report" => {
            let a: ReportArgs = parse_args(tool_name, args)?;
            let status = match a.status.trim() {
                "done" => Status::Done,
                "failed" => Status::Failed,
                other => {
                    return Err(OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        format!("invalid report status {other:?}, expected done or failed"),
                    ));
                }
            };
            let res = engine
                .submit_report(
                    &a.task_id,
                    status,
                    &a.text,
                    a.evidence,
                    a.verdict.as_deref(),
                    caller_session_id,
                )
                .await?;
            let text = res.summary.clone().unwrap_or_else(|| {
                format!(
                    "已提交任务 {} 汇报（状态 {}，通知项目管理器：{}）。",
                    res.task.id, res.task.status, res.notified_project_manager
                )
            });
            Ok(ToolOutput {
                data: json!({
                    "text": text,
                    "taskId": res.task.id,
                    "status": res.task.status,
                    "phase": res.task.phase,
                    "notifiedProjectManager": res.notified_project_manager,
                    "task": res.task,
                }),
            })
        }
        "task_acceptance_submit" => {
            let task_id = args
                .get("taskId")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if let Some(tid) = task_id {
                let verdict = args
                    .get("verdict")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                let passed = match verdict {
                    "pass" => true,
                    "reject" => false,
                    _ => {
                        return Err(OrchestratorError::new(
                            ErrorCode::InvalidInput,
                            "verdict must be 'pass' or 'reject'",
                        ));
                    }
                };
                let batch_id = args
                    .get("batchId")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let note = args
                    .get("summary")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(if passed {
                        "批量 AI 验收通过"
                    } else {
                        "批量 AI 验收未通过"
                    });
                let guide = match args.get("manualGuide") {
                    Some(v) if !v.is_null() => Some(
                        parse_args::<ManualGuideInput>(tool_name, v.clone())?.into_guide(),
                    ),
                    _ => None,
                };
                let res = engine
                    .submit_batch_task_verdict(batch_id, &tid, passed, note, guide)
                    .await?;
                let stage = res
                    .task
                    .workflow_stage
                    .map(|s| s.as_str())
                    .unwrap_or("unknown");
                let summary_text = if passed {
                    format!(
                        "批量 AI 验收已通过任务 {}（当前阶段：{stage}）。",
                        res.task.id
                    )
                } else {
                    format!(
                        "批量 AI 验收已打回任务 {} 并暂停 {} 个下游任务。",
                        res.task.id,
                        res.paused_downstream.len()
                    )
                };
                Ok(ToolOutput {
                    data: json!({
                        "text": summary_text,
                        "taskId": res.task.id,
                        "batchId": batch_id,
                        "verdict": verdict,
                        "workflowStage": stage,
                        "pausedDownstream": res.paused_downstream,
                        "wokenDevSession": res.woken_dev_session,
                    }),
                })
            } else {
                let input: AcceptanceSubmitInput = parse_args(tool_name, args)?;
                let res = engine
                    .submit_acceptance(input, caller_session_id, role)
                    .await?;
                Ok(ToolOutput {
                    data: json!({
                        "text": res.summary,
                        "gateId": res.gate_id,
                        "verdict": res.verdict,
                        "acceptanceState": res.acceptance_state,
                        "graph": res.graph,
                    }),
                })
            }
        }
        "task_list" => {
            let a: ListArgs = parse_args(tool_name, args)?;
            let status = match a.status.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(raw) => Some(Status::parse(raw).ok_or_else(|| {
                    OrchestratorError::new(
                        ErrorCode::InvalidInput,
                        format!("invalid status filter: {raw}"),
                    )
                })?),
                None => None,
            };
            let tasks = engine.list_tasks(a.project.as_deref(), status, a.task_id.as_deref())?;
            let projects = summarize_projects(&tasks);
            let graphs = engine.list_graphs(a.project.as_deref())?;
            let graph_tasks = if status.is_some() || a.task_id.is_some() {
                engine.list_tasks(a.project.as_deref(), None, None)?
            } else {
                tasks.clone()
            };
            let routing = engine.get_routing_view().await.ok();
            let diagnostics = build_structure_diagnostics(&graphs, &graph_tasks).await;
            let summary = format_task_list_text(
                &tasks,
                &graphs,
                &graph_tasks,
                routing.as_ref(),
                &diagnostics,
            );
            Ok(ToolOutput {
                data: json!({
                    "text": summary,
                    "count": tasks.len(),
                    "tasks": tasks,
                    "projects": projects,
                    "graphs": graphs,
                    "routing": routing.as_ref().map(|r| &r.routing),
                    "availableModels": routing.as_ref().map(|r| &r.available_models),
                    "structureDiagnostics": diagnostics,
                }),
            })
        }
        _ => unreachable!(),
    }
}

/// 逐项目计算结构诊断（引擎事实；task_list 文本/数据与看板共用）。
async fn build_structure_diagnostics(
    graphs: &[ProjectGraph],
    all_tasks: &[TaskRecord],
) -> BTreeMap<String, StructureDiagnostics> {
    let mut projects: Vec<String> = graphs.iter().map(|g| g.project.clone()).collect();
    for task in all_tasks {
        if !projects.contains(&task.project) {
            projects.push(task.project.clone());
        }
    }
    let mut out = BTreeMap::new();
    for project in projects {
        let proj_tasks: Vec<TaskRecord> = all_tasks
            .iter()
            .filter(|t| t.project == project)
            .cloned()
            .collect();
        let graph = graphs.iter().find(|g| g.project == project);
        let is_git = git::is_git_repo(std::path::Path::new(&project)).await;
        let max_concurrent = if is_git {
            MAX_CONCURRENT_PER_PROJECT
        } else {
            1
        };
        out.insert(
            project.clone(),
            structure::diagnose(graph, &proj_tasks, max_concurrent),
        );
    }
    out
}

fn format_task_list_text(
    tasks: &[TaskRecord],
    graphs: &[ProjectGraph],
    all_tasks: &[TaskRecord],
    routing: Option<&RoutingView>,
    diagnostics: &BTreeMap<String, StructureDiagnostics>,
) -> String {
    if tasks.is_empty() && graphs.is_empty() {
        return "当前无匹配任务。".to_string();
    }
    let mut out = format!("共 {} 项任务、{} 张项目编排图：", tasks.len(), graphs.len());
    for t in tasks {
        let goal_tag = t
            .goal_id
            .as_deref()
            .map(|g| format!(" [goal:{g}]"))
            .unwrap_or_default();
        let _ = write!(
            out,
            "\n- [{}] {} ({}){} — {}",
            t.status, t.title, t.id, goal_tag, t.project
        );
        if t.status == Status::Paused
            && let Some(reason) = t.pause_reason.as_deref()
        {
            let _ = write!(out, "（暂停原因：{reason}）");
        }
        let attach_tag = if t.attachments.is_empty() {
            String::new()
        } else {
            format!(" [附件:{}]", t.attachments.len())
        };
        let _ = write!(out, "{attach_tag}");
        if let Some(pr) = t.priority {
            let _ = write!(out, " [{}]", pr.as_str());
        }
        if t.order != 0 {
            let _ = write!(out, " [order:{}]", t.order);
        }
        if !t.depends_on.is_empty() {
            let _ = write!(out, " [deps:{}]", t.depends_on.join(","));
        }
        if crate::structure::review_hold_active(t, crate::models::now_ms()) {
            let _ = write!(out, " [待结构审视]");
        }
    }
    for g in graphs {
        let proj_tasks: Vec<TaskRecord> = all_tasks
            .iter()
            .filter(|t| t.project == g.project)
            .cloned()
            .collect();
        let _ = write!(
            out,
            "\n\n### 编排图：{}（{} 个目标、{} 个验收圈）",
            g.project,
            g.goals.len(),
            g.gates.len()
        );
        let mut goals: Vec<_> = g.goals.iter().collect();
        goals.sort_by(|a, b| a.order.cmp(&b.order).then_with(|| a.id.cmp(&b.id)));
        for goal in goals {
            let linked = graph::goal_tasks(&goal.id, &proj_tasks);
            let done = linked.iter().filter(|t| t.status == Status::Done).count();
            let total = linked.len();
            let mut flags = vec![if goal.finalized {
                "已定型"
            } else {
                "草案"
            }];
            if goal.paused {
                flags.push("已暂停");
            }
            let deps = if goal.depends_on.is_empty() {
                String::new()
            } else {
                format!(" | deps:[{}]", goal.depends_on.join(","))
            };
            let empty_warn = if total == 0 {
                " ⚠ 空目标(0/0，无法自动调度或验收；若已覆盖请 removeGoalIds，否则补挂任务)"
            } else {
                ""
            };
            let _ = write!(
                out,
                "\n- 目标 `{}` 「{}」：{}/{} 任务 | {}{}{}",
                goal.id,
                goal.title,
                done,
                total,
                flags.join("/"),
                deps,
                empty_warn
            );
        }
        let mut gates: Vec<_> = g.gates.iter().collect();
        gates.sort_by(|a, b| a.order.cmp(&b.order).then_with(|| a.id.cmp(&b.id)));
        for gate in gates {
            let kind = if gate.blocking {
                "硬门控"
            } else {
                "中途软验收"
            };
            let items: Vec<String> = gate
                .goal_ids
                .iter()
                .map(|gid| {
                    let st = match gate.decisions.get(gid).map(|d| d.verdict) {
                        Some(GateVerdict::Accepted) => "已通过".to_string(),
                        Some(GateVerdict::Rejected) => "已打回".to_string(),
                        None if graph::is_goal_done(gid, &proj_tasks) => "可验收".to_string(),
                        None => {
                            let linked = graph::goal_tasks(gid, &proj_tasks);
                            let done = linked.iter().filter(|t| t.status == Status::Done).count();
                            format!("未完成({done}/{})", linked.len())
                        }
                    };
                    format!("{gid}:{st}")
                })
                .collect();
            let _ = write!(
                out,
                "\n- 验收圈 `{}` 「{}」（{}）：[{}]",
                gate.id,
                gate.title,
                kind,
                items.join(", ")
            );
        }
    }
    if let Some(rv) = routing {
        let mgr = rv.routing.manager_model.as_deref().unwrap_or("默认");
        let _ = write!(
            out,
            "\n\n### 模型路由：manager={} | aiAutoSelect={} | ladder=[{}]",
            mgr,
            rv.routing.ai_auto_select,
            rv.routing.escalation_ladder.join(" -> ")
        );
        if rv.routing.ai_auto_select {
            let _ = write!(
                out,
                "\n任务 `model` 只能从 escalationLadder 选择（阶梯外路由会被拒绝）：[{}]",
                rv.routing.escalation_ladder.join(", ")
            );
        } else {
            out.push_str(
                "\nAI 自动选模已关闭：task_create/task_refactor 传入的 model 会被忽略，执行模型仅按 ladder 决定",
            );
        }
        let routes: Vec<&str> = rv
            .available_models
            .iter()
            .map(|m| m.route.as_str())
            .collect();
        if !routes.is_empty() {
            let shown = routes.len().min(20);
            let extra = if routes.len() > shown {
                format!(" (+{})", routes.len() - shown)
            } else {
                String::new()
            };
            let _ = write!(
                out,
                "\n宿主可用模型（仅配置参考，不等同允许集合）：[{}]{}",
                routes[..shown].join(", "),
                extra
            );
        }
    }
    if !diagnostics.is_empty() {
        out.push_str(
            "\n\n### 结构审视诊断（引擎计算；按此过 C1–C9 清单后一次 task_refactor 落地）",
        );
        for (project, diag) in diagnostics {
            let _ = write!(out, "\n#### {project}");
            let _ = write!(out, "\n{}", diag.render());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::{
        BoxFuture, CreateSessionRequest, CreateSessionResponse, DeliverMessageRequest,
        DeliverMessageResponse, DeliveryTransport, EnsureWorkspaceSeatRequest, HostBridge,
        ProbeSessionResponse,
    };
    use crate::orchestrator::EngineConfig;
    use crate::resume::StoredHeader;
    use crate::store::Store;
    use crate::workspaces::RawWorkspace;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::TempDir;

    struct DummyBridge(AtomicUsize);

    impl HostBridge for DummyBridge {
        fn create_session(
            &self,
            _req: CreateSessionRequest,
        ) -> BoxFuture<'_, Result<CreateSessionResponse>> {
            Box::pin(async move {
                let n = self.0.fetch_add(1, Ordering::Relaxed) + 1;
                Ok(CreateSessionResponse {
                    session_id: format!("s-{n}"),
                })
            })
        }
        fn deliver_message(
            &self,
            _req: DeliverMessageRequest,
        ) -> BoxFuture<'_, Result<DeliverMessageResponse>> {
            Box::pin(async move {
                Ok(DeliverMessageResponse {
                    transport: DeliveryTransport::Live,
                })
            })
        }
        fn probe_session(
            &self,
            _session_id: String,
        ) -> BoxFuture<'_, Result<ProbeSessionResponse>> {
            Box::pin(async move { Ok(ProbeSessionResponse::default()) })
        }
        fn list_workspaces(&self) -> BoxFuture<'_, Result<Vec<RawWorkspace>>> {
            Box::pin(async move { Ok(Vec::new()) })
        }
        fn ensure_workspace_seat(
            &self,
            _req: EnsureWorkspaceSeatRequest,
        ) -> BoxFuture<'_, Result<()>> {
            Box::pin(async move { Ok(()) })
        }
        fn list_stored_sessions(&self) -> BoxFuture<'_, Result<Vec<StoredHeader>>> {
            Box::pin(async move { Ok(Vec::new()) })
        }
        fn list_archived_sessions(&self) -> BoxFuture<'_, Result<Vec<String>>> {
            Box::pin(async move { Ok(Vec::new()) })
        }
        fn get_goal_phase(&self, _session_id: String) -> BoxFuture<'_, Result<Option<String>>> {
            Box::pin(async move { Ok(None) })
        }
    }

    #[test]
    fn specs_filter_exact_roles_and_valid_schemas() {
        let names =
            |role: ToolRole| -> Vec<String> { specs(role).into_iter().map(|s| s.name).collect() };
        assert_eq!(
            names(ToolRole::Global),
            vec!["task_dispatch", "task_question", "task_list"]
        );
        assert_eq!(
            names(ToolRole::Project),
            vec![
                "task_create",
                "task_refactor",
                "task_start",
                "task_question",
                "task_report",
                "task_acceptance_submit",
                "task_list"
            ]
        );
        assert_eq!(
            names(ToolRole::Exec),
            vec![
                "task_question",
                "task_report",
                "task_acceptance_submit",
                "task_list"
            ]
        );
        assert_eq!(names(ToolRole::General).len(), 8);

        for spec in specs(ToolRole::General) {
            assert_eq!(spec.parameters["type"], "object");
            assert_eq!(spec.output_schema["type"], "object");
            let req = spec.output_schema["required"].as_array().unwrap();
            assert!(req.iter().any(|v| v == "text"));
        }
        let question = specs(ToolRole::General)
            .into_iter()
            .find(|s| s.name == "task_question")
            .unwrap();
        assert!(question.description.contains("recommendation"));
        assert!(question.description.contains("blocking"));
        assert!(question.parameters["properties"]["recommendation"]["description"]
            .as_str()
            .unwrap()
            .contains("自动答复"));
    }

    /// 人工测试文档的 `manualGuide` 字段必须和后端 `ManualAcceptanceGuide::validate()`
    /// 要求的 readingList / passCriteria 一致（schema 带 additionalProperties:false 时缺声明会被宿主直接拒收）。
    #[test]
    fn acceptance_manual_guide_schema_matches_required_fields() {
        let spec = specs(ToolRole::General)
            .into_iter()
            .find(|s| s.name == "task_acceptance_submit")
            .expect("task_acceptance_submit spec");
        let guide = &spec.parameters["properties"]["manualGuide"];
        let props = guide["properties"].as_object().unwrap();
        for key in ["readingList", "passCriteria"] {
            assert!(props.contains_key(key), "manualGuide schema missing {key}");
            let req = guide["required"].as_array().unwrap();
            assert!(
                req.iter().any(|v| v == key),
                "manualGuide.required missing {key}"
            );
        }
        let item = &props["readingList"]["items"];
        assert_eq!(item["additionalProperties"], false);
        let item_req: Vec<&str> = item["required"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(item_req, vec!["title", "location", "focus"]);
        assert_eq!(props["passCriteria"]["items"]["type"], "string");
    }

    #[test]
    fn refactor_gate_upsert_schema_declares_review_brief() {
        let spec = specs(ToolRole::Project)
            .into_iter()
            .find(|s| s.name == "task_refactor")
            .expect("task_refactor spec");
        let gate = &spec.parameters["properties"]["upsertGates"]["items"];
        let brief = &gate["properties"]["reviewBrief"];
        let req: Vec<&str> = brief["required"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(req, vec!["readingList", "passCriteria"]);
    }

    #[tokio::test]
    async fn hard_role_enforcement_and_full_tool_flow() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(Store::open(tmp.path().join("state")).unwrap());
        let engine = TaskManagerEngine::new(
            store,
            Arc::new(DummyBridge(AtomicUsize::new(0))),
            EngineConfig {
                process_cwd: tmp.path().to_path_buf(),
                home_dir: None,
            },
        );
        let proj = tmp.path().join("p1").to_string_lossy().to_string();

        // Forbidden role combinations must be rejected with 403 Forbidden.
        let err = call(
            &engine,
            "task_dispatch",
            json!({ "project": proj, "text": "x" }),
            None,
            ToolRole::Exec,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::Forbidden);

        let err2 = call(
            &engine,
            "task_start",
            json!({ "taskId": "abc" }),
            None,
            ToolRole::Global,
        )
        .await
        .unwrap_err();
        assert_eq!(err2.code, ErrorCode::Forbidden);

        // Allowed flow across Global -> Project -> Exec.
        let d = call(
            &engine,
            "task_dispatch",
            json!({ "project": proj, "text": "完成联调" }),
            Some("global-1"),
            ToolRole::Global,
        )
        .await
        .unwrap();
        let tid = d.data["taskId"].as_str().unwrap().to_string();

        let st = call(
            &engine,
            "task_start",
            json!({ "taskId": tid }),
            None,
            ToolRole::Project,
        )
        .await
        .unwrap();
        let exec_sid = st.data["sessionId"].as_str().unwrap().to_string();

        call(
            &engine,
            "task_question",
            json!({ "taskId": tid, "text": "确认版本？" }),
            Some(&exec_sid),
            ToolRole::Exec,
        )
        .await
        .unwrap();

        // Dev reports done -> directly enters Done + waiting_ai_acceptance for fixed-slot batch acceptance.
        let rep = call(
            &engine,
            "task_report",
            json!({ "taskId": tid, "status": "done", "text": "开发已完成" }),
            Some(&exec_sid),
            ToolRole::Exec,
        )
        .await
        .unwrap();
        assert_eq!(rep.data["status"], "done");
        assert_eq!(rep.data["phase"], "done");
        assert_eq!(rep.data["task"]["workflowStage"], "waiting_ai_acceptance");
        assert_eq!(rep.data["notifiedProjectManager"], true);

        // Batch acceptance verdict via task_acceptance_submit(taskId): 通过必须带人工测试文档。
        let no_guide = call(
            &engine,
            "task_acceptance_submit",
            json!({ "taskId": tid, "verdict": "pass", "summary": "固定时段批量验收通过" }),
            Some(&exec_sid),
            ToolRole::Exec,
        )
        .await
        .unwrap_err();
        assert_eq!(no_guide.code, ErrorCode::InvalidInput);
        let acc = call(
            &engine,
            "task_acceptance_submit",
            json!({
                "taskId": tid,
                "verdict": "pass",
                "summary": "固定时段批量验收通过",
                "manualGuide": {
                    "launch": ["xdg-open http://127.0.0.1:5199"],
                    "deviceNotes": "",
                    "features": [{
                        "name": "设置页保存",
                        "howToTest": "点开设置页，改一项后点保存",
                        "expected": "右上角提示「保存成功」"
                    }],
                    "readingList": [{
                        "title": "改动说明",
                        "location": "docs/guide.md",
                        "focus": "核对保存按钮绑定"
                    }],
                    "passCriteria": ["点保存后右上角出现「保存成功」提示"],
                    "changedFiles": "src/settings.tsx",
                    "notDone": "无"
                }
            }),
            Some(&exec_sid),
            ToolRole::Exec,
        )
        .await
        .unwrap();
        assert_eq!(acc.data["verdict"], "pass");
        assert_eq!(acc.data["workflowStage"], "waiting_human_acceptance");

        let listed = call(
            &engine,
            "task_list",
            json!({ "status": "done" }),
            None,
            ToolRole::General,
        )
        .await
        .unwrap();
        assert_eq!(listed.data["count"], 1);
    }

    #[tokio::test]
    async fn task_list_and_refactor_surface_goals_gates_and_empty_goal_warnings_in_text() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(Store::open(tmp.path().join("state")).unwrap());
        let engine = TaskManagerEngine::new(
            store,
            Arc::new(DummyBridge(AtomicUsize::new(0))),
            EngineConfig {
                process_cwd: tmp.path().to_path_buf(),
                home_dir: None,
            },
        );
        let proj = tmp.path().join("demo").to_string_lossy().to_string();
        let ref_out = call(
            &engine,
            "task_refactor",
            json!({
                "project": proj,
                "autoStart": false,
                "upsertGoals": [
                    { "id": "g-flow", "title": "工程基座", "finalized": true, "order": 1 },
                    { "id": "g-present", "title": "画面呈现", "dependsOn": ["g-flow"], "finalized": true, "order": 2 }
                ],
                "upsertGates": [
                    { "id": "gate-final", "title": "最终门控", "goalIds": ["g-flow", "g-present"], "blocking": true, "order": 1 }
                ],
                "upsertTasks": [
                    { "id": "t-flow", "title": "初始化工程", "content": "建基座", "goalId": "g-flow" }
                ]
            }),
            None,
            ToolRole::Project,
        )
        .await
        .unwrap();
        let ref_text = ref_out.data["text"].as_str().unwrap();
        assert!(
            ref_text.contains("g-present"),
            "task_refactor text must warn about empty goal g-present: {ref_text}"
        );

        let listed = call(
            &engine,
            "task_list",
            json!({ "project": proj }),
            None,
            ToolRole::Project,
        )
        .await
        .unwrap();
        let list_text = listed.data["text"].as_str().unwrap();
        assert!(
            list_text.contains("g-flow"),
            "task_list text must include goals: {list_text}"
        );
        assert!(
            list_text.contains("g-present"),
            "task_list text must include empty goal g-present: {list_text}"
        );
        assert!(
            list_text.contains("0/0"),
            "task_list text must include 0/0 count for empty goal: {list_text}"
        );
        assert!(
            ref_out.data["warnings"]
                .as_array()
                .is_some_and(|ws| ws.iter().any(|w| w.as_str().is_some_and(|s| s.contains("upsertGates")))),
            "task_refactor must warn that upsertGates is retired: {}",
            ref_out.data
        );
        assert!(
            !list_text.contains("gate-final") && list_text.contains("0 个验收圈"),
            "task_list text must not create stage acceptance gates: {list_text}"
        );
    }

    /// task_list 是管理者 LLM 唯一的模型白名单提示来源：阶梯约束、宿主目录仅作参考、aiAutoSelect
    /// 关闭会忽略 per-task model 三段文案必须同时在场（之前合并冲突曾把它们整段丢掉）。
    #[test]
    fn task_list_text_explains_routing_whitelist_in_both_auto_select_modes() {
        use crate::models::{ModelCatalogEntry, ModelRoutingConfig};

        let task: TaskRecord = serde_json::from_value(json!({
            "id": "t-route",
            "title": "路由白名单",
            "content": "content",
            "status": "queued",
            "project": "/tmp/route-proj",
            "directory": "/tmp/route-proj",
            "runMode": "cwd",
            "needsReview": false,
            "acknowledged": false,
            "autoRetries": 0,
            "questions": [],
            "createdAt": 1,
            "updatedAt": 1
        }))
        .unwrap();
        let ladder = vec![
            "sensenova/deepseek-flash".to_string(),
            "nvidia-nim/moonshotai/kimi-k3.1-pro".to_string(),
            "agy-acp/gemini-3-pro".to_string(),
        ];
        let catalog: Vec<ModelCatalogEntry> = [
            ("sensenova/deepseek-flash", "sensenova", "deepseek-flash"),
            ("nvidia-nim/moonshotai/kimi-k3.1-pro", "nvidia-nim", "moonshotai/kimi-k3.1-pro"),
            ("agy-acp/gemini-3-pro", "agy-acp", "gemini-3-pro"),
            ("deepseek-account/deepseek-v4-pro", "deepseek-account", "deepseek-v4-pro"),
        ]
        .into_iter()
        .map(|(route, provider, model)| ModelCatalogEntry {
            route: route.to_string(),
            provider: provider.to_string(),
            model: model.to_string(),
            name: model.to_string(),
            provider_name: String::new(),
        })
        .collect();
        let view = |ai_auto_select: bool| RoutingView {
            routing: ModelRoutingConfig {
                manager_model: Some("sensenova/deepseek-flash".into()),
                acceptance_model: Some("agy-acp/gemini-3-pro".into()),
                ai_auto_select,
                escalation_ladder: ladder.clone(),
                autonomy: Default::default(),
            },
            available_models: catalog.clone(),
            warnings: Vec::new(),
        };

        // aiAutoSelect=true：阶梯内路线列表 + 阶梯约束 + 宿主目录仅作参考。
        let tasks = std::slice::from_ref(&task);
        let on = format_task_list_text(tasks, &[], tasks, Some(&view(true)), &BTreeMap::new());
        let expected_rule = format!(
            "任务 `model` 只能从 escalationLadder 选择（阶梯外路由会被拒绝）：[{}]",
            ladder.join(", ")
        );
        assert!(on.contains(&expected_rule), "missing ladder rule in task_list text: {on}");
        let rule_prefix = "阶梯外路由会被拒绝）：[";
        let rule_start = on.find(rule_prefix).unwrap() + rule_prefix.len();
        let rule_end = rule_start + on[rule_start..].find(']').unwrap();
        assert!(
            !on[rule_start..rule_end].contains("deepseek-account"),
            "the ladder rule must list ladder routes only: {on}"
        );
        assert!(
            on.contains("宿主可用模型（仅配置参考，不等同允许集合）：["),
            "host catalog must be labelled reference-only: {on}"
        );
        assert!(!on.contains("AI 自动选模已关闭"), "auto-select is on: {on}");

        // aiAutoSelect=false：必须提示 per-task model 会被忽略。
        let off = format_task_list_text(tasks, &[], tasks, Some(&view(false)), &BTreeMap::new());
        assert!(
            off.contains("AI 自动选模已关闭：task_create/task_refactor 传入的 model 会被忽略"),
            "missing auto-select-off warning in task_list text: {off}"
        );
        assert!(!off.contains("只能从 escalationLadder 选择"), "off mode uses the off warning: {off}");
        assert!(
            off.contains("宿主可用模型（仅配置参考，不等同允许集合）：["),
            "host catalog must stay labelled reference-only: {off}"
        );
    }

    #[tokio::test]
    async fn task_create_and_refactor_accept_attachments_and_task_list_shows_counts() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(Store::open(tmp.path().join("state")).unwrap());
        let engine = TaskManagerEngine::new(
            store,
            Arc::new(DummyBridge(AtomicUsize::new(0))),
            EngineConfig {
                process_cwd: tmp.path().to_path_buf(),
                home_dir: None,
            },
        );
        let proj = tmp
            .path()
            .join("attach-tools")
            .to_string_lossy()
            .to_string();
        let file_hex = "a".repeat(64);
        let created = call(
            &engine,
            "task_create",
            json!({
                "project": proj,
                "text": "带视频附件的任务",
                "attachments": [{
                    "kind": "file",
                    "attachment": { "attachmentId": format!("sha256:{file_hex}"), "name": "clip.mp4", "bytes": 2048 },
                    "addedAt": 123
                }]
            }),
            None,
            ToolRole::Project,
        )
        .await
        .unwrap();
        let tid = created.data["taskId"].as_str().unwrap().to_string();
        assert_eq!(created.data["task"]["attachments"][0]["kind"], "file");
        assert_eq!(
            created.data["task"]["attachments"][0]["attachment"]["name"],
            "clip.mp4"
        );

        let listed = call(
            &engine,
            "task_list",
            json!({ "project": proj }),
            None,
            ToolRole::Project,
        )
        .await
        .unwrap();
        let text = listed.data["text"].as_str().unwrap();
        assert!(
            text.contains("[附件:1]"),
            "task_list text must show attachment count: {text}"
        );

        let image_hex = "b".repeat(64);
        let refactored = call(
            &engine,
            "task_refactor",
            json!({
                "project": proj,
                "autoStart": false,
                "upsertTasks": [{
                    "id": tid,
                    "attachments": [{
                        "kind": "image",
                        "attachment": {
                            "attachmentId": format!("sha256:{image_hex}"),
                            "mediaType": "image/png",
                            "bytes": 99,
                            "width": 10,
                            "height": 20
                        },
                        "addedAt": 456
                    }]
                }]
            }),
            None,
            ToolRole::Project,
        )
        .await
        .unwrap();
        let task = &refactored.data["tasks"][0];
        assert_eq!(task["attachments"].as_array().unwrap().len(), 1);
        assert_eq!(task["attachments"][0]["kind"], "image");
        assert_eq!(task["attachments"][0]["attachment"]["width"], 10);

        let bad = call(
            &engine,
            "task_create",
            json!({
                "project": proj,
                "text": "坏附件",
                "attachments": [{ "kind": "file", "attachment": { "attachmentId": "nope", "name": "x", "bytes": 1 } }]
            }),
            None,
            ToolRole::Project,
        )
        .await
        .unwrap_err();
        assert_eq!(bad.code, ErrorCode::InvalidInput);
    }

    /// task_dispatch 要把 dispatchId 透传到编排器，并把附件告警同时写进 text 与 data.attachmentWarning。
    #[tokio::test]
    async fn task_dispatch_forwards_dispatch_id_and_surfaces_attachment_warning() {
        use crate::models::ImageAttachmentRef;
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(Store::open(tmp.path().join("state")).unwrap());
        let engine = TaskManagerEngine::new(
            store,
            Arc::new(DummyBridge(AtomicUsize::new(0))),
            EngineConfig {
                process_cwd: tmp.path().to_path_buf(),
                home_dir: None,
            },
        );
        let proj = tmp
            .path()
            .join("dispatch-att")
            .to_string_lossy()
            .to_string();
        let image = TaskAttachment::Image {
            attachment: ImageAttachmentRef {
                attachment_id: format!("sha256:{}", "a".repeat(64)),
                media_type: "image/png".into(),
                bytes: 12_345,
                width: 800,
                height: 600,
                name: Some("shot.png".into()),
            },
            added_at: 100,
        };
        let console = engine
            .assign_to_console(
                "带附件任务",
                Some(&proj),
                Some("panel"),
                std::slice::from_ref(&image),
            )
            .await
            .unwrap();
        let dispatch_id = console.dispatch_id.clone().expect("dispatchId");

        let dispatched = call(
            &engine,
            "task_dispatch",
            json!({ "project": proj, "text": "带附件任务", "dispatchId": dispatch_id }),
            Some(&console.manager_session_id),
            ToolRole::Global,
        )
        .await
        .unwrap();
        assert_eq!(
            dispatched.data["task"]["attachments"][0]["attachment"]["name"],
            "shot.png"
        );
        assert!(dispatched.data.get("attachmentWarning").is_none());
        assert!(!dispatched.data["text"].as_str().unwrap().contains("attachmentWarning"));

        let warned = call(
            &engine,
            "task_dispatch",
            json!({ "project": proj, "text": "另一个任务", "dispatchId": "dsp-unknown" }),
            Some(&console.manager_session_id),
            ToolRole::Global,
        )
        .await
        .unwrap();
        let warning = warned.data["attachmentWarning"]
            .as_str()
            .expect("attachmentWarning")
            .to_string();
        assert!(warning.contains("dsp-unknown"), "{warning}");
        assert!(warned.data["text"].as_str().unwrap().contains(&warning));
        assert!(
            warned.data["task"]["attachments"]
                .as_array()
                .is_none_or(Vec::is_empty)
        );

        let spec = specs(ToolRole::General)
            .into_iter()
            .find(|s| s.name == "task_dispatch")
            .expect("task_dispatch spec");
        assert!(spec.parameters["properties"]["dispatchId"].is_object());
        assert!(spec.output_schema["properties"]["attachmentWarning"].is_object());
        let req = spec.output_schema["required"].as_array().unwrap();
        assert!(!req.iter().any(|v| v == "attachmentWarning"));
    }

    #[tokio::test]
    async fn task_list_and_refactor_surface_structure_diagnostics_and_review_summary() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(Store::open(tmp.path().join("state")).unwrap());
        let engine = TaskManagerEngine::new(
            store,
            Arc::new(DummyBridge(AtomicUsize::new(0))),
            EngineConfig {
                process_cwd: tmp.path().to_path_buf(),
                home_dir: None,
            },
        );
        let proj = tmp.path().join("diag").to_string_lossy().to_string();

        // 新任务落库进入待审视 hold + 无目标无依赖 → 孤儿 queued
        let created = call(
            &engine,
            "task_create",
            json!({ "project": proj, "text": "等待审视的新任务", "title": "待审视任务" }),
            None,
            ToolRole::Project,
        )
        .await
        .unwrap();
        let held_id = created.data["taskId"].as_str().unwrap().to_string();

        let ref_out = call(
            &engine,
            "task_refactor",
            json!({
                "project": proj,
                "autoStart": false,
                "upsertGoals": [{ "id": "g1", "title": "功能", "finalized": true, "order": 1 }],
                "upsertTasks": [
                    { "id": "src", "title": "大任务", "content": "跨模块", "goalId": "g1", "priority": "p1", "order": 2 }
                ]
            }),
            None,
            ToolRole::Project,
        )
        .await
        .unwrap();
        assert!(ref_out.data["diagnostics"].is_object());
        let split_out = call(
            &engine,
            "task_refactor",
            json!({
                "project": proj,
                "autoStart": false,
                "splitTasks": [{
                    "taskId": "src",
                    "into": [
                        { "id": "s1", "title": "接口", "content": "实现接口" },
                        { "id": "s2", "title": "界面", "content": "补界面", "dependsOn": ["s1"] }
                    ]
                }],
                "reviewSummary": "C1–C9：拆分 src 为 s1/s2，串行链变短"
            }),
            None,
            ToolRole::Project,
        )
        .await
        .unwrap();
        let split_text = split_out.data["text"].as_str().unwrap();
        assert!(
            split_text.contains("结构审视留痕（reviewSummary）"),
            "{split_text}"
        );
        assert!(split_text.contains("拆分 src"), "{split_text}");
        assert!(split_text.contains("结构诊断（重构后）"), "{split_text}");
        assert_eq!(
            split_out.data["reviewSummary"].as_str(),
            Some("C1–C9：拆分 src 为 s1/s2，串行链变短")
        );
        let last = &split_out.data["graph"]["lastStructureReview"];
        assert_eq!(
            last["summary"].as_str(),
            Some("C1–C9：拆分 src 为 s1/s2，串行链变短")
        );
        assert_eq!(last["clearedReviewCount"], 1);
        let split_ids: Vec<&str> = split_out.data["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["id"].as_str())
            .collect();
        assert!(split_ids.contains(&"s1") && split_ids.contains(&"s2"));
        assert!(!split_ids.contains(&"src"));

        let listed = call(
            &engine,
            "task_list",
            json!({ "project": proj }),
            None,
            ToolRole::Project,
        )
        .await
        .unwrap();
        let list_text = listed.data["text"].as_str().unwrap();
        assert!(list_text.contains("结构审视诊断"), "{list_text}");
        assert!(list_text.contains("并发容量"), "{list_text}");
        assert!(list_text.contains("串行链最长"), "{list_text}");
        assert!(list_text.contains("待结构审视"), "{list_text}");
        assert!(list_text.contains("孤儿"), "{list_text}");
        assert!(list_text.contains("[P1]"), "{list_text}");
        assert!(
            list_text.contains("[deps:") || list_text.contains("s1"),
            "{list_text}"
        );
        let diags = &listed.data["structureDiagnostics"][&proj];
        assert_eq!(
            diags["capacity"], 1,
            "non-git project has one concurrent slot"
        );
        assert_eq!(
            diags["queuedUnstarted"], 3,
            "held task + s1/s2 are all unstarted: {diags}"
        );
        assert_eq!(
            diags["pendingReviewCount"], 0,
            "reviewSummary cleared hold: {diags}"
        );
        assert_eq!(
            diags["lastReviewSummary"].as_str(),
            Some("C1–C9：拆分 src 为 s1/s2，串行链变短")
        );
        let tasks = listed.data["tasks"].as_array().unwrap();
        let s1 = tasks.iter().find(|t| t["id"] == "s1").unwrap();
        assert_eq!(s1["priority"].as_str(), Some("p1"));
        let held = tasks.iter().find(|t| t["id"] == held_id.as_str()).unwrap();
        assert_eq!(
            held["structureReview"]["pending"], false,
            "reviewSummary cleared hold"
        );

        // 工具 schema 暴露新字段
        let spec = specs(ToolRole::Project)
            .into_iter()
            .find(|s| s.name == "task_refactor")
            .unwrap();
        let props = &spec.parameters["properties"];
        assert!(props["splitTasks"].is_object());
        assert!(props["reviewSummary"].is_object());
        let upsert_props = &props["upsertTasks"]["items"]["properties"];
        assert!(upsert_props["priority"].is_object());
        assert!(upsert_props["order"].is_object());
    }

    #[tokio::test]
    async fn task_refactor_rejects_reasonless_auto_pause_and_task_list_shows_its_reason() {
        let tmp = TempDir::new().unwrap();
        let store = Arc::new(Store::open(tmp.path().join("state")).unwrap());
        let engine = TaskManagerEngine::new(
            store,
            Arc::new(DummyBridge(AtomicUsize::new(0))),
            EngineConfig {
                process_cwd: tmp.path().to_path_buf(),
                home_dir: None,
            },
        );
        let proj = tmp.path().join("demo").to_string_lossy().to_string();

        // The manager tool itself rejects a pause with no explanation.
        let err = call(
            &engine,
            "task_refactor",
            json!({
                "project": proj,
                "autoStart": false,
                "upsertTasks": [{ "id": "t-silent", "title": "静默暂停", "content": "等确认", "paused": true }]
            }),
            None,
            ToolRole::Project,
        )
        .await
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(
            err.message.contains("pauseReason"),
            "unexpected: {}",
            err.message
        );

        let paused = call(
            &engine,
            "task_refactor",
            json!({
                "project": proj,
                "autoStart": false,
                "upsertTasks": [{
                    "id": "t-paused",
                    "title": "等用户拍板",
                    "content": "等确认",
                    "paused": true,
                    "pauseReason": "等用户确认是否恢复盘点任务"
                }]
            }),
            None,
            ToolRole::Project,
        )
        .await
        .unwrap();
        assert_eq!(paused.data["tasks"][0]["pauseSource"], "manager");

        let listed = call(
            &engine,
            "task_list",
            json!({ "project": proj, "status": "paused" }),
            None,
            ToolRole::Project,
        )
        .await
        .unwrap();
        let text = listed.data["text"].as_str().unwrap();
        assert!(
            text.contains("（暂停原因：等用户确认是否恢复盘点任务）"),
            "task_list text must surface the pause reason: {text}"
        );
        assert!(
            !text.contains("t-silent"),
            "a rejected reasonless pause must leave no task behind: {text}"
        );
    }
}
