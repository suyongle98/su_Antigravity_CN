#!/usr/bin/env node
/**
 * su_Antigravity_CN — 核心零依赖 CLI 流水线
 *
 * 支持命令：
 *   apply           一键汉化（自动防降级备份、解包、幂等注入、V8 --check 语法门禁、闭环校验、原子替换）
 *   restore         一键还原为字节级一致的官方原版（防降级保护）
 *   status          查看当前安装版本、汉化状态与备份状态
 *   ai-chinese      管理 AI 中文回复全局规则（~/.gemini/GEMINI.md）
 *   extract-native  扫描官方未汉化 app.asar 原生文案（开发辅助）
 *
 * License: CC BY-NC-SA 4.0
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

// 禁用 Electron 虚拟 ASAR 拦截，确保直接读写磁盘上的 app.asar 二进制文件
process.noAsar = true;
import {
  META_FILENAME,
  PROJECT_NAME,
  PROJECT_VERSION,
} from './constants.mjs';
import {
  extractAsar,
  packAsar,
  readFileUtf8,
  readHeader,
  verifyAsar,
} from './asar.mjs';
import {
  acquireLock,
  atomicCopyFile,
  atomicReplaceFile,
  checkFreeDiskSpace,
  launchAntigravity,
  releaseLock,
  resolveTargetPaths,
  stopAntigravityProcesses,
  syntaxCheckJs,
  verifyAppIdentity,
} from './env.mjs';
import { applyAllPatches } from './patcher.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const CJK_RE = /[\u4e00-\u9fff]/;

const AI_RULE_START = '<!-- <<<SU_AGY_CN:AI_CHINESE_START>>> -->';
const AI_RULE_END = '<!-- <<<SU_AGY_CN:AI_CHINESE_END>>> -->';
const AI_RULE_BODY = `${AI_RULE_START}
# 语言偏好（由 su_Antigravity_CN 管理）
- 请始终使用简体中文与我交流、解释思路、撰写计划与总结报告。
- 代码标识符、命令行、API 名称、文件路径与专有技术名词保持英文原样，不要强行翻译。
${AI_RULE_END}`;

function parseCliArgs(argv) {
  const args = {
    command: 'help',
    path: null,
    noRestart: false,
    noStop: false,
    fromBackup: false,
    probe: false,
    action: 'status',
    out: null,
  };

  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--path' && argv[i + 1]) args.path = argv[++i];
    else if (a === '--no-restart') args.noRestart = true;
    else if (a === '--no-stop') args.noStop = true;
    else if (a === '--from-backup') args.fromBackup = true;
    else if (a === '--probe') args.probe = true;
    else if (a === '--out' && argv[i + 1]) args.out = argv[++i];
    else if (a === '-h' || a === '--help') args.command = 'help';
    else if (!a.startsWith('-')) positionals.push(a);
  }

  if (positionals.length > 0 && args.command !== 'help') {
    args.command = positionals[0];
    if (positionals[1]) args.action = positionals[1];
  } else if (positionals.length > 0) {
    args.command = positionals[0];
    if (positionals[1]) args.action = positionals[1];
  }

  return args;
}

/**
 * 检查某个 ASAR 文件的状态：官方原版 / 本项目已汉化 / 疑似第三方已修改
 */
export function inspectAsarState(asarPath) {
  const meta = readHeader(asarPath);
  const identity = verifyAppIdentity(asarPath, meta);
  const ownMetaRaw = readFileUtf8(asarPath, META_FILENAME, meta);

  if (ownMetaRaw) {
    let ownMeta = null;
    try {
      ownMeta = JSON.parse(ownMetaRaw);
    } catch {
      ownMeta = { tool: PROJECT_NAME };
    }
    return {
      state: 'patched_by_us',
      identity,
      ownMeta,
      headerMeta: meta,
    };
  }

  // 检测是否疑似已被第三方汉化工具改动（核心 JS 含 CJK 字符）
  const preload = readFileUtf8(asarPath, 'dist/preload.js', meta) || '';
  const menu = readFileUtf8(asarPath, 'dist/menu.js', meta) || '';
  if (CJK_RE.test(preload) || CJK_RE.test(menu)) {
    return {
      state: 'modified_by_other',
      identity,
      ownMeta: null,
      headerMeta: meta,
    };
  }

  return {
    state: 'official_clean',
    identity,
    ownMeta: null,
    headerMeta: meta,
  };
}

