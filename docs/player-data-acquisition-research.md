# Pokémon UNITE プレイヤーデータ自動取得手段 網羅調査

- 調査日: 2026-08-24(特記ない限りこの日に全URLを実地確認)
- 目的: 「ユーザー名を入力するとプレイヤーデータを自動取得できる方法」の候補網羅評価
- 前提: urllib→403、Playwright Chromium→Challenge/Turnstile(実測済み、`docs/api-research.md`)
- 本書は調査報告であり、実装は含まない

## 0. 結論(先出し)

```text
完全自動化の正式手段: なし(2026-08-24時点、公式・uniteapi.devとも外部ツール向けの正式提供は未確認)
最も自動化率が高い安全な手段:
  C区分 — ユーザー自身の通常ブラウザ+Chrome拡張/ブックマークレットで
         uniteapi.devの公開表示内容を明示操作で抽出(Challenge操作はユーザー本人が実施)
最も安定する手段:
  E区分 — Discord フォームによる手動入力 + 大会実績ベースの独自MMR(docs/rating-system.md)
最も入力負担が少ない代替手段:
  D区分 — 戦績スクリーンショットのOCR入力支援(PaddleOCR ja/en + 数値バリデーション)
推奨する次の実装:
  1) v1: 手動登録(/register)+独自MMR(既存設計どおり)
  2) v1.5: スクリーンショットOCR入力支援(Discord添付画像トリガ)
  3) v2: ユーザー操作型ブラウザ連携(拡張 or ブックマークレット)のPoC
```

## 1. 公式なデータ提供手段

| 項目 | 調査結果 | 根拠(確認日 2026-08-24) |
| --- | --- | --- |
| 公式API | **存在しない** | 公式サイト(unite.pokemon.com / pokemonunite.jp)にプレイヤー検索・戦績ページ・開発者セクションが存在しないことを実地確認。Pokémon TCG(dev.pokemontcg.io)のような開発者ポータルもなし。日本語解説記事(poke-memo.com, 2026-04-04)も「公式パブリックAPIは提供されていない」と一致 |
| 公式サイトの検索/ランキング | なし | 公式サイトはニュース・キャンペーン情報のみ |
| Pokémon HOME | **UNITE非対応** | 対応ソフト一覧(pokemon.co.jp/ex/pokemonhome/ja/titles/)にUNITEの記載なし。HOME連携は本体RPGシリーズ+Pokémon GOのみ |
| 大会運営向け/パートナーAPI | UNITE向けの公開情報なし | ToornamentがBrawl Stars API統合(2026-03 blog)のようなゲームスタジオ連携事業はあるが、UNITE公式とのパートナーAPI公開情報は確認できず |
| クライアントの戦績エクスポート | 機能なし | ゲーム内プロフィール閲覧のみ。エクスポート機能の公式言及なし |
| 問い合わせによる許諾申請 | 窓口はあるが結果未確認 | support.pokemon.com にお問い合わせフォーム存在。API・データ利用の申請フロー/許可実績の公開情報は確認できず(**本調査では送信禁止のため未確認**) |
| 規約・ガイドライン | 自動取得を阻む条項あり | Pokémon Terms of Use(pokemon.com/us/legal/terms-of-use, 2023-06-15): リバースエンジニアリング禁止・「大量のコンテンツのDBへのダウンロード」禁止・類似サービス開発禁止。Game Content Guidelines: ファンコンテンツの手動制作を対象とし、自動データ収集の許諾ではない |

**判定: 公式経由の完全自動取得は不可能。** 「公式APIが存在しない」ことの根拠は上表の通り(公式サイト実地確認+複数の独立した二次情報が一致)。

### 不採用記録(発見したが禁止/信頼性不足)

- fortunerapps.com の「Pokemon Unite Developer Network SDK」解説記事(2026-06): 実在しない公式SDKを前提としたSEO記事と判断(公式ドキュメントに該当SDKなし)→ **根拠として採用せず**
- Cloudflare回避手法(curl_cffiによるTLS指紋偽装、stealthプラグイン等、Qiita記事で言及): **禁止リスト該当につき不採用**

## 2. uniteapi.dev の正規な利用方法

