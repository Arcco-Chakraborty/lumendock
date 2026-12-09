import { loadDist, io } from './lib/dist.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { AdbConnection, defaultAdbPath } = await loadDist('adb');
const { runConnectCommand } = await loadDist('setup-cli');
const { defaultConfigDirectory, phoneClockSyncEnabled } = await loadDist('config');
const hostPort = () => {
  if (process.platform !== 'win32') return 8765;
  try {
    const port = Number(readFileSync(join(defaultConfigDirectory(), 'hub-port'), 'utf8').trim());
    if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
  } catch { /* Older hubs use the default port. */ }
  return 8765;
};
const abort = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => abort.abort());
process.exitCode = await runConnectCommand(process.argv.slice(2), {
  io, signal: abort.signal, createAdb: adbPath => new AdbConnection({
    adbPath: adbPath ?? defaultAdbPath(),
    ...(process.platform === 'win32' ? { hostPort } : {}),
    phoneClock: {
      enabled: phoneClockSyncEnabled,
      report: result => result === 'updated'
        ? io.out('Android system time synchronized over USB.')
        : io.err('Android system time could not be synchronized. USB connection is still available.'),
    },
  }),
});
