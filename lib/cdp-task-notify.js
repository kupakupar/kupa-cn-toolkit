/**
 * Kupa CN Toolkit — Zero-app.asar Long-Task Completion & Pending-Approval Notifier (CDP Runtime).
 *
 * - Maintains a 4-state machine (`IDLE` / `RUNNING` / `SETTLING` / `WAITING_APPROVAL`):
 *   1. Tracks ALL active work indicators for the current conversation: main cancel button
 *      (`[data-testid="input-cancel-button"]`), running background tasks (`[data-testid="status-task-running"]`),
 *      active subagents (`[data-testid="subagent-stop"]`), and current-conversation spinners
 *      (excluding unrelated sidebar rows).
 *   2. Requires a calm settle period (`IDLE_SETTLE_MS = 4500ms`, extended to `STAGE_SETTLE_MS = 10000ms`
 *      when `[data-testid="step-plan-chip"]` still shows incomplete steps like `2/4`) before emitting
 *      "done", eliminating false alerts during multi-step handoffs or subagent/background waits.
 *   3. Guards against conversation-tab switches so switching from a running chat to an idle chat
 *      never emits a false completion alert.
 *   4. Approval prompts take strict priority over completion (never emits both "done" + "approval").
 * - Records deduplication stamps ONLY after a notification actually fires while unfocused.
 * - Shares a single idempotent audio/teardown lifecycle that closes AudioContext cleanly on destroy.
 */
