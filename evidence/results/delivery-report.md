> 历史交付报告（2026-12-17 改名前，旧名 `mc-agent`/`mcagent-compat` 0.2.0）。项目现名 **MinecraftAgentMux**，配套 mod 为 **MinecraftAgentMux-Compat** 0.2.1（mod id `minecraftagentmux_compat`，adapter id `minecraftagentmux-compat`，jar `minecraftagentmux-compat-0.2.1.jar`，SLP 标记 `[minecraftagentmux:adapter=minecraftagentmux-compat]`）；命名映射与本次改名回归结果见根 `README.md` 与 `evidence/README.md`。

# mc-agent compat 0.2.0 强制 registry data maps 支持 — 交付报告

日期：2026-12-17；工作目录：`D:\CODE\mc-agent`。

## 1. 改动摘要

### 兼容 mod（`compat-mod/`，mod id `mcagent_compat`，0.1.0 → 0.2.0）
- 新增配置项（`config/mcagent_compat-common.toml`，默认 true，均可单独关闭恢复 NeoForge 原拒绝）：
  - `ignoreMandatoryRegistryDataMaps`
  - `ignoreExtendedClientboundEnums`
  - `ignoreCustomFeatureFlags`
- 新增 3 个 Mixin（均仅在 `ConnectionType.OTHER` 且 `CompatConfig.enabled()` 时生效；真实 NeoForge 客户端走原逻辑）：
  - `RegistryDataMapNegotiationMixin`：在 `RegistryDataMapNegotiation.run` 头部拦截 OTHER 连接，记录所有 `mandatorySync()` data map 的 `id + registry` 到 `CompatState`，直接 `finishCurrentTask(TYPE)`，不发送/不校验 `KnownRegistryDataMapsPayload`。
  - `CheckExtensibleEnumsMixin`：在 `CheckExtensibleEnums.start` 头部拦截 OTHER 连接，记录扩展的 clientbound/BIDIRECTIONAL 枚举类，直接 finish task。
  - `CheckFeatureFlagsMixin`：在 `CheckFeatureFlags.start` 头部拦截 OTHER 连接，记录 `FeatureFlags.REGISTRY` 中 `isModded()` flag id，直接 finish task。
- 新增 `CompatInspect`（读取 `RegistryManager.getDataMaps()`、枚举扩展表（反射）、`FeatureFlags.REGISTRY`）与 `CompatMixinUtil`（读取 ConnectionType）。
- `CompatState` 新增统计与记录：`dataMapNegotiationsBypassed`、`mandatoryDataMapsSkipped`、`extensibleEnumChecksBypassed`、`extensibleEnumsSkipped`、`customFeatureFlagChecksBypassed`、`customFeatureFlagsSkipped`；每个 data map/枚举/flag 跳过日志按 id 仅首次 INFO（后续静默累计）。
- `/mcagent status|payloads` 增加 data map / 枚举 / feature flag 记录；新增 `/mcagent datamaps`；菜单槽 45–47 显示三项跳过计数，18–35 顶列表包含新类别。
- 聊天 JSON 响应改为紧凑 Top-N（`status/payloads/datamaps` 实测 3304/2865/1974 字符），避免被 Mineflayer/prismarine-chat 4096 字符扁平化截断；完整计数保留在 `stats`/`totals`。
- 版本号升至 `0.2.0`（`build.gradle`、`mods.toml`、`McAgentCompatMod.VERSION`）。

### mc-agent（Node）
- `src/core/mineflayer-compat.js`：`declare_recipes` 帧丢弃从仅 Paper 1.20.6 泛化为按 minecraft-data 取版本 packet id（1.20.6/1.21.1 均为 0x77），支持 modify 1.21.1 模组服（19 模组配方 serializer 导致 Mineflayer ProtoDef 解析失败）。
- `src/core/adapters.js`：`mcagent-compat` 适配器新增 `prepare`（modded 标记服 probe/connect 预装 recipe 帧丢弃）；修正 `paper-recipe-compat.prepare` 仅对 Paper 1.20.6 生效；更新描述/备注。
- `src/core/probe.js`：失败分类补充 `extended enum` / `feature flags` / `mandatory data map` / `does not support vanilla clients` 文本。
- `test/unit/*.test.mjs`：新增 data map 拒绝分类/回退、mcagent-compat modded recipe bypass 预匹配、1.21.1 recipe 帧丢弃测试（31 → 34）。
- `test/e2e/playground-registry.mjs`（新增）、`test/e2e/mcagent-compat.mjs`（版本/新配置/datamaps 断言，68 → 69）。
- `playground/scripts/registry-test-server.mjs`（新增副本服生命周期 helper）、`playground/scripts/prepare.mjs`（0.2.0 + 新配置键）、`config/servers.json`（25565 note 更新）。
- 文档：根 `README.md` §4/§11（以及 §1/§2/§3.3/§4.3–4.7/§6/§7.1/§9/§10/§12）、`compat-mod/README.md`、`evidence/README.md`。

