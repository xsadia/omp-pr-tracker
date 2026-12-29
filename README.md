# omp-pr-tracker

An [omp](https://github.com/can1357/oh-my-pi) extension that watches your open GitHub pull requests in the repositories you register.

- A widget over the prompt: CI, review state, conflicts, unresolved threads and comments of each PR.
- `/prs`: a panel with failed checks, unresolved threads, reviews and recent comments.
- Notifications when CI fails or someone comments.

It uses no model: it registers no tools and sends no messages, so nothing it shows enters the conversation.

## Install

Needs omp 19.8 or newer and the [GitHub CLI](https://cli.github.com), signed in (`gh auth login`).

```sh
git clone git@github.com:xsadia/omp-pr-tracker.git
omp plugin link ./omp-pr-tracker
```

Restart omp, then register repositories:

```
/prs add owner/repo
```

## Commands

| Command | |
|---|---|
| `/prs` | Open the panel |
| `/prs add [owner/repo]` | Watch a repository; without a name, the one of the current directory |
| `/prs rm owner/repo` | Stop watching it |
| `/prs list` | Registered repositories |
| `/prs refresh` | Poll now |

In the panel: `↑`/`↓` select or scroll, `enter` details, `o` browser, `r` refresh, `esc` back.

## Notifications

Each one appears in the omp session and as a desktop notification through the terminal.

- **CI failed:** once when a PR's checks start failing, and again if a later commit fails. Runs cancelled by a newer one do not count.
- **Comments:** PR comments, review comments, thread replies and change requests. Your own, bots' and approvals without text are ignored.

When several omp sessions are open, one of them notifies. What happened while omp was closed is reported when it starts again. `PI_NOTIFICATIONS=off` turns the desktop ones off, along with omp's own.

## Polling

One GraphQL request a minute covers all repositories and is shared by every open omp session. After errors it backs off, up to 15 minutes; with fewer than 500 GraphQL points left it waits for the hourly reset.

The registered repositories and the last result are in `~/.omp/agent/pr-tracker/`.

## Development

```sh
npm test
```

Needs Node 24 or newer; there is nothing to install.
