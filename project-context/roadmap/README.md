# Roadmap Route

## TL;DR
- Roadmap tracks planned and completed work organized by phase and milestone using checkbox notation.
- Use - [ ] for planned or in-progress items and - [x] for completed items in every phase.
- Phases are ordered chronologically: completed phases first, then active, then future phases.
- Key file: project-context/roadmap/README.md

This route documents August's planned and completed milestones, features, and release phases.

## Purpose

Track and communicate project progress. Gives AI agents and team members a single source of truth for what has shipped, what is in progress, and what is planned.

## Core Concepts

- Phase: a named grouping of related milestones (e.g., "MVP Foundation", "Beta").
- Milestone: a significant deliverable within a phase with a clear done state.
- Item: a specific feature, fix, or improvement — always expressed as a checkbox line.

## Invariants

- Every item uses checkbox format: - [ ] planned, - [x] completed. No plain bullet items.
- Completed items are never deleted; they serve as a permanent completion log.
- Phases are sorted chronologically: oldest/completed phases at the top, future phases at the bottom.
- Each item is a single actionable unit — compound items must be split into separate lines.

## Route-Specific Constraints

- Item format: - [ ] Feature name — brief description (why it matters or what it unlocks)
- Completed item format: - [x] Feature name — brief description
- Phase heading format: ## Phase Name
- Each phase opens with a one-sentence description of its goal before listing items.
- Speculative or wish-list items belong in a ## Backlog section, not in versioned phases.
- Phase naming uses milestone names (MVP, Beta, GA) since August is not yet versioned.

## MVP Foundation

Stand up the core web app skeleton and auth so the AI-driven features have a place to plug in.

- [x] PraxisOS project scaffolding — context-router, project-context, and task board initialized.
- [x] React frontend skeleton — base app shell with Vite, routing, session list, upload, transcript viewer.
- [x] Node.js/Express API skeleton — base server, session CRUD, health check, file upload endpoint.
- [x] Electron desktop shell — embedded server, tray, global hotkey, notifications, electron-builder installers, GitHub Releases auto-update (AUG-114).
- [ ] Auth route — manager account creation and login.

## MVP Core Features

Ship the three pillars of the product so managers get real time savings.

- [ ] Meeting transcription — upload or connect a recorded meeting and produce a transcript and structured notes.
- [ ] Video processing — ingest a recorded video and surface a summary or key moments.
- [ ] Photo screening — upload a batch of photos and surface the relevant ones.
- [ ] Self-hosted AI inference pipeline — deploy and wire up the open-source models backing all three features.

## Rodion feedback (Nov 2026)

Turn the 1–2 Nov 2026 user feedback (@docs/feedback/2026-11-rodion-feedback.md) into agreed work: every item starts as a research task, and a research task closes only when an agreed implementation task is created — its ID is then appended to the item line as "→ impl AUG-NNN". UI items are agreed on a self-contained HTML mockup in docs/mockups/AUG-NNN/, and the implementation task links the chosen variant.

### M1 Quick fixes

- [x] z-index overlap on Recording completed screen — Copy/Export menus are covered; research AUG-170 → impl AUG-180.
- [ ] Remember Praxis projects picked by folder — no re-picking the path in Send to Praxis; research AUG-171 → impl AUG-192 (Recent picked folders, max 5, server pref; option C of @docs/mockups/AUG-171/send-to-praxis.html).
- [x] Resizable Default Prompt field — see the whole prompt while editing; research AUG-172 (decision B + C: fill the pane + Expand to full-window editor), implementation AUG-191.
- [x] Split Online text correction toggle — live line correction and live action items on separate checkboxes; research AUG-173 → impl AUG-190 (Option A: two child checkboxes under the Groq consent toggle; implemented, manual live check passed 2026-11-04). Both checkboxes were removed together with Groq in AUG-220.

### M2 Live session control

