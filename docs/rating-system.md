# UniteX 独自レート(MMR)システム設計

- 日付: 2026-08-25
- 状態: 設計v2（実装済み: `core/rating.js`, `core/rank-model.js`, `core/initial-rating.js`）
- 関連: `docs/team-builder.md`, `docs/api-research.md`

## 1. 目的と前提

UNITE標準ランクだけでは実力判定が難しい。

理由:

- シーズンごとのリセット・ランクインフレ
- パーティマッチ(固定5人)とソロの混在で、ランクがチーム力を含んでしまう
- Master以降はポイント制だが実力差を反映しきらない
- 身内戦・大会ではランク帯が広く、振り分けの指標にならない

そこで UniteX 独自MMRを導入し、「大会・身内戦の実績」から各プレイヤーの実力を推定する。

**UNITE側の外部スタッツ(ランク / Master・Legend MP / 勝率 / 試合数)は実力値そのものとしては扱わない。**
初期μの算定(加速)と参考表示にのみ使い、以後のレート更新はUniteX内部試合の実績だけで行う(§5)。

## 2. エンジン選定: openskill.js(Weng-Lin系 = TrueSkillファミリー)

### 比較

| 評価基準 | Elo | Glicko-2 | TrueSkill | openskill.js |
| --- | --- | --- | --- | --- |
| 任意人数チーム戦 | ×(ハック必要) | × | ◎ | ◎ |
| 少試合数での推定 | △ | ○ | ◎(σ個別収縮) | ◎ |
| μ/σの取得 | × | RD+volatility | ◎ | ◎ |
| draw対応 | △ | ○ | ◎ | ◎(rank一致で表現) |
| 期待勝率・マッチ品質 | × | △ | ◎(quality) | ◎(predictWin/predictDraw) |
| ライセンス | - | - | - | **MIT** |
| Node.jsでの保守状態 | - | - | npm `trueskill` は2022年停止(0.0.2) | **npm `openskill` v5.0.1 (2026-06更新, ESM/CJS両対応, node>=20)** |

### 採用とその理由

**`openskill`(philihp/openskill.js)をレートエンジンとして採用する。**

- Weng-Lin レーティング(TrueSkillと同族のベイズ近似レーティングであり、Microsoft TrueSkillそのものではない)。
  μ/σによる実力+不確実性モデル・チーム戦・draw・マッチ品質計算という要件をすべて満たす
- npm上の純粋なTrueSkill実装(`trueskill`)はバージョン0.0.2で更新停止のため不採用
- TypeScript製ポート(`ts-trueskill`)はプロジェクト方針(JS統一)により不採用
- MITライセンス・アクティブ保守(2026年も更新継続)・依存は軽量
- モデルは `plackettLuce`(既定)/`bradleyTerry`/`thurstoneMostellerFull` 等から選択可能。
  UniteXでは既定(plackettLuce)を使用。将来の切替に備え全計算は `core/rating.js` に隔離しており、
  bot/app は直接openskillをimportしない

## 3. パラメータと内部値

| パラメータ | 値 | 意味 |
| --- | --- | --- |
| μ₀ | 25.0 | 初期実力平均 |
| σ₀ | 25/3 ≒ 8.333 | 初期不確実性 |
| β | 25/6 ≒ 4.167 | 1技能クラス幅 |
| τ | 25/300 ≒ 0.0833 | 実力の時間変動(加算ノイズ) |

```js
// 更新例(core/rating.js)
rateTeams([[pA1..pA5], [pB1..pB5]], [0, 1]); // 勝敗はrank配列。引き分けは [0, 0]
```

- 個々のプレイヤーは所属チームと対戦相手から個別にμ/σ更新される
- マッチ品質: `matchQuality(teams)` = チーム別予想勝率の min/max(1.0=互角)
  - TrueSkillのquality相当。詳細は docs/team-builder.md §6

## 4. 表示: UniteX Rate と Confidence

旧設計の「表示 = μ−3σ」には問題があった:
新規プレイヤー(μ=30, σ=8)で μ−3σ=6 となり「実力6」と誤解される。

さらに μ−3σ を表示に使うと、敗北によるμ低下をσ縮小(+3Δσ)が相殺し、
「負けたのに表示が下がらない/上がる」現象が起こり得る。
そこで表示はμのみ・不確実性はConfidenceのみに分離する:

```
UniteX Rate   = round(1000 + (μ − 25) × 60)
Confidence    = High | Medium | Low
```

