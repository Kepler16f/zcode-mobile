// React 持有侧栏状态，CSS 根据视口方向把同一面板投影为抽屉或并排列。
// 移动壳只补充遮罩、触摸手势及原生返回键状态。
const SHELL_SELECTOR = "[data-workspace-shell]";
const SIDEBAR_VISIBLE_ATTR = "data-zcode-sidebar-visible";
const SETTINGS_SURFACE_ATTR = "data-root-workspace-surface";
const RIGHT_DRAWER_SELECTOR = '[data-testid="mobile-side-pane-drawer"]';
const SETTINGS_BACK_SELECTOR = '[data-testid="settings-back-button"]';
const PORTRAIT_QUERY = "(orientation: portrait)";
const SIDEBAR_TOGGLE_SELECTOR = '[data-testid="web-sidebar-toggle"]';
/** 抽屉里点一下就自动收起的两类行：任务行（TaskListItem.tsx 的 data-task-item-key）与项目 tab。 */
const DRAWER_DISMISS_SELECTOR = "[data-task-item-key], [data-testid^='workspace-item-']";
/** 抽屉宽度：上游默认 264（WORKSPACE_SIDEBAR_DEFAULT_WIDTH_PX）封顶屏宽 82%，小屏不贴满。 */
const DRAWER_WIDTH_CSS = "min(264px, 82vw)";
/** 缺省判据的窄窗阈值（0.4.8 起旗子真相源是设置开关，见 armNarrowFlag；这条只在
 *  localStorage 无值时参与缺省判定，供桌面 harness 的 393px 视口命中）。 */
const NARROW_QUERY = "(max-width: 639px)";
/** 边缘滑动的起点带（px）与触发位移阈值（px）。见 installNarrowSidebarDrawer 的三条克制。
 *  0.4.7：28→40 —— 装机"侧滑呼出没实现"，起点带是指尖第一触的命中窗，28 CSS px 在
 *  高缩放的屏上实际不足一个指腹；40px 配 dx>|dy|*1.5 的横向支配判据，正常纵向滚动不会误触。
 *  这条带由原生 setSystemGestureExclusionRects（MainActivity.installGestureExclusionBand）把
 *  系统边缘手势让出来，两端各一条。 */
const EDGE_BAND_PX = 40;
const SWIPE_OPEN_THRESHOLD_PX = 60;

let scrim: HTMLDivElement | null = null;
let installed = false;
let portrait: MediaQueryList | null = null;
let diagnosedShell: Element | null = null;

function doc(): Document | null {
  return globalThis.document ?? null;
}

function isNarrow(): boolean {
  return doc()?.documentElement.classList.contains("zcode-narrow") === true;
}

function isDrawerMode(): boolean {
  return isNarrow() && portrait?.matches === true;
}

function reactSaysVisible(shell = doc()?.querySelector(SHELL_SELECTOR)): boolean {
  return shell?.getAttribute(SIDEBAR_VISIBLE_ATTR) === "1";
}

function ensureScrim(): HTMLDivElement | null {
  const d = doc();
  if (!d?.body) return null;
  if (scrim?.isConnected) return scrim;
  const el = d.createElement("div");
  el.id = "zcode-narrow-scrim";
  el.hidden = true;
  d.body.appendChild(el);
  scrim = el;
  return el;
}

/**
 * 抽屉开合状态推给原生（0.4.9，用户点名"从边缘滑动触发返回键也是收起"）：
 * MainActivity.onBackPressed 拦截返回手势——抽屉开着时返回=收起而不是退出应用。
 * JS 是唯一知道抽屉真实状态的一方（投影+React 意图都在这层），原生只消费这个布尔。
 * 桥不在（桌面 harness）时静默 no-op；状态只在变化时推（幂等，避免每帧空转）。
 */
let lastPushedDrawerOpen: boolean | null = null;
let lastPushedInSettings: boolean | null = null;
function pushDrawerOpen(open: boolean): void {
  if (lastPushedDrawerOpen === open) return;
  lastPushedDrawerOpen = open;
  try {
    (globalThis as { zcodeUi?: { setDrawerOpen?(open: boolean): void } }).zcodeUi?.setDrawerOpen?.(open);
  } catch {
    // 桥调用失败不致命：返回键拦截退化成默认行为（退出），抽屉本身不受影响。
  }
}

