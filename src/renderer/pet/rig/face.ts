// 表情和纸卷画在两块小画布上，再作为贴图叠到立绘上、和立绘用同一套变形一起动：
//   - 睁眼时把眼白和虹膜单独画出来，虹膜可以跟着视线移动，只露出眼眶里的部分；
//   - 眨眼分几帧：皮肤色贴片从上往下盖住眼睛，边缘画一道带睫毛的眼皮；
//   - 闭眼、眯眼等表情先用皮肤色贴片盖住原来的眼睛或嘴，再画线条。
// 坐标用立绘原图像素；画布左上角对应下面 FACE_RECT / SCROLL_RECT 的左上角。

import { ART_LAYOUT as L } from '../art/layout';
import type { FaceState } from './animator';

/** 两块叠加层在立绘上的范围 [x, y, 宽, 高]；左上角对齐 12 像素的网格，变形和立绘完全一致 */
export const FACE_RECT = [132, 192, 204, 132] as const;
export const SCROLL_RECT = [48, 360, 360, 120] as const;

export interface FaceImages {
  eyeLWhite: CanvasImageSource;
  eyeLIris: CanvasImageSource;
  eyeLBlank: CanvasImageSource;
  eyeRWhite: CanvasImageSource;
  eyeRIris: CanvasImageSource;
  eyeRBlank: CanvasImageSource;
  mouthBlank: CanvasImageSource;
  handL: CanvasImageSource;
  handR: CanvasImageSource;
}

const INK = '#241C35';
const MOUTH = '#B8455A';
const MOUTH_LINE = '#7A2E3E';
const TONGUE = '#F2909B';
const BLUSH = '#FF8C9C';

const MOUTH_X = 231;
const MOUTH_Y = 283;

type Box = readonly [number, number, number, number];

interface Eye {
  iris: readonly [number, number, number, number];
  box: Box;
  blank: Box;
  white: keyof FaceImages;
  irisImage: keyof FaceImages;
  blankImage: keyof FaceImages;
  /** 外眼角的方向 */
  outer: number;
  /** 闭眼线条的半宽 */
  half: number;
}

const EYES: readonly Eye[] = [
  { iris: L.eye_l.iris, box: L.eye_l.box, blank: L.eye_l_blank, white: 'eyeLWhite', irisImage: 'eyeLIris', blankImage: 'eyeLBlank', outer: -1, half: 21 },
  { iris: L.eye_r.iris, box: L.eye_r.box, blank: L.eye_r_blank, white: 'eyeRWhite', irisImage: 'eyeRIris', blankImage: 'eyeRBlank', outer: 1, half: 23 },
];

/** 表情需要重画的时候才重画：把会变的量取整后拼成一个键 */
export function faceKey(face: FaceState): string {
  return `${face.pose}|${face.lid.toFixed(2)}|${face.irisX.toFixed(2)}|${face.irisY.toFixed(2)}|${face.chew.toFixed(2)}`;
}

type Ctx = CanvasRenderingContext2D;

function stroke(ctx: Ctx, d: string, width: number, color = INK): void {
  ctx.lineWidth = width;
  ctx.strokeStyle = color;
  ctx.stroke(new Path2D(d));
}

function drawBox(ctx: Ctx, image: CanvasImageSource, box: Box, dx = 0, dy = 0): void {
  ctx.drawImage(image, box[0] + dx, box[1] + dy, box[2], box[3]);
}

