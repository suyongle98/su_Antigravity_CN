/**
 * su_Antigravity_CN — 项目常量与标记规范
 * License: CC BY-NC-SA 4.0
 */

export const PROJECT_NAME = 'su_Antigravity_CN';
export const PROJECT_VERSION = '1.0.0';
export const LICENSE_SPDX = 'CC-BY-NC-SA-4.0';

/** 写入 app.asar 根目录的元数据文件，用于 0 误判识别本项目补丁状态 */
export const META_FILENAME = '.su_agy_cn_meta.json';

/** 4 MB ASAR 完整性校验分块大小 */
export const ASAR_BLOCK_SIZE = 4 * 1024 * 1024;

/** 校验目标应用身份的合法包名（小写） */
export const EXPECTED_APP_NAMES = new Set(['antigravity']);

/** 生成幂等注入块的唯一首尾注释标记 */
export function makeBlockStart(tag) {
  return `/* <<<SU_AGY_CN:START:${tag}>>> */`;
}

export function makeBlockEnd(tag) {
  return `/* <<<SU_AGY_CN:END:${tag}>>> */`;
}

/** 剥离指定 tag 的既有注入块（幂等重入核心） */
export function stripMarkedBlock(source, tag) {
  const start = makeBlockStart(tag);
  const end = makeBlockEnd(tag);
  let out = source;
  while (true) {
    const sIdx = out.indexOf(start);
    if (sIdx === -1) break;
    const eIdx = out.indexOf(end, sIdx + start.length);
    if (eIdx === -1) break;
    let after = eIdx + end.length;
    if (out[after] === '\r' && out[after + 1] === '\n') after += 2;
    else if (out[after] === '\n') after += 1;
    out = out.slice(0, sIdx) + out.slice(after);
  }
  return out;
}

/** 构造带起止标记的注入块 */
export function wrapMarkedBlock(tag, code) {
  return `${makeBlockStart(tag)}\n${code.trimEnd()}\n${makeBlockEnd(tag)}\n`;
}