function writeDiagnosticLog(error, context = {}) {
  try {
    const logPath = path.join(os.tmpdir(), `su_antigravity_cn_error_${Date.now()}.log`);
    const lines = [
      `[${PROJECT_NAME} v${PROJECT_VERSION}] 诊断日志`,
      `时间: ${new Date().toISOString()}`,
      `Node: ${process.version} (${process.execPath})`,
      `错误: ${error?.stack || error?.message || String(error)}`,
      `上下文: ${JSON.stringify(context, null, 2)}`,
    ];
    fs.writeFileSync(logPath, lines.join('\n'), 'utf8');
    return logPath;
  } catch {
    return null;
  }
}

/**
 * 命令：status
 */
export function cmdStatus(opts) {
  const paths = resolveTargetPaths(opts.path);
  const current = inspectAsarState(paths.asarPath);
  const hasBackup = fs.existsSync(paths.backupPath);
  let backupInfo = null;
  if (hasBackup) {
    try {
      backupInfo = inspectAsarState(paths.backupPath);
    } catch (err) {
      backupInfo = { state: 'corrupted', error: err.message };
    }
  }

  console.log(`==============================================`);
  console.log(`  ${PROJECT_NAME} v${PROJECT_VERSION} · 状态检查`);
  console.log(`==============================================`);
  console.log(`安装目录: ${paths.installDir}`);
  console.log(`应用版本: ${current.identity.productName} v${current.identity.version}`);

  const stateMap = {
    official_clean: '官方原版（未汉化）',
    patched_by_us: `已由本工具汉化（工具 v${current.ownMeta?.toolVersion || '?'}，时间 ${current.ownMeta?.patchedAt || '未知'}）`,
    modified_by_other: '检测到非本工具修改（可能存在其他汉化补丁）',
  };
  console.log(`当前状态: ${stateMap[current.state] || current.state}`);

  if (hasBackup) {
    if (backupInfo?.state === 'official_clean') {
      console.log(`原版备份: 存在且为官方纯净原版 (v${backupInfo.identity.version})`);
    } else if (backupInfo?.state === 'corrupted') {
      console.log(`原版备份: 存在但已损坏 (${backupInfo.error})`);
    } else {
      console.log(`原版备份: 存在 (${backupInfo?.state}, v${backupInfo?.identity?.version || '?'})`);
    }
  } else {
    console.log(`原版备份: 尚未创建（首次汉化时将自动创建）`);
  }

  const aiStatus = getAiChineseStatus();
  console.log(`AI 中文规则: ${aiStatus.enabled ? `已启用 (${aiStatus.filePath})` : '未启用'}`);
  console.log(`==============================================`);
}

/**
 * 命令：apply（核心汉化流水线）
 */
