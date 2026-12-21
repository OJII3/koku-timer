# 刻 — 共有タイマー

タブレットの大画面で使うことを想定した共有タイマーです。同じ URL を開いている端末はすべて同じ時刻を表示し、どの端末からでもスタート、一時停止、リセットできます。Cloudflare Workers と Durable Objects で動きます。

公開 URL: <https://koku-timer.ojii3-cloudflare-workers-test.workers.dev>

![待機中の画面](docs/screenshot.png)

## 使い方

- 画面下の大きなボタンでスタートと一時停止を切り替えます。一時停止中は「再開」と表示されます。
- 「リセット」を押すと確認ダイアログが開きます。確定すると、接続中のすべての端末が 00:00 に戻ります。
- 5分ごとに画面全体が赤くなり、「5分経過」と表示します。赤い表示は10秒間続き、タイマーは止まらずに進みます。
- 画面下のメーターは、次の5分までの進み具合を表します。
- 右上のボタンで通知音の切り替えと全画面表示ができます。通知音はブラウザの自動再生制限により、その端末で最初に画面を操作したあとから鳴ります。
- キーボードでは Space でスタートと一時停止、R でリセット、F で全画面表示、M で通知音を切り替えます。

![5分経過の画面](docs/alert.png)

## 構成

- フロントエンドは Vite でビルドする TypeScript と CSS です。フォントは Barlow Semi Condensed と Zen Kaku Gothic New を同梱しています。
- `TimerRoom` は Durable Object で、タイマーの状態を SQLite ストレージに保存します。全端末は WebSocket で接続し、状態が変わるたびに同じスナップショットを受け取ります。
- 経過時間はサーバー時刻を基準に計算します。端末間の時計のずれは、接続時と20秒ごとの ping で補正します。
- 5分の境界は、サーバーから届いた状態と端末の時計から判定します。通知音は、端末側で境界をまたいだときに鳴らします。
- タイマーは1サイトに1つです。Durable Object の名前は `main` 固定です。

## 開発

```sh
npm install
npm run dev
```

開発サーバーは既定で <http://localhost:5173/> を開きます。同じネットワークの別端末から試すときは、`npm run dev -- --host 0.0.0.0` のようにホストを指定してください。

テストと型チェックは次のコマンドで実行します。

```sh
npm test
npm run check
npm run build
```

Cloudflare へデプロイするときは `cf` でログインしてから実行します。

```sh
npx cf auth login
npm run deploy
```

デプロイ先の Worker 名は `koku-timer`、Durable Object は `TimerRoom` です。設定は [cloudflare.config.ts](cloudflare.config.ts)、Worker の実装は [src/worker.ts](src/worker.ts)、画面の実装は [src/client/main.ts](src/client/main.ts) にあります。
