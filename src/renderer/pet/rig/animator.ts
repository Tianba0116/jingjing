// 动作：每个姿态给出骨架参数的目标值，参数用弹簧追过去，所以姿态之间的切换是连续的。
// 头发、裙摆、鲸尾、鳍耳、呆毛是“跟随部位”：除了自己的目标，还会被身体的运动甩动——
// 身体往一边动，它们先落在后面，停下来时再荡过去、来回晃几下才停稳。
// 待机时有呼吸、轻微摆动和随机的小动作（抖耳朵、呆毛弹一下、歪头、摇尾巴、往旁边看），
// 眨眼分“半闭—全闭—半闭”几帧，偶尔连眨两下。
//
// 不碰 DOM：时间由调用方传进来，随机数用种子，测试可以重放。

import type { Look, PetPose } from '../pose';
import { REST, RIG_KEYS, deformPoint, smooth, type RigParams } from './rig';

const TAU = Math.PI * 2;

/** 一个弹簧：f 是固有频率（赫兹），z 是阻尼比（1 不回弹，越小晃得越久） */
interface SpringSpec {
  f: number;
  z: number;
}

const PRIMARY: SpringSpec = { f: 5, z: 0.95 };

const SPRINGS: Partial<Record<keyof RigParams, SpringSpec>> = {
  stretch: { f: 6.5, z: 0.45 },
  hang: { f: 4, z: 1 },
  bodyRot: { f: 4.5, z: 0.75 },
  turnX: { f: 4, z: 0.9 },
  turnY: { f: 4, z: 0.9 },
  hairL: { f: 1.6, z: 0.22 },
  hairR: { f: 1.5, z: 0.22 },
  skirt: { f: 2.2, z: 0.28 },
  flare: { f: 2.6, z: 0.3 },
  tail: { f: 1.6, z: 0.3 },
  finL: { f: 2.8, z: 0.26 },
  finR: { f: 2.7, z: 0.26 },
  ahoge: { f: 3.4, z: 0.14 },
  legs: { f: 3.2, z: 0.45 },
  armL: { f: 3.6, z: 0.5 },
  armR: { f: 3.6, z: 0.5 },
};

/**
 * 幅度上限：只有一张画，部位甩得太远会把旁边的画面拉变形。
 * 弹簧本身不受限，输出时用 tanh 软限幅，接近上限时慢慢变平，不会突然顶住
 */
const LIMITS: Partial<Record<keyof RigParams, number>> = {
  turnX: 1,
  turnY: 1,
  hairL: 9,
  hairR: 9,
  skirt: 5,
  flare: 0.04,
  tail: 0.26,
  finL: 0.32,
  finR: 0.32,
  ahoge: 0.38,
  armL: 0.15,
  armR: 0.15,
  legs: 5,
};

/** 跟随部位：算身体运动时先把它们当成 0 */
const FOLLOWERS: readonly (keyof RigParams)[] = ['hairL', 'hairR', 'skirt', 'flare', 'tail', 'finL', 'finR', 'ahoge'];

/** 用来测身体运动速度的几个点（立绘像素）：左右发梢、裙摆、尾鳍、呆毛、两只耳尖 */
const ANCHORS = {
  hairL: [70, 470],
  hairR: [395, 470],
  skirt: [232, 545],
  tail: [495, 395],
  ahoge: [205, 14],
  finL: [45, 235],
  finR: [460, 235],
} as const;
type AnchorKey = keyof typeof ANCHORS;
const ANCHOR_KEYS = Object.keys(ANCHORS) as AnchorKey[];

/** 一次性姿态的长度（秒），和 Pet.tsx 里回到待机的时间一致；超过后目标回到待机 */
const ONE_SHOT: Partial<Record<PetPose, number>> = {
  landing: 0.42,
  touched: 0.6,
  pat: 0.9,
  eat: 1.4,
  dizzy: 1,
  gulp: 1.3,
  refuse: 1.1,
};

