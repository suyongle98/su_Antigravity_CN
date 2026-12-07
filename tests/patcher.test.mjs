import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyAllPatches } from '../src/patcher.mjs';
import { extractAsar, packAsar, verifyAsar } from '../src/asar.mjs';
import { syntaxCheckJs } from '../src/env.mjs';
import { setAiChineseRule, getAiChineseStatus } from '../src/cli.mjs';
import { assertCleanOfficialAsar } from '../scripts/scan-native.mjs';

test('补丁器幂等性 & V8 --check 语法门禁（基于最小合成目录）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'su_agy_test_patch_'));
  try {
    fs.mkdirSync(path.join(tmp, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'antigravity', version: '2.35.1' }));
    fs.writeFileSync(
      path.join(tmp, 'dist', 'menu.js'),
      `const electron_1 = require("electron");\n` +
        `function configureViewZoomMenu(appMenu){ const x = appMenu.items?.find((item) => item.label === 'View'); }\n` +
        `function addItemToSubmenu(appMenu, submenuLabel){ const y = appMenu.items.find((item) => item.label === submenuLabel); }\n`
    );
    fs.writeFileSync(
      path.join(tmp, 'dist', 'tray.js'),
      `let tray = null, contextMenu = null;\nexports.createTray = function(){};\nexports.insertTrayMenuItem = function(){};\nexports.updateTrayAgentCount = function(){};\n`
    );
    fs.writeFileSync(
      path.join(tmp, 'dist', 'updater.js'),
      `exports.updateActions = { 'Check for Updates': () => {} };\nfunction updateMenuState(step){ const item = {}; item.label = step; }\n`
    );
    fs.writeFileSync(
      path.join(tmp, 'dist', 'preload.js'),
      `const electron_1 = require("electron");\nconst electronNativeAPI = {\n  showContextMenu: (items) => electron_1.ipcRenderer.invoke('window:show-context-menu', items),\n};\n`
    );

    const first = applyAllPatches(tmp);
    const snap1 = {
      menu: fs.readFileSync(path.join(tmp, 'dist', 'menu.js'), 'utf8'),
      tray: fs.readFileSync(path.join(tmp, 'dist', 'tray.js'), 'utf8'),
      updater: fs.readFileSync(path.join(tmp, 'dist', 'updater.js'), 'utf8'),
      preload: fs.readFileSync(path.join(tmp, 'dist', 'preload.js'), 'utf8'),
    };

    // 幂等重跑第二次，文件内容应完全一致
    const second = applyAllPatches(tmp);
    assert.equal(fs.readFileSync(path.join(tmp, 'dist', 'menu.js'), 'utf8'), snap1.menu);
    assert.equal(fs.readFileSync(path.join(tmp, 'dist', 'tray.js'), 'utf8'), snap1.tray);
    assert.equal(fs.readFileSync(path.join(tmp, 'dist', 'updater.js'), 'utf8'), snap1.updater);
    assert.equal(fs.readFileSync(path.join(tmp, 'dist', 'preload.js'), 'utf8'), snap1.preload);

    // 全部修改过的 JS 文件通过真 V8 --check 语法校验
    for (const jsFile of second.modifiedJsFiles) {
      const check = syntaxCheckJs(jsFile);
      assert.equal(check.ok, true, `语法校验失败 ${jsFile}: ${check.stderr}`);
    }
    assert.equal(first.report.hooks['dist/preload.js'], 'ok');
    assert.equal(first.report.hooks['dist/menu.js'], 'ok');
    assert.equal(first.report.hooks['dist/tray.js'], 'ok');
    assert.equal(first.report.hooks['dist/updater.js'], 'ok');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AI 中文回复全局规则幂等写入与无损移除', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'su_agy_test_ai_'));
  const mdPath = path.join(tmp, 'GEMINI.md');
  try {
    fs.writeFileSync(mdPath, '# My Existing Rule\nKeep this untouched.\n', 'utf8');
    assert.equal(getAiChineseStatus(mdPath).enabled, false);

    setAiChineseRule(true, mdPath);
    assert.equal(getAiChineseStatus(mdPath).enabled, true);
    const once = fs.readFileSync(mdPath, 'utf8');

    // 重复开启必须幂等
    setAiChineseRule(true, mdPath);
    assert.equal(fs.readFileSync(mdPath, 'utf8'), once);

    // 移除后用户原有规则完整保留
    setAiChineseRule(false, mdPath);
    assert.equal(getAiChineseStatus(mdPath).enabled, false);
    assert.equal(fs.readFileSync(mdPath, 'utf8').trim(), '# My Existing Rule\nKeep this untouched.');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('真实官方未汉化 app.asar.bak 离线沙箱全流程演练（不修改本机安装）', (t) => {
  const officialBackup = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity', 'resources', 'app.asar.bak')
    : null;

  if (!officialBackup || !fs.existsSync(officialBackup)) {
    t.skip('未检测到本机官方原版 app.asar.bak，跳过真实包演练');
    return;
  }

  // 洁净室校验：确认确实是官方纯净原版
  assertCleanOfficialAsar(officialBackup);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'su_agy_test_real_'));
  try {
    const extractDir = path.join(tmp, 'extracted');
    const outAsar = path.join(tmp, 'patched.asar');

    const { meta } = extractAsar(officialBackup, extractDir);
    const patchRes = applyAllPatches(extractDir);

    // 验证所有核心钩子生效且原生静态规则 0 漏配
    assert.equal(patchRes.report.hooks['dist/preload.js'], 'ok');
    assert.equal(patchRes.report.hooks['dist/menu.js'], 'ok');
    assert.equal(patchRes.report.hooks['dist/tray.js'], 'ok');
    assert.equal(patchRes.report.hooks['dist/updater.js'], 'ok');
    assert.equal(
      patchRes.report.staticMissed.length,
      0,
      `官方 v2.38.0 原生静态替换存在未命中项:\n${JSON.stringify(patchRes.report.staticMissed, null, 2)}`
    );

    // 所有修改过的 JS 文件逐一通过 V8 --check 语法校验
    for (const jsFile of patchRes.modifiedJsFiles) {
      const check = syntaxCheckJs(jsFile);
      assert.equal(check.ok, true, `V8 --check 失败 (${path.basename(jsFile)}): ${check.stderr}`);
    }

    // 重打包 + 闭环 SHA-256 校验（含全部 unpacked 条目校验）
    packAsar(extractDir, outAsar, { originalHeader: meta.header });
    const verify = verifyAsar(outAsar, extractDir, { originalHeader: meta.header });
    assert.equal(verify.ok, true);
    assert.ok(verify.checkedFiles > 100);
    assert.ok(verify.checkedUnpacked > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
