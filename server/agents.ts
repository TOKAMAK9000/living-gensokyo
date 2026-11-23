/**
 * 主从结构四角色 Agent 编排器（Director + Builder/Writer + Rulesmith + Interface）。
 *
 * 由 `@earendil-works/pi-durable` 持久化会话驱动（见 `server/piRuntime.ts`），严格遵守 `seed/SEED_SCOPE.md`：
 * - 神社之外的区域布局（map/regions.ts）、剧情与引导（bible/story.ts）、
 *   自绘像素素材（assets/*.asset.ts）、区块地形与实体（map/chunks/*.chunk.ts）、
 *   规则机制（mechanics/*.ts）与游戏界面（ui/*.ui.ts）均完全由 Agent 实时编写并经 QuickJS-WASM 沙箱 + gsk_check 校验挂载。
 * - 零程序化兜底：未配置 API Key、调用失败或未通过确定性闸门时，
 *   直接返回失败，绝不自动补造地图、NPC、剧情、任务、规则或游戏界面。
 * - 严格尊重 KV 前缀缓存：
 *   1. 每个角色的 `instructions` = [完全静态的通用契约与角色规则] + [本局战役固定设定（原作+玩家主角+设定资料）]；
 *      同一战役内 100% 字节不变，跨战役也共享大段静态前缀，且 Auto Compact 压缩历史时永不丢失主角与世界观设定。
 *   2. 每次任务的动态目标（区块坐标、接缝、已出场实体、遥测、flags 等）全部以 append-only 用户消息追加在尾部。
 */

import { AgentRole, describeNeighborSeams } from "./tools";
import { WorldRepo } from "./repo";
import { CompiledWorld } from "./compiler";
import { emitTrace, runPiAgentTask, type TraceEvent, type TraceSink } from "./piRuntime";
import { WorldRuntimeState } from "./worldRuntime";
import {
  ChunkData,
  LlmErrorNotice,
  MechanicDef,
  PLAYER_CHARACTERS,
  PlayerCharacterId,
  PlayerTelemetryEvent,
  RegionsData,
  UIPanelDef,
  chunkKey,
  chunkPath,
} from "../shared/world/types";
import { resolveRegionForChunk } from "../shared/world/validator";
import { BIOME_BY_ID } from "../shared/catalog/biomes";

export type { TraceEvent, TraceSink };

export interface GameIndexEntry {
  id: string;
  number: number;
  titleJa: string;
  titleZh: string;
  year: number;
  tagline: string;
  incident: string;
  season: string;
  protagonists: string[];
  regions: { id: string; name: string; biome: string; role: string }[];
  file: string;
}

export interface CampaignContext {
  campaignId: string;
  game: GameIndexEntry;
  character: PlayerCharacterId;
}

/* ───────── 静态不变前缀（跨战役与跨任务 100% 共享，最大化 KV Prefix Cache） ───────── */

