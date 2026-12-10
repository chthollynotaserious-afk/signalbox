# 自定义 CLI 节点与控制器集成

[English](CUSTOM-NODES.md) | **简体中文**

`signalbox` 自带经过验证的一方驱动：Claude Code（`src/drivers/claude-cli.cjs`）和 AGY（`src/drivers/agy-cli.cjs`）。对于其他本地订阅制 CLI（例如 IDE 自带的命令行工具），`signalbox` 提供了一个声明式、故障即关闭（fail-closed）的适配器（`src/drivers/generic-cli.cjs`），通过 `config/nodes.custom.json` 配置。

本仓库不会硬编码任何未经验证的第三方命令行参数。`config/nodes.custom.example.json` 中的模板（`workbuddy`、`zcode`）带有显式的 `_UNVERIFIED_` 占位符，在你本地验证并替换之前，会在 `spawn` 之前直接阻止执行。

---

## 1. 三步接入自检

在把真实任务路由到自定义节点之前，请完成以下三项检查：

### 第 1 步：验证单次无头调用与退出码
在一个一次性目录中手动运行目标 CLI，确认：
1. 本地可执行文件的确切名称或路径（替换 `_UNVERIFIED_*_BIN_`）。
2. 单轮非交互模式的参数（替换 `_UNVERIFIED_HEADLESS_FLAG_`）。
3. 该工具是通过命令行参数接收提示词（`prompt_mode: "arg"`，并在 `args_template` 中使用 `{{prompt}}`），还是通过 UTF-8 标准输入并在 EOF 时立即关闭（`prompt_mode: "stdin"`，且不含 `{{prompt}}`）。
4. 退出码是否确定：成功为 `0`，失败为非零。

`src/drivers/generic-cli.cjs` 以 `shell: false` 运行（不做 shell 插值），只要 `command` 或 `args_template` 的任何一项包含 `_UNVERIFIED_`，就拒绝 spawn。

### 第 2 步：配置计费隔离（`billing_guard` 与 `strip_env_keys`）
把模板复制为你本地的、被 gitignore 的文件（或用 `SIGNALBOX_CUSTOM_NODES_CONFIG` 指向你的副本）：

```bash
cp config/nodes.custom.example.json config/nodes.custom.json
```

在每个自定义节点的定义中：
- 保持 `billing_guard` 下的 `"require_confirmed_flag": true`。设为 `false` 或省略，都会在 `spawn` 之前故障即关闭。每次真实运行时，调用方必须在 `--allow-node <name>`（或 `--allow-custom`）之外同时传入 `--credits-off-confirmed`。
- 把所有按量计费的 API 密钥变量都列入 `billing_guard.strip_env_keys`（例如 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`DEEPSEEK_API_KEY`、`GEMINI_API_KEY`、`GOOGLE_API_KEY`）。`generic-cli.cjs` 会在 spawn 之前，以不区分大小写的方式把这些键从子进程环境中移除，避免 CLI 悄悄回退到按量计费的 API。
- 执行工作目录被锁定在 `~/.signalbox/worktrees` 下新建的一个 Git 游离（detached）worktree 中，派发结束后即删除。`generic-cli.cjs` 会校验 `--workdir/.git` 是普通文件（即 Git worktree 指针），并拒绝直接在主仓库根目录中执行。

### 第 3 步：用离线 mock 和预检验证
1. 运行离线测试套件，在不调用任何外部工具的前提下验证驱动契约：
   ```bash
   node --test tests/dispatch.test.cjs
   ```
2. 把验证通过的节点名加入 `config/routing.json` 中某个 intent 链（保留 `codex` 作为最后的兜底），并在发送真实提示词之前先演练：
   ```bash
   cat <<'EOF' | node src/dispatch.cjs --json-stdin --dry-run --allow-node workbuddy --credits-off-confirmed
   {"task_id":"dry-custom-001","intent":"quick_check","allowed_paths":["src/dispatch.cjs"],"context_payload":"check","require_write":false}
   EOF

   cat <<'EOF' | node src/dispatch.cjs --json-stdin --check --allow-node workbuddy
   {"task_id":"chk-custom-001","intent":"quick_check","allowed_paths":["src/dispatch.cjs"],"context_payload":"check","require_write":false}
   EOF
   ```

---

## 2. 控制器管道契约（`--json-stdin`）

