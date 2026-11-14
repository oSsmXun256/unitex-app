# UniteX Web スクリーンショットOCR (Phase OCR-0〜3)

UniteX Web入力ページにブラウザ内OCRを統合した機能の設計・実装メモ。

UniteAPIのプロフィールページスクリーンショットをWebページへドラッグ&ドロップすると、
ブラウザ内でOCR → 構造化 → プレビュー → 人間が確認・修正 → 登録まで完結する。
画像そのものはサーバーへ送信されない。

## 実行環境

| コンポーネント | 採用技術 | サイズ | ライセンス |
| --- | --- | --- | --- |
| 推論ランタイム | onnxruntime-web v1.27.0 (WebGPU EP + WASM fallback) | 約62MB(ローカル配置。モデル・辞書含め計約82MB) | MIT |
| テキスト検出 | PP-OCRv5 mobile det (ONNX) | 4.60MB | Apache-2.0 |
| テキスト認識 | PP-OCRv5 mobile rec (ONNX, 日中英対応辞書18,383字) | 15.86MB | Apache-2.0 |

- モデル出典: RapidOCR配布のPP-OCRv5 mobile (PaddlePaddle公式ONNX、SHA256検証済み)
- 辞書: `ppocrv5_dict.txt` (ひらがな84字・カタカナ89字を含む。日本語名に対応)
- モデル/ランタイムはリポジトリにコミットせず `npm run ocr:setup` で取得する
  (`app/public/ocr/models/` と `app/public/ocr/ort/` がgitignore対象)。取得スクリプトはRapidOCR公式マニフェストの
  SHA256で整合性を検証する。

## GPU利用

- `navigator.gpu.requestAdapter()` でアダプタを検出し、`adapter.info`
  (vendor/architecture) をUIへ表示する(例: `GPU: WebGPU / nvidia ampere`)
- セッション生成は `executionProviders: ['webgpu']` で試行し、失敗したら
  `['wasm']` へフォールバックする。backendは**モデルごと(det/rec)に記録**し、
  実際に使われたbackendを表示する:
  - 両方webgpu: `GPU: WebGPU / <adapter情報>`
  - 両方wasm: `CPU fallback (WebGPU unavailable / WASM)`
  - 混在: `Mixed: det=WebGPU / rec=WASM`
- debug JSONの `meta.backends` に実backend(det/rec)を記録する
- WebGPU不可の環境: `CPU fallback (WebGPU unavailable / WASM)` と表示
- ort.env.wasm.numThreads = 1 (COOP/COEPヘッダ不要でローカル管理UIでも動作)

## モデル出力仕様とconfidence

- `ch_PP-OCRv5_rec_mobile.onnx` の出力は shape (1, T, 18385) の
  **softmax済みクラス確率**である(PaddleOCR `CTCHead` がeval modeでsoftmaxを適用し、
  paddle2onnxがSoftmax opを保持。RapidOCR/PaddleOCRの `CTCLabelDecode` も
  追加softmaxなしに出力値をそのまま信頼度として使用する)
- 実装(`ctc-decode.js`)はこの仕様を前提としつつ、他ソースのONNX差し替えに備え
  `detectOutputType()` で複数フレームの値域(0..1)とクラス方向の和(≈1)を検証し、
  満たさない場合は生ロジットとしてsoftmaxしてから扱う(単一フレームのmax判定は行わない)
- **whitelistは選択(argmax)にのみ使い、confidenceはモデル本来の全クラス分布に
  対する選択文字の確率とする。** 例: O=0.90 / 0=0.10 の出力で数字whitelistが
  0を選んでも、confidenceは≈0.10でありマスク後の分布で≈1.0にはならない。
  これにより「whitelistで救われた低信頼読み」が高信頼と誤表示されない
- 非有限値(NaN/Inf)は選択・確率計算の対象外とする

## パイプライン

