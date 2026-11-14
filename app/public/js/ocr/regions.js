/**
 * UniteAPI プロフィールページの相対ROI定義。
 *
 * 基準解像度は fixture sample01.png (1905x1976)。すべての座標は
 * x / width, y / height の相対値(0..1)で保持する。実行時は
 * profile-layout.jsが実コンテンツ位置へ変換し、検出できない場合のみ
 * 画像全体への線形スケーリングを使う。
 *
 * 既知の制約: Match Historyの行Yはバッジ(Surrendered等)の有無で
 * 変わるため、実測値を配列で保持する(fixtureのバッジパターン前提)。
 * 動的行検出(history-rows.js + pipeline)を優先し、detで行が取れない
 * 場合のみこの固定Yへフォールバックする。
 *
 * このモジュールはDOMに依存しない(Node unit testからもimportできる)。
 */

export const REFERENCE_SIZE = Object.freeze({ width: 1905, height: 1976 });

/** 相対ボックス → ピクセルボックス */
export function toPixelBox(relBox, imageWidth, imageHeight) {
  return {
    x: Math.round(relBox.x * imageWidth),
    y: Math.round(relBox.y * imageHeight),
    width: Math.max(1, Math.round(relBox.width * imageWidth)),
    height: Math.max(1, Math.round(relBox.height * imageHeight)),
  };
}

/** ピクセルボックスを画像内にクランプ */
export function clampPixelBox(box, imageWidth, imageHeight) {
  const x = Math.min(Math.max(0, box.x), Math.max(0, imageWidth - 1));
  const y = Math.min(Math.max(0, box.y), Math.max(0, imageHeight - 1));
  const width = Math.min(box.width, imageWidth - x);
  const height = Math.min(box.height, imageHeight - y);
  return { x, y, width: Math.max(1, width), height: Math.max(1, height) };
}

/** 既定のcrop追加パディング(ボックス高に対する比) */
export const DEFAULT_PAD = Object.freeze({ xRatio: 0.06, yRatio: 0.2, minPx: 2 });
/** 小さいボックス(値+ラベルが数pxしか離れていない)用の狭いパディング */
export const TIGHT_PAD = Object.freeze({ xRatio: 0.08, yRatio: 0.12, minPx: 1 });
/** 極小ボックス(10px前後の数字)用。縦パッドをほぼゼロにして
 * rec入力(h48)での実効テキストサイズを最大化する(細い"1"の潰れ防止) */
export const MICRO_PAD = Object.freeze({ xRatio: 0.15, yRatio: 0.05, minPx: 0 });

export function padPixelBox(box, imageWidth, imageHeight, pad = DEFAULT_PAD) {
  const padX = Math.max(pad.minPx, Math.round(box.width * pad.xRatio));
  const padY = Math.max(pad.minPx, Math.round(box.height * pad.yRatio));
  return clampPixelBox(
    {
      x: box.x - padX,
      y: box.y - padY,
      width: box.width + padX * 2,
      height: box.height + padY * 2,
    },
    imageWidth,
    imageHeight
  );
}

function rel(x, y, width, height) {
  return Object.freeze({
    x: x / REFERENCE_SIZE.width,
    y: y / REFERENCE_SIZE.height,
    width: width / REFERENCE_SIZE.width,
    height: height / REFERENCE_SIZE.height,
  });
}

/**
 * 認識モード:
 * - "text"   : 一般文字(日本語+Latin)。whitelistなし
 * - "numeric": 数字+記号ホワイトリスト(0-9 . , / % k K m M : 空白)
 * - "id"     : UID (#TEST001 等)。英数字+# 
 * - "name"   : プレイヤー名(日本語+英数字記号)
 */

// Match History / Season Pokémon の行Y(基準解像度・カード上端)。
// Match Historyはバッジ有無で行高が変わるため実測値。
// 動的検出(history-rows.js)が失敗した場合のフォールバックとして保持。
export const HISTORY_ROW_YS = [890, 1010, 1130, 1245, 1349];
const SEASON_ROW_YS = [1180, 1247, 1314, 1381];

/** Match Historyゾーン全体 (806,862)-(1460,1436)。動的行検出のdet入力用 */
export const HISTORY_ZONE_REL = rel(806, 862, 1460 - 806, 1436 - 862);