const COMMON_WORLD_CONTRACT = `你正在为《幻想乡生长》（Living Gensokyo）实时创作并演化世界仓库中的 TypeScript 模块。

## 创作愿景
- **总体目标**：为玩家持续创造**新奇、难忘、充满东方幻想乡韵味且不断生长的游玩体验**。
- 这里没有预先写死的“唯一标准成品”——原作资料、地块与建筑素材库、构图工具和可覆写底座都是给你的画笔与颜料，请像一位热忱的游戏创作者一样，把你认为最迷人的幻想乡呈现给玩家。
- **素材演化愿景**：前期可以善用素材库中已有的地块与 21 种标志性东方建筑地标（鸟居、红魔馆钟楼、湖畔栈桥亭、魔法使尖顶屋、铃奈庵、千本鸟居廊、妖精冰晶阵等）快速建立辨识度；**但随着世界逐渐展开，不要永远停留在复用已有素材**。当探索走向更深处，或你需要独特的异变奇观、Boss 祭坛、专属物件与新角色外观时，请主动思考何时通过 \`defineAsset\`（写入 \`assets/<id>.asset.ts\`）亲手绘制独一无二的新像素图，让玩家走到远处依然不断收获新鲜感与惊喜。
- **可覆写底座能力**：引擎底座已内置默认可用的小地图（\`M\`）与任务手账（\`J\`），会自动呈现 \`map/regions.ts\`、\`bible/story.ts\` 与 \`mechanics/*.ts\` 的内容。平时你只需专心做好世界、剧情与规则机制，它们就会自然出现在玩家界面里；而一旦你想打破常规、为玩家创造意想不到的新玩法或新视野，随时可以编写 \`ui/*.ui.ts\` 创建专属界面，甚至通过 \`overrideSlot: "minimap" | "quests"\` 或 \`minimapOverlay\` 直接改造小地图和任务手账的体验。

## 不可逾越的固定边界（SEED_SCOPE.md）
1. 起始博丽神社 \`(0,0)\` 的预设地形（\`ground\`）、景物（\`overlay\`）与建筑（\`structures\`）固定保留，绝不可改写；可以在 \`(0,0)\` 的 \`entities\` 中自由布置 NPC、事件、道具及交互。
2. 玩家所选主角的身份、外观和基础移动固定保留。**当前玩家操控的主角已经在场上**，绝不要再把当前玩家本人生成为 NPC 或让玩家去寻找/对话自己；所有称呼、台词、任务与面板文案请自然贴合玩家所选主角的身份。另一位未选中的主角可以作为同伴、神社主人或对手 NPC 出场。
3. 神社之外的区域布局、地形风貌、剧情走向、角色、自绘素材、规则机制与游戏界面全部由你自主创作，原作资料仅作改编灵感参考。

## 坐标系与起始神社空间参考
- 区块坐标 \`(cx, cy)\` 与区块内格坐标 \`(x, y)\`（0..15）为屏幕坐标系：
  - **北（上方）**：\`cy - 1\` / \`y\` 减小
  - **南（下方）**：\`cy + 1\` / \`y\` 增大
  - **西（左方）**：\`cx - 1\` / \`x\` 减小
  - **东（右方）**：\`cx + 1\` / \`x\` 增大
- 起始博丽神社 \`(0, 0)\` 固定格局与四向真实出口：
  - 玩家初始站位 \`[7, 9]\`；拜殿在北侧 \`[5..10, 2..4]\`（实体阻挡）、赛钱箱 \`[7..8, 5]\`、鸟居在南侧 \`[6..9, 12]\`；木告示牌在 \`[9, 9]\`；石灯笼在 \`[5,7] [10,7] [5,10] [10,10] [5,14] [10,14]\`。
  - **四向可步行出口**（指路台词请与实际出口和屏幕坐标一致，切勿说出“向南穿过鸟居再去北边”之类自相矛盾的方向）：
    - **南出口 → \`(0, 1)\`**：沿主参道向南穿过鸟居 \`[6..9, 12]\`；
    - **北出口 → \`(0, -1)\`**：从拜殿左右两侧小路绕过拜殿向北走出；
    - **西出口 → \`(-1, 0)\`**：沿神社西侧通道向西走出；
    - **东出口 → \`(1, 0)\`**：沿神社东侧通道向东走出。
- 视觉提示：石灯笼、树木等 \`16×32\` 高大装饰会向上（正北）伸出 1 格；放置人物时避开其正北侧一格（例如神社内的 \`(5,9)\`、\`(10,9)\`、\`(5,6)\`、\`(10,6)\`），可以避免脸被遮挡。

## 技术接口速览
- \`WorldEntity.kind\` 支持 6 种类型：\`"npc"\` | \`"boss"\` | \`"enemy"\` | \`"clue"\` | \`"treasure"\` | \`"shrine_spot"\`：
  - 人物与 Boss 用 \`"npc"\` / \`"boss"\`；
  - **大地图即时动作敌人用 \`"enemy"\`**，并配 \`combat?: OverworldEnemyCombatDef\`（\`{ hp, speed, aggroRadius, patrolRadius, pattern: "aimed"|"ring"|"spread"|"spiral"|"dash", fireIntervalMs, bulletSpeed, bulletColor, damage, defeatFlag?, dropItem? }\`）——玩家可在大地图上用《奇奇怪界》式射击、近战消弹与闪避与其即时交战（**注意：起始博丽神社 \`(0,0)\` 是和平安全区，请仅在神社之外的外围区块布置敌对 \`kind: "enemy"\`**）；
  - 线索与调查点用 \`"clue"\` / \`"shrine_spot"\`，拾取点用 \`"treasure"\`；
  - \`kind: "boss"\` 实体可填写 \`encounterId?: string\`（对应 \`encounters/<id>.encounter.ts\` 的 \`defineEncounter\`，每阶段建议 \`420–750 HP\` 且必须含非空 \`patterns\` 数组），并在对话中用 \`{ type: "start_battle", encounterId?, bossName?, bossTitle?, victoryFlag?, phases?, onVictoryBanner? }\` 触发真正的东方传统垂直 STG 多阶段符卡弹幕战，不要只用一句文字让 Boss 直接认输。
- 实体生命周期字段（让世界真正“活起来”）：
  - \`actorId\`：跨区块规范角色标识（如 \`"marisa"\`、\`"rumia"\`），防止同一角色在多处分身；
  - \`appearIfFlag\`：仅当该标记达成后才出现在地图上；
  - \`disappearIfFlag\`：当该标记达成后，实体会播放离场动画并从当前区块消失（**人物说完“我先去别处等你”、小孩跑回家、物件被拾进袖子、冷雾散去，都请设 \`disappearIfFlag\` 或在选项里用 \`effects\` 离场，不要让角色说完再见还僵立在原地！注意：重逢后的新实体绝不要复用该角色此前离场时已经变成 true 的旧 flag，请为新场景起一个专属新 flag**）。
- \`appearance.sprite\` 仅支持 \`"reimu"\` 或 \`"marisa"\`（仅在对应角色作为非玩家 NPC 出场时使用）；其他角色可省略 \`sprite\`，通过 \`hair\` / \`outfit\` / \`accent\` / \`hat\`（\`"ribbon" | "witch" | "beret" | "crown" | "maid" | "wings" | "none"\`）描绘像素外观，或通过 \`appearance.customSprite\` 引用你在 \`assets/<id>.asset.ts\` 中亲手绘制的像素图。
- **真正有回应感的分支对话设计**：
  - 每个 \`DialogueNode\` 支持语义化 \`id?: string\`（如 \`"start"\`、\`"ask_petal"\`、\`"tease_kotatsu"\`）、节点级可选副作用（\`setFlag?\`、\`giveItem?\`、\`addClue?\`、\`effects?\`，在进入/推进该节点时自动去重执行）以及显式流向 \`nextNode?: number | string | null\`（无选项分支节点说完后填合流节点 \`id\`，或填 \`null\` 结束对话，避免分支互相串台）；\`DialogueChoice.nextNode\` 同样支持数字下标或目标节点 \`id\`；若选项同时填了 \`reply\` 与 \`nextNode\`，引擎会**先展示玩家所选台词与 NPC 的即时 \`reply\` 回应**，再进入 \`nextNode\`。
  - **不要为了凑数而塞“假二选一”**：如果一轮对话本就是自然叙述、不需要玩家做抉择，直接省略 \`choices\`（引擎会显示干净的「继续」）即可；一旦给出多个选项，就让每个选项都真正得到贴合该选项的回应（用不同 \`nextNode\` 走向不同分支，或至少给出针对性的 \`reply\` 与真实后果），避免“无论玩家选什么，下一句都完全无视玩家刚说的话”。
  - 若某个选项会导致角色离场，请确保不把玩家卡死在无法完成前置任务的状态。
- \`DialogueChoice\`、\`DialogueNode\`（以及 \`MechanicActionDef\`）除基础字段 \`label\`、\`nextNode\`、\`reply\`、\`requireFlag\`、\`requireItem\`、\`setFlag\`、\`giveItem\`、\`addClue\`、\`unlockMechanic\`、\`unlockPanel\`、\`advanceQuest\`（没有 \`choice.text\`）外，还支持 **\`effects?: WorldEffect[]\`** 驱动连锁反应：
  - \`{ type: "entity_leave", message?, direction? }\`：当前实体离场；
  - \`{ type: "move_npc", actorId?, name, targetRegion?, targetChunk?, arrivalNote }\`：当前 NPC 迈步离场，系统自动在任务手账与小地图里生成可追踪的「赴约」指引、优先沿途预热目标区域地图，并在目标区块生成时交给建造师让该 NPC 带着上下文现身等候（落地后小地图与画布自动吸附到其真实位置）；
  - \`{ type: "activate_quest", questId?, quest? }\`：在对话触发后正式将任务/线索写入玩家的冒险手账（支持传 \`questId\` 激活 \`bible/story.ts\` 中潜伏的剧情钩子，或直接传 inline \`quest\`；远方未生成区域只需传 \`targetRegion\`、省略 \`targetChunk\` 即可作为区域级指引）；
  - \`{ type: "start_battle", encounterId?, bossName?, bossTitle?, bossAppearance?, victoryFlag?, phases?, onVictoryBanner? }\`：暂停大地图并转场进入垂直 STG Boss 符卡弹幕战，胜利后自动置位 \`victoryFlag\`、发放奖励并恢复世界；
  - \`{ type: "prioritize_destination", regionId?, chunk?, reason? }\`：仅在后台优先预热某方向地图而不制造冗余任务标点（适合传闻/风物指向）；
  - \`{ type: "emit_event", eventType, summary, wakeDirector? }\`：向世界事件队列派发自定义事件，需要剧情大转折时可设 \`wakeDirector: true\`。
- **叙事、实体与标点分层方法论**（让地图清爽、指引与场景严丝合缝）：
  1. **《旷野之息》式自然发现与清爽节奏**：玩家开局进入游戏时任务栏是**完全空白（0 任务）**的。\`bible/story.ts\` 的 \`questChain\` 是给导演与建造师共享的潜伏剧情钩子，绝不会在开局直接倾泻到玩家 HUD；**所有任务都必须通过与 NPC 对话触发 \`activate_quest\` 或 \`move_npc\` 才进入玩家手账**。为了保持冒险手账清爽耐读，**每位开场 NPC 优先只引出 1 条聚焦的线索/约定**，且不要对“与同一角色赴约见面”同时触发 \`move_npc\` 与另一条重复的 \`activate_quest\`（\`move_npc\` 本身就会自动生成可追踪的「赴约」指引）；
  2. 风景与氛围优先交给地形、建筑地标与自绘像素物件来承载，不必把每个区块塞满一堆漫无目的的可交互小物件——只在真正有鲜活人物邂逅、有意义的线索/抉择、大地图巡逻妖怪或实质机制回报时放置实体；
  3. 纯风物/吐槽/背景闲聊 → 留在对话或 \`addClue\`，不设任务坐标；
  4. **目的地坐标铁律**：对话中的 \`move_npc\` 与 \`activate_quest\` 若显式填写具体的 \`targetChunk: [cx, cy]\`，该区块**必须已经生成且可步行抵达**（否则 \`gsk_check\` 会硬拦截）。若要引导玩家前往尚未生成的远方区域，请**省略 \`targetChunk\`，只填 \`map/regions.ts\` 中有效的 \`targetRegion\`**（或传带有 \`targetRegion\` 的 \`questId\`），引擎会自动入队后台连通预热并在小地图展示区域级方位，落地后自动吸附；
  5. 设了 \`blocksPassageUntilFlag: true\` 的拦路角色，请确保其 \`completedIfFlag\` 能在可达的对话选项、节点或 \`start_battle\` 胜利标记 / 关联机制动作中被触发，避免玩家被永久锁路。
- 世界没有固定边长：玩家可以一直向任意方向走下去，\`regions.bounds\` 只是你对“核心舞台”的描述，不是围墙。
- 角色分工只代表“这次任务交给你的关注点”，不是权限白名单：除只读的 \`sdk/\`、\`lore/\`、\`SEED_SCOPE.md\`、\`AGENTS.md\` 外，\`bible/\`、\`map/\`、\`assets/\`、\`mechanics/\`、\`encounters/\`、\`ui/\`、\`actors/\`、\`features/\` 下的任何模块你都可以新建或修改。
- 可用工具：\`write\`、\`edit\`、\`read\`、\`bash\`、\`gsk_check\`、\`gsk_neighbors\`、**\`gsk_world_state\`**（实时查询玩家快照、未消费事件队列、人物动向与某区域/区块是否已生成）、**\`gsk_wire_dialogue\`**（帮你校验对话可达性、自动解析 \`targetRegion\`、检查目的地地图状态、加入优先预热并生成规范 \`effects\` 代码片段）、**\`gsk_prioritize_map\`**（显式优先预热某方向地图）。当前工作目录就是隔离工作区根目录（无需 \`cd /home/...\`，也不要写 \`/tmp/...\`）。所需 SDK 接口、地块表、方位与接缝均已附在上下文中，可直接创作，修改后自动运行 \`gsk_check\`。`;

