/**
 * 博丽神社起始片区（以神社南北中轴左右对称的 T 形四块）：
 *
 *            (0,-1) 北：留给 Agent 的世界
 *   (-1,0) 西翼·秋 ── (0,0) 境内 ── (1,0) 东翼·春
 *                      (0,1) 南参道
 *
 * - (0,0) 与 (0,1) 自身沿南北中轴严格左右对称（版式只写左半边，右半边自动镜像）；
 * - (-1,0) 是 (1,0) 的镜像：同样的池塘、栈桥亭、龙神像与石坛轮廓，春樱换成秋枫；
 * - 只放通用神社风物、小妖与试炼，不绑定任何原作异变主线或原作角色。
 */

import { ChunkData, Placement, WorldEntity } from "./types";
import { SEED_BARRIER_TRIAL_ENCOUNTER_ID } from "./seedEncounter";
import {
  mirrorHalf, mirrorPlacements, mirrorRows, mirrorX, parseGroundRows, parseOverlayRows, symmetricPlacements,
} from "./seedLayout";

/** (0,0) 博丽神社·境内的通用日常可交互风物（和平安全区，0 敌对怪，保留大片庭院供 Agent 布置 NPC） */
export function createFixedShrineOriginEntities(): WorldEntity[] {
  return [
    {
      id: "seed_offering_box",
      kind: "shrine_spot",
      name: "博丽赛钱箱",
      title: "神社参拜与御神签",
      x: 7,
      y: 7,
      marker: "⛩",
      appearance: { hair: "#ffd166", outfit: "#c9373b", accent: "#fff8f0", hat: "none" },
      dialogue: [
        {
          id: "start",
          speaker: "博丽赛钱箱",
          title: "略显陈旧的木制赛钱箱",
          text: "箱盖上落着几片樱花瓣，旁边摆着一支红漆竹签筒。出门巡视幻想乡之前，要不要先摇一签试试手气？",
          choices: [
            {
              label: "投一枚香火钱，诚心摇一签",
              reply: "竹签清脆落出——『大吉·风清气朗』！签文写着：「南参道小妖喧闹，西翼红叶下有毛玉称王，东翼灵泉结界待人一试——三处走遍，方可出山。」",
              setFlag: "seed_drew_omikuji",
              giveItem: {
                id: "item_seed_shrine_omamori",
                name: "博丽平安御守",
                kind: "charm",
                element: "灵",
                power: 6,
                desc: "红白丝线编织的神社护符，拿在手里总觉得脚步轻快了几分。",
              },
              nextNode: "after_draw",
            },
            {
              label: "顺手擦拭赛钱箱并默祷片刻",
              reply: "清风拂过拜殿檐角的铃铛，发出叮当轻响。内心沉静下来，体力和灵力也隐约充盈了不少。",
              heal: true,
              nextNode: null,
            },
            {
              label: "先四处逛逛",
              nextNode: null,
            },
          ],
        },
        {
          id: "after_draw",
          speaker: "博丽赛钱箱",
          text: "（你收好了签文与平安御守。赛钱箱里似乎回响着微弱却令人安心的灵脉波动。）",
          nextNode: null,
        },
      ],
    },
    {
      id: "seed_shrine_well",
      kind: "shrine_spot",
      name: "神社古井",
      title: "清冽山泉",
      x: 4,
      y: 11,
      marker: "✦",
      appearance: { hair: "#76d7ff", outfit: "#4a8ab5", accent: "#e8fbff", hat: "none" },
      dialogue: [
        {
          id: "start",
          speaker: "神社古井",
          title: "沁凉甘冽的地下灵泉",
          text: "井台旁摆着一只木勺与粗陶茶碗，水面映出澄澈的天色。往南穿鸟居是千本鸟居参道，东西两翼各有一座龙神石坛。",
          choices: [
            {
              label: "舀一勺山泉小憩片刻（恢复体力与灵力）",
              reply: "甘冽的泉水驱散了倦意，体力与灵力已完全恢复！",
              heal: true,
              nextNode: null,
            },
            {
              label: "俯身细看井水波纹",
              reply: "水面泛起一圈细微的灵力涟漪——南面参道聚着几只爱捣乱的小妖，西翼擂台上一团大得离谱的毛玉正在发号施令，东翼灵泉的结界幻影也在等人挑战。",
              nextNode: null,
            },
          ],
        },
      ],
    },
    {
      id: "seed_shrine_board",
      kind: "clue",
      name: "境内木告示牌",
      title: "出巡备忘录",
      x: 11,
      y: 11,
      marker: "?",
      appearance: { hair: "#e8c488", outfit: "#8c633a", accent: "#fff3d6", hat: "none" },
      dialogue: [
        {
          id: "start",
          speaker: "境内木告示牌",
          title: "字迹洒脱的墨笔木牌",
          text: "木牌上钉着两张宣纸：一张写着大地图驱妖与弹幕决斗心得，另一张画着神社周边的简略游览指引。",
          choices: [
            {
              label: "查看「驱妖与符卡对决心得」",
              nextNode: "guide",
            },
            {
              label: "查看「神社周边去处」",
              nextNode: "nearby",
            },
            {
              label: "合上离开",
              nextNode: null,
            },
          ],
        },
        {
          id: "guide",
          speaker: "境内木告示牌",
          text: "【大地图动作战】J / 左键射击御札或星弹，K / 右键挥动拂尘/扫帚斩消敌弹，Space / Shift 闪避无敌。\n【垂直 STG 符卡战】方向键 / WASD 移动，按住 Shift 低速显露判定点精准擦弹，Z 射击，X 释放清屏符卡（Bomb）。",
          nextNode: null,
        },
        {
          id: "nearby",
          speaker: "境内木告示牌",
          text: "· 正南穿鸟居 →「南参道与千本鸟居」：毛玉与提灯妖精在参道撒欢，正好活动筋骨。\n· 正西沿石径 →「西翼·红叶擂台」：毛玉大王占了擂台，带着小弟拦路。\n· 正东沿石径 →「东翼·灵泉试炼坛」：龙神石像前可挑战四符卡结界幻影。\n· 拜殿后的裏参道往北 → 出山之路，外面的幻想乡正等着你。",
          nextNode: null,
        },
      ],
    },
    {
      id: "seed_jizo_charm",
      kind: "treasure",
      name: "奉纳灵力匣",
      title: "地藏像旁的漆木小匣",
      x: 4,
      y: 13,
      marker: "✦",
      appearance: { hair: "#ffd166", outfit: "#a83846", accent: "#fff5d6", hat: "none" },
      disappearIfFlag: "seed_got_shrine_crystal",
      dialogue: [
        {
          id: "start",
          speaker: "奉纳灵力匣",
          text: "地藏像脚边放着一只干净的朱漆小匣，里头盛着一枚温润透亮的清净灵晶。",
          choices: [
            {
              label: "收下「清净灵晶」",
              reply: "清净灵晶化作微光收入袖中！",
              setFlag: "seed_got_shrine_crystal",
              giveItem: {
                id: "item_seed_pure_crystal",
                name: "清净灵晶",
                kind: "material",
                element: "灵",
                power: 8,
                desc: "凝聚博丽神社朝露灵气的晶石，握在掌心暖意融融。",
              },
              nextNode: null,
            },
            {
              label: "暂且留在原地",
              nextNode: null,
            },
          ],
        },
      ],
    },
  ];
}


