import { spawn } from 'node:child_process';
import process from 'node:process';

let shuttingDown = false;
let children = [];

children = [
  ['web', 'app/index.js'],
  ['bot', 'bot/index.js'],
].map(([name, entry]) => {
  const child = spawn(process.execPath, [entry], {
    cwd: process.cwd(),
    env: process.env,
    stdio: 'inherit',
  });
  child.on('exit', (code, signal) => {
    if (!shuttingDown) {
      console.error(`[start] ${name} exited (${signal ?? code})`);
      shutdown(code ?? 1);
    }
  });
  return child;
});

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed) child.kill();
  }
  process.exitCode = code;
}

process.once('SIGINT', () => shutdown(0));
process.once('SIGTERM', () => shutdown(0));