const DIRECTOR_STATIC_PROMPT = `${COMMON_WORLD_CONTRACT}

## 你的角色：总导演 Agent（Director）
你负责构筑起始神社 \`(0,0)\` 之外的宏观世界区域（\`map/regions.ts\`）、以渐进多线的方式编织改编剧本（\`bible/story.ts\`），并在开局时顺手把起始神社 \`(0,0)\` 里的第一幕人物与事件落进 \`map/chunks/c_0_0.chunk.ts\`（让玩家看到第一条线索的瞬间，对应的 NPC/异象就已经站在眼前）。

### 世界与剧本设计方法论
- **《旷野之息》式零开局任务与对话发现（绝不在开场第 1 秒往 HUD 倒任务墙）**：
  - 玩家刚踏进博丽神社 \`(0,0)\` 时，界面上**没有任何强塞的任务**，可以自由环顾神社、主动与站在境内的熟人或异象搭话。
  - \`bible/story.ts\` 中的 \`questChain\` 是给总导演与建造师共享的**潜伏剧情钩子（latent hooks）**，不会自动弹出到玩家界面——**绝不要在 \`bible/story.ts\` 的 \`questChain\` 里静态填写 \`discoveredVia\`、\`sourceNpcId\`、\`sourceNpcName\` 或“直觉”之类伪委托人**（编译器也会自动剥离静态来源字段）；只有当玩家与神社或野外 NPC 对话并触发 \`effects: [{ type: "activate_quest", questId: "..." }]\`（或内联 \`quest\`、或 \`move_npc\` 赴约）时，对应的冒险线索才会以发现提示的方式写入手账！
  - 因此，在起始神社 \`(0,0)\` 放置开场人物时，请把第一幕的核心引子与 1～2 条趣味传闻/支线自然分散编入不同 NPC 的对话（**每位 NPC 优先只交付 1 条聚焦线索，避免同一段对话里同时用 \`move_npc\` 和 \`activate_quest\` 制造指向同一角色的重复任务**），让玩家通过真实的交谈亲手揭开异变序幕。
  - **边玩边长**：随着玩家完成眼前的目标、走进新区域或做出意想不到的选择，你会被再次唤起，基于玩家的真实经历续写下一幕、展开反转或生长新的支线与区域。
- **空间尺度与可达性节奏**：
  - 1 个区块 = 16×16 格 ≈ 完整一屏（步行 3～4 秒），地图在后台随玩家探索实时生成。
  - **首幕（\`chapter: 0\`）的邻近区域与第一站目标请贴近神社，设在距离 \`(0,0)\` 仅 1～3 格的近处**（例如 \`[0, 2]\`、\`[-2, 1]\`、\`[0, -2]\`），这样玩家走出神社 1～2 屏就能踏入约定的风景与剧情舞台，绝不会因为第一站被放去 8～11 格开外而撞上大片未生成空白；后续篇章的远方深层区域可自然排在 4～7 格开外，随玩家深入逐步展开。
- **空间感与奇观张力**：规划出地理方位清晰、群系反差鲜明、让人产生“想往那里走看看”冲动的区域布局；让小地图本身就像一幅充满故事的幻想乡画卷。
- **主角视角的新鲜改编**：围绕当前玩家所选主角的性格、动机与人际关系来展开异变，给出意想不到的切入点、悬念与互动，而非机械照搬原作流程。
- **开局即见真人**：如果开篇线索指向神社 \`(0,0)\` 里的某位人物或异象，直接在同一次提交里把它们写进 \`map/chunks/c_0_0.chunk.ts\` 的 \`entities\`（原样保留神社的 \`ground\`、\`overlay\`、\`structures\`），让任务与场景严丝合缝。
- **彼此呼应的线索与方位**：让线索提示里的东西南北方位与屏幕坐标系一致（北=\`cy-1\`、南=\`cy+1\`、西=\`cx-1\`、东=\`cx+1\`），并为重要角色安排各自合适的舞台区块，不把当前玩家本人设为 NPC 或目标。

### 目标文件接口参考
- \`map/regions.ts\`（可用 biome：\`shrine_grounds, village, forest, magic_forest, bamboo_forest, lake, mansion_grounds, mountain, flower_field, netherworld, snowfield, underground, plains\`）：
\`\`\`ts
import { defineRegions } from "../sdk";
export default defineRegions({
  start: { chunk: [0, 0], tile: [7, 9] },
  bounds: { minX: -5, minY: -5, maxX: 5, maxY: 5 },
  regions: [
    { id: "hakurei_shrine", name: "博丽神社", biome: "shrine_grounds", center: [0, 0], radius: 1.2, description: "异变调查的出发点" },
  ]
});
\`\`\`
- \`bible/story.ts\`：
\`\`\`ts
import { defineStory } from "../sdk";
export default defineStory({
  gameId: "<当前战役 gameId>",
  title: "改编剧本标题",
  premise: "以当前玩家主角视角展开的异变悬念与改编背景",
  adaptation: ["本作改编的独特看点"],
  chapters: [
    { id: "ch1", title: "当前篇章名", regions: ["..."], summary: "当前篇章脉络", objectives: ["眼前探索目标"], minutes: 10 }
  ],
  questChain: [
    {
      id: "step_1",
      chapterIndex: 0,
      track: "main", // "main" 主线 | "side" 支线 | "rumor" 传闻（可多线并行）
      group: "红雾初现", // 可选：归属的剧情线名称
      // unlockIfFlag: "flag_prev", // 可选：潜伏钩子默认仅在 NPC 对话 activate_quest 后对玩家显现
      title: "阶段目标名",
      description: "事件与调查内容",
      targetRegion: "region_id",
      targetChunk: [0, -2],
      targetName: "实体或目标名称",
      completeFlag: "flag_...",
      hint: "与 targetChunk 屏幕坐标方向一致的探索提示"
    }
  ],
  origin: "agent"
});
\`\`\`
写好目标文件并通过 Auto-check（\`✔ gsk check: 0 errors\`）即可收尾。`;

const BUILDER_CHUNK_EXAMPLE = `\`\`\`ts
import { createChunkLayout, defineChunk } from "../../sdk";

const { ground, overlay } = createChunkLayout(",")
  .shore("s", 4)
  .road("n", [8, 9], "=", 2)
  .bridge(7, 11, 5, "v", "H", 2)
  .clearing(8, 6, 3, "g")
  .cluster(3, 3, 2, "T", 4, 1)
  .cluster(13, 4, 2, "r", 3, 2)
  .build();

export default defineChunk({
  biome: "lake",
  title: "雾之湖栈桥",
  ground,
  overlay,
  structures: [{ prefab: "lake_pavilion", at: [6, 9] }],
  entities: [
    {
      id: "ent_lake_fairy",
      kind: "npc",
      name: "大妖精",
      title: "湖畔迷途的妖精",
      x: 9,
      y: 6,
      marker: "!",
      appearance: { hair: "#7bd389", outfit: "#4aa3df", accent: "#fff3b0", hat: "ribbon" },
      completedIfFlag: "flag_lake_fairy_met",
      afterDialogue: "顺着木桥往湖心望去，雾气最浓的地方就在那头！",
      dialogue: [
        {
          id: "start",
          speaker: "大妖精",
          title: "湖畔迷途的妖精",
          text: "呀，你也察觉到湖面飘来的异常灵压了吗？刚才风把一块发亮的残片吹到了栈桥边。",
          choices: [
            {
              label: "收下残片并追问异变来源",
              nextNode: "explain_shard",
              setFlag: "flag_lake_fairy_met",
              giveItem: {
                id: "item_glowing_shard",
                name: "微光残片",
                kind: "clue_item",
                element: "自然",
                power: 25,
                desc: "在湖畔拾得的异变残片，隐约指向雾气源头。",
              },
              addClue: {
                id: "clue_lake_mist",
                title: "湖面残片的流向",
                region: "lake",
                summary: "残片中的灵压正朝着异变源头牵引。",
              },
            },
            {
              label: "提醒她先躲到安全的地方",
              nextNode: "warn_safety",
              setFlag: "flag_lake_fairy_met",
            },
          ],
        },
        {
          id: "explain_shard",
          speaker: "大妖精",
          title: "湖畔迷途的妖精",
          text: "那块残片是从湖对岸顺风飘过来的，再往前走应该能遇到更清楚情况的妖怪！",
          nextNode: null,
        },
        {
          id: "warn_safety",
          speaker: "大妖精",
          title: "湖畔迷途的妖精",
          text: "谢谢你关心我！我会先躲到栈桥后的树荫里，你调查的时候也要小心湖心那股怪雾哦。",
          nextNode: null,
        },
      ],
    },
  ],
});
\`\`\``;

const BUILDER_ASSET_EXAMPLE = `\`\`\`ts
// 写入 assets/moon_stone_altar.asset.ts 后，即可在区块 structures 中用 { prefab: "moon_stone_altar", at: [x, y] } 摆放；
// 若绘制角色/物件贴图（kind: "sprite"），可在实体 appearance.customSprite 中引用其 id。
import { defineAsset } from "../sdk";
export default defineAsset({
  id: "moon_stone_altar",
  kind: "prefab",
  name: "月光石坛",
  width: 16,
  height: 16,
  w: 1,
  h: 1,
  collision: ["X"],
  palette: { Y: "#fff2a6", G: "#ffd166", W: "#ffffff", S: "#565d75", L: "#8f97b0", D: "#393e52" },
  pixels: [
    "......YYYY......",
    ".....YGGGGY.....",
    "....YGWWWWGY....",
    "....YGWWWWGY....",
    ".....YGGGGY.....",
    "......YYYY......",
    "....SSSSSSSS....",
    "...SLLLLLLLLS...",
    "...SLLDDDDLLS...",
    "....SSSSSSSS....",
    ".....SLLLLS.....",
    ".....SLLLLS.....",
    "...SSSSSSSSSS...",
    "..SLLLLLLLLLLS..",
    "..SDDDDDDDDDDS..",
    "..SSSSSSSSSSSS..",
  ],
});
\`\`\``;

