import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent } from 'react';
import type { PetActivity, PetReaction } from '../../shared/contracts/pet-ipc';
import { DragGesture } from './drag-gesture';
import { judgeDrag, readDrop } from './feed-drop';
import { PetFigure, type Look, type PetPose } from './PetFigure';

/** 一次性姿态播放多久后回到待机 */
const POSE_DURATION_MS: Partial<Record<PetPose, number>> = {
  landing: 420,
  touched: 600,
  pat: 900,
  eat: 1400,
  dizzy: 1000,
  gulp: 1300,
  refuse: 1100,
};

const HIT_SELECTOR = '[data-pet-hit]';
/** 摸头：指针在头上停留这么久（不按键）就算摸头；之后冷却一会儿 */
const PAT_HOVER_MS = 900;
const PAT_COOLDOWN_MS = 4000;
/** 连续戳：上一下之后这么久之内的单击算连续戳，不再开关对话窗口 */
const POKE_WINDOW_MS = 1500;

const REACTION_POSE: Record<PetReaction, PetPose> = { pat: 'pat', poke: 'touched', pokeMany: 'dizzy', feed: 'eat', cheer: 'pat' };

export function Pet() {
  const [pose, setPose] = useState<PetPose>('idle');
  const [reducedMotion, setReducedMotion] = useState(false);
  const [unread, setUnread] = useState(0);
  const [look, setLook] = useState<Look>(null);
  const gesture = useRef(new DragGesture());
  const interactive = useRef(false);
  const poseTimer = useRef<number | undefined>(undefined);
  const patTimer = useRef<number | undefined>(undefined);
  const lastPat = useRef(0);
  const pokes = useRef<{ count: number; last: number }>({ count: 0, last: 0 });
  /** 没有一次性动作时的样子：在读时是“在读”，否则待机 */
  const basePose = useRef<PetPose>('idle');
  /** 拖着东西停在宠物上方 */
  const hovering = useRef<'none' | 'catch' | 'refuse'>('none');
  const dropTimer = useRef<number | undefined>(undefined);

  const playPose = useCallback((next: PetPose) => {
    window.clearTimeout(poseTimer.current);
    setPose(next);
    const duration = POSE_DURATION_MS[next];
    if (duration) poseTimer.current = window.setTimeout(() => setPose(basePose.current), duration);
  }, []);

  const setActivity = useCallback((activity: PetActivity) => {
    const next: PetPose = activity === 'reading' ? 'reading' : 'idle';
    const previous = basePose.current;
    basePose.current = next;
    setPose((current) => (current === previous ? next : current));
  }, []);

  const react = useCallback(
    (kind: PetReaction, notify: boolean) => {
      playPose(REACTION_POSE[kind]);
      if (notify) window.petBridge.reaction(kind);
    },
    [playPose],
  );

  const setInteractive = useCallback((value: boolean) => {
    if (interactive.current === value) return;
    interactive.current = value;
    window.petBridge.setInteractive(value);
  }, []);

  const cancelPat = useCallback(() => {
    window.clearTimeout(patTimer.current);
    patTimer.current = undefined;
  }, []);

  const updateHit = useCallback(
    (clientX: number, clientY: number) => {
      const element = document.elementFromPoint(clientX, clientY);
      setInteractive(!!element?.closest(HIT_SELECTOR));
    },
    [setInteractive],
  );

  // 穿透状态下主进程仍会转发鼠标移动，用它判断指针是否进入角色轮廓
  useEffect(() => {
    const onMouseMove = (event: MouseEvent): void => {
      if (gesture.current.phase === 'idle') updateHit(event.clientX, event.clientY);
    };
    const onMouseLeave = (): void => {
      cancelPat();
      if (gesture.current.phase === 'idle') setInteractive(false);
    };
    window.addEventListener('mousemove', onMouseMove);
    document.documentElement.addEventListener('mouseleave', onMouseLeave);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      document.documentElement.removeEventListener('mouseleave', onMouseLeave);
    };
  }, [cancelPat, setInteractive, updateHit]);

  useEffect(
    () =>
      window.petBridge.onEvent((event) => {
        if (event.type === 'drag-cancelled') {
          gesture.current.reset();
          playPose('landing');
        } else if (event.type === 'summoned') {
          playPose('landing');
        } else if (event.type === 'appearance') {
          setReducedMotion(event.reducedMotion);
        } else if (event.type === 'inbox') {
          setUnread(event.unread);
        } else if (event.type === 'look') {
          setLook(event.dx === null ? null : { dx: event.dx, dy: event.dy });
        } else if (event.type === 'react') {
          react(event.reaction, false);
        } else if (event.type === 'activity') {
          setActivity(event.activity);
        } else if (event.type === 'catching' && !event.active && hovering.current !== 'none') {
          // 松手前就离开了宠物：恢复原来的样子
          hovering.current = 'none';
          playPose(basePose.current);
        } else if (event.type === 'fed') {
          window.clearTimeout(dropTimer.current);
          playPose(event.result === 'accepted' ? 'gulp' : 'refuse');
        }
      }),
    [playPose, react, setActivity],
  );

  // 拖到宠物身上：主进程只在有东西从别处拖过来时才让窗口接收拖放
  useEffect(() => {
    const over = (event: DragEvent): void => {
      if (!event.dataTransfer) return;
      event.preventDefault();
      const verdict = judgeDrag(event.dataTransfer.items);
      event.dataTransfer.dropEffect = verdict === 'ok' ? 'copy' : 'none';
      const next = verdict === 'ok' ? 'catch' : verdict === 'refuse' ? 'refuse' : 'none';
      if (next !== hovering.current) {
        hovering.current = next;
        window.clearTimeout(poseTimer.current);
        setPose(next === 'catch' ? 'catch' : next === 'refuse' ? 'wary' : basePose.current);
      }
    };
    const leave = (event: DragEvent): void => {
      // relatedTarget 为空：离开了窗口
      if (event.relatedTarget) return;
      hovering.current = 'none';
      playPose(basePose.current);
    };
    const drop = (event: DragEvent): void => {
      event.preventDefault();
      hovering.current = 'none';
      if (!event.dataTransfer) return;
      window.petBridge.feed(readDrop(event.dataTransfer));
      // 等主进程判断吃不吃得下（fed 事件）；万一没有回音就回到原来的样子
      window.clearTimeout(dropTimer.current);
      dropTimer.current = window.setTimeout(() => playPose(basePose.current), 2000);
    };
    window.addEventListener('dragenter', over);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', over);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
      window.clearTimeout(dropTimer.current);
    };
  }, [playPose]);

  // 订阅建立后再请求当前外观，避免漏掉推送
  useEffect(() => window.petBridge.ready(), []);

  useEffect(
    () => () => {
      window.clearTimeout(poseTimer.current);
      window.clearTimeout(patTimer.current);
    },
    [],
  );

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    cancelPat();
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current.down(event.pointerId, event.screenX, event.screenY);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (gesture.current.move(event.pointerId, event.screenX, event.screenY) === 'drag-start') {
      cancelPat();
      window.petBridge.dragStart();
      playPose('lifted');
      return;
    }
    // 摸头：没按键、指针在头部（命中区上半部分）停留一会儿
    if (gesture.current.phase !== 'idle' || event.buttons !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const onHead = event.clientY < rect.top + rect.height * 0.45;
    if (!onHead) {
      cancelPat();
      return;
    }
    if (patTimer.current === undefined && Date.now() - lastPat.current > PAT_COOLDOWN_MS) {
      patTimer.current = window.setTimeout(() => {
        patTimer.current = undefined;
        lastPat.current = Date.now();
        react('pat', true);
      }, PAT_HOVER_MS);
    }
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>): void => {
    const result = gesture.current.up(event.pointerId);
    if (result === 'touch') {
      // 第一下照常开关对话窗口；之后短时间内的单击算连续戳
      const now = Date.now();
      const combo = now - pokes.current.last < POKE_WINDOW_MS;
      pokes.current = { count: combo ? pokes.current.count + 1 : 1, last: now };
      if (pokes.current.count === 1) {
        playPose('touched');
        window.petBridge.touched();
      } else {
        react(pokes.current.count >= 4 ? 'pokeMany' : 'poke', true);
      }
    }
    if (result === 'drag-end') {
      window.petBridge.dragEnd();
      playPose('landing');
    }
    updateHit(event.clientX, event.clientY);
  };

  // 失去指针捕获（例如被系统打断）时也必须结束拖动
  const onPointerCancel = (): void => {
    if (gesture.current.cancel() === 'drag-end') {
      window.petBridge.dragEnd();
      playPose('landing');
    }
  };

  // 右键菜单由主进程弹出；拖动中不弹
  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>): void => {
    event.preventDefault();
    cancelPat();
    if (gesture.current.phase === 'idle') window.petBridge.openMenu();
  };

  return (
    <div
      className={`pet pose-${pose}${reducedMotion ? ' reduced-motion' : ''}`}
      onContextMenu={(event) => event.preventDefault()}
    >
      <PetFigure pose={pose} look={reducedMotion ? null : look} still={reducedMotion} />
      {unread > 0 && (
        <div className="pet-badge" aria-hidden="true">
          {unread > 9 ? '9+' : unread}
        </div>
      )}
      <div
        className="pet-hit"
        data-pet-hit
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onPointerLeave={cancelPat}
        onLostPointerCapture={onPointerCancel}
        onContextMenu={onContextMenu}
      />
    </div>
  );
}