// ───────────────────────────── (0,0) 博丽神社·境内 ─────────────────────────────
// 南北中轴对称：拜殿-赛钱箱-石板参道-鸟居一线居中；两侧神木、石灯笼、狛犬地藏、莲池成对。
// 拜殿后的裏参道 (row 0) 是向北出山的路，东西大道 (row 8~9) 通往两翼，参道 (col 7~8) 向南。

const ORIGIN_GROUND_HALF = [
  ";;;=====",
  ";k;=gggg",
  ";;k=gggg",
  ";,,=gggg",
  ",d,=gggg",
  ",,,=gggg",
  ",d,=gggg",
  ",,,=ggg=",
  "========",
  "========",
  ",~~,ggg=",
  ",~~,ggg=",
  ";,,,,,,=",
  ";;,d,,,=",
  ";k;,,,,=",
  ";;;k,,,=",
];

const ORIGIN_OVERLAY_HALF = [
  "P.P.....",
  ".K......",
  "P.......",
  "........",
  "....A...",
  "B.r.....",
  "........",
  ".e...A..",
  "........",
  "........",
  ".l......",
  "..j..A..",
  "e.......",
  "K....J..",
  ".P......",
  "K...A...",
];

/** 构建固定开场的博丽神社 (0,0) 区块（和平安全区，含通用神社风物互动，0 敌对怪） */
export function createFixedShrineOriginChunk(): ChunkData {
  const structures: Placement[] = [
    { prefab: "shrine_hall", x: 5, y: 3 },
    { prefab: "offering_box", x: 7, y: 6 },
    { prefab: "torii", x: 6, y: 13 },
    ...symmetricPlacements([{ prefab: "big_tree", x: 1, y: 3 }]),
    { prefab: "well", x: 4, y: 10 },
    { prefab: "pagoda_lantern", x: mirrorX(4), y: 10 },
  ];
  return {
    cx: 0,
    cy: 0,
    biome: "shrine_grounds",
    region: "hakurei_shrine",
    title: "博丽神社·境内",
    ground: parseGroundRows(mirrorHalf(ORIGIN_GROUND_HALF)),
    overlay: parseOverlayRows(mirrorHalf(ORIGIN_OVERLAY_HALF)),
    structures,
    entities: createFixedShrineOriginEntities(),
    notes: "固定开场起始神社（和平安全区）：拜殿后裏参道向北出山，东西大道通两翼，鸟居参道向南。",
    origin: "seed",
  };
}