function isSettingsPageOpen(): boolean {
  const d = doc();
  if (!d) return false;
  return (
    coveredBySettingsLayer() ||
    d.querySelector(SETTINGS_BACK_SELECTOR) != null
  );
}

function pushInSettings(open: boolean): void {
  if (lastPushedInSettings === open) return;
  lastPushedInSettings = open;
  try {
    (globalThis as { zcodeUi?: { setInSettings?(open: boolean): void } }).zcodeUi?.setInSettings?.(open);
  } catch {
    // 桥调用失败不致命
  }
}

function handleNativeBack(): boolean {
  const d = doc();
  if (!d) return false;
  // 若当前有打开的弹窗（如检查更新对话框），先关闭弹窗，再退回主页。
  const openDialog = d.querySelector<HTMLElement>('[role="dialog"][data-state="open"]');
  if (openDialog) {
    const closeBtn =
      openDialog.querySelector<HTMLElement>('[data-slot="dialog-close"]') ??
      openDialog.querySelector<HTMLElement>('button[aria-label="Close"], button[aria-label="关闭"]');
    if (closeBtn) {
      closeBtn.click();
      return true;
    }
    openDialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    return true;
  }
  const settingsBack = d.querySelector<HTMLElement>(SETTINGS_BACK_SELECTOR);
  if (settingsBack) {
    settingsBack.click();
    return true;
  }
  return false;
}

function coveredBySettingsLayer(): boolean {
  return doc()?.querySelector('[' + SETTINGS_SURFACE_ATTR + '="inert"]') != null;
}

/**
 * 版本号的去处（0.11.x，用户点名"把 azcode 版本号信息换个地方显示，移动到设置里的第一个选项"）。
 * 原来这里把 DeviceProbe.deviceInfo() 的读数钉在侧栏设置钮上方的一行小字上（0.7.3 加的
 * ensureVersionChip），现在那一处已经删干净：版本号改由上游设置页承担——
 * packages/ui/src/settings/appVersionUpdateRow.tsx（设置 → 常规的第一项，点版本号检查更新）。
 * 那边能点、能查更新、能下载安装，比一行只读小字有用；留着两处只会让人分不清哪个是真的。
 * 本文件只管侧栏形态，不再管版本号的显示位置。
 */

let topbarDiagTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleTopbarDiag(delayMs = 450): void {
  if (topbarDiagTimer !== null) globalThis.clearTimeout?.(topbarDiagTimer);
  topbarDiagTimer = globalThis.setTimeout?.(() => {
    topbarDiagTimer = null;
    recordTopbarDiag();
  }, delayMs) ?? null;
}

let syncRafId: number | null = null;

function dismissActiveDrawer(): boolean {
  const d = doc();
  if (!d) return false;
  const sidePaneScrim = d.querySelector<HTMLElement>('[data-testid="mobile-side-pane-scrim"]');
  if (sidePaneScrim) {
    sidePaneScrim.click();
    return true;
  }
  if (!isDrawerMode() || !reactSaysVisible()) return false;
  const toggle = d.querySelector<HTMLElement>(SIDEBAR_TOGGLE_SELECTOR);
  if (toggle) {
    toggle.click();
    return true;
  }
  return false;
}

function sync(): void {
  const d = doc();
  if (!d) return;
  const shell = d.querySelector(SHELL_SELECTOR);
  if (shell !== diagnosedShell) {
    diagnosedShell = shell;
    if (shell) scheduleTopbarDiag();
  }
  const inSettings = isSettingsPageOpen();
  const drawerMode = !inSettings && isDrawerMode();
  const leftOpen = drawerMode && reactSaysVisible(shell);
  const rightOpen = drawerMode && d.querySelector(RIGHT_DRAWER_SELECTOR + '[aria-hidden="false"]') != null;
  if (leftOpen) {
    const el = ensureScrim();
    if (el) el.hidden = false;
  } else if (scrim) {
    scrim.hidden = true;
  }
  pushInSettings(inSettings);
  pushDrawerOpen(leftOpen || rightOpen);
}

function scheduleSync(): void {
  if (syncRafId !== null) return;
  syncRafId = requestAnimationFrame(() => {
    syncRafId = null;
    sync();
  });
}

