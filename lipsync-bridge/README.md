# LipSync bridge v0.2

DJ出音にMVを自動追従させるためのローカルブリッジ。YT-VJ BPM Sync拡張のLIPSYNC機能と連携する。

## セットアップ（Windows想定）

```
pip install -r requirements.txt
python bridge.py --list-devices        # 入力デバイス番号を確認
python bridge.py --device N            # ブリッジ起動
```

## 音声配線（重要）

ブリッジには **DJ音声だけ** を入れること。MV自身の音を拾うと自己ロックする。

- 推奨: rekordbox の出力を仮想ケーブル（VB-Cable等）へ送り、その出力をブリッジの入力デバイスに指定する。Chromeの音声出力は別デバイスにする。
- 同一PCでループバック（ステレオミキサー）を使う場合は、Chromeの出力が混ざらないことを確認する。
- マイク入力は非推奨（MV音を拾うため）。使う場合は出力側をミュートする。
- Windowsのサウンド拡張（ノイズ抑制等）はOFF推奨。

## 使い方

1. ブリッジを起動する。
2. 拡張コンソールで対象デッキの **LIPSYNC** をONにする（参照音声の取得が始まる。初回は数十秒かかることがある）。
3. rekordboxで原曲を流すと、数秒で「追従中」になりMVが自動で合う。
4. ズレが一定量残る場合はコンソールの校正スライダー（±500ms）で調整する。

参照は事前取得できる: `python bridge.py --prefetch VIDEO_ID`（複数可）。特徴量だけを `~/.ytvj-lipsync/refs/` にキャッシュし、元音声は削除する。

## 制限

- 追従できる速度は±10%まで。
- DJがRemix/Bootlegを流している間は構成が違うため追従できない（信頼度が上がらず、手動SYNCのままになる）。
- 参照音声の取得（yt-dlp）はYouTube利用規約との関係で利用者の責任で行うこと。

## テストモード

```
python bridge.py --simulate ref.wav --offset 37.42 --rate 1.03
```

ローカル音声ファイルから疑似DJストリームを生成して照合を検証できる。
