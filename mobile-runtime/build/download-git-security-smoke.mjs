// 覆盖下载路径授权、原生主题异常和 Git 附着；网络与仓库均为本地隔离夹具。
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspace = path.resolve(root, "..");
const require = createRequire(path.join(workspace, "zcode/apps/zcode-cli/package.json"));
const esbuild = require("esbuild");
const git = createRequire(path.join(root, "package.json"))("isomorphic-git");
const tmp = fs.mkdtempSync(path.join(workspace, "tmp/download-git-smoke-"));
const bundle = path.join(tmp, "bundle.mjs");
await esbuild.build({
  stdin: {
    contents: `export {makeFetchTool} from ${JSON.stringify(path.join(root, "ui/fetch-tool.ts"))};
export {makeGitTool} from ${JSON.stringify(path.join(root, "ui/git-tool.ts"))};
export {installSystemThemeMediaShim} from ${JSON.stringify(path.join(root, "ui/system-theme-media.ts"))};
export {createMobileFileSystemPort} from ${JSON.stringify(path.join(root, "ports/file-system.mjs"))};
export * as vfs from ${JSON.stringify(path.join(root, "compat/vfs.mjs"))};`,
    resolveDir: path.join(root, "ui"),
  },
  outfile: bundle, bundle: true, format: "esm", platform: "node", target: "node24", logLevel: "warning",
});
const { makeFetchTool, makeGitTool, installSystemThemeMediaShim, createMobileFileSystemPort, vfs } = await import(pathToFileURL(bundle).href);
const check = (condition, message) => { if (!condition) throw new Error(message); };
const denied = async (action) => {
  try { await action(); } catch (error) {
    check(error.code === "permission_denied", `错误码应为 permission_denied：${String(error)}`);
    return;
  }
  throw new Error("越界写入未被拒绝");
};
vfs.setFsEngine("memory");
vfs.mkdir("/work/audit-a", { recursive: true });
vfs.mkdir("/work/audit-b", { recursive: true });
const port = createMobileFileSystemPort(vfs, { workspaceRoot: "/work/audit-a" });
let requests = 0;
const payload = Uint8Array.from([0, 255, 1, 128, 42]);
globalThis.zcodeGitHttp = { call() {
  requests++;
  return JSON.stringify({ statusCode: 200, headers: {"content-type": "application/octet-stream"}, bodyBase64: Buffer.from(payload).toString("base64") });
} };
const download = makeFetchTool("/work/audit-a", port);
const args = { action: "download", url: "https://audit.invalid/file", path: "nested/binary.bin" };
await download.handler(args);
check(Buffer.from(vfs.readFileSync("/work/audit-a/nested/binary.bin")).equals(Buffer.from(payload)), "下载二进制字节不一致");
const beforeDenied = requests;
await denied(() => download.handler({ ...args, path: "../audit-b/out.bin" }));
await denied(() => download.handler({ ...args, path: "/work/audit-b/out.bin" }));
check(requests === beforeDenied, "授权失败时不应先发 HTTP 请求");
port.grantRoot("/work/audit-b/out.bin");
await download.handler({ ...args, path: "../audit-b/out.bin" });
check(Buffer.from(vfs.readFileSync("/work/audit-b/out.bin")).equals(Buffer.from(payload)), "授权后未写入");
port.revokeRoot("/work/audit-b/out.bin");
await denied(() => download.handler({ ...args, path: "../audit-b/out.bin" }));
vfs.symlinkSync("../audit-b", "/work/audit-a/other");
await denied(() => download.handler({ ...args, path: "other/linked.bin" }));
check(!vfs.existsSync("/work/audit-b/linked.bin"), "符号链接绕过授权");
console.log("PASS 下载：二进制、预检、路径越界、授权重试和符号链接");

globalThis.zcodeUi = { systemDark() { throw new Error("mock theme failure"); } };
globalThis.matchMedia = () => ({ matches: false });
installSystemThemeMediaShim();
check(globalThis.matchMedia("(prefers-color-scheme: dark)").matches === false, "主题桥失败应使用默认值");
delete globalThis.zcodeUi;
console.log("PASS 主题：首次调用抛错时仍可启动");

