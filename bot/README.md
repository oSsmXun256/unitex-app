# UniteX · Discord Bot

大会や身内戦で使う Discord Bot です。discord.js v14 と Node.js で動作します。

[UniteX のセットアップ](../README.md#セットアップ)

## コマンド

| コマンド | 機能 |
| --- | --- |
| `/連携パネル` (ManageGuild) | 実行チャンネルにUNITE名連携パネルを設置 |
| `/stats` | 連携済み自分の最新UNITEスタッツ・UniteX Rate・蓄積サンプル数を公開表示 |

## 設計

- SQL・レート計算・編成アルゴリズムは書かない: core/ と data/ に委譲
- Embed生成は `interactions/embeds.js`(テスト可能な純粋関数)
- 連携確認状態はインメモリ(再起動で失効。10分TTL)
- テストは discord API をモック(interaction mock)して行う(tests/discord-v2.test.js)

## セットアップ

```powershell
# .env
DISCORD_TOKEN=...
DISCORD_CLIENT_ID=...
# guild/VCのIDはプロジェクト直下のconfig.jsonに記載

npm run deploy:commands   # 初回のみ
npm run start:bot
```

WebのTeam BuilderからVC振り分けを使う場合、BotにLobbyと一時VCカテゴリーで「Move Members」「Manage Channels」権限を付与してください。Web管理画面は認証なしのローカル用途に限定し、外部公開しないでください。
