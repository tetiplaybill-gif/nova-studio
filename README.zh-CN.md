# NOVA Guard

![NOVA Guard](assets/nova.svg)

NOVA Guard 为受管 AI 客户端提供代理路径核验、出口 IP 白名单、启动保护和事件记录。Windows 版还提供 WFP 网络过滤、账号仓和托盘操作。

## 安装

从 [NOVA 官方下载页](https://cdkai.cc/download) 获取已公开的安装包及版本信息。Windows 安装程序需要管理员权限注册守护服务。安装后，先选择受管应用并配置允许的出口 IP，再执行一次检查。

## 使用

- 在「总览」查看当前网络路径和守护状态。
- 在「白名单」配置允许的出口 IP 或地区。
- 在「熔断」查看保护状态，核验出口恢复后解除保护。
- 在「审计」查看事件记录和处置结果。
- 在「NOVA Guard 官方更新」检查已发布版本，并从 NOVA 官网下载。

各平台能力、本地构建命令和验收范围见 [NOVA Guard 技术说明](NOVA.md)。[English](README.md) · [开源许可与声明](NOTICE)
