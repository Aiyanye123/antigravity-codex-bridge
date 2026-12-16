const animatedStates = new Set([
  "dispatching",
  "dispatch_unknown",
  "queued",
  "awaiting_send",
  "running",
  "waiting_approval",
  "waiting_user_input",
  "finishing",
]);
export const reportGlowMs = 2800;

function animating(snapshot, now) {
  return (
    snapshot.managers.some((manager) => manager.workers.some((worker) => animatedStates.has(worker.state))) ||
    snapshot.events.some((event) => event.type === "report" && now - new Date(event.time).getTime() < reportGlowMs)
  );
}

const demoWorkers = [
  {
    branch: "feature/terminal-map",
    session: "终端界面",
    directory: "workspace/terminal-map",
    threadCode: "demo-a1",
    mode: "cli",
    commands: ["npm run build", "node --test test/tui.test.mjs"],
    files: ["src/tui-monitor.mjs", "src/tui-monitor-view.mjs"],
    end: 10000,
  },
  {
    branch: "fix/task-evidence",
    session: "任务证据",
    directory: "workspace/task-evidence",
    threadCode: "demo-b2",
    mode: "cli",
    commands: ["git diff --stat", "node --test test/bridge-workflow.test.mjs"],
    files: ["src/turn-evidence.mjs"],
    end: 13500,
  },
  {
    branch: "docs/bridge-guide",
    session: "使用说明",
    directory: "workspace/bridge-guide",
    threadCode: "demo-c3",
    mode: "app",
    commands: [],
    files: ["README.md", "README.zh-CN.md"],
    end: 12000,
  },
];

function demoSnapshot(time, epoch, t) {
  const track = time % 18000;
  const start = epoch + time - track;
  const events = [];
  const workers = demoWorkers.map(({ branch, session, directory, threadCode, mode, commands, files, end }, index) => {
    const id = `demo-worker-${index}`;
    const event = (at, type, label = "") => {
      if (track >= at)
        events.push({ id: `${id}-${at}-${start}`, workerId: id, managerId: "demo", type, label, time: start + at });
    };
    event(0, "dispatch");
    event(2100, "working");
    if (mode === "cli") {
      event(2500, "operation", commands[0]);
      event(8100, "operation", commands[1]);
    }
    if (index === 1) event(4900, "attention");
    event(end, "report");

    let state = "running";
    if (track < 2100) state = "dispatching";
    else if (index === 1 && track >= 4900 && track < 7500) state = "waiting_approval";
    else if (track >= end - 750 && track < end) state = "finishing";
    else if (track >= end) state = track < end + reportGlowMs ? "reported" : "idle";
    const stepIndex = track >= 8100 ? 2 : track >= 4900 ? 1 : 0;
    const live = mode === "cli" && ["running", "waiting_approval", "finishing"].includes(state);
    const steps = ["检查工作区", "应用改动", "运行验证"].map((step, position) => ({
      step: t(step),
      status: position < stepIndex ? "completed" : position === stepIndex ? "inProgress" : "pending",
    }));
    return {
      id,
      label: branch,
      branch,
      directory,
      session: t(session),
      threadCode,
      mode,
      state,
      startedAt: start + 2100,
      attention: state === "waiting_approval" ? "waiting_approval" : null,
      progress: live
        ? {
            plan: { steps },
            operations: [
              { type: "commandExecution", summary: commands[track >= 8100 ? 1 : 0] },
              ...(track >= 4900 ? [{ type: "fileChange", summary: `Files changed: ${files.length}` }] : []),
            ],
            commandCount: stepIndex,
            files: track >= 4900 ? files : [],
          }
        : null,
      report:
        track >= end
          ? {
              summary: t("已完成改动与验证"),
              commandCount: commands.length,
              commands: commands.map((command) => ({ command, exitCode: 0 })),
              fileCount: files.length,
              files,
            }
          : null,
    };
  });
  return {
    workspace: "workspace",
    managers: [
      {
        id: "demo",
        label: `Antigravity · ${t("演示对话")}`,
        workspace: "workspace",
        workers,
        runningCount: workers.filter((worker) => worker.state === "running").length,
        attentionCount: workers.filter((worker) => worker.attention).length,
      },
    ],
    events: events.sort((a, b) => a.time - b.time).slice(-24),
  };
}

