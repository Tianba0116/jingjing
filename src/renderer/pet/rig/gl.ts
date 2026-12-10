// 用 WebGL 画变形后的网格：立绘、脸、纸卷各是一张贴图，铺在各自的网格上，
// 网格顶点每帧按骨架参数移动（rig.ts），GPU 只负责贴图和混合。
// 贴图边长都是 2 的幂，这样 WebGL 1 也能生成多级纹理：立绘缩到窗口大小时不会出锯齿和闪烁。

import { deformGrid, gridWeights, makeGrid, type Grid, type RigParams } from './rig';

/** 网格格子边长（立绘像素）。叠加层的左上角也对齐这个间距，三张网格的变形完全一致 */
export const CELL = 12;

/** 立绘在 640×640 画布里的位置：身体中线对准画布中线，脚底离下边留出影子的位置 */
export const VIEW = 640;
export const ART_X = 85;
export const ART_Y = 16;

const VERTEX = `
attribute vec2 a_pos;
attribute vec2 a_uv;
uniform vec4 u_xf;
varying vec2 v_uv;
void main() {
  v_uv = a_uv;
  gl_Position = vec4(a_pos * u_xf.xy + u_xf.zw, 0.0, 1.0);
}`;

// 缩小时多级纹理会偏糊，往清晰的一级偏一点
const FRAGMENT = `
precision mediump float;
uniform sampler2D u_tex;
varying vec2 v_uv;
void main() {
  gl_FragColor = texture2D(u_tex, v_uv, -0.45);
}`;

interface Mesh {
  grid: Grid;
  weights: Float32Array;
  pos: Float32Array;
  posBuffer: WebGLBuffer;
  uvBuffer: WebGLBuffer;
  indexBuffer: WebGLBuffer;
  texture: WebGLTexture;
}

export type LayerName = 'art' | 'face' | 'scroll';

/** 不小于 n 的 2 的幂 */
export function pow2(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

export class RigRenderer {
  private readonly meshes = new Map<LayerName, Mesh>();
  private readonly aPos: number;
  private readonly aUv: number;
  private readonly uXf: WebGLUniformLocation | null;

  private constructor(
    private readonly gl: WebGLRenderingContext,
    program: WebGLProgram,
  ) {
    gl.useProgram(program);
    this.aPos = gl.getAttribLocation(program, 'a_pos');
    this.aUv = gl.getAttribLocation(program, 'a_uv');
    this.uXf = gl.getUniformLocation(program, 'u_xf');
    gl.uniform1i(gl.getUniformLocation(program, 'u_tex'), 0);
    gl.enableVertexAttribArray(this.aPos);
    gl.enableVertexAttribArray(this.aUv);
    gl.enable(gl.BLEND);
    // 贴图上传时已经预乘透明度
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.clearColor(0, 0, 0, 0);
  }

  /** 拿不到 WebGL（显卡被禁用等）时返回 null，调用方改用静态画法 */
  static create(canvas: HTMLCanvasElement): RigRenderer | null {
    const gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false });
    if (!gl) return null;
    const program = gl.createProgram();
    const vs = compile(gl, gl.VERTEX_SHADER, VERTEX);
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT);
    if (!program || !vs || !fs) return null;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
    return new RigRenderer(gl, program);
  }

  /**
   * 登记一层：rect 是它在立绘上的范围，source 的左上角对应 rect 的左上角，
   * source 的宽高必须是 2 的幂（多出来的部分透明）。
   */
  addLayer(name: LayerName, rect: readonly [number, number, number, number], source: TexImageSource & { width: number; height: number }): void {
    const gl = this.gl;
    const grid = makeGrid(rect[0], rect[1], rect[2], rect[3], CELL, source.width, source.height);
    const posBuffer = gl.createBuffer();
    const uvBuffer = gl.createBuffer();
    const indexBuffer = gl.createBuffer();
    const texture = gl.createTexture();
    if (!posBuffer || !uvBuffer || !indexBuffer || !texture) throw new Error('WebGL 资源创建失败');
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, grid.rest, gl.DYNAMIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, grid.uv, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, grid.index, gl.STATIC_DRAW);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    this.meshes.set(name, {
      grid,
      weights: gridWeights(grid.rest),
      pos: new Float32Array(grid.rest.length),
      posBuffer,
      uvBuffer,
      indexBuffer,
      texture,
    });
    this.upload(name, source);
  }

  /** 重新上传某一层的贴图（脸换表情、眨眼时） */
  upload(name: LayerName, source: TexImageSource): void {
    const mesh = this.meshes.get(name);
    if (!mesh) return;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, mesh.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.generateMipmap(gl.TEXTURE_2D);
  }

  /** 画一帧。width、height 是画布的像素尺寸 */
  draw(params: RigParams, layers: readonly LayerName[], width: number, height: number): void {
    const gl = this.gl;
    gl.viewport(0, 0, width, height);
    gl.clear(gl.COLOR_BUFFER_BIT);
    // 立绘像素 → 裁剪坐标
    const s = 2 / VIEW;
    gl.uniform4f(this.uXf, s, -s, ART_X * s - 1, 1 - ART_Y * s);
    for (const name of layers) {
      const mesh = this.meshes.get(name);
      if (!mesh) continue;
      deformGrid(mesh.grid.rest, mesh.weights, params, mesh.pos);
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.posBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, mesh.pos);
      gl.vertexAttribPointer(this.aPos, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, mesh.uvBuffer);
      gl.vertexAttribPointer(this.aUv, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indexBuffer);
      gl.bindTexture(gl.TEXTURE_2D, mesh.texture);
      gl.drawElements(gl.TRIANGLES, mesh.grid.index.length, gl.UNSIGNED_SHORT, 0);
    }
  }

  get lost(): boolean {
    return this.gl.isContextLost();
  }
}

function compile(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  return gl.getShaderParameter(shader, gl.COMPILE_STATUS) ? shader : null;
}
