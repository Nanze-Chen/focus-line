/**
 * Focus-Line message builders.
 *
 * These helpers are intentionally pure: they never touch the store or the
 * network. Every interface (HTTP, CLI, MCP, Electron overlay) can therefore
 * speak with exactly the same warm-but-firm voice.
 */

const DEFAULT_MAX_SLOTS = 3;

function asNotes(currentNotes) {
  if (!Array.isArray(currentNotes)) return [];
  return currentNotes
    .filter((note) => note && typeof note === "object")
    .slice()
    .sort((a, b) => Number(a.slot) - Number(b.slot));
}

function cleanTask(value) {
  return typeof value === "string" ? value.trim() : "";
}

function buildResonanceUnlockText(unlockedItems) {
  if (!Array.isArray(unlockedItems) || unlockedItems.length === 0) return "";
  const first = unlockedItems[0] || {};
  const token =
    first.resonance && typeof first.resonance.token === "string"
      ? first.resonance.token.trim()
      : "";
  const title =
    typeof first.title === "string" && first.title.trim().length > 0
      ? first.title.trim()
      : "抽屉里的一件";
  return token
    ? `信物「${token}」已就绪，联动步骤「${title}」已点亮解锁。`
    : `联动步骤「${title}」已点亮解锁。`;
}

function agentNoteList(notes) {
  if (notes.length === 0) return "当前没有可列出的便签";
  return notes
    .map((note) => `${note.slot} 号位「${note.title || "未命名便签"}」`)
    .join("；");
}

function spokenNoteList(notes) {
  if (notes.length === 0) return "眼前这几件事";
  return notes
    .map((note) => `第${note.slot}件是${note.title || "一件小事"}`)
    .join("，");
}

/**
 * Build the rich 409 payload used whenever a fourth note is rejected.
 *
 * @param {{ attemptedTask?: string, currentNotes?: Array<object> }} input
 * @returns {{ headline: string, agentMessage: string, spokenText: string, uiToast: string, tone: string }}
 */
export function buildFullReminder({ attemptedTask = "", currentNotes = [] } = {}) {
  const notes = asNotes(currentNotes);
  const attempted = cleanTask(attemptedTask);
  const taskLabel = attempted ? `「${attempted}」` : "这个新任务";
  const agentList = agentNoteList(notes);
  const spokenList = spokenNoteList(notes);

  const headline = "晾衣绳已经挂满 3 张便签了，别再加新任务了。";

  const agentMessage =
    `【Focus-Line 拦截】${taskLabel}没有加入晾衣绳：3 个专注位已经全部占满。` +
    "请明确告诉用户，不要再添加更多项目、任务或待办，也不要换一种说法绕过 3 张便签的限制；" +
    "其实没有那么多非做不可的事，先集中精力完成已经挂着的这 3 件中的一件。" +
    `当前晾衣绳：${agentList}。` +
    "请用温和但坚定的语气，引导用户从这 3 件里挑一件开始做；完成或移除其中一件之后，才会有空位考虑新任务。";

  const spokenText =
    `晾衣绳上已经挂满三张便签了，${attempted ? `“${attempted}”这个新任务` : "新任务"}我们暂时不挂。` +
    "先别急着给自己加更多事情，其实没有那么多非做不可的事。" +
    `现在眼前有这三件：${spokenList}。` +
    "先挑一件开始做，做完一件或者取下一件，晾衣绳上就有空位了。";

  const uiToast = "晾衣绳已满（3/3）· 别再加新待办，先做好眼前的事";

  return {
    headline,
    agentMessage,
    spokenText,
    uiToast,
    tone: "warm-firm-focus-coach",
  };
}

/**
 * Build the confirmation messages for a newly hung note.
 *
 * @param {{ note?: object, count?: number, maxSlots?: number, remainingSlots?: number }} input
 * @returns {{ agentMessage: string, spokenText: string }}
 */
