# 13. 計測とデバッグ：実際に起きた性能問題の解決記録

**この章のゴール**：GPU の時間をパスごとに測る。その数字を手がかりに、実際にあった「影が 6.8 ms かかる」問題を 0.6 ms まで直した過程をたどる。

## 13.1 GPU タイムスタンプ

```js
// デバイス作成時に 'timestamp-query' 機能を要求しておく
const querySet = device.createQuerySet({ type: 'timestamp', count: passCount * 2 });

// パスの開始・終了時に書き込ませる
encoder.beginComputePass({
  timestampWrites: { querySet, beginningOfPassWriteIndex: i * 2, endOfPassWriteIndex: i * 2 + 1 },
});

// フレームの最後に、結果をバッファに解決 → 読み戻し用バッファにコピー
encoder.resolveQuerySet(querySet, 0, passCount * 2, resolveBuffer, 0);
encoder.copyBufferToBuffer(resolveBuffer, 0, readback, 0, passCount * 16);
```

複数のパスをまとめて 1 つの区間として測りたいときは、最初のパスに `beginningOfPassWriteIndex` だけ、最後のパスに `endOfPassWriteIndex` だけを書きます（Geometry、Shadows、Post FX）。

> **[DX12]** `ID3D12QueryHeap`（TIMESTAMP）+ `EndQuery` + `ResolveQueryData` と同じ仕組みです。
> **⚠ 違い**：WebGPU の値は**ナノ秒**で返ってきます（DX12 は tick で、`GetTimestampFrequency` で割る必要があります）。また、ブラウザによっては、セキュリティのために精度を丸めることがあります。

## 13.2 読み戻しは非同期で、待たない

```js
readback.mapAsync(GPUMapMode.READ).then(() => {
  const q = new BigUint64Array(readback.getMappedRange(), 0, passCount * 2);
  // ...
  readback.unmap();
  pool.push(readback);    // 使い回す
});
```

- **フレームを止めて待たない**ことが重要です。結果は数フレーム遅れて届きますが、表示用には十分です。
- 読み戻し用バッファはプールで使い回します。マップ中のものが 4 つを超えたら、そのフレームは読み戻しを省略します（バッファが無限に増えるのを防ぐ）。
- 同じ読み戻しバッファに、カリングの統計（メイン視点と影 3 カスケード、各 16 個の u32）も一緒にコピーしています。

> **[DX12]** READBACK ヒープへの `CopyBufferRegion` + フェンスを待ってから `Map`、と同じ流れです。WebGPU ではフェンスの代わりに `mapAsync` の Promise が「GPU が終わった」ことを教えてくれます。

## 13.3 事件簿：影が 6.8 ms かかる

### 症状

最初の版では、GPU パスの内訳がこうなっていました（描画解像度 683×512）。

```
Culling 1.18 / Geometry 2.42 / Shadow maps 5.64〜6.75 / Volumetrics 0.59 / Lighting 0.33 / TAAU 0.20 / Post 0.85
```

### 調査 1：数を数える

カリングの統計をカスケードごとに読み戻しました。

```
c2: inst 3106  lodSel 833,278  drawn 711,999（容量 131,072 で溢れている）  tris 592,563
```

「クラスタ 1 個あたり平均 4.5 三角形」という異常な数字が出ました。描画コストはクラスタ数 × 192 頂点で決まるので、中身のないクラスタが大量にあると、それだけ遅くなります。

### 調査 2：DAG を Node で検査する

レベルごとのクラスタ数と平均三角形数を出力しました（05 章のテストを拡張）。

```
rockA  cut@0.1  L0: 35 クラスタ, 三角形数 1,1,1,1,1,1,1,1,1,1,2,2,...
```

どのレベルにも **1〜6 三角形のクラスタ**が残っていました。原因は 05 章 5.4 節で説明した「取り残された小さなグループ」です。

### 対策 1：DAG 構築の修正

小さなグループを隣に吸収させ、進みが悪ければグループを大きくし、残りが少なければ 1 グループにまとめました。

```
岩・しきい値 0.1：196 クラスタ・2,130 三角形 → 3 クラスタ・170 三角形
```

### 対策 2：影の LOD をメインカメラで選ぶ

正射影の影では、カメラからの距離を使わずに LOD を選んでいました（`error × lodK` だけ）。その結果、**150 m 先の巨大な岩にも 7 cm 単位の細かさ**を要求していました。
しかし、影の細部が画面上で 1 ピクセルより小さければ見えません。そこで、影のカリングでも**メインカメラの位置と lodK を使って、透視投影の距離で** LOD を選ぶようにしました（しきい値は 2 px）。

```js
this.writeCullView(v, v.data, v.flags, {
  occView: c.vp, planes: pl, camPos: state.camera.pos, lodK, threshold: state.lodError * 2,
  ortho: false, ...
});
```

### 結果

| パス | 修正前 | 修正後 |
|---|---|---|
| Culling | 1.18 ms | 0.33 ms |
| Geometry + HZB | 2.42 ms | 1.11 ms |
| **Shadow maps** | **6.75 ms** | **0.59 ms** |
| GPU 合計 | 約 11 ms | **約 4.0 ms** |

**教訓**：

1. 時間だけでなく「数」を測る（クラスタ数・三角形数・1 個あたりの三角形数）。
2. GPU で起きている問題でも、原因はデータ（DAG）側にあることが多い。データの検証は Node の単体テストで行うと速い。
3. 「その細かさは画面に出るか？」を常に問う。

## 13.4 開発中の注意：非表示タブは測れない

ブラウザのタブやペインが非表示だと、`requestAnimationFrame` の呼び出しが大きく間引かれます（実際に 1 秒あたり 2〜3 回まで落ちました）。FPS の表示は意味を失いますが、**GPU タイムスタンプは各パスの実時間なので信頼できます**。性能は GPU 時間で判断しましょう。

## 13.5 HUD の数字の意味

![完成品の HUD（1920×1080 出力、Quality）。右上がパスごとの GPU 時間、左下がジオメトリの統計](assets/hud.jpg)

| 表示 | 意味 |
|---|---|
| triangles drawn | 実際に描画したクラスタの三角形数の合計（フェーズ 1 + 2） |
| source triangles | 全インスタンスが元のポリゴン数で描かれたと仮定した合計（約 3.9〜5 億） |
| Drawn / Occluded / Back-facing / Off-screen | LOD で選ばれたクラスタのうち、それぞれで処理されたものの割合 |
| GPU passes | 13.1 節のタイムスタンプ |

## チェックポイント

- [ ] LOD error を変えながら、GPU 時間の内訳がどう変わるかを表にまとめる
- [ ] 影の LOD をわざと正射影（`ortho: true`, `lodK: SHADOW_RES / (2 * radius)`）に戻し、Shadow maps の時間が増えることを再現する

次 → [付録 B：ハマりどころ集と演習問題](B-pitfalls.md)
