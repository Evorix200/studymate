# StudyMate on Cloudflare

Your own StudyMate site, for you and your friends. Each person has a private account. The AI tutor uses Cloudflare's free AI first, and switches to Claude when the free allowance runs out (if you add a Claude key).

## What's in this folder

- `public/index.html`: the app
- `public/img/`: logo and pictures
- `public/_worker.js`: the server (sign-in, saving data, AI)

The database tables are created automatically the first time someone uses the app.

## Setup (about 15 minutes, all in the browser)

### 1. Put the folder on GitHub
1. On github.com, create a new **private** repository, e.g. `studymate`.
2. Upload everything in this folder (keep the `public` folder as it is), then commit.

### 2. Create the database
1. In the Cloudflare dashboard, go to **Storage & Databases → D1 → Create database**.
2. Name it `studymate` and create it. You don't need to do anything else here.

### 3. Create the Pages site
1. Go to **Workers & Pages → Create → Pages → Connect to Git**, then pick your `studymate` repository.
2. Use these build settings:
   - Framework preset: **None**
   - Build command: *(leave empty)*
   - Build output directory: **public**
3. Click **Save and Deploy**. The first deploy will show "Database not connected". That's expected; it's fixed in the next step.

### 4. Connect the database and the AI
In your Pages project, go to **Settings → Bindings → Add** and add:

| Type | Variable name | Value |
|---|---|---|
| D1 database | `DB` | `studymate` |
| Workers AI | `AI` | (no value needed) |

### 5. Add the settings
In **Settings → Variables and Secrets → Add**, add:

| Name | Type | Value |
|---|---|---|
| `INVITE_CODE` | Text | A code only your friends know, e.g. `agric300-xyz`. **Required:** nobody can sign up without it. |
| `ANTHROPIC_API_KEY` | **Secret** | Optional. Your Claude API key, used as the backup AI and for reading photos. |
| `AI_DAILY_LIMIT` | Text | Optional. AI requests per person per day (default 80). |

### 6. Deploy again
Go to **Deployments**, open the latest deployment and click **Retry deployment**. Bindings and variables only take effect on a new deployment.

### 7. Use it
1. Open your `*.pages.dev` link and tap **Create account**. Enter a username, a password and the invite code.
2. Tap **Set up my 8 courses & timetable**.
3. Send your friends the link and the invite code. Each person creates their own account and sees only their own data.

## About the AI

- **Free AI (Cloudflare Workers AI):** used first. Cloudflare gives 10,000 free "neurons" a day, shared by everyone on your site. That's usually a few dozen chats and question sets a day. It resets at 1:00 AM Nigeria time.
- **Claude backup (optional):** when the free allowance runs out or fails, the server uses your Claude key. Photos are always read by Claude.
  - Get a key at console.anthropic.com → API Keys. Add a little credit, and set a monthly spend limit there so you can't be surprised.
  - The default model is `claude-haiku-5-5` (cheapest). To change it, add a `CLAUDE_MODEL` variable.
- **No key added:** the app still works. When the free allowance is used up, the AI asks you to try again after 1:00 AM, and photo reading is off.
- **Per-person limit:** `AI_DAILY_LIMIT` stops one person from using up everyone's free AI.

## Updating the app
Change the files on GitHub and Cloudflare redeploys automatically. Everyone's data stays in the database.

## Troubleshooting
- **"Database not connected"**: check the D1 binding is named exactly `DB`, then retry the deployment.
- **"Sign-ups are closed"**: add `INVITE_CODE`, then retry the deployment.
- **The AI tutor says it isn't connected**: check the Workers AI binding is named exactly `AI`, then retry the deployment.
- **Server errors**: Pages project → Deployments → latest → **Functions** / real-time logs shows the server messages.
