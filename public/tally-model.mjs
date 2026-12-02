// Both outlines use the same cut. Removing the display gap fits every tooth into its mate.
const joint = [
  [-2.45, 0], [-1.23, 0], [-1.23, .26], [-.72, .26],
  [-.72, -.11], [-.18, -.11], [-.18, .26], [.36, .26],
  [.36, -.11], [.91, -.11], [.91, 0], [2.45, 0]
];
const upperRim = [[2.45, .51], [2.40, .67], [2.26, .81], [2.06, .87],
  [-2.06, .87], [-2.26, .81], [-2.40, .67], [-2.45, .51]];
const profiles = [
  {outline: [...joint, ...upperRim], offset: .32, material: 0},
  {outline: [...joint].reverse().concat(upperRim.map(([x, y]) => [-x, -y])), offset: -.32, material: 1}
];

const cross2 = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
function triangulate(points) {
  const remaining = points.map((_, i) => i);
  const triangles = [];
  while (remaining.length > 3) {
    const ear = remaining.findIndex((b, i) => {
      const a = remaining[(i + remaining.length - 1) % remaining.length];
      const c = remaining[(i + 1) % remaining.length];
      if (cross2(points[a], points[b], points[c]) < 1e-7) return false;
      return !remaining.some(k => k !== a && k !== b && k !== c &&
        cross2(points[a], points[b], points[k]) >= -1e-7 &&
        cross2(points[b], points[c], points[k]) >= -1e-7 &&
        cross2(points[c], points[a], points[k]) >= -1e-7);
    });
    if (ear < 0) throw new Error("Invalid tally outline.");
    triangles.push([remaining[(ear + remaining.length - 1) % remaining.length],
      remaining[ear], remaining[(ear + 1) % remaining.length]]);
    remaining.splice(ear, 1);
  }
  triangles.push(remaining);
  return triangles;
}

function buildMesh() {
  const vertices = [];
  for (const {outline, offset, material} of profiles) {
    const edgeNormals = outline.map(([x, y], i) => {
      const [nx, ny] = outline[(i + 1) % outline.length];
      const length = Math.hypot(nx - x, ny - y);
      return [(y - ny) / length, (nx - x) / length];
    });
    // Intersections of the inset edge lines give matching bevels at concave teeth too.
    const miters = edgeNormals.map((next, i) => {
      const prev = edgeNormals[(i + outline.length - 1) % outline.length];
      const divisor = 1 + prev[0] * next[0] + prev[1] * next[1];
      return [(prev[0] + next[0]) / divisor, (prev[1] + next[1]) / divisor];
    });
    const ring = (z, inset) => outline.map(([x, y], i) =>
      [x + inset * miters[i][0], y + inset * miters[i][1] + offset, z]);
    const rings = [ring(-.32, .105), ring(-.295, .059), ring(-.225, 0),
      ring(.185, 0), ring(.271, .045), ring(.326, .128)];
    const addTriangle = (a, b, c, bevel) => {
      const ab = b.map((v, i) => v - a[i]);
      const ac = c.map((v, i) => v - a[i]);
      const normal = [ab[1] * ac[2] - ab[2] * ac[1], ab[2] * ac[0] - ab[0] * ac[2], ab[0] * ac[1] - ab[1] * ac[0]];
      const length = Math.hypot(...normal);
      for (const p of [a, b, c]) vertices.push(...p, normal[0] / length, normal[1] / length, normal[2] / length, material, bevel);
    };
    const bottom = rings[0], top = rings.at(-1);
    for (const [a, b, c] of triangulate(top)) addTriangle(top[a], top[b], top[c], 0);
    for (const [a, b, c] of triangulate(bottom)) addTriangle(bottom[c], bottom[b], bottom[a], 0);
    for (let j = 1; j < rings.length; j++) {
      const lo = rings[j - 1], hi = rings[j];
      for (let i = 0; i < outline.length; i++) {
        const next = (i + 1) % outline.length;
        const bevel = j === 3 ? .12 : 1;
        addTriangle(lo[i], lo[next], hi[next], bevel);
        addTriangle(lo[i], hi[next], hi[i], bevel);
      }
    }
  }
  return new Float32Array(vertices);
}

