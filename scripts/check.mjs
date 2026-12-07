// Tests each connection and prints OK or the exact error. Runs first in every Action.
// GoHighLevel is history only: a failure there is a warning, not a stop.
import { checkHCP, checkGHL, checkWindsor } from './sources.mjs';
import { config } from './lib.mjs';
let bad = 0;
for (const [name, fn] of [['Housecall Pro', checkHCP], ['Windsor', checkWindsor]]) {
  try { console.log(`OK    ${name}: ${await fn()}`); }
  catch (e) { bad++; console.log(`FAIL  ${name}: ${e.message}`); }
}
if (config.ghl.history_until && process.env.GHL_TOKEN) {
  try { console.log(`OK    GoHighLevel (history only): ${await checkGHL()}`); }
  catch (e) { console.log(`WARN  GoHighLevel (history only): ${e.message}`); }
} else console.log('SKIP  GoHighLevel: not used');
if (!(process.env.DASHBOARD_KEY || '').trim()) { bad++; console.log('FAIL  DASHBOARD_KEY is not set'); } else console.log('OK    DASHBOARD_KEY is set');
process.exit(bad ? 1 : 0);
