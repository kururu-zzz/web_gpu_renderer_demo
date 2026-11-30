# 付録 A：WebGPU ⇔ DirectX 12 対応表

本文中の **[DX12]** 注釈をまとめたものです。「≒」は役割がほぼ同じもの、「—」は対応物がないものです。

## オブジェクト

| WebGPU | DX12 | 補足 |
|---|---|---|
| `navigator.gpu` | `IDXGIFactory` | アダプタを列挙する入り口 |
| `GPUAdapter` | `IDXGIAdapter` | 物理 GPU。`adapter.limits` / `features` で能力を調べる |
| `GPUDevice` | `ID3D12Device` | リソースやパイプラインを作る |
| `GPUQueue` | `ID3D12CommandQueue`（DIRECT） | WebGPU のキューは 1 本だけ。非同期コンピュート・コピーキューはない |
| `GPUCommandEncoder` | `ID3D12GraphicsCommandList` + `ID3D12CommandAllocator` | 使い捨て。アロケータの Reset や再利用の管理は不要 |
| `GPUCommandBuffer` / `queue.submit()` | `Close()` 済みコマンドリスト / `ExecuteCommandLists` | |
| （なし） | `ID3D12Fence` | WebGPU は同期を内部で行う。待ちたいときは `mapAsync` か `queue.onSubmittedWorkDone()` |
| `GPURenderPassEncoder` | `BeginRenderPass` 〜 `EndRenderPass`（または `OMSetRenderTargets` + Clear） | `loadOp: 'clear'` ≒ `D3D12_RENDER_PASS_BEGINNING_ACCESS_TYPE_CLEAR` |
| `GPUComputePassEncoder` | コンピュート用の `SetPipelineState` + `Dispatch` の並び | |
| `GPURenderPipeline` | グラフィックス PSO（`D3D12_GRAPHICS_PIPELINE_STATE_DESC`） | ブレンド・深度・ラスタライザ・RT フォーマットをすべて含む |
| `GPUComputePipeline` | コンピュート PSO | |
| `createRenderPipelineAsync` | ワーカースレッドでの PSO 作成 | PSO キャッシュに相当する仕組みはブラウザが持つ |
| `GPUPipelineLayout` | ルートシグネチャ | バインドグループレイアウトの配列 |
| `GPUBindGroupLayout` | ルートシグネチャ内のディスクリプタテーブルの範囲定義 | |
| `GPUBindGroup` | ディスクリプタヒープ上のテーブル（の中身） | 作成後は変更不可 |
| `setBindGroup(i, g)` | `SetGraphicsRootDescriptorTable(i, handle)` | |
| （なし） | ルート定数 / ルート CBV | WebGPU に push constant はまだない。小さな uniform バッファを使う |
| `GPUBuffer` | `ID3D12Resource`（バッファ） | ヒープ種別は usage から実装が選ぶ |
| `GPUTexture` | `ID3D12Resource`（テクスチャ） | |
| `GPUTextureView` | SRV / RTV / DSV / UAV ディスクリプタ | 使い道ごとにディスクリプタを作る必要はない。同じビューを渡せばよい |
| `GPUSampler` | サンプラー（静的サンプラーまたはサンプラーヒープ） | |
| `GPUQuerySet`（timestamp） | `ID3D12QueryHeap`（`D3D12_QUERY_HEAP_TYPE_TIMESTAMP`） | WebGPU は**ナノ秒**で返す。DX12 は tick（`GetTimestampFrequency` で換算） |
| `resolveQuerySet` | `ResolveQueryData` | |
| `GPUCanvasContext` + `configure` | `IDXGISwapChain` | `getCurrentTexture()` ≒ `GetBuffer(GetCurrentBackBufferIndex())`。Present は自動 |
| `device.lost` | `DXGI_ERROR_DEVICE_REMOVED` | |
| `uncapturederror` イベント | デバッグレイヤーのメッセージ | WebGPU の検証は常に有効 |

## リソースの使い方（usage / state）

| WebGPU usage | DX12 での状態・ビュー |
|---|---|
| `UNIFORM` | CBV / `D3D12_RESOURCE_STATE_VERTEX_AND_CONSTANT_BUFFER` |
| `STORAGE`（read-only で bind） | SRV（`StructuredBuffer` / `ByteAddressBuffer`） |
| `STORAGE`（read_write で bind） | UAV（`RWStructuredBuffer`） / `UNORDERED_ACCESS` |
| `INDIRECT` | `D3D12_RESOURCE_STATE_INDIRECT_ARGUMENT` |
| `COPY_SRC` / `COPY_DST` | `COPY_SOURCE` / `COPY_DEST` |
| `MAP_READ` | READBACK ヒープ |
| `queue.writeBuffer` | UPLOAD ヒープへ書いて `CopyBufferRegion`（実装がやってくれる） |
| `TEXTURE_BINDING` | SRV / `PIXEL_SHADER_RESOURCE` など |
| `STORAGE_BINDING` | テクスチャ UAV（`RWTexture2D`） |
| `RENDER_ATTACHMENT` | RTV / DSV / `RENDER_TARGET`, `DEPTH_WRITE` |

**⚠ 違い**：DX12 では状態遷移を `ResourceBarrier` で明示し、同じ UAV に連続して書き込むディスパッチの間には UAV バリアを入れます。WebGPU ではこれをすべて実装が行います。その代わりに「使用スコープ」のルールがあります。