function historyRow(rowY) {
  const tight = { pad: TIGHT_PAD };
  return {
    time: { box: rel(818, rowY + 12, 112, 34), mode: 'text', label: 'time', multiLine: true, pad: TIGHT_PAD },
    map: { box: rel(818, rowY + 51, 132, 16), mode: 'text', label: 'map', ...tight },
    mode: { box: rel(818, rowY + 66, 62, 16), mode: 'text', label: 'mode', ...tight },
    badge: { box: rel(820, rowY + 81, 112, 18), mode: 'text', label: 'badge', optional: true },
    // レベルバッジはバッジ行(+67..+83)とノーバッジ行(+62..+75)で位置が違う。
    // 両方の候補位置を読んでconfidenceが高い方を採用する
    level: {
      box: rel(982, rowY + 66, 20, 18),
      altBox: rel(982, rowY + 60, 20, 17),
      mode: 'numeric',
      label: 'level',
      pad: MICRO_PAD,
    },
    topValue: { box: rel(1078, rowY + 27, 50, 22), mode: 'numeric', label: 'topValue', ...tight },
    bottomValue: { box: rel(1078, rowY + 58, 50, 22), mode: 'numeric', label: 'bottomValue', ...tight },
    kda: { box: rel(1165, rowY + 34, 90, 17), mode: 'numeric', label: 'kda', ...tight },
    damage: { box: rel(1292, rowY + 30, 46, 16), mode: 'numeric', label: 'damage', ...tight },
    damagePct: { box: rel(1292, rowY + 47, 46, 12), mode: 'numeric', label: 'damagePct', ...tight },
    damageTaken: { box: rel(1349, rowY + 30, 46, 16), mode: 'numeric', label: 'damageTaken', ...tight },
    damageTakenPct: { box: rel(1349, rowY + 47, 46, 12), mode: 'numeric', label: 'damageTakenPct', ...tight },
    healing: { box: rel(1402, rowY + 30, 46, 16), mode: 'numeric', label: 'healing', ...tight },
    healingPct: { box: rel(1402, rowY + 47, 46, 12), mode: 'numeric', label: 'healingPct', ...tight },
  };
}

function seasonRow(rowY) {
  const tight = { pad: TIGHT_PAD };
  return {
    name: { box: rel(509, rowY + 8, 116, 20), mode: 'text', label: 'pokemonName', ...tight },
    games: { box: rel(666, rowY + 31, 48, 16), mode: 'numeric', label: 'games', pad: MICRO_PAD },
    winRate: { box: rel(711, rowY + 31, 54, 16), mode: 'numeric', label: 'winRate', pad: MICRO_PAD },
  };
}

/**
 * 全ROI定義。key → { box, mode, label, optional?, multiLine?, pad? }
 * グループは画面検出・進捗表示・デバッグ出力の単位にも使う。
 */
