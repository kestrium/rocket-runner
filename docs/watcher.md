# The watcher

`rocket-runner watch` looks at the runner once and reports problems only. When all is well it prints nothing, calls nothing and exits 0. Run it every few minutes from your system's scheduler.

```sh
rocket-runner watch --dry-run   # see what it would say, change nothing
rocket-runner watch             # report, notify, remember
rocket-runner watch --json      # one JSON line, also when healthy
```

## What counts as a problem

| Problem | When | Flag |
|---|---|---|
| Runner down | the process does not answer, or `/healthz` on this computer fails | |
| Stalled queue | a job has been queued longer than this and nothing is running | `--stall-min 5` |
| Low disk | less than this many GB free where the settings folder is | `--disk-gb 20` |
| Waiting approval | a held action is older than this | `--hold-min 60` |
| Failed job | a job failed since the last check | |

A paused queue is not a stall. The first check only notes jobs that already failed, so installing the watcher does not replay history.

`--disk-gb` is a warning level. The `minFreeDiskGb` setting is separate: below it, no new turn starts.

## Notifications and repeats

Problems go to the `notify.url` in your [settings](configuration.md#notifications), with `NOTIFY_KEY` as a bearer token if set. The `on` list filters job notifications only, not these.

```json
{ "event": "watch", "text": "Rocket Runner: only 4.2 GB of disk is free (limit 20 GB)", "problems": [{ "kind": "low-disk", "key": "low-disk", "message": "only 4.2 GB of disk is free (limit 20 GB)" }] }
```

Each problem is announced once. It is announced again after `--cooldown-min 60` if it is still there, or as soon as it comes back after clearing. If the call fails, the next run tries again. `--dry-run` sends nothing and saves nothing.

The exit code is 1 for as long as any problem exists, including ones already announced.

## Schedule it

Run `rocket-runner doctor` once first. If your settings folder is not the default, the scheduled command needs `ROCKET_RUNNER_HOME` too.

### Windows Task Scheduler

In PowerShell, every 5 minutes without a console window:

```powershell
$node = (Get-Command node).Source
$cli = "C:\path\to\rocket-runner\dist\cli.js"
$action = New-ScheduledTaskAction -Execute "conhost.exe" -Argument "--headless `"$node`" `"$cli`" watch"
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
Register-ScheduledTask -TaskName RocketRunnerWatch -Action $action -Trigger $trigger
```

### macOS launchd

Save as `~/Library/LaunchAgents/rocket-runner-watch.plist`, with your own paths (`which node`), then run `launchctl load` on it.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>rocket-runner-watch</string>
  <key>ProgramArguments</key><array>
    <string>/usr/local/bin/node</string>
    <string>/path/to/rocket-runner/dist/cli.js</string>
    <string>watch</string>
  </array>
  <key>StartInterval</key><integer>300</integer>
</dict></plist>
```

### cron

```sh
*/5 * * * * /usr/local/bin/node /path/to/rocket-runner/dist/cli.js watch
```

cron mails any output to you, and there is output only when something is wrong.

## One limit

The watcher runs on the same computer. It cannot report that the computer is off or asleep.