外部控制器和自动化循环可以通过 `--json-stdin`，用单行 JSON 管道驱动 `signalbox`：

- **输入（`stdin`）**：一个 UTF-8 JSON 任务对象（`task_id`、`intent`、`allowed_paths`、`context_payload`、`require_write`），最大 1 MiB。
- **输出（`stdout`）**：恰好一行 UTF-8 JSON，内容为 `{ status, node_used, fallback_triggered, exit_reason, output, artifacts }`。
- `--json-stdin` 与 `--finish <lease_token>` 互斥（同时使用会故障即关闭，返回 `invalid_flags`）。

#### Bash / macOS / Linux

```bash
cat <<'EOF' | node src/dispatch.cjs --json-stdin --allow-node workbuddy --credits-off-confirmed
{"task_id":"custom-001","intent":"quick_check","allowed_paths":["src/dispatch.cjs"],"context_payload":"Inspect timeout handling in this snippet.","require_write":false}
EOF
```

#### PowerShell（Windows）

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$request = @{
  task_id = 'custom-001'
  intent = 'quick_check'
  allowed_paths = @('src/dispatch.cjs')
  context_payload = 'Inspect timeout handling in this snippet.'
  require_write = $false
} | ConvertTo-Json -Compress

$request | node .\src\dispatch.cjs --json-stdin --allow-node workbuddy --credits-off-confirmed
```

---

## 3. 编排器限流（`orchestrator_rate_limit`）

当自动化控制器在重试循环中调用 `signalbox` 时，控制器里的一个 bug 就可能很快烧光订阅额度。在 `config/routing.json` 中启用 `orchestrator_rate_limit`，即可在滑动 60 分钟窗口内限制真实派发次数：

```json
"orchestrator_rate_limit": {
  "enabled": true,
  "max_dispatches_per_hour": 30
}
```

- 派发时间戳在 `.state-lock` 保护下，原子地存储在 `~/.signalbox/state/orchestrator-rate.json`。
- 一旦滚动 1 小时内的计数达到 `max_dispatches_per_hour`，`signalbox` 会在启动任何外部进程之前中止，以退出码 `1` 退出，并返回：
  ```json
  {"status":"quota_guard_tripped","node_used":null,"fallback_triggered":false,"exit_reason":"orchestrator_rate_limit_exceeded","output":null,"artifacts":[]}
  ```
- `--dry-run` 和 `--check` 探测不会消耗每小时的派发额度。

---

## 4. 处理混合模型（自动路由）的 IDE

部分桌面 IDE 的 CLI 会在多个底层模型之间自动路由请求，并且会在代码输出前后夹杂对话式文字或中间草稿。

1. **只要支持，就显式固定模型。** 如果 CLI 提供了经过验证的模型或推理强度参数，请在完成第 1 步验证后，把它硬编码进 `args_template`，使额度消耗和输出格式保持可预测。
2. **无法固定模型时，使用 `extract_last_fence: true` 加本地测试关卡。** 启用 `"extract_last_fence": true` 后，`generic-cli.cjs` 会丢弃周围的闲聊和更早的草稿块，只返回最后一个 Markdown 围栏代码块中的内容（若没有围栏，则回退为去除首尾空白的原始输出）。提取结果只能当作未经验证的候选补丁，验收关卡是本地单元测试、`git diff` 和 `--finish` 的范围审计。

---

## 5. 自定义节点 schema 参考

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `driver` | 否 | 必须为 `"generic-cli"`（默认值）。 |
| `command` | 是 | 可执行文件名或路径。不得包含 `_UNVERIFIED_`。 |
| `args_template` | 是 | 参数字符串数组。不得包含 `_UNVERIFIED_`。 |
| `prompt_mode` | 是 | `"arg"`（替换 `args_template` 中的 `{{prompt}}`）或 `"stdin"`（把提示词通过管道写入 `stdin` 并在 EOF 时关闭）。 |
| `slots` | 否 | 顶层跨进程租约上限（`1` 或 `2`，默认 `1`）。 |
| `billing_guard.require_confirmed_flag` | 是 | 必须为 `true`（故障即关闭）。 |
| `billing_guard.strip_env_keys` | 否 | 从子进程 `env` 中以不区分大小写方式移除的环境变量名。 |
| `extract_last_fence` | 否 | 布尔值（默认 `false`）。从 `stdout` 中提取最后一个 Markdown 围栏代码块。 |