```text
Full Screenshot (File/Blob, サーバー送信なし)
  → Screen Detector    アンカー5箇所("WIN%","BATTLES","STREAKS","SEASON POKEMON",
                        Seasonセレクタ)をOCRし類似度スコアリング。
                        score < 0.5 なら「対応しているプロフィール画面を検出できません」
  → Region Detector    相対ROI定義(app/public/js/ocr/regions.js)を画像サイズへ
                        線形スケーリング。固定pixelに依存しない
  → Field-specific OCR 重要フィールド(playerName/UID/サマリー数値)はマルチ候補
                        アンサンブル(ensemble.js)。それ以外はcrop → rec直接(line mode)。
                        数字フィールドはCTC decode時にwhitelist
                        "0123456789.,/%kKmM:/ "へマスキング(0↔O, 5↔S等を構造的に防止)。
                        低信頼(<0.6)ならdet(DBNet)でテキスト行を検出して再試行。
                        レベルバッジなど行タイプで縦位置が変わるものは
                        2候補ボックスを読んで高confidenceを採用
  → Rank Zone          profile-rank-zoneをdet複数行読み取りしparseRankZone。
                        MP行は数字+カンマwhitelistで再読み取りして比較(rank-zone.js)
  → History Rows       Match Historyゾーンへdetを1回実行して行を動的復元
                        (history-rows.js)。復元できない場合のみ固定Yへフォールバック
  → Parser/Normalizer  entry schema v2(snake_case18キー・未読null)へ変換(normalizer.js)
  → Validation         ブラウザ側: クロスバリデーション(Wins+Losses≈Battles、
                        Win%≈Wins/Battles、ランク整合性)でconfidence加減算。
                        サーバー側: core/validation.js が再検証(二重管理しない)
  → Preview            既存 /api/import/preview + renderPreview(entries共通経路)
  → Human confirmation → /api/players/register (registerPlayers)
```

OCR完了直後の自動登録は行わない。必ず既存プレビュー経由で人間が確認する。

## ランクゾーン処理(Master/Legend対応)

プロフィール右側のランク表示は画面ティアで行構成が変わるため、単一行ROIではなく
`profile-rank-zone`(rel座標・multiLine。基準解像度では x1288 y468 幅230 高118)を
det複数行で読む。

- 想定される行構成:
  - Ultra: `Ultra: Class 5` の1行
  - Master: `Master` + `527 MP`
  - Legend: `Legend` + `3,004 MP`(さらに下に `33x Master` 等のカウント行があるが、
    ゾーン下端はMP行まで。カウント行は読めても無くても良い)
- 処理フロー(pipeline.js `readRankZone`):
  1. det複数行読み取り(`readMultiLineRegion`) → `parseRankZone`(det box↔text対応は
     linesに保持したまま使う)
  2. MP数値再読み取りは**MPトークンの検出成功に非依存**(Master/Legendでは常時試行)。
     MPトークン誤読(`527 MF` / `527 M?` / `527` 等)でもtier確定時に再読み取りが効く。
     候補ボックスはdet結果から `selectMpCandidateBoxes`(rank-zone.js、pure関数)が選定:
     **MPトークン無しの純カウント行**(`33x Master` 等)のみ排除(combined count+MP行
     `33x Master 3,004 MP` はMPトークンを持つため再読み取り候補に含める)/
     数字を含まないボックス排除 /
     center-yがtier行スパン内のボックス排除 / ゾーン下端12%(カウント行混入帯)は
     ハード排除せず減点 / y距離(tier行中心との近さ)順で最大3箱。
     各候補を数字+カンマ専用whitelist(`MP_WHITELIST = '0123456789,'`)で
     standard/tight/wide/contrastの4通りに再読み取り(`readMpLine`)。
     受容はNFKC+空白除去後に `/^[0-9][0-9,]*$/` を満たすテキストのみ
     (先頭数字必須。`MP527` / `,527` 等は捏造防止のため拒否)
  3. 採用は `selectMpPoint`: score = confidence + ティア範囲バイアス
     (Master=0..999 / Legend=1000以上 で+0.05) − 候補順ペナルティ。
     範囲バイアスは**候補選択(選択バイアス)専用で値の捏造はしない**
     (数字候補が1つも無ければ常に `rankPointsFinal=null` + `mp-not-read` 警告)。
     受容された再読み取り結果はconfidenceに関係なくゾーンテキスト解析より優先され、
     再読み取り候補が全て棄却されても、ゾーン本文テキストからMPトークン付きで
     直接パースした値が最終フォールバックとして採用され得る
     (`rankPointsFinal=null`が保証されるのは数字候補ゼロ時のみ)。
     採用sourceは `rankPointsSource`、全候補は `rankPointsCandidates` に記録
  4. 旧単一行 `profile-rank` へのフォールバックは2条件で発火し、reason付きで添付する
     (`legacyFallbackReason`): `no-lines`(ゾーンdetが1行も取れない) /
     `no-tier`(ゾーン行は存在するがtierを検出できなかった場合。tier語行の読みこぼし等。
     legacy単行読みでtier/class/pointsを補完し、マージはnormalizer側で行う)
