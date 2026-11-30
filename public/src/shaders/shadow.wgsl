@group(0) @binding(1) var<storage, read> instances: array<Instance>;
@group(0) @binding(2) var<storage, read> clusters: array<Cluster>;
@group(0) @binding(3) var<storage, read> vertices: array<vec4u>;
@group(0) @binding(4) var<storage, read> triangles: array<u32>;
@group(1) @binding(0) var<storage, read> visibleList: array<vec2u>;
@group(1) @binding(1) var<uniform> lightViewProj: mat4x4f;

@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> @builtin(position) vec4f {
  let entry = visibleList[ii];
  let c = clusters[entry.y];
  let tri = vi / 3u;
  if (tri >= c.triCount) { return vec4f(0.0); }
  let packed = triangles[c.triOffset + tri];
  let v = vertices[c.vertexOffset + ((packed >> (8u * (vi % 3u))) & 255u)];
  let inst = instances[entry.x];
  let world = inst.pos + quatRotate(inst.rot, bitcast<vec3f>(v.xyz) * inst.stretch * inst.scale);
  var clip = lightViewProj * vec4f(world, 1.0);
  clip.z = max(clip.z, 0.0);  // pancake casters in front of the near plane
  return clip;
}