export const REGIONS = Object.freeze({
  // ---- 画面検出アンカー(この位置にこの文字があることを確認する) ----
  'anchor-season-selector': { box: rel(418, 682, 80, 32), mode: 'text', label: 'anchor', anchor: 'Season' },
  'anchor-win-pct-label': { box: rel(448, 758, 60, 22), mode: 'text', label: 'anchor', anchor: 'WIN%' },
  'anchor-battles-label': { box: rel(712, 762, 76, 18), mode: 'text', label: 'anchor', anchor: 'BATTLES' },
  'anchor-streaks-label': { box: rel(428, 794, 80, 26), mode: 'text', label: 'anchor', anchor: 'STREAKS' },
  'anchor-season-pokemon': { box: rel(428, 861, 165, 24), mode: 'text', label: 'anchor', anchor: 'SEASON POKEMON' },

  // ---- Profile Header ----
  'profile-name': { box: rel(536, 470, 300, 32), mode: 'name', label: 'playerName' },
  'profile-guild': { box: rel(590, 505, 200, 26), mode: 'text', label: 'guild' },
  'profile-uid': { box: rel(536, 529, 240, 24), mode: 'id', label: 'uid' },
  'profile-favorite-pokemon': { box: rel(545, 597, 180, 24), mode: 'text', label: 'favoritePokemon' },
  'profile-rank': { box: rel(1320, 492, 155, 36), mode: 'text', label: 'rank' },
  // ランクゾーン: tier行+その下のMP行(Master "527 MP" / Legend "3,004 MP")を含む。
  // Legend画面ではさらに下に"33x Master"等のカウント行があるが、
  // ゾーン下端はMP行まで(カウント行は読めても無くても良い)。旧profile-rankはフォールバック用に保持。
  'profile-rank-zone': { box: rel(1288, 468, 230, 118), mode: 'text', label: 'rankZone', multiLine: true },

  // ---- Summary(値の単一行 y743-757。ラベルはy767以降) ----
  'summary-win-rate': { box: rel(455, 740, 52, 20), mode: 'numeric', label: 'winRate', pad: TIGHT_PAD },
  'summary-mvp-rate': { box: rel(591, 740, 50, 20), mode: 'numeric', label: 'mvpRate', pad: TIGHT_PAD },
  'summary-battles': { box: rel(733, 740, 34, 20), mode: 'numeric', label: 'battles', pad: TIGHT_PAD },
  'summary-wins': { box: rel(872, 740, 26, 20), mode: 'numeric', label: 'wins', pad: TIGHT_PAD },
  'summary-losses': { box: rel(1007, 740, 26, 20), mode: 'numeric', label: 'losses', pad: TIGHT_PAD },
  'summary-mvps': { box: rel(1142, 740, 25, 20), mode: 'numeric', label: 'mvps', pad: TIGHT_PAD },
  'summary-knockouts': { box: rel(1272, 740, 34, 20), mode: 'numeric', label: 'knockouts', pad: TIGHT_PAD },
  'summary-score': { box: rel(1398, 740, 52, 20), mode: 'numeric', label: 'score', pad: TIGHT_PAD },
  'summary-streaks': { box: rel(525, 802, 240, 20), mode: 'text', label: 'streaks', pad: TIGHT_PAD },

  // ---- Season Pokémon(先頭1体は強調カード、残り4体は行) ----
  'season-1-name': { box: rel(498, 904, 132, 24), mode: 'text', label: 'pokemonName', pad: TIGHT_PAD },
  'season-1-games': { box: rel(497, 948, 42, 26), mode: 'numeric', label: 'games', pad: TIGHT_PAD },
  'season-1-win-rate': { box: rel(558, 948, 48, 26), mode: 'numeric', label: 'winRate', pad: TIGHT_PAD },
  ...Object.fromEntries(
    SEASON_ROW_YS.flatMap((rowY, i) => {
      const row = seasonRow(rowY);
      return Object.entries(row).map(([field, region]) => [`season-${i + 2}-${field}`, region]);
    })
  ),
  'season-aggregate': {
    box: rel(430, 1032, 335, 135),
    mode: 'text',
    label: 'seasonAggregate',
    multiLine: true,
  },

  // ---- Match History(表示中の5行) ----
  ...Object.fromEntries(
    HISTORY_ROW_YS.flatMap((rowY, i) => {
      const row = historyRow(rowY);
      return Object.entries(row).map(([field, region]) => [`history-${i + 1}-${field}`, region]);
    })
  ),
});

/** グループ単位の取得順序(進捗表示用) */
export const REGION_GROUPS = Object.freeze([
  { id: 'anchors', title: '画面検出', keys: Object.keys(REGIONS).filter((k) => REGIONS[k].anchor) },
  { id: 'profile', title: 'プロフィール', keys: ['profile-name', 'profile-guild', 'profile-uid', 'profile-favorite-pokemon', 'profile-rank-zone'] },
  { id: 'summary', title: 'サマリー', keys: Object.keys(REGIONS).filter((k) => k.startsWith('summary-')) },
  { id: 'season', title: 'シーズンポケモン', keys: Object.keys(REGIONS).filter((k) => k.startsWith('season-') && k !== 'season-aggregate') },
  { id: 'history', title: '対戦履歴', keys: Object.keys(REGIONS).filter((k) => k.startsWith('history-')) },
]);

/** デバッグ用: すべてのROIをピクセルボックス付きで列挙 */
export function listRegionBoxes(imageWidth, imageHeight) {
  return Object.fromEntries(
    Object.entries(REGIONS).map(([key, region]) => [
      key,
      {
        ...region,
        pixelBox: padPixelBox(toPixelBox(region.box, imageWidth, imageHeight), imageWidth, imageHeight, region.pad),
      },
    ])
  );
}
