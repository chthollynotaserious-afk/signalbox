# signalbox

[English](README.md) | **简体中文**

> Local-first CLI router and scheduler that reuses your logged-in subscriptions with fail-closed billing guardrails.

零依赖的本地多代理 CLI 调度器（Zero-dependency Local Multi-Agent CLI Dispatcher）。

信号楼不驾驶列车。它只决定哪一条进路可以开放、哪一段轨道此刻被占用，并在条件不明时保持红灯。signalbox 对本地 CLI 做同样的事：把任务排定到已登录的第一方订阅 CLI（如 Claude Code、Antigravity / AGY CLI、Codex 等主控端），在多个进程之间联锁槽位，让任何可能产生额外扣费的路径保持关闭。

具体而言，它内置**防额外扣费硬锁**、**跨进程并发槽位控制（`2+1+1`）**、**节点熔断冷却**、**Git Worktree 写隔离**以及**主控二次证据验收闭环**。

---

## 核心概念

下列名称是对既有机制的比喻，不引入新的行为。

| 隐喻 | 对应机制 | 实现位置 |
| --- | --- | --- |
| **The Tablet**（路牌） | 跨进程槽位锁：原子目录锁（`.state-lock`）与租约文件（`leases/`）。持有租约者才可进入区间。 | `src/dispatch.cjs` |
| **The Siding**（侧线） | 写任务（`require_write: true`）在独立的 Git detached worktree 中运行，主线不受影响；`--finish` 时比对 `allowed_paths`，越界即标记 `review_required`。 | `src/dispatch.cjs` |
| **Deadman's Handle**（死人手柄） | 防扣费 fail-closed 硬锁：无法确认处于第一方订阅、且未显式确认 credits 关闭时，子进程不会启动。 | `src/drivers/claude-cli.cjs`、`src/drivers/agy-cli.cjs` |
| **Red Aspect**（红灯） | 熔断冷却：节点异常或限流后写入 `node-health.json`，冷却期内显示红灯，请求按链回退。 | `src/dispatch.cjs` |

---

## 核心特性

- **零第三方依赖**：纯 Node.js 原生内置模块实现（`node:fs`、`node:child_process`、`node:util`、`node:crypto`），无需 `npm install`。
- **防额外扣费熔断**：
  - **Claude 驱动（`src/drivers/claude-cli.cjs`）**：强制校验第一方 `claude.ai` Pro 登录态，检查并拦截第三方代理/API Key/Gateway 配置，且未显式传入 `--credits-off-confirmed` 时在子进程启动前直接阻断。
  - **AGY 驱动（`src/drivers/agy-cli.cjs`）**：每次运行生成临时严格会话配置，硬编码 `useG1Credits: false` 与 `toolPermission: "strict"`，禁止回退使用付费积分。
- **跨进程并发控制与熔断**：通过原子目录锁（`.state-lock`）与租约文件（`leases/`）在多进程间强制执行 `codex: 2`、`claude: 1`、`agy: 1` 的并发上限；节点异常或限流时自动写入 `node-health.json` 进入冷却期并按链回退。
- **Git Worktree 写隔离与越界审计**：写任务（`require_write: true`）一律在独立的 detached worktree 中进行，释放租约（`--finish <lease_token>`）时自动比对 `allowed_paths`，发现越界修改立即标记 `review_required`。
- **超时进程树清理**：Windows 下使用 `taskkill /T /F`、Unix 下使用 `SIGKILL` 清理超时子进程树，防止僵尸进程继续占用订阅配额。
- **已知限制**：`subagent_policy` 只是尽力而为的提示词约束，并非运行时强制上限（trace 中记录为 `subagent_guard: "hint:N"`）；自定义 `generic-cli` 节点的计费行为未经验证，其 detached worktree 只是 Git 层面的隔离，不是操作系统级沙箱，详见[自定义节点指南](docs/CUSTOM-NODES.zh-CN.md)；无法读取 Claude 用量面板时额度按“未知”处理并继续执行，除非把 `nodes.claude.unknown_quota` 设为 `block`。编排器限流（`orchestrator_rate_limit`）在示例配置中默认启用，每小时 30 次。

---

## 架构概览

```text
+--------------------+      JSON (stdin)      +-------------------------+
|  Local Controller  | ---------------------> |    src/dispatch.cjs     |
|  (e.g. Codex CLI)  | <--------------------- |  - 校验配置与请求范围   |
+--------------------+     Receipt (stdout)   |  - 跨进程租约锁 (2+1+1)  |
         |                                    |  - 熔断冷却与链式回退    |
         | require_write: true                +------------+------------+
         v                                                 |
+--------------------+                        +------------+------------+
|  Detached Worktree |                        |                         |
|  (--finish 审计)   |                        v                         v
+--------------------+          +----------------------+   +----------------------+
                                | drivers/claude-cli   |   |  drivers/agy-cli     |
                                | - 第一方 Pro 校验     |   | - useG1Credits:false |
                                | - credits-off 硬锁    |   | - /usage 配额预检     |
                                | - 脱敏与只读工具限制   |   | - strict 权限隔离     |
                                +----------------------+   +----------------------+
```