| プレイヤー状態 | μ / σ | UniteX Rate | Confidence |
| --- | --- | --- | --- |
| 新規 | 25 / 8.33 | **1000** | Low |
| 慣れてきた | 28 / 7.0 | 1180 | Low |
| 確定した強者 | 35 / 2.5 | **1600** | High |

- 「推定実力」を見せるのが UniteX Rate、「どれだけ信頼できるか」を見せるのが Confidence
- 表示はμに単調なため、勝者は必ず上昇・敗者は必ず低下する
- 移行の連続性: σは常にSIGMA0=25/3から始まり 3σ₀=25=MU0 のため、
  **未対戦プレイヤー(games=0)は新旧式で表示値が完全一致する**。
  対戦済みプレイヤーのみ、σの影響が外れてμ基準の値へ変わる
- 保守的レート(μ−3σの生値)は `conservativeValue()` として残し、較正分析など
  診断用途に使う。チーム分け・勝率予測は従来どおり μ/σ を使う

### Confidence 判定基準(core/rating.js)

| Confidence | 条件 |
| --- | --- |
| High | games ≥ 15 かつ σ ≤ 4.0 |
| Medium | games ≥ 5 かつ σ ≤ 6.0 |
| Low | 上記以外 |

## 5. 初期レート算定(External Statsとの関係)

初参加時はUniteX独自試合履歴がないため、OCRで取得した外部スタッツを初期μ決定の加速に使う。
ただし **UNITEランク = 実力ではない** ため、σは常に既定値とする(自己申告で不確実性を下げない。§5.7)。

計算はランク仕様 `core/rank-model.js` と式本体 `core/initial-rating.js` に隔離されており、
定数はすべて `INITIAL_RATING_CONFIG`(core/initial-rating.js)に集約されている(コードに魔法数字は無い)。
式だけ後から差し替え可能。

### 5.1 ランク・クラス・MP仕様(v2)

- Beginner / Great / Expert / Veteran / Ultra の各ティアには Class 5(最下位)< 4 < 3 < 2 < 1(最上位)が存在する
- Master は MP 0〜999、Legend は MP 1000以上で測る(Master/Legendにクラスは存在しない)
- Legend画面に表示される「33x Master」のような NNx 表記は、現在ランクでもポイント(MP)でもないカウント行である。
  OCRではtier誤検出(tier=Masterと誤認)防止のため読み捨てる(app/public/js/ocr/rank-zone.js)

### 5.2 ランクスコア rankScore

ランク帯を連続スコアへ変換する(`core/rank-model.js` の `rankScore()`):

| ランク帯 | 式 | 範囲 |
| --- | --- | --- |
| Beginner〜Ultra | `tierIndex × 5 + classProgress` | BeginnerC5=0 … UltraC1=24 |
| Master | `25 + MP / 1000 × 5` | MP0→25 … MP999→29.995 |
| Legend | `30 + 2·log2(1 + (MP − 1000)/500)` | MP1000→30、以後も厳密単調増加 |

- tierIndex は Beginner=0 … Ultra=4
- classProgress は Class5→0, Class4→1, Class3→2, Class2→3, Class1→4。**クラス未指定時は 2(昇格の途中)を仮定**
- **Legendを対数圧縮する根拠**: LegendのMPには上限がなく、線形変換すると高MPプレイヤーの初期μが暴れる。
  対数では「MPが約2倍になるごとにスコア+2」へ逓減し(MP1000→スコア30、MP3004→34.65)、
  極端なMP差が初期μへ過剰反映されるのを防ぐ。人工的な上限は設けない

現在ランクと全期間最高ランクがある場合は、次の実効スコアを使う。最高ランクが未登録なら現在ランクへfallbackする。

```js
effectiveRankScore = 0.60 * currentRankScore + 0.40 * peakRankScore
```

全期間最高は現在以上でなければならない。通常のOCR/importでは過去に保存済みの最高値を保持し、管理画面での訂正だけ低い値への修正を許す（ただし現在以上）。現在ランクが不明なら、最高ランクだけで補わず従来どおりMU0を使う。

### 5.3 スコア → 基礎μ

```js
rankMu(score) = 17 + 0.55 * score // BASE_MU + MU_PER_RANK_SCORE * score (INITIAL_RATING_CONFIG)
```

1ステップ(同ティア内のクラス1つ分、またはティア境界1つ分)につき基礎μ+0.55。

**ランク不明時の中立prior**: rankScore priorは**ランク情報があるときのみ**使用する。
rankがnull / 未認識の場合はスコアを仮定せず、中立priorとしてエンジン既定の
`RATING_CONFIG.MU0 = 25`を基礎μとする(σは従来どおりSIGMA0)。

