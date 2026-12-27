Live /mcp URL: https://learn-mcp-step-03.devmcp.workers.dev/mcp

# Step 03 notes

## Prompts and skills

### What summarize_notes does

`summarize_notes` is the server's one prompt. A person picks it, optionally types a tag (a customer name or a kind: call, meeting, email, other), and the client drops one ready-made message into the chat. That message tells the model to page through `list_notes` for the last 7 days, read each note with `get_note` (or the `note://{id}` resource if it is attached), keep only notes whose customer or kind matches the tag, and summarize them by customer with follow-ups. The prompt itself reads no notes and changes nothing; the model does the work afterwards with the tools and resources.

### Why MCP prompts are rarely used today

- **A person has to know it exists and pick it.** A prompt is user-controlled. If the user just types "summarize this week's notes", the prompt never runs; the model can't call it on its own when it would help.
- **Clients show them unevenly.** The spec doesn't say how a client should display prompts, so some show a slash menu, some a "+" picker, and some don't show them at all. A feature that some users can't find is hard to rely on.
- **It's a one-shot block of text.** A prompt only fills the opening message. It can't load extra guidance later in the task, and its arguments are flat strings with no richer structure.
- **Agents work differently now.** Models plan and use tools on their own, so the useful thing to ship is know-how the model can draw on mid-task, not a template a person has to start by hand.

Prompts are still in the 2026-07-28 spec and not deprecated, so this one is kept small. MCP's maintainers say they have mostly fallen out of use.

### How a skill served over MCP (step 10) differs

| | Prompt (this step) | Skill over MCP (step 10) |
|---|---|---|
| **Who picks it** | The user, from the client's menu | The model, when the task matches the skill's description (the user can still name it) |
| **When it loads** | All at once, as the opening message, when the user picks it | Progressive disclosure: only the short name and description up front, the full instructions (`SKILL.md` and any reference files) only when the model decides it needs them, even halfway through a task |
| **What it is** | A message template with string arguments | Instructions plus optional files, served as `skill://` resources |
| **Across clients** | Depends on each client building a prompt menu | Clients that support the Skills extension load it for the model; clients that don't can still read the same `skill://` resources, and the tools work either way |

Why a skill works better across clients: it doesn't need the user to find a menu, it costs little context until it's used, and it's built on resources, which more clients already handle. The Skills extension is still in beta (Claude has public beta support, ChatGPT partial support), so step 10 checks the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) first.

## Tool, resource or prompt? A review of the whole server

The test for each feature is who should decide when it is used: the **model** (tool), the **host app or user** (resource), or the **user** at the start of a task (prompt).

| Feature | Primitive | Why |
|---|---|---|
| `list_notes` | Tool | The model decides when it needs to browse or find a note, and chooses `limit` and `cursor`. It's read-only (`readOnlyHint: true`), so the client can call it without asking. |
| `get_note` | Tool | The model needs to read a note in the middle of a task, for example while answering "what did Karachi Foods want?". A resource can't do this, because the model can't attach a resource on its own. |
| `create_note` | Tool | It changes data. Anything with a side effect must be a tool: resources and prompts are read-only by design. |
| `delete_note` | Tool | It changes data and can't be undone, so it's a tool marked `destructiveHint: true`, which lets the client ask the user before it runs. |
| `note://{id}` resource template | Resource | A note is fixed data at a stable address. The user chooses to attach a particular note to the chat on purpose, for example before drafting a reply, instead of hoping the model fetches it. |
| `resources/list` (newest 100 notes) | Resource | It's what fills the client's attach picker. It's capped at 100 because a template's list can't page; the tool `list_notes` reaches every note. |
| `summarize_notes` | Prompt | A manager starts the same weekly task by hand and picks the filter. It only writes the opening message; the model then does the work with the tools. |
| List-changed notification | None (a notification) | It isn't a feature the model or user uses. It tells clients to list resources again after `create_note` or `delete_note`. |

### Overlap that is on purpose

The same note is reachable two ways: `get_note` for the model, `note://{id}` for the user. That isn't duplication, because the two are controlled by different parties. Both read through the same `getNote` in `src/notes.ts` and both mark the note's text as user-written, not instructions.

### Suggestions

1. **Move `summarize_notes` to a skill in step 10.** It's a procedure (which tool to call, how to page, how to write the summary), and that is the job skills now do better: the model can load it whenever a summary is asked for, not only when someone picks it from a menu. Keep the prompt until then, because this step teaches it.
2. **Link `list_notes` results to the resources.** `list_notes` could also return a `resource_link` content item for each note (`note://<id>`), so a client can show each note as something the user can open or attach. It's a small change, and the model would still use the IDs with `get_note`.
3. **Confirm deletes properly in step 16.** `delete_note` relies on the client honouring `destructiveHint`. Step 16 adds an elicitation confirmation the server enforces itself.
4. **Nothing should move from tool to resource.** `list_notes` could look like a resource, but it takes parameters the model chooses (`limit`, `cursor`), so it stays a tool. A note-by-customer resource (for example `customer://{name}/notes`) isn't worth adding yet, because KV can't filter by customer without reading every note.
