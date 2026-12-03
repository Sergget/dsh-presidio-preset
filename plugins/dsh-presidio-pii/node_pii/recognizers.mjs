// node_pii/recognizers.mjs
// 逐字对齐 presidio_pii/chinese_recognizers.py（942 行）。
// 基准模式：Python「无 jieba fallback」——boundaries()/pos_tokens() 恒 null，
// is_common_word() 恒 false；人名/地名/机构/职务全部走 fallback 分支。
// 仅用 Node 标准库。JS 字符串索引 = Python 字符索引（中文均在 BMP，无代理对跨越）。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RECOGNIZER_PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// --------------------------------------------------------------------------- #
// Result
// --------------------------------------------------------------------------- #
export class RecognizerResult {
  constructor(start, end, entityType, score, recognizer) {
    this.start = start;
    this.end = end;
    this.entity_type = entityType;
    this.score = score;
    if (recognizer !== undefined) this.recognizer = recognizer;
  }
}

// --------------------------------------------------------------------------- #
// 身份证校验位 (GB/T 11643-1999)
// --------------------------------------------------------------------------- #
const CITY_CODES = new Set([
  "11", "12", "13", "14", "15",
  "21", "22", "23", "31", "32", "33", "34", "35", "36", "37",
  "41", "42", "43", "44", "45", "46",
  "50", "51", "52", "53", "54",
  "61", "62", "63", "64", "65",
]);
const WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 5, 7, 9, 10, 5, 8, 4, 2, 1];
const MOD_MAP = "10X98765432";

const RE_ID = /(?<![0-9Xx])[1-9]\d{16}[\dXx](?![0-9Xx])/g;
const RE_ID15 = /(?<![0-9])[1-9]\d{14}(?![0-9])/g;
const RE_MOBILE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const RE_LANDLINE = /(?<!\d)0\d{2,3}[-\s]?\d{7,8}(?!\d)/g;
const RE_EMAIL = /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g;
const RE_CREDIT = /(?<![0-9A-Z])[159Y][0-9A-HJ-NPQRTUWXY]\d{6}[0-9A-HJ-NPQRTUWXY]{10}(?![0-9A-Z])/g;
const RE_BANK = /(?<![0-9A-Za-z_\-])\d(?:[ -]?\d){12,18}(?![0-9A-Za-z_\-])/g;
const EPOCH_MS = [1_000_000_000_000, 4_102_444_800_000];
const RE_PASSPORT = /(?<![0-9A-Za-z])[EGMDCHS][A-Z0-9]?\d{8}(?![0-9A-Za-z])/g;
const PLATE_PROVINCE = "京津冀晋蒙辽吉黑沪苏浙皖闽赣鲁豫鄂湘粤桂琼渝川贵云藏陕甘青宁新";
const RE_PLATE = new RegExp(
  "(?<![0-9A-Za-z一-龥])[" + PLATE_PROVINCE + "][A-HJ-NP-Z]" +
  "[A-HJ-NP-Z0-9]{4}[A-HJ-NP-Z0-9挂学警港澳领](?![0-9A-Za-z])", "g");
const RE_IPV4 = /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/g;
const RE_MAC = /(?<![0-9A-Fa-f:])(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}(?![0-9A-Fa-f:])/g;

function idValid(s) {
  if (!/^[1-9]\d{16}[\dXx]$/.test(s)) return false;
  if (!CITY_CODES.has(s.slice(0, 2))) return false;
  let total = 0;
  for (let i = 0; i < 17; i++) total += Number(s[i]) * WEIGHTS[i];
  return s[17].toUpperCase() === MOD_MAP[total % 11];
}

function id15Valid(s) {
  if (!/^[1-9]\d{14}$/.test(s)) return false;
  if (!CITY_CODES.has(s.slice(0, 2))) return false;
  const year = Number(s.slice(6, 8));
  const month = Number(s.slice(8, 10));
  const day = Number(s.slice(10, 12));
  if (!(month >= 1 && month <= 12 && day >= 1 && day <= 31)) return false;
  return year <= 99;
}

function luhn(s) {
  const digits = [...s].filter((c) => isDigitChar(c)).map(Number);
  if (digits.length < 13 || digits.length > 19) return false;
  let total = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits[digits.length - 1 - i];
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    total += d;
  }
  return total % 10 === 0;
}

function isDigitChar(c) {
  return c >= "0" && c <= "9";
}

// --------------------------------------------------------------------------- #
// 词表加载（逐字对齐 _load_lines：strip，去空行，去 # 注释行，去 BOM）
// --------------------------------------------------------------------------- #
function loadLines(file) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  return text.split(/\r?\n/)
    .map((ln) => ln.trim())
    .filter((ln) => ln && !ln.startsWith("#"));
}

/** 读词库 assets/{surnames,admin_areas,titles}.txt（兼容统一包与仓库目录布局） */
export function loadAssets(repoDir) {
  const candidates = [
    repoDir ? path.join(repoDir, "assets") : null,
    repoDir ? path.join(repoDir, "presidio_pii", "assets") : null,
    path.join(RECOGNIZER_PKG_ROOT, "assets"),
    path.join(RECOGNIZER_PKG_ROOT, "presidio_pii", "assets"),
  ].filter(Boolean);
  const dir = candidates.find((d) => fs.existsSync(path.join(d, "surnames.txt"))) || candidates[0];
  return {
    surnames: loadLines(path.join(dir, "surnames.txt")),
    adminAreas: loadLines(path.join(dir, "admin_areas.txt")),
    titles: loadLines(path.join(dir, "titles.txt")),
  };
}