| 項目 | 調査結果 |
| --- | --- |
| 公開APIドキュメント / APIキー / 有料プラン | **いずれも確認できず**(2026-08-24)。`robots.txt`・`/policy`自体が403+Cloudflareで、クロール可否の表明すら取得不能 |
| 利用規約 | TermsFeed上のTerms and Conditions(last updated 2022-04-30)のみ確認可。運営主体: UniteAPI(UK)、連絡先 contact@gamedataguides.com。**外部ツール/API利用に関する条項は存在しない**(=許諾の根拠にも禁止の根拠にもならない) |
| 連絡窓口 | X @UniteAPI(フォロワー約3,300)、Discordサーバー「Unite API」(招待 923368184386572299、約2,150名)。**問い合わせ送信は本調査のスコープ外(禁止)** |
| 正規のデータ利用手段 | **公式Discord Bot「Unite API」**(Application ID 940559666092593172)。Rank/Level/MVP/WinRate/Wins/Battles を検索表示。自サーバーへ導入して使う形が、現時点で運営者が意図している唯一の「プログラム的利用」 |
| データ出典 | 非公開。コミュニティでは「ゲームサーバー通信の解析」と推定する記事があるが確証なし |
| 更新頻度 | 数日単位の集計(日本語解説記事: 週126,000試合分析と紹介、2026-05時点) |
| 埋め込みウィジェット / RSS / GraphQL / 公開JSON | 確認できず。HTML埋め込みの構造化データ(__NEXT_DATA__)はCloudflare通過後でのみ入手可能=公開エンドポイントとは言えない |

**判定: 「サイト運営者が公開利用を意図している」と確認できる手段は Discord Bot のみ。**
Webスクレイピングは許諾も禁止も明文化されていない灰色状態+Cloudflareによる技術的拒否が現状。

## 3. 第三者サービス(実地確認済み)

| サービス | 状況 | プレイヤー戦績 | API/エクスポート | 判定 |
| --- | --- | --- | --- | --- |
| UniteAPI (uniteapi.dev) | 稼働中(2026-08-24)。日本語UI `/jp` あり。無料 | ○ ランク/Masterポイント/勝率/試合数/使用ポケモン/履歴 | ×(Cloudflare+非公開) | デファクトだが機械利用不可 |
| Unite API Discord Bot | 稼働中(402サーバー導入実績、upbot目録) | ○(主要6項目) | △ Bot経由のみ(自鯖導入) | **正規利用として最有力候補** |
| PlayUnite (playunite.pro) | 稼働中(Z&Co Gaming/INGAGE、©2025)。Players/Teams/Tournaments/Rankings/Inhouses | △(プロ・大会プレイヤー中心、一般検索の範囲未確認) | 公開APIの記載なし(SPAで/about,/faqの内容はJS描画のため自動確認不可) | 要人間確認。小規模コミュニティ向けか |
| UniteStats API (dataandapis.com / RapidAPI) | 有料($0〜$99.99/月トークン制)。稼働中 | **×(ポケモン静的データのみ)** | ○(REST) | プレイヤー検索不可→対象外 |
| 日本語圏の代替プレイヤー検索サイト | **存在を確認できず** | - | - | uniteapi.dev/jp が実質唯一 |

## 4. 大会プラットフォームとの連携

| プラットフォーム | API | Pokémon UNITE対応 | 取得できるデータ | 個人戦績 |
| --- | --- | --- | --- | --- |
| start.gg | 公式GraphQL(developer.start.gg、APIキー制) | 大会実績あり(Launch League 2022等) | トーナメント/イベント/セット/参加者 | **×(大会結果のみ)** |
| Toornament | API v2 + OpenAPI 3.0仕様。**稼働中**(blog 2026-03、status 2026-07、新料金プラン2026-03にAPIアクセス含む"Arena") | `pokemon_unite`ディシプリン定義あり(nintendo_network ゲームIDカスタムフィールド) | 大会/登録/参加者/順位 | × |
| Challonge | REST API(v1/v2) | 大会作成可能 | 大会/マッチ/参加者 | × |
| Battlefy | 文書化された公開APIを確認できず | 大会実績あり | -(Web UIのみ) | × |
| Tonamel(日本) | 公開API一次情報を今回確認できず(要追加確認) | 国内大会で利用実績あり | - | × |
| Challengermode | schema.org JSON-LDの公開メタデータ | UNITE大会実績あり | 大会メタデータ | × |
| esportsデータ(Brayzen/esportsearnings等) | 一部公開 | 賞金・大会一覧 | 大会結果集計 | × |

**判定: 大会プラットフォームはすべて「大会・参加者情報」まで。ゲーム内個人戦績(ランク/勝率)を提供するものはない。**
UniteXの用途(身内戦の編成)では、大会参加者名簿の取り込み程度に限定活用可能。

## 5. ユーザー提供データの自動処理(OCR比較)

