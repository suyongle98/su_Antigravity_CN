/**
 * su_Antigravity_CN — 幂等补丁注入引擎
 *
 * 覆盖层级：
 * 1. dist/preload.js      — 注入 DOM 翻译引擎（含 __AGY_I18N__ 采集器）+ 包装本地/远程 SSH showContextMenu
 * 2. dist/menu.js         — 挂钩 Menu.setApplicationMenu，保留原始英文 __suOrigLabel，递归翻译顶部菜单
 * 3. dist/tray.js         — 拦截托盘菜单动作标签 & 动态运行中智能体计数
 * 4. dist/updater.js      — 翻译更新状态标签与无更新弹窗，并保持 updateActions 中英文双向映射
 * 5. dict/native.json     — 原生弹窗与高优先级报错静态精准替换（带旧版备选与幂等容错）
 *
 * 所有补丁均带唯一注释标记，重复运行先剥离旧块再重新注入，100% 幂等可重入。
 * License: CC BY-NC-SA 4.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  META_FILENAME,
  PROJECT_NAME,
  PROJECT_VERSION,
  stripMarkedBlock,
  wrapMarkedBlock,
} from './constants.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

/**
 * 读取并组装 dict/ 下的模块化词典
 */
export function loadDictionaries(dictDir = path.join(PROJECT_ROOT, 'dict')) {
  const glossary = JSON.parse(fs.readFileSync(path.join(dictDir, 'glossary.json'), 'utf8'));
  const ui = JSON.parse(fs.readFileSync(path.join(dictDir, 'ui.json'), 'utf8'));
  const errors = JSON.parse(fs.readFileSync(path.join(dictDir, 'errors.json'), 'utf8'));
  const native = JSON.parse(fs.readFileSync(path.join(dictDir, 'native.json'), 'utf8'));
  return { glossary, ui, errors, native };
}

/**
 * 生成去掉 ESM export 尾部、可直接嵌入 Electron CJS preload 的 DOM 引擎源码
 */
function loadInlineDomEngineSource() {
  const enginePath = path.join(__dirname, 'runtime', 'dom-engine.js');
  const raw = fs.readFileSync(enginePath, 'utf8');
  return raw
    .replace(/\nexport\s*\{\s*createDomI18nEngine\s*\};\s*$/m, '\n')
    .replace(/\nif\s*\(typeof module !== 'undefined'[\s\S]*?\n\}\s*$/m, '\n');
}

/**
 * 在解压后的目录中执行全量幂等补丁，返回详细统计与被修改的 JS 文件列表（用于 V8 --check 门禁）
 */
