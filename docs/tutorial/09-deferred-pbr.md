# 09. Deferred PBR：BRDF・マテリアル表・手続きテクスチャ

**この章のゴール**：G-buffer を読み、物理ベースのライティングで HDR 画像を作る。マテリアル管理は 1 つの表で済ませる。

完成品：[lighting.wgsl](../../public/src/shaders/lighting.wgsl)、[gbuffer.wgsl](../../public/src/shaders/gbuffer.wgsl) の `fs`、[world.js](../../public/src/scene/world.js) の `MATERIAL_LIST`

## 9.1 なぜ Deferred か

Forward レンダリングでは、三角形を描くたびにすべてのライトを計算します。重なって描かれたピクセル（オーバードロー）の分も無駄になります。
Deferred では、まず表面情報だけを G-buffer に書き（06 章）、**画面のピクセルごとに 1 回だけ**ライティングを計算します。

- ライト計算の回数 = 画面のピクセル数 × そのピクセルに届くライト数（オーバードローの影響を受けない）
- SSR・SSAO など、画面空間の手法と相性が良い

本作のライティングは**コンピュートシェーダ**で、1 スレッド = 1 ピクセルで計算し、`rgba16float` のストレージテクスチャに書き出します。

> **[DX12]** フルスクリーンのピクセルシェーダでも書けますが、コンピュートの方が `groupshared` を使った最適化がしやすく、出力も UAV（`RWTexture2D<float4>`）として自由に書けます。G-buffer は RTV として書いた後、SRV として読みます（DX12 では `RENDER_TARGET → NON_PIXEL_SHADER_RESOURCE` の遷移が必要）。

## 9.2 マテリアル表：「簡潔に」のための設計

マテリアルは JS の 1 つのオブジェクトだけです。

```js
const MATERIAL_LIST = {
  gold:    { color: [1.00, 0.72, 0.30], rough: 0.20, metal: 1.0, pattern: 'worn', scale: 2.2 },
  chrome:  { color: [0.92, 0.93, 0.95], rough: 0.05, metal: 1.0 },
  ceramic: { color: [0.78, 0.76, 0.72], rough: 0.42, metal: 0.0, pattern: 'marble', scale: 0.8, coat: 1 },
  cyan:    { color: [0.02, 0.02, 0.02], rough: 0.5,  metal: 0,   emissive: [0.15, 3.2, 4.6] },
  // ...全 14 種
};
```

これを 48 バイト（12 float）× 14 のストレージバッファに詰めます。インスタンスはマテリアル番号を持つだけです。
テクスチャ画像は使わず、`pattern` 番号で選んだ手続き的な模様（石の筋、ヘアライン、岩、緑青、大理石、使い込んだ金属）をシェーダの中で計算します。

インスタンスごとに粗さだけを上書きする仕組み（`Instance.roughness >= 0`）もあり、材質見本の球の列（粗さ 0.03 → 0.93）はこれで作っています。

## 9.3 G-buffer に書く前の工夫

### 細部をフェードアウトしてエイリアスを防ぐ

```wgsl
let footprint = length(fwidth(in.local)) * m.scale;   // 1 ピクセルが覆うモデル空間の大きさ
let detail = clamp(1.0 - footprint * 6.0, 0.0, 1.0);  // 遠くでは細かい模様を消す
```

### 手続きバンプマッピング（Surface Gradient）

高さ `h` をピクセル単位の微分で法線に反映します。UV も接線も要りません（Mikkelsen の手法）。

```wgsl
let r1 = cross(dpdy(world), n);
let r2 = cross(n, dpdx(world));
let det = dot(dpdx(world), r1);
let grad = sign(det) * (dpdx(h) * r1 + dpdy(h) * r2);
let bumped = normalize(abs(det) * n - grad);
```

### スペキュラ AA（法線の分散で粗さを広げる）

ピクセル内で法線が大きく変わる場所（細い溝、遠くの凹凸）は、鋭いハイライトがちらつきます。法線の微分から分散を見積もり、粗さに足し込みます（Kaplanyan の手法の簡易版）。

```wgsl
let variance = min(0.18, 0.25 * (dot(dpdx(n), dpdx(n)) + dot(dpdy(n), dpdy(n))));
rough = sqrt(clamp(rough * rough + variance, 0.0, 1.0));
```

> **[DX12]** `dpdx` / `dpdy` / `fwidth` ≒ HLSL の `ddx` / `ddy` / `fwidth`。

## 9.4 BRDF

標準的な Cook-Torrance + Lambert の組み合わせです。

```
f = (1 - F)(1 - metal) * albedo / π   +   D * V * F
D = GGX（Trowbridge-Reitz）           α = roughness²
V = Smith の高さ相関型可視関数
F = Schlick 近似、F0 = mix(0.04, albedo, metal)
```

```wgsl
fn D_GGX(nh: f32, a: f32) -> f32 {
  let a2 = a * a;
  let d = nh * nh * (a2 - 1.0) + 1.0;
  return a2 / (PI * d * d);
}
fn V_SmithCorrelated(nv: f32, nl: f32, a: f32) -> f32 {
  let a2 = a * a;
  let gv = nl * sqrt(nv * nv * (1.0 - a2) + a2);
  let gl = nv * sqrt(nl * nl * (1.0 - a2) + a2);
  return 0.5 / max(gv + gl, 1e-5);
}
```

**クリアコート**（陶器・ラッカー塗装）は、粗さ 0.05・F0 = 0.04 の 2 層目のスペキュラを上に重ね、その分だけ下の層を減衰させます。

## 9.5 1 ピクセルの計算の流れ

```
深度 → ワールド座標（invViewProj）
G-buffer → アルベド・金属度・法線・粗さ・クリアコート・発光
+ 太陽         × カスケード影（10 章）
+ ポイントライト（クラスター化、10 章）
+ IBL 拡散    = 環境マップの最も粗いミップ × albedo × AO
+ IBL 鏡面    = 環境マップ（粗さに応じたミップ）× DFG 近似 × スペキュラオクルージョン
               → SSR がヒットしたら、その色に置き換え（10 章）
+ 発光
→ 体積フォグを合成 → HDR として書き出す
```

DFG 項（split-sum の BRDF 積分）は LUT テクスチャを使わず、Karis のモバイル向け解析近似で計算しています（`envBRDF`）。

## 9.6 デバッグ表示

ライティングシェーダの最後で、`frame.proj.z`（表示モード）に応じて色を差し替えます。G-buffer のどこが間違っているかを切り分けるのに必須です。

| キー | 表示 | 確認すること |
|---|---|---|
| 6 | Albedo | 手続き模様が出ているか。金属が暗すぎないか |
| 7 | Rough / Metal | R = 粗さ、G = 金属度 |
| 8 | Ambient occlusion | 隅や接地面が暗いか |
| 0 | Light density | 1 ピクセルに届くライトの数のヒートマップ |

## チェックポイント

- [ ] 材質見本の球の列（中央の台の -X 側）で、左から右へ粗さが増すにつれてハイライトがぼやけていく
- [ ] 金のノットが、空の色と太陽を映し込んでいる（金属は拡散反射を持たない）
- [ ] 陶器の柱に、クリアコートの鋭い映り込みと、下地のぼやけた反射が両方見える

次 → [10. ライティング機能群](10-lighting-features.md)
