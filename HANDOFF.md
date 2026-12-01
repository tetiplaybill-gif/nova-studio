# NOVA Guard

## 5.0.3 候选验收（2026-12-01）

**正式发布门槛已收紧：用户要求真实 Windows A→B→A Claude 登录恢复和绑定 IP 验收通过后才推送。用户允许自建 Windows 测试环境。可用现有 GitHub Windows runner 作原生构建/安装/升级/卸载/自动化测试，但空白 runner 没有用户的真实双账号登录，模拟资料不能替代真实验收。正式官网与更新源保持 5.0.2，禁止仅凭 CI 绿灯更新 latest.json。**

本轮另修复新进程确认（只认指定安装路径的新 Claude 主进程，排除其他安装、旧进程、renderer），以及住宅 IP 刷新不能扩大当前 Claude 账号仓绑定白名单。安装器只按完整安装路径结束程序，新增同名无关进程保全、覆盖升级与卸载后资料保留验收。crate / lockfile / CI 版本统一 5.0.3。

候选源码首次提交 `d5fe097` 位于 `nova` remote 的 `codex/nova-guard-v5.0.3`，仅触发 Windows 验收，不是正式发布。首轮 CI： https://github.com/tetiplaybill-gif/nova-studio/actions/runs/46642743660 。后续候选还修复了 Squirrel 主程序选择/数值版本排序，排除只有 Claude Code 时误当桌面启动；新增九页原生窗口渲染/截图脚本，明确标注 demo，不能当成真实 Claude 登录验收。

首轮 Windows 原生构建与安装/覆盖升级/卸载步骤已通过，服务/平台/GUI 测试仍在跑；它是较早候选，不包含最后的并发操作保护与全部页面渲染，不得作为最终 5.0.3 正式包。第二轮旧候选构建 `46643587629` 已取消，避免重复消耗资源。等待首轮缓存完成后再构建最终源码。最新本地修复：切换期间拒绝编辑/删除仓及清理/还原资料（1 个回归通过）；原生 GUI 渲染检查应覆盖 **10 页（含 AI 用量）**，只作 demo 窗口检查。

本机 Squirrel 新版主程序选择 1 通过、包排序相关 4 通过；最终候选还新增真实 5.0.2→5.0.3 升级验收：从已通过 CI 的 5.0.2 artifact 读取安装器并校验 SHA256，实际先安装旧版，再升级新包，检查三份可执行文件版本、服务状态、撤防标志、保留资料与同名无关进程。GitHub token 仅由 runner 环境引用，不写入文件或日志。

Windows 第二轮 `46645570011`（源码 `79e6e47`）原生构建、真实 5.0.2→5.0.3 升级、全量测试和 **10 个原生窗口渲染检查均通过**。这仍不是两个真实 Claude 登录验收。最后再补冷启动等待约 12 秒（旧为约 2 秒）、迟到进程状态更新、恢复阶段禁止自动扩大 IP 白名单，定向 UI 与双仓测试均通过；需要构建包含这三处修复的最终候选。

最后审计还加入两个约束：共享出口变更时，其他 Windows AI 客户端仍运行则拒绝切换（普通浏览器不影响），提交新规则前再次核验；已登记的两个 Claude 仓不能使用重复公网 IP，恢复中也不允许切往其他目标。这些定向回归和双仓往返测试通过。修正 Windows 测试扫描不会把当前 Mac 的 Unix 进程当作 Windows .exe 进程。本地界面截图检查发现截图测量可能被 DPI 虚拟化裁剪，已更新测试脚本的 DPI 上下文/最大化测量与标准输出留存，待最终云端跑完。

Windows 冷启动候选 `399ce9b` 的运行 `46647768094` 也全部通过。最终仍需包含后续共享出口、重复绑定与原子不覆盖移动保护的候选包。`rename_profile_entry_no_replace` 在 Windows 使用不含 REPLACE_EXISTING / COPY_ALLOWED 的 MoveFileExW，避免检查目标不存在后被其他进程抢先创建时覆盖账号文件；6 项资料恢复测试通过。

本机 GUI 111 通过/3 忽略；新进程确认回归 1 通过。全工作区回归仍有 11 个 Windows 平台专用用例在 Mac 失败（与已记录基线相符），必须在原生 Windows CI 检验。尚未发布 5.0.3。后续源代码推送只用于独立候选分支构建，不代表客户正式推送。


## 最新接续（2026-12-01，Codex，Windows 账号仓审计修复）

用户已明确故障平台为 **Windows**。旧的 Mac 安装观察不能说明 Windows 是否正常。本轮基于反重力的 `fa30b0d` / `8dd7cd6`，保留其正式资料目录交换路线。以下是未提交源码修复，**尚未打 Windows 安装包、未安装到用户 Windows、未发布或做真实双账号验收**。网站和本机真实 Claude 登录资料未改动；没有安装依赖、切换 VPN 或收费调用。

### 已修复

- `cg-platform/src/vault_win.rs`：替换逐项覆盖/复制后删除的流程，持久化 archive/restore/commit 事务；只作不覆盖的同卷移动，可在中断后重试相同目标，保留锁文件/冲突现场，不允许跳往其他账号。损坏状态、归属不一致、资料目录变化拒绝启动；按可执行程序的 MSIX family 定位，无法唯一确认时不猜。保留旧状态的兼容读取，但修改流程使用严格读取。
- `cg-daemon/src/{engine_runtime,coordinator}.rs`：桌面只允许明确确认的账号切换入口；强制固定公网 IP；末次重新探测后，由 coordinator 先提交保护规则/恢复熔断并确认 gate，再允许 worker 启动，修复旧白名单杀死新进程的顺序问题。错 IP 不启动；确认操作会关闭旧 Claude。进程未发现不能报告 Verified；保留资料已就位/启动待确认，并发布失败回执与快照。
- `cg-protocol/src/accounts.rs`、`cg-gui/src/{usage,claude_desktop}.rs`：额度按实际官方 live profile 归属读取，不再读取旧 user-data-dir；切换前后复核状态；缓存带账号/状态作用域，防止同路径切换后复用另一账号 Cookie 缓存。封存账号须先切入并核验 IP 再读额度。
- `cg-gui/src/views/vaults.rs`：区分切换中、待恢复、启动未确认、已关闭、未登记；优先显示错误，取消无绑定桌面普通启动，首次明确为登记当前账号，恢复只允许原目标。
- 使用说明：`docs/windows-claude-accounts.md`。第三方整机 VPN 仍由用户手动切换。先登记本机正在登录的 A，再关闭 Claude、切 B 的 IP、切入 B 首次登录；不要在 A 中退出登录。