// 繁体姓氏 -> 简体（逐字对齐 _T2S_SURNAME）
const T2S_SURNAME = {
  "張": "张", "劉": "刘", "陳": "陈", "楊": "杨", "黃": "黄", "趙": "赵",
  "吳": "吴", "周": "周", "徐": "徐", "孫": "孙", "馬": "马", "朱": "朱",
  "胡": "胡", "郭": "郭", "何": "何", "高": "高", "林": "林", "羅": "罗",
  "鄭": "郑", "梁": "梁", "謝": "谢", "宋": "宋", "唐": "唐", "許": "许",
  "韓": "韩", "馮": "冯", "鄧": "邓", "曹": "曹", "彭": "彭", "曾": "曾",
  "蕭": "萧", "田": "田", "董": "董", "袁": "袁", "潘": "潘", "於": "于",
  "蔣": "蒋", "蔡": "蔡", "餘": "余", "杜": "杜", "葉": "叶", "程": "程",
  "蘇": "苏", "魏": "魏", "呂": "吕", "丁": "丁", "任": "任", "瀋": "沈",
  "姚": "姚", "盧": "卢", "薑": "姜", "崔": "崔", "鐘": "钟", "譚": "谭",
  "陸": "陆", "汪": "汪", "範": "范", "金": "金", "石": "石", "廖": "廖",
  "賈": "贾", "夏": "夏", "韋": "韦", "付": "付", "方": "方", "白": "白",
  "鄒": "邹", "孟": "孟", "熊": "熊", "秦": "秦", "邱": "邱", "江": "江",
  "尹": "尹", "薛": "薛", "閻": "闫", "段": "段", "雷": "雷", "侯": "侯",
  "龍": "龙", "史": "史", "陶": "陶", "黎": "黎", "賀": "贺", "顧": "顾",
  "毛": "毛", "郝": "郝", "龔": "龚", "邵": "邵", "萬": "万", "錢": "钱",
  "嚴": "严", "覃": "覃", "武": "武", "戴": "戴", "莫": "莫", "孔": "孔",
  "湯": "汤", "溫": "温", "康": "康", "施": "施", "文": "文", "牛": "牛",
  "樊": "樊", "葛": "葛", "邢": "邢", "安": "安", "齊": "齐", "易": "易",
  "喬": "乔", "伍": "伍", "龐": "庞", "顏": "颜", "倪": "倪", "莊": "庄",
  "聶": "聂", "章": "章", "魯": "鲁", "嶽": "岳", "翟": "翟", "殷": "殷",
  "詹": "詹", "申": "申", "歐": "欧", "耿": "耿", "關": "关", "蘭": "兰",
  "焦": "焦", "俞": "俞", "左": "左", "柳": "柳", "甘": "甘", "祝": "祝",
  "包": "包", "寧": "宁", "尚": "尚", "符": "符", "舒": "舒", "阮": "阮",
  "柯": "柯", "紀": "纪", "梅": "梅", "童": "童", "凌": "凌", "畢": "毕",
  "單": "单", "季": "季", "裴": "裴", "霍": "霍", "塗": "涂", "成": "成",
  "苗": "苗", "穀": "谷", "盛": "盛", "曲": "曲", "翁": "翁", "冉": "冉",
  "駱": "骆", "藍": "蓝", "路": "路", "遊": "游", "辛": "辛", "管": "管",
  "柴": "柴", "矇": "蒙", "鮑": "鲍", "華": "华", "喻": "喻", "祁": "祁",
  "蒲": "蒲", "房": "房", "滕": "滕", "屈": "屈", "饒": "饶", "解": "解",
  "牟": "牟", "艾": "艾", "尤": "尤", "陽": "阳", "時": "时", "穆": "穆",
  "農": "农", "司": "司", "卓": "卓", "古": "古", "吉": "吉", "繆": "缪",
  "簡": "简", "車": "车", "項": "项", "連": "连", "蘆": "芦", "麥": "麦",
  "褚": "褚", "婁": "娄", "竇": "窦", "戚": "戚", "岑": "岑", "景": "景",
  "黨": "党", "宮": "宫", "費": "费", "蔔": "卜", "冷": "冷", "晏": "晏",
  "席": "席", "衛": "卫", "米": "米", "柏": "柏", "宗": "宗", "瞿": "瞿",
  "桂": "桂", "全": "全", "佟": "佟", "應": "应", "臧": "臧", "閔": "闵",
  "苟": "苟", "鄔": "邬", "邊": "边", "卞": "卞", "姬": "姬", "師": "师",
  "仇": "仇", "欒": "栾", "隋": "隋", "商": "商", "刁": "刁", "沙": "沙",
  "榮": "荣", "巫": "巫", "寇": "寇", "桑": "桑", "郎": "郎", "甄": "甄",
  "叢": "丛", "仲": "仲", "虞": "虞", "敖": "敖", "鞏": "巩", "明": "明",
  "佘": "佘", "池": "池", "查": "查", "麻": "麻", "苑": "苑", "遲": "迟",
  "鄺": "邝", "封": "封", "樂": "乐", "禹": "禹", "羊": "羊", "慕": "慕",
  "薩": "萨", "南": "南", "宦": "宦", "傅": "傅", "洪": "洪", "閻": "阎",
  "鬱": "郁", "邰": "邰", "戶": "户", "貴": "贵", "郗": "郗", "伊": "伊",
  "虎": "虎", "冀": "冀", "籍": "籍", "鐵": "铁", "芮": "芮", "原": "原",
  "郜": "郜", "樓": "楼", "貢": "贡",
};

//  surnameChars 由 assets 注入（见 getChineseRecognizers）；词表按 assets 引用
// 缓存在 SURNAME_SETS（WeakMap registrar）中：同一 assets 复用同一集合、不重复
// 重建；模块级 SURNAMES/SURNAME_CHARS 始终指向最近注入的集合，供各工厂函数读取。
const SURNAME_SETS = new WeakMap(); // assets -> { surnames, surnameChars }
let SURNAMES = new Set();
let SURNAME_CHARS = new Set();
let T2S_KEYS = Object.keys(T2S_SURNAME);

// --------------------------------------------------------------------------- #
// 通用边界工具
// --------------------------------------------------------------------------- #
const CJK_LO = "一", CJK_HI = "龥";
function isCjk(ch) { return !!ch && CJK_LO <= ch && ch <= CJK_HI; }
function nextIsBoundary(text, end) { return end >= text.length || !isCjk(text[end]); }

const NUMERALS = new Set("一二三四五六七八九十百千万亿零两0123456789");
const QUANTITY_PREFIX = new Set("共分设含计约由");

const PRE_NAME_CHARS = new Set(
  "由是给和与及对向请让叫为找从把将被跟同替帮约见通知告转交在据按依随陪人长户员士生家老总" +
  "查问说讲谈派邀带领提醒询报送收转达委托推荐介绍接待拜访探望看慰问采调研审批签盖任聘升调选" +
  "获"
);
const NON_NAME_CHARS = new Set(
  "的了是在和与及或等中上下内外前后时间性化度量级类者员部门位务项目分之所有无不可" +
  "会能要该此其各每些么什怎为以于对向从由把被将给让使按依据根本也都还就又再才只更" +
  "最很太较比如若则因故但而且并既虽果数据信息统素值况概章键际联测规范需功任应创贯" +
  "谋计情均编历名盖自身调展参整后方案费发期单件求品软熟面层楼门司行省市区县镇乡村" +
  "路街巷道号栋室元万亿百千零两第号年月日次条个家位名种样项类份批期届" +
  "一二三四五六七八九十至说告叫跟但很之同先女开做拿放送交收查看听问答想知打回转陪随帮替约见找" +
  "体现报存储相徽码融括询含确急档围额格述效修填用理表落等值程题配商技术费估算指标全多履哪关"
);
const NUMBER_CHARS = new Set("一二三四五六七八九十百千万亿零两");
const NON_NAME_CHARS_NR = new Set([...NON_NAME_CHARS].filter((c) => !NUMBER_CHARS.has(c)));
// 人名候选之后紧跟这些机构词时，候选几乎肯定是机构名的一部分（"向阳+派出所"）
const ORG_CONT_AFTER_NAME = ["派出所", "检察院", "法院", "法庭", "司法局", "教育局", "民政局",
  "公安局", "教体局", "财政局", "人社局", "卫健委", "医院", "学校", "小学", "中学",
  "大队", "中队", "支队", "中心", "社区", "村委会", "居委会", "工作站"];

