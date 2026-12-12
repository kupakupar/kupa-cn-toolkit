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
      ].join(', ');
    const NOISE_MUTATION_SELECTOR = [
      '[data-lexical-editor="true"]',
      '.monaco-editor',
      '[contenteditable="true"]',
      KUPA_OWN_HOST_SELECTOR,
    ].join(', ');
    const MEDIA_DELIVERY_SELECTOR =
      'img, picture, svg, canvas, video, iframe, pre, code, table, [data-testid*="card"], [data-testid*="artifact"]';

    const STYLE_CSS = `
/* 容器启用弹性列布局以支持纯 CSS order 无损重排，绝不搬移任何 React DOM 节点；锁定宽度上限防止展开后右侧裁切 */
[data-step-list="true"][data-kupa-folded] {
  display: flex !important;
  flex-direction: column !important;
  min-width: 0 !important;
  max-width: 100% !important;
  box-sizing: border-box !important;
}
[data-step-list="true"][data-kupa-folded] > * {
  min-width: 0 !important;
  max-width: 100% !important;
  box-sizing: border-box !important;
}
/* 顶部折叠行：完全对齐 Antigravity 原生「思考了 / 工作了」无框透明按钮风格 */
.kupa-pf-bar {
  order: 0;
  display: flex;
  align-items: center;
  margin: 0 0 2px 0;
  padding: 0;
  user-select: none;
  font-family: var(--kupa-font, var(--font-family, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Google Sans Flex", "Segoe UI", "Microsoft YaHei UI", sans-serif));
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
  color: var(--kupa-muted, var(--muted-foreground, #989aa4));
  font: inherit;
  font-size: 14px;
  line-height: 20px;
  font-weight: 400;
  font-variant-numeric: tabular-nums;
  text-align: left;
  cursor: pointer;
  transition:
    background-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
    color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
    opacity var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1)),
    transform var(--kupa-dur-press, 90ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1));
}
.kupa-pf-btn:hover {
  background: var(--muted, color-mix(in srgb, var(--foreground, currentColor) 6%, transparent));
  color: var(--foreground, inherit);
}
.kupa-pf-btn:active {
  transform: scale(0.985);
}
.kupa-pf-btn:focus-visible {
  outline: 2px solid var(--kupa-primary, var(--ring, #2997ff));
  outline-offset: 2px;
}
.kupa-pf-label {
  white-space: nowrap;
}
.kupa-pf-meta {
  opacity: 0.94;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.kupa-pf-chevron {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  opacity: 0.72;
  transition:
    transform var(--kupa-dur-enter, 190ms) var(--kupa-ease-enter, cubic-bezier(0.22, 1, 0.36, 1)),
    opacity var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1));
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
  width: auto !important;
  min-width: 0 !important;
  max-width: calc(100% - 10px) !important;
  box-sizing: border-box !important;
  margin-left: 10px !important;
  padding-left: 14px !important;
  border-left: 1.5px solid color-mix(in srgb, var(--foreground, currentColor) 14%, transparent);
  opacity: 0.88;
  transition:
    opacity var(--kupa-dur-enter, 190ms) var(--kupa-ease-enter, cubic-bezier(0.22, 1, 0.36, 1)),
    border-color var(--kupa-dur-micro, 130ms) var(--kupa-ease-micro, cubic-bezier(0.2, 0, 0, 1));
  @starting-style {
    opacity: 0;
  }
}
[data-step-list="true"][data-kupa-folded="false"] > [data-kupa-step-role="process"] > div,
[data-step-list="true"][data-kupa-folded="false"] > [data-kupa-step-role="process-with-plan"] > div {
  min-width: 0 !important;
  max-width: 100% !important;
  box-sizing: border-box !important;
}
@media (prefers-contrast: more) {
  [data-step-list="true"][data-kupa-folded="false"] > [data-kupa-step-role="process"],
  [data-step-list="true"][data-kupa-folded="false"] > [data-kupa-step-role="process-with-plan"] {
    opacity: 1;
    border-left-color: color-mix(in srgb, var(--foreground, currentColor) 36%, transparent);
  }
}
@media (forced-colors: active) {
  .kupa-pf-btn { color: CanvasText; }
  [data-step-list="true"][data-kupa-folded="false"] > [data-kupa-step-role="process"],
  [data-step-list="true"][data-kupa-folded="false"] > [data-kupa-step-role="process-with-plan"] {
    opacity: 1;
    border-left-color: ButtonBorder;
  }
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
[data-step-list="true"][data-kupa-folded="true"] > [data-kupa-step-role="process-with-plan"] > [data-kupa-plan-hide="1"] {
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
    transition-duration: 0.01ms !important;
  }
  .kupa-pf-btn:active { transform: none !important; }
}
`;

    function ensureStyle() {
      window.__kupaRuntime?.ui?.ensureLightTokensStyle?.();
      if (document.getElementById(STYLE_ID)) return;
      const st = document.createElement('style');
      st.id = STYLE_ID;
      st.textContent = STYLE_CSS;
      (document.head || document.documentElement).appendChild(st);
    }

    function isVisibleEl(el) {
      if (!el || el.nodeType !== 1 || !el.isConnected) return false;
      if (el.hidden) return false;
      const st = el.style;
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) {
        return false;
      }
      try {
        if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
          return false;
        }
      } catch {}
      if (window.__kupaRuntime && typeof window.__kupaRuntime.isVisible === 'function') {
        return window.__kupaRuntime.isVisible(el);
      }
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

    const STEP_INSPECT_SELECTOR = [
      'pre',
      'button',
      '[role="alert"]',
      '[data-testid="planner-response-text"]',
      '[data-testid="worked-for-collapsible"]',
      '[data-testid="tool-group-collapsible"]',
      '[data-testid="progress-updates-collapsible"]',
      '[data-testid="mcp-tool-step"]',
      '[data-testid="run-command-step"]',
      '[data-testid="view-file-step"]',
      '[data-testid="browser-subagent-step"]',
      '[data-testid="step-plan-chip"]',
      '[data-testid="step-plan"]',
      '[data-testid*="error"]',
      '[data-testid*="background-task"]',
      '[data-testid*="command-status"]',
      '[data-step-rows]',
    ].join(', ');
    const WORK_MARKER_TESTIDS = new Set([
      'worked-for-collapsible',
      'tool-group-collapsible',
      'progress-updates-collapsible',
      'mcp-tool-step',
      'run-command-step',
      'view-file-step',
      'browser-subagent-step',
    ]);
    const TOOL_CONTAINER_SELECTOR = [
      '[data-testid="mcp-tool-step"]',
      '[data-testid="run-command-step"]',
      '[data-testid="view-file-step"]',
      '[data-testid="browser-subagent-step"]',
      '[data-testid="tool-group-collapsible"]',
      '[data-testid="worked-for-collapsible"]',
      '[data-testid="progress-updates-collapsible"]',
    ].join(', ');
    const AUTO_COLLAPSE_TOOL_SELECTOR = [
      '[data-testid="mcp-tool-step"]',
      '[data-testid="run-command-step"]',
    ].join(', ');
    const TOOL_APPROVAL_BTN_RE =
      /^(?:allow|approve|accept|confirm|deny|reject|run|always\s+allow|allow\s+once|allow\s+for\s+this\s+conversation|cancel|允许|始终允许|仅允许本次|批准|同意|确认|拒绝|运行|继续)$/i;
    const TOOL_ERROR_SELECTOR = [
      '[role="alert"]',
      '[data-testid*="error"]',
      '[data-testid*="failed"]',
      '.text-vscode-errorForeground',
      '.text-error',
      '.text-destructive',
    ].join(', ');
    const ACTIVE_IN_TURN_TESTIDS = new Set([
      'status-task-running',
      'subagent-stop',
      'status-loading-spinner',
      'agent-loading',
    ]);
    const NON_LAST_GUARD_SELECTOR = `${ACTIVE_IN_TURN_SELECTOR}, ${PENDING_PROMPT_SELECTOR}`;

    function inspectStepNode(el) {
      const info = {
        el,
        isWork: false,
        alerts: null,
        buttons: null,
        buttonTexts: null,
        hasStepPlan: false,
      };
      if (!el || el.nodeType !== 1) return info;

      let hasExcluded = false;
      let hasWorkMarker = false;
      let alerts = null;
      let buttons = null;

      const visit = (node, isSelf) => {
        const tag = node.tagName;
        const role = node.getAttribute('role');
        const tid = node.getAttribute('data-testid');
        if (tid === 'planner-response-text') {
          hasExcluded = true;
        } else if (tag === 'PRE') {
          const toolAncestor = node.closest ? node.closest(TOOL_CONTAINER_SELECTOR) : null;
          if (!toolAncestor || (toolAncestor !== el && !el.contains(toolAncestor))) {
            hasExcluded = true;
          }
        }
        if (role === 'alert' || (tid && tid.includes('error'))) {
          hasExcluded = true;
          if (!alerts) alerts = [];
          alerts.push(node);
        }
        if (tag === 'BUTTON') {
          if (!buttons) buttons = [];
          buttons.push(node);
        }
        if (
          (tid && (WORK_MARKER_TESTIDS.has(tid) || tid.includes('background-task') || tid.includes('command-status'))) ||
          (!isSelf && node.hasAttribute('data-step-rows'))
        ) {
          hasWorkMarker = true;
        }
        if (!isSelf && (tid === 'step-plan-chip' || tid === 'step-plan')) {
          info.hasStepPlan = true;
        }
      };

      visit(el, true);
      const matched = el.querySelectorAll(STEP_INSPECT_SELECTOR);
      for (let i = 0; i < matched.length; i++) {
        visit(matched[i], false);
      }

      info.alerts = alerts;
      info.buttons = buttons;

      // 严防把代码块、产物卡、正文响应或错误警告误判为可收纳工作块
      if (hasExcluded) {
        return info;
      }
      if (hasWorkMarker) {
        info.isWork = true;
        return info;
      }
      if (buttons && buttons.length > 0) {
        const btnTexts = new Array(buttons.length);
        const noStepIdx = !el.hasAttribute('data-step-index');
        let bgCandidateIdx = -1;
        for (let i = 0; i < buttons.length; i++) {
          const txt = String(buttons[i].textContent || '').replace(/\s+/g, ' ').trim();
          btnTexts[i] = txt;
          if (noStepIdx && WORK_ONLY_BTN_RE.test(txt)) {
            info.buttonTexts = btnTexts;
            info.isWork = true;
            return info;
          }
          if (bgCandidateIdx < 0 && txt && BG_TASK_DONE_BTN_RE.test(txt)) {
            bgCandidateIdx = i;
          }
        }
        info.buttonTexts = btnTexts;
        // 识别后台任务完成折叠行（如「打包并安装 ... finished ›」），仅命中候选按钮时再查 <p> 与延迟读取 el.textContent
        if (bgCandidateIdx >= 0 && !el.querySelector('p')) {
          let elText = null;
          for (let i = bgCandidateIdx; i < buttons.length; i++) {
            const txt = btnTexts[i];
            if (!txt || !BG_TASK_DONE_BTN_RE.test(txt)) continue;
            if (buttons[i].hasAttribute('aria-expanded')) {
              info.isWork = true;
              return info;
            }
            if (elText === null) {
              elText = String(el.textContent || '').replace(/\s+/g, ' ').trim();
            }
            if (txt === elText) {
              info.isWork = true;
              return info;
            }
          }
        }
      }
      return info;
    }

    function hasNonEmptyTextNode(root) {
      if (!root) return false;
      try {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode();
        while (node) {
          if (node.nodeValue && /\S/.test(node.nodeValue)) return true;
          node = walker.nextNode();
        }
        return false;
      } catch {
        return String(root.textContent || '').trim().length > 0;
      }
    }

    function getLeadingTextPrefix(root, maxLen) {
      if (!root) return '';
      try {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let out = '';
        let started = false;
        let node = walker.nextNode();
        while (node && out.length < maxLen) {
          let val = node.nodeValue || '';
          if (!started) {
            val = val.replace(/^\s+/, '');
            if (!val) {
              node = walker.nextNode();
              continue;
            }
            started = true;
          }
          out += val;
          node = walker.nextNode();
        }
        return out.slice(0, maxLen).trim();
      } catch {
        return String(root.textContent || '').trim().slice(0, maxLen);
      }
    }

    function hasSubstantiveContent(el) {
      if (!el || el.nodeType !== 1) return false;
      if (el.hidden || el.style?.display === 'none' || el.style?.visibility === 'hidden') return false;
      const hasText = hasNonEmptyTextNode(el);
      const hasMedia = !hasText && Boolean(el.querySelector(MEDIA_DELIVERY_SELECTOR));
      if (!hasText && !hasMedia) return false;
      try {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
      } catch {}
      return true;
    }

    function analyzeProcessNodesSinglePass(stepInfos, lastWorkIdx) {
      let totalSeconds = 0;
      let workCount = 0;

      for (let i = 0; i <= lastWorkIdx; i++) {
        const info = stepInfos[i];
        if (!info || !info.el) continue;
        if (info.alerts) {
          for (let j = 0; j < info.alerts.length; j++) {
            if (isVisibleEl(info.alerts[j])) return { aborted: true };
          }
        }
        if (info.isWork) {
          workCount++;
        }
        const btns = info.buttons;
        if (btns) {
          const cachedTexts = info.buttonTexts;
          for (let j = 0; j < btns.length; j++) {
            const btn = btns[j];
            const txt = cachedTexts && cachedTexts[j] !== undefined
              ? cachedTexts[j]
              : String(btn.textContent || '').replace(/\s+/g, ' ').trim();
            if (STOPPED_BTN_RE.test(txt)) return { aborted: true };
            const btid = btn.getAttribute('data-testid');
            if (btid === 'step-plan-chip') continue;
            if (btid === 'worked-for-collapsible' || DURATION_BTN_RE.test(txt)) {
              totalSeconds += parseDurationSeconds(txt);
            }
          }
        }
      }

      const parts = [];
      const durText = formatTotalDuration(totalSeconds);
      if (durText) parts.push(durText);
      if (workCount > 1) parts.push(`${workCount} 段工作`);

      return {
        aborted: false,
        summary: {
          totalSeconds,
          workCount,
          metaText: parts.join(' · '),
        },
      };
    }

    const paneCancelBtnMap = new WeakMap(); // scope -> Element | null
    let paneCancelBtnValid = new WeakSet(); // scope with valid <=1 cancel button cache

    function invalidateCancelCache(scopeEl) {
      if (!scopeEl || scopeEl === document) {
        paneCancelBtnValid = new WeakSet();
      } else {
        paneCancelBtnValid.delete(scopeEl);
      }
    }

    function hasVisibleCancelInScope(scopeEl) {
      if (!scopeEl || typeof scopeEl.querySelectorAll !== 'function') return false;
      if (paneCancelBtnValid.has(scopeEl)) {
        const cached = paneCancelBtnMap.get(scopeEl);
        if (!cached) return false;
        if (cached.isConnected && (scopeEl === document || scopeEl.contains(cached)) && cached.getAttribute('data-testid') === 'input-cancel-button') {
          return isVisibleEl(cached);
        }
        paneCancelBtnValid.delete(scopeEl);
      }
      const btns = scopeEl.querySelectorAll('[data-testid="input-cancel-button"]');
      if (btns.length === 0) {
        paneCancelBtnMap.set(scopeEl, null);
        paneCancelBtnValid.add(scopeEl);
        return false;
      }
      if (btns.length === 1) {
        paneCancelBtnMap.set(scopeEl, btns[0]);
        paneCancelBtnValid.add(scopeEl);
        return isVisibleEl(btns[0]);
      }
      paneCancelBtnMap.set(scopeEl, btns[0]);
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

    const PENDING_PROMPT_TID_RE = /(?:approval|permission|question|confirm)/i;
    const PENDING_WALK_SKIP_TAGS = new Set([
      'SVG',
      'PRE',
      'CODE',
      'SCRIPT',
      'STYLE',
      'FIELDSET',
      'HEADER',
      'BUTTON',
      'INPUT',
      'TEXTAREA',
      'IMG',
      'CANVAS',
      'VIDEO',
      'IFRAME',
    ]);

    function isVisiblePendingPromptElement(n, activeLastResp = null) {
      if (!n || n.nodeType !== 1) return false;
      if (n.tagName === 'BUTTON') return false;
      if (n.closest(KUPA_OWN_HOST_SELECTOR)) return false;
      if (n.closest('[data-testid="agent-input-box"]')) return false;
      if (activeLastResp) {
        const ownerResp = n.closest('[data-testid="agent-response"]');
        if (ownerResp && ownerResp !== activeLastResp) return false;
      }
      if (!isPendingApprovalDialog(n)) return false;
      if (!n.matches('[role="dialog"], [role="alertdialog"]') && !n.querySelector('button')) return false;
      return isVisibleEl(n);
    }

    function hasVisiblePendingPromptInTurn(turnEl) {
      if (!turnEl || typeof turnEl.querySelectorAll !== 'function') return false;
      const nodes = turnEl.querySelectorAll(PENDING_PROMPT_SELECTOR);
      for (const n of nodes) {
        if (isVisiblePendingPromptElement(n, null)) return true;
      }
      return false;
    }

    const PENDING_WALK_SKIP_TESTIDS = new Set([
      'agent-response',
      'agent-input-box',
      'user-message',
      'user-message-content',
      'user-query',
      'planner-response-text',
      'system-message-row',
      'changed-files-card-header',
      'turn-cards-container',
    ]);
    const KUPA_OWN_IDS = new Set([
      'kupadesk-float-host',
      'kupadesk-toast-host',
      'kupa-quota-popover-host',
      'ag-ctx-card-portal',
      '__ag-file-reveal-menu-host',
    ]);

    function isKupaOwnFast(el) {
      if (!el || el.nodeType !== 1) return false;
      const id = el.id;
      if (id && KUPA_OWN_IDS.has(id)) return true;
      if (el.getAttribute('data-kupa-own') === '1' || el.getAttribute('data-ag-localization-skip') === 'true') {
        return true;
      }
      if (el.hasAttribute('data-kupadesk-topbar') || el.hasAttribute('data-ag-ctx-role') || el.hasAttribute('data-kupa-quota-badge')) {
        return true;
      }
      return (
        el.getAttribute('data-kd-thought-trans') === '1' ||
        el.getAttribute('data-kd-thought-ctrl') === '1'
      );
    }

    function hasVisiblePendingPromptInScope(scopeEl, activeLastResp = null) {
      if (!scopeEl) return false;
      // 单轮作用域直接精确查询该轮内部
      if (scopeEl.nodeType === 1 && scopeEl.matches?.('[data-testid="agent-response"]')) {
        return hasVisiblePendingPromptInTurn(scopeEl);
      }
      // 1) 先查当前末轮内部（O(单轮)，完全避开历史数十/数百轮 DOM 子树）
      if (activeLastResp && activeLastResp.isConnected && activeLastResp !== scopeEl) {
        if (hasVisiblePendingPromptInTurn(activeLastResp)) return true;
      }
      // 2) 再做剪枝栈遍历检查窗格内、轮次之外的审批横幅/弹层，彻底跳过全部 agent-response / user-message-content / input-box / 编辑器子树
      const isDocScope = scopeEl === document;
      const root = isDocScope ? document.body : scopeEl;
      if (!root) return false;
      const stack = [];
      for (let ch = root.lastElementChild; ch; ch = ch.previousElementSibling) {
        stack.push(ch);
      }
      while (stack.length > 0) {
        const el = stack.pop();
        if (!el || el.nodeType !== 1) continue;
        if (PENDING_WALK_SKIP_TAGS.has(el.tagName)) continue;
        if (el.hasAttributes()) {
          if (isKupaOwnFast(el)) continue;
          const role = el.getAttribute('role');
          if (role === 'tooltip') continue;
          const tid = el.getAttribute('data-testid');
          if (tid && PENDING_WALK_SKIP_TESTIDS.has(tid)) continue;
          if (
            el.hasAttribute('data-step-list') ||
            el.hasAttribute('data-step-index') ||
            el.getAttribute('data-lexical-editor') === 'true'
          ) {
            continue;
          }
          const cls = typeof el.className === 'string' ? el.className : '';
          if (
            cls &&
            (cls.includes('monaco-editor') ||
              (isDocScope &&
                (cls.includes('monaco-list') ||
                  cls.includes('activitybar') ||
                  cls.includes('statusbar') ||
                  cls.includes('titlebar'))))
          ) {
            continue;
          }
          if (role === 'alertdialog' || role === 'dialog' || (tid && PENDING_PROMPT_TID_RE.test(tid))) {
            if (isVisiblePendingPromptElement(el, activeLastResp)) return true;
          }
        }
        for (let ch = el.lastElementChild; ch; ch = ch.previousElementSibling) {
          stack.push(ch);
        }
      }
      return false;
    }

    function hasGlobalPortalDialog() {
      const dialogs = document.querySelectorAll('[role="alertdialog"], [role="dialog"][aria-modal="true"]');
      for (const d of dialogs) {
        if (d.closest(KUPA_OWN_HOST_SELECTOR)) continue;
        if (d.closest('[data-testid="conversation-view"]')) continue;
        if (!isPendingApprovalDialog(d)) continue;
        if (!isVisibleEl(d)) continue;
        return true;
      }
      return false;
    }

    function getTurnCompletionState(resp, isLastResp, paneCancelVisible, paneHasPendingPrompt, globalDialogVisible) {
      if (!resp || !resp.isConnected) return { complete: false, active: false, selfActive: false };
      const h6 = resp.querySelector(':scope > h6');
      const h6Text = String(h6?.textContent || '').trim();
      if (h6Text && WORKING_H6_RE.test(h6Text)) return { complete: false, active: true, selfActive: true };

      if (isLastResp && (paneCancelVisible || paneHasPendingPrompt || globalDialogVisible)) {
        return { complete: false, active: true, selfActive: Boolean(paneCancelVisible) };
      }

      const hasFooter = Boolean(resp.nextElementSibling && resp.nextElementSibling.tagName === 'FIELDSET');
      const hasCompletedH6 = Boolean(h6Text && COMPLETED_H6_RE.test(h6Text) && !isLastResp);

      if (isLastResp) {
        const activeNodes = resp.querySelectorAll(ACTIVE_IN_TURN_SELECTOR);
        for (const n of activeNodes) {
          if (isVisibleEl(n)) return { complete: false, active: true, selfActive: true };
        }
      } else {
        // 非末轮单遍同时检查活跃指示器与轮内待确认卡片，避免二次全子树扫描
        const guardNodes = resp.querySelectorAll(NON_LAST_GUARD_SELECTOR);
        let hasPendingCard = false;
        for (let i = 0; i < guardNodes.length; i++) {
          const n = guardNodes[i];
          const tid = n.getAttribute('data-testid');
          if (tid && ACTIVE_IN_TURN_TESTIDS.has(tid)) {
            if (isVisibleEl(n)) return { complete: false, active: true, selfActive: true };
            continue;
          }
          if (!hasPendingCard && isVisiblePendingPromptElement(n, null)) {
            hasPendingCard = true;
          }
        }
        if (hasPendingCard) {
          // 历史轮次已具落款或完成标题时，残留的已处理审批/提问卡片仅抑制折叠，不再标为 active 以防 1.2s 定时器永久空转
          return { complete: false, active: !(hasFooter || hasCompletedH6), selfActive: false };
        }
      }

      if (!hasFooter && !hasCompletedH6) {
        // 静态缺少落款且无任何活跃/等待信号（如已停止/中断轮次），不标记为运行态以防 1.2s 定时器永久空转
        return { complete: false, active: false, selfActive: false };
      }

      return { complete: true, active: false, selfActive: false };
    }

    const userPrefMap = new WeakMap(); // stepList -> { folded: boolean, turnKey: string }
    const stableTurnPrefMap = new Map(); // turnKey -> boolean (跨虚拟滚动节点复用保留用户展开/收起偏好)
    const MAX_STABLE_PREFS = 80;
    const deferredSelectionFoldTurns = new Set(); // resp: 用户正在选区复制时暂缓自动折叠的轮次
    const turnMetaMap = new WeakMap(); // resp -> { active: boolean, hasEmptyFinal: boolean }

    function hasSelectionInside(el) {
      if (!el || typeof window.getSelection !== 'function') return false;
      try {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount <= 0) return false;
        if (sel.anchorNode && el.contains(sel.anchorNode)) return true;
        if (sel.focusNode && el.contains(sel.focusNode)) return true;
        const range = sel.getRangeAt(0);
        if (range && typeof range.intersectsNode === 'function' && range.intersectsNode(el)) return true;
      } catch {}
      return false;
    }

    function setTurnPref(stepList, turnKey, folded) {
      userPrefMap.set(stepList, { folded: Boolean(folded), turnKey: turnKey || '' });
      if (turnKey) {
        if (stableTurnPrefMap.size >= MAX_STABLE_PREFS && !stableTurnPrefMap.has(turnKey)) {
          const oldest = stableTurnPrefMap.keys().next().value;
          if (oldest !== undefined) stableTurnPrefMap.delete(oldest);
        }
        stableTurnPrefMap.set(turnKey, Boolean(folded));
      }
    }

    function getTurnPref(stepList, turnKey) {
      let pref = userPrefMap.get(stepList);
      if (pref && pref.turnKey && turnKey && pref.turnKey !== turnKey) {
        userPrefMap.delete(stepList);
        pref = undefined;
      }
      if (!pref && turnKey && stableTurnPrefMap.has(turnKey)) {
        pref = { folded: Boolean(stableTurnPrefMap.get(turnKey)), turnKey };
        userPrefMap.set(stepList, pref);
      }
      return pref;
    }

    const onSelectionChange = () => {
      if (state.destroyed || deferredSelectionFoldTurns.size === 0) return;
      try {
        const sel = typeof window.getSelection === 'function' ? window.getSelection() : null;
        if (sel && !sel.isCollapsed) return;
      } catch {}
      for (const resp of Array.from(deferredSelectionFoldTurns)) {
        deferredSelectionFoldTurns.delete(resp);
        if (resp && resp.isConnected) dirtyTurns.add(resp);
      }
      if (dirtyTurns.size > 0) scheduleScan();
    };
    const paneLastRespMap = new WeakMap(); // scope -> lastResp element
    const paneActiveMap = new WeakMap(); // scope -> boolean (pane-level cancel/pending active)
    const lastStyleVisMap = new WeakMap(); // el -> `${display}|${visibility}|${opacity}`
    const touchedStepLists = new WeakSet(); // stepList with kupa fold/role markers
    const userToggledToolSteps = new WeakSet(); // tool steps manually toggled by user
    const autoCollapsedToolSteps = new WeakSet(); // tool steps already auto-collapsed once
    let internalToolCollapseClickDepth = 0;
    const dirtyTurns = new Set();
    const dirtyPanes = new Set();
    const activeTurns = new Set();

    function findToolToggleTrigger(stepEl) {
      if (!stepEl || stepEl.nodeType !== 1) return null;
      const direct = stepEl.querySelector(':scope > [role="button"][aria-expanded], :scope > button[aria-expanded]');
      if (direct) return direct;
      const nested = stepEl.querySelector('[role="button"][aria-expanded], button[aria-expanded]');
      if (nested && nested.closest(AUTO_COLLAPSE_TOOL_SELECTOR) === stepEl) {
        if (nested.closest('pre, code, [role="menu"], [role="listbox"]')) return null;
        return nested;
      }
      return null;
    }

    function hasToolStepPendingOrError(stepEl, trigger) {
      if (!stepEl || stepEl.nodeType !== 1) return false;
      if (stepEl.querySelector('iframe')) return true;
      const prompts = stepEl.querySelectorAll(PENDING_PROMPT_SELECTOR);
      for (let i = 0; i < prompts.length; i++) {
        if (isVisibleEl(prompts[i])) return true;
      }
      const errNodes = stepEl.querySelectorAll(TOOL_ERROR_SELECTOR);
      for (let i = 0; i < errNodes.length; i++) {
        if (isVisibleEl(errNodes[i])) return true;
      }
      const activeNodes = stepEl.querySelectorAll(ACTIVE_IN_TURN_SELECTOR);
      for (let i = 0; i < activeNodes.length; i++) {
        if (isVisibleEl(activeNodes[i])) return true;
      }
      if (hasSelectionInside(stepEl)) return true;
      const btns = stepEl.querySelectorAll('button');
      for (let i = 0; i < btns.length; i++) {
        const b = btns[i];
        if (b === trigger || (trigger && trigger.contains(b))) continue;
        if (!isVisibleEl(b)) continue;
        const txt = String(b.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt && TOOL_APPROVAL_BTN_RE.test(txt)) return true;
      }
      return false;
    }

    function collapseAutoExpandedToolOutputs(root) {
      if (!root || typeof root.querySelectorAll !== 'function') return;
      const steps = [];
      if (root.nodeType === 1 && root.matches?.(AUTO_COLLAPSE_TOOL_SELECTOR)) {
        steps.push(root);
      }
      const nested = root.querySelectorAll(AUTO_COLLAPSE_TOOL_SELECTOR);
      for (let i = 0; i < nested.length; i++) {
        steps.push(nested[i]);
      }
      for (let i = 0; i < steps.length; i++) {
        const stepEl = steps[i];
        if (!stepEl || !stepEl.isConnected) continue;
        if (userToggledToolSteps.has(stepEl) || autoCollapsedToolSteps.has(stepEl)) continue;
        const trigger = findToolToggleTrigger(stepEl);
        if (!trigger || !trigger.isConnected) continue;
        if (trigger.getAttribute('aria-expanded') !== 'true') continue;
        if (hasToolStepPendingOrError(stepEl, trigger)) continue;
        autoCollapsedToolSteps.add(stepEl);
        internalToolCollapseClickDepth++;
        try {
          trigger.click();
        } catch {
          // 忽略偶发宿主点击异常，避免打断其他步骤折叠
        } finally {
          internalToolCollapseClickDepth--;
        }
      }
    }

    function recordUserToolToggle(target) {
      if (internalToolCollapseClickDepth > 0) return;
      const el = target && target.nodeType === 1 ? target : target?.parentElement;
      if (!el || typeof el.closest !== 'function') return;
      const stepEl = el.closest(AUTO_COLLAPSE_TOOL_SELECTOR);
      if (!stepEl) return;
      const trigger = findToolToggleTrigger(stepEl);
      if (trigger && (el === trigger || trigger.contains(el))) {
        userToggledToolSteps.add(stepEl);
      }
    }

    const onToolStepClickCapture = (e) => {
      if (state.destroyed || !e) return;
      recordUserToolToggle(e.target);
    };

    const onToolStepKeydownCapture = (e) => {
      if (state.destroyed || !e) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      recordUserToolToggle(e.target);
    };
    const state = {
      observer: null,
      unsubFeatures: null,
      scanTimer: null,
      settlePollTimer: null,
      bodyWaitTimer: null,
      lastGlobalDialogVisible: false,
      globalDialogDirty: true,
      destroyed: false,
    };

    function clearPlanKeep(el) {
      if (!el || el.nodeType !== 1) return;
      if (el.hasAttribute('data-kupa-plan-keep')) el.removeAttribute('data-kupa-plan-keep');
      if (el.hasAttribute('data-kupa-plan-hide')) el.removeAttribute('data-kupa-plan-hide');
      for (let sub = el.firstElementChild; sub; sub = sub.nextElementSibling) {
        if (sub.hasAttribute('data-kupa-plan-keep')) {
          sub.removeAttribute('data-kupa-plan-keep');
        }
        if (sub.hasAttribute('data-kupa-plan-hide')) {
          sub.removeAttribute('data-kupa-plan-hide');
        }
      }
    }

    function computeTurnKey(realChildren) {
      for (const el of realChildren) {
        const idx = el.getAttribute('data-step-index');
        if (idx) return `step:${idx}`;
      }
      const first = realChildren[0];
      return first ? `first:${getLeadingTextPrefix(first, 32)}` : '';
    }

    function clearTurnFolding(stepList, { resetUserPref = false } = {}) {
      if (!stepList) return;
      if (resetUserPref) {
        const prev = userPrefMap.get(stepList);
        if (prev?.turnKey) stableTurnPrefMap.delete(prev.turnKey);
        userPrefMap.delete(stepList);
      }
      const hasFoldAttr = stepList.hasAttribute('data-kupa-folded');
      const existingBar = stepList.querySelector(`:scope > [${BAR_ATTR}="1"]`);
      if (!touchedStepLists.has(stepList) && !hasFoldAttr && !existingBar) {
        return;
      }
      if (existingBar) existingBar.remove();
      if (hasFoldAttr) {
        stepList.removeAttribute('data-kupa-folded');
      }
      for (let child = stepList.firstElementChild; child; child = child.nextElementSibling) {
        if (child.hasAttribute('data-kupa-step-role')) {
          child.removeAttribute('data-kupa-step-role');
        }
        for (let sub = child.firstElementChild; sub; sub = sub.nextElementSibling) {
          if (sub.hasAttribute('data-kupa-plan-keep')) {
            sub.removeAttribute('data-kupa-plan-keep');
          }
          if (sub.hasAttribute('data-kupa-plan-hide')) {
            sub.removeAttribute('data-kupa-plan-hide');
          }
        }
      }
      touchedStepLists.delete(stepList);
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
        setTurnPref(stepList, turnKey, nextFolded);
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
      const wantTitle = folded ? '点击展开本轮思考与工具执行过程' : '点击收起本轮执行过程';
      if (btn.title !== wantTitle) {
        btn.title = wantTitle;
      }

      if (summary) {
        const sig = `${folded ? '1' : '0'}|${summary.metaText}`;
        if (bar.dataset.kupaPfSig === sig) return;
        bar.dataset.kupaPfSig = sig;
        bar.dataset.kupaPfMeta = summary.metaText;

        const metaEl = btn.querySelector('.kupa-pf-meta');
        if (metaEl) {
          const wantMeta = summary.metaText ? `· ${summary.metaText}` : '';
          if (metaEl.textContent !== wantMeta) metaEl.textContent = wantMeta;
          const wantDisplay = summary.metaText ? '' : 'none';
          if (metaEl.style.display !== wantDisplay) metaEl.style.display = wantDisplay;
        }
      }
    }

    // Phase 1（纯读无写）：计算单轮折叠计划，避免循环内读写交替触发 N 次强制同步样式重算
    function analyzeResponse(resp, isLastResp, paneCancelVisible, paneHasPendingPrompt, globalDialogVisible) {
      if (!resp || !resp.isConnected) return { kind: 'noop', resp, active: false };
      const stepList = resp.querySelector(':scope > [data-step-list="true"]');
      if (!stepList) return { kind: 'noop', resp, active: false };

      const completion = getTurnCompletionState(
        resp,
        isLastResp,
        paneCancelVisible,
        paneHasPendingPrompt,
        globalDialogVisible
      );
      if (!completion.complete) {
        return {
          kind: 'clear',
          resp,
          stepList,
          resetUserPref: Boolean(completion.selfActive),
          active: completion.active,
          hasEmptyFinal: false,
        };
      }

      const realChildren = [];
      for (let el = stepList.firstElementChild; el; el = el.nextElementSibling) {
        if (!el.hasAttribute(BAR_ATTR)) realChildren.push(el);
      }
      const stepInfos = new Array(realChildren.length);
      let lastWorkIdx = -1;
      for (let i = 0; i < realChildren.length; i++) {
        const info = inspectStepNode(realChildren[i]);
        stepInfos[i] = info;
        if (info.isWork) lastWorkIdx = i;
      }

      if (lastWorkIdx < 0 || lastWorkIdx >= realChildren.length - 1) {
        return { kind: 'clear', resp, stepList, resetUserPref: false, active: false, hasEmptyFinal: false };
      }

      const processNodes = realChildren.slice(0, lastWorkIdx + 1);
      const finalNodes = realChildren.slice(lastWorkIdx + 1);
      let hasNonEmptyFinal = false;
      for (let i = 0; i < finalNodes.length; i++) {
        if (hasSubstantiveContent(finalNodes[i])) {
          hasNonEmptyFinal = true;
          break;
        }
      }
      if (!hasNonEmptyFinal) {
        return { kind: 'clear', resp, stepList, resetUserPref: false, active: false, hasEmptyFinal: true };
      }

      const procAnalysis = analyzeProcessNodesSinglePass(stepInfos, lastWorkIdx);
      if (procAnalysis.aborted) {
        return { kind: 'clear', resp, stepList, resetUserPref: false, active: false, hasEmptyFinal: false };
      }

      let planHostNode = null;
      let planKeepChildren = null;
      for (let i = lastWorkIdx; i >= 0; i--) {
        if (stepInfos[i].hasStepPlan) {
          planHostNode = processNodes[i];
          planKeepChildren = new Set();
          for (let ch = planHostNode.firstElementChild; ch; ch = ch.nextElementSibling) {
            const ctid = ch.getAttribute('data-testid');
            if (
              ctid === 'step-plan-chip' ||
              ctid === 'step-plan' ||
              ch.querySelector?.('[data-testid="step-plan-chip"], [data-testid="step-plan"]')
            ) {
              planKeepChildren.add(ch);
            }
          }
          break;
        }
      }

      if (processNodes.length === 1 && !planHostNode) {
        return { kind: 'single-work', resp, stepList, processNodes, finalNodes, active: false };
      }

      const turnKey = computeTurnKey(realChildren);
      return {
        kind: 'fold',
        resp,
        stepList,
        processNodes,
        finalNodes,
        planHostNode,
        planKeepChildren,
        turnKey,
        summary: procAnalysis.summary,
        active: false,
      };
    }

    // Phase 2（纯写无读）：批量落地折叠属性与状态条
    function applyResponsePlan(plan) {
      if (!plan || plan.kind === 'noop') return;
      const { resp, stepList } = plan;
      turnMetaMap.set(resp, {
        active: Boolean(plan.active),
        hasEmptyFinal: Boolean(plan.hasEmptyFinal),
      });
      if (plan.active) {
        activeTurns.add(resp);
      } else {
        activeTurns.delete(resp);
      }

      if (plan.kind === 'clear') {
        clearTurnFolding(stepList, { resetUserPref: plan.resetUserPref });
        return;
      }

      if (plan.kind === 'single-work') {
        touchedStepLists.add(stepList);
        const existingBar = stepList.querySelector(`:scope > [${BAR_ATTR}="1"]`);
        if (existingBar) existingBar.remove();
        if (stepList.hasAttribute('data-kupa-folded')) {
          stepList.removeAttribute('data-kupa-folded');
        }
        for (const el of plan.processNodes) {
          if (el.hasAttribute('data-kupa-step-role')) el.removeAttribute('data-kupa-step-role');
          clearPlanKeep(el);
        }
        for (let i = 0; i < plan.finalNodes.length; i++) {
          clearPlanKeep(plan.finalNodes[i]);
          const wantRole = i === 0 ? 'final-sep' : '';
          if (wantRole) {
            if (plan.finalNodes[i].getAttribute('data-kupa-step-role') !== wantRole) {
              plan.finalNodes[i].setAttribute('data-kupa-step-role', wantRole);
            }
          } else if (plan.finalNodes[i].hasAttribute('data-kupa-step-role')) {
            plan.finalNodes[i].removeAttribute('data-kupa-step-role');
          }
        }
        return;
      }

      if (plan.kind === 'fold') {
        touchedStepLists.add(stepList);
        for (const el of plan.processNodes) {
          const isPlanHost = el === plan.planHostNode;
          const wantRole = isPlanHost ? 'process-with-plan' : 'process';
          if (el.getAttribute('data-kupa-step-role') !== wantRole) {
            el.setAttribute('data-kupa-step-role', wantRole);
          }
          if (isPlanHost && plan.planKeepChildren) {
            for (let ch = el.firstElementChild; ch; ch = ch.nextElementSibling) {
              const keep = plan.planKeepChildren.has(ch);
              if (keep) {
                if (ch.getAttribute('data-kupa-plan-keep') !== '1') ch.setAttribute('data-kupa-plan-keep', '1');
                if (ch.hasAttribute('data-kupa-plan-hide')) ch.removeAttribute('data-kupa-plan-hide');
              } else {
                if (ch.hasAttribute('data-kupa-plan-keep')) ch.removeAttribute('data-kupa-plan-keep');
                if (ch.getAttribute('data-kupa-plan-hide') !== '1') ch.setAttribute('data-kupa-plan-hide', '1');
              }
            }
          } else {
            clearPlanKeep(el);
          }
        }
        for (let i = 0; i < plan.finalNodes.length; i++) {
          clearPlanKeep(plan.finalNodes[i]);
          const wantRole = i === 0 ? 'final' : 'final-cont';
          if (plan.finalNodes[i].getAttribute('data-kupa-step-role') !== wantRole) {
            plan.finalNodes[i].setAttribute('data-kupa-step-role', wantRole);
          }
        }

        const turnKey = plan.turnKey;
        const pref = getTurnPref(stepList, turnKey);

        let bar = stepList.querySelector(`:scope > [${BAR_ATTR}="1"]`);
        if (!bar) {
          bar = createToggleBar(stepList);
          stepList.insertBefore(bar, stepList.firstChild);
        } else if (stepList.firstElementChild !== bar) {
          stepList.insertBefore(bar, stepList.firstChild);
        }
        if (turnKey && bar.dataset.kupaPfTurnKey !== turnKey) {
          bar.dataset.kupaPfTurnKey = turnKey;
        }

        let folded = pref ? pref.folded : true;
        if (!pref && folded && hasSelectionInside(stepList)) {
          folded = false;
          deferredSelectionFoldTurns.add(resp);
        } else {
          deferredSelectionFoldTurns.delete(resp);
        }
        applyBarVisual(bar, stepList, folded, plan.summary);
      }
    }

    function getAllScopes() {
      const panes = Array.from(document.querySelectorAll('[data-testid="conversation-view"]'));
      return panes.length > 0 ? panes : [document];
    }

    function getScopeForElement(el) {
      if (!el || el === document) return document;
      return (typeof el.closest === 'function' && el.closest('[data-testid="conversation-view"]')) || document;
    }

    function markScopeDirty(el) {
      const sc = getScopeForElement(el);
      if (sc === document) {
        for (const s of getAllScopes()) dirtyPanes.add(s);
      } else {
        dirtyPanes.add(sc);
      }
    }

    function hasAnyActivePane() {
      if (state.lastGlobalDialogVisible || activeTurns.size > 0) return true;
      for (const sc of getAllScopes()) {
        if (paneActiveMap.get(sc)) return true;
      }
      return false;
    }

    function queueActiveRescan() {
      for (const resp of Array.from(activeTurns)) {
        if (resp && resp.isConnected) dirtyTurns.add(resp);
        else activeTurns.delete(resp);
      }
      for (const sc of getAllScopes()) {
        if (paneActiveMap.get(sc) || state.lastGlobalDialogVisible) {
          invalidateCancelCache(sc);
          dirtyPanes.add(sc);
        }
      }
      state.globalDialogDirty = true;
    }

    function updateSettlePollTimer(hasActiveTurn) {
      if (hasActiveTurn && !document.hidden) {
        if (!state.settlePollTimer) {
          state.settlePollTimer = setInterval(() => {
            if (state.destroyed) return;
            if (document.hidden) {
              clearInterval(state.settlePollTimer);
              state.settlePollTimer = null;
              return;
            }
            // 仅复检处于活跃态的轮次及活跃分屏末尾轮次，绝不重扫历史已完成轮次
            queueActiveRescan();
            scanDirty({ full: false });
          }, 1200);
        }
      } else if (state.settlePollTimer) {
        clearInterval(state.settlePollTimer);
        state.settlePollTimer = null;
      }
    }

    const onVisibilityChange = () => {
      if (state.destroyed) return;
      if (document.hidden) {
        if (state.settlePollTimer) {
          clearInterval(state.settlePollTimer);
          state.settlePollTimer = null;
        }
        return;
      }
      if (hasAnyActivePane() || dirtyTurns.size > 0 || dirtyPanes.size > 0) {
        queueActiveRescan();
        scanDirty({ full: false });
      }
    };

    function scanDirty({ full = false } = {}) {
      if (state.destroyed || !isProcessFoldEnabled()) return;
      ensureStyle();

      const needGlobalCheck = full || state.globalDialogDirty || state.lastGlobalDialogVisible;
      const globalDialogVisible = needGlobalCheck ? hasGlobalPortalDialog() : state.lastGlobalDialogVisible;
      state.globalDialogDirty = false;
      const globalDialogFlipped = globalDialogVisible !== state.lastGlobalDialogVisible;
      state.lastGlobalDialogVisible = globalDialogVisible;
      if (globalDialogFlipped) {
        for (const sc of getAllScopes()) dirtyPanes.add(sc);
      }

      const plans = [];

      if (full) {
        dirtyTurns.clear();
        dirtyPanes.clear();
        activeTurns.clear();
        invalidateCancelCache(document);
        const scopes = getAllScopes();
        for (const scope of scopes) {
          collapseAutoExpandedToolOutputs(scope);
          const resps = Array.from(scope.querySelectorAll('[data-testid="agent-response"]'));
          const lastResp = resps.length > 0 ? resps[resps.length - 1] : null;
          paneLastRespMap.set(scope, lastResp);
          const paneCancelVisible = hasVisibleCancelInScope(scope);
          const paneHasPendingPrompt = paneCancelVisible ? false : hasVisiblePendingPromptInScope(scope, lastResp);
          paneActiveMap.set(scope, Boolean(paneCancelVisible || paneHasPendingPrompt));
          for (let i = 0; i < resps.length; i++) {
            plans.push(
              analyzeResponse(resps[i], resps[i] === lastResp, paneCancelVisible, paneHasPendingPrompt, globalDialogVisible)
            );
          }
        }
      } else {
        if (dirtyTurns.size === 0 && dirtyPanes.size === 0) return;

        // 按分屏归集脏轮次；脏分屏仅重算原末轮与现末轮（O(1)），完全跳过历史已定稿轮次
        const scopeTargets = new Map();
        const addTarget = (scope, resp) => {
          if (!scope || !resp || !resp.isConnected) return;
          let set = scopeTargets.get(scope);
          if (!set) {
            set = new Set();
            scopeTargets.set(scope, set);
          }
          set.add(resp);
        };

        const rawPanes = Array.from(dirtyPanes);
        dirtyPanes.clear();
        // 防御：存在具体分屏时绝不以 document 作为分屏作用域，防止跨屏击穿空闲分屏
        const expandedPanes = new Set();
        const realPanes = document.querySelectorAll('[data-testid="conversation-view"]');
        for (const sc of rawPanes) {
          if (sc === document && realPanes.length > 0) {
            for (const p of realPanes) expandedPanes.add(p);
          } else {
            expandedPanes.add(sc);
          }
        }

        for (const scope of expandedPanes) {
          if (scope !== document && !scope.isConnected) continue;
          const prevLast = paneLastRespMap.get(scope);
          const resps = scope.querySelectorAll('[data-testid="agent-response"]');
          const curLast = resps.length > 0 ? resps[resps.length - 1] : null;
          paneLastRespMap.set(scope, curLast);
          if (prevLast && prevLast.isConnected) addTarget(scope, prevLast);
          if (curLast && curLast.isConnected) addTarget(scope, curLast);
          // 即使当前分屏尚未挂载 agent-response，也要同步分屏活跃标志以防 settlePollTimer 误停
          if (!curLast) {
            collapseAutoExpandedToolOutputs(scope);
            const cVis = hasVisibleCancelInScope(scope);
            const pVis = cVis ? false : hasVisiblePendingPromptInScope(scope, null);
            paneActiveMap.set(scope, Boolean(cVis || pVis));
          }
        }

        const turnsSnapshot = Array.from(dirtyTurns);
        dirtyTurns.clear();
        for (const resp of turnsSnapshot) {
          if (!resp || !resp.isConnected) {
            activeTurns.delete(resp);
            continue;
          }
          const scope = getScopeForElement(resp);
          addTarget(scope, resp);
        }

        for (const [scope, targetSet] of scopeTargets.entries()) {
          let lastResp = paneLastRespMap.get(scope);
          if (!lastResp || !lastResp.isConnected) {
            const resps = scope.querySelectorAll('[data-testid="agent-response"]');
            lastResp = resps.length > 0 ? resps[resps.length - 1] : null;
            paneLastRespMap.set(scope, lastResp);
          }
          const touchesLast = Boolean(lastResp && targetSet.has(lastResp));
          const paneCancelVisible = touchesLast ? hasVisibleCancelInScope(scope) : false;
          const paneHasPendingPrompt = touchesLast && !paneCancelVisible ? hasVisiblePendingPromptInScope(scope, lastResp) : false;
          if (touchesLast) {
            paneActiveMap.set(scope, Boolean(paneCancelVisible || paneHasPendingPrompt));
          }
          for (const resp of targetSet) {
            collapseAutoExpandedToolOutputs(resp);
            plans.push(
              analyzeResponse(resp, resp === lastResp, paneCancelVisible, paneHasPendingPrompt, globalDialogVisible)
            );
          }
        }
      }

      for (let i = 0; i < plans.length; i++) {
        applyResponsePlan(plans[i]);
      }

      for (const resp of Array.from(activeTurns)) {
        if (!resp || !resp.isConnected) activeTurns.delete(resp);
      }
      updateSettlePollTimer(hasAnyActivePane());
    }

    function scanAll() {
      scanDirty({ full: true });
    }

    function scheduleScan() {
      if (state.destroyed || state.scanTimer) return;
      state.scanTimer = setTimeout(() => {
        state.scanTimer = null;
        scanDirty({ full: false });
      }, 80);
    }

    const OUTER_PENDING_PROMPT_QUERY =
      '[role="alertdialog"], [role="dialog"][aria-modal="true"], [data-testid*="approval"], [data-testid*="permission"], [data-testid*="question"], [data-testid*="confirm"]';

    function isIgnoredNode(n) {
      if (!n || n.nodeType !== 1) return false;
      if (n.id === STYLE_ID || n.hasAttribute?.(BAR_ATTR)) return true;
      const role = n.getAttribute?.('role');
      if (role === 'tooltip') return true;
      if (n.hasAttribute?.('data-radix-popper-content-wrapper') || n.hasAttribute?.('data-floating-ui-portal')) return true;
      const slot = n.getAttribute?.('data-slot');
      if (slot === 'tooltip-content' || slot === 'popover-content') return true;
      if (role === 'dialog' && !isPendingApprovalDialog(n)) return true;
      return false;
    }

    function findNonComposerPendingPrompt(node) {
      if (!node || node.nodeType !== 1) return null;
      if (node.matches?.(PENDING_PROMPT_SELECTOR) && node.tagName !== 'BUTTON' && !node.closest?.('[data-testid="agent-input-box"]') && isPendingApprovalDialog(node)) {
        return node;
      }
      const candidates = node.querySelectorAll?.(OUTER_PENDING_PROMPT_QUERY);
      if (!candidates || candidates.length === 0) return null;
      for (const c of candidates) {
        if (c.tagName === 'BUTTON') continue;
        if (c.closest?.('[data-testid="agent-input-box"]') || c.closest?.(KUPA_OWN_HOST_SELECTOR)) continue;
        if (isPendingApprovalDialog(c)) return c;
      }
      return null;
    }

    function findAdjacentResponseForFieldset(fieldsetOrPrev, container) {
      let cur = fieldsetOrPrev;
      for (let hops = 0; cur && hops < 6; hops++) {
        if (cur.nodeType === 1 && cur.matches?.('[data-testid="agent-response"]')) return cur;
        cur = cur.previousSibling;
      }
      if (container && typeof container.querySelectorAll === 'function') {
        const all = container.querySelectorAll('[data-testid="agent-response"]');
        if (all.length > 0) return all[all.length - 1];
      }
      return null;
    }

    function collectMutationTargets(records) {
      let hasWork = false;
      let syncImmediate = false;
      const seenNoise = new Map();
      const seenAttrsByEl = new Map();
      const seenOuterAttrTargets = new Set();
      let cachedRealPanes = null;

      const getRealPanesInBatch = () => {
        if (cachedRealPanes === null) {
          cachedRealPanes = Array.from(document.querySelectorAll('[data-testid="conversation-view"]'));
        }
        return cachedRealPanes;
      };

      const isNoiseTarget = (el) => {
        let hit = seenNoise.get(el);
        if (hit !== undefined) return hit;
        hit = Boolean(
          el.id === STYLE_ID ||
            el.closest?.(`[${BAR_ATTR}="1"]`) ||
            el.closest?.(NOISE_MUTATION_SELECTOR)
        );
        seenNoise.set(el, hit);
        return hit;
      };

      for (let ri = 0; ri < records.length; ri++) {
        const r = records[ri];
        if (!r) continue;
        if (r.type === 'attributes' && typeof r.attributeName === 'string' && r.attributeName.startsWith('data-kupa-')) {
          continue;
        }
        const targetEl = r.target && r.target.nodeType === 1 ? r.target : r.target?.parentElement;
        if (targetEl && isNoiseTarget(targetEl)) {
          continue;
        }

        if (r.type === 'characterData') {
          if (!targetEl) continue;
          const resp = targetEl.closest?.('[data-testid="agent-response"]');
          if (!resp) continue;
          // 仅 h6 状态文案与 button 时长/停止文案的文本变动会影响折叠，跳过思考区与流式正文的高频字符抖动
          const meta = turnMetaMap.get(resp);
          if (!targetEl.closest?.('h6, button') && !(meta && meta.hasEmptyFinal)) {
            continue;
          }
          dirtyTurns.add(resp);
          hasWork = true;
          continue;
        }

        if (r.type === 'attributes') {
          if (!targetEl) continue;
          const attrName = r.attributeName || '';
          let seenAttrSet = seenAttrsByEl.get(targetEl);
          if (seenAttrSet) {
            if (seenAttrSet.has(attrName)) continue;
            seenAttrSet.add(attrName);
          } else {
            seenAttrSet = new Set([attrName]);
            seenAttrsByEl.set(targetEl, seenAttrSet);
          }

          if (targetEl.closest?.('[data-testid="input-cancel-button"]')) {
            markScopeDirty(targetEl);
            hasWork = true;
            continue;
          }
          if (targetEl.matches?.('[data-testid="conversation-view"]')) {
            dirtyPanes.add(targetEl);
            hasWork = true;
            continue;
          }
          const resp = targetEl.closest?.('[data-testid="agent-response"]');
          if (resp) {
            if (targetEl.closest?.('[data-testid="planner-response-text"], pre, code')) {
              const meta = turnMetaMap.get(resp);
              if (!meta || !meta.hasEmptyFinal) continue;
            }
            if (
              (attrName === 'class' || attrName === 'style') &&
              targetEl.closest?.('[data-ag-localization-skip="true"]') &&
              !targetEl.closest?.(ACTIVE_IN_TURN_SELECTOR)
            ) {
              continue;
            }
            dirtyTurns.add(resp);
            hasWork = true;
            continue;
          }
          const promptEl = targetEl.closest?.(PENDING_PROMPT_SELECTOR);
          if (promptEl && promptEl.tagName !== 'BUTTON' && !promptEl.closest?.('[data-testid="agent-input-box"]') && isPendingApprovalDialog(promptEl)) {
            if (!promptEl.closest?.('[data-testid="conversation-view"]')) {
              state.globalDialogDirty = true;
            }
            markScopeDirty(promptEl);
            hasWork = true;
            continue;
          }
          // 祖先显隐切换（hidden / style / class）影响内部取消按钮、对话分屏或审批弹窗时补标脏
          if (
            targetEl !== document.body &&
            targetEl !== document.documentElement &&
            !seenOuterAttrTargets.has(targetEl) &&
            (attrName === 'hidden' ||
              attrName === 'style' ||
              (attrName === 'class' && targetEl.children && targetEl.children.length <= 16))
          ) {
            if (attrName === 'style') {
              const st = targetEl.style;
              const visSig =
                (st.display === 'none' ? '1' : '0') +
                (st.visibility === 'hidden' || st.visibility === 'collapse' ? '1' : '0') +
                (st.opacity === '0' ? '1' : '0');
              const prevSig = lastStyleVisMap.get(targetEl);
              lastStyleVisMap.set(targetEl, visSig);
              // 过滤虚拟滚动 height/transform、分屏拖拽 width、非零 opacity 渐变等不改变显隐边界的样式抖动
              const hasExplicitVisProp = Boolean(st.display || st.visibility || st.opacity === '0');
              if (prevSig !== undefined ? prevSig === visSig : visSig === '000' && !hasExplicitVisProp && st.length > 0) {
                continue;
              }
            }
            seenOuterAttrTargets.add(targetEl);

            // 1) O(depth) 检查是否为已知分屏祖先，避免对布局外框向下整子树 querySelector
            const panes = getRealPanesInBatch();
            let containsAnyPane = false;
            for (let pi = 0; pi < panes.length; pi++) {
              if (targetEl.contains(panes[pi])) {
                dirtyPanes.add(panes[pi]);
                containsAnyPane = true;
              }
            }
            if (containsAnyPane) {
              hasWork = true;
              continue;
            }

            // 2) 若位于分屏内部：优先 O(depth) 命中缓存取消按钮，并严禁对含 agent-response 的列表/轮次容器调 findNonComposerPendingPrompt
            const ownerPane = targetEl.closest?.('[data-testid="conversation-view"]') || null;
            if (ownerPane) {
              const cachedCancel = paneCancelBtnMap.get(ownerPane);
              if (cachedCancel && cachedCancel.isConnected && targetEl.contains(cachedCancel)) {
                dirtyPanes.add(ownerPane);
                hasWork = true;
                continue;
              }
              if (targetEl.querySelector?.('[data-testid="agent-response"]')) {
                continue;
              }
              const nestedCancel = targetEl.querySelector?.('[data-testid="input-cancel-button"]');
              if (nestedCancel) {
                paneCancelBtnMap.set(ownerPane, nestedCancel);
                dirtyPanes.add(ownerPane);
                hasWork = true;
                continue;
              }
              const nestedPrompt = findNonComposerPendingPrompt(targetEl);
              if (nestedPrompt) {
                dirtyPanes.add(ownerPane);
                hasWork = true;
              }
              continue;
            }

            // 3) 位于分屏外部（门户弹窗或无分屏回退模式）：同样禁止对含 agent-response 的列表容器调 findNonComposerPendingPrompt
            if (targetEl.querySelector?.('[data-testid="agent-response"]')) {
              continue;
            }
            if (panes.length === 0) {
              const nestedCancel = targetEl.querySelector?.('[data-testid="input-cancel-button"]');
              if (nestedCancel) {
                invalidateCancelCache(document);
                markScopeDirty(nestedCancel);
                hasWork = true;
                continue;
              }
            }
            const nestedPrompt = findNonComposerPendingPrompt(targetEl);
            if (nestedPrompt) {
              state.globalDialogDirty = true;
              markScopeDirty(nestedPrompt);
              hasWork = true;
            }
          }
          continue;
        }

        if (r.type === 'childList') {
          const added = r.addedNodes || [];
          const removed = r.removedNodes || [];
          if (added.length === 0 && removed.length === 0) continue;

          // 输入栏内部变动仅放行停止按钮增删，其余按钮/输入法节点直接忽略
          if (targetEl?.closest?.('[data-testid="agent-input-box"]')) {
            let cancelChanged = false;
            for (const n of added) {
              if (n && n.nodeType === 1 && (n.matches?.('[data-testid="input-cancel-button"]') || n.querySelector?.('[data-testid="input-cancel-button"]'))) {
                cancelChanged = true;
                break;
              }
            }
            if (!cancelChanged) {
              for (const n of removed) {
                if (n && n.nodeType === 1 && (n.matches?.('[data-testid="input-cancel-button"]') || n.querySelector?.('[data-testid="input-cancel-button"]'))) {
                  cancelChanged = true;
                  break;
                }
              }
            }
            if (cancelChanged) {
              invalidateCancelCache(getScopeForElement(targetEl));
              markScopeDirty(targetEl);
              hasWork = true;
            }
            continue;
          }

          // 检查目标本身是否就在某一轮回复内部
          const targetResp = targetEl?.closest?.('[data-testid="agent-response"]') || null;
          if (targetResp) {
            if (targetEl.closest?.('[data-testid="planner-response-text"], pre, code')) {
              let hasAlert = false;
              for (const n of added) {
                if (n && n.nodeType === 1 && (n.matches?.('[role="alert"], [data-testid*="error"]') || n.querySelector?.('[role="alert"], [data-testid*="error"]'))) {
                  hasAlert = true;
                  break;
                }
              }
              if (!hasAlert) {
                const meta = turnMetaMap.get(targetResp);
                if (meta && (meta.active || !meta.hasEmptyFinal)) continue;
              }
            }
            let allIgnored = true;
            for (const n of added) {
              if (!isIgnoredNode(n)) {
                allIgnored = false;
                if (n.nodeType === 1 && (n.matches?.('[data-testid="agent-response"], [data-step-list="true"]') || n.querySelector?.('[data-testid="agent-response"], [data-step-list="true"]'))) {
                  const sc = getScopeForElement(targetResp);
                  if (!paneLastRespMap.get(sc)) syncImmediate = true;
                }
              }
            }
            if (allIgnored) {
              for (const n of removed) {
                if (!isIgnoredNode(n)) {
                  allIgnored = false;
                  break;
                }
              }
            }
            if (!allIgnored) {
              dirtyTurns.add(targetResp);
              hasWork = true;
            }
            continue;
          }

          // 目标在回复外层：精准识别新分屏、新回复块、FIELDSET 落款、取消按钮与审批弹窗
          const targetOwnerPane = targetEl?.closest?.('[data-testid="conversation-view"]') || null;

          for (const n of added) {
            if (!n || n.nodeType !== 1 || isIgnoredNode(n)) continue;
            if (n.tagName === 'FIELDSET') {
              const matchedResp = findAdjacentResponseForFieldset(n.previousElementSibling, targetEl);
              if (matchedResp) {
                dirtyTurns.add(matchedResp);
                markScopeDirty(matchedResp);
                hasWork = true;
              }
              continue;
            }
            if (n.matches?.('[data-testid="conversation-view"]')) {
              cachedRealPanes = null;
              const resps = n.querySelectorAll('[data-testid="agent-response"]');
              for (const rr of resps) dirtyTurns.add(rr);
              invalidateCancelCache(n);
              dirtyPanes.add(n);
              hasWork = true;
              syncImmediate = true;
              continue;
            }
            const nestedViews = !targetOwnerPane ? n.querySelectorAll?.('[data-testid="conversation-view"]') : null;
            if (nestedViews && nestedViews.length > 0) {
              cachedRealPanes = null;
              for (const v of nestedViews) {
                const resps = v.querySelectorAll('[data-testid="agent-response"]');
                for (const rr of resps) dirtyTurns.add(rr);
                invalidateCancelCache(v);
                dirtyPanes.add(v);
              }
              hasWork = true;
              syncImmediate = true;
              continue;
            }
            if (n.matches?.('[data-testid="agent-response"]')) {
              dirtyTurns.add(n);
              const sc = targetOwnerPane || getScopeForElement(n);
              const prevLast = paneLastRespMap.get(sc);
              // 虚拟滚动挂载（已有历史末轮记录）走 80ms 防抖合批，避免每滚动帧微任务强同步回流；仅空窗格首次挂载才同步即时折叠
              const mountedBeforePrevLast = Boolean(
                prevLast && prevLast.isConnected && (n.compareDocumentPosition(prevLast) & Node.DOCUMENT_POSITION_FOLLOWING)
              );
              if (!mountedBeforePrevLast) {
                markScopeDirty(n);
              }
              if (!prevLast) syncImmediate = true;
              hasWork = true;
              continue;
            }
            const nestedResps = n.querySelectorAll?.('[data-testid="agent-response"]');
            if (nestedResps && nestedResps.length > 0) {
              let isInitialMount = false;
              for (const rr of nestedResps) {
                dirtyTurns.add(rr);
                const sc = targetOwnerPane || getScopeForElement(rr);
                const prevLast = paneLastRespMap.get(sc);
                if (!prevLast) isInitialMount = true;
                const mountedBeforePrevLast = Boolean(
                  prevLast && prevLast.isConnected && (rr.compareDocumentPosition(prevLast) & Node.DOCUMENT_POSITION_FOLLOWING)
                );
                if (!mountedBeforePrevLast) markScopeDirty(rr);
              }
              if (isInitialMount) syncImmediate = true;
              hasWork = true;
              if (targetOwnerPane) continue;
            }
            const cancelEl = n.matches?.('[data-testid="input-cancel-button"]')
              ? n
              : n.querySelector?.('[data-testid="input-cancel-button"]');
            if (cancelEl) {
              invalidateCancelCache(getScopeForElement(cancelEl));
              markScopeDirty(cancelEl);
              hasWork = true;
            }
            if (!nestedResps || nestedResps.length === 0) {
              const promptEl = findNonComposerPendingPrompt(n);
              if (promptEl) {
                if (!promptEl.closest?.('[data-testid="conversation-view"]')) {
                  state.globalDialogDirty = true;
                }
                markScopeDirty(promptEl);
                hasWork = true;
              }
            }
          }

          for (const n of removed) {
            if (!n || n.nodeType !== 1 || isIgnoredNode(n)) continue;
            if (n.tagName === 'FIELDSET') {
              const matchedResp = findAdjacentResponseForFieldset(r.previousSibling, targetEl);
              if (matchedResp) {
                dirtyTurns.add(matchedResp);
                hasWork = true;
              }
              continue;
            }
            if (n.matches?.('[data-testid="conversation-view"]') || (!targetOwnerPane && n.querySelector?.('[data-testid="conversation-view"]'))) {
              cachedRealPanes = null;
              invalidateCancelCache(document);
              continue;
            }
            // 虚拟滚动卸载历史 agent-response：仅当移除节点正是或包含已知末轮时才标脏分屏，绝不因回收旧轮触发整屏重扫
            const removeScope = targetOwnerPane || getScopeForElement(targetEl);
            const trackedLast = paneLastRespMap.get(removeScope);
            if (trackedLast && (n === trackedLast || n.contains(trackedLast))) {
              markScopeDirty(targetEl);
              hasWork = true;
              continue;
            }
            if (n.matches?.('[data-testid="agent-response"]') || n.querySelector?.('[data-testid="agent-response"]')) {
              continue;
            }
            if (n.matches?.('[data-testid="input-cancel-button"]') || n.querySelector?.('[data-testid="input-cancel-button"]')) {
              invalidateCancelCache(removeScope);
              markScopeDirty(targetEl);
              hasWork = true;
              continue;
            }
            const promptEl = findNonComposerPendingPrompt(n);
            if (promptEl) {
              if (!targetOwnerPane) {
                state.globalDialogDirty = true;
              }
              markScopeDirty(targetEl);
              hasWork = true;
              continue;
            }
          }
        }
      }

      return { hasWork, syncImmediate };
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
      try {
        document.removeEventListener('DOMContentLoaded', waitForBody);
        document.removeEventListener('visibilitychange', onVisibilityChange);
        document.removeEventListener('selectionchange', onSelectionChange);
        document.removeEventListener('click', onToolStepClickCapture, true);
        document.removeEventListener('keydown', onToolStepKeydownCapture, true);
      } catch {}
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
        for (const leftover of Array.from(document.querySelectorAll('[data-kupa-plan-keep], [data-kupa-plan-hide], [data-kupa-step-role], [data-kupa-folded]'))) {
          leftover.removeAttribute('data-kupa-plan-keep');
          leftover.removeAttribute('data-kupa-plan-hide');
          leftover.removeAttribute('data-kupa-step-role');
          leftover.removeAttribute('data-kupa-folded');
        }
      } catch {}
      dirtyTurns.clear();
      dirtyPanes.clear();
      activeTurns.clear();
      deferredSelectionFoldTurns.clear();
      stableTurnPrefMap.clear();
      invalidateCancelCache(document);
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
      if (state.destroyed || state.observer || !document.body) return;
      if (state.bodyWaitTimer) {
        clearTimeout(state.bodyWaitTimer);
        state.bodyWaitTimer = null;
      }
      try {
        document.removeEventListener('DOMContentLoaded', waitForBody);
        document.addEventListener('visibilitychange', onVisibilityChange);
        document.addEventListener('selectionchange', onSelectionChange);
        document.addEventListener('click', onToolStepClickCapture, true);
        document.addEventListener('keydown', onToolStepKeydownCapture, true);
      } catch {}
      scanAll();
      state.observer = new MutationObserver((records) => {
        if (state.destroyed) return;
        const { hasWork, syncImmediate } = collectMutationTargets(records);
        if (!hasWork) return;
        // 切换对话或空窗格首载回复块时在浏览器首次 Paint 前的微任务内同步完成增量折叠，消除 80ms 先展开后猛跳闪回
        if (syncImmediate) {
          if (state.scanTimer) {
            clearTimeout(state.scanTimer);
            state.scanTimer = null;
          }
          scanDirty({ full: false });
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
      if (state.destroyed || state.observer) return;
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