- `parseRankZone` のルール:
  - tier: カウント行を除外した後、tier別名(TIER_ALIASES)を含む最初の行
  - class: tier行/sub行の `class N` (N=1..5)
  - points: **「数字+MPトークン」を必須**。裸の数字は決してポイント値にしない
  - カウント行(`33x Master` 等)はtier語を含むためtier検出前に必ず除外する。
    カウント行しかtier語を含まない場合は tier=null + 警告 `rank-line-ambiguous`
    (Legend画面で `33x Master` をtier=Masterと誤判定するガード)
  - **combined count+MP行対応**(`33x Master 3,004 MP`): tierにはならず(カウント行
    除外と同様)、points抽出のみに供給される(MPトークン要求により裸の `33x` や
    `33x Master 2` がポイント化することはない)。MP再読み取り候補にも含まれる
  - その他の警告: `mp-not-read`(tierあり・classもpointsも無し)、
    `count-line-ignored:<行>`。警告は正規化時にcrossValidationの `rank-zone`
    チェックとしてUIへ出る
- 注意: 実装済みだが **Master/Legendの実スクリーンショットでは未検証**
  (fixture sample02/sample03のpng配置待ち。「テスト」節参照)

## マルチ候補アンサンブル(重要フィールド)

重要フィールドは同一ROIの複数crop/前処理バリアントを読んで最良候補を選ぶ
(ensemble.js、pure関数)。

- 適用対象(pipeline.js `ENSEMBLE_FIELDS`): `profile-name`, `profile-uid`,
  `summary-win-rate`, `summary-mvp-rate`, `summary-battles`, `summary-wins`,
  `summary-losses`, `summary-mvps`, `summary-knockouts`, `summary-score`。
  ランクゾーンとMP行はそれぞれ専用経路を持つ
- 候補(source名): `standard`(既定pad) / `tight`(狭pad) / `wide`(pad比x2) /
  `contrast`(standard box + コントラスト強調前処理) / `det`(det-assisted最良sub-box)。
  各候補は共有作業canvasを即時消費してから次へ進む
- 採用(`selectBestCandidate`): final score = confidence + semanticBonus(mode)。
  semanticBonusはモード別のセマンティック妥当性ボーナス(最大+0.10):
  numeric=整数/小数として妥当(+0.08)、id=`#XXXXXXX`形式(+0.05)、
  text/name=2文字以上(+0.03)、rank/mp=各パターン一致(+0.10)。
  同点時はより長いテキスト → source優先度(det > standard > tight > wide > contrast)
- コスト: 重要フィールドあたりrec呼び出しが1回→4〜5回に増えるため、パイプライン全体の
  時間は**約+40%伸びる目安**。速度より精度優先の設計(critical fieldsの誤読低減を優先)
- confidenceセマンティクスは不変: 候補のconfidenceは常に「モデル本来の全クラス分布に
  対する選択文字の確率」であり、アンサンブル選択やwhitelistで水増しされない
  (honest confidence)。採用sourceは method `ensemble:<source>` としてdebug出力へ記録

## Match History動的行検出

固定Y(`HISTORY_ROW_YS`)はSurrendered等のバッジ有無で行位置がずれる問題があったため、
現在はdet clusterによる動的行検出が既定(history-rows.js、pure関数)。

