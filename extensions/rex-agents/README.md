# pi-rex-agents

Pi subagents that run as real pi sessions in Rex tabs, organised by workstream.

A subagent is not hidden inside its parent: it is a standard pi in its own tab. You can watch it,
type to it, and it keeps running if the parent restarts.

## Layout

- **Hub session** (label `Hub`): one tab per workstream, each running that workstream's lead agent.
- **Workstream session** (labelled with the workstream's name): the lead's subagents, one tab each.

Subagents always open in the Rex session whose label matches the label of the tab the parent pi runs
in. If no session has that label, the first `Agent` call creates it, with the subagent as its first
tab. A lead tab is labelled with its workstream's name, so its subagents land in the workstream
session, and this holds however the lead's pi was started (`/ws open`, a plain `pi`, `pi -c`).
Renaming a tab sends its later subagents to the session with the new label. If several sessions
share the label, `Agent` fails and asks you to rename the extras.

## Commands

| Command | Effect |
|---|---|
| `/ws open <name> [directory]` | Open a workstream: a lead tab in the hub, and a Rex session for its subagents. An existing session with that label is adopted. |
| `/ws close <name>` | After confirmation, close the lead tab and end the workstream's Rex session. |
| `/ws` | List open workstreams. |
| `/agents` | List this session's subagents and select one's tab. |

Quote names that contain spaces: `/ws open "Side Project" ~/code/side-project`.

## Tools given to the model

| Tool | Effect |
|---|---|
| `Agent` | Start a subagent in a new tab. Background by default; `run_in_background: false` waits for the result. |
| `steer_subagent` | Message a subagent. A finished one starts a new run with its context intact. |
| `get_subagent_result` | Re-read a result, or wait for the current run. |
| `close_subagent` | Close the subagent's tab. |

`Agent` passes `model`, `thinking`, `tools` and `exclude_tools` straight to pi's own launch flags
(`--model`, `--thinking`, `--tools`, `--exclude-tools`). For read-only work, use
`exclude_tools: "edit,write"`.

Results arrive in the parent as `<subagent-result>` messages, marked `completed`, `aborted` or
`error` (the model request failed).

## When a subagent needs you

A subagent that stops on a prompt in its tab cannot continue until you answer there. Pi reports
that to Rex, which shows it on the pane and raises a desktop notification. The parent reads the
same status: its subagent list shows the agent as waiting for you, and its model is told so it can
raise it. A headless parent (`pi -p`) waiting on such a subagent stops waiting and reports it.

The parent is also told when a tab closes, or its pi exits, before the run finishes.

## Settings

`~/.pi/agent/rex-agents.json`, all optional:

```json
{
  "hubLabel": "Hub",
  "saveSubagentSessions": true
}
```

`saveSubagentSessions: false` starts subagents with `--no-session`: their conversations are kept in
memory only and are lost when the tab closes. By default each is saved as a normal pi session.

## Install

Requires pi running inside a Rex terminal.

```sh
pi install git:github.com/deloreyj/agent-config
```

Or clone it and install the local path with `pi install ./agent-config`. Then restart pi or run `/reload`.

To try a checkout without installing, start pi with the extension and tell it to pass itself to the tabs it opens:

```sh
PI_REX_AGENTS_DEV=$PWD/extensions/rex-agents/src/index.ts pi -e ./extensions/rex-agents/src/index.ts
```

## How it works

- **Rex is the source of truth for state.** Pi reports working, blocked, done and error for its pane;
  the parent follows `rex events` for the sessions holding its subagents, and learns from the same
  stream when a pane closes.
- **A Unix socket carries what Rex cannot:** each run's final answer in, and follow-up messages out.
  The parent listens on one socket per pi session in the per-user temp directory (`$TMPDIR/pi-rex/`),
  created on the first `Agent` call and removed when the session shuts down. Sockets left by a pi that
  was killed are removed the next time any parent starts listening.
- **Memory lives in pi's own sessions.** The parent logs which subagents it started and which runs it
  has reported; a worker logs each run's answer. After a restart or reload the parent rebuilds its
  list from that log, asks Rex which tabs still exist, and workers reconnect and resend their latest
  answer. Nothing else is written to disk.
- **Workstreams are read from Rex:** a workstream is a hub tab and a session that share a label.
  `Agent` finds its session the same way, from its own pane's tab (`REX_SESSION` and `REX_BLOCK`),
  so no environment variable has to survive a restart.

## Not done

- Git worktree isolation per subagent.
- Nested subagents: a worker cannot start its own.
- A headless parent (`pi -p`) does not wait for background subagents.
- Pi's project trust prompt appears before pi reports any status, so a subagent started in a
  directory pi has not trusted shows as "starting" until you answer it in its tab.

## License

MIT
