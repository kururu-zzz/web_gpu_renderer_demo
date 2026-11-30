// Vertex-pulling meshlet rasteriser writing the G-buffer.
struct Material {
  color: vec3f,
  roughness: f32,
  emissive: vec3f,
  metallic: f32,
  pattern: f32,
  scale: f32,
  coat: f32,
  pad: f32,
}

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage, read> instances: array<Instance>;
@group(0) @binding(2) var<storage, read> clusters: array<Cluster>;
@group(0) @binding(3) var<storage, read> vertices: array<vec4u>;
@group(0) @binding(4) var<storage, read> triangles: array<u32>;
@group(0) @binding(5) var<storage, read> materials: array<Material>;
@group(1) @binding(0) var<storage, read> visibleList: array<vec2u>;

struct VOut {
  @builtin(position) position: vec4f,
  @location(0) world: vec3f,
  @location(1) normal: vec3f,
  @location(2) local: vec3f,
  @location(3) curClip: vec4f,
  @location(4) prevClip: vec4f,
  @location(5) @interpolate(flat) ids: vec4u,   // material, debug id, instance, lod
  @location(6) @interpolate(flat) roughOverride: f32,
}

@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  var out: VOut;
  let entry = visibleList[ii];
  let c = clusters[entry.y];
  let tri = vi / 3u;
  if (tri >= c.triCount) {
    out.position = vec4f(0.0, 0.0, 0.0, 0.0);
    return out;
  }
  let packed = triangles[c.triOffset + tri];
  let v = vertices[c.vertexOffset + ((packed >> (8u * (vi % 3u))) & 255u)];
  let inst = instances[entry.x];
  let p = bitcast<vec3f>(v.xyz);
  let n = octDecode(unpack2x16snorm(v.w));
  let scaled = p * inst.stretch * inst.scale;
  let world = inst.pos + quatRotate(inst.rot, scaled);
  let prevWorld = inst.prevPos + quatRotate(inst.prevRot, p * inst.stretch * inst.prevScale);
  out.position = frame.viewProj * vec4f(world, 1.0);
  out.world = world;
  out.normal = quatRotate(inst.rot, n / inst.stretch);
  out.local = scaled;
  out.curClip = frame.viewProjClean * vec4f(world, 1.0);
  out.prevClip = frame.prevViewProj * vec4f(prevWorld, 1.0);

  let mode = u32(frame.proj.z);
  var debugId = hashU(entry.x * 7919u + entry.y) % 2048u;
  if (mode == 2u) { debugId = c.lod; }
  if (mode == 3u) { debugId = hashU(entry.x * 7919u + entry.y * 131u + tri) % 2048u; }
  out.ids = vec4u(inst.material, debugId, entry.x, c.lod);
  out.roughOverride = inst.roughness;
  return out;
}

struct GOut {
  @location(0) albedoMetal: vec4f,
  @location(1) normalRough: vec4f,
  @location(2) emissiveId: vec4f,
  @location(3) velocity: vec2f,
}