| エンジン | 日本語 | 数字精度 | ライセンス | ローカル実行 | 速度/容量 | 総評 |
| --- | --- | --- | --- | --- | --- | --- |
| **PaddleOCR** | ○(ja対応) | 高(CPUでもゼロ文字誤差の報告) | Apache-2.0 | 可 | CPU 4.85s/枚・~500MB | **第一候補**。検出ボックスも高精度 |
| Tesseract 5 | ○(jpn言語パック) | クリーン印刷なら可、装飾フォントに弱い | Apache-2.0 | 可 | 0.77s/枚・~10MB | 最軽量。ゲームUIの影付きフォントでは誤読リスク大 |
| EasyOCR | ○(80+言語) | 中〜高 | Apache-2.0 | 可(PyTorch) | 初期化重め | プロトタイプ向き |
| Windows OCR / クラウドOCR(Google Vision等) | ○ | 高 | 各社規約/従量課金 | ×(クラウド)/OS依存 | - | 画像を外部送信する設計になるためローカル完結を優先 |

補足:

- **ランクアイコン(マスター等のバッジ)はOCR対象外**。テンプレートマッチングまたは軽量アイコン分類が必要
- 推奨パイプライン: Discord添付画像 → PaddleOCR(ja+en) → 正規表現で項目切り出し(レート値の桁数・%範囲でバリデーション) → 確認Embed表示 → ユーザー承認で登録 → 監査ログ(生画像+解析結果を保持、訂正履歴を記録)
- 誤り防止: 「部分一致でも成功扱いにしない」「確率低い項目はnullのまま本人確認させる」

## 6. 人間が開いた通常ブラウザとの連携

| 方式 | 概要 | 自動化率 | リスク/注意 |
| --- | --- | --- | --- |
| **Chrome拡張(MV3)** | content scriptがユーザーが開いたuniteapi.devページの公開DOM(表示テキスト)を読み、明示ボタン操作でUniteX(Discord Webhook/Bot API)へ送信 | **C** | Challenge通過はユーザー本人が普通に操作するだけ=回避実装なし。Cookie/セッションは一切収集しない設計に限定 |
| ブックマークレット | 同上の最小実装。インストール不要 | C | 機能は限定的。配布・更新が手作業 |
| ローカルコンパニオンアプリ + `connectOverCDP` | ユーザーが `--remote-debugging-port` 付きで起動した自分のChromeにPlaywright接続し、ユーザーが開いたタブのDOMのみ読む | C | デバッグポートは同一PCの任意プロセスに権限を与えるため、使用時のみ起動する運用を明記必須 |
| Playwrightで永続プロファイルを使用 | ユーザーのChrome profileを直接使う方式 | - | **Cookie/セッションを扱うため不採用**。漏えい・規約双方のリスクが過大 |

セッション/Cookieを扱う場合の要件(将来的に採用するなら):

- 保存場所: OSの資格情報保護(Windows DPAPI / keytar)配下に限定。リポジトリ・同期フォルダ禁止
- 暗号化: 保存時はOSレベル暗号化に委譲し、平文ファイルを作らない
- 漏えいリスク: ローカルマシンの侵入者・マルウェアに準ずる。拡張からネットワークへ送信しない
- 削除方法: ワンボタンでトークン/キャッシュ全消去を実装し、手順をREADMEに明記

## 7. 候補総合評価表

| 候補 | 自動化率 | 初回操作 | データ項目 | 安定性 | 規約適合性 | 費用 | 実装量 | 判定 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 公式API | - | - | - | - | - | - | - | 存在しないため対象外 |
| uniteapi.dev スクレイピング(urllib/Playwright直) | A(理論上) | なし | 全11項目 | 極低(Cloudflare/仕様変更で即死) | 灰色(無断アクセス継続) | 無料 | 済(実測で不可) | **不採用** |
| UniteAPI公式Discord Bot導入 | E(Botが代行) | Bot導入+`/search` | 6項目(レベル/ランク/MVP/勝率/勝数/試合数) | 中(運営提供) | 高(運営者の正規提供物) | 無料 | 小(導入のみ) | **採用候補①(暫定)** |
| スクショOCR(PaddleOCR) | D | 戦績画面撮影&投稿 | ランク/Masterポイント/勝率/試合数(画面内のもの) | 高(自前完結) | 高(自己データの自己提供) | 無料 | 中 | **採用候補②** |
| Chrome拡張/ブックマークレット | C | ページを開きChallengeを通す+ボタン押下 | 表示中の全公開項目 | 中(uniteapi.dev依存) | 中〜高(ユーザーの閲覧補助) | 無料 | 中〜大 | 採用候補③(v2 PoC) |
| connectOverCDP | C | Chromeをデバッグポート付き起動 | 同上 | 低〜中 | 中 | 無料 | 中 | 拡張より優先度低 |
| start.gg/Toornament/Challonge API | B(APIキー後は自動) | 大会を各平台で運営 | 参加者・試合結果のみ | 高(公式API) | 高 | 無料枠あり | 小〜中 | 補助機能として採用可(編成には個人戦績が欠落) |
| unite-db(静的データ) | B | なし | ポケモン/ロール/アイテム | 中 | 高(低頻度利用) | 無料 | 済 | 継続利用(ロール補助判定) |
| Discord手動フォーム | E | `/register`入力 | 登録した項目のみ | 最高 | 最高 | 無料 | 済(設計済) | **v1の基軸(現行方針)** |
| TLS偽装/stealth/プロキシ等 | A | - | - | - | **禁止リスト違反** | - | - | **禁止・不採用** |

