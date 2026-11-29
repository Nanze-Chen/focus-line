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