// ───────────────────────────── (0,1) 南参道与千本鸟居 ─────────────────────────────
// 同样沿中轴对称：三重鸟居叠成千本鸟居廊，两侧樱枫夹道；下方演武广场两侧各一座摊棚与神木。

const SOUTH_GROUND_HALF = [
  ";k;,,,,=",
  "k;,,d,,=",
  ";,,,,,,=",
  ",d,,,,,=",
  ",,,k,,,=",
  ",,d,,,,=",
  ",,,,,,,=",
  ",gg,,,,=",
  ",gggggg=",
  "========",
  "========",
  ",,,g___=",
  ",,,g___=",
  ",,,g___=",
  ";,,gggg=",
  ";;k,,,,=",
];

const SOUTH_OVERLAY_HALF = [
  "K.Y.....",
  "..r.A...",
  "Y.......",
  ".K..e...",
  "........",
  "K.Y.A...",
  "........",
  "........",
  "........",
  "........",
  "........",
  "...A....",
  "........",
  "e.......",
  "...A....",
  "Y.K.....",
];

/** (0,1) 博丽神社·南参道与千本鸟居（3 只不同弹幕习性的大地图小妖 + 对称两侧的茶棚与宝匣） */
export function createFixedSouthApproachChunk(): ChunkData {
  const structures: Placement[] = [
    { prefab: "torii", x: 6, y: 2 },
    { prefab: "torii", x: 6, y: 4 },
    { prefab: "torii", x: 6, y: 6 },
    ...symmetricPlacements([
      { prefab: "market_stall", x: 1, y: 7 },
      { prefab: "big_tree", x: 1, y: 12 },
    ]),
  ];
  return {
    cx: 0,
    cy: 1,
    biome: "shrine_grounds",
    region: "hakurei_shrine",
    title: "博丽神社·南参道与千本鸟居",
    ground: parseGroundRows(mirrorHalf(SOUTH_GROUND_HALF)),
    overlay: parseOverlayRows(mirrorHalf(SOUTH_OVERLAY_HALF)),
    structures,
    entities: createSouthApproachEntities(),
    notes: "固定开场起始片区：千本鸟居参道、演武广场与两侧茶棚，参道上有骚乱小妖。",
    origin: "seed",
  };
}

