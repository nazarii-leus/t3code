# Working with threads

Use a separate thread for each task. Choose **New worktree** when a task needs its own Git branch and working directory; threads sharing a checkout share its branch, so T3 Code blocks branch switches while one is running.

## Start a thread

- **Web and desktop**: **New thread** opens the project picker when you have multiple open projects (unless the sidebar is filtered to one project). `Shift`-click to start in the current project. To reuse an existing worktree, choose **New thread in this worktree** from the branch toolbar.
- **Mobile**: **New thread** uses the current, filtered, or last-opened project. Disable **Settings → General → Use last project** to pick every time.
- **Defaults**: New threads inherit your last model and mode unless the project sets its own model default.

### Start without a project

Threads don't require a project. Pick **No project** (or press `mod+alt+n` on web/desktop) to start a scratch thread in `~/.t3/scratch/<date>-<slug>-<id>`.

- Deleting a scratch thread leaves its folder on disk.
- Git branch, worktree, and diff controls are hidden (and scratch threads are unavailable if your T3 data directory itself is inside a Git repo).
- Choose **More** > **Turn into project** from the thread menu to promote the folder into a real project in place, then **Initialize Git** if needed.

### Start in the background and multi-model runs

- **Background start** (web/desktop): Press `Cmd+Enter` (macOS) or `Ctrl+Enter` (Windows/Linux) in a new thread to submit it and immediately open another draft with the same workspace mode and base branch.
- **Send and go to next** (web/desktop): Press the same shortcut in an existing idle thread to send and open the next thread in the list. After the last thread, it opens a new thread. If your send shortcut already requires `Cmd/Ctrl+Enter`, add `Shift`.
- **Same prompt, multiple models** (web/desktop, Git projects): `Shift`-click models in a new thread's model picker to select several. Sending starts a separate thread and worktree for each model.

## Move a thread on the same machine

Choose **More** > **Move to project…** from an idle thread's menu or the command palette. The thread keeps its conversation and link. The next message runs in the destination project folder. Files stay in the folder where you left them.

If a turn fails because its workspace folder is missing, T3 pauses sending and shows recovery options at the end of the conversation. If you restore the folder yourself, use **Check again** to re-enable sending.

- **Change project folder** opens the folder picker on the thread's machine. Threads that use the project folder pick up the new path. For a thread in a missing worktree, **Choose folder** changes that thread's workspace.
- **Continue without project** moves only this thread to an empty folder managed by T3 Code. Use **Move to project…** when you want to attach it to a project again.

## Sidebar layout and organization

- **Resize or hide** (web/desktop): Drag the sidebar's right edge past its minimum width to hide it; hover the left window edge and click or drag the handle to bring it back.
- **Drop files onto a thread** (web/desktop): Drag files from your computer onto any thread row to open it and attach them to its composer.
- **Pin and reorder**: Pin a thread from its menu or drag threads between **Pinned**, **Active**, and **Settled** (or drag out of **Snoozed** to wake). On mobile, use **Arrange threads** or **Move up / Move down** in the thread menu. Custom order syncs across devices (requires an up-to-date server).
- **Undo** (web/desktop): Unpinning, settling, snoozing, archiving, or discarding a draft shows a 5-second **Undo** toast (`mod+z`).
- **Titles**: Choose **Regenerate title** from a thread's menu, or customize title style in **Settings → Threads → Text generation → Thread title instructions** (global or per-project).

### Working section (beta)

Enabled by default (**Settings → General → Working section**, per device). Unpinned threads that are actively running—or waiting on subagents, watched PRs, or monitors—collapse into a **Working** section below Active, and return to the top of Active when they finish, fail, or need input. Threads in a group (beta) stay with their group in Active or Pinned.

On web and desktop, drag a thread in **Active** to change its position. When a thread returns from **Working**, it goes to the top of **Active**. The other threads keep their order.

### Thread groups (beta)