/** 这些姿态会眨眼，眼睛也会看鼠标 */
const BLINKING: ReadonlySet<PetPose> = new Set(['idle', 'landing', 'touched', 'catch']);

/** 脸上需要逐帧变化的部分；表情本身由姿态决定 */
export interface FaceState {
  pose: PetPose;
  /** 眼皮：0 睁开，1 闭上 */
  lid: number;
  /** 虹膜偏移 -1～1 */
  irisX: number;
  irisY: number;
  /** 嚼东西时嘴张开的程度 0～1 */
  chew: number;
}

type IdleEvent = 'flickL' | 'flickR' | 'flickBoth' | 'boing' | 'tilt' | 'wag' | 'glance' | 'hop';

const IDLE_EVENTS: readonly [IdleEvent, number][] = [
  ['flickL', 2],
  ['flickR', 2],
  ['flickBoth', 1],
  ['boing', 2],
  ['tilt', 2],
  ['wag', 2],
  ['glance', 1.5],
  ['hop', 0.8],
];

/** 小而确定的随机数（mulberry32），同一个种子得到同一串结果 */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 在 [a, b] 里从 0 升到 1，[c, d] 里落回 0 */
function envelope(t: number, a: number, b: number, c: number, d: number): number {
  return smooth(a, b, t) * (1 - smooth(c, d, t));
}

const MAX_STEP = 1 / 120;

export class PetAnimator {
  /** 当前的骨架参数，每次 step 之后更新 */
  readonly params: RigParams = { ...REST };
  readonly face: FaceState = { pose: 'idle', lid: 0, irisX: 0, irisY: 0, chew: 0 };
  private chew = 0;

  /** 弹簧的位置和速度；params 是它限幅后的结果 */
  private readonly state: RigParams = { ...REST };
  private readonly velocity: RigParams = { ...REST };
  private readonly target: RigParams = { ...REST };
  private readonly random: () => number;
  private pose: PetPose = 'idle';
  private poseTime = 0;
  private clock = 0;
  private look: { dx: number; dy: number } = { dx: 0, dy: 0 };
  private hasLook = false;
  private still = false;
  /** 没有鼠标可看时，往旁边看一眼的视线 */
  private glance = 0;

  private nextBlink: number;
  private blinkTime = -1;
  private doubleBlink = false;

  private nextEvent: number;
  private event: IdleEvent | null = null;
  private eventTime = 0;
  private eventSide = 1;

  private readonly anchorPrev: Record<AnchorKey, [number, number]>;
  private readonly anchorVel: Record<AnchorKey, [number, number]>;
  private readonly anchorScratch: RigParams = { ...REST };
  private readonly point: [number, number] = [0, 0];

  constructor(seed = 1) {
    this.random = seededRandom(seed);
    this.nextBlink = 1.5 + this.random() * 2;
    this.nextEvent = 3 + this.random() * 4;
    this.anchorPrev = {} as Record<AnchorKey, [number, number]>;
    this.anchorVel = {} as Record<AnchorKey, [number, number]>;
    for (const key of ANCHOR_KEYS) {
      this.anchorPrev[key] = [ANCHORS[key][0], ANCHORS[key][1]];
      this.anchorVel[key] = [0, 0];
    }
  }

  /** 降低动态效果：停在静止姿势，只换表情，不眨眼 */
  setStill(still: boolean): void {
    this.still = still;
    if (still) {
      Object.assign(this.params, REST);
      Object.assign(this.state, REST);
      Object.assign(this.velocity, REST);
      this.face.lid = 0;
      this.face.chew = 0;
      this.face.irisX = 0;
      this.face.irisY = 0;
      this.blinkTime = -1;
    }
  }

  setLook(look: Look): void {
    this.hasLook = look !== null;
    this.look = look ?? { dx: 0, dy: 0 };
  }

  setPose(pose: PetPose): void {
    if (pose === this.pose) return;
    const previous = this.pose;
    this.pose = pose;
    this.poseTime = 0;
    this.face.pose = pose;
    this.event = null;
    if (!BLINKING.has(pose)) this.blinkTime = -1;
    if (!this.still) this.kick(pose, previous);
  }

