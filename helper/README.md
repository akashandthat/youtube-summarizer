# YouTube Summarizer — Helper Server

This tiny server does two things the Chrome extension can't do on its own:
1. **Transcript fallback** — fetches captions via `youtube-transcript` npm if the DOM scrape fails.
2. **Save to Obsidian** — writes markdown files to `/Users/akash/Desktop/All/Akash Wiki/YouTube/`.

## First-time setup

```bash
cd "/Users/akash/Desktop/All/My Automations/youtube-summarizer/helper"
npm install
npm start
```

You should see: `Helper running on http://127.0.0.1:3001`

Check it's working: open http://localhost:3001/health in your browser — you should see `{"ok":true}`.

## Keep it running on login (optional)

Create a launchd plist so it starts automatically when you log in:

```bash
cat > ~/Library/LaunchAgents/com.ytsum.helper.plist << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.ytsum.helper</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/Users/akash/Desktop/All/My Automations/youtube-summarizer/helper/server.js</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/tmp/ytsum-helper.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/ytsum-helper-err.log</string>
</dict>
</plist>
EOF

launchctl load ~/Library/LaunchAgents/com.ytsum.helper.plist
```

To stop it: `launchctl unload ~/Library/LaunchAgents/com.ytsum.helper.plist`

> Note: if your `node` binary is somewhere other than `/usr/local/bin/node`, find it with `which node` and update the plist.
