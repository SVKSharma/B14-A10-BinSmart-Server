# Bin Smart Server

Express 5 + TypeScript API for **Bin Smart**, the Smart Waste Collection & Recycling Platform.

## Requirements

- Node.js 22+
- npm
- MongoDB Atlas database for development (`binsmart_dev`) and tests (`binsmart_test`)

## Setup

```bash
npm install
cp .env.example .env   # then fill in real values (never commit .env)
npm run dev
```

`GET http://localhost:4000/api/health` returns service and database status.

## Environment variables

See `.env.example`. The server refuses to start when required values are missing or invalid. In test mode the database name in `MONGODB_URI_TEST` must end in `_test`; non-test environments refuse `*_test` databases.

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Start with watch mode |
| `npm run build` | Compile to `dist/` |
| `npm start` | Run compiled server |
| `npm run lint` | ESLint |
| `npm run typecheck` | TypeScript check |
| `npm test` | Vitest unit + integration tests (uses `MONGODB_URI_TEST`) |

## Response conventions

- Success: `{ "data": ... }`; lists add `meta`.
- Error: `{ "error": { "code", "message", "fields"? } }`.
- Every response carries `x-request-id`.
- Logs redact cookies, authorization headers, passwords and tokens.