### 验证 / 限制

工具链和环境沿用下方：`CARGO_NET_OFFLINE=true NOVA_SYSTEM_COMPONENT=off TMPDIR=/private/tmp`。
- `cargo test --offline --locked -p cg-protocol --lib`：39 通过；`cargo test --offline --locked -p cg-daemon --lib windows_claude_desktop_two_space`：1 通过，明确验证假启动只能 Partial，不能 Verified。
- `cargo test --offline --locked -p cg-daemon --lib discover_vault_pids_and_liveness`：1 通过；最后 `cargo test --offline --locked -p cg-daemon --lib engine_runtime::tests::`：30 通过（`/private/tmp/nova-dec1-engine-final.log`）。
- `cargo test --offline --locked -p cg-platform --lib desktop_profile`：5 通过（双账号往返、三个中断阶段续接、冲突保全、状态损坏、MSIX family）。
- `cargo test --offline --locked --manifest-path crates/cg-gui/Cargo.toml --features gpui_platform/runtime_shaders --lib`：110 通过 / 3 忽略。
- `cargo test --offline --locked -p cg-daemon --test macos_session`：8 通过（只验证兼容，非 Windows 真机）。
- `cargo test --offline --locked -p cg-platform --lib resolve_claude_desktop_live_dir`：1 通过；未知 exe 存在两套 profile 时现在正确拒绝猜测。
- 全工作区 `cargo test --offline --locked --workspace --no-fail-fast` 已运行一次。旧 Windows 路径/named-pipe 测试在 Mac 有 11 项基线失败；本轮暴露的测试预期已修正并定向复跑。不能宣称全平台全绿。完整日志 `/private/tmp/nova-dec1-workspace.log`。
- 后端工作区与独立 GUI `cargo check --offline --locked ... --target x86_64-pc-windows-gnullvm` 均通过，已有 LLVM MinGW；没有 Windows 原生运行结果。

### 下一步（最小优先）

1. 最后定向结果与格式/`git diff --check` 均通过。核对全部改动归属后生成 Windows 候选包；不能拿旧 5.0.2 包冒充已包含修复。
2. 现有获授权的 GitHub `nova` remote 独立分支可用于 Windows 原生 CI；禁止推 `origin` 上游。需要当前可用认证；本轮未推送、未触发 CI。
3. 用户按使用说明完成 Windows 两账号/两出口验收，尤其 MSIX、文件锁、真进程、额度来源。验证前不要宣称已完成部署或真实账号隔离。


## 最新接续（2026-11-30，Codex，Claude 账号选择与切换）

用户已选择：**在 NOVA Guard 选择账号，由软件自动切换并核验绑定 IP**。这是用户选择后触发的切换，不是额度耗尽后的自动轮换。本轮没有新依赖、第三方软件、真实账号退出、VPN 切换或收费模型调用，网站未修改。源码仍基于 `c3d55dd`，本轮及下方上一轮审计改动都未提交。

### 已安装与实际状态

- 已安装并打开 `/Applications/NOVA Guard.app` 的账号仓页面。候选验收包为 `../../outputs/NOVA-Guard-v5.0.2-claude-switch-final/NOVA Guard.app`；替换前包完整保留为同目录 `before-switch.app`。两个应用内可执行文件与验收包哈希一致，深度签名检查通过。不要使用较早的 `claude-switch` 或 `claude-switch-verified` 包，它们尚无最后的终端延迟启动修复。
- 只重启了 NOVA 的用户进程，root 系统组件未更换。旧用户 helper 忽略了 SIGTERM，核对 PID、UID 和完整执行路径后将其终止再启动新版。正式只读复验：Armed/Monitoring、4 个目标 Pass、系统协议 2、pf 启用、QUIC/DNS/IPv6 原开关保留，`cut=false`、`boot_cut=false`。`Engine/config.json` 升级前后 SHA-256 相同。
- 正式请求一个不存在的账号仓返回 `not_found`，确认新版 IPC 已被实际加载；没有关闭客户客户端。当前账号仓仍为 **0**，代理控制器 `available=false`，因此**不能声称真实双账号登录和出口切换已经验收**。

### 本轮改动

- `cg-protocol/src/{pipe,accounts,local_socket}.rs`：独立 `SwitchClaudeAccount` 请求，默认未确认，要求明确确认、已启用账号、绑定 IP，限定 Claude Desktop/Claude Code。统一沿用旧的每仓数据目录，不迁移或复制真实凭据；更新 CLI 的对应结构初始化。
- `cg-daemon/src/{mac_service,mac_vault,engine_runtime}.rs`：串行化切换。检查安装、保护状态和目标出口后才退出所选类型的 Claude；退出未完成、复检失败、配置变化都拒绝后续启动。Windows 使用最新探测及已登记的进程身份，Mac 用本用户精确路径匹配；切共享节点时拒绝干扰其他 AI 客户端，不清空所有代理连接。没有可控代理时要求用户先连到对应 IP。
- Mac 桌面使用应用自身读取的 `CLAUDE_USER_DATA_DIR` 和原 `--user-data-dir` 隔离目录；Code 使用官方 `CLAUDE_CONFIG_DIR`。首次登录每个新空间仍由用户完成。Code 必须确认该账号的真实 CLI 进程出现，不能只凭 Terminal 已打开返回成功。
- `cg-protocol/src/mac_launch.rs`、`cg-gui/src/mac_guard/terminal.rs`：切换专用一次性启动票据，不含登录信息。过期、取消、重放或被新切换取代均拒绝。终端 wrapper 持文件锁直到 exec（close-on-exec），避免旧命令延迟启动覆盖新账号；核验超时后不能继续执行。普通可重复双击的启动器保留。
- `cg-gui/src/{app,ipc,usage_ui,usage,claude_desktop}.rs`、`views/vaults.rs`：每仓「切换 Claude 账号／切换 Claude Code」按钮，两次点击确认，明确退出该产品所有窗口或任务（含其他仓），提示共享代理影响。仅 Verified 回执后切换额度读取来源；切换中停止旧来源刷新。额度与 Cookie 只读所选仓，缺凭据不回退到默认账号，避免显示另一个账号额度；默认本机额度仍有独立入口。Claude Code 配置目录对应钥匙串项目按安装版规则定位，尚无真实新仓登录验收。
- `cg-platform/src/macos.rs`：等待指定客户端与其助手安全退出，失败即中止；隔离进程验收确认其他执行路径进程继续运行。

