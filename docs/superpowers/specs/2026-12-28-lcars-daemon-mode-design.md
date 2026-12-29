# `lcars` daemon mode: start the events agent when it is needed

Status: phase 1 approved 2026-12-28; phase 2 waits until a machine outside Homelab needs it. It assumes the events agent is part of the main `lcars` bundle ([#4570](https://github.com/jlapenna/agent-lcars/pull/4570)). When it is built, the contract moves into the [events agent section of the telemetry-watcher README](../../../apps/telemetry-watcher/README.md#event-delivery-agent-lcars-events-agent) and this file stays as the record of why.

## Summary

`lcars events agent` is already a per-host daemon: it holds the host's event stream and answers `lcars watch`, `watches` and `unwatch` on a local socket. Today it runs only where Homelab installed it as a service. Without it, `lcars watch` fails with "the LCARS events agent is not running on this host".

With this change, a command that needs the agent starts it and carries on. systemd runs it and guarantees that there is only one.

**Who gains from it.** Homelab's playbook covers all five of Joe's hosts, and installs the key and the service together. So on those hosts the gain is small: `lcars watch` can start a service that is stopped. The larger gain is for a machine that has `lcars` and a key but no Homelab service, and there is none today. The [phases](#phases) are ordered so the useful part ships first and the rest can be dropped.

## Goals

- `lcars watch` works on any host that has a key, without a separate install step.
- There is never more than one agent per user on a host.
- An agent started this way keeps running after the terminal or agent session that started it ends.
- Homelab can install its service later and take over cleanly.
- No agent hook gets slower or fails because of this.

## Not goals

- **Faster commands.** Each command would still start Node and load `lcars`. See [Running commands inside the daemon](#running-commands-inside-the-daemon).
- **Creating keys.** A host still needs its own `agent-events-<host>` key and Pub/Sub subscription.
- **Dispatched runs.** A run calls the Work API directly and has no agent.
- **Hosts without a systemd user manager**, such as containers and macOS. They keep today's error.
- **Replacing the Homelab service.** It remains the supported way to run the agent permanently, because it adds monitoring.

## Behaviour

### What starts the agent

| Trigger                                     | Service installed, enabled, stopped | Service disabled or masked | No service, key present | No service, no key |
| ------------------------------------------- | ----------------------------------- | -------------------------- | ----------------------- | ------------------ |
| `lcars watch`, `watches`, `unwatch`         | Start it                            | Error                      | Start on demand         | Error              |
| Session start, from the `lcars hook` client | Nothing                             | Nothing                    | Start on demand         | Nothing            |
| Any other command or hook event             | Nothing                             | Nothing                    | Nothing                 | Nothing            |

If the agent already answers on its socket, none of these do anything.

Session start matters because an agent that is not running cannot report sessions going idle or deliver to attached sessions, even when nobody runs `lcars watch`. It does not start an installed service: that service restarts itself after a crash, so if it is stopped, somebody stopped it.

"Key present" means the file named by `LCARS_EVENTS_CREDENTIALS_FILE`, or `~/.config/agent-lcars/events-key.json`. Homelab keeps its key in `/etc/lcars-events-agent`, which only its own service names.

Nothing is started when `LCARS_RUN_ID` is set or `LCARS_EVENTS_SOCKET` names a custom socket.

### How it starts

1. The command connects to the socket. If something answers, it sends its request as today.
2. If nothing answers, it asks systemd about `lcars-events-agent.service`.
   - Installed and enabled: `systemctl --user start lcars-events-agent`.
   - Not found: `systemd-run --user --collect --no-block --unit=lcars-events-agent`, with the settings below.
   - Anything else: report the state and stop.
3. It waits up to 10 seconds for the socket to answer, then sends its request once.

If `systemd-run` reports that the unit already exists, another command got there first. That counts as success, and the command goes on to step 3.

The hook does none of this itself. It checks whether the socket file exists, which costs one file lookup. If it is missing, the hook starts a detached `lcars events ensure`, which runs steps 1 to 3 without a request, and returns. `lcars events ensure` is also the command to run by hand. A socket file left by a crash hides a stopped agent from the hook; the next `lcars watch` finds and fixes it.

### The on-demand unit

It uses the same unit name as Homelab's service, so systemd itself refuses a second agent, and the usual `systemctl --user status lcars-events-agent` and `journalctl --user -u lcars-events-agent` commands work.

| Setting                                                                                           | Value                                 | Reason                                               |
| ------------------------------------------------------------------------------------------------- | ------------------------------------- | ---------------------------------------------------- |
| Command                                                                                           | `~/.local/bin/lcars events agent`     | The installed launcher, never a development build    |
| `Restart`, `RestartSec`                                                                           | `always`, 30 s                        | Same as Homelab's service                            |
| `MemoryHigh`, `MemoryMax`, `TasksMax`                                                             | 640M, 768M, 256                       | Same as Homelab's service                            |
| `NoNewPrivileges`, `UMask`                                                                        | `yes`, `0077`                         | Same as Homelab's service                            |
| `PATH`                                                                                            | Same as Homelab's service             | The user manager's own `PATH` lacks `~/.local/bin`   |
| `LCARS_EVENTS_CREDENTIALS_FILE`, `LCARS_EVENTS_PROJECT_ID`, `LCARS_CONSOLE_URL`, `LCARS_AUDIENCE` | Copied from the caller if it set them | The agent must talk to the same LCARS as the command |

No other variable is passed. systemd starts the unit from the user manager's environment, so the caller's session id, run token and API keys do not reach the agent.

### When it stops

It keeps running until logout or shutdown, or until it is stopped. There is no idle timeout: its main job is to receive events while no command is running, so idle time says nothing about whether it is needed. It uses about 60 MB on laforge. Where lingering is on, it survives logout but not a reboot; the next session start brings it back.

To turn it off for good, stop it and then mask it:

```bash
systemctl --user stop lcars-events-agent
systemctl --user mask lcars-events-agent
```

Masking alone leaves a running agent delivering events and answering `lcars watch`. Once it is stopped and masked, systemd refuses on-demand starts too. Do not shorten this to `mask --now`: on an on-demand unit, that lets the next `systemd-run` start it again until the user manager is reloaded.

### Upgrades

Homelab uses two extra units to restart the agent when homegit replaces the CLI. An on-demand agent has no such units, so the agent does this itself, on every host:

- At start it records the size and modification time of its own bundle.
- On its 30-second health tick it compares them. When they have changed and then stay the same for one more tick, it shuts down normally and exits 0.
- `Restart=always` starts the new version 30 seconds later. Deliveries wait in Pub/Sub meanwhile.

Homelab can then remove `lcars-events-agent-restart.path` and `lcars-events-agent-restart.service`.

An older agent and a newer command can overlap for about two minutes. The socket protocol already carries a version, and `lcars` already reports an answer it does not understand.

### Handing over to Homelab

When Homelab installs its service on a host with an on-demand agent, `systemctl restart` is not enough: it restarts the on-demand unit. The playbook must stop `lcars-events-agent`, reload the user manager, then start it.

### Messages

| Situation                     | `lcars watch` says                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------------------- |
| Started it                    | `started the LCARS events agent on this host`, on stderr, then the normal answer                   |
| No key                        | Today's "not configured" message, naming the key file                                              |
| Service disabled or masked    | `the LCARS events agent is turned off on this host (masked)` and the command that turns it back on |
| No systemd user manager       | Today's "not running" message                                                                      |
| Started but no answer in 10 s | `the LCARS events agent did not start` and the `journalctl` command to read why                    |

`lcars events ensure` prints the same messages and exits 0 only when the agent answers. When the hook starts it, its output goes to `~/.local/state/agent-lcars/hook.log`.

### Monitoring

Prometheus scrapes only the hosts in Homelab's inventory. An on-demand agent elsewhere serves the same metrics on loopback and logs to the user journal, but nobody is alerted if it fails. That is acceptable for a machine that was never enrolled, and it is why a permanent host still gets the Homelab service. The agent's `events agent started` log line gains `startedBy: "service"` or `"on-demand"`.

## Evidence

Tested on laforge on 2026-12-28 with systemd 259 and throwaway units:

| Question                                                             | Result                                                                   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Four `systemd-run` calls at once with one unit name                  | One succeeded; three failed with "already loaded or has a fragment file" |
| `systemd-run` over an installed, stopped service of the same name    | Refused                                                                  |
| `systemd-run` over a masked name                                     | Refused                                                                  |
| Stop a running on-demand unit, mask it, then `systemd-run`           | Refused                                                                  |
| `mask --now` on a running on-demand unit, then `systemd-run`         | Starts again; refused only after `daemon-reload`                         |
| `mask --now` on a running installed service, then start              | Refused                                                                  |
| Does the caller's environment reach the unit?                        | No                                                                       |
| Which control group does the unit run in?                            | Its own, not the caller's terminal                                       |
| Install a service file while the on-demand unit runs, then `restart` | The on-demand unit keeps running                                         |
| The same, then stop, `daemon-reload`, start                          | The installed service runs                                               |
| The same, but stop and start without a reload in between             | Fails: "unit not found"                                                  |

Not yet tested: the real agent under `systemd-run`, older systemd versions on the other hosts, and the 10-second limit on a slow host.

## Alternatives

### The first command becomes the daemon

The first `lcars` process could keep serving after finishing its own work, or start a detached copy. Many tools do this because they cannot assume a service manager. Here it would need its own lock, log file, restart loop and memory limits. The daemon would also belong to the terminal or agent session that ran the command, so closing that terminal could kill it, and it would inherit that session's credentials. All of Joe's hosts have systemd, which already provides these.

### systemd socket activation

systemd could own the socket and start the agent on first connection. It needs an installed unit file, which is the step this design avoids, and the agent must run before anyone connects in order to receive events.

### Running commands inside the daemon

A small client could send each command to the daemon to run, which would avoid loading the large bundle. An ordinary command takes about 156 ms with the compile cache, and starting Node alone takes 31 ms, so the most it could save is about 125 ms. In exchange, every command would depend on the daemon's version, and the daemon would have to act with each caller's directory, environment, credentials and session. That is a lot of risk for commands people run occasionally. Hooks, which run constantly, already have their own small bundle at 57 ms.

### Do nothing

Reasonable if every machine will always be enrolled in Homelab. Phase 1 is still worth having then.

## Phases

1. **Start a stopped service, and restart on upgrade.** `lcars watch` and `lcars events ensure` start an installed service. The agent restarts itself when its bundle changes. Then Homelab removes its two restart units. Useful on all five hosts.
2. **Start without a service.** Adds the `systemd-run` path, the session-start check and the Homelab handover. Build it when a machine outside Homelab needs it.

Order within phase 1: the README contract, then the agent-lcars change, then the Homelab removal once every host runs the new CLI. In phase 2 the Homelab handover deploys first.

## Verification

- Unit tests cover every cell of the [trigger table](#what-starts-the-agent), a lost start race, the 10-second limit, the variables passed to the unit, and the upgrade check, including a bundle that is still being written.
- Existing hook tests confirm that a failed or missing `lcars events ensure` never changes the hook's exit code or output. `PostToolUse` timing must not change.
- On a real host: stop the service and run `lcars watch`; replace the CLI and see the agent restart once; stop and mask the service, confirm that it is inactive, then run `lcars watch` and see the "turned off" error.
- For phase 2, on a host with no service: start from an agent session, close that session, and confirm that the agent still delivers a notice. Then run Homelab's playbook and confirm that its service took over.