## 2. 新 jar 与部署

- 构建产物：`compat-mod/build/libs/mcagent-compat-0.2.0.jar`
- SHA256：`71EC643398D6214916CB4BB7218AE6A1A649F5E887B42C65D4B61DAF1E9FAE67`
- 相同副本（hash 一致）：`playground/downloads/mcagent-compat-0.2.0.jar`、`servers/mods-build/mcagent-compat-0.2.0.jar`、`servers/neoforge-1.21.1-mcagent/mods/mcagent-compat-0.2.0.jar`
- 正式运行中的 `playground/server/`（pid 23320，25565）**未被停止/重启/改文件**；`playground/server/mods/` 仍只有 `mcagent-compat-0.1.0.jar`。

### 部署到正式 25565 服（由主 bot 协调，维护窗口执行）
1. `node playground/scripts/server.mjs stop`（或既有 `playground/stop-server.ps1`），确认 25565 关闭。
2. 移除 `playground/server/mods/mcagent-compat-0.1.0.jar`，复制 `playground/downloads/mcagent-compat-0.2.0.jar` 到 `playground/server/mods/`；其它模组保持不动。
3. 配置可保持原文件（启动时自动补齐三个默认 true 的新键）；如需回退某项校验，提前在 `config/mcagent_compat-common.toml` 设为 `false`。
4. 启动正式服：`node playground/scripts/server.mjs start`，确认日志出现 `[mcagent-compat] v0.2.0 ready`、`dataMapAdmission=true enumAdmission=true featureFlagAdmission=true`、`registry checks: dataMaps=23 mandatoryDataMaps=5 extendedClientboundEnums=6 customFeatureFlags=0`。
5. **重启 mc-agent MCP `serve`（关键）**：当前 8767 进程仍加载旧 `src/`（无 1.21.1 recipe 帧丢弃/probe 分类修复）；用 `stop-mcp.ps1` + `start-mcp.ps1`（或主 bot 方式）重启 8767。
6. 清理旧缓存：`mc_cache {clear:true}`（或 `node src/index.js cache --clear`），避免 25565 复用旧的 `headlessmc` 缓存。
7. 验证：`node src/index.js probe 127.0.0.1:25565` 应为 `mode=adapted:mcagent-compat`、`joined at stage spawn`；`mc_connect {hostPort:"127.0.0.1:25565"}` 应 `launchesGameClient=false`、无新 JVM；`/mcagent status` 应显示 `version:0.2.0`、`mandatoryDataMapsSkipped>=5`、`topDataMaps` 含 5 个 Mekanism mandatory map；`/mcagent datamaps` 查看明细。
8. 回滚：恢复 0.1.0 jar 并重启（或把三个新开关设为 `false`，此时 auto 重新回退 `headlessmc`）。

## 3. 实测结果与证据

