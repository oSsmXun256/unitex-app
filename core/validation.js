/**
 * Entry validation tuned for OCR mistakes.
 *
 * Policy:
 * - Confident, mechanical fixes (full-width chars, thousand separators, trailing '%',
 *   obvious digit look-alikes like `I700`) are applied automatically and reported as warnings.
 * - Ambiguous values (`543` as a win rate, unknown rank spellings) are NEVER auto-corrected;
 *   they become errors or suggestions so a human decides before registration.
 */
import { RANKS, ROLES, canonicalName, normalizeName } from './models.js';
import {
  LEGEND_POINTS_MIN,
  MASTER_POINTS_MAX,
  RANK_CLASS_MAX,
  RANK_CLASS_MIN,
  mergeLegacyRating,
  rankScore,
  tierIndex,
  validateRankFields,
} from './rank-model.js';

/** Characters commonly misread by OCR as digits. Applied only when the raw value is not numeric. */
export const OCR_DIGIT_FIXES = Object.freeze({
  O: '0',
  o: '0',
  Q: '0',
  D: '0',
  I: '1',
  i: '1',
  l: '1',
  '|': '1',
  '!': '1',
  S: '5',
  s: '5',
  B: '8',
  Z: '2',
  G: '6',
  T: '7',
});

export const LIMITS = Object.freeze({
  NAME_MAX: 50,
  RATING_MIN: 0,
  RATING_MAX: 1_000_000,
  RATING_WARN_MAX: 20_000,
  WIN_RATE_MIN: 0,
  WIN_RATE_MAX: 100,
  BATTLES_MAX: 100_000_000,
  RANK_POINTS_MAX: 99_999,
  SCORE_MAX: 100_000_000,
  STREAK_MAX: 10_000,
});

export const FIELD_LABELS = Object.freeze({
  name: 'UNITE Name',
  rank: 'Rank',
  rankClass: 'ランククラス',
  rankPoints: 'ランクポイント(MP)',
  rating: 'Master/Legend Rating',
  winRate: 'Win Rate',
  battles: 'Battles',
  mvpRate: 'MVP率',
  wins: '勝利数',
  losses: '敗北数',
  mvps: 'MVP回数',
  knockouts: 'KO数',
  score: 'スコア',
  streakCurrent: '現在の連勝',
  streakLoss: '現在の連敗',
  streakBest: '最多連勝',
  guild: 'ギルド',
  favoritePokemon: '推しポケモン',
  role: 'Main Role',
  discordUserId: 'Discord ID',
  uid: 'UID',
});

export function levenshtein(a, b) {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const curr = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[b.length];
}

function typoTolerance(word) {
  return word.length <= 4 ? 1 : 2;
}

// Intentional spellings only (English + katakana). Typos are intentionally NOT
// listed here: they must go through the levenshtein path so a correction
// warning is emitted instead of silently succeeding.
export const RANK_ALIASES = Object.freeze({
  Beginner: ['beginner', 'ビギナー'],
  Great: ['great', 'グレート'],
  Expert: ['expert', 'エキスパート'],
  Veteran: ['veteran', 'ベテラン'],
  Ultra: ['ultra', 'ウルトラ'],
  Master: ['master', 'マスター'],
  Legend: ['legend', 'レジェンド'],
});

export const ROLE_ALIASES = Object.freeze({
  Attacker: ['attacker', 'アタッカー'],
  Speedster: ['speedster', 'スピードスター'],
  'All-Rounder': ['all-rounder', 'allrounder', 'all rounder', 'オールラウンダー'],
  Defender: ['defender', 'ディフェンダー'],
  Supporter: ['supporter', 'サポート', 'サポーター'],
});

const RANK_LOOKUP = new Map();
for (const [rank, aliases] of Object.entries(RANK_ALIASES)) {
  RANK_LOOKUP.set(rank.toLowerCase(), rank);
  for (const alias of aliases) RANK_LOOKUP.set(alias, rank);
}

