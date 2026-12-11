// 本地模拟模型服务（OpenAI 兼容 /v1/chat/completions + SSE），用于不花钱地自测对话和一句话操作。
// 它不是真的模型：只按几条固定的中文规则决定要不要调用工具，用来检验本地链路和界面，
// 不能代替真实服务的评估（tests/eval/live.test.ts）。
//
//   node scripts/mock-model-server.mjs            # 默认端口 18081
//   PORT=18081 MOCK_DELAY_MS=30 node scripts/mock-model-server.mjs
//   MOCK_REJECT_TOOLS=1 node scripts/mock-model-server.mjs   # 模拟不支持工具调用的服务（带 tools 时返回 400）
//
// 在小窝“设置”里选“自定义”，地址填 http://127.0.0.1:18081/v1，模型名随意（例如 mock），密钥留空。

import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 18081);
const DELAY_MS = Number(process.env.MOCK_DELAY_MS ?? 30);
const REJECT_TOOLS = process.env.MOCK_REJECT_TOOLS === '1';
/** 模拟不返回用量的服务（应用会按字数估算） */
const MOCK_NO_USAGE = process.env.MOCK_NO_USAGE === '1';

const DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

/** “十二”“二十”“3” → 数字 */
function num(text) {
  if (/^\d+$/.test(text)) return Number(text);
  if (text === '十') return 10;
  const ten = text.indexOf('十');
  if (ten < 0) return DIGITS[text] ?? null;
  const tens = ten === 0 ? 1 : DIGITS[text[0]];
  const ones = text.length > ten + 1 ? DIGITS[text[ten + 1]] : 0;
  return tens * 10 + ones;
}

const N = '(\\d+|[零一二两三四五六七八九十]+)';

/** 粗略提取时间语义：只为模拟，不追求完整 */
function parseWhen(text) {
  const when = {};
  if (/今天|今晚/.test(text)) when.relativeDays = 0;
  if (/明天|明早|明晚/.test(text)) when.relativeDays = 1;
  if (/后天/.test(text)) when.relativeDays = 2;
  const week = new RegExp(`(下)?(周|星期|礼拜)([一二三四五六日天])`).exec(text);
  if (week && !/每/.test(text)) {
    when.weekday = '一二三四五六'.indexOf(week[3]) + 1 || 7;
    if (week[1]) when.weekOffset = 1;
  }
  if (/凌晨/.test(text)) when.period = 'early_morning';
  else if (/早上|上午|明早|早晨/.test(text)) when.period = 'morning';
  else if (/中午/.test(text)) when.period = 'noon';
  else if (/下午/.test(text)) when.period = 'afternoon';
  else if (/晚上|今晚|明晚|傍晚/.test(text)) when.period = 'evening';
  else if (/半夜|深夜/.test(text)) when.period = 'night';
  const later = new RegExp(`${N}\\s*(分钟|个?小时)后`).exec(text);
  if (later) when.inMinutes = num(later[1]) * (later[2] === '分钟' ? 1 : 60);
  const clock = new RegExp(`${N}\\s*[点:：]\\s*(半|${N}分?)?`).exec(text);
  if (clock && !later) {
    when.hour = num(clock[1]);
    if (clock[2] === '半') when.minute = 30;
    else if (clock[3]) when.minute = num(clock[3]);
  }
  if (/每天|每日|天天|每晚/.test(text)) when.recurrence = 'daily';
  return when;
}

function reminderContent(text) {
  const after = /提醒我(.*)$/.exec(text)?.[1] ?? '';
  return after.replace(/[。！!～~，,]+$/, '').trim();
}

/** 用户原话里用引号标出的关键词，例如 把“周末计划”那条笔记删了 */
function quoted(text) {
  return /[“「"](.+?)[”」"]/.exec(text)?.[1] ?? null;
}

function rangeOf(text) {
  if (/今天|今晚/.test(text)) return 'today';
  if (/明天|明早|明晚/.test(text)) return 'tomorrow';
  if (/这周|本周/.test(text)) return 'this_week';
  return 'upcoming';
}

