# AETHER/RT をゼロから作る — WebGPU 仮想化ジオメトリ・レンダラ実装教材

この教材は、本リポジトリのレンダラ（Meshlet LOD DAG + GPU 駆動カリング + Deferred PBR + TAAU + ポストプロセス）を、**何もない状態から順番に組み立てられる**ように分解したものです。
各章で「なぜそうするのか」「どう書くか」「どう確かめるか」を扱います。

完成品のコードは `public/src/` にあります。各章で読む／書くファイルを明記しているので、行き詰まったら完成品と見比べてください。

## 対象読者

- C++ / DirectX 12 か、何らかのグラフィックス API を少し触ったことがある人（必須ではありません）
- JavaScript を読める人
- 線形代数（行列・ベクトル・内積・外積）を一通り知っている人

## DX12 注釈の読み方

WebGPU の概念のうち DirectX 12 に対応物があるものには、次の形式で注釈を付けています。

> **[DX12]** `GPUDevice` ≒ `ID3D12Device`。ただし WebGPU ではコマンドアロケータは存在せず……

- `≒` は「ほぼ同じ役割」、`→` は「DX12 ではこう書く」の意味です。
- 違いが重要な箇所（バリアの有無、座標系、インスタンス ID の扱いなど）には **⚠ 違い** と付けています。
- 用語をまとめて引ける対応表は [付録A: WebGPU ⇔ DX12 対応表](A-dx12-glossary.md) にあります。

## 目次

| 章 | 内容 | 主なファイル |
|---|---|---|
| [00](00-overview.md) | 全体像：フレームの流れと設計方針 | — |
| [01](01-setup.md) | 環境構築・ローカルサーバ・WebGPU 初期化・画面クリア | `server.mjs`, `index.html`, `main.js` |
| [02](02-first-triangle.md) | WGSL とレンダーパイプライン：最初の三角形 | `final.wgsl` |
| [03](03-resources-binding.md) | バッファ・テクスチャ・バインドグループ・数学ライブラリ・カメラ | `gpu.js`, `math.js`, `camera.js` |
| [04](04-procedural-mesh.md) | 手続きメッシュの生成 | `generators.js` |
| [05](05-meshlet-dag.md) | **Meshlet 分割と LOD DAG 構築**（本教材の山場 1） | `dag.js`, `worker.js`, `loader.js` |
| [06](06-vertex-pulling.md) | 頂点プルによるクラスタ描画と G-buffer | `gbuffer.wgsl` |
| [07](07-gpu-culling.md) | **GPU 駆動カリングと LOD 選択**（山場 2） | `cull.wgsl`, `renderer.js` |
| [08](08-hzb-occlusion.md) | HZB と 2 フェーズ・オクルージョンカリング | `hzb.wgsl` |
| [09](09-deferred-pbr.md) | Deferred PBR：BRDF・マテリアル表・手続きテクスチャ | `lighting.wgsl`, `world.js` |
| [10](10-lighting-features.md) | クラスター化ライト・カスケード影・IBL・SSAO・SSR・体積フォグ | `lightcull.wgsl`, `shadow.wgsl`, `ibl.wgsl`, `ao.wgsl`, `fog.wgsl` |
| [11](11-taau.md) | 時間方向アップスケーラ（TAAU） | `taau.wgsl` |
| [12](12-postprocess.md) | ポストプロセス一式とトーンマップ | `post.wgsl`, `final.wgsl` |
| [13](13-profiling.md) | 計測・デバッグ表示と、実際に起きた性能問題の解決記録 | `renderer.js`, `main.js` |
| [A](A-dx12-glossary.md) | 付録 A：WebGPU ⇔ DX12 対応表 | — |
| [B](B-pitfalls.md) | 付録 B：ハマりどころ集と演習問題 | — |

## 進め方のおすすめ

1. 00 で全体像をつかむ。
2. 01〜03 は**実際に手で打って動かす**（小さな独立プログラムとして書いてあります）。
3. 04 以降は完成品の構造に合わせて組み立てる。各章末の「チェックポイント」で、デバッグ表示を使って正しく動いているか確かめる。
4. 05 と 07 は時間をかけて読む。この 2 章がわかれば「Nanite 風レンダラ」の核心がわかります。
