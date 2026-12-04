# Reely AI — Video Feature: Master Prompt for Gemini

## How to use this file (for Shey, not for Gemini)

1. Open your Gemini coding session with the Reely AI codebase loaded.
2. Paste **PART A (Master Context)** once at the start of every new session.
3. Then paste **one phase from PART B at a time**, starting with Phase 0. Do not paste the next phase until the previous one is tested and working.
4. Prices and model IDs below are from December 2026 research. Gemini is told to read them from admin settings, never hard-code them. Check each model's fal page before going live.

---

# PART A — MASTER CONTEXT (paste first, every session)

You are a senior full-stack engineer working on **Reely AI**, an existing app (React + TypeScript frontend, Node/Express + SQLite backend, ffmpeg renderer, fal.ai and Gemini providers). The owner resells credits to end users, so **correctness, cost control and profit margin are as important as features**. The app must work reliably and never lose or double-charge a user's credits.

## Working rules

1. **Read before you write.** Before changing anything, inspect the real code and report what you found. Do not assume file names or function names from this prompt; they are hints. Likely relevant files: `src/shared/credits.ts`, `src/shared/types.ts`, `src/shared/lipsyncModels.ts`, `src/components/CreateWizard.tsx`, `src/components/PromptComposer.tsx`, `src/components/TalkingAvatarStudioView.tsx`, `src/components/ReelStudioView.tsx`, `server.ts`, `server/db.ts`, `server/gemini.ts`, `server/imageGen.ts`, `server/pipeline.ts`, `server/renderer.ts`, `server/limiter.ts`, `server/jobEvents.ts`, `server/lipsync/falProvider.ts`, `server/lipsync/safety.ts`, `.env.example`.
2. **Do not break existing features.** Reels and talking avatars must keep working exactly as before unless a phase says otherwise. Reuse existing patterns (the fal queue provider, credit reservation and refund-to-original-lots, job events, the limiter, admin cost settings, the style and character systems) instead of inventing parallel ones.
3. **Work one phase at a time.** Implement only the phase I give you. When finished, stop and report: files changed, new settings, how to test, anything uncertain. Do not start the next phase.
4. **Never hard-code prices, model IDs, margins or exchange rates in logic.** They live in admin-editable settings with sensible defaults. Read the credit value (XAF per credit) and the USD to XAF rate from the existing settings.
5. **Money safety.** Every paid action: quote first, reserve credits before calling a provider, refund only what was not delivered, make refunds idempotent, log actual provider cost against credits charged. Add tests for the pricing math and for refund edge cases.
6. **Keep secrets server-side.** No provider keys in the browser. Moderate prompts and uploaded images using the existing safety approach (reuse the consent and safety checks from lip-sync for any real-person photo).
7. If anything in this prompt conflicts with what you find in the code, **stop and ask me** instead of guessing.
8. **Report first, then edit.** At the start of each phase, reply with a short plan: the files you will change, what you found in the code, and any risks. Wait for my "go" before editing. At the end of the phase, give a **handoff summary** (files changed, new settings, tests run, open issues) that I can paste into the next session.
9. **Feature flag.** Everything video-related stays hidden behind an admin setting `video_enabled` (default off, visible to admins only) until I switch it on for users.

## Locked product decisions

**Models kept as they are today:** scripts and prompt enhancement use Gemini 4 Hydrogen (existing fallback chain stays). Image generation stays on the existing Gemini image models (default image model, plus the pro and nano-banana models used for style covers). Do not swap them. Always use the **paid** Gemini API for user traffic, never a free API tier. Free-tier users get Hydrogen with a low reasoning budget and monthly caps on scripts and enhancements. Pro-tier users may use Gemini 4 Carbon for long, complex projects. Show free users a clear notice: *"Free plan uses a lightweight scripting model. Upgrade for more powerful, advanced-reasoning models."*

**Video models (audio-capable only).** Only models that generate native audio are allowed. Silent models are excluded.

| Tier | Model (fal endpoint, verify on fal before use) | Wholesale (approx.) | Target margin | Credits/sec (approx.) |
|---|---|---|---|---|
| Lite (free + entry) | Veo 3.1 Lite, 720p with audio: `fal-ai/veo3.1/lite` and `fal-ai/veo3.1/lite/image-to-video` | $0.05/s | 3.0x | ~26 |
| Standard | Gemini Omni Flash 1.2, 720p: `google/gemini-omni-flash/v1.2/text-to-video`, `.../image-to-video`, `.../extend` | ~$0.09/s incl. input tokens | 2.5x | ~39 |
| Pro | Gemini Omni Flash 1.2, 1080p | ~$0.13/s incl. input tokens | 2.2x | ~49 |

- Veo 3.1 Lite makes 4, 6 or 8 second clips. Omni makes 3 to 15 second clips per call; extension can continue a clip up to 30 seconds total.
- **Not included for now:** Kling 2.5 Turbo (silent), Veo 3.1 Fast and Standard (possible retirement), MiniMax. Design the provider layer so a model can be added later by adding a config entry.
- **Credits per second formula:** `ceil(wholesale_usd_per_sec * margin / (credit_value_xaf / usd_to_xaf))`. The admin edits wholesale cost and margin; the price updates automatically. Enforce a **minimum margin of 1.8x** when saving settings (reject lower values). Add a small safety buffer for failed or retried calls.
- Both vertical (9:16) and horizontal (16:9) are required on every tier.