/** 先查再改：第一步只查询，拿到 id 后再操作（只认几种固定说法） */
function lookupFirst(userText) {
  const keyword = quoted(userText);
  if (/提醒/.test(userText) && /推迟|提前|改到|挪到|取消|有什么|有哪些|几个/.test(userText) && !/提醒我/.test(userText)) {
    return [{ name: 'lookup_reminders', args: { range: rangeOf(userText), keyword } }];
  }
  if (/笔记|随手记/.test(userText) && /删|有什么|有哪些|找/.test(userText)) return [{ name: 'lookup_notes', args: { keyword } }];
  if (/待办/.test(userText) && /完成|做完|删|有什么|有哪些/.test(userText)) {
    return [{ name: 'lookup_tasks', args: { keyword, status: /删/.test(userText) ? 'any' : 'open' } }];
  }
  if (/收藏/.test(userText) && /删|有什么|有哪些/.test(userText)) return [{ name: 'lookup_favorites', args: { keyword } }];
  // 倒数日：“离考试还有几天”“我有哪些倒数日”
  const until = /离(.+?)还有几天/.exec(userText);
  if (until || (/倒数日/.test(userText) && /有什么|有哪些/.test(userText))) {
    return [{ name: 'lookup_countdowns', args: { keyword: keyword ?? until?.[1] ?? null } }];
  }
  return null;
}

/** 看到查询结果之后：用查到的第一个 id 操作；只是问问的就不再调用工具 */
function afterLookup(userText, projected) {
  const id = /"id":"([^"]+)"/.exec(projected)?.[1];
  if (!id) return null;
  if (/lookup_reminders/.test(projected)) {
    if (/取消/.test(userText)) return [{ name: 'reminders_cancel', args: { id } }];
    const shift = new RegExp(`(推迟|提前)${N}?\\s*(分钟|个?小时)`).exec(userText);
    if (shift) {
      const amount = (shift[2] ? num(shift[2]) : 1) * (shift[3] === '分钟' ? 1 : 60);
      return [{ name: 'reminders_reschedule', args: { id, shiftMinutes: shift[1] === '提前' ? -amount : amount } }];
    }
    if (/改到|挪到/.test(userText)) return [{ name: 'reminders_reschedule', args: { id, when: parseWhen(userText.split(/改到|挪到/)[1] ?? '') } }];
  }
  if (/lookup_notes/.test(projected) && /删/.test(userText)) return [{ name: 'notes_delete', args: { id } }];
  if (/lookup_tasks/.test(projected)) {
    if (/删/.test(userText)) return [{ name: 'tasks_delete', args: { id } }];
    if (/完成|做完/.test(userText)) return [{ name: 'tasks_setStatus', args: { id, status: 'done' } }];
  }
  if (/lookup_favorites/.test(projected) && /删/.test(userText)) return [{ name: 'favorite_delete', args: { id } }];
  return null;
}

/** 决定阶段：根据最后一条用户消息和本轮已经做过的步骤决定调用哪些工具；不调用时返回 null */
/** 系统提示里列出的第一个事项 id */
function topicIdOf(system) {
  return /id=([\w-]+)，“/.exec(system)?.[1] ?? null;
}