/** 窄屏旗子（0.4.8 重做）：设置页"触屏设备显示优化"开关（键 zcode-mobile.touchOptimized）
 *  是唯一真相源——"1"恒开、"0"恒关；无值时按设备形态缺省（触屏 pointer:coarse 开、
 *  键鼠关，另兼容窄窗 max-width 供桌面 harness）。**不再挂 matchMedia change**：
 *  用户明确要求"开了就是开了，不因横竖屏旋转而改变"——旗子一旦定下，旋转/改窗宽都不动，
 *  只有设置页开关（zcode-mobile:touch-opt-changed 事件）能翻它。
 *  0.4.8 的根因背景：装机 M11 抓到一加平板 CSS 视口 ~808px，纯 max-width 阈值永不命中，
 *  0.4.2 起五版"顶栏调大下移没效果"其实是整个移动形态分支从未在这台设备上跑过。 */
const TOUCH_OPT_KEY = "zcode-mobile.touchOptimized";
const TOUCH_OPT_EVENT = "zcode-mobile:touch-opt-changed";

function armNarrowFlag(): void {
  const d = doc();
  if (!d) return;
  const resolve = (): boolean => {
    const pinned = globalThis.localStorage?.getItem(TOUCH_OPT_KEY);
    if (pinned === "1") return true;
    if (pinned === "0") return false;
    const coarse = globalThis.matchMedia?.("(pointer: coarse)")?.matches === true;
    const narrowWindow = globalThis.matchMedia?.(NARROW_QUERY)?.matches === true;
    return coarse || narrowWindow;
  };
  const apply = () => {
    d.documentElement.classList.toggle("zcode-narrow", resolve());
    scheduleSync();
  };
  apply();
  // 设置页开关广播（TouchOptimizedSwitchRow）：翻旗子并重投影抽屉。
  globalThis.addEventListener?.(TOUCH_OPT_EVENT, apply);
}

const SHELL_STATE_SELECTOR = [
  SHELL_SELECTOR,
  "[" + SETTINGS_SURFACE_ATTR + "]",
  SETTINGS_BACK_SELECTOR,
  RIGHT_DRAWER_SELECTOR,
].join(",");

function containsShellState(nodes: NodeList): boolean {
  for (const node of nodes) {
    if (node instanceof Element && (node.matches(SHELL_STATE_SELECTOR) || node.querySelector(SHELL_STATE_SELECTOR))) {
      return true;
    }
  }
  return false;
}

function attachObservers(): void {
  const d = doc();
  if (!d?.body) return;
  // 仅工作区/设置/右抽屉的挂载与标记翻转需要同步；流式文本、图标和列表的变更不查询整个文档。
  new MutationObserver((records) => {
    const shellChanged = records.some((record) => {
      if (record.type === "childList") {
        return containsShellState(record.addedNodes) || containsShellState(record.removedNodes);
      }
      return record.attributeName !== "aria-hidden" || (record.target as Element).matches(RIGHT_DRAWER_SELECTOR);
    });
    if (shellChanged) scheduleSync();
  }).observe(d.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [SIDEBAR_VISIBLE_ATTR, SETTINGS_SURFACE_ATTR, "aria-hidden"],
  });
}

/**
 * 窄屏 CSS（0.3.9，装机反馈"顶栏按钮太小不好点"＋"任务栏和顶栏冲突"）。
 * 全部限定在 `html.zcode-narrow` 下（本模块的 matchMedia 旗子），宽屏一条都不生效。
 * 上游是桌面形态的密度：按钮 size-7（28px）、标题贴左上角。手机手指按不准 28px，
 * 而顶部浮层（☰/新建/返回）是 absolute 悬在标题栏同一行、窄屏就和标题挤在一起。
 * 这里只做三件事，不改上游任何 TSX 逻辑：
 *  1. 触控目标放大到 ≥44px（Apple HIG / Material 的最小可点尺寸），只碰"顶部浮层按钮 + 输入条
 *     工具钮 + 会话行本体"这三类；不碰 #sidebar 里所有 button —— 那会把页签药丸（h-6）撑变形。
 *  2. 窄屏把主列标题行整体下移一行浮层的高度（浮层 h-14），☰/返回/新建那一排不再压在标题上；
 *     同时撤掉上游为桌面窗控留的左偏移（pl-38）——垂直让位之后它只会白白吃掉 152px 标题宽度。
 *  3. 抽屉展开时 ☰ 会被遮罩盖住（标准移动抽屉形态）：点遮罩 = 收起，见下面的点击代理。
 */
