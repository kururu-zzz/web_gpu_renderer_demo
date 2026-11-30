// Frame graph (in submission order):
//   Culling      instance cull + LOD prefix search -> cluster cull (main phase 1 + 3 shadow cascades)
//   Geometry     G-buffer phase 1 -> HZB -> occlusion re-test -> G-buffer phase 2 -> HZB (next frame)
//   Shadows      3 cascades, cluster-culled per cascade
//   Volumetrics  clustered light grid, SSAO + blur, froxel fog inject + integrate
//   Lighting     deferred PBR + stochastic SSR + sky + fog apply
//   TAAU         temporal reconstruction to output resolution
//   Post         auto exposure, auto-focus DoF, motion blur, bloom pyramid, tonemap/display
import { mul, invert, lookAt, perspectiveReverseZ, ortho, frustumPlanes, halton, vec3 } from '../core/math.js';
import { INSTANCE_FLOATS, MAX_LIGHTS, packMaterials } from '../scene/world.js';
import { STAGE, createLayout, createBindGroup, loadShader, alignUp } from './gpu.js';

export const FLAG = {
  AO: 1, SSR: 2, FOG: 4, SHADOW: 8, TAA: 16, BLOOM: 32, DOF: 64, MBLUR: 128,
  EXPOSURE: 256, LENS: 512, SHARPEN: 1024, RESET: 2048,
};

export const DEBUG_VIEWS = ['Final', 'Clusters', 'LOD level', 'Triangles', 'Normals', 'Albedo',
  'Rough / Metal', 'Ambient occlusion', 'Motion vectors', 'Light density'];

export const PASS_NAMES = ['Culling', 'Geometry + HZB', 'Shadow maps', 'Volumetrics + AO', 'Lighting + SSR', 'TAAU', 'Post FX'];

const SHADOW_RES = 2048;
const CASCADES = 3;
const CASCADE_SPLITS = [10, 34, 115];
const MAIN_VISIBLE = 1 << 18;
const SHADOW_VISIBLE = 1 << 18;
const MAX_CHUNKS = 65535;
const FOG_DIMS = [160, 90, 64];
const BLOOM_LEVELS = 6;
const ENV_SIZE = [512, 256];
const ENV_MIPS = 6;
const NEAR = 0.1;
const FRAME_FLOATS = 188;
const CULL_FLOATS = 56;
const CLUSTER_COUNT = 16 * 9 * 24;
const CLUSTER_STRIDE = 96;
const READBACK_BYTES = PASS_NAMES.length * 16 + 64 * (1 + CASCADES);

const U = GPUBufferUsage;
const T = GPUTextureUsage;

export class Renderer {
  constructor(device, context, format, geometry, world) {
    this.device = device;
    this.context = context;
    this.format = format;
    this.geo = geometry;
    this.world = world;
    this.timestamps = device.features.has('timestamp-query');
    this.frameIndex = 0;
    this.historyIndex = 0;
    this.resetHistory = true;
    this.prev = null;
    this.stats = null;
    this.gpuTimes = null;
    this.readbackPool = [];
    this.bindCache = new Map();
  }

