# Agent Note: NOVA desktop workstation

Status: proposed

English | [中文](2026-11-26-nova-workstation.zh.md)

## Problem

The 2.3.1 shell already owns tab restoration, detached windows, a command registry, NOVA model discovery, media jobs and an MCP marketplace. The chat-first start view does not connect these surfaces to a local project. The existing cherry-media protocol serves buffers. Video preview still reads files across IPC. Keeping that path for a multitrack editor would multiply memory use.

## Proposal

**Visual contract.** Retain the solar-orange four-point NovaMark. Canvas #09090B, raised surface #0F1117, solar #FF934F, highlight #FFC384, primary ink #F6F5F4, muted #A5A8B3, hairlines white at 14%. Display 40–64px, heading 24px, body 15px, caption 12px. Use the installed system sans and system monospace for paths and metrics. A single translucent panel layer gets 14px backdrop blur. Keep body text opaque; reserve glow for focus and the launcher mesh. Pointer travel under 4px and 180ms control transitions. Animate transforms and opacity. Respect reduced motion, window visibility and inactive tabs. Reuse the existing Radix-based design package and motion/react. Replace the launcher and primary rail first, migrate app primitives by feature, keep specialist forms and keyboard navigation available.

**Process contract.** The trusted renderer issues typed RPC through the existing preload. Main owns the native picker, per-window project grant, scanner, bounded Git subprocesses and filesystem watcher. A project identifier has no path authority outside its owning window. Invalidate on close or replacement. Scan filenames only, bound visits/depth, skip dependencies, secrets, hidden trees and symlinks. Rank actual catalog entries by declared modality and project evidence. Only compare prices with the same unit. Unknown context, speed and unit prices remain unknown.

| Capability | Main / worker ownership | Renderer contract and release condition |
| --- | --- | --- |
| Assets | Disk-backed scoped asset IDs, MIME validation, streaming HTTP Range via nova-media; retain screenshot buffer protocol | No base64 media in application state, project JSON, or undo history. Owners explicitly grant reads. Revoke on close. |
| Git | Native argv-only Git, optional locks off for reads, bounded output/time, per-project events | Status and branch first. Diff, log, blame are read operations. Any stage, commit, branch creation, checkout, reset, stash or conflict resolution needs a native confirmation tied to repo and arguments. |
| Terminal | Planned PTY host issues project-scoped session ID; fixed working directory, bounded output, kill on close | Terminal write, paste and agent commands require separate approval. No renderer-supplied shell arguments for Git. |
| FFmpeg | System binary first, then userData package keyed by platform, architecture, version and verified hash | Authorize source assets and destination, typed export preset and progress/cancel. No arbitrary filter or executable from a project file. |
| Extensions | Main supervises isolated workers; stdio/SSE MCP transport, timeouts, revoke grants and terminate workers on disable | Manifest scopes for filesystem, network, Git and terminal. Log redacted tool calls. Schema registry shared by Chat, Code and Studio. Legacy presets adapt as data. |
| Planner | Queue owns typed asset references, dependency hashes and credit quotes | Global pause stops new work; explicit cancellation handles active jobs. Report provider-confirmed cost separately from estimates. |

**Directory ownership.** Cross-process contracts in src/shared/types and src/shared/ipc/schemas; trust boundaries in src/main/ipc/handlers; Git and scanner in src/main/services/workstation; startup classification in src/main/core/preboot; navigation in src/renderer/components/layout; project dashboard and recommendation presentation in src/renderer/pages/start. Keep existing feature folders for chat, code, video, audio and marketplace. New capabilities extend those owners.

### IPC contracts by phase

| Request or event | Payload / reply | Authority |
| --- | --- | --- |
| workstation.open / workstation.current | Optional recent picker location → project ID, selected root, bounded file counts, partial flag or null | Phase 1. Native picker creates the grant. Cancellation preserves the active selection. |
| workstation.git / workstation.changed | Project ID → branch, commit and up to 200 staged/working entries. Change event carries the project ID. | Phase 1. Managed owner window only; watcher cleanup on replacement/close. |
| workstation.health / nova.media.catalog_health | OS, GPU compositing flag, system FFmpeg presence; online, cached, offline or unconfigured catalog | Phase 1. Static capability and live connectivity are independent. No inference. |
| nova.media.disk_url | Owned output path → window-scoped nova-media URL or null. GET/HEAD support 200/206/416. | Phase 1. Top frame, owner WebContents, canonical managed videos/speech folder. |
| Planned git and PTY | git_status, git_diff, git_log, git_blame read a grant. git_commit, git_branch, git_checkout, git_reset bind a single-use approval to expected HEAD and arguments. Terminal open/write/resize/close uses an opaque session and bounded output events. | Phase 2. Native confirmation for mutation and terminal input. Expired grants require reselection. |
| Planned render, export and extension host | render.plan returns a DAG hash and quote; render.run accepts the approved hash. render.progress / pause / cancel reference a job ID. export.start takes clip refs, format and destination grant. extension.invoke takes manifest ID, scoped tool name and schema-validated arguments. | Phases 3–4. Main owns reservations, disk caching and cancellation, workers hold short-lived grants. |
| Planned project recommendation and settings | Versioned per-modality rules take file counts, declared capabilities and source-reported unit prices; return ranked IDs and evidence. Settings reference credential handles. | Phase 1 ranks read-only in the renderer. Phase 5 adds editable policies, safeStorage, routing and backup. |

