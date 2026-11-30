/**
 * Kupa CN Toolkit — Zero-app.asar Completed-Turn Process Auto-Fold (CDP Runtime).
 *
 * - Scopes turn detection strictly per `[data-testid="conversation-view"]` pane (split-view safe).
 * - Leaves actively streaming / working / approval-waiting / error-interrupted turns 100% untouched.
 * - Uses an explicit work-container whitelist so code blocks, artifact cards, or alerts are NEVER
 *   misclassified as collapsible process steps.
 * - Once a multi-step turn completes, automatically folds upper process nodes into a borderless
 *   Antigravity-native toggle row (`执行过程 · 16 分钟 · 3 段工作 ›`), while preserving and docking
 *   the native step-plan chip & checklist card (`[data-testid="step-plan-chip"]` / `[data-testid="step-plan"]`)
 *   cleanly BELOW the final reply via pure CSS flexbox `order` (zero React DOM reparenting).
 * - Zero-reload hot-toggle via `window.__kupaFeatures.processFold` and `window.__agProcessFoldDestroy()`.
 */
(() => {
  'use strict';

  try {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    if (document.getElementById('card-desktop-mount') && !window.__kupadeskPanelEmbedded) return;

    function isProcessFoldEnabled() {
      if (window.__kupaFeatures && typeof window.__kupaFeatures.processFold === 'boolean') {
        return window.__kupaFeatures.processFold;
      }
      return true;
    }

    if (window.__agProcessFoldInstalled) {
      if (!isProcessFoldEnabled() && typeof window.__agProcessFoldDestroy === 'function') {
        window.__agProcessFoldDestroy();
      }
      return;
    }
    if (!isProcessFoldEnabled()) return;
    window.__agProcessFoldInstalled = true;

    const STYLE_ID = 'kupa-process-fold-style';
    const BAR_ATTR = 'data-kupa-pf-bar';
    const WORKING_H6_RE = /(?:处理中|思考中|工作中|working|running|thinking|generating|in\s+progress)/i;
    const COMPLETED_H6_RE = /(?:智能体回复|智能体响应|agent\s+response|agent\s+said|assistant\s+response)/i;
    const DURATION_BTN_RE = /^(?:思考了|已思考|工作了|Thought\s+for|Thinking\s+for|Worked\s+for|Stopped\s+after|在\s*.+\s*后停止)/i;
    const WORK_ONLY_BTN_RE = /^(?:工作了|Worked\s+for)/i;
    const BG_TASK_DONE_BTN_RE = /(?:\b(?:finished|completed)|已完成)\s*[›>❯v]?$/i;
    const STOPPED_BTN_RE = /^(?:Stopped\s+after|在\s*.+\s*后停止)/i;
    const WORK_BLOCK_SELECTOR = [
      '[data-testid="worked-for-collapsible"]',
      '[data-testid="tool-group-collapsible"]',
      '[data-testid="progress-updates-collapsible"]',
      '[data-testid*="background-task"]',
      '[data-testid*="command-status"]',
      '[data-step-rows]',
    ].join(', ');
    const WORK_EXCLUDE_SELECTOR = 'pre, [data-testid="planner-response-text"], [role="alert"], [data-testid*="error"]';
    const ACTIVE_IN_TURN_SELECTOR = [
      '[data-testid="status-task-running"]',
      '[data-testid="subagent-stop"]',
      '[data-testid="status-loading-spinner"]',
      '[data-testid="agent-loading"]',
    ].join(', ');
    const PENDING_PROMPT_SELECTOR = [
      '[role="dialog"]',
      '[role="alertdialog"]',
      '[data-testid*="approval"]',
      '[data-testid*="permission"]',
      '[data-testid*="question"]',
      '[data-testid*="confirm"]',
    ].join(', ');
    const KUPA_OWN_HOST_SELECTOR =
      window.__kupaRuntime?.OWN_HOST_SELECTOR ||
      [
        '[data-kupa-own="1"]',
        '#kupadesk-float-host',
        '#kupadesk-toast-host',
        '[data-kupadesk-topbar]',
        '#kupa-quota-popover-host',
        '#ag-ctx-card-portal',
        '[data-kupa-quota-badge]',
        '[data-ag-ctx-role]',
        '[data-kupa-prompt-ghost="1"]',
        '[data-kd-thought-trans="1"]',
        '[data-kd-thought-ctrl="1"]',
        '[data-kd-thought-menu="1"]',
      ].join(', ');
    const NOISE_MUTATION_SELECTOR = [
      '[data-testid="agent-input-box"]',
      '[data-lexical-editor="true"]',
      '.monaco-editor',
      '[contenteditable="true"]',
      KUPA_OWN_HOST_SELECTOR,
    ].join(', ');
    const RELEVANT_ATTR_TARGET_SELECTOR = [
      '[data-testid="agent-response"]',
      '[data-testid="input-cancel-button"]',
      PENDING_PROMPT_SELECTOR,
    ].join(', ');
    const MEDIA_DELIVERY_SELECTOR =
      'img, picture, svg, canvas, video, iframe, pre, code, table, [data-testid*="card"], [data-testid*="artifact"]';

    const STYLE_CSS = `
/* 容器启用弹性列布局以支持纯 CSS order 无损重排，绝不搬移任何 React DOM 节点 */
[data-step-list="true"][data-kupa-folded] {
  display: flex !important;
  flex-direction: column !important;
}
/* 顶部折叠行：完全对齐 Antigravity 原生「思考了 / 工作了」无框透明按钮风格 */
.kupa-pf-bar {
  order: 0;
  display: flex;
  align-items: center;
  margin: 0 0 2px 0;
  padding: 0;
  user-select: none;
  font-family: "Google Sans Flex", "Google Sans", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
.kupa-pf-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  min-height: 32px;
  padding: 4px 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--muted-foreground, #87888f);
  font: inherit;
  font-size: 14px;
  line-height: 20px;
  font-weight: 350;
  font-variation-settings: "ROND" 0, "slnt" 0, "wdth" 92;
  font-variant-numeric: tabular-nums;
  text-align: left;
  cursor: pointer;
  transition: background-color 150ms ease, color 150ms ease, opacity 150ms ease;
}
.kupa-pf-btn:hover {
  background: var(--muted, color-mix(in srgb, var(--foreground, currentColor) 6%, transparent));
  color: var(--foreground, inherit);
}
.kupa-pf-btn:focus-visible {
  outline: 2px solid var(--ring, #60a5fa);
  outline-offset: 2px;
}
.kupa-pf-label {
  white-space: nowrap;
}
.kupa-pf-meta {
  opacity: 0.85;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.kupa-pf-chevron {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  opacity: 0.72;
  transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1), opacity 150ms ease;
}
.kupa-pf-btn:hover .kupa-pf-chevron {
  opacity: 0.95;
}
.kupa-pf-btn[aria-expanded="true"] .kupa-pf-chevron {
  transform: rotate(90deg);
}
/* 折叠态：纯 CSS 隐藏普通过程节点 */
[data-step-list="true"][data-kupa-folded="true"] > [data-kupa-step-role="process"] {
  display: none !important;
}
/* 展开态：所有过程节点（含步骤卡宿主）按原时间顺序归位上方，配极细左侧时间轴线 */
[data-step-list="true"][data-kupa-folded="false"] > [data-kupa-step-role="process"],
[data-step-list="true"][data-kupa-folded="false"] > [data-kupa-step-role="process-with-plan"] {
  order: 1;
  position: relative;
  margin-left: 10px !important;
  padding-left: 14px !important;
  border-left: 1.5px solid color-mix(in srgb, var(--foreground, currentColor) 12%, transparent);
  opacity: 0.76;
  transition: opacity 150ms ease, border-color 150ms ease;
}
[data-step-list="true"][data-kupa-folded="false"] > [data-kupa-step-role="process"]:hover,
[data-step-list="true"][data-kupa-folded="false"] > [data-kupa-step-role="process-with-plan"]:hover {
  opacity: 1;
  border-left-color: color-mix(in srgb, var(--foreground, currentColor) 24%, transparent);
}
/* 最终回复居中层（order: 2）：折叠态清爽紧跟原生折叠行，展开态顶部加柔和分隔线明确分界 */
[data-step-list="true"][data-kupa-folded] > [data-kupa-step-role="final"],
[data-step-list="true"][data-kupa-folded] > [data-kupa-step-role="final-cont"] {
  order: 2;
}
[data-step-list="true"][data-kupa-folded="true"] > [data-kupa-step-role="final"] {
  margin-top: 2px !important;
}
[data-step-list="true"][data-kupa-folded="false"] > [data-kupa-step-role="final"],
[data-step-list="true"] > [data-kupa-step-role="final-sep"] {
  margin-top: 10px !important;
  padding-top: 12px !important;
  border-top: 1px solid color-mix(in srgb, var(--foreground, currentColor) 11%, transparent);
}
/* 含步骤进度卡的宿主节点：折叠态下通过 CSS order 无损移至最终回复下方，仅展示原生的步骤胶囊与步骤清单卡 */
[data-step-list="true"][data-kupa-folded="true"] > [data-kupa-step-role="process-with-plan"] {
  order: 3;
  margin-top: 8px !important;
}
[data-step-list="true"][data-kupa-folded="true"] > [data-kupa-step-role="process-with-plan"] > :not([data-testid="step-plan"]):not(:has([data-testid="step-plan-chip"])) {
  display: none !important;
}
[data-step-list="true"][data-kupa-folded="true"] > [data-kupa-step-role="process-with-plan"] [data-testid="worked-for-collapsible"] {
  display: none !important;
}
[data-step-list="true"][data-kupa-folded="true"] > [data-kupa-step-role="process-with-plan"] [data-testid="step-plan-chip"] {
  margin-left: 8px;
}
@media (prefers-reduced-motion: reduce) {
  .kupa-pf-btn,
  .kupa-pf-chevron,
  [data-step-list="true"][data-kupa-folded="false"] > [data-kupa-step-role="process"],
  [data-step-list="true"][data-kupa-folded="false"] > [data-kupa-step-role="process-with-plan"] {
    transition: none !important;
  }
}
`;

    function ensureStyle() {
      if (document.getElementById(STYLE_ID)) return;
      const st = document.createElement('style');
      st.id = STYLE_ID;
      st.textContent = STYLE_CSS;
      (document.head || document.documentElement).appendChild(st);
    }

    function isVisibleEl(el) {
      if (window.__kupaRuntime && typeof window.__kupaRuntime.isVisible === 'function') {
        return window.__kupaRuntime.isVisible(el);
      }
      if (!el || !el.isConnected) return false;
      try {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      } catch {
        return false;
      }
    }

    function parseDurationSeconds(rawText) {
      const text = String(rawText || '').trim();
      if (!text) return 0;
      let sec = 0;
      const hMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:小时|hours?|hrs?|h)(?![a-z])/i);
      const mMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:分钟|分|minutes?|mins?|m)(?![a-z])/i);
      const msMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:毫秒|ms)(?![a-z])/i);
      const sMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:秒钟|秒|seconds?|secs?|s)(?![a-z])/i);
      if (hMatch) sec += Number(hMatch[1]) * 3600;
      if (mMatch) sec += Number(mMatch[1]) * 60;
      if (sMatch) sec += Number(sMatch[1]);
      if (msMatch) sec += Number(msMatch[1]) / 1000;
      if (sec === 0 && /(?:<\s*1\s*(?:秒|s)|less\s+than\s+a\s+second|不到\s*1\s*秒)/i.test(text)) {
        sec = 1;
      }
      return Number.isFinite(sec) ? sec : 0;
    }

    function formatTotalDuration(totalSec) {
      const raw = Number(totalSec) || 0;
      if (raw <= 0) return '';
      const s = raw < 1 ? 1 : Math.round(raw);
      if (s < 60) return `${s} 秒`;
      if (s < 300) {
        const min = Math.floor(s / 60);
        const rem = s % 60;
        return rem > 0 ? `${min} 分 ${rem} 秒` : `${min} 分钟`;
      }
      if (s < 3600) {
        return `${Math.round(s / 60)} 分钟`;
      }
      const hr = Math.floor(s / 3600);
      const remMin = Math.round((s % 3600) / 60);
      return remMin > 0 ? `${hr} 小时 ${remMin} 分` : `${hr} 小时`;
    }

    function isWorkBlockNode(el) {
      if (!el || el.nodeType !== 1) return false;
      // 严防把代码块、产物卡、正文响应或错误警告误判为可收纳工作块
      if (el.matches(WORK_EXCLUDE_SELECTOR) || el.querySelector(WORK_EXCLUDE_SELECTOR)) {
        return false;
      }
      if (el.querySelector(WORK_BLOCK_SELECTOR)) return true;
      const btns = el.querySelectorAll('button');
      if (!el.hasAttribute('data-step-index')) {
        for (const btn of btns) {
          const txt = String(btn.textContent || '').replace(/\s+/g, ' ').trim();
          if (WORK_ONLY_BTN_RE.test(txt)) return true;
        }
      }
      // 识别后台任务完成折叠行（如「打包并安装 ... finished ›」），严禁误伤含正文段落的回复块
      if (btns.length > 0 && !el.querySelector('p')) {
        const elText = String(el.textContent || '').replace(/\s+/g, ' ').trim();
        for (const btn of btns) {
          const txt = String(btn.textContent || '').replace(/\s+/g, ' ').trim();
          if (txt && BG_TASK_DONE_BTN_RE.test(txt) && (btn.hasAttribute('aria-expanded') || txt === elText)) {
            return true;
          }
        }
      }
      return false;
    }

    function hasStepPlanInNode(el) {
      if (!el || el.nodeType !== 1) return false;
      return Boolean(el.querySelector('[data-testid="step-plan-chip"], [data-testid="step-plan"]'));
    }

    function hasErrorOrStoppedInNodes(nodes) {
      for (const el of nodes) {
        if (!el || el.nodeType !== 1) continue;
        if (el.matches('[role="alert"], [data-testid*="error"]') && isVisibleEl(el)) return true;
        const alerts = el.querySelectorAll('[role="alert"], [data-testid*="error"]');
        for (const a of alerts) {
          if (isVisibleEl(a)) return true;
        }
        const btns = el.querySelectorAll('button');
        for (const b of btns) {
          const txt = String(b.textContent || '').replace(/\s+/g, ' ').trim();
          if (STOPPED_BTN_RE.test(txt)) return true;
        }
      }
      return false;
    }

    function hasSubstantiveContent(el) {
      if (!el || el.nodeType !== 1) return false;
      try {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      } catch {}
      if (String(el.textContent || '').replace(/\s+/g, ' ').trim().length > 0) return true;
      return Boolean(el.querySelector(MEDIA_DELIVERY_SELECTOR));
    }

    function summarizeProcessNodes(processNodes) {
      let totalSeconds = 0;
      let workCount = 0;

      for (const node of processNodes) {
        if (isWorkBlockNode(node)) {
          workCount++;
        }
        const btns = node.querySelectorAll('button');
        for (const btn of btns) {
          if (btn.matches('[data-testid="step-plan-chip"]')) continue;
          const txt = String(btn.textContent || '').replace(/\s+/g, ' ').trim();
          if (btn.matches('[data-testid="worked-for-collapsible"]') || DURATION_BTN_RE.test(txt)) {
            totalSeconds += parseDurationSeconds(txt);
          }
        }
      }

      const parts = [];
      const durText = formatTotalDuration(totalSeconds);
      if (durText) parts.push(durText);
      if (workCount > 1) parts.push(`${workCount} 段工作`);

      return {
        totalSeconds,
        workCount,
        metaText: parts.join(' · '),
      };
    }

    function hasVisibleCancelInScope(scopeEl) {
      if (!scopeEl || typeof scopeEl.querySelectorAll !== 'function') return false;
      const btns = scopeEl.querySelectorAll('[data-testid="input-cancel-button"]');
      for (const b of btns) {
        if (isVisibleEl(b)) return true;
      }
      return false;
    }

    function isPendingApprovalDialog(el) {
      if (!el || el.nodeType !== 1) return false;
      const role = el.getAttribute('role');
      if (role === 'alertdialog') return true;
      // 严防把 BaseUI / Radix 非模态悬停气泡（如「后台任务」、模型/权限浮层、工具提示等）误判为阻塞审批弹窗
      if (el.hasAttribute('data-side') || el.hasAttribute('data-align')) return false;
      if (role === 'dialog') {
        if (el.getAttribute('aria-modal') !== 'true') return false;
        const tid = String(el.getAttribute('data-testid') || '');
        if (/(?:approval|permission|question|confirm)/i.test(tid)) return true;
        return Boolean(
          el.querySelector(
            '[data-testid*="approval"], [data-testid*="permission"], [data-testid*="question"], [data-testid*="confirm"]'
          )
        );
      }
      return true;
    }

    function hasVisiblePendingPromptInScope(scopeEl) {
      if (!scopeEl || typeof scopeEl.querySelectorAll !== 'function') return false;
      const nodes = scopeEl.querySelectorAll(PENDING_PROMPT_SELECTOR);
      for (const n of nodes) {
        if (!isVisibleEl(n)) continue;
        if (n.closest(KUPA_OWN_HOST_SELECTOR)) continue;
        // 排除输入栏内原生按钮（如 permissions-selector-trigger「极速」权限选择器）及孤立非容器按钮
        if (n.tagName === 'BUTTON' || n.closest('[data-testid="agent-input-box"]')) continue;
        if (!isPendingApprovalDialog(n)) continue;
        if (!n.matches('[role="dialog"], [role="alertdialog"]') && !n.querySelector('button')) continue;
        return true;
      }
      return false;
    }

    function hasGlobalPortalDialog() {
      const dialogs = document.querySelectorAll('[role="alertdialog"], [role="dialog"][aria-modal="true"]');
      for (const d of dialogs) {
        if (!isVisibleEl(d)) continue;
        if (d.closest(KUPA_OWN_HOST_SELECTOR)) continue;
        if (d.closest('[data-testid="conversation-view"]')) continue;
        if (!isPendingApprovalDialog(d)) continue;
        return true;
      }
      return false;
    }

    function isTurnComplete(resp, isLastResp, paneCancelVisible, paneHasPendingPrompt, globalDialogVisible) {
      if (!resp || !resp.isConnected) return false;
      const h6 = resp.querySelector(':scope > h6');
      const h6Text = String(h6?.textContent || '').trim();
      if (h6Text && WORKING_H6_RE.test(h6Text)) return false;

      if (isLastResp && (paneCancelVisible || paneHasPendingPrompt || globalDialogVisible)) return false;

      const activeNodes = resp.querySelectorAll(ACTIVE_IN_TURN_SELECTOR);
      for (const n of activeNodes) {
        if (isVisibleEl(n)) return false;
      }
      if (hasVisiblePendingPromptInScope(resp)) return false;

      const hasFooter = Boolean(resp.nextElementSibling && resp.nextElementSibling.tagName === 'FIELDSET');
      if (hasFooter) return true;

      if (h6Text && COMPLETED_H6_RE.test(h6Text) && !isLastResp) return true;
      return false;
    }

    const userPrefMap = new WeakMap(); // stepList -> { folded: boolean, turnKey: string }
    const state = {
      observer: null,
      unsubFeatures: null,
      scanTimer: null,
      settlePollTimer: null,
      bodyWaitTimer: null,
      destroyed: false,
    };

    function computeTurnKey(realChildren) {
      for (const el of realChildren) {
        const idx = el.getAttribute('data-step-index');
        if (idx) return `step:${idx}`;
      }
      const first = realChildren[0];
      return first ? `len:${realChildren.length}:${String(first.textContent || '').trim().slice(0, 24)}` : '';
    }

    function clearTurnFolding(stepList, { resetUserPref = false } = {}) {
      if (!stepList) return;
      if (resetUserPref) userPrefMap.delete(stepList);
      const existingBar = stepList.querySelector(`:scope > [${BAR_ATTR}="1"]`);
      if (existingBar) existingBar.remove();
      if (stepList.hasAttribute('data-kupa-folded')) {
        stepList.removeAttribute('data-kupa-folded');
      }
      for (const child of Array.from(stepList.children)) {
        if (child.hasAttribute('data-kupa-step-role')) {
          child.removeAttribute('data-kupa-step-role');
        }
      }
    }

    function createToggleBar(stepList) {
      const bar = document.createElement('div');
      bar.className = 'kupa-pf-bar';
      bar.setAttribute(BAR_ATTR, '1');
      if (window.__kupaRuntime?.markOwnHost) {
        window.__kupaRuntime.markOwnHost(bar);
      } else {
        bar.setAttribute('data-kupa-own', '1');
        bar.setAttribute('data-ag-localization-skip', 'true');
      }
      bar.setAttribute('data-find-ignore', 'true');

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'kupa-pf-btn';
      btn.setAttribute('aria-expanded', 'false');

      const labelSpan = document.createElement('span');
      labelSpan.className = 'kupa-pf-label';
      labelSpan.textContent = '执行过程';

      const metaSpan = document.createElement('span');
      metaSpan.className = 'kupa-pf-meta';

      // 与 Antigravity 原生 worked-for-collapsible 一致的后置细尖角箭头
      const chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      chevron.setAttribute('class', 'kupa-pf-chevron');
      chevron.setAttribute('viewBox', '0 0 16 16');
      chevron.setAttribute('fill', 'none');
      chevron.setAttribute('stroke', 'currentColor');
      chevron.setAttribute('stroke-width', '1.6');
      chevron.setAttribute('stroke-linecap', 'round');
      chevron.setAttribute('stroke-linejoin', 'round');
      chevron.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'M6 4l4 4-4 4');
      chevron.appendChild(path);

      btn.appendChild(labelSpan);
      btn.appendChild(metaSpan);
      btn.appendChild(chevron);
      bar.appendChild(btn);

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const curFolded = stepList.getAttribute('data-kupa-folded') !== 'false';
        const nextFolded = !curFolded;
        const prev = userPrefMap.get(stepList);
        const turnKey = prev?.turnKey || bar.dataset.kupaPfTurnKey || '';
        userPrefMap.set(stepList, { folded: nextFolded, turnKey });
        const curMeta = bar.dataset.kupaPfMeta || '';
        applyBarVisual(bar, stepList, nextFolded, { metaText: curMeta });
      });

      return bar;
    }

    function applyBarVisual(bar, stepList, folded, summary) {
      const btn = bar.querySelector('.kupa-pf-btn');
      if (!btn) return;
      const nextFoldedStr = folded ? 'true' : 'false';
      if (stepList.getAttribute('data-kupa-folded') !== nextFoldedStr) {
        stepList.setAttribute('data-kupa-folded', nextFoldedStr);
      }
      const nextExpanded = folded ? 'false' : 'true';
      if (btn.getAttribute('aria-expanded') !== nextExpanded) {
        btn.setAttribute('aria-expanded', nextExpanded);
      }
      btn.title = folded ? '点击展开本轮思考与工具执行过程' : '点击收起本轮执行过程';

      if (summary) {
        const sig = `${folded ? '1' : '0'}|${summary.metaText}`;
        if (bar.dataset.kupaPfSig === sig) return;
        bar.dataset.kupaPfSig = sig;
        bar.dataset.kupaPfMeta = summary.metaText;

        const metaEl = btn.querySelector('.kupa-pf-meta');
        if (metaEl) {
          metaEl.textContent = summary.metaText ? `· ${summary.metaText}` : '';
          metaEl.style.display = summary.metaText ? '' : 'none';
        }
      }
    }

    function processSingleResponse(resp, isLastResp, paneCancelVisible, paneHasPendingPrompt, globalDialogVisible) {
      const stepList = resp.querySelector(':scope > [data-step-list="true"]');
      if (!stepList) return { active: false };

      if (!isTurnComplete(resp, isLastResp, paneCancelVisible, paneHasPendingPrompt, globalDialogVisible)) {
        clearTurnFolding(stepList, { resetUserPref: true });
        return { active: true };
      }

      const realChildren = Array.from(stepList.children).filter((el) => !el.hasAttribute(BAR_ATTR));
      let lastWorkIdx = -1;
      for (let i = 0; i < realChildren.length; i++) {
        if (isWorkBlockNode(realChildren[i])) {
          lastWorkIdx = i;
        }
      }

      if (lastWorkIdx < 0 || lastWorkIdx >= realChildren.length - 1) {
        clearTurnFolding(stepList);
        return { active: false };
      }

      const processNodes = realChildren.slice(0, lastWorkIdx + 1);
      const finalNodes = realChildren.slice(lastWorkIdx + 1);
      const hasNonEmptyFinal = finalNodes.some((el) => hasSubstantiveContent(el));
      if (!hasNonEmptyFinal) {
        clearTurnFolding(stepList);
        return { active: false };
      }

      // 若过程区包含报错提示或中途被停止记录，绝不自动隐藏异常上下文
      if (hasErrorOrStoppedInNodes(processNodes)) {
        clearTurnFolding(stepList);
        return { active: false };
      }

      // 定位最后一个包含步骤进度卡/胶囊的过程节点，折叠态下将其步骤卡无损保留在最终回复下方
      let planHostNode = null;
      for (let i = processNodes.length - 1; i >= 0; i--) {
        if (hasStepPlanInNode(processNodes[i])) {
          planHostNode = processNodes[i];
          break;
        }
      }

      // 若过程区只有单个原生的“工作了 X 秒”折叠行且无进度步骤卡，避免二次套娃折叠，仅补细分隔线
      if (processNodes.length === 1 && !planHostNode) {
        const existingBar = stepList.querySelector(`:scope > [${BAR_ATTR}="1"]`);
        if (existingBar) existingBar.remove();
        if (stepList.hasAttribute('data-kupa-folded')) {
          stepList.removeAttribute('data-kupa-folded');
        }
        for (const el of processNodes) {
          if (el.hasAttribute('data-kupa-step-role')) el.removeAttribute('data-kupa-step-role');
        }
        for (let i = 0; i < finalNodes.length; i++) {
          const wantRole = i === 0 ? 'final-sep' : '';
          if (wantRole) {
            if (finalNodes[i].getAttribute('data-kupa-step-role') !== wantRole) {
              finalNodes[i].setAttribute('data-kupa-step-role', wantRole);
            }
          } else if (finalNodes[i].hasAttribute('data-kupa-step-role')) {
            finalNodes[i].removeAttribute('data-kupa-step-role');
          }
        }
        return { active: false };
      }

      for (const el of processNodes) {
        const wantRole = el === planHostNode ? 'process-with-plan' : 'process';
        if (el.getAttribute('data-kupa-step-role') !== wantRole) {
          el.setAttribute('data-kupa-step-role', wantRole);
        }
      }
      for (let i = 0; i < finalNodes.length; i++) {
        const wantRole = i === 0 ? 'final' : 'final-cont';
        if (finalNodes[i].getAttribute('data-kupa-step-role') !== wantRole) {
          finalNodes[i].setAttribute('data-kupa-step-role', wantRole);
        }
      }

      const turnKey = computeTurnKey(realChildren);
      let pref = userPrefMap.get(stepList);
      if (pref && pref.turnKey && turnKey && pref.turnKey !== turnKey) {
        // 虚拟列表复用 stepList DOM 节点时重置旧会话的手动展开偏好
        userPrefMap.delete(stepList);
        pref = undefined;
      }

      let bar = stepList.querySelector(`:scope > [${BAR_ATTR}="1"]`);
      if (!bar) {
        bar = createToggleBar(stepList);
        stepList.insertBefore(bar, stepList.firstChild);
      } else if (stepList.firstElementChild !== bar) {
        stepList.insertBefore(bar, stepList.firstChild);
      }
      if (turnKey) bar.dataset.kupaPfTurnKey = turnKey;

      const summary = summarizeProcessNodes(processNodes);
      const folded = pref ? pref.folded : true;
      applyBarVisual(bar, stepList, folded, summary);
      return { active: false };
    }

    function scanAll() {
      if (state.destroyed || !isProcessFoldEnabled()) return;
      ensureStyle();

      // 按 conversation-view 分屏隔离扫描，防止多栏分屏下末条回复与取消按钮互相串扰
      const panes = Array.from(document.querySelectorAll('[data-testid="conversation-view"]'));
      const scopes = panes.length > 0 ? panes : [document];
      const globalDialogVisible = hasGlobalPortalDialog();
      let hasActiveTurn = false;

      for (const scope of scopes) {
        const paneCancelVisible = hasVisibleCancelInScope(scope);
        const paneHasPendingPrompt = hasVisiblePendingPromptInScope(scope);
        if (paneCancelVisible || paneHasPendingPrompt) hasActiveTurn = true;
        const resps = Array.from(scope.querySelectorAll('[data-testid="agent-response"]'));
        for (let i = 0; i < resps.length; i++) {
          const res = processSingleResponse(
            resps[i],
            i === resps.length - 1,
            paneCancelVisible,
            paneHasPendingPrompt,
            globalDialogVisible
          );
          if (res.active) hasActiveTurn = true;
        }
      }

      if (hasActiveTurn) {
        if (!state.settlePollTimer) {
          state.settlePollTimer = setInterval(() => {
            if (state.destroyed) return;
            scanAll();
          }, 1200);
        }
      } else if (state.settlePollTimer) {
        clearInterval(state.settlePollTimer);
        state.settlePollTimer = null;
      }

      if (state.observer && typeof state.observer.takeRecords === 'function') {
        try {
          state.observer.takeRecords();
        } catch {}
      }
    }

    function scheduleScan() {
      if (state.destroyed || state.scanTimer) return;
      state.scanTimer = setTimeout(() => {
        state.scanTimer = null;
        scanAll();
      }, 80);
    }

    function isIgnoredMutationRecord(r) {
      if (!r) return true;
      if (r.type === 'attributes' && typeof r.attributeName === 'string' && r.attributeName.startsWith('data-kupa-')) {
        return true;
      }
      const targetEl = r.target && r.target.nodeType === 1 ? r.target : r.target?.parentElement;
      if (targetEl) {
        if (targetEl.id === STYLE_ID || targetEl.closest?.(`[${BAR_ATTR}="1"]`)) return true;
        if (targetEl.closest?.(NOISE_MUTATION_SELECTOR)) return true;
      }
      if (r.type === 'characterData') {
        // 文本原地变更仅关注 agent-response 内部（如 h6 状态切换、汉化原地更新耗时文案）
        return !(targetEl && targetEl.closest?.('[data-testid="agent-response"]'));
      }
      if (r.type === 'attributes') {
        // 属性变更仅关注回复区、取消按钮与审批确认框显隐切换
        return !(targetEl && targetEl.closest?.(RELEVANT_ATTR_TARGET_SELECTOR));
      }
      if (r.type === 'childList') {
        const touched = [...Array.from(r.addedNodes || []), ...Array.from(r.removedNodes || [])];
        if (
          touched.length > 0 &&
          touched.every(
            (n) =>
              n &&
              n.nodeType === 1 &&
              (n.id === STYLE_ID ||
                n.hasAttribute?.(BAR_ATTR) ||
                n.getAttribute?.('role') === 'tooltip' ||
                n.hasAttribute?.('data-side') ||
                (n.getAttribute?.('role') === 'dialog' && !isPendingApprovalDialog(n)))
          )
        ) {
          return true;
        }
      }
      return false;
    }

    function hasNewTurnNodes(records) {
      for (const r of records) {
        if (!r || r.type !== 'childList' || !r.addedNodes || r.addedNodes.length === 0) continue;
        for (const n of r.addedNodes) {
          if (!n || n.nodeType !== 1) continue;
          if (
            n.matches?.('[data-testid="agent-response"], [data-testid="conversation-view"], [data-step-list="true"]') ||
            n.querySelector?.('[data-testid="agent-response"], [data-step-list="true"]')
          ) {
            return true;
          }
        }
      }
      return false;
    }

    function destroy() {
      if (state.destroyed) return;
      state.destroyed = true;
      if (state.scanTimer) {
        clearTimeout(state.scanTimer);
        state.scanTimer = null;
      }
      if (state.settlePollTimer) {
        clearInterval(state.settlePollTimer);
        state.settlePollTimer = null;
      }
      if (state.bodyWaitTimer) {
        clearTimeout(state.bodyWaitTimer);
        state.bodyWaitTimer = null;
      }
      if (state.observer) {
        try {
          state.observer.disconnect();
        } catch {}
        state.observer = null;
      }
      if (typeof state.unsubFeatures === 'function') {
        try {
          state.unsubFeatures();
        } catch {}
        state.unsubFeatures = null;
      }
      try {
        document.getElementById(STYLE_ID)?.remove();
        for (const stepList of Array.from(document.querySelectorAll('[data-step-list="true"]'))) {
          clearTurnFolding(stepList, { resetUserPref: true });
        }
        for (const bar of Array.from(document.querySelectorAll(`[${BAR_ATTR}="1"]`))) {
          bar.remove();
        }
      } catch {}
      window.__agProcessFoldInstalled = false;
      delete window.__agProcessFoldDestroy;
      delete window.__agProcessFoldScan;
    }

    window.__agProcessFoldDestroy = destroy;
    window.__agProcessFoldScan = scanAll;

    if (typeof window.__kupaOnFeaturesChange === 'function') {
      state.unsubFeatures = window.__kupaOnFeaturesChange((features) => {
        if (features && features.processFold === false) {
          destroy();
        }
      });
    }

    const start = () => {
      if (state.destroyed || !document.body) return;
      scanAll();
      state.observer = new MutationObserver((records) => {
        if (state.destroyed) return;
        let relevant = false;
        for (const r of records) {
          if (!isIgnoredMutationRecord(r)) {
            relevant = true;
            break;
          }
        }
        if (!relevant) return;
        // 切换对话或加载历史回复块时在浏览器首次 Paint 前的微任务内同步完成折叠标记，消除 80ms 先展开后猛跳闪回
        if (hasNewTurnNodes(records)) {
          if (state.scanTimer) {
            clearTimeout(state.scanTimer);
            state.scanTimer = null;
          }
          scanAll();
          return;
        }
        scheduleScan();
      });
      state.observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'hidden', 'aria-expanded', 'disabled'],
        characterData: true,
      });
    };

    let bodyWaitTries = 0;
    const waitForBody = () => {
      if (state.destroyed) return;
      if (document.body) {
        start();
        return;
      }
      if (bodyWaitTries++ < 200) {
        state.bodyWaitTimer = setTimeout(waitForBody, 25);
      }
    };

    if (document.body) {
      start();
    } else if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', waitForBody, { once: true });
      waitForBody();
    } else {
      waitForBody();
    }
  } catch {
    // 绝不因收纳增强异常影响 Antigravity 主窗口交互
  }
})();
