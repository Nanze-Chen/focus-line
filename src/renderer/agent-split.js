"use strict";
(() => {
  const bridge = window.focusLineBridge;
  if (typeof bridge?.splitAvailable !== "function" || typeof bridge?.suggestSteps !== "function") return;

  // Jobs belong to a task, never to a slot. Nothing here is written to a note,
  // local storage, the exchange or session history.
  const jobs = new Map();
  const key = note => note.taskId || note.id;
  const el = (tag, text) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  };
  const button = (name, label) => {
    const b = el("button", label);
    b.type = "button";
    b.dataset.split = name;
    return b;
  };
  const labels = {pending:"拆分中", ready:"查看建议", error:"拆分未完成"};
  function badge(element, job) {
    const tags = element.querySelector(".note-tags");
    if (!tags) return;
    let mark = tags.querySelector(".split-badge");
    if (!job) { mark?.remove(); return; }
    if (!mark) {
      mark = button("resume", "");
      mark.dataset.action = "slice";
      mark.className = "split-badge";
      tags.prepend(mark);
    }
    mark.textContent = labels[job.state];
    mark.dataset.state = job.state;
    mark.title = job.state === "pending" ? "正在后台拆分，点此查看或取消" : "打开拆细，查看本次结果";
  }
  function decorate(element, note) {
    const job = jobs.get(key(note));
    if (job) job.noteId = note.id;
    badge(element, job);
  }
  function refresh(job) {
    for (const element of document.querySelectorAll(".note[data-note-id]")) {
      if (element.dataset.noteId === job.noteId) badge(element, jobs.get(job.key));
    }
    job.render?.();
  }
  function forget(job) {
    if (jobs.get(job.key) !== job) return;
    jobs.delete(job.key);
    clearTimeout(job.expiry);
    refresh(job);
  }
  function reconcile(notes) {
    for (const note of notes) {
      const job = jobs.get(key(note));
      if (!job) continue;
      if (note.title !== job.title || note.detail !== job.detail || note.projectId !== job.projectId) {
        job.stale = true;
        job.render?.();
      }
    }
  }
  async function request(job) {
    let reply;
    try { reply = await bridge.suggestSteps(job.goal); } catch {}
    if (jobs.get(job.key) !== job) return;
    if (reply?.cancelled) { forget(job); return; }
    if (Array.isArray(reply?.steps) && reply.steps.length) {
      job.state = "ready";
      job.steps = reply.steps;
    } else {
      job.state = "error";
      job.message = reply?.error || "没有收到建议，请稍后重试。";
    }
    // A parked task can return under a new note ID. Bound the lifetime of
    // orphaned drafts without retaining references to detached forms.
    job.expiry = setTimeout(() => forget(job), 30 * 60 * 1000);
    refresh(job);
  }

  async function attach(form, note, closeComposer) {
    const steps = form.querySelector('[name="steps"]');
    const project = form.querySelector('[name="projectTitle"]');
    const id = key(note);
    if (!steps || !project || form.querySelector(".split-agent")) return;
    if (!jobs.has(id)) {
      try { if (await bridge.splitAvailable() !== true) return; } catch { return; }
    }
    // A newly-built form is mounted by syncSlot before this microtask.
    await Promise.resolve();
    if (!form.isConnected || form.querySelector(".split-agent")) return;
    const host = el("div");
    host.className = "split-agent";
    const ask = button("ask", "让 Agent 帮我拆");
    const panel = el("div");
    const goal = el("textarea");
    goal.rows = 2;
    goal.maxLength = 120;
    goal.placeholder = "只写去敏目标，如准备一次访谈";
    goal.setAttribute("aria-label", "发送前编辑去敏目标");
    const status = el("p");
    status.setAttribute("role","status");
    const result = el("ol");
    const actions = el("div");
    actions.className = "split-agent-actions";
    const send = button("send","预览并发送");
    const hide = button("hide","先收起");
    const use = button("use","采用建议");
    const back = button("back","返回");
    const heading = el("strong","请 Codex 拆小一步");
    const manual = [...form.children].filter(n => !n.classList.contains("composer-head"));
    actions.append(send, use, hide, back);
    panel.append(heading, goal, status, result, actions);
    host.append(ask, panel);
    // Do not reparent the manual fields or steal focus after async discovery.
    form.insertBefore(host, manual[0]);
    function view(open) {
      ask.hidden = open;
      panel.hidden = !open;
      for (const node of manual) node.classList.toggle("split-hidden", open);
    }
    function render() {
      if (!form.isConnected) return;
      const job = jobs.get(id);
      if (!job) {
        view(false);
        goal.value = "";
        result.replaceChildren();
        return;
      }
      job.render = render;
      goal.value = job.goal;
      goal.readOnly = true;
      send.hidden = true;
      hide.hidden = job.state === "error";
      use.hidden = job.state !== "ready" || !!job.stale;
      back.textContent = job.state === "pending" ? "取消拆分" : "放弃建议";
      result.replaceChildren(...(job.steps || []).map(x => el("li",x)));
      status.textContent = job.stale ? "原签内容有变化，请放弃本次建议后重新拆分。" :
        job.state === "pending" ? "正在后台拆分。收起后，建议会回到这张签上。" :
        job.state === "error" ? job.message :
        steps.value.trim() ? "采用会替换步骤草稿，裁开前仍可编辑。" : "采用后可以修改，点「裁开」才保存。";
    }
    const existing = jobs.get(id);
    if (existing) {
      if (!existing.stale) {
        steps.value = existing.draft;
        project.value = existing.project;
        form.dataset.color = existing.color;
        for (const chip of form.querySelectorAll("[data-color-choice]")) {
          chip.setAttribute("aria-pressed", String(chip.dataset.colorChoice === existing.color));
        }
      }
      view(true);
      render();
    } else view(false);
    ask.onclick = () => {
      view(true);
      goal.readOnly = false;
      send.hidden = false;
      hide.hidden = use.hidden = true;
      back.textContent = "返回";
      status.textContent = "只发送确认过的目标。Codex 会在后台拆分，原便签不会一同发送。";
      goal.focus();
    };
    hide.onclick = () => {
      if (!form.isConnected) return;
      closeComposer();
      bridge.requestRetract?.();
    };
    back.onclick = () => {
      const job = jobs.get(id);
      if (job?.state === "pending") bridge.cancelSplit?.();
      if (job) forget(job);
      else view(false);
      steps.focus();
    };
    form.addEventListener("submit", e => {
      if (!panel.hidden) { e.preventDefault(); e.stopImmediatePropagation(); }
    }, true);
    panel.addEventListener("keydown", e => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (jobs.has(id) && !hide.hidden) hide.click();
        else back.click();
      }
      if (e.key === "Enter" && e.target === goal && !e.isComposing) e.preventDefault();
    });
    const watch = new MutationObserver(() => {
      if (form.isConnected) return;
      const job = jobs.get(id);
      if (job?.render === render) delete job.render;
      watch.disconnect();
    });
    watch.observe(document.getElementById("slots"), {subtree:true, childList:true});
    send.onclick = () => {
      const text = goal.value.trim();
      if (!text || /[\r\n]/.test(text)) {
        status.textContent = "请先写一行去敏目标。";
        goal.focus();
        return;
      }
      if (jobs.has(id)) return;
      if ([...jobs.values()].some(other => other.state === "pending")) {
        status.textContent = "另一张签正在拆分，请等它完成。";
        return;
      }
      const job = {
        key:id, noteId:note.id, title:note.title, detail:note.detail, projectId:note.projectId,
        goal:text, state:"pending", draft:steps.value, project:project.value, color:form.dataset.color,
      };
      jobs.set(id, job);
      render();
      void request(job);
    };
    use.onclick = () => {
      const job = jobs.get(id);
      if (!job || job.state !== "ready" || job.stale || job.draft !== steps.value) return;
      steps.value = job.steps.join("\n");
      steps.dispatchEvent(new Event("input",{bubbles:true}));
      if (note.updatedAt) form.dataset.expectedUpdatedAt = note.updatedAt;
      forget(job);
      steps.focus();
    };
  }
  window.focusLineSplit = Object.freeze({attach, decorate, reconcile, hasJob: note => jobs.has(key(note))});
})();
