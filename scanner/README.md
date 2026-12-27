# Home scanner

Odeon, Cineworld and Vue block GitHub's servers, so one machine on a home internet connection needs
to scan them. This container does that once a day and publishes the results to the website. It runs
on Home Assistant OS (64-bit) or on a NAS with Docker. You only need one of them.

## 1. Create a GitHub token

The scanner needs permission to publish to this repo, and nothing else.

1. Open <https://github.com/settings/personal-access-tokens/new>.
2. Under **Repository access**, choose **Only select repositories** and pick **CinAlerts**.
3. Under **Permissions**, add **Contents** with **Read and write**.
4. Set an expiry date you'll remember to renew, generate the token and copy it.

Treat it like a password. Only paste it into the settings below.

## 2a. Home Assistant OS

The scanner runs next to Home Assistant and doesn't change your existing setup.

1. In Home Assistant, go to **Settings → Add-ons** (called **Apps** in newer versions) and open the store.
2. In the ⋮ menu, choose **Repositories** and add `https://github.com/Pinderoli/CinAlerts`.
3. Install **CinAlerts scanner**. The first install builds on the Pi, so it can take several minutes.
4. On its **Configuration** tab, paste the token and save.
5. Start it, and check the **Log** tab for `Scan finished`.

It starts again by itself when the Pi restarts.

## 2b. NAS or any machine with Docker

1. Copy this `scanner` folder to the machine.
2. In the folder, create a file named `.env` containing `GITHUB_TOKEN=` followed by the token.
3. Run `docker compose up -d --build`, then check `docker logs cinalerts` for `Scan finished`.

## Notes

- It scans when first started, then daily at 09:00 UK time. Change `scan_time` (Home Assistant) or
  `SCAN_TIME` (Docker) to move it.
- A failed scan is retried twice, 30 minutes apart.
- `Scan finished` means it ran. If a chain couldn't be reached, the log names it.
- When a scan works here, turn off the old Mac job with `scripts/macos/uninstall.sh`.
