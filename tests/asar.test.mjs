import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeIntegrity,
  extractAsar,
  extractUnpackedSpec,
  packAsar,
  readFileUtf8,
  readHeader,
  verifyAsar,
} from '../src/asar.mjs';

test('ASAR 打包、解包、去重、unpacked 保留与闭环校验全链路', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'su_agy_test_asar_'));
  try {
    const srcDir = path.join(tmp, 'src');
    fs.mkdirSync(path.join(srcDir, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(srcDir, 'assets'), { recursive: true });

    fs.writeFileSync(path.join(srcDir, 'package.json'), JSON.stringify({ name: 'antigravity', version: '2.35.1' }));
    fs.writeFileSync(path.join(srcDir, 'dist', 'main.js'), 'console.log("hello Antigravity 中文测试");\n');
    // 创建两份内容完全相同的文件测试 SHA-256 数据区去重
    const dupContent = 'DUPLICATE_PAYLOAD_'.repeat(200);
    fs.writeFileSync(path.join(srcDir, 'assets', 'a.txt'), dupContent);
    fs.writeFileSync(path.join(srcDir, 'assets', 'b.txt'), dupContent);
    // 空文件边界测试
    fs.writeFileSync(path.join(srcDir, 'assets', 'empty.txt'), '');

    // 模拟官方 originalHeader 中包含 unpacked 外部化文件
    const fakeOriginalHeader = {
      files: {
        node_modules: {
          files: {
            'chrome-devtools-mcp': {
              files: {
                'index.js': { size: 123, unpacked: true },
              },
            },
          },
        },
      },
    };

    const outAsar = path.join(tmp, 'packed.asar');
    const packRes = packAsar(srcDir, outAsar, { originalHeader: fakeOriginalHeader });
    assert.equal(packRes.packedCount, 5);
    assert.equal(packRes.dedupReused, 1, '相同内容文件应复用偏移');
    assert.equal(packRes.unpackedPreserved, 1, '应保留 unpacked 条目');

    // 闭环回读校验
    const verifyRes = verifyAsar(outAsar, srcDir, { originalHeader: fakeOriginalHeader });
    assert.equal(verifyRes.ok, true);
    assert.equal(verifyRes.checkedFiles, 5);
    assert.equal(verifyRes.checkedUnpacked, 1);

    // 直接单文件读取
    const pkg = JSON.parse(readFileUtf8(outAsar, 'package.json'));
    assert.equal(pkg.name, 'antigravity');

    // 提取并逐字节核对
    const extractedDir = path.join(tmp, 'extracted');
    const extRes = extractAsar(outAsar, extractedDir);
    assert.equal(extRes.extractedFiles, 5);
    assert.equal(extRes.skippedUnpacked, 1);
    assert.equal(
      fs.readFileSync(path.join(extractedDir, 'dist', 'main.js'), 'utf8'),
      'console.log("hello Antigravity 中文测试");\n'
    );
    assert.equal(fs.readFileSync(path.join(extractedDir, 'assets', 'empty.txt'), 'utf8'), '');

    // 篡改包内 1 字节，闭环校验必须能捕获错误
    const raw = fs.readFileSync(outAsar);
    raw[raw.length - 1] ^= 0xff;
    const corruptedAsar = path.join(tmp, 'corrupted.asar');
    fs.writeFileSync(corruptedAsar, raw);
    assert.throws(() => verifyAsar(corruptedAsar, srcDir), /闭环校验失败/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('computeIntegrity 4MB 分块计算边界验证', () => {
  const empty = computeIntegrity(Buffer.alloc(0));
  assert.equal(empty.algorithm, 'SHA256');
  assert.equal(empty.blocks.length, 1);
  assert.equal(empty.blocks[0], empty.hash);

  const smallBlock = computeIntegrity(Buffer.from('abcdefg'), 4);
  assert.equal(smallBlock.blocks.length, 2);
});
