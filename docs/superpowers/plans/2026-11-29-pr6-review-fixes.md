# PR6 Review Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Resolve every maintainer finding in jghwang2/tabby-agentdeck#6 without regressing genuine CLI handoff or the installed Dock behavior.

**Architecture:** Use structured process snapshots and executable-aware identity matching for detection; scope approval release to its owning agent/session generation. Keep durable receiver ACK semantics while adding a POSIX external-terminal path. Preserve Windows security descriptors with tested atomic installer writes. Restore the complete PR verification gate before integration.

**Tech Stack:** TypeScript 4.9, Node 24, Python 3, PowerShell/Windows ACLs, GitHub Actions, webpack.

**Spec:** https://github.com/jghwang2/tabby-agentdeck/pull/6#issuecomment-7252423531

## Global Constraints

- Test first: every behavior fix has a regression that fails on `222d87e` before implementation.
- Nested delegates never replace a live outer CLI; a real top-level CLI replaces an exited parent.
- Never match an agent from an ordinary argv path alone.
- Never alter AGY permission policy or enable automatic approval.
- Durable receiver ACK means persisted acceptance, not applied status; do not drop replayable events silently.
- Preserve unrelated hook settings and the AgentDeck group's `enabled:false` on reinstall.
- Do not build into the installed Tabby plugin until staging and isolated verification pass.

### Task 1: Restore Verification and Portable Package Test

**Files:** `.github/workflows/{ci,account-files}.yml`, `test/packageContents.test.cjs`, `package.json`.

- [x] Restore the three-OS PR matrix and both account-file checks.
- [x] Add a failing process-spawn fixture proving startup errors are reported.
- [x] Invoke npm through `process.execPath` and `process.env.npm_execpath`, with a standalone fallback.
- [x] Run package, account-file, and typecheck tests.

### Task 2: Structured, Shared Process Detection

**Files:** `src/{processTree,agents,deck.service}.ts`, `test/{agentSwitch.test.cjs,agents.test.js}`.

**Interfaces:** process-table provider shares one parsed OS snapshot/in-flight query per reconciliation generation; pure per-root BFS remains synchronous.

- [x] Add failing argv negative cases and real executable/Node-entry positive cases.
- [x] Add failing service-level nested Claude and nested AGY cases, plus AGY nested below another parent.
- [x] Add independent parent-exit genuine-switch cases for AGY, Claude, and Codex.
- [x] Add a five-root/one-OS-query test with generation refresh and failure retry.
- [x] Implement executable/known-entry matching and shared snapshot/single-flight.
- [x] Revalidate captured hook ownership after every await before clearing parent or status.

### Task 3: Approval Ownership Across Handoff

**Files:** `src/{detect,deck.service,notify.service}.ts`, `test/{agyProfile.test.cjs,agentSwitch.test.cjs}`.

- [x] Add the exact same-root AGY waiting -> handoff -> Claude waiting -> two output-pass sequence.
- [x] Add a deferred process-query race where Claude arrives before the old probe completes.
- [x] Preserve a control proving a current AGY footer still releases current AGY approval.
- [x] Clear stale approval sources on handoff and reject obsolete probe side effects.

### Task 4: POSIX External Receiver

**Files:** `receiver/dispatcher.cjs` and receiver modules/tests owned by the receiver worker; no shared package.json edits.

- [x] Add failing POSIX no-tab Stop tests proving no PowerShell spawn and no tight retry loop.
- [x] Produce equivalent pids/identityRequired/status output using the original event PID and POSIX ancestry.
- [x] Preserve durable ACK/replay, add diagnostics and retry backoff, and never bind an unmatched event to the active tab.
- [x] Retain Windows PowerShell parity and run focused receiver/backlog tests.

### Task 5: Safe AGY Hook Installation

**Files:** `scripts/agentdeck-agy-setup.py`, `test/agyHooks.test.cjs`, installer-specific tests owned by the installer worker.

- [x] Add failing own-group `enabled:false` preservation and interrupted-write recovery tests.
- [x] Implement ACL-preserving unique backups and atomic valid-config replacement/rollback.
- [x] Add Windows tests comparing restrictive source/backup/final ACL SDDL and interruption safety.
- [x] Preserve POSIX modes, unrelated groups, idempotence, and temporary-file cleanup.

### Task 6: Integration and Evidence

**Files:** `package.json`, PR body; only the primary agent integrates and commits.

- [x] Run focused red/green evidence, `npm test`, `npm run typecheck`, `npm run build`, and `npm pack --dry-run`.
- [x] Run account checks and isolated Tabby handoff/approval/Dock regressions.
- [ ] Require Windows CI to complete test, build, and package dry-run; inspect all maintainer findings against the final diff.
- [ ] Review, commit, push the existing branch, and update PR #6 with evidence.