export function cmdApply(opts) {
  const paths = resolveTargetPaths(opts.path);
  const lockPath = acquireLock();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'su_agy_cn_work_'));
  const stagedAsarPath = path.join(paths.resourcesDir, `app.asar.su_tmp.${process.pid}.${Date.now()}`);

  try {
    console.log(`[1/7] 定位与身份校验: ${paths.installDir}`);
    const current = inspectAsarState(paths.asarPath);
    console.log(`      识别到 ${current.identity.productName} v${current.identity.version}`);

    // 预检磁盘空间（至少预留当前 app.asar 的 4 倍空间以容纳备份 + 临时文件）
    const asarStat = fs.statSync(paths.asarPath);
    checkFreeDiskSpace(paths.resourcesDir, asarStat.size * 4);

    // 防降级备份策略与干净源包决策
    let sourceAsarForBuild = paths.asarPath;
    const hasBackup = fs.existsSync(paths.backupPath);
    let backupState = null;
    if (hasBackup) {
      try {
        backupState = inspectAsarState(paths.backupPath);
      } catch {
        backupState = null;
      }
    }

    console.log(`[2/7] 执行防降级备份策略...`);
    if (current.state === 'official_clean') {
      // 官方未改原版 -> 原子刷新 app.asar.bak（解决官方升级后还原即降级的问题）
      atomicCopyFile(paths.asarPath, paths.backupPath);
      console.log(`      当前为官方纯净原版，已原子写入/刷新原版备份 app.asar.bak (v${current.identity.version})`);
      sourceAsarForBuild = paths.asarPath;
    } else if (current.state === 'patched_by_us') {
      // 已由本工具汉化 -> 绝不覆盖 .bak
      console.log(`      检测到当前已由本工具汉化，保留现有原版备份不覆盖。`);
      if (backupState && backupState.state === 'official_clean' && backupState.identity.version === current.identity.version) {
        console.log(`      将基于同版本纯净原版备份重新生成补丁（确保 100% 干净重入）。`);
        sourceAsarForBuild = paths.backupPath;
      } else {
        sourceAsarForBuild = paths.asarPath;
      }
    } else {
      // current.state === 'modified_by_other'
      if (backupState && backupState.state === 'official_clean') {
        console.log(
          `      [保护提示] 检测到当前 app.asar 含有其他修改，已保护现有官方纯净备份 app.asar.bak (v${backupState.identity.version}) 不被覆盖。`
        );
        console.log(`      将直接基于官方纯净备份 app.asar.bak 构建全新独立汉化包！`);
        sourceAsarForBuild = paths.backupPath;
      } else {
        throw new Error(
          `检测到当前 app.asar 已被第三方工具修改，且未找到官方纯净备份 app.asar.bak。\n` +
            `为避免叠加冲突与破坏备份，请先恢复官方原版 Antigravity，再运行本工具。`
        );
      }
    }

    if (opts.fromBackup && backupState && backupState.state === 'official_clean') {
      sourceAsarForBuild = paths.backupPath;
    }

    // 解包
    console.log(`[3/7] 解包 ASAR (${path.basename(sourceAsarForBuild)})...`);
    const { meta: originalMeta, extractedFiles, skippedUnpacked } = extractAsar(sourceAsarForBuild, workDir);
    console.log(`      已解包 ${extractedFiles} 个文件，保留 ${skippedUnpacked} 个外部化 (unpacked) 条目`);

    // 幂等注入补丁
    console.log(`[4/7] 注入原创中文补丁与前端 DOM 引擎${opts.probe ? '（已开启诊断探针）' : ''}...`);
    const patchRes = applyAllPatches(workDir, { probe: opts.probe });
    console.log(
      `      核心挂钩: ${Object.entries(patchRes.report.hooks).map(([k, v]) => `${path.basename(k)}=${v}`).join(', ')}`
    );
    console.log(
      `      原生静态替换: 命中 ${patchRes.report.staticApplied} 处` +
        (patchRes.report.staticAlreadyInPlace ? `，已在位 ${patchRes.report.staticAlreadyInPlace} 处` : '') +
        (patchRes.report.staticMissed.length ? `，未命中跳过 ${patchRes.report.staticMissed.length} 处` : '')
    );

    // 真·V8 语法门禁（对所有修改过的 JS 文件逐一执行 --check）
    console.log(`[5/7] 执行 V8 语法门禁 (--check)，共校验 ${patchRes.modifiedJsFiles.length} 个 JS 文件...`);
    for (const jsFile of patchRes.modifiedJsFiles) {
      const check = syntaxCheckJs(jsFile);
      if (!check.ok) {
        throw new Error(`V8 语法门禁未通过 (${path.relative(workDir, jsFile)}):\n${check.stderr}`);
      }
    }
    console.log(`      全部修改文件通过 V8 静态语法校验！`);

    // 重新打包 + 闭环回读校验
    console.log(`[6/7] 打包新 ASAR 并执行闭环 SHA-256 回读校验...`);
    const packInfo = packAsar(workDir, stagedAsarPath, {
      originalHeader: originalMeta.header,
      unpackedDirOnDisk: paths.unpackedDir,
    });
    const verifyInfo = verifyAsar(stagedAsarPath, workDir, {
      originalHeader: originalMeta.header,
    });
    console.log(
      `      打包完成 (${(packInfo.totalSize / (1024 * 1024)).toFixed(2)} MB，去重复用 ${packInfo.dedupReused} 项)，` +
        `闭环校验通过 (${verifyInfo.checkedFiles} 个包内文件 + ${verifyInfo.checkedUnpacked} 个外部化条目)`
    );

    // 查杀旧进程（排除自身 PID 链）并原子替换
    console.log(`[7/7] 部署新包到目标目录...`);
    if (!opts.noStop) {
      const stopRes = stopAntigravityProcesses(paths.installDir);
      if (stopRes.killed.length > 0) {
        console.log(`      已安全关闭 ${stopRes.killed.length} 个正在运行的 Antigravity 进程（已排除自身运行进程链）`);
      }
    }

    atomicReplaceFile(stagedAsarPath, paths.asarPath);
    console.log(`\n[成功] Antigravity 中文汉化部署完成！`);

    if (!opts.noRestart) {
      const launch = launchAntigravity(paths.exePath);
      if (launch.launched) {
        console.log(`[重启] 已重新启动 Antigravity（PID=${launch.pid}，已清除 ELECTRON_RUN_AS_NODE）。`);
      } else {
        console.log(`[提示] 未自动重启（${launch.reason}），请手动打开 Antigravity。`);
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(stagedAsarPath)) fs.unlinkSync(stagedAsarPath);
    } catch {
      // ignore
    }
    const logPath = writeDiagnosticLog(err, { command: 'apply', paths });
    console.error(`\n[失败] 汉化中止，原 app.asar 未受破坏：`);
    console.error(`       ${err.message}`);
    if (logPath) {
      console.error(`       诊断日志已保存至: ${logPath}`);
    }
    process.exitCode = 1;
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    if (lockPath) releaseLock();
  }
}

