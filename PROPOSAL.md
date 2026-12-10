# Feed Moderator — an AI moderator for your own social feed

**Track:** Agentic AI · **Build:** Chrome extension (Manifest V3) · **Demo:** 5 minutes

## The problem

A feed gives you one signal: engagement. It does not tell you which post is worth your time for *your* interests, whether a claim is checkable, whether the writing looks machine-made, or whether the "deal" is a scam. The usual answer, "AI hides the bad posts", takes the decision away from you and quietly gets it wrong.

## What it does

Each post in a Facebook feed gets a small bar with:

- **Usefulness 0–100**, scored against the reader's own interest list (default: AI and agents, 3D printing, embedded/Arduino, cars and deals, religion), always shown, with a one-line reason.
- **Up to two more chips** for the axes that actually apply, each with a short Egyptian Arabic reason: **misinformation signals** (no source, no link, sensational claim, uncheckable specifics), **signs of machine-written text**, **potential harm** (scams, get-rich-quick, risky money or health advice), **pure waste** (clickbait, engagement bait).
- **Full breakdown one click away**: all five axes with their reasons, and one line under them: "these are signals, not a truth verdict."

Posts low on usefulness or flagged for misinformation or harm are dimmed, with a one-click **hide** that only changes the reader's own view. Nothing is liked, commented, or hidden from other people. Interests and thresholds are edited in the popup.

Two demo-sized extras live in the popup: **"نضّف الفيد"** hides every scored post under 40% in one click with an undo toast, and a **"النهاردة"** line reports what the extension itself scored today (share under the threshold, share with misinformation signals, harm count, hidden count), computed from the cache with no new calls. That line describes the extension's own scoring, never a truth rate about the feed.

## Honesty, stated up front

- **No model reliably detects false news.** The reliability axis reports visible signals only, never a truth verdict.
- **Text-only detection of machine-written text is unreliable.** That axis is labelled "signs" / "شبهة" in the UI, its reason must start with "علامات", and the README says plainly that the detection is unreliable.
- The project claims **no accuracy number**, and the extension never states that a post is false.

## How the agent works

1. A content script finds posts (`div[role="article"]`), extracts text, author, timestamp, link presence, **the post's largest image**, the first three visible comments and whether a video is present, and scores only posts that enter the viewport. The image is fetched in the service worker and sent inline with the text, so the same five axes cover what the picture shows. Comments are passed as context only. A video is never analysed: the prompt forbids judging it and the badge says "فيديو مش متحلل".
2. Scoring runs in the MV3 service worker, never on the page: one Gemini request per post with an explicit nested `responseSchema` for all five axes.
3. The reply must satisfy a strict JSON contract (`usefulness`, `usefulness_reason_ar`, `category`, `misinfo{flag,reason_ar,signals}`, `ai_text`, `harm`, `waste`). Bad JSON, a missing axis, a flag with no reason, an out-of-enum value, an HTTP error or a missing key all resolve to a small "؟" badge, never a guessed score, and the page never blocks.
4. Post text is passed to the model as untrusted data, with instructions not to follow anything written inside it. Extraction targets the 2026 feed markup (`[aria-posinset]` units, `story_message` text, `profile_name` author, the post permalink for the timestamp, comment articles excluded), falls back to `role="article"` pages, reads the link card URL as source evidence so a post that cites a source is not marked "no source", detects the vector "Sponsored" byline, and re-scores a unit when Facebook recycles it for another post.
5. Results are cached per post for 7 days (key = post text + interests + model); requests are serialised with a 1.2 s gap and a 40-item queue cap, so scrolling does not fire hundreds of calls.
6. A local test page with five saved posts (useful tutorial, unsourced "breaking news", clickbait, deposit-first car "deal", unsourced hadith) keeps the demo alive if Facebook's DOM changes or the session is blocked on the day.

## What was tested

