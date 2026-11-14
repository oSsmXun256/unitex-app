# UniteX チーム編成アルゴリズム設計

- 日付: 2026-08-25(設計v2: 予想勝率ベースの公平性主軸・制約API・大会モード反映)
- 状態: 設計v2(実装済み)(`core/team-builder.js`)
- 関連: `docs/rating-system.md`

## 1. 概要

参加者を、実力差の小さい任意人数×任意チーム数へ自動振り分けする。

```
10人 → 5人×2チーム(5vs5)
12人 → 6人×2チーム
15人 → 5人×3チーム
20人 → 5人×4チーム
```

## 2. インターフェース(core/team-builder.js)

```js
buildTeams(players, options)
```

### players

```js
{ name: 'PlayerA', mu: 28.4, sigma: 3.2, role: 'Defender' }
```

- 強さの一次指標は OpenSkill の **μ**。スキル値は **μドメイン(17〜38: 初期μ算定域)** に統一されており、表示レートの1000基準とは単位系が別。実力値を指定する場合は`mu`を使用し、`rating` 単独入力は明示エラー(両方あればmuが勝つ)。実力値を省略したunknownはMU0で参加する
- **安定識別子(stable key)**: 明示 `id`(string/number → `i:` + String化)または、idを持たない参加者の `'n:' + 小文字名`。名前空間を分離するため、任意のid文字列でも名前と衝突しない。同名でもidが異なれば別人として併存できる。Web/APIはDB idを渡す
- **スキルスケール混在ガード**: roster内にmu保持playerとrating-only(ratingのみ)playerが混在すると**明示エラー**(μドメインと旧スケールという比較不能な数値の暗黙混比を防止)。`rating` 単独入力も同様に明示エラーとし、表示レートを内部μとして計算しない。許可マトリクス:
  - 全員 mu 保持
  - mu + `{mu, rating}` 併用(mu優先)
  - unknown(mu・rating両方無し): MU0 fill(何人いてもよい)
- `sigma` は不確実性バランス用(省略可)。`role` はロールバランス用(省略可)
- 未登録・ランク不明の参加者は中立値 `{ mu: RATING_CONFIG.MU0(=25), sigma: SIGMA0 }` で参加。`DEFAULT_STRENGTH` は**非推奨エイリアス**で、値は MU0 と同一(μドメイン。旧1500の意味は廃止)
- **表示レートドメイン(UniteX Rate=1000基準)をrosterのスキル計算に混入させない**。`displayRate` はEmbed表示専用(§5「μ基準」参照)

### options

| オプション | 既定 | 説明 |
| --- | --- | --- |
| teamCount | 自動 | チーム数 |
| teamSize | 自動 | 1チームの人数(tournamentプリセット時は既定5。§7) |
| mode | - | `'tournament'` のみ対応(§7) |
| constraints | - | `{ mustSeparate, lockedPlayers, captains }`(§7) |
| excludePartitions | [] | 禁止する `partitionSignature` 署名の配列(§7) |
| rerollTolerance | 0.02 | 再抽選ゲートの許容差(**buildTeamsが強制**。確率空間WPD単位。§7) |
| rerollBaselineWPD | - | 持ち越すベースライン公平性(確率空間WPD)。指定時はゲート参照が min(baseline, 自run bestAnyWPD) になり、成功時にstoreへ保存・改善方向のみ更新(§7) |
| balanceRating | true | μスプレッド項(副次)を0にするトグル |
| balanceUncertainty | true | σ項(副次)を0にするトグル |
| balanceRoles | true | ロール項(副次)を0にするトグル |
| weights | - | **非推奨**: 採点には使われない。meta.weights へエコーするだけ |
| heuristicAttempts | 24 | 近似探索の初期配置数(多始点数) |
| timeLimitMs | 4000 | 近似探索のデッドライン(tournamentプリセットは8000) |
| seed | 0 | 擬似乱数种子(決定論的再現用) |
| computeQuality | false | openskill matchQuality を計算(computeQuality時) |

### サイズ決定ルール(resolveTeamSizes)

- **teamCount指定**: できるだけ均等割り(10人3チーム → [4,3,3])。teamSizeは上限として機能し超過ならエラー
- **teamSizeのみ指定**: full chunks + 余りチーム(23人size5 → [5,5,5,5,3])
- **両方未指定**: 基準5人で近い形へ。10→[5,5] / 12→[6,6] / 15→[5,5,5] / 20→[5,5,5,5]
  (2人以上なら最低2チームに分ける)
- mode:'tournament' はteamSize=5を固定し、人数が5の倍数でない編成を拒否する(§7)

