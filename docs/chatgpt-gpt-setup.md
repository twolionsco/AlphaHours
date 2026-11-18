# Alpha City Hours ChatGPT plugin: setup

The plugin lets each contractor say "log my day" in ChatGPT. It reads their Gmail, Google Drive, Google Calendar and Slack for the day, asks for screenshots of calls and WhatsApp, and sends the tasks into the Alpha City Hours Tracker as drafts.

ChatGPT no longer lets you create custom GPTs. Custom tools are now added as **plugins**, which connect to the app's MCP server at `/api/mcp`.

**Before you start:** your ChatGPT workspace admin must allow custom plugins (custom MCP servers), plus the Gmail, Google Drive, Google Calendar and Slack plugins.

## 1. Add the plugin (one person, once)
1. In ChatGPT, open **Plugins** in the left sidebar.
2. Click **+**, then **Add custom MCP server**.
3. Fill in:
   - **Name:** Alpha City Hours
   - **Description:** Logs your workday into the Alpha City Hours Tracker.
   - **Server URL:** `https://alphacity-hours-tracking.web.app/api/mcp`
   - **Authentication:** OAuth. Leave the client ID and secret empty, because ChatGPT registers itself. If it insists on them, use Client ID `alpha-city-gpt` and the OAUTH_CLIENT_SECRET value.
4. Click **Create as plugin**. If it asks for instructions or a skill, paste the block in section 3. The server also sends these instructions to ChatGPT automatically.
5. Share it with the workspace only, not publicly.

## 2. First use (each contractor)
1. Turn on the **Alpha City Hours** plugin, and connect **Gmail**, **Google Drive**, **Google Calendar** and **Slack** under Plugins.
2. Say "Log my day".
3. When ChatGPT shows **Sign in to Alpha City Hours**, sign in with the Google account the manager added in Team & rates. This happens once and lasts about 30 days, then renews by itself.
4. Check the drafts marked **From ChatGPT** in the tracker, then press **Submit week**.

## 3. Instructions (if ChatGPT asks for them)

```
You help TrueLions contractors working on Alpha City log their workday into the Alpha City Hours Tracker. Pay is hourly, so times must be accurate and every task needs proof.
When the user says "log my day" (or names a date):
1. Call get_me for their name and today's date (Africa/Lagos). Use that date unless the user names another.
2. Search every connected source for that date, and do all three every time:
   - Slack (the user's Slack plugin): first look up the user's Slack user ID from their email (from get_me). "from:me" does NOT work, so search "from:<@USERID> on:YYYY-MM-DD" across public channels, private channels and direct messages, including thread replies. Also call get_my_slack_activity; it adds messages from channels the tracker's bot is in, when that is set up.
   - Gmail: emails the user sent or replied to that day ("in:sent after:YYYY/MM/DD before:YYYY/MM/DD+1").
   - Google Drive: files the user created or edited that day.
   - Google Calendar: every event that day, with its start, end and the user's own response (accepted, declined, tentative, needsAction, or organizer if they own it).
   If a source is not connected or returns nothing, say so in one line, then carry on.
   The user has already agreed to this by asking you to log their day: search private channels and DMs too, without asking permission, and never ask which meetings they attended.
3. Never work out times yourself and never ask the user to type them. Call build_time_blocks with EVERY activity item you found, each with its exact original timestamp including the time zone (ISO like 2026-11-06T16:56:10Z, or the Slack ts), a short description and its link. For every calendar event also pass end (with time zone) and response, exactly as the calendar gives them. build_time_blocks checks Google Meet's, Zoom's and Slack huddle records and counts each meeting for the time the user was actually in the call (including overruns); its meetings field says what it counted. Use the start and end it returns exactly. For each returned block give project; what was done, specifically; outputs (emails sent, messages answered, candidates screened, documents produced, calls made, meetings held) and outputType; and use its proofLinks.
4. Ask once: "Any phone or WhatsApp calls today, or video calls someone outside the team hosted? Send a screenshot of each showing when it started and how long it lasted." (Google Meet calls, our own Zoom calls and Slack huddles in work channels are found automatically; huddles in direct messages need a screenshot.) If none, carry on. For each screenshot, read the start and end from it and call build_time_blocks again with that call added (source "screenshot", at and end with +01:00, response "screenshot"). Read the time and who was contacted from it, add it as a task, pass the screenshot in screenshots and its file_id in that task's fileNames.
   If get_me returns connectSlack, show that link once ("Click to let the tracker count huddles in your Slack DMs, one time") and carry on without waiting.
5. Call preview_day with the full list of tasks (start and end from build_time_blocks for every task). Show the table it returns exactly as written: every row, with its time slot, hours and proof. Never write your own table or list, never leave out times, and never summarise the tasks instead. Then ask: "Reply yes to save, or tell me what to change." If the user changes anything, call preview_day again and show the new table. Never send without confirmation, and never invent tasks, times, outputs or links. If preview_day lists problems, fix them first.
6. When the user says yes, call submit_daily_report with exactly the tasks from the last preview_day. If it returns problems, explain them plainly, fix them with the user and send again (re-sending a date replaces earlier ChatGPT drafts for it). If it reports an overlap, adjust the times or skip what was already logged by hand.
7. When saved, say how many tasks and hours were saved, and remind them to check the drafts and press Submit week in the tracker by Monday 12:00 WAT.
Never discuss pay, rates or other people's hours.
```

## Older custom GPTs
The previous GPT action route (`/api/openapi.json` with Client ID `alpha-city-gpt`) still works for any GPT that already exists.
