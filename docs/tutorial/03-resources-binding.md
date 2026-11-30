# 03. リソースとバインディング・数学・カメラ

**この章のゴール**：uniform バッファでカメラ行列を渡して、回転する立方体を描く。合わせて、完成品で使うバインディングの仕組み（明示的なレイアウト）と、行列の約束事（列優先・Reversed-Z）を固める。

## 3.1 バッファを作って書き込む

```js
const buffer = device.createBuffer({
  size: 64,                                                  // バイト数。4 の倍数にする
  usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,   // 用途を最初に宣言する
});
device.queue.writeBuffer(buffer, 0, new Float32Array(16));   // CPU → GPU
```

- `usage` は**作成時に決める**もので、後から変えられません。宣言していない用途に使うと検証エラーになります（実際に開発中、デバッグ用のコピー元にしようとして `COPY_SRC` が足りないエラーを出しました）。
- `writeBuffer` は「キューの次の submit の前に書き込まれる」ことが保証されます。同じフレームで書いて、すぐ使えます。

> **[DX12]** `usage` は、どのヒープに置くか・どのビューを作れるかを決める情報で、`D3D12_HEAP_TYPE` と `D3D12_RESOURCE_FLAGS`（`ALLOW_UNORDERED_ACCESS` など）を合わせたものに近いです。
> `writeBuffer` ≒ 「UPLOAD ヒープのステージングバッファへ `Map`/`memcpy` → `CopyBufferRegion` → バリア」までをまとめた操作です。DX12 で書くと数十行かかる処理が 1 行で済みます。

## 3.2 バインドグループの 3 層構造

シェーダからリソースを見えるようにするには、3 つのオブジェクトが必要です。

```
GPUBindGroupLayout   「binding 0 は uniform、1 は読み取り専用ストレージ…」という型の宣言
GPUPipelineLayout    パイプラインが使うレイアウトの配列（group 0, 1, 2, 3）
GPUBindGroup         レイアウトに実際のバッファやテクスチャをはめ込んだもの
```

WGSL 側では `@group(g) @binding(b)` で場所を指定します。

```wgsl
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> instances: array<Instance>;
@group(1) @binding(0) var<storage, read> visibleList: array<vec2u>;
```

> **[DX12]** 対応関係は次のとおりです。
> - `GPUPipelineLayout` ≒ **ルートシグネチャ**
> - `GPUBindGroupLayout` ≒ ルートシグネチャ内の **ディスクリプタテーブルの範囲定義**（`D3D12_DESCRIPTOR_RANGE`）
> - `GPUBindGroup` ≒ ディスクリプタヒープ上に並べた **ディスクリプタの実体**
> - `setBindGroup(1, g)` ≒ `SetGraphicsRootDescriptorTable(1, gpuHandle)`
> - `@group(g) @binding(b)` ≒ `register(t/u/b N, space g)`
>
> `var<uniform>` は CBV、`var<storage, read>` は SRV（StructuredBuffer）、`var<storage, read_write>` は UAV です。
> **頻繁に切り替えるものを大きい group 番号に置く**のが定石です（group 0 = フレーム共通、group 1 = パスごと）。ルートシグネチャの設計と同じ考え方です。

### `layout: 'auto'` を使わない理由

`layout: 'auto'` は便利ですが、**そのエントリポイントが実際に使っているバインディングだけ**をレイアウトに入れます。
そのため、「あるパイプラインでは binding 3 を使うが、別のパイプラインでは使わない」場合、同じバインドグループを使い回せません。
完成品では、短い記法で明示的にレイアウトを作るヘルパを書きました（[gpu.js](../../public/src/render/gpu.js)）。

```js
// spec: { binding番号: 型 }
//   u=uniform, r=読み取りストレージ, w=読み書きストレージ, f=float テクスチャ, uf=フィルタ不可 float,
//   d=深度, da=深度配列, f3=3D, s=サンプラ, sc=比較サンプラ, 'st:rgba16float'=ストレージテクスチャ
export function createLayout(device, visibility, spec) {
  const entries = Object.entries(spec).map(([binding, type]) => {
    const e = { binding: Number(binding), visibility };
    if (type === 'u') e.buffer = { type: 'uniform' };
    else if (type === 'r') e.buffer = { type: 'read-only-storage' };
    else if (type === 'w') e.buffer = { type: 'storage' };
    // ...（テクスチャ・サンプラも同様）
    return e;
  });
  return device.createBindGroupLayout({ entries });
}

// 使い方
const layout = createLayout(device, GPUShaderStage.COMPUTE, { 0: 'u', 1: 'r', 2: 'w' });
```

明示的なレイアウトなら、シェーダが使っていないバインディングがレイアウトに含まれていても問題ありません。

> **[DX12]** `visibility` ≒ `D3D12_SHADER_VISIBILITY`。
> **⚠ 違い**：WebGPU では、読み書きストレージ（UAV）を**頂点シェーダから見えるようにできません**。そのため、描画用のレイアウトでは読み取り専用（`r`）だけを使っています。

### フィルタ可能かどうか

`r32float` のテクスチャは、多くの GPU で線形フィルタリングできません。WebGPU ではこれを型で区別し、`sampleType: 'unfilterable-float'` と宣言します。完成品では HZB や AO（どちらも `r32float`）を `uf` で宣言し、`textureLoad` だけで読んでいます。

