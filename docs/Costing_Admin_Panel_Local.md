# Costing sheet admin (GCP) — local only

Additive admin for SIPAT-style costing config on the existing Coal & Ash Sales GCP app / MySQL DB.

## What was added

| Piece | Path |
|-------|------|
| Tables | `CostingFormula`, `CostingSheetDef`, `CostingFieldDef` |
| Migration | `server/src/db/migrations.ts` (`ADDED_TABLES`, `CREATE IF NOT EXISTS`) |
| Schema mirror | `server/schema.sql` (append only) |
| Service + seed | `server/src/services/costing-admin.ts` |
| API | `/api/costing-admin/*` (`server/src/routes/costing-admin.ts`) |
| UI | `/admin/costing` (`client/src/pages/admin/CostingAdmin.tsx`) |

## What was not changed

- No alterations to `Tender`, `CostingRecord`, `EmdRecord`, or existing tender/EMD/costing APIs.
- No Flutter consume yet — SC workbook rules stay local until a later wiring task.
- **No live Cloud Run / production deploy** from this work. Run locally only until you explicitly approve a deploy.

## UI behaviour

1. **Tender type** — Disposal Location / Rate Contract.
2. **Sheets** — Header, Setup, Logistics, Manpower, Finance, Other costs, Liaisoning, Final.
3. **Fields** — label, editable on/off, formula link, free-text description, ↑↓ row interchange, show/hide, add row.
4. **Formulas tab** — separate catalogue (code, name, expression, description).

## Local run

From `Gcp Application Code of Sales`:

```bash
# server (creates missing tables on migrate at startup)
cd server && npm run dev

# client (separate terminal)
cd client && npm run dev
```

Sign in as **ADMIN** → Administration → **Open costing sheet admin**, or sidebar **Costing sheets**.

## API sketch (Admin cookie)

- `GET /api/costing-admin/meta`
- `GET /api/costing-admin/formulas` · `POST /api/costing-admin/formulas`
- `GET /api/costing-admin/sheets?tenderType=DISPOSAL`
- `GET|POST /api/costing-admin/sheets/:sheetId/fields`
- `PATCH /api/costing-admin/fields/:id`
- `POST /api/costing-admin/sheets/:sheetId/fields/:fieldId/move` `{ direction: "up"|"down" }`