const NARROW_CSS = `
/* 旋转由 CSS 直接切换布局；等待 JS 时也不会残留横屏遮罩。 */
#zcode-narrow-scrim { display:none; opacity:0; pointer-events:none; }
@media ${PORTRAIT_QUERY} {
  html.zcode-narrow [data-workspace-shell] > #sidebar {
    position:fixed;
    inset:0 auto 0 0;
    z-index:30;
    width:min(264px, 82vw);
    max-width:82vw;
    background:var(--color-background);
    opacity:1;
    transform:translateX(-102%);
    transition:transform 200ms ease;
  }
  html.zcode-narrow [data-workspace-shell][data-zcode-sidebar-visible="1"] > #sidebar {
    transform:translateX(0);
    box-shadow:2px 0 16px rgba(0,0,0,.35);
  }
  html.zcode-narrow #zcode-narrow-scrim:not([hidden]) {
    display:block;
    opacity:1;
    pointer-events:auto;
    position:fixed;
    inset:0;
    z-index:25;
    background:rgba(0,0,0,.45);
  }
}
[data-mobile-remote-root-host="true"] > .h-dvh { height:100%; }
html.zcode-narrow [data-app-usage] button { min-height:44px; }
html.zcode-narrow [data-app-usage] [role="tablist"] { height:auto; min-height:44px; }
html.zcode-narrow [data-usage-heatmap-scroll] { overscroll-behavior-x:contain; }
/* 顶栏浮层（☰/返回/前进/新建）：原生 MainActivity 已通过 WebView LayoutParams.margins
   将状态栏/刘海/导航条/IME 完整让出，HTML 视口从安全区下方开始，0.5rem 留白即可避免压边。 */
html.zcode-narrow [class*="topoverlayer"] {
  top: 0.5rem;
}
/* 0.4.10 裁切修复：桌面探针（topbar-clip-probe.mjs）抓到 inline-flex overflow-hidden
   sw=44/cw=28 这个容器——上游把新建钮包进固定 w-7(28px)+overflow-hidden 的显隐动画包装
   （DesktopTopOverlay.tsx 的 isNewTaskButtonVisible div），按钮撑到 44px 后右半边被
   包装裁掉（装机截图"最右边的图标被裁一块"）。放行：包装宽度交还给内容，动画从 w-7
   变宽（触屏端新建钮本就常驻，动画价值为零）。 */
html.zcode-narrow [class*="topoverlayer"] [class*="overflow-hidden"] {
  width: auto;
  overflow: visible;
}
html.zcode-narrow [class*="topoverlayer"] button,
html.zcode-narrow [data-testid="web-sidebar-toggle"],
html.zcode-narrow [data-testid="desktop-top-nav-back"],
html.zcode-narrow [data-testid="conversation-new-task"],
html.zcode-narrow [data-testid="task-new-button"] {
  min-width: 44px;
  min-height: 44px;
}
html.zcode-narrow [class*="topoverlayer"] button svg {
  width: 1.25rem;
  height: 1.25rem;
}
/* 输入条那排：44px 触控目标（不在状态栏下，不下移）。 */
html.zcode-narrow [data-testid="v4-composer-send"],
html.zcode-narrow [data-testid="chat-attachment-button"],
html.zcode-narrow [data-testid="chat-mode-select-trigger"],
html.zcode-narrow [data-testid="chat-model-select-trigger"],
html.zcode-narrow [data-testid="chat-thought-level-select-trigger"],
html.zcode-narrow [data-testid="composer-workspace-trigger"] {
  min-width: 44px;
  min-height: 44px;
}
/* 会话行本体（时间线/分组/项目三种视图共用 data-task-item-key）：32px 的行高手指按不准。 */
html.zcode-narrow [data-task-item-key] {
  min-height: 44px;
}
/* 主列头部的图标钮（侧栏/终端/帮助/更多，上游全 size-4 + icon-md≈28px）。
   0.4.10：装机截图这排贴着屏幕右缘，44px×4 在窄屏放不进、最右被裁——收档 40px/1.25rem：
   仍远大于桌面 28px（触控够按），又给标题行让出宽度。浮层那排（☰/返回/新建）保持 44px
   （有专属 overflow 放行，且靠左不贴边）。
   0.4.11 A4：终端按钮隐藏——端侧没有 PTY（ITerminalService 未注册），点开只会得到
   一个报错面板。隐藏比"死按钮"诚实，也比注册一个空壳终端（create 就 throw）干净。 */
html.zcode-narrow [data-testid="terminal-toggle"] {
  display: none;
}
html.zcode-narrow [data-testid="side-pane-toggle"],
html.zcode-narrow [data-testid="workspace-more-button"],
html.zcode-narrow [data-testid="workspace-help-menu-trigger"] {
  min-width: 40px;
  min-height: 40px;
}
html.zcode-narrow [data-testid="side-pane-toggle"] svg,
html.zcode-narrow [data-testid="terminal-toggle"] svg,
html.zcode-narrow [data-testid="workspace-more-button"] svg,
html.zcode-narrow [data-testid="workspace-help-menu-trigger"] svg {
  width: 1.25rem;
  height: 1.25rem;
}
/* 标题行到浮层下面：顶部留白 = 浮层 0.5rem + h-14 (3.5rem) = 4rem，标题与动作组紧接浮层底沿。 */
html.zcode-narrow [data-testid="workspace-header"] {
  padding-top: 4rem;
  padding-left: 0.5rem;
  height: calc(4rem + 3rem);
}
html.zcode-narrow [data-testid="workspace-header"] > div.h-12 {
  padding-left: 0.5rem;
}
/* 整页视图（自动化 / 工作流 / 插件市场）正文让出浮层行：
   旧规则 :has(> [data-testid="plugin-store-title"]) 因 plugin-store-root 包裹层不命中，
   且完全遗漏了自动化/工作流页面。这里同时按 WorkspaceShellLayout 的 data-workspace-fullpage-main
   标记与内容特征兜底，确保本地和远程所有全页视图都不被浮层遮挡。 */
html.zcode-narrow [data-workspace-fullpage-main="true"],
html.zcode-narrow main:has([data-automations-content]),
html.zcode-narrow main:has([data-testid="plugin-store-root"]) {
  padding-top: 4rem;
}
html.zcode-narrow [data-testid="settings-page"] main h2 {
  padding-right: 2.5rem;
}
/* 横屏矮视口紧凑适配：主列标题行与顶栏浮层同行并排，省出 4rem 垂直高度，避免底部发送按钮被裁切。 */
@media (max-height: 520px) and (min-width: 600px) {
  html.zcode-narrow [class*="topoverlayer"] {
    top: 0.25rem;
  }
  html.zcode-narrow [data-testid="workspace-header"] {
    padding-top: 0;
    height: 3.5rem;
  }
  html.zcode-narrow [data-workspace-shell][data-zcode-sidebar-visible="0"] [data-testid="workspace-header"] > div.h-12 {
    padding-left: 12.25rem;
  }
  html.zcode-narrow [data-workspace-shell][data-zcode-sidebar-visible="1"] [data-testid="workspace-header"] > div.h-12 {
    padding-left: 0.5rem;
  }
  html.zcode-narrow [data-workspace-shell][data-zcode-sidebar-visible="0"] [data-workspace-fullpage-main="true"],
  html.zcode-narrow [data-workspace-shell][data-zcode-sidebar-visible="0"] main:has([data-automations-content]),
  html.zcode-narrow [data-workspace-shell][data-zcode-sidebar-visible="0"] main:has([data-testid="plugin-store-root"]) {
    padding-top: 3.75rem;
  }
  html.zcode-narrow [data-workspace-shell][data-zcode-sidebar-visible="1"] [data-workspace-fullpage-main="true"],
  html.zcode-narrow [data-workspace-shell][data-zcode-sidebar-visible="1"] main:has([data-automations-content]),
  html.zcode-narrow [data-workspace-shell][data-zcode-sidebar-visible="1"] main:has([data-testid="plugin-store-root"]) {
    padding-top: 0.5rem;
  }
  html.zcode-narrow [data-testid="v4-timeline"] > div::before {
    flex-basis: 3.6rem;
    min-height: 3.6rem;
  }
}
`;