Enable **Settings → Labs → Thread groups** for each machine. The setting belongs to the machine, so web, desktop, and mobile all follow it. A group keeps threads with a shared goal together in the sidebar. Its threads can be in different projects and on different machines.

- **Add threads** (web/desktop): Open **Add to group** in a thread's menu and pick a group, or choose **New group…** to name one. Select several threads first to add them together. **Remove from group** takes a thread out.
- **Start a thread in a group** (web/desktop): Choose **New thread in group** in the group's **⋯** menu. It opens a draft that joins the group when you send it. When the group's threads are in more than one project or on more than one machine, pick where the thread starts. The draft is separate from the project's normal new-thread draft.
- **Drag** (web/desktop): In **Pinned** and **Active**, drop a thread on a group's heading or between its threads to add it. Drag a thread out of the group to remove it. Drag the heading to move the whole group.
- **Threads an agent starts**: When a thread starts another thread, the new thread joins its group. If the first thread has no group, both join a new group named after it. This also applies to a thread started on a linked machine when both machines have the setting on. A fork joins the group of the thread you forked, and a thread with no group joins a new group with its first fork. Subagents, side chats, delegated tasks, and workflow steps do not join groups, and a thread one of them starts gets no new group. A thread you take out of a group stays out. If you take the first thread out, the next thread it starts joins a new group with it.
- **Ask an agent**: Agents can read each thread's group and add or remove threads, on this machine and on linked machines. Ask one to organize your threads, or schedule a task that keeps them organized.
- **What each row shows**: Only the details that differ between the group's threads: machine, model, pull request, or project. Details that all threads share are left out.
- **Act on the group** (web/desktop): Right-click the group's heading or open its **⋯** menu. It renames or ungroups the group's threads. Pin, settle, reopen, snooze, and wake act on the threads under that heading. **Unpin group** in **Pinned** unpins every pinned thread in the group, also threads in other projects and snoozed threads. Snoozed threads stay snoozed. A group with threads in more than one section has a heading in each. Each thread still has its own menu and hover controls. **Settled** lists a large group one page at a time: a count such as **10+** means more of the group's settled threads are below **Show more**.
- **Order**: A group stays in place while its threads run, ask for input, or finish, also with the **Working** section on. The first thread in the group lists first, and new threads join below the others. Snoozed and settled threads stay in their sections.

While the setting is off for a machine, its threads list as normal threads on every device, and its agents cannot see or change groups. The threads keep their groups, which show again when you turn the setting on. A group with threads on several machines shows only the threads from machines that have it on.

Mobile shows groups. Create and edit them on web or desktop. Threads on a machine with an older server cannot join a group until you update it. Rename and ungroup do not reach archived threads, or older settled threads this device has not loaded.

### Group threads by project (beta)

Enable **Settings → Labs → Boring sidebar (group by project)** on web, desktop, or mobile (per device) to group active threads into collapsible project folders. Pinned threads stay above; Snoozed and Settled stay below. In this mode, the Working section and active thread reordering are disabled (dragging a thread onto the composer on web/desktop still works). A closed folder shows a mark when one of its threads needs you or failed; threads keep the order they were started in, newest at the bottom.

#### Your own folders

Folders of your own can hold threads from any project, for example Team, Customers and Tasks, with subfolders such as Customers / PuL, up to four levels deep. Each folder is drawn under the one that holds it, one step further in, and folding a folder folds what is inside it.

