# docker/

The factory's Linux container, for running the factory on macOS. The image has Ubuntu 24.04 with the packages
Firefox's artifact builds need, Node 24, Claude Code, `uv`, and `mozsb`, the sandbox agents run in.

The fix-factory checkout is mounted at `/factory`, so the factory runs your working tree and restarts after edits made
on the Mac. The Firefox checkout is not built from the mount: the container keeps its own copy in the `ff-build` volume.

## Files

- `Dockerfile`: the image.
- `run.sh`: `build`, `create`, `seed`, `up`, `down`, `shell`, `logs`.
- `factory.config.template.json`: the factory config `seed` writes to `/build/factory.config.json` when that file is
  missing. Set `bugzillaEmail` before seeding.
- `mozsb-config`: the sandbox config `seed` writes to `~/.config/mozsb/config` when that file is missing.

Environment: `FF_NAME` names the container (default `fix-factory`), `FF_PREFIX` the volumes (default `ff`, so `ff-build`
and so on), and `FF_FIREFOX` the Firefox checkout to copy from (default `~/firefox`).

## Setup

1. Build and create the container, then seed it. Give Docker Desktop about 24 GiB of memory.

   ```sh
   docker/run.sh build
   docker/run.sh create
   docker/run.sh seed
   ```

2. Copy your Firefox checkout into the volume. This copies the object store and working tree without cloning. It leaves
   out the macOS build directories and the git-ignored local files.

   ```sh
   docker run --rm -v ff-build:/build -v "$HOME/firefox:/host-firefox:ro" fix-factory:local sh -c \
     'mkdir /build/firefox && cd /host-firefox && tar --anchored --exclude=./obj-* --exclude=./.venv --exclude=./artifacts --exclude=./.claude --exclude=./.git/worktrees -cf - . | tar -C /build/firefox -xf -'
   ```

   Then, inside the container, remove the Mac-only git settings (`core.hookspath`, `core.precomposeunicode` and
   `core.fsmonitor` unset, `core.ignorecase` false), remove any remote you don't use, and run `git restore -- .claude`
   to bring back the tracked files under `.claude/`. Copy `mozconfig` by hand, since it is git-ignored. `git status`
   should then be clean.

3. Start the factory, then set up the tools in the container. Run these in a terminal, not from an agent.

   ```sh
   docker/run.sh up
   docker exec -w /build/firefox fix-factory ./mach bootstrap --application-choice browser_artifact_mode --no-system-changes
   docker exec -w /build/firefox fix-factory ./mach install-moz-phab --no-system-changes
   docker exec -it -w /build/firefox fix-factory moz-phab install-certificate
   ```

   `install-moz-phab` stops at its certificate step without a terminal. The last command finishes it: paste the API token
   from https://phabricator.services.mozilla.com/conduit/login/. Copy your `~/.arcrc` into `/home/ubuntu/.arcrc`, mode 600,
   so the factory can call Phabricator.

4. For Claude, run `claude setup-token` on the Mac, then write the token to `/home/ubuntu/.config/mozsb/env` as a
   `CLAUDE_CODE_OAUTH_TOKEN=<token>` line, mode 600. mozsb clears the environment and passes through only the variables
   in that file, which is not bound into the sandbox. Every agent gets the token this way, so keep the file mode 600.
   Don't paste tokens into a chat or commit them.

5. Check it: `docker exec -w /build fix-factory mozsb claude -p "reply with the word ok"` should print `ok`, and
   `http://localhost:4300/` should load. `dryRun` stays `true` until you set it to `false` in
   `/build/factory.config.json`.

## Notes

- Agents write only under `/build` (`mozsb-config` sets `SRC = /build`). Anything else they write goes to a temporary
  root that is discarded when they exit.
- `run.sh down` stops the container, which ends every running job. Edits don't need it: the supervisor restarts the
  factory after a change under `src/`, `test/`, `schemas/`, `prompts/` or `docs/`, polled every 10 seconds.
