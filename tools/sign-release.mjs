#!/usr/bin/env node
// Windows 本地发布：生成并核验签名更新清单。私钥仅存于当前用户的 DPAPI 存储。
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicFile = path.join(root, 'host/assets/update-key.hex');
const version = /^version\s*=\s*(\S+)/m.exec(fs.readFileSync(path.join(root, 'VERSION'), 'utf8'))[1];
const release = path.resolve(process.argv[3] || path.join(root, 'release'));
const setupName = `Postil-Setup_V${version}.exe`;
const portableName = `Postil-Portable_V${version}.zip`;
const manifest = path.join(release, `Postil-Update_V${version}.json`);
const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');

function dpapi(input, method) {
  const command = `Add-Type -AssemblyName System.Security; $ErrorActionPreference = 'Stop';
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd());
    $result = [Security.Cryptography.ProtectedData]::${method}($bytes, $null, 'CurrentUser');
    [Console]::Out.Write([Convert]::ToBase64String($result));`;
  return Buffer.from(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    input: input.toString('base64'), encoding: 'ascii', stdio: ['pipe', 'pipe', 'inherit'],
  }), 'base64');
}

function privateFile() {
  if (process.platform !== 'win32' || !process.env.LOCALAPPDATA) throw new Error('需要 Windows 当前用户的签名密钥');
  return path.join(process.env.LOCALAPPDATA, 'PostilRelease', 'update-key.dpapi');
}

function publicKey() {
  const raw = fs.readFileSync(publicFile, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(raw)) throw new Error('发布公钥格式错误');
  return createPublicKey({ key: Buffer.concat([spkiPrefix, Buffer.from(raw, 'hex')]), format: 'der', type: 'spki' });
}

function describe(name) {
  const bytes = fs.readFileSync(path.join(release, name));
  if (bytes.length === 0) throw new Error(`${name} 为空`);
  return { name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

function payload() {
  return Buffer.from(JSON.stringify({ schema: 1, version, setup: describe(setupName), portable: describe(portableName) }));
}

switch (process.argv[2]) {
  case 'init': {
    const file = privateFile();
    if (fs.existsSync(publicFile) || fs.existsSync(file)) throw new Error('签名密钥已存在，不能以新密钥替换');
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const protectedKey = dpapi(privateKey.export({ format: 'der', type: 'pkcs8' }), 'Protect');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, protectedKey, { flag: 'wx' });
    fs.writeFileSync(publicFile, publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex') + '\n', { flag: 'wx' });
    console.log('已生成 Postil 更新公钥和当前 Windows 用户的 DPAPI 私钥');
    break;
  }
  case 'sign': {
    const key = createPrivateKey({ key: dpapi(fs.readFileSync(privateFile()), 'Unprotect'), format: 'der', type: 'pkcs8' });
    if (!createPublicKey(key).equals(publicKey())) throw new Error('本机签名密钥与源码公钥不匹配');
    const bytes = payload();
    fs.writeFileSync(manifest, JSON.stringify({ payload: bytes.toString('base64'), signature: sign(null, bytes, key).toString('base64') }) + '\n');
    console.log(path.basename(manifest));
    break;
  }
  case 'verify': {
    const envelope = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const bytes = Buffer.from(envelope.payload, 'base64');
    if (!verify(null, bytes, publicKey(), Buffer.from(envelope.signature, 'base64')) || !bytes.equals(payload())) {
      throw new Error('更新清单签名或交付物摘要不匹配');
    }
    console.log(`Postil ${version} 更新清单和交付物校验通过`);
    break;
  }
  default:
    throw new Error('用法：node tools/sign-release.mjs init|sign|verify [交付物目录]');
}