### 验证

使用现有工具链，测试必须设置 `NOVA_SYSTEM_COMPONENT=off`，避免碰正式系统过滤；`TMPDIR=/private/tmp` 避开 `/var` 符号链接夹具问题。

```sh
export CARGO_HOME="$PWD/../toolchain/cargo" RUSTUP_HOME="$PWD/../toolchain/rustup"
export PATH="$CARGO_HOME/bin:$PATH" CARGO_NET_OFFLINE=true NOVA_SYSTEM_COMPONENT=off TMPDIR=/private/tmp
cargo test --offline --locked -p cg-protocol --lib
cargo test --offline --locked -p cg-protocol --lib mac_launch::
cargo test --offline --locked -p cg-daemon --lib mac_service::
cargo test --offline --locked -p cg-daemon --test macos_session
cargo test --offline --locked -p cg-platform --lib claude_switch_stop_scope
cargo test --offline --locked --manifest-path crates/cg-gui/Cargo.toml --features gpui_platform/runtime_shaders --lib
cargo test --offline --locked --manifest-path crates/cg-gui/Cargo.toml --features gpui_platform/runtime_shaders --test macos_managed_terminal
```

- 协议全量在加入启动票据前 34 项通过；新增票据定向 3 项通过。守护切换 5 项、Mac IPC 8 项、真实隔离进程 1 项通过。GUI 库 109 项通过/3 忽略；最终受管终端 3 项通过，包括启动取消、重放拒绝、账号路径、exec 后锁释放及不传递启动票据给 CLI。
- 全工作区回归已执行一次：core 116 通过，daemon 70 通过/1 个 Windows OneDrive 路径夹具失败，CLI 2 通过/1 个 Windows named-pipe 失败，Mac 会话 8 通过，platform 113 通过/9 个 Windows 路径/发现夹具失败，protocol 34 通过；两项忽略。这 11 个 Windows 特有失败与先前 Mac 审计基线一致，不是全平台全绿。
- 后端工作区及独立 GUI 的 `cargo check --offline --locked ... --target x86_64-pc-windows-gnullvm` 均通过，使用已有 LLVM/MinGW 工具链。尚无这轮 Windows 真机验收。
- 已安装的官方 Claude Code 在隔离空 `CLAUDE_CONFIG_DIR` 下 `auth status --json` 返回未登录，确认不会继承默认账号；仅记录登录布尔值，无凭据输出。未做收费对话。
- 最终 `scripts/package-macos-preview.sh --native ../../outputs/NOVA-Guard-v5.0.2-claude-switch-final`、`codesign --verify --strict --deep`、`git diff --check` 通过。打包 demo 实点确认提示和拒绝路径，正式包账号仓页面可见。脱敏测试日志在 `/private/tmp/nova-switch-*.log`，截图仅本机保留，不入 Git。

### 下一步

1. 用户建立两个账号仓并填写各自绑定 IP，在各自空间分别完成一次官方 Claude / Claude Code 登录；不能代填或复制密码、Cookie。每仓首次登录和跨仓实际切换仍待验收。
2. 当前 365VPN 没有已检测到的可控节点 API，IP 不匹配会拒绝切换。需要先由用户连接目标出口；只有明确配置了独立端口或已有兼容节点控制接口，才验收自动对齐，不安装额外代理。
3. 验证两账号切换、错误 IP 拒绝、未退出任务拒绝、当前账号额度来源；这些会影响正在运行的 Claude，须由用户在应用确认后执行。Windows 继续保留真机验收项。
4. 下面上一轮的系统过滤、真实断网/恢复及 Windows 待验收仍有效。未提交或对外发版。

## 上一轮接续（2026-11-30，Codex，额度及系统组件审计）

当前源码基线为 `c3d55dd`（v5.0.2），本轮修改未提交。用户要求核对 Claude 写的新版、账号切换与 Claude/Antigravity 额度。没有增加依赖、安装第三方软件、调用收费模型、切换真实代理或修改账号仓配置；网站和 Windows 发布包未更新。下方较早的版本和验收记录保留作历史，不代表当前状态。

### 本轮结果与实际安装

- 已更新并打开 `/Applications/NOVA Guard.app`，同一验收包在 `../../outputs/NOVA-Guard-v5.0.2-usage-audit/NOVA Guard.app`，替换前应用包保留为该目录的 `before-audit.app`。两包通过 `codesign --verify --strict --deep`。最后一次仅更新界面时，先使用 `KeepMonitoring` 保留后台监测，再重开 GUI。
- 用户在官方流程登录了已安装的 Claude Code。真实只读 OAuth 用量接口成功返回 **2 个额度窗口**及账号/套餐；真实 Antigravity 本地语言服务成功返回 **4 个额度窗口**及账号/套餐。实际应用已显示 Claude、Codex、Antigravity 卡片，滚动可看到完整卡片。没有发模型消息。Claude 桌面 Cookie 能解密，但网页接口仍遇到 HTTP 403/503 HTML 安全验证；未将此误判为失效登录，也没有绕过验证。
- 用户亲自在 macOS 系统弹窗授权更新**原有 NOVA 系统组件**。只读状态确认 protocol **2**、v5.0.2、pf 启用，已安装 root helper 与应用包内 helper 的 SHA-256 一致。原 QUIC/DNS/IPv6 开关仍开启，`cut=false`、`boot_cut=false`；守护 Armed/Monitoring，四个目标 Pass。没有做真实断网或退出客户应用的破坏性验收。
- **账号切换不能声称已实机通过**：现有配置的账号仓数量为 0，当前本地代理没有检测到兼容的节点控制接口。只在 Claude 中换登录账号不会自动换 IP。账号仓启动支持已明确配置的节点切换、复检后放行；仍需真实账号仓、独立出口/端口或兼容控制器配置才能实测两账号切换。

### 代码改动