**Durations.**
- Reels: minimum 15 seconds. Video: minimum 10 seconds. Launch maximum for video: **180 seconds**, stored as an admin setting that can later be raised toward 900 seconds.
- The user types seconds (also accept `m:ss`). No more 2-minute minimum.
- Long videos are built **invisibly** by planning scenes of at most 15 seconds each, so every join lands on a natural scene change. Within one scene longer than 15 seconds, use the extension endpoint (Omni) or chain clips from the previous clip's last frame. For Veo Lite, chain 4 to 8 second clips.
- **Bill by actual billed clip seconds** (round durations up to whole clips) at the tier's per-second rate times the final length. A 15-minute video simply costs 60 times a 15-second clip at the same margin.
- Persist every finished clip. If one clip fails, retry it, then resume from the failed clip instead of restarting. Refund only undelivered clips. The user sees honest progress ("scene 3 of 12"), a price quote before generating, and a per-scene regenerate button (regeneration costs credits).
- Limit concurrent jobs per user and add a per-project spend cap.

**Hybrid mode is the default.** Only key scenes get AI video; the rest use the existing animated-image pipeline. Admin setting `animated_fraction`, default 0.33. Full AI video for every scene is an option at the full price.

**Free tier.** Free accounts use the Lite model only: by default one 4-second 720p clip per account per month, watermarked, lower queue priority. Add a **global monthly free-tier budget in USD** (admin setting); when exhausted, free generations pause until next month. Add abuse protection: verified email or phone, disposable-email blocking, per-IP and per-device limits. Paid models unlock automatically when the user upgrades (a plan check in the provider router). Define "free" and "paid" using the app's existing logic (for example the existing distinction between free credits and purchased credits). Inspect the code and tell me how you will define it before building the router.

**Audio extras.**
- Narration keeps using the existing Gemini TTS.
- **Premium voice (optional add-on):** ElevenLabs Eleven v3 via fal (`fal-ai/elevenlabs/tts/eleven-v3`, about $0.10 per 1,000 characters, price at about 3x, roughly 51 credits per minute of speech). Purpose: African accents and languages. Build it behind a feature flag. Before enabling, verify whether fal exposes the African-accent voices and check ElevenLabs commercial terms. Do not advertise specific dialects until tested with native speakers.
- **Sound effects (optional add-on):** ElevenLabs sound effects via fal (`fal-ai/elevenlabs/sound-effects/v2`, about $0.002 per second of effect). Price about 1.5 credits per second with a 10-credit minimum. The script step adds a short `sfx_prompt` per scene; the user gets a "Sound effects" toggle; effects are mixed under narration by the ffmpeg renderer.
- **Background music: NOT built now.** Only add this commented note to `.env.example`:

```
# FUTURE IDEA (not built yet): AI background music for story/psychology videos
# Candidate: ACE-Step on fal (fal-ai/ace-step/prompt-to-audio), ~$0.0002/s wholesale (Dec 2026)
# Plan: optional add-on priced per second with margin; add a cost key (e.g. API_COST_MUSIC_PER_SEC_USD) when built
```

---

# PART B — PHASES (paste one at a time)

## Phase 0 — Fix the duration input (seconds instead of minutes)

**Problem:** users can only create reels from 2 minutes. Typing 15 or 30 seconds is impossible.

**Do:**
1. Search the whole repo for every use of `MIN_DURATION_MINUTES`, `MAX_DURATION_MINUTES`, `SLIDER_MAX_DURATION_MINUTES`, `max_duration_minutes` and any `< 2` minute checks (known places: `src/shared/credits.ts`, `src/components/CreateWizard.tsx`, `server/db.ts`). List them all before editing.
2. Move to a seconds-based model: `MIN_DURATION_SECONDS = 15` for reels, with max read from the existing admin setting (convert it consistently). Keep old settings working with a safe migration.
3. In the wizard, let the user type seconds (accept `m:ss` too), with a slider or presets (15s, 30s, 45s, 1m, 2m...). Show clear validation messages for below-minimum and above-maximum.
4. Update server-side clamping and quote functions so a 15-second reel is priced and generated correctly. Confirm scene count, scene length, captions and voice timing behave at 15, 30 and 45 seconds (the scene logic may already floor at 15 seconds; verify).
5. Do not change behavior for 2 minutes and above.

**Accept when:** a user can enter 15, 30 and 45 seconds, the quote is correct, the generated reel matches the requested length within a small tolerance, and a 2+ minute reel behaves exactly as before. Add tests for the quote and clamp functions. Then stop and report.

## Phase 1 — Pricing and cost foundation for video

