// 映射库加密：把「占位符 → 原文」这把钥匙锁起来。
//
// 为什么需要：映射 CSV 里是明文原文，等同于把「张伟 → ⟦PII:PERSON:0001⟧」
// 的对照表交给对方。用户很难时刻记住「别把 .pii-mappings 发出去」，
// 而一次误发就等于整批脱敏白做。
//
// 容器格式（纯文本，便于邮件/IM 传输与人工排查）：
//
//     PII-MAPPING-ENCRYPTED v1
//     {"kdf":"scrypt","N":16384,"r":8,"p":1,"salt":"…","iv":"…","tag":"…"}
//     <base64 密文，按 76 列折行>
//
// 只用 Node 内置 crypto，不引入 npm 依赖——这是项目「零依赖」承诺的一部分。
// 口令**绝不落盘**：由调用方从环境变量、口令文件或交互输入取得。

import crypto from 'node:crypto';

/** 加密文件首行标识，读侧据此判定是否需要口令 */
export const ENC_MAGIC = 'PII-MAPPING-ENCRYPTED v1';

/** scrypt 参数。N 越大越慢越安全；16384 在现代机器上约 50ms，交互无感 */
const KDF = Object.freeze({ name: 'scrypt', N: 16384, r: 8, p: 1, keyLen: 32 });
const SALT_LEN = 16;
const IV_LEN = 12;     // AES-GCM 推荐 96 位
const TAG_LEN = 16;

/**
 * 判断一段文本是不是加密容器。
 * @param {string} text
 * @returns {boolean}
 */
export function isEncryptedText(text) {
  return String(text).startsWith(ENC_MAGIC);
}

/**
 * 由口令派生密钥。
 * @param {string} passphrase
 * @param {Buffer} salt
 * @returns {Buffer}
 */
function deriveKey(passphrase, salt) {
  return crypto.scryptSync(
    Buffer.from(String(passphrase), 'utf8'), salt, KDF.keyLen,
    { N: KDF.N, r: KDF.r, p: KDF.p },
  );
}

/**
 * 加密一段明文（通常是映射 CSV 文本）。
 * @param {string} plain
 * @param {string} passphrase
 * @returns {string} 可直接写盘的容器文本
 */
export function encryptText(plain, passphrase) {
  if (!passphrase) throw new Error('加密需要口令');
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv);
  const body = Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()]);
  const meta = JSON.stringify({
    kdf: KDF.name, N: KDF.N, r: KDF.r, p: KDF.p,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  });
  // 密文按 76 列折行：纯文本容器在终端/邮件里可读、可安全复制
  const b64 = body.toString('base64').replace(/(.{76})/g, '$1\n');
  return `${ENC_MAGIC}\n${meta}\n${b64}\n`;
}

/**
 * 解密容器文本。
 *
 * 口令错误或文件被改动时 GCM 校验会失败——宁可报错也不能返回半截内容，
 * 否则会拿错误的映射去还原，静默填错原文。
 *
 * @param {string} text
 * @param {string} passphrase
 * @returns {string} 明文
 */
export function decryptText(text, passphrase) {
  if (!passphrase) throw new Error('映射库已加密，需要口令（--passphrase-file 或环境变量 PII_MAPPING_PASSPHRASE）');
  const lines = String(text).split(/\r?\n/);
  if (lines[0] !== ENC_MAGIC) throw new Error('不是加密的映射库文件');
  let meta;
  try {
    meta = JSON.parse(lines[1]);
  } catch {
    throw new Error('加密映射库的文件头已损坏');
  }
  // JSON 合法但不合形状的情况：null / 数组 / 数字 / 字符串（如文件被截断成
  // `PII-MAPPING-ENCRYPTED v1\nnull`）。这些都要当成"文件头已损坏"报，
  // 不能让 TypeError 冒到调用方——那会显示成 "Cannot read properties of null"，
  // 用户完全无法据此判断发生了什么。
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new Error('加密映射库的文件头已损坏');
  }
  const salt = Buffer.from(meta.salt || '', 'base64');
  const iv = Buffer.from(meta.iv || '', 'base64');
  const tag = Buffer.from(meta.tag || '', 'base64');
  if (salt.length !== SALT_LEN || iv.length !== IV_LEN || tag.length !== TAG_LEN) {
    throw new Error('加密映射库的文件头已损坏');
  }
  const body = Buffer.from(lines.slice(2).join(''), 'base64');
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      deriveKey(passphrase, salt),
      iv,
    );
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('映射库解密失败：口令错误，或文件已被改动');
  }
}