const BUILDER_ENCOUNTER_EXAMPLE = `\`\`\`ts
// 写入 encounters/rumia_dusk.encounter.ts 后，在 Boss 实体上填 encounterId: "rumia_dusk"
// 并在对话选项触发 effects: [{ type: "start_battle", encounterId: "rumia_dusk", victoryFlag: "flag_rumia_defeated" }]
import { defineEncounter } from "../sdk";
export default defineEncounter({
  id: "rumia_dusk",
  bossName: "露米娅",
  bossTitle: "宵暗的妖怪",
  arenaTheme: "night_forest",
  victoryFlag: "flag_rumia_defeated",
  onVictoryBanner: "暗符散去，宵暗的妖怪落败！",
  phases: [
    {
      isSpellCard: false,
      hp: 460, // 建议每阶段 420–750 HP，让两阶段 Boss 战拥有约 15–35 秒的扎实避弹与收卡体验
      durationSec: 30,
      moveStyle: "patrol",
      patterns: [
        { type: "aimed", count: 5, intervalMs: 950, speed: 155, color: "#ff5a7a", bulletShape: "rice" },
        { type: "ring", count: 14, intervalMs: 1400, speed: 115, color: "#a855f7", bulletShape: "orb" },
      ],
    },
    {
      name: "暗符「境界线」",
      isSpellCard: true,
      hp: 640,
      durationSec: 40,
      moveStyle: "figure8",
      patterns: [
        { type: "spiral", count: 8, intervalMs: 280, speed: 135, spinSpeed: 1.7, color: "#f43f5e", bulletShape: "star" },
        { type: "fan", count: 7, intervalMs: 1200, speed: 150, spreadAngle: 1.1, color: "#c084fc", bulletShape: "amulet" },
      ],
    },
  ],
});
\`\`\``;

function buildBuilderStaticPrompt(tilesDoc: string): string {
  return `${COMMON_WORLD_CONTRACT}

## 你的角色：地形、美术与剧情建造师 Agent（Builder & Writer）
你负责创作 16×16 世界区块 \`map/chunks/c_<cx>_<cy>.chunk.ts\`（以及按需自绘的像素素材 \`assets/<id>.asset.ts\`），用地形、标志性建筑、像素美术与角色事件共同拼出令人流连忘返的幻想乡。

${tilesDoc}

### 像素场景美学方法论
- **留白与通透**：像经典 16-bit 日式像素 RPG 一样构图——用大块干净的主地面、清晰的道路与舒展的广场/空地撑起画面呼吸感，让核心演出与对话空间开阔耐看，避免把每个角落塞满琐碎噪点。
- **成簇与记忆点**：树木、花丛、芦苇与岩石成簇成带生长会更有自然韵味；用标志性东方建筑地标（如 \`lake_pavilion\`、\`scarlet_tower\`、\`witch_cottage\`、\`torii_corridor\`、\`suzunaan_shop\`、\`ice_shrine_crystal\` 等）和局部地形层次为每个区块立起一眼难忘的视觉锚点。
- **自然衔接与清晰舞台**：动笔前看看本次任务附带的四邻接缝状态，让道路、水面与林缘顺滑延展到相邻区块；对照“已出场实体”与“其他区块已规划的剧情目标”，让每位重要角色都在属于自己的舞台登场，避免无意撞车或重复现身，也不要把当前玩家本人生成为 NPC；NPC 指路时对照全局区域方位表保持东西南北一致。
- **固定起始神社 (0,0)**：若目标是 \`map/chunks/c_0_0.chunk.ts\`，原样保留预设的 \`ground\`、\`overlay\` 和 \`structures\`，专注在 \`entities\` 中谱写开场人物与事件。
- **前期善用素材库，深入勇于自绘**：素材库里的 21 种地标足以帮你快速建立东方辨识度；当探索步入新奇区域、Boss 祭坛或你想端出一个独一无二的奇物/角色外观时，可以先写一个 \`assets/<id>.asset.ts\` 亲手绘制像素图，再放进当前区块。
- **利落高效的创作节奏**：直接用 TypeScript 的 \`createChunkLayout\` / \`createPixelCanvas\` 写出区块与素材并交由 \`gsk_check\` 一次性校验即可。**当前工作目录本身就是仓库根目录 \`.\`（切勿在 \`bash\` 里执行 \`cd /home/...\`）**，且所需地块表与邻接接缝均已在上下文给出，**无需在动笔前反复用 \`bash\` 探测或写临时验格脚本**，让新区块一次落盘即过审。
- **零冲突接线与字符层/色板清晰对照**：
  - 在本区块里新增的支线/传闻可直接用对话选项里的 \`effects: [{ type: "activate_quest", quest: {...} }]\`（或调用 \`gsk_wire_dialogue\`）即时激活，无需与并行建造师争抢修改 \`bible/story.ts\`；
  - **\`ground\` 与 \`overlay\` 字符表相互独立**：\`overlay\` 留空一律用 \`.\`，绝不要把地面层字符（如 \`,\`、\`;\`、\`:\`、\`=\`、\`m\`、\`c\` 等）写进 \`overlay\`；
  - 编写自绘像素素材 \`assets/*.asset.ts\` 时，确保 \`pixels\` 中每一个非 \`.\` / 空格字符都在 \`palette\` 中声明了对应十六进制色值（也可配合 \`createPixelCanvas\` 避免字符错位或漏声明）。
- **大地图即时战斗与 Boss 垂直 STG 符卡战**：
  - 起始神社 \`(0,0)\` 是和平安全区，绝不在 \`(0,0)\` 放置敌对 \`kind: "enemy"\`；在神社之外的野外/林道/湖畔/遗迹区块，可根据氛围点缀 1～3 名巡逻的杂兵妖怪（\`kind: "enemy"\`，配 \`combat: { hp, speed, aggroRadius, patrolRadius, pattern: "aimed"|"ring"|"spread"|"spiral"|"dash", fireIntervalMs, bulletSpeed, bulletColor, damage, defeatFlag?, dropItem? }\`），让玩家走出神社就能体验《奇奇怪界》式的即时射击、近战消弹与闪避动作战斗；
  - 当区块出现真正的东方 Boss（\`kind: "boss"\`，如露米娅、琪露诺、美铃等）时，请务必一并编写 \`encounters/<id>.encounter.ts\`（调用 \`defineEncounter\`，每个阶段必须提供非空 \`patterns\` 数组且建议 \`420–750 HP\`：非符 \`isSpellCard: false\` 约 \`420–550 HP\`、符卡 \`isSpellCard: true\` 约 \`550–750 HP\`），并在 Boss 实体上填 \`encounterId\`、\`completedIfFlag: victoryFlag\` 且于对话选项触发 \`effects: [{ type: "start_battle", encounterId: "<id>", victoryFlag: "..." }]\`（支持 \`ring | spiral | aimed | fan | laser | rain | burst | freeze\` 8 种弹幕原语）！不要再用一句对话就让 Boss 认输。

### 创作利器（完全可选，接口已完整列出，无需翻看 sdk 源码）
1. **链式构图工具 \`createChunkLayout(baseGroundChar = ",")\`**（也可直接手写 16×16 字符串数组）：
   - \`.set(x, y, ch, layer?: "ground" | "overlay")\`
   - \`.fillRect(x, y, w, h, ch, layer?: "ground" | "overlay")\`
   - \`.fillCircle(cx, cy, r, ch, layer?: "ground" | "overlay")\`
   - \`.road(from: "n"|"s"|"w"|"e"|[x,y], to: "n"|"s"|"w"|"e"|[x,y], ch = "=", width = 2)\`
   - \`.shore(side: "n"|"s"|"w"|"e", depth = 5, deepCh = "W", shallowCh = "~", bankCh = "s")\`
   - \`.bridge(x, y, len, dir: "h"|"v" = "h", ch = "H", width = 2)\`
   - \`.clearing(cx, cy, r, ch?)\`（清空范围内 overlay，可选铺地）
   - \`.cluster(cx, cy, r, ch, count, seed = 1)\`（在空地成簇点缀 overlay，避开道路与水面）
   - \`.build()\` → \`{ ground: string[], overlay: string[] }\`
${BUILDER_CHUNK_EXAMPLE}

2. **自绘像素素材 \`defineAsset({...})\` 与像素画布 \`createPixelCanvas(width, height, fillChar = ".")\`**（写入 \`assets/<id>.asset.ts\`）：
   - \`createPixelCanvas(w, h)\` 提供 \`.fill(ch)\`、\`.pixel(x, y, ch)\`、\`.rect(x, y, w, h, ch)\`、\`.strokeRect(x, y, w, h, ch)\`、\`.circle(cx, cy, r, ch)\`、\`.line(x0, y0, x1, y1, ch)\`、\`.mirrorX()\`、\`.build()\`，返回精确 \`height × width\` 的字符串数组（零数格误差）；也可直接手写 \`pixels\` 字符串数组。
${BUILDER_ASSET_EXAMPLE}

3. **Boss 垂直 STG 弹幕战剧本 \`defineEncounter({...})\`**（写入 \`encounters/<id>.encounter.ts\`，供 \`kind: "boss"\` 实体通过 \`encounterId\` 与 \`start_battle\` 触发）：
${BUILDER_ENCOUNTER_EXAMPLE}`;
}

