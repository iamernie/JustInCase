# Sync Vault

![The Sync Vault page on a fresh install, before any source or job exists](assets/sync-vault.png)

The **Sync Vault** keeps an emergency copy of folders that live somewhere else: your Nextcloud (including folders shared with you), Windows file shares (SMB), OneDrive, Dropbox and Google Drive. The copy stays on this device, so your files are still there when the source or the internet is not. You manage it from **Settings → Sync Vault**.

**It only reads from your sources.** It never changes, uploads or deletes anything on them.

## Adding a source

A source is a place your files live. Add it once, then use it in as many sync jobs as you like. Press **Test** to check that the device can reach it.

### Nextcloud

Enter the **server address** (for example https://cloud.example.com), your **user name**, and an **app password** (made in Nextcloud's security settings; your normal password also works). Folders other people share with you, such as a family share, show up as ordinary folders. You pick the one you want later, when you create the sync job.

### Windows share (SMB)

Enter the **server** (a host name or an IP address such as <server-address>), the **share** name, your **user name** and password. The domain is only needed on some office networks. In a sync job for this source, the folder is a folder inside the share (do not type the share name again), and leaving it empty copies the whole share.

### OneDrive, Dropbox and Google Drive

1. Save the source, then press **Sign in**.
2. Open the link it gives you on a computer and sign in to your account.
3. Your browser then lands on a page that does not load. That is expected. Copy the address from the address bar.
4. Paste that address back into the box on the Sync Vault page.

If a source later shows **Sign in again**, its sign-in has expired. Repeat these steps.

## Creating a sync job

A sync job copies one folder from a source onto this device.

- **Source and folder:** pick the source, then the folder on it (leave it empty to copy everything).
- **Folder name on this device:** a short name for the local copy, for example family-photos.
- **Schedule:** Manual (only when you press **Run now**), every N hours, or daily at a set time.
- **Size cap (optional):** the job will not run if the source is bigger than this.
- **Bandwidth limit (optional):** keeps the sync from using your whole internet connection.

Press **Run now** once to test a new job. The first run can take a long time for big folders.

## A copy that feeds a Site

A sync copy is an ordinary folder, so it can be the folder of a site (see **Sites**). When the site's files are produced somewhere else, for example published to a shared folder by a program on a home server, point a sync job at that folder and give the job a schedule. The site changes each time the job runs, and the folder on the device stays a plain copy you can also open with **File Browser**.

## Where your files are

The Settings page is not where you open them. The copies are ordinary files in the **vault** folder of the device's storage, one folder per job. Open them with **File Browser** under **vault**. That folder is **read-only on purpose**: a change made there would be undone by the next sync.

## Recently removed

When a file is deleted or changed at the source, the next sync keeps the previous copy for **7 days** under **Recently removed** on the job. Press **Restore** to get it back. Restored files go to the **Restored** folder (vault/_restored), not back into the copy, because the next sync would remove them again otherwise.

## Disk space

The bar at the top of the page shows how full the disk is. It turns amber when space is getting low and red when the disk is nearly full. **Syncs do not start when the disk is nearly full.** To free space, lower a job's size cap, or remove a job and tick the box to delete its files too.

## What the status words mean

- **Success:** everything was copied.
- **Partial:** some files could not be copied. Nothing was removed from your copy on this run.
- **Failed:** the source could not be reached, or its sign-in has expired. The job stays scheduled and tries again later.
- **Refused:** a safety check stopped the run before it started, for example not enough disk space, a source bigger than the size cap, or a source that suddenly looks empty.
- **Cancelled:** you pressed Cancel.
- **Interrupted:** the device restarted during the run. The next run catches up.

Press **View log** on a job to see the details of its last run.

## Privacy

Passwords and sign-in tokens stay on this device, in rclone's own locked configuration file. The app never shows them, not even on the settings page. A password field left empty when you edit a source keeps the stored one.

**Open Sync Vault settings**