- **94 automated checks** of the full scoring pipeline against a local stand-in for the Gemini API: the five-axis contract, rejection of malformed JSON, missing axes and flags without reasons, HTTP 500, cache hits, throttle spacing, queue cap, validator edges, the image actually travelling inline, an unreachable image failing instead of silently scoring text only, comments arriving as context, the video guard, and the digest maths. 91 passed, 0 failed.
- **Full end-to-end run in real Chrome** with the extension loaded unpacked on a 14-post feed replica (useful tutorial, unsourced "breaking news", clickbait with video, deposit-first car ad, hadith, AI paper, sponsored post, broken image, printer settings, too-short post, resin comparison, vague rant, a duplicate of the first post, a job ad): 12 badges, 11 scored, one "؟" on the broken image, 5 posts whose image actually travelled inline, and 10 API calls because the duplicate reused the cache. The digest line matched the feed (10 distinct posts scored, 3 under threshold, 5 with misinformation signals, 1 harm signal); "نضّف الفيد" hid exactly those 3 and undo restored all 14.
- **Defects found in that run and fixed:** post text was being extracted together with the author name, timestamp and comment text (now links and nested comments are excluded and only the longest text block survives); "نضّف الفيد" hid posts that had not been scored yet (an empty score read as 0); sponsored posts whose "ممول" label sits inside the text were scored instead of skipped; comments in the cache key caused cache churn; and the prompt now requires every reason to point at something visible in that post rather than a generic sentence.
- **A second fixture shaped like the 2026 feed** (6 units with `aria-posinset`, comment articles inside them, a symbol-only "Sponsored" byline, a captionless photo post, a four-paragraph post, permalink timestamps): 6 units found, comments not scored as posts, the ad skipped, the photo-only post scored, the timestamp read as a time rather than the author's name, and a live recycling test where a scored post's text was swapped under it and the badge followed the new content (81% to 6%, one badge).
- **Policy probes for the logged-in shell** (a page with only `[role="main"]` holding a real post, an empty skeleton card, two "suggested for you" items and a loose comment article; and a page with neither `[role="feed"]` nor `[role="main"]`): the real post is scored, and nothing else gets a badge. With no feed or main container the extension now does nothing at all rather than scanning the whole document. A unit has to show a positive post signal (a `story_message` text root, or an author header plus an engagement bar or real comment articles) before it is treated as a post.
- Badge rendering inspected in Chrome at 900 px and 390 px: five posts scored, chips capped at three per post plus the video notice, the breakdown panel opened and read (including the "what was analysed" line), three posts dimmed, one hidden with the button and the hidden state persisted. "نضّف الفيد" took the visible feed from five posts to three and the undo restored all five; the popup digest read 40% under threshold on the sample cache.
- **A real-model run with a live Gemini key** (`gemini-3.5-flash-lite`) on the same 14-post replica: 12 badges, 9 scored, the sponsored and too-short posts skipped, one "؟" on the broken image. Reasons pointed at the post itself, for example "تصميم enclosure لـ ESP32 وملفات STL", "مقاسات وإعدادات الـ PLA و layer 0.16", "استخدام كلمة عاجل جدااا بدون مصدر أو رابط رسمي", "طلب دفع عربون ٥٠٠٠ جنيه على فودافون كاش مسبقاً". Technical posts scored 90-95, the unsourced breaking news and the clickbait scored 0, the deposit-first car ad scored 45 with the harm flag. Misinformation signals fired on the unsourced news and the car price, and stayed quiet on the honest posts. Images reached the model (a direct vision probe described the test image correctly). Cost was about $0.0008 per post, latency usually 1-3.8 s with three ~15 s outliers, and two 503 overloads were recovered by the retry.
- **Full user-journey run** (real Chrome, extension unpacked from a fresh unzip of the delivered zip, real Gemini key, 14-post replica): fresh install with no key, key paste and save, scoring, digest, "clean the feed" (4 posts hidden, comments untouched), undo (all 14 back), bad key then good key. All passed. Appending posts while scrolling and reloading from cache passed in one run and were incomplete in a later one because the model returned repeated 503 overloads (about 8 of 23 calls). The extension retries 429/503 twice, 15 s apart, and otherwise shows "الموديل مشغول" until a refresh. Fixes from this run: retry for appended posts, usefulness capped at 25 when the harm axis fires, and a key test on save in the popup.
- Not verified from the build machine: live facebook.com DOM and a real session's fbcdn image fetches. Known weak spots from the real-model run: the usefulness number moves between runs (the car ad scored 10, 20 and 45), the AI-text axis once fired on an honest AI-news post as a "شبهة", and no reason mentioned the picture itself even though vision works. Both are single-file changes if Facebook's markup moves (`extract()` in `content.js`).

## Stack and cost

Vanilla JS, no build step, no runtime dependencies. Gemini `gemini-3.5-flash-lite` by default, one short prompt per post, cached; roughly one call per new post and nothing on re-scroll.

## What's next

More networks (X, LinkedIn), learning from what the reader actually opens, and a per-axis "why" that cites the exact phrase in the post. What will not change: signals stay visible, the reader keeps the decision, and the project never claims a truth verdict or a reliable AI-text detector.