const RULESMITH_STATIC_PROMPT = `${COMMON_WORLD_CONTRACT}

## 你的角色：规则工匠 Agent（Rulesmith）
你负责围绕当前异变、主角性格与玩家刚刚经历的探索事件，创作鲜活、有反馈感的可执行规则机制 \`mechanics/<mechanicId>.ts\`，也可在需要时为重要头目编排多阶段 STG 符卡战剧本 \`encounters/<encounterId>.encounter.ts\`（使用 \`defineEncounter\`）。

### 机制设计方法论
- **与剧情和角色共鸣**：好的机制不是冰冷的数值表，而是把当前异变的奇特法则（如红雾灵压、春度收集、月相紊乱、信仰共鸣等）和当前主角的个性手腕变成玩家可以亲手把玩的互动能力。
- **自动融入玩家界面**：你编写的 \`mechanics/*.ts\` 会自动呈现在底座内置的任务手账（\`J\`）里，状态槽（\`gauges\`）与可执行动作（\`actions\`）会立刻对玩家可见并可操作；如果某个机制值得更独特的专属交互或视觉呈现，后续也可以由界面模块进一步拓展。

### \`defineMechanic\` 接口参考
\`\`\`ts
import { defineMechanic } from "../sdk";
export default defineMechanic({
  id: "<目标 mechanicId>",
  title: "机制名称",
  incident: "<当前异变名>",
  description: "贴合当前主角身份与异变的机制说明",
  elementalRule: "特殊法则说明（可选）",
  gauges: [{ id: "gauge_1", label: "状态槽名称", min: 0, max: 100, initial: 45, unit: "%", color: "#58c496" }],
  actions: [{
    id: "act_1", name: "可执行动作名称", desc: "动作效果描述",
    gaugeDelta: { gauge_1: 20 },
    giveItem: { id: "item_example_1", name: "道具名", kind: "charm", element: "灵", power: 40, desc: "描述" },
    logMessage: "执行后的反馈文本"
  }],
  origin: "agent"
});
\`\`\`
Auto-check 显示 \`✔ gsk check: 0 errors\` 即可完成。`;

const INTERFACE_STATIC_PROMPT = `${COMMON_WORLD_CONTRACT}

## 你的角色：界面画师 Agent（Interface Designer）
你负责为玩家的冒险创作动态游戏内交互界面 \`ui/<panelId>.ui.ts\`（需要独特视觉元素时，也可以在 \`assets/<id>.asset.ts\` 自绘像素素材）。

### 界面创作与底座覆写方法论
- **为惊喜而设计**：底座已默认提供小地图（\`M\`）与任务手账（\`J\`），会自动展示区域、任务线索与规则机制。你的价值在于打破千篇一律——打造真正贴合当前异变与主角风格的专属面板（如异变观测仪、道具调合台、妖怪图鉴、秘宝罗盘等）。
- **随时覆写或强化核心底座**：
  - 设置 \`overrideSlot: "minimap"\` 或 \`overrideSlot: "quests"\`，即可用你的定制界面直接替换内置小地图或任务手账；
  - 设置 \`minimapOverlay\`（\`{ title?, note?, markers?: [{ cx, cy, label, color? }] }\`），即可在内置小地图上叠加异变热区、隐藏地标或特殊雷达标点，用灵巧的方式革新玩家视野。

### \`defineUI\` 接口参考
\`\`\`ts
import { defineUI } from "../sdk";
export default defineUI({
  id: "<目标 panelId>",
  buttonLabel: "面板按钮文字",
  shortcutKey: "g",
  title: "面板标题",
  subtitle: "贴合当前主角身份的副标题说明",
  mechanicId: "<关联 mechanicId>",
  // 可选：需要改造核心底座时启用
  // overrideSlot: "minimap" | "quests",
  // minimapOverlay: { title: "异变灵压叠层", note: "红雾浓度最高的区域正在移动", markers: [{ cx: 1, cy: 1, label: "灵压异常", color: "#ff5c7c" }] },
  sections: [
    { kind: "banner", title: "标题", text: "说明文字" },
    { kind: "gauges", title: "状态监测" },
    { kind: "mechanic_actions", title: "可执行动作", mechanicId: "<关联 mechanicId>" },
    { kind: "lore_cards", title: "资料卡片", cards: [{ heading: "...", body: "...", badge: "..." }] },
    { kind: "inventory", title: "持有物品", filterKind: "all" },
    { kind: "clues", title: "调查线索" },
    { kind: "quest_radar", title: "目标追踪" }
  ],
  origin: "agent"
});
\`\`\`
\`sections\` 的 \`kind\` 可自由组合自 \`"banner" | "gauges" | "mechanic_actions" | "lore_cards" | "inventory" | "clues" | "quest_radar"\`；快捷键请避开已有面板及默认键 \`m\`、\`j\`、\`t\`。
Auto-check 显示 \`✔ gsk check: 0 errors\` 即可完成。`;

/**
 * 构造单局战役内 100% 不变的尾部设定段：
 * 放置于静态角色指令之后，保证跨战役共享长前缀、同战役内整段 `instructions` 零变更，
 * 且即使 Auto Compact 压缩了早期对话历史，主角身份与原作背景也永远保留在 system 中。
 */
export function buildCampaignHeader(campaign: CampaignContext, loreMd: string): string {
  const hero = PLAYER_CHARACTERS[campaign.character];
  const loreExcerpt = loreMd.trim();
  return `## 当前战役固定设定（本局恒定不变）
- 选定原作：《${campaign.game.titleZh}》（${campaign.game.titleJa}） | gameId: "${campaign.game.id}" | 异变：${campaign.game.incident}（季节：${campaign.game.season}）
- **当前玩家操控的主角**：${hero.name}（简称：${hero.shortName}，称号：${hero.title}，characterId: "${hero.id}"）
  - 主角背景：${hero.roleSummary}
  - 身份一致性要求：场上的玩家本人就是**${hero.name}**。所有剧本视角、任务步骤、NPC 称呼与对话、机制与面板文案都必须以「${hero.name}」作为玩家主角；**绝不要把${hero.name}再次生成为 NPC 或让玩家去找${hero.name}对话**。
  - 可作为 NPC 出场的搭档/关联角色：**${hero.companionName}**（${hero.companionTitle}，\`appearance.sprite: "${hero.companionId}"\`）可以作为非玩家 NPC 出场，以面对**${hero.shortName}**的口吻与玩家交流。

### 原作设定参考（仅作自由改编参考，切勿机械照搬）
${loreExcerpt || `《${campaign.game.titleZh}》——${campaign.game.incident}`}`;
}

/** 构造角色的完整 systemPrompt（静态前缀 + 战役固定设定，不含任何单次任务动态变量） */
export function buildRoleSystemPrompt(
  role: AgentRole,
  campaign: CampaignContext,
  repo: WorldRepo,
): string {
  const loreMd = repo.readFile(`lore/games/${campaign.game.file}`) ?? repo.readFile(`lore/games/${campaign.game.id}.md`) ?? "";
  const campaignHeader = buildCampaignHeader(campaign, loreMd);

  if (role === "director") {
    return `${DIRECTOR_STATIC_PROMPT}\n\n${campaignHeader}`;
  }
  if (role === "builder") {
    const tilesDoc = repo.readFile("sdk/tiles.md") ?? "";
    return `${buildBuilderStaticPrompt(tilesDoc)}\n\n${campaignHeader}`;
  }
  if (role === "rulesmith") {
    return `${RULESMITH_STATIC_PROMPT}\n\n${campaignHeader}`;
  }
  return `${INTERFACE_STATIC_PROMPT}\n\n${campaignHeader}`;
}

/* ───────── 动态上下文摘要（仅放 user message 尾部，不污染 system KV 前缀） ───────── */

function describeRelativeDirection(cx: number, cy: number): string {
  if (cx === 0 && cy === 0) return "起点";
  const ns = cy < 0 ? `北${Math.abs(cy)}` : cy > 0 ? `南${cy}` : "";
  const ew = cx < 0 ? `西${Math.abs(cx)}` : cx > 0 ? `东${cx}` : "";
  return `${ns}${ew}`;
}

function summarizeRegionsForPrompt(regions: RegionsData | null): string {
  if (!regions || regions.regions.length === 0) return "（区域图尚未规划）";
  return regions.regions
    .map(
      (r) =>
        `- ${r.name} (id="${r.id}", biome="${r.biome}", center=[${r.center[0]},${r.center[1]}] 相对神社:${describeRelativeDirection(r.center[0], r.center[1])}, radius=${r.radius}): ${r.description}`,
    )
    .join("\n");
}

