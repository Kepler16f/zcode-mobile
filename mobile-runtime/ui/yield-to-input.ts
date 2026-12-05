/**
 * 复合长链之前先让出一次浏览器宏任务，让积压触摸/点击先派发，避免主线程看似假死。
 * 放在零依赖模块中，避免 git-service 等轻量模块引入整条 agent/rpc 依赖树。
 */
const inputYieldChannel =
  typeof MessageChannel !== "undefined" ? new MessageChannel() : null;
const yieldWaiters: Array<() => void> = [];

function drainYieldWaiter(): void {
  const next = yieldWaiters.shift();
  if (yieldWaiters.length === 0 && inputYieldChannel) {
    inputYieldChannel.port1.onmessage = null;
  }
  next?.();
}

export function yieldToInput(): Promise<void> {
  if (!inputYieldChannel) return Promise.resolve();
  return new Promise((resolve) => {
    yieldWaiters.push(resolve);
    if (!inputYieldChannel.port1.onmessage) {
      inputYieldChannel.port1.onmessage = drainYieldWaiter;
    }
    inputYieldChannel.port2.postMessage(null);
  });
}