export function buildAddedMessage({
  note = {},
  count = 0,
  maxSlots = DEFAULT_MAX_SLOTS,
  remainingSlots = Math.max(0, maxSlots - count),
} = {}) {
  const title = note && note.title ? note.title : "新任务";
  const slot = note && note.slot != null ? note.slot : "?";
  const safeRemaining = Math.max(0, Number(remainingSlots) || 0);

  const agentMessage =
    `已把「${title}」挂到 ${slot} 号位。当前晾衣绳 ${count}/${maxSlots}，还剩 ${safeRemaining} 个空位。` +
    (safeRemaining === 0
      ? "现在三张便签已经挂满，请不要再添加新任务；先专注完成眼前的一件，完成或移除后再考虑下一件。"
      : "请围绕这张便签推进，不要同时开启更多任务；空位不是必须填满的。");

  const spokenText =
    safeRemaining === 0
      ? `好，已经把${title}挂到第${slot}号位了。现在三张便签都挂满了，我们先不再加新任务，专心把眼前的事做好。`
      : `好，已经把${title}挂到第${slot}号位了。现在晾衣绳上有${count}件，还剩${safeRemaining}个空位，先专心做这一件，不用急着加更多。`;

  return { agentMessage, spokenText };
}

/**
 * Build the confirmation messages for an item added to the holding-tank drawer.
 *
 * @param {{ item?: object, drawerCount?: number }} input
 * @returns {{ agentMessage: string, spokenText: string }}
 */
export function buildDrawerAddedMessage({ item = {}, drawerCount = 0 } = {}) {
  const title = item && item.title ? item.title : "这件事";
  const safeCount = Math.max(0, Number(drawerCount) || 0);

  const agentMessage =
    `已把「${title}」放进暂存抽屉，稍后再处理。抽屉里现在有 ${safeCount} 件事。` +
    "暂存不是拖延：它只是把现在不急着做的事先收好，让眼前的晾衣绳保持清爽。" +
    "请不要因此分心，也不要一次从抽屉里取出很多件；等晾衣绳空出来，再一件一件取。";

  const spokenText =
    safeCount === 1
      ? `好，先把${title}放进暂存抽屉里了。抽屉里现在只有这一件，先不用管它，专心做眼前的事就好。`
      : `好，先把${title}放进暂存抽屉里了。现在抽屉里有${safeCount}件事，都先收好，专心做眼前的事就好。`;

  return { agentMessage, spokenText };
}

/**
 * Build the confirmation messages when an item inside the drawer is directly
 * completed without hanging onto the clothesline.
 *
 * @param {{ item?: object, drawerCount?: number, exhaustedProject?: object|null, unlockedItems?: Array<object> }} input
 * @returns {{ agentMessage: string, spokenText: string }}
 */
export function buildDrawerCompletedMessage({
  item = {},
  drawerCount = 0,
  exhaustedProject = null,
  unlockedItems = [],
} = {}) {
  const title = item && item.title ? item.title : "这件事";
  const safeDrawerCount = Math.max(0, Number(drawerCount) || 0);
  const exhaustedAgent = exhaustedProject
    ? `另外，「${exhaustedProject.title}」这条长期主线现在 0 张便签在绳上、0 件事在纸匣里（空匣续弦）。` +
      "请温柔地邀请用户为它补一个新的、15-45 分钟就能推进的小步骤，让主线继续往下走。"
    : "";
  const exhaustedSpoken = exhaustedProject
    ? `还有，「${exhaustedProject.title}」这条主线也暂时走完了，下一步想先做哪件小事？`
    : "";
  const unlockText = buildResonanceUnlockText(unlockedItems);

  const agentMessage =
    `已在木匣内直接把「${title}」标记为完成并记入历史，没有占用晾衣绳空位，也没有打扰正在推进的便签。` +
    `木匣里还剩 ${safeDrawerCount} 件事。` +
    exhaustedAgent +
    unlockText;

  const spokenText =
    `好，木匣里的${title}已经顺手记为完成了，晾衣绳保持不动，木匣里还剩${safeDrawerCount}件。` +
    exhaustedSpoken +
    unlockText;

  return { agentMessage, spokenText };
}

