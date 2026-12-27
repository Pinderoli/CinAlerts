# Email alerts

Visitors choose cinemas on the website, enter an email address and confirm it. Once a day, at about
5pm UK time, a script in your Google account emails them any re-runs that are new at their cinemas.
Addresses are stored in a private Google Sheet, never in this public repo.

**The emails come from the Gmail address that owns the script, and subscribers can see it.** You may
prefer to create a separate Google account for this.

## Setup

1. Go to <https://sheets.new> and name the sheet `CinAlerts`. Don't share it.
2. Choose **Extensions → Apps Script**. Replace everything in the editor with
   [`Code.gs`](Code.gs) and save.
3. Pick **setup** in the function menu and click **Run**. Google asks for permission to use the
   sheet, send email as you, and load the listings. It warns that the app isn't verified, because
   it's your own script: choose **Advanced**, then continue.
4. Click **Deploy → New deployment**, and choose type **Web app**. Set **Execute as** to **Me** and
   **Who has access** to **Anyone**. Deploy, and copy the web app URL (it ends in `/exec`).
5. Put that URL in [`docs/config.js`](../docs/config.js). The sign-up buttons then appear on the site.

The URL isn't a secret. It only accepts sign-ups, confirmations and unsubscribes.

If you change `Code.gs` later, paste it in again, then use **Deploy → Manage deployments → Edit →
New version**. A new deployment would change the URL.

## Good to know

- Gmail limits how many emails a script can send each day (100 recipients on a free account when
  this was written). If the limit is reached, the rest go out the next day. Up to 40 a day are used
  for sign-up confirmations.
- You get an email yourself if a chain hasn't updated for three days.
- To remove someone, delete their row in the `Subscribers` tab.
- You're storing other people's email addresses, so UK data protection rules may apply if you
  promote the site widely.