- `cg-gui/src/antigravity.rs`：支持 Antigravity 2.36 将 CSRF 放入语言服务进程环境的方式。限定当前 UID、内核确认的应用可执行路径，仅访问 loopback，不打印凭据；解析缓冲区用后清零。补全真实额度组，拒绝无额度的空成功，修复 Windows PowerShell 制表符和调试信息脱敏。
- `cg-gui/src/claude_desktop.rs`、`usage.rs`、`usage_ui.rs`：Cookie 缓存随数据库/WAL 变动失效；区分网页验证、登录失效和无有效额度；失败保留的旧结果显示时间，提供官方用量页入口，区分 Code 与桌面来源。刷新忙碌状态包含 Antigravity。新增显式忽略的真实 OAuth 验收，必须设置 `NOVA_USAGE_LIVE_AUDIT=1`，只打印计数和存在性。
- `cg-gui/src/app.rs`：可滚动内容不再被 flex 压缩，实点滚动确认额度卡片能完整展开。最后复查也修正 `usage.rs` 在额度已经耗尽时仍显示「即将耗尽」的提示；`pace_follows_codexbar_rules` 边界回归 1 项通过，release 重编译后已更新同一本机应用。
- `cg-daemon/src/mac_service.rs`、`cg-gui/src/views/vaults.rs`：补齐 Mac 账号仓切节点流程；必须配置 group/node、明确开启自动对齐，切换后重新探测并通过每仓门禁才启动。串行化仓启动，保护仍在使用共享路线的其他仓，不自动清空所有代理连接。恢复失败/未完成时不清除 trip 锁；Mac 自行锁存而核心仍为 Monitoring 时也必须新探测通过才恢复。
- `cg-platform/src/mihomo_win.rs`：Mac 控制器发现改为当前 HOME 下实际 Mac 配置路径，不再只查 Windows 用户目录；按官方目录识别现有客户端，未安装代理软件。`mac_service.rs` 定时刷新控制接口状态。参考 https://www.clashverge.dev/privacy 。
- `cg-daemon/src/mac_system.rs`、`cg-protocol/src/mac_system.rs`：pf 查询或操作失败不再报告成功，不因读取失败覆盖主规则；令牌在成功释放后才清除。组件协议提升为 2，以提示同应用版本内的组件更新。
- `cg-gui/src/views/environment.rs`、`breaker.rs`：纠正 Mac 包过滤被描述成“仅限制 AI、不影响其他软件”的错误。Mac 的 pf 是系统流量规则，DNS/DoT 与全部 DoH 区分，公网全局切断可能影响其他软件。没有改变实际过滤范围。

### 验证和边界

现有工具链环境（不要运行带 `cargo update` 的完整 `Claude-构建.command`）：

```sh
export CARGO_HOME="$PWD/../toolchain/cargo" RUSTUP_HOME="$PWD/../toolchain/rustup"
export PATH="$CARGO_HOME/bin:$PATH" CARGO_NET_OFFLINE=true NOVA_SYSTEM_COMPONENT=off TMPDIR=/private/tmp
cargo test --offline --locked --manifest-path crates/cg-gui/Cargo.toml --features gpui_platform/runtime_shaders --lib
cargo test --offline --locked -p cg-daemon --lib mac_service::
cargo test --offline --locked -p cg-daemon --lib mac_system::
cargo test --offline --locked -p cg-platform --lib mac_controller_discovery_uses_only_the_current_home
cargo test --offline --locked -p cg-protocol --lib mac_system::
cargo test --offline --locked -p cg-daemon --test macos_session
```

- 以上分别 **107 通过/3 忽略、4 通过、3 通过、1 通过、2 通过、7 通过**。GUI 全量还通过 2 项 `macos_managed_terminal`；两个 Windows named-pipe 用例在 Mac 失败，不能说完整跨平台全绿。
- 用户授权后的真实只读检查：同 GUI 测试命令加 `NOVA_USAGE_LIVE_AUDIT=1`，过滤 `real_claude_oauth_usage -- --ignored --nocapture`；Antigravity 过滤 `real_antigravity_usage -- --ignored --nocapture`，各 1 项通过。桌面 Cookie 解密 1 项通过，但网页额度验证失败已保留为外部限制。
- 全工作区 `cargo test --offline --locked --workspace --no-fail-fast` 首次出现 `/var` 符号链接夹具错误；改用 `TMPDIR=/private/tmp` 后守护库 69 通过/1 个 Windows OneDrive 路径断言失败，平台库 111 通过/9 个 Windows 路径断言失败，CLI 集成 2 通过/1 个 Windows named-pipe 失败。没有放宽安全路径检查或跳过失败以宣称全绿。
- Windows 交叉检查（后端工作区及独立 GUI）均通过。使用已有 `../toolchain/llvm-mingw-20260908-ucrt-macos-universal/bin` 设置 `CC_x86_64_pc_windows_gnullvm`、`AR_x86_64_pc_windows_gnullvm`，运行 `cargo check --offline --locked --workspace --target x86_64-pc-windows-gnullvm` 与 GUI `--manifest-path crates/cg-gui/Cargo.toml` 的相同目标检查；不等于 Windows 真机验收。
- Mac release 构建、应用深度签名和 `git diff --check` 通过。脱敏日志在 `/private/tmp/nova-guard-{claude-oauth-audit,live-usage,targeted-final,gui-final-lib,gui-final,platform-physical-tmp,windows-final}.log`。截图含本机账号/IP，只留本地，不加入 Git。

### 下一步

1. 以当前安装包继续验证，不要回到旧输出目录。用户可直接看总览真实额度；默认每 5 分钟刷新，也可手动刷新。用户切换桌面账号时，应注意当前 Claude 额度标注的 Code/桌面来源。
2. 用户配置好两个账号仓及真实可控出口后，验证逐仓启动/停止、切换拒绝/放行、独立代理端口及账号数据隔离。当前没有这样的配置，不要代为创建凭据或切换用户当前 VPN。
3. Windows 原生环境复跑 named-pipe 和路径用例，再决定是否发版。真实断网/恢复与全局 pf 规则必须另做在场验收；本轮不宣称 Mac 已有 Windows 的每应用内核隔离。
4. 本轮没有 commit/push 或网站发布；提交前仅选择本轮源码和本记录，排除输出包、诊断、用户配置与凭据。

## 当前交付

本目录是 ClaudeGuard v5.0.0（`96ce9cce7528d6667f1e7002c8514cc5d2e5559d`）的独立派生版。界面和交互沿用上游原生 Rust GPUI 实现，产品名、托盘图标、安装器、Windows 服务、管道和网络规则使用 NOVA 的标识。发布说明在 `NOVA.md`，版权及许可在 `NOTICE`、`LICENSE` 和 `LICENSES/Apache-2.0.txt`。