@fragment
fn fs(in: VOut) -> GOut {
  let m = materials[in.ids.x];
  var albedo = m.color;
  var rough = m.roughness;
  var metal = m.metallic;
  var emissive = m.emissive;
  var height = 0.0;
  var coat = m.coat;
  let seed = f32(hashU(in.ids.z) % 1024u) * 0.173;
  let p = in.local * m.scale + vec3f(seed, seed * 1.7, seed * 0.3);
  let footprint = length(fwidth(in.local)) * m.scale;
  // Fade high-frequency detail before it aliases.
  let detail = clamp(1.0 - footprint * 6.0, 0.0, 1.0);
  let pattern = u32(m.pattern);

  if (pattern == 1u) {          // polished stone with veins
    let wp = in.world * m.scale;
    let warp = fbm3(wp * 0.9) * 3.4;
    let vein = pow(1.0 - abs(sin(wp.x * 0.9 + wp.z * 0.55 + warp * 2.2)), 22.0);
    let cloud = fbm3(wp * 2.3 + 11.0);
    albedo = albedo * (0.55 + cloud * 0.9) + vec3f(0.16, 0.15, 0.13) * vein;
    rough = rough + 0.20 * smoothstep(0.5, 0.78, fbm3(wp * 0.55 + 3.0)) + 0.05 * cloud;
  } else if (pattern == 2u) {   // brushed metal
    let streak = vnoise(vec3f(p.x * 3.0, p.y * 90.0, p.z * 3.0));
    rough = rough + (streak - 0.5) * 0.16 * detail + (fbm3(p * 2.0) - 0.5) * 0.14;
    albedo = albedo * (0.88 + 0.24 * fbm3(p * 1.3));
  } else if (pattern == 3u) {   // rock
    let big = fbm3(p * 1.4);
    let fine = fbm3(p * 7.0);
    albedo = albedo * (0.45 + big * 1.15) * (0.8 + fine * 0.4);
    albedo = mix(albedo, albedo * vec3f(1.5, 1.12, 0.8), smoothstep(0.55, 0.75, fbm3(p * 0.7 + 7.0)));
    rough = clamp(rough + (fine - 0.5) * 0.25, 0.5, 1.0);
    height = (big * 0.12 + fine * 0.03 * detail) / m.scale;
  } else if (pattern == 4u) {   // copper with patina
    let ox = smoothstep(0.50, 0.66, fbm3(p * 1.5) + (fbm3(p * 8.0) - 0.5) * 0.22);
    albedo = mix(albedo, vec3f(0.09, 0.36, 0.30), ox);
    metal = 1.0 - ox;
    rough = mix(rough, 0.72, ox);
    height = ox * 0.006;
  } else if (pattern == 5u) {   // glazed marble
    let warp = fbm3(p * 1.2) * 4.0;
    let vein = pow(1.0 - abs(sin(p.y * 1.7 + p.x * 0.8 + warp * 2.0)), 14.0);
    albedo = mix(albedo * (0.9 + 0.2 * fbm3(p * 3.0)), vec3f(0.20, 0.17, 0.15), vein * 0.8);
    height = fbm3(p * 9.0) * 0.0025 * detail;
  } else if (pattern == 6u) {   // worn polished metal
    let smudge = fbm3(p * 1.9);
    rough = rough + (smudge - 0.45) * 0.22;
    albedo = mix(albedo, albedo * vec3f(0.78, 0.66, 0.52), smoothstep(0.55, 0.8, fbm3(p * 0.9 + 5.0)));
  }

  if (in.roughOverride >= 0.0) { rough = in.roughOverride; }

  // Surface-gradient bump mapping from the procedural height.
  let dpdxW = dpdx(in.world);
  let dpdyW = dpdy(in.world);
  let dhdx = dpdx(height);
  let dhdy = dpdy(height);
  var geo = normalize(in.normal);
  var flatN = normalize(cross(dpdyW, dpdxW));
  if (dot(flatN, frame.camPos.xyz - in.world) < 0.0) { flatN = -flatN; }
  if (pattern == 7u) { geo = flatN; }
  let r1 = cross(dpdyW, geo);
  let r2 = cross(geo, dpdxW);
  let det = dot(dpdxW, r1);
  let grad = sign(det) * (dhdx * r1 + dhdy * r2);
  let n = normalize(max(abs(det), 1e-12) * geo - grad);

  // Specular anti-aliasing: widen roughness by the normal variance.
  let nx = dpdx(n);
  let ny = dpdy(n);
  let variance = min(0.18, 0.25 * (dot(nx, nx) + dot(ny, ny)));
  rough = sqrt(clamp(rough * rough + variance, 0.0, 1.0));

  var out: GOut;
  out.albedoMetal = vec4f(sqrt(clamp(albedo, vec3f(0.0), vec3f(1.0))), metal);
  out.normalRough = vec4f(octEncode(n) * 0.5 + 0.5, clamp(rough, 0.035, 1.0), coat);
  out.emissiveId = vec4f(emissive, f32(in.ids.y));
  let cur = in.curClip.xy / in.curClip.w;
  let prev = in.prevClip.xy / in.prevClip.w;
  out.velocity = (cur - prev) * vec2f(0.5, -0.5);
  return out;
}
