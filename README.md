# Alpha City Hours Tracker (v2, standalone)

A timesheet app for TrueLions' hourly contractors on Alpha City. It runs on your own Google Cloud project, through Firebase. The owner is Mary Jane.

- **Sign-in:** everyone signs in with their Google (Gmail) account. Managers get the manager view. Each contractor only sees their own hours and feedback.
- **ChatGPT writes straight in.** Contractors say "log my day" to the team GPT. It reads their Gmail, Drive and Slack, asks for screenshots of calls and WhatsApp, and sends the tasks to the tracker as drafts.
- **Slack (optional).** A daily report posted in #hours-tracker is read by AI, turned into tasks, and confirmed in a thread reply. The Slack bot also posts the weekly reminders.
- **AI scoring.** Every night at 23:30 WAT, each person's day is scored 1–5 on output volume and output per hour, compared with the team's typical rate. Good days are marked "Recommended to approve".
- **Same features as the current tracker:** day sheets with start and end times, required proof of work, weekly submit and approval, flags, pay statements, and Team & rates (managers only, rate = salary ÷ 200 h).

## How it fits together

| Part | Where | What it does |
| --- | --- | --- |
| `public/` | Firebase Hosting | The app (`index.html`), the ChatGPT sign-in page (`connect.html`), and `privacy.html` |
| `functions/` | Cloud Functions (europe-west1) | `/api/*`: ChatGPT sign-in, the reports endpoint, admin actions. It also runs the scheduled scoring, Slack import and reminders |
| Firestore | Database | Contractors, pay (managers only), entries, scores |
| Cloud Storage | Files | Proof screenshots and files |
| `firestore.rules`, `storage.rules` | Security | Who can read and write what. Tested: contractors can't read pay or other people's hours, and can't approve their own |
| `seed/data.json` | Your data | The 5 contractors, salaries, rates and settings, exported from the Claude tracker. **Contains salaries: keep private, don't commit to git.** |
| `docs/chatgpt-gpt-setup.md` | Guide | How to create the team GPT and connect it |

## Before deploying, collect these

1. **Google Cloud / Firebase project** on the **Blaze (pay-as-you-go)** plan. Cloud Functions and Storage require it. At this size, usage should stay mostly within the free allowance. Set a budget alert (for example $20 a month).
2. **OpenAI API key** from https://platform.openai.com. This is separate from ChatGPT seats and is billed per use (small at this scale). It's used for reading Slack reports and writing feedback. Without it, scoring still works with plain-text feedback, but Slack import is off.
3. **Slack bot** (optional). See "Slack bot" below.
4. **Your web address**, for example `hours.yourcompany.com`.
5. **Google sign-in emails** for Mary Jane, Bradford and the 5 contractors.

## Deploy (for the engineer)

Needs Node.js 22, the Firebase CLI and the gcloud CLI.

1. **Create the Firebase project.** In https://console.firebase.google.com, choose Add project (or add Firebase to the existing TrueLions Google Cloud project), then upgrade it to **Blaze**.
2. **Turn on the services in the console:**
   - **Authentication:** Sign-in method, Google, Enable.
   - **Firestore Database:** Create, production mode, location `europe-west1`. This can't be changed later.
   - **Storage:** Get started, production mode, same region.
3. **Install and log in:**
   ```bash
   npm install
   ```
   ```bash
   npm --prefix functions install
   ```
   ```bash
   npx firebase login
   ```