用户明确同意将这次源码上传到已有公开仓库的独立分支 `tetiplaybill-gif/nova-studio:codex/nova-guard-v5`。Git remote `origin` 指向 ClaudeGuard 上游，`nova` 指向本次授权的仓库。安装包和验收归档在同级项目的 `outputs/NOVA-Guard-v5.0.0/`。

## Mac 原生版验收（2026-11-28）

当前用户要求 Mac 使用 Windows 的同一份界面。九个页面、主导航、状态栏、HUD、配色和动效使用共享 GPUI 代码。默认连接随包的 `nova-guard-macos` 用户进程和共用的 `RealEngineActor`。入口在 `crates/cg-gui/src/app.rs`，本机通道在 `crates/cg-protocol/src/local_socket.rs` 和 `crates/cg-gui/src/mac_guard/transport.rs`，平台读取和服务在 `crates/cg-platform/src/macos.rs`、`crates/cg-daemon/src/mac_service.rs`。

- 本机正式包已打开，位于 `../../outputs/NOVA-Guard-v5.0.0-macOS/NOVA Guard.app`。原 Mac 预览包及其 ZIP 也已更新。正式与预览使用各自的配置目录。既有 `state.json` 和 `Workspaces` 得以保留。没有向 GitHub 或网站发布这轮改动。
- 实测九个页面分别渲染，实际点击底部「账号仓」切换成功。正式构建只有一个主进程和一个包内辅助进程，控制台连接到当前登录用户。本机 Claude 与 Codex 的目标检测均通过，实际 IP 与独立 NSURLSession 测量一致。隔离配置实测白名单匹配许可、不匹配拒绝、暂停与恢复、审计和健康卡。包内程序与辅助进程均通过 `codesign --verify --strict --deep`。
- `cargo test --offline --locked -p cg-daemon --test macos_session` 通过 4 项，覆盖分段和长帧、旧设置迁移、工作区文件保留、原启动锁及托盘退出后继续监测。Mac 全工作区有 306 项通过、15 项失败、2 项忽略，GUI 有 70 项通过、2 项因缺少 Windows 服务可执行程序失败。用同一原版提交复跑，失败清单一致。macOS 的临时测试目录请用规范物理路径，如 `/private/tmp`，避免把 `/var` 符号链接当作可写数据根。
- Mac 本地构建采用临时签名，未包含 Apple 授权的 Network Extension。可以执行启动前核验。WFP、WSL、DPAPI 和尚无实现的客户端隔离、清理等系统级操作有平台限制。未验证已有应用的系统级断网，未进行 Windows 真机回归。后续测试从本机包开始。

### 本机复查及修复（2026-11-28，后续记录）

正式包和预览包均已在本机替换，预览 ZIP 已重打。正式应用和辅助进程与验收包的二进制哈希一致，深度签名检查通过。打开正式应用后确认各有一个主进程和辅助进程，主窗口可见。升级前后既有 `Engine/config.json` 内容相同。此轮未提交 Git，也未对外发布。分支为 `codex/nova-guard-v5`，基线为 `8d02631`。不要用旧目录的测试结果代替本轮验收。

- `crates/cg-protocol/src/local_socket.rs`、`crates/cg-daemon/src/mac_service.rs`、`crates/cg-gui/src/views/breaker.rs` 对齐 43 种请求的 Mac 行为。受管启动锁可持久保存；系统级封锁和启动前拒绝分开处理。
- `crates/cg-core/src/targets.rs`、`crates/cg-core/src/engine.rs`、`crates/cg-daemon/src/config_store.rs` 统一首次配置的草稿和正式校验，修复「白名单未填时不能保存普通偏好」。完成向导仍需有效规则。
- `crates/cg-platform/src/macos*.{rs,m,c}`、`crates/cg-daemon/src/feishu.rs`、`crates/cg-platform/src/cleanroom_win.rs`、`crates/cg-daemon/src/diagnostics.rs` 和 GUI 的 `mac_guard`、`views` 接通本用户进程操作、macOS 钥匙串、实际备份/诊断目录、系统通知和 Finder。系统扩展缺失时，托盘和环境页不会把紧急封锁快捷键报告为已注册。
- `crates/cg-platform/src/update_check.rs` 按 Mac 官方源检查 Claude 桌面版。打包版与独立请求均读到 `7.37095.0`。不将该值固化为产品版本。
- 打包检查覆盖九个主页面与六个其他子页。实际鼠标点击核对底部导航、锁定/确认/解除及专用测试工作区的 Finder 窗口。实际网络匹配与不匹配门禁、预设保存、初始检测、暂停/恢复、撤防/重新启用、审计和健康卡均通过。正式站、客户进程、真实飞书收件人未参与测试。
- 最快回归为 `cargo test --offline --locked -p cg-daemon --test macos_session`，7 项通过。单独测试的本机进程用例 2 项和隔离钥匙串用例 1 项通过。全量工作区 `cargo test --offline --locked --workspace --no-fail-fast` 为 315 通过、13 失败、2 忽略。GUI 使用 `cargo test --offline --locked --manifest-path crates/cg-gui/Cargo.toml --features gpui_platform/runtime_shaders --no-fail-fast`，71 通过、2 失败。两组失败均已用原版失败名称对照，没有新增失败名称。Windows 工作区交叉检查 `cargo check --offline --locked --workspace --target x86_64-pc-windows-gnullvm` 通过。没有本轮 Windows 真机结果。
- 九页逐项能力见 `NOVA.md`。本机有效 Apple 签名身份数量为 0。兼容性验收仍待实际网络扩展和 Windows 主机；真实系统通知、飞书送达和外部代理切换需在有相应授权和服务时单独实测。隔离测试记录与原应用备份位于 `/private/tmp/nova-guard-mac-accept.0dVlABvV`，长期交接以本记录和源码测试为准。

### Mac 受管终端、工作区与连接采样（2026-11-28）