  /** 是否在做明显的动作：调用方据此决定帧率 */
  get busy(): boolean {
    if (this.still) return false;
    if (this.pose !== 'idle' && this.pose !== 'reading') return true;
    if (this.blinkTime >= 0 || this.event !== null) return true;
    // 刚回到待机，弹簧还在晃
    return Math.abs(this.velocity.stretch) > 0.05 || Math.abs(this.velocity.bodyRot) > 0.05 || Math.abs(this.velocity.ahoge) > 0.3;
  }

  /** 往前走 dt 秒 */
  step(dt: number): void {
    if (this.still) return;
    // 窗口被挡住或卡顿后回来，不一次补太多
    let left = Math.min(Math.max(dt, 0), 0.1);
    const total = left;
    while (left > 1e-6) {
      const h = Math.min(left, MAX_STEP);
      this.advance(h);
      left -= h;
    }
    this.trackAnchors(total);
  }

  private advance(h: number): void {
    this.clock += h;
    this.poseTime += h;
    this.updateBlink(h);
    this.updateIdleEvent(h);
    this.computeTargets();
    this.addInertia();
    for (const key of RIG_KEYS) {
      const spec = SPRINGS[key] ?? PRIMARY;
      const w = TAU * spec.f;
      const x = this.state[key];
      const accel = -w * w * (x - this.target[key]) - 2 * spec.z * w * this.velocity[key];
      this.velocity[key] += accel * h;
      const next = x + this.velocity[key] * h;
      this.state[key] = next;
      const limit = LIMITS[key];
      this.params[key] = limit === undefined ? next : limit * Math.tanh(next / limit);
    }
    // 虹膜很快地跟过去，像转眼珠
    const follow = BLINKING.has(this.pose) && this.hasLook;
    const k = 1 - Math.exp(-h * 18);
    this.face.irisX += ((follow ? this.look.dx : this.glance) - this.face.irisX) * k;
    this.face.irisY += ((follow ? this.look.dy : 0) - this.face.irisY) * k;
    this.face.chew = this.chew;
  }

  /** 进入姿态时的一下冲击：落地压扁、耳朵一甩、呆毛一弹 */
  private kick(pose: PetPose, previous: PetPose): void {
    const v = this.velocity;
    switch (pose) {
      case 'landing':
        v.stretch -= previous === 'lifted' ? 4.5 : 3;
        v.flare += 1.6;
        v.finL -= 3.2;
        v.finR -= 3;
        v.ahoge += 5;
        break;
      case 'touched':
        v.stretch += 0.9;
        v.finL += 4;
        v.finR += 4;
        v.ahoge -= 6;
        break;
      case 'lifted':
        v.stretch += 1.2;
        v.ahoge += 4;
        v.legs += 30;
        break;
      case 'gulp':
        v.ahoge += 3;
        break;
      case 'pat':
        v.ahoge -= 4;
        break;
      default:
        break;
    }
  }

  private updateBlink(h: number): void {
    if (!BLINKING.has(this.pose)) {
      this.face.lid = 0;
      return;
    }
    if (this.blinkTime < 0) {
      this.nextBlink -= h;
      if (this.nextBlink <= 0) {
        this.blinkTime = 0;
        this.doubleBlink = this.random() < 0.18;
      }
      this.face.lid = 0;
      return;
    }
    this.blinkTime += h;
    const length = this.doubleBlink ? 0.36 : 0.16;
    const t = this.doubleBlink && this.blinkTime > 0.18 ? this.blinkTime - 0.2 : this.blinkTime;
    // 半闭 45 毫秒，全闭 65 毫秒，再半闭 50 毫秒
    this.face.lid = t < 0 ? 0 : t < 0.045 ? 0.55 : t < 0.11 ? 1 : t < 0.16 ? 0.5 : 0;
    if (this.blinkTime >= length) {
      this.blinkTime = -1;
      this.face.lid = 0;
      this.nextBlink = 2.2 + this.random() * 4;
    }
  }

