# Bad tool, good tool: saving a note

Both tools save a note in the same KV store. The difference is what they tell the model.

- **Bad:** `process`, in [src/bad-tool.ts](src/bad-tool.ts). It is only for comparison, and the server never offers it.
- **Good:** `create_note`, in [src/tools.ts](src/tools.ts).

## What the model sees

The model never sees the code, only the tool's listing. This is everything it gets for the bad one:

```json
{
  "name": "process",
  "inputSchema": {
    "type": "object",
    "properties": { "data": { "type": "object", "additionalProperties": {} } }
  }
}
```

Nothing there mentions notes, customers or saving.

| | Bad: `process` | Good: `create_note` | Why it matters |
| --- | --- | --- | --- |
| **Name** | Could mean anything | Says the action and the thing | Some clients search tools by the user's words. "Save a note" can't match `process` |
| **Description** | None | What it does, when to use it, what it can't do | The model can tell it apart from the other tools |
| **Input** | Any object, or nothing | Three required fields, length limits, a list of kinds | The model knows what to send, and what to ask the user for |
| **Result** | `ok` | The saved note and its ID | The model can read or delete that note later |
| **Error** | `ERR_400` | Names each field and what is wrong | The model can correct the call and try again |
| **Annotations** | None, so the spec's defaults apply: a destructive write | A write that only adds | The client can ask for the right kind of confirmation |

## The same calls, sent to both

Both tools were sent these calls in the local test runtime:

| Call | Bad: `process` | Good: `create_note` |
| --- | --- | --- |
| Correct fields | `ok` | `Saved "Wants a price list" for Karachi Foods. ID: note_…` |
| Guessed fields: `note`, `client`, `type: "phone"` | `ok` | Refused: lists the missing fields and the ones it doesn't know |
| No input | `ERR_400` | Refused: `title`, `customer` and `text` are missing |

The second row is the worst one. The bad tool reports success, but it has saved a record that the other notes tools can't find. The user is told the note is safe, and nobody sees an error.

## Why the good version is called correctly more often

1. **It gets picked.** Its name and description use the words a sales rep would use.
2. **It gets the right input.** The schema shows the model what to send, so it doesn't have to guess.
3. **Mistakes get fixed.** A wrong call is refused with a reason, so the next try can be right.

## What this doesn't prove

These calls show how each tool responds, not how often a model picks it. That has to be tested with real prompts in Claude and ChatGPT.
