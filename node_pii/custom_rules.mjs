// 兼容薄壳：实现已迁至 packages/core/src/custom_rules.mjs。
// 保留此文件是为了让既有 import 路径（./node_pii/xxx.mjs）继续可用；
// 新代码请改用 '@dsh-pii/core'。
export * from '../packages/core/src/custom_rules.mjs';
export { default } from '../packages/core/src/custom_rules.mjs';