## 3. 制約条件

1. **ペア予想勝率の公平性(主制約)**: 全チームペア K(K−1)/2 について
   `worstPairDeviation = max |P(teamA が teamB に勝つ確率) − 0.5|` を最小化する。
   P は OpenSkill `predictWin` 数学(2チームペア限定)の高速・忠実な再実装で、
   openskill 本体との等価性は < 1e-9(実際は ~1e-15)。不等人数はΣμ集約により
   自然に扱われる(大きいチームほど期待値的に強い)。
   ※旧設計の「各チーム平均レート差最小化」は主制約から外れ、平均μ差は副次項として残る(§5)
2. **σ(不確実性)偏りの抑制**(副次): 未確定プレイヤーが片側に寄るのを防ぐ
3. **ロール偏りの抑制**(副次): Defender不在などをペナルティ(重み調整可能)
4. **ハード制約**: サイズ割り(teamCount/teamSize)、`constraints.mustSeparate`、
   `excludePartitions` はスコア以前に強制される(満たす解が存在しなければエラー)

優先順位: **ハード制約(サイズ/mustSeparate/exclude) > 公平性 > μスプレッド > 不確実性 > ロール**

## 4. アルゴリズム選定

### 判定基準

分割数の組合せ総数を見積もり、閾値以下なら厳密解、超えたら近似探索。

```
推定組合せ数 = n! / (s₁! s₂! … sₖ!) / (同サイズチーム間の対称性)
EXACT_PARTITION_LIMIT = 200,000
```

| ケース | 組合せ数 | 方式 |
| --- | --- | --- |
| 10人 → 5v5 | C(10,5)/2 = **126** | 完全列挙(厳密解) |
| 12人 → 6v6 | C(12,6)/2 = 462 | 完全列挙 |
| 15人 → 5×3 | 126,126 | 完全列挙 |
| 16人 → 4×4 | 約262万 | 近似探索 |
| 20人 → 5×4 | 数億 | 近似探索 |

### 完全列挙

再帰割当て+対称性枝刈り(空チームは「各サイズごとの最初の空チーム」のみ使用可。
同サイズチームは目的値・制約に対して相互可換なため)により、
同一分割を一度だけ評価する。10人5v5は126通りなので瞬時に厳密最適解が出る。

**メモリ**: 候補分割を全件蓄積しない — リーフ到達ごとにrunning-band削減へストリーミングし
(selectWithinFairnessBandと同じ意味論。fairness ≤ 実行中最小+FAIRNESS_EPS の帯域内の
groupsスナップショットのみ保持し、より良い解の出現で帯域から外れた保持分は即prune)、
ピークメモリを最終帯域ぶんに抑える(batch版 selectWithinFairnessBand と結果等価)。
除外あり/なしの2系統(bandAny/bandFeasible)を並行追跡する

### 近似探索(大規模)

```
複数初期配置(snake draft、seed付きシャッフルで多様化)
  → チーム間2人交換の山登り(steepest descent)
  → 局所解に達したら3チーム間の3-way回転を試行
    (改善すればスワップ探索へ戻す variable-neighborhood descent)
  → 最良解を採用
```

- seed固定で同一入力・同一オプションなら同一結果(決定論的)
- 「もう一度編成」ボタンはseedを変えて再抽選
- timeLimitMs 到達で打ち切り(既定4000ms / tournamentプリセット8000ms)。
  20〜40人規模(組合せ数億〜天文数字)では厳密解は不可能だが、実行時間は
  timeLimitMs で上限づけされ、期限切れ時点の最良解を返す
- **optimizer meta の実績開示**: `meta.optimizer` に
  `iterations`(適用された改善手の数。exactでは評価分割数)/
  `multiStarts`(完了した初期配置数。exactでは0)/
  `elapsedMs`(実測経過時間)を記録。「どれだけ探索したか」は推測ではなく実測値で確認できる

## 5. スコア関数(評価関数)

各分割 S に対して次の加重和を最小化する(重みは `TEAM_BUILDER_CONFIG`):

```text
score = FAIRNESS_WEIGHT    × worstPairDeviation                          [主項]
      + MU_SPREAD_WEIGHT   × (maxAvgMu − minAvgMu) / |overallAvgMu|      [副次]
      + UNCERTAINTY_WEIGHT × (max − min) / mean(√(Σσ²))                 [副次]
      + ROLE_WEIGHT        × Σ_role (maxCount − minCount) / playersPerTeam [副次]
```

