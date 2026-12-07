# agent-config

My portable agent config: one repo, installed on every machine.

```
agent-config/
├── AGENTS.md            → symlinked to ~/.pi/agent/AGENTS.md (global instructions)
├── extensions/
│   └── rex-agents/      subagents as pi sessions in Rex tabs (see its README)
└── skills/
    └── succinct-communication/
```

## Install

```sh
git clone git@github.com:deloreyj/agent-config.git ~/code/agent-config
~/code/agent-config/install.sh
```

`install.sh` symlinks `AGENTS.md` and runs `pi install` on the repo (loads all extensions + skills).

## Add config

- Skill → `skills/<name>/SKILL.md`
- Extension → `extensions/<name>/`, then add its entry to `pi.extensions` in `package.json`