/** “12 月 15 日”：今年的，已经过了就是明年的 */
function datedThisYear(month, day) {
  const now = new Date();
  let year = now.getFullYear();
  if (new Date(year, month - 1, day + 1) < now) year++;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** 主动陪伴：选第一个依据，说一句只提到标题的话 */
function companion(system) {
  const data = /<data>(\[[\s\S]*?\])<\/data>/.exec(system)?.[1];
  let first = null;
  try {
    first = JSON.parse(data ?? '[]')[0] ?? null;
  } catch {
    first = null;
  }
  if (!first) return [{ name: 'companion_stay_quiet', args: { reason: '没有依据' } }];
  const title = String(first.title).slice(0, 12);
  const what = String(first.what ?? '');
  const text = /前一天/.test(what)
    ? `（模拟）明天就是“${title}”啦，早点休息～`
    : /就是今天/.test(what)
      ? `（模拟）今天就是“${title}”，加油～`
      : /刚过去|正在进行|允许你问/.test(what)
        ? `（模拟）“${title}”怎么样啦？`
        : /完成了/.test(what)
          ? `（模拟）“${title}”完成啦，恭喜～`
          : `（模拟）想起你存的“${title}”了～`;
  return [{ name: 'companion_share', args: { candidate: first.id, text } }];
}

function decide(userText, system, messages) {
  if (system.startsWith('【主动陪伴】')) return companion(system);
  const projected = messages
    .filter((m) => m.role === 'system' && String(m.content).startsWith('【系统】第 '))
    .map((m) => m.content)
    .join('\n');
  if (projected) return afterLookup(userText, projected);
  const lookup = lookupFirst(userText);
  if (lookup) return lookup;
  const draftId = /draftId=([\w-]+)/.exec(system)?.[1];
  if (draftId && /只设|就设|设一次|下一次|今晚的|好的?，?那就/.test(userText)) {
    return [{ name: 'reminders_create', args: { draftId, onceOnly: true } }];
  }
  if (draftId && !/提醒/.test(userText) && new RegExp(`${N}\\s*[点:：]|分钟后|小时后`).test(userText)) {
    return [{ name: 'reminders_create', args: { draftId, when: parseWhen(userText) } }];
  }
  if (/别再?叫我|不要叫我|不用叫我/.test(userText)) return [{ name: 'preferences_setNickname', args: { nickname: null } }];
  const nick = /(?:以后|就)?叫我(.{1,10}?)(?:吧|就好|就行)?[。！!～]*$/.exec(userText);
  if (nick && !/提醒/.test(userText)) return [{ name: 'preferences_setNickname', args: { nickname: nick[1] } }];
  // 事项、进展、完成、跟进、记忆、忘记、说话方式（只认几种固定说法）
  const topicId = /id=([\w-]+)，“/.exec(system)?.[1];
  const memoryId = /与这句话相关的[\s\S]*?- id=([\w-]+)，/.exec(system)?.[1];
  // 主动陪伴：频率、安静时段、事项的“可以问问”
  if (/别主动找我|不要主动/.test(userText)) return [{ name: 'proactive_setLevel', args: { level: 'off' } }];
  if (/少找我|少主动/.test(userText)) return [{ name: 'proactive_setLevel', args: { level: 'less' } }];
  if (/别打扰|不要打扰/.test(userText)) {
    const weekdays = /工作日/.test(userText);
    const range = /下午/.test(userText) ? ['14:00', '18:00'] : /午休|中午/.test(userText) ? ['12:00', '13:30'] : ['09:00', '12:00'];
    return [{ name: 'proactive_addQuietHours', args: { days: weekdays ? [1, 2, 3, 4, 5] : [1, 2, 3, 4, 5, 6, 7], start: range[0], end: range[1] } }];
  }
  if (/问问我/.test(userText) && topicIdOf(system)) return [{ name: 'topics_setCheckin', args: { id: topicIdOf(system), allowed: true } }];
  if (/说话简短/.test(userText)) return [{ name: 'preferences_setStyle', args: { style: 'brief' } }];
  if (/忘掉|忘了吧|别再提/.test(userText)) {
    if (memoryId && !/事项|那件事|面试/.test(userText)) return [{ name: 'memories_forget', args: { id: memoryId } }];
    if (topicId) return [{ name: 'topics_forget', args: { id: topicId } }];
  }
  const topic = /^记住我(?:在|正在)(.+?)[。！!～]*$/.exec(userText);
  if (topic) return [{ name: 'topics_create', args: { title: topic[1] } }];
  const memo = /^记住我(.+?)[。！!～]*$/.exec(userText);
  if (memo) {
    const validFor = /这周/.test(memo[1]) ? { until: 'this_week' } : /今天/.test(memo[1]) ? { until: 'today' } : null;
    const md = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/.exec(memo[1]);
    const when = md
      ? { date: datedThisYear(Number(md[1]), Number(md[2])) }
      : /明天/.test(memo[1])
        ? { relativeDays: 1 }
        : /后天/.test(memo[1])
          ? { relativeDays: 2 }
          : null;
    return [{ name: 'memories_create', args: { content: memo[1], ...(validFor ? { validFor } : {}), ...(when ? { when } : {}) } }];
  }
  const prog = /^(.+?)，?帮?我?记一下进展/.exec(userText);
  if (prog && topicId) return [{ name: 'topics_recordProgress', args: { id: topicId, note: prog[1] } }];
  if (/完成了|结束了/.test(userText) && topicId) return [{ name: 'topics_setStatus', args: { id: topicId, status: 'done' } }];
  // 接着她主动问的那一句回答：原话记成那件事的进展
  const checkin = /你刚主动问过用户：[\s\S]*?关于事项 id=([\w-]+)“/.exec(system)?.[1];
  if (checkin && !/问问我|提醒/.test(userText)) return [{ name: 'topics_recordProgress', args: { id: checkin, note: userText.slice(0, 200) } }];
  const ask = /问问我(.+?)[。！!～]*$/.exec(userText);
  if (ask) {
    return [
      {
        name: 'followUps_create',
        args: { purpose: ask[1], topicId: topicId ?? null, when: parseWhen(userText), reviewAfterDone: /复盘/.test(userText) },
      },
    ];
  }
  // 倒数日：只认“倒数到 M 月 D 日 X”“倒计时到 M 月 D 日 X”
  const countdown = /(?:倒数|倒计时)到\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]\s*的?(.+?)[。！!～]*$/.exec(userText);
  if (countdown) {
    const [, month, day, title] = countdown;
    const now = new Date();
    let year = now.getFullYear();
    if (Number(month) * 100 + Number(day) < (now.getMonth() + 1) * 100 + now.getDate()) year += 1;
    const date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    return [{ name: 'countdowns_create', args: { title, when: { date } } }];
  }
  const note = /^(?:帮我)?(?:记一下|记下|记住)(?:这段话|这句话)?[：:，,\s]*(.+)$/.exec(userText);
  if (note) return [{ name: 'notes_create', args: { body: note[1] } }];
  if (/提醒我/.test(userText) && !/不用|别|算了/.test(userText)) {
    return [{ name: 'reminders_create', args: { content: reminderContent(userText), when: parseWhen(userText) } }];
  }
  return null;
}