const ROLE_LOOKUP = new Map();
for (const [role, aliases] of Object.entries(ROLE_ALIASES)) {
  ROLE_LOOKUP.set(role.toLowerCase(), role);
  for (const alias of aliases) ROLE_LOOKUP.set(alias, role);
}

/**
 * Parse a possibly-OCR-damaged numeric string.
 * @returns {{ value: number, modified: boolean, hadPercent: boolean }|null}
 */
export function parseNumeric(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? { value, modified: false, hadPercent: false }
      : null;
  }
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const rawText = String(value);
  let text = rawText.normalize('NFKC');
  let modified = text !== rawText;
  text = text.trim();
  const hadPercent = text.endsWith('%');
  if (hadPercent) {
    text = text.slice(0, -1).trim();
    modified = true;
  }
  const stripped = text.replace(/[,，\s\u00a0_]/g, '');
  if (stripped !== text) modified = true;
  text = stripped;
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) {
    text = Array.from(text)
      .map((ch) => OCR_DIGIT_FIXES[ch] ?? ch)
      .join('');
    modified = true;
  }
  const num = Number(text);
  if (!Number.isFinite(num) || text === '') return null;
  return { value: num, modified, hadPercent };
}

function matchWithAliases(rawText, lookup) {
  const text = String(rawText ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  if (text === '') return { canonical: null, correctedFrom: null };
  if (lookup.has(text)) return { canonical: lookup.get(text), correctedFrom: null };
  let best = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const [alias, canonical] of lookup.entries()) {
    const distance = levenshtein(text, alias);
    if (distance < bestDistance || (distance === bestDistance && best && canonical < best)) {
      bestDistance = distance;
      best = canonical;
    }
  }
  if (best && bestDistance <= typoTolerance(String(rawText))) {
    return { canonical: best, correctedFrom: String(rawText) };
  }
  return { canonical: null, correctedFrom: null };
}

function normalizeRank(raw) {
  return matchWithAliases(raw, RANK_LOOKUP);
}

function normalizeRole(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    return { canonical: null, correctedFrom: null };
  }
  return matchWithAliases(raw, ROLE_LOOKUP);
}

function validateName(raw) {
  const name = normalizeName(raw);
  if (!name) {
    return { name: '', errors: [{ field: 'name', message: 'UNITE Name は必須です' }] };
  }
  const errors = [];
  if (name.length > LIMITS.NAME_MAX) {
    errors.push({
      field: 'name',
      message: `UNITE Name は ${LIMITS.NAME_MAX} 文字以内にしてください(現在 ${name.length} 文字)`,
    });
  }
  if (/[\r\n\t]/.test(name)) {
    errors.push({ field: 'name', message: 'UNITE Name に改行・タブは使えません' });
  }
  return { name, errors };
}

function validateRating(raw) {
  if (raw === '' || raw === null || raw === undefined) {
    return { value: null, errors: [], warnings: [], suggestions: [] };
  }
  const parsed = parseNumeric(raw);
  if (!parsed) {
    return {
      value: null,
      errors: [{ field: 'rating', message: `Rating が数値として読み取れません: "${raw}"` }],
      warnings: [],
      suggestions: [],
    };
  }
  const errors = [];
  const warnings = [];
  const suggestions = [];
  if (parsed.modified || parsed.hadPercent) {
    warnings.push({
      field: 'rating',
      message: `OCR由来の表記を自動修正しました (${raw} → ${parsed.value})`,
      from: String(raw),
      to: String(parsed.value),
    });
  }
  if (parsed.value < LIMITS.RATING_MIN || parsed.value > LIMITS.RATING_MAX) {
    errors.push({
      field: 'rating',
      message: `Rating は ${LIMITS.RATING_MAX} 以下の数値にしてください: ${parsed.value}`,
    });
  } else if (parsed.value > LIMITS.RATING_WARN_MAX) {
    warnings.push({
      field: 'rating',
      message: `Rating が非常に大きい値です(桁数誤認識の可能性): ${parsed.value}`,
    });
  }
  if (!Number.isInteger(parsed.value)) {
    warnings.push({ field: 'rating', message: `Rating に小数が付いています: ${parsed.value}` });
  }
  return { value: parsed.value, errors, warnings, suggestions };
}