- **File a thread**: Drag it onto a folder, or choose **Move to folder** in its menu (`Alt+M`); **New folder…** names a new one in place. Threads without a folder are listed under **Unfiled**, newest first; the card names each one's project. Moves show an **Undo** in the footer.
- **Rows and headings**: A session row is its title and its state as one mark at the end of the row, nothing else (a multi-line row also shows what you put on its title line, and a pen before the title marks a message you have not sent yet): ◆ needs you, ▲ failed, ● unread (a thread woken from its snooze too), a dashed ring while it runs and a dotted one while it waits on background work; an idle row shows nothing there. A usage limit is ◆, or the dotted ring when T3 resumes it on its own (**Resume after usage limits** on, and the reset time known). The title is dark when the thread has something for you, grey otherwise. Hover the row and **⋯** takes the mark's place; its card names the state in words (what it is asked, when a limit resets, when it woke), whose child, delegated task or fork it is, its linked issues, a running terminal, and when it was last active. Issue badges, terminals and the project name show in the other row layouts, where the row layout setting applies. Headings show no numbers: a folded folder keeps one mark at the end of its heading when something inside needs you or failed, and its new-thread button (a pen) and **⋯** take that place on hover or while one of them has focus. The counters under the search field (needs you, failed, unread, running) show those of these states that have threads, folded folders included; a waiting thread has no counter.
- **Order**: A top folder's **⋯** menu sorts its threads, and its subfolders follow: **State** unless you choose another (need you, failed, done, working), last activity, creation, title, or **My order**, where you arrange threads by dragging or with `Alt+Up` and `Alt+Down`. While the pointer is over the list, threads keep their places.
- **Child sessions**: Child sessions hang under their parent as a tree: a faint line runs from under the parent's title down to its last child and branches into each one, and a child's own children sit one step deeper. The tree is always open, apart from finished delegated tasks (below); `→` and `←` move between a parent and its first child. A settled child session leaves the tree once every session below it is settled too: it is listed in the **Settled** section at the bottom, its card saying whose child it is. Until then it stays in the tree, in muted text. Once you have folders, every row shows **⋯** on hover for its menu (pinned, settled and snoozed rows too, also in a group), with **New child session** and **Snooze**; the rarer actions are under **More**. A new child session is listed under its parent at once, before its first message; its draft waits at the top of the list instead before you make your first folder, and while its parent is folded away, pinned or snoozed, or a counter's filter is on. A child session starts fresh, in its parent's folder and that folder's project, and both know about each other: the parent's agent is told its child sessions, the child that it is one. A child session can have children of its own, as many levels deep as **Settings → Labs → Child session depth** allows (5 unless you change it; forks and delegated tasks count as levels too, and chains already deeper stay). A delegated task cannot have child sessions. **More → Fork with its conversation** is something else: a copy of the conversation so far, listed under the thread. Threads an agent started with T3's delegate tool are listed under it with their state while they run, ask you something or have a result you have not read; they have no **Snooze** of their own, as they stay with the thread they work for. Finished ones you have read, with nothing below them still working or waiting for you, fold into one grey row at the end of their parent's list, such as **3 finished**, counted by no counter: click it or press `→` to unfold them, `←` to fold them again. One you have open, in the main view or as a tab in the right panel of the thread you have open, keeps a row of its own, and the parent's **Subagents** tab lists them all. When the parent is settled, its tasks go with it: the **Settled** section lists the parent, and its **Subagents** tab its tasks, read or not, which no counter counts. A provider's own subagents stay in the **Subagents** tab.
  - A child session is listed under its parent while both are in the same folder, and moves with it. **Move to folder** files it elsewhere, where it heads its own row; without a folder of its own it is where its parent is. **Make independent** in its menu turns it into an ordinary thread.
  - When its parent's agent sends it a message, the child's answer comes back to the parent as a **Result from …** card, also across a restart of T3 Code; if it fails, is stopped or is deleted, the card says so. Any session can ask another for its answer the same way (`reply: true`).
  - Its questions and approvals are yours: they show on its row (its parent's card says one of its sessions asks you, after what the parent asks itself; a parent whose delegated task is not drawn under it shows a hollow ◆), and no other agent can answer them. Archiving a parent is refused while one of its child sessions still has work, since no answer reaches an archived thread (a machine with an older server does not refuse it; web and desktop ask you first there); deleting a parent leaves its child sessions as threads of their own. **Close finished children** in a thread's menu and its **Subagents** tab (an agent's `close_children` too) archives its finished children with the child sessions, forks, tasks and side chats below them (a child session you filed in another folder too), and **Unarchive** brings each back with them. It skips a child that still has work, owes an answer or waits for one, or answered a message you typed after you last opened it. The thread's details list its parent and child sessions.
- **Project for new threads**: In a folder's menu, **Project for new threads** names the project its new threads start in; a subfolder without one uses the nearest folder's above (**Same as …**). The folder's **+**, **New thread here**, `mod+shift+n` and the command palette from a thread in the folder start there, and an agent's `t3_thread_launch` into the folder does too unless it names a project. A folder without one (**Ask each time**) opens the project picker; the new thread still goes into the folder, and changing a draft's project keeps its folder. A draft shows its folder and where its project comes from; **Change** moves it to another folder, with that folder's project unless you had picked another than the first folder's. A new child session starts in its parent's folder and that folder's project, else in its parent's project, and its draft says whose child it is.
- **Context**: In a folder's menu, **Context…** holds up to 1,500 characters that every thread in the folder and its subfolders is told, for example who the customer is and where its notes are. Threads read the contexts from the top folder down, and an edit reaches them with their next message. When an agent wants to change a context, or to remove or merge a folder that has one, T3 Code asks you with the full text; **Always allow for this folder** covers the folder and its subfolders, and **Agents may change the context** in that folder's menu takes it back.
- **Mention a folder**: Type `@` in a message and pick a folder, so the agent knows which one you mean.
- **Settled threads**: Folders list only what is live. Settled threads, filed or not, are listed in the **Settled** section at the bottom, so many folders stay short; only a settled thread with an active child session, fork or task stays with the active ones, in muted text and without a mark. An open folder you made, with no subfolders, whose threads are all settled says **Empty**; a folder that only its threads named goes away with its last live thread. Once you have folders, **Settle** is only in a row's **⋯** menu, beside Archive and Delete, on every row, pinned ones too; `mod+shift+s` still settles the open thread.
- **Folder menu**: A folder's **⋯** or right-click menu starts a thread in it, adds a subfolder, sets its project for new threads, sorts and picks an icon (top folders), renames (`F2`), moves it, or removes it with its subfolders (their threads move up to the folder that holds it; a top folder's stay without a folder). Renaming a folder to the name of another merges them, after asking you: where both have a project or context the folder merged into keeps its own, elsewhere it takes the other's. **Undo** in the notice after a move, merge or removal brings the folder's settings and threads back (not unsent drafts, nor threads of linked machines). Renaming and removing reach every thread of the machine, archived ones too, and your unsent drafts. Drag a folder by its heading into another folder, beside a folder of another parent to join it, or beside a top folder to make it one; it takes its subfolders along, as long as they stay within four levels. **Move to** in its menu lists the same places. Subfolders right below a top folder keep the order you drag them into; deeper ones are A to Z.
- **Create**: The **+** button at the top creates a new thread, a thread in one of your folders, a child session of the open thread, a folder, or a project; from a thread in a folder, a new thread starts in that folder. Shift+click starts a thread in the current project at once. **New thread in folder…** in the command palette lists every folder. `mod+alt+c` (on the focused row, else the open thread), the chat header's **⋯** menu and the command palette start a child session, and `mod+shift+n` starts a thread in the open thread's folder (in the folder's project) or, outside folders, in its project.
- **Filters**: The counters under the search field (Needs you, Failed, Unread, Running; those at zero are hidden) filter the folders to those threads, with the rows above them. A row that stops matching stays until the filter ends, unless it is settled or snoozed meanwhile. `F8` and `Shift+F8` go to the next and previous thread that needs you, then to failed ones, then to unread ones.

Folder order, icons, projects and contexts are saved with the environment, so agents see them too: they can file the threads they start, and manage folders with `t3_folder`. Folder names match regardless of case, accents, hyphens and spaces, so "Customers/Bruggen" files into an existing "Customers/Brüggen".

When a chain of agent messages reaches **Settings → Labs → Agent loop limit** (20 by default), the receiving thread holds the message in its queue for you. You can review it and resume the queue, or send a message of your own to start a new chain.

## Settle, snooze, and archive

| Action      | When to use          | Effect                                                                                                                                         |
| ----------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| **Settle**  | Task is done for now | Moves to **Settled**; stays searchable; any new message reactivates it. Closes idle terminals (and stops actions with `stopOnSettle: true`).   |
| **Snooze**  | Defer until later    | Hides until wake time (thread keeps working in the background). Wakes early on approvals, questions, errors, or new messages.                  |
| **Archive** | Out of the way       | Leaves sidebar and search; lives in **Settings → Archive**. Refuses new messages (including from agents and scheduled tasks) until unarchived. |

Archive is refused while the thread has work left: a running turn, a queued message, a question or approval, running delegated tasks or task results it has not received yet, background agents or commands, or subagents, child sessions or side chats with work. Archiving also takes eligible local threads for finished delegated tasks and provider subagents, and side chats with no work left. Unarchiving restores only threads still archived by that action.

> Tip: If a scheduled task targets a thread, settle it instead of archiving—archiving causes scheduled runs to fail.

### Settlement rules and hooks

- **Automatic settlement**: By default, environments settle threads after 7 days of inactivity or when their linked PR merges/closes (even while your apps are closed). Active work, pending questions/approvals, and waited-on background work block auto-settlement. Configure rules in **Settings → Threads** (per environment or **All environments**), including **Keep threads with a PR**.
- **Per-thread override**: Open a thread's menu → **More** → **Auto-settle behavior → Never** to exempt a single thread.
- **Drag-to-settle** (web/desktop): Press and drag down/up from a thread's **Settle**, **Un-settle**, or **Wake** button to act on a contiguous range (`Esc` cancels). With your own folders, rows have no **Settle** button, so settle them from their menu.
- **Offline settle/snooze**: Queues locally (**Pending** / **Waiting to sync**) and syncs on reconnect; remote changes take precedence if the thread changed in the meantime.
- **Worktree cleanup on settle**: Enable **Run in the thread's worktree when the thread settles** on a project action (or `"runOnSettle": true` in `t3.json`), e.g. `cargo clean`, to reclaim disk space automatically in worktree threads.

![Dragging down from one thread's Settle button selects the threads below it; releasing settles all of them and the Settled count goes up](./images/drag-to-settle.webp)

### Snooze options

Customize presets in **Settings → Threads → Snooze options** (durations like `3 hours` or times like `9:00 PM tomorrow`), or pick **Snooze → Custom…** for an exact date/time or duration. **Snooze → Indefinitely** keeps a thread snoozed until you wake it (it still wakes early on approvals, questions, errors, or new messages). Choose **Wake thread** to bring a thread back early.

## Link a pull request

The server automatically links open PRs matching an unsettled thread's branch. On web/desktop, right-click any PR link in a thread and choose **Link to thread** or **Unlink from thread** to override it. Linked PRs participate in auto-settlement.

## Find and reference work

- **Command palette** (`Cmd/Ctrl+K`): Searches threads across connected environments by title, branch, PR, project, and message contents (use `"exact phrase"` for exact matches). On mobile, use the thread list search (or `Cmd+K` on iPad with a keyboard).
- **Copy reference**: Copies the linked PR URL if one exists, otherwise a thread link that pastes into any composer as a thread chip. Use **Copy → Thread** (or **Copy thread** on mobile) to force a thread link, or **Thread ID** for scripts and the `t3` CLI.

## Usage limits, subagents, and thread details

- **Usage limits**: When a provider hits a rate/usage limit (**Limited**), press **Resume** in an empty composer after reset (or send a message). If the provider reports a reset time, choose **Resume at reset** or **Snooze until reset**—or enable defaults in **Settings → Threads** (**Resume after usage limits** / **Snooze until limits reset**).
- **Switch accounts at usage limits** (**Settings → Threads**): Continues a limited thread at once on another signed-in account of the same provider that offers the thread's model and reports usage left. The thread notes which account took over. Claude's [account list](./providers-claude.md#accounts) switches the active account instead, so every Claude thread moves with it. With no account available, the thread waits for the reset as above. Rotating accounts can break a provider's terms; see the [FAQ](./faq.md#can-i-add-a-bunch-of-accounts-for-one-provider).
- **Subagents**: Follow delegated work from the conversation card, **Lineage**, or the right panel's **Subagents** tab on web/desktop (which opens automatically when proactive panels are enabled, stays closed for the same subagents after dismissal until a new subagent starts, and can always be opened manually), or the **Agents** button and inspector on mobile. Stopping a parent thread also stops its delegated subagents. Subagents started internally by the provider are read-only; message the parent thread instead.
- **Running dev servers** (web/desktop): The thread details card lists local servers started by the thread's terminals or Claude agent with their ports. Click one to open it in the browser panel, or **Stop** to end it (macOS/Linux only).
- **Customize thread details**: Right-click the thread details card or open **Settings → Appearance → Thread details** to show/hide rows.

## Open a thread beside the one you are in

On web and desktop, subagents, side chats, and [threads on linked machines](./remote-access.md#read-a-linked-machines-threads) open as a tab in the right panel by default so your main thread stays visible.

![The right panel, highlighted, open beside a thread. Its + button opens a new tab: Browser, Terminal, Files, Diff, Pull request, Linked items, Device, or Side chat](./images/right-panel.webp)

- Hold `Cmd`/`Ctrl` while clicking (or middle-click) to open in the main view instead.
- Change the default in **Settings → Chat → Open subagents and side chats in**.
- From a right-panel tab, choose **Open in main view** to promote it.
- On mobile, they open in the inspector where available, or full screen otherwise.

## Pop a thread out into its own window (beta)

In the desktop app, enable **Settings → Labs → Thread pop-out windows**, then right-click a thread in the sidebar and choose **Pop out into window**. The chat opens in its own window, so you can keep it on another screen while you work in the main window.

- The main window shows **Bring back here** for that thread. Closing the pop-out, or **Return to main window** in the right-click menu, also brings it back.
- A pop-out has the chat and composer only. A diff, file, pull request, or preview opened from it returns the thread to the main window with that panel open. **Run in terminal** returns the thread to the main window but does not run the command: run it again there.
- Pop-outs close with the main window.

## Side chats

Ask a quick side question about a thread without polluting its history. A side chat starts with the parent thread's context, folder, model, and permissions while the parent keeps working.

- **Start** (web/desktop): Send `/side <question>` or `/btw <question>`, or choose **Side chat** from the right panel's **+** menu.
- **Ask about a passage** (web/desktop): Select text in an assistant message and click **Ask in side chat**. A new side chat opens with the selection quoted in its composer. Nothing is sent until you send it, and the parent thread's draft stays as it is. The action shows once the thread's worktree is set up, and needs a server that supports side chats.
- **Find later**: Listed under **Side chats** in thread details (web/desktop) or above the composer (mobile); hidden from the main sidebar.
- **Bring results back**: Click **Add to chat** in the side chat, or `@`-mention its title in the parent composer (not readable by external OpenCode servers).
- **Lifecycle**: Closing an unused side chat deletes it. Deleting the parent thread deletes its side chats. Archiving the parent is refused while one of its side chats still has work, and otherwise archives them with it. Unarchiving the parent brings back the side chats its archive took.
