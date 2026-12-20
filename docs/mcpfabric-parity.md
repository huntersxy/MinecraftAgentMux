# MCP Fabric 参考改进

参考项目

- https://github.com/denfry/mcpfabric

本项目保留 Mineflayer、MinecraftAgentMux-Compat 和 HeadlessMC 三种后端，并吸收适合当前架构的能力。

## 已对齐的能力

- `blocks_at` 返回方块状态属性和 `stateId`
- `mc_world action=raycast` 读取真实视线命中方块
- `mc_world action=region_scan` 读取有上限的立方体区域
- `mc_world action=render_structure` 输出结构审计图和三维线稿
- `mc_world action=enter_pen` 通过门、验证进入坐标并验证关门状态
- `place_block` 支持 `facing`，放置后回读并核验朝向
- WebUI 第三人称视口增加坐标网格、实体坐标、路径目标和方块摘要

## 工具集

MCP 注册层支持 `MC_AGENT_TOOLSETS`，用逗号分隔。可选配置包括 `assistant`、`all`、`play`、`build`、`admin`、`compact` 和 `readonly`。

- `assistant` 暴露 7 个入口，推荐日常使用
- `all` 保留完整工具目录
- `compact` 暴露 30 个高频核心工具，并保留旧入口
- `play` 只暴露生存游玩常用能力
- `build` 只暴露观察、导航、挖掘、交互和建造能力
- `admin` 只暴露服务器管理和只读运维能力
- `readonly` 可和配置组合，只保留标记为只读的工具

例如 PowerShell 可以使用 `$env:MC_AGENT_TOOLSETS='assistant'` 后再启动 MCP 服务。完整调试时使用 `all`。

## 设计边界

当前项目继续遵守真实资源采集约束，建筑和合成不会使用 `/give`。上游的管理员命令、实体管理、截图桥接和多版本 Fabric/NeoForge 模组没有直接复制，因为当前运行目标是本地 NeoForge 1.21.1 加协议端和 HeadlessMC 双路径。需要时优先接入结构化读操作，再接入带验证的写操作。

## 结构化升级

- `mc_assist` 负责高层意图分发，内部复用现有确定性技能
- `mc_world action=describe_scene` 在一次调用中返回精确方块状态、属性、实体、危险、交互目标和视线命中
- `mc_build` 支持蓝图计划、逐块放置、放置后回读和 repair
- `GoalManager` 保存目标、失败次数、队列监视状态和可恢复结果
- `WorldMemory` 按服务器和维度保存基地、农场、危险与项目事实

这些能力对应 Mindcraft CE 的 Brain、Task、WorldMemory、survival reflex 和 building inspection 思路。项目仍然保留旧工具作为兼容入口。
