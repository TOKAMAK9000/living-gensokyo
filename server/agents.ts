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
- **可执行规则与可覆写底座能力**：引擎底座已内置默认可用的小地图（\`M\`）、任务手账（\`J\`）、大地图即时动作战斗与垂直 STG 弹幕战，会自动呈现 \`map/regions.ts\`、\`bible/story.ts\` 与 \`mechanics/*.ts\` 的内容。你既可以直接填充世界与剧情，也可以在 \`mechanics/*.ts\` 中编写**真正运行于 QuickJS-WASM 沙箱的 TypeScript 规则代码**（\`actions[].run\`、\`onAction\`、\`hooks.onEvent / onDialogue / onChunkEnter / onCombatModifier\` 与 \`CombatRuleModifiers\` 实时改写伤害、移速、防御、灵力回复、闪避冷却与弹速），或在 \`ui/*.ui.ts\` 中用 \`render(ctx)\` + \`onEvent(ev, ctx)\` 编写**自定义组合组件与 2D Canvas 图形界面**，甚至通过 \`overrideSlot: "minimap" | "quests" | "hud" | "combat" | "dialogue"\` 与 \`overrideMode: "replace" | "augment"\` 直接替换或强化底座界面。

## 不可逾越的固定边界（SEED_SCOPE.md）
1. 博丽神社固定起始片区是以神社南北中轴左右对称的 T 形四块：\`(0,0)\` 博丽神社·境内（和平安全区）、\`(0,1)\` 南参道与千本鸟居、\`(-1,0)\` 西翼·红叶擂台、\`(1,0)\` 东翼·灵泉试炼坛（已预置通用小妖、宝匣、毛玉大王精英战与 4 符卡结界试炼，以及一条只在片区内打转的「序章 · 巫女的晨课」）。拜殿背后的北方 \`(0,-1)\` 以及片区外缘的一切都留给你。这四块的预设地形（\`ground\`）、景物（\`overlay\`）与建筑（\`structures\`）固定保留，绝不可改写；你可以在 \`(0,0)\`（或起始片区）的 \`entities\` 中追加 NPC、事件、道具及交互（**写入 \`c_0_0.chunk.ts\` 时请保留已有的 \`seed_*\` 神社风物实体，在其后追加你的开场人物与事件**）。
2. 玩家所选主角的身份、外观和基础移动固定保留。**当前玩家操控的主角已经在场上**，绝不要再把当前玩家本人生成为 NPC 或让玩家去寻找/对话自己；所有称呼、台词、任务与面板文案请自然贴合玩家所选主角的身份。另一位未选中的主角可以作为同伴、神社主人或对手 NPC 出场。
3. 博丽神社起始片区之外的区域布局、地形风貌、剧情走向、角色、自绘素材、规则机制与游戏界面全部由你自主创作，原作资料仅作改编灵感参考。

## 坐标系与起始神社空间参考
- 区块坐标 \`(cx, cy)\` 与区块内格坐标 \`(x, y)\`（0..15）为屏幕坐标系：
  - **北（上方）**：\`cy - 1\` / \`y\` 减小
  - **南（下方）**：\`cy + 1\` / \`y\` 增大
  - **西（左方）**：\`cx - 1\` / \`x\` 减小
  - **东（右方）**：\`cx + 1\` / \`x\` 增大
- 起始博丽神社 \`(0, 0)\` 固定格局与四向真实出口：
  - 境内沿 x=7.5 中轴左右对称：玩家初始站位 \`[7, 9]\`（东西大道 y=8~9 上）；拜殿 \`[5..10, 3..5]\`（实体阻挡）、赛钱箱 \`[7..8, 6]\`、鸟居 \`[6..9, 13]\`；神木 \`[1..2, 3..4]\` 与 \`[13..14, 3..4]\`；古井 \`[4, 10]\` 与灯笼架 \`[11, 10]\`；小莲池 \`[1..2, 10..11]\` 与 \`[13..14, 10..11]\`；石灯笼 \`[4,4] [11,4] [5,7] [10,7] [5,11] [10,11] [4,15] [11,15]\`；狛犬地藏 \`[5,13] [10,13]\`。已有 seed_* 风物在 \`[7,7]\`（赛钱箱）、\`[4,11]\`（古井）、\`[11,11]\`（告示牌）、\`[4,13]\`（奉纳灵匣）。
  - **出口与相邻区块**（指路台词请与实际出口和屏幕坐标一致）：
    - **北 → \`(0, -1)\`（留给你）**：拜殿背后的裏参道 y=0（x=3..12），经拜殿两侧小路 x=3 / x=12 连到东西大道；
    - **南 → \`(0, 1)\` 南参道（预置）**：鸟居参道 x=7~8 向南；南参道的西/东出口在 y=9~10，南出口在 x=7~8；
    - **西 → \`(-1, 0)\` 西翼（预置）**、**东 → \`(1, 0)\` 东翼（预置）**：东西大道 y=8~9；两翼各自的北/南出口在 x=7~8，外侧出口在 y=8~9。
- 视觉提示：石灯笼、树木等 \`16×32\` 高大装饰会向上（正北）伸出 1 格；放置人物时避开其正北侧一格（例如神社内的 \`(5,6)\`、\`(10,6)\`、\`(5,10)\`、\`(10,10)\`），可以避免脸被遮挡。

## 技术接口速览
- \`WorldEntity.kind\` 支持 6 种类型：\`"npc"\` | \`"boss"\` | \`"enemy"\` | \`"clue"\` | \`"treasure"\` | \`"shrine_spot"\`：
  - 人物与 Boss 用 \`"npc"\` / \`"boss"\`；
  - **大地图即时动作敌人用 \`"enemy"\`**，并配 \`combat?: OverworldEnemyCombatDef\`（\`{ hp, speed, aggroRadius, patrolRadius, pattern: "aimed"|"ring"|"spread"|"spiral"|"dash", fireIntervalMs, bulletSpeed, bulletColor, damage, defeatFlag?, dropItem? }\`）——玩家可在大地图上用《奇奇怪界》式射击、近战消弹与闪避与其即时交战（**注意：起始博丽神社 \`(0,0)\` 是和平安全区，请仅在神社之外的外围区块布置敌对 \`kind: "enemy"\`**）；
  - 线索与调查点用 \`"clue"\` / \`"shrine_spot"\`，拾取点用 \`"treasure"\`；
  - \`kind: "boss"\` 实体应填写 \`encounterId?: string\`（对应 \`encounters/<id>.encounter.ts\` 的 \`defineEncounter\`），并在对话中用 \`{ type: "start_battle", encounterId?, bossName?, bossTitle?, bossTier?, victoryFlag?, phases?, onVictoryBanner? }\` 触发真正的东方传统垂直 STG 多阶段符卡弹幕战，不要只用一句文字让 Boss 直接认输。
    - **Boss 规模硬校验**：按重要度设置 \`bossTier\`，符卡数（\`isSpellCard: true\`）必须随重要度递增且至少为：**\`"minor"\` ≥ 4 张**、**\`"stage"\` ≥ 5 张**、**\`"major"\` ≥ 6 张**、**\`"final"\` ≥ 8 张**（可在符卡间穿插非符 \`isSpellCard: false\`）；每张符卡需有唯一符卡名、\`durationSec >= 25\`、\`hp >= 380\`（耐久符卡 \`survival: true\` 除外），并综合运用多种弹幕原语与曲线/分裂/弹射/使魔/曲线激光组合。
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
  1. **主线由引擎自动续接，永不断档**：\`bible/story.ts\` 里 \`track: "main"\` 的步骤按数组顺序构成主线。玩家完成一步后：若某位在场 NPC 的对话会 \`activate_quest\` 下一步，HUD 会显示「与 TA 交谈」并用箭头指过去；若没有人发放，引擎直接把下一步显现给玩家。所以你可以用 NPC 亲口交代来引出主线（推荐，更有戏），但即使漏掉，主线也不会卡死。支线/传闻仍然只通过对话 \`activate_quest\` / \`move_npc\` 进入手账。为了保持冒险手账清爽耐读，**每位开场 NPC 优先只引出 1 条聚焦的线索/约定**，且不要对“与同一角色赴约见面”同时触发 \`move_npc\` 与另一条重复的 \`activate_quest\`（\`move_npc\` 本身就会自动生成可追踪的「赴约」指引）；
  2. 风景与氛围优先交给地形、建筑地标与自绘像素物件来承载，不必把每个区块塞满一堆漫无目的的可交互小物件——只在真正有鲜活人物邂逅、有意义的线索/抉择、大地图巡逻妖怪或实质机制回报时放置实体；
  3. 纯风物/吐槽/背景闲聊 → 留在对话或 \`addClue\`，不设任务坐标；
  4. **目的地与台词真实性铁律（严禁对未生成区块画大饼）**：
     - 对话里的 **\`move_npc\`、\`activate_quest\`（含 \`questId\` 与 \`targetRegion\`）以及 NPC 的指路台词、木牌文案**，**严格只允许指引玩家前往当前已经生成且可步行抵达的区块**（每次任务上下文都会列出当前已生成区块与四邻状态；指向未生成区块的 \`move_npc\` / \`activate_quest\` 会被 \`gsk_check\` 硬拦截）。
     - 若某个方向或远方区域尚未生成，**绝不要在对话或木牌里催促玩家现在就朝那边走，也不要挂任务或赴约**——请把内容聚焦在当前已生成区块内的鲜活事件、线索、遭遇战与角色互动；若剧情上希望后台提前铺路，仅用 \`prioritize_destination\` 静默通知后台预热即可。
  5. 设了 \`blocksPassageUntilFlag: true\` 的拦路角色，请确保其 \`completedIfFlag\` 能在可达的对话选项、节点或 \`start_battle\` 胜利标记 / 关联机制动作中被触发，避免玩家被永久锁路。
- 世界没有固定边长：玩家可以一直向任意方向走下去，\`regions.bounds\` 只是你对“核心舞台”的描述，不是围墙。
- 角色分工只代表“这次任务交给你的关注点”，不是权限白名单：除只读的 \`sdk/\`、\`lore/\`、\`SEED_SCOPE.md\`、\`AGENTS.md\` 外，\`bible/\`、\`map/\`、\`assets/\`、\`mechanics/\`、\`encounters/\`、\`ui/\`、\`actors/\`、\`features/\` 下的任何模块你都可以新建或修改。
- 可用工具：\`write\`、\`edit\`、\`read\`、\`bash\`、\`gsk_check\`、\`gsk_neighbors\`、**\`gsk_world_state\`**（实时查询玩家快照、未消费事件队列、人物动向与某区域/区块是否已生成）、**\`gsk_wire_dialogue\`**（帮你校验对话可达性、自动解析 \`targetRegion\`、检查目的地地图状态、加入优先预热并生成规范 \`effects\` 代码片段）、**\`gsk_prioritize_map\`**（显式优先预热某方向地图）。当前工作目录就是隔离工作区根目录（无需 \`cd /home/...\`，也不要写 \`/tmp/...\`）。所需 SDK 接口、地块表、方位与接缝均已附在上下文中，可直接创作，修改后自动运行 \`gsk_check\`。`;

