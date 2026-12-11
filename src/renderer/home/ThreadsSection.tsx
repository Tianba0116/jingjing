// “她惦记的事”：她从你自己的记录里惦记着哪几件事，每件来自哪里、下次大概什么时候说、上次说了什么。
// 不想她再提的，点“别再提这件事”；已经不提的列在下面，可以恢复。

import type { ProactiveFeedback, ProactiveThreadDto } from '../../shared/contracts/proactive';
import { formatTime, useQuery } from './api';
import { useAction } from './useAction';

const RESPONSE: Record<ProactiveFeedback, string> = {
  open: '你点开看了',
  later: '你说稍后',
  less: '你说这类少一点',
  dismiss: '你收起了',
};

function responseText(last: NonNullable<ProactiveThreadDto['last']>): string {
  if (last.replied) return '你接着跟她聊了';
  return last.feedback ? RESPONSE[last.feedback] : '你还没回应';
}

function ThreadCard({ thread }: { thread: ProactiveThreadDto }) {
  const { busy, run } = useAction();
  const toggle = (): void => void run('proactive.mute', { target: thread.target, muted: !thread.muted });
  return (
    <li className={`card thread-card${thread.muted ? ' is-done' : ''}`} aria-label={`她惦记的事：${thread.title}`}>
      <p className="card-title">{thread.title}</p>
      <p className="meta">{thread.source}</p>
      {!thread.muted && <p className="thread-next">{thread.next ? `下次：${thread.next}` : '该说的都说过了，不会再提'}</p>}
      {thread.last && (
        <p className="thread-last">
          <span className="said-text">上次她说：“{thread.last.text}”</span>
          <span className="meta">
            {formatTime(thread.last.at)}，{responseText(thread.last)}
          </span>
        </p>
      )}
      <div className="card-actions">
        <button type="button" className={thread.muted ? '' : 'link'} disabled={busy} onClick={toggle}>
          {thread.muted ? '恢复' : '别再提这件事'}
        </button>
      </div>
    </li>
  );
}

export function ThreadsSection() {
  const { data } = useQuery('proactive.threads', {}, ['settings', 'inbox', 'memories', 'topics', 'countdowns', 'tasks']);
  if (!data) return null;
  const active = data.filter((t) => !t.muted);
  const muted = data.filter((t) => t.muted);

  return (
    <div className="composer settings-form" aria-label="她惦记的事">
      <h2 className="section-title">她惦记的事</h2>
      <p className="view-hint">
        这些来自你自己的记录：倒数日、带日期或期限的记忆、你允许她问的事项。她会在前一天、当天和之后各说一句，只挑你忙完一段的时候，每天最多两次；和这些事有关的收藏、文章，偶尔也会提起。
      </p>
      {active.length === 0 ? (
        <p className="meta">
          现在没有她惦记的事。加一个倒数日，或者对她说“记住我 12 月 15 日面试”，她会记着这一天。
        </p>
      ) : (
        <ul className="card-list" role="list" aria-label="她惦记的事">
          {active.map((t) => (
            <ThreadCard key={`${t.target.type}:${t.target.id}`} thread={t} />
          ))}
        </ul>
      )}
      {muted.length > 0 && (
        <details className="done-section">
          <summary>不再提的（{muted.length}）</summary>
          <ul className="card-list" role="list" aria-label="不再提的事">
            {muted.map((t) => (
              <ThreadCard key={`${t.target.type}:${t.target.id}`} thread={t} />
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