1. ゾーン全体 `HISTORY_ZONE_REL`(基準解像度で (806,862)-(1460,1436))へdetを1回実行
2. `clusterIntoRows`: detボックスをy-center距離(minGapPx=14px)でクラスタリングして
   行を復元(総横幅40px未満のノイズクラスタは除去)
3. `rowQuality`(0..1)= 平均detスコア × 左端カラム風ボックスの有無
   (ゾーン幅の先頭30%以内。無い場合はx0.6) × 幅因子(extent/ゾーン幅50%基準で上限1)。
   `MIN_ROW_QUALITY = 0.35` 未満の行は破棄する
4. 品質上位から最大5行(`MAX_HISTORY_ROWS`)を選び、top昇順へ並べ替え
5. `deriveRowRoi`: 参照カラムレイアウト(HISTORY_COLUMNS)を行高スケール
   (rowHeight/REF_ROW_HEIGHT=121px基準、0.5〜2倍にクランプ)で当てはめ、
   time..healingPctのセルROIを生成して通常経路でOCRする

方針として **壊れた5行より、3行でも高信頼に読めた方が良い**(品質フィルタで落ちた行は
行数を減らして諦める)。

- 固定Yフォールバック条件:
  1. 動的検出行数 < `MIN_DYNAMIC_HISTORY_ROWS`(2行)
  2. 読み取り後の投稿検証(postcheck): 各行のtime列が相対時刻パターン
     (例: `about 7 hours ago`)に半数以上一致しない場合は動的結果を破棄して
     固定Yで再読み込みする。断片スラブがplausibilityを自己整合的に通過した
     場合の誤ROI抑止(実画像 sample01 で発覚・修正済み)
- plausibility基準: 行高は**絶対参照ピッチ**(REF_ROW_HEIGHT=121px × ゾーン高さ比)の
  0.55〜1.7倍。検出行の中央値を使うと全行が均一に断片化した場合に破片同士が
  整合して通過するため、絶対基準としている
- debug/meta記録: `meta.historyMethod`(`'dynamic'` | `'fixed-fallback'`)、
  `meta.historyFallbackReason`(`'insufficient-rows'` | `'postcheck'`)、
  `meta.historyCandidateRows` / `meta.historyPlausibleRows`(監査用)、
  `meta.historyRowCount`、`meta.historyDetMs`。各行にはセルconfidence平均の
  `rowConfidence` を付け、UIの「行信頼」列に表示する
- **スナップショット保存gate**: `rowConfidence >= 0.5` の行のみsnapshot保存対象
  (`filterSnapshotMatchHistory`(normalizer.js)をocr-page.jsがpreview/registerへ渡す
  matchHistory metaへ適用)。表示・UIは全行のまま維持し、低信頼除外がある場合は
  「低信頼N行は保存対象外」hintを表示する。fixed-fallback経路の行にもrowConfidenceを
  付与済みのため、固定経路の行がゲートで全件除外されることはない
- naming: 行内の数値2列は `topValue` / `bottomValue`。**画面上の縦配置
  (上段=topValue / 下段=bottomValue)のみを意味する位置的な中性名であり、
  勝敗・自チーム/敵チームの解釈を一切含まない**。旧名 `rating` /
  `opponentRating` は意味未確定の値に勝敗的な含意を持たせていたため改名した。
  画面仕様が確定するまで勝敗由来の解釈を入れない(region keyは
  `history-N-topValue` / `history-N-bottomValue`)

## 正規化スキーマ (entry v2)

normalizeOcrResult(normalizer.js)は既存Player Import schema互換のentry v2を返す。
**全18キーをsnake_caseで常に含み**、読み取れなかったフィールドはnullを入れる
(サーバーvalidationはnullを欠落扱い。UIの編集バインドが安定する)。

```text
key                型            内容
name               string|null   プレイヤー名
uid                string|null   UID (#TEST001 形式)
rank               string|null   tier正規名(Beginner..Master..Legend)
rank_class         int|null      クラス1..5(Ultra以下にのみ存在)
rank_points        int|null      Master/LegendのMP
win_rate           number|null   %
battles            int|null
wins               int|null
losses             int|null
mvp_rate           number|null   %
mvps               int|null
knockouts          int|null
score              int|null
streak_current     int|null      Streak Current
streak_loss        int|null      Streak Loss
streak_best        int|null      Streak Best
guild              string|null
favorite_pokemon   string|null
```

