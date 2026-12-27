import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { rmSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compatPlugin } from "../compat/build-plugin.mjs";

const root = path.resolve(import.meta.dirname, "../..");
const esbuild = createRequire(path.join(root, "zcode/apps/zcode-cli/package.json"))("esbuild");
const outfile = path.join(root, "tmp", "sync-test-" + process.pid + ".mjs");
try {
  await esbuild.build({
    stdin: { resolveDir: root, contents: `
      export * as vfs from "./mobile-runtime/compat/vfs.mjs";
      export { createSkillSyncService } from "./zcode/packages/services/src/skill-sync/skillSyncService.ts";
      export { createPluginSyncService } from "./zcode/packages/services/src/plugin-sync/pluginSyncService.ts";
    ` },
    platform: "browser", format: "esm", bundle: true, outfile,
    inject: [path.join(root, "mobile-runtime/compat/shims/buffer.mjs")],
    define: { "process.env.HOME": '"/root"', "process.env.USERPROFILE": '""' },
    plugins: [compatPlugin()],
  });
  const { vfs, createSkillSyncService, createPluginSyncService } = await import(pathToFileURL(outfile));
  vfs.setFsEngine("memory");
  vfs.memory.reset();
  function put(file, text) {
    vfs.mkdir(path.posix.dirname(file), { recursive: true });
    vfs.writeFile(file, text, {}, "writeFile");
  }
  const skill = "/root/.zcode/skills/demo/SKILL.md";
  const plugin = "/root/.zcode/plugins/demo/.zcode-plugin/plugin.json";
  put(skill, "---\nname: demo\ndescription: Example\n---\nSample skill");
  put(plugin, JSON.stringify({ name: "demo", version: "1.0.0" }));
  put("/root/.zcode/cli/config.json", JSON.stringify({ plugins: { dirs: ["/root/.zcode/plugins/demo"] } }));
  const skills = createSkillSyncService();
  const plugins = createPluginSyncService();
  const skillList = await skills.listLocalUserSkillCandidates();
  const pluginList = await plugins.listLocalUserPluginCandidates();
  assert.equal(skillList.candidates.length, 1);
  assert.equal(pluginList.candidates.length, 1);
  const a = await skills.exportSkillsArchive({ skillIds: [skillList.candidates[0].id] });
  const b = await plugins.exportPluginsArchive({ pluginIds: [pluginList.candidates[0].id] });
  assert.ok(gunzipSync(a.archive).includes("Sample skill"));
  assert.ok(gunzipSync(b.archive).includes("plugin.json"));
  vfs.memory.reset();
  await skills.importSkillsArchive({ archive: a.archive });
  await plugins.importPluginsArchive({ archive: b.archive });
  assert.match(vfs.readFileSync(skill, "utf8"), /Sample skill/);
  assert.equal((await plugins.listLocalUserPluginCandidates()).candidates.length, 1);
  put(skill, "---\nname: demo\n---\nEdited");
  await skills.importSkillsArchive({ archive: a.archive });
  await plugins.importPluginsArchive({ archive: b.archive });
  assert.match(vfs.readFileSync(skill, "utf8"), /Edited/);
  assert.equal((await plugins.listLocalUserPluginCandidates()).candidates.length, 1);
  console.log("mobile-sync-smoke: PASS");
} finally {
  rmSync(outfile, { force: true });
}