/** (0,1) 的通用风物与骚乱小妖 */
function createSouthApproachEntities(): WorldEntity[] {
  return [
    {
      id: "seed_teahouse_rest",
      kind: "shrine_spot",
      name: "参道无主茶棚",
      title: "奉茶歇脚处",
      x: 2,
      y: 8,
      marker: "⛩",
      appearance: { hair: "#ffd166", outfit: "#a86a3d", accent: "#fff3d6", hat: "none" },
      dialogue: [
        {
          id: "start",
          speaker: "参道无主茶棚",
          title: "木桌上温着一壶焙茶与几块草饼",
          text: "棚柱上压着一张路过参拜客留下的纸条：「参道近来冒出几只调皮毛玉与提灯妖精，好在身手俐落些就能轻松赶跑。听说神社东西两翼的石坛上，一边有结界幻影试炼，一边被毛玉大王占了当擂台。」",
          choices: [
            {
              label: "喝一杯热茶歇歇脚（恢复体力与灵力）",
              reply: "清香的焙茶暖入肺腑，体力与灵力已完全恢复！",
              heal: true,
              nextNode: null,
            },
            {
              label: "收好心意继续巡逻",
              nextNode: null,
            },
          ],
        },
      ],
    },
    {
      id: "seed_path_treasure",
      kind: "treasure",
      name: "参道阴阳灵符匣",
      title: "落花丛中的封印木匣",
      x: 13,
      y: 8,
      marker: "✦",
      appearance: { hair: "#ff9b54", outfit: "#7d2d3b", accent: "#ffe6b3", hat: "none" },
      disappearIfFlag: "seed_got_path_talisman",
      dialogue: [
        {
          id: "start",
          speaker: "参道阴阳灵符匣",
          text: "右侧摊棚的柜台下静静躺着一只木匣，打开一看是几张绘工精致的镇魂灵札。",
          choices: [
            {
              label: "收下「参道镇魂札」",
              reply: "获得了「参道镇魂札」！",
              setFlag: "seed_got_path_talisman",
              giveItem: {
                id: "item_seed_path_talisman",
                name: "参道镇魂札",
                kind: "charm",
                element: "灵",
                power: 10,
                desc: "绘有朱砂灵纹的镇魂御札，对付骚乱的野生小妖格外顺手。",
              },
              nextNode: null,
            },
            {
              label: "先不动它",
              nextNode: null,
            },
          ],
        },
      ],
    },
    {
      id: "seed_kedama_scout",
      kind: "enemy",
      name: "骚动的白毛玉",
      title: "参道游荡小妖",
      x: 5,
      y: 12,
      marker: "⚔",
      appearance: { customSprite: "seed_kedama", hair: "#f6f8ff", outfit: "#cfd9f2", accent: "#78c8ff", hat: "none" },
      combat: {
        hp: 42,
        speed: 44,
        aggroRadius: 6,
        patrolRadius: 2.5,
        pattern: "spread",
        fireIntervalMs: 1350,
        bulletSpeed: 96,
        bulletColor: "#78c8ff",
        damage: 10,
        defeatFlag: "seed_defeated_kedama_south",
        dropItem: {
          id: "item_seed_kedama_fluff",
          name: "松软毛玉绒",
          kind: "material",
          element: "自然",
          power: 5,
          desc: "退治参道白毛玉后飘落的一团软绵绵绒毛，带着微弱妖气。",
        },
      },
      dialogue: [{ speaker: "骚动的白毛玉", text: "噗哟噗哟！（在参道石板上滚来滚去，朝你喷出一排蓝白弹幕！）" }],
    },
    {
      id: "seed_fairy_lantern",
      kind: "enemy",
      name: "恶作剧提灯妖精",
      title: "参道捣蛋鬼",
      x: 10,
      y: 12,
      marker: "⚔",
      appearance: { customSprite: "seed_lantern_fairy", hair: "#ffd966", outfit: "#ff7b47", accent: "#fff6a8", hat: "wings" },
      combat: {
        hp: 54,
        speed: 38,
        aggroRadius: 6.5,
        patrolRadius: 2.8,
        pattern: "ring",
        fireIntervalMs: 1650,
        bulletSpeed: 90,
        bulletColor: "#ff9b54",
        damage: 12,
        defeatFlag: "seed_defeated_fairy_south",
      },
      dialogue: [{ speaker: "恶作剧提灯妖精", text: "嘻嘻！今天参道上好热闹，吃我一记环形灯火花！" }],
    },
    {
      id: "seed_wisp_rusher",
      kind: "enemy",
      name: "突进鬼火灵",
      title: "山门游魂",
      x: 7,
      y: 13,
      marker: "⚔",
      appearance: { customSprite: "seed_wisp_spirit", hair: "#9d6cff", outfit: "#6ef3ff", accent: "#ffffff", hat: "none" },
      combat: {
        hp: 48,
        speed: 52,
        aggroRadius: 6,
        patrolRadius: 2.2,
        pattern: "dash",
        fireIntervalMs: 1450,
        bulletSpeed: 106,
        bulletColor: "#b88cff",
        damage: 12,
        defeatFlag: "seed_defeated_wisp_south",
      },
      dialogue: [{ speaker: "突进鬼火灵", text: "幽蓝鬼火呼啸聚拢，径直朝你的方向冲来！" }],
    },
  ];
}

