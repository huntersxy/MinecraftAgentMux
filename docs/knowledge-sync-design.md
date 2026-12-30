# 跨 Bot 增量知识库同步 + 模组/服务器作用域标注与跨服过滤 — 设计与验证报告

## 1. 调研摘要

- **Java 适配器 Mod（`compat-mod`）**：原版本 `0.4.15`，基于 `CompatRegistryHttpServer` 单监听端口同时暴露 `/health`、`/registry/*`、`/lua`、`/context/v1/*`。`CompatRegistryExporter` 已导出 `loadedMods`（含 `id`、`name`、`version`）与 `modListComplete` 标志。
- **持久化 Schema**：
  - PostgreSQL（`migrations/postgres/001~004`）：`memory_experiences`（含 `payload jsonb`）、`memory_world_entries`（纯规范化列，无 `payload`）、`atlas_hotspots`（含 `metadata jsonb`）、`atlas_cells`（海量原始栅格，明确排除同步）、`agent_presets`（含 `manifest jsonb`）。
  - SQLite（`src/runtime/storage/sqlite-repositories.ts`）：使用 `node:sqlite`，上述表均为 `(pk..., data TEXT)` JSON 存储。
  - In-Memory（`src/runtime/storage/memory-repositories.ts`）：无数据库时的回退实现。
- **`mc_memory` 与会话接线**：
  - `src/runtime/tools/memory-tools.ts` 基于 `MemoryModule`（`world` / `experience` / `hub`）读写，按 `serverKey + dimension`（含 `global`）共享。
  - `src/app/app-wiring.ts` 热更新时会通过 `hotSwapPrototypeMethods` 原位替换 `MemoryHub`、`WorldMemory`、`ExperienceMemory` 的原型方法。
  - `src/app/runtime-core.ts` 创建进程级仓储与 `MemoryModule`，`src/app/session-runtime.ts` 管理单连接生命周期、工具绑定、`ZoneManager` 与定时任务。

## 2. 架构与协议设计

### 2.1 HTTP 同步协议（`/knowledge/v1/*`）

