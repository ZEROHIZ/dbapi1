/**
 * @file environment.ts
 * @description 运行时环境变量与命令行参数加载器，统一解析服务端口、环境标识、管理密码、API Keys 与直传 sessionid 开关。
 */

import path from 'path';

import fs from 'fs-extra';
import minimist from 'minimist';
import _ from 'lodash';

const cmdArgs = minimist(process.argv.slice(2));  //获取命令行参数
const envVars = process.env;  //获取环境变量

class Environment {

    /** 命令行参数 */
    cmdArgs: any;
    /** 环境变量 */
    envVars: any;
    /** 环境名称 */
    env?: string;
    /** 服务名称 */
    name?: string;
    /** 服务地址 */
    host?: string;
    /** 服务端口 */
    port?: number;
    /** 包参数 */
    package: any;
    /** 管理密码 */
    adminPassword?: string;
    /** 允许调用 /v1/* 的 API Key 列表 */
    apiKeys: string[];
    /** 是否允许客户端直传豆包 sessionid */
    allowDirectSession: boolean;
    /** 音乐生成轮询超时时间（毫秒） */
    musicTimeout: number;

    constructor(options: any = {}) {
        const { cmdArgs, envVars, package: _package } = options;
        this.cmdArgs = cmdArgs;
        this.envVars = envVars;
        this.env = _.defaultTo(cmdArgs.env || envVars.SERVER_ENV, 'dev');
        this.name = cmdArgs.name || envVars.SERVER_NAME || undefined;
        this.host = cmdArgs.host || envVars.SERVER_HOST || undefined;
        this.port = Number(cmdArgs.port || envVars.SERVER_PORT) ? Number(cmdArgs.port || envVars.SERVER_PORT) : undefined;
        this.adminPassword = envVars.ADMIN_PASSWORD || undefined;
        this.apiKeys = String(envVars.API_KEYS || "")
            .split(/[,，\r\n]+/)
            .map((k: string) => k.trim())
            .filter((k: string) => k.length > 0);
        this.allowDirectSession = String(envVars.ALLOW_DIRECT_SESSION || "true").toLowerCase() !== "false";
        this.musicTimeout = Number(cmdArgs['music-timeout'] || envVars.MUSIC_TIMEOUT) || 180000;
        this.package = _package;
    }

}

export default new Environment({
    cmdArgs,
    envVars,
    package: JSON.parse(fs.readFileSync(path.join(path.resolve(), "package.json")).toString())
});