function validatePercent(raw, field, label) {
  if (raw === '' || raw === null || raw === undefined) {
    return { value: null, errors: [], warnings: [], suggestions: [] };
  }
  const parsed = parseNumeric(raw);
  if (!parsed) {
    return {
      value: null,
      errors: [{ field, message: `${label} が数値として読み取れません: "${raw}"` }],
      warnings: [],
      suggestions: [],
    };
  }
  const errors = [];
  const warnings = [];
  const suggestions = [];
  if (parsed.modified || parsed.hadPercent) {
    warnings.push({
      field,
      message: `OCR由来の表記を自動修正しました (${raw} → ${parsed.value})`,
      from: String(raw),
      to: String(parsed.value),
    });
  }
  if (parsed.value >= LIMITS.WIN_RATE_MIN && parsed.value <= LIMITS.WIN_RATE_MAX) {
    // Fraction form (e.g. 0.543 meaning 54.3%) is plausible but ambiguous:
    // suggest, never overwrite.
    if (parsed.value > 0 && parsed.value <= 1 && !parsed.hadPercent) {
      suggestions.push({
        field,
        message: `小数形式(0〜1)の可能性があります。パーセント表記なら ${(parsed.value * 100).toFixed(1)}%`,
        value: Number((parsed.value * 100).toFixed(1)),
      });
    }
    return { value: parsed.value, errors, warnings, suggestions };
  }
  errors.push({
    field,
    message: `${label} は 0〜100 の範囲で入力してください: ${parsed.value}`,
  });
  const divided = parsed.value / 10;
  if (divided >= LIMITS.WIN_RATE_MIN && divided <= LIMITS.WIN_RATE_MAX) {
    suggestions.push({
      field,
      message: `小数点の誤認識の可能性: ${divided.toFixed(1)} の誤りではありませんか`,
      value: Number(divided.toFixed(1)),
    });
  }
  return { value: null, errors, warnings, suggestions };
}

function validateWinRate(raw) {
  return validatePercent(raw, 'winRate', 'Win Rate');
}

function validateCount(raw, field, label, min, max) {
  if (raw === '' || raw === null || raw === undefined) {
    return { value: null, errors: [], warnings: [] };
  }
  const parsed = parseNumeric(raw);
  if (!parsed) {
    return {
      value: null,
      errors: [{ field, message: `${label} が数値として読み取れません: "${raw}"` }],
      warnings: [],
    };
  }
  const errors = [];
  const warnings = [];
  if (parsed.modified) {
    warnings.push({
      field,
      message: `OCR由来の表記を自動修正しました (${raw} → ${parsed.value})`,
      from: String(raw),
      to: String(parsed.value),
    });
  }
  if (parsed.value < min || parsed.value > max) {
    errors.push({
      field,
      message: `${label} は ${min}〜${max} の整数にしてください: ${parsed.value}`,
    });
  } else if (!Number.isInteger(parsed.value)) {
    warnings.push({
      field,
      message: `${label} に小数が付いています(${Math.round(parsed.value)} として扱います)`,
    });
  }
  return {
    value: Number.isInteger(parsed.value) ? parsed.value : Math.round(parsed.value),
    errors,
    warnings,
  };
}

function validateBattles(raw) {
  return validateCount(raw, 'battles', 'Battles', 0, LIMITS.BATTLES_MAX);
}

