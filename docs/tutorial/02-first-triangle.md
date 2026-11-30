# 02. WGSL とレンダーパイプライン：最初の三角形

**この章のゴール**：頂点バッファを使わずに三角形を描く。次に、画面全体を覆う三角形でグラデーションを描く。このやり方は後でポストプロセスの基本形になります。

## 2.1 WGSL の最小限

WGSL（WebGPU Shading Language）は Rust に似た文法のシェーダ言語です。

```wgsl
// 型：f32, i32, u32, bool, vec2f / vec3f / vec4f, vec2u ..., mat4x4f, array<T, N>, array<T>（実行時長）
// 変数：let（不変）, var（可変）, const（コンパイル時定数）
fn luminance(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}
```

> **[DX12]** HLSL との違いのうち、つまずきやすいもの：
> - 型名：`float3` → `vec3f`、`uint2` → `vec2u`、`float4x4` → `mat4x4f`
> - **暗黙の型変換がない**：`f32` と `u32` は混ぜて計算できません。`f32(x)` / `u32(x)` と明示的に変換します。
> - 三項演算子がない：`select(偽の値, 真の値, 条件)`。**引数の順番が HLSL の `cond ? t : f` と逆**です。
> - `target` など、予約語が意外に多い（実際に開発中にこれで 1 回コンパイルが通りませんでした。付録 B 参照）。

## 2.2 頂点バッファなしで三角形を描く

`public/learn/02/tri.wgsl`

```wgsl
struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) color: vec3f,
}

@vertex
fn vs(@builtin(vertex_index) i: u32) -> VOut {
  // 定数配列から頂点を引く（頂点バッファを使わない）
  var p = array<vec2f, 3>(vec2f(0.0, 0.6), vec2f(-0.6, -0.5), vec2f(0.6, -0.5));
  var c = array<vec3f, 3>(vec3f(1, 0.3, 0.2), vec3f(0.2, 1, 0.4), vec3f(0.2, 0.4, 1));
  var o: VOut;
  o.pos = vec4f(p[i], 0.0, 1.0);
  o.color = c[i];
  return o;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  return vec4f(in.color, 1.0);
}
```

`public/learn/02/main.js`（01 章の初期化部分は省略）

```js
const code = await (await fetch('tri.wgsl')).text();
const module = device.createShaderModule({ code });

// コンパイルエラーを自分で表示する（完成品の gpu.js の loadShader も同じことをしている）
const info = await module.getCompilationInfo();
for (const m of info.messages) console[m.type === 'error' ? 'error' : 'warn'](`${m.lineNum}:${m.linePos} ${m.message}`);

const pipeline = device.createRenderPipeline({
  layout: 'auto',
  vertex: { module, entryPoint: 'vs' },          // buffers を書かない = 頂点バッファなし
  fragment: { module, entryPoint: 'fs', targets: [{ format }] },
  primitive: { topology: 'triangle-list' },
});

// フレームごとに
const pass = encoder.beginRenderPass({ colorAttachments: [{ view, loadOp: 'clear', clearValue: [0, 0, 0, 1], storeOp: 'store' }] });
pass.setPipeline(pipeline);
pass.draw(3);
pass.end();
```

> **[DX12]**
> - `createShaderModule` ≒ DXC で HLSL をコンパイルして DXIL を得る処理。WebGPU ではブラウザが実行時にコンパイルします（内部で HLSL → DXIL に変換されます）。
> - `createRenderPipeline` ≒ `CreateGraphicsPipelineState`。`targets[].format` ≒ `RTVFormats[]`、`primitive.topology` ≒ `PrimitiveTopologyType` + `IASetPrimitiveTopology`。
> - `layout: 'auto'` ≒ シェーダのリフレクション情報からルートシグネチャを自動生成するイメージです（DX12 の標準機能ではありません）。
> - `pass.draw(3)` ≒ `DrawInstanced(3, 1, 0, 0)`。
> - `@builtin(vertex_index)` ≒ `SV_VertexID`、`@builtin(position)` ≒ `SV_Position`、フラグメントの `@location(0)` ≒ `SV_Target0`。

**ここが大事**：頂点を「バッファから自動で読ませる」のではなく、`vertex_index` を使って「シェーダが自分で読む」書き方を**頂点プル（vertex pulling）**と呼びます。06 章では、この配列の代わりにストレージバッファから Meshlet の頂点を読みます。

## 2.3 フルスクリーン三角形

ポストプロセスでは「画面の全ピクセルでフラグメントシェーダを 1 回ずつ実行したい」場面がよくあります。四角形（2 枚の三角形）を描くより、**画面をはみ出す大きな三角形 1 枚**を描くほうが効率的です。2 枚の三角形の対角線上ではピクセルが 2 回処理されてしまうからです。

完成品の [final.wgsl](../../public/src/shaders/final.wgsl) の頂点シェーダはこれだけです。

```wgsl
@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));   // (0,0), (2,0), (0,2)
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);             // (-1,-1), (3,-1), (-1,3)
}
```

フラグメントシェーダ側では `@builtin(position)` にピクセル座標（左上が原点、ピクセル中心は +0.5）が入ります。

```wgsl
// 画面サイズは次の章で uniform として渡す。今は定数で代用する
@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let uv = pos.xy / vec2f(1280.0, 720.0);
  return vec4f(uv, 0.0, 1.0);
}
```

> **[DX12]** フラグメントシェーダの `@builtin(position)` ≒ ピクセルシェーダの `SV_Position`。D3D と同じく左上原点で、ピクセル中心は .5 です。
> **⚠ 違い**：OpenGL や Vulkan に慣れている人は Y の向きで混乱しがちですが、**WebGPU の座標系は D3D とほぼ同じ**です（NDC は Y 上向き・Z は 0〜1、テクスチャ UV は左上原点）。DX12 の知識がそのまま使えます。

## 2.4 sRGB とガンマ

`getPreferredCanvasFormat()` は Windows では `bgra8unorm`（**非 sRGB**）を返します。シェーダの出力値がそのまま画面に出るので、線形色空間で計算した値は自分でガンマ補正（sRGB エンコード）する必要があります。完成品では最後のパスで変換しています。

```wgsl
fn toSrgb(c: vec3f) -> vec3f {
  let lo = c * 12.92;
  let hi = 1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3f(0.0031308));
}
```

> **[DX12]** スワップチェーンに `DXGI_FORMAT_B8G8R8A8_UNORM_SRGB` を指定するか、ビューだけ `_SRGB` にして自動変換させる方法に相当します。WebGPU でも `context.configure({ viewFormats: ['bgra8unorm-srgb'] })` で同じことができますが、本作ではトーンマップと一緒にシェーダで行っています。

## チェックポイント

- [ ] 3 色の三角形が表示される
- [ ] フルスクリーン三角形で、左上が黒・右上が赤・左下が緑のグラデーションになる
- [ ] WGSL にわざと文法エラーを入れると、行番号付きでコンソールに出る

次 → [03. リソースとバインディング](03-resources-binding.md)
