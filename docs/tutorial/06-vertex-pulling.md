# 06. 頂点プルによるクラスタ描画と G-buffer

**この章のゴール**：GPU 上の「描画すべきクラスタのリスト」から、`drawIndirect` 1 回で全クラスタを描く。

完成品：[gbuffer.wgsl](../../public/src/shaders/gbuffer.wgsl)、[shadow.wgsl](../../public/src/shaders/shadow.wgsl)

## 6.1 発想：1 インスタンス = 1 クラスタ

WebGPU にはメッシュシェーダがないので、次のように「描画命令の形」を工夫します。

```
drawIndirect(vertexCount = 64 × 3 = 192, instanceCount = 見えるクラスタ数)
```

- `instance_index` → 可視リスト `visibleList[ii]` = (インスタンス番号, クラスタ番号)
- `vertex_index` → `tri = vi / 3`、`corner = vi % 3`
- 三角形の数が 64 未満のクラスタでは、余った頂点が `vec4f(0)` を返す。面積ゼロの三角形はラスタライザが捨てる。

```wgsl
@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  let entry = visibleList[ii];                 // (instance, cluster)
  let c = clusters[entry.y];
  let tri = vi / 3u;
  if (tri >= c.triCount) { out.position = vec4f(0.0); return out; }   // 余り
  let packed = triangles[c.triOffset + tri];
  let v = vertices[c.vertexOffset + ((packed >> (8u * (vi % 3u))) & 255u)];
  let inst = instances[entry.x];
  let p = bitcast<vec3f>(v.xyz);                     // 位置は u32 として保存している
  let n = octDecode(unpack2x16snorm(v.w));           // 法線
  let world = inst.pos + quatRotate(inst.rot, p * inst.stretch * inst.scale);
  out.position = frame.viewProj * vec4f(world, 1.0);
  ...
}
```

> **[DX12]** DX12 なら次のように書けます。
> - **Mesh Shader 版**：Amplification Shader でクラスタをカリングし、`DispatchMesh` で生き残ったクラスタ数だけ Mesh Shader を起動。Mesh Shader は `SetMeshOutputCounts(vertCount, triCount)` で**実際の三角形数だけ**出力できる。本作のような「余りの縮退三角形」が出ない。
> - **頂点プル版（本作と同じ）**：`ExecuteIndirect` で `D3D12_DRAW_ARGUMENTS` を使い、頂点シェーダで `SV_VertexID` / `SV_InstanceID` から `StructuredBuffer` を読む。
>
> **⚠ 違い**：WGSL の `instance_index` には `firstInstance` が**含まれます**。HLSL の `SV_InstanceID` には `StartInstanceLocation` が**含まれません**（DX12 では別途ルート定数で渡すのが定番です）。

![三角形表示（4 キー）：三角形 1 枚ごとの色。画面上の三角形の大きさが、距離によらずほぼ揃っていることがわかる（LOD が働いている証拠）](assets/view-triangles.jpg)

### 余りのコスト

クラスタの平均三角形数が 30 なら、頂点シェーダの起動の半分以上は「余り」の処理になります。05 章で小さなクラスタを減らしたのは、この無駄を減らすためでもあります。改良案は付録 B の演習問題にあります（三角形数でバケット分けして、`vertexCount` を 48 / 96 / 192 で描き分ける）。

## 6.2 G-buffer のレイアウト

| ターゲット | フォーマット | 中身 |
|---|---|---|
| 0 | `rgba8unorm` | rgb = アルベド（√ で保存して暗部の精度を稼ぐ）、a = 金属度 |
| 1 | `rgba16float` | rg = 法線（八面体エンコード）、b = 粗さ、a = クリアコート |
| 2 | `rgba16float` | rgb = 発光（HDR）、a = デバッグ用 ID |
| 3 | `rg16float` | 画面空間のモーションベクトル（UV 単位） |
| 深度 | `depth32float` | Reversed-Z |

1 ピクセルあたりの合計バイト数には上限があります（`maxColorAttachmentBytesPerSample` の既定値は 32）。`rgba8unorm` は内部で 8 バイト扱いになるため、8 + 8 + 8 + 4 = 28 で上限内に収まっています。

> **[DX12]** `D3D12_GRAPHICS_PIPELINE_STATE_DESC.RTVFormats[0..3]` に相当します。DX12 には「合計バイト数の上限」の制限はありませんが、帯域を考えると同じくらいの大きさに抑えるのが一般的です。

### モーションベクトル

```wgsl
out.curClip  = frame.viewProjClean * vec4f(world, 1.0);       // ジッタなし・今フレーム
out.prevClip = frame.prevViewProj  * vec4f(prevWorld, 1.0);   // ジッタなし・前フレーム（前の変換で）
// フラグメントで
out.velocity = (cur.xy / cur.w - prev.xy / prev.w) * vec2f(0.5, -0.5);   // NDC → UV
```

**ジッタを入れない行列**で計算するのがポイントです。ジッタ（11 章）を含めると、静止している画面でもモーションベクトルが毎フレーム揺れてしまいます。

## 6.3 パイプラインの設定

```js
device.createRenderPipelineAsync({
  layout: device.createPipelineLayout({ bindGroupLayouts: [lay.geometry, lay.visible] }),
  vertex: { module: gbufM, entryPoint: 'vs' },
  fragment: { module: gbufM, entryPoint: 'fs', targets: [
    { format: 'rgba8unorm' }, { format: 'rgba16float' }, { format: 'rgba16float' }, { format: 'rg16float' }] },
  primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
  depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
});
```

05 章で「閉じたメッシュは外向きに CCW」となるよう向きをそろえてあるので、`cullMode: 'back'` が使えます。

> **[DX12]** **⚠ 違い**：D3D の既定は「時計回りが表」（`FrontCounterClockwise = FALSE`）です。同じメッシュを DX12 で描くときは、`FrontCounterClockwise = TRUE` にするか、インデックスの順番を入れ替えてください。

## 6.4 影の描画も同じ仕組み

[shadow.wgsl](../../public/src/shaders/shadow.wgsl) は、フラグメントシェーダのない深度だけのパスです。同じ頂点プルの仕組みを、ライト視点の行列で実行します。

```wgsl
var clip = lightViewProj * vec4f(world, 1.0);
clip.z = max(clip.z, 0.0);   // "パンケーキ化"：ライトの near より手前の遮蔽物を near に貼り付ける
```

パンケーキ化しておくと、ライトの near 面を狭く取っても、カメラの外にある遮蔽物の影が欠けません。

> **[DX12]** `D3D12_RASTERIZER_DESC.DepthClipEnable = FALSE` でも似たことができます。WebGPU では `unclippedDepth` 機能（オプション）で同様の設定ができますが、使えない環境もあるので、シェーダで直接クランプしています。

## チェックポイント

- [ ] `4` キー（Triangles 表示）で、三角形 1 枚ずつ色が違って見える
- [ ] `5` キー（Normals）で、法線が滑らかにつながっている（八面体エンコードが正しい）
- [ ] `9` キー（Motion vectors）で、カメラ移動中は色が付き、静止すると黒くなる

次 → [07. GPU 駆動カリングと LOD 選択](07-gpu-culling.md)