全期間最高の `peak_rank` / `peak_rank_class` / `peak_rank_points` は手入力・JSON・CSV・管理画面で入力する。
現行OCRはこれらを読み取らないためOCR entryには追加せず、サーバーが直前の既知peak（または現在rank）を保持する。

- **数値raw passthrough**: サマリー数値(win_rate等)は正規化段階でのclamp/roundを行わず、
  パース結果の生値をそのままentryへ出す。範囲チェック・補正の最終権限は
  core/validation.js(validateEntry)にあり、例えば mvpRate 427 は 427 のままサーバーの
  0〜100範囲エラーになり、25.3のような小数は 25.3 のまま丸め警告対象になる。
  client側矯正によるvalidation bypass防止(OCR誤読を握り潰さない)が目的
- **UID正規化**: クライアント(parseUid)は `ID: #test001` 等の表示から `#`＋英数字5〜12桁の
  部分を抽出し大文字canonical化する。サーバー(core/validation.js validateUid)は空白除去・
  大文字化・先頭 `#` 補完の上 `/^#[A-Z0-9]{5,12}$/`(UID_PATTERN)で再検証し、
  不正値はserver error(players.uid UNIQUE dedupeはこのcanonical形式に依存)
- `fields` マップ(UI表示・編集・confidence色分けのソース)はスカラー単位で追跡する。
  旧実装のようにオブジェクト値(streaks等)を追跡せず、`streakCurrent` / `streakLoss` /
  `streakBest`、`rank` / `rankClass` / `rankPoints` は個別エントリとして持つ
  ([object Object]表示事故の根因対策)
- crossValidationのid一覧: `wins+losses≈battles` / `winRate≈wins/battles` /
  `mvpRate range` / `rank-consistency`(クラス表記はUltra以下かつ1..5、ポイント表記は
  Master/Legendのみ、という整合性) / `rank-zone`(parseRankZoneの警告転載)。
  後者の2つは本branchで追加。`rank-consistency` と `rank-zone` は
  SEMANTIC_CONFLICT_IDSに入っており、失敗時はUI上conflict(赤)扱いになる
- 必須フィールド(サーバー側でblocking validationエラーに昇格。core/validation.js
  `validateEntry`): Beginner..Ultraではクラス指定(rank_class)、Master・Legendでは
  MP指定(rating/rank_points)が欠落していると登録がブロックされる
  (OCR読み損ねの欠落値が初期Rating算出のfallbackへ流れ込むのを防止)。
  ブラウザ側 `crossValidateRank` も対応する欠落を要確認(ok:false)としてflagする
  (クラス欠落 / MP欠落。UI上はconflict扱い)。

## ファイル構成

```text
app/public/js/ocr/
├ engine.js           ORTロード、backend検出、det/recセッション、推論
├ model-loader.js     モデル+辞書のCache Storageキャッシュ付き取得
├ regions.js          相対ROI定義(基準解像度1905x1976)。rank zone ROI(multiLine)定義。
│                     HISTORY_ROW_YSは動的行検出失敗時のフォールバック用に保持
├ screen-detector.js  アンカー照合による画面タイプ判定
├ preprocess.js       crop/リサイズ/正規化(det: ImageNet係数, rec: (x/255-0.5)/0.5, BGR)
├ det-postprocess.js  DBNet確率マップ→矩形(thresh0.3/boxThresh0.6/unclip1.5)
├ ctc-decode.js       greedy CTCデコード+whitelistマスキング+代替候補
├ numeric.js          数値/KDA/Rank/UIDテキストのパース(tier別名テーブル含む)
├ rank-zone.js        ランクゾーンの純粋パース(parseRankZone)+MP行再読み取り(readMpLine)
├ ensemble.js         マルチ候補アンサンブルの候補選択(selectBestCandidate)
├ history-rows.js     Match History動的行検出(clusterIntoRows/rowQuality/deriveRowRoi)
├ normalizer.js       OCR結果→entry schema v2
├ confidence.js       confidence集計+クロスバリデーション
├ pokemon-list.js     正規ポケモン名リスト(unite-db.com由来の名前データのみ)
├ text-utils.js       levenshtein類似度
├ pipeline.js         全体制御
├ debug-overlay.js    ROIオーバーレイ描画+debug JSONエクスポート
└ ocr-page.js         UI制御
```