4. **Point the folder at the project.** Replace `YOUR-FIREBASE-PROJECT-ID` in `.firebaserc` with your project ID.
5. **Settings.** Copy `functions/.env.example` to `functions/.env`, then set `APP_URL`. Also set `SLACK_CHANNEL_ID` if you're using Slack.
6. **Secrets.** Each command asks you to paste a value. Use `none` for anything you aren't using yet.
   ```bash
   npx firebase functions:secrets:set OAUTH_CLIENT_SECRET
   ```
   (Generate this one with `openssl rand -hex 32` and keep it; you'll need it for the GPT.)
   ```bash
   npx firebase functions:secrets:set OPENAI_API_KEY
   ```
   ```bash
   npx firebase functions:secrets:set SLACK_BOT_TOKEN
   ```
7. **Deploy everything** (app, API, scheduled jobs, rules, indexes):
   ```bash
   npx firebase deploy
   ```
   The first deploy may ask to enable some Google APIs (Cloud Functions, Cloud Build, Cloud Scheduler, Secret Manager, Artifact Registry). Answer yes.
8. **Custom domain.** In Hosting, choose Add custom domain and follow the DNS steps. Then add the domain under Authentication, Settings, **Authorized domains**.
9. **Load the team.** Fill in every email in `seed/data.json`, then run:
   ```bash
   gcloud auth application-default login
   ```
   ```bash
   node scripts/seed.mjs --project YOUR-FIREBASE-PROJECT-ID
   ```
10. **Check it.** Open the app, sign in as Mary Jane, and look at Team & rates. Then sign in as a contractor in a private window and confirm they see only "My hours".
11. **Set up the GPT:** follow `docs/chatgpt-gpt-setup.md`. Then paste the GPT link into the app under Team & rates, **Settings**.

## Slack bot (optional)

1. Go to https://api.slack.com/apps, then **Create New App**, From scratch. Name it "Alpha City Hours" and pick your workspace.
2. Under **OAuth & Permissions, Bot Token Scopes**, add:
   - `channels:history`
   - `groups:history` (if #hours-tracker is private)
   - `chat:write`
   - `users:read`
   - `users:read.email`
   - `files:read`
3. **Install to Workspace.** A Slack admin may need to approve. Then copy the **Bot User OAuth Token** (starts with `xoxb-`). That's the `SLACK_BOT_TOKEN` secret.
4. In Slack, open #hours-tracker and type `/invite @Alpha City Hours`.
5. Put the channel ID in `functions/.env` as `SLACK_CHANNEL_ID`, then deploy again.

**What the bot does:**
- Reminds people on Friday at 16:00 and Monday at 09:00.
- Nudges the managers about pending approvals on Tuesday at 10:00.
- Posts a weekly hours summary on Monday at 08:00.
- Checks the channel every 30 minutes for daily reports, and replies in the thread with what it logged or what to fix.

Contractors' Slack emails must match the emails in Team & rates.

## Team work (GitHub, Asana, Figma, Airtable, Google Drive)

Managers can ask the plugin what a team or a person did, for example "what did Design do this week?" or "what did Shedrack ship last week?". A summary of last week, team by team, is also posted to Slack every Monday at 08:30.

**How it works:**
- Every night at 02:00 the server reads the last two days from each connected tool. It uses one admin connection per tool, so nobody on the team installs anything.
- Each action is matched to a person by work email, or by an account listed under **Tool accounts** in Team & rates. It is never matched by name alone.
- Data is stored in the Firestore collections `activity`, `workOpen` (open and overdue Asana tasks) and `workState` (the last run and any error for each tool). Only the server can write them, and only managers can read them.
- Only counts, titles and links are collected. Message text, file contents and emails are never read.

**Set up each person** in Team & rates:
- **Team:** for example `Design`. Separate several teams with commas.
- **Tools they use:** for example `Figma, Asana, Google Drive, Photoshop`. Untracked tools (Photoshop, Revit, Premiere) are listed but not measured. A tracked tool that shows no activity is flagged as a gap.
- **Tool accounts:** only where the account isn't their work email. For example `github: jdoe, figma: Jane D, airtable: jane@gmail.com`.

**Connect the tools.** Each one is off until it's set up, and you can connect them in any order.
1. **Secrets.** All four must exist before you deploy. Use `none` for any tool not connected yet:
   ```bash
   npx firebase functions:secrets:set GITHUB_KEY
   npx firebase functions:secrets:set ASANA_TOKEN
   npx firebase functions:secrets:set FIGMA_TOKEN
   npx firebase functions:secrets:set AIRTABLE_TOKEN
   ```
2. **Google Drive:** set `WORK_DRIVE=on`. It uses the same Workspace delegation and scope as Meet attendance (`admin.reports.audit.readonly`, as `MEET_ADMIN_EMAIL`), so no new access is needed. The Drive audit log needs a Workspace edition that includes it.
3. **GitHub:** an org owner creates a GitHub App under the org's settings with read-only Contents, Pull requests and Metadata, then installs it on the org.
   - Set `GITHUB_APP_ID` and `GITHUB_INSTALLATION_ID`.
   - Put the app's private key (the .pem text) in `GITHUB_KEY`.
   - Alternative: leave both IDs empty and put a read-only fine-grained token for the org in `GITHUB_KEY`.
4. **Asana:** an admin creates a service account token in the Admin console (Apps, Service accounts), which sees the whole workspace. Put it in `ASANA_TOKEN`.
   - Without a service account, an admin's personal access token works, but it only sees projects that admin can see.
   - Optionally set `ASANA_WORKSPACE_ID`.
5. **Figma:** an admin creates a personal access token with read access to files, and puts it in `FIGMA_TOKEN`.
   - Set `FIGMA_TEAM_IDS` to the number in figma.com/files/team/**<id>**.
   - Figma reports people by display name, so add `figma: <name>` under each person's Tool accounts.
6. **Airtable:** the base owner creates a personal access token with the scopes `data.records:read` and `schema.bases:read` on the bases to track, and puts it in `AIRTABLE_TOKEN`.
   - Optionally list the bases in `AIRTABLE_BASE_IDS`.
   - Airtable only says who changed a record through a **Created by** or **Last modified by** field, so add one to each table you want counted. Tables without one are named in the run's notes.
7. **Slack post:** set `WORK_SUMMARY_CHANNEL` to a channel the bot is in, such as a private channel for the managers. Then deploy.

**Check after connecting.** A manager can do these with their Firebase ID token:
- Collect a day now: `POST /api/admin/work-collect {"date":"YYYY-MM-DD"}`. It returns the events found and matched for each tool, plus any errors.
- Preview the Monday post: `POST /api/admin/work-summary` (it defaults to a dry run).
- In ChatGPT, `list_teams` shows which tools are connected, with each one's last run and error.

## Hours audit (Mary Jane)
Advisory checks on every timesheet entry; it never approves, returns or edits entries, changes rates or pays anyone.
- **Checks:** invalid dates/times, duration not matching start/end, overlaps, duplicates, missing/malformed/generic proof, the same proof used on different days, Slack proof posted on another day, vague tasks, bad output counts, days over 10 h; payroll: missing rate, rate not matching salary ÷ monthly hours, over cap.
- **Classes:** Ready for approval (no exception found; proof not opened), Requires clarification (a follow-up message is drafted), Requires manager review.
- **Where:** the manager dashboard *Audit* tab (live) and an audit pill on each entry in *Approvals*; in ChatGPT, managers get `get_approval_statuses`, `get_audit_flags`, `get_team_timesheets`, `get_payroll_summary`, `get_weekly_audit_summary` (not listed for contractors; the manager role is re-checked on every call).
- **Schedule (WAT):** any entry change re-audits its month within 15 minutes (`hoursAuditEntryChanged` + `hoursAuditQueue`); 09:00 daily review of outstanding issues (`hoursAuditDaily`); Monday 12:30 weekly summary (`hoursAuditWeekly`); 5th of the month 10:00 payroll report for the month before (`hoursAuditMonthly`). Results: `hoursAuditMonths/{month}`, `hoursAuditReports/*` (managers read, server writes).
- **Bradford's Google Sheet:** create a sheet, share it (Editor) with `531402119414-compute@developer.gserviceaccount.com`, put its ID in `AUDIT_SHEET_ID` in `functions/.env` and deploy. The weekly job appends to *Weekly audit*, the monthly job to *Monthly payroll*. The tracker stays the source of truth.
- Code: `functions/audit-core.js` (checks; copied to `public/audit-core.js` for the dashboard), `functions/audit-service.js` (manager gate, tools), `functions/test/audit.test.js`.

## Day-to-day

- **Add a manager:** in Firestore, collection `managers`, add a document whose ID is their email in lowercase. By design, this can't be done from the app.
- **Add or remove a contractor:** use Team & rates. The email field controls who can sign in. Setting someone to Inactive removes their access to ChatGPT sign-in.
- **Run scoring or the Slack import right now** (for example, after fixing data): a manager can call `POST /api/admin/score` or `POST /api/admin/slack-import` with their Firebase ID token. Ask the engineer.
- **Backups:** in Google Cloud, go to Firestore, Disaster recovery, and turn on point-in-time recovery or scheduled backups.

## How scoring works

For each contractor-day, using hours that weren't returned:
- **Volume** compares the day's outputs with the team's median outputs per day over the previous 14 days.
- **Efficiency** compares outputs per hour with the team's median outputs per hour.
- Each ratio is banded: 1.5× typical or more = 5, 1.1× = 4, 0.8× = 3, 0.5× = 2, below that = 1. The **score** is the average of the two.
- A day is marked **Review** instead of **Recommended to approve** if:
  - less than 80% of its hours have proof
  - it has more than 10 hours
  - it has no outputs across 2 or more hours
  - its score is below 3
- Scoring starts once the team has 3 logged days of history.
- Managers still make the final approval. Scores never change pay automatically.

## Tests

- `npm --prefix functions test` runs the report validation and scoring unit tests.
- The database rules and the ChatGPT sign-in and report flow were also tested against the Firebase emulators during development.

## Privacy

Contractor data and pay are personal data under Nigeria's NDPA 2023. Access is limited to the people who need it:
- Proof files are private to the team, but anyone holding a file's direct link can open it.
- Task text is sent to OpenAI only for Slack parsing and feedback.

Tell the contractors what is collected and why; `privacy.html` is a starting point.