自動化率の定義: A=完全自動 / B=初回認証後自動 / C=ユーザーがページを開けば抽出自動 / D=画像等の提供が必要 / E=手動入力

## 8. 最終報告

### 8.1 推奨案(最大3つ)

1. **案A: 手動登録+独自MMR(基軸)** — 既存設計(`/register`+TrueSkill)。外部依存ゼロ
2. **案B: スクリーンショットOCR入力支援** — Discord添付→PaddleOCR→確認→登録。入力負担を大幅低下
3. **案C: ユーザー操作型ブラウザ連携** — 拡張またはブックマークレットでuniteapi.dev表示内容を明示抽出。Challengeはユーザー自身が通過

### 8.2 各案の実現可能性

- 案A: 確定済み(実装済み設計)。失敗要因なし
- 案B: 高い。PaddleOCRはApache-2.0でローカル完結、日本語+数字対応。リスクはUNITE UIのフォント/レイアウト変更時の修正コスト
- 案C: 中。技術的には容易だが、uniteapi.dev側のDOM変更に追従が必要。Cloudflareが人間通過を要求し続ける限り「ユーザー1回の操作」は消せない

### 8.3 完全自动 化できる正式な方法が存在するか

**存在しない(2026-08-24時点)。** 公式APIなし・uniteapi.devのAPI提供なし・第三者に個人戦績APIなし。
唯一の半自動はUniteAPI公式Discord Botだが、これは「Botが検索して表示する」ものでありUniteX内部データへの取込みは想定されていない。

### 8.4 取得可能なデータ項目(手段別)

- UniteAPI(Web/Bot): レベル、ランク、Masterポイント、勝率、勝数、総試合数(+Webは使用ポケモン・履歴・ダメージ詳細)
- OCR: 画面に表示される範囲(ランク帯、Masterポイント、勝率、試合数など。モード切替ごとに追加撮影)
- 大会API: 参加者名、チーム、試合結果(個人のゲーム内戦績は不可)

### 8.5 利用規約・ライセンス上の制約

- Pokémon公式: リバースエンジニアリング禁止・大量DL禁止・ファンガイドラインは自動収集を許諾しない
- uniteapi.dev: 明文化条項なし(灰色)。robots.txtも取得不能で、無断自動アクセスの正当化材料はない
- PaddleOCR/Tesseract/EasyOCR/start.gg/Toornament: Apache-2.0または公式API規約の範囲で問題なし
- start.gg API: レート制限・帰属表示の規約確認が実装前に必要

### 8.6 実装コスト

- 案A: 済(設計済み)
- 案B: 中(OCRパイプライン+確認UI+監査ログ、1〜2週間相当)
- 案C: 中〜大(拡張の配布・保守、DOM変更追従)
- 大会API連携: 小(必要になったとき)

### 8.7 運用時の失敗条件

- 案B: UNITEのUI言語変更・解像度違い・HUD設定で認識率低下。バージョンアップで毎回サンプル再取得が必要
- 案C: uniteapi.devの閉鎖・Cloudflare強化・DOM変更。ユーザーがChallengeを通さないと何もできない
- 共通: ユーザーによる虚偽申告(OCRでも改ざん画像)。→ 監査ログと「自己申告であること」の明示で緩和

### 8.8 外部サービス停止時のフォールバック

- uniteapi.dev停止/ブロック強化 → 案A(手動+独自MMR)へ自動的に縮退。UniteXのコア(MMR・振り分け)は外部依存なしで設計済み
- OCR誤認識多発 → 手動フォームへフォールバック(確認画面で常に手修正可)

### 8.9 UniteX組み込み構成案

