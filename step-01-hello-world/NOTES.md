# Step 01 notes: Hello World

Live server: https://learn-mcp-step-01.devmcp.workers.dev/mcp
Route: Semester edition / On my own / FDE Hackathon   (keep one)
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

A small remote MCP server on Cloudflare Workers with two read-only tools:

- `greet` takes a required `name` and returns a friendly greeting.
- `get_time` takes an optional IANA `timezone` (UTC if left out) and returns the current time.

It keeps nothing between requests. The handler in `src/index.ts` is created once, and `src/server.ts` builds a new MCP server for every request. The tools are in `src/tools.ts`. There is no sign-in yet, so anyone with the URL can call it.

Run every command from `step-01-hello-world/`.

**Run it locally**

    npm install
    npm run dev

The local server is at `http://localhost:5173/mcp` (check the port that the command prints). A browser shows "Method not allowed" there, because MCP clients send `POST` requests. Use the MCP Inspector instead, in a second terminal:

    npx @modelcontextprotocol/inspector --server-url http://localhost:5173/mcp --transport http

**Test it**

    npm test
    npm run typecheck

The tests run in the Workers runtime. One sends 20 `greet` calls at once and checks that each reply has its own name.

**Deploy it**

    npx cf auth login
    npm run deploy

Approve the sign-in in the browser. Deploying again keeps the same URL. `npx cf auth logout` signs out afterwards.

## My decisions

-

## Practice

Practice:

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