/**
 * Build the confirmation messages when a direct drawer completion is undone.
 *
 * @param {{ item?: object, drawerCount?: number }} input
 * @returns {{ agentMessage: string, spokenText: string }}
 */
export function buildDrawerUncompletedMessage({
  item = {},
  drawerCount = 0,
} = {}) {
  const title = item && item.title ? item.title : "这件事";
  const safeDrawerCount = Math.max(0, Number(drawerCount) || 0);

  const agentMessage =
    `已撤销刚才对「${title}」的完成操作，任务已放回木匣原位，抽屉里现在有 ${safeDrawerCount} 件事。`;
  const spokenText =
    `好，已经撤销了，${title}重新放回木匣原来的位置了。`;

  return { agentMessage, spokenText };
}

/**
 * Build the messages for parking a stuck/blocked note into the drawer.
 *
 * @param {{ note?: object, drawerCount?: number, count?: number, maxSlots?: number, remainingSlots?: number }} input
 * @returns {{ agentMessage: string, spokenText: string }}
 */
export function buildParkedMessage({
  note = {},
  drawerCount = 0,
  count = 0,
  maxSlots = DEFAULT_MAX_SLOTS,
  remainingSlots = Math.max(0, maxSlots - count),
} = {}) {
  const title = note && note.title ? note.title : "这件任务";
  const slot = note && note.slot != null ? note.slot : "?";
  const safeDrawerCount = Math.max(0, Number(drawerCount) || 0);
  const safeRemaining = Math.max(0, Number(remainingSlots) || 0);

  const agentMessage =
    `第 ${slot} 号位的「${title}」暂时卡住了，已经把它从晾衣绳上取下来，放进暂存抽屉。` +
    `晾衣绳现在 ${count}/${maxSlots}，还剩 ${safeRemaining} 个空位；暂存抽屉里有 ${safeDrawerCount} 件事。` +
    "请温和地告诉用户：卡住、等待中的事不值得一直占着专注位，先收进暂存抽屉，给大脑腾出空间。" +
    "现在只需专注眼前真正能推进的事，抽屉里的事等有空位或需要时再一件一件取回来。";

  const spokenText =
    `第${slot}号位的${title}先卡住了，我们把它请下晾衣绳，放进暂存抽屉里。` +
    "这样眼前就清爽多了，卡着的事不用一直占着心思。" +
    `现在晾衣绳上还有${count}件，抽屉里有${safeDrawerCount}件，先专心做眼前能做的那一件就好。`;

  return { agentMessage, spokenText };
}

/**
 * Build the messages for a completion that immediately auto-pulled the first
 * drawer item onto the exact slot that was just freed.
 *
 * @param {{ completedNote?: object, autoPulledNote?: object, drawerCount?: number, count?: number, maxSlots?: number, remainingSlots?: number }} input
 * @returns {{ agentMessage: string, spokenText: string }}
 */