复用 `CompatRegistryHttpServer` 同端口（零新增监听端口），响应统一使用 `schemaVersion: 1`、`source: "adapter-mod"`：

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/knowledge/v1/capabilities` | `GET` | 声明 `serverId`、`serverEpoch`、`worldId`、`mcVersion`、`modpackFingerprint`、`loadedModsCount`、`modListComplete`、可同步/排除集合、各集合 `watermarks`、墓碑保留天数、批大小上限与鉴权要求 |
| `/knowledge/v1/status` | `GET` | 轻量健康状态与各集合水位线 |
| `/knowledge/v1/changes?collection=<c>&sinceSeq=<n>&limit=<n>&worldId=<w>` | `GET` | 基于服务端单调递增 `syncSeq` 水位线的增量拉取，分页同时按 `syncSeq` 排序返回 `items` 与 `tombstones` |
| `/knowledge/v1/push` | `POST` | 增量推送 `{ collection, clientId, serverId, worldId, items, tombstones }`，返回逐条结果（`accepted` / `merged` / `skipped` / `tombstone_applied` / `tombstone_outdated` / `blocked_by_tombstone` / `rejected_incompatible_mod` / `rejected_wrong_scope` / `rejected_pre_compaction`）及权威冲突条目 `conflicts` |

同步状态同步体现在：
- `/context/v1/capabilities`：启用时追加 `"knowledge.sync"` 至 `capabilities`，并在 `supports.knowledgeSync` 中标记布尔值。
- `/health` 与 `/mcagent status`：新增 `knowledge` 状态块及 `knowledgeSync` 能力标志。

### 2.2 集合边界与隔离策略

| 分类 | 集合 | 共享范围 | 说明 |
| --- | --- | --- | --- |
| 跨服可迁移（`portable`） | `experiences`、`presets` | `vanilla` 跨服通用；`mod` 仅在目标服包含全部 `relatedMods` 时复用/上传；`server`/`world` 严格隔离 | 内置 preset 与 `embedding` 浮点向量永不同步 |
| 仅同服同世界（`world-local`） | `world_entries`、`atlas_hotspots` | 严格要求 `serverId` 与 `worldId` 同时匹配 | sync key 编码为 `${dimension}\|${key}`，服务端按 `worlds/<worldPartitionHash>/` 分目录落盘 |
| 明确排除 | `atlas_cells`、`atlas_coverage`、`episodes`、`incidents`、`rag_vectors` | 不同步 | 服务端收到此类集合请求直接返回 HTTP 400 `collection_not_syncable` |

### 2.3 双向增量同步与确定性合并

- **禁止全量覆写**：
  - 服务端每个集合维护持久化单调 `syncSeq` 水位线（启动时由已有 `items` 与 `tombstones` 的 `max(syncSeq)` 恢复）。
  - 客户端在 `knowledge_sync_state` 表中按 `(server_id, world_id, collection)` 持久化 `lastPulledSeq`、`serverEpoch`、`compactedBeforeSeq`、`compactedBeforeAt` 以及 `pushedWatermarks[key] = { revision, updatedAt, tombstone? }`。
  - 每次同步严格执行：`probe -> pruneExpiredTombstones -> pull(> lastPulledSeq) -> push(仅变动条目与墓碑)`。
  - 若服务端因 `merge` 生成了新合并记录，客户端收到 `results[].merged` 后立即回写本地，实现单轮收敛。
- **确定性 LWW + 字段级/集合合并**（Java `CompatKnowledgeStore` 与 TS `knowledge-scope.ts` 规则严格对称）：
  - 版本全序：`(revision, updatedAtEpochMs, updatedBy)`。
  - `experiences`：标量字段按胜者取（若胜者 `summary`/`task` 为空则保留败者非空值）；`lessons`、`tags`、`tools`、`relatedMods` 取大小写不敏感去重并集；`attempts`/`reuseCount` 取 `max`；`createdAt` 取 `min`、`updatedAt` 取 `max`；`revision` 取 `max`（避免合并本身造成无限递增）。
  - `world_entries`：标量 LWW + `relatedMods` 并集 + `createdAt=min` / `updatedAt=max` / `revision=max`。
  - `atlas_hotspots`：标量 LWW + `evidence` 按规范化 JSON 去重并集（上限 50）+ `firstSeen=min` / `lastSeen=max` / `updatedAt=max` / `revision=max`（同步元数据存于 `metadata._sync`）。
  - `presets`：标量 LWW + `tags`/`relatedMods` 并集 + `version=max` + `createdAt=min` / `updatedAt=max`（同步元数据存于 `manifest.metadata._sync`）。

### 2.4 删除墓碑（Tombstone）防复活与重建语义

- **删除即写墓碑**：
  - `ExperienceMemory.forget` / `clear_experiences` → 写入 `experiences` 墓碑
  - `WorldMemory.forget` / `forgetPlacementAt` / `clear_world` / `forgetRoute` → 写入 `world_entries` 墓碑
  - `mc_zone` `delete` / `unmark` → 通过 `onZoneDeleted` 钩子写入 `atlas_hotspots` 墓碑
  - 墓碑版本号取 `Math.max(existing.revision, oldTombstone.revision) + 1`，时间戳通过 `nextTimestampIso` 保证严格递增。
- **合并优先级（`tombstoneWins`）**：
  1. `tomb.revision > live.revision` → 墓碑胜出，拦截旧客户端复活。
  2. `live.revision > tomb.revision` → 存活记录胜出（合法同 key 重建），移除旧墓碑并分配新 `syncSeq`。
  3. `tomb.revision === live.revision` → `tomb.deletedAt >= live.updatedAt` 时墓碑胜出（并发编辑与删除平局时删除优先，杜绝复活）。
- **同 key 重建**：`WorldMemory.remember` 写入前查询是否存在墓碑；若存在则取 `nextRevision(old?.revision, existingTomb?.revision)`、设置 `recreatedAfter = existingTomb.deletedAt` 并清理本地墓碑，确保重建记录能合法击败所有旧客户端持有的旧墓碑。
- **墓碑清理边界**：默认保留 90 天（可由 `knowledgeSyncTombstoneRetentionDays` 配置，范围 `7~3650` 天）。清理过期墓碑时推进 `compactedBeforeSeq` 与 `compactedBeforeAt`（启动时若触发清理立即原子落盘）。服务端拒绝 `existing == null && tomb == null && updatedAt <= compactedBeforeAt && recreatedAfter <= compactedBeforeAt` 的陈旧条目，防止超期离线客户端将已清理条目静默复活。

### 2.5 模组/服务器作用域元数据与向后兼容推断

每条可同步知识支持元数据：
- `portability`: `'vanilla' | 'mod' | 'server' | 'world'`
- `relatedMods`: 依赖模组 ID 列表（小写、排序、去重、排除 `minecraft`）
- `explicitPortability`: 是否由用户/AI 显式指定
- `sourceServer` / `sourceWorldId` / `mcVersion` / `modpackFingerprint`
- `revision` / `updatedBy` / `recreatedAfter`

**自动提取与历史存量推断（`src/modules/memory/knowledge-scope.ts`）**：
- 正则提取 `namespace:id`（要求路径以 `[a-z]` 开头以避开 `host:25565` 和 `12:30` 时间戳，并过滤 `http`、`station`、`route`、`minecraft`、`forge`、`neoforge`、`c` 等非模组前缀）及显式 `mod:<id>` 标签；当服务端已加载模组列表可用时，优先匹配真实加载模组 ID，避免对通用英文词（如 `create`）产生误报。
- 历史存量记录无新字段时按保守策略自动推断：
  1. 提取出 `relatedMods` → `'mod'`
  2. `scope.serverKey === 'global'` → `'vanilla'`
  3. 含坐标/本存档标记 → `'world'`
  4. 其余服务器记录 / 含本服规则标记 → `'server'`
  5. `world_entries` 的坐标/站点/结构/路线/矿区/危险与全部 `atlas_hotspots` 恒为 `'world'`

**跨服/新整合包过滤**：
- `vanilla`：直接复用与跨服同步。
- `mod`：仅在当前服包含全部 `relatedMods` 时生效并允许上传；缺模组时默认过滤（传入 `includeIncompatible: true` 时保留并降权、标记 `applicability.status = 'incompatible_missing_mods'` 与 `missingMods`）；当目标服模组列表未知（`loadedMods === null`）时读取降权（`0.4`）且**禁止盲目跨服上传**。
- `server` / `world`：严格按 `serverId`/`serverKey` 与 `worldId` 隔离不串服。

### 2.6 旧版适配器 Mod 优雅降级

- 客户端通过 `GET /knowledge/v1/capabilities` 探测服务端能力。
- 若遇到旧版 `compat-mod`（返回 HTTP `404`/`405`/`501`/`503` 或响应不符合协议），标记 `unsupportedForSession = true`，本会话静默禁用知识同步，不抛错、不刷日志。
- `mc_memory({ action: "sync_now" })` / `mc_memory({ action: "sync_status" })` 在未接入或不支持时返回清晰的 `{ ok: true, status: "unsupported", ... }`。

## 3. 变更文件清单

### Java 服务端（`compat-mod`，版本 `0.4.15` → `0.4.16`）
- 新增 `compat-mod/src/main/java/dev/mcagent/compat/CompatKnowledgeStore.java`
- 新增 `compat-mod/src/main/java/dev/mcagent/compat/CompatKnowledgeService.java`
- 修改 `compat-mod/src/main/java/dev/mcagent/compat/CompatConfig.java`（新增 `knowledgeSync*` 配置项）
- 修改 `compat-mod/src/main/java/dev/mcagent/compat/CompatRegistryHttpServer.java`（挂载 `/knowledge/v1/*` 路由、启停与 `/health` 状态）
- 修改 `compat-mod/src/main/java/dev/mcagent/compat/CompatContextService.java`（声明 `knowledge.sync` 能力）
- 修改 `compat-mod/src/main/java/dev/mcagent/compat/CompatJson.java`（`/mcagent status` 输出同步状态）
- 修改 `compat-mod/src/main/java/dev/mcagent/compat/McAgentCompatMod.java`、`compat-mod/build.gradle`、`compat-mod/src/main/resources/META-INF/neoforge.mods.toml`（版本升至 `0.4.16`）

### TS / Node 客户端与数据库迁移
- 新增 `migrations/postgres/005_knowledge_sync_schema.sql`
- 新增 `src/modules/memory/knowledge-scope.ts`
- 新增 `src/runtime/storage/knowledge-sync-repository.ts`（PG / SQLite / In-Memory 三套仓储实现）
- 新增 `src/runtime/adapters/compat-knowledge-sync.ts`
- 修改 `src/modules/memory/types.ts`、`index.ts`、`module.ts`、`hub.ts`、`experience-memory.ts`、`world-memory.ts`
- 修改 `src/runtime/storage/postgres-memory-repository.ts`、`sqlite-repositories.ts`
- 修改 `src/runtime/tools/memory-tools.ts`、`zone-tools.ts`、`bind-tools.ts`
- 修改 `src/tools/definitions/advanced.ts`（新增 `portability`、`relatedMods`、`includeIncompatible`、`sync_now`、`sync_status`）
- 修改 `src/app/runtime-core.ts`、`src/app/session-runtime.ts`（连接后 2.5s 自动首次增量同步、每 60s 周期同步、热区同步后自动 `zoneManager.hydrateFromAtlas()`）

## 4. 验证结果

遵循仓库 `AGENTS.md` 原则：**未编写任何 AI 测试代码**，未强杀任何线上 MCP 进程。

1. **TypeScript 类型检查**：`npm run typecheck` → **退出码 0**
2. **架构边界检查**：`npm run check:arch` → **退出码 0**（`Architecture check passed (12/12 modules present).`）
3. **ESLint 检查（本次全部新增与修改的 17 个 TS 文件）**：→ **退出码 0**（0 errors, 0 warnings）
4. **Java 适配器 Mod 构建**（复用本地缓存 `C:\Users\xiey\.gradle`，`--offline --no-daemon`）：`BUILD SUCCESSFUL in 12s`
   - 可部署产物路径：`C:\Users\xiey\orca\workspaces\MinecraftAgentMux\dugong\compat-mod\build\libs\minecraftagentmux-compat-0.4.16.jar`
   - 文件大小：`1,194,954` bytes
   - SHA256：`c4a55c25cd7e0d0dd49b00a3037f0f11a53c21dab1982a188d1ad4372be84538`
   - `jar tf` 确认已包含 `CompatKnowledgeService.class`、`CompatKnowledgeStore.class`（含内部类 `ChangePage` / `CollectionState` / `PushSummary`）及更新后的 `META-INF/neoforge.mods.toml`。
   - 注：新编写的 Java 文件 0 警告 0 错误（仅原有 `CompatEvents.java:30` 存在 NeoForge `EventBusSubscriber.bus` 过时警告）。

## 5. 待部署与后续事项

1. **服务端部署**：将 `minecraftagentmux-compat-0.4.16.jar` 替换目标 NeoForge 1.21.1 服务端 `mods/` 目录下的旧版 `minecraftagentmux-compat-0.4.15.jar` 并重启服务端；可选配置 `knowledgeSyncToken`（或 `MC_AGENT_KNOWLEDGE_TOKEN`）启用 Bearer 鉴权。
2. **客户端数据库迁移**：使用 PostgreSQL 的实例下次启动时会自动执行 `migrations/postgres/005_knowledge_sync_schema.sql`；SQLite 实例启动时自动幂等建表。
3. **Preset 删除墓碑**：当前 `experiences`、`world_entries` 与 `atlas_hotspots`（经 `mc_zone`）的删除均已写入墓碑；若后续通过自定义接口直接调用 `PresetRegistry.delete` 删除自定义预设，可补充类似 `onZoneDeleted` 的墓碑写入钩子。
4. **实机联调验证**：待新 jar 部署到测试/线上 MC 服务端后，建议用两台 Bot 实机执行「A 写入经验/保护区 → B 连接自动拉取 → B 删除触发墓碑 → 旧状态 A 重连不复活 → 切换异整合包验证 `mod` 过滤与 `vanilla` 复用」完整闭环。
5. **环境注记**：本次工作中 `package-lock.json` 存在预先差异（仅 `license` 与 `bin` 字段由 `src/legacy/index.js` 变为 `src/index.ts`），未由本任务修改，保留原状未回滚。
