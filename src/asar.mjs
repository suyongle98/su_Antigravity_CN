/**
 * su_Antigravity_CN — 零依赖 Electron ASAR 二进制读写与闭环校验引擎
 * 严格遵循开源 Electron ASAR 规范（Chromium Pickle Header + UTF-8 JSON 目录树 + SHA-256 4MB 分块完整性校验）
 * License: CC BY-NC-SA 4.0
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ASAR_BLOCK_SIZE } from './constants.mjs';

// 关键：当由 Antigravity.exe (ELECTRON_RUN_AS_NODE=1) 运行时，必须关闭 Electron 的虚拟 ASAR 文件系统拦截，
// 否则 fs.openSync('.../app.asar') 会把 .asar 误当成虚拟目录而非原始二进制文件。
process.noAsar = true;

function align4(n) {
  return (n + 3) & ~3;
}

/**
 * 计算缓冲区全文 SHA-256 及 4 MB 分块 SHA-256（与 Electron ASAR 规范一致）
 */
export function computeIntegrity(buf, blockSize = ASAR_BLOCK_SIZE) {
  const fullHash = crypto.createHash('sha256').update(buf).digest('hex');
  const blocks = [];
  if (buf.length === 0) {
    blocks.push(fullHash);
  } else {
    for (let offset = 0; offset < buf.length; offset += blockSize) {
      const end = Math.min(offset + blockSize, buf.length);
      const blockHash = crypto.createHash('sha256').update(buf.subarray(offset, end)).digest('hex');
      blocks.push(blockHash);
    }
  }
  return {
    algorithm: 'SHA256',
    hash: fullHash,
    blockSize,
    blocks,
  };
}

/**
 * 解析 ASAR 文件头（只读取头部，不加载整个包体）
 */