Profile rollout retains the existing SQLite schema for providers, endpoints and conversations. The startup order is reset gate, relocation, staged backup restore, legacy classifier/bridge, then normal database migrations and seeding. An interrupted bridge blocks normal startup. Modern profiles require no copy of sensitive fields. Older v1 conversions may require interacting with the bridge installer. New recent-project data contains paths only and never grants access without a new native confirmation.

### Desktop implementation and runtime distribution

The Code workspace opens files through the existing edit session. The coding model produces unique, bounded before/after ranges for one file. The user accepts each range against the reviewed draft. Git MCP binds to the server-owned user workspace. Commit and branch tools recheck their snapshot after native confirmation.

Studio saves structured node and clip references in the current project and serves media from managed disk assets. The render queue in the rail lists jobs across projects owned by the current window. Home suspends its ambient animation and health polling when another tab is active.

Timeline export searches the system for FFmpeg first. The optional download uses the macOS arm64, macOS x64 or Windows x64 wheel from imageio-ffmpeg 0.8.1. It verifies the compressed archive, checks the exact binary entry and its own SHA-256, then runs the binary to obtain its license before making it available. Runtime files live under the current profile. The correct artifact and both hashes are pinned in `src/main/services/studio/ffmpegArtifacts.json`. [Published distributions](https://pypi.org/project/imageio-ffmpeg/0.8.1/) and [FFmpeg licensing](https://ffmpeg.org/legal.html).

## Alternatives considered

A second BrowserWindow, separate renderer SPA or second database would break tab and profile continuity. Keep existing SQLite migrations and the legacy bridge. Profiles already on 2.3.1 retain provider keys, custom endpoints and conversations in their authoritative tables. Earlier incompatible profiles must pass the existing bridge before a fresh shell opens.

## Acceptance criteria

| Phase | Deliverable and exit gate |
| --- | --- |
| 1 | Dashboard, five workspace links, live read-only Git status and project recommendations. Check a real temporary repository, profile migration fixtures, reduced motion and packaged navigation. Run pnpm typecheck and pnpm build. |
| 2 | Chat arena, forks, sandboxed interactive artifacts, hybrid local retrieval with citations and opt-in cross-chat memory. Code adds editor, approved hunk edits, preview, PTY, line staging, branches, history graph, stash and conflict resolution. Verify two-window isolation, approval refusal and stale HEAD conflicts. Typecheck and build. |
| 3 | Typed infinite canvas with text, image, video, audio, mask, camera and style ports. Image generation/edit, mask, upscale, pose/depth and comparison; video generation, first/last frame, restyle, motion, interpolation and lip sync; TTS, music, SFX, stems, prompt, seeds and routing. Cache DAG results by inputs and model/version, cap concurrent jobs, price each node, pause globally. NLE with video, B-roll, voice, BGM, trim, split, speed and crossfade; FFmpeg MP4/MOV/ProRes and portrait/square/landscape. Cast bible, script import and contextual copilot. Verify Range reads, export fixtures, cache invalidation and LOD below 30%. Typecheck and build. |
| 4 | Full-duplex voice with interruptible VAD, waveforms, opt-in camera/screen, consent for cloning, dialogue voices and batch transcription. Extension host and inspector with permission revocation, legacy adapter and marketplace. Test device loss, sandbox limits and concurrent workers. Typecheck and build. |
| 5 | Searchable control center for routing and installed providers, per-modality defaults and recommendation rules, project storage/SQLite backup/cache, GPU/workers/proxies, extension/Git approvals, appearance/keybindings/safeStorage. Verify real capability discovery for each cloud/local runtime and fallback, profile rollback, accessibility and macOS/Windows packages. Typecheck and build. |

- AC1 — Selecting a repository updates the displayed branch and changed files, and opening a new tab shows Mission Control. (verification: Electron)
- AC2 — A media range returns only the requested bytes and becomes unreadable after revocation. (verification: unit)
- AC3 — A legacy profile requiring conversion cannot open a newly seeded workspace. (verification: unit)

## Risks

Tree invalidations can be noisy or missed on a network filesystem; debounce and offer manual refresh. A model's modality is evidence of compatibility, not a latency benchmark. A provider may change pricing after discovery. Existing media pages must move off IPC byte payloads before handling long or high-resolution assets. Keep the new graph and timeline disk-backed from their first implementation.