const DIRECTOR_STATIC_PROMPT = `${COMMON_WORLD_CONTRACT}

## 你的角色：总导演 Agent（Director）
你负责构筑起始神社 \`(0,0)\` 之外的宏观世界区域（\`map/regions.ts\`）、以渐进多线的方式编织改编剧本（\`bible/story.ts\`），并在开局时顺手把起始神社 \`(0,0)\` 里的第一幕人物与事件落进 \`map/chunks/c_0_0.chunk.ts\`（让玩家看到第一条线索的瞬间，对应的 NPC/异象就已经站在眼前）。

### 世界与剧本设计方法论
- **主线骨架（硬校验）**：\`chapters\` 至少 3 章；每章至少 2 步 \`track: "main"\`；主线步骤在 \`questChain\` 里按章节顺序排列；每步主线都要用 \`targetRegion\` 指向真实区域。引擎会按顺序自动续接主线、在章节切换时放出章节标题卡；**目标区块生成时，建造师必须在那里放上能设置该步 \`completeFlag\` 的人物/物件/战斗**（或你把该步设为 \`autoCompleteOnEnter: true\` 的抵达型步骤），否则 \`gsk_check\` 报错。主线要让玩家每一步都清楚「去哪 → 做成什么 → 为什么」。
- **开场节奏**：玩家开局先在起始片区做「序章 · 巫女的晨课」（摇签、清扫参道、讨伐毛玉大王、结界试炼，约 3 分钟）。你的开场人物出现后，HUD 会把追踪切到你的主线，所以开场人物应当把玩家的注意力从日常晨课自然引向异变。
  - \`bible/story.ts\` 中的 \`questChain\` 是给总导演与建造师共享的剧情骨架——**绝不要在 \`bible/story.ts\` 的 \`questChain\` 里静态填写 \`discoveredVia\`、\`sourceNpcId\`、\`sourceNpcName\` 或“直觉”之类伪委托人**（编译器也会自动剥离静态来源字段）；只有当玩家与神社或野外 NPC 对话并触发 \`effects: [{ type: "activate_quest", questId: "..." }]\`（或内联 \`quest\`、或 \`move_npc\` 赴约）时，对应的冒险线索才会以发现提示的方式写入手账！
  - 因此，在起始神社 \`(0,0)\` 放置开场人物时，请把第一幕的核心引子与 1～2 条趣味传闻/支线自然分散编入不同 NPC 的对话（**每位 NPC 优先只交付 1 条聚焦线索，避免同一段对话里同时用 \`move_npc\` 和 \`activate_quest\` 制造指向同一角色的重复任务**），让玩家通过真实的交谈亲手揭开异变序幕。
  - **边玩边长**：随着玩家完成眼前的目标、走进新区域或做出意想不到的选择，你会被再次唤起，基于玩家的真实经历续写下一幕、展开反转或生长新的支线与区域。
- **空间尺度与可达性节奏**：
  - 1 个区块 = 16×16 格 ≈ 完整一屏（步行 3～4 秒），地图在后台随玩家探索实时生成。
  - **首幕（\`chapter: 0\`）的第一站目标请紧贴起始片区**：起始片区 \`(0,0)\`、\`(0,1)\`、\`(-1,0)\`、\`(1,0)\` 已存在，第一站请设在与它们相邻的未生成区块（例如拜殿背后的正北 \`[0, -1]\`，或片区外缘的 \`[0, 2]\`、\`[-2, 0]\`、\`[2, 0]\`、\`[-1, -1]\`、\`[1, -1]\`），这样开局建造师就能第一时间先落地该首站区块，随后你布置开场人物时，第一站地图与角色已经实打实存在。后续篇章的远方深层区域可自然排在 2～6 格开外，随玩家深入逐步展开。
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
  chapters: [ // ≥ 3 章，每章 ≥ 2 步主线
    { id: "ch1", title: "第一幕名", regions: ["..."], summary: "本章脉络", objectives: ["眼前探索目标"], minutes: 10 },
    // { id: "ch2", ... }, { id: "ch3", ... }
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

const BUILDER_ENCOUNTER_GUIDE = `#### STG 弹幕引擎能力与编排方法论（仿 LuaSTG / Danmakufu 原语体系）
写 \`encounters/<id>.encounter.ts\`（\`import { defineEncounter } from "../sdk"\`）时，请**完全依照该 Boss 的性格、能力与原作意象原创编排**，不要千篇一律套用简单双层直弹：
- **Boss 重要度与符卡数量硬底线（\`gsk_check\` 强校验）**：
  - \`bossTier: "minor"\`（道中 / 序盘 / 轻量 Boss）：至少 **4 张符卡**（\`isSpellCard: true\`）；
  - \`bossTier: "stage"\`（区域核心 / 守关 Boss）：至少 **5 张符卡**；
  - \`bossTier: "major"\`（终局前干将 / 五面级强敌）：至少 **6 张符卡**；
  - \`bossTier: "final"\`（异变主谋 / 最终或 Extra Boss）：至少 **8 张符卡**。
  - 可自由在符卡前穿插非符阶段（\`isSpellCard: false\`，建议 \`420–620 HP\`），符卡建议 \`520–850 HP\`、\`durationSec: 35–55\`（硬底线：非耐久符卡 \`hp >= 380\`、\`durationSec >= 25\`，非符 \`hp >= 320\`、\`durationSec >= 18\`，且每张符卡名唯一；耐久符卡可设 \`survival: true\` 让玩家撑过倒计时收卡）。
- **14 种弹幕发射原语（\`patterns[].type\`）**：
  - 基础几何：\`ring\`（环形多层）、\`spiral\`（多臂螺旋，支持 \`doubleHelix: true\` 反向双螺旋与 \`spinAccel\` 加速反转）、\`aimed\`（自机狙 / \`aimMode: "snipe_offset"\` 偶数狙 / \`speedGradient\` 速差鞭弹）、\`fan\`（摇摆扇幕）、\`burst\`（多层错位爆散）、\`rain\`（重力落雨/风斜幕）；
  - 进阶几何与东方招牌：\`flower\`（玫瑰花瓣曲线 \`petals\`）、\`polygon\`（刚体扩展 N 边形/五芒星 \`sides\`）、\`cross\`（十字/侧壁交叉网格）、\`freeze\`（飞出→空中凝结→按 \`postFreezeAim: "random"|"aimed"|"radial"|"tangent"\` 碎裂重射）、\`homing_orb\`（限时诱导灵玉 \`homingTurnRate\` / \`homingDurationSec\`）、\`orbit_satellites\`（环绕使魔齐射）；
  - 激光系：\`laser\`（预告线+实弹，支持 \`laserSweepRate\` 旋转横扫激光网）、\`curve_laser\`（LuaSTG 风格 \`BentLaser\` 蛇形曲线光带，支持 \`curveLength\`、\`angularVelocity\`、\`wobbleAmp\`、\`doubleHelix\`、\`bounceCount\`）。
- **可自由叠加的物理与节拍组合器（任意原语均可混搭）**：
  - **发射源与使魔**：阶段顶层配 \`satellites: { count, orbitRadius, orbitSpeed, color, mode: "orbit_boss"|"wings"|"arena_corners" }\`，任何 pattern 可设 \`origin: "boss"|"satellites"|"top_edge"|"side_edges"|"corners"|"random_top"\`；
  - **曲线与变速物理**：\`accel\` / \`minSpeed\` / \`maxSpeed\`（先刹停再突进或渐加速）、\`angularVelocity\` / \`angularAccel\`（圆弧弯弹）、\`wobbleAmp\` / \`wobbleFreq\`（蝶舞摆动）、\`gravity\`；
  - **弹射、分裂与时停变轨**：\`bounceCount: 1..3\` + \`bounceWalls: "sides"|"top"|"all"\` + \`postBounceColor\`；\`split: { atSec, count, speed?, spreadAngle?, aimAtPlayer?, color?, bulletShape?, angularVelocity?, keepParent? }\`；\`speedChange: { atSec, targetSpeed, durationSec? }\`；\`angleChange: { atSec, deltaAngle?, aimAtPlayer?, jitter? }\`；
  - **节拍呼吸与发狂**：\`burstCount\` + \`burstGapMs\` + \`burstSpeedStep\` + \`burstAngleStep\`（速差连发鞭弹）；\`activeAfterSec\` / \`activeUntilSec\` / \`cycleOnSec\` / \`cycleOffSec\`（分段交替呼吸节奏）；\`alternateDir: true\` + \`secondaryColor\`（每波反向交织配色）；阶段级 \`enrageBelowHpRatio\`（如 \`0.4\`）+ \`enrageRateMultiplier\`（残血提速）；
  - **弹型与移动**：\`bulletShape\` 支持 \`orb | rice | needle | star | amulet | crystal | petal | kunai | knife | butterfly | ring_orb | fireball\`；阶段 \`moveStyle\` 支持 \`hover | patrol | figure8 | orbit | teleport | chase | center | dash | waypoints\`（配 \`waypoints: [[x,y], ...]\`）。
- **编排美学指引（非固定模板）**：
  - 一张耐玩的符卡通常由 **2～4 层职责分明的弹幕叠加**：一层慢速几何底盘（如 \`flower\` / \`polygon\` / 反向 \`spiral\` / \`curve_laser\` / 使魔交叉网）构筑宏观走位空间，搭配一层中高速压迫（如 \`aimed\` 速差鞭弹、弹射刀阵、分裂弹或横扫激光）逼迫玩家微移或引弹；
  - 让整场战斗随阶段层层递进：开场非符立意清晰 → 前两张符卡展现角色核心能力 → 中段引入使魔/曲线激光/分裂/弹射组合 → 终末符卡（或耐久符卡 + 发狂加速）推向高潮，每张符卡都有辨识度极高的视觉配色、弹型与节奏呼吸。`;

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
  - 当区块出现真正的东方 Boss（\`kind: "boss"\`）时，请务必一并编写 \`encounters/<id>.encounter.ts\`（调用 \`defineEncounter\`），按其剧情重要度设定 \`bossTier\`（\`"minor"\` ≥ 4 张符卡、\`"stage"\` ≥ 5 张、\`"major"\` ≥ 6 张、\`"final"\` ≥ 8 张，可自由穿插非符），并在 Boss 实体上填 \`encounterId\`、\`completedIfFlag: victoryFlag\` 且于对话选项触发 \`effects: [{ type: "start_battle", encounterId: "<id>", victoryFlag: "..." }]\`！充分利用下方 14 种弹幕原语与曲线/弹射/分裂/使魔/曲线激光组合，为该角色量身打造风格鲜明、层层递进的多符卡弹幕战，不要再用一句对话就让 Boss 认输。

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
${BUILDER_ENCOUNTER_GUIDE}`;
}

