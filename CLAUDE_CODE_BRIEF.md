# Claude Code 引き継ぎブリーフ：youtube-vj スキップ表示の高速化探索

## 依頼

Chrome拡張「YT-VJ BPM Sync」（YouTube MVをDJに合わせて流すVJツール）で、
**秒数スキップ（±1s/±5s、シークバークリック）後に新しい映像が表示されるまでの時間を短くする**方法を探索してほしい。

成果物としてほしいもの：
1. 遅延の内訳（どこで何ms使っているか）の実測または推定
2. 高速化案を期待効果順にランク付けしたリスト（各案：仕組み、期待ms削減、リスク、実装コスト）
3. 可能なら上位案のプロトタイプ差分（既存テストが通ること）

## 現在のアーキテクチャ（v6.5.1）

- MV3 Chrome拡張。コンソール窓（操作UI）＋出力窓（OBSキャプチャ対象）。各デッキに YouTube nocookie 埋め込みプレイヤーが常駐（モニター用＋出力用の2台）。
- コンソールが `syncData {currentTime, baseTime, rate, paused, ...}` を所有し、BroadcastChannel で共有。各プレイヤーは外挿位置 `currentTime + (now-baseTime)*rate` へ補正する。
- 補正は埋め込みフレーム内のコンテンツスクリプト（`extension/dom-bridge.js`）が rAF ループで `<video>` 要素を直接制御：
  - ズレ >= 1.0s → `video.currentTime = exp` でシーク（本家 KazuProg/youtube-vj 準拠の閾値）
  - ズレ < 1.0s → `playbackRate` ベンド（最大±1.0、曲線0.7、デッドゾーン0.015）
  - シーク中は再シーク禁止。再試行は「2.5s詰まって readyState<2」のみ
- シーク中の黒画面対策：ブリッジがシーク直前に `<video>` からフレームを撮影（canvas → JPEG dataURL、1280px/q0.85）して親へ送り、親が静止画で覆う。着地検出（!seeking && readyState>=2 && |pos-exp|<0.4）で解除。ブリッジはシーク中は毎フレーム状態報告し、親エンジンは報告即時実行（onDomState）で解除する。
- スキップボタンは pointerdown で発火。着地までの実測msは Deck ステータスに表示される（実機では数百ms〜数秒のばらつき）。
- 音声はコンソールのモニタープレイヤー担当（出力窓はユーザー操作が無く自動再生ポリシーと競合するため）。音声問題はほぼ解決済み。

## 遅延チェーン（現状の理解）

```
pointerdown → rebase(syncData) → postMessage(sendSync) → ブリッジ rAF(<=16ms)
→ snap撮影(drawImage+toDataURL) → video.currentTime=exp
→ YouTube MSE がセグメント取得（バッファ内なら即時、外ならネットワーク律速）
→ デコード → seeked/readyState>=2 → ブリッジ報告 → エンジン着地判定 → 静止画解除
```

支配項は MSE のセグメント取得とみているが、内訳の実測は未実施。

## 探索してほしい問い

1. **着地検出の最速化**：`requestVideoFrameCallback` で「シーク後の最初の提示フレーム」を検出して静止画を外す方式は、現在の readyState ポーリングより何ms速いか。rVFC の metadata（mediaTime）で着地位置の正確さも判定できるか。
2. **バッファ外シークの取得短縮**：
   - 隠しプレイヤー（同一動画）を ±5s 先に常駐シークしておく投機的プリフェッチは有効か。MSE バッファはプレイヤーごとに独立だが、HTTPキャッシュ経由でセグメントが共有されるか（署名付きURLはセッションごとに異なる／SABR方式の影響）。
   - `video.buffered` を見て「バッファ内ならシーク、外ならベンド」の動的選択は体感を改善するか。±1s スキップでベンド（2倍速で約0.7s）とシーク（取得待ち）のどちらが速く「正しい画」に到達するか、バッファ状態別に。
   - playbackRate を 2.0 超（3〜4倍）に直接設定すると YouTube プレイヤーがリセットするか。リセットされないなら「爆速再生で到達」が取得待ちを回避できる範囲はどこまでか。
3. **snap撮影のコスト**：1280px JPEG化はシーク開始を何ms遅らせるか。撮影をシークと並行化（先に currentTime を設定し、撮影は直前フレームの保持済みビットマップから）できるか。`createImageBitmap(video)` の非同期取得は同期 drawImage より速いか。
4. **二重プレイヤー方式**：デッキごとに2台のプレイヤーを交互に使う（片方がシーク中に他方を表示）方式は、表示切替を即時にできるか。同期維持と音声の扱い、メモリ/CPUコストは。
5. **先読みシーク（ホバー/pointerdown予測）**：ボタンへの pointerdown より前に、hover やキー入力の予兆で投機シークを開始できるか。誤予測時の巻き戻しコストは。
6. その他、MSE/YouTube埋め込みの制約下で効く手があれば。

## 制約

- MV3（リモートコード実行不可）。埋め込みは youtube-nocookie、Referer対策として declarativeNetRequest で `Referer: https://example.com/` を付与済み（これが無いとエラー153）。
- YouTube利用規約に反する方法（動画ダウンロード、セグメントの直接取得・再配布等）は不可。プレイヤー経由の再生のみ。
- シームレス優先：割込み・エラー対策のバッファは最小限（ユーザーの明示方針）。
- 既存の自動テスト（`tests/ext-test.mjs`、Playwright＋モック埋め込み、34項目）が通ること。実行：`cd tests && node ext-test.mjs`。モックは実 `<video>` 要素＋Range配信で、ブリッジの実経路を検証できる。
- 変更は小さく刻み、項目ごとにテストで確認すること。

## コードマップ

- `extension/dom-bridge.js`：埋め込み内 rAF 制御、snap撮影、状態報告
- `extension/shared.js`：プレイヤーラッパ（postMessage API＋ブリッジ連携）、同期エンジン（着地判定・音声適用・ウォッチドッグ）
- `extension/console.js`：UI、syncData所有、スキップ操作、静止画表示
- `extension/output.js`：出力窓、静止画表示、合成（mix-blend-mode／クロマキー）
- `tests/ext-test.mjs`：自動テスト一式（モック埋め込み `tests/mock-embed.html`）

## 進め方のお願い

まず遅延の内訳を測る計測コード（各区間のタイムスタンプをステータス表示かコンソールログへ）を入れ、バッファ内／外シークで分けて数字を出してほしい。その数字に基づいて案をランク付けし、上位1〜2案を実装してテストを通してほしい。
