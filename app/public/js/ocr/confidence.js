/**
 * フィールドconfidenceの集計とクロスバリデーション。
 *
 * - 各フィールドのOCR confidence(recモデルの平均確率)を保持
 * - 項目間の整合性(Wins+Losses≈Battles、Win%≈Wins/Battles)で
 *   confidenceを加減算する
 * - UIの色分け用クラス(high/medium/low)を決定する
 *
 * DOMに依存しない(Node unit testからもimportできる)。
 */

export const CONFIDENCE_LEVELS = Object.freeze({
  HIGH: 'high',
  MEDIUM: 'medium',
  LOW: 'low',
});

export const THRESHOLDS = Object.freeze({
  HIGH: 0.9,
  MEDIUM: 0.75,
  /** クロスバリデーション失敗時に低confidence扱いにする上限 */
  CROSS_FAIL_MAX: 0.6,
  /** Wins+Losses vs Battles の許容差 */
  BATTLES_TOLERANCE: 2,
  /** Win% vs Wins/Battles*100 の許容差(パーセントポイント) */
  WIN_RATE_TOLERANCE: 1.5,
});

export function levelFor(confidence) {
  if (confidence >= THRESHOLDS.HIGH) return CONFIDENCE_LEVELS.HIGH;
  if (confidence >= THRESHOLDS.MEDIUM) return CONFIDENCE_LEVELS.MEDIUM;
  return CONFIDENCE_LEVELS.LOW;
}

/**
 * サマリー数値のクロスバリデーション。
 * @param {Object} summary 正規化済みサマリー(winRate, battles, wins, losses, ...)
 * @returns {{ checks: Array<{id:string, ok:boolean, detail:string}>, adjustments: Object<string, number> }}
 */
export function crossValidateSummary(summary) {
  const checks = [];
  const adjustments = {};
  const { winRate, battles, wins, losses } = summary;

  if (
    Number.isFinite(wins) &&
    Number.isFinite(losses) &&
    Number.isFinite(battles)
  ) {
    const diff = Math.abs(wins + losses - battles);
    const ok = diff <= THRESHOLDS.BATTLES_TOLERANCE;
    checks.push({
      id: 'wins+losses≈battles',
      ok,
      detail: `${wins}+${losses}=${wins + losses} vs battles=${battles} (diff=${diff})`,
    });
    if (ok) {
      adjustments.wins = 0.01;
      adjustments.losses = 0.01;
      adjustments.battles = 0.01;
    } else {
      adjustments.wins = -0.25;
      adjustments.losses = -0.25;
      adjustments.battles = -0.25;
    }
  }

  if (
    Number.isFinite(winRate) &&
    Number.isFinite(wins) &&
    Number.isFinite(battles) &&
    battles > 0
  ) {
    const implied = (wins / battles) * 100;
    const diff = Math.abs(implied - winRate);
    const ok = diff <= THRESHOLDS.WIN_RATE_TOLERANCE;
    checks.push({
      id: 'winRate≈wins/battles',
      ok,
      detail: `winRate=${winRate} vs wins/battles=${implied.toFixed(1)} (diff=${diff.toFixed(1)})`,
    });
    if (ok) {
      adjustments.winRate = 0.02;
      adjustments.wins = (adjustments.wins ?? 0) + 0.01;
      adjustments.battles = (adjustments.battles ?? 0) + 0.01;
    } else {
      adjustments.winRate = -0.2;
    }
  }

  if (Number.isFinite(winRate) && Number.isFinite(summary.mvpRate)) {
    const ok = summary.mvpRate <= winRate + 50 && summary.mvpRate >= 0 && summary.mvpRate <= 100;
    checks.push({
      id: 'mvpRate range',
      ok,
      detail: `mvpRate=${summary.mvpRate}`,
    });
    if (!ok) adjustments.mvpRate = -0.2;
  }

  return { checks, adjustments };
}

/**
 * フィールドconfidenceマップへクロスバリデーション結果を適用する。
 * @param {Object<string, number>} confidences field → base confidence (0..1)
 * @param {Object<string, number>} adjustments field → delta
 * @returns {Object<string, number>} 新しいconfidenceマップ(0..1にクランプ)
 */
export function applyAdjustments(confidences, adjustments) {
  const result = { ...confidences };
  for (const [field, delta] of Object.entries(adjustments)) {
    if (typeof result[field] !== 'number') continue;
    result[field] = Math.min(1, Math.max(0, result[field] + delta));
  }
  return result;
}

