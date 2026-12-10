// 把动作、表情和画面连起来：加载贴图，按帧推进动作，表情变了才重画脸，再交给 WebGL 画出来。
// 帧率：做动作时跟屏幕刷新（通常 60 帧）；平时只有呼吸和慢慢的摆动，降到约 24 帧省电。
// 降低动态效果时不跑循环，只在姿态变化时画一张静止的画面。
// 拿不到 WebGL 时用 2D 画布画静止的立绘和表情。
//
// 贴图用内联的 data URL：打包后页面从 file:// 加载，普通图片地址在 WebGL 里会被当成跨域而不能用。

import eyeLBlankUrl from '../art/eye-l-blank.webp?inline';
import eyeLIrisUrl from '../art/eye-l-iris.webp?inline';
import eyeLWhiteUrl from '../art/eye-l-white.webp?inline';
import eyeRBlankUrl from '../art/eye-r-blank.webp?inline';
import eyeRIrisUrl from '../art/eye-r-iris.webp?inline';
import eyeRWhiteUrl from '../art/eye-r-white.webp?inline';
import handLUrl from '../art/hand-l.webp?inline';
import handRUrl from '../art/hand-r.webp?inline';
import { ART_LAYOUT } from '../art/layout';
import mouthBlankUrl from '../art/mouth-blank.webp?inline';
import artUrl from '../art/whale-maid.webp?inline';
import type { Look, PetPose } from '../pose';
import { PetAnimator } from './animator';
import { FACE_RECT, SCROLL_RECT, drawFace, drawScroll, faceKey, type FaceImages } from './face';
import { ART_X, ART_Y, RigRenderer, VIEW, pow2, type LayerName } from './gl';

const IDLE_FRAME_MS = 1000 / 24;

const FACE_URLS: Record<keyof FaceImages, string> = {
  eyeLWhite: eyeLWhiteUrl,
  eyeLIris: eyeLIrisUrl,
  eyeLBlank: eyeLBlankUrl,
  eyeRWhite: eyeRWhiteUrl,
  eyeRIris: eyeRIrisUrl,
  eyeRBlank: eyeRBlankUrl,
  mouthBlank: mouthBlankUrl,
  handL: handLUrl,
  handR: handRUrl,
};

async function loadImage(url: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

function makeCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function context2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('拿不到 2D 画布');
  return ctx;
}

interface Assets {
  art: HTMLImageElement;
  images: FaceImages;
}

export class PetStage {
  private readonly animator: PetAnimator;
  private assets: Assets | null = null;
  private renderer: RigRenderer | null = null;
  private fallback: CanvasRenderingContext2D | null = null;
  private readonly face = makeCanvas(pow2(FACE_RECT[2]), pow2(FACE_RECT[3]));
  private readonly faceCtx = context2d(this.face);
  private drawnFace = '';
  private still = false;
  private disposed = false;
  private raf = 0;
  private timer: number | undefined;
  private last = 0;

  constructor(private readonly canvas: HTMLCanvasElement) {
    // 每个角色的小动作节奏不一样，但同一次运行里是确定的
    this.animator = new PetAnimator((Math.random() * 2 ** 31) | 0);
    canvas.addEventListener('webglcontextlost', this.onLost);
    canvas.addEventListener('webglcontextrestored', this.onRestored);
    void this.load();
  }

  setPose(pose: PetPose): void {
    this.animator.setPose(pose);
    this.wake();
  }

  setLook(look: Look): void {
    this.animator.setLook(look);
    if (!this.still) this.wake();
  }

  setStill(still: boolean): void {
    if (still === this.still) return;
    this.still = still;
    this.animator.setStill(still);
    this.wake();
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
    this.canvas.removeEventListener('webglcontextlost', this.onLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onRestored);
  }