/**
 * 命令：restore（一键安全还原官方原版，防降级）
 */
export function cmdRestore(opts) {
  const paths = resolveTargetPaths(opts.path);
  const lockPath = acquireLock();

  try {
    console.log(`[1/3] 校验当前安装与备份状态: ${paths.installDir}`);
    const current = inspectAsarState(paths.asarPath);
    if (current.state === 'official_clean') {
      console.log(`[提示] 当前 app.asar (v${current.identity.version}) 已是官方纯净原版，无需还原（已自动跳过，防止旧备份覆盖新版本）。`);
      return;
    }

    if (!fs.existsSync(paths.backupPath)) {
      throw new Error(`未找到原版备份文件 (${paths.backupPath})，无法执行还原。`);
    }

    const backup = inspectAsarState(paths.backupPath);
    if (backup.state !== 'official_clean') {
      throw new Error(`备份文件 ${paths.backupPath} 并非官方纯净原版 (${backup.state})，已中止还原。`);
    }

    // 额外校验备份文件完整性
    verifyAsar(paths.backupPath, null);

    console.log(`[2/3] 关闭目标进程并原子恢复官方原版 (v${backup.identity.version})...`);
    if (!opts.noStop) {
      const stopRes = stopAntigravityProcesses(paths.installDir);
      if (stopRes.killed.length > 0) {
        console.log(`      已关闭 ${stopRes.killed.length} 个相关进程`);
      }
    }

    atomicCopyFile(paths.backupPath, paths.asarPath);
    console.log(`[3/3] 已恢复字节级一致的官方原版 app.asar！`);

    if (!opts.noRestart) {
      const launch = launchAntigravity(paths.exePath);
      if (launch.launched) {
        console.log(`[重启] 已重新启动 Antigravity（PID=${launch.pid}）。`);
      }
    }
  } catch (err) {
    const logPath = writeDiagnosticLog(err, { command: 'restore', paths });
    console.error(`\n[失败] 还原中止：${err.message}`);
    if (logPath) console.error(`       诊断日志: ${logPath}`);
    process.exitCode = 1;
  } finally {
    if (lockPath) releaseLock();
  }
}

/**
 * AI 中文回复全局规则管理（~/.gemini/GEMINI.md）
 */
export function getAiChineseFilePath() {
  return path.join(os.homedir(), '.gemini', 'GEMINI.md');
}

