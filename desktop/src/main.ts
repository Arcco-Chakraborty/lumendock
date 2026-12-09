import { performance } from 'node:perf_hooks';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDirectory } from './private-files.js';
import { TokenStore, defaultConfigDirectory, listNotificationApps, phoneClockSyncEnabled, setPhoneClockSync } from './config.js';
import { PairingSession } from './pairing.js';
import { HubStore } from './store.js';
import { buildHub } from './server.js';
import { HubCollectors } from './collectors/index.js';
import { NotificationCollector } from './collectors/notifications.js';
import { HostCollector } from './collectors/host.js';
import { VitalsReader } from './collectors/vitals.js';
import { AllowlistSync } from './notification-sync.js';
import { runNotificationsCommand } from './notifications-cli.js';
import { resolveCodexPath } from './codex-path.js';
import { ClaudeUsagePoller } from './collectors/claude-usage.js';
import { runClaudeUsageCommand } from './claude-usage-cli.js';
import { CalendarService } from './calendar/service.js';
import { runCalendarCommand } from './calendar/cli.js';
import type { HostState } from '@phone-monitor/protocol';
import { readWindowsHostState, sharedHostHelper } from './win/host-helper.js';
import { WindowsVitalsReader } from './win/vitals.js';
import { WindowsNotificationCollector } from './win/notifications.js';

const windows = process.platform === 'win32';

const args = process.argv.slice(2);
if (args[0] === 'notifications') {
  // Laptop-side setup: edit this app's private allowlist only; a running hub applies it within seconds.
  process.exitCode = await runNotificationsCommand(args,defaultConfigDirectory());
} else if (args[0] === 'claude-usage') {
  process.exitCode = await runClaudeUsageCommand(args,defaultConfigDirectory());
} else if (args[0] === 'calendar') {
  process.exitCode = await runCalendarCommand(args,defaultConfigDirectory());
} else if (args[0] === 'phone-clock') {
  const requested = args[1];
  if (args.length !== 2 || (requested !== 'on' && requested !== 'off' && requested !== 'status')) {
    console.error('Usage: phone-clock on | off | status');
    process.exitCode = 2;
  } else {
    try {
      if (requested !== 'status') await setPhoneClockSync(defaultConfigDirectory(), requested === 'on');
      console.log(`USB phone clock sync is ${phoneClockSyncEnabled() ? 'on' : 'off'}.`);
    } catch {
      console.error('Could not save the phone clock preference.');
      process.exitCode = 1;
    }
  }
} else if (args.some(arg=>arg !== '--pair') || args.length > 1) {
  console.error('Usage: phone-monitor [--pair] | phone-monitor notifications allow|remove|list [APP_LABEL] | phone-monitor claude-usage on|off|status | phone-monitor calendar connect --client FILE|disconnect|status|help'); process.exitCode = 1;
} else {
  const tokenStore = new TokenStore();
  const pairing = new PairingSession(tokenStore);
  const clock = {nowMs:()=>Date.now(),monotonicMs:()=>performance.now()};
  let allowlist: string[] = [];
  try { allowlist = listNotificationApps(tokenStore.directory); } catch { allowlist = []; }
  const store = new HubStore({notificationAllowlist:allowlist});
  // Vitals are read only while the phone is polling, so an idle hub stays quiet.
  // Windows reads the same state through its resident PowerShell helper instead of Linux tools.
  // Asking it costs more than Linux's tools, so while no phone is watching it is asked every 15 s, not every 2 s.
  let windowsState: {state:HostState; at:number} | null = null;
  const readThrottled = async (): Promise<HostState> => {
    const now = clock.monotonicMs();
    // A copy: the collector attaches vitals to the object it gets.
    if (windowsState && !store.isPhoneActive(now) && now - windowsState.at < 15_000) return {...windowsState.state};
    windowsState = {state:await readWindowsHostState(),at:now};
    return {...windowsState.state};
  };
  const host = new HostCollector({store,vitals:{reader:windows?new WindowsVitalsReader():new VitalsReader(),active:()=>store.isPhoneActive(clock.monotonicMs())},
    ...(windows?{readState:readThrottled}:{})});
  const calendar = new CalendarService({directory:tokenStore.directory,nowMs:clock.nowMs,phoneActive:()=>store.isPhoneActive(clock.monotonicMs())});
  // Refresh media/mic/DND right after a Deck key so its lit state follows quickly.
  const app = buildHub({store,pairing,tokenStore,clock,afterAction:()=>void host.poll(),calendar});
  // Opt-in Claude usage polling also runs only while the phone is watching.
  const collectors = new HubCollectors({store,configDir:tokenStore.directory,nowMs:clock.nowMs,codex:{codexPath:resolveCodexPath({configDir:tokenStore.directory})},
    claudeUsage:{poller:new ClaudeUsagePoller(),active:()=>store.isPhoneActive(clock.monotonicMs())}});
  const notifications = windows ? new WindowsNotificationCollector({store,clock}) : new NotificationCollector({store,clock});
  const allowlistSync = new AllowlistSync({configDir:tokenStore.directory,apply:async labels=>{store.setNotificationAllowlist(labels);await notifications.start(labels);}});
  const stop = () => { pairing.close(); allowlistSync.stop(); host.stop(); calendar.stop(); if (windows) sharedHostHelper().stop(); void Promise.all([notifications.stop(),collectors.stop(),app.close()]); };
  process.once('SIGINT',stop); process.once('SIGTERM',stop);
  try {
    tokenStore.read();
    try {
      await app.listen({host:'127.0.0.1',port:8765});
    } catch (error) {
      if (!windows || (error as NodeJS.ErrnoException).code !== 'EACCES') throw error;
      // Hyper-V/HNS may reserve the default port. USB reverse keeps the phone endpoint stable.
      await app.listen({host:'127.0.0.1',port:0});
    }
    const address = app.server.address();
    if (!address || typeof address === 'string') throw Error('HUB_ADDRESS_UNAVAILABLE');
    if (windows) {
      ensurePrivateDirectory(tokenStore.directory);
      writeFileSync(join(tokenStore.directory,'hub-port'),String(address.port));
    }
    await collectors.start();
    host.start();
    await allowlistSync.start();
    if (args.includes('--pair')) console.log(`Pairing code: ${pairing.open(clock.nowMs())} (expires in 120 seconds)`);
    console.log(`LumenDock hub listening on 127.0.0.1:${address.port}`);
  } catch {
    console.error('Hub startup failed. Check private configuration and port 8765 availability.');
    allowlistSync.stop(); host.stop(); calendar.stop(); if (windows) sharedHostHelper().stop();
    await Promise.all([notifications.stop(),collectors.stop()]);
    await app.close(); process.exitCode = 1;
  }
}