export function createMonitor({
  open,
  translate,
  redraw,
  onError,
  pollInterval = 450,
  animationInterval = 140,
  clock = Date.now,
}) {
  const empty = { managers: [], events: [] };
  const state = {
    snapshot: empty,
    frame: 0,
    now: clock(),
    workerId: null,
    demo: false,
    paused: false,
    scroll: { index: 0, offset: 0 },
    detailScroll: { offset: 0, max: 0, page: 1 },
  };
  let enabled = false;
  let source;
  let opening;
  let version = 0;
  let dataTimer;
  let animationTimer;
  let epoch;
  let demoTime;
  let lastFrame;
  let errorMessage;

  const workers = () => state.snapshot.managers.flatMap((manager) => manager.workers);

  function choose(index) {
    const list = workers();
    const next = Math.max(0, Math.min(index, list.length - 1));
    const id = list[next]?.id ?? null;
    if (id !== state.workerId) state.detailScroll.offset = 0;
    state.workerId = id;
    state.scroll.index = next;
  }

  function update(snapshot) {
    state.snapshot = snapshot;
    const previous = workers().findIndex((worker) => worker.id === state.workerId);
    choose(previous < 0 ? state.scroll.index : previous);
  }

  function showError(error) {
    const next = error?.message;
    if (next === errorMessage) return false;
    errorMessage = next;
    onError(next);
    return true;
  }

  function syncAnimation() {
    const wanted = enabled && !state.paused && (state.demo || animating(state.snapshot, clock()));
    if (animationTimer && !wanted) {
      clearInterval(animationTimer);
      animationTimer = undefined;
    }
    if (wanted && !animationTimer && animationInterval > 0) {
      lastFrame = clock();
      animationTimer = setInterval(() => {
        const now = clock();
        state.frame++;
        if (state.demo) {
          demoTime += Math.max(0, now - lastFrame);
          lastFrame = now;
          state.now = epoch + demoTime;
          update(demoSnapshot(demoTime, epoch, translate));
        } else state.now = now;
        syncAnimation();
        redraw();
      }, animationInterval).unref();
    }
  }

  function poll() {
    if (!source) return;
    const now = clock();
    try {
      const snapshot = source.read(now);
      const recovered = showError();
      if (snapshot && snapshot !== state.snapshot) {
        state.now = now;
        update(snapshot);
        syncAnimation();
        redraw();
      } else if (recovered) redraw();
    } catch (error) {
      if ([5, 6].includes(error.errcode & 255)) return;
      if (showError(error)) redraw();
    }
  }

  function startSource() {
    if (opening) return;
    const current = version;
    opening = Promise.resolve()
      .then(() => (current === version ? open() : null))
      .then((opened) => {
        if (!opened) return;
        if (current !== version) {
          opened.close();
          return;
        }
        source = opened;
        poll();
        if (pollInterval > 0) dataTimer = setInterval(poll, pollInterval).unref();
      })
      .catch((error) => {
        if (current === version && showError(error)) redraw();
      })
      .finally(() => {
        if (current === version) opening = undefined;
      });
  }

  function cleanup() {
    version++;
    clearInterval(dataTimer);
    clearInterval(animationTimer);
    dataTimer = undefined;
    animationTimer = undefined;
    opening = undefined;
    source?.close();
    source = undefined;
  }

  function enter(demo = false) {
    cleanup();
    enabled = true;
    state.demo = demo;
    state.paused = false;
    state.frame = 0;
    state.now = clock();
    state.scroll.offset = 0;
    state.scroll.index = 0;
    state.detailScroll.offset = 0;
    state.workerId = null;
    showError();
    if (demo) {
      epoch = state.now;
      demoTime = 0;
      update(demoSnapshot(0, epoch, translate));
      syncAnimation();
    } else {
      update(empty);
      startSource();
    }
  }

  return {
    state,
    enter,
    choose,
    leave() {
      enabled = false;
      cleanup();
    },
    select(id) {
      const index = workers().findIndex((worker) => worker.id === id);
      if (index >= 0) choose(index);
    },
    action(index) {
      if (index === 0) enter(!state.demo);
      else if (index === 1) {
        state.paused = !state.paused;
        syncAnimation();
      } else if (state.demo) enter(true);
      else if (source) poll();
      else startSource();
    },
  };
}
