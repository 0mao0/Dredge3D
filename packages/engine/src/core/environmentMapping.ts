/** 将现有天空视线转换为站点上半球方向，保持实际散射、云密度和受光代码同源。 */
export function hemisphereSource(source: string): string {
  const replacements = [
    ["float depth = texture(depthTexture, uv).r;", "float depth = 1.0;"],
    ["vec3 ro = czm_viewerPositionWC;", "vec3 ro = u_envOrigin;"],
    ["vec3 rd = skyRayDir(uv);", "vec3 rd = envDirection(uv);"],
  ];
  for (const [from, to] of replacements) {
    if (!source.includes(from)) throw new Error(`环境着色器缺少转换边界: ${from}`);
    source = source.replace(from, to);
  }
  source = source.replaceAll("czm_sunDirectionWC", "u_envSunDirectionWC");
  return /* glsl */ `
uniform vec3 u_envOrigin;
uniform vec3 u_envUp;
uniform vec3 u_envSunDirectionWC;
vec3 envDirection(vec2 uv) {
  vec3 east = normalize(cross(vec3(0.0, 0.0, 1.0), u_envUp));
  vec3 north = cross(u_envUp, east);
  float azimuth = (uv.x - 0.5) * 6.283185307;
  float zenith = uv.y * 1.570796327;
  return normalize((east * cos(azimuth) + north * sin(azimuth)) * sin(zenith) + u_envUp * cos(zenith));
}
${source}`;
}
