// @dsh-pii/core —— 公共入口
//
// 引擎核心的单一出口。三端（CLI / GUI / DSH 插件）都应从这里取能力，
// 而不是直接引用内部模块路径，避免将来重构时到处改 import。
export { Engine, PH_OPEN, PH_CLOSE, PRIO, countPlaceholders } from './engine.mjs';
export { RecognizerResult, loadAssets, getChineseRecognizers } from './recognizers.mjs';
export { normalize, toOriginal, NormalizedText } from './normalize.mjs';
export { CustomRuleSet, loadJsonRules } from './custom_rules.mjs';
export { SessionRegistry } from './db.mjs';
export { JsonlJournal } from './journal.mjs';
export {
  sessionId, fingerprint, maskValue,
  getEngine, getJournal, resetSingleton, beforeLlm, afterLlm,
} from './hooks.mjs';

// 映射与输出路径：CLI 与 GUI 共用同一套口径
export {
  PH_RE, placeholderType, outputPathFor, maskForPreview,
} from './io.mjs';
export {
  MAPPING_DIR_NAME, MAPPING_HEADER,
  mappingPathFor, writeMappingCsv, readMappingCsv, writeMappingSet, uniqueBatchName,
  collectMappingsInDir, resolveMapping, findMappingFor, restoreWithMap,
  inspectPlaceholders, findNearPlaceholders, serializeMapping, parseMapping,
  listMappingBatches, pruneMappingBatches,
} from './mapping.mjs';

// 默认导出保留 Engine，兼容 `import Engine from '@dsh-pii/core'` 的写法
export { Engine as default } from './engine.mjs';