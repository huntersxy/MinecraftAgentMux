// Data for known publications and capability families. A matching name
// establishes relevance only. The server may change every activation rule.
export interface HelperProfile {
  readonly id: string;
  readonly name: string;
  readonly tool: string;
  readonly needsCanopy?: boolean;
  readonly names: readonly string[];
  readonly topics: RegExp;
  readonly blocks: RegExp;
  readonly hint: string;
}

export interface PublicationPage {
  readonly title: string;
  readonly path: string;
  readonly topics: readonly string[];
  readonly text: string;
}

export interface Publication {
  readonly mod: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly minecraft: string;
  readonly root: string;
  readonly pages: readonly PublicationPage[];
}

export const helperProfiles: readonly HelperProfile[] = [
  {
    id: 'tree_felling', name: '一键砍树', tool: 'axe', needsCanopy: true,
    names: ['一键砍树', '一键伐木', '连锁砍树', '连锁伐木', '树倒', 'tree felling', 'tree harvester', 'treeharvester',
      'fallingtree', 'falling tree', 'treechop', 'treecapitator', 'timber', 'tree_felling'],
    topics: /伐木|砍树|木材|原木|木头|木板|木棍|wood|lumber|tree|logs?|planks?|sticks?/i,
    blocks: /_(?:log|wood|stem|hyphae)$/,
    hint: '采集天然树木时优先用斧，先检查树冠、建筑保护和实际掉落。不要把木屋当成树。',
  },
  {
    id: 'vein_mining', name: '连锁采矿', tool: 'pickaxe',
    names: ['连锁采矿', '连锁挖矿', '连锁挖掘', '矿脉挖掘', '一键挖矿', 'vein mining', 'veinminer', 'veinmining',
      'ftbultimine', 'ftb ultimine', 'ore excavation', 'oreexcavation', 'vein_mining'],
    topics: /挖矿|采矿|矿石|矿脉|_ore|vein|mining/i,
    blocks: /_ore$/,
    hint: '仅在安全、已探明的同类矿脉上考虑连锁。先核实按键、工具等级和相邻流体。',
  },
];

export const publications: readonly Publication[] = [
  {
    mod: 'ae2', name: 'Applied Energistics 2', aliases: ['AE', 'AE2', '应用能源', '应用能源2', 'appliedenergistics2'],
    minecraft: '1.21.1', root: 'https://guide.appliedenergistics.org/1.21.1/',
    pages: [
      { title: 'AE2 入门', path: 'getting-started/', topics: ['入门', '开局', '起步', '教程', '攻略', 'guide', 'getting started'],
        text: '先定位陨石，获取赛特斯石英资源和压印模板。用充能器和水中合成准备后续材料，具体配方以当前整合包为准。' },
      { title: '充能器与手摇供电', path: 'items-blocks-machines/charger/',
        topics: ['充能器', '充电器', '手摇', '供电', '曲柄', '指南针', 'charger', 'wooden_crank', 'compass', 'charged_certus_quartz_crystal'],
        text: '把指南针或赛特斯石英放入充能器。没有电网时，把木曲柄装在顶部或底部，连续右键曲柄，确认物品已充能再取出。也可从上下接入 AE 或 FE。' },
      { title: '寻找陨石与模板', path: 'ae2-mechanics/meteorites/',
        topics: ['陨石', '神秘方块', '模板', 'meteorite', 'mysterious_cube', 'press'],
        text: '在充能器中加工普通指南针。主手拿陨石指南针后，用 mc_lua 执行 return mc.player.compass() 读取指针。旋转时在身边搜索神秘方块，没有命中则继续探索新区域。检查陨石中心的石英母岩与晶簇，从神秘方块取得压印模板。' },
      { title: '压印器与处理器', path: 'items-blocks-machines/inscriber/',
        topics: ['inscriber', 'processor', '压印器', '压印机', '处理器', '印刷电路'],
        text: '制作处理器前确认压印模板和配方。检查输入槽、能量和成品槽。并行处理时可调小各机器的输入缓冲，减少第一台囤料。' },
      { title: 'ME 网络存储', path: 'ae2-mechanics/import-export-storage/',
        topics: ['storage_bus', 'storage_cell', '存储总线', '存储元件', '存储系统', 'ME网络', 'ME系统'],
        text: '先明确要把物品存入网络还是让网络直接使用外部库存。可用存储元件，也可用存储总线接入已有容器。' },
      { title: '频道与布线排查', path: 'ae2-mechanics/channels/',
        topics: ['channel', 'smart_cable', '频道', '智能线缆', '布线'],
        text: '用智能线缆观察频道使用情况。从控制器沿路径检查瓶颈，减少多条相同距离的路径和环路。' },
      { title: '福鲁伊克斯水晶', path: 'items-blocks-machines/fluix_crystal/',
        topics: ['fluix', '福鲁伊克斯', '福鲁伊克斯水晶', '水中合成'],
        text: '把充能赛特斯石英、红石粉和下界石英一起投入水中，回收生成的水晶并检查背包。' },
    ],
  },
];