const PERSON_STOPWORDS = new Set([
  "封面", "周期", "成熟", "成本", "成为", "万元", "亿元", "百级", "万级", "百万",
  "原则", "原来", "方向", "方案", "方式", "用户", "单位", "内容", "要求", "数据",
  "关系", "场景", "项目", "关键", "位置", "第三方", "第一篇", "第一批",
  "荣获", "余人", "明白", "文明", "阳光", "王朝", "陆军", "卫星", "雷达", "荣誉",
  "古老", "冷笑", "武林", "明星", "宫殿", "师傅", "师兄", "高潮", "洪水", "顾客",
  "辛勤", "胡子", "桂林", "柏林", "石英", "谢谢", "康复", "沙滩", "梅花", "吉祥",
  "范畴", "孙子", "蓝天", "温泉", "白宫", "万人", "万余",
  // 2026-11-24 增补：单字姓氏被普通词汇误命中造成丢字（实际事故：
  // "铁军精神"→"精神"、"宁国/郎溪"地名、"尚未形成"→"形成"）。
  // 这些词以常见姓氏开头、第二字不在 NON_NAME_CHARS 中，逐一收录；
  // 用户侧仍可用 whitelist_path 兜底专有名词。
  "铁军", "铁面", "铁心",
  "宁国", "宁静", "宁德", "南宁",
  "尚未", "尚且",
  "郎溪", "郎中",
  "严查", "严惩", "严防", "严控", "严打", "严明", "严禁", "严肃",
  "严格", "严重", "严谨", "严冬", "严寒", "严阵",
  "单独", "单是", "单一", "单纯",
  "百科", "百万", "百姓",
  // 2026-11-25 增补：市民政局汇报会话（f0ac0bab）发现的公文文风误命中。
  // "高峰"未收录——可能是真人名。
  "成稿", "成立", "成长", "成合",
  "商请", "安排", "全国", "文物",
  "童声", "万户", "查起", "查起诉", "全覆",
  "司法", "明显", "明天", "曾经",
  "于轻", "于涉", "关护", "方针",
  "蓝朋友", "蓝朋", "向阳花", "向阳", "阳花", "农户",
  // "会议在向阳召开"：向阳已被停用，扫描落到"阳召"——也是地名向阳的切分残片
  "阳召",
  // 2026-11-29 增补：41 份真实语料（testdata_v2）统计出的高频误报。
  // 这批词的共性是「以常见姓氏开头 + 公文高频」，靠上下文规则拦不住，
  // 只能显式收录。全部经人工确认不是人名，且不与人名混淆。
  //
  // 合同类：条款用语
  "全称", "付款", "任何", "方支", "甲方", "乙方", "丙方", "丁方",
  "方案方", "签订", "签署", "盖章", "违约", "履行", "条款", "附件",
  // 公文类：文书用语
  "签发", "印发", "转发", "批转", "请示", "报告", "通知", "批复",
  "函复", "抄送", "主题词", "印发稿",
  // 地名与行政区域（常被当作两字人名误判）
  "江苏", "南京", "杭州", "合肥", "芜湖", "济南", "郑州", "福州",
  "武汉", "长沙", "成都", "西安", "慈溪", "余杭", "弋江", "繁昌",
  // 职衔（部分是真人名的高频同形词，但作为独立词出现时几乎都是职务）
  "董事长", "总经理", "副总经理", "负责人", "经办人", "审核人", "审批人",
]);

const COMPOUND_SURNAMES = new Set([
  "欧阳", "司马", "诸葛", "上官", "令狐", "慕容", "司徒", "端木",
  "皇甫", "尉迟", "长孙", "宇文", "轩辕", "东方", "独孤", "南宫",
  "夏侯", "百里", "呼延", "东郭", "南门", "左丘", "羊舌", "梁丘",
  "万俟", "闻人",
]);
// 名单引导词（长词在前，正则从左到右逐位置匹配）
const RE_ROSTER_LEAD = /(学号名单|花名册|名单|名册|参会人员|与会人员|人员|成员|学生|幼儿|同学|专家)[^\n:：]{0,24}[:：]/g;
const RE_ROSTER_TAIL_NUM = /[（(]\s*\d{1,3}\s*[)）]\s*$/;
const ROSTER_NEGATIVE = [
  "身份证", "手机号", "银行卡", "个人信息", "内容要求", "本项目",
  "第一部", "第二部", "第三部", "万元", "成熟", "方面", "原则",
  "数据", "单位", "部门", "用户", "第三方", "封面", "周期", "概况",
];

function leftContextOk(text, start) {
  if (start === 0) return true;
  const prev = text[start - 1];
  if (!isCjk(prev)) {
    // 数字/ASCII 字母前驱：人名紧贴数字/字母的概率极低，一律拒绝
    if (isDigitChar(prev) || (/[A-Za-z]/.test(prev) && prev.charCodeAt(0) < 128)) return false;
    return true;
  }
  if (DIGIT_PREFIX.has(prev)) return false;
  return PRE_NAME_CHARS.has(prev);
}
const ROLE_TAIL_CHARS = new Set("人长员士生家老总");
const DIGIT_PREFIX = new Set("余万多几成");
function strongContext(text, start, end) {
  const leftOk = start === 0 || !isCjk(text[start - 1]) || ROLE_TAIL_CHARS.has(text[start - 1]);
  const rightOk = end >= text.length || !isCjk(text[end]);
  return leftOk && rightOk;
}
/**
 * 剥掉开头的虚词。
 *
 * @param {string} chars 待处理文本
 * @param {Set<string>} charSet 视为虚词的字符集
 * @param {Set<string>} [keep] 即使命中 charSet 也不剥的字符（机构名首字例外集）
 * @returns {string} 剥掉前缀后的剩余部分
 */
function stripLeading(chars, charSet, keep = null) {
  let i = 0;
  while (i < chars.length - 1 && charSet.has(chars[i])
    && !(keep && keep.has(chars[i]))) i++;
  return chars.slice(i);
}
const FUNCTION_CHARS = new Set(
  "的了是在和与及或等对向从由把被将给让使按依据于以经着地得各每该本此其这那哪些" +
  "下内外中前后可不会能要也还就都只更最很较比如若则因故但而且并既虽然全"
);