> 注: 本節は調査時点(2026-08-24)の構成案であり Python 前提の記載。
> 現在のUniteX本体は Node.js + JavaScript へ統一済み
> (bot/commands/, core/*.js, app/)。OCR入力はWeb入力ページ経由で実装。

```text
bot/
├── cogs/register.py      # /register(手動) ← v1(当時の案)
│                          # + 画像添付トリガ → core/ocr.py(案B)
core/
├── models.py             # PlayerProfile(source: manual|ocr|browser を記録)
├── rating.py             # TrueSkill(既存)
└── team_builder.py       # 既存
tools/
└── unitex-capture/       # 案C: ブックマークレット or 拡張(v2 PoC)
    └── 送信先: Discord Webhook → botが確認Embed → 承認で反映
```

- データ出典(`source`)をPlayerProfileに持たせ、編成時の信頼度重み付け(独自MMRのσ扱い)に反映
- OCR/browser由来の値は「暫定」とし、大会実績(/report)で上書きされる設計

### 8.10 実装前にユーザー判断が必要な事項

1. 案BのOCRをv1.5として実装するか(優先度の確認)
2. 案Cのブラウザ連携を行う場合、Chrome拡張とブックマークレットどちらを先行するか
3. uniteapi.dev運営への連絡(Discord/X)でAPI提供を打診するか(送信は本調査では行っていない)
4. start.gg/Toornament連携が必要な大会運営を行うかどうか
5. OCR処理をBotホスト上で実行するか、投稿者自身の環境で実行するか(リソース設計)

### 8.11 参照した一次情報(確認日: 2026-08-24)

| 主題 | URL |
| --- | --- |
| Pokémon UNITE公式(EN) | https://unite.pokemon.com/en-us/ |
| ポケモンユナイト公式(JP) | https://www.pokemonunite.jp/ja/ |
| Pokémon Terms of Use | https://www.pokemon.com/us/legal/terms-of-use |
| Pokémon HOME対応ソフト一覧 | https://www.pokemon.co.jp/ex/pokemonhome/ja/titles/ |
| Pokémon TCG開発者(対比用) | https://dev.pokemontcg.io/terms |
| uniteapi.dev Terms(TermsFeed) | https://www.termsfeed.com/live/b8401958-2bd7-47ad-a173-d456b39c99e6 |
| uniteapi.dev robots.txt(403実測) | https://uniteapi.dev/robots.txt |
| uniteapi.dev Discordサーバー | https://discord.com/invite/unite-api-923368184386572299 |
| Unite API Bot目録 | https://directory.upbot.app/bots/940559666092593172 |
| PlayUnite | https://www.playunite.pro/players |
| UniteStats API(dataandapis) | https://dataandapis.com/apis/pokemon-unite |
| start.gg Developer Portal | https://developer.start.gg/docs/intro/ |
| start.gg Tournaments by Videogame | https://developer.start.gg/docs/examples/queries/tournaments-by-videogame |
| Toornament Developer API | https://developer.toornament.com/ |
| Toornament pokemon_uniteディシプリン | https://developer.toornament.com/v2/core-concepts/discipline/features/pokemon_unite |
| Toornament Blog(2026-03稼働証跡) | https://blog.toornament.com/ |
| Battlefy Policies | https://battlefy.com/policies |
| Challengermode(UNITE大会JSON-LD) | https://www.challengermode.com/s/SoloPokemonUniteEU/tournaments/6930cff7-2b41-47b2-c99b-08d9b8df1e43 |
| Esports Earnings(UNITE大会一覧) | https://www.esportsearnings.com/games/757-pokemon-unite/events |
| py-unite-db(静的API注意書き) | https://github.com/jaynewey/py-unite-db |
| PaddleOCR | https://github.com/PaddlePaddle/PaddleOCR |
| EasyOCR | https://github.com/JaidedAI/EasyOCR |
| Tesseract | https://github.com/tesseract-ocr/tesseract |
| OCR比較(codesota, 2026-04更新) | https://www.codesota.com/ocr/paddleocr-vs-tesseract |
| poke-memo(公式API不在の日本語裏取り、2026-04) | https://www.poke-memo.com/pokemon-unite-api |

### 8.12 未確認事項

1. uniteapi.dev運営へのAPI提供可否(連絡送信は本調査のスコープ外のため未実施)
2. PlayUniteのAPI有無とデータ範囲(JS描画のため自動確認不可。人間ブラウザでの要確認)
3. Tonamelの公開API有無(一次情報に到達できず)
4. Battlefyの非公開APIの実際の状況
5. Pokémon公式サポートへの問い合わせによる許諾可能性
6. OCRの実機精度(UNITE戦績画面の実サンプルでの検証は未実施)
7. UniteAPI Discord Botのレート制限・長期稼働保証