  private updateIdleEvent(h: number): void {
    if (this.pose !== 'idle') return;
    if (this.event !== null) {
      this.eventTime += h;
      if (this.eventTime > 2.4) this.event = null;
      return;
    }
    this.nextEvent -= h;
    if (this.nextEvent > 0) return;
    this.nextEvent = 3.5 + this.random() * 5.5;
    this.event = this.pickEvent();
    this.eventTime = 0;
    this.eventSide = this.random() < 0.5 ? -1 : 1;
    const v = this.velocity;
    // 抖耳朵、弹呆毛、蹦一下是一次冲击，其余的在 computeTargets 里按时间展开
    if (this.event === 'flickL' || this.event === 'flickBoth') v.finL += 4.5;
    if (this.event === 'flickR' || this.event === 'flickBoth') v.finR += 4.5;
    if (this.event === 'boing') v.ahoge += 6 * this.eventSide;
    if (this.event === 'hop') {
      v.stretch += 1.1;
      v.ahoge += 3;
      v.finL -= 2;
      v.finR -= 2;
    }
  }

  private pickEvent(): IdleEvent {
    let total = 0;
    for (const [, weight] of IDLE_EVENTS) total += weight;
    let roll = this.random() * total;
    for (const [event, weight] of IDLE_EVENTS) {
      roll -= weight;
      if (roll <= 0) return event;
    }
    return 'boing';
  }