// 这些字虽然是虚词，但**同时是机构名的高频首字**，不能当引导词剥掉：
//   上 → 上海某某科技有限公司      剥掉后残留「上」
//   太 → 太阳花科技有限公司        剥掉后残留「太」
//   某 → 某某科技有限公司          剥掉后残留「某」（「某某」在 HR 场景常是匿名真名的占位）
// 剥掉的后果是脱敏后仍留一个字，属于静默泄漏。为此单独的排除集，
// 在主体判定与起点计算两处都要跳过它们。
// （「全」保留在 FUNCTION_CHARS 里：「全公司」是真实高频虚词搭配）
const ORG_FIRST_CHAR_KEEP = new Set("上太某");

// 固定无 jieba：boundaries()/pos_tokens() 恒 null，is_common_word() 恒 false
const boundaries = () => null;
const posTokens = () => null;
const isCommonWord = () => false;

// --------------------------------------------------------------------------- #
// 轻量通用识别器（等价 LightRecognizer）
// --------------------------------------------------------------------------- #
class LightRecognizer {
  constructor(entityType, regexStr = "", score = 1.0, validator = null, name = null) {
    this.entity_type = entityType;
    this.score = score;
    this.validator = validator;
    this.name = name || entityType;
    this.supportedEntities = [entityType];
    this.regex = regexStr ? new RegExp(regexStr, "g") : null;
    this.entities = (text) => this.analyze(text);
  }
  analyze(text) {
    if (!this.regex) return [];
    const out = [];
    for (const m of text.matchAll(this.regex)) {
      const s = m.index;
      const e = s + m[0].length;
      const val = m[0];
      if (this.validator && !this.validator(val)) continue;
      out.push(new RecognizerResult(s, e, this.entity_type, this.score, this.name));
    }
    return out;
  }
}

// --------------------------------------------------------------------------- #
// 身份证识别器（校验位验证 + 行政区划有效时降级保留）
// --------------------------------------------------------------------------- #
function makeIdRecognizer() {
  return {
    name: "ChineseIDRecognizer",
    supportedEntities: ["ID_NUMBER"],
    entities(text) {
      const out = [];
      for (const m of text.matchAll(RE_ID)) {
        const s = m[0];
        if (!CITY_CODES.has(s.slice(0, 2))) continue;
        out.push(new RecognizerResult(m.index, m.index + s.length, "ID_NUMBER",
          idValid(s) ? 0.95 : 0.70, "ChineseIDRecognizer"));
      }
      return out;
    },
  };
}
function makeId15Recognizer() {
  return {
    name: "ChineseID15Recognizer",
    supportedEntities: ["ID_NUMBER"],
    entities(text) {
      const out = [];
      for (const m of text.matchAll(RE_ID15)) {
        const s = m[0];
        // 18 位身份证的前 15 位不应重复计数
        if (/^[1-9]\d{16}[\dXx]/.test(text.slice(m.index, m.index + 18))) continue;
        if (id15Valid(s)) {
          out.push(new RecognizerResult(m.index, m.index + s.length, "ID_NUMBER", 0.80,
            "ChineseID15Recognizer"));
        }
      }
      return out;
    },
  };
}
function makeBankCardRecognizer() {
  return {
    name: "BankCardRecognizer",
    supportedEntities: ["BANK_CARD"],
    entities(text) {
      const out = [];
      for (const m of text.matchAll(RE_BANK)) {
        const raw = m[0];
        const digits = raw.replace(/[ \-]/g, "");
        if (digits.length === 13) {
          const num = Number(digits);
          if (num >= EPOCH_MS[0] && num <= EPOCH_MS[1]) continue;
        }
        if (digits.length < 16 && !luhn(digits)) continue;
        const score = luhn(digits) ? 0.80 : 0.45;
        out.push(new RecognizerResult(m.index, m.index + raw.length, "BANK_CARD", score,
          "BankCardRecognizer"));
      }
      return out;
    },
  };
}
function makePassportRecognizer() {
  const lr = new LightRecognizer("PASSPORT", RE_PASSPORT.source, 0.85, null, "PassportRecognizer");
  return lr;
}
function makePlateRecognizer() {
  const lr = new LightRecognizer("LICENSE_PLATE", RE_PLATE.source, 0.80, null, "PlateRecognizer");
  return lr;
}
function makeIpMacRecognizer() {
  return {
    name: "IpMacRecognizer",
    supportedEntities: ["IP_ADDRESS", "MAC_ADDRESS"],
    entities(text) {
      const out = [];
      for (const m of text.matchAll(RE_IPV4)) {
        out.push(new RecognizerResult(m.index, m.index + m[0].length, "IP_ADDRESS", 0.75,
          "IpMacRecognizer"));
      }
      for (const m of text.matchAll(RE_MAC)) {
        out.push(new RecognizerResult(m.index, m.index + m[0].length, "MAC_ADDRESS", 0.80,
          "IpMacRecognizer"));
      }
      return out;
    },
  };
}

