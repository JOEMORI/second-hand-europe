// 產生 version.json：插件靠它知道有沒有新版、要換哪些檔案。
// 用法：先提交新版的程式，再執行
//   node scripts/release.mjs "中文一句話" "One line in English"
// 然後把 version.json 另外提交一次。檔案固定從程式那次提交下載，不會讀到更新到一半的內容。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { parseInfo } from '../update.js';

const [zh, en] = process.argv.slice(2);
if (!zh || !en) throw new Error('需要中文和英文各一句話');
const git = (...a) => execFileSync('git', a, { maxBuffer: 1 << 28 });
if (git('status', '--porcelain', '--untracked-files=no').toString().trim()) throw new Error('還有沒提交的修改');
const commit = git('rev-parse', 'HEAD').toString().trim();
const skip = p => p.startsWith('.') || p.startsWith('scripts/') || p === 'version.json';
const files = Object.fromEntries(git('ls-tree', '-r', '--name-only', 'HEAD').toString().trim().split('\n').filter(p => !skip(p))
  .map(p => [p, createHash('sha256').update(git('show', 'HEAD:' + p)).digest('hex')]));
const { version } = JSON.parse(git('show', 'HEAD:manifest.json').toString());
const info = { version, date: new Date().toISOString().slice(0, 10), zh, en, commit, files };
if (!parseInfo(info)) throw new Error('產生的 version.json 格式不對');
writeFileSync('version.json', JSON.stringify(info, null, 1) + '\n');
console.log(version, commit.slice(0, 7), Object.keys(files).length + ' files');
