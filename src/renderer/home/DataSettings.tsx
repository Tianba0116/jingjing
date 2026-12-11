// 设置页的“日常”“模型用量”“聊天记录”和“数据”。

import { useEffect, useState, type FormEvent } from 'react';
import { DESK_CARDS, type DeskCardId, type DeskCardState } from '../../shared/contracts/countdowns';

const CARD_HINTS: Record<DeskCardId, string> = {
  countdown: '：专注和番茄钟的剩余时间，加上倒数日',
  plan: '：今天的提醒和待办，可以直接勾完成',
  papers: '：arXiv 每个工作日更新后，和你的关注有关的新论文，可以直接收藏、交给她读',
};
import { SHORTCUT_OPTIONS, type DailyPrefs } from '../../shared/contracts/nest-ipc';
import { REVIEW_WEEKDAY_TEXT, type ReviewSettings } from '../../shared/contracts/review';
import { formatTime, runCommand, useQuery } from './api';
import { useAction } from './useAction';

const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const labelOf = (accelerator: string): string => SHORTCUT_OPTIONS.find((o) => o.value === accelerator)?.label ?? accelerator;

/** 每周回顾：星期和时间、关闭、宠物加一句总结（会产生模型用量，默认关闭） */
export function ReviewSection() {
  const { data } = useQuery('review.settings', { timeZone: TIME_ZONE }, ['settings']);
  const { busy, run } = useAction();
  if (!data) return null;
  const save = (patch: Partial<ReviewSettings>): void => {
    const next: ReviewSettings = {
      enabled: data.enabled,
      weekday: data.weekday,
      hour: data.hour,
      minute: data.minute,
      modelSummary: data.modelSummary,
      ...patch,
    };
    void run('review.setSettings', { ...next, timeZone: TIME_ZONE });
  };
  const clock = `${String(data.hour).padStart(2, '0')}:${String(data.minute).padStart(2, '0')}`;
  return (
    <div className="composer settings-form" aria-label="每周回顾">
      <h2 className="section-title">每周回顾</h2>
      <p className="view-hint">每周一次在信箱生成一张回顾卡片：完成的待办、专注的次数和时长、有进展的事项。只进信箱，不弹出；没有内容的周不生成。</p>
      <label className="inline-check">
        <input type="checkbox" checked={data.enabled} disabled={busy} onChange={(event) => save({ enabled: event.target.checked })} />
        <span>开启每周回顾</span>
      </label>
      {data.enabled && (
        <div className="composer-row">
          <label className="field">
            <span>星期</span>
            <select value={data.weekday} disabled={busy} onChange={(event) => save({ weekday: Number(event.target.value) })}>
              {REVIEW_WEEKDAY_TEXT.slice(1).map((text, i) => (
                <option key={text} value={i + 1}>
                  {text}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>时间</span>
            <input
              type="time"
              value={clock}
              disabled={busy}
              onChange={(event) => {
                const [h, m] = event.target.value.split(':').map(Number);
                if (h !== undefined && m !== undefined && !Number.isNaN(h) && !Number.isNaN(m)) save({ hour: h, minute: m });
              }}
            />
          </label>
        </div>
      )}
      {data.enabled && data.nextAt !== null && <p className="meta">下一次：{formatTime(data.nextAt)}</p>}
      <label className="inline-check">
        <input type="checkbox" checked={data.modelSummary} disabled={busy} onChange={(event) => save({ modelSummary: event.target.checked })} />
        <span>让宠物加一句总结（只发送卡片上的本地数据，不含聊天内容；会产生模型用量）</span>
      </label>
    </div>
  );
}

/** 日常：每日简报、头顶气泡、眼睛跟随、快速记录快捷键 */
export function DailySection() {
  const [prefs, setPrefs] = useState<DailyPrefs | null>(null);
  useEffect(() => {
    void window.nest.prefs({ action: 'get' }).then(setPrefs);
  }, []);
  const set = (patch: Partial<Pick<DailyPrefs, 'briefMode' | 'headBubble' | 'eyeFollow' | 'quickShortcut'>>): void => {
    void window.nest.prefs({ action: 'set', patch }).then(setPrefs);
  };
  if (!prefs) return null;
  return (
    <div className="composer settings-form" aria-label="日常">
      <h2 className="section-title">日常</h2>
      <label className="field">
        <span>快速记录的快捷键（任何时候按下，一句话记下或安排）</span>
        <select
          value={(prefs.shortcutFallbackFrom ? prefs.activeShortcut : prefs.quickShortcut) ?? ''}
          onChange={(event) => set({ quickShortcut: event.target.value || null })}
        >
          {SHORTCUT_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
          <option value="">关闭</option>
        </select>
      </label>
      {prefs.shortcutFallbackFrom && prefs.activeShortcut && (
        <p className="meta" role="status">
          默认的 {labelOf(prefs.shortcutFallbackFrom)} 被其他程序占用了，现在用的是 {labelOf(prefs.activeShortcut)}。
        </p>
      )}
      {prefs.quickShortcut && !prefs.shortcutRegistered && (
        <p className="warn" role="alert">
          这个快捷键没有注册成功，可能被其他程序占用了。换一个试试；也可以从托盘菜单打开快速记录。
        </p>
      )}
      <label className="field">
        <span>每日简报（每天第一次打开电脑时汇总今天的提醒、待办和事项）</span>
        <select value={prefs.briefMode} onChange={(event) => set({ briefMode: event.target.value as DailyPrefs['briefMode'] })}>
          <option value="popup">在宠物旁弹出</option>
          <option value="inbox">只放进信箱</option>
          <option value="off">关闭</option>
        </select>
      </label>
      <label className="inline-check">
        <input type="checkbox" checked={prefs.headBubble} onChange={(event) => set({ headBubble: event.target.checked })} />
        <span>对话窗口没打开时，把简短的回复显示在宠物头顶</span>
      </label>
      <label className="inline-check">
        <input type="checkbox" checked={prefs.eyeFollow} onChange={(event) => set({ eyeFollow: event.target.checked })} />
        <span>宠物的眼睛跟着鼠标（开启“降低动态效果”时不跟随）</span>
      </label>
    </div>
  );
}

/** 桌面卡片：每张是否显示、是否置顶。卡片上的按钮、托盘菜单改了也会同步到这里 */
export function DeskCardsSection() {
  const [prefs, setPrefs] = useState<DailyPrefs | null>(null);
  useEffect(() => {
    const load = (): void => void window.nest.prefs({ action: 'get' }).then(setPrefs);
    load();
    return window.nest.onChanged((topics) => {
      if (topics.includes('settings')) load();
    });
  }, []);
  if (!prefs) return null;
  const set = (id: DeskCardId, patch: Partial<DeskCardState>): void => {
    const deskCards = { ...prefs.deskCards, [id]: { ...prefs.deskCards[id], ...patch } };
    void window.nest.prefs({ action: 'set', patch: { deskCards } }).then(setPrefs);
  };
  return (
    <div className="composer settings-form" aria-label="桌面卡片">
      <h2 className="section-title">桌面卡片</h2>
      <p className="view-hint">
        不打开小窝也能看到的小卡片。默认跟在她身边、折成一张小签，点一下展开；拖着她走时一起走，她躲起来时一起躲。拖展开后的顶栏把卡片拿开，它就留在你放的地方（可以置顶）；再拖回她身边，又会跟着她。
      </p>
      {DESK_CARDS.map((card) => (
        <div className="card-toggle" key={card.id}>
          <label className="inline-check">
            <input type="checkbox" checked={prefs.deskCards[card.id].enabled} onChange={(event) => set(card.id, { enabled: event.target.checked })} />
            <span>
              <b>{card.label}</b>
              {CARD_HINTS[card.id]}
            </span>
          </label>
          <label className="inline-check sub">
            <input
              type="checkbox"
              checked={prefs.deskCards[card.id].docked}
              disabled={!prefs.deskCards[card.id].enabled}
              onChange={(event) => set(card.id, { docked: event.target.checked })}
            />
            <span>跟着她</span>
          </label>
          {prefs.deskCards[card.id].docked ? (
            <label className="inline-check sub">
              <input
                type="checkbox"
                checked={prefs.deskCards[card.id].pinnedOpen}
                disabled={!prefs.deskCards[card.id].enabled}
                onChange={(event) => set(card.id, { pinnedOpen: event.target.checked })}
              />
              <span>一直展开</span>
            </label>
          ) : (
            <label className="inline-check sub">
              <input
                type="checkbox"
                checked={prefs.deskCards[card.id].onTop}
                disabled={!prefs.deskCards[card.id].enabled}
                onChange={(event) => set(card.id, { onTop: event.target.checked })}
              />
              <span>置顶</span>
            </label>
          )}
        </div>
      ))}
    </div>
  );
}

const fmtTokens = (n: number): string => (n >= 10_000 ? `${(n / 10_000).toFixed(1)} 万` : String(n));
const fmtMoney = (n: number | null): string => (n === null ? '' : n < 0.01 && n > 0 ? '不到 1 分钱' : `约 ${n.toFixed(2)} 元`);

/** 模型用量与花费 */
export function UsageSection() {
  const { data } = useQuery('usage.summary', { timeZone: TIME_ZONE }, ['settings', 'conversation']);
  const [limit, setLimit] = useState('');
  const [priceIn, setPriceIn] = useState('');
  const [priceOut, setPriceOut] = useState('');
  const { busy, run } = useAction();
  useEffect(() => {
    if (!data) return;
    setLimit(data.settings.dailyLimitTokens === null ? '' : String(data.settings.dailyLimitTokens));
    setPriceIn(data.settings.priceInputPerM === null ? '' : String(data.settings.priceInputPerM));
    setPriceOut(data.settings.priceOutputPerM === null ? '' : String(data.settings.priceOutputPerM));
  }, [data]);

  const num = (s: string): number | null => (s.trim() === '' ? null : Number(s));
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    await run('usage.setSettings', { dailyLimitTokens: num(limit), priceInputPerM: num(priceIn), priceOutputPerM: num(priceOut) });
  };

  if (!data) return null;
  const estimated = data.today.estimated || data.month.estimated;
  return (
    <form className="composer settings-form" onSubmit={save} aria-label="模型用量">
      <h2 className="section-title">模型用量</h2>
      <p className="meta">
        <span>
          今天 {fmtTokens(data.today.totalTokens)} tokens（{data.today.requests} 次请求）{data.costToday !== null && `，${fmtMoney(data.costToday)}`}
        </span>
        <span>
          本月 {fmtTokens(data.month.totalTokens)} tokens{data.costMonth !== null && `，${fmtMoney(data.costMonth)}`}
        </span>
      </p>
      {estimated && <p className="view-hint">部分服务没有返回用量，这些按字数估算（中文约 1.25 字一个 token），仅供参考。</p>}
      {data.limitReached && (
        <div className="warn" role="alert">
          今天的用量已经到了上限，暂停向模型发送；小窝里的功能照常可用。
          {!data.liftedToday && (
            <button type="button" className="link" disabled={busy} onClick={() => void run('usage.liftToday', { timeZone: TIME_ZONE })}>
              今天临时放开
            </button>
          )}
        </div>
      )}
      {data.liftedToday && <p className="meta">今天已临时放开上限，明天恢复。</p>}
      <div className="composer-row">
        <label className="field">
          <span>每日上限（tokens，留空表示不限）</span>
          <input type="number" min={1000} step={1000} value={limit} onChange={(event) => setLimit(event.target.value)} placeholder="例如 200000" />
        </label>
        <label className="field">
          <span>输入单价（元 / 百万 tokens）</span>
          <input type="number" min={0} step="0.01" value={priceIn} onChange={(event) => setPriceIn(event.target.value)} placeholder="按服务商的价格填写" />
        </label>
        <label className="field">
          <span>输出单价（元 / 百万 tokens）</span>
          <input type="number" min={0} step="0.01" value={priceOut} onChange={(event) => setPriceOut(event.target.value)} placeholder="不填就只显示用量" />
        </label>
      </div>
      <div className="card-actions">
        <button type="submit" className="primary" disabled={busy}>
          保存
        </button>
      </div>
      <p className="view-hint">用量只记数量，不记聊天内容；单价会变，请以服务商的价目为准。</p>
    </form>
  );
}

export function ChatHistorySection() {
  const { data } = useQuery('chat.settings', {}, ['settings', 'conversation']);
  const { busy, run } = useAction();
  const [message, setMessage] = useState<string | null>(null);

  const remove = async (range: 'hour' | 'today' | 'all', label: string): Promise<void> => {
    if (!window.confirm(`删除${label}的聊天记录？删除后不能恢复，宠物也不会再参考这些内容。`)) return;
    const result = await run<{ deleted: number }>('chat.deleteRange', { range });
    if (result.ok) setMessage(`已删除 ${result.result.deleted} 条消息`);
  };

  return (
    <div className="composer settings-form" aria-label="聊天记录">
      <h2 className="section-title">聊天记录</h2>
      <p className="view-hint">
        聊天记录只保存在本机（现在共 {data?.messageCount ?? 0} 条）。宠物每次只参考最近几轮，与保留多久无关。
        已经发送给模型服务的内容不受本机删除控制。
      </p>
      <label className="field">
        <span>保留期限</span>
        <select
          value={data?.retentionDays ?? ''}
          disabled={!data || busy}
          onChange={(event) => {
            const days = event.target.value === '30' ? 30 : event.target.value === '90' ? 90 : null;
            if (days && !window.confirm(`只保留最近 ${days} 天的聊天记录？更早的会被删除。`)) return;
            void runCommand<{ deleted: number }>('chat.setRetention', { days }).then((r) => {
              if (r.ok) setMessage(r.result.deleted > 0 ? `已删除 ${r.result.deleted} 条超过期限的消息` : '已保存');
            });
          }}
        >
          <option value="">永久保留</option>
          <option value="90">保留 90 天</option>
          <option value="30">保留 30 天</option>
        </select>
      </label>
      <div className="card-actions">
        <button type="button" disabled={busy} onClick={() => void remove('hour', '最近 1 小时')}>
          删除最近 1 小时
        </button>
        <button type="button" disabled={busy} onClick={() => void remove('today', '今天')}>
          删除今天
        </button>
        <button type="button" className="danger" disabled={busy} onClick={() => void remove('all', '全部')}>
          删除全部聊天记录
        </button>
      </div>
      {message && (
        <p className="ok-text" role="status">
          {message}
        </p>
      )}
    </div>
  );
}

export function DataSection() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const act = async (action: 'export' | 'restore' | 'clear' | 'openFolder'): Promise<void> => {
    setBusy(true);
    setMessage(null);
    try {
      const result = await window.nest.data({ action });
      if (action !== 'openFolder') setMessage({ ok: result.ok, text: result.message });
    } catch {
      setMessage({ ok: false, text: '操作没有成功，现有数据没有变化' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="composer settings-form" aria-label="数据">
      <h2 className="section-title">数据</h2>
      <p className="view-hint">
        数据只保存在本机。导出文件包含全部笔记、待办、事项、记忆、提醒、聊天记录和设置，不包含密钥。
        恢复会先备份现在的数据，再整体替换；恢复失败时现有数据保持不变。
      </p>
      <div className="card-actions">
        <button type="button" className="primary" disabled={busy} onClick={() => void act('export')}>
          导出全部数据
        </button>
        <button type="button" disabled={busy} onClick={() => void act('restore')}>
          从导出文件恢复
        </button>
        <button type="button" disabled={busy} onClick={() => void act('openFolder')}>
          打开数据文件夹
        </button>
        <button type="button" className="danger" disabled={busy} onClick={() => void act('clear')}>
          清除所有数据
        </button>
      </div>
      {message && (
        <p className={message.ok ? 'ok-text' : 'warn'} role="status">
          {message.text}
        </p>
      )}
    </div>
  );
}