export function buildCompletedWithAutoPullMessage({
  completedNote = {},
  autoPulledNote = {},
  drawerCount = 0,
  count = 0,
  maxSlots = DEFAULT_MAX_SLOTS,
  remainingSlots = Math.max(0, maxSlots - count),
  exhaustedProject = null,
  unlockedItems = [],
} = {}) {
  const completedTitle =
    completedNote && completedNote.title ? completedNote.title : "这件任务";
  const completedSlot =
    completedNote && completedNote.slot != null ? completedNote.slot : "?";
  const pulledTitle =
    autoPulledNote && autoPulledNote.title
      ? autoPulledNote.title
      : "抽屉里最前面的一件事";
  const pulledSlot =
    autoPulledNote && autoPulledNote.slot != null
      ? autoPulledNote.slot
      : completedSlot;
  const safeDrawerCount = Math.max(0, Number(drawerCount) || 0);
  const safeRemaining = Math.max(0, Number(remainingSlots) || 0);

  const exhaustedAgent = exhaustedProject
    ? `另外，「${exhaustedProject.title}」这条长期主线刚完成了最后一张便签，纸匣里暂时没有下一步了（空匣续弦）。` +
      "请温柔地邀请用户为这条线补一个新的、15-45 分钟就能推进的小步骤，让主线继续往下走，而不是让它悄悄断掉。"
    : "";
  const exhaustedSpoken = exhaustedProject
    ? `还有，「${exhaustedProject.title}」这条主线也暂时走完了，下一步想先做哪件小事？`
    : "";
  const unlockText = buildResonanceUnlockText(unlockedItems);

  const agentMessage =
    `第 ${completedSlot} 号位的「${completedTitle}」已经完成，并从晾衣绳上取下。` +
    `暂存抽屉最前面的「${pulledTitle}」已经自动补到 ${pulledSlot} 号位，` +
    `当前 ${count}/${maxSlots}，还剩 ${safeRemaining} 个空位，抽屉里还有 ${safeDrawerCount} 件事。` +
    "请先肯定用户完成了这件事，再温和地提醒：现在只需专注补上来的这一件，不必因为抽屉里还有事情就一次全部取出；" +
    "晾衣绳保持三件以内，节奏才不会乱。" +
    exhaustedAgent +
    unlockText;

  const spokenText =
    `第${completedSlot}号位的${completedTitle}完成了，真棒。` +
    `暂存抽屉最前面的${pulledTitle}已经自动挂到第${pulledSlot}号位。` +
    "先别急着把抽屉里的事都拿出来，现在只要专心做眼前这一件就好，一件一件来。" +
    exhaustedSpoken +
    unlockText;

  return { agentMessage, spokenText };
}

/**
 * Build the confirmation messages for a completed note.
 *
 * @param {{ note?: object, count?: number, maxSlots?: number, remainingSlots?: number }} input
 * @returns {{ agentMessage: string, spokenText: string }}
 */
export function buildCompletedMessage({
  note = {},
  count = 0,
  maxSlots = DEFAULT_MAX_SLOTS,
  remainingSlots = Math.max(0, maxSlots - count),
  exhaustedProject = null,
  unlockedItems = [],
} = {}) {
  const title = note && note.title ? note.title : "这件任务";
  const slot = note && note.slot != null ? note.slot : "?";
  const safeRemaining = Math.max(0, Number(remainingSlots) || 0);

  const exhaustedAgent = exhaustedProject
    ? `另外，「${exhaustedProject.title}」这条长期主线现在 0 张便签在绳上、0 件事在纸匣里（空匣续弦）。` +
      "请温柔地邀请用户为它补一个新的、15-45 分钟就能推进的小步骤，让主线继续往下走。"
    : "";
  const exhaustedSpoken = exhaustedProject
    ? `还有，「${exhaustedProject.title}」这条主线也暂时走完了，下一步想先做哪件小事？`
    : "";
  const unlockText = buildResonanceUnlockText(unlockedItems);

  const agentMessage =
    `第 ${slot} 号位的「${title}」已经完成，并从晾衣绳上取下。当前 ${count}/${maxSlots}，还剩 ${safeRemaining} 个空位。` +
    (safeRemaining === maxSlots
      ? "晾衣绳现在空了，可以挂下一件真正重要的事，但不必为了填满而添加。"
      : "如果确实还有必须做的事，可以再挂一件；不要一次把空位全部填满。") +
    exhaustedAgent +
    unlockText;

  const spokenBase =
    safeRemaining === maxSlots
      ? `第${slot}号位的${title}完成了，真棒。晾衣绳现在空了，先歇一口气，只把下一件真正重要的事挂上去就好。`
      : `第${slot}号位的${title}完成了，真棒。现在还剩${safeRemaining}个空位，如果确实还有必须做的事，再挂一件就好，不用急着填满。`;

  const spokenText = spokenBase + exhaustedSpoken + unlockText;

  return { agentMessage, spokenText };
}

// ---------------------------------------------------------------------------
// Daily rituals (今日日课)
// ---------------------------------------------------------------------------

