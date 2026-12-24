# 设计对齐与结构化能力演进

[返回首页](../README.md) · [四层代理架构](agent-architecture.md) · [MCP 工具参考](tools.md)

> **历史/legacy 文档**：本页记录重构前的设计对齐（`mc_assist`、旧 47 工具、旧技能与旧存储路径），不是当前工具面或当前实现的契约。当前分层与工具面见 [architecture.md](architecture.md) 与 [tools.md](tools.md)；相关设计动机保留在 [architecture-redesign.md](architecture-redesign.md)。

本项目在保持 **Mineflayer 协议端 + 服务端 Compat 适配 + HeadlessMC 真实客户端** 三后端统一架构的基础上，吸收了社区优秀代理工程的结构化能力设计。

## 参考项目

- **mcpfabric**（https://github.com/denfry/mcpfabric）：结构化空间读操作、带朝向校验的写操作与按场景裁剪的 MCP 工具集。
- **Mindcraft CE / Unleashed**：Brain/Task 分层、`WorldMemory`、目标进度监督与熔断、求生反射与建筑校验。
- **Mineflayer AI Assistant**：高层意图分发、确定性控制器、可核验蓝图建造与断线恢复。

## 已落地的核心能力

| 领域 | 落地实现 |
| --- | --- |
| **精确空间感知** | `mc_world` 支持 `describe_scene`（一次聚合方块属性、实体、危险、交互目标与视线）、`blocks_at`（含状态属性与 `stateId`）、`raycast`、`region_scan`、`inspect_entrance`、`render_structure` 与 `enter_pen` |
| **可验证写操作** | `place_block` 支持 `facing` 并放置后回读校验；`mc_build` 支持参数化预设、场地平整、逐块建造回读、维修及自动登记建筑保护区 |
| **WebUI 3D 审计** | WebUI 第三人称视口展示压缩体素、表面方块属性（`voxelStates`）、实体、活动路径、路标与记忆危险区 |
| **目标与记忆** | `GoalManager`（可恢复目标与重复失败熔断）、`WorldMemory`（工作站去重、建筑保护区、结构化路线）、`ChestMemory` 与 `IncidentMemory`（受伤/死亡危险自学习） |
| **高层入口与工具集** | `mc_assist` 统一分发 16 类领域指令；`MC_AGENT_TOOLSETS` 支持 `assistant`（9）、`companion`（8）、`companion_chat`（6）、`companion_worker`（7）、`compact`（33）、`play`（28）、`build`（28）、`admin`（16）、`all`（47）及 `readonly` 修饰符 |

## 设计边界

- 严格遵守真实生存与资源采集约束：建造与合成均基于真实背包/容器材料，不借助 `/give` 或作弊命令。
- 面向 Minecraft 1.21.1（原版与 NeoForge 模组服）双路径运行，优先接入通用、数据驱动的结构化读写与校验能力，而非堆叠特定版本或特定模组的硬编码特判。
