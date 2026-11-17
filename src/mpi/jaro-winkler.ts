/**
 * src/mpi/jaro-winkler.ts
 * 自实现 Jaro / Jaro-Winkler 字符串相似度算法（不引入 jaro-winkler 依赖）。
 *
 * 设计要点：
 *   - 仅依赖 Node 标准模块 crypto / provider 字符串运算，可独立单测
 *   - 边界用例显式覆盖：全相同 / 全不同 / 前缀相同 / 长度差异 / 空串
 *   - prefixScale = 0.1（Jaro-Winkler 经典值），最大前缀奖励 4 个字符
 *   - 算法复杂度 O(|s1| * |s2|)；MPI 候选规模 ≤ 50，单次匹配毫秒级
 *
 * 业务用法（patient 三要素匹配 —— resolver.ts）：
 *   - 姓名 Jaro-Winkler ≥ 0.92 + 出生日期精确 + 证件哈希匹配 → resolved
 */

/** Jaro-Winkler 前缀最大长度（标准值 = 4） */
export const JW_MAX_PREFIX = 4;
/** Jaro-Winkler 前缀缩放因子（标准值 = 0.1） */
export const JW_PREFIX_SCALE = 0.1;

// ─── Jaro 距离 ────────────────────────────────────────
/**
 * 计算两个字符串的 Jaro 距离（值域 [0, 1]）。
 *
 * 算法（Wikipedia / Winkler 1989 / 1990）：
 *   1. 取 matchWindow = max(|s1|, |s2|) / 2 - 1（向下取整，< 0 时为 0）
 *   2. 标记匹配字符（窗口内同位字符相同）；m = 匹配字符数
 *   3. transpositions = 字符匹配但顺序不同的次数 / 2
 *   4. jaro = (m/|s1| + m/|s2| + (m - t)/m) / 3
 *
 * 空串约定：两个空串 → 1；一个空串 → 0。
 */
export function jaroDistance(s1: string, s2: string): number {
  if (s1 === s2) {
    // 全等含两端同时为空 → 直接返回 1.0
    return 1;
  }
  const len1 = s1.length;
  const len2 = s2.length;
  if (len1 === 0 || len2 === 0) {
    return 0;
  }

  // 匹配窗口 = floor(max(len1, len2) / 2) - 1；下限 0
  const matchWindow = Math.max(0, Math.floor(Math.max(len1, len2) / 2) - 1);

  const s1Matches: boolean[] = new Array(len1).fill(false);
  const s2Matches: boolean[] = new Array(len2).fill(false);
  let matches = 0;

  for (let i = 0; i < len1; i += 1) {
    const start = Math.max(0, i - matchWindow);
    const end = Math.min(i + matchWindow + 1, len2);
    for (let j = start; j < end; j += 1) {
      if (s2Matches[j]) continue;
      if (s1[i] !== s2[j]) continue;
      s1Matches[i] = true;
      s2Matches[j] = true;
      matches += 1;
      break;
    }
  }

  if (matches === 0) return 0;

  // 顺序不一致数：按 s1 顺序遍历 s2，统计已匹配但字符不同的次数 / 2
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < len1; i += 1) {
    if (!s1Matches[i]) continue;
    while (!s2Matches[k]) k += 1;
    if (s1[i] !== s2[k]) transpositions += 1;
    k += 1;
  }
  transpositions = transpositions / 2;

  return (matches / len1 + matches / len2 + (matches - transpositions) / matches) / 3;
}

// ─── Jaro-Winkler 距离 ───────────────────────────────
/**
 * 计算两个字符串的 Jaro-Winkler 相似度（值域 [0, 1]）。
 * 在 Jaro 之上叠加**最长公共前缀**奖励（最长 4 字符，每字符 0.1 缩放）。
 *
 * 业务默认值：姓名匹配阈值 0.92；Jaro-Winkler 比纯 Jaro 对中文姓名短串更友好。
 */
export function jaroWinklerDistance(
  s1: string,
  s2: string,
  prefixScale: number = JW_PREFIX_SCALE,
  maxPrefix: number = JW_MAX_PREFIX
): number {
  if (prefixScale < 0 || prefixScale > 0.5) {
    throw new RangeError(`prefixScale 必须在 [0, 0.5]，实际 ${prefixScale}`);
  }
  if (maxPrefix < 0 || maxPrefix > 32) {
    throw new RangeError(`maxPrefix 必须在 [0, 32]，实际 ${maxPrefix}`);
  }
  const jaro = jaroDistance(s1, s2);
  if (jaro === 0) return 0;

  // 计算最长公共前缀长度（受 maxPrefix 限制）
  let prefixLen = 0;
  const limit = Math.min(s1.length, s2.length, maxPrefix);
  while (prefixLen < limit && s1[prefixLen] === s2[prefixLen]) {
    prefixLen += 1;
  }

  const score = jaro + prefixLen * prefixScale * (1 - jaro);
  // 截断到 [0, 1]，避免浮点越界
  return Math.min(1, Math.max(0, score));
}

// ─── 哈希工具（SHA-256，用于证件号比对，不暴露明文）───
import { createHash } from 'node:crypto';

/**
 * 计算字符串的 SHA-256 十六进制摘要（小写 64 字符）。
 * 业务用法：PID-3 证件号 → hash → 与区域平台返回的 candidate hash 比对，不上送明文。
 */
export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/**
 * 安全常量时间字符串比较（长度不等立即 false；相等位按时长比较）。
 * 用于证件哈希 / token 等敏感字段比对。
 */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}