- winRateだけが判っている場合も基礎はMU0とし、§5.4の補正(試合数収縮済み・最大±2.5)を
  MU0基準で小さく上乗せするにとどまる
- **μ=25のladder上の位置(正直な注記)**: 25は本式のladderでは
  ExpertC1(スコア14 → 基礎μ24.70)とVeteranC5(スコア15 → 基礎μ25.25)の**間**に位置する。
  つまり中立priorは「母集団の中央」ではなくやや上位寄りであり、情報がないプレイヤーを
  そこに置くことの限界は認識したうえでの仕様選択である

### 5.4 勝率補正(Bayesian shrink)

申告勝率と試合数だけは初期μへの補正に使う。少試合の極端な勝率は過大評価されやすいため、
ベイズ収縮(Bayesian shrinkage)で50%側へ寄せてから採用する:

```js
reliability   = battles / (battles + 34000/23)     // 2000戦で57.5%
shrunkWinRate = 50 + (winRate - 50) * reliability  // 勝率null / 試合数null → 50%
winAdjustment = clamp((shrunkWinRate - 50) * 0.10, -2.5, +2.5)
initialMu     = rankMu(effectiveRankScore) + winAdjustment // σは常にSIGMA0
```

- 例: 2000戦でreliability=57.5%。少試合の勝率はより強く50%へ収縮する
- **順序逆転について(正直な限界・較正待ち)**: 補正幅±2.5はステップ差0.55より大きく、片方が+2.5・もう片方が−2.5という
  極端ケースでは隣接ランク間や同ティア内のクラス差(最大4ステップ=2.2)の順序は逆転し得る。
  一方、基礎μ差が5を超える組は
  どちらに極端な補正が付いても順序が保たれる。勝率補正は「同ランク帯付近での微調整」であり、
  ランク差を作り直す用途ではない
- **今回は ±2.5 を変更しない**: 実データなしに ±1.0/±1.5 へ恣意的に緩めることはしない。
  `tests/initial-rating-v2.test.js` の較正スイープ (§5.4のsimulationテスト)が
  rank差・試合数・勝率を広く振った分布を記録しているので、実績データが集まった段階で
  そこでcalibrationする

### 5.5 数値テーブル(実測)

rankScore → rankMu の実測値(σはいずれもSIGMA0≒8.333):

| 条件 | rankScore | 初期μ |
| --- | --- | --- |
| Beginner C5 | 0 | 17.000 |
| Beginner C1 | 4 | 19.200 |
| Ultra C5 | 20 | 28.000 |
| Ultra C1 | 24 | 30.200 |
| Master MP0 | 25.000 | 30.750 |
| Master MP527 | 27.635 | 32.199 |
| Master MP999 | 29.995 | 33.497 |
| Legend MP1000 | 30.000 | 33.500 |
| Legend MP3004 | 34.648 | 36.057 |
| ランク不明(中立prior) | - (prior不使用) | 25.000 (=MU0) |

### 5.6 MVP% / KO / Score / Streak を初期μに使わない理由

これらは保存のみ(models.js `ExternalStatsEntry`)で、初期μには反映しない。
MVP率・KO・スコア・連勝は役割(Attacker/Defender等)・パーティ構成・プレースタイルに強く依存し、
個人実力の共通指標としてノイズが大きいため。

### 5.7 σ方針

- 外部スタッツ(自己申告データ)では SIGMA0 を下げない。battles が多くても「確定」扱いにしない
- 不確実性(σ)の収束はUniteX内部試合の更新でのみ行う(§6)

### 5.8 External StatsとUniteX Ratingの分離・初期化タイミング

- External Stats(external_stats テーブル)はUNITE側の観測履歴、UniteX Rating(player_ratings)は内部レートとして別々に保存する
- `player_ratings.games=0`の間は、最新プロフィールの登録・管理画面訂正で初期μを再計算する。σは下げない。
  再計算はprofile-seed行だけが対象で、明示のmanual-adjustmentは上書きしない。
  Web/Bot起動時にも既存の0戦レートを最新プロフィール式へ揃える。
  1試合以上記録済みなら外部プロフィールでμ/σを変更しない

### 5.9 Rating行の役割 (source語彙)

- `profile-seed`: プレイヤー作成時の初期Rating基準値。1人1件・不変で、全replayの起点
  (`idx_player_ratings_seed` でDB保証)。`ensureRating()` だけが作成する
- `manual-adjustment`: 明示の管理者補正 (`saveRating()`)。replayではcreated_at順の
  イベントとして再適用される (同時刻は試合より前扱い) ため、後付けの過去試合で
  巻き戻って失われることはない。gamesは絶対値として扱う