既存の `import-page.js` には `window.UniteXImportPage.loadEntries(entries)` を
追加した(OCRタブから既存プレビューへエントリを渡す橋渡し)。

## UI

Player Importページの入力方式タブは `[手入力] [スクリーンショット OCR]` の2つ
(旧JSON/CSVタブは削除済み)。

OCR画面:

- ドラッグ&ドロップ / ファイル選択 / Ctrl+V 貼り付け
- OCR Engine状態表示(backend + GPU名)
- 進捗表示(画面検出 → プロフィール → サマリー → シーズンポケモン → 対戦履歴 → 検証)
- Rank表示ブロック(tier主行 + Class/MP行。例):
  - `Rank / Ultra / Class 5`
  - `Rank / Master / 527 MP`
  - `Rank / Legend / 3,004 MP`(MP値は3桁区切りで整形)
- Streaksは Current / Loss / Best のスカラー3列として個別表示+各confidence
  (オブジェクト値をそのまま表示しない `scalarDisplay()` ガード付き。
  「Streaks [object Object]」回帰の防止)
- 結果はconfidence色分け(high=通常 / medium=黄 / low=赤+確認推奨)
- 項目クリックで元画像上のROIをハイライト(誤認識の人間による素早い確認)
- インライン編集可能(name / uid / win_rate / battles / rank_class[セレクト] /
  rank_points)
- 要確認chip(`#ocr-review-flag`): 次のいずれかで赤表示する
  - クロスバリデーション失敗(「整合性エラーN件」。該当項目は⚠マーク+赤行。
    `rank-consistency` / `rank-zone` 等のsemantic conflictはconflict扱い)
  - critical fields(playerName/uid/rank/rankPoints/winRate/battles/wins/losses)の
    低信頼(<0.75)(「低信頼N件」)

  chipは送信を妨げない代わりに、**OCR結果の自動登録は一切行わない**
  (必ずプレビュー経由で人間が確認する)
- 「低信頼項目だけ確認」でlow/medium項目を列挙
- 「プレビューへ反映」で既存プレビューへ(`/api/import/preview` のentries共通経路。
  `window.UniteXImportPage.loadEntries(entries)` 経由でサーバー側validationが再実行される)
- Debug mode: 全ROI+raw結果+backend+推論時間を表示、JSONエクスポート(ローカル保存のみ)

## プライバシー

- スクリーンショットはブラウザ内でのみ処理され、サーバーへ送信されない
- 画像fingerprint: サーバー側には重複スナップショット検出用の `source_fingerprint`
  カラム(data/migrations/003_external_stats_v2.sql)があり、同一fingerprintの再登録では
  external_statsへの二重記録を抑止する(core/player-service.js `registerEntry`)
- ただし **client側のSHA-256計算と送信は未実装**(将来的項目。登録時に画像から
  SHA-256を計算しmeta.fingerprintとして渡す想定)。現状、OCRフローで画像由来の
  データがサーバーへ送信されることはない