### 目录结构

```text
signalbox/
├── config/
│   ├── local.example.json          # 本机路径与浏览器占位配置模板
│   └── routing.example.json        # 通用路由链、超时与预算模式配置模板
├── docs/
│   ├── COLLABORATION-GUIDE.example.md        # 多代理协作规范与验收手册模板（英文）
│   ├── COLLABORATION-GUIDE.example.zh-CN.md  # 同一模板的简体中文版
│   ├── CUSTOM-NODES.md                       # 自定义 CLI 接入、--json-stdin 与限流指南（英文）
│   ├── CUSTOM-NODES.zh-CN.md                 # 同一指南的简体中文版
│   ├── USER-GUIDE.md                         # 终端使用指南（英文）
│   └── USER-GUIDE.zh-CN.md                   # 同一指南的简体中文版
├── src/
│   ├── dispatch.cjs                # 统一调度入口（并发槽、熔断、worktree 隔离）
│   ├── patch.cjs                   # 补丁交付辅助（提取并预检 unified diff）
│   └── drivers/
│       ├── agy-cli.cjs             # AGY CLI 封装驱动
│       └── claude-cli.cjs          # Claude Code CLI 封装驱动
├── tests/
│   └── dispatch.test.cjs           # 完全离线的契约与隔离单元测试
├── .gitattributes
├── .gitignore
├── LICENSE                         # MIT License
├── package.json                    # 包清单，注册 `sigbox` 命令
├── README.md                       # English
└── README.zh-CN.md                 # 简体中文
```

---

## 快速上手

第一次使用？请先读[使用指南](docs/USER-GUIDE.zh-CN.md)：它讲解请求、回执，以及节点被拒绝时该怎么办。需要接入自定义 CLI 或使用 `--json-stdin` 自动化循环，请看[自定义节点指南](docs/CUSTOM-NODES.zh-CN.md)。

### 1. 环境要求

- **Node.js**：`>= 20.0.0`（支持 `node --test` 与 `node:util` `parseArgs`）
- **Git**：用于写任务的 detached worktree 隔离与 diff 范围审计
- 已在本地完成第一方登录的订阅 CLI（按需启用）：`claude` / `agy`

### 2. 复制配置文件

```bash
cp config/routing.example.json config/routing.json
cp config/local.example.json config/local.json
```

> `config/routing.json` 与 `config/local.json` 已被 `.gitignore` 忽略，不会误提交至仓库。

按需修改 `config/local.json` 中的可执行文件路径或缓存目录，或直接通过环境变量覆盖：

| 环境变量 | 说明 | 默认值 |
| --- | --- | --- |
| `SIGNALBOX_ROUTING_CONFIG` | 路由配置文件路径 | `<repo>/config/routing.json` |
| `SIGNALBOX_LOCAL_CONFIG` | 本机路径配置文件路径 | `<repo>/config/local.json` |
| `SIGNALBOX_STATE_DIR` | 租约、健康状态与追踪日志目录 | `~/.signalbox/state` |
| `SIGNALBOX_WORKTREE_ROOT` | 写任务 detached worktree 根目录 | `~/.signalbox/worktrees` |
| `SIGNALBOX_CLAUDE_BIN` | Claude CLI 可执行文件或命令名 | `claude`（或本机默认安装路径） |
| `SIGNALBOX_CLAUDE_CONFIG_DIR` | Claude 配置目录 | `~/.claude` |
| `SIGNALBOX_CLAUDE_USAGE_HELPER` | 可选的独立 `/usage` 面板解析脚本 | `null` |
| `SIGNALBOX_AGY_BIN` | AGY CLI 可执行文件或命令名 | `agy`（或本机默认安装路径） |
| `SIGNALBOX_AGY_SETTINGS_DIR` | AGY 设置目录 | `~/.gemini` |

### 3. 标准请求与调用示例

请求体通过 UTF-8 `stdin` 传入 `src/dispatch.cjs`：

```json
{
  "task_id": "review-001",
  "intent": "code_review",
  "allowed_paths": ["src/dispatch.cjs"],
  "context_payload": "请审查给定源码片段中的超时与锁释放边界条件。",
  "require_write": false
}
```

#### Bash / macOS / Linux

