#!/usr/bin/env node
/**
 * su_Antigravity_CN — 词典质量与术语一致性自动门禁
 *
 * 检查项：
 * 1. JSON 格式与基本结构合法性
 * 2. 所有正则表达式语法合法性（及正则锚定建议）
 * 3. 术语强一致性（全中文统一风：禁止 Agent 混用「代理」、Sandbox 混用「沙盒」、Workspace 混用「工作空间」、Artifact 混用「工件/构件/制品」）
 * 4. 英文保留白名单检查（不允许白名单里的独立短词被误翻）
 * 5. ui.json 与 errors.json 之间的重复键冲突检查
 *
 * License: CC BY-NC-SA 4.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DICT_DIR = path.join(PROJECT_ROOT, 'dict');

export function lintDictionaries(dictDir = DICT_DIR) {
  const errors = [];
  const warnings = [];

  function loadJson(name) {
    const abs = path.join(dictDir, name);
    try {
      return JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (err) {
      errors.push(`${name}: JSON 解析失败 (${err.message})`);
      return null;
    }
  }

  const glossary = loadJson('glossary.json');
  const ui = loadJson('ui.json');
  const errDict = loadJson('errors.json');
  const native = loadJson('native.json');

  if (!glossary || !ui || !errDict || !native) {
    return { ok: false, errors, warnings, stats: {} };
  }

  const preserveExact = new Set((glossary.preserveEnglish || []).map((w) => w.trim()));
  const preserveLower = new Set(
    (glossary.preserveEnglish || [])
      .map((w) => w.trim())
      .filter((w) => w !== w.toUpperCase())
      .map((w) => w.toLowerCase())
  );
  const canonicalTerms = glossary.canonicalTerms || {};

  function checkTranslationText(sourceFile, key, value) {
    if (typeof value !== 'string' || !value.trim()) {
      errors.push(`${sourceFile}: 键 "${key}" 的译文为空`);
      return;
    }

    const trimmedKey = key.trim();
    // 检查独立保留英文短词是否被错误翻译
    if (
      (preserveExact.has(trimmedKey) || preserveLower.has(trimmedKey.toLowerCase())) &&
      value.trim().toLowerCase() !== trimmedKey.toLowerCase()
    ) {
      errors.push(`${sourceFile}: 白名单保留技术词 "${key}" 不应被翻译为 "${value}"`);
    }

    // 术语强一致性检查（禁止混用禁用词）
    for (const [term, rule] of Object.entries(canonicalTerms)) {
      const forbiddenList = rule.forbidden || [];
      for (const bad of forbiddenList) {
        if (bad && value.includes(bad)) {
          // 排除“网络代理 / 代理配置 / 代理设置 / 代理稳定性”这类 proxy 语义（仅当原串不含 agent 时放行）
          if (bad === '代理' && !/\bagent\b/i.test(key) && /网络.*代理|代理(?:配置|设置|稳定性|服务器)/.test(value)) {
            continue;
          }
          errors.push(
            `${sourceFile}: 术语不统一 — "${key}" => "${value}" 包含禁用译法「${bad}」（${term} 应统一译为「${rule.preferred}」）`
          );
        }
      }
    }
  }

  function checkRegexList(sourceFile, list) {
    if (!Array.isArray(list)) return;
    list.forEach((rule, idx) => {
      if (!rule || typeof rule.pattern !== 'string' || typeof rule.replace !== 'string') {
        errors.push(`${sourceFile}: regex[${idx}] 缺少 pattern 或 replace`);
        return;
      }
      try {
        // eslint-disable-next-line no-new
        new RegExp(rule.pattern, rule.flags || '');
      } catch (err) {
        errors.push(`${sourceFile}: regex[${idx}] 非法正则 "${rule.pattern}": ${err.message}`);
      }
      if (!rule.pattern.startsWith('^') || !rule.pattern.endsWith('$')) {
        warnings.push(`${sourceFile}: regex[${idx}] "${rule.pattern}" 建议使用 ^...$ 锚定以防止局部误替换`);
      }
      checkTranslationText(sourceFile, rule.pattern, rule.replace);
    });
  }

  // 检查 ui.json
  const uiExact = ui.exact || {};
  for (const [k, v] of Object.entries(uiExact)) {
    checkTranslationText('ui.json', k, v);
  }
  if (Array.isArray(ui.contextualExact)) {
    ui.contextualExact.forEach((rule, idx) => {
      if (!rule || typeof rule.selector !== 'string' || !rule.exact || typeof rule.exact !== 'object') {
        errors.push(`ui.json: contextualExact[${idx}] 缺少 selector 或 exact`);
        return;
      }
      for (const [k, v] of Object.entries(rule.exact)) {
        checkTranslationText(`ui.json:contextualExact[${idx}]`, k, v);
      }
    });
  }
  checkRegexList('ui.json', ui.regex);

  // 检查 errors.json
  const errExact = errDict.exact || {};
  for (const [k, v] of Object.entries(errExact)) {
    checkTranslationText('errors.json', k, v);
    if (Object.prototype.hasOwnProperty.call(uiExact, k) && uiExact[k] !== v) {
      errors.push(`词典冲突: "${k}" 在 ui.json ("${uiExact[k]}") 与 errors.json ("${v}") 译文不一致`);
    }
  }
  checkRegexList('errors.json', errDict.regex);

  // 检查 native.json
  for (const [k, v] of Object.entries(native.menuLabels || {})) {
    checkTranslationText('native.json:menuLabels', k, v);
  }
  for (const [k, v] of Object.entries(native.contextMenuExact || {})) {
    checkTranslationText('native.json:contextMenuExact', k, v);
  }
  checkRegexList('native.json:menuRegex', native.menuRegex);
  checkRegexList('native.json:contextMenuRegex', native.contextMenuRegex);

  let staticRuleCount = 0;
  for (const [file, rules] of Object.entries(native.staticReplacements || {})) {
    if (!Array.isArray(rules)) {
      errors.push(`native.json: staticReplacements["${file}"] 必须是数组`);
      continue;
    }
    const seenIds = new Set();
    for (const r of rules) {
      staticRuleCount += 1;
      if (!r.from || !r.to) {
        errors.push(`native.json: ${file} 中存在缺少 from 或 to 的规则 (${r.id || 'unnamed'})`);
        continue;
      }
      if (r.id) {
        if (seenIds.has(r.id)) errors.push(`native.json: ${file} 中存在重复规则 id "${r.id}"`);
        seenIds.add(r.id);
      }
      checkTranslationText(`native.json:${file}`, r.from, r.to);
    }
  }

  const stats = {
    preserveEnglish: preserveExact.size,
    uiExact: Object.keys(uiExact).length,
    uiRegex: (ui.regex || []).length,
    errorExact: Object.keys(errExact).length,
    errorRegex: (errDict.regex || []).length,
    nativeMenuExact: Object.keys(native.menuLabels || {}).length,
    nativeContextMenuExact: Object.keys(native.contextMenuExact || {}).length,
    nativeStaticRules: staticRuleCount,
  };

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats,
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  const res = lintDictionaries();
  console.log('=== su_Antigravity_CN 词典质检报告 ===');
  console.log('统计:', JSON.stringify(res.stats));
  if (res.warnings.length > 0) {
    console.warn(`警告 (${res.warnings.length}):`);
    for (const w of res.warnings) console.warn(`  [WARN] ${w}`);
  }
  if (res.errors.length > 0) {
    console.error(`错误 (${res.errors.length}):`);
    for (const e of res.errors) console.error(`  [ERR] ${e}`);
    process.exit(1);
  }
  console.log('结果: 全部校验通过 (0 错误)');
}