/** 表达阶段：根据本地执行结果说一句话 */
function express(messages, userText) {
  const results = [...messages].reverse().find((m) => m.role === 'system' && m.content.startsWith('【系统】本轮的本地执行结果'));
  if (results) {
    const ask = /需要用户补充：(.+)/.exec(results.content)?.[1];
    if (ask) return ask;
    if (/等用户在卡片上确认/.test(results.content)) return '确定的话，点一下卡片上的按钮我就去办～';
    if (/先做到这里/.test(results.content)) return '要做的步骤太多，我先做到这里啦。';
    if (/已完成/.test(results.content)) return '好嘞，办好啦，看看下面的卡片～';
    return '这件事我现在还做不到，可以去小窝里操作哦。';
  }
  if (messages.some((m) => m.role === 'system' && String(m.content).startsWith('【系统】上面是本轮查询到的本地结果'))) {
    return '查到的都在下面的卡片里啦～';
  }
  // 查询之后直接回答（不再单独表达）：只复述本地结果里的条数
  const step = [...messages].reverse().find((m) => m.role === 'system' && String(m.content).startsWith('【系统】第 '));
  if (step) {
    const found = /查询 \w+：(找到 \d+ 条|没有找到)/.exec(step.content)?.[1] ?? '没有找到';
    return found === '没有找到' ? '我查了一下，没有找到呢。' : `我查了一下，${found}，详细的在下面的卡片里～`;
  }
  // 读书卡片：按给出的片段编号写要点，证明只引用了真实片段；论文按四类写
  const doc = /<document>([\s\S]*?)<\/document>/.exec(userText)?.[1];
  if (doc && /"oneLine"/.test(userText)) {
    const ids = [...doc.matchAll(/\[c(\d+)\]/g)].map((m) => Number(m[1]));
    const pick = (i) => [ids[Math.min(i, ids.length - 1)] ?? 1];
    const paper = /研究问题/.test(userText);
    const title = /资料标题：(.+)/.exec(userText)?.[1]?.trim() ?? '这份资料';
    const points = paper
      ? [
          { label: '研究问题', text: `《${title}》想解决的问题（模拟）`, cite: pick(0) },
          { label: '方法', text: '用了什么方法（模拟）', cite: pick(Math.floor(ids.length / 3)) },
          { label: '主要发现', text: '得到了什么结论（模拟）', cite: pick(Math.floor((ids.length * 2) / 3)) },
        ]
      : [
          { label: null, text: '第一个要点（模拟）', cite: pick(0) },
          { label: null, text: '第二个要点（模拟）', cite: pick(1) },
          { label: null, text: '第三个要点（模拟）', cite: pick(2) },
        ];
    return JSON.stringify({ oneLine: `（模拟）《${title}》讲了什么`, points, keywords: ['模拟', '测试'] });
  }
  // 细读的分段要点
  if (doc && /"notes"/.test(userText)) {
    const ids = [...doc.matchAll(/\[c(\d+)\]/g)].map((m) => Number(m[1]));
    return JSON.stringify({ notes: ids.slice(0, 3).map((c) => ({ text: `这一部分的要点（模拟，c${c}）`, cite: [c] })) });
  }
  // 问问这篇：只说资料里有的
  const asking = messages[0]?.content?.includes('用户正在问一份资料');
  if (asking) {
    const where = /\[(第 \d+ (?:页|段))\]/.exec(messages[0].content)?.[1] ?? '';
    return `（模拟）根据这份资料：${userText.slice(0, 20)}……${where ? `（${where}）` : ''}`;
  }
  // 每周回顾的宠物总结：只复述第一行，证明只用了卡片上的数据
  if (userText.startsWith('下面是用户这一周在本地记录的回顾')) {
    const first = /\n- (.+)/.exec(userText)?.[1] ?? '这一周';
    return `（模拟总结）这周${first.replace(/^完成了/, '完成了')}，辛苦啦。`;
  }
  const system = messages[0]?.content ?? '';
  const nickname = /称呼对方为“(.+?)”/.exec(system)?.[1];
  // 回答“还记得吗”：只复述系统提示里列出的事项和记忆
  if (/记得|过敏|有什么事/.test(userText)) {
    const topic = /id=[\w-]+，“(.+?)”，(.+)/.exec(system);
    const memo = /与这句话相关的[\s\S]*?- id=[\w-]+，(.+)/.exec(system);
    const parts = [topic ? `记得“${topic[1]}”，${topic[2]}` : '', memo ? `记得你说过：${memo[1]}` : ''].filter(Boolean);
    return `${nickname ? `${nickname}，` : ''}${parts.length ? parts.join('；') : '这个我不记得了'}`;
  }
  return `${nickname ? `${nickname}，` : ''}（模拟回复）我听到你说：“${userText.slice(0, 30)}”`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = createServer((req, res) => {
  if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
    res.writeHead(404).end();
    return;
  }
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', async () => {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      res.writeHead(400).end('{"error":{"message":"bad json"}}');
      return;
    }
    const messages = body.messages ?? [];
    const userText = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const system = messages[0]?.content ?? '';
    const isRepair = messages.some((m) => m.role === 'system' && m.content.startsWith('【系统】你刚才的工具调用'));
    if (body.tools && REJECT_TOOLS) {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":{"message":"this model does not support tools"}}');
      return;
    }
    console.log(`[mock] ${body.tools ? '决定' : '表达'}：${userText.slice(0, 40)}`);
    // 回流检查用：记录每次请求的全部消息（不含工具定义）
    if (process.env.MOCK_LOG) appendFileSync(process.env.MOCK_LOG, `${JSON.stringify(messages)}\n`);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`);
    const calls = body.tools && !isRepair ? decide(userText, system, messages) : null;
    if (calls) {
      // 先说一句“已经设置好了”再调用工具：两段式下不显示；单次流式下会被收起
      for (const ch of '好的，已经设置好了') {
        send({ content: ch });
        await sleep(DELAY_MS);
      }
      calls.forEach((call, index) => {
        const args = JSON.stringify(call.args);
        send({ tool_calls: [{ index, id: `call_${index}`, type: 'function', function: { name: call.name, arguments: args.slice(0, 10) } }] });
        send({ tool_calls: [{ index, function: { arguments: args.slice(10) } }] });
      });
      send({}, 'tool_calls');
    } else {
      const text = body.tools && isRepair ? '' : express(messages, userText);
      // 结构化输出（读书卡片）按 40 字一段发，聊天回复逐字发
      const step = text.startsWith('{') ? 40 : 1;
      for (let i = 0; i < text.length; i += step) {
        if (res.destroyed) return;
        send({ content: text.slice(i, i + step) });
        await sleep(DELAY_MS);
      }
      send({}, 'stop');
    }
    // 像真实服务一样在最后返回用量（请求里带了 stream_options.include_usage 时）
    if (body.stream_options?.include_usage && !MOCK_NO_USAGE) {
      const promptChars = messages.reduce((n, m) => n + String(m.content ?? '').length, 0);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: Math.ceil(promptChars / 1.5), completion_tokens: 12 } })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
});

server.listen(PORT, '127.0.0.1', () => console.log(`[mock] 模拟模型服务：http://127.0.0.1:${PORT}/v1${REJECT_TOOLS ? '（不支持工具）' : ''}`));
