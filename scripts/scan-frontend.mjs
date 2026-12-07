#!/usr/bin/env node
/**
 * su_Antigravity_CN — 官方前端 React UI 文案洁净室扫描器
 *
 * 直接从官方 resources/bin/language_server.exe 内嵌的 ZIP 静态资源中无损解压官方英文 main.js，
 * 提取真实 React JSX children / label / title / description / placeholder / tooltip / message 字符串，
 * 供维护者编写 100% 原创、无废词条的中文词典（dict/ui.json & dict/errors.json）。
 *
 * 用法：
 *   node scripts/scan-frontend.mjs [--ls "<path/to/language_server.exe>"] [--out frontend-scan.json]
 * License: CC BY-NC-SA 4.0
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * 从 language_server.exe 内嵌 ZIP 中读取指定文件（纯 Node 原生实现，零外部依赖）
 */
export function extractZipEntryFromBinary(binPath, targetName = 'main.js') {
  const buf = fs.readFileSync(binPath);
  // 定位本地文件头 PK\x03\x04 匹配 targetName
  const localMagic = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  const cdMagic = Buffer.from([0x50, 0x4b, 0x01, 0x02]);

  // 从 Central Directory 获取准确的 compSize / compMethod / localOffset
  let cdPos = 0;
  let foundCd = null;
  while ((cdPos = buf.indexOf(cdMagic, cdPos)) !== -1) {
    if (cdPos + 46 > buf.length) break;
    const compMethod = buf.readUInt16LE(cdPos + 10);
    const compSize = buf.readUInt32LE(cdPos + 20);
    const uncompSize = buf.readUInt32LE(cdPos + 24);
    const nameLen = buf.readUInt16LE(cdPos + 28);
    const name = buf.subarray(cdPos + 46, cdPos + 46 + nameLen).toString('utf8');
    if (name === targetName) {
      foundCd = { compMethod, compSize, uncompSize, cdPos };
      break;
    }
    cdPos += 4;
  }

  if (!foundCd) {
    throw new Error(`未在 ${binPath} 内嵌 ZIP 中找到 ${targetName}`);
  }

  // 查找对应的本地文件头 PK\x03\x04（校验文件名与压缩方式）
  let pos = 0;
  while ((pos = buf.indexOf(localMagic, pos)) !== -1) {
    if (pos + 30 > buf.length) break;
    const method = buf.readUInt16LE(pos + 8);
    const nameLen = buf.readUInt16LE(pos + 26);
    const extraLen = buf.readUInt16LE(pos + 28);
    if (nameLen === targetName.length && method === foundCd.compMethod) {
      const name = buf.subarray(pos + 30, pos + 30 + nameLen).toString('utf8');
      if (name === targetName) {
        const dataStart = pos + 30 + nameLen + extraLen;
        const compressed = buf.subarray(dataStart, dataStart + foundCd.compSize);
        if (method === 0) return compressed.toString('utf8');
        if (method === 8) return zlib.inflateRawSync(compressed).toString('utf8');
        throw new Error(`不支持的 ZIP 压缩方式: ${method}`);
      }
    }
    pos += 4;
  }

  throw new Error(`找到目录项但未能定位 ${targetName} 的数据体`);
}