- レンダーパス：**パス全体**が 1 つのスコープ
- コンピュートパス：**ディスパッチ 1 回**が 1 つのスコープ

1 つのスコープの中で、同じリソースを「書き込み可能な使い方」と「別の使い方」で同時に使うと検証エラーです。

## 描画・ディスパッチ

| WebGPU | DX12 |
|---|---|
| `draw(vertexCount, instanceCount, firstVertex, firstInstance)` | `DrawInstanced(VertexCountPerInstance, InstanceCount, StartVertexLocation, StartInstanceLocation)` |
| `drawIndirect(buf, offset)`（引数 4×u32） | `ExecuteIndirect` + `D3D12_INDIRECT_ARGUMENT_TYPE_DRAW`（`D3D12_DRAW_ARGUMENTS` と同じ並び） |
| `dispatchWorkgroups(x, y, z)` | `Dispatch(x, y, z)` |
| `dispatchWorkgroupsIndirect(buf, offset)` | `ExecuteIndirect` + `D3D12_DISPATCH_ARGUMENTS` |
| — | Mesh / Amplification Shader（`DispatchMesh`） |
| — | `ExecuteIndirect` のカウントバッファ（multi-draw indirect） |

## シェーダ言語（WGSL ⇔ HLSL）

| WGSL | HLSL |
|---|---|
| `@group(g) @binding(b)` | `register(xN, spaceM)` |
| `var<uniform> u: T` | `ConstantBuffer<T>` / `cbuffer` |
| `var<storage, read> a: array<T>` | `StructuredBuffer<T>` |
| `var<storage, read_write> a: array<T>` | `RWStructuredBuffer<T>` |
| `texture_2d<f32>` | `Texture2D<float4>` |
| `texture_depth_2d` | `Texture2D<float>`（深度 SRV） |
| `texture_storage_2d<rgba16float, write>` | `RWTexture2D<float4>` |
| `sampler` / `sampler_comparison` | `SamplerState` / `SamplerComparisonState` |
| `textureSampleLevel(t, s, uv, lod)` | `t.SampleLevel(s, uv, lod)` |
| `textureLoad(t, xy, mip)` | `t.Load(int3(xy, mip))` |
| `textureStore(t, xy, v)` | `t[xy] = v` |
| `textureSampleCompareLevel(t, s, uv, ref)` | `t.SampleCmpLevelZero(s, uv, ref)` |
| `textureDimensions(t, mip)` / `textureNumLevels(t)` | `t.GetDimensions(...)` |
| `@compute @workgroup_size(8, 8)` | `[numthreads(8, 8, 1)]` |
| `var<workgroup> x: T` | `groupshared T x` |
| `workgroupBarrier()` | `GroupMemoryBarrierWithGroupSync()` |
| `atomicAdd(&a, v)` | `InterlockedAdd(a, v)` |
| `atomicMax` / `atomicSub` | `InterlockedMax` / `InterlockedAdd(a, -v)` |
| `@builtin(global_invocation_id)` | `SV_DispatchThreadID` |
| `@builtin(workgroup_id)` | `SV_GroupID` |
| `@builtin(local_invocation_index)` | `SV_GroupIndex` |
| `@builtin(vertex_index)` | `SV_VertexID` |
| `@builtin(instance_index)` | `SV_InstanceID` **⚠ WGSL は `firstInstance` を含む。HLSL の `SV_InstanceID` は含まない** |
| `@builtin(position)` | `SV_Position` |
| `@location(n)`（フラグメント出力） | `SV_Target n` |
| `@interpolate(flat)` | `nointerpolation` |
| `dpdx` / `dpdy` / `fwidth` | `ddx` / `ddy` / `fwidth` |
| `bitcast<f32>(u)` | `asfloat(u)` |
| `unpack2x16snorm` | 手書き（`f16tof32` などで代用） |
| `select(f, t, cond)` | `cond ? t : f` **⚠ 引数の順番に注意** |
| `mat4x4f` は列優先、`M * v` | `float4x4` + `mul(M, v)`（column_major の場合） |
| subgroups 機能 | Wave 組み込み関数（`WaveActiveSum` など） |

## 座標系とフォーマット

| 項目 | WebGPU | DX12 |
|---|---|---|
| NDC の Y | 上が +1 | 上が +1（同じ） |
| NDC の Z | 0〜1 | 0〜1（同じ） |
| テクスチャ UV の原点 | 左上 | 左上（同じ） |
| 表面の向きのデフォルト | `frontFace: 'ccw'` | `FrontCounterClockwise = FALSE`（時計回りが表）**⚠ 逆** |
| 行列の格納 | WGSL は列優先 | DirectXMath（`XMMATRIX`）は行優先・行ベクトル規約。アップロード時に転置するか `mul(v, M)` |

| WebGPU フォーマット | DXGI |
|---|---|
| `rgba8unorm` | `DXGI_FORMAT_R8G8B8A8_UNORM` |
| `bgra8unorm` | `DXGI_FORMAT_B8G8R8A8_UNORM` |
| `rgba16float` | `DXGI_FORMAT_R16G16B16A16_FLOAT` |
| `rg16float` | `DXGI_FORMAT_R16G16_FLOAT` |
| `r32float` | `DXGI_FORMAT_R32_FLOAT` |
| `depth32float` | `DXGI_FORMAT_D32_FLOAT` |
| `rg11b10ufloat` | `DXGI_FORMAT_R11G11B10_FLOAT`（WebGPU では storage 書き込み不可） |
