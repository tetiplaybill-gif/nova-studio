# NOVA Guard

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