let cssInjected = false;
function ensureNarrowCss(): void {
  if (cssInjected || !doc()) return;
  const style = doc()!.createElement("style");
  style.id = "zcode-narrow-css";
  style.textContent = NARROW_CSS;
  doc()!.head?.appendChild(style);
  cssInjected = true;
}

// 顶栏证人链（0.4.7，装机反馈"顶栏按钮调大下移没效果"）。
// 桌面 playwright 实测（topbar-measure.mjs）证明规则命中、rect 72x72@y=40 —— 同一份
// 数字到装机后"没效果"，中间那层是黑的。侧栏三版的教训（每次靠猜根因）不再犯：
// 这里把**页面里量到的真值**持续写进 localStorage（与自检页同源），装机的自检报告
// M11 直接回答三件事：CSS 旗子挂没挂（zcode-narrow）、按钮实际多大（rect）、
// 浮层实际多高（overlay top）+ 原生 insets 读数（哪条带被垫了）。
// 读数为空 = shell 从没 boot 过（旧缓存/启动崩了）；读数小而装机仍说小 = 设备缩放。
const TOPBAR_DIAG_KEY = "zcode-mobile.topbar.diag";
function recordTopbarDiag(): void {
  const d = doc();
  if (!d) return;
  const toggle = d.querySelector<HTMLElement>(SIDEBAR_TOGGLE_SELECTOR);
  const overlay = d.querySelector<HTMLElement>('[class*="topoverlayer"]');
  if (!toggle || !overlay) return;
  try {
    globalThis.localStorage?.setItem(
      TOPBAR_DIAG_KEY,
      JSON.stringify({
        at: Date.now(),
        narrow: isNarrow(),
        // 浮层的 top 与 toggle 的 rect 都是 CSS px（装机判"有没有下移/调大"就靠这两个）。
        overlayTopPx: Math.round(parseFloat(getComputedStyle(overlay).top) || 0),
        toggleRect: (() => {
          const r = toggle.getBoundingClientRect();
          return `${Math.round(r.width)}x${Math.round(r.height)}@y=${Math.round(r.top)}`;
        })(),
        toggleSvgPx: (() => {
          const s = toggle.querySelector("svg");
          return s ? Math.round(s.getBoundingClientRect().width) : null;
        })(),
        dpr: globalThis.devicePixelRatio || 1,
        // 原生垫边读数（设备像素）：装机"底部黑条/贴手势线"类反馈靠它判通道值。
        insets:
          (globalThis as { __zcodeInsetsDebug?: { current(): Record<string, number> } })
            .__zcodeInsetsDebug?.current?.() ?? null,
      }),
    );
  } catch {
    // 证人不值当抛穿启动：写不进 localStorage 的宿主（隐私模式）本来就装不了机。
  }
}

