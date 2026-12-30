# Sites

![The Sites page on a fresh install, before any site exists](assets/sites.png)

**Sites** serves websites from this device, on your own network, with no internet and no hosting account. The files are ordinary folders on the device's storage; Sites runs a small web server for them on port **8510**.

Each site gets its own address made from a link name you choose, for example `http://<device-address>:8510/sites/notes/`. A site can ask for a user name and password before it opens; the device's own sign-in is not used for sites.

## Adding a site

Open **Sites** in Settings on the device and press **Add site**.

- **Title:** the name shown on the Sites page and on the home page tile.
- **Link name:** lowercase letters, digits and dashes. It becomes part of the link.
- **Folder:** the folder holding the website's files. Its `index.html` is the first page. Pick it from a Sync Vault copy, from a folder you uploaded with **File Browser**, or from the device's storage. The picker shows folders one level at a time, up to four levels deep.
- **Sign-in (optional):** a user name and password for this site. Leave the password empty later to keep the current one.
- **Home page tile:** adds a tile for this site to the home page.

Saving checks the folder and the server before anything goes live. Errors show in the banner at the top of the form, and the field that caused them is marked.

## Keeping a site up to date

The folder is read fresh on every visit, so replacing its files is all an update takes. Two ways to do that without touching the device:

1. **A Sync Vault job** whose source is a folder on a share. Set the job's schedule, and the site changes whenever the job runs. Press **Run now** on the job to pull the latest copy by hand.
2. **Upload through File Browser** when you have the files on a laptop or tablet on the same network.

Example: a notes program publishes a website to a shared folder on a home server every night. A Sync Vault job copies that folder to the device, and a Sites entry points at the copy. The family reads the notes on a tablet with no internet, and the site shows when it was last built.

## The built-in sites

The Sites page also lists the sites that ship with the device (the reference library and the others from the catalog). They are served the same way and need no folder of your own.

## The server

The server for sites runs only while it is turned on. When it is off, the Sites page shows **Sites server is off** and the addresses do not answer.

## Privacy

Sites serves files, nothing more: there are no external calls, and a site's own links are the only way out. The sign-in is per site. A site that holds private material should have one, even on a trusted network.

**Open Sites**
