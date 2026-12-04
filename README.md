# Marker — AI whiteboard tutor

Type or say any topic ("teach me synthetic division", "the fall of Rome") and a tutor teaches it out loud on a whiteboard. An animated marker writes and draws as it talks, it keeps checking that you understand, and you can draw your own answers on the board for it to mark.

It's one static file (`index.html`) powered by Claude.

## Features

- **Live lessons on anything.** Math, history, science and more, built by Claude one short scene at a time and adapted to how you're doing.
- **A marker that really draws.** It writes in handwriting and draws arrows, circles, underlines, highlighting, tables (including synthetic division), timelines, graphs and freehand sketches. An eraser wipes the board between ideas.
- **Voice in and out.** The tutor speaks with natural voices (Deepgram Aura 2 via Cloudflare Workers AI: Thalia, Luna, Athena, Helena, Orion, Apollo, Arcas, Zeus), falling back to your browser's voices if needed. Tap the mic to ask or answer out loud (Chrome or Edge).
- **Constant check-ins.** Every scene ends with an understanding check or a practice problem.
- **Draw your answer and it corrects you.** Write on the board with the tray markers and press *Check my work*. Claude looks at your handwriting and circles mistakes in red, writes corrections and explains.
- **Interrupt anytime.** Ask a question mid-lesson and it stops to answer.
- Board history, pause (Space), mute, speaking speed, voice choice, and a choice of level (middle school, high school or college).

## How the key stays secret

Visitors don't need a key. The app sends lesson requests to a small Cloudflare Worker (`worker/worker.js`), which adds the Anthropic API key from a Cloudflare secret and forwards them to Claude. The key is never in this repository or in the browser.

The Worker only accepts requests from this site, allows the three models below, caps reply length, and limits each visitor to 20 requests a minute. Set a monthly spend limit in the Anthropic Console as a backstop.

To run your own copy: deploy `worker/worker.js` as a Cloudflare Worker, add your key as a secret named `ANTHROPIC_API_KEY`, add a Workers AI binding named `AI` (for the natural voices), put your site's address in `ALLOWED_ORIGINS`, and set `SERVER_URL` in `index.html` to the Worker's URL. If `SERVER_URL` is empty, the app asks each visitor for their own key instead.

## Running it

- **Hosted:** https://marker-tutor.pages.dev (Cloudflare Pages, deployed from this repo's `main` branch). The old GitHub Pages address redirects there.
- **Locally:** run `python3 -m http.server` in this folder and open http://localhost:8000. Opening the file directly also works, but the microphone needs `http://localhost` or `https://`.

## Models

| Model | Best for |
|---|---|
| `claude-sonnet-5-5` | Default: fast and smart |
| `claude-opus-5-5` | Hardest topics; slower and costs more |
| `claude-haiku-5-5` | Quickest and cheapest |

API usage is billed to your Anthropic account. Each scene is roughly one short API call, and checking your work sends two small images.

Lessons are generated live and can contain mistakes.