  async init() {
    const d = this.device;
    const geo = this.geo;
    const buffer = (size, usage, label) => d.createBuffer({ size: alignUp(Math.max(size, 16), 16), usage, label });
    const upload = (data, usage, label) => {
      const b = buffer(data.byteLength, usage | U.COPY_DST, label);
      d.queue.writeBuffer(b, 0, data);
      return b;
    };

    // ------------------------------------------------------------ static data
    this.clusterBuffer = upload(geo.clusters, U.STORAGE, 'clusters');
    this.vertexBuffer = upload(geo.vertices, U.STORAGE, 'vertices');
    this.triangleBuffer = upload(geo.triangles, U.STORAGE, 'triangles');
    this.meshBuffer = upload(geo.meshInfo, U.STORAGE, 'meshes');
    this.materialBuffer = upload(packMaterials(), U.STORAGE, 'materials');
    this.instanceBuffer = upload(this.world.instanceData, U.STORAGE, 'instances');
    this.lightBuffer = buffer(MAX_LIGHTS * 32, U.STORAGE | U.COPY_DST, 'lights');
    this.gridBuffer = buffer(CLUSTER_COUNT * (CLUSTER_STRIDE + 1) * 4, U.STORAGE, 'light grid');
    this.frameBuffer = buffer(FRAME_FLOATS * 4, U.UNIFORM | U.COPY_DST, 'frame');
    this.exposureBuffer = upload(new Float32Array([0, 0, 0, 0]), U.STORAGE, 'exposure');
    this.histogramBuffer = buffer(256 * 4, U.STORAGE, 'histogram');
    this.frameData = new Float32Array(FRAME_FLOATS);

    // ------------------------------------------------------------ cull views
    const makeView = (capacity, withRetest, label) => {
      const v = {
        uniform: buffer(CULL_FLOATS * 4, U.UNIFORM | U.COPY_DST, `${label} cull`),
        chunks: buffer(MAX_CHUNKS * 16, U.STORAGE, `${label} chunks`),
        chunkArgs: buffer(16, U.STORAGE | U.INDIRECT | U.COPY_DST, `${label} chunk args`),
        visible: buffer(capacity * 8, U.STORAGE, `${label} visible`),
        drawArgs: buffer(16, U.STORAGE | U.INDIRECT | U.COPY_DST, `${label} draw args`),
        stats: buffer(64, U.STORAGE | U.COPY_DST | U.COPY_SRC, `${label} stats`),
        retest: buffer(withRetest ? 16 + capacity * 8 : 32, U.STORAGE | U.COPY_DST, `${label} retest`),
        retestArgs: buffer(16, U.STORAGE | U.INDIRECT | U.COPY_DST, `${label} retest args`),
        data: new Float32Array(CULL_FLOATS),
      };
      v.flags = new Uint32Array(v.data.buffer, 52 * 4, 4);
      return v;
    };
    this.mainView = makeView(MAIN_VISIBLE, true, 'main');
    this.mainView.uniform2 = buffer(CULL_FLOATS * 4, U.UNIFORM | U.COPY_DST, 'main cull phase 2');
    this.mainView.visible2 = buffer(MAIN_VISIBLE * 8, U.STORAGE, 'main visible 2');
    this.mainView.drawArgs2 = buffer(16, U.STORAGE | U.INDIRECT | U.COPY_DST, 'main draw args 2');
    this.mainView.data2 = new Float32Array(CULL_FLOATS);
    this.mainView.flags2 = new Uint32Array(this.mainView.data2.buffer, 52 * 4, 4);
    this.shadowViews = [];
    for (let c = 0; c < CASCADES; c++) {
      const v = makeView(SHADOW_VISIBLE, false, `cascade ${c}`);
      v.lightVP = buffer(64, U.UNIFORM | U.COPY_DST, `cascade ${c} matrix`);
      this.shadowViews.push(v);
    }

    // ------------------------------------------------------------ samplers & fixed textures
    this.linearClamp = d.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });
    this.envSampler = d.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat' });
    this.shadowSampler = d.createSampler({ compare: 'less', magFilter: 'linear', minFilter: 'linear' });
    this.shadowMap = d.createTexture({
      size: [SHADOW_RES, SHADOW_RES, CASCADES], format: 'depth32float',
      usage: T.RENDER_ATTACHMENT | T.TEXTURE_BINDING, label: 'shadow map',
    });
    this.shadowLayers = [...Array(CASCADES).keys()].map((i) => this.shadowMap.createView({ dimension: '2d', baseArrayLayer: i, arrayLayerCount: 1 }));
    this.shadowArrayView = this.shadowMap.createView({ dimension: '2d-array' });
    const fogTex = (label) => d.createTexture({ size: FOG_DIMS, dimension: '3d', format: 'rgba16float', usage: T.STORAGE_BINDING | T.TEXTURE_BINDING, label });
    this.fogInject = fogTex('fog inject');
    this.fogIntegrated = fogTex('fog integrated');
    this.envMap = d.createTexture({ size: ENV_SIZE, mipLevelCount: ENV_MIPS, format: 'rgba16float', usage: T.STORAGE_BINDING | T.TEXTURE_BINDING, label: 'environment' });

    // ------------------------------------------------------------ layouts
    const C = STAGE.compute;
    const L = (vis, spec, label) => createLayout(d, vis, spec, label);
    this.layouts = {
      cullCommon: L(C, { 0: 'u', 1: 'r', 2: 'r', 3: 'r', 4: 'uf' }, 'cull common'),
      cullInstance: L(C, { 3: 'w', 6: 'w', 7: 'w' }, 'cull instance'),
      cullCluster: L(C, { 0: 'r', 1: 'w', 2: 'w', 3: 'w', 4: 'w', 5: 'w' }, 'cull cluster'),
      cullRetest: L(C, { 8: 'r', 1: 'w', 2: 'w', 3: 'w' }, 'cull retest'),
      geometry: L(STAGE.render, { 0: 'u', 1: 'r', 2: 'r', 3: 'r', 4: 'r', 5: 'r' }, 'geometry'),
      visible: L(STAGE.render, { 0: 'r' }, 'visible list'),
      shadowVisible: L(STAGE.render, { 0: 'r', 1: 'u' }, 'shadow visible'),
      hzb: L(C, { 0: 'd', 1: 'uf', 2: 'st:r32float' }, 'hzb'),
      lightCull: L(C, { 0: 'u', 1: 'r', 2: 'w' }, 'light cull'),
      ibl: L(C, { 0: 'u', 1: 'st:rgba16float' }, 'ibl'),
      ao: L(C, { 0: 'u', 1: 'd', 2: 'f', 3: 'st:r32float', 4: 'uf' }, 'ao'),
      fog: L(C, { 0: 'u', 1: 'r', 2: 'r', 3: 'da', 4: 'sc', 5: 'st3:rgba16float', 6: 'f3' }, 'fog'),
      lighting: L(C, {
        0: 'u', 1: 'f', 2: 'f', 3: 'f', 4: 'f', 5: 'd', 6: 'uf', 7: 'da', 8: 'sc',
        9: 'f', 10: 's', 11: 'r', 12: 'r', 13: 'f3', 14: 'f', 15: 'st:rgba16float',
      }, 'lighting'),
      taau: L(C, { 0: 'u', 1: 'f', 2: 'd', 3: 'f', 4: 'f', 5: 's', 6: 'st:rgba16float' }, 'taau'),
      frame: L(C, { 0: 'u' }, 'frame'),
      histogram: L(C, { 0: 'f', 1: 'w', 2: 'w' }, 'histogram'),
      histogramAvg: L(C, { 1: 'w', 2: 'w' }, 'histogram average'),
      autofocus: L(C, { 2: 'w', 4: 'd' }, 'autofocus'),
      dof: L(C, { 2: 'w', 3: 'f', 4: 'd', 6: 's', 7: 'st:rgba16float' }, 'dof'),
      mblur: L(C, { 3: 'f', 4: 'd', 5: 'f', 6: 's', 7: 'st:rgba16float' }, 'motion blur'),
      bloomDown: L(C, { 6: 's', 8: 'f', 9: 'st:rgba16float' }, 'bloom down'),
      bloomUp: L(C, { 6: 's', 8: 'f', 9: 'st:rgba16float', 10: 'f' }, 'bloom up'),
      final: L(STAGE.fragment, { 0: 'u', 1: 'f', 2: 'f', 3: 'f', 4: 's', 5: 'r' }, 'final'),
    };

    // ------------------------------------------------------------ pipelines
    const [cullM, hzbM, gbufM, shadowM, lightCullM, iblM, aoM, fogM, lightingM, taauM, postM, finalM] = await Promise.all(
      ['cull.wgsl', 'hzb.wgsl', 'gbuffer.wgsl', 'shadow.wgsl', 'lightcull.wgsl', 'ibl.wgsl', 'ao.wgsl', 'fog.wgsl',
        'lighting.wgsl', 'taau.wgsl', 'post.wgsl', 'final.wgsl'].map((n) => loadShader(d, n)),
    );
    const lay = this.layouts;
    const compute = (module, entryPoint, layouts) => d.createComputePipelineAsync({
      layout: d.createPipelineLayout({ bindGroupLayouts: layouts }), compute: { module, entryPoint }, label: entryPoint,
    });
    const p = await Promise.all([
      compute(cullM, 'instanceCull', [lay.cullCommon, lay.cullInstance]),
      compute(cullM, 'clusterCull', [lay.cullCommon, lay.cullCluster]),
      compute(cullM, 'retestCull', [lay.cullCommon, lay.cullRetest]),
      compute(hzbM, 'first', [lay.hzb]),
      compute(hzbM, 'reduce', [lay.hzb]),
      compute(lightCullM, 'main', [lay.lightCull]),
      compute(iblM, 'main', [lay.ibl]),
      compute(aoM, 'main', [lay.ao]),
      compute(aoM, 'blur', [lay.ao]),
      compute(fogM, 'inject', [lay.fog]),
      compute(fogM, 'integrate', [lay.fog]),
      compute(lightingM, 'main', [lay.lighting]),
      compute(taauM, 'main', [lay.taau]),
      compute(postM, 'histogramBuild', [lay.frame, lay.histogram]),
      compute(postM, 'histogramAverage', [lay.frame, lay.histogramAvg]),
      compute(postM, 'autofocus', [lay.frame, lay.autofocus]),
      compute(postM, 'dof', [lay.frame, lay.dof]),
      compute(postM, 'motionBlur', [lay.frame, lay.mblur]),
      compute(postM, 'bloomDown', [lay.frame, lay.bloomDown]),
      compute(postM, 'bloomUp', [lay.frame, lay.bloomUp]),
      d.createRenderPipelineAsync({
        label: 'gbuffer',
        layout: d.createPipelineLayout({ bindGroupLayouts: [lay.geometry, lay.visible] }),
        vertex: { module: gbufM, entryPoint: 'vs' },
        fragment: {
          module: gbufM, entryPoint: 'fs',
          targets: [{ format: 'rgba8unorm' }, { format: 'rgba16float' }, { format: 'rgba16float' }, { format: 'rg16float' }],
        },
        primitive: { topology: 'triangle-list', cullMode: 'back', frontFace: 'ccw' },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
      }),
      d.createRenderPipelineAsync({
        label: 'shadow',
        layout: d.createPipelineLayout({ bindGroupLayouts: [lay.geometry, lay.shadowVisible] }),
        vertex: { module: shadowM, entryPoint: 'vs' },
        primitive: { topology: 'triangle-list', cullMode: 'back' },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less', depthBiasSlopeScale: 1.6, depthBias: 0 },
      }),
      d.createRenderPipelineAsync({
        label: 'final',
        layout: d.createPipelineLayout({ bindGroupLayouts: [lay.final] }),
        vertex: { module: finalM, entryPoint: 'vs' },
        fragment: { module: finalM, entryPoint: 'fs', targets: [{ format: this.format }] },
        primitive: { topology: 'triangle-list' },
      }),
    ]);
    this.pipelines = {
      instanceCull: p[0], clusterCull: p[1], retestCull: p[2], hzbFirst: p[3], hzbReduce: p[4],
      lightCull: p[5], ibl: p[6], ao: p[7], aoBlur: p[8], fogInject: p[9], fogIntegrate: p[10],
      lighting: p[11], taau: p[12], histogram: p[13], histogramAvg: p[14], autofocus: p[15],
      dof: p[16], mblur: p[17], bloomDown: p[18], bloomUp: p[19], gbuffer: p[20], shadow: p[21], final: p[22],
    };

    // ------------------------------------------------------------ static bind groups
    const B = (layout, res, label) => createBindGroup(d, layout, res, label);
    this.geometryGroup = B(lay.geometry, {
      0: this.frameBuffer, 1: this.instanceBuffer, 2: this.clusterBuffer, 3: this.vertexBuffer, 4: this.triangleBuffer, 5: this.materialBuffer,
    });
    const views = [this.mainView, ...this.shadowViews];
    for (const v of views) {
      v.instanceGroup = B(lay.cullInstance, { 3: v.stats, 6: v.chunks, 7: v.chunkArgs });
      v.clusterGroup = B(lay.cullCluster, { 0: v.chunks, 1: v.visible, 2: v.drawArgs, 3: v.stats, 4: v.retest, 5: v.retestArgs });
    }
    this.mainView.retestGroup = B(lay.cullRetest, { 8: this.mainView.retest, 1: this.mainView.visible2, 2: this.mainView.drawArgs2, 3: this.mainView.stats });
    this.mainView.drawGroup1 = B(lay.visible, { 0: this.mainView.visible });
    this.mainView.drawGroup2 = B(lay.visible, { 0: this.mainView.visible2 });
    for (const v of this.shadowViews) v.drawGroup = B(lay.shadowVisible, { 0: v.visible, 1: v.lightVP });
    this.lightCullGroup = B(lay.lightCull, { 0: this.frameBuffer, 1: this.lightBuffer, 2: this.gridBuffer });
    this.fogInjectGroup = B(lay.fog, {
      0: this.frameBuffer, 1: this.lightBuffer, 2: this.gridBuffer, 3: this.shadowArrayView, 4: this.shadowSampler,
      5: this.fogInject.createView(), 6: this.fogIntegrated.createView(),
    });
    this.fogIntegrateGroup = B(lay.fog, {
      0: this.frameBuffer, 1: this.lightBuffer, 2: this.gridBuffer, 3: this.shadowArrayView, 4: this.shadowSampler,
      5: this.fogIntegrated.createView(), 6: this.fogInject.createView(),
    });
    this.histogramAvgGroup = B(lay.histogramAvg, { 1: this.histogramBuffer, 2: this.exposureBuffer });
    this.frameGroup = B(lay.frame, { 0: this.frameBuffer });

    if (this.timestamps) {
      this.querySet = d.createQuerySet({ type: 'timestamp', count: PASS_NAMES.length * 2 });
      this.queryResolve = buffer(PASS_NAMES.length * 16, U.QUERY_RESOLVE | U.COPY_SRC, 'timestamps');
    }
    this.bakeEnvironment();
  }

  bakeEnvironment() {
    const d = this.device;
    const enc = d.createCommandEncoder();
    const pass = enc.beginComputePass();
    pass.setPipeline(this.pipelines.ibl);
    for (let mip = 0; mip < ENV_MIPS; mip++) {
      const u = d.createBuffer({ size: 32, usage: U.UNIFORM | U.COPY_DST });
      const sun = this.sunDirection();
      d.queue.writeBuffer(u, 0, new Float32Array([...sun, 0, mip / (ENV_MIPS - 1), mip === 0 ? 1 : 384, 0, 0]));
      pass.setBindGroup(0, createBindGroup(d, this.layouts.ibl, { 0: u, 1: this.envMap.createView({ baseMipLevel: mip, mipLevelCount: 1 }) }));
      const w = Math.max(1, ENV_SIZE[0] >> mip), h = Math.max(1, ENV_SIZE[1] >> mip);
      pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
    }
    pass.end();
    d.queue.submit([enc.finish()]);
  }

  sunDirection() { return vec3.normalize([0.8, 0.34, 0.5]); }

  // ------------------------------------------------------------ size-dependent resources
  resize(outW, outH, scale) {
    const renderW = Math.max(64, Math.round(outW * scale));
    const renderH = Math.max(64, Math.round(outH * scale));
    if (this.size && this.size.outW === outW && this.size.outH === outH && this.size.renderW === renderW && this.size.renderH === renderH) return;
    if (this.targets) for (const t of Object.values(this.targets)) if (t instanceof GPUTexture) t.destroy();
    for (const t of this.bloomTextures || []) t.destroy();
    const d = this.device;
    this.size = { outW, outH, renderW, renderH, scale: outW / renderW };
    const tex = (w, h, format, usage, label, mips = 1) => d.createTexture({ size: [w, h], format, usage, label, mipLevelCount: mips });
    const RT = T.RENDER_ATTACHMENT | T.TEXTURE_BINDING;
    const SB = T.STORAGE_BINDING | T.TEXTURE_BINDING;
    const pow2 = (x) => 2 ** Math.ceil(Math.log2(x));
    const hzbW = Math.max(1, pow2(renderW) / 2), hzbH = Math.max(1, pow2(renderH) / 2);
    const hzbMips = Math.floor(Math.log2(Math.max(hzbW, hzbH))) + 1;
    this.targets = {
      albedo: tex(renderW, renderH, 'rgba8unorm', RT, 'albedo'),
      normal: tex(renderW, renderH, 'rgba16float', RT, 'normal'),
      emissive: tex(renderW, renderH, 'rgba16float', RT, 'emissive'),
      velocity: tex(renderW, renderH, 'rg16float', RT, 'velocity'),
      depth: tex(renderW, renderH, 'depth32float', RT, 'depth'),
      hdr: tex(renderW, renderH, 'rgba16float', SB, 'hdr'),
      aoRaw: tex(renderW, renderH, 'r32float', SB, 'ao raw'),
      ao: tex(renderW, renderH, 'r32float', SB, 'ao'),
      hzb: tex(hzbW, hzbH, 'r32float', SB, 'hzb', hzbMips),
      history0: tex(outW, outH, 'rgba16float', SB, 'history 0'),
      history1: tex(outW, outH, 'rgba16float', SB, 'history 1'),
      postA: tex(outW, outH, 'rgba16float', SB, 'post A'),
      postB: tex(outW, outH, 'rgba16float', SB, 'post B'),
    };
    this.hzbSize = [hzbW, hzbH];
    this.hzbViews = [...Array(hzbMips).keys()].map((m) => this.targets.hzb.createView({ baseMipLevel: m, mipLevelCount: 1 }));
    this.bloomTextures = [];
    this.bloomDown = [];
    this.bloomUp = [];
    for (let i = 0; i < BLOOM_LEVELS; i++) {
      const w = Math.max(1, outW >> (i + 1)), h = Math.max(1, outH >> (i + 1));
      const down = tex(w, h, 'rgba16float', SB, `bloom down ${i}`);
      this.bloomDown.push(down);
      this.bloomTextures.push(down);
      if (i < BLOOM_LEVELS - 1) {
        const up = tex(w, h, 'rgba16float', SB, `bloom up ${i}`);
        this.bloomUp.push(up);
        this.bloomTextures.push(up);
      }
    }
    this.history = [this.targets.history0, this.targets.history1];
    this.bindCache.clear();
    this.resetHistory = true;
    this.buildSizeGroups();
  }

  buildSizeGroups() {
    const d = this.device, lay = this.layouts, t = this.targets;
    const B = (layout, res) => createBindGroup(d, layout, res);
    const dummyHzb = this.hzbViews[0];
    this.mainView.commonGroup = B(lay.cullCommon, { 0: this.mainView.uniform, 1: this.instanceBuffer, 2: this.meshBuffer, 3: this.clusterBuffer, 4: this.targets.hzb.createView() });
    this.mainView.commonGroup2 = B(lay.cullCommon, { 0: this.mainView.uniform2, 1: this.instanceBuffer, 2: this.meshBuffer, 3: this.clusterBuffer, 4: this.targets.hzb.createView() });
    for (const v of this.shadowViews) {
      v.commonGroup = B(lay.cullCommon, { 0: v.uniform, 1: this.instanceBuffer, 2: this.meshBuffer, 3: this.clusterBuffer, 4: dummyHzb });
    }
    this.hzbGroups = this.hzbViews.map((view, m) => B(lay.hzb, {
      0: t.depth.createView(), 1: m === 0 ? this.hzbViews[1] || view : this.hzbViews[m - 1], 2: view,
    }));
    this.aoGroup = B(lay.ao, { 0: this.frameBuffer, 1: t.depth.createView(), 2: t.normal.createView(), 3: t.aoRaw.createView(), 4: t.ao.createView() });
    this.aoBlurGroup = B(lay.ao, { 0: this.frameBuffer, 1: t.depth.createView(), 2: t.normal.createView(), 3: t.ao.createView(), 4: t.aoRaw.createView() });
    this.lightingGroups = this.history.map((hist) => B(lay.lighting, {
      0: this.frameBuffer, 1: t.albedo.createView(), 2: t.normal.createView(), 3: t.emissive.createView(), 4: t.velocity.createView(),
      5: t.depth.createView(), 6: t.ao.createView(), 7: this.shadowArrayView, 8: this.shadowSampler, 9: this.envMap.createView(),
      10: this.envSampler, 11: this.lightBuffer, 12: this.gridBuffer, 13: this.fogIntegrated.createView(), 14: hist.createView(), 15: t.hdr.createView(),
    }));
    // taau[i] writes history[i] from history[1 - i]
    this.taauGroups = [0, 1].map((i) => B(lay.taau, {
      0: this.frameBuffer, 1: t.hdr.createView(), 2: t.depth.createView(), 3: t.velocity.createView(),
      4: this.history[1 - i].createView(), 5: this.linearClamp, 6: this.history[i].createView(),
    }));
    this.histogramGroups = this.history.map((h) => B(lay.histogram, { 0: h.createView(), 1: this.histogramBuffer, 2: this.exposureBuffer }));
    this.autofocusGroup = B(lay.autofocus, { 2: this.exposureBuffer, 4: t.depth.createView() });
  }

  cachedGroup(key, make) {
    let g = this.bindCache.get(key);
    if (!g) { g = make(); this.bindCache.set(key, g); }
    return g;
  }

  // ------------------------------------------------------------ per-frame CPU work
  computeShadowCascades(camPos, forward, up, fov, aspect) {
    const sun = this.sunDirection();
    const rot = lookAt([0, 0, 0], vec3.scale(sun, -1), Math.abs(sun[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0]);
    const right = vec3.normalize(vec3.cross(forward, up));
    const trueUp = vec3.cross(right, forward);
    const tanY = Math.tan(fov / 2), tanX = tanY * aspect;
    const cascades = [];
    let near = NEAR;
    for (let c = 0; c < CASCADES; c++) {
      const far = CASCADE_SPLITS[c];
      // Bounding sphere of the frustum slice (stable under rotation).
      const k = Math.sqrt(1 + tanX * tanX + tanY * tanY);
      const zc = Math.min(far, (near + far) / 2 * k * k);
      const center = vec3.add(camPos, vec3.scale(forward, zc));
      const corner = (z) => vec3.add(vec3.add(camPos, vec3.scale(forward, z)), vec3.add(vec3.scale(right, z * tanX), vec3.scale(trueUp, z * tanY)));
      let radius = Math.max(vec3.length(vec3.sub(corner(far), center)), vec3.length(vec3.sub(corner(near), center)));
      radius = Math.ceil(radius * 2) / 2;
      const texel = (2 * radius) / SHADOW_RES;
      const ls = [
        rot[0] * center[0] + rot[4] * center[1] + rot[8] * center[2],
        rot[1] * center[0] + rot[5] * center[1] + rot[9] * center[2],
        rot[2] * center[0] + rot[6] * center[1] + rot[10] * center[2],
      ];
      const sx = Math.floor(ls[0] / texel) * texel, sy = Math.floor(ls[1] / texel) * texel;
      const view = new Float32Array(rot);
      const depthPad = 320;
      view[12] = -sx; view[13] = -sy; view[14] = -(ls[2] + depthPad);
      const proj = ortho(-radius, radius, -radius, radius, 1, depthPad + radius + 60);
      const vp = mul(proj, view);
      cascades.push({ vp, texel, radius, near, far });
      near = far;
    }
    return cascades;
  }

  writeCullView(v, data, flags, { occView, planes, camPos, lodK, threshold, ortho: isOrtho, proj, hzb, retest }) {
    data.set(occView, 0);
    planes.forEach((pl, i) => data.set(pl, 16 + i * 4));
    data.set([...camPos, lodK], 40);
    data.set([threshold, NEAR, isOrtho ? 1 : 0, this.world.instanceCount], 44);
    data.set([proj[0], proj[1], hzb[0], hzb[1]], 48);
    flags.set(retest);
  }

  render(state) {
    const d = this.device;
    const { outW, outH, renderW, renderH } = this.size;
    const scale = this.size.scale;
    const flags = state.flags | (this.resetHistory || state.cut ? FLAG.RESET : 0);
    this.resetHistory = false;

    // Camera + jitter.
    const aspect = renderW / renderH;
    const view = lookAt(state.camera.pos, vec3.add(state.camera.pos, state.camera.forward), [0, 1, 0]);
    const proj = perspectiveReverseZ(state.camera.fov, aspect, NEAR);
    const phases = Math.max(8, Math.round(8 * scale * scale));
    const n = (this.frameIndex % phases) + 1;
    const jitter = (flags & FLAG.TAA) ? [halton(n, 2) - 0.5, halton(n, 3) - 0.5] : [0, 0];
    const projJ = new Float32Array(proj);
    projJ[8] += (2 * jitter[0]) / renderW;
    projJ[9] -= (2 * jitter[1]) / renderH;
    const viewProj = mul(projJ, view);
    const viewProjClean = mul(proj, view);
    const prev = (this.prev && !(flags & FLAG.RESET)) ? this.prev : { viewProjClean, view, camPos: state.camera.pos };
    const cascades = this.computeShadowCascades(state.camera.pos, vec3.normalize(state.camera.forward), [0, 1, 0], state.camera.fov, aspect);
    const sun = this.sunDirection();

    // Frame uniform.
    const f = this.frameData;
    f.set(viewProj, 0); f.set(viewProjClean, 16); f.set(prev.viewProjClean, 32); f.set(invert(viewProj), 48);
    f.set(view, 64); f.set(prev.view, 80);
    cascades.forEach((c, i) => f.set(c.vp, 96 + i * 16));
    f.set([...state.camera.pos, state.time], 144);
    f.set([...prev.camPos, Math.min(state.dt, 0.1)], 148);
    f.set([...sun, 4.2], 152);
    f.set([1.0, 0.66, 0.42, MAX_LIGHTS], 156);
    f.set([renderW, renderH, outW, outH], 160);
    f.set([jitter[0], jitter[1], NEAR, this.frameIndex], 164);
    f.set([proj[0], proj[5], state.debugView, flags], 168);
    f.set([...CASCADE_SPLITS, 0], 172);
    f.set([...cascades.map((c) => c.texel), 0], 176);
    f.set([state.fogDensity, 0.11, state.focusDistance, state.aperture], 180);
    f.set([state.exposure, state.bloom, state.motionBlur, state.split], 184);
    d.queue.writeBuffer(this.frameBuffer, 0, f);

    // Scene data.
    d.queue.writeBuffer(this.instanceBuffer, 0, this.world.instanceData, 0, this.world.dynamicCount * INSTANCE_FLOATS);
    d.queue.writeBuffer(this.lightBuffer, 0, this.world.lightData);

    // Cull views.
    const mv = this.mainView;
    const lodK = proj[5] * renderH / 2;
    const planes = frustumPlanes(viewProjClean, true);
    const occlusion = state.occlusion ? 1 : 0;
    this.writeCullView(mv, mv.data, mv.flags, {
      occView: prev.view, planes, camPos: state.camera.pos, lodK, threshold: state.lodError, ortho: false,
      proj: [proj[0], proj[5]], hzb: this.hzbSize, retest: [1, state.coneCull ? 1 : 0, occlusion, 1],
    });
    this.writeCullView(mv, mv.data2, mv.flags2, {
      occView: view, planes, camPos: state.camera.pos, lodK, threshold: state.lodError, ortho: false,
      proj: [proj[0], proj[5]], hzb: this.hzbSize, retest: [1, 0, 1, 0],
    });
    d.queue.writeBuffer(mv.uniform, 0, mv.data);
    d.queue.writeBuffer(mv.uniform2, 0, mv.data2);
    const zero16 = new Uint32Array(16);
    const resetView = (v) => {
      d.queue.writeBuffer(v.chunkArgs, 0, new Uint32Array([0, 1, 1, 0]));
      d.queue.writeBuffer(v.drawArgs, 0, new Uint32Array([192, 0, 0, 0]));
      d.queue.writeBuffer(v.retest, 0, new Uint32Array([0, 0, 0, 0]));
      d.queue.writeBuffer(v.retestArgs, 0, new Uint32Array([0, 1, 1, 0]));
      d.queue.writeBuffer(v.stats, 0, zero16);
    };
    resetView(mv);
    d.queue.writeBuffer(mv.drawArgs2, 0, new Uint32Array([192, 0, 0, 0]));
    const useShadows = (flags & FLAG.SHADOW) !== 0 || (flags & FLAG.FOG) !== 0;
    cascades.forEach((c, i) => {
      const v = this.shadowViews[i];
      const pl = frustumPlanes(c.vp, false);
      pl[4] = [0, 0, 0, 1];  // casters in front of the near plane are pancaked
      // Shadow LOD is chosen from the main camera: detail finer than a screen pixel can never show up
      // in a shadow either, and orthographic error would otherwise ask for full detail at any distance.
      this.writeCullView(v, v.data, v.flags, {
        occView: c.vp, planes: pl, camPos: state.camera.pos, lodK, threshold: state.lodError * 2,
        ortho: false, proj: [1, 1], hzb: [1, 1], retest: [1, 0, 0, 0],
      });
      d.queue.writeBuffer(v.uniform, 0, v.data);
      d.queue.writeBuffer(v.lightVP, 0, c.vp);
      resetView(v);
    });

    const enc = d.createCommandEncoder();
    const ts = (i) => this.timestamps ? { querySet: this.querySet, beginningOfPassWriteIndex: i * 2, endOfPassWriteIndex: i * 2 + 1 } : undefined;
    const tsBegin = (i) => this.timestamps ? { querySet: this.querySet, beginningOfPassWriteIndex: i * 2 } : undefined;
    const tsEnd = (i) => this.timestamps ? { querySet: this.querySet, endOfPassWriteIndex: i * 2 + 1 } : undefined;
    const groups = (n) => Math.ceil(n / 64);
    const p = this.pipelines;
    const t = this.targets;

    // ---- Culling
    {
      const pass = enc.beginComputePass({ label: 'culling', timestampWrites: ts(0) });
      const views = useShadows ? [mv, ...this.shadowViews] : [mv];
      for (const v of views) {
        pass.setPipeline(p.instanceCull);
        pass.setBindGroup(0, v.commonGroup);
        pass.setBindGroup(1, v.instanceGroup);
        pass.dispatchWorkgroups(groups(this.world.instanceCount));
        pass.setPipeline(p.clusterCull);
        pass.setBindGroup(1, v.clusterGroup);
        pass.dispatchWorkgroupsIndirect(v.chunkArgs, 0);
      }
      pass.end();
    }

    // ---- Geometry (two-phase occlusion)
    const gbufferPass = (load, timestampWrites, drawGroup, drawArgs) => {
      const att = (tex) => ({ view: tex.createView(), loadOp: load ? 'load' : 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] });
      const pass = enc.beginRenderPass({
        label: load ? 'gbuffer phase 2' : 'gbuffer phase 1',
        colorAttachments: [att(t.albedo), att(t.normal), att(t.emissive), att(t.velocity)],
        depthStencilAttachment: { view: t.depth.createView(), depthLoadOp: load ? 'load' : 'clear', depthClearValue: 0, depthStoreOp: 'store' },
        timestampWrites,
      });
      pass.setPipeline(p.gbuffer);
      pass.setBindGroup(0, this.geometryGroup);
      pass.setBindGroup(1, drawGroup);
      pass.drawIndirect(drawArgs, 0);
      pass.end();
    };
    const buildHzb = (pass) => {
      for (let m = 0; m < this.hzbViews.length; m++) {
        pass.setPipeline(m === 0 ? p.hzbFirst : p.hzbReduce);
        pass.setBindGroup(0, this.hzbGroups[m]);
        const w = Math.max(1, this.hzbSize[0] >> m), h = Math.max(1, this.hzbSize[1] >> m);
        pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
      }
    };
    gbufferPass(false, tsBegin(1), mv.drawGroup1, mv.drawArgs);
    {
      const pass = enc.beginComputePass({ label: 'hzb + retest' });
      buildHzb(pass);
      pass.setPipeline(p.retestCull);
      pass.setBindGroup(0, mv.commonGroup2);
      pass.setBindGroup(1, mv.retestGroup);
      pass.dispatchWorkgroupsIndirect(mv.retestArgs, 0);
      pass.end();
    }
    gbufferPass(true, undefined, mv.drawGroup2, mv.drawArgs2);
    {
      const pass = enc.beginComputePass({ label: 'hzb', timestampWrites: tsEnd(1) });
      buildHzb(pass);
      pass.end();
    }

    // ---- Shadows
    for (let c = 0; c < CASCADES; c++) {
      const v = this.shadowViews[c];
      const pass = enc.beginRenderPass({
        label: `shadow ${c}`,
        colorAttachments: [],
        depthStencilAttachment: { view: this.shadowLayers[c], depthLoadOp: 'clear', depthClearValue: 1, depthStoreOp: 'store' },
        timestampWrites: c === 0 ? tsBegin(2) : c === CASCADES - 1 ? tsEnd(2) : undefined,
      });
      if (useShadows) {
        pass.setPipeline(p.shadow);
        pass.setBindGroup(0, this.geometryGroup);
        pass.setBindGroup(1, v.drawGroup);
        pass.drawIndirect(v.drawArgs, 0);
      }
      pass.end();
    }

    // ---- Light grid, AO, volumetrics
    {
      const pass = enc.beginComputePass({ label: 'volumetrics', timestampWrites: ts(3) });
      pass.setPipeline(p.lightCull);
      pass.setBindGroup(0, this.lightCullGroup);
      pass.dispatchWorkgroups(groups(CLUSTER_COUNT));
      if (flags & FLAG.AO || state.debugView === 7) {
        pass.setPipeline(p.ao);
        pass.setBindGroup(0, this.aoGroup);
        pass.dispatchWorkgroups(Math.ceil(renderW / 8), Math.ceil(renderH / 8));
        pass.setPipeline(p.aoBlur);
        pass.setBindGroup(0, this.aoBlurGroup);
        pass.dispatchWorkgroups(Math.ceil(renderW / 8), Math.ceil(renderH / 8));
      }
      if (flags & FLAG.FOG) {
        pass.setPipeline(p.fogInject);
        pass.setBindGroup(0, this.fogInjectGroup);
        pass.dispatchWorkgroups(FOG_DIMS[0] / 4, Math.ceil(FOG_DIMS[1] / 4), FOG_DIMS[2] / 4);
        pass.setPipeline(p.fogIntegrate);
        pass.setBindGroup(0, this.fogIntegrateGroup);
        pass.dispatchWorkgroups(FOG_DIMS[0] / 8, Math.ceil(FOG_DIMS[1] / 8));
      }
      pass.end();
    }

    // ---- Deferred lighting
    const cur = this.historyIndex;
    const prevHist = 1 - cur;
    {
      const pass = enc.beginComputePass({ label: 'lighting', timestampWrites: ts(4) });
      pass.setPipeline(p.lighting);
      pass.setBindGroup(0, this.lightingGroups[prevHist]);
      pass.dispatchWorkgroups(Math.ceil(renderW / 8), Math.ceil(renderH / 8));
      pass.end();
    }

    // ---- TAAU
    {
      const pass = enc.beginComputePass({ label: 'taau', timestampWrites: ts(5) });
      pass.setPipeline(p.taau);
      pass.setBindGroup(0, this.taauGroups[cur]);
      pass.dispatchWorkgroups(Math.ceil(outW / 8), Math.ceil(outH / 8));
      pass.end();
    }

    // ---- Post
    const lay = this.layouts;
    let src = this.history[cur];
    {
      const pass = enc.beginComputePass({ label: 'post', timestampWrites: tsBegin(6) });
      pass.setBindGroup(0, this.frameGroup);
      if (flags & FLAG.EXPOSURE) {
        pass.setPipeline(p.histogram);
        pass.setBindGroup(1, this.histogramGroups[cur]);
        pass.dispatchWorkgroups(Math.ceil(outW / 64), Math.ceil(outH / 64));
        pass.setPipeline(p.histogramAvg);
        pass.setBindGroup(1, this.histogramAvgGroup);
        pass.dispatchWorkgroups(1);
      }
      if (flags & FLAG.DOF) {
        pass.setPipeline(p.autofocus);
        pass.setBindGroup(1, this.autofocusGroup);
        pass.dispatchWorkgroups(1);
        const dst = t.postA;
        pass.setPipeline(p.dof);
        pass.setBindGroup(1, this.cachedGroup(`dof${cur}`, () => createBindGroup(d, lay.dof, {
          2: this.exposureBuffer, 3: src.createView(), 4: t.depth.createView(), 6: this.linearClamp, 7: dst.createView(),
        })));
        pass.dispatchWorkgroups(Math.ceil(outW / 8), Math.ceil(outH / 8));
        src = dst;
      }
      if ((flags & FLAG.MBLUR) && state.motionBlur > 0) {
        const dst = src === t.postA ? t.postB : t.postA;
        pass.setPipeline(p.mblur);
        pass.setBindGroup(1, this.cachedGroup(`mb${src.label}`, () => createBindGroup(d, lay.mblur, {
          3: src.createView(), 4: t.depth.createView(), 5: t.velocity.createView(), 6: this.linearClamp, 7: dst.createView(),
        })));
        pass.dispatchWorkgroups(Math.ceil(outW / 8), Math.ceil(outH / 8));
        src = dst;
      }
      if (flags & FLAG.BLOOM) {
        for (let i = 0; i < BLOOM_LEVELS; i++) {
          const from = i === 0 ? src : this.bloomDown[i - 1];
          const to = this.bloomDown[i];
          pass.setPipeline(p.bloomDown);
          pass.setBindGroup(1, this.cachedGroup(`bd${i}${from.label}`, () => createBindGroup(d, lay.bloomDown, {
            6: this.linearClamp, 8: from.createView(), 9: to.createView(),
          })));
          pass.dispatchWorkgroups(Math.ceil(to.width / 8), Math.ceil(to.height / 8));
        }
        for (let i = BLOOM_LEVELS - 2; i >= 0; i--) {
          const smaller = i === BLOOM_LEVELS - 2 ? this.bloomDown[i + 1] : this.bloomUp[i + 1];
          const to = this.bloomUp[i];
          pass.setPipeline(p.bloomUp);
          pass.setBindGroup(1, this.cachedGroup(`bu${i}`, () => createBindGroup(d, lay.bloomUp, {
            6: this.linearClamp, 8: smaller.createView(), 9: to.createView(), 10: this.bloomDown[i].createView(),
          })));
          pass.dispatchWorkgroups(Math.ceil(to.width / 8), Math.ceil(to.height / 8));
        }
      }
      pass.end();
    }
    {
      const pass = enc.beginRenderPass({
        label: 'final',
        colorAttachments: [{ view: this.context.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
        timestampWrites: tsEnd(6),
      });
      pass.setPipeline(p.final);
      pass.setBindGroup(0, this.cachedGroup(`final${src.label}`, () => createBindGroup(d, lay.final, {
        0: this.frameBuffer, 1: src.createView(), 2: this.bloomUp[0].createView(), 3: t.hdr.createView(), 4: this.linearClamp, 5: this.exposureBuffer,
      })));
      pass.draw(3);
      pass.end();
    }

    // ---- Readback (non-blocking, pooled)
    this.inflight = this.inflight || 0;
    let readback = this.readbackPool.pop();
    if (!readback && this.inflight < 4) readback = d.createBuffer({ size: READBACK_BYTES, usage: U.MAP_READ | U.COPY_DST });
    if (readback) {
      if (this.timestamps) {
        enc.resolveQuerySet(this.querySet, 0, PASS_NAMES.length * 2, this.queryResolve, 0);
        enc.copyBufferToBuffer(this.queryResolve, 0, readback, 0, PASS_NAMES.length * 16);
      }
      enc.copyBufferToBuffer(mv.stats, 0, readback, PASS_NAMES.length * 16, 64);
      this.shadowViews.forEach((v, i) => enc.copyBufferToBuffer(v.stats, 0, readback, PASS_NAMES.length * 16 + 64 * (i + 1), 64));
    }
    d.queue.submit([enc.finish()]);
    if (readback) {
      this.inflight++;
      readback.mapAsync(GPUMapMode.READ).then(() => {
        this.inflight--;
        const bytes = readback.getMappedRange();
        if (this.timestamps) {
          const q = new BigUint64Array(bytes, 0, PASS_NAMES.length * 2);
          this.gpuTimes = PASS_NAMES.map((_, i) => {
            const v = Number(q[i * 2 + 1] - q[i * 2]) / 1e6;
            return v >= 0 && v < 1000 ? v : 0;
          });
        }
        this.stats = Array.from(new Uint32Array(bytes, PASS_NAMES.length * 16, 16));
        this.shadowStats = this.shadowViews.map((_, i) => Array.from(new Uint32Array(bytes, PASS_NAMES.length * 16 + 64 * (i + 1), 16)));
        readback.unmap();
        this.readbackPool.push(readback);
      }).catch(() => {});
    }

    this.prev = { viewProjClean, view, camPos: state.camera.pos.slice() };
    this.historyIndex = 1 - this.historyIndex;
    this.frameIndex++;
  }
}