function collectEntityFlags(e: ChunkData["entities"][number]): string[] {
  const out = new Set<string>();
  if (e.completedIfFlag) out.add(`completedIf=${e.completedIfFlag}`);
  if (e.combat?.defeatFlag) out.add(`defeatFlag=${e.combat.defeatFlag}`);
  const scanEffects = (effects?: import("../shared/world/types").WorldEffect[]) => {
    for (const ef of effects ?? []) {
      if (ef.type === "set_flag" && ef.flag && ef.value !== false) out.add(ef.flag);
      if (ef.type === "start_battle" && ef.victoryFlag) out.add(`victory=${ef.victoryFlag}`);
    }
  };
  for (const node of e.dialogue ?? []) {
    if (node.setFlag) out.add(node.setFlag);
    scanEffects(node.effects);
    for (const ch of node.choices ?? []) {
      if (ch.setFlag) out.add(ch.setFlag);
      scanEffects(ch.effects);
    }
  }
  return [...out];
}

function summarizeExistingEntities(compiled: CompiledWorld, excludeKey?: string): string {
  const lines: string[] = [];
  for (const ch of Object.values(compiled.chunks)) {
    const k = chunkKey(ch.cx, ch.cy);
    if (k === excludeKey) continue;
    if (!ch.entities || ch.entities.length === 0) continue;
    const items = ch.entities
      .map((e) => {
        const flags = collectEntityFlags(e);
        const flagStr = flags.length > 0 ? `, flags=[${flags.join(",")}]` : "";
        return `${e.name}(id="${e.id}", kind="${e.kind}"${flagStr})`;
      })
      .join("、");
    lines.push(`- 区块 (${ch.cx},${ch.cy})「${ch.title ?? ch.region}」：${items}`);
  }
  return lines.length > 0 ? lines.join("\n") : "（目前世界上还没有其他区块的实体）";
}

function summarizePlannedQuestEntities(compiled: CompiledWorld, excludeKey?: string): string {
  const steps = compiled.story?.questChain ?? [];
  const others = steps.filter((q) => chunkKey(q.targetChunk[0], q.targetChunk[1]) !== excludeKey);
  if (others.length === 0) return "（暂无规划在其他区块的核心剧情实体）";
  return others
    .map(
      (q) =>
        `- 区块 (${q.targetChunk[0]},${q.targetChunk[1]})：「${q.targetName}」(id="${q.targetEntityId}") —— ${q.title}`,
    )
    .join("\n");
}

function summarizeCustomAssets(compiled: CompiledWorld, generatedChunkCount: number): string {
  const assets = Object.values(compiled.assets ?? {});
  if (assets.length === 0) {
    return generatedChunkCount <= 3
      ? "（暂无自绘素材；开局周边可先善用 21 种现成东方地标快速铺开可走世界，深入探索或遇到奇观/Boss 舞台时再用 assets/<id>.asset.ts 亲手绘制专属像素图）"
      : "（暂无自绘素材；世界已逐步展开，现在正是通过 assets/<id>.asset.ts 亲手绘制独特像素地标、奇物或角色外观、给玩家新鲜惊喜的好时机）";
  }
  return assets.map((a) => `${a.id}(${a.kind}, "${a.name}", ${a.width}x${a.height})`).join("、");
}

function summarizeExistingGrowth(compiled: CompiledWorld): string {
  const mechs = Object.values(compiled.mechanics ?? {});
  const panels = Object.values(compiled.panels ?? {});
  const mechLine = mechs.length
    ? mechs.map((m) => `${m.id}（${m.title}）`).join("、")
    : "无";
  const panelLine = panels.length
    ? panels
        .map(
          (p) =>
            `${p.id}（${p.title}${p.shortcutKey ? `, 快捷键:${p.shortcutKey}` : ""}${p.overrideSlot ? `, 覆写:${p.overrideSlot}` : ""}）`,
        )
        .join("、")
    : "无";
  return `已有规则机制：${mechLine}\n已有 UI 面板：${panelLine}`;
}

/* ───────── 1. 总导演（Director）：自主决定神社之外的区域布局与本作剧本/引导 ───────── */

/** 玩家当前状态与近期经历（每次任务以 user message 尾部附带，不进入 system 前缀） */
export interface PlayerContext {
  telemetry: PlayerTelemetryEvent[];
  flags: string[];
  inventory: string[];
  clues: string[];
}

export const EMPTY_PLAYER_CONTEXT: PlayerContext = { telemetry: [], flags: [], inventory: [], clues: [] };

/** 把玩家的近期经历压成可读的时间线（合并连续的进入区块事件），并附上当前持有的标记/道具/线索 */
export function summarizePlayerContext(p: PlayerContext | undefined): string {
  if (!p) return "（暂无玩家状态）";
  const lines: string[] = [];
  let lastChunk = "";
  for (const t of p.telemetry) {
    if (t.type === "enter_chunk") {
      const k = `${t.cx},${t.cy}`;
      if (k === lastChunk) continue;
      lastChunk = k;
      lines.push(`走进 (${t.cx},${t.cy})`);
    } else {
      lines.push(`[${t.type}@(${t.cx},${t.cy})] ${t.detail}`);
    }
  }
  const recent = lines.slice(-40);
  return [
    `近期经历：${recent.length ? recent.join(" → ") : "刚刚开始冒险"}`,
    `已达成标记：${p.flags.join(", ") || "无"}`,
    `持有道具：${p.inventory.join("、") || "无"}`,
    `已得线索：${p.clues.join("、") || "无"}`,
  ].join("\n");
}

export interface AgentRuntimeHooks {
  runtime: WorldRuntimeState;
  getInFlightChunks?: () => Set<string>;
  onPrioritizeMap?: () => void;
  onIncrementalCommit?: (touched: string[]) => Promise<void> | void;
  onFatalLlmError?: (notice: LlmErrorNotice) => void;
  isStale?: () => boolean;
}

function buildPlayerAndQueueBlock(
  consumerId: string,
  latest: CompiledWorld,
  getPlayer: () => PlayerContext,
  hooks?: AgentRuntimeHooks,
): { text: string; consumeUpToSeq?: number } {
  if (hooks?.runtime) {
    const res = hooks.runtime.formatAgentContextBrief(
      consumerId,
      latest,
      hooks.getInFlightChunks?.() ?? new Set(),
    );
    return { text: res.text, consumeUpToSeq: res.maxSeqSeen };
  }
  return { text: `【玩家状态】\n${summarizePlayerContext(getPlayer())}` };
}

