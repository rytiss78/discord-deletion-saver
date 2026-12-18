# Discord Deletion Saver

Tampermonkey userscript that saves **every deleted Discord message — including its photos** — to a folder on your computer.

## What it does

- Captures `MESSAGE_DELETE` / `MESSAGE_DELETE_BULK` events (works alongside Vencord).
- Resolves the full message before it vanishes: live MessageStore first, then its own create/update cache.
- Writes every deletion to `deleted-messages.jsonl` and downloads attached images to `images/`.
- You pick the save folder once (File System Access API); the permission survives reloads.
- Dedupes against what's already on disk, so crashes never double-write.
- In-Discord panel: history grouped by day, collapsible entries, image previews read from your folder, and a badge counting deletions since you last opened the panel.
- The icon lives in the server list and copies the neighbouring buttons' style so it blends in.

## Install

1. Install Tampermonkey (or another userscript manager).
2. Create a new userscript and paste the contents of `discord-saver.user.js`.
3. Open Discord, click the download icon in the server list, choose a save folder, allow access.

## Notes

- Needs a Chromium-based browser (File System Access API).
- Everything stays local — nothing is uploaded anywhere.

## License

MIT