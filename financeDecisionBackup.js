'use strict';
const { digest, fail } = require('./gedPrivatePolicy');

const time = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Zurich', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

// A boot check also catches a missed run after a deployment or outage.
// Use local calendar slots rather than adding 24 hours across DST changes.
function dailySlot(date) {
  const p = Object.fromEntries(time.formatToParts(date).map(part => [part.type, part.value]));
  return p.hour + p.minute >= '0345' ? [p.year, p.month, p.day].join('-') : null;
}

async function backupDecisions(source, scope, store, afterVerified) {
  const bytes = await source.snapshot(scope);
  const sha256 = digest(bytes);
  const key = 'backups/cb2/decisions-v1/' + sha256 + '.bin';
  // putIfAbsent verifies the pinned generation and the downloaded bytes,
  // including when another worker already created this snapshot.
  const saved = await store.putIfAbsent({ key, bytes });
  if (saved.key !== key || saved.sha256 !== sha256 || saved.size !== bytes.length)
    fail('STORAGE_INTEGRITY_FAILED');
  if (afterVerified) await afterVerified(saved);
  return saved.created ? 'created' : 'verified';
}

function scheduleDecisionBackup(run, log, { now = () => new Date(), every = setInterval } = {}) {
  let boot = true, completed, busy = false, retryAfter = 0;
  async function tick() {
    const at = now(), slot = dailySlot(at);
    if (busy || at.getTime() < retryAfter || (!boot && (!slot || slot === completed))) return;
    busy = true;
    try {
      const result = await run({started:at.getTime(),trigger:boot ? 'boot' : 'daily'});
      if (result !== 'created' && result !== 'verified') throw Error('BACKUP_INCOMPLETE');
      log({ result, trigger: boot ? 'boot' : 'daily', schedule: '03:45 Europe/Zurich' });
      completed = slot;
      boot = false;
    } catch {
      // No provider errors, file names, owner details or row contents in logs.
      retryAfter = now().getTime() + 15 * 60_000;
      log({ result:'unavailable', retryMinutes:15 });
    } finally {
      busy = false;
    }
  }
  const timer = every(tick, 60_000);
  timer.unref();
  void tick();
  return timer;
}

module.exports = { backupDecisions, scheduleDecisionBackup };
