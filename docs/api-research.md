# Pokémon UNITE API 調査結果

- 日付: 2026-08-24(初回調査) / 2026-08-24(OCR方針への切替時に更新)
- 状態: **結論: プレイヤーデータ取得はOCRベースに変更**
- 検証スクリプト: `scripts/api-test/`(過去の調査記録として保持)
- 詳細な網羅調査: [docs/player-data-acquisition-research.md](player-data-acquisition-research.md)

## 1. 最終結論

```text
Pokémon UNITE:
一般公開プレイヤーAPIは確認できない。

UniteAPI:
プレイヤーデータを取得可能な第三者サービス。
公開APIなし。
Cloudflare Managed Challenge によって自動HTTP取得が403。
Discord Rules で Webスクレイピング禁止。
UniteXの本番データ取得経路には採用しない。

unite-db:
ポケモン・Held Item・Battle Itemなどの静的ゲームデータ。
プレイヤー個人スタッツ用途ではない。

UniteX:
プレイヤーデータ取得はOCRベースへ変更。
ゲーム画面 → スクリーンショット → OCR → UniteX Web入力ページ → 共通DB
```

## 2. 公式API

- The Pokémon Company が提供する Pokémon UNITE の公式プレイヤーデータAPIは存在しない。
  - Pokémon TCG には公式API(dev.pokemontcg.io)があるが、UNITEには同等のものがない。
- ゲームクライアントは独自プロトコルでサーバーと通信しており、文書化されたエンドポイントは公開されていない。
- 通信の解析・再現は利用規約違反(リバースエンジニアリング禁止条項)に抵触するリスクがあるため、本プロジェクトでは行わない。

## 3. uniteapi.dev(第三者プレイヤー検索)

### 技術的な制約(2026-08-24 実測)

- 正しい導線は次の2段階:
  1. `https://uniteapi.dev/en/search?q={player_name}` でユーザーを検索
  2. 検索結果の数値IDを使い `https://uniteapi.dev/en/p/{player_id}` でプロフィール表示
- urllib 等の通常HTTPリクエストでは、どちらのページも
  **403 + Cloudflare Managed Challenge** でブロックされる(実測: `_cf_chl_opt` / "Just a moment..." を確認)。
- 公開APIキー・公式ドキュメントは存在しない。

### 判断

**自動取得の依存先としては採用しない。**
- 公開APIが存在しない
- Cloudflareにより自動アクセスが技術的に拒否されている
- サイト側のルールでスクレイピングが明示的に禁止されている
- 内部通信/API解析はPokémon UNITE側の規約・保守面のリスクが大きい

## 4. unite-db.com(静的ゲームデータ)

ポケモンのステータス・ロール・技構成と、バトル／もちものなどの静的データを提供する。
**プレイヤー個人の戦績、勝率、ランク、Masterポイントを取得するサービスではない。**

- 動作確認済み(2026-08-24): pokemon.json 99体 / stats.json / battle_items.json 10件 / held_items.json 41件
- 用法: 手動実行でのスナップショット取得に限定しローカル参照。
- ロール定義(Attacker/Speedster/All-Rounder/Defender/Supporter)の補助参照に限って利用する可能性がある。

## 5. リスク評価まとめ

| 手段 | 技術的可否 | 規約リスク | 判定 |
| --- | --- | --- | --- |
| 公式API利用 | APIなし | - | 不可 |
| uniteapi.dev スクレイピング | 困難(Cloudflare 403) | 中〜高 | **不採用** |
| ゲーム内部通信解析 | 可能性あるが高度 | 高(BAN対象) | **禁止** |
| unite-db.com 静的データ | 可 | 低(低頻度利用) | ゲーム内静的データ参照のみ |
| プレイヤー手動入力 | 可 | なし | 採用(Webフォーム) |
| **スクリーンショットOCR入力** | 可 | 低(自己データの自己提供) | **採用(v1の主力)** |

## 6. v1 データ取得方針(OCRベース)

```text
Pokémon UNITE
↓
ゲーム画面(プロフィール/戦績)
↓
スクリーンショット
↓
OCR(別プロジェクトで実装予定)
↓
OCR結果(JSON / CSV)
↓
UniteX Web入力ページ(app/)で確認・修正
↓
UniteX DB(data/)
↓
Discord Bot(bot/) / Rating / Team Builder(core/)
```

- OCR処理自体は別プロジェクト。UniteX側は「OCR結果の入力・確認・修正・保存」を担う。
- OCR誤認識(I700→1700 等)を前提としたValidationを core/validation.js に実装。
- 登録前に必ずプレビューと修正が可能(docs/README の Web UI 参照)。

## 7. 過去スクリプトについて

| スクリプト | 状態 |
| --- | --- |
| `scripts/api-test/test-uniteapi.mjs` | Node.js + Playwright による uniteapi.dev 検証(調査記録)。本番不使用 |
| `scripts/api-test/test-unitedb.mjs` | Python版 test_unitedb.py のJavaScript移植。静的データ検証用 |

Python版スクリプトはJavaScriptへ移植済みのため削除した。調査結果自体は本書と
`docs/player-data-acquisition-research.md` に記録を保持している。