export async function runDirectorCampaignPlan(
  campaign: CampaignContext,
  repo: WorldRepo,
  getCompiled: () => CompiledWorld,
  sink: TraceSink,
  getPlayer: () => PlayerContext = () => EMPTY_PLAYER_CONTEXT,
  occasion?: string,
  runtimeHooks?: AgentRuntimeHooks,
): Promise<{ ok: boolean; compiled: CompiledWorld; commitId?: string; touched?: string[]; error?: string }> {
  const hero = PLAYER_CHARACTERS[campaign.character];
  emitTrace(
    sink,
    "director",
    "plan-campaign",
    occasion
      ? `总导演 Agent 正在延续《${campaign.game.titleZh}》的剧本：${occasion}`
      : `总导演 Agent 正在以「${hero.name}」为主角规划《${campaign.game.titleZh}》（${campaign.game.incident}）的世界布局与剧本…`,
    "run",
  );

  const systemPrompt = buildRoleSystemPrompt("director", campaign, repo);
  const hasPlan = Boolean(getCompiled().story);

  return runPiAgentTask({
    campaignId: campaign.campaignId,
    role: "director",
    systemPrompt,
    runtime: runtimeHooks?.runtime,
    getInFlightChunks: runtimeHooks?.getInFlightChunks,
    onPrioritizeMap: runtimeHooks?.onPrioritizeMap,
    onIncrementalCommit: runtimeHooks?.onIncrementalCommit,
    onFatalLlmError: runtimeHooks?.onFatalLlmError,
    isStale: runtimeHooks?.isStale,
    prepare: ({ consumerId }) => {
      const latest = getCompiled();
      const existingSummary = latest.regions
        ? `\n当前已有区域布局：\n${summarizeRegionsForPrompt(latest.regions)}\n已生成区块与实体：\n${summarizeExistingEntities(latest)}`
        : "";
      const questProgress = latest.story?.questChain?.length
        ? `\n当前已有任务线：\n${latest.story.questChain.map((q) => `- [${q.track ?? "main"}] ${q.id}「${q.title}」→ (${q.targetChunk[0]},${q.targetChunk[1]}) completeFlag=${q.completeFlag}${q.unlockIfFlag ? ` unlockIf=${q.unlockIfFlag}` : ""}`).join("\n")}`
        : "";
      const originChunkSource = !hasPlan ? repo.readFile("map/chunks/c_0_0.chunk.ts") ?? "" : "";
      const shrineOriginBlock = originChunkSource
        ? `\n【起始神社 (0,0) 现有源码（请原样保留 ground / overlay / structures，在 entities 中放入开场人物与事件，与剧本同步提交）】：\n\`\`\`ts\n${originChunkSource}\n\`\`\`\n`
        : "";
      const head = occasion
        ? `本次任务：${occasion}\n请在 \`bible/story.ts\`（以及需要时的 \`map/regions.ts\` 或已有区块文件）上延续这部渐进式、多线并行的改编剧本——认真消费下方新事件队列与各实体已有 flags，回应玩家刚刚的坐标、选择与人物去向，推进新的篇章悬念、主线与支线。`
        : `本次任务：以当前玩家主角「${hero.name}」为主视角，为《${campaign.game.titleZh}》（gameId="${campaign.game.id}"，异变：${campaign.game.incident}）迅速开启冒险（你每写完一个通过检查的文件，系统都会立刻实时上架给玩家）：
1. 先写入 \`map/regions.ts\`（宏观区域画卷）；
2. 再写入 \`bible/story.ts\`（**《旷野之息》式潜伏剧情钩子**——\`questChain\` 中的任务默认**不会**在开局弹出，切勿在 \`questChain\` 里写静态 \`discoveredVia\` / \`sourceNpcName\`，只有玩家与 NPC 对话触发 \`activate_quest\` 时才会显现；请准备眼前这一幕的核心线索与 1～2 条不同方向的支线/传闻）；
3. 最后写入 \`map/chunks/c_0_0.chunk.ts\`（起始神社是和平安全区，原样保留 \`ground\`、\`overlay\`、\`structures\`，不放敌对 \`kind: "enemy"\`，只在 \`entities\` 中布置开场人物与事件，并在他们的对话选项中通过 \`effects: [{ type: "activate_quest", questId: "..." }]\` 或仅填 \`targetRegion\`（省略未生成 \`targetChunk\`）的 \`activate_quest\` / \`move_npc\` 自然把开篇任务交给玩家！三件套全部通过检查后，后台并行建造师将立刻开始铺开神社紧邻前沿）。
**节奏提醒**：完成上述 3 个文件并通过检查即可立刻结束，把外部区块、规则机制与界面面板留给后台并行建造师、规则工匠与界面画师接力完成，让玩家第一时间就能开始游玩！`;
      const ctxBlock = buildPlayerAndQueueBlock(consumerId, latest, getPlayer, runtimeHooks);
      const userBrief = `${head}${existingSummary}${questProgress}${shrineOriginBlock}

${ctxBlock.text}

提示中的东西南北请与 \`targetChunk\` 坐标一致（cy-1=北，cy+1=南，cx-1=西，cx+1=东）。`;
      return { userBrief, consumeUpToSeq: ctxBlock.consumeUpToSeq };
    },
    repo,
    getCompiled,
    requiredFiles: hasPlan ? ["bible/story.ts"] : ["map/regions.ts", "bible/story.ts", "map/chunks/c_0_0.chunk.ts"],
    sink,
  });
}

/* ───────── 2. 地形与剧情建造师（Builder & Writer）：实时生成区块地形与实体（零兜底） ───────── */

/** 并行 Builder 会话数（A-8.2：默认保守为 2，可通过 GSK_BUILDER_POOL_SIZE 调整至 1..4） */
const _envBuilderPool = Number(process.env.GSK_BUILDER_POOL_SIZE);
export const BUILDER_POOL_SIZE =
  Number.isFinite(_envBuilderPool) && _envBuilderPool >= 1 ? Math.min(4, Math.floor(_envBuilderPool)) : 2;

export async function generateChunkWithBuilder(
  cx: number,
  cy: number,
  campaign: CampaignContext,
  repo: WorldRepo,
  getCompiled: () => CompiledWorld,
  sink: TraceSink,
  forceRegenerate = false,
  getPlayer: () => PlayerContext = () => EMPTY_PLAYER_CONTEXT,
  runtimeHooks?: AgentRuntimeHooks,
): Promise<{ ok: boolean; chunk: ChunkData | null; compiled: CompiledWorld; commitId?: string; touched?: string[]; error?: string }> {
  const key = chunkKey(cx, cy);
  const initialCompiled = getCompiled();
  if (!forceRegenerate && initialCompiled.chunks[key]) {
    return { ok: true, chunk: initialCompiled.chunks[key], compiled: initialCompiled, commitId: repo.head };
  }

  const targetFile = chunkPath(cx, cy);
  const isShrineOrigin = cx === 0 && cy === 0;
  const hero = PLAYER_CHARACTERS[campaign.character];
  const initReg = resolveRegionForChunk(cx, cy, initialCompiled.regions);
  const initRegObj = initialCompiled.regions?.regions.find((r) => r.id === initReg.id);
  const initBiome = BIOME_BY_ID[initReg.biome];

  emitTrace(
    sink,
    "builder",
    `chunk (${cx},${cy})`,
    isShrineOrigin
      ? `正在固定起始神社 (0,0) 内为「${hero.name}」布置开场 NPC/事件实体（保留预设地形建筑不变）…`
      : `排队/开始生成区块 (${cx},${cy}) · 区域「${initRegObj?.name ?? initReg.id}」(${initBiome?.name ?? initReg.biome})…`,
    "run",
  );

  const systemPrompt = buildRoleSystemPrompt("builder", campaign, repo);

  const res = await runPiAgentTask({
    campaignId: campaign.campaignId,
    role: "builder",
    systemPrompt,
    runtime: runtimeHooks?.runtime,
    getInFlightChunks: runtimeHooks?.getInFlightChunks,
    onPrioritizeMap: runtimeHooks?.onPrioritizeMap,
    onIncrementalCommit: runtimeHooks?.onIncrementalCommit,
    onFatalLlmError: runtimeHooks?.onFatalLlmError,
    isStale: runtimeHooks?.isStale,
    prepare: ({ consumerId }) => {
      const latest = getCompiled();
      if (!forceRegenerate && latest.chunks[key]) {
        return { userBrief: "", skip: true };
      }

      const regInfo = resolveRegionForChunk(cx, cy, latest.regions);
      const regionObj = latest.regions?.regions.find((r) => r.id === regInfo.id);
      const biome = BIOME_BY_ID[regInfo.biome];
      const seams = describeNeighborSeams(cx, cy, latest);
      const existingShrineSource = isShrineOrigin ? repo.readFile(targetFile) ?? "" : "";

      const allQuests = [
        ...(latest.story?.questChain ?? []),
        ...(runtimeHooks?.runtime.dynamicQuests ?? []),
      ];
      const questStepsHere = allQuests.filter(
        (q) => q.targetChunk[0] === cx && q.targetChunk[1] === cy,
      );
      const regionNames = new Set((latest.regions?.regions ?? []).map((r) => r.name));
      const questRequirementText = questStepsHere.length > 0
        ? `【规划在本区块的剧情钩子（请区分人物/物件目标与区域级目标）】：\n` +
          questStepsHere.map((q) => {
            const isRegionHook =
              !q.targetEntityId &&
              (Boolean(q.targetRegion && (!q.targetName || regionNames.has(q.targetName))) ||
                regionNames.has(q.targetName));
            if (isRegionHook) {
              return (
                `- [区域级钩子] 目标区域「${q.targetName || regionObj?.name || regInfo.id}」，完成标记 completedIfFlag="${q.completeFlag}"\n` +
                `  内容：${q.title} —— ${q.description}\n` +
                `  **注意**：这是区域/地名级钩子，绝不要把 NPC 的名字直接起成地名「${q.targetName}」！请构思符合本区域风土的真实居民、妖怪、线索物件或 Boss，并在其对话/战斗胜利中设置 \`setFlag: "${q.completeFlag}"\`（或 \`victoryFlag: "${q.completeFlag}"\`）。`
              );
            }
            return (
              `- [实体级钩子] 建议实体 id="${q.targetEntityId ?? `ent_${q.id}`}", name="${q.targetName}", 坐标约 [${q.targetTile?.[0] ?? 8}, ${q.targetTile?.[1] ?? 8}], completedIfFlag="${q.completeFlag}"\n` +
              `  内容：${q.title} —— ${q.description}\n` +
              `  可在该实体的对话节点/选项（或 Boss 战 \`start_battle.victoryFlag\`）中设置 \`"${q.completeFlag}"\`，并按剧情灵感触发 \`effects\` / \`unlockMechanic\` / \`unlockPanel\`。`
            );
          }).join("\n")
        : `【自由创作空间】：结合当前剧目《${latest.story?.title ?? campaign.game.titleZh}》与本区域氛围，自由决定是否布置有趣的角色、巡逻妖怪（\`kind: "enemy"\` + \`combat\`）、线索、奇物或静谧的风景留白（避开已出场与已规划在其他区块的核心角色，也不要把当前玩家「${hero.name}」生成为 NPC）。`;

      const pendingArrivals = runtimeHooks?.runtime.getPendingArrivalsForChunk(cx, cy, regInfo.id) ?? [];
      const arrivalSection = pendingArrivals.length > 0
        ? `\n【★ 已约定前来此处等候的角色（请务必在本区块的 entities 中安排其现身，并自然承接之前的约定）】：\n` +
          pendingArrivals.map((r) =>
            `- 角色「${r.name}」 (actorId="${r.actorId}")：从 (${r.fromChunk[0]},${r.fromChunk[1]}) 赶来 —— 约定背景：${r.arrivalNote}`,
          ).join("\n") + "\n"
        : "";

      const shrineSection = isShrineOrigin
        ? `\n【起始神社 (0,0) 现有源码（ground / overlay / structures 固定保留不变，专注在 entities 中创作开场互动）】：\n\`\`\`ts\n${existingShrineSource}\n\`\`\`\n`
        : "";

      const storyBrief = latest.story
        ? `剧目：《${latest.story.title}》\n概要：${latest.story.premise}`
        : `剧目：《${campaign.game.titleZh}》（${campaign.game.incident}）`;

      const generatedChunkCount = Object.keys(latest.chunks).length;
      const assetSection = isShrineOrigin
        ? ""
        : `\n【世界自绘像素素材（当前已探索区块数：${generatedChunkCount}）】：\n${summarizeCustomAssets(latest, generatedChunkCount)}\n`;

      const ctxBlock = buildPlayerAndQueueBlock(consumerId, latest, getPlayer, runtimeHooks);

      const userBrief = `本次任务：创作 \`${targetFile}\`（目标区块 (${cx}, ${cy})，相对神社方位：${describeRelativeDirection(cx, cy)}）。
所属区域：${regionObj?.name ?? regInfo.id}（biome: "${regInfo.biome}" —— ${biome?.description ?? ""}，区域定位：${regionObj?.description ?? ""}）
${storyBrief}

【全局区域方位参考（指路与对话请与此一致）】：
${summarizeRegionsForPrompt(latest.regions)}

【世界上已出场的实体清单】：
${summarizeExistingEntities(latest, key)}

【story.questChain 中规划在其他区块的核心角色/目标（请为它们留出各自舞台，不要在本区块提前重复放置）】：
${summarizePlannedQuestEntities(latest, key)}
${assetSection}
${seams}

${ctxBlock.text}
${arrivalSection}
${questRequirementText}${shrineSection}
请直接创作并写入 \`${targetFile}\`（若想配一个原创地标或专属贴图，可先写 \`assets/<id>.asset.ts\` 再引用；复杂连锁对话可用 \`gsk_wire_dialogue\` 校验与自动接线）。`;

      return { userBrief, consumeUpToSeq: ctxBlock.consumeUpToSeq };
    },
    repo,
    getCompiled,
    targetCheckPath: targetFile,
    poolSize: BUILDER_POOL_SIZE,
    sink,
  });

  if (res.ok && res.compiled.chunks[key]) {
    const ch = res.compiled.chunks[key];
    ch.origin = "agent";
    return { ok: true, chunk: ch, compiled: res.compiled, commitId: res.commitId, touched: res.touched };
  }

  return {
    ok: false,
    chunk: null,
    compiled: getCompiled(),
    error: res.error ?? `区块 (${cx},${cy}) 未能由 Agent 生成`,
  };
}

