// node_pii/normalize.mjs
// 逐字对齐 presidio_pii/normalize.py（基准：Python「无 jieba fallback」模式）。
// 仅用 Node 标准库；索引口径为 JS UTF-16 code unit（中文均在 BMP，与 Python 字符下标等价）。

// 数字之间常见的分隔符：空白/换行、连字符系列、下划线。
// 不含点号 —— "192.168.1.100" 与 "user@example.com" 里的点是有意义的分隔，
// 吞掉会让 IP 与邮箱识别失败。全部用 \u 转义书写，避免源码混入不可见字符。
const SEP_SET = new Set([
  " ", "\u0009", "\u000d", "\u000a",              // 半角空格、Tab、CR、LF
  "\u00a0", "\u3000", "\u2009", "\u200a", "\u2007", "\u202f", "\ufeff",
  // 不换行/全角/窄空格、零宽（U+202F 窄不换行空格、U+FEFF BOM/零宽）
  "\u2010", "\u2011", "\u2012", "\u2013", "\u2014", "\u2212", // 连字符与破折号系列
  "-",                                             // ASCII 连字符（最常被用到）
  "_",                                             // 下划线
]);

// 等价于 Python str.isdigit() 在我们实际会遇到的字符上的语义。
// 归一化后的 chars 都是 NFKC 单字符折叠结果，十进制数字已 ASCII 化；
// \p{Nd} 覆盖 Python isdigit 的数字判定（含异体十进制数字）。
function isDigit(s) {
  if (!s) return false;
  for (const c of s) {
    if (!/\p{Nd}/u.test(c)) return false;
  }
  return true;
}

// 单字符 NFKC 折叠：全角数字/字母 -> 半角。
// Python 用 len(folded) == 1（code point 计数），这里用 code point 展开计数对齐。
function nfkcChar(ch) {
  const folded = ch.normalize("NFKC");
  return [...folded].length === 1 ? folded : ch;
}

const RE_COMPLETE_MOBILE = /^1[3-9]\d{9}$/;

// 当前归一化串末尾的连续数字是否恰好是一个完整的 11 位手机号。
// 最多回看 12 位：第 12 位仍是数字说明不是「恰好 11 位」，交回原吞噬逻辑。
function trailingIsCompleteMobile(chars) {
  const end = chars.length;
  let start = end;
  const floor = Math.max(0, end - 12);
  while (start > floor && isDigit(chars[start - 1])) start--;
  const run = chars.slice(start, end).join("");
  return run.length === 11 && RE_COMPLETE_MOBILE.test(run);
}

// 已识别的完整实体长度。用于判断「吞掉分隔符会不会把两个独立实体粘成一串」。
// 只需覆盖会因拼接而破坏识别的数字型实体：身份证 18/15、手机 11、银行卡 16-19、
// 统一社会信用代码 18、护照 9。纯数字且长度明确者才入列，避免误判。
const COMPLETE_NUMERIC_LENGTHS = new Set([11, 15, 16, 17, 18, 19, 9]);

/**
 * 取归一化串末尾连续数字的长度（最多回看 19 位）。
 * @param {string[]} chars
 * @returns {number}
 */
function trailingDigitRun(chars) {
  let n = 0;
  const floor = Math.max(0, chars.length - 19);
  while (chars.length - 1 - n >= floor && isDigit(chars[chars.length - 1 - n])) n++;
  return n;
}

/**
 * 从原文位置 i 起向前看，取紧随其后的连续数字长度（遇到非数字即停，不跨分隔符）。
 * @param {string} text
 * @param {number} i
 * @returns {number}
 */
function followingDigitRun(text, i) {
  let n = 0;
  while (i + n < text.length && isDigit(nfkcChar(text[i + n]))) n++;
  return n;
}

/**
 * 判断「吞掉这个分隔符」是否会把两个各自完整的数字实体粘成一个超长串。
 *
 * 背景（2026-11-28 修复）：原文「证件号␣手机号」时，旧逻辑只防了「左侧已是完整
 * 手机号」，反向（左侧是证件号、右侧是手机号）没防，结果 `110101199001011234`
 * 与 `13800138000` 被吞成一个 29 位串，两个实体双双漏检。
 *
 * 判据：左侧末尾已是完整实体长度，且右侧数字串本身也构成完整实体长度 → 不吞。
 * 这样 `138 0013 8000`（左侧 3 位不是完整实体）仍会被正确吞掉。
 *
 * @param {string[]} chars 已归一化的字符
 * @param {number} rightLen 分隔符右侧的连续数字长度
 * @returns {boolean}
 */