function dailyTitle(item) {
  return item && item.title ? item.title : "这项日课";
}

/**
 * Build the confirmation messages after adding a daily ritual template.
 *
 * @param {{ item?: object, totalCount?: number }} input
 * @returns {{ agentMessage: string, spokenText: string }}
 */
export function buildDailyAddedMessage({ item = {}, totalCount = 0 } = {}) {
  const title = dailyTitle(item);
  const safeCount = Math.max(0, Number(totalCount) || 0);

  const agentMessage =
    `已把「${title}」加入今日日课，现在一共有 ${safeCount} 项固定任务。` +
    "日课是每天都会回来的小习惯，不做完也不欠账：每天凌晨 4 点自动翻篇，昨天没做不会滚成今天的负担。" +
    "请提醒用户只把它当作今天的其中一件小事，完成一项算一项，不要为了全勤而一次塞进太多日课。";

  const spokenText =
    safeCount <= 1
      ? `好，把${title}加进今日日课了。每天凌晨四点会自动翻篇，昨天没做也不会累到今天，今天做一件算一件。`
      : `好，把${title}加进今日日课了。现在一共有${safeCount}项日课，每天凌晨四点自动翻篇，不用背昨天的债，今天做一件算一件。`;

  return { agentMessage, spokenText };
}

/**
 * Build the messages after marking a daily ritual done, skipped or undone.
 *
 * @param {{ item?: object, status?: "done"|"skip"|"undo", doneCount?: number, skippedCount?: number, totalCount?: number, pendingCount?: number, autoPulledNote?: object|null }} input
 * @returns {{ agentMessage: string, spokenText: string }}
 */
export function buildDailyCheckedMessage({
  item = {},
  status = "done",
  doneCount = 0,
  skippedCount = 0,
  totalCount = 0,
  pendingCount = 0,
  autoPulledNote = null,
} = {}) {
  const title = dailyTitle(item);
  const safeDone = Math.max(0, Number(doneCount) || 0);
  const safeSkipped = Math.max(0, Number(skippedCount) || 0);
  const safeTotal = Math.max(0, Number(totalCount) || 0);
  const safePending = Math.max(0, Number(pendingCount) || 0);
  const settled = safeDone + safeSkipped;

  let actionAgent;
  let actionSpoken;
  if (status === "skip") {
    actionAgent = `「${title}」今天标记为跳过，不算欠账，也不会打断连续记录。`;
    actionSpoken = `${title}今天就先跳过，没关系，这不算欠账，也不会把连续记录打断。`;
  } else if (status === "undo") {
    actionAgent = `「${title}」今天的状态已经撤销，重新回到待完成。`;
    actionSpoken = `${title}今天的状态已经撤销了，重新放回待完成里，想做的时候再做。`;
  } else {
    actionAgent = `「${title}」今天已经完成，真棒。`;
    actionSpoken = `${title}今天完成了，真棒。`;
  }

  const progressAgent =
    safeTotal === 0
      ? ""
      : `今天的日课进度：已完成 ${safeDone} 项，跳过 ${safeSkipped} 项，已结算 ${settled}/${safeTotal}，还剩 ${safePending} 项待完成。`;
  const progressSpoken =
    safeTotal === 0
      ? ""
      : safePending === 0
        ? `今天${safeTotal}项日课都已经有结果了，可以安心收工。`
        : `今天已经完成${safeDone}项，跳过${safeSkipped}项，还剩${safePending}项，一件一件来就好。`;

  const autoAgent = autoPulledNote
    ? `晾衣绳上空出的位置已经自动补上「${autoPulledNote.title || "抽屉里的一件"}」。`
    : "";
  const autoSpoken = autoPulledNote
    ? `晾衣绳空出来的位置，已经自动补上${autoPulledNote.title || "抽屉里的一件"}。`
    : "";

  const agentMessage =
    `${actionAgent}${progressAgent}${autoAgent}` +
    "请用温和的语气肯定用户：日课只看今天，不追昨天的债；今天没做完的，明天从零开始，不会越滚越多。";

  const spokenText =
    `${actionSpoken}${progressSpoken}${autoSpoken}` +
    (safePending === 0 ? "" : "不用急着一次做完，今天做一件算一件。");

  return { agentMessage, spokenText };
}

