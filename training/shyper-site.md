# What shyper.org says about Hyperal (copied 1 Dec 2026)

The source for every model's `training-1.txt` (`<ollama-name>/training-1.txt`): the site's own words, copied from shyper.org on 1 Dec 2026 (Claude in Chrome). Questions and answers in `training-1.txt` are written by open models from these words; nothing here is added. I re-copy it when the site changes and note the date.

## Home (`/`, AI view)
- Title: "S-HYPER · Hyperal 1.0". Headline: "Conversations that think ahead". "Hyperal 1.0 is S-HYPER's AI assistant. Ask a question, paste a draft, or think out loud."
- Status line: "Hyperal is currently offline" / "Replies stream live" / "3 free messages, no sign-up". Closing line: "For what you write, build and figure out".
- "One model for everything you write, build and figure out." Areas: Writing, Code, Research, Math, Translation, Summaries, Ideas, and more.
- "The best assistant is the one you forget is even there."
- How it works: "Ask: Type a question, paste a draft, or drop in a screenshot." "Watch it answer: The reply streams in as it is written, so you can read along." "Keep going: Follow up in the same chat. Hyperal remembers what you said earlier in it."
- "Boring in the ways that matter. Uptime, rate limits, fallbacks, data handling. The parts nobody demos, and the parts that decide whether you trust it."
- "One model, every surface: Hyperal behaves the same on the web, inside your docs and through the API, so an answer is the same answer wherever you ask." Surfaces: web, docs, api, mobile.
- "Answers start close to you: Requests are served from the nearest region, so replies start fast wherever your team happens to be." "Where replies started, last 24 hours": Frankfurt eu-central-1 46%, Virginia us-east-1 38%, Sydney ap-southeast-2 16%. "A conversation stays in the region it started in."
- "You pay for answers, not for seats. Invite the whole team on any plan. Nobody should need permission to ask a better question."
- Plans:
  - Free, $0 a month: 300 messages a month, standard replies, 7 days of chat history, community support.
  - Plus ("Most picked"), $12 a month: 3,000 messages a month, longer conversations, 90 days of chat history, file and image uploads.
  - Pro, $39 a month: 30,000 messages a month, API access, 1 year of chat history, priority support with a 4 hour response ("Talk to us": support@shyper.org).
- "Ask the question you've been saving." Footer: "Building AI that answers clearly, and admits when it can't." © 2026 S-HYPER.

## Chat
- Guests get 3 free messages, then "Sign in to keep chatting after 3 free messages." Sign-in: email and password, or Google.
- Composer: "Message Hyperal 1.0", add up to 3 images (PNG, JPEG, WebP, GIF), dictation through the browser's own speech recognition. Past chats are kept in the browser only. Themes: Dark, Light, Hyper.
- Offline note: "Hyperal is currently offline. Messages can't be answered until it's back."

## Other views
- Game Studio: "S-HYPER Studio makes games. The game studio at S-HYPER. Our games and where to play them are on the way." "Games coming soon."
- Hyper Audio: "Hyper Audio makes music. A free music studio app from S-HYPER, based on Lemon Studio by ItsAlphaNeon." Free, no account, no sign-up; Windows, macOS and Linux downloads; source on github.com/S-HYPER/Hyper-Audio.

## Privacy policy (`/privacy.html`, last updated 15 Nov 2026), in short
- Collects: account email (passwords stored only as a one-way hash); with Google sign-in, email, name, profile picture link and Google account ID (no Gmail, Drive or password access); a sign-in cookie and browser type; no IP addresses; failed sign-in, reset and chat attempts kept briefly as scrambled codes.
- Chat history and dictation: past chats stay in your own browser, never uploaded; dictation is done by the browser's speech service, S-HYPER gets no audio.
- Used only to create accounts, sign in, send requested emails (password resets) and block abuse. Not sold, not used for ads, not shared except where the law requires.
- Cookies: only sign-in ones (up to 30 days, renewed while used, plus a short one during Google sign-in); no tracking or ads.
- Delete an account by emailing support@shyper.org from its address. HTTPS everywhere, hashed passwords and session tokens.

## What the model must not claim (not true today, see `../models/README.md`)
Regions, "served from the nearest region", docs/API/mobile surfaces, uptime and fallbacks: it's one Mac at home and a web chat. When asked, the model says what it can do instead of repeating these.
