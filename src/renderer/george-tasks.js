"use strict";

// Optional read-only view. Only the preload can supply a reviewed snapshot.
(() => {
  const bridge = window.focusLineBridge;
  if (bridge?.isElectron !== true || typeof bridge.readGeorgeTasks !== "function") return;

  function mount() {
    const app = document.getElementById("app");
    const stage = document.getElementById("clothesline-stage");
    if (!app || !stage || document.getElementById("george-tasks")) return;
    if (getComputedStyle(stage).getPropertyValue("--george-tasks-ready").trim() !== "1") return;

    const labels = { running: "进行中", waiting: "等待中", blocked: "受阻", done: "已完成" };
    const sources = { george: "George", brain: "共用大脑" };
    function element(tag, className, text) {
      const el = document.createElement(tag);
      el.className = className;
      if (text !== undefined) el.textContent = text;
      return el;
    }
    const panel = element("section", "george-tasks");
    panel.id = "george-tasks";
    panel.hidden = true;
    panel.setAttribute("aria-label", "George 与共用大脑的任务");
    const head = element("header", "gt-head");
    const title = element("strong", "gt-title", "任务动态");
    const active = element("button", "gt-tab", "活动任务");
    const recent = element("button", "gt-tab", "最近完成");
    active.type = recent.type = "button";
    const info = element("span", "gt-info");
    const close = element("button", "gt-tab gt-close", "收起");
    close.type = "button";
    close.setAttribute("aria-label", "收起任务动态");
    head.append(title, active, recent, info, close);
    const list = element("ul", "gt-list");
    list.tabIndex = 0;
    list.setAttribute("aria-label", "活动任务及下一步");
    const empty = element("p", "gt-empty");
    panel.append(head, list, empty);
    // Share the fabric tab's pointer region with the two existing drawers.
    const trigger = element("button", "drawer-trigger gt-trigger");
    trigger.type = "button";
    trigger.hidden = true;
    trigger.setAttribute("aria-controls", panel.id);
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-label", "任务动态");
    trigger.title = "查看全部自动任务";
    const eyelet = element("span", "drawer-trigger-grommet");
    eyelet.setAttribute("aria-hidden","true");
    trigger.append(eyelet, element("span", "drawer-trigger-label", "任务"));
    stage.append(trigger, panel);

    // Disclosure belongs to this hover only. A new snapshot must never open it.
    function disclose(open, restoreFocus = false) {
      panel.hidden = !open;
      trigger.setAttribute("aria-expanded", String(open));
      trigger.title = open ? "收起任务动态" : "查看全部自动任务";
      if (open) {
        switchView(!activeTasks.length && finishedTasks.length > 0);
        list.scrollTop = 0;
      } else if (restoreFocus) {
        trigger.focus({preventScroll:true});
      }
    }
    trigger.addEventListener("click", () => disclose(panel.hidden));
    close.addEventListener("click", () => disclose(false, true));
    document.addEventListener("keydown", event => {
      if (event.key !== "Escape" || panel.hidden || !panel.getClientRects().length) return;
      event.stopPropagation();
      event.preventDefault();
      disclose(false, true);
    }, true);

    let previous = "", hasSnapshot = false, showDone = false;
    let activeTasks = [], finishedTasks = [], clipTasks = [];
    let lastTime = null, timer = null, visible = false, stopped = false;
    let generation = 0;

    // Device-local only. A source prefix distinguishes otherwise identical IDs.
    // No text, progress, or timing from the task snapshot goes into storage.
    const deferKey = "focus-line.auto-defer.v1";
    const taskKey = task => (task.source === "george" ? "g:" : "b:") + task.id;
    const localDay = () => {
      const date = new Date();
      return [date.getFullYear(), date.getMonth() + 1, date.getDate()].join("-");
    };
    let day = localDay();
    const deferred = new Set();
    try {
      const saved = JSON.parse(localStorage.getItem(deferKey));
      if (saved?.day === day && Array.isArray(saved.ids)) {
        for (const id of saved.ids) {
          if (typeof id === "string" && /^[gb]:[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) deferred.add(id);
        }
      } else if (saved) localStorage.removeItem(deferKey);
    } catch { /* Storage may be unavailable in a restricted profile. */ }

    function persistDeferrals() {
      try {
        if (deferred.size) localStorage.setItem(deferKey, JSON.stringify({ day, ids: [...deferred] }));
        else localStorage.removeItem(deferKey);
        return true;
      } catch { return false; }
    }

    function rollover() {
      const now = localDay();
      if (day === now) return false;
      day = now;
      deferred.clear();
      persistDeferrals();
      return true;
    }

    function canHang(task) {
      return (task.status === "running" || task.project === "本机待办") &&
        !deferred.has(taskKey(task));
    }

    function setDeferred(task, pause) {
      rollover();
      const key = taskKey(task);
      if (pause) deferred.add(key);
      else deferred.delete(key);
      const saved = persistDeferrals();
      rows();
      const item = showTask(task);
      item?.querySelector(".gt-defer")?.focus({preventScroll:true});
      if (!saved) info.textContent = "本次暂缓设置仅在当前窗口生效";
    }

    function accept(items) {
      const newest = new Map();
      for (const task of items) {
        if (!task || !Object.hasOwn(sources, task.source) ||
            typeof task.id !== "string" || !task.id || !Number.isSafeInteger(task.rev) ||
            task.rev < 1 || !["running","waiting","blocked","done","withdrawn"].includes(task.status) ||
            !["title","next","project"].every(k => typeof task[k] === "string")) {
          throw new Error("Invalid task");
        }
        const key = task.source + ":" + task.id;
        if (!newest.has(key) || newest.get(key).rev < task.rev) newest.set(key, task);
      }
      const tasks = [...newest.values()];
      const priorKeys = new Set(clipTasks.map(taskKey));
      activeTasks = tasks.filter(task => ["running","waiting","blocked"].includes(task.status));
      activeTasks.sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));
      if (activeTasks.some(task=>canHang(task) && !priorKeys.has(taskKey(task)))) page = 0;
      finishedTasks = tasks.filter(task => task.status === "done")
        .sort((a,b) => Date.parse(b.at) - Date.parse(a.at));
    }

    function origin(task) {
      if (task.project === "本机待办") return "提醒";
      if (/^(?:mac|pc)-c-[0-9a-f]{16}$/.test(task.id)) return "Codex";
      if (/^(?:mac|pc)-g-[0-9a-f]{16}$/.test(task.id)) return "George";
      return sources[task.source];
    }

    // Cards are a read-only projection. Only the underlying manual mounts can edit notes.
    const slots = document.getElementById("slots");
    const nav = element("div", "gt-pages");
    const back = element("button", "gt-page", "‹");
    const counter = element("span", "gt-counter");
    const forward = element("button", "gt-page", "›");
    back.type = forward.type = "button";
    back.setAttribute("aria-label", "上一组绳上任务");
    forward.setAttribute("aria-label", "下一组绳上任务");
    nav.append(back, counter, forward);
    head.insertBefore(nav, info);
    let page = 0, capacity = 1, pages = 1, clipSignature = "";
    function showTask(task) {
      if (panel.hidden) disclose(true);
      switchView(false);
      if (!task) return;
      const key = taskKey(task);
      // The list contains waiting and deferred tasks that have no clip index.
      const clipIndex = clipTasks.findIndex(t => taskKey(t) === key);
      if (clipIndex >= 0) {
        page = Math.floor(clipIndex / capacity);
        clips();
      }
      const item = list.children[activeTasks.findIndex(t => taskKey(t) === key)];
      if (!item) return;
      for (const row of list.children) row.classList.toggle("gt-selected", row === item);
      list.scrollTop += item.getBoundingClientRect().top - list.getBoundingClientRect().top;
      list.focus({preventScroll:true});
      return item;
    }
    function makeCard(slot, task) {
      const mount = element("div","gt-clip");
      const paper = element("div","gt-paper");
      paper.dataset.color = ({running:"sage",waiting:"cream",blocked:"apricot"})[task.status];
      const face = element("button","gt-face");
      face.type = "button";
      face.setAttribute("aria-controls", panel.id);
      const header = element("span","note-head");
      header.append(element("span","gt-from",origin(task)), element("span","gt-flag",labels[task.status]));
      const body = element("span","note-title",task.title);
      const detail = element("span","note-detail","下一步  " + (task.next.trim() || "待补充"));
      face.append(header,body,detail);
      face.title = task.title + " · " + detail.textContent;
      face.addEventListener("click",()=>showTask(task));
      const footer = element("div","gt-foot");
      footer.append(element("span","gt-context",task.project));
      if (slot.dataset.slot) {
        const write = element("button","gt-add","＋ 手写");
        write.type = "button";
        write.dataset.ghostCompose = slot.dataset.slot;
        write.setAttribute("aria-label","在第" + slot.dataset.slot + "个夹位添加手写便签");
        footer.append(write);
      }
      paper.append(face,footer);
      mount.append(paper);
      slot.classList.add("gt-occupied");
      slot.append(mount);
    }
    function clips() {
      if (!slots) return;
      const all = Array.from(slots.querySelectorAll(".slot[data-slot]"));
      if (all.length !== 3) return;
      const free = all.filter(slot =>
        slot.querySelector('.card-mount > .ghost-slot:not([data-keep-empty="true"])'),
      );
      clipTasks = activeTasks.filter(canHang);
      capacity = Math.max(free.length,1);
      pages = Math.max(1, Math.ceil(clipTasks.length / capacity));
      page = Math.min(page,pages - 1);
      nav.hidden = showDone || pages === 1;
      counter.textContent = (page + 1) + " / " + pages;
      const slice = slots.querySelector(".composer") ? [] :
        clipTasks.slice(page * capacity,(page + 1) * capacity);
      const signature = JSON.stringify([free.map(s=>s.dataset.slot),slice]);
      if (signature === clipSignature) return;
      clipSignature = signature;
      slots.querySelector(".gt-extra")?.remove();
      for (const slot of all) {
        slot.querySelector(".gt-clip")?.remove();
        slot.classList.remove("gt-occupied");
      }
      if (!slice.length) return;
      if (!free.length) {
        const extra = element("div","slot gt-extra");
        extra.append(all[0].querySelector(".pin-wrap").cloneNode(true));
        slots.append(extra);
        free.push(extra);
      }
      slice.forEach((task,i)=>makeCard(free[i],task));
    }
    const slotWatcher = new MutationObserver(() => {
      if (!panel.hidden && slots.querySelector(".composer")) disclose(false);
      clips();
    });
    slots?.querySelectorAll(".slot[data-slot] .card-mount").forEach(mount =>
      slotWatcher.observe(mount, { childList:true, subtree:true, attributes:true, attributeFilter:["data-keep-empty"] }),
    );
    const turn = delta => {
      page = (page + delta + pages) % pages;
      switchView(false);
      clips();
      showTask(clipTasks[page * capacity]);
    };
    back.addEventListener("click",()=>turn(-1));
    forward.addEventListener("click",()=>turn(1));

    function rows() {
      rollover();
      clips();
      const tasks = showDone ? finishedTasks : activeTasks;
      active.setAttribute("aria-pressed", String(!showDone));
      recent.setAttribute("aria-pressed", String(showDone));
      active.textContent = "活动任务 " + activeTasks.length;
      recent.textContent = "最近完成 " + finishedTasks.length;
      list.setAttribute("aria-label", showDone ? "最近完成的任务" : "活动任务及下一步");
      list.hidden = !tasks.length;
      empty.hidden = Boolean(tasks.length);
      empty.textContent = !hasSnapshot ? "暂时无法读取任务，稍后自动重试" :
        showDone ? "暂时没有完成记录" : "当前没有活动任务";
      const signature = JSON.stringify([showDone, tasks, [...deferred]]);
      if (signature === previous) return;
      const fragment = document.createDocumentFragment();
      for (const task of tasks) {
        const row = element("li", "gt-row");
        const status = element("span", "gt-state", labels[task.status]);
        status.dataset.state = task.status;
        const source = element("span", "gt-source", origin(task));
        const project = element("span", "gt-project", task.project);
        const name = element(!showDone && canHang(task) ? "button" : "strong", "gt-name", task.title);
        if (!showDone && canHang(task)) {
          name.type = "button";
          name.title = "在晾衣绳上定位";
          row.addEventListener("click", () => showTask(task));
        }
        const next = element("span", "gt-next", task.next.trim() || "待补充");
        if (showDone && !task.next.trim()) {
          next.textContent = Number.isFinite(Date.parse(task.at))
            ? new Date(task.at).toLocaleString("zh-CN", {month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"})
            : "已完成";
        } else next.prepend(element("span", "gt-next-label", "下一步"));
        row.dataset.origin = task.source;
        row.append(status, source, project, name, next);
        if (!showDone) {
          const paused = deferred.has(taskKey(task));
          const button = element("button", "gt-defer", paused ? "恢复" : "今天先不做");
          button.type = "button";
          button.setAttribute("aria-pressed", String(paused));
          button.setAttribute("aria-label", button.textContent + "「" + task.title + "」");
          button.title = paused ? "恢复本机展示，等待中或受阻的任务仍留在列表" : "仅本机暂缓，明天恢复，不改变任务进度";
          button.addEventListener("click", event => {
            event.stopPropagation();
            setDeferred(task, !paused);
          });
          row.append(button);
        }
        fragment.append(row);
      }
      const saved = list.scrollTop;
      list.replaceChildren(fragment);
      list.scrollTop = saved;
      previous = signature;
    }

    function switchView(done) {
      if (showDone === done) return;
      showDone = done;
      list.scrollTop = 0;
      rows();
    }
    active.addEventListener("click", () => switchView(false));
    recent.addEventListener("click", () => switchView(true));

    function paint(payload) {
      panel.dataset.health = payload?.error || (payload ? "OK" : "TIMEOUT");
      if (!hasSnapshot && payload?.error === "NO_SOURCE" && !payload.items?.length) {
        disclose(false);
        trigger.hidden = true;
        return;
      }
      const failed = !payload || !Array.isArray(payload.items) || Boolean(payload.error);
      if (Array.isArray(payload?.items) && (!failed || (!hasSnapshot && payload.items.length))) {
        const hadActive = activeTasks.length > 0;
        accept(payload.items);
        if ((!hasSnapshot || hadActive) && !activeTasks.length && finishedTasks.length) showDone = true;
        if (!hadActive && activeTasks.length) showDone = false;
        lastTime = typeof payload.asOf === "string" && Number.isFinite(Date.parse(payload.asOf))
          ? new Date(payload.asOf) : null;
        hasSnapshot = true;
      }
      rows();
      const at = lastTime ? lastTime.toLocaleString("zh-CN", {
        month:"numeric", day:"numeric", hour:"2-digit", minute:"2-digit", hour12:false,
      }) : "";
      info.textContent = [failed ? "更新中断" : lastTime && Date.now() - lastTime.getTime() > 3600000 ? "较早快照" : "本地快照", at].filter(Boolean).join(" · ");
      trigger.hidden = false;
    }

    async function refresh() {
      if (stopped || !visible) return;
      const current = ++generation;
      let timeout;
      try {
        const data = await Promise.race([
          bridge.readGeorgeTasks(),
          new Promise(resolve => { timeout = setTimeout(() => resolve(null), 4000); }),
        ]);
        if (generation === current) paint(data);
      } catch {
        if (generation === current) paint(null);
      } finally {
        clearTimeout(timeout);
        if (generation === current) timer = setTimeout(refresh, 15000);
      }
    }
    function syncVisibility() {
      const open = app.classList.contains("is-open") && !app.classList.contains("drawer-open");
      if (open === visible || stopped) return;
      visible = open;
      clearTimeout(timer);
      generation++;
      if (open) {
        if (rollover()) rows();
        void refresh();
      }
      else disclose(false);
    }
    const observer = new MutationObserver(syncVisibility);
    observer.observe(app, { attributes: true, attributeFilter: ["class"] });
    window.addEventListener("pagehide", () => {
      stopped = true;
      generation++;
      clearTimeout(timer);
      observer.disconnect();
      slotWatcher.disconnect();
    }, { once: true });
    syncVisibility();
  }

  if (document.readyState === "complete") mount();
  else window.addEventListener("load", mount, { once: true });
})();