/**
 * Build the confirmation messages after hanging a daily ritual onto the line.
 *
 * @param {{ item?: object, note?: object, count?: number, maxSlots?: number, remainingSlots?: number }} input
 * @returns {{ agentMessage: string, spokenText: string }}
 */
export function buildDailyHungMessage({
  item = {},
  note = {},
  count = 0,
  maxSlots = DEFAULT_MAX_SLOTS,
  remainingSlots = Math.max(0, maxSlots - count),
} = {}) {
  const title = dailyTitle(item);
  const slot = note && note.slot != null ? note.slot : "?";
  const safeRemaining = Math.max(0, Number(remainingSlots) || 0);

  const agentMessage =
    `已把今日日课「${title}」挂到 ${slot} 号位，作为一张临时的专注便签。` +
    `晾衣绳当前 ${count}/${maxSlots}，还剩 ${safeRemaining} 个空位。` +
    "这张便签和日课是双向联动的：完成便签会自动把今天的日课标记为完成；在日课里勾选完成或跳过，也会把这张便签取下来。" +
    "请提醒用户现在只需专注这一件，不要因为它是日课就顺便把其他日课也一起挂上来。";

  const spokenText =
    `好，把今天的日课${title}挂到第${slot}号位了。` +
    `现在晾衣绳上有${count}件，还剩${safeRemaining}个空位。` +
    "完成这张便签，今天的日课就会自动记上一次；先专心做这一件就好。";

  return { agentMessage, spokenText };
}

/**
 * Build the natural summary shown/spoken when listing today's daily rituals.
 *
 * @param {{ dateKey?: string, items?: object[], totalCount?: number, doneCount?: number, skippedCount?: number, pendingCount?: number, allSettled?: boolean }} input
 * @returns {{ summaryText: string, spokenText: string }}
 */
export function buildDailyListSummary({
  dateKey = "",
  items = [],
  totalCount = 0,
  doneCount = 0,
  skippedCount = 0,
  pendingCount = 0,
  allSettled = false,
} = {}) {
  const label = dateKey || "今天";
  const safeTotal = Math.max(0, Number(totalCount) || 0);
  const safeDone = Math.max(0, Number(doneCount) || 0);
  const safeSkipped = Math.max(0, Number(skippedCount) || 0);
  const safePending = Math.max(0, Number(pendingCount) || 0);
  const list = Array.isArray(items) ? items : [];

  if (safeTotal === 0) {
    return {
      summaryText:
        `${label} 还没有日课。日课是每天固定回来的小习惯，可以添加一两条真正重要的，不要一次塞满。` +
        "凌晨 4 点之前都算前一天，所以现在看到的是同一个逻辑日。",
      spokenText:
        "今天还没有安排日课。日课不用多，挑一两件真正想每天坚持的小事就好，凌晨四点之前都还算前一天。",
    };
  }

  if (allSettled) {
    return {
      summaryText:
        `${label} 的 ${safeTotal} 项日课都已结算：完成 ${safeDone} 项，跳过 ${safeSkipped} 项，暂时没有待完成的了。` +
        "日课只看今天，明天会从零开始，不会把今天的成绩或欠账滚到明天。",
      spokenText:
        `今天${safeTotal}项日课都已经有结果了，完成了${safeDone}项，跳过${safeSkipped}项。` +
        "今天就算圆满了，明天会自动从零开始，不用背着今天的账。",
    };
  }

  const pendingTitles = list
    .filter((item) => item && item.todayStatus === "pending")
    .map((item) => (item.title ? `「${item.title}」` : ""))
    .filter(Boolean)
    .slice(0, 3);

  const pendingLabel =
    pendingTitles.length > 0
      ? `待完成的是${pendingTitles.join("、")}${safePending > pendingTitles.length ? " 等" : ""}。`
      : "";

  return {
    summaryText:
      `${label} 共有 ${safeTotal} 项日课：已完成 ${safeDone} 项，跳过 ${safeSkipped} 项，还剩 ${safePending} 项待完成。` +
      pendingLabel +
      "日课不追昨天的债，今天没做完的，明天会重新从零开始，不会越滚越多。",
    spokenText:
      `今天有${safeTotal}项日课，已经完成${safeDone}项，跳过${safeSkipped}项，还剩${safePending}项。` +
      (pendingTitles.length > 0
        ? `接下来可以做${pendingTitles.map((title) => title.replace(/[「」]/g, "")).join("、")}。`
        : "") +
      "不用着急，今天做一件算一件，明天自动从零开始。",
  };
}

