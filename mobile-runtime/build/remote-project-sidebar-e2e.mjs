import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(path.join(root, "zcode/apps/zcode-cli/package.json"));
const { chromium } = require("playwright-core");
const bundle = await require("esbuild").build({
  bundle: true,
  write: false,
  platform: "browser",
  jsx: "automatic",
  alias: { "@": path.join(root, "zcode/packages/ui/src") },
  nodePaths: [path.join(root, "zcode/packages/ui/node_modules"), path.join(root, "zcode/node_modules")],
  stdin: {
    resolveDir: root,
    loader: "tsx",
    contents: `
      import { createRoot } from 'react-dom/client';
      import { MobileRemoteProjectList, MobileRemoteTaskList } from '@/settings/MobileRemoteProjectSidebar.js';
      import { ZCodeIntlProvider } from '@/i18n/IntlProvider.js';
      const directory = {
        projects: [
          { id: 'project-a', hostId: 'local', name: 'First project' },
          { id: 'project-b', hostId: 'local', name: 'Empty project' },
          { id: 'project-a', hostId: 'other-host', name: 'Other host project' },
        ],
        tasks: [
          { taskId: 'task-a', projectId: 'project-a', hostId: 'local', title: 'Project task', workspacePath: '/shared' },
          { taskId: 'task-b', projectId: null, hostId: 'local', title: 'Standalone task', workspacePath: '/shared' },
          { taskId: 'task-c', projectId: 'project-a', hostId: 'other-host', title: 'Other host task', workspacePath: '/shared' },
        ],
      };
      const onOpen = async (target) => { globalThis.openedTarget = target; };
      createRoot(document.getElementById('root')).render(
        <ZCodeIntlProvider initialLocale="en-US">
          <section aria-label="Projects">
            <MobileRemoteProjectList directory={directory} sortBy="updated" onOpen={onOpen} />
          </section>
          <section aria-label="Tasks">
            <MobileRemoteTaskList tasks={directory.tasks.filter(task => task.projectId === null)} sortBy="updated" onOpen={onOpen} />
          </section>
        </ZCodeIntlProvider>,
      );
    `,
  },
});

const browser = await chromium.launch({
  executablePath: "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
});
try {
  const page = await browser.newPage({ viewport: { width: 393, height: 851 }, hasTouch: true });
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const projects = page.getByRole("region", { name: "Projects" });
  const tasks = page.getByRole("region", { name: "Tasks" });
  await projects.getByRole("button", { name: "First project" }).tap();
  assert.equal(await projects.locator("[data-remote-project-id]").count(), 3);
  assert.equal(await projects.getByText("Standalone task").count(), 0);
  assert.equal(await tasks.getByText("Project task").count(), 0);
  assert.equal(await projects.getByText("Other host task").count(), 0);
  await projects.getByText("Project task").tap();
  assert.equal(await page.evaluate(() => globalThis.openedTarget.taskId), "task-a");
  await projects.getByRole("button", { name: "Other host project" }).tap();
  await projects.getByText("Other host task").tap();
  assert.equal(await page.evaluate(() => globalThis.openedTarget.hostId), "other-host");
  await projects.locator('[data-remote-project-id="project-b"]').getByRole("button", { name: "Open Workspace" }).tap();
  assert.deepEqual(await page.evaluate(() => globalThis.openedTarget), { projectId: "project-b", hostId: "local" });
  await tasks.getByRole("button", { name: "Standalone task" }).tap();
  assert.equal(await page.evaluate(() => globalThis.openedTarget.taskId), "task-b");
  console.log("remote-project-sidebar-e2e: PASS");
} finally {
  await browser.close();
}
