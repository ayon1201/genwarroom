# GenSec war room

The campaign dashboard for Ashish Jha's GenSec run, as a standalone web app with its own team logins.
It includes everything from the claude.ai version: overview and vote projections, influence map,
all 1,185 voters, 35 committees, tasks, agenda, scenarios and rivals, and election-day tracking.
Everyone who is logged in sees each other's changes live.

## What's inside

```
server.js            the whole server: logins, accounts, database, live updates
private/index.html   the dashboard (only served to logged-in users)
private/account.html change password; admins also manage accounts and backups
private/people.json  the campus voter list (only served to logged-in users)
public/login.html    the log-in page
public/js/store.js   connects the dashboard to the server
seed/seed.json       starting data: committees, candidates, scenario, settings
Dockerfile           for hosts that run containers
```

The database is a single SQLite file, `gensec.db`, inside the `DATA_DIR` folder.
**That file is all your team's data.** Wherever you host, it must sit on a persistent disk or volume.

## Accounts and access

There is no public sign-up. The admin creates every account on the **Account** page:

| Access | Can do |
|---|---|
| Admin | Everything, plus create, edit, disable and delete accounts, reset passwords, download and restore backups |
| Editor | View and change all campaign data |
| Viewer | View only |

The first admin is created the first time the app starts, from `ADMIN_USERNAME` and `ADMIN_PASSWORD`.
If you don't set them, the app creates `admin` with a random password and prints it in the logs.

Passwords are stored hashed (scrypt). Log-ins last 30 days. Eight wrong passwords in a row lock that username
from that address for 15 minutes. Changing or resetting a password logs that person out everywhere.

Locked out as admin? On the server, run:

```
node server.js --create-admin ashish NewPassword123 "Ashish Jha"
```

This resets that user's password and makes them an admin, or creates them if they don't exist.

## Run it on your laptop

1. Install Node.js 18 or newer from nodejs.org.
2. In this folder:
   ```
   cp .env.example .env      # then edit .env and set ADMIN_PASSWORD
   npm install
   npm start
   ```
3. Open http://localhost:3000 and log in.

To let teammates on the same Wi-Fi use it, give them `http://<your-laptop-ip>:3000`.
It only works while your laptop is on, so host it properly for the campaign.

## Host it online

### Option A: Railway (easiest)

1. Put this folder in a **private** GitHub repository (the `.gitignore` already keeps out the database and `.env`).
2. On railway.com, create a project, choose **Deploy from GitHub repo**, and pick the repository.
   Railway sees the Dockerfile and builds it.
3. In the service, add a **Volume** and mount it at `/data`.
4. Under **Variables**, add:
   - `ADMIN_USERNAME` = `ashish`
   - `ADMIN_PASSWORD` = a long password
   - `ADMIN_NAME` = `Ashish Jha`
   - `DATA_DIR` = `/data`
5. Under **Settings → Networking**, click **Generate Domain**. That URL is your app.
6. Open it, log in, change your password on the Account page, and add your teammates.

### Option B: Render

1. Push the folder to a private GitHub repository.
2. On render.com, create a **Web Service** from the repository. It detects the Dockerfile.
3. Add a **Persistent Disk** with mount path `/data`. Render only offers disks on paid instances;
   on the free instance the database is wiped on every deploy and restart, so don't use free for real data.
4. Add the same environment variables as above, with `DATA_DIR` = `/data`.
5. Deploy and open the `.onrender.com` URL.

### Option C: Your own server or VPS (DigitalOcean, AWS Lightsail, a college machine)

With Docker:

```
docker build -t gensec .
docker run -d --name gensec --restart unless-stopped -p 3000:3000 \
  -v gensec-data:/data \
  -e ADMIN_USERNAME=ashish -e ADMIN_PASSWORD='a-long-password' -e ADMIN_NAME='Ashish Jha' \
  gensec
```

Without Docker: install Node.js, then `npm install`, set up `.env`, and keep it running with
`npx pm2 start server.js --name gensec`.

Put HTTPS in front of it. The simplest way is Caddy, with a domain pointed at the server:

```
your-domain.com {
    reverse_proxy localhost:3000
}
```

Always use HTTPS on the open internet so passwords and data travel encrypted.

## Backups

Admins can download everything from **Account → Download a backup** and restore it from the same page.
Download one at least every few days during the campaign, and keep it private.
You can also copy `gensec.db` while the app is stopped.

## Updating the voter list or committees

- Missing voters: **Setup → Add more people** in the dashboard (CSV or pasted cells).
- Committees: add, edit and link members on the **Committees** tab.
- To change the built-in campus list, replace `private/people.json` and restart.

## Handle the data carefully

This app holds your team's notes on classmates. Keep remarks about the election, follow your election
committee's rules on campaigning, give accounts only to people on the team, and delete the data once results are out.
