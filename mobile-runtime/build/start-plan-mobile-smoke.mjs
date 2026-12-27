import assert from "node:assert/strict";
import path from "node:path";
import {createRequire} from "node:module";
import {fileURLToPath,pathToFileURL} from "node:url";
import {readFileSync,rmSync} from "node:fs";
const root=fileURLToPath(new URL("../../",import.meta.url));
const require=createRequire(path.join(root,"zcode/apps/zcode-cli/package.json"));
const out=path.join(root,"tmp/start-plan-test.mjs");
try{
 await require("esbuild").build({stdin:{contents:`
  export {createMobileAccountSource} from './mobile-runtime/ui/account.ts';
  export {validateZaiAccountProviderAvailability} from '@zcode/services/deep/model-provider/codingPlanProviderAvailability.js';
  export {ProviderConfigMap,ProviderConfigResolver,ModelConfigRules,resolveAccountProviderConfigs} from '@zcode/provider';
  export {decodeZCodeBuiltinRelease} from '@zcode/provider-node';
  export {ZAI_PROVIDER_ID,BIGMODEL_PROVIDER_ID} from '@zcode/shared';
  import { createElement } from 'react';
  import { renderToStaticMarkup } from 'react-dom/server';
  import { ZCodeIntlProvider } from '@/i18n/IntlProvider.js';
  import { ProviderStatusIndicator } from '@/settings/model-provider-section/ProviderStatusIndicator.js';
  export const renderStatus = (props) => renderToStaticMarkup(createElement(
    ZCodeIntlProvider, { initialLocale: 'zh-CN' }, createElement(ProviderStatusIndicator, props),
  ));
 `,resolveDir:root},
  outfile:out,bundle:true,format:"esm",platform:"node",logLevel:"warning",
  alias: { "@": path.join(root, "zcode/packages/ui/src") }, jsx: "automatic",
  banner:{js:'import {createRequire as _createRequire} from "node:module";const require=_createRequire(import.meta.url);'},
  nodePaths:["ui","services","shared","provider","provider-node"].map(n=>path.join(root,`zcode/packages/${n}/node_modules`)).concat(path.join(root,"zcode/node_modules")),
  plugins:[{name:"services-deep",setup(b){b.onResolve({filter:/^@zcode\/services\/deep\//},a=>({path:path.join(root,"zcode/packages/services/src",a.path.slice("@zcode/services/deep/".length).replace(/\.js$/,".ts"))}));}}]});
 const {
   createMobileAccountSource, ZAI_PROVIDER_ID, BIGMODEL_PROVIDER_ID,
   validateZaiAccountProviderAvailability, decodeZCodeBuiltinRelease, renderStatus,
   ProviderConfigMap, ProviderConfigResolver, ModelConfigRules, resolveAccountProviderConfigs,
 } = await import(pathToFileURL(out).href);
 const data=new Map([[`oauth:${ZAI_PROVIDER_ID}:access_token`,"fixture-access"],[`oauth:${BIGMODEL_PROVIDER_ID}:access_token`,"fixture-access"],["zcodejwttoken","fixture-jwt"]]);
 let network=0;
 const source=createMobileAccountSource({credentialService:{load:async k=>data.get(k)??null,save:async(k,v)=>data.set(k,v),delete:async k=>data.delete(k)},
  settingService:{get:async()=>({})},configSource:{},apiClient:{request:async()=>{network++;throw new Error("不应走套餐Key签发接口");}}});
 for(const family of ["zai","bigmodel"]){assert.equal(await source.resolveCodingPlanApiKey({providerId:`account:${family}-start-plan`,family,forceRefresh:false}),"fixture-jwt");}
 data.delete("zcodejwttoken");
 assert.equal(await source.resolveCodingPlanApiKey({providerId:"account:bigmodel-start-plan",family:"bigmodel",forceRefresh:false}),null,"缺少JWT不能冒用OAuth access token");
 assert.equal(network,0);console.log("PASS 两个账号域的Start Plan均使用ZCode JWT；缺失时拒绝、不误走付费Key签发");

 const providerId = "account:zai-start-plan";
 const { config: builtin } = decodeZCodeBuiltinRelease(
   JSON.parse(readFileSync(path.join(root, "zcode/config/provider/zcode-builtin.json"), "utf8")),
 );
 const resolveAccount = (connection) =>
   resolveAccountProviderConfigs({
     configuredProviders: builtin.providers,
     previousProviders: ProviderConfigMap.empty(),
     connections: [{ providerId, ...connection }],
   });
 const resolveModels = (connection) =>
   builtin.providers.overlay(resolveAccount(connection)).get(providerId);
 const provider = { providerId, family: "zai", planKind: "start-plan", apiKey: "fixture-jwt" };
 const availability = async (plans, balances) => {
   const apiClient = {
     request: async () => Response.json({ code: 0, data: { server_time: 1_800_000_000, plans, balances } }),
   };
   return (await validateZaiAccountProviderAvailability([provider], { apiClient }))[providerId];
 };
 const activePlans = [{ status: "active" }];
 const omitted = await availability(activePlans, [{ show_name: "试用余额", total_units: 100 }]);
 assert.deepEqual(omitted, { kind: "available" }, "额度名称不应变成模型 ID");
 assert.deepEqual(resolveModels({ status: omitted.kind }).builtinModelIds, builtin.providers.get(providerId).builtinModelIds);
 const resolution = new ProviderConfigResolver().resolve({
   zcodeBuiltinProviders: builtin.providers,
   zcodeBuiltinProviderTemplates: builtin.providerTemplates,
   zcodeBuiltinModelRules: builtin.modelConfigRules,
   accountProviders: resolveAccount({ status: omitted.kind }),
   personalProviders: ProviderConfigMap.empty(),
   personalModels: ModelConfigRules.empty(),
 });
 const startPlan = resolution.registryProviders.find((item) => item.providerId === providerId);
 assert.ok(startPlan?.models.some((model) => model.modelId === "GLM-5.4"), "GLM-5.4 必须进入可执行 Registry");
 assert.deepEqual(resolveModels({ status: "available", models: [] }).builtinModelIds, []);

 const named = await availability(activePlans, [{ show_name: "GLM 5.4 体验额度", total_units: 100 }]);
 assert.deepEqual(named.models, ["GLM-5.4"]);
 const flashX = await availability(activePlans, [{ show_name: "GLM-5.3-FlashX 体验额度", total_units: 100 }]);
 assert.deepEqual(flashX.models, ["glm-5.3-flashx"]);
 for (const template of ["zai-standard-api", "bigmodel-standard-api"]) {
   const rules = JSON.parse(readFileSync(path.join(root, "zcode/config/provider/zcode-builtin.json"), "utf8"));
   const entry = rules.config.providerConfigRules.templateRules.find(rule => rule.templateId === template);
   assert.ok(entry.config.builtinModelIds.includes("GLM-5.4"), template);
 }
 const explicit = await availability(activePlans, [
   { capabilities: ["model:glm-5.4[1m]"], show_name: "GLM-5.3-Flash", total_units: 100 },
 ]);
 assert.deepEqual(explicit.models, ["GLM-5.4"]);
 assert.deepEqual(resolveModels({ status: explicit.kind, models: explicit.models }).builtinModelIds, ["GLM-5.4"]);

 const future = await availability([{ status: "active", starts_at: 1_800_100_000 }], []);
 assert.equal(future.kind, "pending");
 assert.deepEqual(resolveModels({ status: future.kind, models: future.models }).builtinModelIds, []);
 assert.equal(resolveModels({ status: future.kind, models: future.models }).access.entitled, false);
 const expired = await availability([{ status: "active", ends_at: 1_799_900_000, plan_id: "trial" }], [
   { plan_id: "trial", capabilities: ["model:glm-5.4"], total_units: 100 },
 ]);
 assert.equal(expired.kind, "unavailable");
 assert.equal(resolveModels({ status: expired.kind }).access.entitled, false);
 console.log("PASS Start Plan 处理明确模型、缺失范围、营销名称、待生效和已过期权益");

 const providerStatus = { enabled: true, executable: false };
 const readyBadge = renderStatus({ provider: providerStatus, startPlanAvailable: true });
 assert.match(readyBadge, /data-provider-status="ready"/);
 assert.match(readyBadge, /text-success/);
 const unavailableBadge = renderStatus({ provider: providerStatus });
 assert.match(unavailableBadge, /data-provider-status="unavailable"/);
 assert.match(unavailableBadge, /text-warning/);
 assert.match(renderStatus({ provider: { ...providerStatus, enabled: false }, startPlanAvailable: true }), /data-provider-status="disabled"/);
 console.log("PASS 模型设置状态角标渲染绿色、橙色和停用状态");
}finally{rmSync(out,{force:true});}
