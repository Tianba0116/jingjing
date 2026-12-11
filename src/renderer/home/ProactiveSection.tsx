// 设置页的“主动陪伴”：她多久主动找你说一次、说哪些、什么时候别说，以及最近她说了什么、为什么。

import { useState } from 'react';
import {
  BLOCK_REASON_TEXT,
  DAILY_LIMIT,
  EVERY_DAY,
  KIND_SETTING_LABELS,
  PROACTIVE_KIND_LABELS,
  PROACTIVE_KINDS,
  PROACTIVE_LEVEL_LABELS,
  PROACTIVE_LEVELS,
  QUIET_HOURS_MAX,
  QUIET_PRESETS,
  quietRangeText,
  type KindSetting,
  type ProactiveLevel,
} from '../../shared/contracts/proactive';
import { formatTime, useQuery } from './api';
import { useAction } from './useAction';

const DAY_LABELS = ['一', '二', '三', '四', '五', '六', '日'];
const KIND_SETTINGS: KindSetting[] = ['normal', 'less', 'off'];

function levelHint(level: ProactiveLevel): string {
  return level === 'off' ? '不主动找你说话' : `每天最多 ${DAILY_LIMIT[level]} 次`;
}

export function ProactiveSection() {
  const { data } = useQuery('proactive.status', {}, ['settings', 'inbox']);
  const { busy, run } = useAction();
  const [days, setDays] = useState<number[]>([1, 2, 3, 4, 5]);
  const [start, setStart] = useState('09:00');
  const [end, setEnd] = useState('12:00');
  if (!data) return null;
  const { settings } = data;
  const full = settings.quietHours.length >= QUIET_HOURS_MAX;

  const addQuiet = (range: { days: number[]; start: string; end: string }): void => {
    void run('proactive.addQuietHours', range);
  };
  const toggleDay = (d: number): void => setDays((prev) => (prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d].sort()));

  return (
    <div className="composer settings-form" aria-label="主动陪伴">
      <h2 className="section-title">主动陪伴</h2>
      <p className="view-hint">
        她惦记着你记下的日子和事（在“她”页能看到是哪几件），会在前一天、当天和之后各说一句，也会问问你允许她问的事、提起有关的收藏，每次都能看到原因。她只挑你忙完一段的时候开口（专注结束、勾完待办、回到电脑前），夜里、全屏、正在打字时不说，提醒优先；没配模型时用简单的说法。
      </p>

      <fieldset className="plain-fieldset">
        <legend className="field-legend">主动程度</legend>
        <div className="choice-row">
          {PROACTIVE_LEVELS.map((level) => (
            <label key={level} className="inline-check">
              <input
                type="radio"
                name="proactive-level"
                checked={settings.level === level}
                disabled={busy}
                onChange={() => void run('proactive.setLevel', { level })}
              />
              <span>
                {PROACTIVE_LEVEL_LABELS[level]}
                <span className="meta">（{levelHint(level)}）</span>
              </span>
            </label>
          ))}
        </div>
        {settings.level !== 'off' && (
          <p className="meta">
            今天说了 {data.usedToday} / {data.limit} 次
            {data.lastBlocked && `；最近一次没开口：${BLOCK_REASON_TEXT[data.lastBlocked.reason] ?? data.lastBlocked.reason}（${formatTime(data.lastBlocked.at)}）`}
          </p>
        )}
      </fieldset>

      {settings.level !== 'off' && (
        <>
          <div className="composer-row">
            {PROACTIVE_KINDS.map((kind) => (
              <label key={kind} className="field">
                <span>{PROACTIVE_KIND_LABELS[kind]}</span>
                <select
                  value={settings.kinds[kind]}
                  disabled={busy}
                  onChange={(event) => void run('proactive.setKind', { kind, setting: event.target.value })}
                >
                  {KIND_SETTINGS.map((s) => (
                    <option key={s} value={s}>
                      {KIND_SETTING_LABELS[s]}
                      {s === 'less' ? '（每周最多一次）' : ''}
                    </option>
                  ))}
                </select>
              </label>
            ))}
          </div>
          <p className="view-hint">想让她问问某件事的进展，在“事项”里打开那件事的“她可以问问进展”。</p>

          <fieldset className="plain-fieldset">
            <legend className="field-legend">安静时段（这段时间她不主动说话，提醒照常）</legend>
            {settings.quietHours.length === 0 ? (
              <p className="meta">还没有。夜里 23:00–7:00 本来就不说。</p>
            ) : (
              <ul className="quiet-list">
                {settings.quietHours.map((range) => (
                  <li key={range.id}>
                    <span>{quietRangeText(range)}</span>
                    <button
                      type="button"
                      className="link"
                      disabled={busy}
                      aria-label={`删除安静时段 ${quietRangeText(range)}`}
                      onClick={() => void run('proactive.removeQuietHours', { id: range.id })}
                    >
                      删除
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="choice-row">
              {QUIET_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className="chip"
                  disabled={busy || full}
                  title={quietRangeText(preset)}
                  onClick={() => addQuiet(preset)}
                >
                  + {preset.label}
                </button>
              ))}
            </div>
            <div className="composer-row">
              <div className="field">
                <span>哪几天</span>
                <div className="day-picks" role="group" aria-label="星期">
                  {DAY_LABELS.map((label, i) => (
                    <label key={label} className="day-pick">
                      <input type="checkbox" checked={days.includes(i + 1)} onChange={() => toggleDay(i + 1)} />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
              </div>
              <label className="field">
                <span>从</span>
                <input type="time" value={start} onChange={(event) => setStart(event.target.value)} />
              </label>
              <label className="field">
                <span>到</span>
                <input type="time" value={end} onChange={(event) => setEnd(event.target.value)} />
              </label>
              <button
                type="button"
                disabled={busy || full || days.length === 0 || !start || !end || start === end}
                onClick={() => addQuiet({ days: days.length ? days : EVERY_DAY, start, end })}
              >
                添加
              </button>
            </div>
            {full && <p className="meta">最多 {QUIET_HOURS_MAX} 段，先删掉一段再加。</p>}
          </fieldset>
        </>
      )}

      {data.recent.length > 0 && (
        <fieldset className="plain-fieldset">
          <legend className="field-legend">最近她找你说的话</legend>
          <ul className="said-list">
            {data.recent.map((d) => (
              <li key={d.id}>
                <span className="said-text">{d.text}</span>
                <span className="meta">
                  {formatTime(d.shownAt ?? d.createdAt)}，{d.reason}
                  {d.source === 'template' ? '（本地说法）' : ''}
                </span>
              </li>
            ))}
          </ul>
        </fieldset>
      )}
    </div>
  );
}