| 項目 | 重み | 既定値 | 根拠 |
| --- | --- | --- | --- |
| fairness(主) | FAIRNESS_WEIGHT | 1.0 | ペア予想勝率の最大偏り。balance*フラグの影響を受けず常時有効 |
| μスプレッド(副) | MU_SPREAD_WEIGHT | 0.02 | チーム平均μの相対開き |
| 不確実性(副) | UNCERTAINTY_WEIGHT | 0.01 | チーム集約σ=√(Σσ²) の相対開き(openskillの集約に準拠) |
| ロール(副) | ROLE_WEIGHT | 0.5 | 申告ロールの欠け(1ロール不足 ≒ チームサイズ1人分) |

- 副次項はすべて 0..〜1 の相対スケールへ正規化済み(平均μで除算/平均集約σで除算/
  N/K で除算。全体平均μが0の場合は生スプレッドにフォールバック)なので、
  重み値どうしが直接比較可能
- `balanceRating` / `balanceUncertainty` / `balanceRoles` を false にすると
  対応する**副次項のみ**が0になる(**fairnessは常に有効**)
- 探索中の手の採用は**厳密・推移的(strict/transitive)**: 現状より公平性が
  FAIRNESS_TIE_EPS=1e-12(実質bit-levelのタイ許容)を超えて良い手のみ受理する。
  旧betterThan方式(FAIRNESS_EPS=1e-3の帯域内ならsecondary降格を各ステップで許可)では、
  一歩ごとの帯域内微悪化が連鎖して累積悪化し得る**非推移ドリフト**が起こり得たため廃止
- 最終選択はfairness帯域ルール **selectWithinFairnessBand()** が一度だけ行う:
  全候補の最良fairness(minFairness)を確定したうえで、**minFairness + FAIRNESS_EPS(=1e-3、
  確率単位)以内の候補に限定してsecondary最小**を採用する。帯域判定を最終段に集約することで
  探索経路に依存しない決定論的な選択になる(balance*フラグ全offでsecondary≡0となる
  純fairnessケースが正確なargminを保つ=oracle等価保証)。
  全探索層(完全列挙/山登り/多始点/回転)がこの手順を共有する
- 主項(fairness)はCDF前zマージンへの平滑化を行わず、**真の確率空間 worstPairDeviation を
  直接最適化する**(探索内部評価と出力診断が常に同じ量。FAIRNESS_EPS / rerollTolerance も確率単位)
- `meta.scoreParts` を追加: 採用解の `{ fairness, secondary }`。
  **scoreParts.fairness ≡ overall.worstPairDeviation(meta.fairness)**(確率空間同値)。
  secondaryは副次項の重み付き和
- 旧 `options.weights`(rating/uncertainty/roles)は**非推奨**: 採点には使われず
  meta.weights へエコーされるのみ(DEFAULT_WEIGHTS は後方互換用エイリアス)

### μ基準(強さ値として何を使うか)

- 編成評価の強さには OpenSkill の **μ**(実力推定値)を使用する
- μ−3σ 由来の UniteX Rate(displayRate)を強さに使うと、σ項との二重評価になるため
  **使わない**。displayRateはEmbed表示専用
- チーム集約は openskill `teamRating` 準拠: muSum=Σμ、sigSqSum=Σσ²。
  **集約不確実性 = √(Σσ²)**(出力 `teams[].aggregateSigma`)。σ未指定は
  RATING_CONFIG.SIGMA0 へフォールバック(品質計算と共通)
- `pairwisePredictWin` は openskill@5.0.1 `predict-win.js` の2チームペア限定の
  忠実な再実装(erf 含め ~1e-15 精度、定数は RATING_CONFIG)。
  openskill 本体 `predictWin([teamA, teamB])` と <1e-9 で一致し、
  探索内部の高速評価と最終出力の公平性数値が数学的に整合する
- mu/sigma を持たない入力(単体テスト等)では中立値 DEFAULT_STRENGTH(=MU0・非推奨エイリアス)
  へフォールバックし、σはSIGMA0。`rating` のみの入力は表示レートとμの単位が異なるため拒否する
- Web APIはDBプレイヤーから mu, sigma, displayRate, role を渡す
  (computeQualityは真のmu/sigmaで計算される)
- Web版は最良編成を基準に、既出partitionを除外して再探索する。公平性の悪化が
  rerollTolerance(既定0.02)以内の異なる編成だけを最大10候補返す

## 6. 出力形式

