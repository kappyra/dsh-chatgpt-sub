# Install / Uninstall / Recovery

## Prerequisites

- DeepSeek Harness is installed — either the **desktop client** or a CLI profile started from the command line (`dsh web`)
- [pnpm](https://pnpm.io/) is installed (both `dsh plugin` and the install box on the plugin page depend on it)
- A ChatGPT Plus or Pro account, and you allow this application to use your plan quota when signing in. Free, Team, Enterprise and Edu are not in OpenAI's current preview scope; paid or hosted distribution has to go through OpenAI's application process, see the [SIWC documentation](https://developers.openai.com/siwc/token-sharing-open-source).

## Installation

### Option 1: Add it on the DSH plugin page (recommended; the only way on desktop)

Open DSH **Plugins → Add plugin** and enter this repository's address in "package name or address":

```
https://github.com/kappyra/dsh-chatgpt-sub
```

This installs the repository root (`lib/` is committed, so installing by address **runs no build and never pops up "build scripts pending approval"**).

**Do not install by package name.** `dsh-chatgpt-sub` on npm is the upstream project and does not have this fork's reasoning-effort support; the package name resolves to npm, and what gets installed is a different copy of the code. The same box also accepts:

- the absolute path of a working copy of this repository — for development (it produces a `link:` install).

**On the desktop client this is the only way**: DSH's `desktop` profile is managed by the client itself, and the command line `dsh plugin --profile desktop ...` is refused outright (`profile "desktop" is managed exclusively by the Electron application`).

### Option 2: `dsh plugin` on the command line

Use the profile you actually started (`dsh web` starts `web`):

```bash
# This repository's default branch (recommended; runs no build, lib/ is committed)
dsh plugin --profile web add https://github.com/kappyra/dsh-chatgpt-sub
```

Upstream also offers an install entry point by package name, but that installs the upstream code from npm, without this fork's reasoning effort levels — do not use it.

`desktop` is reserved for the desktop client — the CLI refuses that profile outright and will not install for you.

### Option 3: One-shot script (produces a `link:` install)

```bash
git clone https://github.com/kappyra/dsh-chatgpt-sub.git
cd dsh-chatgpt-sub
./install.sh
# Installs into the web profile by default; for another profile:
./install.sh --profile <profile-name>
```

The script first rebuilds `lib/` once (`lib/` is committed; this step only makes sure the code that runs matches `src/`), then runs `dsh plugin --profile <name> add <repository root>`. A `link:` install follows your working copy rather than npm.

### How installation works

`dsh plugin add` (and the install box on the plugin page) will:

1. install the plugin package into the profile directory (`~/.dsh/profiles/<name>/`) with pnpm;
2. notice that the package declares `dsh.bundle` (the repository root's `cordis.patch.yml`) and automatically add the package name to the profile's bundle layer list (`dsh.profile.bundles`);
3. on the next `dsh` start, load the plugin together with the profile automatically — the host registers the OAuth flow and RPC, and the client offers the "ChatGPT Subscription" configuration on the plugin details page.

**Note: DSH must be restarted after installing for it to take effect** — the host process composes plugins at startup. Refreshing the page is not enough to load the host side.

**Why a git-address install needs no build**: `lib/` is a committed build artifact, and the repository root is itself a ready-to-use plugin package.

For git dependencies pnpm runs the package's `prepare` script and blocks it pending approval by default (`ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`). This package declares no `prepare` / `prepack` (`package.json` only has `prepublishOnly`, which runs only when this repository publishes itself), so a GitHub address means **zero build, zero approval**.

### Verifying the install

```bash
dsh --profile web --dump-config | grep dsh-chatgpt-sub
# You should see a dsh-chatgpt-sub line (the bundle layer is active)
```

After restarting, seeing **ChatGPT Subscription** on the DSH **Plugins** page means the install succeeded. (The desktop client has no usable `dsh --profile` command; just confirm on the plugin page.)

## Binding a ChatGPT subscription

1. Open the DSH **Plugins** page → go to **ChatGPT Subscription**.
2. Click "**Bind ChatGPT account**" → a browser opens OpenAI's official authorization page.
3. Sign in with your ChatGPT account and allow **using ChatGPT plan quota**; the plugin page shows "Connected" when it is done. If you refuse plan quota, this binding is not saved.
4. Start a new conversation and pick a model from the **ChatGPT** provider (e.g. `gpt-5.6-terra`) in the model switcher.

> If the browser does not open by itself, allow DSH pop-ups (the page falls back to `window.open`).
> After binding, the ChatGPT provider appears in the model switcher; conversations consume your subscription quota.

## Update

On the plugin page's **Version & updates**, choose automatic updates (the default) or manual updates. Automatic updates check npm at DSH startup, verify, and replace the plugin files, taking effect after a restart; a manual check only queries the version and asks for confirmation before installing. A failed update automatically restores the old files, and you can roll back when needed; sign-in and binding information is kept. The settings page shows the running version, the latest version, the time of the last check, and whether a restart is needed.

Update state, logs and backups live in `dsh-chatgpt-sub/` under this machine's `DSH_HOME` (default `~/.dsh/dsh-chatgpt-sub/`; `DSH_CHATGPT_DATA_DIR` overrides it). The machine identifier is stored in `~/.dsh/dsh-chatgpt-sub/host-id`. Official inference does not use `~/.codex/auth.json`; but for the info bar's quota window the plugin renews that file when it already exists (it never creates it, changes its structure, or uses it for inference). Source and linked installs do not replace files automatically, so update them as described below; both automatic and manual updates depend on the public version on npm (`dsh-chatgpt-sub` has been public since 0.5.1).

### Updating a local copy or migrating an install

| How you installed | Update command |
|---|---|
| Package name `dsh-chatgpt-sub` (plugin page or command line) | Use "Version & updates" on the plugin page, then restart DSH |
| Repository address (plugin page or command line) | Use "Version & updates" on the plugin page; if the old version has no update entry, remove it on the plugin page, add the repository address again, then restart DSH |
| `link:` (one-shot script or local code) | See the three steps below |

Updating a `link:` install means **doing all three steps**: pull the code → switch to the default branch → rebuild:

```bash
cd dsh-chatgpt-sub
git fetch origin && git checkout main && git merge --ff-only origin/main
node scripts/build.mjs
# Restart DSH
```

- **Do not just use `git pull`**: it fails outright when the local development branch was never pushed to the remote (`no such ref was fetched`); and a `link:` install loads the build artifact `lib/`, so pulling code without rebuilding still runs the old code after a restart.
- All three commands are `--ff-only` / non-destructive: with a dirty working tree or local commits on the branch, git refuses instead of overwriting your changes.
- **A local copy does not replace files automatically**: source and `link:` installs need a manual pull and build. Normal installs follow the automatic or manual update mode chosen on the plugin page.

## Uninstall

Desktop client: uninstall on the **Plugins** page. Command line:

```bash
cd dsh-chatgpt-sub
./uninstall.sh
# Or manually:
dsh plugin --profile web remove dsh-chatgpt-sub
```

Uninstalling cleans up: the profile plugin entry, the `llm-pi-ai.providers.chatgpt-siwc` route configuration, the `CHATGPT_SIWC_TOKEN` credential, and conversation records. The host id and account registration information in `~/.dsh/dsh-chatgpt-sub/` are kept, so the next sign-in is faster; deleting it is equivalent to a fresh install. After a restart the ChatGPT provider disappears from the model switcher automatically.

## Relation to web search

The plugin **does not manage web search**: it never treats the ChatGPT subscription token as a search service credential, and never reads, deletes, logs or rewrites any search configuration (such as `DEEPSEEK_API_KEY`, `EXA_API_KEY`).

The search provider (`searchProvider`, e.g. `deepseek-official` / `exa`) is chosen entirely by the user in DSH's profile configuration layer; this plugin never touches search settings, whether bound or not and in whichever model mode. If no usable search provider is configured, `web_search` fails explicitly under DSH's own rules, which has nothing to do with this plugin.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| No configuration page on the plugin details | ① Not restarted: restart DSH; ② Wrong profile: make sure the profile you started matches the install target; ③ No dsh-chatgpt-sub in `dsh --profile web --dump-config`: install again |
| Plugin page or command line says "plugin not found" | Check the package name spelling first; if the package name does not resolve, install by repository address instead |
| What got installed is not this fork's code | Most likely you entered the package name: it resolves to the upstream project on npm. Reinstall with this repository's address; after restarting DSH the plugin page says this is a fork build, with automatic updates kept off |
| Plugin page says "this package declares no bundle" | You installed a repository whose root is not a package. This repository's root has always been a package; make sure you entered this repository, with an address that includes the latest commit |
| Plugin page says "a dependency's install script needs your permission" / "build scripts pending approval" | The installed manifest declares `prepare` / `prepack` (this repository's current manifest has neither, only `prepublishOnly`). Reinstall from the repository address at the latest commit; if you really need to allow it, follow the prompt, add the line pnpm printed to `allowBuilds` in the profile's `pnpm-workspace.yaml`, and retry |
| Command line says `profile "desktop" is managed exclusively by the Electron application` | The desktop client's profile cannot be changed from the CLI: install/uninstall via **Plugins → Add plugin** in the client |
| Still not connected after browser authorization | Update the plugin, restart DSH yourself, then retry. The browser's success message appears only after DSH finishes connecting; if it fails, go back to the plugin page, note the error text, and provide the DSH version, the plugin's running version and the Windows version. Do not upload login files, full authorization URLs or account details |
| Clicking bind does nothing / the browser does not open | ① Check that DSH pop-ups are allowed; ② restart DSH and try again |
| Message "the local ChatGPT channel did not come up" | At plugin startup the local normalizing proxy did not manage to listen; restart DSH and try again; if it still fails, report it with the DSH version and the plugin version |
| Authorization times out (5 minutes) | Click "Bind ChatGPT account" again; make sure the browser completed the authorization |
| No ChatGPT in the model switcher after binding | Make sure the binding succeeded (the plugin page shows "Connected"); restart DSH so the route registration takes effect |
| Conversation errors / model unavailable | The model list comes from the signed-in account; `subscription_sharing_*` means the plan, or this app's weekly quota, does not include it, see ChatGPT settings → Usage |
| The info bar does not show the 5-hour/weekly percentages | The quota window needs a local `~/.codex/auth.json`; run `codex login` once and restart DSH. With only the official SIWC login, the info bar shows just the account/plan/expiry |
| Install reports `pnpm not found` / "could not find pnpm" | Install pnpm: `npm i -g pnpm` or `corepack enable` |
| Want to remove the plugin's influence entirely | Uninstall + restart DSH |
| Binding reports "OpenAI refused this sign-in, the current region is not supported" | The authorization endpoint refused this request by region. On the plugin page's "Network proxy", choose "Use system proxy" or "Specify proxy port" (enter the local HTTP proxy port), save and retry directly; you can also keep using `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` from `~/.dsh/.env`, but that needs a **full DSH restart** |
| The plugin page's "Network proxy" says automatic proxy scripts or SOCKS are not supported yet | This plugin only supports HTTP/HTTPS proxies. Look up the local HTTP port in your proxy software, then choose "Specify proxy port" in "Network proxy" and fill in host and port |
| "Use system proxy" is selected but it shows a direct connection | The system has no HTTP proxy enabled and no usable proxy environment variables. Enable the system proxy in the system or proxy software first, or switch to "Specify proxy port" |
| Binding reports "Connecting to OpenAI timed out" | The request got no response before the timeout. Check that this machine's network and proxy work, restart DSH and retry |
| Binding reports "OpenAI domain name resolution failed" | The domain did not resolve to an address, usually because DNS is unavailable or poisoned. Check DNS or proxy settings and retry |
| Binding reports "Connection refused, usually the local proxy is not running" | The target port refused the connection. When a proxy is configured, confirm the proxy process is running, then bind again |
| Binding reports "Network to OpenAI unreachable" | The network layer is unreachable. Check network and proxy settings and retry |
| Binding reports "The proxy disconnected before the encrypted connection was established" | The proxy cut the connection before the TLS handshake completed, most likely because it had just restarted, just switched nodes, or the link was interrupted by a middlebox. Confirm the proxy is stable or switch nodes, then retry |
| Binding succeeded but it says "sign-in succeeded, but no models available to this account were read" | The model-list read during binding failed; handle it by the matching cause above and bind again |
| Binding succeeded but it says "could not reach OpenAI while reading the model list" | That model-list request itself failed (for a reason not recognized yet). Check network and proxy and bind again |
| Plugin page shows "automatic renewal failed" | Automatic renewal after the token expired did not succeed, usually because the network or proxy was unavailable at that moment. Check that the proxy is running and the network is reachable; DSH retries automatically, and restart DSH if needed |
| Plugin page shows "connection refused during automatic renewal, usually the local proxy is not running" | The proxy port was not listening at renewal time. Start the proxy and wait for the next automatic renewal, or restart DSH to take effect immediately |
| Plugin page shows "OpenAI domain name resolution failed during automatic renewal" | DNS could not resolve at renewal time. Check DNS or proxy settings and retry |
| Plugin page shows "network to OpenAI unreachable during automatic renewal" | The network layer was unreachable at renewal time. Check network and proxy settings and retry |
| Plugin page shows "OpenAI returned HTTP {status} during automatic renewal" | The server returned an error status code, usually a temporary server problem. Retry later; if it persists, update the plugin and restart DSH |

## Relation to other plugins

- **[Bottom Info Bar](https://github.com/SONGOAO25/dsh-bottom-info-bar)**: the info bar plugin reads the account registration information saved by this plugin, shows the connected account, plan and expiry, and provides an entry to the ChatGPT usage page. Per-app weekly quota is managed in ChatGPT settings; the two can be installed independently, and the info bar's ChatGPT area needs this plugin bound first.

## Network proxy

The "Network proxy" card on the plugin page offers three modes; they take effect immediately after saving, with no DSH restart needed:

- **Direct**: this plugin's outbound requests connect directly, bypassing any proxy from the system, environment variables or global settings.
- **Use system proxy**: on Windows it reads WinINET's `ProxyEnable` / `ProxyServer` / `ProxyOverride`; on macOS it reads the HTTP/HTTPS proxy and exception list from `scutil --proxy`. When the system has no usable HTTP proxy, it falls back to the `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` environment variables and their matching `NO_PROXY`. Local addresses such as `localhost` and `127.0.0.1` always connect directly.
- **Specify proxy port**: enter an HTTP proxy's host (default `127.0.0.1`) and port (1–65535). This suits the HTTP port provided by local proxy software.

All of this plugin's own outbound requests go through this setting: account authorization and token refresh/revocation, the JWKS fetch for ID token signature verification, the model list, update checks and installer downloads, Codex quota renewal, and the upstream requests the local normalizing proxy sends to OpenAI. The setting is stored in `proxy.json` in the plugin data directory (default `~/.dsh/dsh-chatgpt-sub/`, overridable with `DSH_CHATGPT_DATA_DIR`). This option only takes over this plugin's requests and does not change the proxy settings of other DSH plugins or subprocesses.

Automatic proxy scripts (PAC), automatic discovery (WPAD) and SOCKS system proxies are not supported yet; when such settings are detected the UI shows a hint, and you should switch to "Specify proxy port" and enter the local proxy's HTTP port.
