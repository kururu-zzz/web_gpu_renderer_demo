# 10. ライティング機能群：クラスター化ライト・カスケード影・IBL・SSAO・SSR・体積フォグ

**この章のゴール**：09 章の BRDF に入力する「光」と「遮蔽」を揃える。どれも独立した機能なので、1 つずつ足して効果を確かめられます。

## 10.1 クラスター化ライティング（1,024 個のポイントライト）

完成品：[lightcull.wgsl](../../public/src/shaders/lightcull.wgsl)

画面を **16 × 9 × 24 の視錐台のブロック（クラスタ）**に分けます。奥行き方向は対数で分割し、手前ほど薄くします。
各クラスタについて、ビュー空間の AABB と交差するライトの番号を最大 96 個まで記録します。ライティングでは、ピクセルが属するクラスタのリストだけをループします。

```wgsl
// 1 ワークグループ（64 スレッド = 64 クラスタ）で、ライトを 64 個ずつ共有メモリに読み込んで判定する
var<workgroup> tile: array<vec4f, 64>;
for (var start = 0u; start < count; start += 64u) {
  workgroupBarrier();
  tile[lid] = vec4f((frame.view * vec4f(lights[start + lid].pos, 1.0)).xyz, radius);
  workgroupBarrier();
  for (var k = 0u; k < 64u; k++) { /* 球と AABB の判定 */ }
}
```

ライトの減衰は、半径で滑らかにゼロになる窓関数付きの逆二乗則です（`lightAttenuation`）。半径の外で急に切れないので、カリングしても見た目に影響しません。

> **[DX12]** `var<workgroup>` ≒ `groupshared`、`workgroupBarrier()` ≒ `GroupMemoryBarrierWithGroupSync()`。

## 10.2 カスケードシャドウマップ（CSM）

完成品：[renderer.js](../../public/src/render/renderer.js) の `computeShadowCascades`、[lighting.wgsl](../../public/src/shaders/lighting.wgsl) の `sunShadow`

- 3 段（〜10 m / 〜34 m / 〜115 m）、各 2048²、`depth32float` の 2D 配列テクスチャ
- **ちらつき防止 1**：カスケードは視錐台の断片を**包む球**で囲む。球はカメラの向きが変わっても大きさが変わらない。
- **ちらつき防止 2**：ライト空間での中心を**テクセル単位にスナップ**する。カメラが少し動いても、影のテクセルの格子がずれない。
- **影のにじみ・アクネ対策**：法線方向へのオフセット（テクセルサイズ比例・斜めほど大きく）+ 小さな深度バイアス + パイプラインの傾斜バイアス。
- **フィルタ**：ポアソンディスク 12 タップの PCF。ピクセルごとにノイズで回転させ、残るざらつきは TAA が均す。
- カスケードの境目では、ノイズを使ってディザで次の段に切り替える（境界の線が見えない）。

```wgsl
sum += textureSampleCompareLevel(shadowMap, shadowSampler, uv + rot * POISSON[i] * radius, cascade, c.z - 0.0004);
```

> **[DX12]** 比較サンプラ ≒ `SamplerComparisonState`（`D3D12_FILTER_COMPARISON_MIN_MAG_LINEAR_MIP_POINT`）、`textureSampleCompareLevel` ≒ `SampleCmpLevelZero`。2D 配列の各レイヤに描くには、レイヤごとの DSV（`ArraySlice` 指定）を作ります。WebGPU ではレイヤごとのテクスチャビュー（`baseArrayLayer: i`）を作ります。

## 10.3 IBL（イメージベースドライティング）

完成品：[ibl.wgsl](../../public/src/shaders/ibl.wgsl)

空は数式で作っています（`common.wgsl` の `skyRadiance`）。起動時に 1 回だけ、512×256 の正距円筒図法のテクスチャに焼き込みます。

- ミップ 0：空そのもの
- ミップ k：粗さ k/5 の GGX で重点サンプリングして事前フィルタした空（384 サンプル、Hammersley 列）

ライティングでは、反射ベクトルの方向を `粗さ × 5` のミップで引くだけです。拡散反射には最も粗いミップを流用しています（厳密な放射照度ではありませんが、見た目は十分です）。

## 10.4 SSAO

完成品：[ao.wgsl](../../public/src/shaders/ao.wgsl)

法線方向の半球に 10 サンプルを打ち、深度バッファと比べて遮られているかを数えます。サンプルの配置は毎フレーム回転させ（Interleaved Gradient Noise）、5×5 の深度を考慮したぼかしと TAA でノイズを消します。
AO は**環境光（IBL）にだけ**掛けます。直接光に掛けると、日の当たる場所まで不自然に暗くなるからです。

## 10.5 SSR（確率的スクリーンスペース反射）

完成品：[lighting.wgsl](../../public/src/shaders/lighting.wgsl) の `traceSSR`

1. 粗さが 0.5 未満のピクセルだけが対象。
2. **GGX で微小面の法線をランダムに 1 本選び**、その向きで反射する（粗い面ほどレイがばらける → TAA が平均すると「ぼやけた反射」になる）。
3. 画面空間で 26 ステップ進める。ステップ間隔は手前ほど細かくし、深度は透視補正で補間する（`1/z` を線形補間）。
4. 深度バッファより奥に入ったら、二分探索で 5 回詰める。
5. 当たった点の色は、**前フレームの最終画像（TAA の履歴）**から、モーションベクトルで位置を戻して読む。間接的に多重反射も入る。
6. 画面の端や、レイが進みすぎた場合はフェードアウトし、IBL の反射と混ぜる。

## 10.6 体積フォグ（フロクセル）

完成品：[fog.wgsl](../../public/src/shaders/fog.wgsl)

視錐台を 160 × 90 × 64 の 3D テクスチャ（froxel）に分割します。奥行きは対数で、0.6〜190 m です。

1. **inject**：各セルで、密度（高さで減衰する霧 × fbm ノイズ）と、そこに届く光（太陽 × 影 × Henyey-Greenstein 位相関数、さらにクラスター化ポイントライト）を計算する。セル内の奥行き位置は毎フレームずらし、TAA で均す。
2. **integrate**：手前から奥へ順に積分し、「そこまでに溜まった散乱光」と「透過率」を各セルに書く。
3. **apply**：ライティングの最後に、ピクセルの距離に対応するセルを 3D 線形補間で読み、`color × 透過率 + 散乱光` とする。

柱の間から差し込む光の筋（ゴッドレイ）は、影のサンプリングから自然に出てきます。

> **[DX12]** 3D テクスチャの UAV（`RWTexture3D<float4>`）と、トリリニアフィルタ付き SRV の組み合わせです。

## チェックポイント

- [ ] 各機能を UI のトグルで 1 つずつ切り、何が変わるか言葉で説明できる
- [ ] Light density 表示で、モート（漂う光の粒）の近くだけが明るくなっている
- [ ] 太陽を背にした柱の影が、カメラを動かしてもちらつかない

次 → [11. 時間方向アップスケーラ（TAAU）](11-taau.md)
