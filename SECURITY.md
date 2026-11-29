# 安全政策（SECURITY）

## 私密报告方式

请通过 [NOVA 官网](https://cdkai.cc) 的客服入口联系 NOVA，索取私下提交安全报告的方式。请避免在公开讨论中贴出密码、密钥或完整诊断包。

报告里请尽量包含：

- 受影响的版本（`nova-guard-daemon.exe --version` 或 `nova-guard-cli.exe --version`）；
- 漏洞类型与复现步骤；
- 预期影响（例如：绕过出口校验或安全启动门禁、Named Pipe ACL 提权、`LocalSystem` 守护进程交互问题、WAL 崩溃回滚失效、凭据或诊断包脱敏泄露、更新来源校验绕过）；
- 已知的修复建议（可选）。

## 适用范围

- 本项目是 **Windows 网络出口门禁与隔离守护系统**：
  - 核心守护工作区（`cg-protocol`、`cg-core`、`cg-platform`、`cg-daemon`），以 Windows Service（`NovaGuardService`）与应急命令行（`nova-guard-cli.exe`）运行；
  - 原生桌面客户端（`nova-guard-gui.exe`，`asInvoker` 权限，仅通过受限 Named Pipe `\\.\pipe\NovaGuardV5` 与守护通信）；
  - 重点关注：未达标时绕过安全启动门禁、防火墙隔离/回滚协议（WAL `journal.json`）被破坏、4 维防漏旁路、代理组件完整性校验问题、飞书 DPAPI 凭据或 `.zip` 脱敏诊断包泄露。
- 对**代理软件、Windows 系统组件或被守护 AI 应用**自身漏洞的报告不适用，请联系对应产品的维护方。

## 版本信息

已发布版本见 [NOVA 官方下载页](https://cdkai.cc/download)。
