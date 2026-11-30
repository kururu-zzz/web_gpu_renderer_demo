# 01. 環境構築・ローカルサーバ・WebGPU 初期化

**この章のゴール**：ブラウザで WebGPU のデバイスを取得し、画面を好きな色で塗りつぶす。

## 1.1 必要なもの

- Node.js 18 以上（`node --version` で確認）
- WebGPU が有効な Chrome / Edge（最近のものなら標準で有効）
- テキストエディタ

> **[DX12]** DX12 で必要な Windows SDK・ビルド環境・デバッグレイヤーの準備に当たるものは、WebGPU では「ブラウザ」だけです。検証レイヤーは常に有効で、エラーは開発者ツールのコンソールに出ます。

## 1.2 なぜローカルサーバが必要か

`file://` でページを開くと、ES モジュール（`import`）、Web Worker、`fetch` でのシェーダ読み込みがブラウザに拒否されます。
そこで、`public/` 以下を配信するだけの小さなサーバを書きます。完成品は [server.mjs](../../server.mjs) です。

要点は次の 4 つです。**ローカル専用でも、最初から安全側に倒して書く**習慣をつけましょう。

```js
const host = '127.0.0.1';             // ① ループバックだけで待ち受ける（LAN から見えない）

// ② Host ヘッダを検査する（DNS リバインディング攻撃の対策）
if (hostHeader !== `localhost:${port}` && hostHeader !== `${host}:${port}`) return deny(403);

// ③ パストラバーサル防止：解決後のパスが public/ の外に出たら拒否
const file = resolve(join(root, path));
if (!file.startsWith(root + sep) || !type) return deny(404);

// ④ CSP：スクリプトは同じオリジンからのみ。インライン <script> も禁止
'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'self'",
```

- ②：悪意のあるサイトが自分のドメインの DNS を `127.0.0.1` に向け直すと、ブラウザ経由でローカルサーバにアクセスできてしまいます。Host ヘッダを確認すればこれを防げます。
- ③：`/../../secret.txt` のような要求で、公開フォルダの外のファイルを読まれないようにします。拡張子もホワイトリスト（`.html .js .css .wgsl`）で制限しています。
- ④：CSP の影響で、**JavaScript は必ず別ファイルに書く**必要があります（インライン `<script>` は動きません）。

起動：

```powershell
node server.mjs
```

## 1.3 練習用ページを作る

完成品とは別に、練習用のフォルダ `public/learn/01/` を作り、2 つのファイルを置きます。

`public/learn/01/index.html`

```html
<!doctype html>
<meta charset="utf-8">
<title>01 clear</title>
<style>html, body { margin: 0; height: 100%; background: #000; } canvas { width: 100%; height: 100%; display: block; }</style>
<canvas id="gfx"></canvas>
<script type="module" src="main.js"></script>
```

`public/learn/01/main.js`

```js
async function main() {
  // ① WebGPU が使えるか
  if (!navigator.gpu) throw new Error('WebGPU 非対応のブラウザです');

  // ② アダプタ（物理 GPU）を取得
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
  if (!adapter) throw new Error('アダプタが見つかりません');
  console.log('GPU:', adapter.info.vendor, adapter.info.architecture);

  // ③ デバイス（論理デバイス）を取得
  const device = await adapter.requestDevice();
  device.lost.then((info) => console.error('device lost:', info.message));

  // ④ キャンバスをスワップチェーンとして設定
  const canvas = document.getElementById('gfx');
  const context = canvas.getContext('webgpu');
  const format = navigator.gpu.getPreferredCanvasFormat();   // Windows では 'bgra8unorm'
  context.configure({ device, format, alphaMode: 'opaque' });

  function frame(t) {
    // ⑤ 表示サイズに合わせてバックバッファの解像度を変える
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(canvas.clientWidth * dpr);
    canvas.height = Math.floor(canvas.clientHeight * dpr);

    // ⑥ コマンドを記録して送信
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: context.getCurrentTexture().createView(),
        loadOp: 'clear',
        clearValue: [0.1, 0.2 + 0.1 * Math.sin(t / 500), 0.4, 1],
        storeOp: 'store',
      }],
    });
    pass.end();
    device.queue.submit([encoder.finish()]);
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}
main().catch((e) => { console.error(e); document.body.textContent = e.message; });
```

