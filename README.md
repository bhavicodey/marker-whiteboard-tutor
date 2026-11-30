# Marker — AI whiteboard tutor

Type or say any topic ("teach me synthetic division", "the fall of Rome") and a tutor teaches it out loud on a whiteboard. An animated marker writes and draws as it talks, it keeps checking that you understand, and you can draw your own answers on the board for it to mark.

It's one static file (`index.html`) powered by Claude.

## Features

- **Live lessons on anything.** Math, history, science and more, built by Claude one short scene at a time and adapted to how you're doing.
- **A marker that really draws.** It writes in handwriting and draws arrows, circles, underlines, highlighting, tables (including synthetic division), timelines, graphs and freehand sketches. An eraser wipes the board between ideas.
- **Voice in and out.** The tutor speaks using your browser's voices. Tap the mic to ask or answer out loud (Chrome or Edge).
- **Constant check-ins.** Every scene ends with an understanding check or a practice problem.
- **Draw your answer and it corrects you.** Write on the board with the tray markers and press *Check my work*. Claude looks at your handwriting and circles mistakes in red, writes corrections and explains.
- **Interrupt anytime.** Ask a question mid-lesson and it stops to answer.
- Board history, pause (Space), mute, speaking speed, voice choice, and a choice of level (middle school, high school or college).

## Setup

1. Get an API key at [console.anthropic.com](https://console.anthropic.com).
2. Open the app and click the gear icon (Settings). Paste your key and pick a model (Sonnet 5.5 is the default).
3. Pick a topic.

Your key is saved only in your own browser (`localStorage`) and is sent only to `api.anthropic.com`. It is never in this repository. Anyone else who uses your hosted copy has to enter their own key.

> **Note:** The app calls the Anthropic API directly from the browser. That's fine for personal use with your own key, but don't put a shared key in the code. If you ever want to give the app to people without them needing a key, add a small server that keeps the key private and forwards the requests.

## Running it

- **Hosted:** this repo is set up for GitHub Pages, so the app is served from the repo's Pages URL.
- **Locally:** run `python3 -m http.server` in this folder and open http://localhost:8000. Opening the file directly also works, but the microphone needs `http://localhost` or `https://`.

## Models

| Model | Best for |
|---|---|
| `claude-sonnet-5-5` | Default: fast and smart |
| `claude-opus-5-5` | Hardest topics; slower and costs more |
| `claude-haiku-5-5` | Quickest and cheapest |

API usage is billed to your Anthropic account. Each scene is roughly one short API call, and checking your work sends two small images.

Lessons are generated live and can contain mistakes.