const source = path.join(tmp, "remote");
const target = path.join(tmp, "target");
fs.mkdirSync(source); fs.mkdirSync(target);
const gitCmd = (args) => execFileSync("git", args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
gitCmd(["init", "--initial-branch=trunk", source]);
fs.writeFileSync(path.join(source, "README.md"), "remote content\n");
gitCmd(["-C", source, "add", "."]);
gitCmd(["-C", source, "-c", "user.name=Audit", "-c", "user.email=audit@example.invalid", "commit", "-m", "fixture"]);
fs.writeFileSync(path.join(target, "README.md"), "local changes\n");
globalThis.self = globalThis;
globalThis.git = git;
globalThis.zcodeGitHttp = { call(raw) {
  const input = JSON.parse(raw);
  const body = input.method === "POST"
    ? execFileSync("git", ["upload-pack", "--stateless-rpc", source], { input: Buffer.from(input.bodyBase64, "base64") })
    : Buffer.concat([Buffer.from("001e# service=git-upload-pack\n0000"), execFileSync("git", ["upload-pack", "--stateless-rpc", "--advertise-refs", source])]);
  return JSON.stringify({ statusCode: 200, headers: { "content-type": input.method === "POST" ? "application/x-git-upload-pack-result" : "application/x-git-upload-pack-advertisement" }, bodyBase64: body.toString("base64") });
} };
const tool = makeGitTool(target.replaceAll("\\", "/"), fs);
const result = await tool.handler({action: "clone", url: "https://audit-user:audit-token@audit.invalid/repo.git", dir: "."});
check(!(fs.readFileSync(path.join(target, ".git/config"), "utf8").includes("audit-token")), "clone 将凭据写入仓库配置");
check(!result.includes("audit-token"), "clone 输出泄露凭据");
check((await git.currentBranch({fs, dir: target})) === "trunk", `默认分支附着失败：${result}`);
check((await git.resolveRef({fs, dir: target, ref:"HEAD"})) === gitCmd(["-C", source, "rev-parse", "HEAD"]).trim(), "HEAD 未指向远端提交");
check(fs.readFileSync(path.join(target, "README.md"), "utf8") === "local changes\n", "附着时覆盖了工作树");
await tool.handler({action: "clone", url: "https://audit-user:audit-token@audit.invalid/repo.git", dir: "child-clone"});
check(!(fs.readFileSync(path.join(target, "child-clone/.git/config"), "utf8").includes("audit-token")), "子目录 clone 将凭据写入仓库配置");
const beforeRemotes = await git.listRemotes({fs, dir: target});
try { await tool.handler({action:"clone", url:"https://audit.invalid/other.git", dir:"."}); throw new Error("已有仓库未被拒绝"); }
catch (error) { check(String(error).includes("已有") || String(error).includes("已存在"), `已有仓库错误不明确：${error}`); }
check(JSON.stringify(await git.listRemotes({fs, dir: target})) === JSON.stringify(beforeRemotes), "已有远端被覆盖");
console.log("PASS Git：附着默认分支、保留工作树、保护已有仓库");

// 验证附着后 `.git/index` 同步与后续 pull 写文件（不再出现全量暂存删除 + pull 冲突）：
const syncTarget = path.join(tmp, "sync-target");
fs.mkdirSync(syncTarget);
fs.writeFileSync(path.join(source, "clean.txt"), "v1\n");
gitCmd(["-C", source, "add", "clean.txt"]);
gitCmd(["-C", source, "-c", "user.name=Audit", "-c", "user.email=audit@example.invalid", "commit", "-m", "with-clean"]);
fs.writeFileSync(path.join(syncTarget, "clean.txt"), "v1\n");
fs.writeFileSync(path.join(syncTarget, "README.md"), "local edits\n");
const syncTool = makeGitTool(syncTarget.replaceAll("\\", "/"), fs);
await syncTool.handler({ action: "clone", url: "https://audit.invalid/repo.git", dir: "." });
const attachStatus = await syncTool.handler({ action: "status" });
check(!attachStatus.includes("暂存删除"), `附着后不应把已知文件标成暂存删除：${attachStatus}`);
check(!attachStatus.includes("clean.txt"), `字节一致的文件应干净未改：${attachStatus}`);
check(attachStatus.includes("README.md") && attachStatus.includes("未暂存修改"), `本地修改文件应标为未暂存修改：${attachStatus}`);
// 远端更新 clean.txt，pull 必须真 fetch 并把新内容写入工作树：
fs.writeFileSync(path.join(source, "clean.txt"), "v2\n");
fs.writeFileSync(path.join(source, "added.txt"), "new-file\n");
gitCmd(["-C", source, "add", "clean.txt", "added.txt"]);
gitCmd(["-C", source, "-c", "user.name=Audit", "-c", "user.email=audit@example.invalid", "commit", "-m", "v2"]);
await syncTool.handler({ action: "pull" });
check(fs.readFileSync(path.join(syncTarget, "clean.txt"), "utf8") === "v2\n", "pull 未更新工作区 clean.txt");
check(fs.readFileSync(path.join(syncTarget, "added.txt"), "utf8") === "new-file\n", "pull 未写入新增文件 added.txt");

// 验证「无 .git/index 的手动对齐仓库」在 pull 时能自动补齐索引并写入远端更新：
fs.rmSync(path.join(syncTarget, ".git/index"), { force: true });
fs.writeFileSync(path.join(source, "added.txt"), "v3-after-manual\n");
gitCmd(["-C", source, "add", "added.txt"]);
gitCmd(["-C", source, "-c", "user.name=Audit", "-c", "user.email=audit@example.invalid", "commit", "-m", "v3"]);
await syncTool.handler({ action: "pull" });
check(fs.readFileSync(path.join(syncTarget, "added.txt"), "utf8") === "v3-after-manual\n", "缺失 .git/index 时 pull 未修复并写入文件");

// 验证空目录 attach-clone（dir="."）真实检出工作树，以及 init + remote + pull 在未出生分支上可用：
const emptyTarget = path.join(tmp, "empty-target");
fs.mkdirSync(emptyTarget);
await makeGitTool(emptyTarget.replaceAll("\\", "/"), fs).handler({ action: "clone", url: "https://audit.invalid/repo.git", dir: "." });
check(fs.readFileSync(path.join(emptyTarget, "added.txt"), "utf8") === "v3-after-manual\n", "空目录 clone 到 '.' 未检出工作树文件");

const unbornTarget = path.join(tmp, "unborn-target");
fs.mkdirSync(unbornTarget);
const unbornTool = makeGitTool(unbornTarget.replaceAll("\\", "/"), fs);
await unbornTool.handler({ action: "init" });
await unbornTool.handler({ action: "remote", url: "https://audit.invalid/repo.git" });
await unbornTool.handler({ action: "pull" });
check(fs.readFileSync(path.join(unbornTarget, "added.txt"), "utf8") === "v3-after-manual\n", "未出生分支 pull 未写入远端文件");
console.log("PASS Git：附着索引对齐、空目录检出、无索引恢复与未出生分支 pull 写入");