/** 低信頼フィールドの一覧(low/mediumのみ) */
export function lowConfidenceFields(fields) {
  return Object.entries(fields)
    .filter(([, value]) => value && typeof value === 'object' && levelFor(value.confidence) !== CONFIDENCE_LEVELS.HIGH)
    .map(([key, value]) => ({ key, ...value, level: levelFor(value.confidence) }));
}

/**
 * UI用: 「独立な読み取り同士の矛盾」を意味するチェックID。
 * flagConflicts() がこの中のIDで失敗したら conflict、それ以外の失敗は warn。
 */
export const SEMANTIC_CONFLICT_IDS = Object.freeze([
  'wins+losses≈battles',
  'winRate≈wins/battles',
  'rank-consistency',
  'rank-zone',
]);

/**
 * クロスバリデーション結果をUI用レベルへ整理する(pure)。
 * @param {Array<{id:string, ok:boolean, detail:string}>} normalizedCrossValidation
 * @returns {{ level:'ok'|'warn'|'conflict', failedIds:string[], conflictIds:string[] }}
 */
export function flagConflicts(normalizedCrossValidation) {
  const checks = Array.isArray(normalizedCrossValidation) ? normalizedCrossValidation : [];
  const failedIds = checks.filter((c) => c && c.ok === false).map((c) => c.id);
  const conflictIds = failedIds.filter((id) => SEMANTIC_CONFLICT_IDS.includes(id));
  const level = conflictIds.length > 0 ? 'conflict' : failedIds.length > 0 ? 'warn' : 'ok';
  return { level, failedIds, conflictIds };
}

const RANK_TIER_ORDER = Object.freeze(['Beginner', 'Great', 'Expert', 'Veteran', 'Ultra', 'Master', 'Legend']);

/**
 * ランク整合性チェック: クラス表記はUltra以下にのみ存在し1..5、
 * ポイント(MP)表記はMaster/Legendにのみ存在する。
 * サーバ必須ポリシー: tierに対応するサブフィールドが欠落している場合も
 * 要確認(ok:false)として扱う(Ultra以下でクラス欠落 / Master・LegendでMP欠落)。
 * @param {{ rankTier?: string|null, rankClass?: number|null, rankPoints?: number|null }} profile 正規化済みprofile
 * @returns {{ id:'rank-consistency', ok:boolean, detail:string }} detailは日本語(UI表示用)
 */
export function crossValidateRank(profile) {
  const tier = profile?.rankTier ?? null;
  const cls = profile?.rankClass ?? null;
  const points = profile?.rankPoints ?? null;
  if (!tier) {
    return { id: 'rank-consistency', ok: true, detail: 'ランク情報なし' };
  }
  const ultraOrBelow =
    RANK_TIER_ORDER.indexOf(tier) !== -1 &&
    RANK_TIER_ORDER.indexOf(tier) <= RANK_TIER_ORDER.indexOf('Ultra');

  const problems = [];
  if (cls != null) {
    if (!ultraOrBelow) {
      problems.push(`${tier}にクラス表記はありません (クラス${cls})`);
    } else if (!Number.isInteger(cls) || cls < 1 || cls > 5) {
      problems.push(`クラス値が不正です (クラス${cls})`);
    }
  } else if (ultraOrBelow) {
    problems.push(`${tier}なのにクラスが読み取れていません。Class 1〜5を確認してください`);
  }
  if (points != null) {
    if (ultraOrBelow) {
      problems.push(`${tier}にポイント表記はありません (${points})`);
    } else if (points < 0) {
      problems.push(`ポイント値が不正です (${points})`);
    }
  } else if (tier === 'Master') {
    problems.push('MPが読み取れていません。0〜999 MPを確認してください');
  } else if (tier === 'Legend') {
    problems.push('MPが読み取れていません。1000以上のMPを確認してください');
  }

  if (problems.length > 0) {
    return { id: 'rank-consistency', ok: false, detail: problems.join('; ') };
  }
  const parts = [
    `ティア=${tier}`,
    cls != null ? `クラス${cls}` : 'クラス不明',
    points != null ? `ポイント=${points}` : 'ポイント不明',
  ];
  return { id: 'rank-consistency', ok: true, detail: parts.join(', ') };
}
