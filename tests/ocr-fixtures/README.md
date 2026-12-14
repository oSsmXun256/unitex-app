# UniteX · スクリーンショット OCR の評価データ

Web 管理画面の読み取り結果を期待値と比較するためのデータです。画像は個人情報を含むため Git の管理対象外です。

[UniteX のセットアップ](../../README.md#セットアップ)

## 構成

```
tests/ocr-fixtures/
├ README.md                      # このファイル
├ sample01.expected.json         # 期待値(コミットされる)
├ sample01.png                   # スクリーンショット(個人情報のためgit管理外・ローカル配置済み)
├ sample02.expected.json         # 期待値(コミットされる)
├ sample02.png                   # 未撮影(AWAITING: 配置待ち)
├ sample03.expected.json         # 期待値(コミットされる)
├ sample03.png                   # 未撮影(AWAITING: 配置待ち)
├ match-detail.png               # 試合結果 Detail fixture(ローカルのみ・gitignore対象)
├ match-detail.expected.json    # 試合結果 Detail 期待値
├ match-battle-data.png          # 試合結果 Battle Data fixture(ローカルのみ・gitignore対象)
├ match-battle-data.expected.json# 試合結果 Battle Data 期待値
├ uniteapi-match.png             # UniteAPI Match Details fixture(ローカルのみ・gitignore対象)
└ uniteapi-match.expected.json   # UniteAPI Match Details 期待値
```

## fixtureマトリクス

| fixture | ランク | プレイヤー | PNG | expected JSON |
| --- | --- | --- | --- | --- |
| sample01 | Ultra Class 5 | テストプレイヤー1 | ローカルに存在(gitignore済み) | コミット済み |
| sample02 | Master (527MP) | テストプレイヤー2 | **AWAITING(未撮影)** | コミット済み(構成のみ) |
| sample03 | Legend (3004MP) | テストプレイヤー3 | **AWAITING(未撮影)** | コミット済み(構成のみ) |

sample02 / sample03 は実スクリーンショットがまだ無いため、expected JSONは
`seasonPokemon: []` / `matchHistory: []`(空配列+notesに理由を記載)で先に用意してある。
specはexpected配列が非空の時のみそのセクションを比較するため、空配列は比較スキップとなる。

## fixture画像の配置(手動)

PNGはプレイヤー名等の個人情報を含むためリポジトリにコミットしない。
`.gitignore` で `tests/ocr-fixtures/*.png` を除外してある。

試合結果の2枚(`match-detail.png` / `match-battle-data.png`)も提供画像をローカルに置くbrowser fixtureで、リポジトリには含めない。画像が無い環境では試合browser specをSKIPする。

UniteAPI Match Detailsの1枚(`uniteapi-match.png`)も同様にローカルfixtureで、リポジトリには含めない。`uniteapi-match.expected.json`は画面に表示された紫/橙10行の期待値で、Pokémonアイコンは対象外。

UniteAPIプロフィールページ(Ranked / Season表示)のフルページスクリーンショットを、
対応する `sampleNN.expected.json` と同じNNで `sampleNN.png` という名前でこのディレクトリに配置する。

- `sample02.png`: Master(527MP)プレイヤーのプロフィール
- `sample03.png`: Legend(3004MP)プレイヤーのプロフィール('33x Master' 行が見える画面)

推奨取得条件(expected.json の `imageSize` と一致させると精度が出る):

- ブラウザ拡張等でフルページキャプチャ(基準: 1905x1976)
- UniteAPI プロフィールページの「Season」タブ表示
- 言語English(日本語UIでも動作するがROIはEnglishレイアウト基準)

`sample02.expected.json` / `sample03.expected.json` の `imageSize` は現在 null。
実画像を配置したら実測サイズに合わせて埋めること(notesに同じ旨を記載済み)。

## 複数fixtureの扱い

- `tests/ocr/browser-ocr.spec.mjs` は `FIXTURE_NAMES`(sample01〜sample03)を自動ループする。
- PNG または expected JSON の**どちらか一方でも欠けている**fixtureは `[SKIP] sampleNN (理由)` を出力して
  スキップする(失敗しない)。全fixtureが欠けている場合は全体がSKIP(終了コード0)。
- 新規fixtureの追加は:
  1. `sampleNN.png` を配置(git管理外)
  2. `sampleNN.expected.json` を作成(schemaは `sample01.expected.json` 参照)
  3. specの `FIXTURE_NAMES` に `sampleNN` を追加

## expected JSON固有の注記

### sample01

- `profile.rankPoints` キーが存在しない(Ultra Class表記のためMP無し)。
  specは「キー無し / null」の場合 rankPoints 比較をスキップする(missing → null扱い)。

### sample02 / sample03

- Master/LegendはClass表記が無いため `rankClass: null`(null許容比較: OCR側もnullならpass)。
- `profile.rankPoints` を新設(Master=527 / Legend=3004)。expectedが非nullの時のみ比較する。
- sample03: 画面内の過去シーズン実績行 `'33x Master'` は現在ランク**ではない**。
  OCRがこれを誤認して `rankText/rankTier = 'Master'` を返すことが回帰対象(誤認禁止)。

## 実行

```bash
npm run ocr:setup          # 初回のみ: モデル/ORT取得
npm run test:ocr:browser   # ブラウザOCR統合テスト(Chromium + WebGPU試行)
npm run test:match:ocr:browser # 試合結果2画面OCR + server preview/save+rating
npm run test:match:uniteapi:browser # UniteAPI Match Details 1画面OCR
```

fixture画像が無いペアはテストがSKIPする(失敗しない)。終了コードは
実際に実行されたfixtureの重要フィールド失敗のみで決まる(SKIPは影響しない)。

## 評価指標(fixtureごとに出力し、最後に全体サマリを出す)

- Field Accuracy: 全フィールドの一致率
- Numeric Exact Match: 数値フィールドの完全一致率
- Avg Char Accuracy: 文字列フィールドのlevenshtein類似度平均
- Critical failures: Player Name / Rank / Win Rate / Battles / Wins / Losses の失敗
  (これらはUniteXの中核データのため高精度を要求。実行したfixture内で1件でも失敗すると終了コード1)

プライバシー: テストの出力(overlay screenshot / result JSON)はOS一時ディレクトリに
fixture名付きファイル名(`ocr-last-result-sampleNN.json` 等)で書き込まれるのみで、
サーバーへ送信されない。