const vertexShader = `
attribute vec3 aPosition;
attribute vec3 aNormal;
attribute vec2 aSurface;
uniform vec2 uAngles;
uniform vec2 uScale;
varying vec3 vWorld;
varying vec3 vLocal;
varying vec3 vNormal;
varying vec2 vSurface;
mat2 turn(float radians) {
  float c = cos(radians), s = sin(radians);
  return mat2(c, s, -s, c);
}
vec3 pose(vec3 v) {
  v.yz = turn(-0.74) * v.yz;
  v.xy = turn(0.38) * v.xy;
  v.xz = turn(-uAngles.x) * v.xz;
  v.yz = turn(uAngles.y) * v.yz;
  return v;
}
void main() {
  vWorld = pose(aPosition);
  vLocal = aPosition;
  vNormal = pose(aNormal);
  vSurface = aSurface;
  float distance = 9.0 - vWorld.z;
  gl_Position = vec4(vWorld.xy * uScale * 9.0, -vWorld.z * 0.85, distance);
}`;

const fragmentShader = `
precision mediump float;
varying vec3 vWorld;
varying vec3 vLocal;
varying vec3 vNormal;
varying vec2 vSurface;
void main() {
  vec3 n = normalize(vNormal);
  vec3 eye = normalize(vec3(0.0, 0.0, 9.0) - vWorld);
  vec3 ray = reflect(-eye, n);
  float pale = vSurface.x;
  vec3 deep = mix(vec3(0.11, 0.018, 0.25), vec3(0.26, 0.17, 0.48), pale);
  vec3 light = mix(vec3(0.62, 0.24, 0.90), vec3(0.88, 0.77, 0.99), pale);
  float key = max(dot(n, normalize(vec3(-0.33, 0.55, 0.78))), 0.0);
  float fill = max(dot(n, normalize(vec3(0.74, -0.48, 0.36))), 0.0);
  float gradient = 0.5 + 0.5 * sin(vLocal.x * 1.14 + vLocal.y * 1.8 + ray.x * 1.4);
  vec3 color = mix(deep, light, 0.06 + 0.43 * key + 0.13 * fill + 0.32 * gradient);
  // A wide studio light and a narrower reflected edge keep the facets legible on dark backgrounds.
  float strip = exp(-12.0 * abs(ray.x + 0.31 * ray.y + 0.06)) * smoothstep(0.0, 0.72, ray.y);
  float edge = exp(-18.0 * abs(ray.x - 0.57 * ray.y - 0.28));
  float fresnel = pow(1.0 - max(dot(n, eye), 0.0), 2.3);
  vec3 lightSample = vWorld + 2.7 * ray;
  float lightAxis = lightSample.x + 0.38 * lightSample.y;
  float panel = (1.0 - smoothstep(0.10, 0.67, abs(lightAxis + 0.36))) * smoothstep(0.08, 0.80, ray.y);
  vec3 through = refract(-eye, n, 0.64);
  float transmitted = 1.0 - smoothstep(0.01, 0.47, abs(vLocal.x * 0.48 - vLocal.y * 0.73 + through.x * 1.35 + 0.29));
  float side = step(0.05, vSurface.y) * (1.0 - step(0.2, vSurface.y));
  float internalEdge = side * (1.0 - smoothstep(0.0, 0.125, abs(vLocal.z + 0.175)));
  vec3 glow = mix(vec3(0.91, 0.63, 1.0), vec3(0.98, 0.94, 1.0), pale);
  color += glow * (0.20 * strip + 0.12 * edge + 0.25 * fresnel + 0.29 * panel
    + 0.12 * transmitted + 0.14 * internalEdge + vSurface.y * (0.055 + 0.21 * key));
  float opacity = mix(0.95, 0.87, pale) + 0.035 * fresnel;
  gl_FragColor = vec4(min(color, vec3(1.0)) * opacity, opacity);
}`;