function validateDiscordId(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    return { value: null, error: null };
  }
  const mention = /^<@!?(\d{15,21})>$/.exec(String(raw).trim());
  const id = mention ? mention[1] : String(raw).trim();
  if (!/^\d{15,21}$/.test(id)) {
    return {
      value: null,
      error: { field: 'discordUserId', message: `Discord ID は 15〜21 桁の数字にしてください: "${raw}"` },
    };
  }
  return { value: id, error: null };
}

/** Canonical UID form: '#' + alphanumerics (5-12). players.uid UNIQUE dedupe relies on it. */
export const UID_PATTERN = /^#[A-Z0-9]{5,12}$/;

function validateUid(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    return { value: null, error: null };
  }
  const canonical = String(raw)
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/^#+/, '#');
  const withHash = canonical.startsWith('#') ? canonical : `#${canonical}`;
  if (!UID_PATTERN.test(withHash)) {
    return {
      value: null,
      error: { field: 'uid', message: 'UIDは#＋英数字5〜12桁で入力してください（例: #TEST002）' },
    };
  }
  return { value: withHash, error: null };
}

function validateText50(raw, field, label) {
  if (raw === null || raw === undefined || String(raw).trim() === '') {
    return { value: null, errors: [] };
  }
  const errors = [];
  if (/[\r\n\t]/.test(String(raw))) {
    errors.push({ field, message: `${label} に改行・タブは使えません` });
  }
  const text = normalizeName(raw);
  if (text.length > LIMITS.NAME_MAX) {
    errors.push({
      field,
      message: `${label} は ${LIMITS.NAME_MAX} 文字以内にしてください(現在 ${text.length} 文字)`,
    });
  }
  return { value: text, errors };
}

function roundedMpViolatesRank(rank, points) {
  if (!Number.isInteger(points)) return false;
  if (rank === 'Master') return points < 0 || points > MASTER_POINTS_MAX;
  if (rank === 'Legend') return points < LEGEND_POINTS_MIN;
  return false;
}

function toCamelCaseField(issue) {
  return issue.field === 'rank_points' ? { ...issue, field: 'rankPoints' } : issue;
}

/**
 * Validate one player entry (from form rows, JSON or CSV).
 * Returns normalized data even when invalid so the preview UI can show what was understood.
 *
 * @param {Object<string, unknown>} raw
 * @param {number} [index]
 */
