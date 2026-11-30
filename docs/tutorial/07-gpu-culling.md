# 07. GPU 駆動カリングと LOD 選択

**この章のゴール**：CPU を一切介さずに、約 5,100 インスタンス × 数千クラスタの中から「今描くべきクラスタ」を GPU で選び出し、06 章の `drawIndirect` に渡す。

完成品：[cull.wgsl](../../public/src/shaders/cull.wgsl)、[renderer.js](../../public/src/render/renderer.js) の「Culling」部分

## 7.1 3 段構えのパイプライン

```
instanceCull   1 スレッド = 1 インスタンス
   ├ インスタンス全体の球でフラスタム判定
   ├ LOD DAG を二分探索 → 「選ばれうるクラスタ」の先頭からの範囲を求める
   └ その範囲を 64 個ずつの「チャンク」に切って書き出す → chunkArgs.x に個数を atomicMax
        ↓ dispatchWorkgroupsIndirect(chunkArgs)
clusterCull    1 ワークグループ = 1 チャンク、1 スレッド = 1 クラスタ
   ├ LOD カット判定（05 章の条件）
   ├ フラスタム判定 / 法線コーン判定
   ├ HZB オクルージョン判定（08 章）→ 隠れていたら retest リストへ
   └ 生き残ったら visibleList に追加 → drawArgs.instanceCount++
        ↓ drawIndirect(drawArgs)
G-buffer 描画
```

**なぜ 2 段に分けるのか**：インスタンスごとにクラスタの数が大きく違うからです（スラブは数個、ヒーローは数万個）。1 スレッドが 1 インスタンスのクラスタを全部ループで調べると、ヒーローを担当したスレッドだけが極端に遅くなります。チャンクに切れば、仕事がワークグループ全体に均等に配られます。

> **[DX12]** `dispatchWorkgroupsIndirect` ≒ `ExecuteIndirect` + `D3D12_INDIRECT_ARGUMENT_TYPE_DISPATCH`。前のディスパッチが書いた引数で次のディスパッチを起動する、という GPU 駆動の基本形です。DX12 Ultimate なら **Work Graphs** でこの連鎖をもっと素直に書けますが、WebGPU にはありません。

## 7.2 LOD の二分探索（instanceCull）

05 章で、クラスタを**親の誤差の降順**に並べました。インスタンスにとって「最も有利な距離」（カメラにいちばん近い点）で考えると、次のことが言えます。

```
parentError <= minError のクラスタは、絶対に選ばれない
（親の投影誤差がしきい値を超えることがないため）
minError = しきい値 × 最小距離 / (scale × lodK)
```

降順に並んでいるので、選ばれうるのは**先頭からの連続範囲**です。その境界は二分探索で求まります。

```wgsl
var lo = 0u; var hi = mesh.clusterCount;
while (lo < hi) {
  let mid = (lo + hi) / 2u;
  if (clusters[mesh.clusterStart + mid].parentError > minError) { lo = mid + 1u; } else { hi = mid; }
}
// [0, lo) を 64 個ずつのチャンクに切って書き出す
```

遠い岩では `lo` は数個〜十数個にしかなりません。数千個あるクラスタのほとんどを、1 回も触らずに済みます。

## 7.3 クラスタ判定（clusterCull）

```wgsl
// ① LOD カット：自分は十分細かく、親は粗すぎる
if (projectedError(inst, c.selfSphere,   c.selfError,   s) >  T) { return; }
if (projectedError(inst, c.parentSphere, c.parentError, s) <= T) { return; }

// ② フラスタム：6 平面と球
if (!sphereInFrustum(center, radius)) { return; }

// ③ 法線コーン：クラスタ内の全三角形が裏向きなら捨てる
if (dot(toCluster, axis) >= c.cone.w * length(toCluster) + radius) { return; }

// ④ HZB オクルージョン（08 章）
```

- しきい値 `T` は UI の「LOD error (px)」です（既定 1.0 ピクセル）。0.25 にすると描画三角形数が数倍に増え、8 にすると粗さがはっきり見えます。比べてみてください。
- 法線コーンは、軸ごとの伸縮（`stretch`）があると法線が歪むので、均等スケールのインスタンスにだけ使います。

## 7.4 atomic で可視リストに追加する