  private async load(): Promise<void> {
    const [art, ...faceImages] = await Promise.all([loadImage(artUrl), ...Object.values(FACE_URLS).map(loadImage)]);
    if (this.disposed || !art) return;
    const keys = Object.keys(FACE_URLS) as (keyof FaceImages)[];
    const images = Object.fromEntries(keys.map((key, i) => [key, faceImages[i]])) as unknown as FaceImages;
    this.assets = { art, images };
    this.setup();
    this.wake();
  }

  private setup(): void {
    const assets = this.assets;
    if (!assets) return;
    this.drawnFace = '';
    this.renderer = RigRenderer.create(this.canvas);
    if (!this.renderer) {
      this.fallback = this.canvas.getContext('2d');
      return;
    }
    const [w, h] = ART_LAYOUT.art;
    const art = makeCanvas(pow2(w), pow2(h));
    context2d(art).drawImage(assets.art, 0, 0, w, h);
    this.renderer.addLayer('art', [0, 0, w, h], art);
    this.renderer.addLayer('face', FACE_RECT, this.face);
    const scroll = makeCanvas(pow2(SCROLL_RECT[2]), pow2(SCROLL_RECT[3]));
    const scrollCtx = context2d(scroll);
    scrollCtx.translate(-SCROLL_RECT[0], -SCROLL_RECT[1]);
    drawScroll(scrollCtx, assets.images);
    this.renderer.addLayer('scroll', SCROLL_RECT, scroll);
  }

  private readonly onLost = (event: Event): void => {
    // 告诉浏览器我们会自己恢复
    event.preventDefault();
    this.stop();
  };

  private readonly onRestored = (): void => {
    this.setup();
    this.wake();
  };

  /** 有变化：马上安排下一帧（不等待机的低帧率） */
  private wake(): void {
    if (this.disposed || !this.assets) return;
    if (this.still) {
      this.stop();
      this.render();
      return;
    }
    if (this.raf) return;
    window.clearTimeout(this.timer);
    this.timer = undefined;
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  private stop(): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    window.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private readonly frame = (now: number): void => {
    this.raf = 0;
    if (this.disposed || this.still) return;
    this.animator.step((now - this.last) / 1000);
    this.last = now;
    this.render();
    if (this.animator.busy) {
      this.raf = requestAnimationFrame(this.frame);
    } else {
      this.timer = window.setTimeout(() => {
        this.timer = undefined;
        this.raf = requestAnimationFrame(this.frame);
      }, IDLE_FRAME_MS - 4);
    }
  };

  private render(): void {
    const assets = this.assets;
    if (!assets) return;
    const ratio = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(this.canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(this.canvas.clientHeight * ratio));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    const face = this.animator.face;
    const key = faceKey(face);
    const faceChanged = key !== this.drawnFace;
    if (faceChanged) {
      this.drawnFace = key;
      const ctx = this.faceCtx;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, this.face.width, this.face.height);
      ctx.translate(-FACE_RECT[0], -FACE_RECT[1]);
      drawFace(ctx, assets.images, face);
    }

    const renderer = this.renderer;
    if (renderer) {
      if (renderer.lost) return;
      if (faceChanged) renderer.upload('face', this.face);
      const layers: LayerName[] = face.pose === 'reading' ? ['art', 'face', 'scroll'] : ['art', 'face'];
      renderer.draw(this.animator.params, layers, width, height);
      return;
    }
    if (this.fallback) this.drawStatic(this.fallback, assets, width, height);
  }

  /** 没有 WebGL：不变形，只画立绘、表情和纸卷 */
  private drawStatic(ctx: CanvasRenderingContext2D, assets: Assets, width: number, height: number): void {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const scale = width / VIEW;
    ctx.setTransform(scale, 0, 0, height / VIEW, ART_X * scale, (ART_Y * height) / VIEW);
    ctx.imageSmoothingQuality = 'high';
    const [w, h] = ART_LAYOUT.art;
    ctx.drawImage(assets.art, 0, 0, w, h);
    ctx.drawImage(this.face, FACE_RECT[0], FACE_RECT[1]);
    if (this.animator.face.pose === 'reading') drawScroll(ctx, assets.images);
  }
}
