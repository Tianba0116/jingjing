// 立绘的变形骨架：在整张立绘上铺一张网格，按部位权重移动网格顶点，
// 让头、刘海与脸、侧发、裙摆、鲸尾、鳍耳、呆毛、手臂、脚各自动起来，
// 而不是整张图一起缩放旋转。只有一张图，部位之间没有分层，所以每个部位的
// 权重在边界处平滑过渡、动作幅度控制在几个像素到十几个像素，避免明显拉扯。
//
// 坐标都是立绘原图像素（521×607）。这里不碰 DOM，测试可以直接用。

export interface RigParams {
  /** 整体平移（像素） */
  bodyX: number;
  bodyY: number;
  /** 整体旋转（弧度，顺时针为正），绕脚底或头顶（见 hang） */
  bodyRot: number;
  /** 拉长为正、压扁为负；宽度反向变化一半，看起来体积不变 */
  stretch: number;
  /** 0 站着（绕脚底）～1 被拎着（绕头顶） */
  hang: number;
  /** 呼吸 -1～1：上半身起伏，胸口微微变宽 */
  breathe: number;
  /** 头绕脖子旋转（弧度）和平移（像素） */
  headRot: number;
  headX: number;
  headY: number;
  /** 脸朝向 -1～1：五官和刘海往这边移，头发轮廓不动，看起来像转头 */
  turnX: number;
  turnY: number;
  /** 两侧长发发梢的横向摆动（像素） */
  hairL: number;
  hairR: number;
  /** 裙摆横向摆动（像素）和张开（比例） */
  skirt: number;
  flare: number;
  /** 鲸尾摆动（弧度），尾鳍摆得最多 */
  tail: number;
  /** 鳍耳（弧度），正值是耳尖往上翘 */
  finL: number;
  finR: number;
  /** 呆毛（弧度） */
  ahoge: number;
  /** 手臂（弧度），正值是手往上抬 */
  armL: number;
  armR: number;
  /** 两只脚横向摆动（像素），被拎着时踢腿 */
  legs: number;
}

export const REST: Readonly<RigParams> = Object.freeze({
  bodyX: 0,
  bodyY: 0,
  bodyRot: 0,
  stretch: 0,
  hang: 0,
  breathe: 0,
  headRot: 0,
  headX: 0,
  headY: 0,
  turnX: 0,
  turnY: 0,
  hairL: 0,
  hairR: 0,
  skirt: 0,
  flare: 0,
  tail: 0,
  finL: 0,
  finR: 0,
  ahoge: 0,
  armL: 0,
  armR: 0,
  legs: 0,
});

export const RIG_KEYS = Object.keys(REST) as (keyof RigParams)[];

export const ART_W = 521;
export const ART_H = 607;

/** 身体中线 */
const MID_X = 232;
/** 脚底中点：站着时整体绕这里转、压扁 */
const FEET: Pt = [232, 600];
/** 头顶：被拎着时绕这里摆 */
const TOP: Pt = [232, 30];
/** 身体中间：被拎着时绕这里拉长 */
const CENTER: Pt = [232, 320];
/** 脖子：头绕这里转 */
const NECK: Pt = [232, 322];
const AHOGE_ROOT: Pt = [228, 46];
const FIN_L_ROOT: Pt = [122, 230];
const FIN_R_ROOT: Pt = [345, 226];
const TAIL_PIVOT: Pt = [455, 565];
const SHOULDER_L: Pt = [172, 368];
const SHOULDER_R: Pt = [300, 372];

