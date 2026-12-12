# Hosting the tracker online

The app is one Docker container. All data lives in SQLite files under `/data`: `accounts.db` plus one
`tenants/u<id>.db` per account. So it needs **one small always-on container with a persistent disk**, not a
separate database service. For 50–60 accounts with light traffic, the smallest machines are plenty.

## Recommendation: Fly.io

The cheapest option that fits. Prices were checked on 8 December 2026; confirm them when you sign up.

- **Cost:** a 256 MB machine in Frankfurt (about $2.50 a month) plus a 1 GB volume ($0.15 a month) comes to
  roughly **$2.70 a month**. HTTPS certificates, a shared IPv4 address and up to 10 GB of snapshots are free.
  Fly's Free plan includes a monthly usage allowance (reported as $5) once a card is on file, which would cover
  this. Check your own plan's terms.
- **Storage:** the volume is local NVMe disk, the right kind of storage for SQLite.
- **Backups:** automatic daily snapshots of the volume, kept 30 days with the included `fly.toml` (1–60 is allowed).
- **Regions:** EU regions are available: Frankfurt (`fra`), Amsterdam (`ams`), Paris (`cdg`), London (`lhr`) and
  Stockholm (`arn`).
- **You don't manage servers:** no OS patching, and HTTPS is automatic. You deploy with one command.
- **Trade-off:** one machine with one disk. Each deploy restarts the app (a few seconds of downtime), and if Fly's
  host fails the app is down until the machine comes back. At this size that is normal and acceptable.

### Alternatives

| Host | About per month | Good | Watch out |
|---|---|---|---|
| **Render** | $7.25 ($7 instance + $0.25 disk) | Simplest dashboard, deploys on git push, Frankfurt, daily disk snapshots (7 days) | Free tier sleeps and can't have a disk; 5 GB bandwidth included |
| **Railway** | $5 plan (usage included) | Very easy, Amsterdam region | Volume backups need the $20 Pro plan; remove the `VOLUME` line from the Dockerfile |
| **Northflank** | ~$5.60 | NVMe volumes, several EU regions | Backups are manual only |
| **Sliplane** (EU company) | €9 + VAT | Free bandwidth, daily backups (7 days) | One server per plan |

**Not suitable:** DigitalOcean App Platform has no persistent disk, so data is lost on every deploy. Google Cloud
Run and Azure Container Apps only offer network or object storage, which SQLite can't use safely. Koyeb's volumes
are still a preview and need its $29 plan.

## Deploy on Fly.io

The repo includes [`fly.toml`](../fly.toml). Run these from the project folder.

1. Install the CLI and sign in (this creates your Fly account; you'll be asked for a card):
   ```bash
   brew install flyctl
   ```
   ```bash
   fly auth login
   ```
2. In `fly.toml`, change `app = "lumera-defi-portfolio-tracker"` to a name of your own (it must be unique on Fly), and
   `primary_region` if you prefer a region other than Frankfurt.
3. Create the app and its disk (use your app name and region):
   ```bash
   fly apps create your-app-name
   ```
   ```bash
   fly volumes create data --region fra --size 1
   ```
4. Optional: choose the back office's address yourself (otherwise a random one is made). 8–64 letters, digits,
   `-` or `_`; avoid anything guessable such as `admin`:
   ```bash
   fly secrets set ADMIN_PATH=your-own-hard-to-guess-path
   ```
5. Deploy (one machine, attached to the one disk):
   ```bash
   fly deploy --ha=false
   ```
6. Find the back office's address in the log: the line `Back office (keep this address private): https://your-app-name.fly.dev/bo-…/`.
   It's in the dashboard under the app's **Monitoring** page, or:
   ```bash
   fly logs --no-tail | grep "Back office"
   ```
   The line is printed at every start, so if it has scrolled away, restart the machine. Open the address, enter the
   admin username `Diablo_Defi` and choose your password: it is saved, and from then on asked for. Do this right after
   the first deploy. Customers start at `https://your-app-name.fly.dev`, the public landing page.

### Your own domain

```bash
fly certs add tracker.example.com
```
At your DNS provider, add a `CNAME` record from `tracker.example.com` to `your-app-name.fly.dev`, then check that the
certificate was issued:
```bash
fly certs check tracker.example.com
```
To have the log show the back office on that domain, set `fly secrets set PUBLIC_URL=https://tracker.example.com`.

### Moving your current data over

On your local tracker, open **Guide → Download a JSON backup**. On the hosted app, create a customer account for
yourself (on the sign-in page, or in the back office under **Customers → Add customer**), sign in with it and use
**Guide → Restore from backup…** with that file. It fills that account's tracker only. The admin account has no
tracker.

### Updates, logs and backups

- **Deploy a new version:** `fly deploy --ha=false`.
- **Logs:** `fly logs`. **Status:** `fly status`.
- **Snapshots:** `fly volumes list`, then `fly volumes snapshots list <volume id>`. To restore one, create a new
  volume from the snapshot (`fly volumes create data --snapshot-id <id> --region fra`), then remove the old
  volume so the machine uses the new one.
- **Extra copies:** customers can download their own JSON backup at any time. For an off-site copy of the whole
  `/data` folder, `fly ssh sftp get` can fetch the files. Litestream to S3-compatible storage can be added later if
  you want continuous off-site backups.

### Optional: deploy on every push to main

Create a deploy token with `fly tokens create deploy`. Add it to the GitHub repository as the secret
`FLY_API_TOKEN`, then add this as `.github/workflows/deploy.yml`:

```yaml
name: Deploy to Fly.io
on: { push: { branches: [main] } }
jobs:
  deploy:
    runs-on: ubuntu-latest
    concurrency: deploy
    steps:
      - uses: actions/checkout@v4
      - uses: superfly/flyctl-actions/setup-flyctl@master
      - run: flyctl deploy --remote-only --ha=false
        env:
          FLY_API_TOKEN: ${{ secrets.FLY_API_TOKEN }}
```

## Before inviting customers

- In the back office, under **Settings**, decide between *Sign-ups open* (anyone with the link can create an account) and *Invite only*
  (you add each account and send them a one-time password).
- **The tracker shows money figures but gives no financial advice.** If you charge for it, add terms of service
  and a privacy notice. The app stores each customer's name and email address (until the account is deleted) and
  keeps IP addresses in the activity log for 90 days: personal data, which a privacy notice has to mention.
- **Password resets go through you:** the app sends no email. A customer who forgets their password asks you,
  and you use *Reset password* in the back office (**Customers**, then the customer).
