#!/usr/bin/env node
/**
 * su_Antigravity_CN — 官方原版 app.asar 原生文案与结构扫描器（洁净室开发辅助工具）
 *
 * 严格洁净室安全门禁：
 *   扫描前自动校验目标 ASAR 是否含任何中文字节或汉化标记；
 *   若目标已被汉化，立即拒绝扫描，确保只读取 100% 官方未修改英文原版！
 *
 * 用法：
 *   node scripts/scan-native.mjs --asar "<path/to/official/app.asar.bak>" [--json] [--dump-hooks]
 * License: CC BY-NC-SA 4.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { readHeader, walkHeader, readFileUtf8 } from '../src/asar.mjs';
import { verifyAppIdentity } from '../src/env.mjs';
import { META_FILENAME } from '../src/constants.mjs';

const CJK_RE = /[\u4e00-\u9fff]/;

function parseArgs(argv) {
  const opts = { asar: null, json: false, dumpHooks: false, outFile: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--asar' && argv[i + 1]) opts.asar = argv[++i];
    else if (a === '--json') opts.json = true;
    else if (a === '--dump-hooks') opts.dumpHooks = true;
    else if (a === '--out' && argv[i + 1]) opts.outFile = argv[++i];
  }
  return opts;
}

/**
 * 校验 ASAR 为官方未修改原版（无本项目元数据，且核心 JS 不含 CJK 中文字符）
 */
export function assertCleanOfficialAsar(asarPath) {
  const meta = readHeader(asarPath);
  const identity = verifyAppIdentity(asarPath, meta);
  const entries = walkHeader(meta.header);

  const hasOwnMeta = entries.some((e) => e.relPath === META_FILENAME);
  if (hasOwnMeta) {
    throw new Error(`拒绝扫描：目标 ASAR 已包含本项目补丁元数据 (${META_FILENAME})，请指定官方原版文件。`);
  }

  const probeFiles = ['dist/preload.js', 'dist/menu.js', 'dist/tray.js', 'dist/main.js'];
  for (const rel of probeFiles) {
    const content = readFileUtf8(asarPath, rel, meta);
    if (content && CJK_RE.test(content)) {
      throw new Error(`洁净室门禁触发：${rel} 中检测到中文字符，说明该 ASAR 已被汉化，严禁作为洁净室参考！`);
    }
  }

  return { meta, identity, entries };
}

/**
 * 从官方 dist/*.js 中提取原生菜单、对话框、报错和关键 UI 字符串
 */
export function scanOfficialAsar(asarPath) {
  const { meta, identity, entries } = assertCleanOfficialAsar(asarPath);
  const distJsFiles = entries
    .filter((e) => e.type === 'file' && !e.entry.unpacked && e.relPath.startsWith('dist/') && e.relPath.endsWith('.js'))
    .map((e) => e.relPath)
    .sort();

  const fileReports = {};
  const patterns = [
    { kind: 'showErrorBox', re: /showErrorBox\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1\s*,\s*(['"`])((?:\\.|(?!\3).)*)\3/g },
    { kind: 'showMessageBox', re: /showMessageBox(?:Sync)?\s*\([^)]*?\)/gs },
    { kind: 'label', re: /\blabel\s*:\s*(['"`])((?:\\.|(?!\1).){1,140})\1/g },
    { kind: 'title', re: /\btitle\s*:\s*(['"`])((?:\\.|(?!\1).){1,140})\1/g },
    { kind: 'message', re: /\bmessage\s*:\s*(['"`])((?:\\.|(?!\1).){1,220})\1/g },
    { kind: 'detail', re: /\bdetail\s*:\s*(['"`])((?:\\.|(?!\1).){1,300})\1/g },
    { kind: 'tooltip', re: /\b(?:toolTip|tooltip|setToolTip)\s*[:(]\s*(['"`])((?:\\.|(?!\1).){1,140})\1/g },
    { kind: 'buttons', re: /\bbuttons\s*:\s*\[([^\]]{1,240})\]/g },
    { kind: 'throwError', re: /new\s+Error\s*\(\s*(['"`])((?:\\.|(?!\1).){4,220})\1\s*\)/g },
  ];

  for (const relPath of distJsFiles) {
    const code = readFileUtf8(asarPath, relPath, meta) || '';
    const hits = [];
    for (const pat of patterns) {
      pat.re.lastIndex = 0;
      let m;
      while ((m = pat.re.exec(code)) !== null) {
        if (pat.kind === 'showErrorBox') {
          hits.push({ kind: 'showErrorBox', title: m[2], body: m[4] });
        } else if (pat.kind === 'showMessageBox') {
          const compact = m[0].replace(/\s+/g, ' ').slice(0, 320);
          hits.push({ kind: 'showMessageBox', snippet: compact });
        } else if (pat.kind === 'buttons') {
          hits.push({ kind: 'buttons', text: m[1].trim() });
        } else {
          hits.push({ kind: pat.kind, text: m[2] });
        }
      }
    }
    if (hits.length > 0) {
      fileReports[relPath] = hits;
    }
  }

  return {
    identity,
    distFileCount: distJsFiles.length,
    distJsFiles,
    fileReports,
  };
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('scan-native.mjs')) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.asar) {
    console.error('用法: node scripts/scan-native.mjs --asar "<官方未汉化 app.asar 或 app.asar.bak>" [--json] [--out report.json]');
    process.exit(1);
  }
  try {
    const report = scanOfficialAsar(path.resolve(opts.asar));
    if (opts.outFile) {
      fs.writeFileSync(path.resolve(opts.outFile), JSON.stringify(report, null, 2), 'utf8');
      console.log(`扫描完成：${report.identity.productName} v${report.identity.version}，共 ${report.distFileCount} 个 dist JS 文件，已写入 ${opts.outFile}`);
    } else if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`官方版本: ${report.identity.productName} v${report.identity.version}`);
      console.log(`dist JS 文件数: ${report.distFileCount}`);
      console.log('含可翻译原生文案的文件:');
      for (const [f, hits] of Object.entries(report.fileReports)) {
        console.log(`  - ${f} (${hits.length} 处命中)`);
      }
    }
  } catch (err) {
    console.error(`[ERROR] ${err.message}`);
    process.exit(2);
  }
}
