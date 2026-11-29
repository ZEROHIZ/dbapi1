/**
 * @file index.ts
 * @description 服务启动入口，负责加载配置、挂载路由、启动 HTTP 服务并在未配置鉴权时输出安全提醒。
 */

"use strict";

import environment from "@/lib/environment.ts";
import config from "@/lib/config.ts";
import "@/lib/initialize.ts";
import server from "@/lib/server.ts";
import routes from "@/api/routes/index.ts";
import logger from "@/lib/logger.ts";
import AccountManager from "@/lib/account-manager.ts";

const startupTime = performance.now();

(async () => {
  logger.header();

  logger.info("<<<< doubao free server >>>>");
  logger.info("Version:", environment.package.version);
  logger.info("Process id:", process.pid);
  logger.info("Environment:", environment.env);
  logger.info("Service name:", config.service.name);

  server.attachRoutes(routes);
  await server.listen();

  config.service.bindAddress &&
    logger.success("Service bind address:", config.service.bindAddress);

  const settings = AccountManager.getSettings();
  const hasAdminPassword = Boolean(environment.adminPassword || settings.adminPassword);
  const hasApiKeys = environment.apiKeys.length > 0 || AccountManager.getActiveApiKeys().length > 0;
  if (!hasAdminPassword || !hasApiKeys) {
    logger.warn(
      `[Security] 未完全配置鉴权保护 (adminPassword=${hasAdminPassword ? "已配置" : "未配置"}, apiKeys=${hasApiKeys ? "已配置" : "未配置，当前允许兼容模式调用"})，建议在系统设置或环境变量中设置 API_KEYS 与 ADMIN_PASSWORD。`
    );
  }
})()
  .then(() =>
    logger.success(
      `Service startup completed (${Math.floor(performance.now() - startupTime)}ms)`
    )
  )
  .catch((err) => console.error(err));
