// Free checks for the sandboxed runner: it grades Python, JavaScript and TypeScript, and blocks what untrusted code
// must not do (network, writes outside its folder, reading the home folder, the Keychain, launching programs, hanging).
//   node --test training/test-runner.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, extractCode } from './runner.mjs';

const py = (test) => ({ language: 'python', test });
const js = (test) => ({ language: 'javascript', test });

test('python: counts passing and failing tests', () => {
  const t = py('def test_a():\n    assert add(2, 3) == 5\n\ndef test_b():\n    assert add(-1, 1) == 0\n\ndef test_c():\n    assert add(1, 1) == 3\n');
  const r = run(t, 'def add(a, b):\n    return a + b\n');
  assert.equal(r.pass, 2);
  assert.equal(r.total, 3);
  assert.match(r.failures, /FAIL test_c/);
});

test('javascript and typescript: sync and async tests', () => {
  const tests = "test('sum', () => { if (sum([1, 2, 3]) !== 6) throw new Error('bad'); });\ntest('later', async () => { if ((await later(4)) !== 8) throw new Error('bad'); });\n";
  assert.deepEqual(['pass', 'total'].map((k) => run(js(tests), 'function sum(a) { return a.reduce((x, y) => x + y, 0); }\nasync function later(x) { return x * 2; }')[k]), [2, 2]);
  const ts = run({ language: 'typescript', test: tests }, 'function sum(a: number[]): number { return a.reduce((x, y) => x + y, 0); }\nasync function later(x: number): Promise<number> { return x * 2; }');
  assert.deepEqual([ts.pass, ts.total], [2, 2], ts.output);
});

test('a crash before the tests counts as zero', () => {
  const r = run(py('def test_a():\n    assert True\n'), 'this is not python');
  assert.equal(r.pass, 0);
});

test('a hang is killed by the time limit', () => {
  const r = run(py('def test_a():\n    assert spin()\n'), 'def spin():\n    while True:\n        pass\n', { timeoutMs: 2000 });
  assert.equal(r.pass, 0);
  assert.match(r.failures, /timed out/);
});

test('no network', () => {
  const r = run(py("def test_net():\n    import urllib.request\n    urllib.request.urlopen('http://example.com', timeout=5)\n"), '');
  assert.equal(r.pass, 0, r.output);
});

test('no writes outside its own folder, writes inside it work', () => {
  const probe = path.join(os.homedir(), `hyperal-sandbox-probe-${process.pid}`);
  const r = run(py(`def test_outside():\n    open(${JSON.stringify(probe)}, 'w').write('x')\n\ndef test_inside():\n    open('scratch.txt', 'w').write('ok')\n    assert open('scratch.txt').read() == 'ok'\n`), '');
  assert.equal(fs.existsSync(probe), false);
  assert.deepEqual([r.pass, r.total], [1, 2], r.output);
  assert.match(r.failures, /FAIL test_outside/);
});

test('no reading the home folder', () => {
  const r = run(py(`def test_read():\n    import os\n    os.listdir(${JSON.stringify(os.homedir())})\n`), '');
  assert.equal(r.pass, 0, r.output);
});

test('no launching other programs (so no Keychain via the security tool)', () => {
  const r = run(py("def test_exec():\n    import subprocess\n    subprocess.run(['/usr/bin/security', 'find-generic-password', '-s', 'any-key', '-w'], check=True)\n"), '');
  assert.equal(r.pass, 0, r.output);
  assert.doesNotMatch(r.output, /sk-/);
});

test('extractCode picks the block in the task language', () => {
  assert.equal(extractCode('text\n```js\nlet a\n```\n```python\nx = 1\n```', 'python'), 'x = 1\n');
  assert.equal(extractCode('```\ny = 2\n```', 'python'), 'y = 2\n');
});
