import { spawn } from 'node:child_process';

export function curl(args, stdin) {
  return new Promise((resolve, reject) => {
    const child = spawn('curl', ['-s', '--max-time', '300', ...args]);
    let out = '', err = '';
    child.stdout.on('data', c => out += c);
    child.stderr.on('data', c => err += c);
    child.on('close', code => code === 0 ? resolve(out) : reject(new Error(`curl exit ${code}: ${err}`)));
    child.stdin.end(stdin ?? '');
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
export { sleep };