export function installNarrowSidebarDrawer(): void {
  if (installed) return;
  const d = doc();
  if (!d) return;
  installed = true;
  portrait = globalThis.matchMedia(PORTRAIT_QUERY);
  if (portrait.addEventListener) portrait.addEventListener("change", scheduleSync);
  else portrait.addListener(scheduleSync);
  ensureNarrowCss();

  armNarrowFlag();
  attachObservers();
  // 上游按钮可能随 React 重挂载换 DOM 节点，所以事件挂在 document 上而不是按钮上。
  // 必须是**捕获阶段**（capture:true）：React 的合成事件挂在 #root 容器上，任务行的 onSelectTask
  // 会 stopPropagation()，把原生事件挡在 #root 之下 —— 挂在冒泡阶段的这个监听器压根收不到那一声，
  // 0.3.8 e2e 里"点任务行抽屉没收起"就是踩在这条上。捕获阶段在事件到达 #root 之前就触发，
  // 谁也拦不住这里。不 preventDefault：选择会话仍由 React 正常处理，这里只补一次"选完收起"。
  d.addEventListener(
    "click",
    (event) => {
      // 0.4.9：点行收起/点遮罩收起都是**抽屉态**的行为——横屏并排时侧栏常驻，
      // 点任务行选会话不该把侧栏收走（那是桌面行为）。
      if (!isDrawerMode()) return;
      const target = event.target as Element | null;
      if (!target || typeof target.closest !== "function") return;
      const toggle = d.querySelector<HTMLElement>(SIDEBAR_TOGGLE_SELECTOR);
      // 点遮罩 = 收起：代点那个切换按钮，让 React 保持唯一状态源。
      if (scrim && (target === scrim || scrim.contains(target))) {
        toggle?.click();
        return;
      }
      // 抽屉里点设备切换列表项时由切换器自己决定何时关闭或切 Root，避免误关下拉面板。
      if (target.closest("[data-mobile-target-switcher]")) return;
      // 抽屉里选完任务/项目就收起：只在命中行且抽屉**开着**时延迟到当前事件冒泡结束后再收起，
      // 避免在 capture 阶段同步 toggle 把 #sidebar 设为 inert 截断 React 对本次点击的响应。
      if (!target.closest(DRAWER_DISMISS_SELECTOR)) return;
      // 0.4.10（装机"竖屏点归档，侧边栏就缩回去，没法归档"）：任务行右侧的归档/置顶/文件树
      // 都是嵌在 [data-task-item-key] 行内的 <button>（TaskListItem.tsx:432/446/499），
      // 点它们本该就地操作，却被"点行=选会话"的收起逻辑连坐。判据：命中**行内按钮**就不收起
      // （让按钮的 React onClick 正常跑）；点行的非按钮区（标题文字）才收起。项目 tab 不受影响。
      if (target.closest("[data-task-item-key] button, [data-task-item-key] [role='button']")) return;
      if (!reactSaysVisible()) return;
      globalThis.setTimeout(() => {
        if (!isDrawerMode() || !reactSaysVisible()) return;
        d.querySelector<HTMLElement>(SIDEBAR_TOGGLE_SELECTOR)?.click();
      }, 0);
    },
    { capture: true },
  );
  globalThis.addEventListener?.("resize", () => scheduleTopbarDiag(500), { passive: true });
  d.addEventListener?.("visibilitychange", () => {
    if (d.visibilityState === "visible") {
      scheduleSync();
    }
  });

  // 手势读取 React 的目标状态，避免重新测量过渡动画里的面板。
  let swipe: { x: number; y: number } | null = null;
  (globalThis as { __zcodeHandleBack?: () => boolean }).__zcodeHandleBack = handleNativeBack;
  (globalThis as { __zcodeDismissDrawer?: () => boolean }).__zcodeDismissDrawer = dismissActiveDrawer;
  d.addEventListener(
    "touchstart",
    (event) => {
      const t = event.touches?.[0];
      if (!isDrawerMode() || !t || isSettingsPageOpen()) {
        swipe = null;
        return;
      }
      // 开着 → 登记滑动（起点不限：scrim 罩屏，横滑哪都算划走）。
      // 关着 → 只有左缘带内的起点才算"呼出"候选。
      swipe =
        reactSaysVisible() || t.clientX <= EDGE_BAND_PX ? { x: t.clientX, y: t.clientY } : null;
    },
    { passive: true },
  );
  d.addEventListener(
    "touchmove",
    (event) => {
      if (!swipe || !isDrawerMode()) return;
      const t = event.touches?.[0];
      if (!t) return;
      const dx = t.clientX - swipe.x;
      const dy = t.clientY - swipe.y;
      if (Math.abs(dx) <= Math.abs(dy) * 1.5) return; // 纵向主导：不是边缘手势
      const opened = reactSaysVisible();
      const fired = opened ? dx <= -SWIPE_OPEN_THRESHOLD_PX : dx >= SWIPE_OPEN_THRESHOLD_PX;
      if (fired) {
        // 判定成立即清空，避免同一次滑动重复触发（touchend 前还会连续回调 touchmove）。
        swipe = null;
        doc()?.querySelector<HTMLElement>(SIDEBAR_TOGGLE_SELECTOR)?.click();
      }
    },
    { passive: true },
  );
  d.addEventListener(
    "touchend",
    (event) => {
      if (!swipe) return;
      const t = event.changedTouches?.[0];
      const dx = t ? t.clientX - swipe.x : 0;
      const dy = t ? t.clientY - swipe.y : 0;
      swipe = null;
      if (!isDrawerMode()) return;
      // 短横划兜底：够不上阈值（24px~阈值之间）但方向明确、基本纯水平的滑动，
      // 视为"想开/想收"的一次拨动。纵向分量 ≤20px 排除列表滚动收尾的斜划。
      const horizontalFlick = Math.abs(dx) >= 24 && Math.abs(dx) > Math.abs(dy) * 1.5 && Math.abs(dy) <= 20;
      if (!horizontalFlick) return;
      const opened = reactSaysVisible();
      const wants = opened ? dx < 0 : dx > 0;
      if (wants) doc()?.querySelector<HTMLElement>(SIDEBAR_TOGGLE_SELECTOR)?.click();
    },
    { passive: true },
  );
  d.addEventListener("touchcancel", () => {
    swipe = null;
  }, { passive: true });
}