  private computeTargets(): void {
    const g = this.target;
    Object.assign(g, REST);
    this.glance = 0;
    this.chew = 0;
    const c = this.clock;
    const lookX = this.hasLook ? this.look.dx : 0;
    const lookY = this.hasLook ? this.look.dy : 0;

    // 一直在的：呼吸和各部位慢慢地、各自错开地晃
    const breath = Math.sin((TAU * c) / 3.4);
    g.breathe = breath;
    g.headY = -breath * 0.4;
    g.headRot = 0.016 * Math.sin((TAU * c) / 7.3);
    g.hairL = 1.6 * Math.sin((TAU * c) / 4.1 + 1);
    g.hairR = 1.6 * Math.sin((TAU * c) / 4.6);
    g.skirt = 0.6 * Math.sin((TAU * c) / 3.4 + 0.5);
    g.tail = 0.05 * Math.sin((TAU * c) / 2.9);
    g.finL = 0.03 * Math.sin((TAU * c) / 3.4 + 0.3);
    g.finR = 0.03 * Math.sin((TAU * c) / 3.4 + 0.9);
    g.ahoge = 0.04 * Math.sin((TAU * c) / 3.4 + 0.8);

    const pose = this.pose;
    const t = this.poseTime;
    const duration = ONE_SHOT[pose];
    // 一次性姿态播完之后（Pet.tsx 还没切回来之前）只剩待机的样子
    if (duration !== undefined && t > duration + 0.05) return;

    switch (pose) {
      case 'idle':
        g.headRot += lookX * 0.05;
        g.turnX = lookX * 0.85;
        g.turnY = lookY * 0.7;
        this.idleEventTargets(g);
        break;
      case 'landing':
        break;
      case 'touched': {
        // 被戳一下：缩一下脖子、左右扭两下
        const decay = Math.exp(-3.2 * t);
        g.bodyRot = 0.07 * Math.sin(TAU * 2.2 * t) * decay;
        g.headRot += 0.05 * Math.sin(TAU * 2.2 * t - 0.6) * decay;
        g.headY += 2 * envelope(t, 0, 0.08, 0.25, 0.5);
        g.turnX = lookX * 0.85;
        g.turnY = lookY * 0.7;
        g.armL = g.armR = 0.07 * envelope(t, 0, 0.1, 0.35, 0.6);
        break;
      }
      case 'pat': {
        // 被摸头：歪头往手心里蹭，耳朵放松垂下来，尾巴摇
        const e = envelope(t, 0, 0.18, 0.7, 0.95);
        g.headRot += 0.07 * e + 0.025 * Math.sin(TAU * 1.6 * t) * e;
        g.headY += 3.5 * e;
        g.turnY = 0.3 * e;
        g.stretch = -0.025 * e;
        g.finL = -0.22 * e;
        g.finR = -0.2 * e;
        g.tail = 0.16 * Math.sin(TAU * 2.6 * t) * e;
        g.bodyRot = 0.015 * Math.sin(TAU * 1.1 * t) * e;
        g.armL = g.armR = 0.05 * e;
        break;
      }
      case 'eat': {
        // 嚼东西：嘴一张一合，头跟着点，尾巴摇，手抬起来一点
        const chew = 0.5 + 0.5 * Math.sin(TAU * 3.3 * t - Math.PI / 2);
        const e = envelope(t, 0, 0.12, 1.15, 1.4);
        this.chew = chew * e;
        g.headY += 1.6 * chew * e;
        g.headRot += 0.03 * Math.sin(TAU * 1.6 * t) * e;
        g.tail = 0.14 * Math.sin(TAU * 2.2 * t) * e;
        g.finL = g.finR = 0.12 * e;
        g.armL = g.armR = 0.08 * e;
        g.stretch = 0.01 * chew * e;
        break;
      }
      case 'dizzy': {
        // 晕了：头画圈，身子跟着慢半拍
        const a = 1 - smooth(0.6, 1, t);
        const phase = TAU * 1.5 * t;
        g.headRot += 0.1 * Math.sin(phase) * a;
        g.headX = 4 * Math.cos(phase) * a;
        g.turnX = 0.5 * Math.cos(phase) * a;
        g.bodyRot = 0.04 * Math.sin(phase - 0.6) * a;
        g.finL = g.finR = -0.15 * a;
        break;
      }
      case 'catch': {
        // 有吃的拖过来：往前探、手伸出来、尾巴摇得很快
        g.stretch = -0.02 + 0.015 * Math.sin(TAU * 1.4 * t);
        g.headY += 2.5;
        g.headRot += 0.02 * Math.sin(TAU * 0.9 * t) + lookX * 0.04;
        g.turnX = lookX * 0.85;
        g.turnY = 0.3 + lookY * 0.4;
        g.armL = g.armR = 0.12;
        g.tail = 0.15 * Math.sin(TAU * 2.8 * t);
        g.finL = g.finR = 0.18;
        break;
      }
      case 'wary': {
        // 吃不了的东西：往后缩、扭头、耳朵贴下去，微微发抖
        g.bodyRot = -0.035;
        g.headX = -3 + 0.5 * Math.sin(TAU * 9 * t);
        g.turnX = -0.4;
        g.finL = g.finR = -0.35;
        g.armL = g.armR = -0.05;
        g.tail = 0.05;
        g.stretch = -0.015;
        break;
      }
      case 'gulp': {
        // 吞下：先压下去鼓着腮帮子嚼，咽下去之后弹起来，耳朵竖起、尾巴摇
        g.stretch = -0.06 * envelope(t, 0, 0.12, 0.25, 0.38) + 0.035 * envelope(t, 0.38, 0.5, 0.6, 0.8);
        g.headY += 3 * envelope(t, 0, 0.15, 0.3, 0.45);
        this.chew = (0.5 + 0.5 * Math.sin(TAU * 3.8 * t - Math.PI / 2)) * (1 - smooth(0.6, 0.85, t));
        const after = envelope(t, 0.4, 0.55, 1.05, 1.3);
        g.finL = g.finR = 0.25 * after;
        g.tail = 0.15 * Math.sin(TAU * 2.4 * t) * after;
        g.armL = g.armR = 0.06 * after;
        break;
      }
      case 'refuse': {
        // 摇头：头左右甩，脸也跟着转，耳朵垂下
        const a = envelope(t, 0, 0.08, 0.8, 1.1);
        const s = Math.sin(TAU * 2.3 * t);
        g.headRot += 0.09 * s * a;
        g.turnX = 0.55 * s * a;
        g.finL = g.finR = -0.25 * a;
        g.tail = 0.08 * Math.sin(TAU * 1.2 * t) * a;
        g.armL = g.armR = -0.04 * a;
        break;
      }
      case 'reading': {
        // 低头看纸，慢慢地点头；手不动，免得和纸分开
        const nod = Math.sin((TAU * t) / 2.4);
        g.headY += 4 + 1.2 * nod;
        g.turnY = 0.7;
        g.headRot += -0.025 + 0.012 * nod;
        g.finL = g.finR = -0.08;
        g.tail = 0.04 * Math.sin((TAU * c) / 4.2);
        break;
      }
      case 'lifted': {
        // 被拎起来：吊着荡，腿乱踢、手乱挥，耳朵贴平
        const swing = (TAU * t) / 1.15;
        g.hang = 1;
        g.bodyRot = 0.065 * Math.sin(swing);
        g.stretch = 0.03;
        g.legs = 3.5 * Math.sin(TAU * 1.7 * t);
        g.armL = 0.09 + 0.04 * Math.sin(TAU * 1.7 * t + 1);
        g.armR = 0.09 + 0.04 * Math.sin(TAU * 1.7 * t + 2.2);
        g.finL = g.finR = -0.2;
        g.turnY = -0.3;
        g.tail = 0.12 * Math.sin(TAU * 1.7 * t + 2);
        g.breathe = 0;
        break;
      }
    }
  }

