/**
 * OCR結果 → 既存Player Import schemaへの正規化 (entry schema v2)。
 *
 * ここで作るentryは /api/import/preview にそのまま渡せる形
 * (core/validation.js の validateEntry が受け付けるフィールド名)であり、
 * 本質的なvalidationはサーバー側で再実施される。ブラウザ側では
 * OCR特有の正規化(表記ゆれ、フィールド抽出)のみを行う。
 *
 * entry v2: snake_caseキーを常に全て含み、読み取れなかったフィールドは
 * nullを入れる(サーバーvalidationはnullを欠落扱い、UIの編集バインドが安定する)。
 *
 * サマリー数値(win_rate等)はパース結果の生値をそのまま出す。丸め・クランプを
 * ここで行うとOCR誤読が握り潰され、サーバー検証が生値を見えなくなるため。
 * 範囲チェック・補正の最終権限は core/validation.js の validateEntry が持つ。
 *
 * DOMに依存しない(Node unit testからもimportできる)。
 */

import { parseNumericText, parseKda, parseRankText, parseUid } from './numeric.js';
import { parseRankZone } from './rank-zone.js';
import { crossValidateSummary, crossValidateRank, levelFor } from './confidence.js';

/**
 * OCRパイプラインの生結果を正規化する。
 * @param {Object} ocrResult pipeline.js の出力
 * @returns {Object} { entry, summary, profile, seasonPokemon, matchHistory, fields, crossValidation }
 */
