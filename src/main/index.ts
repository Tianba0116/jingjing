import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, clipboard, dialog, globalShortcut, net, Notification, powerMonitor, safeStorage, shell, type Tray } from 'electron';
import { SHORTCUT_OPTIONS, type DailyPrefs } from '../shared/contracts/nest-ipc';
import { registerQuickShortcut, shortcutLabel, type ShortcutState } from './desktop/quick-shortcut';
import { maybeCreateBrief } from './domains/brief';
import { resetMoveAfterIdle } from './domains/health';
import { activePomodoro, pomodoroJob } from './domains/pomodoro';
import { companionInboxId, deliveryTarget } from './domains/proactive';
import { ProactiveRunner } from './conversation/proactive-runner';
import { ProactiveHost } from './desktop/proactive-host';
import { FeedController } from './desktop/feed-controller';
import { electronRawFetch } from './reading/electron-fetch';
import { Fetcher } from './reading/fetcher';
import { ReadingQueue } from './reading/queue';
import { fillPendingSummaries, reviewJob } from './domains/review';
import { estimateTokens, recordUsage, usageAllowed } from './domains/usage';
import { pickReaction, SpeechHost } from './desktop/speech-window';
import { CLOCK_JUMP_MS } from '../shared/contracts/focus';
import type { DeskCardId } from '../shared/contracts/countdowns';
import { createDataActions } from './desktop/data-actions';
import { activeSession, addAwayTime, focusJob, isFocusRunning, pauseForClockJump } from './domains/focus';
import { applyPendingDataOp, latestBackup, restoreFromBackup } from './storage/data-management';
import { formatTime } from '../shared/format-time';
import { paperCheckJob, runPaperCheck } from './domains/paper-check';
import { papersCardLine } from './domains/paper-digest';
import { paperUrl } from './domains/papers';
import { shortTitle } from '../shared/desk-tags';
import { ArxivFetcher } from './reading/arxiv';
import type { NestView } from '../shared/contracts/nest-ipc';
import type { BubbleItem } from '../shared/contracts/reminders';
import { AppPrefs, DEFAULT_SHORTCUT } from './application/app-prefs';
import { createAppCore, openDatabase, type AppCore } from './application/core';
import { ReminderPresenter, type PopupGate } from './application/presenter';
import { Scheduler } from './application/scheduler';
import { interruptUnfinishedTurns } from './conversation/conversation-store';
import { ModelSettings, ModelSettingsError } from './conversation/model-settings';
import { testConnection } from './conversation/test-connection';
import { appIconPath } from './desktop/app-icon';
import { BubbleHost } from './desktop/bubble-window';
import { ChatHost } from './desktop/chat-window';
import { DeskCardsHost } from './desktop/desk-cards';
import { CompanionHost } from './desktop/companion-window';
import { createDesktopContext } from './desktop/context/registry';
import { FullscreenGuard } from './desktop/fullscreen-guard';
import { PetHost } from './desktop/pet-host';
import { petContextMenu } from './desktop/pet-menu';
import { AppPetSettings, PetSettingsFile, PetSettingsService } from './desktop/pet-settings';
import { PlacementStore, SettingsPlacementStore } from './desktop/placement-store';
import { createStartupSetting } from './desktop/startup';
import { createPetTray } from './desktop/tray';
import { countUpcoming, reminderJob } from './domains/reminders';
import { importLegacyJson } from './storage/app-settings';

// 和安装包的 appId 一致：系统通知按它找到开始菜单快捷方式，显示应用名和图标
const APP_USER_MODEL_ID = 'dev.jingjing.app';
/** 本机时区：时间理解、简报、用量都按它计算 */
const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
/** 用户离开电脑多久以上不弹每日简报（要第一次“可交互”时） */
const BRIEF_IDLE_LIMIT_S = 120;
const MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000;

// 开发和自动化验证用：指定独立的数据目录，不影响日常使用的数据。必须在单实例锁之前设置
const userDataOverride = process.env['PET_USER_DATA_DIR'];
// 改名前的版本把数据放在 %APPDATA%\desk-nest：固定在这里，升级后数据还在
app.setPath('userData', userDataOverride || join(app.getPath('appData'), 'desk-nest'));

