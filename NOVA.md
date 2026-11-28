# NOVA Guard 5.0.0

本版直接基于 [ClaudeGuard v5.0.0](https://github.com/daha1216/ClaudeGuard/releases/tag/v5.0.0)，对应提交 `96ce9cce7528d6667f1e7002c8514cc5d2e5559d`。窗口、底部导航、HUD 和主题使用上游的 Rust GPUI 实现。NOVA 提供应用标识、图标、服务和发行包。[开源声明](NOTICE)

## Windows 10/11 x64

使用 Visual Studio C++ 构建工具、Windows SDK、Inno Setup 6 和支持 Rust 2024 的工具链。从仓库根目录运行：

```powershell
./make-release.ps1
```

`installer/` 下包含安装包、便携包及 SHA-256 校验文件。安装版注册 `NovaGuardService`。CLI 和 GUI 均通过 `\\.\pipe\NovaGuardV5` 连接该服务。用户配置、系统规则以及安装器 AppId 使用 NOVA 的独立标识。更新页里的「ClaudeGuard 上游版本」用于阅读上游版本说明。

`scripts/test-windows-package.ps1` 在干净的 Windows 构建机上验收实际安装、服务启动、IPC 和卸载。测试预先写入撤防标志；真实网络切换与 WFP 拦截需要 Windows 测试机验收。

## Apple 芯片 Mac 网络检测与界面预览

```sh
bash scripts/package-macos-preview.sh
open 'target/preview/NOVA Guard 预览.app'
```

双击后「总览」自动显示本机活跃 Wi-Fi 或以太网接口的 IP，并通过 macOS 系统 HTTPS 客户端访问 Cloudflare 的 trace 接口，显示本次请求的公网出口 IP 和地区。无需设置代理端口、密钥或管理员权限。总览每分钟刷新，也可点击「重新检测」或「隐藏地址」。公网请求失败时仍可查看局域网地址。

「打开 Windows 界面演示」会打开单独的演示窗口，供查看上游各页面和主题。演示窗口有「界面演示」标识。Windows 服务、托盘和 WFP 网络防护由 Windows 安装版提供。Mac 包使用本机临时签名。

## 验证

```sh
cargo fmt --all --check
cargo fmt --manifest-path crates/cg-gui/Cargo.toml --check
cargo test --locked -p cg-core -p cg-protocol
cargo test --locked --manifest-path crates/cg-gui/Cargo.toml --lib
```

Windows 工作流另行运行整个工作区测试及 GUI 与实际守护进程的命名管道测试。