export function normalizeOcrResult(ocrResult) {
  const fields = {}; // fieldKey → { text, value, confidence, level, regionKey }

  const track = (key, regionKey, rawText, parsed, confidence, extra = {}) => {
    fields[key] = {
      regionKey,
      raw: String(rawText ?? ''),
      value: parsed ?? null,
      confidence,
      level: levelFor(confidence),
      ...extra,
    };
    return fields[key];
  };

  // ---- Profile ----
  const profile = {};
  const ocrProfile = ocrResult.profile ?? {};
  if (ocrProfile.name?.text) {
    const name = ocrProfile.name.text.replace(/\s+/g, ' ').trim();
    profile.name = name;
    track('playerName', 'profile-name', ocrProfile.name.text, name, ocrProfile.name.confidence);
  }
  if (ocrProfile.guild?.text) {
    const guild = ocrProfile.guild.text
      .replace(/^guild\s*:?/i, '')
      .replace(/^ギルド\s*:?/, '')
      .trim();
    profile.guild = guild || null;
    track('guild', 'profile-guild', ocrProfile.guild.text, profile.guild, ocrProfile.guild.confidence);
  }
  if (ocrProfile.uid?.text) {
    const uid = parseUid(ocrProfile.uid.text);
    profile.uid = uid;
    track('uid', 'profile-uid', ocrProfile.uid.text, uid, ocrProfile.uid.confidence);
  }
  if (ocrProfile.favoritePokemon?.text) {
    const favorite = ocrProfile.favoritePokemon.text.trim();
    profile.favoritePokemon = favorite || null;
    track('favoritePokemon', 'profile-favorite-pokemon', ocrProfile.favoritePokemon.text, profile.favoritePokemon, ocrProfile.favoritePokemon.confidence);
  }

  // ---- Rank (ランクゾーン優先、旧単一行profile-rankへフォールバック) ----
  let rankRegionKey = 'profile-rank';
  let rankRaw = '';
  let rankConfidence = 0;
  let rankParsed = null; // { tier, class, points, warnings }
  // 監査証跡(F4): tier/class/pointsの実際の供給元は混在し得るため、
  // class/pointsは供給元ごとに帰属を持つ(未設定時はtierと同じ帰属を使う)
  let rankClassAttr = null; // { regionKey, raw, confidence }
  let rankPointsAttr = null;

  const zoneOcr = ocrProfile.rankZone;
  if (zoneOcr && ((zoneOcr.lines?.length ?? 0) > 0 || Number.isFinite(zoneOcr.rankPointsFinal))) {
    const lineTexts = (zoneOcr.lines ?? []).map((line) => String(line?.text ?? ''));
    const zoneParse = parseRankZone(lineTexts);
    // パイプラインがMP再読み取りと比較済みの最終値を優先
    const points =
      zoneParse.rankPoints ??
      (Number.isFinite(zoneOcr.rankPointsFinal) ? zoneOcr.rankPointsFinal : null);
    rankParsed = {
      tier: zoneParse.tier,
      class: zoneParse.rankClass,
      points,
      warnings: zoneParse.warnings ?? [],
    };
    rankRegionKey = 'profile-rank-zone';
    rankRaw = lineTexts.join(' ');
    rankConfidence = Number(zoneOcr.confidence) || 0;
    rankClassAttr = { regionKey: rankRegionKey, raw: rankRaw, confidence: rankConfidence };
    rankPointsAttr = { regionKey: rankRegionKey, raw: rankRaw, confidence: rankConfidence };
  }
  if ((!rankParsed || rankParsed.tier == null) && ocrProfile.rank?.text) {
    const legacyText = ocrProfile.rank.text;
    const legacyConfidence = Number(ocrProfile.rank.confidence) || 0;
    const legacy = parseRankText(legacyText);
    // F4: tierをlegacyフォールバックが供給する場合、tracked rankフィールドの
    // 帰属(regionKey/raw/confidence)も実際の供給元であるlegacy側へ寄せる
    if (!rankParsed || legacy.tier != null) {
      rankRegionKey = 'profile-rank';
      rankRaw = legacyText;
      rankConfidence = legacyConfidence;
    }
    if (rankParsed?.class == null && legacy.class != null) {
      rankClassAttr = { regionKey: 'profile-rank', raw: legacyText, confidence: legacyConfidence };
    }
    rankParsed = {
      tier: legacy.tier ?? rankParsed?.tier ?? null,
      class: rankParsed?.class ?? legacy.class ?? null,
      points: rankParsed?.points ?? null,
      warnings: rankParsed?.warnings ?? [],
    };
  }

  if (rankParsed) {
    profile.rankText = String(rankRaw).replace(/\s+/g, ' ').trim();
    profile.rankTier = rankParsed.tier;
    profile.rankClass = rankParsed.class;
    profile.rankPoints = rankParsed.points;
    track('rank', rankRegionKey, rankRaw, rankParsed.tier, rankConfidence, {
      rankClass: rankParsed.class,
      rankPoints: rankParsed.points,
    });
    if (rankParsed.class != null) {
      const attr = rankClassAttr ?? { regionKey: rankRegionKey, raw: rankRaw, confidence: rankConfidence };
      track('rankClass', attr.regionKey, String(rankParsed.class), rankParsed.class, attr.confidence);
    }
    if (rankParsed.points != null) {
      const attr = rankPointsAttr ?? { regionKey: rankRegionKey, raw: rankRaw, confidence: rankConfidence };
      track('rankPoints', attr.regionKey, String(rankParsed.points), rankParsed.points, attr.confidence);
    }
  }

  // ---- Summary ----
  const summary = {};
  const numericSummaryFields = [
    ['winRate', 'winRate'],
    ['mvpRate', 'mvpRate'],
    ['battles', 'battles'],
    ['wins', 'wins'],
    ['losses', 'losses'],
    ['mvps', 'mvps'],
    ['knockouts', 'knockouts'],
  ];
  for (const [key, fieldKey] of numericSummaryFields) {
    const ocr = ocrResult.summary?.[key];
    if (!ocr?.text) continue;
    const parsed = parseNumericText(ocr.text);
    if (parsed.value === null) continue;
    // 生値をそのまま出す(percent/integerともに丸め・クランプ禁止)。
    summary[key] = parsed.value;
    track(fieldKey, `summary-${key.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}`, ocr.text, summary[key], ocr.confidence);
  }
  const scoreOcr = ocrResult.summary?.score;
  if (scoreOcr?.text) {
    const parsed = parseNumericText(scoreOcr.text);
    summary.score = parsed.value;
    track('score', 'summary-score', scoreOcr.text, summary.score, scoreOcr.confidence);
  }
  const streakOcr = ocrResult.summary?.streaks;
  if (streakOcr?.text) {
    const match = /current\s*(\d+)\s+loss\s*(\d+)\s+best\s*(\d+)/i.exec(streakOcr.text.replace(/\s+/g, ' '));
    if (match) {
      summary.streakCurrent = Number(match[1]);
      summary.streakLoss = Number(match[2]);
      summary.streakBest = Number(match[3]);
      // オブジェクト値の'streaks'フィールドは追跡しない([object Object]事故の根因)。
      // 3つのスカラーとして個別に追跡する。
      track('streakCurrent', 'summary-streaks', streakOcr.text, summary.streakCurrent, streakOcr.confidence);
      track('streakLoss', 'summary-streaks', streakOcr.text, summary.streakLoss, streakOcr.confidence);
      track('streakBest', 'summary-streaks', streakOcr.text, summary.streakBest, streakOcr.confidence);
    }
  }

  // ---- クロスバリデーション(サマリー整合性 + ランク整合性 + ランクゾーン警告) ----
  const summaryValidation = crossValidateSummary(summary);
  const checks = [...summaryValidation.checks];
  for (const warning of rankParsed?.warnings ?? []) {
    checks.push({ id: 'rank-zone', ok: false, detail: `ランクゾーン: ${warning}` });
  }
  checks.push(crossValidateRank(profile));
  const adjustments = summaryValidation.adjustments;

  const adjusted = {};
  for (const [key, field] of Object.entries(fields)) {
    if (adjustments[key] !== undefined) {
      field.confidence = Math.min(1, Math.max(0, field.confidence + adjustments[key]));
      field.level = levelFor(field.confidence);
    }
    adjusted[key] = field;
  }

  // ---- Season Pokémon ----
  const seasonPokemonRows = [];
  for (const row of ocrResult.seasonPokemon ?? []) {
    const entry = { slot: row.slot };
    if (row.name?.text) entry.name = row.name.text.trim();
    if (row.games?.text) {
      const parsed = parseNumericText(row.games.text);
      if (parsed.value !== null) entry.games = parsed.value;
    }
    if (row.winRate?.text) {
      const parsed = parseNumericText(row.winRate.text);
      if (parsed.value !== null) entry.winRate = parsed.value;
    }
    seasonPokemonRows.push(entry);
  }
  // 実質空行(名前・games・winRateのいずれも読めていない)は出力から除外する。
  // slot番号は欠番のまま維持し、リナンバリングはしない。
  const seasonPokemon = seasonPokemonRows.filter((row) => !isEffectivelyEmptySeasonRow(row));

  // ---- Match History (行数は可変。動的検出では5行未満もある) ----
  const matchHistory = [];
  for (const row of ocrResult.matchHistory ?? []) {
    const entry = { index: row.slot };
    entry.relativeTime = row.time?.text?.replace(/\s+/g, ' ').trim() || null;
    entry.map = row.map?.text?.trim().replace(/\.*$|…+$/g, '') || null;
    entry.mode = row.mode?.text?.trim() || null;
    entry.badge = row.badge?.text?.trim() || null;
    if (typeof row.rowConfidence === 'number') entry.rowConfidence = row.rowConfidence;
    if (row.level?.text) {
      const parsed = parseNumericText(row.level.text);
      if (parsed.value !== null) entry.level = Math.round(parsed.value);
    }
    // topValue / bottomValue は画面上の縦位置(top=上段/bottom=下段)のみを表す
    // 位置的な中性名であり、勝敗・自チーム/敵チームの解釈を含まない。
    if (row.topValue?.text) {
      const parsed = parseNumericText(row.topValue.text);
      if (parsed.value !== null) entry.topValue = Math.round(parsed.value);
    }
    if (row.bottomValue?.text) {
      const parsed = parseNumericText(row.bottomValue.text);
      if (parsed.value !== null) entry.bottomValue = Math.round(parsed.value);
    }
    if (row.kda?.text) {
      const kda = parseKda(row.kda.text);
      entry.ko = kda.ko;
      entry.assist = kda.assist;
      entry.interrupt = kda.interrupt;
    }
    for (const key of ['damage', 'damageTaken', 'healing']) {
      if (row[key]?.text) {
        const parsed = parseNumericText(row[key].text, { allowKSuffix: true });
        if (parsed.hadSuffix || parsed.value !== null) entry[key] = parsed.text;
      }
      const pctKey = `${key}Pct`;
      if (row[pctKey]?.text) {
        const parsed = parseNumericText(row[pctKey].text);
        if (parsed.value !== null) entry[pctKey] = `${parsed.text}%`;
      }
    }
    matchHistory.push(entry);
  }

  // ---- 既存import schemaへの変換 (entry schema v2: 全キー常在・未読はnull) ----
  const numOrNull = (value) => (Number.isFinite(value) ? value : null);
  const entry = {
    name: profile.name ?? null,
    uid: profile.uid ?? null,
    rank: profile.rankTier ?? null,
    rank_class: numOrNull(profile.rankClass),
    rank_points: numOrNull(profile.rankPoints),
    win_rate: numOrNull(summary.winRate),
    battles: numOrNull(summary.battles),
    wins: numOrNull(summary.wins),
    losses: numOrNull(summary.losses),
    mvp_rate: numOrNull(summary.mvpRate),
    mvps: numOrNull(summary.mvps),
    knockouts: numOrNull(summary.knockouts),
    score: numOrNull(summary.score),
    streak_current: numOrNull(summary.streakCurrent),
    streak_loss: numOrNull(summary.streakLoss),
    streak_best: numOrNull(summary.streakBest),
    guild: profile.guild ?? null,
    favorite_pokemon: profile.favoritePokemon ?? null,
  };

  return {
    entry,
    profile,
    summary,
    seasonPokemon,
    matchHistory,
    fields: adjusted,
    crossValidation: checks,
  };
}

/**
 * 正規化済みシーズンポケモン行が「実質空」か判定する(pure)。
 * 名前・games・winRateのいずれも読めていない行を真とする。
 * @param {{ name?: string|null, games?: number|null, winRate?: number|null }} row normalizeOcrResultのseasonPokemon要素
 * @returns {boolean}
 */
export function isEffectivelyEmptySeasonRow(row) {
  if (!row || typeof row !== 'object') return true;
  return !row.name && row.games == null && row.winRate == null;
}

/**
 * UI永続化ゲート用pureフィルタ: rowConfidenceが数値(有限)かつ閾値以上の行のみ残す。
 * rowConfidenceを持たない行は永続化対象から除外される(表示は上流で全行を保持する)。
 * @param {Array<{rowConfidence?: number}>} rows matchHistory行の配列
 * @param {{ minRowConfidence?: number }} [options]
 * @returns {Array} 永続化してよい行のみの配列
 */
export function filterSnapshotMatchHistory(rows, { minRowConfidence = 0.5 } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  return list.filter(
    (row) =>
      typeof row?.rowConfidence === 'number' &&
      Number.isFinite(row.rowConfidence) &&
      row.rowConfidence >= minRowConfidence
  );
}