// 单实例：再次启动时唤出已有实例
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let core: AppCore | null = null;
  let host: PetHost | null = null;
  let companion: CompanionHost | null = null;
  let bubble: BubbleHost | null = null;
  let chat: ChatHost | null = null;
  let guard: FullscreenGuard | null = null;
  let scheduler: Scheduler | null = null;
  let maintenanceTimer: NodeJS.Timeout | null = null;
  let clockWatch: NodeJS.Timeout | null = null;
  let dailyWatch: NodeJS.Timeout | null = null;
  let speech: SpeechHost | null = null;
  let cards: DeskCardsHost | null = null;
  let readingQueue: ReadingQueue | null = null;
  let proactive: ProactiveHost | null = null;
  // 保持引用，避免托盘图标被回收
  let tray: Tray | null = null;

  app.setAppUserModelId(APP_USER_MODEL_ID);

  app.on('second-instance', () => host?.summon());

  // 常驻托盘：窗口隐藏或关闭都不退出，只有托盘“退出”才结束进程
  app.on('window-all-closed', () => {});

  app.on('before-quit', () => {
    if (maintenanceTimer) clearInterval(maintenanceTimer);
    if (dailyWatch) clearInterval(dailyWatch);
    if (clockWatch) clearInterval(clockWatch);
    proactive?.stop();
    globalShortcut.unregisterAll();
    speech?.dispose();
    readingQueue?.dispose();
    scheduler?.stop();
    guard?.stop();
    host?.dispose();
    companion?.dispose();
    bubble?.dispose();
    chat?.dispose();
    cards?.dispose();
  });

  app.on('will-quit', () => {
    tray?.destroy();
    tray = null;
    core?.close();
    core = null;
  });

  void app.whenReady().then(() => {
    const userData = app.getPath('userData');

    // 上次准备好的恢复或清除：在打开数据库之前执行
    const pending = applyPendingDataOp(userData, Date.now());
    if (pending.op === 'failed') dialog.showErrorBox('恢复没有完成', `现有数据保持不变。\n\n${pending.message}`);

    // 启动顺序：数据库与迁移 → 窗口/托盘 → 扫描到期事项 → 恢复展示
    let appCore: AppCore;
    try {
      appCore = createAppCore(openDatabase(userData));
    } catch (error) {
      // 迁移失败或文件损坏：不删库重建，进入恢复界面
      console.error('[startup] database failed:', error);
      const backup = latestBackup(userData);
      const choice = dialog.showMessageBoxSync({
        type: 'error',
        title: '无法打开数据',
        message: '数据库打开或升级失败，原有数据没有被修改。',
        detail: `数据位置：${userData}\n${backup ? `最近的备份：${backup}` : '没有找到备份。'}\n\n${String(error)}`,
        buttons: backup ? ['从最近的备份恢复', '打开数据文件夹', '退出'] : ['打开数据文件夹', '退出'],
        defaultId: 0,
      });
      if (backup && choice === 0) {
        const kept = restoreFromBackup(userData, backup, Date.now());
        dialog.showMessageBoxSync({ type: 'info', message: '已从备份恢复，应用将重启。', detail: `打不开的数据已保留在：${kept}` });
        app.relaunch();
      } else if ((backup && choice === 1) || (!backup && choice === 0)) {
        void shell.openPath(userData);
      }
      app.exit(1);
      return;
    }
    core = appCore;
    if (pending.op === 'restore') console.log('[startup] restored from export; previous data at', pending.backupPath);
    // 上次运行中未完成的对话轮次标为中断，不自动重发
    interruptUnfinishedTurns(appCore.db, appCore.clock.now());
    appCore.maintain();
    maintenanceTimer = setInterval(() => appCore.maintain(), MAINTENANCE_INTERVAL_MS);

    importLegacyJson(appCore.settings, SettingsPlacementStore.key, join(userData, 'pet-placement.json'), (path) =>
      new PlacementStore(path).load(),
    );
    importLegacyJson(appCore.settings, AppPetSettings.key, join(userData, 'pet-settings.json'), (path) =>
      new PetSettingsFile(path).load(),
    );

    const settings = new PetSettingsService(new AppPetSettings(appCore.settings));
    const prefs = new AppPrefs(appCore.settings);
    const startup = createStartupSetting();
    const models = new ModelSettings(appCore.settings, {
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: (plain) => safeStorage.encryptString(plain),
      decrypt: (data) => safeStorage.decryptString(data),
    });

    // ---------- 宠物 ----------
    // 桌面系统信号（全屏识别、鼠标按键）：宠物接住拖过来的东西也要用
    const desktopContext = createDesktopContext();
    const petHost = new PetHost(new SettingsPlacementStore(appCore.settings), settings, desktopContext);
    host = petHost;
    petHost.start();

    // ---------- 小窝 ----------
    const companionHost = new CompanionHost(
      appCore.commands,
      appCore.queries,
      (request) => {
        if (request.action === 'setOpenAtLogin') startup.set(request.value);
        if (request.action === 'dismissStartupPrompt') prefs.update({ startupPromptDismissed: true });
        return {
          supported: startup.supported,
          openAtLogin: startup.openAtLogin(),
          promptDismissed: prefs.value.startupPromptDismissed,
        };
      },
      async (request) => {
        try {
          if (request.action === 'save') return { ok: true, settings: models.save(request.input) };
          if (request.action === 'setStrategy') return { ok: true, settings: models.setStrategy(request.strategy) };
          if (request.action === 'test') {
            const adapter = models.createForTest(request.input, (url, init) => net.fetch(url, init));
            const test = await testConnection(adapter);
            // “测试连接”也是一次模型请求：按字数估算
            if (test.ok) {
              recordUsage(
                appCore.db,
                { source: 'test', model: request.input.model, promptTokens: 12, completionTokens: estimateTokens(test.sample), estimated: true },
                appCore.clock.now(),
                TIME_ZONE,
                () => crypto.randomUUID(),
              );
            }
            return { ok: true, settings: models.get(), test };
          }
          return { ok: true, settings: models.get() };
        } catch (error) {
          if (error instanceof ModelSettingsError) return { ok: false, error: error.message, settings: models.get() };
          console.error('[model-settings] failed:', error instanceof Error ? error.name : 'unknown');
          return { ok: false, error: '保存失败', settings: models.get() };
        }
      },
      (inboxId) => chat?.openFollowUp(inboxId),
      createDataActions(() => appCore, userData),
      (request) => {
        if (request.action === 'set') prefs.update(request.patch);
        return dailyPrefs();
      },
      (request) => {
        if (!feeder) return Promise.resolve({ ok: false, message: '还没准备好' });
        return feeder.handle(request);
      },
      (text, operationId) =>
        chat ? chat.askFromNest(text, operationId) : { ok: false, operationId, errorCode: 'INVALID_STATE', detail: 'NOT_AVAILABLE' },
    );
    companion = companionHost;
    // 喂给宠物：在宠物、气泡都准备好之后创建
    let feeder: FeedController | null = null;
    companionHost.start();
    const openNest = (view?: NestView): void => companionHost.open(view);

    // ---------- 对话 ----------
    const chatHost = new ChatHost(appCore.db, appCore.clock, appCore.commands, appCore.queries, models, {
      anchor: () => petHost.bounds(),
      openSettings: () => openNest('settings'),
      openNest: (target) => openNest(target),
      onReplyWhileHidden: (text) => speech?.say(text, 'reply'),
      feedReading: (text, intent) => void feeder?.feedText(text, intent),
      timeZone: () => TIME_ZONE,
    });
    chat = chatHost;
    chatHost.start();
    const openChat = (): void => chatHost.open();
    petHost.onTouched(() => {
      proactive?.noteInteraction();
      chatHost.toggle();
    });
    // 专注入口：托盘和右键菜单
    const focusActions = {
      focusActive: () => !!activeSession(appCore.db),
      startFocus: (minutes: number) => {
        const r = appCore.commands.run('focus.start', { plannedMinutes: minutes, taskId: null }, { operationId: `menu-${crypto.randomUUID()}`, origin: 'ui' });
        if (!r.ok) dialog.showMessageBox({ type: 'info', message: r.detail ?? '没有开始' });
      },
      endFocus: () => {
        const active = activeSession(appCore.db);
        if (active) appCore.commands.run('focus.finish', { id: active.id }, { operationId: `menu-${crypto.randomUUID()}`, origin: 'ui' });
      },
    };
    // 快速记录：全局快捷键；默认的被占用时改用备选，都不行时如实提示，不静默失效
    let shortcut: ShortcutState = { active: null, registered: false, fallbackFrom: null };
    const applyShortcut = (): void => {
      globalShortcut.unregisterAll();
      shortcut = registerQuickShortcut(
        prefs.value.quickShortcut,
        DEFAULT_SHORTCUT,
        SHORTCUT_OPTIONS.map((o) => o.value),
        (accelerator) => globalShortcut.register(accelerator, () => chatHost.toggleQuick()),
      );
      if (shortcut.fallbackFrom) console.warn('[shortcut] default taken, using fallback:', shortcut.fallbackFrom, '->', shortcut.active);
      else if (prefs.value.quickShortcut && !shortcut.registered) console.warn('[shortcut] register failed:', prefs.value.quickShortcut);
    };
    const dailyPrefs = (): DailyPrefs => ({
      briefMode: prefs.value.briefMode,
      headBubble: prefs.value.headBubble,
      eyeFollow: prefs.value.eyeFollow,
      quickShortcut: prefs.value.quickShortcut,
      shortcutRegistered: shortcut.registered,
      activeShortcut: shortcut.active,
      shortcutFallbackFrom: shortcut.fallbackFrom,
      deskCards: prefs.value.deskCards,
    });
    applyShortcut();
    prefs.onChange((next, previous) => {
      if (next.quickShortcut !== previous.quickShortcut) applyShortcut();
      if (next.eyeFollow !== previous.eyeFollow) petHost.setEyeFollow(next.eyeFollow);
      if (!next.headBubble) speech?.hide();
    });
    petHost.setEyeFollow(prefs.value.eyeFollow);

    // ---------- 桌面卡片 ----------
    const deskCards = new DeskCardsHost({
      commands: appCore.commands,
      queries: appCore.queries,
      prefs,
      settings: appCore.settings,
      openNest: (target) => {
        if ('detail' in target) companionHost.openDetail(target.detail);
        else if ('create' in target) companionHost.openDetail({ kind: 'new', what: target.create });
        else openNest(target.page === 'focus' ? 'focus' : target.page === 'papers' ? 'papers' : 'tasks');
      },
      openPaper: (arxivId, pdf) => {
        // 地址只从本机记录给出
        const url = paperUrl(appCore.db, arxivId, pdf);
        if (url) void shell.openExternal(url);
      },
      pet: petHost,
      // 在卡片上勾掉待办、结束专注时，她在旁边有反应
      onCommand: (name, input, result) => {
        if (!result.ok) return;
        if (name === 'tasks.setStatus' && (input as { status?: unknown }).status === 'done') petHost.react('cheer');
        else if (name === 'focus.finish' && petHost.visible) speech?.say('专注结束啦，休息一下～', 'reaction');
        else if (name === 'paper.read') {
          const { title, existed } = result.result as { title: string; existed: boolean };
          petHost.react('feed');
          speech?.say(existed ? `《${shortTitle(title, 24)}》之前就交给我了～` : `收到《${shortTitle(title, 24)}》，我读一下～`, 'reaction');
        }
      },
    });
    cards = deskCards;
    deskCards.start();
    // 卡片上、托盘里改了开关，设置页跟着刷新
    prefs.onChange(() => companionHost.broadcast(['settings']));

    const menuActions = {
      openNest,
      openChat,
      deskCardOn: (id: DeskCardId) => prefs.value.deskCards[id].enabled,
      toggleDeskCard: (id: DeskCardId) => deskCards.toggle(id),
      ...focusActions,
      feed: () => petHost.react('feed'),
      feedFile: () => void feeder?.feedFilePicker(),
      feedClipboard: () => void feeder?.feedClipboard(),
      openReading: () => openNest('reading'),
      quickCapture: () => chatHost.toggleQuick(),
      quickCaptureLabel: () =>
        prefs.value.quickShortcut
          ? shortcut.registered && shortcut.active
            ? `快速记录（${shortcutLabel(shortcut.active)}）`
            : '快速记录（快捷键不可用，可在设置里更换）'
          : '快速记录',
    };
    petHost.setContextMenu(() => petContextMenu(petHost, settings, prefs, menuActions));

    // 她主动说的话点了“看看”：分享打开小窝里那一条，其余的把她的话接到对话里
    const openCompanion = (deliveryId: string): void => {
      const target = deliveryTarget(appCore.db, deliveryId);
      if (!target) return;
      appCore.commands.run('proactive.feedback', { deliveryId, feedback: 'open' }, { operationId: `companion-open-${deliveryId}`, origin: 'ui' });
      if (target.type === 'favorite') openNest('favorites');
      else if (target.type === 'reading') companionHost.openReading(target.id);
      else {
        const inboxId = companionInboxId(appCore.db, deliveryId);
        if (inboxId) chatHost.openFollowUp(inboxId);
        else chatHost.open();
      }
    };

    // ---------- 外部全屏 ----------
    // 置顶的桌面卡片和宠物一起躲开外部全屏
    const fullscreenGuard = new FullscreenGuard(
      desktopContext,
      {
        nativeHandle: () => petHost.nativeHandle(),
        setSuppressed: (suppressed) => {
          petHost.setSuppressed(suppressed);
          deskCards.setSuppressed(suppressed);
        },
      },
      () => !settings.value.keepVisibleInFullscreen,
    );
    guard = fullscreenGuard;
    fullscreenGuard.start();
    settings.onChange((next, previous) => {
      if (next.keepVisibleInFullscreen !== previous.keepVisibleInFullscreen) fullscreenGuard.check();
    });

    // ---------- 提醒：调度 → 信箱 → 气泡 ----------
    let locked = false;
    let asleep = false;
    const gate: PopupGate = {
      check() {
        if (prefs.value.quietMode) return { open: false, reason: 'QUIET_MODE' };
        // 专注进行中：提醒和跟进只进信箱
        if (isFocusRunning(appCore.db)) return { open: false, reason: 'FOCUS' };
        if (locked) return { open: false, reason: 'LOCKED' };
        if (!petHost.visible) return { open: false, reason: fullscreenGuard.state === true ? 'FULLSCREEN' : 'PET_HIDDEN' };
        return { open: true };
      },
    };
    let presenter: ReminderPresenter | null = null;
    let reminderPresenterRef: ReminderPresenter | null = null;
    const bubbleHost = new BubbleHost(appCore.commands, {
      anchor: () => petHost.bounds(),
      onShown: (ids) => {
        presenter?.acknowledge(ids);
        proactive?.acknowledge(ids);
      },
      openInbox: () => openNest('inbox'),
      openFollowUp: (inboxId) => chatHost.openFollowUp(inboxId),
      // 论文卡片开着时，简报里论文那一行展开卡片
      openNest: (view) => {
        if (view === 'papers' && prefs.value.deskCards.papers.enabled) deskCards.expand('papers');
        else openNest(view);
      },
      openCompanion: (deliveryId) => openCompanion(deliveryId),
      papersToDesk: () => deskCards.expand('papers'),
    });
    bubble = bubbleHost;
    bubbleHost.start();

    // ---------- 头顶气泡与轻互动 ----------
    const speechHost = new SpeechHost({
      anchor: () => petHost.bounds(),
      // 提醒气泡显示时不叠着出现；回复和反应是对用户动作的回应，安静模式下也可以出现
      allowed: (kind) =>
        prefs.value.headBubble &&
        petHost.visible &&
        bubbleHost.visibleIds.length === 0 &&
        // 读完了之类的提示不是对此刻动作的回应：安静模式、专注时只进信箱
        (kind !== 'reading' || (!prefs.value.quietMode && !isFocusRunning(appCore.db))),
      onClick: () => chatHost.open(),
    });
    speech = speechHost;
    speechHost.start();
    petHost.onReaction((kind) => {
      proactive?.noteInteraction();
      speechHost.say(pickReaction(kind), 'reaction');
    });
    // ---------- 喂给宠物：拖进来就读 ----------
    // 每一跳重定向都交还给 Fetcher 检查地址（electron-fetch.ts 说明为什么不用 net.fetch）
    const fetcher = new Fetcher({ fetch: electronRawFetch });
    const queue = new ReadingQueue({
      db: appCore.db,
      now: () => appCore.clock.now(),
      newId: () => crypto.randomUUID(),
      timeZone: TIME_ZONE,
      fetcher,
      createAdapter: () => models.createAdapter((url, init) => net.fetch(url, init)),
      onChanged: () => {
        companionHost.broadcast(['reading']);
      },
      onSettled: (id, state) => feeder?.onSettled(id, state),
      onBusy: (busy) => petHost.setActivity(busy ? 'reading' : null),
    });
    readingQueue = queue;
    feeder = new FeedController(
      appCore.db,
      queue,
      {
        fed: (result) => petHost.fed(result),
        reading: (busy) => petHost.setActivity(busy ? 'reading' : null),
        say: (text, onClick) => speechHost.say(text, 'reading', onClick),
        openItem: (id) => companionHost.openReading(id),
        ask: (id) => chatHost.openReading(id),
        askAboutText: (text) => chatHost.openQuickWith(text),
        pickFiles: async () => {
          const r = await dialog.showOpenDialog({
            title: '喂给宠物一份资料',
            properties: ['openFile', 'multiSelections'],
            filters: [{ name: 'PDF、文本、网页', extensions: ['pdf', 'txt', 'md', 'markdown', 'html', 'htm'] }],
          });
          return r.canceled ? [] : r.filePaths.slice(0, 20);
        },
        // 只在用户点菜单时读一次剪贴板
        readClipboard: async () => {
          const paths = await clipboardFilePaths();
          const text = paths.length > 0 ? '' : (await clipboard.readText().catch(() => '')).slice(0, 60_000);
          return { text, paths };
        },
        openPath: (path) => shell.openPath(path),
        showInFolder: (path) => shell.showItemInFolder(path),
        openExternal: (url) => shell.openExternal(url),
        changed: () => {
          companionHost.broadcast(['reading', 'inbox']);
          reminderPresenterRef?.onInboxChanged();
        },
      },
      () => appCore.clock.now(),
      () => crypto.randomUUID(),
    );
    const feedController = feeder;
    petHost.onFeed((payload) => void feedController.onDrop(payload));
    appCore.commands.onCommitted((topics) => {
      if (topics.includes('reading')) queue.onCommitted();
    });
    queue.start();
    petHost.onMoved(() => speechHost.reposition());
    petHost.onVisibilityChange(() => {
      if (!petHost.visible) speechHost.hide();
    });
    presenter = new ReminderPresenter({
      db: appCore.db,
      clock: appCore.clock,
      gate,
      bubble: bubbleHost,
      notifyWhenClosed: () => prefs.value.notifyWhenQuiet,
      systemNotify: showSystemNotification(openNest),
      onUnreadChanged: (count) => petHost.setUnread(count),
    });
    const reminderPresenter = presenter;
    reminderPresenterRef = reminderPresenter;

    const presentNow = (): void => {
      reminderPresenter.check();
      if (bubbleHost.visibleIds.length > 0) speechHost.hide();
    };
    const reminderScheduler = new Scheduler(appCore.db, appCore.clock, () => {
      companionHost.broadcast(['inbox', 'reminders', 'focus']);
      presentNow();
      fillSummaries();
    });
    scheduler = reminderScheduler;
    // 健康提醒在专注、安静模式、外部全屏时直接跳过这一次
    reminderScheduler.register(
      reminderJob(() => crypto.randomUUID(), {
        healthAllowed: () => !prefs.value.quietMode && !isFocusRunning(appCore.db) && fullscreenGuard.state !== true,
      }),
    );
    reminderScheduler.register(focusJob(() => crypto.randomUUID()));
    // 番茄钟休息结束；每周回顾；arXiv 论文提醒
    reminderScheduler.register(pomodoroJob(() => crypto.randomUUID()));
    reminderScheduler.register(reviewJob(() => crypto.randomUUID(), TIME_ZONE, () => appCore.clock.now()));

    // arXiv 论文检查：异步抓取，不堵塞调度器；一次只跑一个
    let paperChecking = false;
    const paperSource = new ArxivFetcher({ fetch: electronRawFetch });
    const paperCallbacks = {
      changed: () => {
        companionHost.broadcast(['papers', 'inbox']);
        deskCards.broadcast(['papers', 'inbox']);
        reminderPresenterRef?.onInboxChanged();
      },
    };
    const runPapers = (fn: () => Promise<unknown>, label: string): void => {
      if (paperChecking) return;
      paperChecking = true;
      void fn()
        .catch((err) => console.error(`[paper] ${label} failed:`, err instanceof Error ? err.message : err))
        .finally(() => {
          paperChecking = false;
          reminderScheduler.tick();
        });
    };
    reminderScheduler.register(
      paperCheckJob(
        { newId: () => crypto.randomUUID(), fetch: electronRawFetch, callbacks: paperCallbacks, now: () => appCore.clock.now() },
        (fn) => runPapers(fn, 'check'),
      ),
    );

    // 每周回顾的宠物总结：在事务外请求模型，一次只跑一个
    let summarizing = false;
    const fillSummaries = (): void => {
      if (summarizing) return;
      summarizing = true;
      void fillPendingSummaries({
        db: appCore.db,
        now: () => appCore.clock.now(),
        timeZone: TIME_ZONE,
        newId: () => crypto.randomUUID(),
        createAdapter: () => models.createAdapter((url, init) => net.fetch(url, init)),
      })
        .catch((error) => console.error('[review] summary failed:', error instanceof Error ? error.name : 'unknown'))
        .finally(() => {
          summarizing = false;
          companionHost.broadcast(['inbox']);
        });
    };

    appCore.commands.onCommitted((topics) => {
      if (topics.includes('settings')) reminderScheduler.tick();
      if (topics.includes('reminders') || topics.includes('focus')) reminderScheduler.tick();
      if (topics.includes('inbox') || topics.includes('reminders')) reminderPresenter.onInboxChanged();
      if (topics.includes('papers')) {
        // 消费手动检查请求标记
        const flag = appCore.db.get<{ value_json: string }>(`SELECT value_json FROM app_settings WHERE key = 'paper.pendingManualCheck'`);
        if (flag?.value_json === 'true') {
          appCore.db.run(`DELETE FROM app_settings WHERE key = 'paper.pendingManualCheck'`);
          runPapers(
            () =>
              runPaperCheck({
                db: appCore.db,
                now: () => appCore.clock.now(),
                newId: () => crypto.randomUUID(),
                source: paperSource,
                callbacks: paperCallbacks,
                manual: true,
              }),
            'manual check',
          );
        }
      }
    });
    petHost.onMoved(() => bubbleHost.reposition());
    petHost.onVisibilityChange(() => {
      if (!petHost.visible) bubbleHost.hide();
    });

    // 睡眠恢复、解锁后主动扫描；专注期间锁屏和睡眠的时长单独记录
    let awaySince: number | null = null;
    const leave = (): void => {
      awaySince ??= Date.now();
    };
    const back = (): void => {
      if (awaySince !== null) addAwayTime(appCore.db, Date.now() - awaySince, appCore.clock.now());
      awaySince = null;
      companionHost.broadcast(['focus']);
    };
    powerMonitor.on('lock-screen', () => {
      locked = true;
      leave();
    });
    // 每日简报：每天第一次可交互时；门禁不通过时延后，当天没机会显示的只进信箱
    const checkBrief = (): void => {
      const userPresent = powerMonitor.getSystemIdleTime() < BRIEF_IDLE_LIMIT_S;
      const result = maybeCreateBrief(
        appCore.db,
        appCore.clock.now(),
        TIME_ZONE,
        { mode: prefs.value.briefMode, gateOpen: gate.check().open && userPresent },
        () => crypto.randomUUID(),
      );
      if (result === 'popup' || result === 'inbox') {
        companionHost.broadcast(['inbox']);
        presentNow();
      }
    };
    powerMonitor.on('unlock-screen', () => {
      locked = false;
      back();
      reminderScheduler.tick();
      checkBrief();
    });
    powerMonitor.on('suspend', () => {
      asleep = true;
      leave();
    });
    powerMonitor.on('resume', () => {
      asleep = false;
      back();
      reminderScheduler.tick();
      checkBrief();
    });

    // 每 30 秒：简报的延后检查；“起来活动”在电脑空闲后回来时重新计时
    let lastIdleMs = 0;
    dailyWatch = setInterval(() => {
      checkBrief();
      const idleMs = powerMonitor.getSystemIdleTime() * 1000;
      if (idleMs < lastIdleMs && resetMoveAfterIdle(appCore.db, appCore.clock.now(), lastIdleMs)) {
        companionHost.broadcast(['reminders']);
        reminderScheduler.tick();
      }
      lastIdleMs = idleMs;
    }, 30_000);

    // 系统时间被大幅调整：墙上时钟与单调时钟的差超过阈值时，暂停进行中的专注
    let lastWall = Date.now();
    let lastMono = performance.now();
    clockWatch = setInterval(() => {
      const wall = Date.now();
      const mono = performance.now();
      const jump = wall - lastWall - (mono - lastMono);
      lastWall = wall;
      lastMono = mono;
      if (Math.abs(jump) > CLOCK_JUMP_MS && awaySince === null) {
        if (pauseForClockJump(appCore.db, appCore.clock.now(), jump, () => crypto.randomUUID())) {
          companionHost.broadcast(['focus', 'inbox']);
          reminderPresenter.onInboxChanged();
        }
      }
    }, 30_000);

    // ---------- 主动陪伴：偶尔主动说一句 ----------
    // PET_PROACTIVE_FAST 只用于开发版的本机验证：5 秒检查一次、不等启动后的 20 分钟，
    // 并把“离开电脑 / 正在动键盘鼠标”当作没有（自动验证时没人在电脑前，也不发送真实输入）
    const proactiveFast = !app.isPackaged && process.env['PET_PROACTIVE_FAST'] === '1';
    // 同样只用于本机验证：按另一个时区判断夜里和安静时段（深夜里也能验证开口）
    const proactiveZone = (proactiveFast && process.env['PET_PROACTIVE_TZ']) || TIME_ZONE;
    const proactiveHost = new ProactiveHost({
      fast: proactiveFast,
      db: appCore.db,
      clock: appCore.clock,
      settings: appCore.settings,
      commands: appCore.commands,
      runner: new ProactiveRunner({
        db: appCore.db,
        clock: appCore.clock,
        queries: appCore.queries,
        newId: () => crypto.randomUUID(),
        timeZone: proactiveZone,
      }),
      bubble: bubbleHost,
      timeZone: proactiveZone,
      newId: () => crypto.randomUUID(),
      signals: () => {
        const idleMs = proactiveFast ? 10_000 : powerMonitor.getSystemIdleTime() * 1000;
        return {
          locked,
          asleep,
          focusing: isFocusRunning(appCore.db) || activePomodoro(appCore.db) !== null,
          quietMode: prefs.value.quietMode,
          petVisible: petHost.visible,
          fullscreen: fullscreenGuard.state,
          // 正在用对话或快速记录，或者这两秒还在动键盘鼠标
          typing: chatHost.inputActive() || idleMs < 2000,
          idleMs,
          bubbleVisible: bubbleHost.visibleIds.length > 0,
        };
      },
      model: () => {
        const built = models.createAdapter((url, init) => net.fetch(url, init));
        if (!built || !usageAllowed(appCore.db, appCore.clock.now(), TIME_ZONE)) return null;
        return {
          adapter: built.adapter,
          model: built.label,
          tools: built.adapter.capabilities.toolCalls && !models.isToolsRejected(built.configKey),
        };
      },
      onInboxChanged: () => {
        companionHost.broadcast(['inbox']);
        reminderPresenter.onInboxChanged();
      },
      papersCard: {
        on: () => prefs.value.deskCards.papers.enabled,
        announce: (digest) => {
          deskCards.broadcast(['papers']);
          speechHost.say(papersCardLine(digest), 'reaction', () => deskCards.expand('papers'));
        },
      },
    });
    proactive = proactiveHost;
    proactiveHost.start();

    reminderScheduler.start();
    presentNow();
    setTimeout(checkBrief, 3000);

    // ---------- 托盘 ----------
    tray = createPetTray({
      host: petHost,
      settings,
      prefs,
      startup,
      actions: menuActions,
      quit: () => confirmQuit(appCore),
    });

    // 开发和自动化验证用：启动后直接打开小窝
    if (process.env['PET_OPEN_NEST'] === '1') openNest();
  });

  /** 有未来的提醒时，退出前确认：退出后不会实时提醒 */
  function confirmQuit(appCore: AppCore): void {
    const upcoming = countUpcoming(appCore.db, appCore.clock.now());
    if (upcoming === 0) {
      app.quit();
      return;
    }
    const choice = dialog.showMessageBoxSync({
      type: 'question',
      title: '退出鲸鲸',
      message: `还有 ${upcoming} 个提醒没有到期`,
      detail: '退出后这些提醒不会实时弹出。下次启动时可以在信箱里查看错过的提醒。',
      buttons: ['仍然退出', '取消'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (choice === 0) app.quit();
  }
}

/** 安静、隐藏或全屏时的系统通知；只记录“已请求发送”，不当作用户已看见 */
function showSystemNotification(openNest: (view: 'inbox') => void): (items: BubbleItem[]) => void {
  return (items) => {
    if (!Notification.isSupported() || items.length === 0) return;
    const first = items[0];
    const notification = new Notification({
      title: items.length === 1 ? '提醒' : `${items.length} 个提醒到期`,
      body: items.length === 1 && first ? `${first.content}（${formatTime(first.dueAt)}）` : items.map((i) => i.content).join('、'),
      icon: appIconPath(),
      silent: false,
    });
    notification.on('click', () => openNest('inbox'));
    notification.show();
  };
}

/** 剪贴板里复制的文件（资源管理器“复制”）：平台给出 file:// 链接列表时取出路径；读不到时为空 */
async function clipboardFilePaths(): Promise<string[]> {
  try {
    const items = await clipboard.read();
    for (const item of items) {
      if (!item.types.includes('text/uri-list')) continue;
      const blob = (await item.getType('text/uri-list')) as Blob;
      const list = (await blob.text())
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.startsWith('file:'));
      return list.slice(0, 20).map((u) => fileURLToPath(u));
    }
    return [];
  } catch {
    return [];
  }
}
