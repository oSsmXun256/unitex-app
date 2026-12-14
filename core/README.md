# UniteX · 共通ロジック

Web 管理画面と Discord Bot が共有する Node.js のモジュールです。入力の検証やレート計算を JavaScript で実装しています。

[UniteX のセットアップ](../README.md#セットアップ)

## モジュール

| ファイル | 内容 | 設計書 |
| --- | --- | --- |
| `models.js` | データモデル定義・名前正規化 | - |
| `validation.js` | OCR誤認識対応バリデーション(確実な修正は警告付き適用、曖昧値は提案のみ) | - |
| `import-parser.js` | JSON / CSV一括入力の解析(server互換パーサとして存続) | - |
| `rank-model.js` | ランク仕様v2(Beginner〜Legend、class/MP)と単調増加rankScore | - |
| `external-stats.js` | 外部スタッツ履歴(observed_at追記型)。snapshot v2: 全サマリー/streak分割/シーズンPokémon/fingerprint重複抑止。既存プレイヤー候補検索 | - |
| `initial-rating.js` | 初期レート算定v2(rankScore→rankMu + WinRate shrink補正。式は INITIAL_RATING_CONFIG から導出) | docs/rating-system.md |
| `rating.js` | openskillラッパ: μ/σ更新、UniteX Rate、Confidence、マッチ品質 | docs/rating-system.md |
| `team-builder.js` | 任意人数・任意チーム数の編成(厳密解/近似探索)。公平性(openskill predictWin のペア偏差)を主目的 | docs/team-builder.md |
| `player-service.js` | プレイヤー登録・検索・Discord紐付け・表示モデル(bot/app共通) | - |

## 責務分離

- bot / app から SQL・openskill・アルゴリズム詳細を隠す
- External Stats(UNITEスタッツ)はスナップショット履歴であり実力値ではない: 初期レートの加速と参考表示のみに使用
- UniteX Rating は内部試合ベースで更新(rating.js)。外部スタッツをレート更新に混入させない
- 初期レートの適用は create 時のみ: 既存レートを持つプレイヤーの μ/σ を外部スタッツで上書きしない
- レート更新とロール構成は別問題: rating.js にロールを入れない

## チーム分けを試す

```powershell
node -e "import('./core/team-builder.js').then(tb=>{const ps=Array.from({length:10},(_,i)=>({name:'P'+i,mu:20+i*0.8}));const r=tb.buildTeams(ps);console.log(r.teams.map(t=>t.name+': '+t.players.map(p=>p.name).join(' ')).join('\n'))})"
```

- 10人 → 5×2(126通り完全列挙の厳密解)
- 20人 → 5×4(seed付き近似探索)