- サーバーへ送るのはユーザーが確認した構造化データ(entry v2)のみ
- debug JSON/overlay screenshotはダウンロードのみで自動アップロードしない
- fixture画像(tests/ocr-fixtures/*.png)は個人情報を含むためgit管理外

## リソース管理

- パイプラインは例外経路を含めて `try/finally` で `bitmap.close()` +
  `releaseWorkCanvas()` を実行する(途中で失敗してもImageBitmap/作業canvasを保持しない)
- DebugOverlayは `setImage()` 時に前回のImageBitmapをcloseし、`dispose()` で
  全リソースを解放する
- engineの `runDet/runRec` は `session.run` が例外を投げても入力テンソルと
  全ての出力テンソルをdisposeする
- 連続OCR・例外経路・復旧の検証は `npm run test:ocr:browser` の
  cleanup checks(consecutive run / exception path / recovery run)が行う

## テスト

```bash
npm run ocr:setup          # モデル/ORT取得(初回のみ)
npm test                   # unit test(OCR正規化・ランクゾーン・アンサンブル・CTC confidence・engine解放を含む)
npm run test:ocr:browser   # Playwright統合テスト(fixture画像が必要)
```

- unit test(`npm test`)と browser OCR fixture test(`npm run test:ocr:browser`)は
  **別結果として報告する**。npm test passだけをOCR実推論の成功と扱わない
- Fixture運用は3フィクスチャ体制:
  - `sample01`: Ultra画面(png + expected.json。基準解像度1905x1976)
  - `sample02`: Master画面 / `sample03`: Legend画面(expected JSONのみ整備。
    pngは個人情報のためgit管理外で手動配置。手順はtests/ocr-fixtures/README.md参照)
  - browser spec(tests/ocr/browser-ocr.spec.mjs)は利用可能なfixtureをループし、
    pngやモデルが揃っていないfixtureはSKIPする(skip-not-fail。
    何も無い環境でも失敗にしない)
- `UNITEX_OCR_FORCE_CPU=1 npm run test:ocr:browser` でCPU fallbackを強制計測できる
- 計測項目は引き続き標準出力へ出す: model load / screen detect / profile /
  summary / season / history / pipeline total(+wall時間)
- 評価指標: Field Accuracy / Numeric Exact Match / Avg Char Accuracy /
  Critical failures(Player Name, Rank, Win Rate, Battles, Wins, Losses)
- browser testは精度に加え、連続OCRのImageBitmap解放・例外経路の解放・
  復旧・debug JSONへのbackend記録・プレビュー統合を検証する

## 既知の制約・限界

1. **Master/Legendのランクゾーン読み取りは実画像検証pending**: Ultra以下のclass表示に
   加え、Master/LegendのMP表示(`527 MP` / `3,004 MP`)の読み取りは実装済み
   (profile-rank-zone + parseRankZone + MP行再読み取り)。ただしMaster/Legendの
   実スクリーンショットでの評価は未実施(fixture sample02/sample03のpng配置待ち)
2. **動的行検出の限界**: Match Historyはdet cluster方式が既定だが、レイアウト差などで
   品質フィルタを通る行が2本未満になると固定Yへフォールバックする。その場合は
   fixtureのバッジパターン([有,有,有,無,無])前提の実測rowYの影響が残る
   (サマリー/プロフィール/ポケモン欄は影響なし)
3. **Match History / Season Pokémon はスナップショットとして登録対象**(旧「登録対象外」から変更):
   OCRページはentry v2に加えてpreview/registerへmeta(seasonPokemon/matchHistory)を添付し、
   登録時にexternal_stats v2へスナップショット保存される(seasonPokemon →
   external_pokemon_stats、matchHistory → match_history_json。api.jsはvalidation
   whitelist外のこれらの補助データをraw行からmeta経由でregisterEntryへ転送)。
   OCRのcanonical exact-name一致が1件ならserver側で既存playerへのupdateに固定され、
   同一fingerprintの再登録はregisterEntryのdedupeで二重記録抑止される
   (fingerprint自体はクライアントSHA-256未実装のため現在は送付されない。
   プライバシー節参照)。Match History行内のtopValue/bottomValueは
   画面上の縦位置のみを意味する中性名として保存する(勝敗・自敵の解釈は含まない)
4. **アイコン認識は照合ベースのみ**: Pokémon名はOCR結果と正規リスト(unite-db.com
   由来の名前のみ)のfuzzy照合で検証。画像テンプレート照合は未実装
5. **English UI基準のROI**: UniteAPIを日本語表示した場合、ラベル位置が変わる可能性
6. **画面レイアウト変更に弱い**: UniteAPI側のUI変更時はregions.jsの再計測が必要
