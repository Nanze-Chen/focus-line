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

  const agentMessage =
    `第 ${completedSlot} 号位的「${completedTitle}」已经完成，并从晾衣绳上取下。` +
    `暂存抽屉最前面的「${pulledTitle}」已经自动补到 ${pulledSlot} 号位，` +
    `当前 ${count}/${maxSlots}，还剩 ${safeRemaining} 个空位，抽屉里还有 ${safeDrawerCount} 件事。` +
    "请先肯定用户完成了这件事，再温和地提醒：现在只需专注补上来的这一件，不必因为抽屉里还有事情就一次全部取出；" +
    "晾衣绳保持三件以内，节奏才不会乱。";

  const spokenText =
    `第${completedSlot}号位的${completedTitle}完成了，真棒。` +
    `暂存抽屉最前面的${pulledTitle}已经自动挂到第${pulledSlot}号位。` +
    "先别急着把抽屉里的事都拿出来，现在只要专心做眼前这一件就好，一件一件来。";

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
} = {}) {
  const title = note && note.title ? note.title : "这件任务";
  const slot = note && note.slot != null ? note.slot : "?";
  const safeRemaining = Math.max(0, Number(remainingSlots) || 0);

  const agentMessage =
    `第 ${slot} 号位的「${title}」已经完成，并从晾衣绳上取下。当前 ${count}/${maxSlots}，还剩 ${safeRemaining} 个空位。` +
    (safeRemaining === maxSlots
      ? "晾衣绳现在空了，可以挂下一件真正重要的事，但不必为了填满而添加。"
      : "如果确实还有必须做的事，可以再挂一件；不要一次把空位全部填满。");

  const spokenText =
    safeRemaining === maxSlots
      ? `第${slot}号位的${title}完成了，真棒。晾衣绳现在空了，先歇一口气，只把下一件真正重要的事挂上去就好。`
      : `第${slot}号位的${title}完成了，真棒。现在还剩${safeRemaining}个空位，如果确实还有必须做的事，再挂一件就好，不用急着填满。`;

  return { agentMessage, spokenText };
}
