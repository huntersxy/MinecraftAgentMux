# 设计对齐与结构化能力

[返回首页](../README.md) · [四层代理架构](agent-architecture.md) · [MCP 工具参考](tools.md)

> 当前分层与工具面见 [architecture.md](architecture.md) 与 [tools.md](tools.md)。

本项目在 **Mineflayer 协议端 + 服务端 Compat 适配 + HeadlessMC 真实客户端** 统一架构的基础上，吸收了社区代理工程的结构化能力设计。

## 参考项目

- **mcpfabric**（https://github.com/denfry/mcpfabric）：结构化空间读操作、带朝向校验的写操作与按受众裁剪的 MCP 工具集。
- **Mindcraft CE / Unleashed**：Brain/Task 分层、`WorldMemory`、目标进度监督与熔断、求生反射与建筑校验。
- **Mineflayer AI Assistant**：确定性控制器、可核验蓝图建造与断线恢复。

## 核心能力落地

| 领域 | 落地实现 |
| --- | --- |
| **精确空间感知** | `perception` 模块与 `mc_observe` 提供 `state`、`scene`、`features`、`blocks`、`hotspots`、`inspect`、`legend`、`map_image` 等只读能力 |
| **可验证写操作** | `building` 与 `navigation` 支持蓝图校验、建筑保护区、放置/挖掘前检查及路线持久化 |
| **2D 地图控制台** | `src/web/` 静态页面消费 `/api/map/*`，展示持久地形、热点归属、覆盖范围与实时层 |
| **目标与记忆** | `MemoryHub`（世界事实、经历、经验、事故、容器索引与 BM25/RRF 检索）与 `ContextBroker` 上下文注入 |
| **收敛工具面** | **21 个静态工具**（基础 15 + 进阶 6）+ 动态领域入口 `mc_<category>`（如 `mc_fishing`）；按 `chat` / `worker` / `plugin` / `admin` audience 自动导出工具 profile |

## 设计边界

- 严格遵守真实生存与资源采集约束：建造与合成均基于真实背包/容器材料，不借助 `/give` 或作弊命令。
- 面向 Minecraft 1.21.1（原版与 NeoForge 模组服）双路径运行，优先接入通用、数据驱动的结构化读写与校验能力，而非堆叠特定版本或特定模组的硬编码特判。
