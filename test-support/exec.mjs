import { execFile } from 'node:child_process'

// Return ordinary non-zero exits for assertions. Launch, signal and timeout errors fail the test.
export function runProcess(file, args, { cwd, env, input = '', timeout = 8000, maxBuffer = 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, {
      cwd, env, maxBuffer, timeout, killSignal: 'SIGKILL', shell: false, windowsHide: true, encoding: 'utf8',
    }, (err, stdout, stderr) => {
      if (err && (err.killed || !Number.isInteger(err.code))) return reject(err)
      resolve({ status: err?.code ?? 0, stdout, stderr })
    })
    // Invalid CLI options can legitimately exit before consuming stdin.
    child.stdin?.on('error', err => { if (err.code !== 'EPIPE') reject(err) })
    child.stdin?.end(input, 'utf8')
  })
}
