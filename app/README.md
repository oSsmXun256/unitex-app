# UniteX · Web 管理画面

Express で動くローカル管理画面です。`/players/import` で手入力または OCR の結果を確認・修正して登録し、チーム分けに使います。

[UniteX のセットアップ](../README.md#セットアップ)

## ページ

| パス | 内容 |
| --- | --- |
| `/players/import` | 複数プレイヤー入力(手入力フォーム + スクリーンショットOCR[ブラウザ内GPU/WASM] → プレビュー → 修正 → 登録) |
| `/players` | 登録済みプレイヤー一覧 |
| `/players/:id` | プレイヤー詳細(外部スタッツ履歴 + UniteX Rate) |
| `/players/:id/edit` | プレイヤーidentityと最新External Statsの訂正 |
| `/players/:id/delete` | 関連データ件数を確認してプレイヤーを削除 |
| `/teams` | 登録済みプレイヤーを選択してチーム分け |

## API

| メソッド | パス | 内容 |
| --- | --- | --- |
| POST | `/api/import/preview` | entries を検証し、既存候補検出付きプレビューを返す(JSON/CSV text解析はserver互換で残存) |
| POST | `/api/players/register` | 1件以上を登録(update/create解決は候補ゼロ→create、discord-id/uid一致→updateを自動解決。曖昧な既存候補のみ明示指定必須。サーバー側で常に再検証) |
| GET | `/api/players?q=` | 名前部分一致検索 |
| POST | `/api/teams/balance` | `playerIds` と任意の teamCount/teamSize からチーム分け |

外部スタッツは snapshot 履歴として保存(migration `003_external_stats_v2.sql`, `004_peak_rank.sql`):
class/RP・戦績サマリー・streaks・guild 等の列を追加し、`source_fingerprint` で同一スクリーンショットの
重複登録を抑止。全期間最高rank/class/MPもsnapshotへ保存する。シーズンPokémon行は `external_pokemon_stats`(snapshot に紐付け)。

## セキュリティ

- SQL Injection: node:sqlite の prepared statement のみ
- XSS: 出力は `escapeHtml` 経由(views)・クライアント側もエスケープ
- 入力値Validation: core/validation.js でサーバー側再検証(クライアントの値を信用しない)
- 認証: **未実装**。ローカル管理用途。公開する場合は認証レイヤー追加が必須
