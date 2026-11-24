/**
 * su_Antigravity_CN — 运行环境探测、安全并发锁、进程查杀（排除自身 PID 链）、语法门禁与原子替换
 * License: CC BY-NC-SA 4.0
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { EXPECTED_APP_NAMES } from './constants.mjs';
import { readFileUtf8, readHeader } from './asar.mjs';

const LOCK_FILE = path.join(os.tmpdir(), 'su_antigravity_cn.lock');
const LOCK_STALE_MS = 10 * 60 * 1000; // 10 分钟超时视为陈旧锁

/**
 * 常见 Windows 安装目录候选列表
 */
export function getCandidateInstallDirs() {
  const dirs = [];
  if (process.env.LOCALAPPDATA) {
    dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity'));
  }
  if (process.env.ProgramFiles) {
    dirs.push(path.join(process.env.ProgramFiles, 'Antigravity'));
  }
  if (process.env['ProgramFiles(x86)']) {
    dirs.push(path.join(process.env['ProgramFiles(x86)'], 'Antigravity'));
  }
  return dirs;
}

/**
 * 根据用户输入路径或自动探测，解析出完整的 Antigravity 路径结构
 * 支持传入：安装根目录 / resources 目录 / Antigravity.exe / app.asar
 */
export function resolveTargetPaths(explicitPath = null) {
  let installDir = null;
  let resourcesDir = null;
  let asarPath = null;

  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`指定路径不存在: ${resolved}`);
    }
    const stat = fs.statSync(resolved);
    if (stat.isFile()) {
      const lower = path.basename(resolved).toLowerCase();
      if (lower.endsWith('.asar') || lower.endsWith('.asar.bak')) {
        asarPath = resolved;
        resourcesDir = path.dirname(resolved);
        installDir = path.dirname(resourcesDir);
      } else if (lower.endsWith('.exe')) {
        installDir = path.dirname(resolved);
        resourcesDir = path.join(installDir, 'resources');
        asarPath = path.join(resourcesDir, 'app.asar');
      } else {
        throw new Error(`不支持的目标文件类型: ${resolved}（请指定安装目录、Antigravity.exe 或 app.asar）`);
      }
    } else {
      // 目录：可能是 installDir，也可能是 resourcesDir
      if (fs.existsSync(path.join(resolved, 'app.asar'))) {
        resourcesDir = resolved;
        installDir = path.dirname(resolved);
        asarPath = path.join(resourcesDir, 'app.asar');
      } else if (fs.existsSync(path.join(resolved, 'resources', 'app.asar'))) {
        installDir = resolved;
        resourcesDir = path.join(resolved, 'resources');
        asarPath = path.join(resourcesDir, 'app.asar');
      } else {
        throw new Error(`在目录中未找到 app.asar 或 resources/app.asar: ${resolved}`);
      }
    }
  } else {
    for (const candidate of getCandidateInstallDirs()) {
      const candidateAsar = path.join(candidate, 'resources', 'app.asar');
      if (fs.existsSync(candidateAsar)) {
        installDir = candidate;
        resourcesDir = path.join(candidate, 'resources');
        asarPath = candidateAsar;
        break;
      }
    }
    if (!asarPath) {
      throw new Error(
        `未自动探测到 Antigravity 安装目录。请使用 --path 参数手动指定安装路径，例如：\n` +
          `  --path "C:\\Users\\你的用户名\\AppData\\Local\\Programs\\Antigravity"`
      );
    }
  }

  return {
    installDir,
    resourcesDir,
    exePath: path.join(installDir, 'Antigravity.exe'),
    asarPath,
    backupPath: path.join(resourcesDir, 'app.asar.bak'),
    unpackedDir: path.join(resourcesDir, 'app.asar.unpacked'),
  };
}

/**
 * 校验 app.asar 内的 package.json 确认为 Antigravity（防止误改其他 Electron 软件）
 */
