# Discord Deletion Saver 1.8.0

A Tampermonkey userscript for Discord in a Chromium browser. It records deletions observed while the script is running. Use it only where you have permission to retain messages and photos.

## Install or upgrade

1. In Tampermonkey, edit your existing Discord Deletion Saver script or create a new one. Replace the entire editor contents with [discord-saver.user.js](discord-saver.user.js) and save. Keep only one copy enabled.
2. Reload Discord in one tab. Open the download icon in the server list. If the list cannot be found, look near the bottom right after a few seconds.
3. Choose a dedicated folder or allow access to the existing one. Check the panel for capture and storage errors. Browser permission may need renewal after a restart.

Version 1.8 uses the same browser database, folder handle and archive format as 1.7. No build step or npm packages are needed for installation.

## History and files

- Search the newest 1,000 entries by author, channel, message or attachment name. Expand an entry to load local previews. Click a preview to enlarge it.
- Messages go to `deleted-messages.jsonl`, one JSON object per line. Photos go to `images/`. New filenames include an attachment index to avoid collisions. Non-image attachments are listed by name.
- Unwritten messages stay in browser storage, including older entries outside the displayed history, subject to browser storage limits. The script retries on reload if access is granted. After a disk error, fix the problem and click **Write pending now**.
- **Change folder** redirects pending and future writes. Existing files stay in the original folder. Previews only read the selected folder.
- **Export history + pending** includes the displayed history and any unsaved entries. For the complete disk archive, open the JSONL file. **Clear list** discards browser history and pending entries and leaves disk files alone.

## Limits and privacy

Discord's internal event interface can change. If a message was never available to the script, the entry may contain only identifiers and the deletion time. Ephemeral replies are skipped when identified. Photo links can expire or fail. If folder access is unavailable the script attempts a browser download, which the browser may block. Interrupted photo downloads are not resumed.

The script uses local browser storage on the Discord origin and writes plain text files. It requests photos from Discord's CDN without credentials. Other scripts on that origin may access stored records. Use a private folder and one Discord tab per browser profile. Multiple tabs can overwrite each other's browser history, and switching accounts in the same profile shares the history.

## Development

With Node.js 24 or newer, run `npm ci` and `npm test`. The tests simulate Discord events, IndexedDB and folder writes. They do not contact Discord.

MIT license.
