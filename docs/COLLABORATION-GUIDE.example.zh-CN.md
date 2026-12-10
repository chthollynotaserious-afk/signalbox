# 本地多代理协作手册（通用模板）

[English](COLLABORATION-GUIDE.example.md) | **简体中文**

本手册用于规范本地主控（Controller，如 Codex）与外部第一方订阅 CLI（Claude、AGY）之间的协作边界、防额外扣费硬锁、并发上限以及 Git Worktree 验收流程。请复制为 `docs/COLLABORATION-GUIDE.md` 后按自身环境裁剪使用。

---

## 1. 并发上限与派单原则

- **跨进程并发上限（`2 + 1 + 1`）**：调度器强制限制最多同时运行 2 个本地主控写任务交接槽（`codex`）、1 个 `claude` 外部会话、1 个 `agy` 外部会话。
- **最小上下文派单**：每次派单仅向外部节点发送完成任务所需的最小脱敏摘录，不发送凭据、个人隐私或无关业务数据。
- **只读外部、写归本地**：外部 CLI 节点仅用于只读评审、方案分析或生成候选补丁；凡涉及 `require_write: true` 的写任务，一律交由本地主控在独立的 detached Git Worktree 中执行。
- **失败收口**：同一试错路径连续两轮无进展时应停止该路径，保留检查点、最小复现与阻塞原因，避免无限重试消耗配额。

---

## 2. 额度与防额外扣费规则

1. **禁止隐式按量计费**：严禁擅自启用按量 API Key、第三方网关、Claude Extra Usage / 自动充值或 Google 积分回退。
2. **Claude 派单确认**：调用方须先在账户侧确认 Usage credits 与自动充值均已关闭，再通过 `--credits-off-confirmed` 显式传入本次确认；否则驱动在 spawn 任何子进程前直接拒绝执行。
3. **AGY 积分硬锁**：`agy-cli.cjs` 每次调用均生成临时会话配置，强制写入 `useG1Credits: false`、`toolPermission: "strict"`、`allowNonWorkspaceAccess: false`，并先读取 `/usage` 确认剩余订阅配额。
4. **受限环境手动放行窗口**：若受限沙箱环境读取 AGY `/usage` 仅返回孤立的 `Access is denied`，操作者在人工核实订阅余量后，可临时将 `config/routing.json` 中的 `nodes.agy.manual_quota_override_until` 设为带时区的 ISO 时间戳；其余时间请保持 `null`。

---

## 3. 预算模式（`budget_mode`）

- **`normal`（默认）**：按 `config/routing.json` 中各 `intent` 定义的链顺序尝试节点，本地主控（`codex`）作为最终兜底。
- **`conserve_codex`**：当主控剩余额度紧张时切换。此时 `deep_analysis` 与 `code_implement` 会保留主控预算（跳过自动兜底），并将 `agy` 纳入只读备选；若 `require_write: true` 则直接返回 `split_required`，提示先拆分为只读候选补丁再本地核验。

---

## 4. 统一调度入口与二次证据验收

1. **预检与演练**：
   - `--dry-run`：校验配置、输入格式与授权链，不占用实时并发槽，不调用外部 CLI。
   - `--check`：对已授权的外部节点执行只读版本、认证与标志位预检，不提交推理内容。
2. **工作树隔离与越界检查**：
   - `require_write: true` 时，`dispatch.cjs` 会从当前 Git 仓库 `HEAD` 创建独立的 detached worktree（路径由 `SIGNALBOX_WORKTREE_ROOT` 或 `config/local.json` 的 `worktree_root` 指定）。
   - 主控编辑完成后，必须运行 `node src/dispatch.cjs --finish <lease_token>` 释放租约并检查 `outside_scope`；若存在范围外修改，回执返回 `review_required` 与非零退出码。
3. **二次证据验收**：
   - 外部模型返回的文本均视为不可信外部输入，主控须对照本地源码、Git diff 与实际测试结果完成验收后再决定是否集成。

---

## 5. 故障恢复与可选浏览器验收

- **超时清理**：节点超时后，Windows 通过 `taskkill /PID <pid> /T /F` 清理整棵进程树；Unix 通过 `SIGKILL` 终止子进程。仅在确认进程已彻底退出后才释放租约槽位，否则保持隔离（quarantine）等待人工核查 `leases/`。
- **手动清锁**：切勿按时间批量清理锁目录；请先核对 `leases/*.json` 中的 `pid`、`task_id` 与 `started` 字段，确认无存活进程后再手动移除残留文件或空的 `.state-lock` 目录。
- **可选浏览器验收占位**：如需结合本地浏览器进行端到端界面验收，请在 `config/local.json` 中配置独立的 `browser.profile_dir`、`browser.debug_port` 与 `browser.target_url`，并与日常工作浏览器配置彻底隔离。