// ───────────────────────────── 两翼：(1,0) 东翼·春 与 (-1,0) 西翼·秋 ─────────────────────────────
// 东翼写全 16 列；西翼是它的严格镜像（池塘、栈桥亭、龙神像、石坛轮廓一一对应），只把春樱换成秋枫。

const EAST_WING_GROUND = [
  ";;k;;;;==;;;k;;;",
  ";~~~~~,==,,;;;k;",
  ";~WW~~,==,,,,,;;",
  ";~~~~~,==,,,,,,;",
  ";~~~~~,==ggggggg",
  ",,~HH~,==g_____g",
  ",,,HH,,==g_____g",
  ",d,HH,d==g_____g",
  "================",
  "================",
  ",,,,,,,==g_____g",
  ",,,,,,,==g_____g",
  ",d,,,,,==g_____g",
  ";,,,d,,==ggggggg",
  ";;k,,,,==,,,,k;;",
  ";;;;k;;==;;;;;;;",
];

const EAST_WING_OVERLAY = [
  "P..K..........KP",
  "..l......A...K..",
  "...............P",
  "j..............K",
  ".l....j..A.....A",
  "G.....G.........",
  "................",
  ".u....u.........",
  "................",
  "................",
  "................",
  "................",
  ".u..............",
  "K..u.....A.....A",
  ".K..........K...",
  "P.K...........P.",
];

const EAST_WING_STRUCTURES: Placement[] = [
  { prefab: "lake_pavilion", x: 2, y: 3 },
  { prefab: "dragon_statue", x: 11, y: 2 },
  { prefab: "big_tree", x: 2, y: 11 },
];

/** 春 → 秋：樱树换红枫、蓝花换红花、荧光菇换红蘑菇、落樱草地换野花草甸 */
const AUTUMN_OVERLAY_SWAP: Record<string, string> = { K: "Y", u: "r", G: "M" };
const AUTUMN_GROUND_SWAP: Record<string, string> = { k: "d" };

/** (1,0) 博丽神社·东翼灵泉试炼坛（栈桥亭、龙神石像、守坛小妖与 4 符卡结界试炼 Boss） */
export function createFixedEastSpringChunk(): ChunkData {
  return {
    cx: 1,
    cy: 0,
    biome: "shrine_grounds",
    region: "hakurei_shrine",
    title: "博丽神社·东翼灵泉试炼坛",
    ground: parseGroundRows(EAST_WING_GROUND),
    overlay: parseOverlayRows(EAST_WING_OVERLAY),
    structures: EAST_WING_STRUCTURES.map((s) => ({ ...s })),
    entities: createEastWingEntities(),
    notes: "固定开场起始片区（春之翼）：灵泉栈桥亭、龙神石像、守坛小妖与四符卡结界试炼战。",
    origin: "seed",
  };
}

/** (-1,0) 博丽神社·西翼红叶擂台（东翼的镜像；毛玉大王与小弟占据擂台） */
export function createFixedWestAutumnChunk(): ChunkData {
  return {
    cx: -1,
    cy: 0,
    biome: "shrine_grounds",
    region: "hakurei_shrine",
    title: "博丽神社·西翼红叶擂台",
    ground: parseGroundRows(mirrorRows(EAST_WING_GROUND, AUTUMN_GROUND_SWAP)),
    overlay: parseOverlayRows(mirrorRows(EAST_WING_OVERLAY, AUTUMN_OVERLAY_SWAP)),
    structures: mirrorPlacements(EAST_WING_STRUCTURES),
    entities: createWestWingEntities(),
    notes: "固定开场起始片区（秋之翼）：与东翼镜像对称的红叶池亭与龙神石坛，毛玉大王占坛为王。",
    origin: "seed",
  };
}

