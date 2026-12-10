// 宠物角色：Q 版蓝色鲸鱼女仆。身体是一张手绘立绘（art/whale-maid.webp），
// 上面铺一张变形网格，头、刘海、侧发、裙摆、鲸尾、鳍耳、呆毛、手脚各自动起来（rig/）；
// 表情是叠在脸上的一层，和立绘一起变形。画在一块画布上，影子是一个单独的元素。

import { useEffect, useRef, useState } from 'react';

import type { Look, PetPose } from './pose';
import { PetStage } from './rig/stage';

export type { Look, PetPose } from './pose';

export function PetFigure({ pose, look, still = false }: { pose: PetPose; look?: Look; still?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const stage = useRef<PetStage | null>(null);
  // 应用里的开关和系统的“动画效果：关”任一打开，都停在静止画面
  const systemStill = useSystemReducedMotion();

  useEffect(() => {
    if (!canvas.current) return;
    const created = new PetStage(canvas.current);
    stage.current = created;
    return () => {
      created.dispose();
      stage.current = null;
    };
  }, []);

  useEffect(() => stage.current?.setStill(still || systemStill), [still, systemStill]);
  useEffect(() => stage.current?.setPose(pose), [pose]);
  useEffect(() => stage.current?.setLook(look ?? null), [look]);

  return (
    <div className="pet-figure" aria-hidden="true">
      <div className="pet-shadow" />
      <canvas className="pet-canvas" ref={canvas} />
    </div>
  );
}

function useSystemReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (): void => setReduced(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return reduced;
}
