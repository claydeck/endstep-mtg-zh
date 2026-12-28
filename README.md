# Endstep MTG 中文卡图与界面汉化脚本 (MTGCH)

用于 [Endstep](https://endstep.cc/) 的 Tampermonkey / Violentmonkey 油猴脚本，提供 **全站简体中文界面汉化**、**卡牌中文规则文本**、**构筑页中文搜牌** 以及 **MTGCH 中文卡图替换 + 大陆直连加速**。

针对 `endstep.cc` 的严格 CSP（`img-src` 仅放行 Scryfall 与 `blob:`），脚本通过 `GM_xmlhttpRequest` 拉取图片二进制并转为同源 `blob:` URL 渲染，同时在 `document-start` 阶段前置拦截 `/api/cards/image` 的 Scryfall 重定向，彻底解决中国大陆直连加载不出卡图的问题。

## 一键安装

1. 确保浏览器已安装 **Tampermonkey（篡改猴）** 或 **Violentmonkey（暴力猴）** 扩展。
   - Chrome / Edge 若使用新版 Tampermonkey，请在浏览器扩展管理页开启「开发者模式」及用户脚本运行权限。
2. 点击下方链接即可自动弹出安装界面：
   - **[点击安装 endstep-mtg-zh.user.js](https://raw.githubusercontent.com/claydeck/endstep-mtg-zh/main/endstep-mtg-zh.user.js)**
3. 打开或刷新 `https://endstep.cc/`：
   - 首次运行时若提示允许访问 `mtgch.com` 和 `images.mtgch.com`，请点击**始终允许**。
   - 页面右下角会出现 **`中`** 悬浮按钮，点击即可展开控制面板。

## 主要功能

- **全站简体中文界面汉化（v1.1.0）**：
  - 完整覆盖导航栏、标签页标题、登录/游客引导、好友与反馈弹窗、对战大厅、房间大厅、套牌库与构筑编辑器、轮抽/现开选牌桌（含配基本地弹窗）、环境统计、锦标赛对阵与小分（OMW%/GW%/OGW%/轮空/退赛/签到）、排行榜、对局记录、个人主页、断线/房间报错提示、全部 6 个设置分页与长句悬停说明，以及对局牌桌（掷硬币、调度、阶段条与停顿点、优先权/自动跳过/保留优先权、各区域弹窗、战斗与伤害分配、法术力支付、占卜/刺探/排序、Forge 高频引擎提示、对局日志整行与中文卡名、换备与结算）。
  - 采用 React 安全的原地文本节点替换（支持随时一键切换回英文，无需刷新），并精确排除玩家名、套牌名、牌表原名与聊天正文，避免误翻。
- **全容器中文规则文本（零额外请求）**：覆盖 `CardPreview`、`CardSheet (.es-cs)`、旧版 `.es-ct` 与堆叠 `[data-testid="ability-body"]` 中文异能参考，均使用 MTGCH 最新中文 Oracle 文本并带 Scryfall 法术力 SVG 图标。
- **构筑页中文搜牌辅助**：在套牌编辑器搜索框中直接输入中文（支持前缀数量，如 `4 闪电击`），自动调用 MTGCH 弹出中文候选并一键填入对应英文名，不影响原生英文搜牌。
- **CSP 完美绕过 + 大陆直连加速**：前置拦截 `/api/cards/image` 和 `cards.scryfall.io`，通过 `GM_xmlhttpRequest({ responseType: 'blob' })` 从 `images.mtgch.com` 下载卡图并转为 `blob:` 显示；无中文图或按 `Alt` 看英文时自动走 `images.mtgch.com/sf/` 英文镜像图床。
- **全入口智能批量查询 & 双面牌支持**：同时支持按英文牌名（`name`）、指定版本（`set + cn`）与 `scryfall_id`（「Change printing」弹窗）批量查询，完整适配双面牌翻面与战场转化。
- **IndexedDB + LRU Blob 双层缓存**：元数据本地缓存 30 天，已加载卡图内存 LRU 缓存，悬浮放大与重复切换 0 延迟秒出图。
- **按住 `Alt` 临时看英文图与原文**：随时核对原版规则文本（已防止 Windows 浏览器菜单栏抢焦），松开即恢复中文。

## 致谢与协议

- 中文卡图、英文镜像图床与中文 Oracle 文本由 [MTGCH（大学院废墟）](https://mtgch.com/api/v2/docs) 提供。
- 本项目基于 [MIT License](./LICENSE) 开源。