// --------------------------------------------------------------------------- #
// 人名（姓 + 1-2 字名）；固定无 jieba → 只走 fallback 分支
// --------------------------------------------------------------------------- #
function makePersonRecognizer() {
  return {
    name: "ChinesePersonRecognizer",
    supportedEntities: ["PERSON"],
    entities(text) {
      const out = [];
      const covered = new Set();
      // 分词模式 (1)：tokens = pos_tokens(text) 恒 null（无 jieba），跳过
      const tokens = posTokens(text);
      if (tokens !== null) { /* 不会执行；保留分支以对齐源码结构 */ }

      // 回退模式
      const bounds = boundaries(text); // 恒 null
      const n = text.length;
      for (let i = 0; i < n; i++) {
        const ch = text[i];
        if (!SURNAME_CHARS.has(ch)) continue;
        // 长名优先，但每个起点都要试 3 字和 2 字
        for (const length of [3, 2]) {
          if (i + length > n) continue;
          const name = text.slice(i, i + length).replace(/\s+$/u, "");
          if (!name || /\s/u.test(name[0])) continue;
          let probe;
          if (name.includes(" ") || name.includes("　")) {
            const compact = name.replace(/ /g, "").replace(/　/g, "");
            if (!(compact.length >= 2 && compact.length <= 3)) continue;
            probe = compact;
          } else {
            probe = name;
          }
          if (![...probe].every(isCjk)) continue;
          // ISSUES#1 方案B：第二字是数字字（张三/李四/王五）不再在此一刀切。
          // 但独立出现仍要求右侧边界安全——右侧贴 CJK（「张三负责」）时
          // 要么是谓语一部分（golden #18），要么是机构名中段，一律拒绝；
          // 右侧是标点/空格/行尾才视为姓名。
          //
          // ISSUES#10：非名字符闸只看**第一、二**字，第三字不参与。
          // 该集合是长期为压误报累加出来的，混进了大量真实人名末字
          // （修/相/之…），一律拦会把「欧阳修」切成「欧阳」+ 残留「修」、
          // 「王羲之」残留「之」——那是静默泄漏。3 字候选本身已受
          // 「右侧必须非 CJK」约束，放宽末字风险可控（golden 57 组已复核）。
          const secondChar = [...probe][1];
          if (secondChar !== undefined
            && NON_NAME_CHARS.has(secondChar) && !NUMBER_CHARS.has(secondChar) && secondChar !== "一") continue;
          if (PERSON_STOPWORDS.has(probe)) continue;
          if (length === 3 && probe.length === 3 && PERSON_STOPWORDS.has(probe.slice(0, 2))) continue;
          const endEarly = i + name.length;
          // "宣州向阳派出所"/"向阳派出所"：名字候选之后紧跟机构词时，候选几乎
          // 肯定是机构名的一部分（向阳+派出所），拒绝；对齐 roster 语义。
          const after = text.slice(endEarly, endEarly + 5);
          if (ORG_CONT_AFTER_NAME.some((s) => after.startsWith(s))) continue;
          // 名字候选的中段（"阳派"中的"派"）与机构词重叠时同样拒绝：
          // 候选第 2 字与后文首字拼出机构前缀（阳派→"派出所"）说明起点偏移了一字。
          if (length === 2 && endEarly < n && isCjk(text[endEarly])) {
            const glued = probe[1] + text[endEarly];
            if (ORG_CONT_AFTER_NAME.some((s) => s.startsWith(glued) && s.length > glued.length)) continue;
          }
          const end = i + name.length;
          if (covered.has(`${i},${end}`)) break;

          // 「任何一方」「某一项」「每一人」：数字字开头的两字候选几乎都是
          // 量词短语的下半截，不是人名。单独放宽「一」后必须补这道闸，
          // 否则「任何一方违约」会被识别成 PERSON:"何一"。
          //
          // 注意：只放宽了「一」（丁一凡这类真实人名需要），其余数字字
          // （三、五、万等）仍按 NON_NAME_CHARS 拦截——放宽会破坏 golden #18
          // 「由张三负责」的既有行为，那是等价性基准的一部分。
          if (probe.length === 2 && probe[1] === '一') {
            const prev = i > 0 ? text[i - 1] : '';
            if ('任何某每'.includes(prev) || NUMBER_CHARS.has(prev)) continue;
          }

          if (!leftContextOk(text, i)) {
            const left = text.slice(Math.max(0, i - 2), i);
            // ISSUES#1 方案B：两字数字字名（张三/李四）在角色词引导下也放行。
            // 与 3 字名同条件：右侧不能贴 CJK（句尾视同安全，防「张三负责」吞谓语）、
            // 过停用词表、并补量词闸——「任何人」「每一个」这类量词短语
            // 的第二字也是数字字，必须拦（对齐上方 probe[1]==='一' 的闸）。
            const isDigitSecondName = length === 2 && NUMBER_CHARS.has(probe[1]);
            const weakRoleOk = ["员工", "职员", "同事", "客户", "联系人"].includes(left)
              && (length === 3 || isDigitSecondName) && (end >= n || !isCjk(text[end]))
              && ![...probe.slice(1)].some((c) => NON_NAME_CHARS.has(c))
              && !PERSON_STOPWORDS.has(probe)
              && !(probe.length === 3 && PERSON_STOPWORDS.has(probe.slice(0, 2)))
              && !(isDigitSecondName && ('任何某每'.includes(text[i - 3] ?? '') || NUMBER_CHARS.has(text[i - 3] ?? '')));
            if (!weakRoleOk) continue;
          }
          if (bounds !== null) {
            // 无 jieba 时不会进入
            if (!bounds.has(i) || !bounds.has(end)) {
              if (!(end < n && /\s/u.test(text[end])) && !strongContext(text, i, end)) continue;
            }
            if (isCommonWord(name)) continue;
          } else {
            // 3 字名只在后面是标点/句末时采纳，避免 "李明开" 吞掉谓语
            if (length === 3 && end < n && isCjk(text[end])) continue;
            // ISSUES#1 方案B：两字数字字名（张三）独立出现时同 3 字名规则——
            // 右侧贴 CJK 要么吞谓语（golden #18「由张三负责」）要么是机构
            // 中段，一律拒绝；右侧标点/空格/句尾才视为姓名。
            if (length === 2 && NUMBER_CHARS.has(probe[1]) && end < n && isCjk(text[end])) continue;
          }
          out.push(new RecognizerResult(i, end, "PERSON", 0.75, "ChinesePersonRecognizer"));
          break;
        }
      }
      return out;
    },
  };
}

// --------------------------------------------------------------------------- #
// 名单型人名（显式名单链）
// --------------------------------------------------------------------------- #
function makeRosterPersonRecognizer() {
  const SEP = "、,，";
  const sepSet = new Set([...SEP]);
  const patSplit = new RegExp(`([${SEP.split("").map(escapeRegex).join("")}])`, "g");
  function validItem(item) {
    if (!(item.length >= 2 && item.length <= 4) || ![...item].every(isCjk)) return false;
    if (PERSON_STOPWORDS.has(item)) return false;
    if (COMPOUND_SURNAMES.has(item.slice(0, 2))) return item.length >= 3;
    return SURNAME_CHARS.has(item[0]);
  }
  return {
    name: "ChineseRosterPersonRecognizer",
    supportedEntities: ["PERSON"],
    entities(text) {
      const out = [];
      for (const lead of text.matchAll(RE_ROSTER_LEAD)) {
        const startLine = lead.index + lead[0].length;
        let endLine = text.indexOf("\n", startLine);
        if (endLine < 0) endLine = text.length;
        let body = text.slice(startLine, endLine);
        let itemBase = startLine;
        if (!body.trim()) {
          itemBase = endLine + 1;
          endLine = text.indexOf("\n", itemBase);
          if (endLine < 0) endLine = text.length;
          body = text.slice(itemBase, endLine);
        }
        if (ROSTER_NEGATIVE.some((neg) => text.slice(Math.max(0, lead.index), endLine).includes(neg))) continue;
        const parts = body.split(patSplit);
        if (parts.length < 5) continue;
        let pos = itemBase;
        const items = [];
        let ok = true;
        for (const part of parts) {
          if (part.length === 1 && sepSet.has(part)) { pos += part.length; continue; }
          if (!part.trim()) { pos += part.length; continue; }
          const leadWs = part.length - part.replace(/^\s+/u, "").length;
          let core = part.trim().replace(/[。．.;；:： ]+$/u, "");
          core = core.replace(RE_ROSTER_TAIL_NUM, "").replace(/\s+$/u, "");
          if (!core || !validItem(core)) { ok = false; break; }
          const s = pos + leadWs;
          items.push([s, s + core.length]);
          pos += part.length;
        }
        if (!ok) continue;
        // ISSUES#1：全两字名（含张三/李四这类数字字名）的短名单也要覆盖。
        // ≥3 项的要求保持不变；2 项名单只在「每项都是两字名」时放行——
        // 长名/复姓误切时通常只剩零散残段，不会恰好凑成两个合格两字名。
        const minItems = items.every(([s, e]) => e - s === 2) ? 2 : 3;
        if (items.length < minItems) continue;
        for (const [s, e] of items) {
          out.push(new RecognizerResult(s, e, "PERSON", 0.80, "ChineseRosterPersonRecognizer"));
        }
      }
      return out;
    },
  };
}

