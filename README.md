# YouTube Summarizer

A Chrome extension that summarises any YouTube video in a side panel, using Groq (hosted) or a local Ollama model.

## What it does

- Adds a side panel to YouTube that generates a structured summary of the video you're watching.
- Pulls the transcript, sends it to an LLM, and renders a glanceable summary next to the player.
- Provider-abstracted: switch between Groq and local Ollama without changing the extension.

## How it works

- `extension/` — Manifest V3 Chrome extension: side-panel UI, content script, and background service worker.
- `helper/` — a small local Node server that proxies transcript fetching and the LLM call.

## Run it

1. `cd helper && npm install && npm start`
2. Open `chrome://extensions`, enable Developer mode, and Load unpacked on the `extension/` folder.
3. Set your Groq API key (or point it at your local Ollama endpoint) in the extension options.

## Stack

Chrome MV3, JavaScript, Node.js, Groq / Ollama.