// ---------------------------------------------------------------------------
// Project dividers + tear & slice (主线隔板 / 裁纸拆细)
// ---------------------------------------------------------------------------

/**
 * Build the messages after tearing a coarse sticky note into a project divider
 * plus 1..12 fine-grained micro-steps.
 *
 * @param {{ originalTitle?: string, project?: object, activeNote?: object, queuedCount?: number }} input
 * @returns {{ agentMessage: string, spokenText: string }}
 */
export function buildNoteSlicedMessage({
  originalTitle = "",
  project = {},
  activeNote = {},
  queuedCount = 0,
} = {}) {
  const projectTitle =
    project && project.title ? project.title : originalTitle || "这条主线";
  const stepTitle =
    activeNote && activeNote.title ? activeNote.title : "第一步";
  const slot = activeNote && activeNote.slot != null ? activeNote.slot : "?";
  const safeCount = Math.max(0, Number(queuedCount) || 0);
  const original = cleanTask(originalTitle) || projectTitle;

  const agentMessage =
    `已经把粗便签「${original}」裁成细步骤，归到长期主线隔板「${projectTitle}」下面。` +
    `现在 ${slot} 号位挂着第一步「${stepTitle}」，还有 ${safeCount} 个微步骤收在项目纸匣里。` +
    "请提醒用户先只做眼前这一步（15-45 分钟就能推进的那种），做完再看下一条；不要一次把所有细步骤都翻出来。";

  const spokenText =
    `好，把「${original}」拆细了，归到「${projectTitle}」这条主线里。` +
    `${slot}号位现在是第一步${stepTitle}，剩下${safeCount}个小步骤先收在纸匣里，先专心做眼前这一步就好。`;

  return { agentMessage, spokenText };
}

/**
 * Build the messages after slicing a project into micro-steps (Agent 陪拆).
 *
 * @param {{ project?: object, hungNote?: object|null, queuedCount?: number, clotheslineFull?: boolean }} input
 * @returns {{ agentMessage: string, spokenText: string }}
 */
export function buildProjectSlicedMessage({
  project = {},
  hungNote = null,
  queuedCount = 0,
  clotheslineFull = false,
} = {}) {
  const projectTitle = project && project.title ? project.title : "这条主线";
  const safeCount = Math.max(0, Number(queuedCount) || 0);

  let placementAgent;
  let placementSpoken;

  if (hungNote && hungNote.slot != null) {
    placementAgent =
      `第一步「${hungNote.title}」已经挂到 ${hungNote.slot} 号位，其余 ${safeCount} 个微步骤收进「${projectTitle}」的项目纸匣。`;
    placementSpoken =
      `第一步${hungNote.title}已经挂到第${hungNote.slot}号位，剩下${safeCount}个小步骤收在「${projectTitle}」的纸匣里。`;
  } else if (clotheslineFull) {
    placementAgent =
      `晾衣绳已经挂满 3 张，这次没有硬塞；${safeCount} 个微步骤都安全收进「${projectTitle}」的项目纸匣，等有空位再一条条取。`;
    placementSpoken =
      `晾衣绳已经满了，这次没有硬塞，${safeCount}个小步骤都收在「${projectTitle}」的纸匣里，等有空位再取。`;
  } else {
    placementAgent =
      `这次没有挂到晾衣绳，${safeCount} 个微步骤都收进「${projectTitle}」的项目纸匣。`;
    placementSpoken =
      `这次没有挂到晾衣绳，${safeCount}个小步骤都收在「${projectTitle}」的纸匣里。`;
  }

  const agentMessage =
    `长期主线隔板「${projectTitle}」已经建好/复用，并拆出了 ${safeCount + (hungNote ? 1 : 0)} 个可执行的微步骤。` +
    placementAgent +
    "请提醒用户：一次只从这条主线里取一步来做（15-45 分钟就能推进的那种），做完再回来取下一步；不要同时展开整条主线。";

  const spokenText =
    `「${projectTitle}」这条主线已经收好了。` +
    placementSpoken +
    "先专心做眼前这一小步，做完再取下一步就好。";

  return { agentMessage, spokenText };
}

