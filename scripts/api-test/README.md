# UniteX · 外部 API の調査記録

Pokémon UNITE のプレイヤー情報を取得できるか調べた際のスクリプトです。現在の入力には OCR を使うため、通常の運用で実行する必要はありません。

[調査結果](../../docs/api-research.md)

[UniteX のセットアップ](../../README.md#セットアップ)

## 内容

| スクリプト | 目的 | 実装 |
| --- | --- | --- |
| `test-uniteapi.mjs` | uniteapi.dev のプレイヤー情報取得検証(調査記録) | Node.js + Playwright(Chromium) |
| `test-unitedb.mjs` | unite-db.com 静的ゲームデータ取得テスト(Python版から移植) | Node.js 標準 fetch |
| `lib/`, `node-tests/` | uniteapi解析ロジックの分離とモックテスト(node:test) | Node.js |

## 使い方

```powershell
npm run test:uniteapi -- "プレイヤー名"   # uniteapi.dev(要 playwright install chromium)
npm run test:unitedb                     # unite-db.com 静的データ
```

## 単体テスト

外部APIへアクセスしないモックベースのテスト。`npm test` に含まれる。

```powershell
node --test "scripts/api-test/node-tests/*.test.mjs"
```

- URL構築・ID抽出・Cloudflare検出・プロフィール解析・終了コード(node:test)
- DOM解析・フロー判定ロジックはブラウザ起動処理から分離され(`lib/uniteapi-core.mjs`)、
  固定HTML/モック io でテストできる。

## 運用ルール

- **各URLにつき1リクエスト。uniteapi検証は1回の実行で最大2ページ**(検索+プロフィール)。
- 自動リトライ・連続実行・複数アカウントのループ取得は実装しない。
- ゲーム内部通信の解析は実装しない(規約遵守)。