export function getAiChineseStatus(filePath = getAiChineseFilePath()) {
  if (!fs.existsSync(filePath)) return { enabled: false, filePath };
  const text = fs.readFileSync(filePath, 'utf8');
  return {
    enabled: text.includes(AI_RULE_START) && text.includes(AI_RULE_END),
    filePath,
  };
}

export function setAiChineseRule(enable, filePath = getAiChineseFilePath()) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let text = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';

  // 先剥离既有块（保证幂等）
  const sIdx = text.indexOf(AI_RULE_START);
  if (sIdx !== -1) {
    const eIdx = text.indexOf(AI_RULE_END, sIdx + AI_RULE_START.length);
    if (eIdx !== -1) {
      const before = text.slice(0, sIdx).trimEnd();
      const after = text.slice(eIdx + AI_RULE_END.length).trimStart();
      text = [before, after].filter(Boolean).join('\n\n');
    }
  }

  if (enable) {
    const next = text.trim() ? `${text.trimEnd()}\n\n${AI_RULE_BODY}\n` : `${AI_RULE_BODY}\n`;
    fs.writeFileSync(filePath, next, 'utf8');
    return { enabled: true, filePath };
  }

  fs.writeFileSync(filePath, text.trim() ? `${text.trimEnd()}\n` : '', 'utf8');
  return { enabled: false, filePath };
}

function cmdAiChinese(opts) {
  const action = (opts.action || 'status').toLowerCase();
  if (action === 'on' || action === 'enable' || action === 'add') {
    const res = setAiChineseRule(true);
    console.log(`[成功] 已写入 AI 中文回复全局规则至: ${res.filePath}`);
  } else if (action === 'off' || action === 'disable' || action === 'remove') {
    const res = setAiChineseRule(false);
    console.log(`[成功] 已从 ${res.filePath} 移除 AI 中文回复全局规则`);
  } else {
    const res = getAiChineseStatus();
    console.log(`AI 中文回复全局规则状态: ${res.enabled ? '已启用' : '未启用'} (${res.filePath})`);
  }
}

async function cmdExtractNative(opts) {
  const { scanOfficialAsar } = await import(path.join(PROJECT_ROOT, 'scripts', 'scan-native.mjs'));
  const paths = resolveTargetPaths(opts.path);
  const target = fs.existsSync(paths.backupPath) ? paths.backupPath : paths.asarPath;
  const report = scanOfficialAsar(target);
  if (opts.out) {
    fs.writeFileSync(path.resolve(opts.out), JSON.stringify(report, null, 2), 'utf8');
    console.log(`已导出官方原生文案扫描报告至: ${path.resolve(opts.out)}`);
  } else {
    console.log(`官方版本: ${report.identity.productName} v${report.identity.version} (${report.distFileCount} 个 dist JS 文件)`);
    for (const [f, hits] of Object.entries(report.fileReports)) {
      console.log(`  - ${f}: ${hits.length} 处命中`);
    }
  }
}

function printHelp() {
  console.log(`
${PROJECT_NAME} v${PROJECT_VERSION} — Antigravity 零依赖中文汉化工具 (CC BY-NC-SA 4.0)

用法:
  node src/cli.mjs <命令> [选项]

命令:
  apply               应用中文汉化（自动创建/更新原版备份并安全重启）
  restore             一键还原为官方原版（具备防降级保护）
  status              查看当前 Antigravity 版本与汉化状态
  ai-chinese [on|off|status]
                      启用/移除/查看 AI 中文回复全局规则 (~/.gemini/GEMINI.md)
  extract-native      扫描官方原版 app.asar 原生文案（开发辅助）

选项:
  --path <路径>       手动指定 Antigravity 安装目录 / Antigravity.exe / app.asar
  --no-restart        汉化或还原后不自动重启 Antigravity
  --no-stop           操作前不自动关闭正在运行的 Antigravity 进程
  --out <文件>        配合 extract-native 输出 JSON 扫描报告
`);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  switch (opts.command) {
    case 'apply':
      cmdApply(opts);
      break;
    case 'restore':
      cmdRestore(opts);
      break;
    case 'status':
      cmdStatus(opts);
      break;
    case 'ai-chinese':
      cmdAiChinese(opts);
      break;
    case 'extract-native':
      await cmdExtractNative(opts);
      break;
    default:
      printHelp();
      break;
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  await main();
}