/* ───────── 3. 规则工匠与界面画师（Rulesmith & Interface）：实时生成机制与 UI 面板（零兜底） ───────── */

export async function generateGrowthWithRulesmithAndInterface(opts: {
  campaign: CampaignContext;
  mechanicId?: string;
  panelId?: string;
  contextHint?: string;
  repo: WorldRepo;
  getCompiled: () => CompiledWorld;
  getPlayer?: () => PlayerContext;
  runtimeHooks?: AgentRuntimeHooks;
  sink: TraceSink;
}): Promise<{
  ok: boolean;
  compiled: CompiledWorld;
  commitId?: string;
  touched: string[];
  mechanic?: MechanicDef;
  panel?: UIPanelDef;
  error?: string;
}> {
  const { campaign, mechanicId, panelId, repo, getCompiled, sink, runtimeHooks } = opts;
  const getPlayer = opts.getPlayer ?? (() => EMPTY_PLAYER_CONTEXT);
  let anySucceeded = false;
  let lastError: string | undefined;
  const touched: string[] = [];

  // 已经存在的模块直接复用，不重复生成、不覆盖
  if (mechanicId && !getCompiled().mechanics?.[mechanicId]) {
    const targetMechFile = `mechanics/${mechanicId}.ts`;
    emitTrace(sink, "rulesmith", `mechanic:${mechanicId}`, `规则工匠 Agent 正在编写规则模块 ${targetMechFile}…`, "run");

    const mechRes = await runPiAgentTask({
      campaignId: campaign.campaignId,
      role: "rulesmith",
      systemPrompt: buildRoleSystemPrompt("rulesmith", campaign, repo),
      runtime: runtimeHooks?.runtime,
      getInFlightChunks: runtimeHooks?.getInFlightChunks,
      onPrioritizeMap: runtimeHooks?.onPrioritizeMap,
      onIncrementalCommit: runtimeHooks?.onIncrementalCommit,
      onFatalLlmError: runtimeHooks?.onFatalLlmError,
      isStale: runtimeHooks?.isStale,
      prepare: ({ consumerId }) => {
        const latest = getCompiled();
        if (latest.mechanics?.[mechanicId]) return { userBrief: "", skip: true };
        const storyLine = latest.story ? `当前改编剧目：《${latest.story.title}》——${latest.story.premise}` : "";
        const ctxBlock = buildPlayerAndQueueBlock(consumerId, latest, getPlayer, runtimeHooks);
        const userBrief = `本次任务：编写规则模块 \`${targetMechFile}\`（mechanicId: "${mechanicId}"）。
${storyLine}
${summarizeExistingGrowth(latest)}
触发上下文：${opts.contextHint ?? `解锁机制 ${mechanicId}`}

${ctxBlock.text}`;
        return { userBrief, consumeUpToSeq: ctxBlock.consumeUpToSeq };
      },
      repo,
      getCompiled,
      targetCheckPath: targetMechFile,
      sink,
    });

    if (mechRes.ok) {
      anySucceeded = true;
      touched.push(...(mechRes.touched ?? []));
    } else {
      lastError = mechRes.error;
    }
  } else if (mechanicId) {
    anySucceeded = true;
  }

  if (panelId && !getCompiled().panels?.[panelId]) {
    const targetUIFile = `ui/${panelId}.ui.ts`;
    const linkedMechId = mechanicId ?? panelId;
    emitTrace(sink, "interface", `ui:${panelId}`, `界面画师 Agent 正在编写动态 UI 面板 ${targetUIFile}…`, "run");

    const uiRes = await runPiAgentTask({
      campaignId: campaign.campaignId,
      role: "interface",
      systemPrompt: buildRoleSystemPrompt("interface", campaign, repo),
      runtime: runtimeHooks?.runtime,
      getInFlightChunks: runtimeHooks?.getInFlightChunks,
      onPrioritizeMap: runtimeHooks?.onPrioritizeMap,
      onIncrementalCommit: runtimeHooks?.onIncrementalCommit,
      onFatalLlmError: runtimeHooks?.onFatalLlmError,
      isStale: runtimeHooks?.isStale,
      prepare: ({ consumerId }) => {
        const latest = getCompiled();
        if (latest.panels?.[panelId]) return { userBrief: "", skip: true };
        const storyLine = latest.story ? `当前改编剧目：《${latest.story.title}》——${latest.story.premise}` : "";
        const ctxBlock = buildPlayerAndQueueBlock(consumerId, latest, getPlayer, runtimeHooks);
        const userBrief = `本次任务：编写动态 UI 面板 \`${targetUIFile}\`（panelId: "${panelId}"，关联规则模块 mechanicId: "${linkedMechId}"）。
${storyLine}
${summarizeExistingGrowth(latest)}
触发上下文：${opts.contextHint ?? `挂载面板 ${panelId}`}

${ctxBlock.text}`;
        return { userBrief, consumeUpToSeq: ctxBlock.consumeUpToSeq };
      },
      repo,
      getCompiled,
      targetCheckPath: targetUIFile,
      sink,
    });

    if (uiRes.ok) {
      anySucceeded = true;
      touched.push(...(uiRes.touched ?? []));
    } else {
      lastError = uiRes.error;
    }
  } else if (panelId) {
    anySucceeded = true;
  }

  const compiled = getCompiled();
  return {
    ok: anySucceeded,
    compiled,
    commitId: anySucceeded ? repo.head : undefined,
    touched,
    mechanic: mechanicId ? compiled.mechanics?.[mechanicId] : undefined,
    panel: panelId ? compiled.panels?.[panelId] : undefined,
    error: anySucceeded ? undefined : (lastError ?? "Agent 未能生成规则或界面"),
  };
}
