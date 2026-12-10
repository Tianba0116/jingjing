import { describe, expect, it } from 'vitest';

import { PetAnimator, seededRandom } from '../../src/renderer/pet/rig/animator';
import { ART_H, ART_W, REST, RIG_KEYS, deformGrid, deformPoint, gridWeights, makeGrid, weights, type RigParams } from '../../src/renderer/pet/rig/rig';
import type { PetPose } from '../../src/renderer/pet/pose';

const EYE_L: [number, number] = [184, 252];
const EYE_R: [number, number] = [273, 243];
const MOUTH: [number, number] = [231, 283];
const FOOT_L: [number, number] = [185, 595];
const FOOT_R: [number, number] = [285, 595];
const TAIL_TIP: [number, number] = [495, 395];
const AHOGE_TOP: [number, number] = [205, 10];
const FIN_L_TIP: [number, number] = [40, 232];
const FIN_R_TIP: [number, number] = [455, 232];
const SKIRT_HEM: [number, number] = [120, 530];

function params(overrides: Partial<RigParams>): RigParams {
  return { ...REST, ...overrides };
}

function moved(point: [number, number], p: RigParams): number {
  const out: [number, number] = [0, 0];
  deformPoint(point[0], point[1], p, out);
  return Math.hypot(out[0] - point[0], out[1] - point[1]);
}

function at(point: [number, number], p: RigParams): [number, number] {
  return deformPoint(point[0], point[1], p, [0, 0]);
}

