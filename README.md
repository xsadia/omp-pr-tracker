# omp-pr-tracker

An [omp](https://github.com/can1357/oh-my-pi) extension that watches your open GitHub pull requests in the repositories you register.

- A widget over the prompt: CI, review state, conflicts, unresolved threads and comments of each PR.
- `/prs`: a panel with failed checks, review threads with their replies, reviews and recent comments.
- Notifications when CI fails or someone comments.
- Select comments and ask the agent whether they make sense. You answer them; the agent does not.

Tracking uses no model, and nothing it shows enters the conversation. The agent only sees the comments you send it.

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

In the panel: `↑`/`↓` move, `enter` details, `o` browser, `r` refresh, `esc` back.

In the details, `enter` shows the comment under the cursor in full, with the code it is about. Under a review are the comments it left in the code. Resolved threads come last.

## Checking comments

In a PR's details, move to a comment with `↑`/`↓`, select it with `space`, and press `a` to ask the agent about the selected ones, or about the one under the cursor. `o` opens that comment in the browser. Threads, reviews with text and the last 20 comments can be selected.

The agent checks each claim against the PR's code and gives a verdict with evidence, the change it would make, and a reply you could post. If it is busy, it does this after its current work.

From then on, that conversation and its subagents cannot comment, review, react or resolve threads on GitHub: `gh` and API calls that would are blocked, also after a resume. The block reads the text of shell commands and eval cells. A call hidden in a script file, or made in the browser, is only forbidden by the prompt.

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
