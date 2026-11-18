// Send the "log your day" Slack reminder now, instead of waiting for 17:00 / 18:00.
//   node scripts/nudge.mjs --to test-emmanuel          send the 17:00 message to one person (roster id)
//   node scripts/nudge.mjs --to test-emmanuel --final  send the 18:00 message instead
//   node scripts/nudge.mjs --dry                       list who would get it right now, send nothing
//   node scripts/nudge.mjs --all                       run the real reminder for everyone who hasn't logged
//   node scripts/nudge.mjs --weekly friday             preview a #hours_tracking post (friday, monday, summary); nothing posted
//   node scripts/nudge.mjs --weekly friday --post      post it now
// Needs gcloud signed in to the alphacity-hours-tracking project.
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
const args = process.argv.slice(2), flag = f => args.includes(f), val = f => args[args.indexOf(f) + 1];
const only = flag('--to') ? val('--to') : null;
if (!only && !flag('--dry') && !flag('--all') && !flag('--weekly')) { console.log('Use --to <roster id>, --dry, --all or --weekly <friday|monday|summary>'); process.exit(1); }
process.env.GCLOUD_PROJECT = 'alphacity-hours-tracking';
process.env.SLACK_BOT_TOKEN = execSync('gcloud secrets versions access latest --secret=SLACK_BOT_TOKEN --project=alphacity-hours-tracking', { encoding: 'utf8' }).trim();
process.env.APP_URL = (readFileSync(new URL('../functions/.env', import.meta.url), 'utf8').match(/^APP_URL=(.*)$/m) || [])[1] || '';
const { _internal } = await import('../functions/index.js');
const out = flag('--weekly') ? await _internal.runReminder(val('--weekly'), { dryRun: !flag('--post') }) : await _internal.runDailyNudge(flag('--final') ? 'final' : 'first', { only, dryRun: flag('--dry') });
console.log(JSON.stringify(out, null, 2));
process.exit(0);
