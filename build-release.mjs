import { mkdir, writeFile } from 'node:fs/promises';
import { createBundle, sha256 } from './updater.mjs';

const bundle = await createBundle();
// Inspect decoded sources before writing the base64 bundle. Never print matches.
const privatePatterns = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  /\b(?:github_pat_|gh[pousr]_|sk-)[a-zA-Z0-9_-]{16,}/,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/,
  /\b[\w.+-]+@(?![\w.-]+\.test\b)[\w.-]+\.[a-z]{2,}\b/i,
  /https?:\/\/[^\s/]+:[^\s/]+@/i,
  /(?:^|[\s'"`=])\/(?:root|home|Users)\//m,
  /\b(?:auth_token|access_token|refresh_token|api_key)\s*[:=]\s*["']?[\w.-]{12,}/i,
];
for (const file of bundle.files) {
  const source = Buffer.from(file.content, 'base64').toString('utf8');
  if (privatePatterns.some(pattern => pattern.test(source))) throw new Error(`Review potential private data in ${file.path}`);
}
const name = `9router-addon-v${bundle.version}.json`;
const body = JSON.stringify(bundle);
await mkdir(new URL('./dist/', import.meta.url), { recursive: true });
await writeFile(new URL(`./dist/${name}`, import.meta.url), body);
await writeFile(new URL(`./dist/${name}.sha256`, import.meta.url), `${sha256(body)}  ${name}\n`);
console.log(`Built dist/${name} and SHA-256 checksum. Nothing uploaded.`);
