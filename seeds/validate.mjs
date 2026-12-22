import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
import {loadTarget, runTargetTests, assertTargetBranch} from '../dist/nightshift/target.js';
import {summarizeTests} from '../dist/nightshift/report.js';
import {writeJsonAtomic} from '../dist/nightshift/state.js';

const target = loadTarget(process.cwd());
assert.equal(target.branch, 'nightshift-target');
const git = (...args) => execFileSync('git', args, {cwd:target.root, encoding:'utf8'}).trimEnd();
const base = git('rev-parse','HEAD');
assert.ok(base.startsWith('1feef4d'));
const clean = () => {
  assertTargetBranch(target);
  assert.equal(git('status','--porcelain'), '');
  assert.equal(git('rev-parse','HEAD'), base);
};
// Only reuse evidence for the exact same checkout and patch bytes.
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const checkpoint = process.argv.includes('--resume')
  ? JSON.parse(readFileSync('.nightshift/gated.json', 'utf8')) : {base, seeds: []};
assert.equal(checkpoint.base, base);
const candidates = ['8546080','99644d0','8cf26e0','015ef95','0f2e281','0f2de47','91ea8a9','fa9f6a7','b4bdecc','0e2501b'];
const seeds = checkpoint.seeds.filter(seed => candidates.includes(seed.sha.slice(0,7)) && seed.patchHash === hash(seed.patch));
const seen = new Set(seeds.flatMap(seed => seed.failing));
for (const id of candidates) {
  if (seeds.some(seed => seed.sha.startsWith(id))) continue;
  clean();
  const patch = `seeds/ky/${id}.patch`;
  const file = resolve(patch);
  const patchHash = hash(file);
  const paths = git('apply','--numstat',file).split('\n').map(line=>line.split('\t')[2]);
  assert.equal(paths.length,1);
  const [path] = paths;
  assert.match(path,/^source\/(core|utils)\/\w+\.ts$/);
  git('apply','--check',file);
  git('apply',file);
  let red;
  try {
    red = runTargetTests(target);
  } finally {
    git('apply','-R',file);
  }
  clean();
  const {fail,failing} = summarizeTests(red.output);
  console.log(id, red.exitCode, fail, failing, red.output.slice(-180));
  const green = runTargetTests(target);
  const {pass} = summarizeTests(green.output);
  console.log('restored',pass,green.passed ? green.output.slice(-100) : summarizeTests(green.output).failing);
  assert.ok(green.passed && pass === 1562);
  if (red.exitCode !== 1 || /unhandled rejection/i.test(red.output) || !fail || failing.length !== fail || failing.some(name=>seen.has(name))) continue;
  failing.forEach(name=>seen.add(name));
  const fixed = execFileSync('git',['show',`HEAD:${path}`],{cwd:target.root});
  assert.equal(hash(file), patchHash);
  seeds.push({patchHash,sha:git('rev-parse',id),message:git('show','-s','--format=%s',id),patch,path,failing,pass,
    fixedHash:createHash('sha256').update(fixed).digest('hex'),originalDiff:git('show','--format=',id,'--',path)});
  writeJsonAtomic('.nightshift/gated.json',{base,seeds});
}
clean();
assert.equal(seeds.length,10);
assert.deepEqual(seeds.map(seed => seed.sha.slice(0,7)).sort(), [...candidates].sort());
seeds.sort((a,b) => candidates.indexOf(a.sha.slice(0,7)) - candidates.indexOf(b.sha.slice(0,7)));
for (const seed of seeds) {
  assert.equal(hash(seed.patch), seed.patchHash);
}
writeJsonAtomic('runs/overnight-manifest.json',{base,seeds});