- Mac 正式包、预览包与预览 ZIP 已在本机输出目录更新。两份包的 GUI、辅助进程和两个终端启动器与验收版本哈希一致。两包分别通过 `codesign --verify --strict --deep`，ZIP 完整性通过。正式应用可见，新的主进程和辅助进程各一个。读取 Unix 套接字成功，升级前后的原始策略文件 SHA-256 一致。本轮仅本地交付。
- `crates/cg-gui/src/mac_guard/terminal.rs`、`transport.rs`、`views/environment.rs` 和 `scripts/macos-guarded-terminal.command` 新增受管终端。用户显式从应用或复制的命令发起，Codex 与 Claude Code 分别核验目标。安装包实测 Codex 返回自己的版本，启动锁定后拒绝执行；独立服务测试涵盖两种 CLI、服务离线、参数原样传递。后续按用户授权安装并验证了官方稳定版 Claude Code，详见下节。
- `crates/cg-gui/src/mac_guard/native.m`、`system.rs`、`mod.rs`、`views/vaults.rs` 和 `views/notify.rs` 增加 Finder 桌面工作区替身和通知展示状态查询。隔离目录验证重复创建及冲突保留，打包版在 Finder 打开所选目录。正式应用当前通知权限为「尚未申请」；真实横幅和飞书送达尚待外部确认。
- `crates/cg-daemon/src/engine_runtime.rs`、`mac_service.rs` 与环境页区分连接采集失败和零连接。隔离包内实点「重新检测出口」，等候检测时间更新，再点「导出诊断」，在隔离目录取得可解压的 ZIP。15 个主/子页均完成渲染检查，另验证锁定/解除和 Finder 入口。
- 复测命令及结果
  - `cargo test --offline --locked -p cg-daemon --test macos_session`，7 项通过。
  - `cargo test --offline --locked --manifest-path crates/cg-gui/Cargo.toml --features gpui_platform/runtime_shaders --test macos_managed_terminal`，1 项通过。GUI 库测试还通过 `workspace_alias_resolves_on_reuse_and_preserves_collisions`。
  - `cargo test --offline --locked --workspace --no-fail-fast`，315 通过、13 失败、2 忽略。GUI 独立运行 `cargo test --offline --locked --manifest-path crates/cg-gui/Cargo.toml --features gpui_platform/runtime_shaders --no-fail-fast`，73 通过、2 失败。两次失败名称与上轮 Mac 基线分别完全一致。未获得本轮 Windows 真机回归。
  - `cargo check --offline --locked --workspace --target x86_64-pc-windows-gnullvm` 和 `git diff --check` 通过。
- 临时验收日志及替换前本地包为 `/private/tmp/nova-guard-followup.kiDznS88`。长期能力记录在 `NOVA.md`。系统 VPN、已建立连接的拦截需另外实现并签发 Network Extension；当前包缺少扩展。Windows 专用项及尚无 Mac 实现的隔离会话仍见九页能力表。

### Mac 熔断页实际处置及 Claude Code（2026-11-28）

按用户截图复查了「熔断 → 策略与开关」。旧界面显示 WFP、COM 与开机内核拦截，同时 Mac 的受管启动没有执行已保存的强制路径核验。新版显示本机可执行的策略、三个无启动副作用的门禁测试、系统网络设置及进程入口。正式本机包已打开在这个页面。

- `crates/cg-daemon/src/mac_service.rs` 对受管启动和快速门禁重新读取当前系统代理与隧道证据，严格模式对未知路径拒绝。`crates/cg-core/src/engine.rs` 避免在没有包过滤能力的 Mac 上进入操作系统隔离事务。白名单失败仍拒绝启动。
- `crates/cg-protocol/src/config.rs` 的两个 Mac 专用自动退出设置默认关闭。`crates/cg-daemon/src/engine_runtime.rs` 只对选中客户端的连续违规证据进行处置。仅监测、暂停、睡眠恢复宽限和网络超时都不能触发进程退出。依托 macOS 审计令牌验证 UID、可执行路径及进程身份，并保留处置审计。`crates/cg-platform/src/macos.rs` 从内核取得进程路径，解决通过版本软链接启动的 CLI 在进程实况中漏报的问题。
- `crates/cg-gui/src/views/breaker.rs` 和 `crates/cg-gui/src/app.rs` 在共享桌面界面中接入 Mac 后台。隔离窗口实点严格路径开关并验证保存/关闭。自动退出桌面客户端的开关需点两次确认，关闭只点一次。新旧两个 GUI 设置完全独立于 Windows 的默认终止设置。
- 按用户授权，在当前账号的 `~/.local/bin/claude` 安装 Anthropic 稳定版 2.1.326。与官方 arm64 清单校验 SHA-256，通过 Apple 信任链与 Anthropic PBC 开发者团队签名校验。实际受管入口读到 Claude Code 2.1.326 与 Codex 0.171.0-alpha.13.2。Claude Code 锁定拒绝、解除后恢复和出口不符合规则拒绝均实测；未发起模型调用。
- 安装包隔离验收使用单独编译的无网络测试进程。仅监测时，地址违规阻止新启动而原进程继续。启用自动退出后，连续实测地址偏离、登记的 CLI 收到 SIGTERM 并退出，未登记的同名进程仍运行，审计可查。地址恢复后允许启动。实测本机系统代理存在时的严格路径通过。未终止用户真实桌面程序或 CLI 会话。
- 本轮工作区 `cargo test --offline --locked --workspace --no-fail-fast` 316 通过、13 失败、2 忽略。GUI 独立清单全量回归 73 通过、2 失败。两组失败名称分别与基线完全一致。`cargo check --offline --locked --workspace --target x86_64-pc-windows-gnullvm` 通过。`cargo test --offline --locked -p cg-daemon --lib process_policy_requires_an_observed_violation` 和 macOS 服务的 7 项集成测试通过。
- 本机正式包、预览包和 ZIP 已更新。程序、辅助进程、两个启动脚本与验收版本逐项一致，深度签名、归档和窗口复验通过。替换前与刚启动后核对了本机策略摘要，一致；未代开自动结束进程。临时结果为 `/private/tmp/nova-guard-followup.kiDznS88/installed-*.log`、`breaker-verified.log`。网络扩展、真实通知横幅、Windows 实机仍未验收。本轮没有向网站或 GitHub 发版。

### Mac 系统过滤签名前候选版本（2026-11-28）

