# Voice keyboard prototype

A test page for one idea: you talk, your words land in the text box, and the keyboard turns into those words so you can touch one and say the fix. English, Korean and Cantonese, recognized on the device by [TinyASR](https://github.com/dkaraush/tinyasr).

Run it from the repository root, then open `http://localhost:8123/voice-keyboard/`:

```bash
python3 -m http.server 8123
```

A phone needs an `https` address, because browsers block the microphone otherwise.

- Hold the button to talk, or tap it to keep listening until you tap again.
- Tap a word, or slide across several, then hold the button and say the replacement.
- "Scratch that" removes the last sentence (Korean "방금 거 지워 줘", Cantonese "刪除上一句").
- **Test log** shows what was heard, what was changed and how long it took. It stays in the browser.

Models (32 to 40 MB each) download from Hugging Face on first use and are then kept for offline use.

| File | What it does |
|---|---|
| `text.js` | Words to keys, cleanup, commands, replacing. No browser code; tested by `node --test test/text.test.mjs` |
| `mic.js` | Microphone and playback |
| `engine.js`, `helper.js` | TinyASR in a worker, on several cores where the browser allows it |
| `app.js` | The keyboard and the pretend chat |
| `sw.js` | Offline use, and the headers that allow several cores |

`vendor/` holds TinyASR's WebAssembly builds, unmodified, under Apache-2.0.