const RULESMITH_STATIC_PROMPT = `${COMMON_WORLD_CONTRACT}

## 你的角色：规则工匠 Agent（Rulesmith）
你负责围绕当前异变、主角性格与玩家刚刚经历的探索事件，创作鲜活、有真实代码逻辑与即时反馈的可执行规则机制 \`mechanics/<mechanicId>.ts\`，也可在需要时为重要头目编排多阶段 STG 符卡战剧本 \`encounters/<encounterId>.encounter.ts\`（使用 \`defineEncounter\`，遵循 \`bossTier\` 符卡硬校验与 LuaSTG/Danmakufu 级弹幕原语组合：${BUILDER_ENCOUNTER_GUIDE}）。

### 机制设计方法论
- **写活规则，而不只是填表**：你的代码会在安全的 QuickJS-WASM 沙箱中实时运行，可以直接读取玩家坐标、区域、背包、线索、标记、状态槽与你自定义的持久状态（\`ctx.state\`），通过条件判断、公式演算与状态机返回 \`MechanicPatchResult\`，真正改变游戏状态、触发世界事件或用 \`CombatRuleModifiers\` 实时改写战斗与移动手感（如红雾越浓弹幕越慢但灵力消耗加剧、攒满月相层数后伤害与移速飙升、特定区域激活特殊结界规则等）。
- **与剧情和角色共鸣**：把当前异变的奇特法则和当前主角的个性手腕变成玩家可以亲手操作、也能随探索与战斗自动演化的动态系统。
- **自然融入玩家界面**：你编写的 \`mechanics/*.ts\` 会自动呈现在任务手账（\`J\`）中，状态槽（\`gauges\`）与动作（\`actions\`）会立刻可操作；若想配以定制的交互界面或雷达画布，界面模块可通过共享的 \`mechanicId\` 与自定义状态无缝联动。

### \`defineMechanic\` 可执行能力速览
- **持久状态**：\`initialState?: Record<string, unknown>\` 声明机制私有状态初始值，运行期在 \`ctx.state\` 中读写并通过返回 \`{ state: { ... } }\` 持久化。
- **可执行动作**：在 \`actions[].run(ctx, payload)\` 或顶层 \`onAction(actionId, ctx, payload)\` 中编写任意纯 TS/JS 运算，返回 \`MechanicPatchResult\`（支持 \`state\`、\`gaugeDelta\`、\`gaugeSet\`、\`flags\`、\`giveItems\`、\`consumeItemIds\`、\`addClues\`、\`effects\`、\`combatModifiers\`、\`logMessage\`、\`banner\`、\`ok\`、\`error\`）；简单动作也可保留声明式字段。
- **运行期世界钩子 \`hooks\`**：
  - \`onEvent(ctx)\`：响应任意玩家事件（\`ctx.event?.type\`，如击破敌人、Boss 战、交互等）；
  - \`onChunkEnter(ctx)\`：玩家跨入新区块时触发（可按 \`ctx.player.cx / cy / regionId\` 演化异变数值）；
  - \`onDialogue(ctx)\`：玩家对话选择或自由输入时触发（可读取 \`ctx.event?.speaker / choiceLabel / playerText\`）；
  - \`onCombatModifier(ctx)\`：动态返回 \`CombatRuleModifiers\`（\`playerDamageMultiplier\`、\`playerSpeedMultiplier\`、\`playerDefenseMultiplier\`（\`>1\` 更耐打/承伤降低，\`<1\` 更脆/承伤增加）、\`spiritRegenMultiplier\`、\`dodgeCooldownMultiplier\`、\`enemyBulletSpeedMultiplier\`、\`label\`），直接实时生效于大地图战斗与移动！

\`\`\`ts
import { defineMechanic } from "../sdk";
export default defineMechanic({
  id: "<目标 mechanicId>",
  title: "机制名称",
  incident: "<当前异变名>",
  description: "贴合当前主角身份与异变的机制说明",
  initialState: { stacks: 0, phase: "dormant" },
  gauges: [{ id: "gauge_1", label: "状态槽名称", min: 0, max: 100, initial: 45, unit: "%", color: "#58c496" }],
  actions: [{
    id: "act_1", name: "可执行动作名称", desc: "动作效果描述",
    run(ctx, payload) {
      const next = (typeof ctx.state.stacks === "number" ? ctx.state.stacks : 0) + 1;
      return {
        state: { stacks: next, phase: next >= 3 ? "awakened" : "charging" },
        gaugeDelta: { gauge_1: 15 },
        combatModifiers: { playerDamageMultiplier: 1 + next * 0.12, label: "灵压增幅" },
        logMessage: "共鸣层数提升至 " + next,
      };
    },
  }],
  hooks: {
    onChunkEnter(ctx) {
      const dist = Math.abs(ctx.player.cx) + Math.abs(ctx.player.cy);
      return { gaugeDelta: { gauge_1: dist > 0 ? 5 : -5 } };
    },
    onCombatModifier(ctx) {
      const g = ctx.gauges.gauge_1 ?? 0;
      return { playerSpeedMultiplier: g >= 60 ? 1.2 : 1.0, label: g >= 60 ? "顺风灵步" : "常态" };
    },
  },
  origin: "agent"
});
\`\`\`
Auto-check 显示 \`✔ gsk check: 0 errors\` 即可完成。`;