export function verifyAppIdentity(asarPath, parsedHeader = null) {
  const meta = parsedHeader || readHeader(asarPath);
  const pkgRaw = readFileUtf8(asarPath, 'package.json', meta);
  if (!pkgRaw) {
    throw new Error(`目标 ASAR 缺少 package.json，已中止以防误改: ${asarPath}`);
  }
  let pkg;
  try {
    pkg = JSON.parse(pkgRaw);
  } catch (err) {
    throw new Error(`目标 ASAR 的 package.json 解析失败: ${err.message}`);
  }
  const name = String(pkg.name || '').toLowerCase();
  const productName = String(pkg.productName || '').toLowerCase();
  if (!EXPECTED_APP_NAMES.has(name) && !EXPECTED_APP_NAMES.has(productName)) {
    throw new Error(
      `身份校验失败：目标应用为 "${pkg.productName || pkg.name || 'unknown'}"，并非 Antigravity，操作已中止。`
    );
  }
  return {
    name: pkg.name,
    productName: pkg.productName || pkg.name,
    version: pkg.version || 'unknown',
  };
}

/**
 * 原子排他并发锁（O_CREAT | O_EXCL）
 */
export function acquireLock() {
  const payload = JSON.stringify({
    pid: process.pid,
    startedAt: Date.now(),
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(LOCK_FILE, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
      try {
        fs.writeSync(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
      return LOCK_FILE;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // 检查是否为过期/僵尸锁
      let stale = false;
      try {
        const existing = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
        const age = Date.now() - Number(existing.startedAt || 0);
        if (age > LOCK_STALE_MS) {
          stale = true;
        } else if (existing.pid) {
          try {
            process.kill(existing.pid, 0);
          } catch (killErr) {
            if (killErr.code === 'ESRCH') stale = true;
          }
        }
      } catch {
        stale = true;
      }

      if (stale) {
        try {
          fs.unlinkSync(LOCK_FILE);
        } catch {
          // ignore
        }
        continue;
      }
      throw new Error(`检测到另一个汉化工具实例正在运行（锁文件: ${LOCK_FILE}），请稍候再试。`);
    }
  }
  throw new Error(`无法获取并发锁: ${LOCK_FILE}`);
}

export function releaseLock() {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const existing = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
      if (existing.pid === process.pid) {
        fs.unlinkSync(LOCK_FILE);
      }
    }
  } catch {
    // ignore
  }
}

/**
 * 预检磁盘剩余空间
 */
export function checkFreeDiskSpace(dirPath, requiredBytes) {
  if (typeof fs.statfsSync !== 'function') return { ok: true, freeBytes: null };
  const stats = fs.statfsSync(dirPath);
  const freeBytes = Number(stats.bavail) * Number(stats.bsize);
  if (freeBytes < requiredBytes) {
    const freeMB = (freeBytes / (1024 * 1024)).toFixed(1);
    const reqMB = (requiredBytes / (1024 * 1024)).toFixed(1);
    throw new Error(`磁盘剩余空间不足：${dirPath} 当前仅剩 ${freeMB} MB，至少需要 ${reqMB} MB。`);
  }
  return { ok: true, freeBytes };
}

/**
 * 精确查杀目标安装目录下的 Antigravity.exe / language_server.exe
 * 关键保护：严格按完整可执行路径过滤，并显式排除自身 PID 及全部父进程链
 */
export function stopAntigravityProcesses(installDir) {
  if (process.platform !== 'win32') {
    return { killed: [], skippedSelfChain: [] };
  }

  const normalizedRoot = path.resolve(installDir).toLowerCase();
  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$procs = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, ExecutablePath
$procs | ConvertTo-Json -Compress
`.trim();

  let raw = '';
  try {
    raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
    });
  } catch {
    return { killed: [], skippedSelfChain: [] };
  }

  if (!raw || !raw.trim()) {
    return { killed: [], skippedSelfChain: [] };
  }

  let list = [];
  try {
    const parsed = JSON.parse(raw);
    list = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return { killed: [], skippedSelfChain: [] };
  }

  const byPid = new Map();
  for (const p of list) {
    if (p && typeof p.ProcessId === 'number') {
      byPid.set(p.ProcessId, p);
    }
  }

  // 构建自身 PID 及全部祖先进程链，绝不误杀
  const protectedPids = new Set();
  let curPid = process.pid;
  for (let depth = 0; depth < 32 && curPid; depth += 1) {
    if (protectedPids.has(curPid)) break;
    protectedPids.add(curPid);
    const info = byPid.get(curPid);
    curPid = info ? info.ParentProcessId : null;
  }

  const targetNames = new Set(['antigravity.exe', 'language_server.exe']);
  const toKill = [];
  const skippedSelfChain = [];

  for (const p of list) {
    if (!p || !p.Name || !p.ExecutablePath) continue;
    const nameLower = String(p.Name).toLowerCase();
    const exeLower = path.resolve(String(p.ExecutablePath)).toLowerCase();
    if (!targetNames.has(nameLower)) continue;
    if (!exeLower.startsWith(normalizedRoot + path.sep) && exeLower !== normalizedRoot) continue;

    if (protectedPids.has(p.ProcessId)) {
      skippedSelfChain.push(p.ProcessId);
      continue;
    }
    toKill.push(p);
  }

  const killed = [];
  for (const p of toKill) {
    try {
      execFileSync('taskkill.exe', ['/PID', String(p.ProcessId), '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
      killed.push({ pid: p.ProcessId, name: p.Name });
    } catch {
      try {
        process.kill(p.ProcessId, 'SIGTERM');
        killed.push({ pid: p.ProcessId, name: p.Name });
      } catch {
        // 进程可能已退出
      }
    }
  }

  if (killed.length > 0) {
    // 等待所有已查杀的进程真正退出并释放 app.asar 文件句柄（最多 6 秒）
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      let anyAlive = false;
      for (const k of killed) {
        try {
          process.kill(k.pid, 0);
          anyAlive = true;
        } catch {
          // exited
        }
      }
      if (!anyAlive) break;
      sleepSync(200);
    }
    // 额外缓冲 300ms 让 Windows 内核彻底释放文件映射锁
    sleepSync(300);
  }

  return { killed, skippedSelfChain };
}

/**
 * 同步短等待（不使用 shell sleep）
 */
export function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const ia = new Int32Array(sab);
  Atomics.wait(ia, 0, 0, Math.max(0, ms));
}

/**
 * 安全重新拉起 Antigravity.exe
 * 关键保护：必须彻底清除 ELECTRON_RUN_AS_NODE，并脱离控制台独立启动
 */
export function launchAntigravity(exePath) {
  if (!fs.existsSync(exePath)) {
    return { launched: false, reason: `未找到可执行文件: ${exePath}` };
  }
  const cleanEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase();
    if (upper === 'ELECTRON_RUN_AS_NODE' || upper === 'ELECTRON_NO_ASAR') continue;
    cleanEnv[k] = v;
  }

  const child = spawn(exePath, [], {
    detached: true,
    stdio: 'ignore',
    env: cleanEnv,
    windowsHide: false,
  });
  child.unref();
  return { launched: true, pid: child.pid };
}

/**
 * 同卷原子替换（针对 Windows 杀软/索引短暂占用 EPERM/EBUSY 做有限短间隔重试）
 */
export function atomicReplaceFile(tmpPath, targetPath, maxRetries = 8) {
  let lastErr = null;
  for (let i = 0; i < maxRetries; i += 1) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      if (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') {
        sleepSync(250 * (i + 1));
        continue;
      }
      throw err;
    }
  }
  throw new Error(`原子替换失败 (${targetPath}): ${lastErr?.message || '未知错误'}`);
}

/**
 * 原子写入副本（先写临时文件再 rename，避免写入中途断电/崩溃留下残缺文件）
 */
export function atomicCopyFile(srcPath, destPath) {
  const tmpPath = `${destPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.copyFileSync(srcPath, tmpPath);
    atomicReplaceFile(tmpPath, destPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * 真·V8 语法门禁：利用当前运行的 Node（含内置 Electron Node）执行 --check 静态语法检查
 */
export function syntaxCheckJs(jsFilePath) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ASAR: '1' };
  try {
    execFileSync(process.execPath, ['--check', jsFilePath], {
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 15000,
    });
    return { ok: true, stderr: '' };
  } catch (err) {
    return {
      ok: false,
      stderr: String(err.stderr || err.message || '语法检查失败').trim(),
    };
  }
}
