// 兼容薄壳：实现已迁至 packages/core/src/server.mjs。
// server.mjs 是 stdio 入口脚本，import 即触发其副作用（建立 readline 协议循环），
// 因此这里只需转发即可，无需复制实现。
import '../packages/core/src/server.mjs';
