// Small WebGPU helpers: explicit bind group layouts from a compact spec, shader loading, buffers.
export const STAGE = {
  compute: GPUShaderStage.COMPUTE,
  render: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
  fragment: GPUShaderStage.FRAGMENT,
};

// spec: { binding: type } with types
//   u uniform, r read-only storage, w storage, f float texture, uf unfilterable texture, d depth,
//   da depth array, f3 3D float texture, s filtering sampler, sc comparison sampler,
//   st:<format> / st3:<format> write-only storage texture
export function createLayout(device, visibility, spec, label) {
  const entries = Object.entries(spec).map(([binding, type]) => {
    const e = { binding: Number(binding), visibility };
    if (type === 'u') e.buffer = { type: 'uniform' };
    else if (type === 'r') e.buffer = { type: 'read-only-storage' };
    else if (type === 'w') e.buffer = { type: 'storage' };
    else if (type === 'f') e.texture = { sampleType: 'float' };
    else if (type === 'uf') e.texture = { sampleType: 'unfilterable-float' };
    else if (type === 'd') e.texture = { sampleType: 'depth' };
    else if (type === 'da') e.texture = { sampleType: 'depth', viewDimension: '2d-array' };
    else if (type === 'f3') e.texture = { sampleType: 'float', viewDimension: '3d' };
    else if (type === 's') e.sampler = { type: 'filtering' };
    else if (type === 'sc') e.sampler = { type: 'comparison' };
    else if (type.startsWith('st')) {
      const [kind, format] = type.split(':');
      e.storageTexture = { access: 'write-only', format, viewDimension: kind === 'st3' ? '3d' : '2d' };
    } else throw new Error(`unknown binding type ${type}`);
    return e;
  });
  return device.createBindGroupLayout({ entries, label });
}

export function createBindGroup(device, layout, resources, label) {
  const entries = Object.entries(resources).map(([binding, res]) => {
    let resource = res;
    if (res instanceof GPUBuffer) resource = { buffer: res };
    else if (res instanceof GPUTexture) resource = res.createView();
    return { binding: Number(binding), resource };
  });
  return device.createBindGroup({ layout, entries, label });
}

const sourceCache = new Map();
async function fetchText(path) {
  if (!sourceCache.has(path)) {
    sourceCache.set(path, fetch(new URL(`../shaders/${path}`, import.meta.url)).then((r) => {
      if (!r.ok) throw new Error(`failed to load ${path}`);
      return r.text();
    }));
  }
  return sourceCache.get(path);
}

export async function loadShader(device, name, includes = ['common.wgsl', 'geometry-types.wgsl']) {
  const parts = await Promise.all([...includes, name].map(fetchText));
  const code = parts.join('\n');
  const module = device.createShaderModule({ code, label: name });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === 'error');
  if (errors.length) {
    const lines = code.split('\n');
    const text = errors.map((m) => `${name}:${m.lineNum}:${m.linePos} ${m.message}\n    ${lines[m.lineNum - 1] ?? ''}`).join('\n');
    throw new Error(`WGSL compile error\n${text}`);
  }
  return module;
}

export function alignUp(n, a) { return Math.ceil(n / a) * a; }
