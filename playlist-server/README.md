# Playlist 再生サーバー

既存の `youtube-segment-playlists` 形式のJSONを読み込み、YouTubeから取得した動画の指定区間・音量を反映した、連続MP4とM4Aを作成します。Safariの画面オフ用には音声モードを使います。Webページを閉じる際に自動停止させる処理はありません。

これはiOSネイティブアプリではなく、iOS Safariの標準メディアプレーヤーを使うWeb版です。iPhone実機での画面ロック中の連続再生は別途確認が必要です。YouTube公式の埋め込みプレーヤーを使わないため、再生回数・視聴時間の加算やPremiumの連携は前提にしません。利用できる公開動画の範囲は取得ツール側の対応状況に依存し、配信元の変更で取得できなくなる場合があります。

## このPCで使う

必要なもの: Node.js 22以降、FFmpeg・FFprobe、yt-dlp。Windowsでは `Setup-Tools.ps1` がyt-dlpとcloudflaredを公式GitHubからダウンロードします。Node.jsとFFmpegは別途用意します。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\playlist-server\Setup-Tools.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\playlist-server\Start-Playlist.ps1 -Public
```

`-Public` はCloudflare Quick Tunnelによる試験用HTTPS接続を開始します。アカウント登録は不要ですが、URLは起動ごとに変わります。PCをスリープ・終了すると使えません。常設用途は下記のサーバー配置を使ってください。

1. `.playlist-data/接続案内.html` を開き、iPhoneへURLと接続キーを渡します。
2. iPhoneでURLを開き、接続キーを入力して接続します。
3. 初めて接続した端末にはサーバーのJSONが読み込まれます。既存のブラウザ保存がある場合は「サーバーのリストを読み込む」で切り替えられます。
4. 「再生データを作成」を押します。初回は取得・変換に時間がかかります。画面を閉じても作成処理は継続し、同じページへ戻ると進捗を確認できます。
5. 完了後、再生を押します。画面ロックで聴く場合は「音声・画面オフ用」を使います。

初期リストは `.playlist-data/library.json` です。依頼されたDownloadsのJSONからコピーしてあり、元ファイルは変更していません。編集はブラウザとサーバーに保存します。同時編集は最後の保存が優先されます。

停止:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\playlist-server\Stop-Playlist.ps1
```

## 外出先から常時使う

GitHub Pagesは静的ファイルの配信のみなので、Node.js・FFmpegを動かせる別のサーバーが必要です。現在の試験用URLを固定の常設サービスとして扱わないでください。

LinuxのVPSなどへこのリポジトリを配置し、`playlist-server/.env.example` を `.env` にコピーして、ランダムな接続キーを設定します。

```sh
cd playlist-server
docker compose up -d --build
```

Dockerのビルドコンテキストはリポジトリのルートです。`.dockerignore` により、元のJSON・動画・接続キーをイメージへ含めません。データはDockerの `playlist-data` ボリュームに保存します。

HTTPSのリバースプロキシから `127.0.0.1:8787` へ接続してください。設定例（Caddy、ドメインは所有するものに変更）:

```caddyfile
playlist.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

サーバー自身の `/playlist/` を使う場合は同一オリジンです。GitHub Pagesの `/playlist/` から別の再生サーバーへ接続する場合、`.env` の `CORS_ORIGINS` にGitHub Pagesのオリジンを指定し、画面でHTTPSのサーバーURLを入力します。

固定の公開URLを使うには、配置先サーバー・ドメインまたは固定トンネルの設定が必要です。これらはまだ設定していません。

## 動作

- 区間は秒単位で切り出し、音量0〜100%を音声データへ反映します。左右のステレオを保持します。
- 映像はH.264・640×360・24fps、音声はAAC・48kHz・ステレオへ統一します。
- 各区間を1本のMP4へ結合し、同じ音声からM4Aも作成します。曲の境界でJavaScriptのタイマーやネットワーク上の次ファイルへの切り替えを必要としません。
- 名前・順序・区間・音量を変更したら再生成します。元動画と加工区間はキャッシュし、同じ内容は再利用します。音量変更はその場で現在の音声を変更する方式ではありません。
- 1リスト100本、1動画の指定時刻は6時間以内、合計12時間までです。ジョブは1つずつ処理します。
- メディアはHTTP Rangeに対応し、署名付きURLは7日で失効します。失効後は再接続してください。
- 非公開・認証が必要な動画などには対応していません。ブラウザのCookieやYouTubeアカウント情報を取得する処理はありません。
- メディア取得・利用に必要な権利と配信元の利用条件を確認したコンテンツで利用してください。

## データと運用

### LUFSを基準に一括調整する

接続中のサーバーで選択されているリストを対象に、各動画の再生区間のIntegrated LUFSを測定し、最も静かな区間を100%にして他の動画を減音できます。

```sh
node playlist-server/balance-library.mjs
```

`--append 追加情報.json` を指定すると、`[{"videoId":"動画ID", "start":131, "end":3580}]` という配列の動画を追加してから全体を測定します。終了時刻の `null` は最後までです。同じ動画・同じ区間は重複追加しません。

測定は以前の音量設定を掛ける前の音声に対して、指定区間を正確に切り出して実施します。減音率は `100 × 10^((目標LUFS − 測定LUFS) / 20)` で求め、0.01%単位で保存します。コンプレッサーや動的な音圧調整は使いません。

測定レポートは `.playlist-data/loudness-report.json`、調整済みJSONは `.playlist-data/Playlist-balanced.json` へ保存します。元のリストは日時付きでバックアップします。測定中に動画の設定が編集された場合は、上書きを中止します。完了後は再生データも生成します（`--no-render` で生成を省略）。ブラウザ側に古いリストが残っている場合は「サーバーのリストを読み込む」で更新してください。

`.playlist-data/` はGit・Dockerの公開対象外です。接続キー、元JSON、取得動画、生成メディア、ログを格納します。サーバーはこのディレクトリを静的公開しません。APIは接続キー必須、メディアURLはジョブごとに署名します。

生成データと元動画は自動削除しません。利用する動画の本数・長さに合わせてディスク容量を確保し、不要なキャッシュを管理してください。サーバー更新の際にyt-dlpも更新します。`.playlist-data/` 全体をバックアップすればリストと生成物を移動できます。

```sh
node --test playlist-server/server.test.mjs playlist/model.test.mjs
```

テストは認証・署名・HTTP Range・JSON互換性と、FFmpegによる実際の切り出し・音量差・ステレオ保持を確認します。iOSの実機検証を代替するものではありません。
