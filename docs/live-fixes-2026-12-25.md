# 实服联调改动记录（2026-12-25）

本记录汇总新严格 TS 架构迁移及远程 176 模组 NeoForge 1.21.1 服（`n2-27.yxsjmc.cn:21115`）联调期间的提交与验证摘要。

| 提交 | 类型 | 问题 / 根因 | 修复内容 | 验证 |
| --- | --- | --- | --- | --- |
| `b3fe752` | fix(e2e) | `/healthz` 缺少 `pid` 导致 `startMcpServer` 超时；开窗时背包快照未读 `currentWindow.slots`；`mc_search` 省略 `near` 跳过实时扫描 | 补齐 `healthz.pid`；修正 `_inventorySnapshot()` 兼容打开容器窗口；`search-service.ts` 增加 `resolveOrigin` 端口并在 `session-runtime.ts` 接线 | vanilla 1.21.1 E2E `45/45` |
| `2c74548` | chore(legacy) | 退役旧架构残留 | 删除 `src/legacy/**` 与 42 个仅测 legacy 的旧单测；`package.json` 的 `cli` 指向 `src/index.ts`，移除无效旧脚本 | `npm run verify` + `npm test` `561/561` |
| `39075a7` | fix(observe) | `mc_observe(map_image)` / `scene` 省略中心点时默认到 `(0, 0)` | 在 `observe-tools.ts` 增加 `resolveDefaultCenter`，默认回落到当前玩家位置 | `npm run verify` + `npm test` `562/562` |
| `3b0dec0` | fix(webui) | 地形图渲染了大量 `air` 方块、空范围框选 `(0,0)`、缺少玩家自身标记、“重扫”按钮报 `501`、刷新后图层开关丢失焦点 | `atlas-terrain-writer`/`atlas-map-source` 跳过 `air`/`cave_air`/`void_air`；`computeDataExtent` 纳入 `terrain`/`coverage`；`entities()` 暴露自身 `player-state`；接通 `mapServices.refresh`；`map-viewer.js` 原地复用 checkbox DOM | 单测 `48/48` + 浏览器实测截图 |
| `1ea79c4` | feat(map) | `ProtocolPerceptionBridge` 写死 6 格扫描半径，地图仅显示 `11×11` | `MineflayerBackend` 监听 `login`/`update_view_distance`/`simulation_distance` 记录视距，新增 `surfaceMap()` 按 `serverViewDistance * 16` 扫描已加载地表（动态 `step` 控列数）；`session-runtime.ts` 启动与“重扫”时刷新 | 实服 `view-distance=8` 下刷新 `7228–7252` 格地表 |
| `9e81d22` | fix(mineflayer) | 模组服跳过冗余 `updateSlot:0` 包导致 `bot.clickWindow` 卡死 20s | `mineflayer-compat.ts` 新增 `installCraftingSlotTimeoutFix`，为待定 `updateSlot:0` 添加兜底超时（输入格 350ms / 输出格 800ms） | 单测通过 |
| `57a5b4f` | fix(mineflayer) | `bot.craft` 内部闭包直接走 `bot._client.write('window_click', ...)` 绕过了 `bot.clickWindow` 包装；无 `mc_close_window` 工具时残留窗口阻塞 `use_block` | 同步包装 `bot._client.write('window_click', ...)`；`interact('use_block')` 开始时自动关闭残留 `currentWindow` | `ts-backends.test.ts` `8/8`；实服 `mc_craft` 1–2s 完成 |
| `0861108` | feat(tools) | `mc_move` 未声明 `allowWater`，玩家落水后无法通过工具调用主动游出脱困 | 在 `src/tools/definitions/base.ts` 的 `moveTool` 新增可选 `allowWater` 参数并补充单测 | `tool-bindings.test.ts` `16/16` |
| `cd01ccc` | fix(runtime) | `session-backend-adapter.ts` 的 `host.move` 组装 payload 时漏转发 `allowWater` | 透传 `allowWater` 并补充单测 | `runtime-backend-adapter.test.ts` `14/14` |
| `825e1a8` | feat(tools) | 低血量（`<= DANGER_HEALTH`）时 `mc_move` 立即中止，缺少脱困/回基地吃食通道 | 在 `moveTool` 与 `host.move` 新增并透传可选 `emergencyEscape` 参数 | `tool-bindings` + `runtime-backend-adapter` `30/30`；实服成功脱困 |
| `b2b1f21` | fix(mineflayer) | `use_block` 的 `blockAfter` 返回被点击底块而非新放置目标格，导致建造脚本无法校验落点 | 在 `use_block` 响应新增 `adjacentTarget` 与 `adjacentBlockAfter` | `ts-backends.test.ts` `7/7` |
| `c994026` | feat(drone) | Agent 缺乏第三人称视觉，建造与排查问题时只能依赖数字计数 | 新增 `MineflayerBackend.voxelRegion()`、零依赖 3D 光栅化渲染器 `drone-png.ts`、历史回放与 `ffmpeg` MP4 导出 `drone-replay.ts`、`/api/drone/*` 接口与 `/ui/drone.html` 面板 | `drone-render.test.ts` + `ts-backends.test.ts` `10/10`；实服生成 3D 四视图 PNG 与 360° MP4 |
| `11b4cb8` | feat(drone) | 默认环绕视频不适合长时间跟踪角色行为 | 默认改为固定机位跟拍（`follow`/`world` 双模式），自动录制频率提升至 `1.5s / 变化即录`、保留 `360` 帧 | `drone-render.test.ts` `3/3`；实服导出连续跟拍 MP4 |
| `f3d5864` | fix(survival) | ① 死因与受击来源丢失；② 水中挨打未上浮导致沉底致死；③ 模组怪/弹幕不在静态 `HOSTILE_MOBS` 时漏判威胁；④ 缺乏 `thirst` 等模组生存指标透传 | `mineflayer.ts` 保留 `lastDamage`/`lastDeath`/系统死亡消息并暴露 `activeEffects`/`actionBar`/`modVitals`/`observedHostiles`；`reflex/engine.ts` 水中受击立即上浮；`protocol-perception-bridge.ts` 动态学习造成伤害的非玩家实体 | `typecheck` + `eslint` + `check:arch 12/12` + `25/25` 单测通过 |
| 本次提交 | fix(mineflayer) | `dig_block` 仅按调用方传入的固定 `timeoutMs`/`holdMs` 硬性 `stopDigging()`，未参考 `bot.digTime(block)`，导致快挖完的方块被中途掐断 | `dig_block` 动态计算 `bot.digTime(block) + 2500ms` 作为自适应超时下限（除非显式 `strictTimeout: true`） | `typecheck` + `eslint` + 实服验证 |
| 实服建房修复 | fix(building/nav/reflex/mineflayer) | ① 显式工具调用未抢占 `IdleController`、夜防 `seek_cover` 无冷却且每 1s 抢占导航、前景 `goto` 在 `mover.release()` 完成前返回，共同导致频繁 `Digging aborted`；② `use_block`/`place_block` 按埋藏方块中心做 LOS 误报遮挡，缺少互动方块自动潜行与朝向/`half` 控制；③ `BuildingService` 未接入会话运行时、悬挑屋檐缺少水平邻格支撑判定且模组方块无属性映射时 `sameBlock` 误判失败；④ `NavigationService` 传整数 `start` 丢失边缘/亚方块坐标，`executePath` 边缘重规划死循环，`entityPenalty` 用 2D 距离把地下洞穴怪当成地面空气墙 | 接入 `ToolExecutionGate` + 显式工作忙态追踪，增加 `NIGHT_COVER_COOLDOWN_MS` 并在忙态抑制夜防；前景 `goto`/`follow` 等待 `releasePromise`；`mineflayer.ts` 改为按点击面做 LOS 检验、互动方块自动潜行及 `facing`/`half` 放置；接入 `createBuildingRuntimeService`、`POST /api/build`、`placeWorkstation`、悬挑波前与水平邻格支撑、模组方块无属性 `sameBlock` 兼容；`pathfinder`/`service` 保留小数起点、支持亚方块/边缘 AABB 吸附并将 `entityPenalty` 改为 3D 距离（垂直 ≥5 格忽略） | `npm run verify`（12/12 模块）+ 实服 `n2-27.yxsjmc.cn:21115` 清拆并重建 221/221 悬挑人字顶木屋（0 缺格、0 错格） |

## 实服运行已知现象（待后续优化）

- 当前工具面未单独提供 `mc_close_window`（已在 `use_block` 时自动关闭残留窗口兜底）。
- 远程服 `mc_dig` 不支持 `allowDrop: false`（由调用方传 `allowDrop: true` 并走近拾取）。
- WebUI 低优先级体验项：网格数字坐标刻度、拖拽超出初始范围后按新视野重拉取、窗口缩放重算 PNG 分辨率、未知 `scopeKey` 返回空场景 200。
