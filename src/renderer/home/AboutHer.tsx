// “她”这一页：她是什么样、怎么叫你、惦记着你的哪些事、记得你什么。设置项放在隔壁的“设置”里。

import { STYLE_LABELS } from '../../shared/contracts/preferences';
import { useQuery } from './api';
import { MemoriesSection } from './MemoriesSection';
import { useNestNav } from './nav';
import { PreferencesSection } from './PreferencesSection';
import { ThreadsSection } from './ThreadsSection';
import avatarUrl from '../pet/art/avatar.webp';

export function AboutHer() {
  const { data: prefs } = useQuery('preferences.get', {}, ['settings']);
  const { data: memories } = useQuery('memories.list', {}, ['memories']);
  const { data: threads } = useQuery('proactive.threads', {}, ['settings', 'memories', 'topics', 'countdowns']);
  const nav = useNestNav();
  const remembered = memories?.active.length ?? 0;

  return (
    <section aria-labelledby="about-title">
      <header className="view-header">
        <h1 id="about-title">她</h1>
      </header>
      <div className="profile">
        <img src={avatarUrl} alt="" />
        <div className="profile-text">
          <p className="profile-line">
            她叫你 <b>{prefs?.nickname ? `“${prefs.nickname}”` : '还没设置'}</b>
          </p>
          <p className="profile-line">
            说话方式 <b>{prefs?.style ? STYLE_LABELS[prefs.style] : '默认'}</b>
          </p>
          <p className="profile-line">
            她记得 <b>{remembered} 件事</b>
          </p>
          <p className="profile-line">
            她惦记着 <b>{threads?.filter((t) => !t.muted).length ?? 0} 件事</b>
          </p>
        </div>
        <button type="button" className="profile-more" onClick={() => nav.go('settings')}>
          设置
        </button>
      </div>
      <ThreadsSection />
      <PreferencesSection />
      <MemoriesSection />
    </section>
  );
}