(() => {
  'use strict';

  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (document.getElementById('card-desktop-mount') && !window.__kupadeskPanelEmbedded) return;

    function isTaskNotifyEnabled() {
      if (window.__kupaFeatures && typeof window.__kupaFeatures.taskNotify === 'boolean') {
        return window.__kupaFeatures.taskNotify;
      }
      return true;
    }

    function getMinDurationMs() {
      const custom = Number(window.__kupaFeatures?.taskNotifyMinSec);
      if (Number.isFinite(custom) && custom >= 3 && custom <= 600) {
        return custom * 1000;
      }
      return 15_000;
    }

    function getIdleSettleMs() {
      const custom = Number(window.__kupaFeatures?.taskNotifySettleMs);
      if (Number.isFinite(custom) && custom >= 200 && custom <= 30_000) {
        return custom;
      }
      return 4_500;
    }

    function getStageSettleMs() {
      const custom = Number(window.__kupaFeatures?.taskNotifyStageSettleMs);
      if (Number.isFinite(custom) && custom >= 400 && custom <= 60_000) {
        return custom;
      }
      return 10_000;
    }

    // 单例共享音频与卸载状态，防止重复注入泄漏多个 AudioContext
    if (!window.__agTaskNotifyAudio) {
      window.__agTaskNotifyAudio = { ctx: null };
    }

    function getAudioCtx() {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      const box = window.__agTaskNotifyAudio;
      if (!box.ctx || box.ctx.state === 'closed') {
        box.ctx = new AudioCtx();
      }
      if (box.ctx.state === 'suspended') {
        box.ctx.resume().catch(() => {});
      }
      return box.ctx;
    }

    function closeSharedAudioCtx() {
      const box = window.__agTaskNotifyAudio;
      if (box && box.ctx) {
        try {
          if (box.ctx.state !== 'closed' && typeof box.ctx.close === 'function') {
            box.ctx.close().catch(() => {});
          }
        } catch {}
        box.ctx = null;
      }
    }

    function playChime(kind = 'done') {
      try {
        const ctx = getAudioCtx();
        if (!ctx) return false;
        const now = ctx.currentTime + 0.015;
        const notes =
          kind === 'approval'
            ? [
                { freq: 880, start: 0, dur: 0.16, peak: 0.11 },
                { freq: 1108.73, start: 0.11, dur: 0.16, peak: 0.11 },
                { freq: 1318.51, start: 0.22, dur: 0.28, peak: 0.12 },
              ]
            : [
                { freq: 1046.5, start: 0, dur: 0.2, peak: 0.11 },
                { freq: 1318.51, start: 0.12, dur: 0.34, peak: 0.13 },
              ];

        for (const n of notes) {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(n.freq, now + n.start);

          gain.gain.setValueAtTime(0.0001, now + n.start);
          gain.gain.exponentialRampToValueAtTime(n.peak, now + n.start + 0.018);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);

          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start(now + n.start);
          osc.stop(now + n.start + n.dur + 0.02);
        }
        return true;
      } catch {
        return false;
      }
    }

    function sendDesktopNotification(title, body, tag) {
      try {
        if (typeof window.Notification !== 'function') return false;
        if (window.Notification.permission !== 'granted') return false;
        const notif = new window.Notification(title, {
          body,
          tag,
          silent: true,
        });
        notif.onclick = () => {
          try {
            window.focus();
            notif.close();
          } catch {}
        };
        setTimeout(() => {
          try {
            notif.close();
          } catch {}
        }, 8000);
        return true;
      } catch {
        return false;
      }
    }

    if (window.__agTaskNotifyInstalled) {
      if (!isTaskNotifyEnabled() && typeof window.__agTaskNotifyDestroy === 'function') {
        window.__agTaskNotifyDestroy();
      }
      return;
    }
    if (!isTaskNotifyEnabled()) return;
    window.__agTaskNotifyInstalled = true;

    window.__agTaskNotifyTestChime = (kind = 'done') => {
      try {
        if (typeof window.Notification === 'function' && window.Notification.permission === 'default') {
          window.Notification.requestPermission().catch(() => {});
        }
      } catch {}
      return playChime(kind);
    };

    const APPROVAL_CONTAINER_SELECTOR =
      '[role="dialog"], [role="alertdialog"], [data-testid*="approval"], [data-testid*="permission"], [data-testid*="question"], [data-testid*="confirm"]';
    const APPROVAL_BTN_RE =
      /^(?:allow(?:\s+once|\s+always)?|approve|accept|proceed|confirm|run(?:\s+command)?|submit|允许|本次允许|始终允许|批准|继续|确认|运行命令|提交)$/i;
    const ACTIVE_WORK_SELECTORS = [
      '[data-testid="input-cancel-button"]',
      '[data-testid="status-task-running"]',
      '[data-testid="subagent-stop"]',
      '[data-testid="overview-panel"] [data-testid="status-loading-spinner"]',
      '[data-testid="conversation-view"] [data-testid="status-loading-spinner"]',
      '[data-testid="conversation-row-sidebar"][aria-current="page"] [data-testid="status-loading-spinner"]',
    ].join(', ');
    const STEP_PLAN_CHIP_SELECTOR = '[data-testid="step-plan-chip"]';
    const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

    const state = {
      destroyed: false,
      phase: 'idle', // 'idle' | 'running' | 'settling' | 'waiting_approval'
      runningSince: 0,
      runningConvId: '',
      idleSince: 0,
      lastDoneNotifyAt: 0,
      lastNotifiedApprovalSig: '',
      lastApprovalNotifyAt: 0,
      checkTimer: null,
      settleTimer: null,
      pollTimer: null,
      cancelRootWait: null,
      observer: null,
      unsubFeatures: null,
    };

    function isWindowUnfocused() {
      try {
        if (document.hidden) return true;
        if (typeof document.hasFocus === 'function' && !document.hasFocus()) return true;
      } catch {}
      return false;
    }

    function isVisibleEl(el) {
      if (window.__kupaRuntime && typeof window.__kupaRuntime.isVisible === 'function') {
        return window.__kupaRuntime.isVisible(el);
      }
      if (!el || !el.isConnected) return false;
      try {
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      } catch {
        return false;
      }
    }

    function getActiveConversationId() {
      try {
        const convView = document.querySelector('[data-testid="conversation-view"][data-cascade-id]');
        const attrId = convView?.getAttribute('data-cascade-id') || '';
        if (UUID_RE.test(attrId)) return attrId.toLowerCase();
        const m = String(location?.pathname || '').match(/\/c\/([0-9a-f-]{36})/i);
        if (m && UUID_RE.test(m[1])) return m[1].toLowerCase();
      } catch {}
      return '';
    }

    function hasActiveWorkInCurrentConversation() {
      const nodes = document.querySelectorAll(ACTIVE_WORK_SELECTORS);
      for (const n of nodes) {
        if (isVisibleEl(n)) return true;
      }
      return false;
    }

    function hasIncompleteStepPlan() {
      const chips = document.querySelectorAll(STEP_PLAN_CHIP_SELECTOR);
      for (const chip of chips) {
        if (!isVisibleEl(chip)) continue;
        const txt = String(chip.textContent || '').trim();
        const m = txt.match(/(\d+)\s*\/\s*(\d+)/);
        if (m) {
          const done = Number(m[1]);
          const total = Number(m[2]);
          if (Number.isFinite(done) && Number.isFinite(total) && total > 0 && done < total) {
            return true;
          }
        }
      }
      return false;
    }

    function detectVisibleApprovalPrompt() {
      const rt = window.__kupaRuntime;
      const containers = document.querySelectorAll(APPROVAL_CONTAINER_SELECTOR);
      for (const container of containers) {
        if (!isVisibleEl(container)) continue;
        if (
          (rt?.isOwnNode && rt.isOwnNode(container)) ||
          container.closest('[data-kupa-own="1"], #kupadesk-float-host, #kupadesk-toast-host, [data-kupadesk-topbar], #kupa-quota-popover-host, #ag-ctx-card-portal')
        ) {
          continue;
        }
        // 排除 Radix / BaseUI 非模态弹出气泡（仅保留 alertdialog 或显式 aria-modal="true" 的模态审批弹窗）
        const role = String(container.getAttribute('role') || '').toLowerCase();
        if (
          container.hasAttribute('data-side') &&
          role !== 'alertdialog' &&
          container.getAttribute('aria-modal') !== 'true'
        ) {
          continue;
        }
        const btns = container.querySelectorAll('button');
        for (const btn of btns) {
          if (!isVisibleEl(btn) || btn.disabled) continue;
          const text = String(btn.textContent || '').replace(/\s+/g, ' ').trim();
          if (!text || text.length > 24) continue;
          if (!APPROVAL_BTN_RE.test(text)) continue;
          const snippet = String(container.textContent || text).replace(/\s+/g, ' ').trim().slice(0, 80);
          return {
            sig: `${text}|${snippet}`,
            label: text,
          };
        }
      }
      return null;
    }

    function formatDurationBrief(ms) {
      const sec = Math.max(1, Math.round(ms / 1000));
      if (sec < 60) return `${sec} 秒`;
      const min = Math.floor(sec / 60);
      const rem = sec % 60;
      return rem > 0 ? `${min} 分 ${rem} 秒` : `${min} 分钟`;
    }

    function emitNotify(kind, title, body, tag) {
      if (!isTaskNotifyEnabled()) return false;
      if (!isWindowUnfocused()) return false;
      playChime(kind);
      sendDesktopNotification(title, body, tag);
      if (typeof window.__agTaskNotifyOnEmit === 'function') {
        try {
          window.__agTaskNotifyOnEmit({ kind, title, body, at: Date.now() });
        } catch {}
      }
      return true;
    }

    function clearSettleTimer() {
      if (state.settleTimer) {
        clearTimeout(state.settleTimer);
        state.settleTimer = null;
      }
    }

    function resetToIdle() {
      clearSettleTimer();
      state.phase = 'idle';
      state.runningSince = 0;
      state.runningConvId = '';
      state.idleSince = 0;
    }

    function evaluateState() {
      if (state.destroyed || !isTaskNotifyEnabled()) return;
      const now = Date.now();
      const convId = getActiveConversationId();
      const activeWorkNow = hasActiveWorkInCurrentConversation();
      const approval = detectVisibleApprovalPrompt();

      // 优先处理等待确认/审批状态：若长任务暂停转入审批，绝不先播“已完成”再播“等待确认”
      if (approval) {
        clearSettleTimer();
        state.phase = 'waiting_approval';
        state.idleSince = 0;
        if (approval.sig !== state.lastNotifiedApprovalSig && now - state.lastApprovalNotifyAt > 12_000) {
          const emitted = emitNotify(
            'approval',
            'Antigravity 等待你的确认',
            `检测到待操作确认项（${approval.label}），请切换窗口处理。`,
            'kupa-task-approval'
          );
          if (emitted) {
            state.lastNotifiedApprovalSig = approval.sig;
            state.lastApprovalNotifyAt = now;
          }
        }
        return;
      }

      if (activeWorkNow) {
        clearSettleTimer();
        const switchedConv = Boolean(convId && state.runningConvId && convId !== state.runningConvId);
        if ((state.phase !== 'running' && state.phase !== 'settling') || switchedConv) {
          state.runningSince = now;
          state.runningConvId = convId;
        } else if (!state.runningConvId && convId) {
          state.runningConvId = convId;
        }
        state.phase = 'running';
        state.idleSince = 0;
        state.lastNotifiedApprovalSig = '';
        return;
      }

      // 若在运行/静默观察期间切换到了另一段对话，直接清零不误报完成
      if ((state.phase === 'running' || state.phase === 'settling') && convId && state.runningConvId && convId !== state.runningConvId) {
        resetToIdle();
        state.lastNotifiedApprovalSig = '';
        return;
      }

      // 无活跃执行且无审批：先进入静默稳定观察期（防止阶段交接、工具轮次空隙或子智能体启动间隙误报）
      const settleMs = hasIncompleteStepPlan() ? getStageSettleMs() : getIdleSettleMs();
      if (state.phase === 'running') {
        state.phase = 'settling';
        state.idleSince = now;
        clearSettleTimer();
        state.settleTimer = setTimeout(() => {
          state.settleTimer = null;
          evaluateState();
        }, settleMs + 60);
        return;
      }

      if (state.phase === 'settling') {
        const quietElapsed = state.idleSince > 0 ? now - state.idleSince : 0;
        if (quietElapsed < settleMs) {
          if (!state.settleTimer) {
            state.settleTimer = setTimeout(() => {
              state.settleTimer = null;
              evaluateState();
            }, settleMs - quietElapsed + 60);
          }
          return;
        }

        const workElapsed = state.runningSince > 0 ? Math.max(0, state.idleSince - state.runningSince) : 0;
        resetToIdle();

        const minMs = getMinDurationMs();
        if (workElapsed >= minMs && now - state.lastDoneNotifyAt > 5000) {
          const emitted = emitNotify(
            'done',
            'Antigravity 任务已完成',
            `耗时 ${formatDurationBrief(workElapsed)}，可以回来查看结果了。`,
            'kupa-task-done'
          );
          if (emitted) {
            state.lastDoneNotifyAt = now;
          }
        }
        return;
      }

      resetToIdle();
      state.lastNotifiedApprovalSig = '';
    }

    function scheduleEvaluate(delayMs = 280) {
      if (state.destroyed || state.checkTimer) return;
      state.checkTimer = setTimeout(() => {
        state.checkTimer = null;
        evaluateState();
      }, delayMs);
    }

    const unlockAudio = () => {
      if (state.destroyed) return;
      try {
        getAudioCtx();
      } catch {}
    };
    window.addEventListener('pointerdown', unlockAudio, { passive: true, capture: true });
    window.addEventListener('keydown', unlockAudio, { passive: true, capture: true });

    state.observer = new MutationObserver((records) => {
      if (state.destroyed) return;
      const rt = window.__kupaRuntime;
      for (const r of records) {
        const t = r.target;
        if (rt?.isOwnNode && rt.isOwnNode(t)) continue;
        if (t && t.nodeType === 1 && typeof t.closest === 'function') {
          if (t.closest('[data-kupa-own="1"], [data-testid="planner-response-text"], .monaco-editor')) continue;
        }
        scheduleEvaluate(300);
        return;
      }
    });
    let evaluatedOnAttach = false;
    const attachObserver = (rootTarget) => {
      if (state.destroyed || !state.observer || !rootTarget) return;
      state.observer.observe(rootTarget, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled', 'hidden', 'style', 'class', 'data-testid', 'role', 'data-cascade-id', 'aria-current'],
      });
      evaluatedOnAttach = true;
      evaluateState();
    };
    if (window.__kupaRuntime && typeof window.__kupaRuntime.waitForRoot === 'function') {
      state.cancelRootWait = window.__kupaRuntime.waitForRoot(attachObserver);
    } else {
      const rootTarget = document.body || document.documentElement;
      if (rootTarget) attachObserver(rootTarget);
    }
    state.pollTimer = setInterval(evaluateState, 2000);
    if (!evaluatedOnAttach) evaluateState();

    function destroy() {
      if (state.destroyed) return;
      state.destroyed = true;
      if (state.cancelRootWait) {
        try { state.cancelRootWait(); } catch {}
        state.cancelRootWait = null;
      }
      if (state.checkTimer) {
        clearTimeout(state.checkTimer);
        state.checkTimer = null;
      }
      clearSettleTimer();
      if (state.pollTimer) {
        clearInterval(state.pollTimer);
        state.pollTimer = null;
      }
      if (state.observer) {
        state.observer.disconnect();
        state.observer = null;
      }
      if (state.unsubFeatures) {
        try {
          state.unsubFeatures();
        } catch {}
        state.unsubFeatures = null;
      }
      window.removeEventListener('pointerdown', unlockAudio, true);
      window.removeEventListener('keydown', unlockAudio, true);
      closeSharedAudioCtx();
      delete window.__agTaskNotifyTestChime;
      delete window.__agTaskNotifyDestroy;
      window.__agTaskNotifyInstalled = false;
    }

    window.__agTaskNotifyDestroy = destroy;
    if (typeof window.__kupaOnFeaturesChange === 'function') {
      state.unsubFeatures = window.__kupaOnFeaturesChange((features) => {
        if (features && features.taskNotify === false) {
          destroy();
        }
      });
    }
  } catch {
    // 绝不因通知脚本影响宿主渲染
  }
})();