/** (1,0) 东翼的风物、守坛小妖与结界试炼 Boss */
function createEastWingEntities(): WorldEntity[] {
  return [
    {
      id: "seed_lotus_chest",
      kind: "treasure",
      name: "栈桥莲华灵露",
      title: "水上凉亭中的琉璃小瓶",
      x: 3,
      y: 4,
      marker: "✦",
      appearance: { hair: "#6de4ff", outfit: "#2c6e91", accent: "#e8fbff", hat: "none" },
      disappearIfFlag: "seed_got_lotus_dew",
      dialogue: [
        {
          id: "start",
          speaker: "栈桥莲华灵露",
          text: "凉亭栏杆边放着一小瓶凝结着灵潭晨露的琉璃瓶，瓶身散发着清冽的灵力光泽。",
          choices: [
            {
              label: "收下「后山灵泉露」",
              reply: "清凉灵气顺着指尖沁入体内，获得了「后山灵泉露」！",
              setFlag: "seed_got_lotus_dew",
              giveItem: {
                id: "item_seed_lotus_dew",
                name: "后山灵泉露",
                kind: "material",
                element: "自然",
                power: 9,
                desc: "博丽后山灵潭凝聚的清露，可提神凝气，隐隐带着莲香。",
              },
              nextNode: null,
            },
            {
              label: "先留在这里赏景",
              nextNode: null,
            },
          ],
        },
      ],
    },
    {
      id: "seed_barrier_stele",
      kind: "shrine_spot",
      name: "古结界石碑",
      title: "符卡试炼铭文",
      x: 12,
      y: 4,
      marker: "⛩",
      appearance: { hair: "#ffd166", outfit: "#6c6a78", accent: "#fff8e8", hat: "none" },
      dialogue: [
        {
          id: "start",
          speaker: "古结界石碑",
          title: "龙神石像前刻满符文的古碑",
          text: "碑文写道：「凡入博丽东翼结界试炼坛者，当循幻想乡符卡决斗之礼——以华美弹幕定胜负，不伤性命。按住 Shift 显露判定点穿针引线，危急时以 X 键展开符卡清场。」",
          choices: [
            {
              label: "在石碑前凝神调息（恢复体力与灵力）",
              reply: "龙神石像的微光轻拂而过，体力与灵力已完全恢复，随时可以迎战！",
              heal: true,
              nextNode: null,
            },
            {
              label: "收起心神",
              nextNode: null,
            },
          ],
        },
      ],
    },
    {
      id: "seed_water_sprite",
      kind: "enemy",
      name: "灵潭水妖精",
      title: "林泉守护小妖",
      x: 5,
      y: 7,
      marker: "⚔",
      appearance: { customSprite: "seed_lantern_fairy", hair: "#6de4ff", outfit: "#3a7ca5", accent: "#e0fbff", hat: "wings" },
      combat: {
        hp: 52,
        speed: 40,
        aggroRadius: 6,
        patrolRadius: 2.4,
        pattern: "spiral",
        fireIntervalMs: 1250,
        bulletSpeed: 94,
        bulletColor: "#6de4ff",
        damage: 11,
        defeatFlag: "seed_defeated_water_sprite",
      },
      dialogue: [{ speaker: "灵潭水妖精", text: "哗啦啦～这片水潭今天归我玩耍啦，接招吧！" }],
    },
    {
      id: "seed_petal_wisp",
      kind: "enemy",
      name: "樱吹雪小妖",
      title: "后山落樱灵",
      x: 5,
      y: 11,
      marker: "⚔",
      appearance: { customSprite: "seed_wisp_spirit", hair: "#ff8eb8", outfit: "#e85d8a", accent: "#fff0f5", hat: "none" },
      combat: {
        hp: 46,
        speed: 46,
        aggroRadius: 6,
        patrolRadius: 2.5,
        pattern: "aimed",
        fireIntervalMs: 1300,
        bulletSpeed: 102,
        bulletColor: "#ff7eb6",
        damage: 11,
        defeatFlag: "seed_defeated_petal_wisp",
      },
      dialogue: [{ speaker: "樱吹雪小妖", text: "落樱旋舞着凝聚成一串灵弹朝你飞来！" }],
    },
    {
      id: "seed_barrier_trial_boss",
      kind: "boss",
      name: "博丽结界幻影",
      title: "阴阳灵脉的古老试炼",
      x: 12,
      y: 6,
      marker: "⚔",
      encounterId: SEED_BARRIER_TRIAL_ENCOUNTER_ID,
      appearance: {
        customSprite: "seed_yin_yang_orb",
        hair: "#e63946",
        outfit: "#fff8f0",
        accent: "#ffd166",
        hat: "ribbon",
      },
      dialogue: [
        {
          id: "start",
          speaker: "博丽结界幻影",
          title: "悬浮于试炼坛中央的红白阴阳玉",
          text: "红白交映的阴阳玉在结界坛上空缓缓旋转，流光化作清越回响：「远行之前，先试锋芒。吾备有四重结界符卡——花幕、流光彩带、折光星瀑与四隅封魔牢。可愿一战？」",
          choices: [
            {
              label: "「正合我意！开启四符卡弹幕试炼！」",
              effects: [
                {
                  type: "start_battle",
                  encounterId: SEED_BARRIER_TRIAL_ENCOUNTER_ID,
                },
              ],
            },
            {
              label: "「再打一局，让我刷个全收卡！」",
              requireFlag: "seed_trial_cleared",
              effects: [
                {
                  type: "start_battle",
                  encounterId: SEED_BARRIER_TRIAL_ENCOUNTER_ID,
                },
              ],
            },
            {
              label: "「听听这四张符卡有什么门道」",
              nextNode: "brief",
            },
            {
              label: "「我先去四处转转，稍后再来」",
              nextNode: null,
            },
          ],
        },
        {
          id: "brief",
          speaker: "博丽结界幻影",
          title: "阴阳灵脉的古老试炼",
          text: "「一重『博丽阴阳交响阵』以六瓣灵花配流光曲束；二重『镜面折光星瀑』借壁面折射与蝶群分裂；三重『四隅光束封魔牢』先现预告细线再扫射；终重『万华灵泉百花缭乱』汇百花与追踪灵珠于一炉。每收两卡赠一 Bomb，连收三卡增一残机。准备好了吗？」",
          choices: [
            {
              label: "「来吧！接招！」",
              effects: [
                {
                  type: "start_battle",
                  encounterId: SEED_BARRIER_TRIAL_ENCOUNTER_ID,
                },
              ],
            },
            {
              label: "「先去石碑调息一下再来」",
              nextNode: null,
            },
          ],
        },
      ],
    },
  ];
}

