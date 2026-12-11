// 数据库迁移。按版本逐步追加，已发布的迁移不能修改，只能追加新版本。

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: '设置、命令收据、笔记、待办',
    sql: `
      CREATE TABLE app_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        schema_version INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      -- 仅保存已提交命令的结果；同 operation_id 重试返回原结果
      CREATE TABLE command_receipts (
        operation_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        result_json TEXT NOT NULL,
        origin TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE notes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        search_text TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        deleted_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX notes_live ON notes (deleted_at, updated_at);

      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'done')),
        due_at INTEGER,
        progress_note TEXT NOT NULL DEFAULT '',
        progress_updated_at INTEGER,
        completed_at INTEGER,
        search_text TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        deleted_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX tasks_live ON tasks (deleted_at, status, updated_at);
    `,
  },
  {
    version: 2,
    name: '时间计划与信箱',
    sql: `
      -- 一次性提醒（起增加 follow_up）。数据库记录是提醒的唯一真相
      CREATE TABLE scheduled_actions (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('reminder', 'follow_up')),
        content TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        time_zone TEXT NOT NULL,
        target_type TEXT,
        target_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('scheduled', 'materialized', 'cancelled')),
        cancel_reason TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        source_message_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX scheduled_due ON scheduled_actions (status, due_at);
      CREATE INDEX scheduled_target ON scheduled_actions (target_type, target_id, status);

      -- 信箱：用户可以回看的事项；内容存在不等于弹过气泡
      CREATE TABLE inbox_items (
        id TEXT PRIMARY KEY,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        source_revision INTEGER NOT NULL,
        category TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('unread', 'read', 'dismissed', 'invalidated')),
        due_at INTEGER,
        created_at INTEGER NOT NULL,
        read_at INTEGER,
        invalidated_at INTEGER,
        shown_at INTEGER,
        popup_skipped_at INTEGER,
        UNIQUE (source_type, source_id, source_revision, category)
      );
      CREATE INDEX inbox_status ON inbox_items (status, created_at);
    `,
  },
  {
    version: 3,
    name: '对话轮次与消息',
    sql: `
      CREATE TABLE turns (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        user_message_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('requesting', 'responding', 'completed', 'failed', 'cancelled', 'interrupted')),
        error_code TEXT,
        model TEXT,
        created_at INTEGER NOT NULL,
        ended_at INTEGER
      );
      CREATE INDEX turns_conversation ON turns (conversation_id, created_at);
      -- 同一对话同一时间最多一个进行中的轮次
      CREATE UNIQUE INDEX turns_one_active ON turns (conversation_id) WHERE state IN ('requesting', 'responding');

      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        turn_id TEXT,
        role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('sent', 'pending_retry', 'complete', 'streaming', 'cancelled', 'failed', 'interrupted')),
        context_excluded_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX messages_conversation ON messages (conversation_id, created_at);
    `,
  },
  {
    version: 4,
    name: '显式偏好、模型动作账本',
    sql: `
      -- 显式偏好：用户直接设置或在对话中明确说出的值
      CREATE TABLE preferences (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        source_message_id TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      -- 模型动作账本：先记录再执行；重试和重启时据此恢复，不重新执行
      CREATE TABLE turn_actions (
        operation_id TEXT PRIMARY KEY,
        turn_id TEXT NOT NULL,
        user_message_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        kind TEXT NOT NULL,
        args_json TEXT NOT NULL,
        args_hash TEXT,
        state TEXT NOT NULL CHECK (state IN ('awaiting_input', 'ready', 'committed', 'failed', 'cancelled', 'resolved')),
        missing_json TEXT,
        question TEXT,
        suggestion_json TEXT,
        error_code TEXT,
        error_detail TEXT,
        result_json TEXT,
        resolved_by TEXT,
        expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX turn_actions_turn ON turn_actions (turn_id, ordinal);
      CREATE INDEX turn_actions_message ON turn_actions (user_message_id, state);
      CREATE INDEX turn_actions_state ON turn_actions (state);

      -- 对比流式方案用的计时与计数
      ALTER TABLE turns ADD COLUMN strategy TEXT;
      ALTER TABLE turns ADD COLUMN metrics_json TEXT;
      ALTER TABLE notes ADD COLUMN source_message_id TEXT;
    `,
  },
  {
    version: 5,
    name: '事项、记忆、约定跟进、上下文排除',
    sql: `
      -- 事项：持续一段时间的事；当前进展直接读这里，不另存“记忆副本”
      CREATE TABLE topics (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('active', 'done', 'archived')),
        progress_note TEXT NOT NULL DEFAULT '',
        progress_updated_at INTEGER,
        completed_at INTEGER,
        search_text TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_message_id TEXT,
        -- 忘记：保留记录但不再用于上下文，可以恢复
        forgotten_at INTEGER,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX topics_live ON topics (forgotten_at, status, updated_at);

      -- 记忆：用户明确要求记住的简短信息；临时信息带有效期
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        expires_at INTEGER,
        search_text TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_message_id TEXT,
        forgotten_at INTEGER,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX memories_live ON memories (forgotten_at, expires_at, updated_at);

      -- 不再进入模型上下文的来源：忘记具体信息时写入其来源消息
      CREATE TABLE context_exclusions (
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (source_type, source_id)
      );

      ALTER TABLE tasks ADD COLUMN topic_id TEXT;
      CREATE INDEX tasks_topic ON tasks (topic_id);
      -- 约定跟进：kind = follow_up；完成后是否自动取消（stop_policy）
      ALTER TABLE scheduled_actions ADD COLUMN stop_policy TEXT NOT NULL DEFAULT 'on_target_closed';
      ALTER TABLE scheduled_actions ADD COLUMN source_type TEXT;
      ALTER TABLE turns ADD COLUMN context_epoch INTEGER;
    `,
  },
  {
    version: 6,
    name: '专注',
    sql: `
      -- 专注计时的唯一真相：running 保存 due_at，paused 保存 remaining_ms
      CREATE TABLE focus_sessions (
        id TEXT PRIMARY KEY,
        task_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('running', 'paused', 'completed', 'expired', 'finished', 'cancelled')),
        -- 进行中（含暂停）时为 1，否则为 NULL：唯一索引保证同一时刻最多一个
        active_slot INTEGER,
        planned_ms INTEGER NOT NULL,
        run_ms INTEGER NOT NULL DEFAULT 0,
        segment_started_at INTEGER,
        due_at INTEGER,
        remaining_ms INTEGER,
        pause_reason TEXT,
        away_ms INTEGER NOT NULL DEFAULT 0,
        counted_ms INTEGER,
        settled_late INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX focus_one_active ON focus_sessions (active_slot);
      CREATE INDEX focus_due ON focus_sessions (status, due_at);
    `,
  },
  {
    version: 7,
    name: '重复提醒、健康提醒、每日简报、模型用量',
    sql: `
      -- 重复提醒：规则、这一次对应的规则时刻、已到期次数；健康提醒的类别
      ALTER TABLE scheduled_actions ADD COLUMN recurrence_json TEXT;
      ALTER TABLE scheduled_actions ADD COLUMN anchor_at INTEGER;
      ALTER TABLE scheduled_actions ADD COLUMN occurrence_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE scheduled_actions ADD COLUMN category TEXT;
      CREATE INDEX scheduled_category ON scheduled_actions (category, status);

      -- 重复提醒错过的次数；每日简报的内容快照
      ALTER TABLE inbox_items ADD COLUMN missed_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE inbox_items ADD COLUMN payload_json TEXT;

      -- 模型用量：只记数量，不含聊天内容
      CREATE TABLE model_usage (
        id TEXT PRIMARY KEY,
        local_date TEXT NOT NULL,
        source TEXT NOT NULL,
        model TEXT,
        prompt_tokens INTEGER NOT NULL,
        completion_tokens INTEGER NOT NULL,
        estimated INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX model_usage_day ON model_usage (local_date);
    `,
  },
  {
    version: 8,
    name: '番茄钟、每周回顾',
    sql: `
      -- 番茄钟循环：每一轮专注是一条普通的 focus_sessions 记录，循环只管阶段和休息
      CREATE TABLE focus_cycles (
        id TEXT PRIMARY KEY,
        task_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('active', 'stopped')),
        -- 进行中时为 1，否则为 NULL：同一时刻最多一个循环
        active_slot INTEGER,
        -- focus 专注中；short_break / long_break 休息中；waiting 等你开始下一轮
        phase TEXT CHECK (phase IN ('focus', 'short_break', 'long_break', 'waiting')),
        -- 当前是第几轮专注（从 1 开始）
        round INTEGER NOT NULL,
        focus_ms INTEGER NOT NULL,
        short_ms INTEGER NOT NULL,
        long_ms INTEGER NOT NULL,
        long_every INTEGER NOT NULL,
        break_due_at INTEGER,
        -- waiting 的原因：break_over 休息结束；late 这一轮在离开期间到期
        waiting_reason TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX focus_cycle_one_active ON focus_cycles (active_slot);
      CREATE INDEX focus_cycle_break ON focus_cycles (status, break_due_at);
      ALTER TABLE focus_sessions ADD COLUMN cycle_id TEXT;
      ALTER TABLE focus_sessions ADD COLUMN round_no INTEGER;
      -- 每周回顾按结束时间统计专注
      CREATE INDEX focus_sessions_ended ON focus_sessions (ended_at);
    `,
  },
  {
    version: 9,
    name: '喂给宠物、阅读清单',
    sql: `
      -- 喂给宠物的资料：本地文件只记位置和内容指纹，不复制原文件
      CREATE TABLE content_items (
        id TEXT PRIMARY KEY,
        origin TEXT NOT NULL CHECK (origin IN ('file', 'link', 'text')),
        kind TEXT NOT NULL CHECK (kind IN ('paper', 'article', 'text')),
        -- 去重键：文件是内容指纹，链接是标准化后的地址，文字是内容指纹
        dedupe_key TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        authors TEXT,
        source TEXT,
        published_at INTEGER,
        url TEXT,
        file_path TEXT,
        pages INTEGER,
        chars INTEGER NOT NULL DEFAULT 0,
        -- 正文：网页到了保留期只清空这一列，卡片和元数据保留
        text TEXT,
        text_expires_at INTEGER,
        search_text TEXT NOT NULL DEFAULT '',
        read_at INTEGER,
        deleted_at INTEGER,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX content_items_live ON content_items (deleted_at, created_at);

      -- 切好的片段：出处（第几页、第几段）和追问时找相关段落的单位
      CREATE TABLE content_chunks (
        item_id TEXT NOT NULL,
        ord INTEGER NOT NULL,
        page INTEGER,
        para INTEGER,
        heading TEXT,
        text TEXT NOT NULL,
        search_text TEXT NOT NULL,
        PRIMARY KEY (item_id, ord)
      );

      -- 阅读任务：一份资料一条，状态持久化，重启后从中断处继续
      CREATE TABLE reading_jobs (
        item_id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        intent TEXT NOT NULL CHECK (intent IN ('read', 'save')),
        depth TEXT NOT NULL CHECK (depth IN ('quick', 'full')),
        failure TEXT,
        progress TEXT,
        full_estimate INTEGER,
        -- 细读时已经总结好的分段（重启后不重复花钱）
        partials_json TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        queued_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX reading_jobs_state ON reading_jobs (state, queued_at);

      -- 读书卡片：每次总结一条，最新的一条是当前的
      CREATE TABLE content_summaries (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        depth TEXT NOT NULL,
        prompt_version INTEGER NOT NULL,
        output_json TEXT NOT NULL,
        truncated_at INTEGER,
        model TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX content_summaries_item ON content_summaries (item_id, created_at);

      -- 问问这篇：这一轮在问哪份资料；这一轮里记下的信息以它为来源
      ALTER TABLE turns ADD COLUMN reading_item_id TEXT;
    `,
  },
  {
    version: 10,
    name: 'arXiv 论文提醒、收藏',
    sql: `
      -- 论文关注：一个领域查询（arXiv 分类 + 关键词 + 可选作者）
      CREATE TABLE paper_watches (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        categories TEXT NOT NULL DEFAULT '[]',
        include_words TEXT NOT NULL DEFAULT '[]',
        exclude_words TEXT NOT NULL DEFAULT '[]',
        authors TEXT NOT NULL DEFAULT '[]',
        -- replace（修改重发）的公告条目是否也提醒
        include_replace INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        deleted_at INTEGER,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX paper_watches_live ON paper_watches (deleted_at, enabled, updated_at);

      -- 每次公告的条目快照：一天一个分类一份；只存元数据，全文阅读交给阅读清单
      CREATE TABLE paper_entries (
        arxiv_id TEXT NOT NULL,
        announce_date TEXT NOT NULL,
        announce_type TEXT NOT NULL CHECK (announce_type IN ('new', 'cross', 'replace', 'replace-cross')),
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        authors TEXT NOT NULL DEFAULT '[]',
        primary_category TEXT,
        abstract TEXT,
        url TEXT NOT NULL,
        published_at INTEGER,
        seen_at INTEGER,
        deleted_at INTEGER,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (arxiv_id, announce_date, category)
      );
      CREATE INDEX paper_entries_date ON paper_entries (announce_date, category);
      CREATE INDEX paper_entries_seen ON paper_entries (deleted_at, seen_at);

      -- 每个公告日每个分类的检查结果：何时查的、多少条、多少匹配、失败原因
      CREATE TABLE paper_checks (
        announce_date TEXT NOT NULL,
        category TEXT NOT NULL,
        fetched_at INTEGER,
        total INTEGER NOT NULL DEFAULT 0,
        matched INTEGER NOT NULL DEFAULT 0,
        failure TEXT,
        PRIMARY KEY (announce_date, category)
      );

      -- 收藏：论文卡片、阅读清单条目、读书要点、文字或链接
      CREATE TABLE favorites (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('paper', 'reading_item', 'reading_point', 'text', 'link')),
        -- 各 kind 的定位：arXiv id / 阅读条目 id / (item_id, ord) / 文本本身 / 链接
        ref_key TEXT NOT NULL,
        ref_label TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        tags TEXT NOT NULL DEFAULT '[]',
        url TEXT,
        deleted_at INTEGER,
        search_text TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX favorites_live ON favorites (deleted_at, updated_at);
      CREATE UNIQUE INDEX favorites_one ON favorites (kind, ref_key) WHERE deleted_at IS NULL;
    `,
  },
  {
    version: 11,
    name: '对话的会话事件日志',
    sql: `
      -- 一轮对话里发生的每件事按顺序追加：步骤、模型输出、工具调用和结果、确认点。
      -- 同一轮里后续步骤的模型上下文由这里投影；写操作仍由 turn_actions 记账，action_id 关联。
      CREATE TABLE session_events (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        step INTEGER,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        action_id TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE (turn_id, seq)
      );
      CREATE INDEX session_events_type ON session_events (type, turn_id);
    `,
  },
  {
    version: 12,
    name: '倒数日',
    sql: `
      -- 倒数到某一天：只存本地日历日期，天数在显示时按当天日期算
      CREATE TABLE countdowns (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        target_date TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        source_message_id TEXT,
        deleted_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX countdowns_live ON countdowns (deleted_at, target_date);
    `,
  },
  {
    version: 13,
    name: '主动陪伴',
    sql: `
      -- 她每次想主动开口记一条：先预留（占用当天的次数），界面显示后记为 shown。
      -- 预留后应用退出、没来得及显示的，下次启动记为 unknown，照样算用掉。
      CREATE TABLE proactive_deliveries (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('event', 'topic_checkin', 'interest_share')),
        -- 依据：countdown / memory / topic / favorite / reading 和对应的 id；为什么出现的文字由本地记录生成
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        -- 这件事的哪一拍（前一天、当天、之后……）：同一件事的同一拍只说一次
        beat TEXT NOT NULL,
        -- 这件事关联的事项：接着她的问话回答时，回答记为这个事项的进展
        topic_id TEXT,
        reason TEXT NOT NULL,
        text TEXT,
        text_source TEXT CHECK (text_source IN ('model', 'template')),
        state TEXT NOT NULL CHECK (state IN ('reserved', 'shown', 'skipped', 'unknown')),
        -- 本地日期 YYYY-MM-DD：每天的次数按它算
        local_date TEXT NOT NULL,
        feedback TEXT,
        -- 这一次在会话事件日志里的 turn_id，可以回放模型看到了什么、做了什么
        turn_id TEXT,
        -- 点“去聊聊”后接到对话里的那条消息
        message_id TEXT,
        created_at INTEGER NOT NULL,
        shown_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX proactive_deliveries_date ON proactive_deliveries (local_date, state);
      CREATE INDEX proactive_deliveries_target ON proactive_deliveries (target_type, target_id, created_at);

      -- 用户说了“别再提这件事”的那一件
      CREATE TABLE proactive_mutes (
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (target_type, target_id)
      );

      -- 事项上的开关：用户允许她主动问问进展
      ALTER TABLE topics ADD COLUMN checkin_allowed INTEGER NOT NULL DEFAULT 0;

      -- 记忆说的是哪一天（本地日历 YYYY-MM-DD），例如“我 12 月 15 日面试”
      ALTER TABLE memories ADD COLUMN event_date TEXT;
    `,
  },
  {
    version: 14,
    name: '每天的论文',
    sql: `
      -- 每个公告日一份：去重后的篇数、最相关的几篇（本地排序），送到你面前一次
      CREATE TABLE paper_digests (
        announce_date TEXT PRIMARY KEY,
        matched INTEGER NOT NULL,
        top_json TEXT NOT NULL,
        watch_names_json TEXT NOT NULL,
        inbox_item_id TEXT,
        -- 怎么送到的：并进简报、间隙里的气泡、桌面论文卡片（她说一句）、你自己在论文页手动查的
        delivered_via TEXT CHECK (delivered_via IN ('brief', 'bubble', 'card', 'page')),
        delivered_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      -- 一篇论文上你做过的事：看过、不看了（不分版本号）。收藏和交给她读看收藏、阅读清单本身
      CREATE TABLE paper_marks (
        arxiv_id TEXT PRIMARY KEY,
        mark TEXT NOT NULL CHECK (mark IN ('seen', 'dismissed')),
        updated_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 15,
    name: '论文没查到的原因',
    sql: `
      -- failure 改存原因的种类（offline、server、stale……），论文页据此说明；原始的出错信息另存
      ALTER TABLE paper_checks ADD COLUMN failure_detail TEXT;
      UPDATE paper_checks SET
        failure_detail = CASE WHEN failure LIKE '连不上 arXiv：%' THEN substr(failure, 11) ELSE NULL END,
        failure = CASE
          WHEN failure LIKE '%假日%' THEN 'no_update'
          WHEN failure LIKE 'arXiv 还没更新%' THEN 'stale'
          ELSE 'offline'
        END
      WHERE failure IS NOT NULL;

      -- 旧版本的论文设置没有“问过没有”：开着自动查或者已经有关注的算问过；
      -- 只存过默认值（关着、没有关注）的不算，第一次加关注时问一句要不要每天查，不然加了关注也不会自动查
      UPDATE app_settings SET value_json = json_set(
        value_json,
        '$.asked',
        CASE
          WHEN json_extract(value_json, '$.enabled') = 1 OR EXISTS (SELECT 1 FROM paper_watches WHERE deleted_at IS NULL) THEN json('true')
          ELSE json('false')
        END
      )
      WHERE key = 'paper.settings' AND json_valid(value_json) AND json_extract(value_json, '$.asked') IS NULL;
    `,
  },
];