```bash
# 1. Dry-run（仅校验配置、路由链与输入结构，不调用外部 CLI）
cat <<'EOF' | node src/dispatch.cjs --dry-run --allow-claude --credits-off-confirmed
{"task_id":"review-001","intent":"code_review","allowed_paths":["src/dispatch.cjs"],"context_payload":"审查片段","require_write":false}
EOF

# 2. 预检（--check，验证认证与参数兼容性，不发送推理内容）
cat <<'EOF' | node src/dispatch.cjs --check --allow-claude --allow-agy
{"task_id":"check-001","intent":"code_review","allowed_paths":["src/dispatch.cjs"],"context_payload":"check","require_write":false}
EOF

# 3. 正式派单（须显式授权目标节点与计费关闭确认）
cat <<'EOF' | node src/dispatch.cjs --allow-claude --credits-off-confirmed --allow-agy
{"task_id":"review-001","intent":"code_review","allowed_paths":["src/dispatch.cjs"],"context_payload":"请审查给定源码片段","require_write":false}
EOF
```

#### PowerShell (Windows)

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$request = @{
  task_id = 'review-001'
  intent = 'code_review'
  allowed_paths = @('src/dispatch.cjs')
  context_payload = '请审查给定源码片段中的边界条件。'
  require_write = $false
} | ConvertTo-Json -Compress

$request | node .\src\dispatch.cjs --dry-run --allow-claude --credits-off-confirmed
$request | node .\src\dispatch.cjs --allow-claude --credits-off-confirmed --allow-agy
```

### 4. 标准 JSON 回执示例

**外部节点完成（`completed`）：**

```json
{
  "status": "completed",
  "node_used": "claude",
  "fallback_triggered": false,
  "exit_reason": "completed",
  "output": "...",
  "artifacts": []
}
```

**写任务交接与释放（`handoff_required` -> `--finish`）：**

```json
{
  "status": "handoff_required",
  "node_used": "codex",
  "fallback_triggered": false,
  "exit_reason": "controller_handoff",
  "output": { "lease_token": "550e8400-e29b-41d4-a716-446655440000" },
  "artifacts": [
    {
      "worktree": "/path/to/.signalbox/worktrees/dispatch-.../repo",
      "base": "abc1234...",
      "stat": "",
      "changed": [],
      "untracked": [],
      "outside_scope": []
    }
  ]
}
```

主控在 worktree 完成修改并验收后，执行以下命令释放租约并审计修改范围：

```bash
node src/dispatch.cjs --finish 550e8400-e29b-41d4-a716-446655440000
```

### 5. 运行离线单元测试

```bash
node --test tests/dispatch.test.cjs
```

所有测试均在一次性临时目录中通过 mock 驱动运行，**不会**调用真实外部订阅 CLI，也**不会**消耗任何账号配额。

### 6. 安装 `sigbox` 命令（可选）

在本仓库的克隆目录中执行：

```bash
npm install -g .
sigbox --dry-run --allow-agy < request.json
```

如果希望修改克隆目录后立即生效，改用 `npm link`。`sigbox` 与 `node src/dispatch.cjs` 是同一个程序，参数完全相同。包名为 `signalbox-cli`，因为 `signalbox` 在 npm 上已被占用；该包尚未发布。

全局安装后，示例配置位于包目录内。请用 `SIGNALBOX_ROUTING_CONFIG` 与 `SIGNALBOX_LOCAL_CONFIG` 指向你自己的副本，而不要去改包目录里的文件。
---

## 免责声明与兼容边界（Disclaimer & Compatibility）

使用本项目前，请仔细阅读以下条款与技术边界：

1. **账号与风控免责**：
   - 本项目仅提供本地进程调度、参数校验与工作树隔离封装，**不包含**任何绕过认证、破解配额、伪造身份或突破速率限制的代码。
   - 用户须自行确保所使用的订阅账号来源合法并遵守对应服务商的使用条款；因平台限流、封禁、风控策略调整或配额规则变更导致的任何损失，均由用户自行承担。
2. **CLI 版本兼容性**：
   - 本仓库驱动基于以下已验证的官方 CLI 版本编写：
     - **Claude Code CLI**：`2.1.336`（支持 `2.1.x` 补丁系列）
     - **AGY CLI**：`1.5.27`（支持 `1.5.x` 补丁系列）
     - **Node.js**：`>= 20.0.0`
   - 官方 CLI 升级后若调整命令行参数、`--output-format json` / `stream-json` 结构或 `/usage` 返回格式，驱动的严格版本检查将主动拦截并报错，届时需同步更新 `src/drivers/` 下对应驱动后方可使用。
3. **输出质量不担保**：
   - 本项目仅负责任务路由、上下文隔离与结果回执封装；实际推理准确性、代码生成质量与审查深度完全取决于用户所选用的底层订阅模型、任务拆解粒度及自定义协作规则，本项目不对跨模型组合的输出质量作任何统一担保。
   - 任何外部节点返回的补丁或结论均应视为待验证输入，须由本地主控结合源码与实际测试完成二次证据验收。

---

## License

[MIT](LICENSE)
