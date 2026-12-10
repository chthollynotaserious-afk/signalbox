# signalbox 使用指南

[English](USER-GUIDE.md) | **简体中文**

signalbox 没有图形界面。你通过 `stdin` 给它一份 JSON 请求，它通过 `stdout` 回一份 JSON 回执。本指南讲怎么在终端里使用它、怎么读懂它的回话，以及它拒绝执行时该怎么办。

背后的设计规则见[协作手册](COLLABORATION-GUIDE.example.zh-CN.md)。

---

## 1. 心智模型

涉及三方：

| 角色 | 职责 |
| --- | --- |
| **你或你的主控** | 发出请求。通常是脚本或 Codex 这类本地主控，也可以手工把 JSON 管道进去。 |
| **signalbox** | 校验请求，从路由链里选节点，占用槽位，运行节点，返回回执。它自己从不修改你的代码。 |
| **节点** | `claude` 与 `agy`（外部、只读），以及 `codex`（你的本地主控，唯一允许写入的一方）。 |

多数现象都可以由两条规则解释：

- **外部节点只读。** `require_write: true` 的请求绝不会发给 `claude` 或 `agy`，而是交还给本地主控，在隔离的 worktree 里处理。若仍想从外部节点拿到代码，请用 `deliver_patch` 要一份可审阅的补丁（第 6b 节）。
- **默认答案是拒绝。** 只要无法确认某次运行已获授权且不会产生额外扣费，signalbox 就跳过该节点，并说明原因。

---

## 2. 五分钟上手

1. **复制配置模板**（只需一次）：

   ```bash
   cp config/routing.example.json config/routing.json
   cp config/local.example.json config/local.json
   ```

2. **演练。** 只校验配置与请求，不调用任何外部程序：

   ```bash
   echo '{"task_id":"hello-001","intent":"quick_check","allowed_paths":[],"context_payload":"ping","require_write":false}' | node src/dispatch.cjs --dry-run --allow-agy
   ```

   正常的回执含有 `"status":"dry_run"` 与 `"exit_reason":"simulated"`。

3. **预检。** 确认 CLI 已安装并已登录，不发送任务内容：

   ```bash
   echo '{"task_id":"hello-002","intent":"quick_check","allowed_paths":[],"context_payload":"ping","require_write":false}' | node src/dispatch.cjs --check --allow-agy
   ```

4. **正式派单。** 先在账户侧确认 credits 与自动充值均已关闭：

   ```bash
   echo '{"task_id":"review-001","intent":"code_review","allowed_paths":["src/dispatch.cjs"],"context_payload":"请审查这段代码的超时处理：...","require_write":false}' | node src/dispatch.cjs --allow-claude --credits-off-confirmed --allow-agy
   ```

PowerShell 下请先把请求拼成字符串再管道传入，写法见 README。请求必须是 UTF-8。

---

## 3. 编写请求

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `task_id` | 字符串 | 你给任务起的标识。须通过格式校验，否则报 `invalid_task_id`。 |
| `intent` | 字符串 | 选用哪条路由链。须在 `config/routing.json` 中存在，否则报 `invalid_intent`。 |
| `context_payload` | 字符串 | 发给节点的文本。不能为空，且不超过 512 KiB。只发能完成任务的最小脱敏摘录。 |
| `require_write` | 布尔 | 任务需要修改文件时为 `true`，此时外部节点会被跳过。 |
| `allowed_paths` | 字符串数组 | 任务允许触及的仓库相对路径，用 `/` 分隔，最多 128 项。`require_write` 为 `true` 时不能为空。`.git` 之类的路径会被拒绝。 |