  private idleEventTargets(g: RigParams): void {
    const t = this.eventTime;
    const s = this.eventSide;
    switch (this.event) {
      case 'tilt': {
        const e = envelope(t, 0, 0.35, 1.6, 2.2);
        g.headRot += 0.06 * s * e;
        g.turnX += 0.25 * s * e;
        if (s > 0) g.finR += 0.12 * e;
        else g.finL += 0.12 * e;
        break;
      }
      case 'wag':
        g.tail += 0.2 * Math.sin(TAU * 2.6 * t) * envelope(t, 0, 0.15, 1.2, 1.6);
        break;
      case 'glance':
        if (!this.hasLook) {
          const e = envelope(t, 0, 0.25, 1.5, 1.9);
          g.turnX = 0.7 * s * e;
          g.headRot += 0.02 * s * e;
          this.glance = s * e;
        }
        break;
      default:
        break;
    }
  }

  /** 身体运动甩动跟随部位：测几个点的速度，跟随部位往反方向落后 */
  private addInertia(): void {
    const g = this.target;
    const v = this.anchorVel;
    g.hairL -= v.hairL[0] * 0.035;
    g.hairR -= v.hairR[0] * 0.035;
    g.skirt -= v.skirt[0] * 0.025;
    g.flare += Math.max(0, v.skirt[1]) * 0.0004;
    g.tail -= (v.tail[0] * 0.035) / 150;
    g.ahoge -= (v.ahoge[0] * 0.03) / 40;
    // 往上动时耳尖落在下面
    g.finL += (v.finL[1] * 0.03) / 80;
    g.finR += (v.finR[1] * 0.03) / 80;
  }

  private trackAnchors(dt: number): void {
    if (dt <= 0) return;
    const p = this.anchorScratch;
    Object.assign(p, this.params);
    for (const key of FOLLOWERS) p[key] = 0;
    // 速度做一点平滑，免得帧间隔抖动带来抽动
    const k = 1 - Math.exp(-dt * 20);
    for (const key of ANCHOR_KEYS) {
      const [x, y] = ANCHORS[key];
      deformPoint(x, y, p, this.point);
      const prev = this.anchorPrev[key];
      const vel = this.anchorVel[key];
      const vx = (this.point[0] - prev[0]) / dt;
      const vy = (this.point[1] - prev[1]) / dt;
      vel[0] += (Math.max(-400, Math.min(400, vx)) - vel[0]) * k;
      vel[1] += (Math.max(-400, Math.min(400, vy)) - vel[1]) * k;
      prev[0] = this.point[0];
      prev[1] = this.point[1];
    }
  }
}
