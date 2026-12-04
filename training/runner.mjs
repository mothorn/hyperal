// Runs model-written code against a task's hidden tests, sandboxed. Model code is untrusted: it runs under macOS
// sandbox-exec with no network, no writes outside its own temp folder, no reads of the home folder, no Keychain, no
// launching other programs, and a time limit. Only the pass count and short failure lines come back.
// Test conventions (the task writer is told these):
//   python      hidden tests are `def test_<name>():` functions using assert; each passes if it returns without raising.
//   javascript  hidden tests call test(name, fn); each passes if fn (sync or async) finishes without throwing.
//   typescript  the same as javascript, run by Node with its type stripping.
// The solution is placed first and the tests after it in one file, so tests reach the solution's top-level names.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const which = (cmd) => fs.realpathSync(execFileSync('/usr/bin/which', [cmd], { encoding: 'utf8' }).trim());
const JS_BEFORE = `const __tests = []; globalThis.test = (name, fn) => __tests.push([name, fn]);\n`;
const JS_AFTER = `\nlet __pass = 0;
for (const [name, fn] of __tests) {
  try { await fn(); __pass++; } catch (e) { console.log('FAIL ' + name + ': ' + String(e && e.message || e).slice(0, 200)); }
}
console.log('RESULT ' + __pass + ' ' + __tests.length);\n`;
const PY_AFTER = `\nimport traceback as __tb
__tests = [(n, f) for n, f in list(globals().items()) if n.startswith('test_') and callable(f)]
__pass = 0
for __n, __f in __tests:
    try:
        __f()
        __pass += 1
    except BaseException as __e:
        print('FAIL ' + __n + ': ' + (type(__e).__name__ + ' ' + str(__e))[:200])
print('RESULT %d %d' % (__pass, len(__tests)))\n`;

export const LANGUAGES = {
  python: { ext: 'py', fences: ['python', 'py', 'python3'], bin: 'python3', args: ['-I', '-B'], before: '', after: PY_AFTER },
  javascript: { ext: 'mjs', fences: ['javascript', 'js', 'mjs'], bin: 'node', args: [], before: JS_BEFORE, after: JS_AFTER },
  typescript: { ext: 'mts', fences: ['typescript', 'ts', 'mts'], bin: 'node', args: [], before: JS_BEFORE, after: JS_AFTER },
};

// The interpreter itself may run; nothing else may be launched.
function profile(dir, bin) {
  const home = os.homedir();
  return `(version 1)
(allow default)
(deny network*)
(deny process-exec*)
(allow process-exec (literal "${bin}"))
(deny file-write*)
(allow file-write* (subpath "${dir}") (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/tty") (regex #"^/dev/fd/"))
(deny file-read* (subpath "${home}"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd") (global-name "com.apple.security.agent"))`;
}

// The code from a reply: the first fenced block in the task's language, else the first fenced block, else the whole reply.
export function extractCode(reply, language) {
  const blocks = [...reply.matchAll(/```([\w+-]*)[^\n]*\n([\s\S]*?)```/g)].map((m) => ({ lang: m[1].toLowerCase(), code: m[2] }));
  const fences = LANGUAGES[language]?.fences ?? [];
  return (blocks.find((b) => fences.includes(b.lang)) ?? blocks[0])?.code ?? reply;
}

export function run(task, code, { timeoutMs = 10000 } = {}) {
  const lang = LANGUAGES[task.language];
  if (!lang) return { pass: 0, total: 0, failures: `unknown language ${task.language}`, output: '' };
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hyperal-run-')));
  try {
    const file = path.join(dir, `main.${lang.ext}`);
    fs.writeFileSync(file, `${lang.before}${code}\n${task.test}\n${lang.after}`);
    const bin = which(lang.bin);
    const r = spawnSync('/usr/bin/sandbox-exec', ['-p', profile(dir, bin), bin, ...lang.args, file], {
      cwd: dir, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
      env: { PATH: '/usr/bin:/bin', HOME: dir, TMPDIR: dir, PYTHONDONTWRITEBYTECODE: '1', NODE_OPTIONS: '' },
    });
    const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    const m = [...output.matchAll(/^RESULT (\d+) (\d+)$/gm)].at(-1);
    const failures = output.split('\n').filter((l) => l.startsWith('FAIL ')).join('\n').slice(0, 2000);
    if (r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGKILL') return { pass: 0, total: m ? Number(m[2]) : 0, failures: `timed out after ${timeoutMs / 1000}s`, output: output.slice(-1500) };
    return m ? { pass: Number(m[1]), total: Number(m[2]), failures, output: output.slice(-1500) } : { pass: 0, total: 0, failures: failures || 'the program crashed before the tests ran', output: output.slice(-1500) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