function wouldMergeTwoEntities(chars, rightLen) {
  const leftLen = trailingDigitRun(chars);
  if (leftLen === 0 || rightLen === 0) return false;
  if (!COMPLETE_NUMERIC_LENGTHS.has(leftLen)) return false;
  // 只有在右侧整体构成一个完整实体时才判定为"两个实体"；
  // 若右侧只是片段（如 `110101 19900101 1234` 的第二段），继续吞。
  // 右侧长度不足以判定为实体时，看合并后是否仍可能是同一实体（交给后续分段继续吞）。
  return COMPLETE_NUMERIC_LENGTHS.has(rightLen);
}

/**
 * 归一化文本。
 * 返回 { normalized, origin, spans }：
 *   origin[i] = 归一化串第 i 个字符对应的原文下标
 *   spans[i]  = 归一化串第 i 个字符在原文的 [start,end)
 */
export function normalize(text) {
  if (!text) return { text: "", origin: [], spans: [] };

  const chars = [];
  const origin = [];
  const spans = [];
  const n = text.length;
  let i = 0;

  while (i < n) {
    const folded = nfkcChar(text[i]);

    if (folded === "") {
      // 零宽字符：丢弃，但并入前一个归一化字符的原文区间
      if (spans.length) {
        const s = spans[spans.length - 1][0];
        spans[spans.length - 1] = [s, i + 1];
      }
      i++;
      continue;
    }

    if (SEP_SET.has(folded)) {
      // 分隔符：夹在两个数字之间且**只有一个字符**时才吞噬。
      // 连续多个空白是表格列对齐，吞掉会把几列数字拼成伪卡号。
      const prevDigit = chars.length > 0 && isDigit(chars[chars.length - 1]);
      const j = i + 1;
      const nextIsSep = j < n && SEP_SET.has(nfkcChar(text[j]));
      const nextDigit = j < n && isDigit(nfkcChar(text[j]));
      // 左侧已是完整手机号时不得再吞，否则号码会与下一行数字粘成超长串。
      const completeMobile = prevDigit && trailingIsCompleteMobile(chars);
      // 更一般的情况：两侧各自都是完整数字实体（如「证件号 手机号」）时不得吞。
      const mergesEntities = prevDigit && nextDigit
        && wouldMergeTwoEntities(chars, followingDigitRun(text, j));
      if (prevDigit && nextDigit && !nextIsSep && !completeMobile && !mergesEntities) {
        if (spans.length) {
          const s = spans[spans.length - 1][0];
          spans[spans.length - 1] = [s, j];
        }
        i = j;
        continue;
      }
      // 不是可吞噬的数字间分隔符：保留为普通空格
      chars.push(" ");
      origin.push(i);
      spans.push([i, i + 1]);
      i++;
      continue;
    }

    chars.push(folded);
    origin.push(i);
    spans.push([i, i + 1]);
    i++;
  }

  // 属性名 text 对齐 Python normalize.py:146 / 契约第 16 行
  return { text: chars.join(""), origin, spans };
}

/**
 * 把归一化坐标 [start,end) 转回原文坐标（等价 Python to_original）。
 * 归一化串末尾字符的原文区间末端作为结束位置，以便把被吞噬的尾随分隔符纳入替换范围。
 */
export function toOriginal(start, end, origin, spans) {
  if (!origin || origin.length === 0 || start >= origin.length) return [start, end];
  const origStart = origin[start];
  const last = Math.min(end - 1, spans.length - 1);
  const origEnd = last >= 0 ? spans[last][1] : origin[start] + 1;
  return [origStart, Math.max(origEnd, origStart + 1)];
}

export class NormalizedText {
  constructor(text) {
    const { text: normalized, origin, spans } = normalize(text);
    this.text = normalized;          // 契约第 16 行：属性名是 text，不是 normalized
    this.origin = origin;
    this.spans = spans;
    this.changed = normalized !== text;
  }

  back(start, end) {
    return toOriginal(start, end, this.origin, this.spans);
  }
}