export function validateEntry(raw, index = 0) {
  const input = raw ?? {};
  const errors = [];
  const warnings = [];
  const suggestions = [];

  const nameResult = validateName(input.name ?? input.unite_name);
  errors.push(...nameResult.errors);

  const rankResult = normalizeRank(input.rank);
  const rankGiven = input.rank !== null && input.rank !== undefined && String(input.rank).trim() !== '';
  if (rankGiven && !rankResult.canonical) {
    errors.push({
      field: 'rank',
      message: `Rank を解釈できません: "${input.rank}"。有効な値: ${RANKS.join(', ')}`,
    });
  } else if (rankResult.correctedFrom) {
    warnings.push({
      field: 'rank',
      message: `Rank の誤記を自動修正しました (${rankResult.correctedFrom} → ${rankResult.canonical})`,
      from: rankResult.correctedFrom,
      to: rankResult.canonical,
    });
  }

  const rankClassResult = validateCount(
    input.rank_class ?? input.rankClass,
    'rankClass',
    FIELD_LABELS.rankClass,
    RANK_CLASS_MIN,
    RANK_CLASS_MAX
  );
  errors.push(...rankClassResult.errors);
  warnings.push(...rankClassResult.warnings);

  const rankPointsRaw = input.rank_points ?? input.rankPoints ?? input.mp;
  const rankPointsResult = validateCount(
    rankPointsRaw,
    'rankPoints',
    FIELD_LABELS.rankPoints,
    0,
    LIMITS.RANK_POINTS_MAX
  );
  errors.push(...rankPointsResult.errors);

  const rankPointsParsed = parseNumeric(rankPointsRaw);
  const roundedPoints =
    rankPointsParsed !== null ? Math.round(rankPointsParsed.value) : null;
  const roundApplies =
    rankPointsResult.value !== null && rankPointsResult.value === roundedPoints;
  const roundViolatesTier =
    rankPointsParsed !== null &&
    !Number.isInteger(rankPointsParsed.value) &&
    roundedMpViolatesRank(rankResult.canonical, roundedPoints);
  if (roundApplies && roundViolatesTier) {
    warnings.push(
      ...rankPointsResult.warnings.filter((w) => !w.message.includes('小数が付いています'))
    );
    const expected =
      rankResult.canonical === 'Master'
        ? `0〜${MASTER_POINTS_MAX}`
        : `${LEGEND_POINTS_MIN}以上`;
    suggestions.push({
      field: 'rankPoints',
      message: `${rankResult.canonical}のMPは${expected}です。小数を丸めると範囲外になるため自動修正していません (${rankPointsParsed.value} → ${roundedPoints})。入力値を確認してください`,
      value: roundedPoints,
    });
  } else {
    warnings.push(...rankPointsResult.warnings);
  }
  const rankPointsValue =
    roundApplies && roundViolatesTier ? rankPointsParsed.value : rankPointsResult.value;

  const peakRankRaw = input.peak_rank ?? input.peakRank;
  const peakRankResult = normalizeRank(peakRankRaw);
  const peakRankGiven =
    peakRankRaw !== null && peakRankRaw !== undefined && String(peakRankRaw).trim() !== '';
  if (peakRankGiven && !peakRankResult.canonical) {
    errors.push({
      field: 'peakRank',
      message: `最高Rank を解釈できません: "${peakRankRaw}"。有効な値: ${RANKS.join(', ')}`,
    });
  } else if (peakRankResult.correctedFrom) {
    warnings.push({
      field: 'peakRank',
      message: `最高Rank の誤記を自動修正しました (${peakRankResult.correctedFrom} → ${peakRankResult.canonical})`,
      from: peakRankResult.correctedFrom,
      to: peakRankResult.canonical,
    });
  }
  const peakRankClassRaw = input.peak_rank_class ?? input.peakRankClass;
  const peakRankClassResult = validateCount(
    peakRankClassRaw,
    'peakRankClass',
    '最高ランククラス',
    RANK_CLASS_MIN,
    RANK_CLASS_MAX
  );
  errors.push(...peakRankClassResult.errors);
  warnings.push(...peakRankClassResult.warnings);
  const peakRankPointsRaw = input.peak_rank_points ?? input.peakRankPoints;
  const peakRankPointsResult = validateCount(
    peakRankPointsRaw,
    'peakRankPoints',
    '最高ランクポイント(MP)',
    0,
    LIMITS.RANK_POINTS_MAX
  );
  errors.push(...peakRankPointsResult.errors);
  warnings.push(...peakRankPointsResult.warnings);

  if (peakRankGiven && tierIndex(peakRankResult.canonical) !== null && peakRankClassResult.value === null) {
    errors.push({
      field: 'peakRankClass',
      message: `${peakRankResult.canonical}の最高クラス指定は必須です（Class ${RANK_CLASS_MIN}〜${RANK_CLASS_MAX}）`,
    });
  }
  if (
    peakRankGiven &&
    (peakRankResult.canonical === 'Master' || peakRankResult.canonical === 'Legend') &&
    peakRankPointsResult.value === null
  ) {
    errors.push({
      field: 'peakRankPoints',
      message:
        peakRankResult.canonical === 'Master'
          ? `最高MasterのMP指定は必須です（0〜${MASTER_POINTS_MAX}）`
          : `最高LegendのMP指定は必須です（${LEGEND_POINTS_MIN}以上）`,
    });
  }
  const peakRankFieldResult = validateRankFields({
    rank: peakRankResult.canonical,
    rankClass: peakRankClassResult.value,
    rankPoints: peakRankPointsResult.value,
  });
  errors.push(
    ...peakRankFieldResult.errors.map((issue) => ({
      ...issue,
      field: issue.field === 'rank_class' ? 'peakRankClass' : 'peakRankPoints',
    }))
  );
  warnings.push(
    ...peakRankFieldResult.warnings.map((issue) => ({ ...issue, field: 'peakRankPoints' }))
  );

  const mvpRateResult = validatePercent(
    input.mvp_rate ?? input.mvpRate ?? input.mvp,
    'mvpRate',
    FIELD_LABELS.mvpRate
  );
  errors.push(...mvpRateResult.errors);
  warnings.push(...mvpRateResult.warnings);
  suggestions.push(...mvpRateResult.suggestions);

  const winsResult = validateCount(input.wins, 'wins', FIELD_LABELS.wins, 0, LIMITS.BATTLES_MAX);
  errors.push(...winsResult.errors);
  warnings.push(...winsResult.warnings);

  const lossesResult = validateCount(input.losses, 'losses', FIELD_LABELS.losses, 0, LIMITS.BATTLES_MAX);
  errors.push(...lossesResult.errors);
  warnings.push(...lossesResult.warnings);

  const mvpsResult = validateCount(input.mvps, 'mvps', FIELD_LABELS.mvps, 0, LIMITS.BATTLES_MAX);
  errors.push(...mvpsResult.errors);
  warnings.push(...mvpsResult.warnings);

  const knockoutsResult = validateCount(input.knockouts, 'knockouts', FIELD_LABELS.knockouts, 0, LIMITS.BATTLES_MAX);
  errors.push(...knockoutsResult.errors);
  warnings.push(...knockoutsResult.warnings);

  const scoreResult = validateCount(input.score, 'score', FIELD_LABELS.score, 0, LIMITS.SCORE_MAX);
  errors.push(...scoreResult.errors);
  warnings.push(...scoreResult.warnings);

  const streakCurrentResult = validateCount(
    input.streak_current ?? input.streakCurrent,
    'streakCurrent',
    FIELD_LABELS.streakCurrent,
    0,
    LIMITS.STREAK_MAX
  );
  errors.push(...streakCurrentResult.errors);
  warnings.push(...streakCurrentResult.warnings);

  const streakLossResult = validateCount(
    input.streak_loss ?? input.streakLoss,
    'streakLoss',
    FIELD_LABELS.streakLoss,
    0,
    LIMITS.STREAK_MAX
  );
  errors.push(...streakLossResult.errors);
  warnings.push(...streakLossResult.warnings);

  const streakBestResult = validateCount(
    input.streak_best ?? input.streakBest,
    'streakBest',
    FIELD_LABELS.streakBest,
    0,
    LIMITS.STREAK_MAX
  );
  errors.push(...streakBestResult.errors);
  warnings.push(...streakBestResult.warnings);

  const guildResult = validateText50(input.guild, 'guild', FIELD_LABELS.guild);
  errors.push(...guildResult.errors);

  const favoritePokemonResult = validateText50(
    input.favorite_pokemon ?? input.favoritePokemon,
    'favoritePokemon',
    FIELD_LABELS.favoritePokemon
  );
  errors.push(...favoritePokemonResult.errors);

  const ratingResult = validateRating(input.rating ?? input.master_rating);
  errors.push(...ratingResult.errors);
  warnings.push(...ratingResult.warnings);
  suggestions.push(...ratingResult.suggestions);

  const legacyMerge = mergeLegacyRating({ rating: ratingResult.value, rankPoints: rankPointsValue });
  if (legacyMerge.conflict) {
    errors.push({ field: 'rating', message: 'ratingとrank_pointsが不一致です' });
  }

  /** OCR読み損ねの欠落値が初期Ratingのfallbackへ流込むことを防ぐため必須化。 */
  const rankClassRaw = input.rank_class ?? input.rankClass;
  const rankClassGiven =
    rankClassRaw !== null && rankClassRaw !== undefined && String(rankClassRaw).trim() !== '';
  if (tierIndex(rankResult.canonical) !== null && !rankClassGiven) {
    errors.push({
      field: 'rankClass',
      message: `${rankResult.canonical}のクラス指定は必須です（Class ${RANK_CLASS_MIN}〜${RANK_CLASS_MAX}）`,
    });
  }
  const ratingRaw = input.rating ?? input.master_rating;
  const mpSupplied =
    (ratingRaw !== null && ratingRaw !== undefined && String(ratingRaw).trim() !== '') ||
    (rankPointsRaw !== null &&
      rankPointsRaw !== undefined &&
      String(rankPointsRaw).trim() !== '');
  if (
    (rankResult.canonical === 'Master' || rankResult.canonical === 'Legend') &&
    !mpSupplied
  ) {
    errors.push({
      field: 'rankPoints',
      message:
        rankResult.canonical === 'Master'
          ? `MasterのMP指定は必須です（0〜${MASTER_POINTS_MAX}）`
          : `LegendのMP指定は必須です（${LEGEND_POINTS_MIN}以上）`,
    });
  }

  const rankFieldResult = validateRankFields({
    rank: rankResult.canonical,
    rankClass: rankClassResult.value,
    rankPoints: legacyMerge.value,
  });
  errors.push(...rankFieldResult.errors.map(toCamelCaseField));
  warnings.push(...rankFieldResult.warnings.map(toCamelCaseField));

  const winRateResult = validateWinRate(input.win_rate ?? input.winRate);
  errors.push(...winRateResult.errors);
  warnings.push(...winRateResult.warnings);
  suggestions.push(...winRateResult.suggestions);

  const battlesResult = validateBattles(input.battles);
  errors.push(...battlesResult.errors);
  warnings.push(...battlesResult.warnings);

  const roleRaw = input.role ?? input.main_role;
  const roleResult = normalizeRole(roleRaw);
  const roleGiven = roleRaw !== null && roleRaw !== undefined && String(roleRaw).trim() !== '';
  if (roleGiven && !roleResult.canonical) {
    errors.push({
      field: 'role',
      message: `Role を解釈できません: "${roleRaw}"。有効な値: ${ROLES.join(', ')}`,
    });
  } else if (roleResult.correctedFrom) {
    warnings.push({
      field: 'role',
      message: `Role の誤記を自動修正しました (${roleResult.correctedFrom} → ${roleResult.canonical})`,
      from: roleResult.correctedFrom,
      to: roleResult.canonical,
    });
  }

  const discordResult = validateDiscordId(input.discord_user_id ?? input.discordUserId);
  if (discordResult.error) errors.push(discordResult.error);

  const uidResult = validateUid(input.uid);
  if (uidResult.error) errors.push(uidResult.error);

  const isMasterOrLegend = rankResult.canonical === 'Master' || rankResult.canonical === 'Legend';
  const peakIsMasterOrLegend =
    peakRankResult.canonical === 'Master' || peakRankResult.canonical === 'Legend';
  const ratingMerged = legacyMerge.value;

  if (rankResult.canonical && peakRankResult.canonical) {
    const currentScore = rankScore(rankResult.canonical, rankClassResult.value, ratingMerged);
    const peakScore = rankScore(
      peakRankResult.canonical,
      peakRankClassResult.value,
      peakRankPointsResult.value
    );
    if (currentScore !== null && peakScore !== null && peakScore < currentScore) {
      errors.push({ field: 'peakRank', message: '全期間最高ランクは現在ランク以上にしてください' });
    }
  }

  const hasAnyStat = [
    rankResult.canonical,
    rankClassResult.value,
    ratingMerged,
    rankPointsValue,
    peakRankResult.canonical,
    peakRankClassResult.value,
    peakRankPointsResult.value,
    winRateResult.value,
    battlesResult.value,
    mvpRateResult.value,
    winsResult.value,
    lossesResult.value,
    mvpsResult.value,
    knockoutsResult.value,
    scoreResult.value,
    streakCurrentResult.value,
    streakLossResult.value,
    streakBestResult.value,
  ].some((value) => value !== null);
  if (!hasAnyStat && nameResult.errors.length === 0) {
    warnings.push({ field: 'stats', message: 'スタッツ(Rank/Rating/Win Rate/Battles)がすべて空です' });
  }

  const data = {
    name: nameResult.name,
    rank: rankResult.canonical,
    rankClass: isMasterOrLegend ? null : rankClassResult.value,
    rating: ratingMerged,
    rankPoints: ratingMerged,
    peakRank: peakRankResult.canonical,
    peakRankClass: peakIsMasterOrLegend ? null : peakRankClassResult.value,
    peakRankPoints: peakIsMasterOrLegend ? peakRankPointsResult.value : null,
    winRate: winRateResult.value,
    battles: battlesResult.value,
    mvpRate: mvpRateResult.value,
    wins: winsResult.value,
    losses: lossesResult.value,
    mvps: mvpsResult.value,
    knockouts: knockoutsResult.value,
    score: scoreResult.value,
    streakCurrent: streakCurrentResult.value,
    streakLoss: streakLossResult.value,
    streakBest: streakBestResult.value,
    guild: guildResult.value,
    favoritePokemon: favoritePokemonResult.value,
    role: roleResult.canonical,
    discordUserId: discordResult.value,
    uid: uidResult.value,
  };

  if (data.wins !== null && data.losses !== null && data.battles !== null) {
    const tolerance = Math.max(2, Math.ceil(data.battles * 0.02));
    if (Math.abs(data.wins + data.losses - data.battles) > tolerance) {
      errors.push({ field: 'battles', message: 'wins+lossesがbattlesと一致しません（確認が必要です）' });
    }
  }
  if (data.wins !== null && data.battles !== null && data.winRate !== null) {
    if (Math.abs(data.winRate - (data.wins / data.battles) * 100) > 1.5) {
      errors.push({ field: 'winRate', message: 'WinRateがwins/battlesと一致しません（確認が必要です）' });
    }
  }

  return {
    index,
    input,
    ok: errors.length === 0 && Boolean(data.name),
    data,
    errors,
    warnings,
    suggestions,
  };
}

