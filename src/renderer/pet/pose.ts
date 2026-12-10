/**
 * pat 被摸头、eat 吃零食、dizzy 被连续戳；
 * catch 有东西拖过来、张嘴等着；wary 拖过来的东西吃不了；gulp 吞下；refuse 摇头；reading 在读
 */
export type PetPose =
  | 'idle'
  | 'lifted'
  | 'landing'
  | 'touched'
  | 'pat'
  | 'eat'
  | 'dizzy'
  | 'catch'
  | 'wary'
  | 'gulp'
  | 'refuse'
  | 'reading';

/** 眼睛看向的方向（-1～1）；null 表示看正前方 */
export type Look = { dx: number; dy: number } | null;