describe('立绘变形', () => {
  it('静止参数下每个点都不动', () => {
    for (let y = 0; y <= ART_H; y += 17) {
      for (let x = 0; x <= ART_W; x += 13) {
        expect(moved([x, y], REST)).toBeLessThan(1e-9);
      }
    }
  });

  it('局部部位动的时候，脸和脚不动', () => {
    const locals: Partial<RigParams>[] = [
      { tail: 0.3 },
      { hairL: 12 },
      { hairR: -12 },
      { skirt: 8, flare: 0.05 },
      { finL: 0.4 },
      { finR: -0.4 },
      { ahoge: 0.5 },
      { armL: 0.4, armR: 0.4 },
    ];
    for (const local of locals) {
      const p = params(local);
      for (const point of [EYE_L, EYE_R, MOUTH, FOOT_L, FOOT_R]) {
        expect(moved(point, p), JSON.stringify(local)).toBeLessThan(0.05);
      }
    }
  });

  it('每个部位确实能动起来', () => {
    expect(moved(TAIL_TIP, params({ tail: 0.2 }))).toBeGreaterThan(15);
    expect(moved(AHOGE_TOP, params({ ahoge: 0.3 }))).toBeGreaterThan(5);
    expect(moved(FIN_L_TIP, params({ finL: 0.3 }))).toBeGreaterThan(15);
    expect(moved(FIN_R_TIP, params({ finR: 0.3 }))).toBeGreaterThan(15);
    expect(moved([60, 470], params({ hairL: 10 }))).toBeGreaterThan(8);
    expect(moved(SKIRT_HEM, params({ skirt: 6 }))).toBeGreaterThan(4);
  });

  it('耳朵正值往上翘，左右一致', () => {
    expect(at(FIN_L_TIP, params({ finL: 0.3 }))[1]).toBeLessThan(FIN_L_TIP[1]);
    expect(at(FIN_R_TIP, params({ finR: 0.3 }))[1]).toBeLessThan(FIN_R_TIP[1]);
  });

  it('转头、歪头、呼吸时脚不离地', () => {
    const p = params({ headRot: 0.1, headX: 4, headY: 4, turnX: 1, turnY: 1, breathe: 1 });
    expect(moved(FOOT_L, p)).toBeLessThan(0.05);
    expect(moved(FOOT_R, p)).toBeLessThan(0.05);
    expect(moved(EYE_L, p)).toBeGreaterThan(5);
  });

  it('转脸时五官比头发轮廓移得多，看起来像在转头', () => {
    const p = params({ turnX: 1 });
    const eye = at(EYE_L, p)[0] - EYE_L[0];
    const outline = at([140, 120], p)[0] - 140;
    expect(eye).toBeGreaterThan(3);
    expect(outline).toBeLessThan(eye);
  });

  it('站着时整体绕脚底转，被拎着时绕头顶摆', () => {
    const standing = params({ bodyRot: 0.1 });
    expect(moved([232, 600], standing)).toBeLessThan(0.01);
    expect(moved([232, 30], standing)).toBeGreaterThan(40);
    const hanging = params({ bodyRot: 0.1, hang: 1 });
    expect(moved([232, 30], hanging)).toBeLessThan(0.01);
    expect(moved([232, 600], hanging)).toBeGreaterThan(40);
  });

  it('动作幅度上限以内，身体和脸上的网格不会撕开或翻过来', () => {
    // 外围的透明边上允许折叠（看不见），这里只查画着身体、脸和裙子的中间区域
    const grid = makeGrid(0, 0, ART_W, ART_H, 6, 1024, 1024);
    const w = gridWeights(grid.rest);
    const out = new Float32Array(grid.rest.length);
    const extremes: Partial<RigParams>[] = [
      { tail: 0.26, hairL: 9, hairR: -9, skirt: 5, flare: 0.04, finL: 0.32, finR: -0.32, ahoge: 0.38, armL: 0.15, armR: 0.15, legs: 5 },
      { headRot: -0.13, headX: -4, headY: 6, turnX: -1, turnY: 1, breathe: -1, tail: -0.26, finL: -0.32, ahoge: -0.38, armL: -0.15 },
      { bodyRot: 0.07, stretch: -0.07, hang: 0 },
      { bodyRot: -0.07, stretch: 0.04, hang: 1, legs: -5, armR: -0.15 },
    ];
    for (const extreme of extremes) {
      deformGrid(grid.rest, w, params(extreme), out);
      for (let i = 0; i < grid.index.length; i += 3) {
        const a = (grid.index[i] as number) * 2;
        const b = (grid.index[i + 1] as number) * 2;
        const c = (grid.index[i + 2] as number) * 2;
        const x = grid.rest[a] as number;
        const y = grid.rest[a + 1] as number;
        if (x < 130 || x > 340 || y < 60 || y > 590) continue;
        const area = (ax: Float32Array): number =>
          ((ax[b] as number) - (ax[a] as number)) * ((ax[c + 1] as number) - (ax[a + 1] as number)) -
          ((ax[c] as number) - (ax[a] as number)) * ((ax[b + 1] as number) - (ax[a + 1] as number));
        const ratio = area(out) / area(grid.rest);
        // 同向、面积在一半到两倍之间
        expect(ratio, `${JSON.stringify(extreme)} @${x},${y}`).toBeGreaterThan(0.5);
        expect(ratio, `${JSON.stringify(extreme)} @${x},${y}`).toBeLessThan(2);
      }
    }
  });

  it('动画实际给出的幅度不超过上限', () => {
    const a = new PetAnimator(21);
    a.setLook({ dx: 1, dy: 1 });
    const poses: PetPose[] = ['idle', 'lifted', 'landing', 'idle', 'touched', 'pat', 'eat', 'dizzy', 'catch', 'wary', 'gulp', 'refuse', 'reading', 'lifted', 'idle'];
    for (const pose of poses) {
      a.setPose(pose);
      run(a, pose === 'idle' ? 20 : 2, (p) => {
        expect(Math.abs(p.hairL)).toBeLessThanOrEqual(9);
        expect(Math.abs(p.skirt)).toBeLessThanOrEqual(5);
        expect(Math.abs(p.ahoge)).toBeLessThanOrEqual(0.38);
        expect(Math.abs(p.finL)).toBeLessThanOrEqual(0.32);
        expect(Math.abs(p.armL)).toBeLessThanOrEqual(0.15);
        expect(Math.abs(p.headRot)).toBeLessThan(0.14);
        expect(Math.abs(p.bodyRot)).toBeLessThan(0.075);
      });
    }
  });

  it('部位权重在 0～1 之间，脸中心的转脸权重最大', () => {
    for (let y = 0; y <= ART_H; y += 11) {
      for (let x = 0; x <= ART_W; x += 11) {
        for (const fn of Object.values(weights)) {
          const v = fn(x, y);
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(1);
        }
      }
    }
    expect(weights.face(230, 248)).toBe(1);
  });

  it('网格：顶点覆盖整个范围，贴图坐标按贴图大小算', () => {
    const grid = makeGrid(132, 192, 204, 132, 12, 256, 256);
    expect(grid.cols).toBe(17);
    expect(grid.rows).toBe(11);
    expect(grid.index.length).toBe(17 * 11 * 6);
    expect(grid.rest[0]).toBe(132);
    expect(grid.rest[grid.rest.length - 2]).toBe(336);
    expect(grid.rest[grid.rest.length - 1]).toBe(324);
    expect(grid.uv[grid.uv.length - 2]).toBeCloseTo(204 / 256);
  });
});

