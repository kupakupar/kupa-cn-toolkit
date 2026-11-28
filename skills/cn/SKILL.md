---
name: cn
description: 打开 Kupa CN Toolkit 官方侧边面板，查看桌面实时增强、中文汉化、上下文监控、文件右键定位与复制、下一句提示词预知、思考与标题译中及终端安全规则状态。当用户输入 /cn 或询问汉化/右键定位/提示词预知/增强状态时激活。
---

# `/cn` — Kupa CN Toolkit 中文增强工具箱

当用户输入 `/cn` 或询问 Antigravity 桌面实时增强、界面中文汉化、上下文占用与生成速率、文件右键定位与复制、对话标题自动转中文、思考过程自动译中或终端安全规则时：

1. 直接提供 **官方侧边面板** 一键入口胶囊（客户端自动更新后仍永久可用）：
   [Kupa CN Toolkit](sidecar://prompt-injector/prompt_panel/)
2. 简短说明两种入口：
   - **官方侧边面板**：点击上方 [Kupa CN Toolkit](sidecar://prompt-injector/prompt_panel/) 胶囊或在侧边辅栏打开，更新不丢失；
   - **标题栏快捷悬浮窗**：开启「桌面实时增强」后，点击对话标题栏右上角纯 Logo 图标即可呼出。
3. 说明常用操作：
   - 首次启用或在客户端大版本更新后，在面板点击 **「重启并开启增强」** 即可自动配置防覆盖快捷方式并重启生效，全程不改动客户端原文件；
   - 在面板可随时热开关「界面中文汉化」「上下文占用与生成速率」「文件右键定位与复制」「标题栏快捷入口」，以及「对话标题自动转中文（含一键译完历史标题）」「下一句提示词预知」「思考过程展开自动译中」「强制简体中文回复」「Windows 终端安全防卡死」。
4. 若用户在对话中说“帮我把左侧历史英文标题翻译成中文”，可直接通过本地 Language Server RPC 实施（无需外接第三方 API）：
   - 调用 `POST http://${ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories`（请求体 `{"excludeSubtrajectories":true}`，附带 `x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}`）；
   - 仅筛选 `annotations.title` 为空且 `summary` 不含中文的对话，翻译为简洁自然的中文标题后调用 `UpdateConversationAnnotations` 写回（绝不覆盖用户手动重命名的标题）。
5. 保持回复简洁，未经用户要求不主动重启客户端或改动其他文件。