### 19 模组 playground 副本服（`playground/server-registry-test`，NeoForge 21.1.268，端口 25575 / RCON 25595）— **71/71**
- 报告：`evidence/results/e2e-playground-registry.json`
- 服务端日志：`evidence/logs/playground-registry-test-server.log`
- MCP 日志：`evidence/logs/mcp-server-playground-registry.log`
- 菜单快照：`evidence/screenshots/playground-registry-menu-screen.json`
- 关键结果：
  - 启动：`registry checks: dataMaps=23 mandatoryDataMaps=5 extendedClientboundEnums=6 customFeatureFlags=0`；5 个 mandatory map 为 Mekanism `chemical_attribute_cooled_coolant` / `heated_coolant` / `fuel` / `radioactivity` / `chemical_solid_tag`（registry `mekanism:chemical`）；6 个扩展 clientbound 枚举（`DamageEffects`、`Boat$Type`、`RecipeBookType`、`ItemDisplayContext`、`Rarity`、`BiomeSpecialEffects$GrassColorModifier`）。
  - `mc_probe`：auto → `adapted:mcagent-compat`（`family=neoforge`、`isModded=true`、SLP marker），登录探测 `joined@spawn 877ms`，预装 `declare_recipes` 丢弃。
  - `mc_connect {username:"RegBot"}`：`adapted:mcagent-compat`、`fromCache=true`、`connectDurationMs=760`、`launchesGameClient=false`；进程表连接前后无新 Java JVM、headlessmc=0；日志 `RegBot joined the game`。
  - `mc_state`：`inWorld=true`、`serverBrand=neoforge`、`recipeBypass={enabled:true, skippedPackets:1}`；`mc_observe` 有真实方块/实体/背包/聊天；`mc_chat` 进服务端日志。
  - `/mcagent status`：`version=0.2.0`、三个新配置 true、`stats={compatJoins:2, configNegotiationBypasses:4, dataMapNegotiationsBypassed:2, mandatoryDataMapsSkipped:10, extensibleEnumChecksBypassed:2, extensibleEnumsSkipped:12, requiredComponentSkips:752, clientboundPayloadsDropped:71, ...}`、`topDataMaps` 含全部 5 个 Mekanism map、`sessions` 含 RegBot `compatBypass=true`。
  - `/mcagent payloads`：`dataMaps` 5 条（count=2）、`extensibleEnums` 6 条、`customFeatureFlags=[]`；`/mcagent datamaps`：`skipped=5`、`extensibleEnums=6`、config 三项 true。
  - 菜单：90 槽 `minecraft:generic_9x6`，槽 45=`data_map_skips=10 (checks=2)`、46=`enum_checks_bypassed=2`、47=`feature_flag_checks_bypassed=0`；槽 3 点击返回含 `dataMaps` JSON；槽 53 关闭。
  - 真实动作：`mc_move` 位移 1.456 格（12 ticks, 607ms）、`mc_look` 生效、`mc_interact dig_block` dirt→air（798ms）、`switch_hotbar` 选中 dirt、`place_block` 放置 dirt 成功、~8s 移动/观察循环后仍在线、`mc_screenshot` 结构化 `UNSUPPORTED_BY_MODE`。
  - 日志：5 个 data map 与 6 个枚举跳过日志按 id 各仅 1 次；752 个 required 通道日志无重复 id；无 `UnsupportedOperationException`/`ReportedException`/`Encountered an unexpected exception`/`FATAL`/`Ticking entity`/`NullPointerException`/crash；无旧的 *"mandatory registry data maps"* 拒绝文本。
  - 断开后再次 probe 仍 `adapted:mcagent-compat` 且 `joined`；正式 25565 服端口 open、pid 23320 存活、mods 仍 0.1.0。

### 回归
- 单元测试：**34/34**（`evidence/logs/unit-tests.log`）
- `test/e2e/vanilla.mjs`（25570）：**37/37**（`evidence/results/e2e-vanilla.json`）
- `test/e2e/adapted.mjs`（25572/25573/25571）：**44/44**（`evidence/results/e2e-adapted.json`）
- `test/e2e/mcagent-compat.mjs`（25574，0.2.0 jar）：**69/69**（`evidence/results/e2e-mcagent-compat.json`）
- 0.2.0 未重跑：HeadlessMC 全套（43/43 为 0.1.0 既有证据）、真实 NeoForge 客户端兼容（12/12 为 0.1.0 既有证据；0.2.0 新注入均以 `type.isOther()` 守卫）。

### 清理
- `evidence/results/cleanup-registry-test.json`：副本服与测试服全部关闭；端口 25570–25575/25595 与临时 MCP 8791–8794 均 closed；`headlessmcPids=[]`；仅正式服 JVM（pid 23320）存活；正式服 mods 仍只有 0.1.0；副本服 pid 文件已清理。
- 测试期间未触碰运行中的 8767/8787 服务；测试使用独立 MCP 端口与独立缓存文件。

## 4. 限制 / 未验证项
- 协议 bot 实际不拥有被跳过的同步 data map、扩展枚举项、自定义 feature flag 数据；依赖这些客户端数据的模组玩法可能不可用/近似。playground 副本实测 customFeatureFlags=0，feature flag 分支仅代码/单测级覆盖；`CheckExtensibleEnums` 枚举表通过反射读取 NeoForge 私有方法，失败时降级为仍跳过任务但不列类名（本次成功）。
- 模组服 1.21.1/1.20.6 丢弃 `declare_recipes` 帧，协议 bot 不同步服务端配方。
- `/mcagent status|payloads|datamaps` 为紧凑 Top-N 以适配 4096 字符聊天限制；极长模组 id 或大量条目时仍接近上限，无分页命令。
- 仅实测 NeoForge 21.1.248 与 21.1.268、MC 1.21.1、离线模式；未验证 21.1.x 其它小版本、21.2+、Forge/Fabric、在线模式、远程服务器；0.2.0 未重跑真实 NeoForge 客户端（保持 OTHER 守卫）；未构建/实测 Azalea Rust bot；未测试 100+ 模组场景。
- Boss 可见客户端 JVM（pid 14628）在本任务测试开始前已不在进程表（本任务未对其做任何操作）；正式 25565 服 pid 23320 全程存活未被改动。