**Do:**
1. Add admin settings: per-model wholesale cost, per-tier margin, minimum margin guard (1.8x), `animated_fraction`, `max_video_duration_seconds` (default 180), free-tier monthly budget in USD, free-tier clip limits, SFX and premium-voice costs.
2. Add `quoteVideo(...)` in the shared credits module: inputs are tier, final duration, hybrid or full mode, orientation, SFX on or off, premium voice on or off. It returns an itemized breakdown (video seconds billed after rounding to clips, existing script/image/voice/render charges, add-ons) in credits and XAF. Never double count keyframe images for text-to-video.
3. Add a cost ledger: for every provider call, store the estimated wholesale USD and the credits charged, so the admin can see margin per video.
4. Extend the existing admin cost view to show video margin, and add a low-fal-balance alert hook if the existing code has one.
5. Add the new keys to `.env.example`, including the commented music note from PART A.
6. Unit tests: prices at 10s, 15s, 30s, 60s, 180s for each tier, rounding to clips, margin guard rejection, hybrid vs full.

Stop and report with a table of example quotes.

## Phase 2 — Video providers and generation pipeline (no new UI yet)

**Do:**
1. Create a provider adapter layer for video, modeled on the existing lip-sync fal provider: submit to queue, poll or webhook, download result, store the file. One adapter config entry per model; read each model's input schema from its fal page (duration, resolution, aspect ratio, audio, reference images, extend).
2. Implement text-to-video and image-to-video for Lite (Veo 3.1 Lite) and Standard/Pro (Omni 1.2 Flash), vertical and horizontal.
3. Implement the clip planner: split a script into scenes of at most 15 seconds, use extension or last-frame chaining where a scene runs long, and chain Veo Lite clips for longer scenes.
4. Implement the job flow: quote, reserve credits, per-clip status, checkpointing, resume after failure, per-clip refunds, idempotency, progress through the existing job events, concurrency limits per user, per-project spend cap.
5. Stitch clips with the existing ffmpeg renderer, keep native audio, add the watermark for free-tier output.
6. Add a free-tier router: free accounts can only use Lite, enforce per-account limits and the global monthly free budget.

Test with mocked provider responses (success, timeout, one failed clip, duplicate callbacks). Stop and report.

## Phase 3 — Video Studio UI

**Do:**
1. Add a new project kind `video` and a separate "Video" studio (a new view like the reel and avatar studios), reachable from the main navigation.
2. Reuse the existing `PromptComposer` so the studio has the same prompt box with image and file upload, microphone dictation with the transcribe fallback, and the AI prompt enhancer.
3. Controls: orientation (vertical or horizontal), tier selector (Lite, Standard, Pro) with plain-language descriptions, duration input in seconds (accepts `m:ss`), hybrid or full mode, text-to-video or image-to-video (uploaded image as the first frame), SFX toggle, premium voice toggle (hidden until the feature flag is on).
4. Show the itemized quote before generating, a disabled generate button with a clear reason if credits are insufficient, live progress ("scene 3 of 12"), and per-scene preview, regenerate and delete.
5. Free-user notices: lightweight scripting model notice, monthly free allowance remaining, and an upgrade prompt.
6. Mobile-first layout; match the existing design system.

Stop and report with screenshots or a test checklist.

## Phase 4 — Story mode: styles, characters, consistency

**Do:**
1. Let the Video studio use the platform's existing visual styles and characters. The script step (Gemini) writes the full script, then per-scene prompts that are locked to the chosen style, plus an `sfx_prompt` per scene.
2. For each scene: generate a keyframe image with the existing image pipeline using the style and the character's master image as reference, then animate it with image-to-video. For Omni, also pass the character reference images to every clip.
3. Between scenes, optionally seed the next clip from the previous clip's last frame so the same character and setting persist.
4. Add a "recurring character" option for multi-scene stories and a per-scene regenerate button that keeps the character reference.
5. Be honest in the UI: consistency is strong but not perfect; regeneration costs credits.

Stop and report.

## Phase 5 — Premium voice and sound effects add-ons

**Do:** implement the ElevenLabs Eleven v3 premium voice (feature flagged, voice selection with accent and language labels) and the ElevenLabs sound-effects add-on exactly as described in PART A, priced through `quoteVideo`. Also apply them to the existing animated-image reels, not only the new Video studio. Do not implement background music.

Stop and report, including what must be verified manually (voice availability through fal, commercial terms).

## Phase 6 — Documentary mode (later, only when I ask)

Design only for now, then implement when I say so:
- A "documentary" project type with chapter structure, narration pacing rules and a style recipe built from traits (narrated, stylized animated look with maps, timelines and figures), not by copying any specific channel.
- Each scene gets a source type: AI-generated animation, public-domain archival footage, public-domain image with slow-motion effect, or a map or graphic.
- **Real footage only from licensed sources through their official APIs** (for example Pexels, Pixabay, Wikimedia Commons, Internet Archive public-domain collections, NASA). No scraping of arbitrary websites. Store the licence and attribution for every clip and add credits to the output where required.
- Historical scripts must be grounded in web research, list their sources, run a fact-check pass, and let the user review the script before any video credits are spent. Label AI recreations of real people or events clearly.