// --------------------------------------------------------------------------- #
// 地名（词表 + 省/市/县/区通名）
// --------------------------------------------------------------------------- #
const LOC_CONT_CHARS = new Set("级域民场长区县市省镇乡村划界内外部门");
const LOC_BLACKLIST_SUFFIX = ["城市", "都市", "城区", "郊区", "市区", "社区", "园区",
  "区域", "辖区", "小区", "地区", "城区", "县区", "省市"];
const RE_ADDR = /[一-龥]{1,12}(?:路|街|大道|巷|弄|胡同)(?:[东西南北中][段路街])?\d+号(?:(?:[0-9]+(?:栋|单元|楼))*[0-9]+(?:室|号)?|[0-9]+(?:栋|单元|室|楼))?/g;
const RE_NATIVE_PLACE = /(?:籍贯|户籍地|户籍所在地)\s*[：:]?\s*(北京|上海|天津|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|台湾|内蒙古|广西|西藏|宁夏|新疆|香港|澳门)([一-龥]{2,4}?)(?=市|[，。；,;！？!?、\s]|$)/g;
const LOC_BLACKLIST = new Set(["开发区", "高新区", "经开区", "示范区", "试验区", "工业区",
  "商业区", "住宅区", "风景区", "旅游区", "保税区", "城镇",
  "乡镇", "城区", "郊区", "市区", "社区", "园区", "区域",
  "辖区", "小区", "地区",
  // 2026-11-27 增补："致全市…"的公文收束语被 generic 正则剥"致"后命中。
  // LOC_LEFT_OK 里没有"致"，本规则是冗余防线（"致"开头的左侧检查已拒绝）。
  "致全市"]);
const LOC_COUNTRY = new Set(["中国", "美国", "日本", "英国", "法国", "德国", "俄罗斯", "印度",
  "韩国", "朝鲜", "加拿大", "澳大利亚", "新加坡", "欧盟",
  "全国", "全省", "全市", "全县", "全区"]);
const LOC_LEFT_OK = new Set("在到由从向于与和及为是、，。（）：市省县区镇乡村");
// 公文动词开头的非地名（"致全市台球室""致全市人民"）
const LOC_VERB_HEAD = new Set("致发下发印转呈送");
const PROVINCES = new Set(["北京", "上海", "天津", "重庆", "河北", "山西", "辽宁", "吉林", "黑龙江",
  "江苏", "浙江", "安徽", "福建", "江西", "山东", "河南", "湖北", "湖南",
  "广东", "海南", "四川", "贵州", "云南", "陕西", "甘肃", "青海", "台湾",
  "内蒙古", "广西", "西藏", "宁夏", "新疆", "香港", "澳门"]);
const LOC_SUFFIX_CHARS = ["省", "市", "县", "区", "州", "盟", "旗", "镇", "乡"];

function makeLocationRecognizer(assets) {
  const areas = [...assets.adminAreas].sort((a, b) => b.length - a.length);
  const reKnown = areas.length ? new RegExp(areas.map(escapeRegex).join("|"), "g") : null;
  const reGeneric = /[一-龥]{2,4}(?:省|市|县|区)/g;
  return {
    name: "ChineseLocationRecognizer",
    supportedEntities: ["LOCATION"],
    entities(text) {
      const out = [];
      const bounds = boundaries(text); // 恒 null
      // 街道门牌地址
      for (const m of text.matchAll(RE_ADDR)) {
        out.push(new RecognizerResult(m.index, m.index + m[0].length, "LOCATION", 0.85,
          "ChineseLocationRecognizer"));
      }
      // 籍贯: 标签边界内省+市整体输出
      for (const m of text.matchAll(RE_NATIVE_PLACE)) {
        const start = m.index + m[0].indexOf(m[1]);
        out.push(new RecognizerResult(start, start + m[1].length + m[2].length, "LOCATION", 0.86,
          "ChineseLocationRecognizer"));
      }
      // bounds 非 null 的 jieba ns 分支不会执行（固定无 jieba）
      if (reKnown !== null) {
        for (const m of text.matchAll(reKnown)) {
          out.push(new RecognizerResult(m.index, m.index + m[0].length, "LOCATION", 0.90,
            "ChineseLocationRecognizer"));
        }
      }
      for (const m of text.matchAll(reGeneric)) {
        const name = stripLeading(m[0], FUNCTION_CHARS);
        const end = m.index + m[0].length;
        const start = end - name.length;
        if (name.length < 3) continue;
        if (LOC_BLACKLIST.has(name) || LOC_BLACKLIST_SUFFIX.some((s) => name.endsWith(s))) continue;
        if (end < text.length && LOC_CONT_CHARS.has(text[end])) continue;
        // 右边界放宽（2026-11-27）："市民政局牵头落实"这类"机构名+动词谓语"
        // 是公文高频句式——机构名后紧跟非机构字的 CJK 是正常语序，不应拒绝。
        // 仅当右侧紧跟 LOC_CONT_CHARS（县市省等行政单位字）时才继续拒绝。
        if (start > 0 && isCjk(text[start - 1]) && !LOC_LEFT_OK.has(text[start - 1])) continue;
        // "致全市台球室"类公文致函对象：generic 正则剥"致"后左侧剩"致"，
        // 但 stripLeading 只认 FUNCTION_CHARS——直接检查剥出的实体首字是否致/发类公文动词。
        if (LOC_VERB_HEAD.has(name[0])) continue;
        if (name.length > 3 && FUNCTION_CHARS.has(name[name.length - 2])) continue;
        out.push(new RecognizerResult(start, end, "LOCATION", 0.85, "ChineseLocationRecognizer"));
      }
      return out;
    },
  };
}

// --------------------------------------------------------------------------- #
// 组织机构（机构后缀 + 右边界）
// --------------------------------------------------------------------------- #
const ORG_SUFFIX = "(市委|省委|县委|区委|纪委|股份有限公司|有限责任公司|有限公司|公司|集团|大学|学院|医院|银行|" +
  "管理委员会|委员会|管理局|办公厅|办公室|研究院|研究所|事务所|" +
  "信息中心|服务中心|管理中心|指挥中心|政务中心|大数据中心|" +
  "派出所|办事处|管理处|室|处|局|厅|委|办|部|院)";