const INTERFACE_STATIC_PROMPT = `${COMMON_WORLD_CONTRACT}

## 你的角色：界面画师 Agent（Interface Designer）
你负责为玩家的冒险创作真正可交互、可编程的游戏内界面 \`ui/<panelId>.ui.ts\`（需要独特视觉元素时，也可以在 \`assets/<id>.asset.ts\` 自绘像素素材）。

### 界面创作与全槽位覆写方法论
- **用真实代码打造独一无二的界面**：除声明式 \`sections\` 外，你现在可以直接在 \`defineUI\` 中编写运行于 QuickJS-WASM 沙箱的 \`render(ctx) => AgentUINode\` 与 \`onEvent(ev, ctx) => MechanicPatchResult\`！你的界面可以动态读取玩家位置、世界区块、任务、战斗血量/灵力、背包、仪表盘与共享机制状态（\`ctx.state\`），不仅能自由排布布局、按钮、输入框与标签页，还能用程序化 **2D Canvas 指令**绘制自定义雷达、符卡星图、血脉罗盘、调合炉或小游戏画板，并通过点击/输入事件实时改写游戏状态与 \`combatModifiers\`。
- **全槽位自由替换或增强底座**：
  - 支持 5 个核心底座槽位：\`overrideSlot: "minimap" | "quests" | "hud" | "combat" | "dialogue"\`；
  - 搭配 \`overrideMode: "replace" | "augment"\`（提供 \`render(ctx)\` 时默认 \`"replace"\`，真正接管替换对应底座组件；不提供 \`render\` 仅用 \`sections\` 或 \`minimapOverlay\` 时默认 \`"augment"\`，保留旧版叠加增强）。
  - 也可不设 \`overrideSlot\`，作为独立快捷键面板（快捷键请避开已有面板及 \`m\`、\`j\`、\`t\`）随剧情热挂载。

### \`AgentUINode\` 与 \`AgentCanvasOp\` 原语速览
- **布局节点**：\`box\`、\`row\`（\`gap/align/justify/wrap\`）、\`col\`（\`gap/align\`）、\`grid\`（\`columns/gap\`），支持安全内联 \`style\`（禁止 \`url(\`、\`expression(\` 与 \`position: "fixed"\`）。
- **展示节点**：\`text\`（\`tone/size/bold\`）、\`badge\`、\`progress\`（\`value/max/label/color/showValue\`）、\`divider\`、\`section\`（可嵌入传统 \`UIPanelSection\`）。
- **交互节点**：\`button\`（\`label/action/payload/disabled/variant\`）、\`input\`（\`id/placeholder/value/submitAction/submitLabel\`）、\`tabs\`（\`activeTab/tabs/onChangeAction\`）。
- **2D 画布节点**：\`canvas\`（\`width <= 640, height <= 480, onClickAction?\`，点击坐标以 \`{ x, y }\` 传入 \`onEvent\`），\`ops: AgentCanvasOp[]\` 支持 \`clear\`、\`rect\`、\`circle\`、\`line\`、\`polygon\`、\`text\`、\`pixelGrid\`。

\`\`\`ts
import { defineUI } from "../sdk";
export default defineUI({
  id: "<目标 panelId>",
  buttonLabel: "面板按钮文字",
  shortcutKey: "g",
  title: "面板标题",
  subtitle: "贴合当前主角身份的副标题说明",
  mechanicId: "<关联 mechanicId>",
  // 可选：覆写任意核心底座槽位（"minimap" | "quests" | "hud" | "combat" | "dialogue"）
  // overrideSlot: "minimap",
  // overrideMode: "replace",
  render(ctx) {
    const mode = typeof ctx.state.mode === "string" ? ctx.state.mode : "overview";
    const g = ctx.gauges.gauge_1 ?? 0;
    return {
      type: "col",
      gap: 8,
      children: [
        { type: "row", justify: "between", children: [
          { type: "text", text: "当前区块 (" + ctx.player.cx + "," + ctx.player.cy + ")", bold: true },
          { type: "badge", label: mode, color: "#ffd866" },
        ] },
        { type: "progress", value: g, max: 100, label: "异变读数", showValue: true },
        { type: "canvas", width: 200, height: 120, onClickAction: "ping", ops: [
          { op: "clear", color: "#0c1222" },
          { op: "circle", x: 100, y: 60, r: 24, stroke: "#66ccff" },
          { op: "text", x: 12, y: 20, text: "VAL:" + g, color: "#ffffff" },
        ] },
        { type: "button", label: "调谐共鸣", action: "tune", payload: { delta: 10 }, variant: "primary" },
      ],
    };
  },
  onEvent(ev, ctx) {
    if (ev.action === "tune") {
      const delta = typeof ev.payload?.delta === "number" ? ev.payload.delta : 5;
      return { state: { mode: "tuned" }, gaugeDelta: { gauge_1: delta }, logMessage: "完成一次界面调谐" };
    }
    return {};
  },
  origin: "agent"
});
\`\`\`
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

function summarizeGeneratedChunksForPrompt(compiled: CompiledWorld, currentKey?: string): string {
  const entries = Object.values(compiled.chunks)
    .sort((a, b) => (Math.abs(a.cx) + Math.abs(a.cy)) - (Math.abs(b.cx) + Math.abs(b.cy)));
  if (entries.length === 0) return "（当前仅有起始神社 (0,0)）";
  return entries
    .map((c) => {
      const k = chunkKey(c.cx, c.cy);
      const tag = k === currentKey ? "（当前正在编写的本区块）" : "";
      const entNames = (c.entities ?? []).map((e) => `${e.name}(${e.kind})`).join("、") || "暂无实体";
      return `- (${c.cx},${c.cy})「${c.title ?? c.region}」${tag}：${entNames}`;
    })
    .join("\n");
}

function summarizeUngeneratedDirections(cx: number, cy: number, compiled: CompiledWorld): string {
  const dirs: { label: string; dx: number; dy: number }[] = [
    { label: "正北", dx: 0, dy: -1 },
    { label: "正南", dx: 0, dy: 1 },
    { label: "正西", dx: -1, dy: 0 },
    { label: "正东", dx: 1, dy: 0 },
  ];
  const ungen = dirs
    .filter((d) => !compiled.chunks[chunkKey(cx + d.dx, cy + d.dy)])
    .map((d) => `${d.label} (${cx + d.dx},${cy + d.dy})`);
  if (ungen.length === 0) return "（四向紧邻区块均已生成）";
  return `以下紧邻方向**尚未生成**：${ungen.join("、")}。**严禁**在本区块的 NPC 台词、木牌、任务（activate_quest）或赴约（move_npc）里指引玩家立刻朝这些尚未生成的方向/区块走！`;
}

export type DirectorTaskPhase = "plan_world" | "populate_origin" | "continue";

export async function runDirectorCampaignPlan(
  campaign: CampaignContext,
  repo: WorldRepo,
  getCompiled: () => CompiledWorld,
  sink: TraceSink,
  getPlayer: () => PlayerContext = () => EMPTY_PLAYER_CONTEXT,
  occasion?: string,
  runtimeHooks?: AgentRuntimeHooks,
  phase?: DirectorTaskPhase,
): Promise<{ ok: boolean; compiled: CompiledWorld; commitId?: string; touched?: string[]; error?: string }> {
  const hero = PLAYER_CHARACTERS[campaign.character];
  emitTrace(
    sink,
    "director",
    "plan-campaign",
    phase === "populate_origin"
      ? `总导演 Agent 正在结合已就绪的首站区块，为「${hero.name}」布置博丽神社 (0,0) 的开场人物与真实指引…`
      : occasion
        ? `总导演 Agent 正在延续《${campaign.game.titleZh}》的剧本：${occasion}`
        : `总导演 Agent 正在以「${hero.name}」为主角规划《${campaign.game.titleZh}》（${campaign.game.incident}）的世界布局与剧本…`,
    "run",
  );

  const systemPrompt = buildRoleSystemPrompt("director", campaign, repo);
  const hasPlan = Boolean(getCompiled().story);
  const effectivePhase: DirectorTaskPhase | "legacy_full" =
    phase ?? (hasPlan ? "continue" : "legacy_full");
  const requiredFiles =
    effectivePhase === "plan_world"
      ? ["map/regions.ts", "bible/story.ts"]
      : effectivePhase === "populate_origin"
        ? ["map/chunks/c_0_0.chunk.ts"]
        : effectivePhase === "continue"
          ? ["bible/story.ts"]
          : ["map/regions.ts", "bible/story.ts", "map/chunks/c_0_0.chunk.ts"];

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
        ? `\n当前已有区域布局：\n${summarizeRegionsForPrompt(latest.regions)}\n当前已生成且可步行抵达的区块与实体：\n${summarizeGeneratedChunksForPrompt(latest)}`
        : "";
      const questProgress = latest.story?.questChain?.length
        ? `\n当前已有任务线：\n${latest.story.questChain.map((q) => `- [${q.track ?? "main"}] ${q.id}「${q.title}」→ (${q.targetChunk[0]},${q.targetChunk[1]}) completeFlag=${q.completeFlag}${q.unlockIfFlag ? ` unlockIf=${q.unlockIfFlag}` : ""}`).join("\n")}`
        : "";
      const needShrineSource = effectivePhase === "populate_origin" || effectivePhase === "legacy_full";
      const originChunkSource = needShrineSource ? repo.readFile("map/chunks/c_0_0.chunk.ts") ?? "" : "";
      const shrineOriginBlock = originChunkSource
        ? `\n【起始神社 (0,0) 现有源码（请原样保留 ground / overlay / structures 以及已有的 seed_* 神社风物实体，在 entities 中追加开场人物与事件）】：\n\`\`\`ts\n${originChunkSource}\n\`\`\`\n`
        : "";

      let head: string;
      if (effectivePhase === "plan_world") {
        head = `本次任务（开局第 1 步 / 宏观规划）：以当前玩家主角「${hero.name}」为主视角，为《${campaign.game.titleZh}》（gameId="${campaign.game.id}"，异变：${campaign.game.incident}）先落盘以下 2 个文件（**本步暂不写 \`map/chunks/c_0_0.chunk.ts\`**）：
1. 写入 \`map/regions.ts\`（宏观区域画卷）；
2. 写入 \`bible/story.ts\`（≥3 章、每章 ≥2 步主线并按章节排序；切勿静态写 \`discoveredVia\` / \`sourceNpcName\`；**请把首幕（\`chapterIndex: 0\`）第一站主线目标 \`targetChunk\` 设在紧邻起始片区的未生成区块**，例如拜殿背后的 \`[0, -1]\`，或片区外缘的 \`[0, 2]\`、\`[-2, 0]\`、\`[2, 0]\`）。
**节奏提醒**：写完 \`map/regions.ts\` 和 \`bible/story.ts\` 并通过 \`gsk_check\` 即可立刻结束！后台会马上把紧邻神社的第一站区块真实建造出来，随后立刻交回给你布置 \`(0,0)\` 神社开场人物，确保玩家聊完走出神社 100% 零撞墙。`;
      } else if (effectivePhase === "populate_origin") {
        head = `本次任务（开局第 2 步 / 布置起始神社开场人物）：紧邻神社的第一站区块已经真实生成完毕并列在下方「当前已生成且可步行抵达的区块与实体」中！
请现在写入 \`map/chunks/c_0_0.chunk.ts\`（起始神社是和平安全区，原样保留 \`ground\`、\`overlay\`、\`structures\`，不放敌对 \`kind: "enemy"\`，专注在 \`entities\` 中布置开场人物与互动）：
- **严格真实指引铁律**：NPC 的台词、指路方向以及对话中触发的 \`activate_quest\` / \`move_npc\`，**只能指向下方已真实生成且可步行抵达的区块（即 \`(0,0)\` 或刚生成的首站邻块）与其中的真实人物/地标**！严禁把任务、赴约或“现在立刻去”的台词指向任何尚未生成的区块或方向（\`gsk_check\` 会硬拦截未生成区块的 \`activate_quest\` / \`move_npc\`）。
- 若开场有分支选项或远方铺垫，远方未生成区域只能作为背景传闻（或仅挂 \`prioritize_destination\` 静默预热），不要在选项里激活指向未生成区块的任务。
完成 \`map/chunks/c_0_0.chunk.ts\` 并通过 \`gsk_check\` 即可收尾！`;
      } else if (occasion) {
        head = `本次任务：${occasion}\n请在 \`bible/story.ts\`（以及需要时的 \`map/regions.ts\` 或已有区块文件）上延续这部渐进式、多线并行的改编剧本——认真消费下方新事件队列与各实体已有 flags，回应玩家刚刚的坐标、选择与人物去向，推进新的篇章悬念、主线与支线。若修改已有区块对话，所有 \`activate_quest\` / \`move_npc\` 必须指向下方已生成且可步行抵达的区块。`;
      } else {
        head = `本次任务：以当前玩家主角「${hero.name}」为主视角，为《${campaign.game.titleZh}》（gameId="${campaign.game.id}"，异变：${campaign.game.incident}）迅速开启冒险（你每写完一个通过检查的文件，系统都会立刻实时上架给玩家）：
1. 先写入 \`map/regions.ts\`（宏观区域画卷）；
2. 再写入 \`bible/story.ts\`（≥3 章、每章 ≥2 步主线并按章节排序；切勿在 \`questChain\` 里写静态 \`discoveredVia\` / \`sourceNpcName\`）；
3. 最后写入 \`map/chunks/c_0_0.chunk.ts\`（起始神社是和平安全区，原样保留 \`ground\`、\`overlay\`、\`structures\`，不放敌对 \`kind: "enemy"\`，只在 \`entities\` 中布置开场人物与事件；所有 \`activate_quest\` / \`move_npc\` 必须指向已生成区块，远方方向仅用 \`prioritize_destination\` 静默预热）。`;
      }

      const ctxBlock = buildPlayerAndQueueBlock(consumerId, latest, getPlayer, runtimeHooks);
      const userBrief = `${head}${existingSummary}${questProgress}${shrineOriginBlock}

${ctxBlock.text}

提示中的东西南北请与 \`targetChunk\` 坐标一致（cy-1=北，cy+1=南，cx-1=西，cx+1=东）。`;
      return { userBrief, consumeUpToSeq: ctxBlock.consumeUpToSeq };
    },
    repo,
    getCompiled,
    requiredFiles,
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
  opts?: { fastBootstrap?: boolean },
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
          `（gsk_check 硬校验：下列非抵达型主线/支线步骤的 completeFlag 必须能在本区块里被设置——对话 setFlag、战斗 defeatFlag 或遭遇战 victoryFlag 皆可——否则玩家到了也完成不了，主线断档。）\n` +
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

      const generatedChunksList = summarizeGeneratedChunksForPrompt(latest, key);
      const ungenDirNote = summarizeUngeneratedDirections(cx, cy, latest);
      const bootstrapSpeedNote = opts?.fastBootstrap
        ? `\n【⚡ 开局首站快速落地要求】：这是紧邻神社的首站区块，请直接善用 21 种现成东方建筑地标一次写出 \`${targetFile}\`（**本块暂不花额外轮次绘制 \`assets/*.asset.ts\`**），让玩家走出神社第一时间就能畅通无阻地踏入并体验战斗/互动！\n`
        : "";

      const userBrief = `本次任务：创作 \`${targetFile}\`（目标区块 (${cx}, ${cy})，相对神社方位：${describeRelativeDirection(cx, cy)}）。
所属区域：${regionObj?.name ?? regInfo.id}（biome: "${regInfo.biome}" —— ${biome?.description ?? ""}，区域定位：${regionObj?.description ?? ""}）
${storyBrief}
${bootstrapSpeedNote}
【当前世界已生成且可步行抵达的区块（严格铁律：NPC 台词、木牌、activate_quest 与 move_npc 只能指向下列已生成区块或本区块 (${cx},${cy})！）】：
${generatedChunksList}
- ${ungenDirNote}

【全局区域方位参考（仅作地形风格与方位参考，未生成方向禁止催促玩家立刻前往）】：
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
请直接创作并写入 \`${targetFile}\`${opts?.fastBootstrap ? "（优先一次落盘通过 gsk_check）" : "（若想配一个原创地标或专属贴图，可先写 `assets/<id>.asset.ts` 再引用；复杂连锁对话可用 `gsk_wire_dialogue` 校验与自动接线）"}。`;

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
