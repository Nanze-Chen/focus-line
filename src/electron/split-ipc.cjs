"use strict";

const { trusted } = require("./george-tasks.cjs");
const AVAILABLE = "overlay:split-available";
const START = "overlay:split-preview";
const CANCEL = "overlay:split-cancel";

// No HTTP/MCP route: a remote client must never be able to launch a model.
function installSplit({ ipcMain, dialog, host, engine }) {
  let pending, checking;
  ipcMain.handle(AVAILABLE, async (event, ...args) => {
    const frame = event.senderFrame;
    if (args.length || !trusted(event, host, frame)) return false;
    // Share only an in-flight check. A login change takes effect on next open.
    checking ??= Promise.resolve().then(() => engine.available()).catch(() => false)
      .finally(() => { checking = null; });
    return await checking === true && trusted(event, host, frame);
  });
  ipcMain.handle(START, async (event, input, ...extra) => {
    const frame = event.senderFrame;
    const valid = () => trusted(event, host, frame);
    if (extra.length || !valid()) return {error:"请从桌面晾衣绳发起拆分"};
    if (pending) return {error:"已有一项拆分在进行，请稍后再试"};
    let goal;
    try { goal = engine.validateGoal(input); }
    catch { return {error:"请写一行去敏目标，去掉链接、路径、姓名和联系方式"}; }
    const controller = new AbortController();
    pending = controller;
    try {
      const {response} = await dialog.showMessageBox(host().mainWindow, {
        type:"question",title:"确认发送给 Codex",message:"把以下目标交给 Codex 拆分？",
        detail:goal+"\n\n只发送上面这段目标和固定拆分要求。请先移除私密信息。将使用已有登录和模型额度在后台处理。建议回来后由你决定是否采用。",
        buttons:["取消","发送给 Codex"],defaultId:0,cancelId:0,noLink:true,
      });
      if (response !== 1 || controller.signal.aborted || !valid()) return {cancelled:true};
      const steps = await engine.suggestSteps(goal, {signal: controller.signal});
      return valid() && !controller.signal.aborted ? {steps} : {cancelled:true};
    } catch {
      return controller.signal.aborted ? {cancelled:true} :
        {error:"未取得建议。请检查 Codex 登录和网络，或返回手动拆细。"};
    } finally { pending = null; }
  });
  ipcMain.on(CANCEL, event => {
    if (trusted(event, host, event.senderFrame)) pending?.abort();
  });
  return () => {
    pending?.abort();
    ipcMain.removeHandler(AVAILABLE);
    ipcMain.removeHandler(START);
    ipcMain.removeAllListeners(CANCEL);
  };
}
module.exports = { installSplit, AVAILABLE, START, CANCEL };