const RE_ORG = new RegExp("([一-龥（）()·]{2,14}?)" + ORG_SUFFIX, "g");
const ORG_RIGHT_OK = new Set("的等和与及、，。；：）】》」』\"'");
const ORG_BODY_TAIL_BAD = new Set("的和与及或等各每该本此其这那哪些上下内外中前后可不为无");
// 2026-11-25 增补：懒惰匹配把动词/连接词尾吞进 body（"报送市委"→body"报送市"+"委"、
// "入选教育部"→body"入选教"+"部"、"门与文明办"→body"门与文明"+"办"等）。
// body 尾字落在这些动词/连接/量词性单字上时拒绝。
const ORG_BODY_TAIL_BAD2 = new Set("请报送入选举办联合致同共先开月程门办与和及对向在是为了成为得着过把将给让按依向从由把被");
// body 含未配平括号（"致全市台球室（厅"、"（老干部"）→ 非机构名，拒绝。
function balancedParens(s) {
  const pairs = { "（": "）", "(": ")" };
  const stack = [];
  for (const c of s) {
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === "）" || c === ")") {
      if (stack.pop() !== c) return false;
    }
  }
  return stack.length === 0;
}
const ORG_BODY_BLACKLIST = new Set(["所有", "多个", "每个", "各个", "这个", "那个", "其他", "其它",
  "某些", "哪些", "上级", "下级", "内部", "外部", "相关", "有关",
  "本级", "各级", "必要", "上述", "如下", "本项", "该项"]);
const ORG_SUFFIX_TAIL_CHARS = new Set("部");
const ORG_SUFFIX_EXT = ["股份有限公司", "有限责任公司", "有限公司", "公司", "集团", "大学",
  "学院", "医院", "银行", "管理委员会", "委员会", "管理局", "办公厅",
  "办公室", "研究院", "研究所", "事务所", "信息中心", "服务中心",
  "管理中心", "指挥中心", "政务中心", "大数据中心", "派出所", "办事处",
  "管理处"];
const ORG_GENERIC_NAMES = new Set([
  "办公室", "综合处", "财务处", "人事处", "技术部", "研发部", "数据资源科", "信息中心",
  "运维部", "市场部", "法务部", "采购部", "审计处", "监察室", "项目办", "规划处",
  "政策法规处", "政务服务科", "网络科", "安全科", "应用推广科", "标准规范科",
  "档案室", "后勤保障部", "客户服务部", "开户银行", "所在地人民法院", "人民法院",
]);
const ORG_BODY_TAIL_VERB = new Set("速快代承");
// body 开头的动词性词组（长词优先）：懒惰匹配常把前面的动词吞进 body。
const ORG_LEADING_VERBS = ["市成立", "成立", "召开", "举行", "举办", "报送", "入选",
  "印发", "下发", "联合", "开学", "入选教育部", "致全市", "开展"];
const ORG_PREFIX_WORDS = ["国家", "中国", "中华", "国务院", "中央", "全国"];
const ORG_LEADING_PRONOUNS = ["他", "她", "它", "我", "你", "您", "咱", "某"];

function nextOk(text, end) {
  return end >= text.length || (!isCjk(text[end]) || ORG_RIGHT_OK.has(text[end]));
}
function trimOrgStart(body, start, end, tokens) {
  // tokens 恒 null（无 jieba），ns 分支不会执行
  if (tokens) {
    for (const _word of tokens) {
      const s = _word[1], e = _word[2], flag = _word[3];
      if (s < start || e > end) continue;
      if (flag === "ns" && end - s >= 3) return s;
    }
  }
  for (const word of ORG_PREFIX_WORDS) {
    const idx = body.indexOf(word);
    if (idx > 0 && body.length - idx >= 4) return start + idx;
  }
  // F-06: "他是公司" 这类代词+名词不属于机构主体；仅保留至少2字主体。
  //
  // 但代词必须是**独立使用**的：body 以「某某」开头时（某某科技有限公司，
  // 其中「某某」是常见匿名占位），不能把第一个「某」当代词剥掉——
  // 那样脱敏后会残留一个「某」，等于把用户刻意匿名的痕迹又露出来一半。
  // 判据：代词后面紧跟同一个字，视为叠词而非代词。
  for (const word of ORG_LEADING_PRONOUNS) {
    if (!body.startsWith(word)) continue;
    if (body.length > word.length && body[word.length] === word) continue;  // 叠词，不剥
    if (body.length - word.length >= 2) return start + word.length;
  }
  return start;
}
function makeOrganizationRecognizer() {
  return {
    name: "ChineseOrganizationRecognizer",
    supportedEntities: ["ORGANIZATION"],
    entities(text) {
      const out = [];
      const bounds = boundaries(text); // 恒 null
      const tokens = posTokens(text);  // 恒 null
      for (const m of text.matchAll(RE_ORG)) {
        const bodyRaw = m[1];
        const suffix = m[2];
        let end = m.index + m[0].length;
        if (suffix.length === 1) {
          for (const ext of ORG_SUFFIX_EXT) {
            if (text.startsWith(ext, end)) { end += ext.length; break; }
          }
        }
        if (bounds !== null) { /* 无 jieba 时不会进入 */ }
        else if (!nextOk(text, end)) {
          // 2026-11-27 放宽：行政区划前缀的职能部门（市民政局/县公安局/区委组织部
          // 等，body 含 2-3 字且首字为行政层级字）后接动词谓语是公文高频句式
          // （"市民政局牵头落实"）——此类强模式无视右边界 CJK，直接采纳。
          const strongMunicipal = /^[县市省区乡镇][一-龥]{1,3}$/.test(stripLeading(bodyRaw, FUNCTION_CHARS, ORG_FIRST_CHAR_KEEP));
          // ISSUES#3：通用部门名（监察室/采购部等）命中 GENERIC 集合时不受右边界
          // 拒绝——它们会被 skip 标记、不参与替换，只用于可观测报告；right-CJK
          // 闸本来就是为"误把正文当机构"设的，对零风险的 skip 项没有必要。
          const isGenericName = ORG_GENERIC_NAMES.has(text.slice(m.index, end)) ||
            ORG_GENERIC_NAMES.has(stripLeading(bodyRaw, FUNCTION_CHARS, ORG_FIRST_CHAR_KEEP) + suffix);
          if (!strongMunicipal && !isGenericName) continue;
        }
        const body0 = stripLeading(bodyRaw, FUNCTION_CHARS, ORG_FIRST_CHAR_KEEP);
        if (body0.length < 2 || ORG_BODY_BLACKLIST.has(body0)) continue;
        if (body0[0] === "第" && NUMERALS.has(body0[1])) continue;
        if (body0[body0.length - 1] === "第" ||
            (body0.length >= 2 && body0[body0.length - 2] === "第" && NUMERALS.has(body0[body0.length - 1]))) continue;
        if (QUANTITY_PREFIX.has(body0[0]) && body0.length >= 2 && NUMERALS.has(body0[1])) continue;
        if (ORG_BODY_TAIL_BAD.has(body0[body0.length - 1])) continue;
        if (ORG_BODY_TAIL_BAD2.has(body0[body0.length - 1])) continue;
        if (ORG_SUFFIX_TAIL_CHARS.has(body0[body0.length - 1])) continue;
        if (!balancedParens(body0)) continue;
        // body 中段被"门"类字断开（"部门与文明办"切出"门与文明办"）：body 含
        // "门与/门与未"等断裂模式——body 以"门"开头基本是"部门/专门/开门"被切。
        if (body0[0] === "门") continue;
        // body 以动词开头（"市成立宣城市…"、"月举办…"、"报送市委"）→ 剥掉动词后重验，
        // 剩余不足 2 字则拒绝；剥掉的长度同样前移实体起点，保留真实机构名。
        let body = body0;
        let verbStrip = 0;
        for (const v of ORG_LEADING_VERBS) {
          if (body.startsWith(v)) { body = body.slice(v.length); verbStrip = v.length; break; }
        }
        if (body.length < 2) continue;
        if (ORG_BODY_TAIL_BAD.has(body[body.length - 1])) continue;
        if (ORG_BODY_TAIL_BAD2.has(body[body.length - 1])) continue;
        if (ORG_BODY_TAIL_VERB.has(body[body.length - 1])) continue;
        const suffixStart = m.index + m[0].length - suffix.length;
        // _RE_ORG 的 group1 即整个匹配起点：m.start(1) === m.index
        let start = m.index + (bodyRaw.length - body0.length) + verbStrip;
        start = trimOrgStart(body, start, end, tokens);
        if (text.slice(start, suffixStart).length < 2) continue;
        // ISSUES#3：通用部门名（采购部/综合处…）默认不脱是**设计意图**——
        // 职能词不是个人信息，脱掉反而降低可读性。但静默 continue 不可观测，
        // 用户看到「财务部脱了、采购部没脱」会以为工具出了 bug。
        // 改为带 skippedGeneric 标记加入结果：engine 在 redact() 里收集进
        // skipped_generic 报告后剔除，不参与替换，golden 行为不变。
        if (ORG_GENERIC_NAMES.has(text.slice(start, end))) {
          out.push(new RecognizerResult(start, end, "ORGANIZATION", 0.0,
            "ChineseOrganizationRecognizer"));
          out[out.length - 1].skippedGeneric = text.slice(start, end);
          continue;
        }
        if (bounds !== null && !bounds.has(start)) continue;
        out.push(new RecognizerResult(start, end, "ORGANIZATION", 0.80, "ChineseOrganizationRecognizer"));
      }
      return out;
    },
  };
}