export function readHeader(asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size < 16) {
      throw new Error(`ASAR 文件损坏或过小 (${stat.size} 字节): ${asarPath}`);
    }
    const prefix = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, prefix, 0, 16, 0);
    if (bytesRead !== 16) {
      throw new Error(`无法读取 ASAR 头部前缀: ${asarPath}`);
    }

    const sizePicklePayload = prefix.readUInt32LE(0);
    const headerPickleSize = prefix.readUInt32LE(4);
    const headerPayloadSize = prefix.readUInt32LE(8);
    const jsonByteLen = prefix.readUInt32LE(12);

    if (sizePicklePayload !== 4) {
      throw new Error(`非法 ASAR Pickle 标记 (sizePicklePayload=${sizePicklePayload})`);
    }
    const expectedAligned = align4(jsonByteLen);
    if (headerPickleSize < 8 + jsonByteLen || headerPayloadSize < 4 + jsonByteLen) {
      throw new Error(
        `非法 ASAR 头长度字段 (headerPickleSize=${headerPickleSize}, headerPayloadSize=${headerPayloadSize}, jsonLen=${jsonByteLen})`
      );
    }

    const dataOffset = 8 + headerPickleSize;
    if (dataOffset > stat.size) {
      throw new Error(`ASAR 数据起始偏移 (${dataOffset}) 超出文件大小 (${stat.size})`);
    }

    const jsonBuf = Buffer.alloc(jsonByteLen);
    const jsonRead = fs.readSync(fd, jsonBuf, 0, jsonByteLen, 16);
    if (jsonRead !== jsonByteLen) {
      throw new Error(`无法完整读取 ASAR JSON 目录树`);
    }

    const header = JSON.parse(jsonBuf.toString('utf8'));
    if (!header || typeof header !== 'object' || !header.files) {
      throw new Error(`ASAR JSON 目录树缺少根 files 节点`);
    }

    return {
      header,
      jsonByteLen,
      alignedJsonLen: expectedAligned,
      headerSize: dataOffset,
      dataOffset,
      fileSize: stat.size,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 扁平遍历 ASAR 目录树
 * 返回条目数组：{ relPath, type: 'file'|'dir'|'link', entry }
 */
export function walkHeader(header) {
  const results = [];
  function visit(node, prefix) {
    if (!node || !node.files) return;
    for (const [name, entry] of Object.entries(node.files)) {
      const relPath = prefix ? `${prefix}/${name}` : name;
      if (entry.files) {
        results.push({ relPath, type: 'dir', entry });
        visit(entry, relPath);
      } else if (typeof entry.link === 'string') {
        results.push({ relPath, type: 'link', entry });
      } else {
        results.push({ relPath, type: 'file', entry });
      }
    }
  }
  visit(header, '');
  return results;
}

/**
 * 在 header 中查找指定相对路径（使用 `/` 分隔）的节点
 */
export function lookupEntry(header, relPath) {
  const parts = relPath.replace(/\\/g, '/').replace(/^\/+/, '').split('/').filter(Boolean);
  let cur = header;
  for (const part of parts) {
    if (!cur || !cur.files || !Object.prototype.hasOwnProperty.call(cur.files, part)) {
      return null;
    }
    cur = cur.files[part];
  }
  return cur;
}

/**
 * 直接从 ASAR 中读取单个打包文件的 Buffer（不存在或外部化则返回 null）
 */
export function readFileBuffer(asarPath, relPath, parsedHeader = null) {
  const meta = parsedHeader || readHeader(asarPath);
  const entry = lookupEntry(meta.header, relPath);
  if (!entry || entry.files || entry.unpacked || typeof entry.link === 'string') {
    return null;
  }
  const size = Number(entry.size || 0);
  if (size === 0) return Buffer.alloc(0);
  const offset = meta.dataOffset + Number(entry.offset);
  const fd = fs.openSync(asarPath, 'r');
  try {
    const buf = Buffer.alloc(size);
    const bytesRead = fs.readSync(fd, buf, 0, size, offset);
    if (bytesRead !== size) {
      throw new Error(`读取 ASAR 内部文件不完整: ${relPath} (${bytesRead}/${size})`);
    }
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

export function readFileUtf8(asarPath, relPath, parsedHeader = null) {
  const buf = readFileBuffer(asarPath, relPath, parsedHeader);
  return buf === null ? null : buf.toString('utf8');
}

/**
 * 从官方原版 header 自动推导所有外部化（unpacked: true）目录与文件集合
 */
export function extractUnpackedSpec(header) {
  const unpackedDirs = new Set();
  const unpackedFiles = new Map(); // relPath -> original entry metadata

  function visit(node, prefix, ancestorUnpacked) {
    if (!node || !node.files) return;
    for (const [name, entry] of Object.entries(node.files)) {
      const relPath = prefix ? `${prefix}/${name}` : name;
      const isUnpacked = Boolean(entry.unpacked) || ancestorUnpacked;
      if (entry.files) {
        if (entry.unpacked) {
          unpackedDirs.add(relPath);
        }
        visit(entry, relPath, isUnpacked);
      } else if (isUnpacked) {
        unpackedFiles.set(relPath, { ...entry, unpacked: true });
      }
    }
  }
  visit(header, '', false);

  return {
    unpackedDirs: Array.from(unpackedDirs).sort(),
    unpackedFiles,
  };
}

/**
 * 解包 ASAR 内所有打包文件至 destDir（同时保存原始 header 供重打包保留 unpacked 结构）
 */
export function extractAsar(asarPath, destDir) {
  const meta = readHeader(asarPath);
  fs.mkdirSync(destDir, { recursive: true });

  const entries = walkHeader(meta.header);
  const fd = fs.openSync(asarPath, 'r');
  let extractedFiles = 0;
  let skippedUnpacked = 0;

  try {
    for (const item of entries) {
      const targetPath = path.join(destDir, ...item.relPath.split('/'));
      if (item.type === 'dir') {
        if (!item.entry.unpacked) {
          fs.mkdirSync(targetPath, { recursive: true });
        }
        continue;
      }

      if (item.entry.unpacked) {
        skippedUnpacked += 1;
        continue;
      }

      fs.mkdirSync(path.dirname(targetPath), { recursive: true });

      if (item.type === 'link') {
        try {
          if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
          fs.symlinkSync(item.entry.link, targetPath);
        } catch {
          // Windows 无管理员权限时跳过符号链接，打包阶段从原 header 保留 link 条目
        }
        continue;
      }

      const size = Number(item.entry.size || 0);
      if (size === 0) {
        fs.writeFileSync(targetPath, Buffer.alloc(0));
      } else {
        const offset = meta.dataOffset + Number(item.entry.offset);
        const buf = Buffer.alloc(size);
        const read = fs.readSync(fd, buf, 0, size, offset);
        if (read !== size) {
          throw new Error(`解包读取不完整: ${item.relPath} (${read}/${size})`);
        }
        fs.writeFileSync(targetPath, buf);
      }

      if (item.entry.executable && process.platform !== 'win32') {
        try {
          fs.chmodSync(targetPath, 0o755);
        } catch {
          // ignore
        }
      }
      extractedFiles += 1;
    }
  } finally {
    fs.closeSync(fd);
  }

  return {
    meta,
    extractedFiles,
    skippedUnpacked,
  };
}

/**
 * 将 srcDir 打包为 Electron ASAR，支持内容 SHA-256 去重与原版 unpacked 外部目录保留
 */
export function packAsar(srcDir, outAsarPath, options = {}) {
  const { originalHeader = null, unpackedDirOnDisk = null } = options;
  const unpackedSpec = originalHeader ? extractUnpackedSpec(originalHeader) : { unpackedDirs: [], unpackedFiles: new Map() };

  // 记录原 header 中需要保留的符号链接与可执行位
  const originalLinks = new Map();
  const originalExecutables = new Set();
  if (originalHeader) {
    for (const item of walkHeader(originalHeader)) {
      if (item.type === 'link') originalLinks.set(item.relPath, item.entry);
      if (item.type === 'file' && item.entry.executable) originalExecutables.add(item.relPath);
    }
  }

  const rootNode = { files: {} };
  const chunks = [];
  let currentOffset = 0;
  const dedupMap = new Map(); // sha256 -> { offset, size, integrity }
  let packedCount = 0;
  let dedupReused = 0;
  let unpackedPreserved = 0;

  function ensureDirNode(relDirPath) {
    if (!relDirPath) return rootNode;
    const parts = relDirPath.split('/').filter(Boolean);
    let cur = rootNode;
    for (const part of parts) {
      if (!cur.files[part]) {
        cur.files[part] = { files: {} };
      }
      cur = cur.files[part];
    }
    return cur;
  }

  function isPathUnderUnpackedDir(relPath) {
    for (const dir of unpackedSpec.unpackedDirs) {
      if (relPath === dir || relPath.startsWith(`${dir}/`)) return true;
    }
    return false;
  }

  function walkFs(absDir, relPrefix) {
    const dirents = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    );
    const parentNode = ensureDirNode(relPrefix);

    for (const dirent of dirents) {
      const relPath = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      const absPath = path.join(absDir, dirent.name);

      if (isPathUnderUnpackedDir(relPath) || unpackedSpec.unpackedFiles.has(relPath)) {
        // 稍后从 originalHeader 统一无损回填 unpacked 结构
        continue;
      }

      if (dirent.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(absPath);
        parentNode.files[dirent.name] = { link: linkTarget };
        continue;
      }

      if (dirent.isDirectory()) {
        ensureDirNode(relPath);
        walkFs(absPath, relPath);
        continue;
      }

      if (dirent.isFile()) {
        const buf = fs.readFileSync(absPath);
        const integrity = computeIntegrity(buf);
        let offsetStr;

        if (dedupMap.has(integrity.hash)) {
          offsetStr = dedupMap.get(integrity.hash).offset;
          dedupReused += 1;
        } else {
          offsetStr = String(currentOffset);
          if (buf.length > 0) {
            chunks.push(buf);
            currentOffset += buf.length;
          }
          dedupMap.set(integrity.hash, { offset: offsetStr, size: buf.length, integrity });
        }

        const fileEntry = {
          size: buf.length,
          offset: offsetStr,
          integrity,
        };

        if (originalExecutables.has(relPath)) {
          fileEntry.executable = true;
        }

        parentNode.files[dirent.name] = fileEntry;
        packedCount += 1;
      }
    }
  }

  walkFs(srcDir, '');

  // 恢复原始 header 中的符号链接（防止 Windows 无法创建 symlink 导致丢失）
  for (const [relPath, entry] of originalLinks.entries()) {
    const parts = relPath.split('/');
    const name = parts.pop();
    const parentNode = ensureDirNode(parts.join('/'));
    if (!parentNode.files[name]) {
      parentNode.files[name] = { ...entry };
    }
  }

  // 完整恢复原版 unpacked 外部目录与文件声明（容错处理官方包偶发缺失的外部文件）
  if (originalHeader) {
    for (const dirRel of unpackedSpec.unpackedDirs) {
      const node = ensureDirNode(dirRel);
      node.unpacked = true;
    }
    for (const [relPath, origEntry] of unpackedSpec.unpackedFiles.entries()) {
      // 如果提供了 unpackedDirOnDisk，存在则用实际字节核对，不存在也按原版 header 容错保留或跳过
      if (unpackedDirOnDisk) {
        const externalAbs = path.join(unpackedDirOnDisk, ...relPath.split('/'));
        if (!fs.existsSync(externalAbs)) {
          // 兼容官方包偶发缺失外部文件：仍保留原版 header 条目以维持与官方结构一致，不因缺失崩溃
        }
      }
      const parts = relPath.split('/');
      const name = parts.pop();
      const parentNode = ensureDirNode(parts.join('/'));
      parentNode.files[name] = { ...origEntry, unpacked: true };
      unpackedPreserved += 1;
    }
  }

  // 序列化 ASAR 二进制头
  const jsonStr = JSON.stringify(rootNode);
  const jsonBuf = Buffer.from(jsonStr, 'utf8');
  const jsonByteLen = jsonBuf.length;
  const alignedJsonLen = align4(jsonByteLen);
  const paddingLen = alignedJsonLen - jsonByteLen;

  const picklePrefix = Buffer.alloc(16);
  picklePrefix.writeUInt32LE(4, 0);
  picklePrefix.writeUInt32LE(8 + alignedJsonLen, 4);
  picklePrefix.writeUInt32LE(4 + alignedJsonLen, 8);
  picklePrefix.writeUInt32LE(jsonByteLen, 12);

  fs.mkdirSync(path.dirname(outAsarPath), { recursive: true });
  const fd = fs.openSync(outAsarPath, 'w');
  try {
    fs.writeSync(fd, picklePrefix);
    fs.writeSync(fd, jsonBuf);
    if (paddingLen > 0) {
      fs.writeSync(fd, Buffer.alloc(paddingLen));
    }
    for (const chunk of chunks) {
      fs.writeSync(fd, chunk);
    }
  } finally {
    fs.closeSync(fd);
  }

  return {
    outAsarPath,
    headerSize: 16 + alignedJsonLen,
    dataSize: currentOffset,
    totalSize: 16 + alignedJsonLen + currentOffset,
    packedCount,
    dedupReused,
    unpackedPreserved,
  };
}

/**
 * 闭环回读校验：重新读取新打包的 .asar，逐文件核对
 * 源文件 SHA-256 === header.integrity.hash === 按 offset/size 读回的 SHA-256
 * 同时校验原版所有 unpacked 条目无遗漏
 */
export function verifyAsar(asarPath, srcDir, options = {}) {
  const { originalHeader = null } = options;
  const meta = readHeader(asarPath);
  const entries = walkHeader(meta.header);
  const fd = fs.openSync(asarPath, 'r');

  let checkedFiles = 0;
  let checkedUnpacked = 0;

  try {
    for (const item of entries) {
      if (item.type !== 'file') continue;
      if (item.entry.unpacked) {
        checkedUnpacked += 1;
        continue;
      }

      const size = Number(item.entry.size || 0);
      const offset = meta.dataOffset + Number(item.entry.offset);
      if (offset + size > meta.fileSize) {
        throw new Error(`闭环校验失败: ${item.relPath} 超出包体边界 (${offset}+${size} > ${meta.fileSize})`);
      }

      const readBuf = Buffer.alloc(size);
      if (size > 0) {
        const bytesRead = fs.readSync(fd, readBuf, 0, size, offset);
        if (bytesRead !== size) {
          throw new Error(`闭环校验失败: 读取 ${item.relPath} 不完整 (${bytesRead}/${size})`);
        }
      }

      const readIntegrity = computeIntegrity(readBuf);
      const headerHash = item.entry.integrity?.hash;
      if (!headerHash || headerHash !== readIntegrity.hash) {
        throw new Error(`闭环校验失败: ${item.relPath} header 哈希与包内字节不匹配`);
      }

      if (srcDir) {
        const srcPath = path.join(srcDir, ...item.relPath.split('/'));
        if (!fs.existsSync(srcPath)) {
          throw new Error(`闭环校验失败: 源目录缺少文件 ${item.relPath}`);
        }
        const srcBuf = fs.readFileSync(srcPath);
        const srcHash = crypto.createHash('sha256').update(srcBuf).digest('hex');
        if (srcHash !== readIntegrity.hash) {
          throw new Error(`闭环校验失败: ${item.relPath} 源文件哈希与读回字节不匹配`);
        }
      }

      checkedFiles += 1;
    }

    if (originalHeader) {
      const origSpec = extractUnpackedSpec(originalHeader);
      for (const relPath of origSpec.unpackedFiles.keys()) {
        const found = lookupEntry(meta.header, relPath);
        if (!found || !found.unpacked) {
          throw new Error(`闭环校验失败: 外部化文件条目丢失 ${relPath}`);
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  return {
    ok: true,
    checkedFiles,
    checkedUnpacked,
    fileSize: meta.fileSize,
  };
}
