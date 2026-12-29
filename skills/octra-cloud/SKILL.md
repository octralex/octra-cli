---
name: octra-cloud
description: Read and write encrypted shared contexts and cross-agent handoffs in the private password-protected Octra Agent Cloud.
---

# Octra Private Agent Cloud Skill

Use this skill whenever the user asks to read, update, or hand off shared project context across `claude`, `codex`, `kimi`, and `agy`.

All reads and writes go through the locally unlocked `0600` session socket (`OCTRA_CLOUD_SOCK`) so passwords and private keys never appear in prompts or command arguments.

## Common Commands

Check status and active Circle:

```bash
node __CLOUD_CLI__ status
```

List and read shared encrypted contexts:

```bash
node __CLOUD_CLI__ ctx ls
node __CLOUD_CLI__ ctx get <slot>
```

Publish or update a shared context (with CAS safety):

```bash
node __CLOUD_CLI__ ctx put <slot> --agent kimi --title "<title>" --body "<markdown>"
```

Inspect, claim, checkpoint, create, or complete handoffs:

```bash
node __CLOUD_CLI__ handoff ls --status open
node __CLOUD_CLI__ handoff show <hid>
node __CLOUD_CLI__ handoff claim <hid> --agent kimi --note "starting work"
node __CLOUD_CLI__ handoff note <hid> --agent kimi --body "checkpoint update"
node __CLOUD_CLI__ handoff done <hid> --agent kimi --summary "completed summary"
node __CLOUD_CLI__ handoff new --from kimi --to claude --title "<title>" --summary "<summary>" --next "step 1|step 2" --ctx <slot>
```

Always identify yourself with `--agent kimi` (or `--from kimi`) so cryptographic attribution stays clear across agent lanes.
