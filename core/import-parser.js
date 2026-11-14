/**
 * Parsers for bulk paste input (JSON / CSV) coming from the OCR workflow.
 * Both parsers return raw entry objects; validation happens in core/validation.js.
 */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} text
 * @returns {{ entries: Object[], errors: string[] }}
 */
export function parseJsonEntries(text) {
  const errors = [];
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (error) {
    return { entries: [], errors: [`JSONとして解析できません: ${error.message}`] };
  }
  if (Array.isArray(parsed)) {
    const entries = parsed.filter((item, i) => {
      if (!isPlainObject(item)) errors.push(`entries[${i}] はオブジェクトである必要があります`);
      return isPlainObject(item);
    });
    return { entries, errors };
  }
  if (isPlainObject(parsed)) {
    if (Array.isArray(parsed.players)) {
      return parseJsonEntries(JSON.stringify(parsed.players));
    }
    return { entries: [parsed], errors: [] };
  }
  return { entries: [], errors: ['JSONはプレイヤーオブジェクトの配列にしてください'] };
}

/** Split a single CSV line respecting double-quoted fields. */
export function splitCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

const CSV_HEADER_ALIASES = Object.freeze({
  name: 'name',
  unite_name: 'name',
  player: 'name',
  playername: 'name',
  rank: 'rank',
  rank_class: 'rank_class',
  class: 'rank_class',
  rank_points: 'rank_points',
  mp: 'rank_points',
  peak_rank: 'peak_rank',
  peak_rank_class: 'peak_rank_class',
  peak_class: 'peak_rank_class',
  peak_rank_points: 'peak_rank_points',
  peak_mp: 'peak_rank_points',
  peak_points: 'peak_rank_points',
  rating: 'rating',
  rp: 'rating',
  master_rating: 'rating',
  master_rp: 'rating',
  legend_rating: 'rating',
  win_rate: 'win_rate',
  winrate: 'win_rate',
  win_percent: 'win_rate',
  win_pct: 'win_rate',
  battles: 'battles',
  games: 'battles',
  matches: 'battles',
  total_battles: 'battles',
  mvp_rate: 'mvp_rate',
  mvp: 'mvp_rate',
  mvp_percent: 'mvp_rate',
  mvp_pct: 'mvp_rate',
  wins: 'wins',
  win: 'wins',
  losses: 'losses',
  loss: 'losses',
  lose: 'losses',
  mvps: 'mvps',
  mvp_count: 'mvps',
  knockouts: 'knockouts',
  ko: 'knockouts',
  kos: 'knockouts',
  score: 'score',
  streak_current: 'streak_current',
  streak: 'streak_current',
  winstreak: 'streak_current',
  streak_loss: 'streak_loss',
  losestreak: 'streak_loss',
  streak_best: 'streak_best',
  best_streak: 'streak_best',
  max_streak: 'streak_best',
  guild: 'guild',
  favorite_pokemon: 'favorite_pokemon',
  fav_pokemon: 'favorite_pokemon',
  fav: 'favorite_pokemon',
  pokemon: 'favorite_pokemon',
  role: 'role',
  main_role: 'role',
  discord_user_id: 'discord_user_id',
  discord_id: 'discord_user_id',
  uid: 'uid',
});

/**
 * @param {string} text
 * @returns {{ entries: Object[], errors: string[] }}
 */
export function parseCsvEntries(text) {
  const raw = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = raw.split('\n').filter((line) => line.trim() !== '');
  if (lines.length === 0) return { entries: [], errors: ['CSVが空です'] };

  const headers = splitCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const mapped = headers.map((h) => {
    const alias = CSV_HEADER_ALIASES[h.replace(/\s+/g, '_')];
    return alias ?? null;
  });
  const unknownHeaders = headers.filter((h, i) => mapped[i] === null && h !== '');
  const nameMapped = mapped.includes('name');

  const errors = [];
  if (!nameMapped) {
    errors.push('CSVには name 列が必要です(ヘッダー1行目)。例: name,rank,rating,win_rate,battles');
  }

  const entries = [];
  for (let i = 1; i < lines.length; i += 1) {
    const values = splitCsvLine(lines[i]);
    const entry = {};
    mapped.forEach((field, col) => {
      if (!field) return;
      const value = (values[col] ?? '').trim();
      if (value !== '') entry[field] = value;
    });
    if (Object.keys(entry).length > 0) entries.push(entry);
  }
  if (entries.length === 0 && lines.length > 1) {
    errors.push('CSVから有効な行を読み取れませんでした');
  }
  for (const header of unknownHeaders) {
    errors.push(`未知の列 "${header}" は無視しました`);
  }
  return { entries, errors };
}

/**
 * Auto-detect format and parse.
 * @param {string} text
 * @param {'json'|'csv'|'auto'} [format]
 */
export function parseBulkEntries(text, format = 'auto') {
  const trimmed = String(text ?? '').trim();
  if (trimmed === '') return { entries: [], errors: ['入力が空です'], format: null };
  let fmt = format;
  if (fmt === 'auto') {
    fmt = trimmed.startsWith('{') || trimmed.startsWith('[') ? 'json' : 'csv';
  }
  const result = fmt === 'json' ? parseJsonEntries(trimmed) : parseCsvEntries(trimmed);
  return { ...result, format: fmt };
}