export function applyAllPatches(extractDir, options = {}) {
  const dictDir = options.dictDir || path.join(PROJECT_ROOT, 'dict');
  const enableProbe = Boolean(options.probe);
  const { glossary, ui, errors, native } = loadDictionaries(dictDir);

  const modifiedJsFiles = new Set();
  const report = {
    hooks: {},
    staticApplied: 0,
    staticAlreadyInPlace: 0,
    staticMissed: [],
  };

  function readRel(relPath) {
    const abs = path.join(extractDir, ...relPath.split('/'));
    if (!fs.existsSync(abs)) return null;
    return { abs, text: fs.readFileSync(abs, 'utf8') };
  }

  function writeRel(relPath, abs, content) {
    fs.writeFileSync(abs, content, 'utf8');
    if (relPath.endsWith('.js')) {
      modifiedJsFiles.add(abs);
    }
  }

  // -------------------------------------------------------------------------
  // 1. 静态精准锚点替换（dict/native.json -> staticReplacements）
  // -------------------------------------------------------------------------
  const staticGroups = native.staticReplacements || {};
  for (const [relPath, rules] of Object.entries(staticGroups)) {
    const file = readRel(relPath);
    if (!file) {
      report.staticMissed.push({ file: relPath, reason: '文件不存在（官方结构可能已变更）' });
      continue;
    }

    let content = file.text;
    let changed = false;

    for (const rule of rules) {
      const candidates = [rule.from, ...(Array.isArray(rule.fallbacks) ? rule.fallbacks : [])];
      let matchedCandidate = null;
      for (const cand of candidates) {
        if (cand && content.includes(cand)) {
          matchedCandidate = cand;
          break;
        }
      }

      if (matchedCandidate !== null) {
        if (rule.replaceAll) {
          content = content.split(matchedCandidate).join(rule.to);
        } else {
          content = content.replace(matchedCandidate, () => rule.to);
        }
        changed = true;
        report.staticApplied += 1;
      } else if (rule.to && content.includes(rule.to)) {
        report.staticAlreadyInPlace += 1;
      } else {
        report.staticMissed.push({
          file: relPath,
          id: rule.id || rule.from.slice(0, 40),
          reason: '未命中原串（已容错跳过）',
        });
      }
    }

    if (changed) {
      writeRel(relPath, file.abs, content);
    }
  }

  // -------------------------------------------------------------------------
  // 2. dist/menu.js — 顶部原生菜单挂钩（保留原始英文键供子菜单查找与更新表回退）
  // -------------------------------------------------------------------------
  {
    const relPath = 'dist/menu.js';
    const file = readRel(relPath);
    if (file) {
      let code = stripMarkedBlock(file.text, 'MENU_HOOK');

      // 兼容查找已翻译的顶级菜单（如 configureViewZoomMenu 查找 View、addItemToSubmenu 查找 File/Help）
      const viewFindOrig = `appMenu.items?.find((item) => item.label === 'View')`;
      const viewFindHooked = `appMenu.items?.find((item) => item.label === 'View' || item.__suOrigLabel === 'View')`;
      if (code.includes(viewFindOrig)) {
        code = code.replace(viewFindOrig, viewFindHooked);
      }

      const subFindOrig = `appMenu.items.find((item) => item.label === submenuLabel)`;
      const subFindHooked = `appMenu.items.find((item) => item.label === submenuLabel || item.__suOrigLabel === submenuLabel)`;
      if (code.includes(subFindOrig)) {
        code = code.replace(subFindOrig, subFindHooked);
      }

      const updateClickOrig = `const action = updater_1.updateActions[menuItem.label];`;
      const updateClickHooked = `const action = updater_1.updateActions[menuItem.__suOrigLabel || menuItem.label] || updater_1.updateActions[menuItem.label];`;
      if (code.includes(updateClickOrig)) {
        code = code.replace(updateClickOrig, updateClickHooked);
      }

      const menuDictJson = JSON.stringify(native.menuLabels || {});
      const menuRegexJson = JSON.stringify(native.menuRegex || []);

      const menuHookCode = `
(function __suAgyCnInstallMenuHook() {
  try {
    const MENU_EXACT = ${menuDictJson};
    const MENU_REGEX = (${menuRegexJson}).map(function(r) {
      return { re: new RegExp(r.pattern, r.flags || ''), replace: r.replace };
    });
    function translateMenuLabel(label) {
      if (typeof label !== 'string' || !label) return label;
      const trimmed = label.trim();
      if (Object.prototype.hasOwnProperty.call(MENU_EXACT, trimmed)) {
        return MENU_EXACT[trimmed];
      }
      for (var i = 0; i < MENU_REGEX.length; i++) {
        var rule = MENU_REGEX[i];
        if (rule.re.test(trimmed)) {
          var next = trimmed.replace(rule.re, rule.replace);
          if (next !== trimmed) return next;
        }
      }
      return label;
    }
    function translateMenuTree(menuObj) {
      if (!menuObj || !Array.isArray(menuObj.items)) return;
      for (var i = 0; i < menuObj.items.length; i++) {
        var item = menuObj.items[i];
        if (!item) continue;
        if (typeof item.label === 'string' && item.label) {
          if (!item.__suOrigLabel) item.__suOrigLabel = item.label;
          var translated = translateMenuLabel(item.__suOrigLabel);
          if (translated && translated !== item.label) {
            try { item.label = translated; } catch (_) {}
          }
        }
        if (item.submenu) {
          translateMenuTree(item.submenu);
        }
      }
    }
    if (electron_1 && electron_1.Menu && !electron_1.Menu.__suAgyCnWrapped) {
      const origSetAppMenu = electron_1.Menu.setApplicationMenu.bind(electron_1.Menu);
      electron_1.Menu.setApplicationMenu = function(menu) {
        try { if (menu) translateMenuTree(menu); } catch (_) {}
        return origSetAppMenu(menu);
      };
      electron_1.Menu.__suAgyCnWrapped = true;
    }
  } catch (_) {}
})();
`;
      code = `${code.trimEnd()}\n\n${wrapMarkedBlock('MENU_HOOK', menuHookCode)}`;
      writeRel(relPath, file.abs, code);
      report.hooks[relPath] = 'ok';
    } else {
      report.hooks[relPath] = 'missing';
    }
  }

  // -------------------------------------------------------------------------
  // 3. dist/tray.js — 系统托盘菜单与动态智能体计数
  // -------------------------------------------------------------------------
  {
    const relPath = 'dist/tray.js';
    const file = readRel(relPath);
    if (file) {
      let code = stripMarkedBlock(file.text, 'TRAY_HOOK');

      const trayDictJson = JSON.stringify(native.menuLabels || {});
      const trayRegexJson = JSON.stringify(native.menuRegex || []);

      const trayHookCode = `
(function __suAgyCnInstallTrayHook() {
  try {
    const TRAY_EXACT = ${trayDictJson};
    const TRAY_REGEX = (${trayRegexJson}).map(function(r) {
      return { re: new RegExp(r.pattern, r.flags || ''), replace: r.replace };
    });
    function translateLabel(label) {
      if (typeof label !== 'string' || !label) return label;
      const trimmed = label.trim();
      if (Object.prototype.hasOwnProperty.call(TRAY_EXACT, trimmed)) return TRAY_EXACT[trimmed];
      for (var i = 0; i < TRAY_REGEX.length; i++) {
        if (TRAY_REGEX[i].re.test(trimmed)) {
          var next = trimmed.replace(TRAY_REGEX[i].re, TRAY_REGEX[i].replace);
          if (next !== trimmed) return next;
        }
      }
      return label;
    }
    function translateTemplateItem(item) {
      if (!item || typeof item !== 'object') return item;
      const copy = Object.assign({}, item);
      if (typeof copy.label === 'string') {
        copy.label = translateLabel(copy.label);
      }
      if (Array.isArray(copy.submenu)) {
        copy.submenu = copy.submenu.map(translateTemplateItem);
      }
      return copy;
    }
    const origCreateTray = exports.createTray;
    exports.createTray = function(actions, onClick) {
      const localized = Array.isArray(actions) ? actions.map(translateTemplateItem) : actions;
      return origCreateTray(localized, onClick);
    };
    const origInsertTray = exports.insertTrayMenuItem;
    exports.insertTrayMenuItem = function(position, options) {
      return origInsertTray(position, translateTemplateItem(options));
    };
    if (typeof exports.setTrayComputerSection === 'function') {
      const origSetComputerSection = exports.setTrayComputerSection;
      exports.setTrayComputerSection = function(section) {
        const localized = Array.isArray(section) ? section.map(translateTemplateItem) : section;
        return origSetComputerSection(localized);
      };
    }
    const origUpdateCount = exports.updateTrayAgentCount;
    exports.updateTrayAgentCount = function(count) {
      origUpdateCount(count);
      try {
        if (tray && contextMenu) {
          const countItem = contextMenu.items.find(function(item) { return item.id === 'running-agents'; });
          if (countItem) {
            countItem.label = count > 0 ? (count + ' 个智能体运行中') : '当前无运行中的智能体';
            tray.setContextMenu(contextMenu);
          }
        }
      } catch (_) {}
    };
  } catch (_) {}
})();
`;
      code = `${code.trimEnd()}\n\n${wrapMarkedBlock('TRAY_HOOK', trayHookCode)}`;
      writeRel(relPath, file.abs, code);
      report.hooks[relPath] = 'ok';
    } else {
      report.hooks[relPath] = 'missing';
    }
  }

  // -------------------------------------------------------------------------
  // 4. dist/updater.js — 更新菜单状态双向映射 + 翻译显示标签
  // -------------------------------------------------------------------------
  {
    const relPath = 'dist/updater.js';
    const file = readRel(relPath);
    if (file) {
      let code = stripMarkedBlock(file.text, 'UPDATER_HOOK');

      const updateStepMap = {
        'Check for Updates': '检查更新',
        'Checking for Updates...': '正在检查更新…',
        'Downloading Update...': '正在下载更新…',
        'Restart to Update': '重启以应用更新',
      };

      const itemLabelOrig = `item.label = step;`;
      const itemLabelHooked = `item.__suOrigLabel = step; item.label = (__suAgyCnUpdateLabels[step] || step);`;
      if (code.includes(itemLabelOrig)) {
        code = code.replace(itemLabelOrig, itemLabelHooked);
      }

      const updaterHookCode = `
const __suAgyCnUpdateLabels = ${JSON.stringify(updateStepMap)};
try {
  for (const [enKey, cnLabel] of Object.entries(__suAgyCnUpdateLabels)) {
    if (exports.updateActions && Object.prototype.hasOwnProperty.call(exports.updateActions, enKey)) {
      exports.updateActions[cnLabel] = exports.updateActions[enKey];
    }
  }
} catch (_) {}
`;
      code = `${code.trimEnd()}\n\n${wrapMarkedBlock('UPDATER_HOOK', updaterHookCode)}`;
      writeRel(relPath, file.abs, code);
      report.hooks[relPath] = 'ok';
    } else {
      report.hooks[relPath] = 'missing';
    }
  }

  // -------------------------------------------------------------------------
  // 5. dist/preload.js — 包装本地/远程 SSH showContextMenu + 注入前端 DOM 翻译引擎
  // -------------------------------------------------------------------------
  {
    const relPath = 'dist/preload.js';
    const file = readRel(relPath);
    if (file) {
      let code = stripMarkedBlock(file.text, 'PRELOAD_HOOK');

      // 包装 electronNativeAPI.showContextMenu（本地和远程 remoteNative 均引用 electronNativeAPI.showContextMenu！）
      const showCtxOrig = `showContextMenu: (items) => electron_1.ipcRenderer.invoke('window:show-context-menu', items),`;
      const showCtxHooked = `showContextMenu: (items) => electron_1.ipcRenderer.invoke('window:show-context-menu', typeof __suAgyCnTranslateContextMenu === 'function' ? __suAgyCnTranslateContextMenu(items) : items),`;
      if (code.includes(showCtxOrig)) {
        code = code.replace(showCtxOrig, showCtxHooked);
      }

      const domEngineSource = loadInlineDomEngineSource();
      const contextMenuPayload = {
        exact: { ...(native.contextMenuExact || {}), ...(native.menuLabels || {}) },
        regex: [...(native.contextMenuRegex || []), ...(native.menuRegex || [])],
      };

      const domPayload = {
        version: PROJECT_VERSION,
        preserveWhitelist: glossary.preserveEnglish || [],
        exemptPatterns: ui.exemptPatterns || [],
        contextualExact: ui.contextualExact || [],
        exact: ui.exact || {},
        regex: ui.regex || [],
        errorExact: errors.exact || {},
        errorRegex: (errors.regex || []).map((r) => ({ ...r, isError: true })),
      };

      const probePreloadCode = enableProbe
        ? `
    (function __suAgyCnProbe() {
      const send = (ev, data) => {
        try {
          electron_1.ipcRenderer.send('su-agy-cn:probe', {
            ts: new Date().toISOString(),
            ev,
            href: String(globalThis.location?.href || ''),
            readyState: String(globalThis.document?.readyState || 'no-doc'),
            isTop: Boolean(globalThis.top === globalThis.self),
            data,
          });
        } catch (_) {}
      };
      send('preload-boot', {
        hasDoc: Boolean(globalThis.document),
        hasBody: Boolean(globalThis.document?.body),
        stats: engine.debugApi.getStats(),
      });
      const sampleDom = (tag) => {
        try {
          const doc = globalThis.document;
          const body = doc?.body;
          if (!body) {
            send('sample-' + tag, { hasBody: false, stats: engine.debugApi.getStats() });
            return;
          }
          let totalText = 0, protectedText = 0, englishUnmatched = [];
          const seen = new Set();
          const w = doc.createTreeWalker(body, 4);
          let n = w.nextNode();
          while (n) {
            const raw = (n.nodeValue || '').trim();
            if (raw) {
              totalText++;
              const prot = engine.isElementProtected(n.parentElement);
              if (prot) {
                protectedText++;
              } else if (/[A-Za-z]{2,}/.test(raw) && raw.length <= 80 && !seen.has(raw)) {
                seen.add(raw);
                if (englishUnmatched.length < 40) englishUnmatched.push(raw);
              }
            }
            n = w.nextNode();
          }
          const iframes = Array.from(doc.querySelectorAll('iframe, webview')).map((f) => ({
            tag: f.tagName,
            src: String(f.getAttribute('src') || '').slice(0, 120),
          }));
          send('sample-' + tag, {
            title: doc.title,
            bodyChildCount: body.children.length,
            totalText,
            protectedText,
            stats: engine.debugApi.getStats(),
            iframes,
            englishUnmatched,
          });
        } catch (err) {
          send('sample-err-' + tag, { err: String(err && err.stack || err) });
        }
      };
      setTimeout(() => sampleDom('1500ms'), 1500);
      setTimeout(() => sampleDom('4500ms'), 4500);
    })();`
        : '';

      const preloadHookCode = `
var __suAgyCnTranslateContextMenu = (function() {
  const EXACT = ${JSON.stringify(contextMenuPayload.exact)};
  const REGEX = (${JSON.stringify(contextMenuPayload.regex)}).map(function(r) {
    return { re: new RegExp(r.pattern, r.flags || ''), replace: r.replace };
  });
  function trLabel(label) {
    if (typeof label !== 'string' || !label) return label;
    const trimmed = label.trim();
    if (Object.prototype.hasOwnProperty.call(EXACT, trimmed)) return EXACT[trimmed];
    for (var i = 0; i < REGEX.length; i++) {
      if (REGEX[i].re.test(trimmed)) {
        var next = trimmed.replace(REGEX[i].re, REGEX[i].replace);
        if (next !== trimmed) return next;
      }
    }
    return label;
  }
  function mapItems(items) {
    if (!Array.isArray(items)) return items;
    return items.map(function(item) {
      if (!item || typeof item !== 'object') return item;
      var copy = Object.assign({}, item);
      if (typeof copy.label === 'string') {
        copy.label = trLabel(copy.label);
      }
      if (Array.isArray(copy.submenu)) {
        copy.submenu = mapItems(copy.submenu);
      }
      return copy;
    });
  }
  return function(items) {
    try { return mapItems(items); } catch (_) { return items; }
  };
})();

(function __suAgyCnBootDomI18n() {
  try {
    ${domEngineSource}
    const engine = createDomI18nEngine(${JSON.stringify(domPayload)});
    engine.start(globalThis.document);
    try {
      if (electron_1 && electron_1.contextBridge && typeof electron_1.contextBridge.exposeInMainWorld === 'function') {
        electron_1.contextBridge.exposeInMainWorld('__AGY_I18N__', engine.debugApi);
      }
    } catch (_) {}
    ${probePreloadCode}
  } catch (err) {
    try { electron_1.ipcRenderer.send('su-agy-cn:probe', { ts: new Date().toISOString(), ev: 'boot-crash', err: String(err && err.stack || err) }); } catch (_) {}
  }
})();
`;
      code = `${code.trimEnd()}\n\n${wrapMarkedBlock('PRELOAD_HOOK', preloadHookCode)}`;
      writeRel(relPath, file.abs, code);
      report.hooks[relPath] = 'ok';
    } else {
      report.hooks[relPath] = 'missing';
    }
  }

  // -------------------------------------------------------------------------
  // 5.5 可选诊断探针接收器（dist/main.js，仅 --probe 模式写入 %TEMP%\su_agy_cn_probe.log）
  // -------------------------------------------------------------------------
  {
    const relPath = 'dist/main.js';
    const file = readRel(relPath);
    if (file) {
      let code = stripMarkedBlock(file.text, 'MAIN_PROBE');
      if (enableProbe) {
        const mainProbeCode = `
(function __suAgyCnMainProbe() {
  try {
    const _os = require('os');
    const _path = require('path');
    const _fs = require('fs');
    const probeFile = _path.join(_os.tmpdir(), 'su_agy_cn_probe.log');
    const writeLine = (obj) => {
      try { _fs.appendFileSync(probeFile, JSON.stringify(obj) + '\\n', 'utf8'); } catch (_) {}
    };
    writeLine({ ts: new Date().toISOString(), ev: 'main-boot', pid: process.pid, version: electron_1.app?.getVersion?.() });
    if (electron_1 && electron_1.ipcMain) {
      electron_1.ipcMain.on('su-agy-cn:probe', (_event, payload) => {
        writeLine(payload);
      });
    }
  } catch (_) {}
})();
`;
        code = `${code.trimEnd()}\n\n${wrapMarkedBlock('MAIN_PROBE', mainProbeCode)}`;
      }
      if (code !== file.text) {
        writeRel(relPath, file.abs, code);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 6. 写入本项目补丁元数据（供 status / apply / restore 精准识别）
  // -------------------------------------------------------------------------
  const metaPath = path.join(extractDir, META_FILENAME);
  const pkgPath = path.join(extractDir, 'package.json');
  let appVersion = 'unknown';
  try {
    appVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || 'unknown';
  } catch {
    // ignore
  }
  const metaObj = {
    tool: PROJECT_NAME,
    toolVersion: PROJECT_VERSION,
    appVersion,
    patchedAt: new Date().toISOString(),
  };
  fs.writeFileSync(metaPath, JSON.stringify(metaObj, null, 2), 'utf8');

  return {
    modifiedJsFiles: Array.from(modifiedJsFiles),
    report,
    meta: metaObj,
  };
}