/**
 * Validate a batch and report intra-batch duplicates (same name or Discord ID twice).
 * @param {Array<Object>} entries
 */
export function validateBatch(entries) {
  const results = (entries ?? []).map((entry, index) => validateEntry(entry, index));
  const byName = new Map();
  const byDiscord = new Map();
  results.forEach((result) => {
    if (!result.data?.name) return;
    // DB照合(findPlayerCandidates)と同じcanonicalNameで正規化する。
    const key = canonicalName(result.data.name);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(result.index);
    if (result.data.discordUserId) {
      const dkey = result.data.discordUserId;
      if (!byDiscord.has(dkey)) byDiscord.set(dkey, []);
      byDiscord.get(dkey).push(result.index);
    }
  });
  const conflicts = [];
  for (const [, indices] of byName) {
    if (indices.length > 1) {
      conflicts.push({
        type: 'duplicate-name',
        indices,
        message: `バッチ内で同名の UNITE Name が重複しています(indices: ${indices.join(', ')})`,
      });
    }
  }
  for (const [, indices] of byDiscord) {
    if (indices.length > 1) {
      conflicts.push({
        type: 'duplicate-discord-id',
        indices,
        message: `バッチ内で同じ Discord ID が重複しています(indices: ${indices.join(', ')})`,
      });
    }
  }
  return { results, conflicts };
}