function run(animator: PetAnimator, seconds: number, onFrame?: (p: RigParams) => void): void {
  for (let t = 0; t < seconds; t += 1 / 60) {
    animator.step(1 / 60);
    onFrame?.(animator.params);
  }
}

describe('动作', () => {
  it('同一个种子得到同样的动作', () => {
    const a = new PetAnimator(7);
    const b = new PetAnimator(7);
    a.setLook({ dx: 0.4, dy: -0.2 });
    b.setLook({ dx: 0.4, dy: -0.2 });
    run(a, 12);
    run(b, 12);
    expect(a.params).toEqual(b.params);
    expect(seededRandom(3)()).toBe(seededRandom(3)());
  });

  it('待机时一直在呼吸和轻轻晃动，幅度很小', () => {
    const a = new PetAnimator(1);
    const range: Record<string, [number, number]> = {};
    run(a, 30, (p) => {
      for (const key of RIG_KEYS) {
        const r = (range[key] ??= [Infinity, -Infinity]);
        r[0] = Math.min(r[0], p[key]);
        r[1] = Math.max(r[1], p[key]);
      }
    });
    const span = (key: keyof RigParams): number => (range[key] as [number, number])[1] - (range[key] as [number, number])[0];
    expect(span('breathe')).toBeGreaterThan(1.5);
    expect(span('hairL')).toBeGreaterThan(1);
    expect(span('tail')).toBeGreaterThan(0.05);
    // 待机不会整个人歪倒或被吊起来
    expect(Math.abs((range['bodyRot'] as [number, number])[1])).toBeLessThan(0.02);
    expect((range['hang'] as [number, number])[1]).toBeLessThan(0.01);
    expect(Math.abs((range['headRot'] as [number, number])[1])).toBeLessThan(0.12);
  });

  it('切换姿态时参数连续变化，没有跳变', () => {
    const poses: PetPose[] = ['lifted', 'landing', 'idle', 'touched', 'pat', 'eat', 'dizzy', 'catch', 'wary', 'gulp', 'refuse', 'reading', 'idle'];
    const a = new PetAnimator(2);
    run(a, 1);
    let previous = { ...a.params };
    for (const pose of poses) {
      a.setPose(pose);
      run(a, 1.2, (p) => {
        expect(Math.abs(p.bodyRot - previous.bodyRot), pose).toBeLessThan(0.03);
        expect(Math.abs(p.headRot - previous.headRot), pose).toBeLessThan(0.04);
        expect(Math.abs(p.hang - previous.hang), pose).toBeLessThan(0.2);
        previous = { ...p };
      });
    }
  });

  it('被拎起：吊在头顶、左右荡、腿在踢，头发被甩动', () => {
    const a = new PetAnimator(3);
    a.setPose('lifted');
    let maxRot = 0;
    let maxLegs = 0;
    let maxHair = 0;
    run(a, 3, (p) => {
      maxRot = Math.max(maxRot, Math.abs(p.bodyRot));
      maxLegs = Math.max(maxLegs, Math.abs(p.legs));
      maxHair = Math.max(maxHair, Math.abs(p.hairL));
    });
    expect(a.params.hang).toBeGreaterThan(0.95);
    expect(maxRot).toBeGreaterThan(0.04);
    expect(maxLegs).toBeGreaterThan(2);
    expect(maxHair).toBeGreaterThan(3);
  });

  it('落地先压扁再弹回，最后回到站立', () => {
    const a = new PetAnimator(4);
    a.setPose('lifted');
    run(a, 2);
    a.setPose('landing');
    let minStretch = 0;
    let maxAfter = -1;
    run(a, 0.42, (p) => {
      minStretch = Math.min(minStretch, p.stretch);
    });
    a.setPose('idle');
    run(a, 3, (p) => {
      maxAfter = Math.max(maxAfter, p.stretch);
    });
    expect(minStretch).toBeLessThan(-0.03);
    expect(maxAfter).toBeGreaterThan(0);
    expect(Math.abs(a.params.stretch)).toBeLessThan(0.01);
    expect(a.params.hang).toBeLessThan(0.01);
  });

  it('摸头时歪头、耳朵放松，摇头时脸左右转', () => {
    const pat = new PetAnimator(5);
    pat.setPose('pat');
    run(pat, 0.45);
    expect(pat.params.headRot).toBeGreaterThan(0.03);
    expect(pat.params.finL).toBeLessThan(-0.05);

    const refuse = new PetAnimator(5);
    refuse.setPose('refuse');
    let minTurn = 0;
    let maxTurn = 0;
    run(refuse, 1, (p) => {
      minTurn = Math.min(minTurn, p.turnX);
      maxTurn = Math.max(maxTurn, p.turnX);
    });
    expect(minTurn).toBeLessThan(-0.2);
    expect(maxTurn).toBeGreaterThan(0.2);
  });

  it('吃东西时嘴一张一合', () => {
    const a = new PetAnimator(6);
    a.setPose('eat');
    const chews: number[] = [];
    run(a, 1.2, () => chews.push(a.face.chew));
    expect(Math.max(...chews)).toBeGreaterThan(0.9);
    expect(Math.min(...chews)).toBeLessThan(0.1);
  });

  it('眨眼经过半闭再全闭，然后睁开', () => {
    const a = new PetAnimator(8);
    const lids = new Set<number>();
    run(a, 8, () => lids.add(a.face.lid));
    expect(lids.has(1)).toBe(true);
    expect([...lids].some((l) => l > 0.3 && l < 0.7)).toBe(true);
    expect(lids.has(0)).toBe(true);
  });

  it('看鼠标：虹膜和脸都转过去；不眨眼的姿态眼睛不跟', () => {
    const a = new PetAnimator(9);
    a.setLook({ dx: 1, dy: 0 });
    run(a, 1);
    expect(a.face.irisX).toBeGreaterThan(0.9);
    expect(a.params.turnX).toBeGreaterThan(0.6);
    a.setPose('reading');
    run(a, 1);
    expect(Math.abs(a.face.irisX)).toBeLessThan(0.05);
  });

  it('待机里会有随机的小动作', () => {
    const a = new PetAnimator(10);
    let busyFrames = 0;
    let maxAhoge = 0;
    run(a, 40, (p) => {
      if (a.busy) busyFrames += 1;
      maxAhoge = Math.max(maxAhoge, Math.abs(p.ahoge));
    });
    expect(busyFrames).toBeGreaterThan(0);
    expect(maxAhoge).toBeGreaterThan(0.06);
  });

  it('一次性动作期间要求高帧率，待机平静时不要求', () => {
    const a = new PetAnimator(11);
    a.setPose('touched');
    run(a, 0.1);
    expect(a.busy).toBe(true);
    a.setPose('reading');
    run(a, 3);
    expect(a.busy).toBe(false);
  });

  it('降低动态效果：停在静止姿势，只换表情', () => {
    const a = new PetAnimator(12);
    a.setStill(true);
    a.setPose('lifted');
    run(a, 2);
    expect(a.params).toEqual(REST);
    expect(a.face.pose).toBe('lifted');
    expect(a.face.lid).toBe(0);
    expect(a.busy).toBe(false);
  });
});