ブラウザで `http://localhost:5180/learn/01/index.html` を開くと、青緑色がゆっくり明滅します。

> **[DX12]** 手順ごとの対応：
> - ① `navigator.gpu` ≒ `CreateDXGIFactory2`
> - ② `requestAdapter` ≒ `EnumAdapterByGpuPreference(DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE)`
> - ③ `requestDevice` ≒ `D3D12CreateDevice`。DX12 では、この後にコマンドキュー・アロケータ・フェンスを自分で作ります。WebGPU では `device.queue` が最初から 1 本あり、アロケータとフェンスは表に出てきません。
> - ④ `context.configure` ≒ `CreateSwapChainForHwnd`。`format` は `DXGI_FORMAT_B8G8R8A8_UNORM` に相当します。
> - ⑤ `canvas.width/height` の変更 ≒ `ResizeBuffers`。WebGPU では次の `getCurrentTexture()` から新しいサイズになります。
> - ⑥ `beginRenderPass` の `loadOp: 'clear'` ≒ `ClearRenderTargetView`（または Render Pass API の CLEAR）。`queue.submit` ≒ `ExecuteCommandLists`。
>
> **⚠ 違い**：`Present` を呼ぶ必要はありません。JavaScript のタスクが終わると、ブラウザが自動で表示します。バックバッファを RENDER_TARGET ↔ PRESENT に遷移させるバリアも不要です。

## 1.4 デバイスの「上限（limits）」と「機能（features）」

`requestDevice()` に何も渡さないと、**すべての GPU で動く控えめな上限**でデバイスが作られます。たとえば、1 つのシェーダステージで使えるストレージバッファは 8 個までです。
完成品のカリングシェーダは 9 個使うので、上限を引き上げて要求しています（[main.js](../../public/src/main.js)）。

```js
const features = ['timestamp-query'].filter((f) => adapter.features.has(f));
const device = await adapter.requestDevice({
  requiredFeatures: features,                 // GPU 時間計測（13 章）
  requiredLimits: {
    maxStorageBuffersPerShaderStage: Math.min(10, adapter.limits.maxStorageBuffersPerShaderStage),
    maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,   // 既定は 128MB
    maxBufferSize: adapter.limits.maxBufferSize,
  },
});
```

**原則**：アダプタが対応していない機能を要求すると `requestDevice` が失敗します。必ず `adapter.features.has()` で確かめてから要求してください。

> **[DX12]** `CheckFeatureSupport`（`D3D12_FEATURE_D3D12_OPTIONS` など）で機能レベルやティアを調べるのと同じ考え方です。DX12 のリソースバインディング Tier 3 では「ステージあたりのストレージバッファ数」のような制限はほぼありませんが、WebGPU はモバイル GPU まで動くように既定値を低くしてあります。

## 1.5 エラーの見つけ方

WebGPU のエラーは**例外にならず**、コンソールに出るだけのことが多いです。次の 1 行を入れておきましょう。

```js
device.addEventListener('uncapturederror', (e) => console.error('WebGPU:', e.error.message));
```

検証エラーが起きたコマンドバッファは丸ごと無効になり、画面が真っ黒になったり、前のフレームのまま止まったりします。「何も起きない」ときは、まずコンソールを見てください。

## チェックポイント

- [ ] 画面が明滅する
- [ ] コンソールに GPU の vendor / architecture が出る（RTX 2070 なら `nvidia` / `turing`）
- [ ] ウィンドウを拡大縮小しても表示が崩れない

次 → [02. WGSL とレンダーパイプライン](02-first-triangle.md)
