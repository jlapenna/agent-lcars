# Inbox phone interaction budget

The budget sets a p95 ceiling for each case: below 2,000 ms browser-warm and below
3,500 ms browser-cold, measured from a direct `/inbox?item=…` navigation until
the loaded decision's primary action opens its confirmation dialog. The
maintainer accepted the lab baseline on 2026-11-02 (#3163): p95 3,476 ms cold
and 1,076 ms warm on main `16a8f9901` (CI run 41364030555, 4× CPU slowdown,
1.6 Mbps, 150 ms latency); the timing lab that produced it was retired after
#2201 closed. A controlled lab result is not production qualification.

## Hosts with unrelated network-interface turnover

Chromium can abort a loopback request with `ERR_NETWORK_CHANGED` when another
workload changes a host interface (#2843). For an isolated run on a prepared Linux systemd host, put the **entire**
normal helper, including Firebase, the Console and Chromium, in one
`PrivateNetwork=yes` unit. Isolating only the browser separates it from the
server's loopback interface and cannot work.

Opt in with `E2E_NETWORK_MODE=loopback`. The normal helper checks the current
namespace before taking its host lock, allocating its temporary HOME, building,
or touching ports. It refuses unless `/proc/self/net/dev` contains only `lo`
(including unconfigured interfaces) and that interface has `127.0.0.1`
and no non-internal addresses.
The external supervisor creates the namespace; this option never
changes networking, invokes sudo, or silently falls back to the host. Default
host/CI execution is unchanged.

Prepare the checkout normally with `./tools/setup-worktree.sh` on the ordinary
network and use a host with the matching Playwright browser and its system
libraries already installed through the owning prerequisite path in
[`e2e-reliability.md`](e2e-reliability.md). The helper's browser preflight never
downloads or repairs a missing browser. Run
`E2E_GREP='@smoke' ./tools/e2e-local.sh` on the ordinary network to qualify that
setup and populate durable emulator/tool caches; keep its result separate from
the isolated run. Each invocation uses a fresh temporary Nx L1 cache, so
that run does **not** retain a reusable production-build L1 for the isolated
run. Budget the normal production build again on a cache miss. The private
namespace cannot download missing tools or reach the remote Nx cache;
missing prerequisites and build failures still fail normally. Do not disable
plugins, hooks, browser checks or cache guards to make an offline run succeed.

After qualifying CPU, memory, storage and overlap for the complete phase on one
supported host, launch from its dedicated worktree. This example uses a 2 CPU,
4 GiB, no-swap, 30-minute envelope; qualify it against that host's current
capacity and required reserves before use. Use a unique unit name for each
attempt and retain the unit's actual exit and accounting with the full artifact:
`--wait` prints them on exit, and `--collect` then unloads the unit so a failed
attempt does not linger in `systemctl --failed`.

```sh
node_bin="$(dirname "$(readlink -f "$(command -v node)")")"
sudo systemd-run --unit=lcars-e2e-UNIQUE --collect \
  --property="User=$(id -un)" --property=PrivateNetwork=yes \
  --property=CPUQuota=200% --property=MemoryMax=4G \
  --property=MemorySwapMax=0 --property=RuntimeMaxSec=1800 \
  --property=TimeoutStopSec=15 --property=KillMode=control-group \
  --working-directory="$PWD" \
  --setenv="PATH=$node_bin:$PATH" \
  --setenv=E2E_NETWORK_MODE=loopback \
  --setenv='E2E_GREP=<the spec under investigation>' \
  --wait --pipe "$PWD/tools/e2e-local.sh"
```

Real browser-error rejection and fixture/server cleanup still apply. Record the
unit's `PrivateNetwork` setting with the run's evidence. A passing isolated run
qualifies this execution boundary; it does not identify which historical
interface or request triggered the original host failure.

## Production instrumentation handoff

Qualification requires opt-in/privacy-reviewed production measurements of the
same loaded-decision/hydrated-action milestone. Separate cold/warm navigation,
route, device/network class and deployed revision; report sample count, window
and percentile definition. Exclude issue bodies, question text, transcripts,
credentials, full URLs and identifiers. Do not assume console-admin auth grants
telemetry permission. Physical-device/real-network evidence and server-cold
behavior remain separate from the software-throttled, warm-server lab baseline.

No RUM collector exists today. Keep the budget unqualified until
the actual target and production acceptance have evidence; preserve dated
baseline/after observations in the issue and PR rather than treating them as
live policy.

## Server-known decision context

Inbox and Bridge decision bodies are parsed by the canonical `ConsoleMarkdown`
renderer on the server, then passed as rendered context into the interactive
card. This preserves escaped HTML, safe Markdown links, GFM, and the existing
disclosures without shipping their parser in the initial Inbox client graph.
The loaded item and primary action still come from the same fresh server read;
confirmation and cancellation stay in the existing client handler. Compare
the navigation document (HTML plus streamed RSC) and resource transferred bytes,
server response timing, and the unchanged milestone, not parser source size
alone, before attributing a timing improvement.
