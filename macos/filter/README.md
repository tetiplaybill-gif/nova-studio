# macOS 持续连接过滤

macOS 13 及以上的本地 HTTP 系统代理模式。受保护范围是已识别的 Claude、Claude Code、Codex 和 ChatGPT 的原生签名进程及其辅助程序。从任意目录运行的 Node 脚本或完全无法归属的流尚无覆盖证明。启用前在守护策略中给 Claude 和 Codex 各配置一个确切的固定出口 IP。每次代理恢复、休眠唤醒及系统网络设置变化后均需新一轮实测。TUN、PAC、仅地区规则和直接连接均无法签发本模式的放行许可。

签名宿主只向同团队的过滤扩展发布当前用户的短时许可。检测到路由变化时撤销许可，主程序停止、IPC 中断或过期时过滤器拒绝受管流。代理端点须能建立 TCP 连接，端点和端口必须与受管流匹配。系统过滤只处理经过它的网络流。启用成功后先重连客户端，建立受过滤的流，再测试断线。出口 IP 仅能在新的远端探测结果回来后确认。探测没有返回时会等到证据到期，不能给出未经实测的断网毫秒数。

## 构建与签名

在仓库根目录操作。普通预览包仍按原流程构建。生成到全新目录，避免覆盖已安装的版本。以下环境变量指向本机资料。

```sh
bash scripts/package-macos-preview.sh --native "$STAGE"
python3 scripts/embed-macos-filter.py "$STAGE/NOVA Guard.app" --development \
  --identity "$IDENTITY" --host-profile "$HOST_PROFILE" --filter-profile "$FILTER_PROFILE"
```

开发签名使用 Apple Development 和相应 Mac 开发描述文件。直接分发使用 Developer ID Application，省略 `--development` 并使用对应的 Developer ID 描述文件，分发前还需完成公证。在 Apple Developer 配置主应用 `cc.cdkai.nova.guard` 和扩展 `cc.cdkai.nova.guard.filter`。两者使用同一团队、Network Extensions (Content Filter) 和 App Group `group.cc.cdkai.nova.guard`。主应用还需 System Extension 安装权限。开发模式和 Developer ID 模式所需的 entitlement 值见 [Apple 的权限说明](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.networking.networkextension)。

仅验证编译和包结构时，以 `--compile-only` 代替签名参数。该目录只用于检查。公开网站和用户现有的安装包均单独管理。

## 本机隔离测试

```sh
cargo test --offline --locked --release --manifest-path crates/cg-gui/Cargo.toml --lib
cargo test --offline --locked -p cg-daemon --test macos_session
xcrun clang -mmacosx-version-min=13 -fobjc-arc -fblocks -Wall -Werror \
  -Wno-deprecated-declarations macos/filter/ProviderTests.m -framework Foundation \
  -framework Security -framework NetworkExtension -lbsm -o "$TMPDIR/nova-provider-tests"
"$TMPDIR/nova-provider-tests"
```

## 签名后必须执行的验收

1. 从“应用程序”目录启动签名候选版本，在“熔断”页启用系统过滤并完成系统授权。核对 `systemextensionsctl list` 显示扩展已启用、宿主收到了扩展的策略确认。
2. 保持 Claude 和 Codex 打开，通过已核验的代理建立持续传输的连接。使用测试端记录双向数据时间戳和进程 PID。另开普通浏览器对照。
3. 断开代理并在原客户端继续收发。记录检测时刻、最后一个字节时刻和新连接被拒绝的结果。再只切换出口 IP，重复测试。核对普通浏览器流量、两个客户端 PID 和未发送的数据。
4. 恢复代理及原出口。确认收到新探测证据后两个程序能重连；在检测完成前尝试发送必须失败。分别验证退出宿主、休眠唤醒、IPv4 和 IPv6 回环、代理崩溃后同端口重启，以及用户主动停用过滤后的还原行为。