/** 在 ctx 上画出整张脸（ctx 已清空，坐标已经换成立绘像素） */
export function drawFace(ctx: Ctx, images: FaceImages, face: FaceState): void {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const blankEyes = (): void => {
    for (const eye of EYES) drawBox(ctx, images[eye.blankImage], eye.blank);
  };
  const blankMouth = (): void => drawBox(ctx, images.mouthBlank, L.mouth_blank);

  switch (face.pose) {
    case 'lifted':
      blankEyes();
      for (const eye of EYES) squint(ctx, eye);
      blankMouth();
      ctx.fillStyle = MOUTH;
      ctx.beginPath();
      ctx.ellipse(MOUTH_X, MOUTH_Y + 1, 6.5, 8, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = MOUTH_LINE;
      ctx.stroke();
      ctx.fillStyle = TONGUE;
      ctx.beginPath();
      ctx.ellipse(MOUTH_X, MOUTH_Y + 5, 4, 2.6, 0, 0, Math.PI * 2);
      ctx.fill();
      break;
    case 'pat':
      // 眯眼笑，嘴保留立绘里张嘴笑的样子
      blankEyes();
      for (const eye of EYES) happyArc(ctx, eye);
      blush(ctx, 0.5);
      break;
    case 'eat': {
      blankEyes();
      for (const eye of EYES) happyArc(ctx, eye);
      blankMouth();
      const ry = 5.5 * (1 - 0.6 * face.chew);
      ctx.fillStyle = MOUTH;
      ctx.beginPath();
      ctx.ellipse(MOUTH_X, MOUTH_Y + 1, 8, ry, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 1.3;
      ctx.strokeStyle = MOUTH_LINE;
      ctx.stroke();
      blush(ctx, 0.32);
      break;
    }
    case 'gulp': {
      // 腮帮子鼓着嚼：抿着的波浪嘴一下一下地动，脸颊更红
      blankEyes();
      for (const eye of EYES) happyArc(ctx, eye);
      blankMouth();
      const k = 1 - 0.6 * face.chew;
      ctx.save();
      ctx.translate(MOUTH_X, MOUTH_Y);
      ctx.scale(1, k);
      stroke(ctx, 'M-6 -2 Q-2 2 0 0 Q2 2 6 -2', 2.4 / Math.max(k, 0.4), MOUTH_LINE);
      ctx.restore();
      blush(ctx, 0.5);
      break;
    }
    case 'wary':
    case 'refuse':
      blankEyes();
      for (const eye of EYES) squint(ctx, eye);
      blankMouth();
      stroke(ctx, `M${MOUTH_X - 11} ${MOUTH_Y + 4} Q${MOUTH_X - 5} ${MOUTH_Y - 3} ${MOUTH_X} ${MOUTH_Y + 2} Q${MOUTH_X + 5} ${MOUTH_Y + 7} ${MOUTH_X + 11} ${MOUTH_Y}`, 2.6, MOUTH_LINE);
      break;
    case 'dizzy':
      blankEyes();
      for (const eye of EYES) {
        const [x, y] = eye.iris;
        stroke(ctx, `M${x} ${y} m-2 0 a2.5 2.5 0 1 1 5 0 a5.5 5.5 0 1 1 -11 0 a8.5 8.5 0 1 1 17 0 a11.5 11.5 0 1 1 -23 0 a14.5 14.5 0 1 1 29 0`, 3);
      }
      blankMouth();
      stroke(ctx, `M${MOUTH_X - 12} ${MOUTH_Y} Q${MOUTH_X - 6} ${MOUTH_Y - 6} ${MOUTH_X} ${MOUTH_Y} Q${MOUTH_X + 6} ${MOUTH_Y + 6} ${MOUTH_X + 12} ${MOUTH_Y}`, 2.6, MOUTH_LINE);
      break;
    case 'reading':
      blankEyes();
      for (const eye of EYES) closedLid(ctx, eye, true);
      blankMouth();
      stroke(ctx, `M${MOUTH_X - 10} ${MOUTH_Y - 1} Q${MOUTH_X} ${MOUTH_Y + 8} ${MOUTH_X + 10} ${MOUTH_Y - 1}`, 2.6, MOUTH_LINE);
      break;
    default:
      // 待机、落地、被戳、等着吃：立绘原本的表情，眼睛会眨、会看鼠标
      if (face.lid >= 0.95) {
        blankEyes();
        for (const eye of EYES) closedLid(ctx, eye, false);
      } else {
        openEyes(ctx, images, face);
        if (face.lid > 0.02) for (const eye of EYES) halfLid(ctx, images, eye, face.lid);
      }
  }
}

/** 睁开的眼睛：先画眼白，再把虹膜画在眼白范围以内（source-atop），虹膜随视线移动 */
function openEyes(ctx: Ctx, images: FaceImages, face: FaceState): void {
  for (const eye of EYES) drawBox(ctx, images[eye.white], eye.box);
  ctx.save();
  ctx.globalCompositeOperation = 'source-atop';
  // 虹膜最多横移 2、竖移 1.5 个像素，再多会露出眼眶边缘的缝；看的方向主要靠转脸表现
  const dx = Math.max(-1, Math.min(1, face.irisX)) * 2;
  const dy = Math.max(-1, Math.min(1, face.irisY)) * 1.5;
  for (const eye of EYES) drawBox(ctx, images[eye.irisImage], eye.box, dx, dy);
  ctx.restore();
}

/** 半闭：皮肤贴片从上往下盖到眼皮的位置，下沿画一道眼皮线 */
function halfLid(ctx: Ctx, images: FaceImages, eye: Eye, lid: number): void {
  const [x, y, , ry] = eye.iris;
  const h = eye.half;
  const o = eye.outer;
  const top = y - ry - 3;
  const bottom = y + 4;
  const lidY = top + (bottom - top) * lid;
  const [bx, by, bw] = eye.blank;
  ctx.save();
  const clip = new Path2D(`M${bx} ${by} H${bx + bw} V${lidY} Q${x} ${lidY + 8} ${bx} ${lidY} Z`);
  ctx.clip(clip);
  drawBox(ctx, images[eye.blankImage], eye.blank);
  ctx.restore();
  stroke(ctx, `M${x - h} ${lidY - 1} Q${x} ${lidY + 7} ${x + h} ${lidY - 1}`, 4.2);
  stroke(ctx, `M${x + o * h} ${lidY - 1} l${o * 7} -4`, 3.2);
}

/** 闭眼：一道带睫毛的弧线。down 为真时是低头看东西的样子（弧线更弯、睫毛朝下） */
function closedLid(ctx: Ctx, eye: Eye, down: boolean): void {
  const [x, y] = eye.iris;
  const h = eye.half;
  const o = eye.outer;
  const cy = y + 4;
  const sag = down ? 10 : 8;
  stroke(ctx, `M${x - h} ${cy - 2} Q${x} ${cy + sag} ${x + h} ${cy - 2}`, 4.2);
  stroke(ctx, `M${x + o * h} ${cy - 2} l${o * 7} -4`, 3.2);
  if (down) stroke(ctx, `M${x - 10} ${cy + 6} l-2 5 M${x} ${cy + 8} l0 5 M${x + 10} ${cy + 6} l2 5`, 2);
}

/** 眯眼笑：向上拱的弧线 */
function happyArc(ctx: Ctx, eye: Eye): void {
  const [x, y] = eye.iris;
  const h = eye.half;
  const o = eye.outer;
  stroke(ctx, `M${x - h} ${y + 8} Q${x} ${y - 14} ${x + h} ${y + 8}`, 4.4);
  stroke(ctx, `M${x + o * (h - 2)} ${y + 2} l${o * 7} -3`, 3);
}

/** 用力闭眼：> < */
function squint(ctx: Ctx, eye: Eye): void {
  const [x, y] = eye.iris;
  const s = -eye.outer; // 尖角指向鼻梁
  stroke(ctx, `M${x - s * 16} ${y - 13} L${x + s * 12} ${y + 1} L${x - s * 16} ${y + 15}`, 4.4);
}

function blush(ctx: Ctx, opacity: number): void {
  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.fillStyle = BLUSH;
  ctx.beginPath();
  ctx.ellipse(176, 286, 14, 8, 0, 0, Math.PI * 2);
  ctx.ellipse(290, 278, 14, 8, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

/** 在读：两手撑开一卷纸，手画在纸的前面 */
export function drawScroll(ctx: Ctx, images: FaceImages): void {
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.fillStyle = '#FBF8F0';
  ctx.strokeStyle = '#9AA3C8';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.roundRect(84, 384, 300, 66, 3);
  ctx.fill();
  ctx.stroke();
  stroke(ctx, 'M104 402 H364 M104 416 H364 M104 430 H316', 3, '#C9D1E8');
  for (const x of [74, 384]) {
    ctx.fillStyle = '#EDE5D2';
    ctx.strokeStyle = '#9AA3C8';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(x, 376, 12, 82, 6);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#E6C07A';
    ctx.strokeStyle = '#B48638';
    ctx.lineWidth = 1;
    for (const y of [370, 457]) {
      ctx.beginPath();
      ctx.roundRect(x + 2, y, 8, 7, 2);
      ctx.fill();
      ctx.stroke();
    }
  }
  drawBox(ctx, images.handL, L.hand_l);
  drawBox(ctx, images.handR, L.hand_r);
}
