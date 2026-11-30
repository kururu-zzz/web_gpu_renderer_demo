struct Cluster {
  sphere: vec4f,
  cone: vec4f,
  selfSphere: vec4f,
  parentSphere: vec4f,
  selfError: f32,
  parentError: f32,
  vertexOffset: u32,
  triOffset: u32,
  triCount: u32,
  lod: u32,
  pad0: u32,
  pad1: u32,
}

struct Instance {
  pos: vec3f,
  scale: f32,
  rot: vec4f,
  prevPos: vec3f,
  prevScale: f32,
  prevRot: vec4f,
  stretch: vec3f,
  mesh: u32,
  material: u32,
  roughness: f32,
  pad0: u32,
  pad1: u32,
}