// ---------------------------------------------------------------------------
// Portfolio WIP bays (主线木匣的 4 个格位)
// ---------------------------------------------------------------------------

function projectTitleList(projects) {
  if (!Array.isArray(projects)) return [];
  return projects
    .filter((project) => project && typeof project === "object")
    .map((project) =>
      typeof project.title === "string" ? project.title.trim() : "",
    )
    .filter(Boolean);
}

/**
 * Build the rich 409 payload used whenever a fifth concurrent active project
 * is rejected. Pure: it only reads the supplied active projects.
 *
 * @param {{ attemptedProjectTitle?: string, activeProjects?: Array<object>, maxProjectBays?: number }} input
 * @returns {{ headline: string, agentMessage: string, spokenText: string, uiToast: string, tone: string }}
 */
export function buildProjectBaysFullReminder({
  attemptedProjectTitle = "",
  activeProjects = [],
  maxProjectBays = 4,
} = {}) {
  const numericMax = Number(maxProjectBays);
  const safeMax =
    Number.isFinite(numericMax) && numericMax > 0 ? Math.floor(numericMax) : 4;
  const titles = projectTitleList(activeProjects);
  const attempted = cleanTask(attemptedProjectTitle);
  const attemptedLabel = attempted ? `「${attempted}」` : "这条新的并行主线";
  const agentList =
    titles.length > 0
      ? titles.map((title) => `「${title}」`).join("、")
      : "当前 4 条活跃主线";
  const spokenList = titles.length > 0 ? titles.join("、") : "手头这四条主线";
  const occupiedCount = titles.length > 0 ? titles.length : safeMax;

  const headline = `主线木匣的 ${safeMax} 个格位已经占满了，先别再开新的并行主线了。`;

  const agentMessage =
    `【Focus-Line 主线木匣】${attemptedLabel}没有开成：${occupiedCount}/${safeMax} 个主线木格已经全部占满。` +
    `当前活跃主线是：${agentList}。` +
    "请明确提醒用户：不要再同时开辟第 5 条并行主线，也不要把同一件事换个名字塞进来；" +
    "先推进其中一条，或者对已经告一段落的那条执行「结项归档」，腾出一个主线木格之后，再考虑新的主线。" +
    "如果只是一件临时的小差事，可以把它当作不带项目的「散笺」放进晾衣绳或暂存抽屉，不要为它单开一条主线。";

  const spokenText =
    `主线木匣的${safeMax}个格子已经占满了，${
      attempted ? `“${attempted}”这条新主线` : "新的并行主线"
    }我们先不开。` +
    `现在手上有这几条主线：${spokenList}。` +
    "真的不用同时铺开五个战场，先挑一条往前推，或者把已经告一段落的那条结项归档；" +
    "等空出一个格子，再考虑新的主线。如果只是临时的一件小差事，就当成散笺收着，不用给它单开一条主线。";

  const uiToast =
    "4 个主线木格已满 · 先推进或结项一条主线，别再开第 5 个战场";

  return {
    headline,
    agentMessage,
    spokenText,
    uiToast,
    tone: "warm-firm-focus-coach",
  };
}