/** (-1,0) 西翼的风物、毛玉大王（精英大地图战）与两只小弟；坐标与东翼一一镜像 */
function createWestWingEntities(): WorldEntity[] {
  return [
    {
      id: "seed_maple_chest",
      kind: "treasure",
      name: "红叶灵签匣",
      title: "池亭栏杆边的朱漆小匣",
      x: mirrorX(3),
      y: 4,
      marker: "✦",
      appearance: { hair: "#ffb347", outfit: "#a3342b", accent: "#ffe6b3", hat: "none" },
      disappearIfFlag: "seed_got_maple_charm",
      dialogue: [
        {
          id: "start",
          speaker: "红叶灵签匣",
          text: "红叶落满了池亭的栏杆，一只朱漆小匣被压在叶堆底下，里面是一枚红叶形状的护符。",
          choices: [
            {
              label: "收下「红叶护符」",
              reply: "护符入手微温，像揣着一小片晚秋的阳光。获得了「红叶护符」！",
              setFlag: "seed_got_maple_charm",
              giveItem: {
                id: "item_seed_maple_charm",
                name: "红叶护符",
                kind: "charm",
                element: "炎",
                power: 9,
                desc: "西翼池亭里拾到的红叶护符，据说能让御札烧得更旺。",
              },
              nextNode: null,
            },
            { label: "先不动它", nextNode: null },
          ],
        },
      ],
    },
    {
      id: "seed_ema_rack",
      kind: "shrine_spot",
      name: "绘马挂所",
      title: "龙神石像前挂满绘马的木架",
      x: mirrorX(12),
      y: 4,
      marker: "⛩",
      appearance: { hair: "#ffd166", outfit: "#8c5a2b", accent: "#fff3d6", hat: "none" },
      dialogue: [
        {
          id: "start",
          speaker: "绘马挂所",
          title: "被毛玉啃掉了一角的绘马",
          text: "架子上的绘马写满了参拜客的心愿，最上面一块被啃得坑坑洼洼：「毛玉大王到此一游——这块擂台归本大王了！」",
          choices: [
            {
              label: "在龙神像前合掌调息（恢复体力与灵力）",
              reply: "秋风卷着红叶从龙神像前掠过，体力与灵力已完全恢复。",
              heal: true,
              nextNode: null,
            },
            {
              label: "翻看其他绘马",
              reply: "「希望今年的秋祭别下雨」「求一个不会迷路的方向感」「拜托，让外面的世界也能看到这么好看的红叶」……",
              nextNode: null,
            },
            { label: "离开", nextNode: null },
          ],
        },
      ],
    },
    {
      id: "seed_kedama_king",
      kind: "enemy",
      name: "毛玉大王",
      title: "西翼擂台的霸主",
      x: mirrorX(12),
      y: 6,
      marker: "⚔",
      appearance: { customSprite: "seed_kedama", hair: "#fff1f1", outfit: "#ffb3c1", accent: "#ff6b6b", hat: "none" },
      combat: {
        hp: 220,
        speed: 30,
        aggroRadius: 6.5,
        patrolRadius: 1.6,
        pattern: "ring",
        patterns: ["ring", "spread", "spiral", "aimed"],
        fireIntervalMs: 1150,
        bulletSpeed: 88,
        bulletColor: "#ff8fa3",
        damage: 12,
        scale: 2,
        elite: true,
        defeatFlag: "seed_defeated_kedama_king",
        dropItem: {
          id: "item_seed_kedama_crown",
          name: "毛玉大王的纸王冠",
          kind: "material",
          element: "灵",
          power: 12,
          desc: "毛玉大王头顶那顶歪歪扭扭的折纸王冠，居然还沾着一点灵力。",
        },
      },
      dialogue: [{ speaker: "毛玉大王", text: "噗——哟！！（足有寻常毛玉三倍大的白团子鼓起身子，四面八方地喷出弹幕！）" }],
    },
    {
      id: "seed_kedama_guard_n",
      kind: "enemy",
      name: "毛玉亲卫",
      title: "毛玉大王的小弟",
      x: mirrorX(5),
      y: 7,
      marker: "⚔",
      appearance: { customSprite: "seed_kedama", hair: "#f6f8ff", outfit: "#cfd9f2", accent: "#ffb347", hat: "none" },
      combat: {
        hp: 44,
        speed: 46,
        aggroRadius: 6,
        patrolRadius: 2.4,
        pattern: "spread",
        fireIntervalMs: 1400,
        bulletSpeed: 96,
        bulletColor: "#ffb347",
        damage: 10,
        defeatFlag: "seed_defeated_kedama_guard_n",
      },
      dialogue: [{ speaker: "毛玉亲卫", text: "噗哟！（替大王守门的小毛玉凶巴巴地瞪着你。）" }],
    },
    {
      id: "seed_kedama_guard_s",
      kind: "enemy",
      name: "红叶鬼火",
      title: "绕着擂台打转的游魂",
      x: mirrorX(5),
      y: 11,
      marker: "⚔",
      appearance: { customSprite: "seed_wisp_spirit", hair: "#ffb347", outfit: "#ff6b3d", accent: "#fff3d6", hat: "none" },
      combat: {
        hp: 46,
        speed: 50,
        aggroRadius: 6,
        patrolRadius: 2.5,
        pattern: "dash",
        fireIntervalMs: 1500,
        bulletSpeed: 100,
        bulletColor: "#ff7b47",
        damage: 11,
        defeatFlag: "seed_defeated_kedama_guard_s",
      },
      dialogue: [{ speaker: "红叶鬼火", text: "裹着红叶的鬼火呼地一下朝你扑来！" }],
    },
  ];
}