```js
{
  teams: [
    {
      name: 'Team A',
      players: [...],             // 強さ降順
      averageStrength: 24.905,    // μドメイン(チーム平均μと一致)
      totalStrength: 124.525,     // μドメイン合計
      averageMu: 24.905,          // チーム平均μ
      aggregateSigma: 14.431,     // √(Σσ²) 集約不確実性
      roles: ['Defender', 'Scorer'], // 申告ロール(強さ降順・重複なし)
    },
    ...
  ],                              // 平均強さ降順(Team A が最強チーム)
  overall: {
    pairwise: [                   // 全 K(K-1)/2 ペアの予想勝率
      { a: 'Team A', b: 'Team B', pA: 0.531 },
      ...
    ],
    worstPairDeviation: 0.031,    // max|pA − 0.5| = 公平性指標
  },
  quality: 0.87,                  // computeQuality=true のとき(openskill matchQuality =
                                  //  全Kチーム予想勝率の min/max 比)。それ以外は null
  balanceDifferencePercent: 0.07, // チーム平均μの最大差を全体平均μで正規化した%
  meta: {
    method: 'exact' | 'heuristic',
    evaluated: 126,               // exact: 評価分割数 / heuristic: 完了スタート数
    elapsedMs: 1.2,
    sizes: [5, 5],
    seed: 0,
    partitionEstimate: 126,
    weights: { rating: 1, uncertainty: 0.01, roles: 0.5 }, // 非推奨エコー(meta互換)
    optimizer: { type: 'exact', iterations: 126, elapsedMs: 1.2, multiStarts: 0 },
    fairness: 0.031,              // overall.worstPairDeviation と同値(確率空間)
    rerollTolerance: 0.02,
    scoreParts: { fairness: 0.031, secondary: 0.01 }, // fairness ≡ overall.worstPairDeviation(確率空間)+副次項和
    rerollAccepted: true,         // excludePartitions 指定時のみ付く(§7ゲート通過)
    rerollReferenceWPD: 0.031,    // excludePartitions 指定時: ゲート参照値
                                  // min(baselineFairness, 自run bestAnyWPD)(確率空間)
    extensionHooks: { lockedPlayers: 0, captains: 0 },
  }
}
```

Web Team Builder 表示例(/teams):

```
=== Team A ===
PlayerA  1548
PlayerD  1512
...
Average UniteX Rate: 1494
(表示は displayRate=1000+60·(mu−3σ) 基準。roster内部のskillはμドメイン)

Balance Difference: 0.07%
Method: exact (5-5, evaluated=126, 1.2ms)
Match Quality: 87%
```

**何がどこに出るか(正直な対応表)**:

- `Balance Difference` ラベルは v2 でも存続するが、中身は `balanceDifferencePercent`
  (**チーム平均μベース**の従来形式の値)であり、公平性指標ではない。ラベル互換のための残置
- 公平性は `overall.worstPairDeviation` / `overall.pairwise` / `meta.fairness` として
  buildTeams 戻り値で参照可能(Web/API 経由の利用を想定)。Discord Embed は現状これを表示しない
- `Match Quality` 行は openskill `matchQuality`(全Kチーム予想勝率の min/max 比)で、
  computeQuality=true のときのみ表示される(bot は常に true で呼ぶ)。
  真の mu/sigma があればそれを使用し、無ければ strength + SIGMA0 でフォールバック計算

## 7. 大会モード・制約API・再抽選

### 大会モード(mode: 'tournament')

- プリセット内容: **teamSize=5固定**とtimeLimitMs=8000。teamSizeを明示する場合も5のみ許可し、
  teamCountは解決後に全チームが5人になる場合だけ指定可能
- **人数の整除チェック**: teamCount有無にかかわらず、人数が5の倍数でない場合は**明示エラー**。
  解決された**全チームサイズが5と一致**することも必須とし、余り・不揃いチームは拒否する
  (大会では欠員・過員チームを作らない。teamCount明示時のチェックスキップは廃止済み)
- genericモード(mode未指定)の任意人数挙動(余りチーム生成を含む)は従来通り(§2)
- mode は `'tournament'` のみ対応(他の値はエラー)

### 制約API(options.constraints)

| キー | 状態 | 挙動 |
| --- | --- | --- |
| mustSeparate | **実装(ハード制約)** | `[[keyA,keyB],...]`。2人を別チームに強制。キーは name/id(大小文字区別なし)、存在チェック・自己対はエラー。列挙の枝刈り/スワップ/3-way回転の全経路で強制され、制約を満たす解がなければエラー |
| lockedPlayers | 拡張フック(**未実装**) | 配列形状チェックのみ受付。件数を meta.extensionHooks に報告 |
| captains | 拡張フック(**未実装**) | 同上 |