- [x] Mic mute/unmute during a meeting — keep office noise out of the transcript without stopping recording; research AUG-174 → impl AUG-181 (macOS check pending in a release build).
- [x] Live mode Copy & Clear / Clear + clear confirmation + Stop Live protection — manage the live window without accidental loss; research AUG-175 → impl AUG-182 (one stop mechanic: every Stop Live Text / End Meeting control is a 1.5 s hold, incl. Ghost; wired Skip Clear Confirmation; Windows check passed, macOS pending).
- [x] Ghost Mode free X/Y drag + Stop Meeting protection — place the overlay anywhere, no accidental stop; research AUG-176 → impl AUG-187 (A magnetic edges, caption width resize, position in window-state.json; stop protection done in AUG-182: hold-to-stop END MEETING in Ghost Caption and Ghost Coin); Windows verified 2026-11-04, macOS pending in a release build.
- [x] Post-100% processing spinner — show the job is still running after the progress bar ends; research AUG-177 → impl AUG-189 (Variant B tick sweep + server stage label inside the ring after a 2 s 00:00:00 hold, «Almost done! Just a second more...» banner; mockup docs/mockups/AUG-177/processing-spinner.html; manual Windows run and macOS check pending in a release build).

### M3 Compact Mode

- [ ] Compact Mode daily-use controls — add the buttons that make Compact Mode usable every day; research AUG-178 → impl AUG-188 (in-place widget switch, Start Live Text again, Ghost Caption copy + text size/opacity, Dock Square pause, action items → Praxis via the modal; mockup docs/mockups/AUG-178/compact-controls.html).

### M4 AI assistants (Praxis deep integration)

- [ ] Meeting Copilot — live transcript → Praxis context hints; research AUG-193 → AUG-196 decision 2026-11-05: four modes Off / Local hints / Claude explains (recommended) / Always-on Claude, default Off, choosing a Claude mode is the consent, model Haiku/Sonnet/Opus (Sonnet default, switchable in the meeting), own copilot child separate from the chat, compact A3 drawer + B3 floating card, superseded by AUG-195 (COPILOT column, separate Copilot compact window) (@docs/mockups/AUG-196/copilot-hints.html, @docs/mockups/AUG-196/compact-assistant.html, @docs/mockups/AUG-196/findings.md) → impl AUG-197 (after AUG-198 and AUG-199).
- [ ] Active project session — Claude Code chat bound to a Praxis project during the meeting, adds action items and creates tasks; research AUG-193 → decision 2026-11-05: persistent stream-json `claude -p` child under the user's Claude Code login (no API key), → AUG-195 (decision 2026-11-06, verified on Windows with no API key: side-by-side Action items / Copilot / Assistant columns instead of the overlay, separate non-overlapping compact windows, no money in the panel, → Praxis task through Claude with direct fallback; @docs/mockups/AUG-195/assistant-overlay.html, @docs/mockups/AUG-195/findings.md) → impl AUG-199 (after AUG-198, before AUG-197).
- [ ] Settings → AI assistants tab — Status section (Claude Code + PraxisOS), four-mode copilot list, Active session toggle with a consent; research AUG-193 → decision 2026-11-05: Option A, Sonnet default → AUG-194 final mockup + spec (decision 2026-11-06: No limit option, 680 px card, Claude modes disabled-but-visible) → impl AUG-198.

## Backlog

Items not yet assigned to a phase.

- [ ] Team/workspace support for multiple managers sharing meetings and content.
- [x] Notifications when transcription completes — native desktop notifications in the Electron shell (AUG-114); video/photo pending.
- [ ] Usage analytics dashboard for managers.
- [ ] Action item context — every action item shows a one-sentence summary, the source quote, who said it and when, and jumps to the transcript line; research AUG-211 (decision 2026-11-16: context written in the extraction call, quote saved with the item; @docs/mockups/AUG-211/action-item-context.html, @docs/mockups/AUG-211/findings.md) → impl AUG-213 (server) → AUG-214 (client).
- [ ] Play audio from an action item's moment — audio route and player in TranscriptView; research AUG-211 → impl AUG-215 (after AUG-214, low priority).
- [x] Compact Mode on recording — Settings → Compact mode; Variant A (Dock Strip / Dock Square, same window) and Variant B (Ghost Caption / Ghost Coin, ghost overlay with August in the tray); designed in AUG-155, implemented in AUG-156 (interactive verification on Windows and macOS pending).
