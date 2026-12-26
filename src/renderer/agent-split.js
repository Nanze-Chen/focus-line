"use strict";
(() => {
  const bridge = window.focusLineBridge;
  const el = (tag, text) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  };
  function attach(form, note) {
    const steps = form.querySelector('[name="steps"]');
    if (!steps || form.querySelector('.split-agent')) return;
    const button = label => {
      const b=el("button",label);
      b.type="button";
      return b;
    };
    const host=el("div");
    host.className="split-agent";
    const ask=button("让 Agent 帮我拆");
    const panel=el("div");
    panel.hidden=true;
    const goal=el("textarea");
    goal.rows=2;
    goal.maxLength=120;
    goal.placeholder="只写去敏目标，如准备一次用户访谈";
    goal.setAttribute("aria-label","发送前编辑去敏目标");
    const status=el("p");
    status.setAttribute("role","status");
    const submit=button("预览并发送");
    const copy=button("复制提问");
    const back=button("返回");
    const use=button("采用建议");
    const result=el("ol");
    const actions=el("div");
    const original=el("div");
    actions.className="split-agent-actions";
    const heading=el("strong","请 Codex 拆小一步");
    for (const node of Array.from(form.children)) {
      if (!node.classList.contains("composer-head")) original.append(node);
    }
    panel.append(heading,goal,status,result,actions);
    actions.append(submit,copy,use,back);
    host.append(ask,panel);
    form.append(host,original);
    const enabled=typeof bridge?.suggestSteps==="function";
    let waiting=false, proposed=null, base="", generation=0;
    function view(open) {
      generation++;
      if (waiting) bridge?.cancelSplit?.();
      waiting=false;
      proposed=null;
      result.replaceChildren();
      ask.hidden=open;
      original.hidden=open;
      panel.hidden=!open;
      submit.hidden=!enabled;
      submit.disabled=copy.disabled=false;
      use.hidden=true;
      goal.readOnly=false;
      status.textContent=enabled?"仅发送你确认的文字，内容不含原便签。也可复制提问，回来粘贴步骤。":"复制提问，交给自己的 Agent，再返回粘贴步骤。";
      back.textContent="返回";
      if (open) { base=steps.value; goal.focus(); }
      else steps.focus();
    }
    ask.onclick=()=>view(true);
    back.onclick=()=>view(false);
    form.addEventListener("submit",e=>{
      if (!panel.hidden) {e.preventDefault();e.stopImmediatePropagation();}
    },true);
    panel.addEventListener("keydown",e=>{
      if (e.key==="Escape") {e.preventDefault(); e.stopPropagation(); view(false);}
      if (e.key==="Enter") { e.preventDefault();e.stopPropagation(); }
    });
    const watch=new MutationObserver(()=>{
      if (form.isConnected) return;
      generation++;
      if (waiting) bridge?.cancelSplit?.();
      watch.disconnect();
    });
    watch.observe(document.getElementById("slots"),{subtree:true,childList:true});
    function input() {
      const text=goal.value.trim();
      if (!text || /[\r\n]/.test(text)) { status.textContent="请先写一行去敏目标。";goal.focus();return ""; }
      return text;
    }
    copy.onclick=async()=>{
      const text=input();
      if(!text)return;
      try {
        await navigator.clipboard.writeText("把这个目标拆成二至五个可验收的小动作，每行一步，动词开头，每步不超过三十字，第一步两分钟内可开始。只给纯文本，不执行任务。目标为 "+text);
        status.textContent="已复制。把回答粘贴到手写步骤里，确认后再裁开。";
        back.textContent="返回粘贴";
      } catch { status.textContent="复制失败，可以手动复制上面的目标。";goal.select(); }
    };
    submit.onclick=async()=>{
      const text=input();
      if(!text||waiting)return;
      const request=++generation;
      waiting=goal.readOnly=submit.disabled=copy.disabled=true;
      status.textContent="等待确认或生成建议。可随时取消。";
      back.textContent="取消";
      let reply;
      try { reply=await bridge.suggestSteps(text); } catch {}
      if (!form.isConnected || request!==generation) return;
      waiting=goal.readOnly=submit.disabled=copy.disabled=false;
      back.textContent="返回";
      if (!Array.isArray(reply?.steps)||!reply.steps.length) {
        status.textContent=reply?.cancelled?"已取消。原步骤未改动。":reply?.error||"暂时无法生成，可手动拆分。";
        return;
      }
      proposed=reply.steps;
      result.replaceChildren(...proposed.map(x=>el("li",x)));
      goal.readOnly=true;
      submit.hidden=copy.hidden=true;
      use.hidden=false;
      status.textContent=base.trim()?"采用后会替换当前步骤草稿。裁开前仍可编辑。":"第一步留在绳上，其他步骤进入纸匣。";
    };
    use.onclick=()=>{
      if (!proposed || base!==steps.value) { status.textContent="草稿已变化，先返回核对。";return; }
      steps.value=proposed.join("\n");
      steps.dispatchEvent(new Event("input",{bubbles:true}));
      if (note.updatedAt) form.dataset.expectedUpdatedAt=note.updatedAt;
      view(false);
    };
  }
  window.focusLineSplit=Object.freeze({attach});
})();
