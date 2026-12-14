# UniteX

Pokémon UNITE の試合データを管理し、TrueSkill 系の独自レートを使ってチームを分けるツールです。

1. [Web 管理画面](app/README.md) にスクリーンショットを読み込み、OCR の結果を確認・修正して登録します。
2. Web 画面で登録したプレイヤーをチームに分けます。
3. [Discord Bot](bot/README.md) でアカウントを連携し、戦績やレートを確認します。

[セットアップ](#セットアップ) · [共通ロジック](core/README.md) · [OCR のテストデータ](tests/ocr-fixtures/README.md)

## 特徴

- Web、Bot、共通処理はいずれも Node.js と JavaScript で実装
- **OCR入力前提**: プレイヤー情報はゲーム画面のスクリーンショット → OCR → Web入力ページから登録
- **複数人まとめ入力**: フォーム行追加 + スクリーンショットOCR → プレビュー → 修正 → 登録
- **OCR誤認識対策バリデーション**: `I700→1700`, `Legemd→Legend` 等の確実な修正は警告付きで自動適用、曖昧値はエラー/提案で人間が判断
- **外部スタッツは履歴保持**: observed_at 付きで追記型。上書きしない
- **独自レート**: openskill.js(Weng-Linベイズ近似、TrueSkill代替。MIT)による μ/σ 管理、UniteX Rate + Confidence 表示
- **任意人数チーム分け**: 小規模は厳密解(10人5v5=126通り完全列挙)、大規模は近似探索
- **Web Team Builder**: 登録者を選択してチーム分け結果を表示
- **Discord Bot**: `/連携パネル` `/stats`。DBとレート計算はWebと共通

> 初期レートの算定式(v2)は [docs/rating-system.md](docs/rating-system.md) §5、
> チーム編成の公平性目的関数(openskill `predictWin` ベース)は [docs/team-builder.md](docs/team-builder.md) を参照。

## データ取得方針について

Pokémon UNITE には一般公開プレイヤーAPIが存在せず、第三者サービス(uniteapi.dev)も
公開APIなし・Cloudflare 403・スクレイピング禁止のため**本番経路には採用していない**。
詳細: [docs/api-research.md](docs/api-research.md)

```
Pokémon UNITE → スクリーンショット → OCR(別プロジェクト) → UniteX Web入力 → 共通DB → Discord Bot
```

## セットアップ

要件: Node.js ≥ 22.13(`node:sqlite` をフラグなしで利用するため。開発・検証は v24)

```powershell
git clone https://github.com/oSsmXun256/unitex-app.git
cd unitex-app
npm ci
npm test
```

`npm test` はDBを一時ディレクトリに作るため、事前準備なしで通ります(テスト 399 件、外部ネットワーク不要)。
OCRのブラウザテスト(`npm run test:ocr:browser`)だけはモデル取得と画面キャプチャが必要です。

`.env` を用意したあとは `npm start` でWebとBotをまとめて起動できます(個別起動は下記)。

### Web入力ページ起動

```powershell
npm run start:web
# http://localhost:3000/players/import
```

環境変数:

| 変数 | 既定 | 説明 |
| --- | --- | --- |
| `UNITEX_WEB_PORT` | 3000 | Webサーバーポート |
| `UNITEX_DB_PATH` | `data/unitex.sqlite3` | SQLiteファイルパス(Web/Bot共通) |

> **認証について**: 現在ローカル管理用途を想定しており認証は未実装です。
> ネットワークに公開しないでください。

### Discord Bot 起動

```powershell
# 1. .env を作成して自分の値を入れる
Copy-Item .env.example .env

# 2. config.json のDiscord IDを自分のサーバーの値に置き換える
#    (配布時の初期値はすべてダミーです)
#    guildId / lobbyVoiceChannelId / temporaryVoiceCategoryId

npm run deploy:commands     # 初回のみ: スラッシュコマンド登録
npm run start:bot
```

コマンド:

| コマンド | 機能 |
| --- | --- |
| `/連携パネル` | 実行チャンネルにUNITE名連携パネルを設置(ManageGuild) |
| `/stats` | 連携済み自分の最新スタッツ・UniteX Rate・サンプル数を公開表示 |

WebのTeam BuilderからVC振り分けを使う場合は、config.jsonのLobby VCと一時VCカテゴリーを設定し、Botに「Move Members」「Manage Channels」権限を付与してください。一時VCは全員退出時に自動削除されます。管理画面は認証なしのローカル用途です。外部公開しないでください。

## OCR入力の流れ(Web)

### スクリーンショット OCR(ブラウザ内GPU)

1. `npm run ocr:setup`(初回のみ: PP-OCRv5モデル+onnxruntime-webを取得)
2. `/players/import` を開き「スクリーンショット OCR」タブへ
3. UniteAPIプロフィールページのスクリーンショットをドロップ(またはCtrl+V)
4. ブラウザ内でOCR(WebGPU / 非対応時WASM fallback)。画像はサーバー送信されない
5. confidence色分けされた結果を確認・修正(項目クリックで元画像の読み取り位置を表示)
6. 「プレビューへ反映」→ 既存プレビューで確認 → 「全件登録」

詳細: [docs/ocr.md](docs/ocr.md)

試合結果OCRを試す場合は、DetailとBattle Dataの画像を `tests/ocr-fixtures/match-detail.png` と `tests/ocr-fixtures/match-battle-data.png` にローカル配置してください。これらのPNGは個人情報を含むためgitignore対象で、リポジトリには含めません。

### 手入力 / スクリーンショットOCR

1. `/players/import` を開き「手入力」タブでフォーム行を追加(複数人可)
2. または「スクリーンショット OCR」タブに画像をドロップ → ブラウザ内OCRで
   ランク / クラス / MP / サマリー全項目(勝率・試合数・戦績・MVP等)/ ストリークを読み取り
3. 「プレビューへ反映」→ `/api/import/preview` で検証(手入力・OCR共通の確認経路)
   - 低信頼項目・整合性エラーは「要確認」として表示 → 手動で確認・修正してから登録
4. 同名既存プレイヤー検出時は「更新 / 別プレイヤーとして新規登録」を選択
5. 「全件登録」

> プライバシー: 画像はブラウザ内処理のみでサーバーへ送信されず、送信されるのは構造化データ(entry)のみ。

## ディレクトリ構成

```
UniteX/
├── bot/         Discord Bot(discord.js v14)
│   ├── commands/      /連携パネル /stats
│   ├── interactions/  Embed生成
│   ├── index.js
│   └── deploy-commands.js
├── app/         Web管理画面(Express)
│   ├── routes/        pages + api(preview/register/teams)
│   ├── views/         HTMLテンプレート(JS関数)
│   ├── public/        css / js
│   │   └── js/ocr/    ブラウザ内OCR(rank-zone / ensemble / history-rows 等)
│   └── index.js
├── core/        共通ロジック(Bot/Web両方から利用)
│   ├── models.js          データモデル定義・正規化
│   ├── validation.js      OCR誤認識対応バリデーション
│   ├── import-parser.js   JSON/CSV解析(server互換パーサとして存続)
│   ├── rank-model.js      ランク仕様v2(Beginner〜Legend・class/MP)+rankScore
│   ├── external-stats.js  外部スタッツ履歴(snapshot v2)・候補検索
│   ├── initial-rating.js  初期レート算定v2(独立モジュール)
│   ├── rating.js          openskillラッパ(UniteX Rate/Confidence)
│   ├── team-builder.js    任意人数チーム分け(predictWin公平性主目的)
│   └── player-service.js  登録・検索・紐付け・表示モデル
├── data/
│   ├── database.js       node:sqlite + マイグレーション
│   └── migrations/       SQLマイグレーション(番号順に適用)
├── scripts/
│   ├── fetch-ocr-models.mjs  ブラウザOCR用モデル/ORT取得
│   ├── start.mjs             Web + Bot の同時起動
│   └── api-test/             過去のAPI調査スクリプト(本番不使用)
├── tests/               node:test(unitex本体)
└── docs/                設計資料
```

## 開発状況

- [x] Node.js/JavaScript 統一(TypeScript/Python 本番コードなし)
- [x] 複数人入力(手入力フォーム + スクリーンショットOCR)+ プレビュー + Validation
- [x] ブラウザ内スクリーンショットOCR(WebGPU + PP-OCRv5、Phase OCR-0〜3は docs/ocr.md)
- [x] OCR v2(ランク仕様v2・streaks分割・サマリー全項目保存・シーズンPokémon保存・Match History動的行検出)
- [x] 共通SQLite DB(node:sqlite、マイグレーション管理、履歴テーブル)
- [x] openskill.js ベースの UniteX Rate(μ/σ、Confidence)+ 初期レート v2(rankScore→rankMu+勝率収縮補正)
- [x] Team Builder(任意人数/チーム数、厳密解/近似探索切替、predictWin 公平性主目的、大会プリセット)
- [x] Discord Bot(/連携パネル /stats、modal連携確認)
- [x] Web Team Builder(/teams + /api/teams/balance)
- [x] node:test によるテスト(`npm test`)
- [ ] 大会管理コマンド(/tournament 等)
- [ ] 試合結果報告(/report)とレート更新反映
- [ ] 公式API連携(公開APIが存在しないため長期未解決。docs/api-research.md)
- [ ] Web認証(公開時に必須)

## 設計資料

| ドキュメント | 内容 |
| --- | --- |
| [docs/api-research.md](docs/api-research.md) | API調査とOCR方針への転換 |
| [docs/ocr.md](docs/ocr.md) | ブラウザ内スクリーンショットOCRの設計・実装 |
| [docs/rating-system.md](docs/rating-system.md) | 独自レート設計(openskill/TrueSkill系) |
| [docs/team-builder.md](docs/team-builder.md) | チーム編成アルゴリズム |
| [docs/player-data-acquisition-research.md](docs/player-data-acquisition-research.md) | データ取得手段の網羅調査(記録) |

## ライセンス

[Apache License 2.0](LICENSE)。著作権表示は [NOTICE](NOTICE) を参照。

本プロジェクトは非公式のファンメイドツールです。Pokémon UNITE および関連する商標・著作物は
株式会社ポケモン / Nintendo / Creatures / GAME FREAK / TiMi Studio Group に帰属します。