type Pt = readonly [number, number];

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** 平滑阶梯：x 从 e0 走到 e1 时由 0 平滑变到 1（e0 > e1 时反过来） */
export function smooth(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** 各部位的权重（0～1）。单独导出，测试用来检查部位之间互不干扰 */
export const weights = {
  head(_x: number, y: number): number {
    return 1 - smooth(292, 352, y);
  },
  /** 脸和刘海的鼓包：越靠近脸中心越接近 1 */
  face(x: number, y: number): number {
    const dx = (x - 230) / 92;
    const dy = (y - 248) / 72;
    const d = dx * dx + dy * dy;
    return d < 1 ? (1 - d) * (1 - d) : 0;
  },
  ahoge(x: number, y: number): number {
    // 呆毛左半圈垂得更低，右半圈根部更高
    const yb = lerp(52, 36, smooth(185, 205, x));
    return (1 - smooth(yb - 8, yb + 4, y)) * smooth(140, 156, x) * (1 - smooth(250, 264, x));
  },
  finL(x: number, y: number): number {
    return smooth(122, 96, x) * smooth(196, 208, y) * (1 - smooth(258, 272, y));
  },
  finR(x: number, y: number): number {
    return smooth(345, 372, x) * smooth(198, 210, y) * (1 - smooth(258, 272, y));
  },
  armL(x: number, y: number): number {
    // 手臂周围都是头发：上下的过渡带放宽，抬手时头发被带着弯，而不是被扯开
    return smooth(172, 128, x) * smooth(8, 50, x) * smooth(340, 366, y) * (1 - smooth(424, 450, y));
  },
  armR(x: number, y: number): number {
    return smooth(300, 344, x) * (1 - smooth(412, 440, x)) * smooth(346, 372, y) * (1 - smooth(426, 452, y));
  },
  hairL(x: number, y: number): number {
    // 裙子以下只剩裙边外面的一缕头发；手所在的那一段不动
    const bound = lerp(150, 80, smooth(425, 450, y));
    const zone = 1 - smooth(bound - 18, bound + 4, x);
    const hand = smooth(348, 362, y) * (1 - smooth(430, 444, y)) * smooth(36, 52, x);
    return smooth(285, 470, y) * zone * (1 - hand);
  },
  hairR(x: number, y: number): number {
    const bound = lerp(312, 382, smooth(425, 450, y));
    const zone = smooth(bound - 4, bound + 18, x);
    const hand = smooth(366, 378, y) * (1 - smooth(432, 444, y)) * (1 - smooth(414, 426, x));
    const tail = smooth(420, 440, x) * smooth(378, 392, y);
    return smooth(285, 470, y) * zone * (1 - hand) * (1 - tail);
  },
  tail(x: number, y: number): number {
    return smooth(428, 462, x) * smooth(372, 390, y);
  },
  skirt(x: number, y: number): number {
    return smooth(430, 530, y) * (1 - smooth(545, 566, y)) * smooth(45, 70, x) * (1 - smooth(395, 415, x));
  },
  legs(x: number, y: number): number {
    return smooth(552, 576, y) * smooth(138, 150, x) * (1 - smooth(318, 330, x));
  },
  /** 呼吸：脚不动，越往上抬得越多 */
  breath(_x: number, y: number): number {
    return 1 - smooth(330, 520, y);
  },
  torso(x: number, y: number): number {
    return smooth(300, 360, y) * (1 - smooth(420, 500, y)) * (1 - smooth(60, 120, Math.abs(x - MID_X)));
  },
};

/** 绕 pivot 旋转 angle（弧度），写回 out */
function rotate(out: [number, number], px: number, py: number, angle: number): void {
  if (angle === 0) return;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const dx = out[0] - px;
  const dy = out[1] - py;
  out[0] = px + dx * c - dy * s;
  out[1] = py + dx * s + dy * c;
}

/** 一个点上各部位的权重，按下面的顺序排成一行 */
const W_AHOGE = 0;
const W_FIN_L = 1;
const W_FIN_R = 2;
const W_ARM_L = 3;
const W_ARM_R = 4;
const W_TAIL = 5;
const W_HAIR_L = 6;
const W_HAIR_R = 7;
const W_SKIRT = 8;
const W_LEGS = 9;
const W_HEAD = 10;
const W_FACE = 11;
const W_BREATH = 12;
const W_TORSO = 13;
export const WEIGHT_COUNT = 14;

/** 算出 (x, y) 上各部位的权重，写进 out 从 offset 开始的 WEIGHT_COUNT 个位置 */
export function pointWeights(x: number, y: number, out: Float32Array, offset = 0): void {
  out[offset + W_AHOGE] = weights.ahoge(x, y);
  out[offset + W_FIN_L] = weights.finL(x, y);
  out[offset + W_FIN_R] = weights.finR(x, y);
  out[offset + W_ARM_L] = weights.armL(x, y);
  out[offset + W_ARM_R] = weights.armR(x, y);
  // 越往尾鳍摆得越多，尾巴根部几乎不动
  out[offset + W_TAIL] = weights.tail(x, y) * (0.4 + 0.6 * (1 - smooth(420, 560, y)));
  out[offset + W_HAIR_L] = weights.hairL(x, y);
  out[offset + W_HAIR_R] = weights.hairR(x, y);
  out[offset + W_SKIRT] = weights.skirt(x, y);
  out[offset + W_LEGS] = weights.legs(x, y);
  out[offset + W_HEAD] = weights.head(x, y);
  out[offset + W_FACE] = weights.face(x, y);
  out[offset + W_BREATH] = weights.breath(x, y);
  out[offset + W_TORSO] = weights.torso(x, y);
}

/**
 * 按事先算好的权重 w（从 o 开始）把 (x, y) 移到新位置，写进 out。
 * 顺序：先各部位自己的动作，再头，再呼吸，最后整体。外层的动作会带着里层一起走，
 * 比如头转的时候呆毛和鳍耳跟着转。
 */
export function deformWeighted(x: number, y: number, w: Float32Array, o: number, p: RigParams, out: [number, number]): [number, number] {
  out[0] = x;
  out[1] = y;

  let k = w[o + W_AHOGE] as number;
  if (k > 0) rotate(out, AHOGE_ROOT[0], AHOGE_ROOT[1], p.ahoge * k);
  k = w[o + W_FIN_L] as number;
  if (k > 0) rotate(out, FIN_L_ROOT[0], FIN_L_ROOT[1], p.finL * k);
  k = w[o + W_FIN_R] as number;
  // 右耳尖在根部右边，往上翘是逆时针
  if (k > 0) rotate(out, FIN_R_ROOT[0], FIN_R_ROOT[1], -p.finR * k);
  k = w[o + W_ARM_L] as number;
  if (k > 0) rotate(out, SHOULDER_L[0], SHOULDER_L[1], p.armL * k);
  k = w[o + W_ARM_R] as number;
  if (k > 0) rotate(out, SHOULDER_R[0], SHOULDER_R[1], -p.armR * k);
  k = w[o + W_TAIL] as number;
  if (k > 0) rotate(out, TAIL_PIVOT[0], TAIL_PIVOT[1], p.tail * k);

  out[0] += p.hairL * (w[o + W_HAIR_L] as number) + p.hairR * (w[o + W_HAIR_R] as number);
  k = w[o + W_SKIRT] as number;
  if (k > 0) out[0] += p.skirt * k + (x - MID_X) * p.flare * k;
  out[0] += p.legs * (w[o + W_LEGS] as number);

  // 转头：五官往朝向移，头发外沿稍微往反方向，像是脸在立体地转
  const head = w[o + W_HEAD] as number;
  if (head > 0) {
    const face = w[o + W_FACE] as number;
    out[0] += (p.turnX * 7 * face - p.turnX * 1.6 * (1 - face)) * head;
    out[1] += (p.turnY * 5 * face - p.turnY * 1.2 * (1 - face)) * head;
    rotate(out, NECK[0], NECK[1], p.headRot * head);
    out[0] += p.headX * head;
    out[1] += p.headY * head;
  }

  const br = w[o + W_BREATH] as number;
  if (br > 0) {
    out[1] -= p.breathe * 2.2 * br;
    out[0] += (x - MID_X) * p.breathe * 0.012 * (w[o + W_TORSO] as number);
  }

  // 整体：站着时绕脚底转，被拎着时绕头顶摆；拉长压扁站着时绕脚底，拎着时绕身体中间（免得出画）
  const h = p.hang;
  if (p.stretch !== 0) {
    const sx = lerp(FEET[0], CENTER[0], h);
    const sy = lerp(FEET[1], CENTER[1], h);
    out[0] = sx + (out[0] - sx) * (1 - p.stretch * 0.5);
    out[1] = sy + (out[1] - sy) * (1 + p.stretch);
  }
  rotate(out, lerp(FEET[0], TOP[0], h), lerp(FEET[1], TOP[1], h), p.bodyRot);
  out[0] += p.bodyX;
  out[1] += p.bodyY;
  return out;
}

const pointScratch = new Float32Array(WEIGHT_COUNT);

/** 单个点的变形（现算权重）：测试和跟踪部位位置时用 */
export function deformPoint(x: number, y: number, p: RigParams, out: [number, number]): [number, number] {
  pointWeights(x, y, pointScratch);
  return deformWeighted(x, y, pointScratch, 0, p, out);
}

export interface Grid {
  /** 顶点的原始位置（立绘像素），x、y 交替 */
  rest: Float32Array;
  /** 贴图坐标 */
  uv: Float32Array;
  index: Uint16Array;
  cols: number;
  rows: number;
}

/**
 * 在矩形 (x0, y0, w, h) 上铺网格，cell 是格子边长（像素）。
 * 贴图坐标按 texW×texH 的贴图算，矩形的左上角对应贴图的左上角。
 */
export function makeGrid(x0: number, y0: number, w: number, h: number, cell: number, texW: number, texH: number): Grid {
  const cols = Math.ceil(w / cell);
  const rows = Math.ceil(h / cell);
  const count = (cols + 1) * (rows + 1);
  if (count > 65535) throw new Error('网格太密');
  const rest = new Float32Array(count * 2);
  const uv = new Float32Array(count * 2);
  for (let r = 0; r <= rows; r += 1) {
    for (let c = 0; c <= cols; c += 1) {
      const i = (r * (cols + 1) + c) * 2;
      const lx = Math.min(c * cell, w);
      const ly = Math.min(r * cell, h);
      rest[i] = x0 + lx;
      rest[i + 1] = y0 + ly;
      uv[i] = lx / texW;
      uv[i + 1] = ly / texH;
    }
  }
  const index = new Uint16Array(cols * rows * 6);
  let k = 0;
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const a = r * (cols + 1) + c;
      const b = a + 1;
      const d = a + cols + 1;
      const e = d + 1;
      index[k++] = a;
      index[k++] = d;
      index[k++] = b;
      index[k++] = b;
      index[k++] = d;
      index[k++] = e;
    }
  }
  return { rest, uv, index, cols, rows };
}

/** 网格每个顶点的权重，只算一次 */
export function gridWeights(rest: Float32Array): Float32Array {
  const n = rest.length / 2;
  const out = new Float32Array(n * WEIGHT_COUNT);
  for (let i = 0; i < n; i += 1) pointWeights(rest[i * 2] as number, rest[i * 2 + 1] as number, out, i * WEIGHT_COUNT);
  return out;
}

const scratch: [number, number] = [0, 0];

/** 按参数移动整张网格，写进 out（长度和 rest 相同）；w 是 gridWeights 的结果 */
export function deformGrid(rest: Float32Array, w: Float32Array, p: RigParams, out: Float32Array): Float32Array {
  for (let i = 0, o = 0; i < rest.length; i += 2, o += WEIGHT_COUNT) {
    deformWeighted(rest[i] as number, rest[i + 1] as number, w, o, p, scratch);
    out[i] = scratch[0];
    out[i + 1] = scratch[1];
  }
  return out;
}
