# Claude

T3 Code drives your Claude Code installation, login, skills, and plugins.

## Set up Claude Code

Click **Set up** next to Claude Code on the Welcome page, or open Claude Code in **Settings → Providers**. T3 Code installs Claude Code with Anthropic's installer if it is missing, then starts Claude Code's own sign-in.

- Sign-in happens at claude.ai in your browser, through **Add account** (see [Accounts](#accounts)). T3 Code never asks for your Claude password.
- **Another machine**: when T3 Code runs elsewhere, the browser cannot reach Claude's final localhost page; paste that page's address into the sign-in panel.
- You can still run `claude auth login` yourself. See [provider setup](./install.md#providers).

## Accounts

One Claude folder (`~/.claude`, or the provider's **Claude folder**) can hold several Claude accounts. **Settings → Providers → Claude → Accounts** lists them; one is active at a time and runs every Claude thread and Claude in terminals on that machine. Rules, settings, skills, plugins, MCP servers and their sign-ins, and conversations are shared by all accounts, so a thread continues with its history after a switch.

- **Add account** signs in on Claude's page. The page signs in the account your browser is using, so open the link in a private window to add a different one. A new account becomes active only when no account is; otherwise choose **Use**.
- **Use** makes an account active. When Claude threads are working, a confirmation names them: each finishes its current step, then continues on the new account.
- Each row shows the account's plan, status and usage windows (5-hour, weekly, and each model's weekly window). **Check usage** reads them again, and says why when it cannot (an expired sign-in, for one). A sign-in lasts about 30 days; the row warns five days before it ends, and **Sign in again** renews it.
- The menu also offers **Rename**, **Remove** (signs the account out on this machine; threads and their history stay) and, on the active account, **Sign out**, which signs out only that account: if another one became active in the meantime, nothing is signed out.
- With **Switch accounts at usage limits** on, T3 Code makes the next account active when the active one runs out of usage and continues the stopped threads. It switches only to an account whose usage it has read. The Accounts section shows which account is next, or names the accounts whose usage is not known yet, and the last switches.
- Each account's own switch (on mobile, its menu) includes it in automatic switching or leaves it out. An account that came from a turned-off Claude provider arrives left out; when no included account has room, the Accounts section names the left-out accounts that have. An account that hit a usage limit says **Limited until** its reset and is not switched to before then; when a later usage check of that account, while another is active, shows room in every window and none of them resets at that time, the limit was another account's and is dropped.

Switching needs Claude Code 2.1.328 or a later 2.1 release, on Linux. On macOS Claude keeps its login in the Keychain, and on Windows T3 Code can't sign Claude in yet, so there T3 Code manages one Claude account and the list shows why. On mobile, **Settings → Providers → Claude** offers the same list.

Earlier versions of this fork kept each extra account in its own folder under `~/.claude-accounts`. On the first start on Linux, each such account becomes an entry of the main Claude provider's list, keeping its name; its old provider id keeps working for existing threads, and the previous settings are saved next to `settings.json` as `settings.json.bak-claude-accounts`. An account whose login can't be moved at that moment stays a separate provider until the next start.

## MCP servers

**Settings → Providers → Claude → MCP servers** lists the MCP servers Claude itself is configured with (your own, the selected project's `.mcp.json` and local servers, plugins, claude.ai connectors, organization servers), with their connection state and tool counts.

- **Add server** adds a remote (HTTP or SSE) server or a local command, for all projects, the project only for you, or shared through `.mcp.json`. Header and environment values stay on the machine and are never shown again.
- **Sign in** signs Claude in to a server that needs it; sign-ins are shared by all accounts. **Reconnect in running threads** applies it to running threads.
- **Turn off in this project**, **Edit** and **Remove** change Claude's own configuration. Claude turns a server off by its name, so a server of the same name in another scope goes off too, and a check does not start a server that is off. Plugin, claude.ai and organization servers are managed there.
- A check that fails, also the one after **Add server**, **Turn on**, a reconnect or a sign-in, leaves the row saying **Couldn't check** and why, with **Retry**. When Claude's settings file can't be read, the list stays as it was and says so.
- claude.ai connectors come from a check under one account; their heading names that account until the next check.

## Separate configurations

For a completely separate configuration, such as a preset with different settings or a router connection, give a Claude provider its own folder:

```bash
mkdir -p ~/.claude_personal
CLAUDE_CONFIG_DIR=~/.claude_personal claude auth login
```

Then choose **Configure manually** when you add the Claude provider and set its **Claude folder** to `~/.claude_personal` (leave empty for the default folder). Always use `CLAUDE_CONFIG_DIR` rather than `HOME` so system keychain paths stay intact.

- Existing threads can only switch between Claude instances sharing the same config directory.
- Put API keys and endpoint overrides in **Environment variables** (not **Launch arguments**).
- Paths in `--settings` and `--append-system-prompt-file` expand `~` to the server's home directory; other relative paths resolve from the thread's workspace.

## Compact long conversations

- **Auto-compact threshold**: Set **Auto-compact after** (`100000`–`1000000` tokens) in the Claude instance settings to trigger summarization earlier without changing the model's context window.
- **Manual compaction**: Send `/compact` in chat.
- **Idle compaction (>200k tokens)**: Configure **Settings → Providers → Advanced → Compact idle threads** (overridable per instance):
  - **When you return** (default): Shows a **Compact** chip next to Send once Claude's prompt cache expires (~1 hour on subscriptions, 5 min on API/Bedrock/Vertex). Click it to switch to **Keep** if you want full history.
  - **Before the cache expires (beta)**: Automatically sends `/compact` shortly before the cache expires while history is still cached (falls back to **When you return** if missed).
  - **Never**: Disables idle compaction prompts.

## Steering, usage limits, and tasks

- **Steering**: Steered messages wait until Claude finishes its active tool calls, then enter the same turn (or queue for the next turn if Claude exits or drops them).
- **Usage limits**: Mid-turn limit hits display the window and reset time; Claude holds the turn until reset, or you can stop and resume later. With **Switch accounts at usage limits** on, the thread continues on the next account with usage left instead.
- **Task lists**: Add `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` in the instance's **Environment → Variables** to show Claude's task list progress in web and desktop threads.
- **Auto mode**: Uses Claude Code's native auto mode (disabled if `disableAutoMode` is set in Claude's managed, user, or project settings). See [Permission modes](./permission-modes.md).

## Skills and MCP sign-in

- **Skills**: Loaded from `<CLAUDE_CONFIG_DIR>/skills`, the project's `.claude/skills` (config dir wins on name collisions), and enabled Claude plugins (e.g. `plugin:review`). Invoke via `$`. Send `disable-model-invocation` skills one per message.
- **MCP OAuth**: When a Claude MCP server needs sign-in, click **Sign in** on the thread notice, approve in your browser, and paste the final redirect URL into T3 Code (**Finish sign-in**). Connectors added on `claude.ai` authenticate there instead.

## Claude in Chrome

To use the [Claude in Chrome extension](https://code.claude.com/docs/en/chrome) in T3 Code threads, add `--chrome` to **Launch arguments** in the Claude instance settings (applies to new sessions). Requires a direct Anthropic `/login` plan—not supported with API keys, `setup-token`, Bedrock/Vertex, or WSL.

## OpenRouter and local routers

Create a separate Claude instance with its own config directory (e.g. `~/.claude_openrouter`, after running `/logout` if it had a cached Anthropic login) and set **Environment variables**:

| Variable               | Value                                    |
| ---------------------- | ---------------------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://openrouter.ai/api`              |
| `ANTHROPIC_AUTH_TOKEN` | Your OpenRouter API key (mark Sensitive) |
| `ANTHROPIC_API_KEY`    | Explicitly empty                         |

Add unlisted OpenRouter models via **Add custom model** in the instance settings. See the [OpenRouter Claude Code guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration) or [Claude Code Router](https://github.com/musistudio/claude-code-router) for local router setup.