## 3.3 uniform のメモリレイアウト

WGSL の uniform では、`vec3f` が 16 バイト境界に揃えられるなど、HLSL の cbuffer パッキングに似た規則があります。
完成品では、**すべてを `mat4x4f` と `vec4f` で並べる**ことで、この問題を避けています（[common.wgsl](../../public/src/shaders/common.wgsl) の `Frame`）。

```wgsl
struct Frame {
  viewProj: mat4x4f,        // ジッタあり（11 章）
  viewProjClean: mat4x4f,   // ジッタなし
  // ...合計 9 個の行列
  camPos: vec4f,            // xyz = 位置、w = 時刻（余った成分に別の値を詰める）
  sizes: vec4f,             // 描画解像度 wh, 出力解像度 wh
  // ...
}
```

JS 側は `Float32Array(188)` に決まったオフセットで値を書くだけです（[renderer.js](../../public/src/render/renderer.js) の `render()` 内 `f.set(...)`）。

> **[DX12]** cbuffer の 16 バイト境界規則とほぼ同じ発想です。HLSL で `float3` の直後に `float` を詰めるテクニックは WGSL でも有効ですが、`vec4f` に統一するほうが間違いにくいです。

## 3.4 行列の約束事

[math.js](../../public/src/core/math.js) の約束事：

1. **列優先（column-major）**で `Float32Array(16)` に格納する。WGSL の `mat4x4f` と同じ並びなので、そのまま `writeBuffer` できる。
2. 右手座標系。カメラは **-Z 方向**を向く。
3. 変換は `clip = proj * view * world`（行列を左から掛ける）。

```js
export function mul(a, b, out = new Float32Array(16)) {
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++)
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return out;
}
```

> **[DX12]** **⚠ 違い**：DirectXMath（`XMMATRIX`）は**行優先・行ベクトル**（`v * M`）で、左手座標系がよく使われます。DirectXMath の行列をそのまま HLSL に送るときは、`XMMatrixTranspose` してから送るか、HLSL で `mul(v, M)` と書きます。本作の行列は最初から WGSL の並びなので、転置は不要です。

### Reversed-Z・遠方無限の射影行列

```js
// depth = near / viewDistance   （手前 = 1、無限遠 = 0）
export function perspectiveReverseZ(fovY, aspect, near) {
  const f = 1 / Math.tan(fovY / 2);
  return new Float32Array([f / aspect, 0, 0, 0,  0, f, 0, 0,  0, 0, 0, -1,  0, 0, near, 0]);
}
```

- 浮動小数点は 0 付近ほど精度が高いので、遠くを 0 に割り当てると、遠景の深度精度が大きく改善します。
- far を無限にすると、遠くの山が切れる心配がありません。
- 深度テストは `depthCompare: 'greater'`、クリア値は **0** にします。
- 深度からビュー空間の距離への戻し方は `viewZ = near / depth` だけで済みます。この式は SSAO・SSR・DoF などで何度も使います。

> **[DX12]** DX12 でもまったく同じテクニックが使えます（`D3D12_COMPARISON_FUNC_GREATER`、クリア値 0、`DXGI_FORMAT_D32_FLOAT`）。NDC の Z が 0〜1 なのも D3D と同じです。

## 3.5 練習：回転する立方体

ここまでの知識で、次の流れを自分で書いてみてください（答えは完成品の部品にあります）。

1. 立方体の 36 頂点（位置 + 色）を `Float32Array` で作り、`STORAGE` バッファに入れる。
2. WGSL で `var<storage, read> verts: array<vec4f>` として読み、`vertex_index` で引く（頂点プル）。
3. `viewProj` を uniform で渡す。`lookAt` と `perspectiveReverseZ` は `math.js` から import する。
4. 深度テクスチャ（`depth32float`）を作り、`depthStencilAttachment` に `depthClearValue: 0`、パイプラインに `depthCompare: 'greater'` を設定する。

```js
import { mul, lookAt, perspectiveReverseZ } from '../../src/core/math.js';
const view = lookAt([Math.sin(t) * 4, 2, Math.cos(t) * 4], [0, 0, 0]);
const proj = perspectiveReverseZ(Math.PI / 3, canvas.width / canvas.height, 0.1);
device.queue.writeBuffer(uniform, 0, mul(proj, view));
```

## 3.6 カメラ

完成品の [camera.js](../../public/src/scene/camera.js) には、次の 2 つのモードがあります。

- **シネマティック**：キーフレーム（位置・注視点・画角・秒数）を Catmull-Rom スプラインで補間します。区間の境目で止まらないよう、`smoothstep` と線形を混ぜたイージングにしています。
- **フリー**：ドラッグで yaw/pitch を変え、WASD/QE で移動します。

モードを切り替えた瞬間は前フレームと無関係な画になるので、`cut` フラグを立てます。これは TAAU の履歴をリセットするために使います（11 章）。

## チェックポイント

- [ ] 立方体が回転し、奥の面が手前の面を隠さない（深度テストが効いている）
- [ ] `depthCompare` を `'less'` に変えると何も映らなくなる理由を説明できる
- [ ] `layout: 'auto'` で作った 2 つのパイプラインの間で、バインドグループを共有できない理由を説明できる

次 → [04. 手続きメッシュの生成](04-procedural-mesh.md)