function unescapeJsString(raw) {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\'/g, "'")
    .replace(/\\\\/g, '\\')
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

/**
 * 判断字符串是否像面向用户的英文界面文案（过滤 CSS 类名、代码片段、路径、标识符）
 */
function looksLikeUserUiText(s) {
  const t = s.trim();
  if (t.length < 2 || t.length > 220) return false;
  if (/[\n\r\t]/.test(t)) return false;
  if (!/[A-Za-z]{2,}/.test(t)) return false;
  // 排除代码/CSS/URL/路径/SVG 路径/标识符
  if (/^(https?:|mailto:|data:|blob:|file:|ws:|wss:|#|\/|\.|--|[a-z]+-[a-z0-9-]+$)/.test(t)) return false;
  if (/^(?:M\d|L\d|C\d|rgb\(|rgba\(|hsl\(|var\(|calc\(|cubic-bezier)/.test(t)) return false;
  if (/[{}<>=$;]|=>|\b(?:function|return|const|let|var|import|export)\b/.test(t)) return false;
  // 排除典型 Tailwind 类串（包含 2 个以上带连字符/冒号的小写类名且无句末标点）
  const words = t.split(/\s+/);
  if (words.length >= 2 && words.every((w) => /^[a-z0-9:_\-[\]/.!%]+$/.test(w) && /[-:/[\]]/.test(w))) {
    return false;
  }
  // 排除纯 snake_case / camelCase 代码标识符
  if (/^[a-z][a-zA-Z0-9_]*$/.test(t) && (/_/.test(t) || /[a-z][A-Z]/.test(t))) return false;
  if (/^[A-Z0-9_]{3,}$/.test(t)) return false;
  // 必须以大写字母、数字、加号或引号开头（或常见英文短语，如 "+ Add secret"）
  if (!/^[+A-Z0-9"'“(]/.test(t)) return false;
  return true;
}

/**
 * 扫描官方 React bundle 中的 JSX UI 文案并分类统计
 */
export function scanFrontendUiStrings(jsCode) {
  const counts = new Map();
  const byField = new Map();

  function record(text, field) {
    const clean = text.trim();
    if (!looksLikeUserUiText(clean)) return;
    counts.set(clean, (counts.get(clean) || 0) + 1);
    if (!byField.has(clean)) byField.set(clean, new Set());
    byField.get(clean).add(field);
  }

  // 1. React 属性字段（label / title / description / placeholder / tooltip / message 等）
  const fieldRe =
    /\b(children|label|title|description|placeholder|tooltip|subtitle|heading|header|caption|emptyText|emptyMessage|confirmText|cancelText|buttonText|actionLabel|helperText|message|detail|errorMessage|confirmLabel|cancelLabel|primaryLabel|secondaryLabel)\s*:\s*(?:"((?:\\.|[^"\\]){2,220})"|'((?:\\.|[^'\\]){2,220})')/g;
  let m;
  while ((m = fieldRe.exec(jsCode)) !== null) {
    const raw = m[2] !== undefined ? m[2] : m[3];
    record(unescapeJsString(raw), m[1]);
  }

  // 2. React.createElement(..., "UI 文本") 子节点字符串（含紧跟在 props 对象或 null 后的文本参数）
  const createElRe =
    /\.createElement\([^()]{1,220}?,\s*(?:"((?:\\.|[^"\\]){2,220})"|'((?:\\.|[^'\\]){2,220})')/g;
  while ((m = createElRe.exec(jsCode)) !== null) {
    const raw = m[1] !== undefined ? m[1] : m[2];
    record(unescapeJsString(raw), 'createElement');
  }

  // 3. 三元表达式中的 UI 文本（如 condition ? "Show Less" : "Show All"）
  const ternaryRe =
    /\?\s*(?:"((?:\\.|[^"\\]){2,120})"|'((?:\\.|[^'\\]){2,120})')\s*:\s*(?:"((?:\\.|[^"\\]){2,120})"|'((?:\\.|[^'\\]){2,120})')/g;
  while ((m = ternaryRe.exec(jsCode)) !== null) {
    const a = m[1] !== undefined ? m[1] : m[2];
    const b = m[3] !== undefined ? m[3] : m[4];
    record(unescapeJsString(a), 'ternary');
    record(unescapeJsString(b), 'ternary');
  }

  const items = Array.from(counts.entries())
    .map(([text, count]) => ({
      text,
      count,
      fields: Array.from(byField.get(text) || []),
    }))
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));

  return {
    bundleLength: jsCode.length,
    uniqueCount: items.length,
    items,
  };
}

const isDirectRun = process.argv[1] && process.argv[1].endsWith('scan-frontend.mjs');
if (isDirectRun) {
  const argv = process.argv.slice(2);
  let lsPath = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity', 'resources', 'bin', 'language_server.exe')
    : null;
  let outPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--ls' && argv[i + 1]) lsPath = argv[++i];
    else if (argv[i] === '--out' && argv[i + 1]) outPath = argv[++i];
  }

  if (!lsPath || !fs.existsSync(lsPath)) {
    console.error('未找到 language_server.exe，请用 --ls 指定路径');
    process.exit(1);
  }

  const jsCode = extractZipEntryFromBinary(lsPath, 'main.js');
  const result = scanFrontendUiStrings(jsCode);
  if (outPath) {
    fs.writeFileSync(path.resolve(outPath), JSON.stringify(result, null, 2), 'utf8');
    console.log(`扫描完成：官方 main.js (${(result.bundleLength / 1024 / 1024).toFixed(2)} MB)，提取 ${result.uniqueCount} 条候选 UI 文案 -> ${outPath}`);
  } else {
    console.log(`官方 main.js: ${(result.bundleLength / 1024 / 1024).toFixed(2)} MB，候选 UI 文案: ${result.uniqueCount} 条`);
    console.log('高频示例前 30 条:');
    for (const it of result.items.slice(0, 30)) {
      console.log(`  [${it.count}] (${it.fields.join(',')}) ${it.text}`);
    }
  }
}