- `match`: 時系列replayの生成物。replayのたびに再生成される
- 旧 `profile` 値は移行007で上記へ振り分けた (最古=seed、残り=adjustment)

### 5.9 旧式からの変更(廃止履歴)

旧v1式(ティア固定 TIER_BASE_MU: Beginner16…Ultra25、Master RP1200→26〜RP2000→30の線形補間、
Legend一律32、勝率・試合数は不使用)は廃止し、2026-08-25付でv2(連続rankScore方式+勝率shrink補正)へ全面刷新した。
Master/LegendがRP依存の線形補間からMP直結の式になり、クラス未指定の中間仮定が導入された点が主な違い。
同日、「ランク不明時はスコア中間値12(基礎μ=23.6)を仮定する」ポリシーも廃止。
ランク情報があるときのみrankScore priorを使用し、不明時は中立prior MU0(=25)を直接使う(§5.3)。

## 6. 試合後の更新方法

1. Discord Bot が勝敗報告を受け付ける(将来実装)
2. core レートエンジンが TrueSkill系更新を実行
3. 各プレイヤーの μ, σ を保存(履歴も保持: player_ratings テーブル is_current フラグ)
4. 表示レート(UniteX Rate)を再計算して通知

更新は登録順ではなく試合日時順である。保存済みの初期Rating seedを起点に、
全rated試合を `(observed_at ASC, id ASC)` で決定論的にreplayする
(core/match-service.js `rebuildMatchRatingsInTransaction`)。
過去試合の後付けはその地点以降を再計算し、同一トランザクションで原子的に置き換える。
試合一覧も `observed_at` 順に表示する(登録日時は別物)。

### 非アクティブ膨張(将来実装)

`σ' = sqrt(σ² + (k × 日数))`(k ≒ 0.05)。最終試合から60日経過で適用し、古い実績への過信を防ぐ。

## 7. シーズン

- DBは seasons テーブルと external_stats / player_ratings の season_id を持つ
- **UniteX MMRは公式シーズンを跨いで継続するグローバルRating** とする。
  `player_ratings.season_id` はRatingを分割するキーではなく、その行が生成された
  時点でactiveだったseasonのprovenanceとして保持するだけである
- 現行Ratingはプレイヤーにつき全season通算で1件
  (`idx_player_ratings_current ON player_ratings (player_id) WHERE is_current = 1`)。
  シーズン切替でリセット・複製はしない。新規Rating行は切替後のseasonを
  provenanceとして積み、gamesは通算で増える
- active seasonは常に1件 (`idx_seasons_single_active`)。切替は
  `setActiveSeason()` (core/external-stats.js) で原子的に行う
- 試合Ratingの時系列リプレイ (core/match-service.js `rebuildMatchRatings`) は
  全rated試合を `(observed_at ASC, id ASC)` で再生するため、シーズンを跨いだ
  過去試合の後付けでも最終Ratingは時系列登録時と一致する

## 7.5 現行レート行の一意性(DB制約)

`player_ratings` にはマイグレーション 006(`data/migrations/006_global_rating.sql`)により、
部分UNIQUEインデックス `idx_player_ratings_current (player_id) WHERE is_current = 1` が張られている。

- プレイヤーごとに `is_current = 1`(現行レート)の行は全season通算で最大1行
  (002時代の `(player_id, season_id)` 単位から006でグローバル化。既存の重複は
  移行時に最新行へ一本化される)
- 試合由来のRating更新は「既存の現行行をアーカイブ(is_current = 0)→ 新しい現行行をINSERT」を
  同一トランザクション内の時系列リプレイとして実行する。DB側制約は、アプリのバグや手動SQLによる直接書き込みがあっても
  「現行行は1行」という不変条件が破られないことを保証する

## 8. 番狂わせと任意人数戦

- 実力差が大きい対戦での番狂わせは大きくμが動く(期待勝率が低いほど更新量大)
- `rateTeams` は2チームに限らず 3チーム以上の多人数戦(Free-for-all形式のrank指定)にも対応
- チーム内人数は任意(5vs5 / 6vs6 / 5vs5vs5 など)

## 9. 実装メモ

- ライブラリ: `openskill` v5(npm)。ESM/CJS両対応
- core/rating.js が唯一の import 元。bot/app は直接触らない
- 永続化: SQLite(node:sqlite 組み込みドライバ、Node ≥22.13)。Web/Bot が同一DBファイルを共有。
  現行レート行の一意性は部分UNIQUEインデックス `idx_player_ratings_current` で保証(§7.5)