### 再抽選(reroll)

- `excludePartitions`: `partitionSignature(groups)` が生成する署名文字列の配列。
  指定された分割を禁止することで、「もう一度編成」が**同一構成を返さない**ようにする
- 署名形式: 各チームのプレイヤーキーをdelimiterエンコード(encodeKey:
  `%`→`%25`, `,`→`%2C`, `|`→`%7C`)してからソート・`,`結合 → チーム文字列を
  辞書式ソートして `|` 結合。`,`/`|`入りの名前でも署名衝突しない。
  例(idなしplayer): `"n:p01,n:p03,n:p05,n:p07,n:p09|n:p00,n:p02,n:p04,n:p06,n:p08"`
- `rerollTolerance`(既定 TEAM_BUILDER_CONFIG.REROLL_TOLERANCE = 0.02):
  **ENFORCEDゲート**(旧「除外されていない最良解を常に返す」方式から変更)。
  toleranceの単位は**確率空間の worstPairDeviation**
  (max|predictWin(pair)−0.5|。meta.fairness / overall.worstPairDeviation /
  meta.scoreParts.fairness と同スケール)。excludePartitions指定時のみ評価し、
  非除外最良解の WPD ≤ 全体制約なし最良解の WPD + tolerance なら採用して
  meta.rerollAccepted=true。超過時は例外ではなく teams:[] を返し、
  meta.rerollRejected=true + meta.rerollReason='no-alternative-within-tolerance' +
  最良解の診断値(meta.bestFairnessAny / meta.bestFairnessNonExcluded。
  **名前はlegacy踏襲だが中身は確率空間WPD**)を添える。拒否payloadにも
  best-found(制約なし最良)分割の overall / meta.fairness が入るため、
  呼び出し側は「なぜ拒否されたか」を表示できる
- `rerollBaselineWPD`(オプション): 呼び出し側が持ち越すベースライン公平性(確率空間WPD)。
  指定時、toleranceゲートの参照は「自runの制約なし最良解(bestAny)のWPD」とこのbaselineの
  **min** になる。これにより複数回の再抽選を通じて最初の編成より大幅に悪い解が
  容認されることを防ぐ(ratchet)。baselineは**成功時にstoreへ保存**され、
  **改善方向のみ更新**される(悪化方向への更新は発生しない)
- 注: 署名による除外フィルタは完全列挙(exact)・近似探索(heuristic)の**両経路**で有効。
  どちらも除外なし最良(bestAny)と除外あり最良(bestFeasible)を並行追跡し、
  ゲート判定に使う

### Web/API利用

- Webの`/teams`は登録者のチェックボックスと任意のteamCount/teamSizeを`/api/teams/balance`へ渡す。
- Discordの登録コマンドは`/連携パネル`と`/stats`のみ。編成はWeb Team Builderを利用する。

## 8. エッジケース

| ケース | 対応 |
| --- | --- |
| 参加者 < 2 | buildTeams自体は動作(bot側で2人未満はエラー案内) |
| teamCount > 人数 | エラー(全チームに1人も配れない) |
| teamSize超過必至 | エラー(teamSize見直しを促す) |
| 割り切れない人数 | teamCount指定時は±1の均等割り / teamSize指定時は余りチーム(tournamentモードではteamCount有無にかかわらずエラー: §7) |
| 同名プレイヤー | idが異なれば別人として併存可(stable key: 'i:'+id または 'n:'+小文字名)。同一keyの重複のみエラー |
| rating-only / mu+rating-only混在roster | エラー(表示レートを内部μへ混入させない。unknown=MU0 fill、mu+rating dualはmu優先) |
| ロール未申告が多い | role項が自動的に小さくなる(unknownはカウント外) |
| mustSeparate/excludePartitions過剰で解不在 | エラー(制約の見直しを促す) |

## 9. 実装配置

```
core/
├── rating.js          # openskillラッパ(更新・matchQuality計算)
├── team-builder.js    # 完全列挙 + 多始点局所探索(スワップ+3-way回転)
└── player-service.js  # DB -> players 変換(bot/appから利用)
```

bot / app は core にのみ依存し、アルゴリズム詳細を知らない。
TrueSkill系レートとロール構成は責務分離されており、
rating更新にはロールを含めない(Team Builderのみがロールを扱う)。

## 10. 将来拡張

- 固定ペア(デュオ参加)の同一チーム制約(mustSeparate の逆方向)
- lockedPlayers / captains の本実装(APIの受付と件数報告まで済み)
- 対戦履歴からの除外署名自動生成(手動の excludePartitions 指定は実装済み)