// --------------------------------------------------------------------------- #
// 职务/职衔
// --------------------------------------------------------------------------- #
const JOB_RIGHT_OK = new Set("一的等了和与及兼、，。；：）】》\"'");
function makeJobTitleRecognizer(assets) {
  const titles = [...assets.titles].sort((a, b) => b.length - a.length);
  const pat = titles.length
    ? "(?:" + titles.map(escapeRegex).join("|") + ")"
    : "(?:经理|主任|处长|局长|科长|总监|董事长|教授|工程师|顾问|管理员)";
  return {
    name: "ChineseJobTitleRecognizer",
    supportedEntities: ["JOB_TITLE"],
    entities(text) {
      const out = [];
      const bounds = boundaries(text); // 恒 null
      const re = new RegExp(pat, "g");
      for (const m of text.matchAll(re)) {
        const start = m.index;
        const end = m.index + m[0].length;
        if (bounds !== null) { /* 无 jieba 时不会进入 */ }
        else if (end < text.length && isCjk(text[end]) && !JOB_RIGHT_OK.has(text[end])) continue;
        out.push(new RecognizerResult(start, end, "JOB_TITLE", 0.75, "ChineseJobTitleRecognizer"));
      }
      return out;
    },
  };
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// --------------------------------------------------------------------------- #
// 注册入口：返回 15 个识别器，顺序/类型对齐 Python get_chinese_recognizers()
// --------------------------------------------------------------------------- #
export function getChineseRecognizers(assets) {
  // 词表按 assets 引用缓存（WeakMap registrar）：同一 assets 只建一次集合，
  // 注入到模块级 SURNAMES/SURNAME_CHARS（对齐 Python 模块级注入语义）。
  let set = SURNAME_SETS.get(assets);
  if (!set) {
    const surnames = new Set(assets.surnames);
    set = { surnames, surnameChars: new Set([...surnames, ...T2S_KEYS]) };
    SURNAME_SETS.set(assets, set);
  }
  SURNAMES = set.surnames;
  SURNAME_CHARS = set.surnameChars;

  const phone = new LightRecognizer("PHONE_NUMBER", RE_MOBILE.source, 0.88, null, "MobileRecognizer");
  const landline = new LightRecognizer("PHONE_NUMBER", RE_LANDLINE.source, 0.85, null, "LandlineRecognizer");
  const email = new LightRecognizer("EMAIL_ADDRESS", RE_EMAIL.source, 0.85, null, "EmailRecognizer");
  const credit = new LightRecognizer("CREDIT_CODE", RE_CREDIT.source, 0.85, null, "CreditCodeRecognizer");

  const recognizers = [
    makeIdRecognizer(),                 // 1  ChineseIDRecognizer
    makeId15Recognizer(),               // 2  ChineseID15Recognizer
    phone,                              // 3  PHONE_NUMBER (mobile)
    landline,                           // 4  PHONE_NUMBER (landline)
    email,                              // 5  EMAIL_ADDRESS
    credit,                             // 6  CREDIT_CODE
    makeBankCardRecognizer(),           // 7  BankCardRecognizer
    makePassportRecognizer(),           // 8  PassportRecognizer
    makePlateRecognizer(),              // 9  PlateRecognizer
    makeIpMacRecognizer(),              // 10 IpMacRecognizer
    makePersonRecognizer(),             // 11 ChinesePersonRecognizer
    makeRosterPersonRecognizer(),       // 12 ChineseRosterPersonRecognizer
    makeLocationRecognizer(assets),     // 13 ChineseLocationRecognizer
    makeOrganizationRecognizer(),       // 14 ChineseOrganizationRecognizer
    makeJobTitleRecognizer(assets),     // 15 ChineseJobTitleRecognizer
  ];
  // 契约第 38 行：每个识别器都暴露 .analyze。LightRecognizer 原型上已有 analyze，
  // 且其 entities 箭头函数调用 this.analyze ——绝不能覆盖，否则无限递归。
  for (const rec of recognizers) {
    if (typeof rec.analyze !== "function") rec.analyze = rec.entities;
  }
  return recognizers;
}
