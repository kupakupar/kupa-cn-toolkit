/**
 * Kupa CN Toolkit — Zero-app.asar Long-Task Completion & Pending-Approval Notifier (CDP Runtime).
 *
 * - Maintains a clean 3-state machine (`IDLE` / `RUNNING` / `WAITING_APPROVAL`) so a long task
 *   pausing on an approval prompt emits ONLY the approval alert (never both "done" + "approval").
 * - Scopes approval detection strictly to real dialog/approval/permission/question containers.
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
    const CANCEL_SELECTOR = '[data-testid="input-cancel-button"]';

    const state = {
      phase: 'idle', // 'idle' | 'running' | 'waiting_approval'
      runningSince: 0,
      lastDoneNotifyAt: 0,
      lastNotifiedApprovalSig: '',
      lastApprovalNotifyAt: 0,
      checkTimer: null,
      pollTimer: null,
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

    function hasVisibleCancelButton() {
      const nodes = document.querySelectorAll(CANCEL_SELECTOR);
      for (const n of nodes) {
        if (isVisibleEl(n)) return true;
      }
      return false;
    }

    function detectVisibleApprovalPrompt() {
      const containers = document.querySelectorAll(APPROVAL_CONTAINER_SELECTOR);
      for (const container of containers) {
        if (!isVisibleEl(container)) continue;
        if (container.closest('#kupadesk-float-host, #kupadesk-toast-host, [data-kupadesk-topbar]')) continue;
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

    function evaluateState() {
      if (!isTaskNotifyEnabled()) return;
      const now = Date.now();
      const runningNow = hasVisibleCancelButton();
      const approval = detectVisibleApprovalPrompt();

      // 优先处理等待确认/审批状态：若长任务暂停转入审批，绝不先播“已完成”再播“等待确认”
      if (approval) {
        state.phase = 'waiting_approval';
        if (approval.sig !== state.lastNotifiedApprovalSig && now - state.lastApprovalNotifyAt > 12_000) {
          const emitted = emitNotify(
            'approval',
            'Antigravity 等待你的确认',
            `检测到待操作确认项（${approval.label}），请切换窗口处理。`,
            'kupa-task-approval'
          );
          // 仅在实际向后台窗口发出提示后登记去重，前台看过后切走仍可正常提醒
          if (emitted) {
            state.lastNotifiedApprovalSig = approval.sig;
            state.lastApprovalNotifyAt = now;
          }
        }
        return;
      }

      if (runningNow) {
        if (state.phase !== 'running') {
          state.phase = 'running';
          if (!state.runningSince) state.runningSince = now;
        }
        state.lastNotifiedApprovalSig = '';
        return;
      }

      // 既无取消按钮也无审批卡
      if (state.phase === 'running') {
        const elapsed = state.runningSince > 0 ? now - state.runningSince : 0;
        state.phase = 'idle';
        state.runningSince = 0;

        const minMs = getMinDurationMs();
        if (elapsed >= minMs && now - state.lastDoneNotifyAt > 5000) {
          const emitted = emitNotify(
            'done',
            'Antigravity 任务已完成',
            `耗时 ${formatDurationBrief(elapsed)}，可以回来查看结果了。`,
            'kupa-task-done'
          );
          if (emitted) {
            state.lastDoneNotifyAt = now;
          }
        }
      } else {
        state.phase = 'idle';
        state.runningSince = 0;
        state.lastNotifiedApprovalSig = '';
      }
    }

    function scheduleEvaluate(delayMs = 280) {
      if (state.checkTimer) return;
      state.checkTimer = setTimeout(() => {
        state.checkTimer = null;
        evaluateState();
      }, delayMs);
    }

    const unlockAudio = () => {
      try {
        getAudioCtx();
      } catch {}
    };
    window.addEventListener('pointerdown', unlockAudio, { passive: true, capture: true });
    window.addEventListener('keydown', unlockAudio, { passive: true, capture: true });

    state.observer = new MutationObserver(() => scheduleEvaluate(300));
    const rootTarget = document.body || document.documentElement;
    if (rootTarget) {
      state.observer.observe(rootTarget, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled', 'hidden', 'style', 'class', 'data-testid', 'role'],
      });
    }
    state.pollTimer = setInterval(evaluateState, 2000);
    evaluateState();

    function destroy() {
      if (state.checkTimer) {
        clearTimeout(state.checkTimer);
        state.checkTimer = null;
      }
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
