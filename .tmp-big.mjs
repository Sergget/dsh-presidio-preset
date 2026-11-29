import { Engine } from './packages/core/src/index.mjs';
const e=new Engine({repoDir:process.cwd(),dbPath:':memory:',customRules:'packages/core/rule_libraries/extended-fields.json'});
const sid=e.registry.createSession();
// 造 5MB 文本：重复含 PII 的行
const line='姓名 张伟，身份证 110101199001011234，电话 13800138000，备注这是一段较长的说明文字用于撑大文件体积。\n';
const big=line.repeat(Math.ceil(5*1024*1024/line.length));
console.log('文本大小:', (big.length/1048576).toFixed(1), 'MB');
const t=Date.now();
const r=e.redact(big,sid,'big');
const ms=Date.now()-t;
console.log('脱敏:', r.n_replaced, '处, 耗时', ms, 'ms,', (big.length/1048576/(ms/1000)).toFixed(1), 'MB/s');
const t2=Date.now();
const rs=e.restore(r.text,sid,'big');
console.log('还原:', Object.keys(rs.restored||{}).length, '处, 耗时', Date.now()-t2, 'ms');
console.log('还原无损:', rs.text===big);
