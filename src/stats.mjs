/**
 * stats.mjs —— 极小的统计工具（纯叶子模块，不 import 任何内部模块）
 *
 * 只提供一件事：Wilson 得分区间。
 *
 * 为什么不用正态近似（z 检验）：样本量小的时候（比如 n=5，3 个存活），
 * 正态近似会算出负下界或者严重失真的置信区间，而这类小样本恰恰是
 * 「一个 session 里就两三次压缩」的常态。Wilson 在 n→0 时仍然给出
 * 有意义的区间，且永远不会越界到 [0,1] 之外。
 *
 * 判定原则（沿用 promptregress 的纪律）：
 *   **样本不足就说样本不足**，不因为「看起来没问题」就宣告通过。
 */

/** 95% 置信水平的 z 值。 */
export const Z_95 = 1.959963984540054;

/**
 * 边界吸附容差。
 *
 * Wilson 在 x=n 时算出 upper = 0.9999999999999999（不是 1），
 * 于是「100% 成功」和「差一点不到 100%」在比较时行为不同：
 * `upper >= 0.9999` 会把前者判成「没有把握低于阈值」。
 * 距离 0/1 不到 EPS 的一律吸附到边界。
 */
const EPS = 1e-12;

/**
 * 计算 Wilson 得分区间。
 * @param {number} successes 成功次数
 * @param {number} total 总次数
 * @param {number} [z]
 * @returns {{lower:number, upper:number, point:number, n:number, width:number}}
 */
export function wilsonInterval(successes, total, z = Z_95) {
  const n = Math.max(0, Math.floor(total));
  const x = Math.min(n, Math.max(0, Math.floor(successes)));
  if (n === 0) {
    return { lower: 0, upper: 1, point: 0, n: 0, width: 1 };
  }
  const p = x / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin =
    (z / denom) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));

  let lower = center - margin;
  let upper = center + margin;
  if (lower < EPS) lower = 0;
  if (upper > 1 - EPS) upper = 1;
  if (lower < 0) lower = 0;
  if (upper > 1) upper = 1;

  return {
    lower,
    upper,
    point: p,
    n,
    width: upper - lower,
  };
}

/**
 * 判定一批观测是否「有把握地低于阈值」。
 * 只有区间**上界**都低于阈值时才下结论 —— 下界高不代表好，上界低才是确证。
 *
 * @param {number} successes
 * @param {number} total
 * @param {number} threshold
 * @param {number} [z]
 * @returns {{confidentlyBelow:boolean, insufficient:boolean, interval:object, reason:string}}
 */
export function confidentlyBelow(successes, total, threshold, z = Z_95) {
  const interval = wilsonInterval(successes, total, z);
  if (total === 0) {
    return {
      confidentlyBelow: false,
      insufficient: true,
      interval,
      reason: '没有样本，无法判定',
    };
  }
  if (interval.upper >= threshold) {
    return {
      confidentlyBelow: false,
      insufficient: false,
      interval,
      reason: `区间上界 ${interval.upper.toFixed(3)} 未低于阈值 ${threshold}`,
    };
  }
  return {
    confidentlyBelow: true,
    insufficient: false,
    interval,
    reason: `区间上界 ${interval.upper.toFixed(3)} < 阈值 ${threshold}`,
  };
}

/**
 * 样本量是否足够让区间宽度小于给定上限。
 * @param {number} n
 * @param {number} maxWidth
 * @returns {boolean}
 */
export function isSufficientSample(n, maxWidth = 0.3) {
  if (!Number.isFinite(n) || n <= 0) return false;
  // 最坏情况 p=0.5 时 Wilson 区间最宽
  return wilsonInterval(n / 2, n).width <= maxWidth;
}

/**
 * 汇总多个比率观测（每个观测有自己的分母）。
 * 合并方式是把成功数与总数分别相加 —— 这是把独立二项观测合并的标准做法。
 * @param {Array<{successes:number, total:number}>} observations
 * @param {number} [z]
 */
export function aggregateRate(observations, z = Z_95) {
  let successes = 0;
  let total = 0;
  for (const o of observations || []) {
    successes += Math.max(0, Math.floor(o.successes || 0));
    total += Math.max(0, Math.floor(o.total || 0));
  }
  const interval = wilsonInterval(successes, total, z);
  return {
    successes,
    total,
    point: total === 0 ? 0 : successes / total,
    lower: interval.lower,
    upper: interval.upper,
    width: interval.width,
  };
}
