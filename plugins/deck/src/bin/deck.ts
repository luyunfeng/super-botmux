import { runCli } from '../cli/run.js';

const line = (s: string) => (s.endsWith('\n') ? s : s + '\n');

runCli(process.argv.slice(2), {
  out: s => process.stdout.write(line(s)),
  err: s => process.stderr.write(line(s)),
}).then(code => {
  process.exitCode = code;
});