function createRenderer(gl, vertices) {
  const program = gl.createProgram();
  const buffer = gl.createBuffer();
  const shaders = [];
  try {
    for (const [type, source] of [[gl.VERTEX_SHADER, vertexShader], [gl.FRAGMENT_SHADER, fragmentShader]]) {
      const shader = gl.createShader(type);
      shaders.push(shader);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
    for (const [name, size, offset] of [["aPosition", 3, 0], ["aNormal", 3, 12], ["aSurface", 2, 24]]) {
      const slot = gl.getAttribLocation(program, name);
      gl.enableVertexAttribArray(slot);
      gl.vertexAttribPointer(slot, size, gl.FLOAT, false, 32, offset);
    }
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);
    gl.clearColor(0, 0, 0, 0);
    const angles = gl.getUniformLocation(program, "uAngles");
    const scale = gl.getUniformLocation(program, "uScale");
    return {
      draw(yaw, pitch) {
        const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
        const aspect = width / height;
        const halfHeight = Math.max(2.06, 3.08 / aspect);
        gl.viewport(0, 0, width, height);
        gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
        gl.uniform2f(angles, yaw, pitch);
        gl.uniform2f(scale, 1 / (aspect * halfHeight), 1 / halfHeight);
        gl.drawArrays(gl.TRIANGLES, 0, vertices.length / 8);
      },
      dispose() { gl.deleteBuffer(buffer); gl.deleteProgram(program); }
    };
  } catch (error) {
    gl.deleteBuffer(buffer);
    gl.deleteProgram(program);
    throw error;
  } finally {
    for (const shader of shaders) gl.deleteShader(shader);
  }
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
export function mountTally(canvas) {
  canvas.dataset.ready = "false";
  let gl, vertices, renderer;
  try {
    gl = canvas.getContext("webgl", {alpha: true, antialias: true, depth: true, powerPreference: "low-power"});
    if (!gl) return null;
    vertices = buildMesh();
    renderer = createRenderer(gl, vertices);
  } catch {
    return null;
  }
  const win = canvas.ownerDocument.defaultView;
  const listeners = new AbortController();
  const {signal} = listeners;
  let frame = 0, destroyed = false;
  let yaw = 0, pitch = 0, hoverYaw = 0, hoverPitch = 0, drag = null;
  function draw() {
    frame = 0;
    if (destroyed || !renderer || gl.isContextLost()) return;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(win.devicePixelRatio || 1, 2, 2048 / Math.max(w, h));
    const width = Math.max(1, Math.round(w * dpr)), height = Math.max(1, Math.round(h * dpr));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    renderer.draw(yaw + hoverYaw, pitch + hoverPitch);
    if (canvas.dataset.ready !== "true") canvas.dataset.ready = "true";
  }
  function schedule() {
    if (!frame && !destroyed && renderer) frame = win.requestAnimationFrame(draw);
  }
  function reset() {
    yaw = pitch = hoverYaw = hoverPitch = 0;
    drag = null;
    schedule();
  }
  canvas.addEventListener("pointerdown", e => {
    if (drag || !e.isPrimary || e.button !== 0) return;
    drag = {id: e.pointerId, x: e.clientX, y: e.clientY, yaw: yaw + hoverYaw, pitch: pitch + hoverPitch};
    yaw = drag.yaw;
    pitch = drag.pitch;
    hoverYaw = hoverPitch = 0;
    canvas.setPointerCapture(e.pointerId);
    canvas.focus({preventScroll: true});
  }, {signal});
  canvas.addEventListener("pointermove", e => {
    if (drag) {
      if (e.pointerId !== drag.id) return;
      const sensitivity = 3.5 / Math.max(canvas.clientWidth, 180);
      yaw = drag.yaw + (e.clientX - drag.x) * sensitivity;
      pitch = clamp(drag.pitch + (e.clientY - drag.y) * sensitivity, -1.25, 1.25);
    } else {
      if (e.pointerType === "touch") return;
      const bounds = canvas.getBoundingClientRect();
      hoverYaw = ((e.clientX - bounds.left) / bounds.width - .5) * .22;
      hoverPitch = ((e.clientY - bounds.top) / bounds.height - .5) * .14;
    }
    schedule();
  }, {signal});
  function stopDrag(e) {
    if (e.pointerId === drag?.id) drag = null;
  }
  for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) canvas.addEventListener(event, stopDrag, {signal});
  canvas.addEventListener("pointerleave", () => {
    if (drag) return;
    hoverYaw = hoverPitch = 0;
    schedule();
  }, {signal});
  canvas.addEventListener("keydown", e => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    switch (e.key) {
      case "ArrowLeft": yaw -= .16; break;
      case "ArrowRight": yaw += .16; break;
      case "ArrowUp": pitch = clamp(pitch - .14, -1.25, 1.25); break;
      case "ArrowDown": pitch = clamp(pitch + .14, -1.25, 1.25); break;
      case "Home": reset(); break;
      default: return;
    }
    e.preventDefault();
    schedule();
  }, {signal});
  canvas.addEventListener("webglcontextlost", e => {
    e.preventDefault();
    renderer = null;
    drag = null;
    canvas.dataset.ready = "false";
  }, {signal});
  canvas.addEventListener("webglcontextrestored", () => {
    try { renderer = createRenderer(gl, vertices); schedule(); } catch { canvas.dataset.ready = "false"; }
  }, {signal});
  const observer = win.ResizeObserver ? new win.ResizeObserver(schedule) : null;
  observer?.observe(canvas);
  win.addEventListener("resize", schedule, {signal});
  draw();
  return {
    reset,
    destroy() {
      destroyed = true;
      listeners.abort();
      observer?.disconnect();
      win.cancelAnimationFrame(frame);
      renderer?.dispose();
      canvas.dataset.ready = "false";
    }
  };
}