- 核对旧版 3.19.1 原始 Mac 断网函数与 3.22.1 正式 DMG。3.22.1 为 ad-hoc 签名且无系统扩展，旧版保护依靠启动检查或终止进程。
- 新增 `macos/filter/` 原生内容过滤器、签名宿主 XPC 和系统配置入口，及 `crates/cg-gui/src/mac_guard/filter.rs`。过滤器跟踪同一用户的 Claude/Codex 双向流。当前范围为可核验的 HTTP 系统代理和每个客户端一个明确出口 IP。TUN 暂无放行实现。已有普通包及网站未替换。
- 独立 arm64 宿主与扩展编译、隔离 provider 流测试、74 项 GUI 库测试均通过。Mac 守护服务的测试曾在 socket 文件出现但尚不可连接时抢跑，修改夹具后 7 项全过。隔离编译目录 `/private/tmp/nova-system-filter.RBXYQ2bR`。配置、命令及验收矩阵见 `macos/filter/README.md`。
- 下一步：本机显示 0 个有效签名身份、0 个已安装扩展。取得同一 Apple 团队的宿主及过滤器描述文件，签名后实测真实客户端长连接断流、无关流量及恢复重连，分别记录路径事件与仅出口 IP 变化的时延。当前没有操作系统数据面或上线验收结论。

## Mac 功能补全（Claude，2026-11-28）

目标：Mac 版与 Windows 功能对齐，不使用 Apple 开发者账号。未提交 Git、未对外发布。构建与验收脚本 `Claude-构建.command`（产物在 `_claude/build-*/`），`Desktop/untitled folder 2/NOVA Guard 打开新版.command` 退出旧版并打开最新构建。

- **NOVA 系统组件**（`crates/cg-protocol/src/mac_system.rs`、`crates/cg-daemon/src/mac_system.rs`、`crates/cg-gui/src/mac_guard/system_component.rs`）：一次管理员密码安装的 root LaunchDaemon `cc.cdkai.nova.guard.system`，二进制复制到 `/Library/PrivilegedHelperTools`，套接字 `/var/run/cc.cdkai.nova.guard.system.sock` 仅接受安装用户。只做两件事：加载 pf 锚点 `com.apple/250.NovaGuard`（QUIC / DNS·DoT / IPv6 阻断、全局断网、开机断网）与设置系统时区。主规则缺失时仅在 pf 完全空白时加载 `/etc/pf.conf`，不覆盖第三方规则。`NOVA_SYSTEM_COMPONENT=off` 让测试与探针不碰真实组件。本机已安装（时区已同步为 America/Los_Angeles）。
- **用户服务**（`mac_service.rs`）：15 秒调和循环按配置/熔断/封锁计算 pf 计划；Mac 自行判定熔断（尊重「出口 IP 不变时不熔断」，只对确证违规熔断），以 `trip-active` 标记锁存，恢复/重新布防/撤防/解除封锁时清除；熔断期间按 `kill_on_fail` / `kill_cli_on_fail` 退出受管客户端；紧急封锁 = 启动锁 + 退出受管客户端 + （全局断网档）pf 断网；按出口自动同步时区（`geo::iana_tz`）；Antigravity 自动补代理设置。
- **其他接通的功能**：终端保护（`mac_terminal_hook.rs`，`~/.zshrc` 标记块 + `terminal-hook.zsh`，未运行时自动在菜单栏启动守护）；账号仓启动/停止（`mac_vault.rs`，桌面端 `--user-data-dir`，CLI 用 `CLAUDE_CONFIG_DIR`/`CODEX_HOME`，按 `CG_VAULT_ID` 识别运行进程）；10D 深度体检（实测 92/100）；防连坐净室（Mac 路径、钥匙串 V3、ring AES-256-GCM + 登录钥匙串封装 DEK）；Antigravity 代理（`cg-platform/src/macos_antigravity.rs` 写 settings.json `http.proxy` + `proxySupport: override`）；审计日志重启后从 `daemon.log` 恢复；出口轨迹密钥改为 0600 文件；菜单栏（⌘Q/⌘H/⌘W/⌘M/编辑）与 ⌘ 快捷键；关闭 App Nap（修复启动长时间「未连接」）。
- **验证**：`Claude-构建.command` 全部通过（cg-core 116、GUI 74、protocol 29、macos_session 7、平台/守护新增用例）。实机：菜单、系统组件安装、pf 规则生效且出口探测仍合规、时区自动同步、审计恢复、深度体检、净室只读扫描、Antigravity 状态。
- **未实机验证**：全局断网/开机断网（会切断本机网络与远程会话，需在本人在场时测试）、净室实际清理与还原（会登出账号）、账号仓实际启动、终端保护在新终端中的运行。cg-daemon 中 diagnostics/egress/wsl 等 7 个用例因 macOS 临时目录 `/var` 符号链接失败，为原有问题。

## Windows 已有记录

