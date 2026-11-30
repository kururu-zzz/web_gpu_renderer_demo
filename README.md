# AETHER/RT — WebGPU 仮想化ジオメトリ・レンダラ

外部ライブラリ・外部アセットなしの WebGPU 技術デモ（JS + WGSL のみ）。
RTX 2070 SUPER・1920×1080 出力・Quality 設定で GPU 約 7.6 ms/フレーム（実測）。

## 起動

```powershell
node server.mjs
```

ブラウザで http://localhost:5180 を開く（Chrome / Edge の WebGPU 対応版）。
初回のみメッシュの LOD DAG を構築するため約 15 秒かかる。2 回目以降は IndexedDB キャッシュから即時に読み込む。

## 公開ページ（GitHub Pages）

| 内容 | URL |
|---|---|
| ライブデモ | https://kururu-zzz.github.io/web_gpu_renderer_demo/ |
| 実装教材（HTML） | https://kururu-zzz.github.io/web_gpu_renderer_demo/tutorial/ |
| 実装教材（PDF） | https://kururu-zzz.github.io/web_gpu_renderer_demo/tutorial/AETHER-RT-tutorial.pdf |

- `main` に push すると `.github/workflows/pages.yml` が自動でデプロイする
- 閲覧には WebGPU 対応ブラウザ（Chrome / Edge 113 以降）と GPU が必要

## 学習教材

ゼロから実装する手順を、DirectX 12 との対応注釈つきでまとめた教材（全 14 章 + 付録 2 つ）。

- `docs/tutorial/AETHER-RT-tutorial.html`：1 ファイルで完結する HTML。サーバ起動中なら http://localhost:5180/tutorial/ でも見られる
- `docs/tutorial/AETHER-RT-tutorial.pdf`：A4 の PDF（67 ページ）
- 原稿は `docs/tutorial/*.md`。編集後は次のコマンドで再生成する
  - `npm run docs`：HTML のみ
  - `npm run docs:pdf`：HTML と PDF（Edge を使用）

## 実装内容

**Meshlet / 仮想化ジオメトリ（Nanite 方式）**
- 64 三角形・128 頂点のクラスタ分割
- クラスタのグループ化、境界をロックした QEM 簡略化、再クラスタ化による LOD DAG 構築（Web Worker で並列）
- 誤差の単調性を保証。どの LOD の切り口でも割れ目が出ないことを Node でテスト済み
- GPU 駆動カリング: インスタンスのフラスタム判定 → DAG の二分探索 → クラスタ単位の LOD 選択、フラスタム、法線コーン（背面）、2 フェーズ HZB オクルージョン
- 頂点プル方式の `drawIndirect`。CPU からのドローコールはパスごとに 1 回
- シーン: 約 5,100 インスタンス、ソース 5 億トライアングル超（ヒーローメッシュ単体で 104 万）

**Deferred PBR**
- G-buffer 4 枚 + 深度（reversed-Z、遠方無限）
- GGX / Smith / Schlick、クリアコート、スペキュラ AA
- マテリアルは `world.js` の 1 テーブルのみ（色 / 粗さ / 金属度 / 発光 / 手続きパターン）
- クラスター化ライティング（ポイントライト 1,024 個、16×9×24 クラスタ）
- 3 カスケード影（テクセルスナップ、PCF 12 タップ、カスケード間はディザ遷移）
- 影の LOD はメインカメラ基準で選択（遠景の影を軽量化）
- IBL（手続き空を GGX プリフィルタしてミップ化）
- 確率的 SSR、SSAO、フロクセル体積フォグ（太陽の影 + ポイントライト）

**時間方向アップスケーラ（TAAU）**
- Halton ジッタ、ジッタを考慮した再構成、最近深度の速度ベクトル
- Catmull-Rom による履歴サンプリング、YCoCg 分散クリッピング
- Native / Quality / Balanced / Perf / Ultra（1.0〜0.33 倍）
- A/B 分割比較（`V` キー）

**ポストプロセス**
- ヒストグラム自動露出
- オートフォーカス被写界深度
- モーションブラー
- 13 タップ・ブルームピラミッド
- CAS シャープ
- 色収差 / ヴィネット / フィルムグレイン
- ACES フィルミック + カラーグレーディング

**計測 HUD**
- パスごとの GPU タイムスタンプ
- 描画三角形数、クラスタ数、カリング内訳
- デバッグ表示 10 種: クラスタ / LOD / 三角形 / 法線 / アルベド / 粗さ・金属度 / AO / 速度 / ライト密度

## 操作

| キー | 動作 |
|---|---|
| ドラッグ | 視点 |
| WASD / QE | 移動 / 上下 |
| Shift | 高速移動 |
| 1〜0 | デバッグ表示 |
| V | A/B 分割 |
| P | アニメ一時停止 |
| C | シネマティックカメラに戻る |
| H | UI 非表示 |

## DLSS5 について

DLSS5 は NVIDIA の独自技術で、公式対応 GPU は RTX 50 系、提供はネイティブ向けの Streamline SDK のみ。
WebGPU 版は存在しない。

非公式の再実装 OpenDLSS-NR も検討したが、採用しなかった。理由:
- 重みの入手元が不明
- 超解像ではない（生成的レンダリング）
- ブラウザ版は RTX 4070 SUPER でも 1 フレーム約 465 ms

方針確認のうえ見送り、自作の TAAU を超解像枠とした。
NVIDIA のコード・重み・商標は一切使っていない。

## セキュリティとライセンス

- `server.mjs` は依存ゼロ
  - 127.0.0.1 のみで待ち受け
  - GET / HEAD のみ
  - Host ヘッダ検査（DNS リバインディング対策）
  - パストラバーサル防止、拡張子ホワイトリスト
  - CSP（`default-src 'self'`）
- npm パッケージ、CDN、外部フォント、外部アセットは使っていない
- メッシュ・空・マテリアルはすべて手続き生成
- 第三者のコードや素材の取り込みはないため、ライセンス上の懸念はない
- 技術の出典は公開論文・講演の一般的手法:
  - Nanite（Karis, SIGGRAPH 2021）
  - QEM（Garland & Heckbert 1997）
  - Jimenez のブルーム（2014）
  - ACES フィット（Hill）
  - CAS