| `deliver_patch` | 布尔，可选 | 为 `true` 时，要求外部节点以可审阅的补丁作答（见[第 6b 节](#6b-外部节点的补丁交付)）。需要 `allowed_paths` 非空且 `require_write: false`，否则报 `invalid_patch_request`。 |

整个请求不得超过 1 MiB。

### 意图与默认链

| 意图 | 链（按顺序尝试） | 默认超时 |
| --- | --- | --- |
| `code_review` | `claude`、`agy`、`codex` | 240 秒 |
| `quick_check` | `agy`、`codex` | 240 秒 |
| `deep_analysis` | `claude`、`codex` | 360 秒 |
| `code_implement` | `claude`、`agy`、`codex` | 360 秒 |

链、超时与 `cooldown_ms` 都可以在 `config/routing.json` 里修改。

---

## 4. 命令行参数

| 参数 | 作用 |
| --- | --- |
| `--dry-run` | 只校验。不占槽位，不调用外部 CLI。 |
| `--check` | 对已授权节点做只读的版本、登录与参数预检，不发送任务内容。 |
| `--allow-claude` | 本次运行允许使用 `claude` 节点。 |
| `--allow-agy` | 本次运行允许使用 `agy` 节点。 |
| `--credits-off-confirmed` | 你声明 Claude 的 usage credits 与自动充值均已关闭。缺少它时，正式派单会跳过 `claude`。 |
| `--timeout-ms <n>` | 本次运行缩短超时，只能比配置值更短。 |
| `--finish <lease_token>` | 释放写任务的租约并审计范围，见第 6 节。 |

节点按次授权：没有放行的节点会以 `recipient_not_authorized` 被跳过。

---

## 5. 读懂回执

每次运行输出一行 JSON：

```json
{"status":"completed","node_used":"claude","fallback_triggered":false,"exit_reason":"completed","output":"...","artifacts":[]}
```

当回答的不是链上的第一个节点时，`fallback_triggered` 为 `true`。

| `status` | 含义 | 退出码 |
| --- | --- | --- |
| `completed` | 外部节点已作答，文本在 `output` 中。 | 0 |
| `checked` | 预检通过。 | 0 |
| `dry_run` | 演练通过。 | 0 |
| `handoff_required` | 须由本地主控处理。`output.lease_token` 标识租约。 | 0 |
| `released` | 写任务干净收尾。 | 0 |
| `review_required` | 写任务改动了 `allowed_paths` 之外的文件，接受前请检查。 | 1 |
| `split_required` | `conserve_codex` 模式拒绝了写任务，请先拆成只读补丁请求。 | 1 |
| `unavailable` | 链上所有节点都被跳过或失败（`chain_exhausted`）。 | 1 |
| `failed` | 请求或配置无效，或交接失败，详见 `exit_reason`。 | 1 |

外部节点返回的 `output` 一律视为不可信。采用前请对照源码、Git diff 与真实测试。

### 节点被跳过时

每个节点的跳过原因会记录在追踪日志里。常见原因：

| 原因 | 处理办法 |
| --- | --- |
| `recipient_not_authorized` | 加上 `--allow-claude` 或 `--allow-agy`。 |
| `billing_unconfirmed` | 先在账户侧确认 credits 已关闭，再加 `--credits-off-confirmed`。 |
| `local_write_only` | 写任务的正常现象，外部节点从不写入。 |
| `codex_budget_reserved` | `conserve_codex` 模式在保留主控额度。 |
| 登录失效、限流等驱动错误 | 该节点进入冷却（`cooldown_ms`，默认 5 分钟），请求沿链回退。 |

---

## 6. 写任务的完整流程

1. 发送 `"require_write": true` 且 `allowed_paths` 非空的请求。
2. signalbox 从仓库 `HEAD` 创建独立的 detached worktree，返回 `handoff_required`，附带 `lease_token` 和 worktree 路径。
3. 你的主控**只在这个 worktree 里**修改，不要动主工作区，并自行测试。
4. 释放租约并审计范围：

   ```bash
   node src/dispatch.cjs --finish <lease_token>
   ```

   - `released`：所有改动都在 `allowed_paths` 之内。
   - `review_required`：有范围外的改动，`artifacts[0].outside_scope` 会列出。看清楚之前不要合并。
5. 把验收通过的改动，用你平时的 Git 流程自行合入主分支。

请妥善保管令牌：`unknown_lease` 表示没有与之匹配的有效租约。

---

## 6b. 外部节点的补丁交付

外部节点依然只读，但仍然可以把代码交给你。发送一个普通的只读请求，加上 `"deliver_patch": true`，并在 `allowed_paths` 里写明它可以改的文件：

```bash
echo '{"task_id":"fix-001","intent":"code_review","allowed_paths":["src/dispatch.cjs"],"context_payload":"修复 ... 里的差一错误","require_write":false,"deliver_patch":true}' | node src/dispatch.cjs --allow-claude --credits-off-confirmed
```

signalbox 会要求节点只回复一个 unified diff，然后**在一个用完即弃的 detached worktree 里实际应用它**，并对照 `allowed_paths` 核查真正改了什么。主工作区永远不会被应用任何改动。回执的 `artifacts[0]` 带有核查结论：

| 字段 | 含义 |
| --- | --- |
| `type` | 恒为 `"patch"`。 |
| `valid` | 只有补丁能干净应用、至少改了一个文件、且没有越出 `allowed_paths` 时才为 `true`。 |
| `patch` / `sha256` | 提取出的 diff 文本及其哈希。 |
| `files` / `stat` / `outside_scope` | 补丁改了哪些文件、`git diff --stat` 结果，以及落在 `allowed_paths` 之外的路径。 |
| `base` | 核查所依据的 `HEAD` 提交。 |

`valid` 为 `true` 时状态是 `completed`；否则状态是 `patch_rejected`（退出码 1），`exit_reason` 给出原因：`no_patch_found`、`apply_failed`、`outside_scope`、`empty_patch`、`patch_too_large`、`too_many_files`，或不受支持的形态（`unsupported_rename_or_copy`、`unsupported_binary`、`unsupported_file_mode`、`unsupported_path_quoting`）。节点的原始回答仍在 `output` 里。

验证正确性是你的主控的事，不是 signalbox 的：请在候选补丁上重跑测试，再自行应用（例如 `git apply`）。`valid` 只表示“能干净应用且没越界”，不表示“正确”。补丁被拒绝后不会自动让另一个节点重做，由主控决定下一步。涉及重命名、复制，或修改二进制文件、符号链接、子模块的补丁会被直接拒绝；换行被改成 CRLF 的 diff 通常会以 `apply_failed` 失败。

---

## 7. 文件都在哪里

默认在 `~/.signalbox/` 下，也可以通过 `SIGNALBOX_STATE_DIR` 与 `SIGNALBOX_WORKTREE_ROOT` 指定：

| 路径 | 内容 |
| --- | --- |
| `state/leases/` | 每个活动槽位一个文件，含 `pid`、`task_id` 与 `started`。 |
| `state/node-health.json` | 哪些节点在冷却，以及原因。 |
| `state/traces/YYYY-MM-DD.jsonl` | 每次运行一行：意图、逐节点决策、状态、耗时。运行结果不符合预期时，先看这里。 |
| `worktrees/` | 写任务的隔离 worktree。 |

崩溃后若残留租约，先核对 `leases/*.json` 里的 `pid`，确认该进程已不存在，再手动删除文件。切勿按时间批量清锁。

---

## 8. 常见问题

| 现象 | 可能原因与处理 |
| --- | --- |
| `failed`，`invalid_json` | 请求不是合法的 UTF-8 JSON。PowerShell 下请按 README 设置 `$OutputEncoding`。 |
| `failed`，`invalid_intent` | 该意图未在 `config/routing.json` 中定义。 |
| `failed`，`empty_write_scope` | 写任务的 `allowed_paths` 至少要有一项。 |
| 立刻 `unavailable` | 所有节点都被跳过。请看当天追踪日志里的逐节点原因。 |
| 原本可用的节点现在版本校验失败 | 官方 CLI 升级超出了已验证范围，见 README 的兼容边界一节。 |
| `review_required` | 这不是工具出错，而是范围审计在起作用。 |

---

## 9. 安全清单

- 传 `--credits-off-confirmed` 之前，先在账户侧确认 credits 与自动充值已关闭。
- 只发最小的脱敏上下文，绝不把凭据或个人信息放进 `context_payload`。
- 写任务只在隔离 worktree 中进行。
- 采用任何外部回答之前，自己先验证。
- signalbox 不会绕过认证或配额，也无法替你避免违反服务商条款，这部分责任在你。