- Windows 首轮发现改名前的用户配置目录比较，以及单实例代理管道重建时的连接竞态。两处在 `8142b62` 修复。加入 Mac 实测后的最终提交为 `8d02631`；[Windows 原生完整验收](https://github.com/tetiplaybill-gif/nova-studio/actions/runs/46122441964) 有 418 项通过、2 项原有的本机软件集成用例忽略。另已验证安装器、实际服务启动、命名管道查询、撤防标志、许可文件和卸载注销。真实 Windows 10/11 机器上的 WFP 拦截、断线恢复与托盘交互仍待验收；安装包当前没有发布者代码签名。

### NOVA Guard Windows 品牌与官网更新（2026-11-28）

- 界面更新卡、通知、组件状态、安装器元数据、用户说明和支持页统一为 NOVA Guard。安装器和桌面图标核对为已有的 NOVA 星标。组件页保留本机识别及版本检查，移除面向用户的仓库地址和外部下载入口。第三方许可集中保留于 `NOTICE` 与许可证目录。
- `crates/cg-platform/src/update_check.rs` 从 `https://cdkai.cc/downloads/nova/latest.json` 核验三段版本，下载入口固定为 `https://cdkai.cc/download`。旧 IPC 字段和值保持兼容。修复了 Windows 托盘构建读到 Mac 专用字段的问题。
- 平台版本测试 9 项、协议测试 1 项、GUI 库 73 项通过，Windows x64 后端工作区与独立 GUI 交叉检查通过；日志在 `/private/tmp/nova-brand-*.log`。官网实测仍发布 3.22.1。本轮未重打 Windows 安装器、未发布。
- 下一步在 Windows 原生构建环境运行 `./make-release.ps1` 与 `scripts/test-windows-package.ps1`，检查安装器界面、文件版本资源、托盘和新版官网更新卡，再做 WFP 真机验收。

### Apple 芯片 Mac 本机用量版（2026-11-28）

- `crates/cg-gui/src/mac_guard/usage.rs` 增加仅本机可选的 Codex 订阅额度读取。总览明确显示数据时间、额度窗口与重置状态。普通打包默认关闭本地额度功能；`scripts/package-macos-preview.sh --native --local-usage` 显式构建本机包。新增依赖数量为零。
- Mac GUI 76 项、守护服务 7 项、受管终端 1 项测试通过。Apple 芯片应用包完成临时签名、ZIP 检查及原生启动检查。正式运行配置对 Codex 和 Claude Code 都返回出口未通过白名单。真实账号额度因此未读取。隔离 RPC 测试覆盖官方协议顺序、额度计算与缺失数据。
- 产物 `../../outputs/NOVA-Guard-v5.0.0-Mac-Local/NOVA-Guard-v5.0.0-Mac-Local-arm64.zip`；已安装的旧包及官网没有替换。官方文档对商业和托管应用使用 App Server 鉴权设有限制，这版只接现有本地登录，在分发前需单独核对支持方式。
- 下一步：真实出口符合用户白名单后，在总览验收实际额度。系统过滤仍须通过签名扩展或经用户同意的已签名防火墙验收。已预下载并校验厂商试用包签名，未安装。macOS 目前仍报告 0 个系统扩展。


### Mac 签名防火墙试用验收（2026-11-28）

- 用户授权在本机安装试用版做两项故障验证。Little Snitch 6.5（7303）官方 DMG 与应用包通过同一厂商 Team ID 的签名验证，Gatekeeper 接受，应用位于 `/Applications/Little Snitch.app`。
- `systemextensionsctl list` 已登记 1 个网络扩展，状态 `activated waiting for user`。macOS 尚未启用数据过滤，设置已打开，需用户亲自在「登录项与扩展 → 网络扩展」允许。试用 CLI 的 profile 子命令存在，执行时要求管理员权限。
- 隔离测试目录 `/private/tmp/nova-mac-filter-acceptance.3ywlJ8Gx`，独立测试进程与回环 TCP 应答端已编译和运行。同一连接完成 10 次往返，基线进程未退出。普通客户端到 NOVA 官网返回 HTTP 200。基线无故障注入；没有更改实际代理、白名单或添加防火墙规则。
- 下一步：系统授权后，先导入仅命中隔离测试进程的禁用规则并逐次验证开关是否截断既有 TCP 流，再分别测代理掉线、仅出口 IP 变化、恢复白名单、非受管软件联网。实际 Claude/Codex 的进程存活与连接须另取证，单次 `lsof` 只证明采样当时存在连接。


### 取消外部防火墙试用并卸载（2026-11-28）

- 用户叫停试用并要求移除本次安装内容，继续使用旧版的守护方式。两项断流验收取消，没有注入实际故障，没有更改 365VPN、系统代理或 NOVA 白名单。
- 使用 Finder 卸载本次安装的试用应用，并只从废纸篓删除该应用。系统级支持目录也已移除。试用 DMG 已弹出并删除，新增的用户配置、缓存及隔离测试文件已删除，用户会话中试用版启动项已注销。
- `systemextensionsctl list` 确认试用扩展已停止，状态为 `terminated waiting to uninstall on reboot`。过滤扩展已无 enabled/active 标志。重启由用户安排，下次正常重启才会清除系统扩展条目。 试用应用文件与安装数据均已移除；最后一次检查仍有一个系统侧残留辅助进程，随重启结束。

### 账户登录门禁与 AI 用量卡片（Claude，2026-11-29）

- **登录门禁**（`crates/cg-gui/src/account.rs`、`account_ui.rs`）：控制台在登录 NOVA 账户且账户有有效住宅 IP 前全屏锁定；后台守护不受影响。登录走浏览器配对（PKCE），应用不接触密码。令牌：Mac 存登录钥匙串（`security -i` 经 stdin 写入，服务名 `cc.cdkai.nova.guard.account`），Windows 用当前用户 DPAPI（`%APPDATA%\NovaGuard\Account\device.bin`）。缓存 `account.json` 允许 72 小时离线宽限，每 15 分钟复核。购买的住宅 IP 自动**加入**每个目标白名单（只加不删，避免误熔断）。更新页顶部有「NOVA 账户」卡片（刷新、续费、退出）。`NOVA_ACCOUNT_URL=http://127.0.0.1:8000` 可指向本地网站测试。
- **网站**（`untitled folder 2`）：迁移 `2026_11_29_000047_create_nova_guard_devices`；`NovaGuardLoginController`；接口 `POST /api/nova-guard/{start,token,logout}`、`GET /api/nova-guard/me`、`/api/platform/nova-guard/{decide,devices,devices/{id}/revoke}`；页面 `/guard/authorize`（`NovaGuardAuthorize.vue`）。每账户 2 台设备；改密码后设备自动失效。`NovaGuardLoginTest` 4 项通过，Ori/PageMeta 回归通过，前端构建通过。**尚未部署**。
- **AI 用量卡片**（`usage.rs`、`usage_ui.rs`）：按 CodexBar（MIT，`NOTICE` 已附许可）的卡片设计、窗口、措辞和价格表用 Rust 重写，Mac/Windows 同一实现，界面无上游品牌。Claude：`/api/oauth/usage`（会话、每周、Sonnet/Opus、额外用量），凭据读 `~/.claude/.credentials.json`，Mac 钥匙串需用户点按钮授权一次。Codex：`wham/usage`（会话、每周、额度），凭据读 `~/.codex/auth.json`。请求**只走守护已核验的代理/TUN**，守护异常时暂停读取。费用由本地 JSONL 日志估算（今日、近 30 天）。每 5 分钟刷新，可切换「剩余/已使用」。
- Mac 编译与账户测试通过；Linux 上 GUI 全部 77 项测试与 clippy 通过；Windows 交叉检查在加入用量卡片前通过（`Claude-构建.command` 第 4 步会再检一次）。同时修复了此前 Mac 改动导致的 Windows 编译错误（`breaker.rs` 的 `local_launch_hold`）。
- 2026-11-29 23:20 构建通过：`_claude/build-20261128-231929/NOVA Guard.app`；GUI 83、协议 29、守护 7+5+6、核心 116 项测试通过，Windows 交叉检查通过。新版**尚未替换**正在运行的旧版：网站登录接口未部署前，新版会锁住控制台。
- 网站部署包 `untitled folder 2/outputs/release/nova-guard-login-b63cbee2.tgz`，用户暂缓部署。部署后再打开新版，实测登录→授权→解锁、白名单自动加入与真实额度卡片；保险库启动、清理执行与 Windows 真机仍待实测。