```wgsl
fn emitVisible(entry: vec2u, triCount: u32) {
  let slot = atomicAdd(&drawArgs.instanceCount, 1u);    // drawIndirect の引数を直接数える
  if (slot < arrayLength(&visibleList)) {
    visibleList[slot] = entry;
    atomicAdd(&stats[7], triCount);
  } else {
    atomicSub(&drawArgs.instanceCount, 1u);             // 容量オーバー：取り消す
  }
}
```

`drawArgs` は `[vertexCount=192, instanceCount, firstVertex=0, firstInstance=0]` の 16 バイトです。毎フレーム `writeBuffer` で `[192, 0, 0, 0]` にリセットします。

> **[DX12]** `atomicAdd` ≒ `InterlockedAdd`。DX12 では、カウンタ付き UAV（`AppendStructuredBuffer` と隠しカウンタ）を使う手もあります。描画引数バッファを UAV として書いた後、`ExecuteIndirect` で使う前に `UNORDERED_ACCESS → INDIRECT_ARGUMENT` のバリアが必要です。**WebGPU ではこのバリアは自動**です。

## 7.5 WebGPU 特有の落とし穴：使用スコープの衝突

最初の設計では、すべてのバッファを 1 つのバインドグループに入れようとしました。しかし、それでは動きません。

```
clusterCull をディスパッチする時点で：
  chunkArgs は「indirect 引数」として使われる
  同時に、バインドグループの中で「read_write ストレージ」としても見えている
  → 同じディスパッチの中で、書き込み可能な使い方と別の使い方が重なる → 検証エラー
```

コンピュートパスの使用スコープは**ディスパッチ単位**で、**バインドされているリソースはシェーダが実際に使うかどうかに関係なく**数えられます。
そこで、group 1 をエントリポイントごとに分けました。

| エントリポイント | group 1 の中身 |
|---|---|
| `instanceCull` | chunksOut(書), chunkArgs(書), stats(書) |
| `clusterCull` | chunksIn(**読**), visibleList(書), drawArgs(書), stats, retest(書), retestArgs(書) |
| `retestCull` | retestIn(**読**), visibleList2(書), drawArgs2(書), stats |

`clusterCull` が indirect で起動されるときに使う `chunkArgs` は、`clusterCull` のバインドグループに入れないことがポイントです。

> **[DX12]** DX12 では、同じリソースを同時に INDIRECT_ARGUMENT 状態と UNORDERED_ACCESS 状態にはできません。必ずバリアで遷移させます。WebGPU はこの遷移を自動で行う代わりに、「1 つのスコープの中で矛盾した使い方をしていないか」を厳しく検証している、と考えるとわかりやすいです。

## 7.6 1 つのパスで 4 視点ぶん

同じパイプラインを、メイン視点と影の 3 カスケードの計 4 回、別々の uniform と出力バッファで実行します（`[mv, ...this.shadowViews]` のループ）。

影の LOD を選ぶときの注意点は 13 章の「性能問題の記録」で詳しく扱います。結論は、**影の LOD もメインカメラからの距離で選ぶ**、です。

## 7.7 カメラ用の uniform（CullView）

```wgsl
struct CullView {
  occView: mat4x4f,         // オクルージョン判定に使うビュー行列（フェーズ 1 では前フレームのもの）
  planes: array<vec4f, 6>,  // フラスタム平面（Gribb/Hartmann 法で viewProj から抽出）
  camPos: vec4f,            // xyz, w = lodK（距離 1 での 1 ワールド単位あたりのピクセル数）
  params: vec4f,            // しきい値 px, near, 正射影か, インスタンス数
  proj: vec4f,              // p00, p11, HZB の幅, 高さ
  flags: vec4u,             // フラスタム, コーン, オクルージョン, 前フレームの変換を使う
}
```

`lodK = proj[5] × 描画高さ / 2` です。`proj[5]` は `1 / tan(fov/2)` なので、「距離 1 の位置で、1 ワールド単位が何ピクセルに映るか」を表します。

## チェックポイント

- [ ] HUD の「Clusters tested」が数万程度に収まっている。全インスタンスの全クラスタを調べた場合は数百万になるので、二分探索で 2 桁近く絞れていることになる
- [ ] LOD error を 0.25 / 1 / 4 に変えて、描画三角形数と GPU 時間の変化を記録する
- [ ] `chunkArgs` を `clusterCull` のバインドグループに入れると、どんなエラーが出るか確かめる

次 → [08. HZB と 2 フェーズ・オクルージョンカリング](08-hzb-occlusion.md)
