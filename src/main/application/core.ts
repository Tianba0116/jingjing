// 组合本地服务：数据库、命令注册表、查询注册表。
// 不依赖 Electron，便于在测试中用临时数据库构造。

import { join } from 'node:path';
import { chatHistoryCommands, chatHistoryQueries, purgeExpiredChat } from '../conversation/chat-history';
import { chatCommands } from '../conversation/conversation-store';
import { lookupQueries } from '../conversation/lookups';
import { countdownCommands, countdownQueries, purgeDeletedCountdowns } from '../domains/countdowns';
import { focusCommands, focusQueries } from '../domains/focus';
import { healthCommands, healthQueries } from '../domains/health';
import { memoryCommands, memoryQueries } from '../domains/memories';
import { notebookQueries } from '../domains/notebook-queries';
import { noteCommands, purgeExpiredNotes } from '../domains/notes';
import { pomodoroCommands, pomodoroQueries } from '../domains/pomodoro';
import { paperCommands, paperQueries, purgeOldEntries } from '../domains/papers';
import { paperCheckQueries } from '../domains/paper-check';
import { paperDayQueries } from '../domains/paper-digest';
import { paperCardQueries } from '../domains/paper-card';
import { purgeExpiredText, readingCommands, readingQueries } from '../domains/reading';
import { preferenceCommands, preferenceQueries } from '../domains/preferences';
import { proactiveCommands, proactiveQueries, settleStaleReservations } from '../domains/proactive';
import { reminderCommands, reminderQueries } from '../domains/reminders';
import { reviewCommands, reviewQueries } from '../domains/review';
import { purgeExpiredTasks, taskCommands } from '../domains/tasks';
import { topicCommands, topicQueries } from '../domains/topics';
import { usageCommands, usageQueries } from '../domains/usage';
import { AppSettings } from '../storage/app-settings';
import { Database } from '../storage/database';
import { systemClock, type Clock } from './clock';
import { CommandService } from './commands';
import { QueryService } from './queries';

export interface AppCore {
  db: Database;
  clock: Clock;
  settings: AppSettings;
  commands: CommandService;
  queries: QueryService;
  /** 启动和每天执行一次的维护：清理过期回收站、超过保留期限的聊天记录 */
  maintain(): void;
  close(): void;
}

export function openDatabase(dataDir: string, clock: Clock = systemClock): Database {
  return Database.open(join(dataDir, 'desk-nest.db'), {
    backupPath: (fromVersion) =>
      join(dataDir, 'backups', `desk-nest-v${fromVersion}-${new Date(clock.now()).toISOString().replace(/[:.]/g, '-')}.db`),
  });
}

export function createAppCore(db: Database, clock: Clock = systemClock, newId?: () => string): AppCore {
  const commands = new CommandService(db, clock, newId);
  commands.register(
    ...noteCommands,
    ...taskCommands,
    ...reminderCommands,
    ...healthCommands,
    ...preferenceCommands,
    ...topicCommands,
    ...memoryCommands,
    ...focusCommands,
    ...pomodoroCommands,
    ...reviewCommands,
    ...readingCommands,
    ...paperCommands,
    ...usageCommands,
    ...countdownCommands,
    ...proactiveCommands,
    ...chatCommands,
    ...chatHistoryCommands,
  );

  const queries = new QueryService(db, clock);
  queries.register(
    ...notebookQueries,
    ...reminderQueries,
    ...healthQueries,
    ...preferenceQueries,
    ...topicQueries,
    ...memoryQueries,
    ...focusQueries,
    ...pomodoroQueries,
    ...reviewQueries,
    ...readingQueries,
    ...paperQueries,
    ...paperCheckQueries,
    ...paperDayQueries,
    ...paperCardQueries,
    ...usageQueries,
    ...countdownQueries,
    ...proactiveQueries,
    ...chatHistoryQueries,
    ...lookupQueries,
  );

  return {
    db,
    clock,
    settings: new AppSettings(db, () => clock.now()),
    commands,
    queries,
    maintain() {
      const now = clock.now();
      db.transaction(() => {
        purgeExpiredNotes(db, now);
        purgeExpiredText(db, now);
        purgeExpiredTasks(db, now);
        purgeExpiredChat(db, now);
        purgeOldEntries(db, now);
        purgeDeletedCountdowns(db, now);
        settleStaleReservations(db, now);
      });
    },
    close: () => db.close(),
  };
}
